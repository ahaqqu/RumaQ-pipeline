// Frozen verifier-shadow samples: the pending pair-review rows, read-only from
// the RumaQ D1 table `match_review_items`.
//
// Layout (committed, append-only):
//   benchmarks/verifier/samples/version.json   manifest: source table + EXACT
//                                             query, snapshot date, counts,
//                                             file hash, identity-pair rule
//   benchmarks/verifier/samples/pairs.json     every frozen row: the D1
//                                             columns the task needs plus the
//                                             contract pair verbatim
//   benchmarks/verifier/probes/<date>-<topic>.json
//                                             a deliberate live probe's raw
//                                             request/response (the decisions
//                                             API question-type probe)
//   benchmarks/verifier/labels/<date>.json     the owner's verdict for every
//                                             identity pair (a human label,
//                                             never a DB decided row); pinned
//                                             to the sample it was decided on
//   benchmarks/verifier/runs/<model-slug>.json one run file per arm
//   benchmarks/verifier/report.md              generated offline, never edited
//
// The source is a database, so unlike the vision pages the sample cannot be
// re-fetched by a fresh clone: the rows themselves ARE the committed evidence.
// The manifest records the query that produced them; the loader verifies the
// pairs hash before any paid call, so an edited pair fails loudly instead of
// silently benchmarking different bytes.
//
// The table mixes two questions in one queue. A `taxonomy` flag (issue #373)
// is a SELF-PAIR: item and entry are the same product key, flagged because the
// category answer was low-confidence or disagreed with the rules head. That is
// not a pair-identity question, so the report splits the frozen set into
// identity pairs and self-pair controls — and the run still asks every pair so
// the self-pair set becomes a price-anchoring control for the production
// prompt (which sees the two prices) against the decider (which does not).

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'

import { BenchError, errorMessage, readJson, sha256, stableJson, writeJsonAtomic } from './store.js'

export const VERIFIER_DIR = 'benchmarks/verifier'
export const VERIFIER_SAMPLES_DIR = 'benchmarks/verifier/samples'
export const VERIFIER_RUNS_DIR = 'benchmarks/verifier/runs'
export const VERIFIER_PROBES_DIR = 'benchmarks/verifier/probes'
export const VERIFIER_LABELS_DIR = 'benchmarks/verifier/labels'
export const VERIFIER_REPORT_FILE = 'benchmarks/verifier/report.md'

export const VERIFIER_PAIRS_FILE = 'pairs.json'
export const VERIFIER_VERSION_FILE = 'version.json'

/** The source table and database the snapshot was read from. */
export const VERIFIER_SOURCE_TABLE = 'match_review_items'
export const VERIFIER_SOURCE_DATABASE = '0591e773-0f1b-48c9-b931-8280a00b9068'

/**
 * The EXACT read-only query the committed snapshot came from. It is one batch:
 * statement 1 is the frozen pending rows in a deterministic order, statement 2
 * is the decided-row count (the zero-labels fact), statement 3 is the count of
 * model-produced verdicts in review_ai_verdicts (also not labels).
 *
 *   cd /home/ahaqqu/Projects/RumaQ
 *   node node_modules/cf/bin/cf d1 query "$VERIFIER_SOURCE_DATABASE" \
 *     --sql "$(this constant)"
 *
 * The command is a maintainer path only: `bench.sh samples --task verifier`
 * reads its output and never talks to D1 itself.
 */
export const VERIFIER_SNAPSHOT_SQL = `SELECT id, item_product_key, entry_product_key, pair_data, reason, match_method, confidence, run_started_at, first_flagged_at, last_flagged_at, flag_count FROM match_review_items WHERE status = 'pending' ORDER BY last_flagged_at DESC, id ASC;
SELECT COUNT(*) AS decided FROM match_review_items WHERE status <> 'pending';
SELECT COUNT(*) AS ai_verdicts FROM review_ai_verdicts`

/** The defined verifier sample versions. v1 is sealed once committed. */
export const VERIFIER_SAMPLE_VERSIONS: readonly number[] = [1]

