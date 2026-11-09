// CLI behaviour: dry-run spends nothing (no client, no key read, no write),
// refusals cost zero calls, a live run writes exactly one file, and report /
// status work offline. Fake clients only — no network.

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { Effect } from 'effect'
import { describe, expect, it } from 'vite-plus/test'

import type { EmbeddingClient } from '../../src/match/embedding.js'
import type { ChatClient } from '../../src/util/openrouter.js'
import { runCli, type CliDeps } from './main.js'
import { runFile, writeJsonAtomic } from './store.js'
import type { VisionRun } from './types.js'
import { bumpSamples, makeRepo, visionRunFixture, writeRunFixture } from './test-helpers.js'

interface Io {
  out: string[]
  err: string[]
}

function io(): Io {
  return { out: [], err: [] }
}

function deps(root: string, output: Io, extra: Partial<CliDeps> = {}): CliDeps {
  return {
    root,
    stdout: (line) => output.out.push(line),
    stderr: (line) => output.err.push(line),
    ...extra,
  }
}

function fakeChat(calls: { count: number }): ChatClient {
  return {
    chat: () => {
      calls.count += 1
      return Effect.succeed({
        text: '[]',
        model: 'google/gemini-3.8-flash',
        finishReason: 'stop',
        usage: { promptTokens: 10, completionTokens: 0, cost: 0.0002 },
      })
    },
  }
}

function fakeEmbeddings(calls: { count: number }): EmbeddingClient {
  return {
    embed: ({ input }) => {
      calls.count += 1
      return Effect.succeed({
        vectors: input.map(() => [1, 0]),
        model: 'google/gemini-embedding-001',
        usage: { promptTokens: 10, completionTokens: 0, cost: 0.0002 },
      })
    },
  }
}

describe('dry runs', () => {
  it('prints the planned vision call count with zero network and no key read', async () => {
    const repo = makeRepo()
    try {
      const output = io()
      const calls = { count: 0 }
      const code = await runCli(
        [
          'run',
          '--task',
          'vision',
          '--model',
          'google/gemini-3.8-flash',
          '--dry-run',
          '--pages-dir',
          repo.pagesDir,
        ],
        deps(repo.root, output, {
          chatClient: fakeChat(calls),
          hasKey: () => {
            throw new Error('dry-run must not read the key')
          },
        })
      )
      expect(code).toBe(0)
      expect(calls.count).toBe(0)
      expect(output.out.join('\n')).toContain('calls: 2 (no retries)')
      expect(output.out.join('\n')).toContain('dry run: no network, no key read, nothing written.')
      expect(existsSync(runFile(repo.root, 'vision', 'google/gemini-3.8-flash'))).toBe(false)
    } finally {
      repo.cleanup()
    }
  })

  it('verifies the committed pages on a dry run with no --pages-dir', async () => {
    const repo = makeRepo()
    try {
      const output = io()
      const code = await runCli(
        ['run', '--task', 'vision', '--model', 'google/gemini-3.8-flash', '--dry-run'],
        deps(repo.root, output, {
          hasKey: () => {
            throw new Error('dry-run must not read the key')
          },
        })
      )
      expect(code).toBe(0)
      const text = output.out.join('\n')
      expect(text).toContain('pages: 2/2 verified')
      expect(text).toContain('benchmarks/samples/vision')
      expect(text).toContain('dry run: no network, no key read, nothing written.')
    } finally {
      repo.cleanup()
    }
  })

  it('fails a dry run loudly when a committed page byte changed', async () => {
    const repo = makeRepo()
    try {
      const page = repo.samples.pages[0]!
      const filePath = path.join(repo.root, ...page.path.split('/'))
      const bytes = readFileSync(filePath)
      bytes[0] = bytes[0]! ^ 0xff
      writeFileSync(filePath, bytes)
      const output = io()
      const code = await runCli(
        ['run', '--task', 'vision', '--model', 'google/gemini-3.8-flash', '--dry-run'],
        deps(repo.root, output)
      )
      expect(code).toBe(1)
      expect(output.err.join('\n')).toMatch(/does not match the frozen sample/)
    } finally {
      repo.cleanup()
    }
  })

  it('prints the planned embedding batch count (items + entries, batches of 100)', async () => {
    const repo = makeRepo()
    try {
      const output = io()
      const code = await runCli(
        ['run', '--task', 'embedding', '--model', 'google/gemini-embedding-001', '--dry-run'],
        deps(repo.root, output, { hasKey: () => false })
      )
      expect(code).toBe(0)
      expect(output.out.join('\n')).toContain('calls: 1 (no retries)')
    } finally {
      repo.cleanup()
    }
  })
})

