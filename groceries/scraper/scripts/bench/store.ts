// The append-only run store and frozen-sample loader.
//
// Invariants this module enforces (benchmarks/README.md spells them out):
//   1. A run file is never rewritten without --force; `run` refuses instead.
//   2. Every run for a task must share ONE samples version. Adding a model
//      later is one run at the current version, never a rewrite of old runs.
//   3. The three sample files are hashed in version.json; a drifted sample
//      file is refused before any model call, not silently benchmarked.
//   4. Run JSON is serialized with sorted keys and a trailing newline, written
//      atomically (temp + rename), so a crash cannot leave a truncated run.
//
// Everything here is pure filesystem work: no network, no env, no clock except
// the caller-provided `created` values. All errors are `BenchError`; the CLI
// maps them to exit code 1 (use `UsageError` for exit code 2).

import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'

import {
  array,
  boolean,
  integer,
  literal,
  minLength,
  minValue,
  nullable,
  number,
  object,
  optional,
  pipe,
  safeParse,
  string,
  union,
  variant,
} from 'valibot'

import type {
  BenchRun,
  EmbeddingEntrySample,
  EmbeddingItemSample,
  ReasoningLabel,
  Samples,
  SamplesCounts,
  SamplesHashes,
  SamplesVersionFile,
  Task,
  VisionPageSample,
} from './types.js'
import { TASKS } from './types.js'
import type { ChatReasoning } from '../../src/util/openrouter.js'
import { chatReasoningSchema } from '../../src/util/openrouter.js'

/** The benchmark directory, relative to the repo root. */
export const BENCH_DIR = 'benchmarks'
export const SAMPLES_DIR = 'benchmarks/samples'
export const RUNS_DIR = 'benchmarks/runs'
export const REPORT_FILE = 'benchmarks/report.md'

/**
 * The committed page bytes — the vision sample, not a cache. A vision run
 * reads these files by default (see `visionPageImagePath`), so a fresh clone can
 * reproduce the benchmark with no lab fetch and no network. `path` in
 * `vision-pages.json` is relative to the repo root and sits under this
 * directory.
 */
export const VISION_PAGES_DIR = 'benchmarks/samples/vision'

/**
 * Repo-relative path of one committed page. v1 is the original layout
 * (`vision/<store>/<period>/<filename>`); a later samples version keeps its
 * own immutable page set under `vision/v<n>/…`, so amending v1 never moves the
 * bytes an old run recorded.
 */
export function visionPagePath(
  version: number,
  page: Pick<VisionPageSample, 'store' | 'period' | 'filename'>
): string {
  return path.posix.join(
    VISION_PAGES_DIR,
    version >= 2 ? `v${version}` : '',
    page.store,
    page.period,
    page.filename
  )
}

/** File name of each frozen sample inside `benchmarks/samples/`. */
export const SAMPLE_FILES = {
  visionPages: 'vision-pages.json',
  embeddingItems: 'embedding-items.json',
  embeddingEntries: 'embedding-entries.json',
} as const

/** A benchmark-level failure (exit 1): a refusal or an unusable store. */
export class BenchError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'BenchError'
  }
}

/** A command-line mistake (exit 2): bad flag, bad value, unknown command. */
export class UsageError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UsageError'
  }
}

export function sha256(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

/** Recursively sort object keys so serialized output has a stable byte order. */
function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue)
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(record).sort()) sorted[key] = sortValue(record[key])
    return sorted
  }
  return value
}

/**
 * Deterministic JSON: object keys sorted at every depth, arrays in their
 * semantic order, two-space indent, trailing newline. Two runs with the same
 * content serialize to the same bytes.
 */
export function stableJson(value: unknown, indent = 2): string {
  return `${JSON.stringify(sortValue(value), null, indent)}\n`
}

export function writeTextAtomic(filePath: string, text: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true })
  const temp = `${filePath}.tmp-${process.pid}`
  writeFileSync(temp, text)
  renameSync(temp, filePath)
}

export function writeJsonAtomic(filePath: string, value: unknown, indent = 2): void {
  writeTextAtomic(filePath, stableJson(value, indent))
}

