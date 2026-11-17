// CLI parsing for the pipeline lab (issue #161) — pure, so the flag rules are
// unit-tested without a process, a filesystem or a model call.
//
// The surface is deliberately small: `run` (with an optional --dry-run plan
// mode) and `inspect`. There is no --publish/--live and no --state-dir: the
// lab always passes `dryRun: true` to runPipeline and always derives its fresh
// state dir under --out, so neither safety property is an operator opt-in.

import path from 'node:path'

/** Default out root, gitignored (`.pipeline-lab/`). */
export const DEFAULT_OUT_ROOT = '.pipeline-lab'

/**
 * The default per-run call cap. A normal full nightly is ~1,200 decision calls
 * (one per distinct product name) plus OCR/verifier/embedding calls, so the
 * default does NOT cover a full run — it is the guard against a mistyped run.
 * A full lab run raises it explicitly (README states the arithmetic).
 */
export const DEFAULT_MAX_CALLS = 500

/** Free-text label cap, so a run.json stays a summary, not a log. */
export const LABEL_MAX_LENGTH = 200

/** One model id per AI stage; only the stages named are overridden. */
export interface LabModelOverrides {
  ocr?: string
  verifier?: string
  embedding?: string
  decision?: string
}

export interface LabRunArgs {
  command: 'run'
  /** Store scope passed through to runPipeline (undefined = every store). */
  stores?: string[]
  /** Directory to copy the seed allowlist from (read-only). */
  seedFrom?: string
  /** Run directory; default `.pipeline-lab/run-<UTC timestamp>`. */
  out?: string
  /** Candidate OCR prompt file (UTF-8, non-empty, optional {{store}}). */
  promptFile?: string
  models: LabModelOverrides
  maxCalls?: number
  label?: string
  /** Plan only: print the resolved plan, write nothing, read no key. */
  dryRun: boolean
}

export interface LabInspectArgs {
  command: 'inspect'
  outDir: string
}

export interface LabHelpArgs {
  command: 'help'
}

export type LabArgs = LabRunArgs | LabInspectArgs | LabHelpArgs

/** A usage error: main.ts prints the message, the usage and exits 2. */
export class LabUsageError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'LabUsageError'
  }
}

const VALUE_FLAGS = new Set([
  'stores',
  'seed-from',
  'out',
  'prompt-file',
  'model',
  'verifier-model',
  'embedding-model',
  'decision-model',
  'max-calls',
  'label',
])

const BOOLEAN_FLAGS = new Set(['dry-run'])

/**
 * Flags the lab refuses by name: a run must never look like it can publish.
 * They are not "unknown" — the error says why they cannot exist.
 */
const FORBIDDEN_FLAGS = new Set(['publish', 'live', 'state-dir'])

const STORE_SLUG_RE = /^[a-z0-9][a-z0-9-]*$/

/** `<dir>/state` — the only state-dir shape the lab accepts. */
export function labStateDir(outDir: string): string {
  return path.join(outDir, 'state')
}

/**
 * Parse `argv` (without `node`/`bun` and the script path). Pure: every value is
 * validated here, so main.ts never interprets a flag.
 */
export function parseLabArgs(argv: readonly string[]): LabArgs {
  const tokens = [...argv]
  if (tokens.length === 0) return { command: 'help' }
  const first = tokens[0]!
  if (first === 'help' || first === '--help' || first === '-h') return { command: 'help' }
  if (first.startsWith('-')) {
    throw new LabUsageError(`missing command before "${first}" (expected run or inspect)`)
  }
  if (first !== 'run' && first !== 'inspect') {
    throw new LabUsageError(`unknown command: ${first}`)
  }

  const flags = new Map<string, string | true>()
  const positionals: string[] = []
  for (let i = 1; i < tokens.length; i += 1) {
    const token = tokens[i]!
    if (!token.startsWith('--')) {
      positionals.push(token)
      continue
    }
    const eq = token.indexOf('=')
    const name = eq > 0 ? token.slice(2, eq) : token.slice(2)
    if (flags.has(name)) throw new LabUsageError(`duplicate flag: --${name}`)
    if (FORBIDDEN_FLAGS.has(name)) {
      throw new LabUsageError(
        `--${name} does not exist: the lab always runs with publish forced to dry-run ` +
          'and its state dir always lives under --out'
      )
    }
    if (BOOLEAN_FLAGS.has(name)) {
      if (eq > 0) throw new LabUsageError(`--${name} does not take a value`)
      flags.set(name, true)
      continue
    }
    if (!VALUE_FLAGS.has(name)) throw new LabUsageError(`unknown flag: --${name}`)
    if (eq > 0) {
      flags.set(name, requiredValue(name, token.slice(eq + 1)))
      continue
    }
    const next = tokens[i + 1]
    if (next === undefined || next.startsWith('--')) {
      throw new LabUsageError(`--${name} requires a value`)
    }
    flags.set(name, requiredValue(name, next))
    i += 1
  }

  if (first === 'run') {
    if (positionals.length > 0) {
      throw new LabUsageError(`run takes no positional arguments (got "${positionals[0]}")`)
    }
    return runArgs(flags)
  }
  if (flags.size > 0) {
    throw new LabUsageError(`inspect takes no flags (got --${[...flags.keys()][0]})`)
  }
  if (positionals.length !== 1) {
    throw new LabUsageError('inspect requires exactly one <out-dir> argument')
  }
  return { command: 'inspect', outDir: positionals[0]! }
}

