// CLI parsing for `scripts/bench.sh`. Pure and side-effect free: the tests
// parse argv and assert the resulting command, so a flag typo fails here (exit
// 2) instead of reaching a model or the store.
//
// Accepted forms: `--flag value` and `--flag=value`; `--` ends flags.
// Booleans never take a value. Unknown flags are refused rather than ignored.

import type { ChatReasoning } from '../../src/util/openrouter.js'
import { parseChatReasoning } from '../../src/util/openrouter.js'
import {
  DECISION_DRAW_SEED,
  DECISION_SAMPLES_DIR,
  DECISION_SOURCE_FILE,
} from './decision-samples.js'
import { isTask, UsageError } from './store.js'
import type { Task } from './types.js'

/** Every task `run --task` accepts: the vision/embedding store plus decision. */
export type BenchTask = Task | 'decision'

export function isBenchTask(value: string): value is BenchTask {
  return value === 'decision' || isTask(value)
}

export type Command =
  | {
      kind: 'run'
      task: BenchTask
      model: string
      force: boolean
      dryRun: boolean
      /**
       * OCR-lab pages root, or null to read the committed sample pages
       * (`benchmarks/samples/vision/<store>/<period>/<filename>`).
       */
      pagesDir: string | null
      /**
       * Vision runs only: the reasoning budget sent with every page call.
       * null = the field is not sent at all (the provider's default budget).
       */
      reasoning: ChatReasoning | null
    }
  | { kind: 'report'; baseline: string[]; out: string | null }
  | { kind: 'report-decision'; baseline: string[]; out: string | null }
  | { kind: 'status' }
  | {
      kind: 'samples'
      version: number
      catalog: string
      canonical: string
      pagesDir: string
      out: string
    }
  | {
      kind: 'samples-decision'
      version: number
      seed: string
      source: string
      /** Optional path to a JSON array of probe records sealed in version.json. */
      probes: string | null
      /** Optional path to a JSON array of seal notes (why this generation exists). */
      notes: string | null
      out: string
      force: boolean
    }
  | { kind: 'help' }

/** The `run` command, named so a helper can take the parsed command whole. */
export type RunCommand = Extract<Command, { kind: 'run' }>

/** Default local pages root written by `scripts/ocr-lab.sh fetch --dest` (samples maintainer path). */
export const DEFAULT_PAGES_DIR = '/tmp/ocr-pages'
/** Default samples output directory, relative to the repo root. */
export const DEFAULT_SAMPLES_OUT = 'benchmarks/samples'
/** Default decision samples output directory, relative to the repo root. */
export const DEFAULT_DECISION_SAMPLES_OUT = DECISION_SAMPLES_DIR

export const USAGE = `Usage: ./scripts/bench.sh <command> [flags]

  run      --task vision|embedding|decision --model <openrouter-id>
           [--force] [--dry-run] [--pages-dir <dir>]
           [--reasoning off|low|medium|high]
                                       one bounded model run; writes
                                       benchmarks/runs/<task>/<model-slug>.json
                                       (a vision run with --reasoning writes
                                       <model-slug>-reasoning-<setting>.json;
                                       a decision run writes
                                       benchmarks/decisions/runs/<model-slug>.json)
  report   [--baseline <id>[,<id>]] [--out <file|->] [--task decision]
                                       offline report from committed run files
                                       (default out: benchmarks/report.md;
                                       --task decision: benchmarks/decisions/report.md;
                                       - = stdout)
  status                              sample/run-store inventory; no key, no network
  samples  --version <n> --catalog <catalog.json> --canonical <canonical-index.json>
           [--pages-dir <dir>] [--out <dir>]
                                       maintainer path: regenerate the frozen
                                       vision/embedding samples (v2+) from a fresh
                                       catalog snapshot
  samples  --task decision --version <n> [--seed <seed>] [--source <entries.json>]
           [--probes <probes.json>] [--notes <notes.json>] [--out <dir>] [--force]
                                       regenerate the deterministic decision draw
                                       (gold.json is hand-labelled and never generated;
                                       --notes seals free-text notes — why this
                                       generation exists, whether it was measured)
  help                                this text

Vision runs read the 10 committed pages by default (benchmarks/samples/vision/),
with no network and no key. --pages-dir <dir> overrides them with an OCR-lab
checkout (<dir>/<store>/images/<period>/<filename>):
  ./scripts/ocr-lab.sh fetch --dest /tmp/ocr-pages --pages 10
Live runs read OPEN_ROUTER_KEY from the caller's environment and never print it.
--reasoning controls the model's thinking budget ("off" sends {max_tokens: 0},
low/medium/high send {effort}); omitting it keeps the provider default and is
what every committed run before this flag did. It applies to --task vision only.

--task decision measures the production categorization decision (one POST per
name to the alpha decisions endpoint, one attempt each) against the frozen
500-name draw plus the hand-labelled gold set. --dry-run spends nothing.
`

