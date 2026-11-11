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
import { isVerifierArm, VERIFIER_ARMS, type VerifierArm } from './verifier.js'
import { VERIFIER_SAMPLES_DIR } from './verifier-samples.js'
import { parseVariantList, type VerifierVariant } from './verifier-variants.js'

/**
 * Every task `run --task` accepts: the vision/embedding store, the decision
 * benchmark and the verifier shadow. The three have separate run stores
 * (`benchmarks/runs/`, `benchmarks/decisions/runs/`, `benchmarks/verifier/runs/`).
 */
export type BenchTask = Task | 'decision' | 'verifier'

export function isBenchTask(value: string): value is BenchTask {
  return value === 'decision' || value === 'verifier' || isTask(value)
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
      /** Verifier runs only: which arm is measured; null for the other tasks. */
      arm: VerifierArm | null
      /** Verifier runs only: hard call cap (may not truncate the frozen plan). */
      maxCalls: number | null
      /** Verifier runs only: task budget the spend gate compares against. */
      budgetUsd: number | null
    }
  | { kind: 'report'; baseline: string[]; out: string | null }
  | { kind: 'report-decision'; baseline: string[]; out: string | null }
  | {
      kind: 'report-verifier'
      baseline: string[]
      out: string | null
      /** `--labels <file>`; null = newest committed file under verifier/labels/. */
      labels: string | null
    }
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
  | {
      kind: 'samples-verifier'
      version: number
      /** `cf d1 query` output of the frozen snapshot query. */
      source: string
      out: string
    }
  | {
      kind: 'probe-verifier'
      /** The three arms of the price-anchoring probe; default all three. */
      variants: VerifierVariant[]
      model: string
      /** Hard ceiling on THIS probe's measured spend. */
      budgetUsd: number
      dryRun: boolean
      force: boolean
      /** Output directory for the artifact + note; null = the committed dir. */
      out: string | null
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

  run      --task vision|embedding|decision|verifier --model <openrouter-id>
           [--force] [--dry-run] [--pages-dir <dir>]
           [--reasoning off|low|medium|high]
           [--arm production-gemini|decider] [--max-calls <n>] [--budget-usd <n>]
                                       one bounded model run; writes
                                       benchmarks/runs/<task>/<model-slug>.json
                                       (a vision run with --reasoning writes
                                       <model-slug>-reasoning-<setting>.json;
                                       a decision run writes
                                       benchmarks/decisions/runs/<model-slug>.json;
                                       a verifier run writes
                                       benchmarks/verifier/runs/<model-slug>.json and
                                       needs --arm)
  report   [--baseline <id>[,<id>]] [--out <file|->] [--task decision|verifier]
           [--labels <file>]
                                       offline report from committed run files
                                       (default out: benchmarks/report.md;
                                       --task decision: benchmarks/decisions/report.md;
                                       --task verifier: benchmarks/verifier/report.md;
                                       --labels scores the verifier report against
                                       that label file instead of the newest under
                                       benchmarks/verifier/labels/;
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
  samples  --task verifier --version <n> --source <d1-query-output.json> [--out <dir>]
                                       freeze the pending match-review queue: the
                                       source is the read-only \`cf d1 query\` output
                                       of the query recorded in the manifest
  probe    --task verifier --variant baseline|price-stripped|price-instructed|all
           [--model <id>] [--budget-usd <n>] [--out <dir>] [--dry-run] [--force]
                                       price-anchoring probe (issue #80): the three
                                       prompt variants over the SAME 59 frozen pairs
                                       (11 gapped controls + 28 identity pairs + 20
                                       seeded equal-price controls); writes the
                                       artifact + generated note under
                                       benchmarks/verifier/probes/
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

--task verifier shadows the pair verifier across two arms on the frozen pending
queue: --arm production-gemini sends the production verifier prompt through the
production chat path, --arm decider asks the same question through the decisions
API with the verifier's rules as criteria. The run measures its first 10 calls,
projects the full-arm cost and refuses to continue above the budget
(--budget-usd, default $0.60); --max-calls may not truncate the frozen plan
(a cap below it is refused before any call).
--dry-run spends nothing.

probe --task verifier measures the price-anchoring question (issue #80): three
variants of the production prompt — baseline, price-stripped and
price-instructed — over the same 59 frozen pairs. It is a probe, not a run:
nothing under benchmarks/verifier/runs/ changes. --variant may name one, several
or all three; --model defaults to the production verifier model. The budget
(--budget-usd, default $0.05) bounds THIS probe only; the first 10 calls are
measured, the rest projected, and an over-budget projection aborts with no
artifact. --out writes the artifact + note to another directory (tests).
--dry-run prints the plan and the projection, spends nothing.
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

/** A positive USD amount, e.g. `0.60`; the spend gate's ceiling. */
function parseCurrency(value: string, what: string): number {
  if (!/^[0-9]+(\.[0-9]{1,6})?$/.test(value) || Number(value) <= 0) {
    throw new UsageError(`${what} must be a positive USD amount like "0.60", got "${value}"`)
  }
  return Number(value)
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
      assertKnownFlags(parsed, [
        'task',
        'model',
        'force',
        'dry-run',
        'pages-dir',
        'reasoning',
        'arm',
        'max-calls',
        'budget-usd',
      ])
      const taskValue = requiredString(parsed, 'task')
      if (!isBenchTask(taskValue)) {
        throw new UsageError(
          `--task must be "vision", "embedding", "decision" or "verifier", got "${taskValue}"`
        )
      }
      const reasoningValue = stringFlag(parsed, 'reasoning')
      if (reasoningValue !== undefined && taskValue !== 'vision') {
        throw new UsageError(
          '--reasoning applies only to --task vision; the embeddings endpoint has no reasoning field'
        )
      }
      const armValue = stringFlag(parsed, 'arm')
      if (taskValue === 'verifier') {
        if (armValue === undefined) {
          throw new UsageError(
            `--task verifier needs --arm (${VERIFIER_ARMS.join(' or ')}); the arm decides which ` +
              'production path builds the request'
          )
        }
        if (!isVerifierArm(armValue)) {
          throw new UsageError(`--arm must be ${VERIFIER_ARMS.join(' or ')}, got "${armValue}"`)
        }
      } else {
        for (const flag of ['arm', 'max-calls', 'budget-usd']) {
          if (stringFlag(parsed, flag) !== undefined) {
            throw new UsageError(`--${flag} applies only to --task verifier`)
          }
        }
      }
      return {
        kind: 'run',
        task: taskValue,
        model: parseModel(requiredString(parsed, 'model')),
        force: booleanFlag(parsed, 'force'),
        dryRun: booleanFlag(parsed, 'dry-run'),
        pagesDir: stringFlag(parsed, 'pages-dir') ?? null,
        reasoning: reasoningValue === undefined ? null : parseReasoning(reasoningValue),
        arm: armValue === undefined ? null : (armValue as VerifierArm),
        maxCalls:
          stringFlag(parsed, 'max-calls') === undefined
            ? null
            : parsePositiveInt(stringFlag(parsed, 'max-calls')!, '--max-calls'),
        budgetUsd:
          stringFlag(parsed, 'budget-usd') === undefined
            ? null
            : parseCurrency(stringFlag(parsed, 'budget-usd')!, '--budget-usd'),
      }
    }
    case 'report': {
      assertNoPositionals(parsed)
      assertKnownFlags(parsed, ['baseline', 'out', 'task', 'labels'])
      const out = stringFlag(parsed, 'out') ?? null
      const taskValue = stringFlag(parsed, 'task')
      const labels = stringFlag(parsed, 'labels') ?? null
      const baseline = parseBaseline(stringFlag(parsed, 'baseline'))
      if (taskValue === 'decision') {
        if (labels !== null) throw new UsageError('--labels applies only to --task verifier')
        return { kind: 'report-decision', baseline, out }
      }
      if (taskValue === 'verifier') {
        return { kind: 'report-verifier', baseline, out, labels }
      }
      if (labels !== null) throw new UsageError('--labels applies only to --task verifier')
      if (taskValue !== undefined && taskValue !== 'vision' && taskValue !== 'embedding') {
        throw new UsageError(
          `--task for report must be "vision", "embedding", "decision" or "verifier", got ` +
            `"${taskValue}"`
        )
      }
      return { kind: 'report', baseline, out }
    }
    case 'probe': {
      assertNoPositionals(parsed)
      assertKnownFlags(parsed, [
        'task',
        'variant',
        'model',
        'budget-usd',
        'out',
        'dry-run',
        'force',
      ])
      const taskValue = requiredString(parsed, 'task')
      if (taskValue !== 'verifier') {
        throw new UsageError(
          `probe --task must be "verifier" (the price-anchoring probe is verifier-only), got ` +
            `"${taskValue}"`
        )
      }
      const model = stringFlag(parsed, 'model')
      const variantValue = stringFlag(parsed, 'variant') ?? 'all'
      let variants: VerifierVariant[]
      try {
        variants = parseVariantList(variantValue)
      } catch (error) {
        // The parser is shared with the probe runner (BenchError); a bad CLI
        // value is a usage error, so it exits 2 before any sample or key read.
        throw new UsageError(error instanceof Error ? error.message : String(error))
      }
      return {
        kind: 'probe-verifier',
        variants,
        // The production verifier model; --model only overrides deliberately.
        model: parseModel(model ?? 'google/gemini-3.8-flash'),
        budgetUsd:
          stringFlag(parsed, 'budget-usd') === undefined
            ? 0.05
            : parseCurrency(stringFlag(parsed, 'budget-usd')!, '--budget-usd'),
        dryRun: booleanFlag(parsed, 'dry-run'),
        force: booleanFlag(parsed, 'force'),
        out: stringFlag(parsed, 'out') ?? null,
      }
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
      if (taskValue === 'verifier') {
        for (const flag of ['catalog', 'canonical', 'pages-dir', 'seed', 'probes', 'notes']) {
          if (stringFlag(parsed, flag) !== undefined) {
            throw new UsageError(`--${flag} does not apply to --task verifier`)
          }
        }
        if (booleanFlag(parsed, 'force')) {
          throw new UsageError(
            '--force does not apply to --task verifier; a snapshot is a new version'
          )
        }
        return {
          kind: 'samples-verifier',
          version,
          source: requiredString(parsed, 'source'),
          out: stringFlag(parsed, 'out') ?? VERIFIER_SAMPLES_DIR,
        }
      }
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
          `--task for samples must be "vision", "embedding", "decision" or "verifier", got ` +
            `"${taskValue}"`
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