/** The one rule that separates an identity pair from a self-pair control. */
export const VERIFIER_IDENTITY_RULE =
  'pair.itemProductKey !== pair.entryProductKey. A self-pair carries the same product ' +
  'key on both sides (a taxonomy classification flag, issue #373), so asking whether ' +
  '"these two listings are the same product" has one answer by construction; it is ' +
  'frozen, counted and still asked as a price-anchoring control, never scored as an ' +
  'identity question.'

/**
 * The contract pair, verbatim. These are the fields the verifier prompt and the
 * decider state read; the object stored in `pairs.json` keeps EVERY field of
 * `pair_data` (the contract owns that schema), including the URL fields.
 */
export interface VerifierPairData {
  itemProductKey: string
  itemName: string
  itemBrand: string | null
  itemUnit: string | null
  itemPrice: number
  itemEffectiveUnitPrice: number | null
  itemStore: string
  itemBrochureUrl?: string | null
  itemSourceUrl?: string | null
  entryProductKey: string
  entryName: string
  entryBrand: string | null
  entryUnit: string | null
  entryPrice: number
  entryEffectiveUnitPrice: number | null
  entryStore: string
  matchMethod: string
  confidence: number
  reason: string
}

/** One frozen D1 row: the columns the task reads plus the verbatim pair. */
export interface VerifierSamplePair {
  /** Stable sample id (`p001`…), assigned in the query's row order. */
  id: string
  reviewItemId: string
  reason: string
  matchMethod: string
  confidence: number
  runStartedAt: string
  firstFlaggedAt: string
  lastFlaggedAt: string
  flagCount: number
  /** `pair_data` parsed, verbatim: every contract field, no re-derivation. */
  pair: VerifierPairData
}

export interface VerifierSource {
  table: string
  database: string
  /** Always 'pending': the queue's decided rows are not part of this sample. */
  status: 'pending'
  /** The EXACT batch query recorded above. */
  query: string
  /** ISO date of the snapshot (derived from `created`). */
  snapshotDate: string
  /** Rows in the table with status <> 'pending' at snapshot time — the labels. */
  decided: number
  /** Rows in review_ai_verdicts at snapshot time: model-produced, not labels. */
  aiVerdicts: number
}

export interface VerifierSampleCounts {
  pairs: number
  identityPairs: number
  selfPairs: number
  byReason: Record<string, number>
  byMatchMethod: Record<string, number>
}

export interface VerifierSamplesVersionFile {
  version: number
  created: string
  source: VerifierSource
  hashes: { pairs: string }
  counts: VerifierSampleCounts
  rules: { identityPair: string }
  notes: string[]
}

/** The loaded sample set: manifest fields plus the frozen pairs. */
export interface VerifierSamples {
  version: number
  created: string
  /** SHA-256 (hex) of `samples/version.json`, recorded in every run. */
  manifestHash: string
  /** SHA-256 (hex) of `samples/pairs.json`, from the manifest's own `hashes.pairs`. */
  pairsHash: string
  source: VerifierSource
  counts: VerifierSampleCounts
  rules: { identityPair: string }
  notes: string[]
  pairs: VerifierSamplePair[]
}

export function verifierSamplesFile(root: string, fileName: string): string {
  return path.join(root, VERIFIER_SAMPLES_DIR, fileName)
}

export function verifierRunsDir(root: string): string {
  return path.join(root, VERIFIER_RUNS_DIR)
}

export function verifierRunFile(root: string, slug: string): string {
  return path.join(verifierRunsDir(root), `${slug}.json`)
}

export function verifierReportFile(root: string): string {
  return path.join(root, VERIFIER_REPORT_FILE)
}

export function verifierProbesDir(root: string): string {
  return path.join(root, VERIFIER_PROBES_DIR)
}

export function verifierLabelsDir(root: string): string {
  return path.join(root, VERIFIER_LABELS_DIR)
}

