// CLI parsing: every accepted flag shape and every refusal, without running a
// command. A typo must fail here (exit 2) before it can reach a model or the
// run store.

import { describe, expect, it } from 'vite-plus/test'

import { DEFAULT_PAGES_DIR, DEFAULT_SAMPLES_OUT, parseCommand } from './args.js'
import { UsageError } from './store.js'

describe('run command', () => {
  it('parses the required flags and defaults', () => {
    expect(parseCommand(['run', '--task', 'vision', '--model', 'google/gemini-3.8-flash'])).toEqual(
      {
        kind: 'run',
        task: 'vision',
        model: 'google/gemini-3.8-flash',
        force: false,
        dryRun: false,
        pagesDir: null,
        reasoning: null,
        arm: null,
        maxCalls: null,
        budgetUsd: null,
      }
    )
  })

  it('parses --flag=value and boolean flags', () => {
    expect(
      parseCommand([
        'run',
        '--task=embedding',
        '--model=openai/text-embedding-3-small',
        '--force',
        '--dry-run',
        '--pages-dir=/tmp/pages',
      ])
    ).toEqual({
      kind: 'run',
      task: 'embedding',
      model: 'openai/text-embedding-3-small',
      force: true,
      dryRun: true,
      pagesDir: '/tmp/pages',
      reasoning: null,
      arm: null,
      maxCalls: null,
      budgetUsd: null,
    })
  })

  it('requires --task and --model', () => {
    expect(() => parseCommand(['run', '--model', 'x/y'])).toThrow(/--task is required/)
    expect(() => parseCommand(['run', '--task', 'vision'])).toThrow(/--model is required/)
  })

  it('refuses an unknown task', () => {
    expect(() => parseCommand(['run', '--task', 'ocr', '--model', 'x/y'])).toThrow(
      /--task must be "vision", "embedding", "decision" or "verifier"/
    )
  })

  it('maps --reasoning to the transport shape and defaults to unset', () => {
    const parse = (reasoning: string) =>
      parseCommand([
        'run',
        '--task',
        'vision',
        '--model',
        'google/gemini-3.8-flash',
        '--reasoning',
        reasoning,
      ])
    const reasoning = (command: ReturnType<typeof parseCommand>) => {
      if (command.kind !== 'run') throw new Error('expected a run command')
      return command.reasoning
    }
    expect(reasoning(parse('off'))).toEqual({ max_tokens: 0 })
    expect(reasoning(parse('low'))).toEqual({ effort: 'low' })
    expect(reasoning(parse('medium'))).toEqual({ effort: 'medium' })
    expect(reasoning(parse('high'))).toEqual({ effort: 'high' })
    // `--flag=value` is the same flag.
    expect(
      reasoning(
        parseCommand(['run', '--task=vision', '--model=google/gemini-3.8-flash', '--reasoning=off'])
      )
    ).toEqual({ max_tokens: 0 })
  })

  it('refuses a reasoning value the wire does not know', () => {
    const run = (reasoning: string) =>
      parseCommand(['run', '--task', 'vision', '--model', 'm', '--reasoning', reasoning])
    expect(() => run('none')).toThrow(/--reasoning must be one of off, low, medium, high/)
    expect(() => run('HIGH')).toThrow(/--reasoning must be one of off, low, medium, high/)
    expect(() => run('')).toThrow(/--reasoning must be one of off, low, medium, high/)
  })

  it('refuses --reasoning on an embedding run (no such field on that endpoint)', () => {
    expect(() =>
      parseCommand([
        'run',
        '--task',
        'embedding',
        '--model',
        'google/gemini-embedding-001',
        '--reasoning',
        'off',
      ])
    ).toThrow(/--reasoning applies only to --task vision/)
  })

  it('refuses a model id with whitespace', () => {
    expect(() => parseCommand(['run', '--task', 'vision', '--model', 'google/ gemini'])).toThrow(
      /must not contain whitespace/
    )
  })

  it('refuses an unknown flag instead of ignoring it', () => {
    expect(() =>
      parseCommand(['run', '--task', 'vision', '--model', 'x/y', '--turbo', '3'])
    ).toThrow(/unknown flag --turbo/)
  })

  it('refuses a value on a boolean flag', () => {
    expect(() =>
      parseCommand(['run', '--task', 'vision', '--model', 'x/y', '--force=yes'])
    ).toThrow(/boolean flag and takes no value/)
  })

  it('refuses a duplicated flag', () => {
    expect(() =>
      parseCommand(['run', '--task', 'vision', '--task', 'embedding', '--model', 'x/y'])
    ).toThrow(/--task given more than once/)
  })

  it('refuses a missing flag value', () => {
    expect(() => parseCommand(['run', '--task'])).toThrow(/--task needs a value/)
  })

  it('parses --task decision with the same shape and no reasoning', () => {
    expect(
      parseCommand(['run', '--task', 'decision', '--model', 'perplexity/pplx-decider-v1.2'])
    ).toEqual({
      kind: 'run',
      task: 'decision',
      model: 'perplexity/pplx-decider-v1.2',
      force: false,
      dryRun: false,
      pagesDir: null,
      reasoning: null,
      arm: null,
      maxCalls: null,
      budgetUsd: null,
    })
  })

  it('refuses --reasoning for a decision run (the endpoint has no such field)', () => {
    expect(() =>
      parseCommand([
        'run',
        '--task',
        'decision',
        '--model',
        'perplexity/pplx-decider-v1.2',
        '--reasoning',
        'low',
      ])
    ).toThrow(/--reasoning applies only to --task vision/)
  })
})