interface Parsed {
  command: string
  positionals: string[]
  flags: Map<string, string | true>
}

const BOOLEAN_FLAGS = new Set(['force', 'dry-run', 'help'])

function parseArgv(argv: readonly string[]): Parsed {
  const flags = new Map<string, string | true>()
  const positionals: string[] = []
  let endOfFlags = false
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index]!
    if (endOfFlags) {
      positionals.push(token)
      continue
    }
    if (token === '--') {
      endOfFlags = true
      continue
    }
    if (!token.startsWith('--')) {
      if (token === '-h') {
        flags.set('help', true)
        continue
      }
      if (token.startsWith('-') && token.length > 1) {
        throw new UsageError(`unknown option "${token}"`)
      }
      positionals.push(token)
      continue
    }
    const eq = token.indexOf('=')
    if (eq > 0) {
      const name = token.slice(2, eq)
      if (BOOLEAN_FLAGS.has(name)) {
        throw new UsageError(`--${name} is a boolean flag and takes no value`)
      }
      if (flags.has(name)) throw new UsageError(`--${name} given more than once`)
      flags.set(name, token.slice(eq + 1))
      continue
    }
    const name = token.slice(2)
    if (flags.has(name)) throw new UsageError(`--${name} given more than once`)
    if (BOOLEAN_FLAGS.has(name)) {
      flags.set(name, true)
      continue
    }
    const next = argv[index + 1]
    if (next === undefined || next.startsWith('--')) {
      throw new UsageError(`--${name} needs a value`)
    }
    flags.set(name, next)
    index += 1
  }
  return { command: positionals[0] ?? 'help', positionals: positionals.slice(1), flags }
}

function assertNoPositionals(parsed: Parsed): void {
  if (parsed.positionals.length > 0) {
    throw new UsageError(`unexpected argument "${parsed.positionals[0]}"`)
  }
}

function stringFlag(parsed: Parsed, name: string): string | undefined {
  const value = parsed.flags.get(name)
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new UsageError(`--${name} needs a value`)
  return value
}

function requiredString(parsed: Parsed, name: string): string {
  const value = stringFlag(parsed, name)
  if (value === undefined || value.trim().length === 0) {
    throw new UsageError(`--${name} is required`)
  }
  return value.trim()
}

function booleanFlag(parsed: Parsed, name: string): boolean {
  return parsed.flags.get(name) === true
}

function assertKnownFlags(parsed: Parsed, allowed: readonly string[]): void {
  for (const flag of parsed.flags.keys()) {
    if (!allowed.includes(flag))
      throw new UsageError(`unknown flag --${flag} for "${parsed.command}"`)
  }
}

function parseModel(value: string): string {
  const model = value.trim()
  if (model.length === 0) throw new UsageError('--model must be a non-empty OpenRouter model id')
  if (/\s/.test(model)) throw new UsageError(`--model "${model}" must not contain whitespace`)
  return model
}

function parsePositiveInt(value: string, what: string): number {
  if (!/^[1-9][0-9]*$/.test(value)) {
    throw new UsageError(`${what} must be a positive integer, got "${value}"`)
  }
  return Number.parseInt(value, 10)
}

function parseBaseline(value: string | undefined): string[] {
  if (value === undefined) return []
  const ids = value.split(',').map((part) => part.trim())
  if (ids.some((id) => id.length === 0)) {
    throw new UsageError(
      '--baseline must be a comma-separated list of model ids, with no empty item'
    )
  }
  return ids
}

/**
 * `--reasoning off|low|medium|high` → the wire shape. `off` is the bench's word
 * for OpenRouter's "do not reason" (`{ max_tokens: 0 }`); the other three are
 * wire efforts. Every value goes through the transport's own schema, so a
 * token the provider would reject fails here (exit 2, zero calls) instead of
 * as a paid 400 on the first page.
 */
function parseReasoning(value: string): ChatReasoning {
  if (value === 'off') return { max_tokens: 0 }
  const parsed = parseChatReasoning({ effort: value })
  if (parsed === null) {
    throw new UsageError(`--reasoning must be one of off, low, medium, high; got "${value}"`)
  }
  return parsed
}