export function readJson<T>(filePath: string): T {
  let text: string
  try {
    text = readFileSync(filePath, 'utf8')
  } catch (error) {
    throw new BenchError(`cannot read ${filePath}: ${errorMessage(error)}`)
  }
  try {
    return JSON.parse(text) as T
  } catch (error) {
    throw new BenchError(`${filePath} is not valid JSON: ${errorMessage(error)}`)
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** One line, bounded: an error string is evidence, not a log dump. */
export function sanitizeError(error: unknown, max = 300): string {
  return errorMessage(error).replace(/\s+/g, ' ').trim().slice(0, max)
}

/**
 * The file identity of a model id: lower-cased, every run of non-alphanumeric
 * characters collapsed to one dash. `google/gemini-3.8-flash` →
 * `google-gemini-3-8-flash`. The run file keeps the verbatim model id, so a
 * slug collision is detected (never silently overwritten) by `assertAppendable`.
 */
export function modelSlug(model: string): string {
  const slug = model
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  if (slug.length === 0) throw new BenchError(`model id "${model}" has an empty file slug`)
  return slug
}

/** The report/CLI name of a reasoning budget; `default` = the field was unset. */
export function reasoningLabel(reasoning: ChatReasoning | undefined): ReasoningLabel {
  if (reasoning === undefined) return 'default'
  return 'max_tokens' in reasoning ? 'off' : reasoning.effort
}

/** The reasoning a run recorded; undefined for a run that sent no budget. */
export function reasoningOf(run: BenchRun): ChatReasoning | undefined {
  return 'reasoning' in run ? run.reasoning : undefined
}

/**
 * The file identity of ONE run: the model slug, plus `-reasoning-<setting>`
 * when the run pinned a reasoning budget. Same model + another budget is a
 * different run, so it gets a different file instead of overwriting the
 * default run that the report's agreement baseline uses.
 */
export function runSlug(model: string, reasoning?: ChatReasoning): string {
  const base = modelSlug(model)
  return reasoning === undefined ? base : `${base}-reasoning-${reasoningLabel(reasoning)}`
}

export function runFileName(model: string, reasoning?: ChatReasoning): string {
  return `${runSlug(model, reasoning)}.json`
}

export function runsDir(root: string, task: Task): string {
  return path.join(root, RUNS_DIR, task)
}

export function runFile(
  root: string,
  task: Task,
  model: string,
  reasoning?: ChatReasoning
): string {
  return path.join(runsDir(root, task), runFileName(model, reasoning))
}

export function reportFile(root: string): string {
  return path.join(root, REPORT_FILE)
}

export function samplesFile(root: string, fileName: string): string {
  return path.join(root, SAMPLES_DIR, fileName)
}

export function isTask(value: string): value is Task {
  return (TASKS as readonly string[]).includes(value)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requireString(value: unknown, what: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new BenchError(`samples: ${what} must be a non-empty string`)
  }
  return value
}

function parseVersionFile(raw: unknown, filePath: string): SamplesVersionFile {
  if (!isRecord(raw)) throw new BenchError(`samples: ${filePath} must be a JSON object`)
  const version = raw.version
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    throw new BenchError(`samples: ${filePath} has no positive integer "version"`)
  }
  if (!Array.isArray(raw.tasks) || raw.tasks.length === 0) {
    throw new BenchError(`samples: ${filePath} has no "tasks" array`)
  }
  for (const task of raw.tasks) {
    if (typeof task !== 'string' || !isTask(task)) {
      throw new BenchError(`samples: ${filePath} names an unknown task "${String(task)}"`)
    }
  }
  if (!isRecord(raw.hashes)) throw new BenchError(`samples: ${filePath} has no "hashes" object`)
  const hashes = raw.hashes
  for (const key of Object.keys(SAMPLE_FILES) as (keyof SamplesHashes)[]) {
    requireString(hashes[key], `${filePath} hashes.${key}`)
  }
  if (!isRecord(raw.counts)) throw new BenchError(`samples: ${filePath} has no "counts" object`)
  const counts = raw.counts
  for (const key of [
    'visionPages',
    'embeddingItems',
    'embeddingHardItems',
    'embeddingEntries',
  ] as const) {
    const value = counts[key]
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
      throw new BenchError(`samples: ${filePath} counts.${key} must be a non-negative integer`)
    }
  }
  const created = requireString(raw.created, `${filePath} created`)
  return {
    version,
    tasks: raw.tasks as Task[],
    hashes: hashes as unknown as SamplesHashes,
    counts: counts as unknown as SamplesCounts,
    created,
    ...(isRecord(raw.sources) ? { sources: raw.sources as SamplesVersionFile['sources'] } : {}),
  }
}