describe('live runs', () => {
  it('writes exactly one vision run file and reports the totals', async () => {
    const repo = makeRepo()
    try {
      const output = io()
      const calls = { count: 0 }
      const code = await runCli(
        [
          'run',
          '--task',
          'vision',
          '--model',
          'google/gemini-3.8-flash',
          '--pages-dir',
          repo.pagesDir,
        ],
        deps(repo.root, output, { chatClient: fakeChat(calls) })
      )
      expect(code).toBe(0)
      expect(calls.count).toBe(2)
      expect(existsSync(runFile(repo.root, 'vision', 'google/gemini-3.8-flash'))).toBe(true)
      const text = output.out.join('\n')
      expect(text).toContain('pages 2/2 ok')
      expect(text).toContain('run: wrote benchmarks/runs/vision/google-gemini-3-8-flash.json')
      expect(text).toContain('next: ./scripts/bench.sh report')
      const written = JSON.parse(
        readFileSync(runFile(repo.root, 'vision', 'google/gemini-3.8-flash'), 'utf8')
      ) as { schema: number; pages: { rawReply?: string }[] }
      expect(written.schema).toBe(2)
      expect(written.pages.map((page) => page.rawReply)).toEqual(['[]', '[]'])
    } finally {
      repo.cleanup()
    }
  })

  it('writes ONE file per model AND reasoning setting, none overwriting the other', async () => {
    const repo = makeRepo()
    try {
      const output = io()
      const calls = { count: 0 }
      const base = ['run', '--task', 'vision', '--model', 'google/gemini-3.8-flash']
      const runDeps = deps(repo.root, output, { chatClient: fakeChat(calls) })
      expect(
        await runCli([...base, '--pages-dir', repo.pagesDir, '--reasoning', 'off'], runDeps)
      ).toBe(0)
      expect(
        await runCli([...base, '--pages-dir', repo.pagesDir, '--reasoning', 'low'], runDeps)
      ).toBe(0)
      expect(await runCli([...base, '--pages-dir', repo.pagesDir], runDeps)).toBe(0)
      expect(calls.count).toBe(6)

      const off = runFile(repo.root, 'vision', 'google/gemini-3.8-flash', { max_tokens: 0 })
      const low = runFile(repo.root, 'vision', 'google/gemini-3.8-flash', { effort: 'low' })
      const plain = runFile(repo.root, 'vision', 'google/gemini-3.8-flash')
      expect([off, low, plain].every((file) => existsSync(file))).toBe(true)
      expect(path.basename(off)).toBe('google-gemini-3-8-flash-reasoning-off.json')
      expect(path.basename(low)).toBe('google-gemini-3-8-flash-reasoning-low.json')
      expect(path.basename(plain)).toBe('google-gemini-3-8-flash.json')

      // The run file records the budget it sent; the default run records none.
      const recorded = (file: string) => JSON.parse(readFileSync(file, 'utf8')) as VisionRun
      expect(recorded(off).reasoning).toEqual({ max_tokens: 0 })
      expect(recorded(low).reasoning).toEqual({ effort: 'low' })
      expect(recorded(plain).reasoning).toBeUndefined()

      const text = output.out.join('\n')
      expect(text).toContain('reasoning off')
      expect(text).toContain('reasoning low')
      expect(text).toContain('reasoning default')
    } finally {
      repo.cleanup()
    }
  })

  it('refuses a second run of the same model AND setting without --force', async () => {
    const repo = makeRepo()
    try {
      const output = io()
      const calls = { count: 0 }
      const args = [
        'run',
        '--task',
        'vision',
        '--model',
        'google/gemini-3.8-flash',
        '--pages-dir',
        repo.pagesDir,
        '--reasoning',
        'off',
      ]
      const runDeps = deps(repo.root, output, { chatClient: fakeChat(calls) })
      expect(await runCli(args, runDeps)).toBe(0)
      const refused = io()
      expect(await runCli(args, deps(repo.root, refused, { chatClient: fakeChat(calls) }))).toBe(1)
      expect(calls.count).toBe(2)
      expect(refused.err.join('\n')).toMatch(/reasoning "off" already ran/)
    } finally {
      repo.cleanup()
    }
  })

  it('prints the reasoning setting in a dry run without spending', async () => {
    const repo = makeRepo()
    try {
      const output = io()
      const code = await runCli(
        [
          'run',
          '--task',
          'vision',
          '--model',
          'google/gemini-3.8-flash',
          '--reasoning',
          'off',
          '--dry-run',
          '--pages-dir',
          repo.pagesDir,
        ],
        deps(repo.root, output, {
          hasKey: () => {
            throw new Error('dry-run must not read the key')
          },
        })
      )
      expect(code).toBe(0)
      expect(output.out.join('\n')).toContain('reasoning: off')
      expect(output.out.join('\n')).toContain('reasoning-off.json (new)')
    } finally {
      repo.cleanup()
    }
  })

  it('writes one embedding run file', async () => {
    const repo = makeRepo()
    try {
      const output = io()
      const calls = { count: 0 }
      const code = await runCli(
        ['run', '--task', 'embedding', '--model', 'google/gemini-embedding-001'],
        deps(repo.root, output, { embeddingsClient: fakeEmbeddings(calls) })
      )
      expect(code).toBe(0)
      expect(calls.count).toBe(1)
      expect(existsSync(runFile(repo.root, 'embedding', 'google/gemini-embedding-001'))).toBe(true)
      expect(output.out.join('\n')).toContain('recall@1')
    } finally {
      repo.cleanup()
    }
  })

  it('refuses an existing model file without --force and makes no call', async () => {
    const repo = makeRepo()
    try {
      writeRunFixture(repo.root, 'vision', visionRunFixture({ model: 'google/gemini-3.8-flash' }))
      const output = io()
      const calls = { count: 0 }
      const code = await runCli(
        [
          'run',
          '--task',
          'vision',
          '--model',
          'google/gemini-3.8-flash',
          '--pages-dir',
          repo.pagesDir,
        ],
        deps(repo.root, output, { chatClient: fakeChat(calls) })
      )
      expect(code).toBe(1)
      expect(calls.count).toBe(0)
      expect(output.err.join('\n')).toMatch(/refusing to overwrite/)
    } finally {
      repo.cleanup()
    }
  })

  it('--force re-runs a same-version model AND says it is overwriting', async () => {
    const repo = makeRepo()
    try {
      writeRunFixture(repo.root, 'vision', visionRunFixture({ model: 'google/gemini-3.8-flash' }))
      const output = io()
      const calls = { count: 0 }
      const code = await runCli(
        [
          'run',
          '--task',
          'vision',
          '--model',
          'google/gemini-3.8-flash',
          '--force',
          '--pages-dir',
          repo.pagesDir,
        ],
        deps(repo.root, output, { chatClient: fakeChat(calls) })
      )
      expect(code).toBe(0)
      expect(calls.count).toBe(2)
      // The only destructive path in the store must announce itself.
      expect(output.err.join('\n')).toMatch(/warning: overwriting .*google-gemini-3-8-flash\.json/)
      expect(output.err.join('\n')).toMatch(/samples v1 is being replaced/)
    } finally {
      repo.cleanup()
    }
  })

  it('does not warn when the target is new', async () => {
    const repo = makeRepo()
    try {
      const output = io()
      const code = await runCli(
        [
          'run',
          '--task',
          'vision',
          '--model',
          'google/gemini-3.8-flash',
          '--pages-dir',
          repo.pagesDir,
        ],
        deps(repo.root, output, { chatClient: fakeChat({ count: 0 }) })
      )
      expect(code).toBe(0)
      expect(output.err.join('\n')).not.toMatch(/warning/)
    } finally {
      repo.cleanup()
    }
  })

  it('refuses a new model when the store is at another samples version', async () => {
    const repo = makeRepo()
    try {
      writeRunFixture(repo.root, 'vision', visionRunFixture({ model: 'google/gemini-3.8-flash' }))
      bumpSamples(repo.root, 2)
      const output = io()
      const calls = { count: 0 }
      const code = await runCli(
        [
          'run',
          '--task',
          'vision',
          '--model',
          'google/gemini-3.7-flash',
          '--force',
          '--pages-dir',
          repo.pagesDir,
        ],
        deps(repo.root, output, { chatClient: fakeChat(calls) })
      )
      expect(code).toBe(1)
      expect(calls.count).toBe(0)
      expect(output.err.join('\n')).toMatch(/run store is at samples v1/)
    } finally {
      repo.cleanup()
    }
  })

  it('fails before spending when OPEN_ROUTER_KEY is absent', async () => {
    const repo = makeRepo()
    try {
      const output = io()
      const code = await runCli(
        [
          'run',
          '--task',
          'vision',
          '--model',
          'google/gemini-3.8-flash',
          '--pages-dir',
          repo.pagesDir,
        ],
        deps(repo.root, output, { hasKey: () => false })
      )
      expect(code).toBe(1)
      expect(output.err.join('\n')).toMatch(/OPEN_ROUTER_KEY is not set/)
      expect(existsSync(runFile(repo.root, 'vision', 'google/gemini-3.8-flash'))).toBe(false)
    } finally {
      repo.cleanup()
    }
  })
})