describe('report command', () => {
  it('parses a comma-separated baseline list and an output path', () => {
    expect(
      parseCommand([
        'report',
        '--baseline',
        'google/gemini-3.8-flash,google/gemini-embedding-001',
        '--out',
        'benchmarks/report.md',
      ])
    ).toEqual({
      kind: 'report',
      baseline: ['google/gemini-3.8-flash', 'google/gemini-embedding-001'],
      out: 'benchmarks/report.md',
    })
  })

  it('defaults to no baseline and the committed report path', () => {
    expect(parseCommand(['report'])).toEqual({ kind: 'report', baseline: [], out: null })
  })

  it('refuses an empty baseline item', () => {
    expect(() => parseCommand(['report', '--baseline', 'a,'])).toThrow(/no empty item/)
  })

  it('parses --task decision as the decision report', () => {
    expect(parseCommand(['report', '--task', 'decision'])).toEqual({
      kind: 'report-decision',
      baseline: [],
      out: null,
    })
    expect(parseCommand(['report', '--task=decision', '--out', '-'])).toEqual({
      kind: 'report-decision',
      baseline: [],
      out: '-',
    })
  })

  it('keeps the vision/embedding report for --task vision|embedding and refuses others', () => {
    expect(parseCommand(['report', '--task', 'vision'])).toEqual({
      kind: 'report',
      baseline: [],
      out: null,
    })
    expect(() => parseCommand(['report', '--task', 'ocr'])).toThrow(
      /--task for report must be "vision", "embedding", "decision" or "verifier"/
    )
  })
})

describe('verifier task', () => {
  it('requires --arm for a verifier run and parses the arm/cap/budget', () => {
    expect(() =>
      parseCommand(['run', '--task', 'verifier', '--model', 'google/gemini-3.8-flash'])
    ).toThrow(/--task verifier needs --arm/)
    expect(
      parseCommand([
        'run',
        '--task',
        'verifier',
        '--arm',
        'decider',
        '--model',
        'perplexity/pplx-decider-v1.2',
        '--max-calls',
        '344',
        '--budget-usd',
        '0.60',
      ])
    ).toEqual({
      kind: 'run',
      task: 'verifier',
      model: 'perplexity/pplx-decider-v1.2',
      force: false,
      dryRun: false,
      pagesDir: null,
      reasoning: null,
      arm: 'decider',
      maxCalls: 344,
      budgetUsd: 0.6,
    })
  })

  it('refuses a bad arm, a bad budget and verifier flags on another task', () => {
    expect(() =>
      parseCommand(['run', '--task', 'verifier', '--arm', 'gpt', '--model', 'x/y'])
    ).toThrow(/--arm must be production-gemini or decider/)
    expect(() =>
      parseCommand([
        'run',
        '--task',
        'verifier',
        '--arm',
        'decider',
        '--model',
        'x/y',
        '--budget-usd',
        'free',
      ])
    ).toThrow(/--budget-usd must be a positive USD amount/)
    expect(() =>
      parseCommand(['run', '--task', 'vision', '--model', 'x/y', '--arm', 'decider'])
    ).toThrow(/--arm applies only to --task verifier/)
  })

  it('parses the verifier report and samples commands', () => {
    expect(parseCommand(['report', '--task', 'verifier'])).toEqual({
      kind: 'report-verifier',
      baseline: [],
      out: null,
      labels: null,
    })
    expect(parseCommand(['report', '--task', 'verifier', '--labels', 'labels/x.json'])).toEqual({
      kind: 'report-verifier',
      baseline: [],
      out: null,
      labels: 'labels/x.json',
    })
    expect(() =>
      parseCommand(['report', '--task', 'decision', '--labels', 'labels/x.json'])
    ).toThrow(/--labels applies only to --task verifier/)
    expect(() => parseCommand(['report', '--labels', 'labels/x.json'])).toThrow(
      /--labels applies only to --task verifier/
    )
    expect(
      parseCommand(['samples', '--task', 'verifier', '--version', '1', '--source', 'd1.json'])
    ).toEqual({
      kind: 'samples-verifier',
      version: 1,
      source: 'd1.json',
      out: 'benchmarks/verifier/samples',
    })
    expect(() => parseCommand(['samples', '--task', 'verifier', '--version', '1'])).toThrow(
      /--source is required/
    )
    expect(() =>
      parseCommand([
        'samples',
        '--task',
        'verifier',
        '--version',
        '1',
        '--source',
        'd1.json',
        '--force',
      ])
    ).toThrow(/--force does not apply to --task verifier/)
  })
})

