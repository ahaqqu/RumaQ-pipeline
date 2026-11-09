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
        pagesDir: DEFAULT_PAGES_DIR,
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
    })
  })

  it('requires --task and --model', () => {
    expect(() => parseCommand(['run', '--model', 'x/y'])).toThrow(/--task is required/)
    expect(() => parseCommand(['run', '--task', 'vision'])).toThrow(/--model is required/)
  })

  it('refuses an unknown task', () => {
    expect(() => parseCommand(['run', '--task', 'ocr', '--model', 'x/y'])).toThrow(
      /--task must be "vision" or "embedding"/
    )
  })

  it('refuses a model id with whitespace', () => {
    expect(() => parseCommand(['run', '--task', 'vision', '--model', 'google/ gemini'])).toThrow(
      /must not contain whitespace/
    )
  })

  it('refuses an unknown flag instead of ignoring it', () => {
    expect(() =>
      parseCommand(['run', '--task', 'vision', '--model', 'x/y', '--max-calls', '3'])
    ).toThrow(/unknown flag --max-calls/)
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

  it('refuses a non-positive or non-integer version', () => {
    const base = ['samples', '--catalog', 'c.json', '--canonical', 'i.json', '--version']
    expect(() => parseCommand([...base, '0'])).toThrow(/positive integer/)
    expect(() => parseCommand([...base, '1.5'])).toThrow(/positive integer/)
    expect(() => parseCommand([...base, 'abc'])).toThrow(/positive integer/)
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