describe('report and status', () => {
  it('status needs no key and makes no network call', async () => {
    const repo = makeRepo()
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
      expect(text).toContain('integrity: ok')
      expect(text).toContain('vision pages             2/2 verified')
      expect(text).toContain('No network call; no key read.')
    } finally {
      repo.cleanup()
    }
  })

  it('report renders to stdout with --out - and to a file otherwise', async () => {
    const repo = makeRepo()
    try {
      const stdout = io()
      const code = await runCli(['report', '--out', '-'], deps(repo.root, stdout))
      expect(code).toBe(0)
      expect(stdout.out.join('\n')).toContain('# Model benchmark report')

      const fileOut = path.join(repo.root, 'report.md')
      const silent = io()
      expect(await runCli(['report', '--out', fileOut], deps(repo.root, silent))).toBe(0)
      expect(readFileSync(fileOut, 'utf8')).toContain('No vision runs committed yet.')
    } finally {
      repo.cleanup()
    }
  })

  it('fails a corrupt run file with a clear message, not a TypeError', async () => {
    const repo = makeRepo()
    try {
      // Valid JSON, schema 1, but structurally incomplete — a bad merge or a
      // hand-edit. It must fail as a BenchError naming the field.
      writeJsonAtomic(path.join(repo.root, 'benchmarks', 'runs', 'embedding', 'handmade.json'), {
        schema: 1,
        task: 'embedding',
        model: 'handmade',
        modelSlug: 'handmade',
      })
      const output = io()
      expect(await runCli(['report', '--out', '-'], deps(repo.root, output))).toBe(1)
      const err = output.err.join('\n')
      expect(err).toMatch(/handmade\.json is not a schema-1\/schema-2 benchmark run/)
      // The field is named; before this guard the same file crashed with
      // `undefined is not an object (evaluating 'run.samples.version')`.
      expect(err).toMatch(/samples — Invalid key/)
      expect(err).toMatch(/append-only/)
    } finally {
      repo.cleanup()
    }
  })

  it('rejects a bad baseline without touching the store', async () => {
    const repo = makeRepo()
    try {
      const output = io()
      expect(await runCli(['report', '--baseline', 'nope/nope'], deps(repo.root, output))).toBe(1)
      expect(output.err.join('\n')).toMatch(/is not a committed run/)
    } finally {
      repo.cleanup()
    }
  })

  it('maps a usage mistake to exit code 2', async () => {
    const repo = makeRepo()
    try {
      const output = io()
      expect(await runCli(['run', '--task', 'vision'], deps(repo.root, output))).toBe(2)
      expect(output.err.join('\n')).toContain('--model is required')
      expect(await runCli(['nope'], deps(repo.root, output))).toBe(2)
    } finally {
      repo.cleanup()
    }
  })
})