/** A self-pair is the same product key on both sides — a classification flag. */
export function isSelfPair(
  pair: Pick<VerifierPairData, 'itemProductKey' | 'entryProductKey'>
): boolean {
  return pair.itemProductKey === pair.entryProductKey
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requireString(value: unknown, what: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new BenchError(`verifier samples: ${what} must be a non-empty string`)
  }
  return value
}

function requireNullableString(value: unknown, what: string): string | null {
  if (value === null) return null
  return requireString(value, what)
}

function requireNumber(value: unknown, what: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new BenchError(`verifier samples: ${what} must be a finite number`)
  }
  return value
}

function requireNullableNumber(value: unknown, what: string): number | null {
  if (value === null) return null
  return requireNumber(value, what)
}

function requireInteger(value: unknown, what: string, min = 0): number {
  const number = requireNumber(value, what)
  if (!Number.isInteger(number) || number < min) {
    throw new BenchError(`verifier samples: ${what} must be an integer >= ${min}`)
  }
  return number
}

/** Parse + validate one `pair_data` JSON string (the contract pair verbatim). */
export function parseVerifierPairData(raw: unknown, what: string): VerifierPairData {
  let value: unknown = raw
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw)
    } catch (error) {
      throw new BenchError(`verifier samples: ${what} is not valid JSON: ${errorMessage(error)}`)
    }
  }
  if (!isRecord(value)) throw new BenchError(`verifier samples: ${what} must be a JSON object`)
  const pair = value as unknown as VerifierPairData
  for (const key of [
    'itemProductKey',
    'itemName',
    'itemStore',
    'entryProductKey',
    'entryName',
    'entryStore',
    'matchMethod',
    'reason',
  ] as const) {
    requireString(pair[key], `${what}.${key}`)
  }
  for (const key of ['itemBrand', 'entryBrand', 'itemUnit', 'entryUnit'] as const) {
    requireNullableString(pair[key], `${what}.${key}`)
  }
  for (const key of ['itemPrice', 'entryPrice', 'confidence'] as const) {
    requireNumber(pair[key], `${what}.${key}`)
  }
  for (const key of ['itemEffectiveUnitPrice', 'entryEffectiveUnitPrice'] as const) {
    requireNullableNumber(pair[key], `${what}.${key}`)
  }
  return pair
}

interface SnapshotRow {
  id: string
  item_product_key: string
  entry_product_key: string
  pair_data: string
  reason: string
  match_method: string
  confidence: number
  run_started_at: string
  first_flagged_at: string
  last_flagged_at: string
  flag_count: number
}

interface SnapshotDump {
  rows: SnapshotRow[]
  decided: number
  aiVerdicts: number
}

/**
 * Parse the `cf d1 query` output of `VERIFIER_SNAPSHOT_SQL`: an array of one
 * result set per statement, in order. A plain row array or a single result set
 * is refused, so a truncated dump (e.g. only the rows query) cannot silently
 * freeze a sample without its zero-labels provenance.
 */
