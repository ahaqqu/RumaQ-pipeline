// Run-lock metadata + stale-holder breaker tests (issue #54).
//
// Fake pids/kills/probes only: no real process is signalled and no real
// `flock` child is spawned. The one real filesystem path is a temp state dir
// (mkdtemp), which is exactly what the sidecar is.

import { openSync, closeSync } from 'node:fs'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { describe, expect, it } from 'vite-plus/test'

import {
  breakStaleRunLock,
  clearRunLockMetadata,
  clearRunLockMetadataSync,
  holdRunLockMetadata,
  isProcessAlive,
  lockMetadataPath,
  processHoldsLockFile,
  readRunLockMetadata,
  refreshRunLockLease,
  writeRunLockMetadata,
} from '../src/run-lock.js'

const NOW = Date.parse('2026-11-08T13:00:00Z')

async function tempLock(): Promise<{
  dir: string
  lockPath: string
  cleanup: () => Promise<void>
}> {
  const dir = await mkdtemp(path.join(tmpdir(), 'rumaq-lock-'))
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

  it('refreshes the lease for the owning pid only', async () => {
    const { lockPath, cleanup } = await tempLock()
    try {
      await seed(lockPath, { pid: 4242 })
      expect(await refreshRunLockLease(lockPath, 9999, 30 * 60 * 1000, () => NOW)).toBe(false)
      expect((await readRunLockMetadata(lockPath))!.leaseUntilMs).toBe(NOW + 90 * 60 * 1000)
      expect(
        await refreshRunLockLease(lockPath, 4242, 30 * 60 * 1000, () => NOW + 90 * 60 * 1000)
      ).toBe(true)
      expect((await readRunLockMetadata(lockPath))!.leaseUntilMs).toBe(
        NOW + 90 * 60 * 1000 + 30 * 60 * 1000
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
