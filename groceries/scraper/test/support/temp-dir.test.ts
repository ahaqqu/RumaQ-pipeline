// The tracked temp-state-dir helper (issue #70): the layers that make a leak
// impossible to miss and impossible to keep.
//
// What is asserted here is the part of the fix that lives in the suite itself —
// the dir is created under the run's TMPDIR, the per-test `afterEach` removes
// it, a file-scoped dir survives that sweep, and the process `exit` handler
// removes a dir the hooks never reached. The entrypoint layers (run-scoped
// TMPDIR, empty-TMPDIR assertion, startup sweep) are proven by
// scripts/test/tmp-dirs.sh, which runs this file through ./scripts/test.sh.

import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vite-plus/test'

import { liveTempDirs, releaseTempDirsSince, tempDirMark } from './temp-dir-registry.js'
import { tempStateDir, tempStateDirSync } from './temp-dir.js'

// Created before any test runs, like a `beforeAll` fixture shared by a whole
// file. The per-test cleanup must leave it alone (only `afterAll` removes it).
const fileScopedDir = tempStateDirSync('rumaq-helper-file-scope')

const registryTs = path.join(path.dirname(fileURLToPath(import.meta.url)), 'temp-dir-registry.ts')

/** The dir a test in the previous `it` created; the next `it` proves it is gone. */
let dirFromPreviousTest = ''

describe('tempStateDir', () => {
  it('creates a tracked dir under the run TMPDIR with the requested prefix', async () => {
    const dir = await tempStateDir('rumaq-helper-probe')
    dirFromPreviousTest = dir
    expect(existsSync(dir)).toBe(true)
    expect(path.dirname(dir)).toBe(path.resolve(tmpdir()))
    expect(path.basename(dir).startsWith('rumaq-helper-probe-')).toBe(true)
    expect(liveTempDirs()).toContain(dir)
  })

  it('removes the dir the previous test created', () => {
    expect(dirFromPreviousTest).not.toBe('')
    expect(existsSync(dirFromPreviousTest)).toBe(false)
    expect(liveTempDirs()).not.toContain(dirFromPreviousTest)
  })

  it('offers the same tracking on the synchronous path', () => {
    const dir = tempStateDirSync('rumaq-helper-sync-probe')
    expect(existsSync(dir)).toBe(true)
    expect(liveTempDirs()).toContain(dir)
  })

  it('leaves a file-scoped dir (a beforeAll fixture) for afterAll', () => {
    expect(existsSync(fileScopedDir)).toBe(true)
  })

  it('removes only the dirs created after a mark', async () => {
    const before = await tempStateDir('rumaq-helper-before-mark')
    const mark = tempDirMark()
    const after = await tempStateDir('rumaq-helper-after-mark')

    expect(releaseTempDirsSince(mark)).toEqual([after])
    expect(existsSync(after)).toBe(false)
    expect(existsSync(before)).toBe(true)
  })

  it('removes its dir from a plain process exit, with no test hooks at all', async () => {
    // A real child process, because the only honest way to test an `exit`
    // handler is to exit. It imports the registry directly: `temp-dir.js`
    // pulls in the test runner, which is not loadable outside it, and the
    // registry is the module that owns the handler.
    const scriptDir = await tempStateDir('rumaq-helper-exit-probe')
    const script = path.join(scriptDir, 'probe.ts')
    await writeFile(
      script,
      [
        `import { tempStateDir } from ${JSON.stringify(registryTs)}`,
        '',
        "const dir = await tempStateDir('rumaq-exit-probe')",
        'process.stdout.write(`${dir}\\n`)',
        '',
      ].join('\n'),
      'utf8'
    )
    const stdout = execFileSync('bun', [script], { encoding: 'utf8' })
    const childDir = stdout.trim().split('\n').pop() ?? ''

    expect(childDir.startsWith(path.join(path.resolve(tmpdir()), 'rumaq-exit-probe-'))).toBe(true)
    expect(existsSync(childDir)).toBe(false)
  })
})