export function parseSnapshotDump(raw: unknown, what: string): SnapshotDump {
  if (!Array.isArray(raw) || raw.length !== 3) {
    throw new BenchError(
      `verifier samples: ${what} must be the 3-statement cf d1 query output (rows, decided, ` +
        `ai_verdicts); got ${Array.isArray(raw) ? `${raw.length} result set(s)` : typeof raw}. ` +
        `Re-run the query in VERIFIER_SNAPSHOT_SQL.`
    )
  }
  const sets = raw.map((entry, index) => {
    if (!isRecord(entry) || entry.success === false) {
      throw new BenchError(`verifier samples: ${what}[${index}] is not a successful result set`)
    }
    if (!Array.isArray(entry.results)) {
      throw new BenchError(`verifier samples: ${what}[${index}] has no "results" array`)
    }
    return entry.results as unknown[]
  })
  const rows = sets[0]!.map((entry, index) => {
    if (!isRecord(entry)) {
      throw new BenchError(`verifier samples: ${what} row ${index} is not an object`)
    }
    const pairData = requireString(entry.pair_data, `${what} row ${index} pair_data`)
    const pair = parseVerifierPairData(pairData, `${what} row ${index} pair_data`)
    const itemKey = requireString(entry.item_product_key, `${what} row ${index} item_product_key`)
    const entryKey = requireString(
      entry.entry_product_key,
      `${what} row ${index} entry_product_key`
    )
    if (pair.itemProductKey !== itemKey || pair.entryProductKey !== entryKey) {
      throw new BenchError(
        `verifier samples: ${what} row ${index} product keys disagree with its pair_data; ` +
          'the row and the contract pair must describe the same pair.'
      )
    }
    const reason = requireString(entry.reason, `${what} row ${index} reason`)
    const matchMethod = requireString(entry.match_method, `${what} row ${index} match_method`)
    const confidence = requireNumber(entry.confidence, `${what} row ${index} confidence`)
    if (
      pair.reason !== reason ||
      pair.matchMethod !== matchMethod ||
      pair.confidence !== confidence
    ) {
      throw new BenchError(
        `verifier samples: ${what} row ${index} reason/match_method/confidence disagree with its ` +
          'pair_data; the row is the scalar subset of the contract pair and must match it.'
      )
    }
    return {
      id: requireString(entry.id, `${what} row ${index} id`),
      item_product_key: itemKey,
      entry_product_key: entryKey,
      pair_data: pairData,
      reason,
      match_method: matchMethod,
      confidence,
      run_started_at: requireString(entry.run_started_at, `${what} row ${index} run_started_at`),
      first_flagged_at: requireString(
        entry.first_flagged_at,
        `${what} row ${index} first_flagged_at`
      ),
      last_flagged_at: requireString(entry.last_flagged_at, `${what} row ${index} last_flagged_at`),
      flag_count: requireInteger(entry.flag_count, `${what} row ${index} flag_count`, 1),
    }
  })
  const countOf = (setIndex: number, key: string): number => {
    const set = sets[setIndex]!
    if (set.length !== 1) {
      throw new BenchError(`verifier samples: ${what}[${setIndex}] must return exactly one row`)
    }
    const row = set[0]
    if (!isRecord(row)) {
      throw new BenchError(`verifier samples: ${what}[${setIndex}][0] is not an object`)
    }
    return requireInteger(row[key], `${what}[${setIndex}].${key}`, 0)
  }
  return {
    rows,
    decided: countOf(1, 'decided'),
    aiVerdicts: countOf(2, 'ai_verdicts'),
  }
}

/** Count by a free-form column, sorted keys (deterministic output). */
function countBy(rows: readonly VerifierSamplePair[], key: (row: VerifierSamplePair) => string) {
  const counts: Record<string, number> = {}
  for (const row of rows) {
    const value = key(row)
    counts[value] = (counts[value] ?? 0) + 1
  }
  return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
}

/** The counts duplicated in the manifest so `status` can print them unparsed. */
export function verifierSampleCounts(pairs: readonly VerifierSamplePair[]): VerifierSampleCounts {
  let identityPairs = 0
  for (const row of pairs) if (!isSelfPair(row.pair)) identityPairs += 1
  return {
    pairs: pairs.length,
    identityPairs,
    selfPairs: pairs.length - identityPairs,
    byReason: countBy(pairs, (row) => row.reason),
    byMatchMethod: countBy(pairs, (row) => row.matchMethod),
  }
}

function countsEqual(left: VerifierSampleCounts, right: VerifierSampleCounts): boolean {
  return stableJson(left) === stableJson(right)
}

export interface GenerateVerifierSamplesOptions {
  root: string
  /** `cf d1 query` output of `VERIFIER_SNAPSHOT_SQL`. */
  sourcePath: string
  version: number
  /** ISO timestamp for the manifest; injected so tests are deterministic. */
  created: string
  /** Output directory; defaults to the committed samples directory. */
  outDir?: string
  notes?: string[]
}

export interface GeneratedVerifierSamples {
  version: number
  counts: VerifierSampleCounts
  files: Array<{ fileName: string; bytes: number; sha256: string }>
}

