// CLI behaviour for the decision task: dry-run spends nothing, the append-only
// guard refuses an overwrite, --force warns and replaces, report regenerates
// byte-identically, and status verifies the samples offline. Every call goes
// through an injected fake fetch.

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { describe, expect, it } from 'vite-plus/test'

import { runCli, type CliDeps } from './main.js'
import type { FetchLike } from './decision.js'
import { decisionRunFile, decisionSupersededFile } from './decision-samples.js'
import { writeDecisionRun } from './decision-store.js'
import { stableJson } from './store.js'
import { decisionRunFixture, makeDecisionRepo } from './decision-test-helpers.js'

interface Io {
  out: string[]
  err: string[]
}

function io(): Io {
  return { out: [], err: [] }
}

function answer(choice: string): string {
  return JSON.stringify({
    model: 'perplexity/pplx-decider-v1.2-20261016',
    provider: 'Perplexity',
    answers: {
      kategori: { type: 'choice', choice, confidence: 0.91, probabilities: { [choice]: 0.91 } },
    },
    usage: { input_tokens: 1874, output_tokens: 1, cost: 0.0000036 },
    id: 'gen-dec-fixture',
  })
}

function answerFetch(choice = 'susu-uht'): FetchLike {
  return async () => new Response(answer(choice), { status: 200 })
}

/** A fetch that fails the test if a paid call is attempted. */
function forbiddenFetch(): FetchLike {
  return async () => {
    throw new Error('the CLI attempted a call on a path that must spend nothing')
  }
}

function deps(root: string, output: Io, extra: Partial<CliDeps> = {}): CliDeps {
  return {
    root,
    stdout: (line) => output.out.push(line),
    stderr: (line) => output.err.push(line),
    now: () => new Date('2026-01-01T00:00:00.000Z'),
    decisionClock: (() => {
      let now = 1_000
      return () => (now += 25)
    })(),
    ...extra,
  }
}

const MODEL = 'perplexity/pplx-decider-v1.2'