/** The page identity fields are joined into `path`, so each must be one segment. */
function requireSegment(value: unknown, what: string): string {
  const text = requireString(value, what)
  if (text === '.' || text === '..' || text.includes('/') || text.includes('\\')) {
    throw new BenchError(`samples: ${what} must be a single path segment, got "${text}"`)
  }
  return text
}

function parsePages(raw: unknown, filePath: string, version: number): VisionPageSample[] {
  if (!Array.isArray(raw)) throw new BenchError(`samples: ${filePath} must be a JSON array`)
  const pages: VisionPageSample[] = raw.map((entry, index) => {
    if (!isRecord(entry)) throw new BenchError(`samples: ${filePath}[${index}] is not an object`)
    const page = {
      id: requireString(entry.id, `${filePath}[${index}].id`),
      store: requireSegment(entry.store, `${filePath}[${index}].store`),
      period: requireSegment(entry.period, `${filePath}[${index}].period`),
      filename: requireSegment(entry.filename, `${filePath}[${index}].filename`),
      sha256: requireString(entry.sha256, `${filePath}[${index}].sha256`),
    }
    const bytes = entry.bytes
    if (typeof bytes !== 'number' || !Number.isInteger(bytes) || bytes <= 0) {
      throw new BenchError(`samples: ${filePath}[${index}].bytes must be a positive integer`)
    }
    const pagePath = requireString(entry.path, `${filePath}[${index}].path`)
    // The path is what a default run reads, so it is derived, not trusted: the
    // manifest version owns its directory (`vision/` for v1, `vision/v<n>/`
    // later), so the only valid path is the one `visionPagePath` builds. That
    // keeps a version's page bytes immutable and makes an absolute path, a
    // `..` segment or a wrong-version directory impossible to sneak in.
    const expectedPath = visionPagePath(version, page)
    if (pagePath !== expectedPath) {
      throw new BenchError(
        `samples: ${filePath}[${index}].path "${pagePath}" must be the committed path for ` +
          `samples v${version}: "${expectedPath}"`
      )
    }
    return { ...page, path: pagePath, bytes }
  })
  if (pages.length === 0) throw new BenchError(`samples: ${filePath} is empty`)
  return pages
}

function parseItems(raw: unknown, filePath: string): EmbeddingItemSample[] {
  if (!Array.isArray(raw)) throw new BenchError(`samples: ${filePath} must be a JSON array`)
  const items: EmbeddingItemSample[] = raw.map((entry, index) => {
    if (!isRecord(entry)) throw new BenchError(`samples: ${filePath}[${index}] is not an object`)
    if (typeof entry.hard !== 'boolean') {
      throw new BenchError(`samples: ${filePath}[${index}].hard must be a boolean`)
    }
    return {
      id: requireString(entry.id, `${filePath}[${index}].id`),
      text: requireString(entry.text, `${filePath}[${index}].text`),
      entryId: requireString(entry.entryId, `${filePath}[${index}].entryId`),
      hard: entry.hard,
    }
  })
  if (items.length === 0) throw new BenchError(`samples: ${filePath} is empty`)
  return items
}

function parseEntries(raw: unknown, filePath: string): EmbeddingEntrySample[] {
  if (!Array.isArray(raw)) throw new BenchError(`samples: ${filePath} must be a JSON array`)
  const entries: EmbeddingEntrySample[] = raw.map((entry, index) => {
    if (!isRecord(entry)) throw new BenchError(`samples: ${filePath}[${index}] is not an object`)
    return {
      id: requireString(entry.id, `${filePath}[${index}].id`),
      name: requireString(entry.name, `${filePath}[${index}].name`),
    }
  })
  if (entries.length === 0) throw new BenchError(`samples: ${filePath} is empty`)
  return entries
}