/**
 * Freeze the pending queue into `pairs.json` + `version.json`. Refuses an
 * existing version: an append-only store cannot have one version mean two
 * sample sets (a new snapshot is a new version, never an edit).
 */
export function generateVerifierSamples(
  options: GenerateVerifierSamplesOptions
): GeneratedVerifierSamples {
  if (!VERIFIER_SAMPLE_VERSIONS.includes(options.version)) {
    throw new BenchError(
      `verifier samples: version ${options.version} is not a defined version ` +
        `(${VERIFIER_SAMPLE_VERSIONS.join(', ')})`
    )
  }
  const outDir = options.outDir ?? path.join(options.root, VERIFIER_SAMPLES_DIR)
  const versionPath = path.join(outDir, VERIFIER_VERSION_FILE)
  if (existsSync(versionPath)) {
    throw new BenchError(
      `verifier samples: ${versionPath} already exists — samples v${options.version} is sealed. ` +
        'A new snapshot is a new version (and a new file set); never redefine a committed one.'
    )
  }
  const snapshot = parseSnapshotDump(
    readJson<unknown>(options.sourcePath),
    path.basename(options.sourcePath)
  )
  if (snapshot.rows.length === 0) {
    throw new BenchError(
      'verifier samples: the snapshot has no pending rows; nothing to freeze. The queue is empty — ' +
        'do not commit an empty sample set (the run and report would be meaningless).'
    )
  }
  const seen = new Set<string>()
  const pairs: VerifierSamplePair[] = snapshot.rows.map((row, index) => {
    if (seen.has(row.id)) {
      throw new BenchError(`verifier samples: review item "${row.id}" appears more than once`)
    }
    seen.add(row.id)
    return {
      id: `p${String(index + 1).padStart(3, '0')}`,
      reviewItemId: row.id,
      reason: row.reason,
      matchMethod: row.match_method,
      confidence: row.confidence,
      runStartedAt: row.run_started_at,
      firstFlaggedAt: row.first_flagged_at,
      lastFlaggedAt: row.last_flagged_at,
      flagCount: row.flag_count,
      pair: parseVerifierPairData(row.pair_data, `review item ${row.id}`),
    }
  })
  const counts = verifierSampleCounts(pairs)
  const pairsText = stableJson(pairs)
  const manifest: VerifierSamplesVersionFile = {
    version: options.version,
    created: options.created,
    source: {
      table: VERIFIER_SOURCE_TABLE,
      database: VERIFIER_SOURCE_DATABASE,
      status: 'pending',
      query: VERIFIER_SNAPSHOT_SQL,
      snapshotDate: options.created.slice(0, 10),
      decided: snapshot.decided,
      aiVerdicts: snapshot.aiVerdicts,
    },
    hashes: { pairs: `sha256:${sha256(pairsText)}` },
    counts,
    rules: { identityPair: VERIFIER_IDENTITY_RULE },
    notes: options.notes ?? [],
  }
  const manifestText = stableJson(manifest)
  writeJsonAtomic(path.join(outDir, VERIFIER_PAIRS_FILE), pairs)
  writeJsonAtomic(versionPath, manifest)
  return {
    version: options.version,
    counts,
    files: [
      {
        fileName: VERIFIER_PAIRS_FILE,
        bytes: Buffer.byteLength(pairsText, 'utf8'),
        sha256: manifest.hashes.pairs,
      },
      {
        fileName: VERIFIER_VERSION_FILE,
        bytes: Buffer.byteLength(manifestText, 'utf8'),
        sha256: `sha256:${sha256(manifestText)}`,
      },
    ],
  }
}

