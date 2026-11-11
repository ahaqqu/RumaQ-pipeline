// The atomic writer's cleanup half (issue #91): a `<file>.tmp-<pid>-<ts>` that
// a crash left beside the target is removed by the next write of that SAME
// file, a live writer's temp is never touched, and another target's temp in the
// same directory is none of this writer's business.
//
// Real files, real liveness (`process.pid` is the live writer).

import { existsSync } from 'node:fs'
import { readFile, readdir, utimes, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { describe, expect, it } from 'vite-plus/test'

import { atomicTempPath, STALE_ATOMIC_TEMP_MS } from '../../src/util/atomic-temp.js'
import { writeFileAtomic, writeFileAtomicParts } from '../../src/util/io.js'
import { deadPid } from '../support/dead-pid.js'
import { tempStateDir } from '../support/temp-dir.js'

function aged(): Date {
  return new Date(Date.now() - STALE_ATOMIC_TEMP_MS - 60_000)
}

describe('writeFileAtomic', () => {
  it('publishes the pieces as one file and leaves no temp behind', async () => {
    const dir = await tempStateDir('rumaq-io')
    const file = path.join(dir, 'state.json')

    await writeFileAtomicParts(file, ['{"a":', '1', '}'])
    expect(await readFile(file, 'utf8')).toBe('{"a":1}')
    expect(await readdir(dir)).toEqual(['state.json'])
  })

  it('sweeps the temp a crashed writer left for the same file', async () => {
    const dir = await tempStateDir('rumaq-io')
    const file = path.join(dir, 'state.json')
    await writeFileAtomic(file, '{"before":true}')
    const crashLeftover = path.join(dir, `${path.basename(file)}.tmp-${deadPid()}-1`)
    await writeFile(crashLeftover, '{"half":')
    await utimes(crashLeftover, aged(), aged())

    await writeFileAtomic(file, '{"after":true}')

    expect(existsSync(crashLeftover)).toBe(false)
    expect(await readFile(file, 'utf8')).toBe('{"after":true}')
    expect(await readdir(dir)).toEqual(['state.json'])
  })

  it('keeps a live writer’s temp while writing the same file', async () => {
    const dir = await tempStateDir('rumaq-io')
    const file = path.join(dir, 'state.json')
    // This process is alive and could be between a temp write and its rename.
    const inFlight = path.join(dir, `${path.basename(file)}.tmp-${process.pid}-1`)
    await writeFile(inFlight, 'a save in flight')
    await utimes(inFlight, aged(), aged())

    await writeFileAtomic(file, '{"next":true}')

    expect(await readFile(inFlight, 'utf8')).toBe('a save in flight')
    expect(await readFile(file, 'utf8')).toBe('{"next":true}')
  })

  it('never touches a temp that belongs to another target', async () => {
    const dir = await tempStateDir('rumaq-io')
    const file = path.join(dir, 'state.json')
    const otherTemp = atomicTempPath(path.join(dir, 'catalog.json'), deadPid(), 1)
    await writeFile(otherTemp, 'catalog save')
    await utimes(otherTemp, aged(), aged())

    await writeFileAtomic(file, '{}')

    expect(existsSync(otherTemp)).toBe(true)
    expect((await readdir(dir)).sort()).toEqual([path.basename(otherTemp), 'state.json'].sort())
  })
})