function requireUnique(ids: readonly string[], what: string): void {
  const seen = new Set<string>()
  for (const id of ids) {
    if (seen.has(id)) throw new BenchError(`samples: duplicate ${what} id "${id}"`)
    seen.add(id)
  }
}

function parseSampleJson(raw: string, filePath: string): unknown {
  try {
    return JSON.parse(raw)
  } catch (error) {
    throw new BenchError(`samples: ${filePath} is not valid JSON: ${errorMessage(error)}`)
  }
}

/**
 * Load and integrity-check the frozen samples. This runs BEFORE any model
 * call: a sample file edited without `bench.sh samples` (or a stale checkout)
 * fails here instead of producing an incomparable run.
 */
export function loadSamples(root: string): Samples {
  const versionPath = samplesFile(root, 'version.json')
  let versionRaw: string
  try {
    versionRaw = readFileSync(versionPath, 'utf8')
  } catch (error) {
    throw new BenchError(
      `samples: cannot read ${versionPath} (${errorMessage(error)}). Generate the samples with ` +
        '`./scripts/bench.sh samples --version <n> --catalog <catalog.json> ' +
        '--canonical <canonical-index.json>`.'
    )
  }
  let parsedVersion: unknown
  try {
    parsedVersion = JSON.parse(versionRaw)
  } catch (error) {
    throw new BenchError(`samples: ${versionPath} is not valid JSON: ${errorMessage(error)}`)
  }
  const manifest = parseVersionFile(parsedVersion, versionPath)

  const files = {} as Record<keyof SamplesHashes, string>
  for (const key of Object.keys(SAMPLE_FILES) as (keyof SamplesHashes)[]) {
    const filePath = samplesFile(root, SAMPLE_FILES[key])
    let raw: string
    try {
      raw = readFileSync(filePath, 'utf8')
    } catch (error) {
      throw new BenchError(`samples: cannot read ${filePath}: ${errorMessage(error)}`)
    }
    const actual = `sha256:${sha256(raw)}`
    if (actual !== manifest.hashes[key]) {
      throw new BenchError(
        `samples: ${filePath} does not match version.json (${manifest.hashes[key]} != ${actual}). ` +
          'Regenerate the samples deliberately (`bench.sh samples ...`) instead of editing them.'
      )
    }
    files[key] = raw
  }

  const pages = parsePages(
    parseSampleJson(files.visionPages, samplesFile(root, SAMPLE_FILES.visionPages)),
    samplesFile(root, SAMPLE_FILES.visionPages),
    manifest.version
  )
  const items = parseItems(
    parseSampleJson(files.embeddingItems, samplesFile(root, SAMPLE_FILES.embeddingItems)),
    samplesFile(root, SAMPLE_FILES.embeddingItems)
  )
  const entries = parseEntries(
    parseSampleJson(files.embeddingEntries, samplesFile(root, SAMPLE_FILES.embeddingEntries)),
    samplesFile(root, SAMPLE_FILES.embeddingEntries)
  )

  requireUnique(
    pages.map((page) => page.id),
    'vision page'
  )
  requireUnique(
    items.map((item) => item.id),
    'embedding item'
  )
  requireUnique(
    entries.map((entry) => entry.id),
    'embedding entry'
  )
  const pageKeys = new Set(pages.map((page) => `${page.store}/${page.period}/${page.filename}`))
  if (pageKeys.size !== pages.length) throw new BenchError('samples: duplicate vision page')

  const entryIds = new Set(entries.map((entry) => entry.id))
  for (const item of items) {
    if (!entryIds.has(item.entryId)) {
      throw new BenchError(
        `samples: embedding item "${item.id}" points at unknown entry "${item.entryId}"`
      )
    }
  }

  const counts: SamplesCounts = {
    visionPages: pages.length,
    embeddingItems: items.length,
    embeddingHardItems: items.filter((item) => item.hard).length,
    embeddingEntries: entries.length,
  }
  for (const key of Object.keys(counts) as (keyof SamplesCounts)[]) {
    if (manifest.counts[key] !== counts[key]) {
      throw new BenchError(
        `samples: version.json counts.${key} is ${manifest.counts[key]} but the files carry ${counts[key]}`
      )
    }
  }

  return {
    version: manifest.version,
    counts,
    hashes: manifest.hashes,
    created: manifest.created,
    ...(manifest.sources ? { sources: manifest.sources } : {}),
    manifestHash: sha256(versionRaw),
    pages,
    items,
    entries,
  }
}