function parseSource(raw: unknown, filePath: string): VerifierSource {
  if (!isRecord(raw)) throw new BenchError(`verifier samples: ${filePath} source must be an object`)
  const status = raw.status
  if (status !== 'pending') {
    throw new BenchError(`verifier samples: ${filePath} source.status must be "pending"`)
  }
  return {
    table: requireString(raw.table, `${filePath} source.table`),
    database: requireString(raw.database, `${filePath} source.database`),
    status: 'pending',
    query: requireString(raw.query, `${filePath} source.query`),
    snapshotDate: requireString(raw.snapshotDate, `${filePath} source.snapshotDate`),
    decided: requireInteger(raw.decided, `${filePath} source.decided`, 0),
    aiVerdicts: requireInteger(raw.aiVerdicts, `${filePath} source.aiVerdicts`, 0),
  }
}

function parsePairs(raw: unknown, filePath: string): VerifierSamplePair[] {
  if (!Array.isArray(raw)) {
    throw new BenchError(`verifier samples: ${filePath} must be a JSON array`)
  }
  if (raw.length === 0) throw new BenchError(`verifier samples: ${filePath} is empty`)
  const ids = new Set<string>()
  return raw.map((entry, index) => {
    if (!isRecord(entry)) {
      throw new BenchError(`verifier samples: ${filePath}[${index}] is not an object`)
    }
    const id = requireString(entry.id, `${filePath}[${index}].id`)
    if (ids.has(id)) throw new BenchError(`verifier samples: duplicate pair id "${id}"`)
    ids.add(id)
    return {
      id,
      reviewItemId: requireString(entry.reviewItemId, `${filePath}[${index}].reviewItemId`),
      reason: requireString(entry.reason, `${filePath}[${index}].reason`),
      matchMethod: requireString(entry.matchMethod, `${filePath}[${index}].matchMethod`),
      confidence: requireNumber(entry.confidence, `${filePath}[${index}].confidence`),
      runStartedAt: requireString(entry.runStartedAt, `${filePath}[${index}].runStartedAt`),
      firstFlaggedAt: requireString(entry.firstFlaggedAt, `${filePath}[${index}].firstFlaggedAt`),
      lastFlaggedAt: requireString(entry.lastFlaggedAt, `${filePath}[${index}].lastFlaggedAt`),
      flagCount: requireInteger(entry.flagCount, `${filePath}[${index}].flagCount`, 1),
      pair: parseVerifierPairData(entry.pair, `${filePath}[${index}].pair`),
    }
  })
}

/**
 * Load and integrity-check the frozen verifier samples. Runs BEFORE any model
 * call: an edited pair, a changed count or a stale manifest fails here instead
 * of producing an incomparable run.
 */
