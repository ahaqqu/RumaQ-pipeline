// CLI behaviour for the verifier task: status, dry-run (spends nothing), the
// append-only guard, both arms end to end over the fixtures, the cost gate and
// the report regeneration. Every call goes through an injected client/fetch.

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { Effect } from 'effect'
import { describe, expect, it } from 'vite-plus/test'

import type { ChatClient } from '../../src/util/openrouter.js'
import { runCli, type CliDeps } from './main.js'
import type { FetchLike } from './decision.js'
import { sha256, stableJson } from './store.js'
import { generateVerifierSamples, verifierReportFile, verifierRunFile } from './verifier-samples.js'
import { makeRepo } from './test-helpers.js'
import {
  DEFAULT_VERIFIER_PAIRS,
  makeVerifierRepo,
  verifierDump,
  writeVerifierLabels,
  type VerifierRepoFixture,
} from './verifier-test-helpers.js'

const GEMINI = 'google/gemini-3.8-flash'
const DECIDER = 'perplexity/pplx-decider-v1.2'

interface Io {
  out: string[]
  err: string[]
}

function io(): Io {
  return { out: [], err: [] }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function answerClient(answer = 'YES', cost = 0.0005): ChatClient {
  return {
    chat: () =>
      Effect.succeed({
        text: answer,
        model: GEMINI,
        finishReason: 'stop',
        usage: { promptTokens: 300, completionTokens: 1, cost },
      }),
  }
}

/** A client that fails the test if a paid call is attempted. */
function forbiddenClient(): ChatClient {
  return {
    chat: () => {
      throw new Error('the CLI attempted a call on a path that must spend nothing')
    },
  }
}

function deciderFetch(choice = 'sama', cost = 0.0000026): FetchLike {
  return async () =>
    jsonResponse({
      model: 'perplexity/pplx-decider-v1.2-20261016',
      provider: 'Perplexity',
      answers: {
        verdict: {
          type: 'choice',
          choice,
          confidence: 0.99,
          probabilities: {
            sama: choice === 'sama' ? 0.99 : 0.01,
            beda: choice === 'sama' ? 0.01 : 0.99,
          },
        },
      },
      usage: { input_tokens: 131, output_tokens: 1, cost },
      id: 'gen-dec-fixture',
    })
}

function deps(root: string, output: Io, extra: Partial<CliDeps> = {}): CliDeps {
  return {
    root,
    stdout: (line) => output.out.push(line),
    stderr: (line) => output.err.push(line),
    now: () => new Date('2026-01-01T00:00:00.000Z'),
    clock: (() => {
      let now = 1_000
      return () => (now += 25)
    })(),
    hasKey: () => {
      throw new Error('the CLI read the key on a path that must not')
    },
    ...extra,
  }
}

function withRepo(run: (repo: VerifierRepoFixture) => Promise<void>): Promise<void> {
  const repo = makeVerifierRepo()
  return run(repo).finally(() => repo.cleanup())
}

describe('verifier CLI status', () => {
  it('prints the frozen sample, the zero-label counts and the missing report', async () => {
    await withRepo(async (repo) => {
      const output = io()
      const code = await runCli(['status'], deps(repo.root, output))
      expect(code).toBe(0)
      const text = output.out.join('\n')
      expect(text).toContain('verifier samples: v1 (4 pending pairs, snapshot 2026-01-01')
      expect(text).toContain('pairs                    2 identity + 2 self-pair controls')
      expect(text).toContain('labels                   0 decided row(s)')
      expect(text).toContain('10 model-produced verdict(s), not labels')
      expect(text).toContain('owner labels             none committed (needs labels first)')
      expect(text).toContain('integrity: ok')
      expect(text).toContain('verifier  0 run(s)')
      expect(text).toContain('verifier report: benchmarks/verifier/report.md (missing')
    })
  })

  it('says how to freeze the sample when it is absent', async () => {
    const repo = makeRepo()
    try {
      const output = io()
      const code = await runCli(['status'], deps(repo.root, output))
      expect(code).toBe(0)
      const text = output.out.join('\n')
      expect(text).toContain('verifier samples: missing under benchmarks/verifier/samples/')
      expect(text).not.toContain('verifier samples: v1')
    } finally {
      repo.cleanup()
    }
  })
})

describe('verifier CLI dry-run', () => {
  it('prints the plan, spends nothing, reads no key and writes nothing', async () => {
    await withRepo(async (repo) => {
      const output = io()
      const code = await runCli(
        ['run', '--task', 'verifier', '--arm', 'production-gemini', '--model', GEMINI, '--dry-run'],
        deps(repo.root, output, { chatClient: forbiddenClient() })
      )
      expect(code).toBe(0)
      const text = output.out.join('\n')
      expect(text).toContain('plan: verifier · production-gemini · google/gemini-3.8-flash')
      expect(text).toContain('samples: v1 · 4 frozen pairs (2 identity + 2 self-pair controls)')
      expect(text).toContain('calls: 4 (one attempt each; hard cap 4)')
      expect(text).toContain('spend: first 10 calls measured')
      expect(text).toContain('dry run: no network, no key read, nothing written.')
      expect(existsSync(verifierRunFile(repo.root, 'google-gemini-3-8-flash'))).toBe(false)
    })
  })

  it('refuses a cap below the frozen plan before any call', async () => {
    await withRepo(async (repo) => {
      const output = io()
      const code = await runCli(
        [
          'run',
          '--task',
          'verifier',
          '--arm',
          'production-gemini',
          '--model',
          GEMINI,
          '--max-calls',
          '2',
        ],
        deps(repo.root, output, { chatClient: forbiddenClient() })
      )
      expect(code).toBe(1)
      expect(output.err.join('\n')).toContain('plans 4 calls but --max-calls is 2')
    })
  })
})

describe('verifier CLI run', () => {
  it('runs the production arm once, writes one file and refuses to overwrite it', async () => {
    await withRepo(async (repo) => {
      const first = io()
      const code = await runCli(
        ['run', '--task', 'verifier', '--arm', 'production-gemini', '--model', GEMINI],
        deps(repo.root, first, { chatClient: answerClient() })
      )
      expect(code).toBe(0)
      const text = first.out.join('\n')
      expect(text).toContain('run: verifier · production-gemini · google/gemini-3.8-flash')
      expect(text).toContain('calls 4/4 ok · verdicts yes 4 / no 0 / unresolved 0')
      expect(text).toContain('run: wrote benchmarks/verifier/runs/google-gemini-3-8-flash.json')
      const file = verifierRunFile(repo.root, 'google-gemini-3-8-flash')
      expect(existsSync(file)).toBe(true)
      const run = JSON.parse(readFileSync(file, 'utf8')) as {
        schema: number
        task: string
        arm: string
        records: Array<{ id: string; verdict: string; rawResponse: string }>
        samples: { version: number; manifestHash: string }
      }
      expect(run).toMatchObject({ schema: 1, task: 'verifier', arm: 'production-gemini' })
      expect(run.samples.version).toBe(1)
      expect(run.records.map((record) => record.id)).toEqual(['p001', 'p002', 'p003', 'p004'])
      expect(run.records[0]).toMatchObject({ verdict: 'yes', rawResponse: 'YES' })

      const second = io()
      const refused = await runCli(
        ['run', '--task', 'verifier', '--arm', 'production-gemini', '--model', GEMINI],
        deps(repo.root, second, { chatClient: answerClient() })
      )
      expect(refused).toBe(1)
      expect(second.err.join('\n')).toContain('refusing to overwrite')

      const forced = io()
      const overwritten = await runCli(
        ['run', '--task', 'verifier', '--arm', 'production-gemini', '--model', GEMINI, '--force'],
        deps(repo.root, forced, { chatClient: answerClient('NO') })
      )
      expect(overwritten).toBe(0)
      expect(forced.err.join('\n')).toContain('warning: overwriting')
      expect(forced.out.join('\n')).toContain('verdicts yes 0 / no 4')
    })
  })

  it('runs the decider arm through the decisions transport', async () => {
    await withRepo(async (repo) => {
      const output = io()
      const code = await runCli(
        ['run', '--task', 'verifier', '--arm', 'decider', '--model', DECIDER],
        deps(repo.root, output, { decisionFetch: deciderFetch('beda') })
      )
      expect(code).toBe(0)
      const text = output.out.join('\n')
      expect(text).toContain('run: verifier · decider · perplexity/pplx-decider-v1.2')
      expect(text).toContain('verdicts yes 0 / no 4 / unresolved 0')
      const file = verifierRunFile(repo.root, 'perplexity-pplx-decider-v1-2')
      const run = JSON.parse(readFileSync(file, 'utf8')) as {
        transport: string
        generation: unknown
        records: Array<{ verdict: string; confidence: number }>
      }
      expect(run.transport).toBe('decisions')
      expect(run.generation).toBeNull()
      expect(run.records[0]!.confidence).toBeCloseTo(0.99, 10)
    })
  })

  it('writes no run file when the spend gate trips', async () => {
    const repo = makeVerifierRepo({
      pairs: Array.from({ length: 12 }, (_, index) => ({
        itemName: `Produk A ${index}`,
        entryName: `Produk B ${index}`,
        itemStore: 'yogya',
        entryStore: 'alfamart',
        reason: 'price_ratio',
        matchMethod: 'embedding',
      })),
    })
    try {
      const output = io()
      const code = await runCli(
        ['run', '--task', 'verifier', '--arm', 'production-gemini', '--model', GEMINI],
        deps(repo.root, output, { chatClient: answerClient('YES', 0.07) })
      )
      expect(code).toBe(1)
      expect(output.err.join('\n')).toContain('spend gate tripped')
      expect(output.err.join('\n')).toContain('projecting $0.8400')
      expect(existsSync(verifierRunFile(repo.root, 'google-gemini-3-8-flash'))).toBe(false)
    } finally {
      repo.cleanup()
    }
  })
})

describe('verifier CLI report', () => {
  it('renders both arms and says the report is up to date in status', async () => {
    await withRepo(async (repo) => {
      for (const [arm, model, extra] of [
        ['production-gemini', GEMINI, { chatClient: answerClient() }],
        ['decider', DECIDER, { decisionFetch: deciderFetch('beda') }],
      ] as const) {
        const output = io()
        expect(
          await runCli(
            ['run', '--task', 'verifier', '--arm', arm, '--model', model],
            deps(repo.root, output, extra)
          )
        ).toBe(0)
      }
      const output = io()
      const code = await runCli(['report', '--task', 'verifier'], deps(repo.root, output))
      expect(code).toBe(0)
      expect(output.out.join('\n')).toContain('report: wrote benchmarks/verifier/report.md')
      const markdown = readFileSync(verifierReportFile(repo.root), 'utf8')
      expect(markdown).toContain('# Verifier shadow report')
      expect(markdown).toContain('Agreement, not accuracy')
      expect(markdown).toContain('SEDAAP Kecap Manis Pouch 250g')
      expect(markdown).toContain('| `production-gemini` |')
      expect(markdown).toContain('| `decider` |')

      const status = io()
      expect(await runCli(['status'], deps(repo.root, status))).toBe(0)
      const text = status.out.join('\n')
      expect(text).toContain('verifier  2 run(s): production-gemini')
      expect(text).toContain('verifier report: benchmarks/verifier/report.md (up to date)')

      // Regenerating the report is byte-identical: nothing depends on a clock.
      const first = readFileSync(verifierReportFile(repo.root), 'utf8')
      expect(await runCli(['report', '--task', 'verifier'], deps(repo.root, io()))).toBe(0)
      expect(readFileSync(verifierReportFile(repo.root), 'utf8')).toBe(first)
    })
  })

  it('refuses --baseline for the verifier report', async () => {
    await withRepo(async (repo) => {
      const output = io()
      const code = await runCli(
        ['report', '--task', 'verifier', '--baseline', 'x'],
        deps(repo.root, output)
      )
      expect(code).toBe(2)
      expect(output.err.join('\n')).toContain('--baseline does not apply to --task verifier')
    })
  })

  it('scores the report against the owner labels and honours --labels', async () => {
    await withRepo(async (repo) => {
      for (const [arm, model, extra] of [
        ['production-gemini', GEMINI, { chatClient: answerClient() }],
        ['decider', DECIDER, { decisionFetch: deciderFetch('beda') }],
      ] as const) {
        expect(
          await runCli(
            ['run', '--task', 'verifier', '--arm', arm, '--model', model],
            deps(repo.root, io(), extra)
          )
        ).toBe(0)
      }
      const labelFile = writeVerifierLabels(repo.root, repo.samples, {
        verdicts: { p001: 'different', p002: 'same' },
      })
      const output = io()
      expect(await runCli(['report', '--task', 'verifier'], deps(repo.root, output))).toBe(0)
      const markdown = readFileSync(verifierReportFile(repo.root), 'utf8')
      expect(markdown).toContain('## Accuracy')
      expect(markdown).toContain('**Labels: 2 owner labels**')
      expect(markdown).toContain('Keep `production-gemini` on prompt v2 (owner decision, #88)')
      expect(markdown).toContain('### Revisit triggers')
      expect(markdown).toContain('match_review_items` still holds 4 pending / 0 decided')

      const status = io()
      expect(await runCli(['status'], deps(repo.root, status))).toBe(0)
      const statusText = status.out.join('\n')
      expect(statusText).toContain('owner labels             2 in labels/2026-01-01.json')
      expect(statusText).toContain('verifier report: benchmarks/verifier/report.md (up to date)')

      // --labels resolves against the bench working directory (the repo root)
      // and overrides the newest committed file.
      const override = path.join(repo.root, 'override-labels.json')
      writeFileSync(override, readFileSync(labelFile))
      expect(
        await runCli(['report', '--task', 'verifier', '--labels', override], deps(repo.root, io()))
      ).toBe(0)
      expect(readFileSync(verifierReportFile(repo.root), 'utf8')).toContain(
        '`override-labels.json`'
      )

      // A file pinned to another sample is refused before it can score anything.
      const broken = JSON.parse(readFileSync(labelFile, 'utf8')) as {
        sampleManifestSha256: string
      }
      broken.sampleManifestSha256 = `sha256:${'a'.repeat(64)}`
      const brokenFile = path.join(repo.root, 'broken-labels.json')
      writeFileSync(brokenFile, JSON.stringify(broken))
      const mismatch = io()
      const code = await runCli(
        ['report', '--task', 'verifier', '--labels', brokenFile],
        deps(repo.root, mismatch)
      )
      expect(code).toBe(1)
      expect(mismatch.err.join('\n')).toContain('pins sha256:')
      // The refused run wrote nothing: the previous report bytes survive.
      expect(readFileSync(verifierReportFile(repo.root), 'utf8')).toContain(
        '`override-labels.json`'
      )
    })
  })
})

describe('verifier CLI samples', () => {
  it('freezes a new sample from the D1 dump and refuses to redefine the version', async () => {
    const repo = makeRepo()
    try {
      const dumpPath = path.join(repo.root, 'd1-dump.json')
      writeFileSync(dumpPath, stableJson(verifierDump(DEFAULT_VERIFIER_PAIRS)))
      const out = path.join(repo.root, 'frozen')
      const output = io()
      const code = await runCli(
        ['samples', '--task', 'verifier', '--version', '1', '--source', dumpPath, '--out', out],
        deps(repo.root, output)
      )
      expect(code).toBe(0)
      const text = output.out.join('\n')
      expect(text).toContain('samples: wrote verifier v1')
      expect(text).toContain('2 identity + 2 self-pair controls (4 frozen pending pairs)')
      expect(existsSync(path.join(out, 'version.json'))).toBe(true)
      expect(existsSync(path.join(out, 'pairs.json'))).toBe(true)
      const manifest = JSON.parse(readFileSync(path.join(out, 'version.json'), 'utf8')) as {
        hashes: { pairs: string }
        source: { query: string }
      }
      expect(manifest.hashes.pairs).toMatch(/^sha256:[0-9a-f]{64}$/)
      expect(manifest.source.query).toContain('FROM match_review_items')

      const again = io()
      const refused = await runCli(
        ['samples', '--task', 'verifier', '--version', '1', '--source', dumpPath, '--out', out],
        deps(repo.root, again)
      )
      expect(refused).toBe(1)
      expect(again.err.join('\n')).toContain('samples v1 is sealed')
    } finally {
      repo.cleanup()
    }
  })

  it('writes the exact committed-shaped manifest hash for the pairs bytes', async () => {
    const repo = makeRepo()
    try {
      const dumpPath = path.join(repo.root, 'd1-dump.json')
      writeFileSync(dumpPath, stableJson(verifierDump()))
      const out = path.join(repo.root, 'frozen')
      expect(
        await runCli(
          ['samples', '--task', 'verifier', '--version', '1', '--source', dumpPath, '--out', out],
          deps(repo.root, io())
        )
      ).toBe(0)
      const pairs = readFileSync(path.join(out, 'pairs.json'))
      const manifest = JSON.parse(readFileSync(path.join(out, 'version.json'), 'utf8')) as {
        hashes: { pairs: string }
      }
      expect(manifest.hashes.pairs).toBe(`sha256:${sha256(pairs)}`)
    } finally {
      repo.cleanup()
    }
  })
})

describe('verifier CLI argument errors', () => {
  it('exits 2 for a missing arm or a bad budget', async () => {
    const output = io()
    expect(
      await runCli(['run', '--task', 'verifier', '--model', GEMINI], {
        root: process.cwd(),
        stdout: (line) => output.out.push(line),
        stderr: (line) => output.err.push(line),
      })
    ).toBe(2)
    expect(output.err.join('\n')).toContain('--task verifier needs --arm')

    const second = io()
    expect(
      await runCli(
        [
          'run',
          '--task',
          'verifier',
          '--arm',
          'production-gemini',
          '--model',
          GEMINI,
          '--budget-usd',
          '0',
        ],
        {
          root: process.cwd(),
          stdout: (line) => second.out.push(line),
          stderr: (line) => second.err.push(line),
        }
      )
    ).toBe(2)
    expect(second.err.join('\n')).toContain('--budget-usd must be a positive USD amount')
  })
})

describe('verifier samples generation helper', () => {
  it('is deterministic for the same dump and created timestamp', () => {
    const repo = makeRepo()
    try {
      const repoRoot = repo.root
      const dumpPath = path.join(repoRoot, 'd1-dump.json')
      writeFileSync(dumpPath, stableJson(verifierDump()))
      const first = generateVerifierSamples({
        root: repoRoot,
        version: 1,
        sourcePath: dumpPath,
        created: '2026-01-01T00:00:00.000Z',
        outDir: path.join(repoRoot, 'a'),
      })
      const second = generateVerifierSamples({
        root: repoRoot,
        version: 1,
        sourcePath: dumpPath,
        created: '2026-01-01T00:00:00.000Z',
        outDir: path.join(repoRoot, 'b'),
      })
      expect(first.files).toEqual(second.files)
    } finally {
      repo.cleanup()
    }
  })
})