// ---------------------------------------------------------------------------
// Run files — the committed evidence, parsed (never cast) at the boundary.
// ---------------------------------------------------------------------------
//
// A run file is a committed artifact a human can edit, a merge can mangle or a
// partial commit can truncate. It is therefore an INPUT, not a trusted TS value:
// everything the store guard and the report dereference is validated here, so a
// broken file fails as `bench: <file> is not a schema-1/schema-2 run: samples —
// Invalid key …` (exit 1) instead of a stack trace from `undefined`. Shape-only
// on purpose: the schema names the fields consumers read, not every byte the
// writer emits.

const usageRecordSchema = object({
  promptTokens: number(),
  completionTokens: number(),
  cost: nullable(number()),
})

const usageTotalsSchema = object({
  promptTokens: number(),
  completionTokens: number(),
  cost: number(),
  costMissing: number(),
})

const latencyTotalsSchema = object({
  p50: nullable(number()),
  max: nullable(number()),
})

const samplesRefSchema = object({
  version: pipe(number(), integer(), minValue(1)),
  manifestHash: string(),
})

// Explicit keys, not `record(string(), number())`: the histogram's contract is
// `Record<RejectReason, number>`, and an index signature does not satisfy its
// required keys. Adding a reject reason now fails the type-check here, which is
// the reminder to extend the schema on purpose.
const rejectsSchema = object({
  name_too_short: number(),
  price_missing: number(),
  price_invalid: number(),
  banner_like: number(),
  price_text_mismatch: number(),
  // Issue #25: the plugin-level bucket (FetchContext.recordReject). The
  // append-only frozen run files predate it, so the key is optional-with-0
  // (rawReply's precedent below): old samples parse with the bucket present
  // at 0, the OUTPUT type stays a full `RejectHistogram`.
  bblm_tier_pricing: optional(number(), 0),
  // QA-04/QA-01 (2026-11-18 OCR QA, pipeline #160): the price-semantics
  // buckets. Same optional-with-0 treatment — frozen run files predate them.
  member_pair_missing: optional(number(), 0),
  price_date_mismatch: optional(number(), 0),
  // OCR QA 2026-11-18 (QA-05, #188): the recall-accounting bucket (the
  // pipeline's shortfall bump). Same optional-with-0 treatment — frozen run
  // files predate it.
  tile_unextracted: optional(number(), 0),
  other: number(),
})

const visionPageRunSchema = object({
  id: string(),
  store: string(),
  period: string(),
  filename: string(),
  sha256: string(),
  ok: boolean(),
  error: nullable(string()),
  parsedRows: number(),
  validRows: number(),
  validItems: array(object({ name: string(), price: number() })),
  invalidJson: boolean(),
  rejects: rejectsSchema,
  usage: usageRecordSchema,
  latencyMs: number(),
  // Schema 2 only (see `parseRunFile`). `null` means no reply text arrived
  // (the call failed); `""` is a paid empty reply, which production counts as
  // a failed call too. Kept optional here so schema-1 files keep parsing.
  rawReply: optional(nullable(string())),
})

const embeddingBatchRunSchema = object({
  index: number(),
  texts: number(),
  usage: usageRecordSchema,
  latencyMs: number(),
})

const embeddingItemRunSchema = object({
  id: string(),
  entryId: string(),
  predictedEntryId: string(),
  // The calibration trio (see types.ts). Optional because pre-calibration run
  // files carry only `similarity` — the committed store is append-only, so the
  // reader tolerates the older shape instead of refusing the gemini baseline.
  top1Similarity: optional(number()),
  trueSimilarity: optional(number()),
  runnerUpSimilarity: optional(nullable(number())),
  similarity: optional(number()),
  correct: boolean(),
})