export function loadVerifierSamples(root: string): VerifierSamples {
  const versionPath = verifierSamplesFile(root, VERIFIER_VERSION_FILE)
  let versionRaw: string
  try {
    versionRaw = readFileSync(versionPath, 'utf8')
  } catch (error) {
    throw new BenchError(
      `verifier samples: cannot read ${versionPath} (${errorMessage(error)}). Freeze the queue ` +
        'with ./scripts/bench.sh samples --task verifier --version 1 --source <d1-output.json>.'
    )
  }
  const parsed = readJson<unknown>(versionPath)
  if (!isRecord(parsed)) throw new BenchError(`verifier samples: ${versionPath} must be an object`)
  const version = requireInteger(parsed.version, `${versionPath} version`, 1)
  if (!VERIFIER_SAMPLE_VERSIONS.includes(version)) {
    throw new BenchError(`verifier samples: ${versionPath} names unknown version ${version}`)
  }
  if (!isRecord(parsed.hashes)) {
    throw new BenchError(`verifier samples: ${versionPath} has no "hashes" object`)
  }
  const pairsHash = requireString(parsed.hashes.pairs, `${versionPath} hashes.pairs`)
  if (!isRecord(parsed.counts)) {
    throw new BenchError(`verifier samples: ${versionPath} has no "counts" object`)
  }
  if (!isRecord(parsed.rules)) {
    throw new BenchError(`verifier samples: ${versionPath} has no "rules" object`)
  }
  const identityRule = requireString(parsed.rules.identityPair, `${versionPath} rules.identityPair`)
  if (!Array.isArray(parsed.notes) || parsed.notes.some((note) => typeof note !== 'string')) {
    throw new BenchError(`verifier samples: ${versionPath} notes must be an array of strings`)
  }
  const source = parseSource(parsed.source, versionPath)

  const pairsPath = verifierSamplesFile(root, VERIFIER_PAIRS_FILE)
  let pairsText: string
  try {
    pairsText = readFileSync(pairsPath, 'utf8')
  } catch (error) {
    throw new BenchError(`verifier samples: cannot read ${pairsPath}: ${errorMessage(error)}`)
  }
  const actualHash = `sha256:${sha256(pairsText)}`
  if (actualHash !== pairsHash) {
    throw new BenchError(
      `verifier samples: ${pairsPath} does not match version.json (${pairsHash} != ${actualHash}). ` +
        'The sample bytes ARE the evidence; restore the committed file or regenerate the version.'
    )
  }
  const pairs = parsePairs(parseVerifierJson(pairsText, pairsPath), pairsPath)
  const counts = verifierSampleCounts(pairs)
  const declared = parsed.counts as unknown as VerifierSampleCounts
  // Compare the derived counts with the manifest's copy: a hand-edited count is
  // refused, and so is a pairs file whose contents were swapped consistently.
  if (!countsEqual(counts, declared)) {
    throw new BenchError(
      `verifier samples: ${versionPath} counts do not match ${VERIFIER_PAIRS_FILE} ` +
        `(declared ${JSON.stringify(declared)}, derived ${JSON.stringify(counts)}). ` +
        'Regenerate the sample; do not hand-edit the manifest.'
    )
  }
  return {
    version,
    created: requireString(parsed.created, `${versionPath} created`),
    manifestHash: sha256(versionRaw),
    pairsHash: pairsHash.replace(/^sha256:/, ''),
    source,
    counts,
    rules: { identityPair: identityRule },
    notes: parsed.notes as string[],
    pairs,
  }
}

function parseVerifierJson(raw: string, filePath: string): unknown {
  try {
    return JSON.parse(raw)
  } catch (error) {
    throw new BenchError(`verifier samples: ${filePath} is not valid JSON: ${errorMessage(error)}`)
  }
}

/** The frozen pairs split the report renders: identity pairs vs self-pair controls. */
export function splitVerifierPairs(samples: VerifierSamples): {
  identity: VerifierSamplePair[]
  self: VerifierSamplePair[]
} {
  return {
    identity: samples.pairs.filter((row) => !isSelfPair(row.pair)),
    self: samples.pairs.filter((row) => isSelfPair(row.pair)),
  }
}

// ---------------------------------------------------------------------------
// Live probe records (ancillary evidence, never a run)
// ---------------------------------------------------------------------------

/**
 * A deliberate live probe of the decisions question shape. It exists because
 * the decisions API's question `type` discriminator is narrower than the task
 * wording: `single_choice` is rejected with a 400 and `choice` is the real
 * single-choice type. The probe records the raw attempt per type so the
 * deviation is evidence, not folklore — the same convention as
 * `benchmarks/decisions/probes/`.
 */
export interface VerifierProbeAttempt {
  /** The `type` value sent (`single_choice`, `choice`, …). */
  questionType: string
  httpStatus: number
  accepted: boolean
  error: string | null
  rawResponse: string | null
}

export interface VerifierQuestionShapeProbe {
  type: 'question-shape'
  kind: string
  probedAt: string
  model: string
  resolvedModel: string | null
  /** Total measured `usage.cost` across the paid attempts. */
  costUsd: number
  calls: number
  attempts: VerifierProbeAttempt[]
}

/**
 * A second probe shape in the same directory: the price-anchoring variant
 * probe (issue #80) writes a full artifact of its own, and `status` lists it
 * without loading 177 records. The artifact is parsed in full by
 * `verifier-probe.ts`; this summary exists so the probe directory loader never
 * silently ignores a committed file.
 */
export interface VerifierVariantProbeSummary {
  type: 'variant-probe'
  kind: string
  probedAt: string
  model: string
  resolvedModel: string | null
  costUsd: number
  calls: number
  /** The variants the artifact measured, in canonical order. */
  variants: string[]
}