/** Parse argv (without the program name) into one validated command. */
export function parseCommand(argv: readonly string[]): Command {
  const parsed = parseArgv(argv)
  if (parsed.command === 'help' || booleanFlag(parsed, 'help')) {
    if (parsed.command !== 'help') assertNoPositionals(parsed)
    return { kind: 'help' }
  }

  switch (parsed.command) {
    case 'run': {
      assertNoPositionals(parsed)
      assertKnownFlags(parsed, ['task', 'model', 'force', 'dry-run', 'pages-dir', 'reasoning'])
      const taskValue = requiredString(parsed, 'task')
      if (!isBenchTask(taskValue)) {
        throw new UsageError(
          `--task must be "vision", "embedding" or "decision", got "${taskValue}"`
        )
      }
      const reasoningValue = stringFlag(parsed, 'reasoning')
      if (reasoningValue !== undefined && taskValue !== 'vision') {
        throw new UsageError(
          '--reasoning applies only to --task vision; the embeddings endpoint has no reasoning field'
        )
      }
      return {
        kind: 'run',
        task: taskValue,
        model: parseModel(requiredString(parsed, 'model')),
        force: booleanFlag(parsed, 'force'),
        dryRun: booleanFlag(parsed, 'dry-run'),
        pagesDir: stringFlag(parsed, 'pages-dir') ?? null,
        reasoning: reasoningValue === undefined ? null : parseReasoning(reasoningValue),
      }
    }
    case 'report': {
      assertNoPositionals(parsed)
      assertKnownFlags(parsed, ['baseline', 'out', 'task'])
      const out = stringFlag(parsed, 'out') ?? null
      const taskValue = stringFlag(parsed, 'task')
      const baseline = parseBaseline(stringFlag(parsed, 'baseline'))
      if (taskValue === 'decision') return { kind: 'report-decision', baseline, out }
      if (taskValue !== undefined && taskValue !== 'vision' && taskValue !== 'embedding') {
        throw new UsageError(
          `--task for report must be "vision", "embedding" or "decision", got "${taskValue}"`
        )
      }
      return { kind: 'report', baseline, out }
    }
    case 'status': {
      assertNoPositionals(parsed)
      assertKnownFlags(parsed, [])
      return { kind: 'status' }
    }
    case 'samples': {
      assertNoPositionals(parsed)
      assertKnownFlags(parsed, [
        'version',
        'catalog',
        'canonical',
        'pages-dir',
        'out',
        'task',
        'seed',
        'source',
        'probes',
        'notes',
        'force',
      ])
      const version = parsePositiveInt(requiredString(parsed, 'version'), '--version')
      const taskValue = stringFlag(parsed, 'task')
      if (taskValue === 'decision') {
        for (const flag of ['catalog', 'canonical', 'pages-dir']) {
          if (stringFlag(parsed, flag) !== undefined) {
            throw new UsageError(`--${flag} does not apply to --task decision`)
          }
        }
        return {
          kind: 'samples-decision',
          version,
          seed: stringFlag(parsed, 'seed') ?? DECISION_DRAW_SEED,
          source: stringFlag(parsed, 'source') ?? DECISION_SOURCE_FILE,
          probes: stringFlag(parsed, 'probes') ?? null,
          notes: stringFlag(parsed, 'notes') ?? null,
          out: stringFlag(parsed, 'out') ?? DEFAULT_DECISION_SAMPLES_OUT,
          force: booleanFlag(parsed, 'force'),
        }
      }
      if (taskValue !== undefined && taskValue !== 'vision' && taskValue !== 'embedding') {
        throw new UsageError(
          `--task for samples must be "vision", "embedding" or "decision", got "${taskValue}"`
        )
      }
      if (taskValue !== undefined) {
        for (const flag of ['seed', 'source', 'probes', 'notes']) {
          if (stringFlag(parsed, flag) !== undefined) {
            throw new UsageError(`--${flag} does not apply to --task ${taskValue}`)
          }
        }
      }
      // The vision/embedding generator refuses an existing version on its own;
      // --force exists only for the decision set (re-sealing v1 deliberately).
      // Silently ignoring it would fail with "already exists" after the user
      // asked to force.
      if (booleanFlag(parsed, 'force')) {
        throw new UsageError('--force applies only to --task decision')
      }
      return {
        kind: 'samples',
        version,
        catalog: requiredString(parsed, 'catalog'),
        canonical: requiredString(parsed, 'canonical'),
        pagesDir: stringFlag(parsed, 'pages-dir') ?? DEFAULT_PAGES_DIR,
        out: stringFlag(parsed, 'out') ?? DEFAULT_SAMPLES_OUT,
      }
    }
    default:
      throw new UsageError(`unknown command "${parsed.command}"`)
  }
}