const runHeaderSchema = {
  model: pipe(string(), minLength(1)),
  modelSlug: pipe(string(), minLength(1)),
  samples: samplesRefSchema,
  startedAt: string(),
  finishedAt: string(),
}

const visionRunSchema = object({
  schema: union([literal(1), literal(2)]),
  task: literal('vision'),
  ...runHeaderSchema,
  prompt: object({ id: string(), hash: string() }),
  generation: object({ temperature: number(), seed: number() }),
  // The transport's own schema: a hand-edited run file cannot claim a
  // reasoning shape the wire does not accept (`{effort: 'extreme'}`).
  reasoning: optional(chatReasoningSchema),
  pagesDir: string(),
  pages: array(visionPageRunSchema),
  totals: object({
    pages: number(),
    pagesOk: number(),
    parsedRows: number(),
    validRows: number(),
    invalidJson: number(),
    bannerRows: number(),
    rejects: rejectsSchema,
    usage: usageTotalsSchema,
    latencyMs: latencyTotalsSchema,
  }),
})

const embeddingRunSchema = object({
  schema: literal(1),
  task: literal('embedding'),
  ...runHeaderSchema,
  batchSize: number(),
  batches: array(embeddingBatchRunSchema),
  items: array(embeddingItemRunSchema),
  totals: object({
    batches: number(),
    texts: number(),
    entries: number(),
    items: number(),
    correct: number(),
    hardItems: number(),
    hardCorrect: number(),
    recallAt1: number(),
    hardRecallAt1: number(),
    usage: usageTotalsSchema,
    latencyMs: latencyTotalsSchema,
  }),
})

const benchRunSchema = variant('task', [visionRunSchema, embeddingRunSchema])

/**
 * Parse one run file, naming the offending field when it does not validate.
 *
 * Vision schema 2 adds `rawReply` per page so a parser/prompt change can be
 * re-scored offline. Schema 1 is still accepted (runs committed before the
 * capture existed), but the two shapes may not be mixed inside one file:
 * schema 2 must carry `rawReply` on every page, schema 1 must not.
 */
export function parseRunFile(raw: unknown, filePath: string): BenchRun {
  const parsed = safeParse(benchRunSchema, raw)
  if (!parsed.success) {
    const issue = parsed.issues[0]
    const at = issue.path?.map((item) => String(item.key)).join('.') ?? ''
    throw new BenchError(
      `${filePath} is not a schema-1/schema-2 benchmark run: ${at || '(root)'} — ` +
        `${issue.message}. Fix or restore the file from git; the run store is append-only.`
    )
  }
  const run = parsed.output
  if (run.task === 'vision') {
    const missing = run.pages.filter((page) => page.rawReply === undefined)
    const present = run.pages.filter((page) => page.rawReply !== undefined)
    if (run.schema === 2 && missing.length > 0) {
      throw new BenchError(
        `${filePath} declares vision schema 2 but page "${missing[0]!.id}" has no rawReply. ` +
          'Schema 2 pages always carry the raw reply (null when the call returned none); ' +
          'restore the file from git rather than editing it by hand.'
      )
    }
    if (run.schema === 1 && present.length > 0) {
      throw new BenchError(
        `${filePath} declares vision schema 1 but page "${present[0]!.id}" carries rawReply. ` +
          'The capture is an additive schema-2 field; a schema-1 file must not carry it.'
      )
    }
  }
  return run
}