describe('status command', () => {
  it('takes no flags', () => {
    expect(parseCommand(['status'])).toEqual({ kind: 'status' })
    expect(() => parseCommand(['status', '--json=1'])).toThrow(/unknown flag --json/)
  })
})

describe('samples command', () => {
  it('requires the version and both catalog snapshots', () => {
    expect(() => parseCommand(['samples', '--catalog', 'c.json', '--canonical', 'i.json'])).toThrow(
      /--version is required/
    )
    expect(() => parseCommand(['samples', '--version', '2', '--canonical', 'i.json'])).toThrow(
      /--catalog is required/
    )
    expect(() => parseCommand(['samples', '--version', '2', '--catalog', 'c.json'])).toThrow(
      /--canonical is required/
    )
  })

  it('defaults the pages dir and the output dir', () => {
    expect(
      parseCommand([
        'samples',
        '--version',
        '2',
        '--catalog',
        'catalog.json',
        '--canonical',
        'canonical-index.json',
      ])
    ).toEqual({
      kind: 'samples',
      version: 2,
      catalog: 'catalog.json',
      canonical: 'canonical-index.json',
      pagesDir: DEFAULT_PAGES_DIR,
      out: DEFAULT_SAMPLES_OUT,
    })
  })

  it('refuses --force outside the decision samples path', () => {
    expect(() =>
      parseCommand([
        'samples',
        '--catalog',
        'c.json',
        '--canonical',
        'i.json',
        '--version',
        '2',
        '--force',
      ])
    ).toThrow(/--force applies only to --task decision/)
  })

  it('refuses a non-positive or non-integer version', () => {
    const base = ['samples', '--catalog', 'c.json', '--canonical', 'i.json', '--version']
    expect(() => parseCommand([...base, '0'])).toThrow(/positive integer/)
    expect(() => parseCommand([...base, '1.5'])).toThrow(/positive integer/)
    expect(() => parseCommand([...base, 'abc'])).toThrow(/positive integer/)
  })

  it('parses the decision samples command with its own defaults', () => {
    expect(parseCommand(['samples', '--task', 'decision', '--version', '1'])).toEqual({
      kind: 'samples-decision',
      version: 1,
      seed: 'rumaq-decision-v1-20261109',
      source: 'benchmarks/samples/embedding-entries.json',
      probes: null,
      notes: null,
      out: 'benchmarks/decisions/samples',
      force: false,
    })
    expect(
      parseCommand([
        'samples',
        '--task=decision',
        '--version=1',
        '--seed=seed',
        '--source=entries.json',
        '--probes=probes.json',
        '--notes=notes.json',
        '--out=/tmp/s',
        '--force',
      ])
    ).toEqual({
      kind: 'samples-decision',
      version: 1,
      seed: 'seed',
      source: 'entries.json',
      probes: 'probes.json',
      notes: 'notes.json',
      out: '/tmp/s',
      force: true,
    })
  })

  it('refuses the catalog flags for the decision samples path', () => {
    expect(() =>
      parseCommand(['samples', '--task', 'decision', '--version', '1', '--catalog', 'c.json'])
    ).toThrow(/--catalog does not apply to --task decision/)
  })
})

describe('help and commands', () => {
  it('treats no arguments and --help as help', () => {
    expect(parseCommand([])).toEqual({ kind: 'help' })
    expect(parseCommand(['help'])).toEqual({ kind: 'help' })
    expect(parseCommand(['--help'])).toEqual({ kind: 'help' })
  })

  it('refuses an unknown command', () => {
    expect(() => parseCommand(['bench', '--task', 'vision'])).toThrow(/unknown command "bench"/)
  })

  it('always raises UsageError (exit code 2), never a plain Error', () => {
    try {
      parseCommand(['nope'])
      throw new Error('expected a throw')
    } catch (error) {
      expect(error).toBeInstanceOf(UsageError)
    }
  })
})