describe('decision CLI', () => {
  it('status verifies the decision samples with no key and no network', async () => {
    const repo = makeDecisionRepo()
    try {
      const output = io()
      const code = await runCli(
        ['status'],
        deps(repo.root, output, {
          hasKey: () => {
            throw new Error('status must not read the key')
          },
        })
      )
      expect(code).toBe(0)
      const text = output.out.join('\n')
      expect(text).toContain('decision samples: v1')
      expect(text).toContain('integrity: ok — 2 file hashes match version.json')
      expect(text).toContain('decision report:')
    } finally {
      repo.cleanup()
    }
  })

  it('dry-run prints the plan, spends nothing and writes nothing', async () => {
    const repo = makeDecisionRepo()
    try {
      const output = io()
      const code = await runCli(
        ['run', '--task', 'decision', '--model', MODEL, '--dry-run'],
        deps(repo.root, output, { decisionFetch: forbiddenFetch() })
      )
      expect(code).toBe(0)
      const text = output.out.join('\n')
      expect(text).toContain('plan: decision · perplexity/pplx-decider-v1.2')
      expect(text).toContain('calls: 3 (one attempt each')
      expect(text).toContain('dry run: no network, no key read, nothing written.')
      expect(existsSync(decisionRunFile(repo.root, 'perplexity-pplx-decider-v1-2'))).toBe(false)
    } finally {
      repo.cleanup()
    }
  })

  it('writes one run file, then refuses a second run without --force and replaces it with --force', async () => {
    const repo = makeDecisionRepo()
    try {
      const first = io()
      expect(
        await runCli(
          ['run', '--task', 'decision', '--model', MODEL],
          deps(repo.root, first, { decisionFetch: answerFetch() })
        )
      ).toBe(0)
      expect(first.out.join('\n')).toContain('calls 3/3 ok')
      expect(first.out.join('\n')).toContain('next: ./scripts/bench.sh report --task decision')
      const filePath = decisionRunFile(repo.root, 'perplexity-pplx-decider-v1-2')
      expect(existsSync(filePath)).toBe(true)
      const before = readFileSync(filePath, 'utf8')
      const parsed = JSON.parse(before) as { records: unknown[] }
      expect(parsed.records).toHaveLength(3)

      const refused = io()
      const code = await runCli(
        ['run', '--task', 'decision', '--model', MODEL],
        deps(repo.root, refused, { decisionFetch: answerFetch() })
      )
      expect(code).toBe(1)
      expect(refused.err.join('\n')).toContain('refusing to overwrite')
      expect(readFileSync(filePath, 'utf8')).toBe(before)

      const forced = io()
      expect(
        await runCli(
          ['run', '--task', 'decision', '--model', MODEL, '--force'],
          deps(repo.root, forced, { decisionFetch: answerFetch('beras') })
        )
      ).toBe(0)
      expect(forced.err.join('\n')).toContain('warning: overwriting')
      expect(readFileSync(filePath, 'utf8')).not.toBe(before)
    } finally {
      repo.cleanup()
    }
  })

  it('report regenerates the same bytes and never needs a key', async () => {
    const repo = makeDecisionRepo()
    try {
      expect(
        await runCli(
          ['run', '--task', 'decision', '--model', MODEL],
          deps(repo.root, io(), { decisionFetch: answerFetch() })
        )
      ).toBe(0)
      const reportPath = path.join(repo.root, 'benchmarks/decisions/report.md')
      const first = io()
      expect(
        await runCli(
          ['report', '--task', 'decision'],
          deps(repo.root, first, {
            hasKey: () => {
              throw new Error('report must not read the key')
            },
          })
        )
      ).toBe(0)
      expect(first.out.join('\n')).toContain('report: wrote benchmarks/decisions/report.md')
      const firstText = readFileSync(reportPath, 'utf8')
      expect(firstText).toContain(
        `\`runs/${MODEL.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}.json\``
      )
      expect(
        await runCli(
          ['report', '--task', 'decision'],
          deps(repo.root, io(), { hasKey: () => false })
        )
      ).toBe(0)
      expect(readFileSync(reportPath, 'utf8')).toBe(firstText)

      const stdout = io()
      expect(
        await runCli(['report', '--task', 'decision', '--out', '-'], deps(repo.root, stdout))
      ).toBe(0)
      expect(stdout.out.join('\n')).toContain('# Decision benchmark report')
    } finally {
      repo.cleanup()
    }
  })

  it('report refuses a baseline that is not a committed run', async () => {
    const repo = makeDecisionRepo()
    try {
      expect(
        await runCli(
          ['run', '--task', 'decision', '--model', MODEL],
          deps(repo.root, io(), { decisionFetch: answerFetch() })
        )
      ).toBe(0)
      const output = io()
      const code = await runCli(
        ['report', '--task', 'decision', '--baseline', 'not/a-model'],
        deps(repo.root, output)
      )
      expect(code).toBe(1)
      expect(output.err.join('\n')).toContain('is not a committed decision run')
    } finally {
      repo.cleanup()
    }
  })

  it('refuses a decision run when the samples are missing, before spending', async () => {
    const repo = makeDecisionRepo()
    try {
      rmSync(path.join(repo.root, 'benchmarks/decisions/samples/version.json'))
      const missing = io()
      const missingCode = await runCli(
        ['run', '--task', 'decision', '--model', MODEL],
        deps(repo.root, missing, { decisionFetch: forbiddenFetch() })
      )
      expect(missingCode).toBe(1)
      expect(missing.err.join('\n')).toContain('cannot read')
    } finally {
      repo.cleanup()
    }
  })

  it('flags the report stale when an archived run is missing from it', async () => {
    const repo = makeDecisionRepo()
    try {
      writeDecisionRun(repo.root, decisionRunFixture({ samples: repo.decision, model: 'a/active' }))
      const archived = decisionRunFixture({ samples: repo.decision, model: 'b/archived' })
      const archiveFile = decisionSupersededFile(
        repo.root,
        repo.decision.version,
        archived.modelSlug
      )
      mkdirSync(path.dirname(archiveFile), { recursive: true })
      writeFileSync(archiveFile, stableJson(archived))

      const reportPath = path.join(repo.root, 'benchmarks/decisions/report.md')
      // Naming the active run but not the archived one must be STALE: the
      // archive is part of the evidence the page renders.
      writeFileSync(reportPath, '# Decision benchmark report\n\n`runs/a-active.json`\n')
      const stale = io()
      expect(
        await runCli(
          ['status'],
          deps(repo.root, stale, {
            hasKey: () => {
              throw new Error('status must not read the key')
            },
          })
        )
      ).toBe(0)
      expect(stale.out.join('\n')).toContain('STALE')

      writeFileSync(
        reportPath,
        '# Decision benchmark report\n\n`runs/a-active.json`\n' +
          '`superseded/v1/b-archived.json`\n'
      )
      const fresh = io()
      expect(await runCli(['status'], deps(repo.root, fresh))).toBe(0)
      expect(fresh.out.join('\n')).toContain('(up to date)')
    } finally {
      repo.cleanup()
    }
  })
})
