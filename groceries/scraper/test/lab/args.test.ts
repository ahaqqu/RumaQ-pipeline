// Pipeline lab CLI parsing (issue #161): the pure flag rules. No process, no
// filesystem, no model call — every refusal here is a usage error (exit 2) in
// main.ts, and the two safety properties (no publish switch, state dir derived
// from --out) are asserted as absent by construction.

import { describe, expect, it } from 'vite-plus/test'

import {
  DEFAULT_MAX_CALLS,
  labStateDir,
  LabUsageError,
  LABEL_MAX_LENGTH,
  parseLabArgs,
  usage,
} from '../../scripts/pipeline-lab/args.js'

describe('parseLabArgs — commands', () => {
  it('prints help when there is no command, or for the help spellings', () => {
    expect(parseLabArgs([])).toEqual({ command: 'help' })
    expect(parseLabArgs(['help'])).toEqual({ command: 'help' })
    expect(parseLabArgs(['--help'])).toEqual({ command: 'help' })
    expect(parseLabArgs(['-h'])).toEqual({ command: 'help' })
  })

  it('refuses an unknown command and a leading flag', () => {
    expect(() => parseLabArgs(['frobnicate'])).toThrow(LabUsageError)
    expect(() => parseLabArgs(['frobnicate'])).toThrow('unknown command: frobnicate')
    expect(() => parseLabArgs(['--stores=a,b'])).toThrow('missing command before "--stores=a,b"')
  })

  it('parses inspect with exactly one out dir and no flags', () => {
    expect(parseLabArgs(['inspect', 'some/run'])).toEqual({
      command: 'inspect',
      outDir: 'some/run',
    })
    expect(() => parseLabArgs(['inspect'])).toThrow('exactly one <out-dir>')
    expect(() => parseLabArgs(['inspect', 'a', 'b'])).toThrow('exactly one <out-dir>')
    expect(() => parseLabArgs(['inspect', 'a', '--max-calls=1'])).toThrow(
      'inspect takes no flags (got --max-calls)'
    )
  })
})

describe('parseLabArgs — run defaults', () => {
  it('has no scope, no seed, no overrides and forced dry-run off by default', () => {
    expect(parseLabArgs(['run'])).toEqual({
      command: 'run',
      models: {},
      dryRun: false,
    })
  })

  it('defaults the out dir to a timestamped .pipeline-lab run and the cap to 500', () => {
    // The defaults live in args.ts/main.ts; this pins the exported values the
    // README documents.
    expect(DEFAULT_MAX_CALLS).toBe(500)
    expect(labStateDir('.pipeline-lab/run-2026-11-18T01-02-03-456Z')).toBe(
      '.pipeline-lab/run-2026-11-18T01-02-03-456Z/state'
    )
  })
})

describe('parseLabArgs — run flags', () => {
  it('parses the full flag surface', () => {
    expect(
      parseLabArgs([
        'run',
        '--stores=superindo, tip-top,superindo',
        '--seed-from',
        '/tmp/seeded',
        '--out=/tmp/out',
        '--prompt-file',
        'candidate.md',
        '--model=google/candidate-vision',
        '--verifier-model',
        'google/candidate-verifier',
        '--embedding-model=qwen/candidate-embedding',
        '--decision-model',
        'perplexity/candidate-decider',
        '--max-calls=42',
        '--label=a candidate prompt',
        '--dry-run',
      ])
    ).toEqual({
      command: 'run',
      stores: ['superindo', 'tip-top'],
      seedFrom: '/tmp/seeded',
      out: '/tmp/out',
      promptFile: 'candidate.md',
      models: {
        ocr: 'google/candidate-vision',
        verifier: 'google/candidate-verifier',
        embedding: 'qwen/candidate-embedding',
        decision: 'perplexity/candidate-decider',
      },
      maxCalls: 42,
      label: 'a candidate prompt',
      dryRun: true,
    })
  })

  it('reads a space-separated value as well as --flag=value', () => {
    expect(parseLabArgs(['run', '--stores', 'superindo'])).toMatchObject({
      stores: ['superindo'],
    })
    expect(parseLabArgs(['run', '--max-calls', '7'])).toMatchObject({ maxCalls: 7 })
  })
})

describe('parseLabArgs — refusals', () => {
  it('has no publish/live switch by name, and says why', () => {
    for (const flag of ['--publish', '--live']) {
      expect(() => parseLabArgs(['run', flag])).toThrow(LabUsageError)
      expect(() => parseLabArgs(['run', flag])).toThrow(
        `${flag} does not exist: the lab always runs with publish forced to dry-run`
      )
    }
  })

  it('has no state-dir flag — the state dir always lives under --out', () => {
    expect(() => parseLabArgs(['run', '--state-dir=/var/lib/rumaq-scraper'])).toThrow(
      '--state-dir does not exist: the lab always runs with publish forced to dry-run'
    )
  })

  it('refuses unknown flags and duplicate flags', () => {
    expect(() => parseLabArgs(['run', '--frobnicate'])).toThrow('unknown flag: --frobnicate')
    expect(() => parseLabArgs(['run', '--max-calls=1', '--max-calls=2'])).toThrow(
      'duplicate flag: --max-calls'
    )
  })

  it('refuses a missing or blank value', () => {
    expect(() => parseLabArgs(['run', '--out'])).toThrow('--out requires a value')
    expect(() => parseLabArgs(['run', '--out', '--dry-run'])).toThrow('--out requires a value')
    expect(() => parseLabArgs(['run', '--model='])).toThrow('--model must not be blank')
    expect(() => parseLabArgs(['run', '--stores= '])).toThrow('--stores must not be blank')
  })

  it('refuses a boolean flag given a value', () => {
    expect(() => parseLabArgs(['run', '--dry-run=1'])).toThrow('--dry-run does not take a value')
  })

  it('refuses positional arguments to run', () => {
    expect(() => parseLabArgs(['run', 'superindo'])).toThrow(
      'run takes no positional arguments (got "superindo")'
    )
  })

  it('refuses an invalid store list', () => {
    expect(() => parseLabArgs(['run', '--stores=Super Indo'])).toThrow('invalid slug: Super Indo')
    expect(() => parseLabArgs(['run', '--stores=a,,b'])).toThrow('comma list of slugs')
    expect(() => parseLabArgs(['run', '--stores=../etc'])).toThrow('invalid slug: ../etc')
  })

  it('refuses a non-positive / non-integer call cap', () => {
    for (const value of ['0', '-1', '1.5', 'ten', '']) {
      expect(() => parseLabArgs(['run', `--max-calls=${value}`])).toThrow(LabUsageError)
    }
  })

  it('refuses an over-long label', () => {
    const label = 'x'.repeat(LABEL_MAX_LENGTH + 1)
    expect(() => parseLabArgs(['run', `--label=${label}`])).toThrow(
      `--label must be at most ${LABEL_MAX_LENGTH} characters`
    )
  })
})

describe('usage', () => {
  it('states the forced dry-run, the allowlist and the key rule', () => {
    const text = usage()
    expect(text).toContain('forced dry-run')
    expect(text).toContain('canonical-index.json')
    expect(text).toContain('OPEN_ROUTER_KEY')
    expect(text).toContain('--max-calls')
    expect(text).not.toContain('--publish')
  })
})