/** All committed runs for one task, in file-name order (= model-slug order). */
export function listRuns(root: string, task: Task): BenchRun[] {
  const dir = runsDir(root, task)
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return []
    throw new BenchError(`cannot list ${dir}: ${errorMessage(error)}`)
  }
  const runs: BenchRun[] = []
  for (const name of names.filter((entry) => entry.endsWith('.json')).sort()) {
    const filePath = path.join(dir, name)
    const run = parseRunFile(readJson<unknown>(filePath), filePath)
    if (run.task !== task) {
      throw new BenchError(`${filePath} declares task "${String(run.task)}", expected "${task}"`)
    }
    const expectedSlug = name.slice(0, -'.json'.length)
    if (run.modelSlug !== expectedSlug) {
      throw new BenchError(
        `${filePath} declares modelSlug "${run.modelSlug}"; the file name must match`
      )
    }
    // The slug is derived from model + reasoning, so this catches a file whose
    // header claims a budget its name does not — the identity the report's
    // baseline selection and the store's overwrite guard both rely on.
    const derivedSlug = runSlug(run.model, reasoningOf(run))
    if (derivedSlug !== run.modelSlug) {
      throw new BenchError(
        `${filePath} declares modelSlug "${run.modelSlug}" but model "${run.model}" with ` +
          `reasoning "${reasoningLabel(reasoningOf(run))}" is "${derivedSlug}"; fix the file or ` +
          'rename it deliberately. The run store is append-only.'
      )
    }
    runs.push(run)
  }
  return runs
}

export function listAllRuns(root: string): { vision: BenchRun[]; embedding: BenchRun[] } {
  return { vision: listRuns(root, 'vision'), embedding: listRuns(root, 'embedding') }
}

export interface AppendableTarget {
  /** Absolute path the run will be written to. */
  filePath: string
  /** Whether the target already exists (only reachable with --force). */
  overwritten: boolean
  /**
   * Samples version of the run file this write would replace; null for a new
   * file. The CLI prints it, so a `--force` redo is never silent.
   */
  previousSamplesVersion: number | null
}

/**
 * The store's write guard. Order matters:
 *   1. samples version — every run for the task must share ONE version;
 *   2. overwrite — an existing run file for the same model AND reasoning
 *      setting is refused without --force (the same model at another reasoning
 *      setting is a DIFFERENT file, so it is a new run, not a rewrite);
 *   3. slug collision — two different model ids with the same file slug.
 * A failed guard makes NO call and writes NOTHING.
 */
export function assertAppendable(
  root: string,
  task: Task,
  model: string,
  samples: Samples,
  force: boolean,
  options: { dryRun?: boolean; reasoning?: ChatReasoning } = {}
): AppendableTarget {
  const reasoning = options.reasoning
  const existing = listRuns(root, task)
  const versions = [...new Set(existing.map((run) => run.samples.version))].sort((a, b) => a - b)
  if (versions.length > 1) {
    throw new BenchError(
      `${task} run store mixes samples versions ${versions.join(', ')}; ` +
        'the report would compare incompatible runs. Resolve the store before running.'
    )
  }
  const storeVersion = versions[0]
  if (storeVersion !== undefined && storeVersion !== samples.version) {
    throw new BenchError(
      `${task} run store is at samples v${storeVersion} but samples/version.json is v${samples.version}. ` +
        'A new run would be incomparable with the committed runs; archive/remove the old run set first ' +
        '(benchmarks/README.md §Upgrading the samples).'
    )
  }

  const filePath = runFile(root, task, model, reasoning)
  const overwritten = existsSync(filePath)
  let previousSamplesVersion: number | null = null
  if (overwritten) {
    const previous = parseRunFile(readJson<unknown>(filePath), filePath)
    previousSamplesVersion = previous.samples.version
    if (
      previous.model !== model ||
      reasoningLabel(reasoningOf(previous)) !== reasoningLabel(reasoning)
    ) {
      throw new BenchError(
        `model slug collision: "${model}" at reasoning "${reasoningLabel(reasoning)}" and ` +
          `"${previous.model}" at reasoning "${reasoningLabel(reasoningOf(previous))}" both map to ` +
          `${filePath}; rename one run file deliberately before running.`
      )
    }
    if (!force && options.dryRun !== true) {
      throw new BenchError(
        `refusing to overwrite ${path.relative(root, filePath)} (model "${model}" at reasoning ` +
          `"${reasoningLabel(reasoning)}" already ran at samples v${previous.samples.version}); ` +
          'pass --force to re-run it.'
      )
    }
  }
  return { filePath, overwritten, previousSamplesVersion }
}

export function writeRun(root: string, run: BenchRun): string {
  const filePath = runFile(root, run.task, run.model, reasoningOf(run))
  writeJsonAtomic(filePath, run)
  return filePath
}