function requiredValue(name: string, raw: string): string {
  const value = raw.trim()
  if (value.length === 0) throw new LabUsageError(`--${name} must not be blank`)
  return value
}

function runArgs(flags: Map<string, string | true>): LabRunArgs {
  const stores = flags.has('stores') ? parseStores(flags.get('stores') as string) : undefined
  const maxCalls = flags.has('max-calls')
    ? parsePositiveInt('max-calls', flags.get('max-calls') as string)
    : undefined
  const label = flags.has('label') ? (flags.get('label') as string) : undefined
  if (label !== undefined && label.length > LABEL_MAX_LENGTH) {
    throw new LabUsageError(`--label must be at most ${LABEL_MAX_LENGTH} characters`)
  }
  const models: LabModelOverrides = {}
  const model = flags.get('model')
  if (typeof model === 'string') models.ocr = model
  const verifier = flags.get('verifier-model')
  if (typeof verifier === 'string') models.verifier = verifier
  const embedding = flags.get('embedding-model')
  if (typeof embedding === 'string') models.embedding = embedding
  const decision = flags.get('decision-model')
  if (typeof decision === 'string') models.decision = decision
  return {
    command: 'run',
    ...(stores === undefined ? {} : { stores }),
    ...(typeof flags.get('seed-from') === 'string'
      ? { seedFrom: flags.get('seed-from') as string }
      : {}),
    ...(typeof flags.get('out') === 'string' ? { out: flags.get('out') as string } : {}),
    ...(typeof flags.get('prompt-file') === 'string'
      ? { promptFile: flags.get('prompt-file') as string }
      : {}),
    models,
    ...(maxCalls === undefined ? {} : { maxCalls }),
    ...(label === undefined ? {} : { label }),
    dryRun: flags.get('dry-run') === true,
  }
}

function parseStores(raw: string): string[] {
  const stores: string[] = []
  for (const part of raw.split(',')) {
    const slug = part.trim()
    if (slug.length === 0) throw new LabUsageError('--stores must be a comma list of slugs')
    if (!STORE_SLUG_RE.test(slug)) throw new LabUsageError(`--stores has an invalid slug: ${slug}`)
    if (!stores.includes(slug)) stores.push(slug)
  }
  if (stores.length === 0) throw new LabUsageError('--stores must name at least one store')
  return stores
}

function parsePositiveInt(name: string, raw: string): number {
  if (!/^[0-9]+$/.test(raw)) throw new LabUsageError(`--${name} must be a positive integer`)
  const value = Number.parseInt(raw, 10)
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new LabUsageError(`--${name} must be a positive integer`)
  }
  return value
}

/** The usage text, shared by `help`, the usage errors and the README's copy. */
export function usage(): string {
  return `pipeline lab — one real pipeline run, isolated and forced dry-run

  ./scripts/pipeline-lab.sh run [--stores=SLUG,SLUG] [--seed-from=DIR] [--out=DIR]
      [--prompt-file=FILE] [--model=ID] [--verifier-model=ID]
      [--embedding-model=ID] [--decision-model=ID] [--max-calls=N]
      [--label=TEXT] [--dry-run]
  ./scripts/pipeline-lab.sh inspect <out-dir>
  ./scripts/pipeline-lab.sh help

run
  Runs the real runPipeline against a FRESH state dir under <out>/state, with
  publish forced to dry-run. Writes run.json, payload.json, run.log and
  summary.md into <out> (default ${DEFAULT_OUT_ROOT}/run-<UTC timestamp>).

  --stores      Comma list of store slugs (default: every configured store).
  --seed-from   Copy ONLY the global match caches (catalog.json,
                canonical-index.json, embeddings.json, category-cache.json)
                from DIR; never novelty/outbox/status/images. A match-stage
                run needs a canonical-index.json (the lab synthesizes a 503
                for the index GET and falls back to the seeded cache).
  --prompt-file Candidate OCR prompt (UTF-8, must be non-empty). {{store}} is
                replaced with the store slug when present.
  --model, --verifier-model, --embedding-model, --decision-model
                Model-id overrides for one run (OCR_MODEL,
                OCR_VERIFIER_MODEL, EMBEDDING_MODEL, DECISION_MODEL).
  --max-calls   Hard cap on AI client calls across OCR, verifier, embedding
                and decision (default ${DEFAULT_MAX_CALLS}; a full run needs more).
  --label       Free text recorded in the artifacts (max ${LABEL_MAX_LENGTH} chars).
  --dry-run     Print the resolved plan; no network, no key read, no files.

inspect
  Re-render summary.md from an existing run.json (no recomputation against
  live data).

The run reads OPEN_ROUTER_KEY from the exported environment only — this tool
(--no-env-file) never reads .env and never prints the key. Every run is a
pipeline dry-run: no ingest POST, no brochure PUT, no run report.`
}