export type VerifierProbe = VerifierQuestionShapeProbe | VerifierVariantProbeSummary

function parseProbeAttempt(raw: unknown, what: string): VerifierProbeAttempt {
  if (!isRecord(raw)) throw new BenchError(`verifier samples: ${what} must be an object`)
  const status = requireInteger(raw.httpStatus, `${what}.httpStatus`, 100)
  if (typeof raw.accepted !== 'boolean') {
    throw new BenchError(`verifier samples: ${what}.accepted must be a boolean`)
  }
  return {
    questionType: requireString(raw.questionType, `${what}.questionType`),
    httpStatus: status,
    accepted: raw.accepted,
    error: raw.error === null ? null : requireString(raw.error, `${what}.error`),
    rawResponse:
      raw.rawResponse === null ? null : requireString(raw.rawResponse, `${what}.rawResponse`),
  }
}

/**
 * Parse one probe file; the shape is validated so a hand edit fails loudly.
 * Two shapes share the directory: the question-shape probe (`attempts`) and the
 * price-anchoring variant probe (`variants` + a `spend` block). A file with
 * neither is refused.
 */
export function parseVerifierProbe(raw: unknown, what: string): VerifierProbe {
  if (!isRecord(raw)) throw new BenchError(`verifier samples: ${what} must be a JSON object`)
  if (Array.isArray(raw.variants)) {
    if (raw.variants.length === 0) {
      throw new BenchError(`verifier samples: ${what}.variants must be a non-empty array`)
    }
    if (!isRecord(raw.spend)) {
      throw new BenchError(`verifier samples: ${what}.spend must be an object`)
    }
    return {
      type: 'variant-probe',
      kind: requireString(raw.kind, `${what}.kind`),
      probedAt: requireString(raw.probedAt, `${what}.probedAt`),
      model: requireString(raw.model, `${what}.model`),
      resolvedModel:
        raw.resolvedModel === null
          ? null
          : requireString(raw.resolvedModel, `${what}.resolvedModel`),
      costUsd: requireNumber(
        (raw.spend as Record<string, unknown>).measuredUsd,
        `${what}.spend.measuredUsd`
      ),
      calls: requireInteger((raw.spend as Record<string, unknown>).calls, `${what}.spend.calls`, 1),
      variants: raw.variants.map((entry, index) => {
        if (!isRecord(entry)) {
          throw new BenchError(`verifier samples: ${what}.variants[${index}] must be an object`)
        }
        return requireString(entry.variant, `${what}.variants[${index}].variant`)
      }),
    }
  }
  if (!Array.isArray(raw.attempts) || raw.attempts.length === 0) {
    throw new BenchError(`verifier samples: ${what}.attempts must be a non-empty array`)
  }
  return {
    type: 'question-shape',
    kind: requireString(raw.kind, `${what}.kind`),
    probedAt: requireString(raw.probedAt, `${what}.probedAt`),
    model: requireString(raw.model, `${what}.model`),
    resolvedModel:
      raw.resolvedModel === null ? null : requireString(raw.resolvedModel, `${what}.resolvedModel`),
    costUsd: requireNumber(raw.costUsd, `${what}.costUsd`),
    calls: requireInteger(raw.calls, `${what}.calls`, 1),
    attempts: raw.attempts.map((attempt, index) =>
      parseProbeAttempt(attempt, `${what}.attempts[${index}]`)
    ),
  }
}

/** Every committed probe file, in file-name order. Missing directory = none. */
export function loadVerifierProbes(root: string): VerifierProbe[] {
  const dir = verifierProbesDir(root)
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return []
    throw new BenchError(`cannot list ${dir}: ${errorMessage(error)}`)
  }
  return names
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => {
      const filePath = path.join(dir, name)
      return parseVerifierProbe(
        readJson<unknown>(filePath),
        path.posix.join(VERIFIER_PROBES_DIR, name)
      )
    })
}
