// Run-lock metadata + stale-holder breaker tests (issue #54).
//
// Fake pids/kills/probes only: no real process is signalled and no real
// `flock` child is spawned. The one real filesystem path is a temp state dir
// (mkdtemp), which is exactly what the sidecar is.

import { closeSync, existsSync, openSync } from 'node:fs'
import { readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { describe, expect, it } from 'vite-plus/test'

import {
  breakStaleRunLock,
  clearRunLockMetadata,
  clearRunLockMetadataSync,
  extendRunLockLease,
  holdRunLockMetadata,
  lockMetadataPath,
  parseFlockOwnerPid,
  processHoldsLockFile,
  readRunLockMetadata,
  selectFdHolder,
  writeRunLockMetadata,
} from '../src/run-lock.js'

import { isProcessAlive } from '../src/util/atomic-temp.js'

import { deadPid } from './support/dead-pid.js'
import { tempStateDir } from './support/temp-dir.js'

const NOW = Date.parse('2026-11-08T13:00:00Z')

async function tempLock(): Promise<{
  dir: string
  lockPath: string
  cleanup: () => Promise<void>
}> {
  const dir = await tempStateDir('rumaq-lock')
  return {
    dir,
    lockPath: path.join(dir, 'run.lock'),
    cleanup: () => rm(dir, { recursive: true, force: true }),
  }
}

async function seed(
  lockPath: string,
  over: { pid?: number; startedAtMs?: number; runDeadlineMs?: number; mode?: string } = {}
): Promise<void> {
  // A lock file must exist for the sidecar to describe a real holder; the
  // breaker never reads the lock file itself (only the flock probe), but the
  // directory layout mirrors production.
  await writeFile(lockPath, '')
  await writeRunLockMetadata(lockPath, {
    pid: over.pid ?? 4242,
    startedAt: new Date(over.startedAtMs ?? NOW).toISOString(),
    startedAtMs: over.startedAtMs ?? NOW,
    runDeadlineMs: over.runDeadlineMs ?? 90 * 60 * 1000,
    leaseUntilMs: (over.startedAtMs ?? NOW) + (over.runDeadlineMs ?? 90 * 60 * 1000),
    mode: over.mode ?? 'nightly',
    host: 'test-box',
  })
}

describe('run-lock metadata', () => {
  it('round-trips pid, start time and mode through the sidecar', async () => {
    const { lockPath, cleanup } = await tempLock()
    try {
      await seed(lockPath)
      const meta = await readRunLockMetadata(lockPath)
      expect(meta).toMatchObject({
        pid: 4242,
        startedAt: '2026-11-08T13:00:00.000Z',
        startedAtMs: NOW,
        runDeadlineMs: 90 * 60 * 1000,
        mode: 'nightly',
        host: 'test-box',
      })
    } finally {
      await cleanup()
    }
  })

  it('extends the lease for the owning pid only', async () => {
    const { lockPath, cleanup } = await tempLock()
    try {
      await seed(lockPath, { pid: 4242 })
      expect(await extendRunLockLease(lockPath, 9999, 30 * 60 * 1000, () => NOW)).toBe(false)
      expect((await readRunLockMetadata(lockPath))!.leaseUntilMs).toBe(NOW + 90 * 60 * 1000)
      expect(
        await extendRunLockLease(lockPath, 4242, 30 * 60 * 1000, () => NOW + 90 * 60 * 1000)
      ).toBe(true)
      expect((await readRunLockMetadata(lockPath))!.leaseUntilMs).toBe(
        NOW + 90 * 60 * 1000 + 30 * 60 * 1000
      )
    } finally {
      await cleanup()
    }
  })

  it('never shortens the lease when the run finishes fetching early (issue #54)', async () => {
    const { lockPath, cleanup } = await tempLock()
    try {
      await seed(lockPath, { pid: 4242 })
      // Fetching ended one minute in: now + 30 min headroom is EARLIER than
      // the run's own start+deadline lease, so it must not be applied.
      expect(await extendRunLockLease(lockPath, 4242, 30 * 60 * 1000, () => NOW + 60 * 1000)).toBe(
        true
      )
      expect((await readRunLockMetadata(lockPath))!.leaseUntilMs).toBe(NOW + 90 * 60 * 1000)
      // A late extension still moves it forward.
      expect(
        await extendRunLockLease(lockPath, 4242, 30 * 60 * 1000, () => NOW + 89 * 60 * 1000)
      ).toBe(true)
      expect((await readRunLockMetadata(lockPath))!.leaseUntilMs).toBe(
        NOW + 89 * 60 * 1000 + 30 * 60 * 1000
      )
    } finally {
      await cleanup()
    }
  })

  it('treats missing/corrupt metadata as "unknown owner" (null), never a crash', async () => {
    const { lockPath, cleanup } = await tempLock()
    try {
      expect(await readRunLockMetadata(lockPath)).toBeNull()
      await writeFile(lockMetadataPath(lockPath), '{"pid":', 'utf8')
      expect(await readRunLockMetadata(lockPath)).toBeNull()
      await writeFile(lockMetadataPath(lockPath), '{"pid":-1}', 'utf8')
      expect(await readRunLockMetadata(lockPath)).toBeNull()
    } finally {
      await cleanup()
    }
  })

  it('clears the sidecar only for the pid that owns it (a successor is safe)', async () => {
    const { lockPath, cleanup } = await tempLock()
    try {
      await seed(lockPath, { pid: 111 })
      await clearRunLockMetadata(lockPath, 222)
      expect(await readRunLockMetadata(lockPath)).not.toBeNull()
      await clearRunLockMetadata(lockPath, 111)
      expect(await readRunLockMetadata(lockPath)).toBeNull()
      // Sync variant — the process-exit path.
      await seed(lockPath, { pid: 111 })
      clearRunLockMetadataSync(lockPath, 222)
      expect(await readRunLockMetadata(lockPath)).not.toBeNull()
      clearRunLockMetadataSync(lockPath, 111)
      expect(await readRunLockMetadata(lockPath)).toBeNull()
    } finally {
      await cleanup()
    }
  })

  it('holdRunLockMetadata writes the holder pid/start and release cleans it up', async () => {
    const { lockPath, cleanup } = await tempLock()
    try {
      const handle = await holdRunLockMetadata({
        lockPath,
        runDeadlineMs: 90 * 60 * 1000,
        mode: 'scoped',
        now: () => new Date(NOW),
        host: 'test-box',
        holdsLock: async () => true,
      })
      const meta = await readRunLockMetadata(lockPath)
      expect(meta).toMatchObject({
        pid: process.pid,
        startedAt: '2026-11-08T13:00:00.000Z',
        startedAtMs: NOW,
        runDeadlineMs: 90 * 60 * 1000,
        mode: 'scoped',
      })
      // The "lock file's pid/start are cleaned up" requirement: the sidecar
      // is gone after a normal release, and a second release is a no-op.
      handle.release()
      expect(await readRunLockMetadata(lockPath)).toBeNull()
      expect(() => handle.release()).not.toThrow()
    } finally {
      await cleanup()
    }
  })
})

it('hands the exit to onSignal after cleaning the sidecar (issue #56)', async () => {
  const { lockPath, cleanup } = await tempLock()
  try {
    const before = new Set(process.listeners('SIGTERM'))
    const seen: string[] = []
    const handle = await holdRunLockMetadata({
      lockPath,
      runDeadlineMs: 90 * 60 * 1000,
      mode: 'scoped',
      now: () => new Date(NOW),
      host: 'test-box',
      holdsLock: async () => true,
      // The queue-driven run posts its own `finish` and then exits itself;
      // this module must clean up and stay out of the way.
      onSignal: (signal) => seen.push(signal),
    })
    expect(await readRunLockMetadata(lockPath)).not.toBeNull()
    const installed = process.listeners('SIGTERM').filter((listener) => !before.has(listener))
    expect(installed).toHaveLength(1)
    // Invoke the handler the way the kernel would (no real signal, so the
    // test runner's own handlers are untouched).
    installed[0]!('SIGTERM')
    expect(seen).toEqual(['SIGTERM'])
    expect(await readRunLockMetadata(lockPath)).toBeNull()
    handle.release()
  } finally {
    await cleanup()
  }
})

it('refuses to write holder metadata when this process is not under the shared flock', async () => {
  const { lockPath, cleanup } = await tempLock()
  try {
    const logs: string[] = []
    const handle = await holdRunLockMetadata({
      lockPath,
      runDeadlineMs: 90 * 60 * 1000,
      mode: 'manual',
      holdsLock: async () => false,
      log: (message) => logs.push(message),
    })
    expect(await readRunLockMetadata(lockPath)).toBeNull()
    expect(logs.join('\n')).toContain('not writing holder metadata')
    handle.release()
  } finally {
    await cleanup()
  }
})

it('proves lock ownership from the inherited fd (Linux /proc/self/fd)', async () => {
  const { lockPath, cleanup } = await tempLock()
  try {
    await writeFile(lockPath, '')
    // Not open in this process: a direct run.
    expect(await processHoldsLockFile(lockPath)).toBe(false)
    // Opening it (the flock-inherited fd shape) is enough to prove it.
    const fd = openSync(lockPath, 'r')
    try {
      expect(await processHoldsLockFile(lockPath)).toBe(true)
    } finally {
      closeSync(fd)
    }
  } finally {
    await cleanup()
  }
})

describe('breakStaleRunLock', () => {
  it('clears stale metadata when the kernel lock is free, without signalling anyone', async () => {
    const { lockPath, cleanup } = await tempLock()
    try {
      await seed(lockPath, { pid: 999_999 })
      const killed: number[] = []
      const result = await breakStaleRunLock(lockPath, {
        staleAfterMs: 90 * 60 * 1000,
        now: () => NOW + 12 * 60 * 60 * 1000,
        probe: async () => true,
        kill: (pid) => killed.push(pid),
      })
      expect(result).toMatchObject({ action: 'cleared', pid: 999_999 })
      expect(killed).toEqual([])
      expect(await readRunLockMetadata(lockPath)).toBeNull()
    } finally {
      await cleanup()
    }
  })

  it('keeps the normal case unchanged: a live, young holder still blocks', async () => {
    const { lockPath, cleanup } = await tempLock()
    try {
      await seed(lockPath, { pid: 4242 })
      const killed: number[] = []
      const result = await breakStaleRunLock(lockPath, {
        staleAfterMs: 90 * 60 * 1000,
        now: () => NOW + 5 * 60 * 1000,
        probe: async () => false,
        isAlive: () => true,
        kill: (pid) => killed.push(pid),
      })
      expect(result).toMatchObject({ action: 'held', pid: 4242 })
      expect(killed).toEqual([])
      expect(await readRunLockMetadata(lockPath)).not.toBeNull()
    } finally {
      await cleanup()
    }
  })

  it('takes over a holder older than RUN_DEADLINE_MS: SIGTERM then the lock retry', async () => {
    const { lockPath, cleanup } = await tempLock()
    try {
      await seed(lockPath, { pid: 4242, startedAtMs: NOW })
      const signals: Array<[number, NodeJS.Signals]> = []
      let alive = true
      const result = await breakStaleRunLock(lockPath, {
        staleAfterMs: 90 * 60 * 1000,
        now: () => NOW + 12 * 60 * 60 * 1000,
        probe: async () => !alive,
        isAlive: () => alive,
        // The identity check: /proc says this pid started when the sidecar
        // says it did. A recycled pid would return a different start.
        processStart: async () => NOW,
        kill: (pid, signal) => {
          signals.push([pid, signal])
          // SIGTERM releases (the holder exits cleanly); the probe then frees.
          alive = false
        },
        sleep: async () => {},
        termGraceMs: 0,
        releaseWaitMs: 0,
        pollMs: 0,
      })
      expect(result).toMatchObject({ action: 'taken-over', pid: 4242, killed: true })
      expect(signals).toEqual([[4242, 'SIGTERM']])
      expect(await readRunLockMetadata(lockPath)).toBeNull()
    } finally {
      await cleanup()
    }
  })

  it('escalates to SIGKILL when the stale holder ignores SIGTERM', async () => {
    const { lockPath, cleanup } = await tempLock()
    try {
      await seed(lockPath, { pid: 4242, startedAtMs: NOW })
      const signals: NodeJS.Signals[] = []
      const freed = { value: false }
      const result = await breakStaleRunLock(lockPath, {
        staleAfterMs: 90 * 60 * 1000,
        now: () => NOW + 12 * 60 * 60 * 1000,
        probe: async () => freed.value,
        isAlive: () => !freed.value,
        processStart: async () => NOW,
        kill: (_pid, signal) => {
          signals.push(signal)
          if (signal === 'SIGKILL') freed.value = true
        },
        sleep: async () => {},
        termGraceMs: 0,
        releaseWaitMs: 0,
        pollMs: 0,
      })
      expect(result).toMatchObject({ action: 'taken-over' })
      expect(signals).toEqual(['SIGTERM', 'SIGKILL'])
    } finally {
      await cleanup()
    }
  })

  it('never kills an unidentifiable holder (metadata missing or owner dead)', async () => {
    const { lockPath, cleanup } = await tempLock()
    try {
      const killed: number[] = []
      // No sidecar at all.
      await writeFile(lockPath, '')
      const noMeta = await breakStaleRunLock(lockPath, {
        staleAfterMs: 90 * 60 * 1000,
        now: () => NOW,
        probe: async () => false,
        kill: (pid) => killed.push(pid),
        sleep: async () => {},
        recheckMs: 0,
      })
      expect(noMeta).toMatchObject({ action: 'none', reason: 'holder-unknown' })

      // Sidecar names a dead pid, but the lock is held by someone else (a
      // successor in its metadata-write window): leave it alone.
      await seed(lockPath, { pid: 4242, startedAtMs: NOW })
      const dead = await breakStaleRunLock(lockPath, {
        staleAfterMs: 90 * 60 * 1000,
        now: () => NOW + 12 * 60 * 60 * 1000,
        probe: async () => false,
        isAlive: () => false,
        kill: (pid) => killed.push(pid),
        sleep: async () => {},
        recheckMs: 0,
      })
      expect(dead).toMatchObject({ action: 'none', reason: 'holder-unknown' })
      expect(killed).toEqual([])
      expect(await readRunLockMetadata(lockPath)).not.toBeNull()
    } finally {
      await cleanup()
    }
  })

  it('never signals a recycled sidecar pid whose start time does not match (issue #54)', async () => {
    const { lockPath, cleanup } = await tempLock()
    try {
      // The sidecar owner died; its pid was recycled by an unrelated process
      // and the fd scan could not attribute the (still held) lock. Pid alone
      // is not identity — this must resolve to "unknown", never a signal.
      await seed(lockPath, { pid: 4242, startedAtMs: NOW })
      const signals: Array<[number, NodeJS.Signals]> = []
      const result = await breakStaleRunLock(lockPath, {
        staleAfterMs: 90 * 60 * 1000,
        now: () => NOW + 12 * 60 * 60 * 1000,
        probe: async () => false,
        isAlive: () => true,
        findHolder: async () => null,
        // The live pid 4242 is an unrelated process that started 11 h later.
        processStart: async () => NOW + 11 * 60 * 60 * 1000,
        kill: (pid, signal) => signals.push([pid, signal]),
        sleep: async () => {},
        recheckMs: 0,
      })
      expect(signals).toEqual([])
      expect(result).toMatchObject({ action: 'none', reason: 'holder-unknown' })
      // The stale sidecar is left for the operator, not silently eaten.
      expect(await readRunLockMetadata(lockPath)).not.toBeNull()
    } finally {
      await cleanup()
    }
  })

  it('does not escalate to SIGKILL when the pid identity cannot be re-confirmed', async () => {
    const { lockPath, cleanup } = await tempLock()
    try {
      await seed(lockPath, { pid: 4242, startedAtMs: NOW })
      const signals: NodeJS.Signals[] = []
      const starts: Array<number | null> = [NOW, NOW + 10 * 60 * 1000]
      const result = await breakStaleRunLock(lockPath, {
        staleAfterMs: 90 * 60 * 1000,
        now: () => NOW + 12 * 60 * 60 * 1000,
        probe: async () => false,
        isAlive: () => true,
        findHolder: async () => null,
        // Verified for the SIGTERM, then the pid was reused inside the grace
        // window: the escalation must not land on the new process.
        processStart: async () => starts.shift() ?? null,
        kill: (_pid, signal) => signals.push(signal),
        sleep: async () => {},
        termGraceMs: 0,
        releaseWaitMs: 0,
        pollMs: 0,
      })
      expect(signals).toEqual(['SIGTERM'])
      expect(result).toMatchObject({ action: 'failed' })
    } finally {
      await cleanup()
    }
  })

  it('identifies a pre-#54 holder from the lock fd when no sidecar exists (issue #54)', async () => {
    const { lockPath, cleanup } = await tempLock()
    try {
      // The 2026-11-08 incident shape: a live holder with no metadata at all
      // (a run from before this fix). The /proc fd owner is the only pid.
      await writeFile(lockPath, '')
      const signals: Array<[number, NodeJS.Signals]> = []
      let freed = false
      const result = await breakStaleRunLock(lockPath, {
        staleAfterMs: 90 * 60 * 1000,
        now: () => NOW + 12 * 60 * 60 * 1000,
        probe: async () => freed,
        isAlive: () => !freed,
        findHolder: async () => ({ pid: 7777, startedAtMs: NOW }),
        kill: (pid, signal) => {
          signals.push([pid, signal])
          freed = true
        },
        sleep: async () => {},
        termGraceMs: 0,
        releaseWaitMs: 0,
        pollMs: 0,
      })
      expect(result).toMatchObject({ action: 'taken-over', pid: 7777, killed: true })
      expect(signals).toEqual([[7777, 'SIGTERM']])
    } finally {
      await cleanup()
    }
  })

  it('keeps a young fd-owner holder when the sidecar is missing or dead', async () => {
    const { lockPath, cleanup } = await tempLock()
    try {
      await writeFile(lockPath, '')
      const killed: number[] = []
      const result = await breakStaleRunLock(lockPath, {
        staleAfterMs: 90 * 60 * 1000,
        now: () => NOW + 5 * 60 * 1000,
        probe: async () => false,
        isAlive: () => true,
        findHolder: async () => ({ pid: 7778, startedAtMs: NOW }),
        kill: (pid) => killed.push(pid),
      })
      expect(result).toMatchObject({ action: 'held', pid: 7778 })
      expect(killed).toEqual([])
    } finally {
      await cleanup()
    }
  })

  it('reports a signal failure instead of silently claiming the lock', async () => {
    const { lockPath, cleanup } = await tempLock()
    try {
      await seed(lockPath, { pid: 4242, startedAtMs: NOW })
      const result = await breakStaleRunLock(lockPath, {
        staleAfterMs: 90 * 60 * 1000,
        now: () => NOW + 12 * 60 * 60 * 1000,
        probe: async () => false,
        isAlive: () => true,
        processStart: async () => NOW,
        kill: () => {
          throw Object.assign(new Error('not permitted'), { code: 'EPERM' })
        },
        sleep: async () => {},
        termGraceMs: 0,
        releaseWaitMs: 0,
      })
      expect(result).toMatchObject({ action: 'failed', pid: 4242 })
      expect(String(result.action === 'failed' ? result.reason : '')).toContain('not permitted')
    } finally {
      await cleanup()
    }
  })
})

describe('flock ownership (issue #54)', () => {
  it('reads the FLOCK owner for one device:inode from /proc/locks', () => {
    const contents = [
      '1: POSIX  ADVISORY  WRITE 999 00:19:1532 0 EOF',
      '2: FLOCK  ADVISORY  WRITE 2280781 fe:04:530561 0 EOF',
      '3: -> FLOCK  ADVISORY  WRITE 777 fe:04:530561 0 EOF',
      '4: FLOCK  ADVISORY  WRITE 888 fe:04:999999 0 EOF',
    ].join('\n')
    expect(parseFlockOwnerPid(contents, 'fe:04', 530561)).toBe(2280781)
    // A `->` row is a blocked waiter (the probe itself), never the owner.
    expect(
      parseFlockOwnerPid('3: -> FLOCK  ADVISORY  WRITE 777 fe:04:530561 0 EOF', 'fe:04', 530561)
    ).toBe(null)
    expect(parseFlockOwnerPid(contents, 'fe:04', 42)).toBeNull()
    expect(parseFlockOwnerPid('garbage', 'fe:04', 530561)).toBeNull()
  })

  it('picks the flock exec child, never a bystander that merely opened the file', () => {
    const owner = { known: true, pid: 200 }
    const candidates = [
      // An ops `tail -f run.lock`: same fd symlink, no flock at all.
      { pid: 100, ppid: 1, argv0: '/usr/bin/tail' },
      { pid: 200, ppid: 1, argv0: '/usr/bin/flock' },
      { pid: 201, ppid: 200, argv0: '/usr/bin/bun' },
    ]
    expect(selectFdHolder(candidates, owner)).toMatchObject({ pid: 201 })
    // No candidate is related to the kernel's flock owner: do not attribute.
    expect(selectFdHolder([candidates[0]!], owner)).toBeNull()
    // The kernel reports no flock on the inode: nothing may be signalled.
    expect(selectFdHolder(candidates, { known: true, pid: null })).toBeNull()
    // Unreadable /proc/locks keeps the old fd behaviour (still start-checked).
    expect(selectFdHolder(candidates, { known: false, pid: null })).toMatchObject({ pid: 201 })
  })
})

describe('isProcessAlive', () => {
  it('sees this process', async () => {
    expect(isProcessAlive(process.pid)).toBe(true)
  })

  it('keeps a temp sidecar readable after a real write (sanity for the fs path)', async () => {
    const { lockPath, cleanup } = await tempLock()
    try {
      await seed(lockPath)
      const raw = await readFile(lockMetadataPath(lockPath), 'utf8')
      expect(raw).toContain('"pid"')
      expect((await stat(lockPath)).isFile()).toBe(true)
    } finally {
      await cleanup()
    }
  })
})

describe('sidecar atomic-write temps (issue #91)', () => {
  it('sweeps a crashed writer’s sidecar temp before writing and keeps a live one', async () => {
    const { dir, lockPath, cleanup } = await tempLock()
    try {
      const target = lockMetadataPath(lockPath)
      const crashed = `${target}.tmp-${deadPid()}-1`
      const inFlight = `${target}.tmp-${process.pid}-2`
      // A temp of a DIFFERENT target in the same directory: not this writer's.
      const other = path.join(dir, `run.lock.tmp-${deadPid()}-3`)
      const longAgo = new Date(Date.now() - 60 * 60 * 1000)
      for (const temp of [crashed, inFlight, other]) {
        await writeFile(temp, 'half-written sidecar')
        await utimes(temp, longAgo, longAgo)
      }

      // The next sidecar write is the sweep point: the crashed writer's temp
      // must go, while a live writer's temp and another target's temp stay.
      await seed(lockPath)

      expect(existsSync(crashed)).toBe(false)
      expect(existsSync(inFlight)).toBe(true)
      expect(existsSync(other)).toBe(true)
      expect(JSON.parse(await readFile(target, 'utf8')).pid).toBe(4242)
      expect((await readdir(dir)).sort()).toEqual(
        [
          path.basename(lockPath),
          path.basename(target),
          path.basename(inFlight),
          path.basename(other),
        ].sort()
      )
    } finally {
      await cleanup()
    }
  })
})
