// The atomic-write temp sweep (issue #91): which `<target>.tmp-<pid>-<ts>`
// siblings a writer may delete before writing its target.
//
// Real files in a temp state dir and REAL liveness (no fake seam): the central
// property — a live writer's temp is never deleted — is proven against the real
// `process.kill(pid, 0)`, using this test process as the live writer.

import { lstat, lutimes, mkdir, readdir, symlink, utimes, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { describe, expect, it } from 'vite-plus/test'

import {
  atomicTempPath,
  pruneStaleAtomicTemps,
  STALE_ATOMIC_TEMP_MS,
} from '../../src/util/atomic-temp.js'
import { deadPid } from '../support/dead-pid.js'
import { tempStateDir } from '../support/temp-dir.js'

/** An mtime old enough that only the writer's liveness can keep the temp. */
function aged(): Date {
  return new Date(Date.now() - STALE_ATOMIC_TEMP_MS - 60_000)
}

/** Write `<file>.tmp-<pid>-1`, aged past the bound, and return its path. */
async function seedTemp(file: string, pid: number, content = 'half-written'): Promise<string> {
  const temp = atomicTempPath(file, pid, 1)
  await writeFile(temp, content)
  await utimes(temp, aged(), aged())
  return temp
}

async function entries(dir: string): Promise<string[]> {
  return (await readdir(dir)).sort()
}

describe('atomicTempPath', () => {
  it('names the temp from the target, the writer pid and a timestamp', () => {
    expect(atomicTempPath('/state/novelty.json', 7, 99)).toBe('/state/novelty.json.tmp-7-99')
    const now = atomicTempPath('/state/novelty.json')
    expect(now.startsWith(`/state/novelty.json.tmp-${process.pid}-`)).toBe(true)
    expect(now.length).toBeGreaterThan(`/state/novelty.json.tmp-${process.pid}-`.length)
  })
})

describe('pruneStaleAtomicTemps', () => {
  it('removes the temp a dead writer left for this target', async () => {
    const dir = await tempStateDir('rumaq-atomic-temp')
    const file = path.join(dir, 'novelty.json')
    const crashLeftover = await seedTemp(file, deadPid())

    const removed = await pruneStaleAtomicTemps(file)

    expect(removed).toEqual([crashLeftover])
    expect(await entries(dir)).toEqual([])
  })

  it('keeps a live writer’s temp even when it is older than the bound', async () => {
    const dir = await tempStateDir('rumaq-atomic-temp')
    const file = path.join(dir, 'novelty.json')
    // This test process is the live writer: the sweep must not pull a temp
    // from under a save that is between its write and its rename.
    const inFlight = await seedTemp(file, process.pid)

    const removed = await pruneStaleAtomicTemps(file)

    expect(removed).toEqual([])
    expect(await entries(dir)).toEqual([path.basename(inFlight)])
  })

  it('keeps a young temp even when its writer is gone', async () => {
    const dir = await tempStateDir('rumaq-atomic-temp')
    const file = path.join(dir, 'novelty.json')
    // No utimes: the temp is as young as a save still in flight, so the age
    // bound alone keeps it — the pid is not even consulted.
    const young = atomicTempPath(file, deadPid(), 1)
    await writeFile(young, 'young but orphaned')

    expect(await pruneStaleAtomicTemps(file)).toEqual([])
    expect(await entries(dir)).toEqual([path.basename(young)])
  })

  it('never touches a temp that belongs to another target', async () => {
    const dir = await tempStateDir('rumaq-atomic-temp')
    const file = path.join(dir, 'novelty.json')
    const other = path.join(dir, 'catalog.json')
    const sameDirOtherTarget = await seedTemp(other, deadPid())
    // A prefix collision is not ownership either: `novelty.json.bak`'s temp
    // does not belong to `novelty.json`.
    const prefixed = await seedTemp(path.join(dir, 'novelty.json.bak'), deadPid())

    expect(await pruneStaleAtomicTemps(file)).toEqual([])
    expect(await entries(dir)).toEqual(
      [path.basename(sameDirOtherTarget), path.basename(prefixed)].sort()
    )
  })

  it('only removes entries it can attribute to an atomic writer', async () => {
    const dir = await tempStateDir('rumaq-atomic-temp')
    const file = path.join(dir, 'novelty.json')
    // Not the writer's shape: no `<pid>-<ts>` tail, a bare infix, non-numeric.
    const handMade = path.join(dir, 'novelty.json.tmp-backup')
    const bare = path.join(dir, 'novelty.json.tmp-')
    const nonNumeric = path.join(dir, 'novelty.json.tmp-pid-1')
    // The shape, but a directory: never ours to remove.
    const directory = path.join(dir, `novelty.json.tmp-${deadPid()}-2`)
    await writeFile(handMade, 'hand-made')
    await writeFile(bare, 'bare')
    await writeFile(nonNumeric, 'non-numeric')
    await mkdir(directory)
    for (const candidate of [handMade, bare, nonNumeric, directory]) {
      await utimes(candidate, aged(), aged())
    }

    expect(await pruneStaleAtomicTemps(file)).toEqual([])
    expect(await entries(dir)).toEqual(
      [handMade, bare, nonNumeric, directory].map((candidate) => path.basename(candidate)).sort()
    )
  })

  it('never follows or removes a symlink named like one of its temps', async () => {
    const dir = await tempStateDir('rumaq-atomic-temp')
    const file = path.join(dir, 'novelty.json')
    const real = path.join(dir, 'outside.txt')
    await writeFile(real, 'not a temp')
    const link = path.join(dir, `novelty.json.tmp-${deadPid()}-1`)
    await symlink(real, link)
    // Age BOTH entries: `stat` would read the link's TARGET here, so an
    // implementation that follows links sees an old regular file and removes
    // it. `lstat` sees a symlink and leaves it alone.
    await utimes(real, aged(), aged())
    await lutimes(link, aged(), aged())

    expect(await pruneStaleAtomicTemps(file)).toEqual([])
    expect((await lstat(link)).isSymbolicLink()).toBe(true)
    expect(await entries(dir)).toEqual([path.basename(link), path.basename(real)].sort())
  })

  it('treats a missing directory as nothing to sweep', async () => {
    const dir = await tempStateDir('rumaq-atomic-temp')
    expect(await pruneStaleAtomicTemps(path.join(dir, 'missing', 'novelty.json'))).toEqual([])
  })

  it('honours the clock and liveness seams', async () => {
    const dir = await tempStateDir('rumaq-atomic-temp')
    const file = path.join(dir, 'novelty.json')
    const fresh = atomicTempPath(file, 4242, 1)
    await writeFile(fresh, 'fresh mtime')

    // A future "now" makes the fresh temp old enough: with a dead 4242 it goes.
    const later = Date.now() + STALE_ATOMIC_TEMP_MS + 60_000
    expect(await pruneStaleAtomicTemps(file, { now: later, isAlive: () => false })).toEqual([fresh])

    // A live writer is kept whatever the clock says.
    const again = await seedTemp(file, 4242)
    expect(await pruneStaleAtomicTemps(file, { isAlive: () => true })).toEqual([])
    expect(await entries(dir)).toEqual([path.basename(again)])
  })
})
