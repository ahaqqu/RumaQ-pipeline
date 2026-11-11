// The fresh-clone proof: `status`, a vision `--dry-run` and a decision
// `--dry-run` must work on a checkout that has nothing but git — no `$TMPDIR`
// cache, no lab fetch, no `OPEN_ROUTER_KEY`. Before the pages were committed, the only copy lived in
// /tmp/ocr-pages and this test could not pass.
//
// It runs the REAL committed sample set (the repo root, not a fixture), so a
// missing page, a drifted manifest or a reintroduced fetch step fails here.
// `scripts/github/ci.sh` repeats the same commands through `bench.sh` with an
// empty TMPDIR and no key.

import { readdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vite-plus/test'

import { tempStateDirSync } from '../../test/support/temp-dir.js'
import { runCli, type CliDeps } from './main.js'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')
const MODEL = 'google/gemini-3.8-flash'

interface Io {
  out: string[]
  err: string[]
}

function io(): Io {
  return { out: [], err: [] }
}

function deps(output: Io): CliDeps {
  return {
    root: repoRoot,
    stdout: (line) => output.out.push(line),
    stderr: (line) => output.err.push(line),
    // Neither command may resolve a key; if one does, fail loudly.
    hasKey: () => {
      throw new Error('a fresh-clone offline command must not read OPEN_ROUTER_KEY')
    },
  }
}

describe('fresh clone', () => {
  it('runs status and a vision dry-run with an empty TMPDIR and no key', async () => {
    // Create the empty dir BEFORE overriding TMPDIR (the helper itself uses it).
    const emptyTmp = tempStateDirSync('rumaq-fresh-clone')
    const previousTmp = process.env.TMPDIR
    const previousKey = process.env.OPEN_ROUTER_KEY
    process.env.TMPDIR = emptyTmp
    delete process.env.OPEN_ROUTER_KEY
    try {
      const status = io()
      expect(await runCli(['status'], deps(status))).toBe(0)
      const statusText = status.out.join('\n')
      expect(statusText).toContain('runs:')
      expect(statusText).toContain('integrity: ok')
      expect(statusText).toContain('vision pages             10/10 verified')
      expect(statusText).toContain('No network call; no key read.')

      const dry = io()
      expect(
        await runCli(['run', '--task', 'vision', '--model', MODEL, '--dry-run'], deps(dry))
      ).toBe(0)
      const dryText = dry.out.join('\n')
      expect(dryText).toContain('samples: v1')
      expect(dryText).toContain('pages: 10/10 verified')
      expect(dryText).toContain('benchmarks/samples/vision')
      expect(dryText).toContain('calls: 10 (no retries)')
      expect(dryText).toContain('dry run: no network, no key read, nothing written.')

      // The decision plan reads the committed samples and the run store. v4 is
      // unmeasured (the re-measure is blocked: no model key in this checkout), so the plan is a NEW run (no overwrite
      // guard) while the v1/v2 archives are history the report reads, never a
      // reason to refuse the plan.
      const decision = io()
      expect(
        await runCli(
          ['run', '--task', 'decision', '--model', 'perplexity/pplx-decider-v1.2', '--dry-run'],
          deps(decision)
        )
      ).toBe(0)
      const decisionText = decision.out.join('\n')
      expect(decisionText).toContain('samples: v4')
      expect(decisionText).toContain('taxonomy v0.5')
      expect(decisionText).toContain('names: 500 sampled + 60 gold = 541 distinct calls')
      expect(decisionText).toContain(
        'output: benchmarks/decisions/runs/perplexity-pplx-decider-v1-2.json (new)'
      )
      expect(decisionText).not.toContain('store: committed runs are')
      expect(decisionText).toContain('dry run: no network, no key read, nothing written.')

      // Neither command may populate or touch the temp dir: there is nothing
      // to fetch, so a fetch step would have to create something here.
      expect(readdirSync(emptyTmp)).toEqual([])
    } finally {
      if (previousTmp === undefined) delete process.env.TMPDIR
      else process.env.TMPDIR = previousTmp
      if (previousKey !== undefined) process.env.OPEN_ROUTER_KEY = previousKey
      rmSync(emptyTmp, { recursive: true, force: true })
    }
  })
})
