// Frozen decision samples: the 500-name draw and the hand-labelled gold set.
//
// Layout (committed, append-only):
//   benchmarks/decisions/samples/version.json  manifest: seed, draw rule,
//                                              taxonomy version/hash, file
//                                              hashes, counts, model-id probe
//                                              evidence, seal notes
//   benchmarks/decisions/samples/names.json    500 {id, name, sourceEntryId}
//   benchmarks/decisions/samples/gold.json     ~60 hand-labelled {name,
//                                              expected slug, rationale,
//                                              previousExpected when re-labelled}
//                                              plus the exclusions for taxonomy
//                                              ambiguity
//   benchmarks/decisions/probes/<date>-<topic>.json
//                                              a deliberate live probe's raw
//                                              request/response (one item, not
//                                              a model-id probe and not a run)
//
// The draw is deterministic and reproducible from the COMMITTED catalog
// (`benchmarks/samples/embedding-entries.json`), so a fresh clone can rebuild it
// byte for byte and a changed input fails the load instead of silently moving
// the benchmark. The gold labels are hand-written from the sealed taxonomy text
// (`src/categorize/taxonomy.ts`); no model answer is ever a label. A rationale
// quotes the taxonomy line it rests on, so a reviewer can check the label
// without trusting this harness.
//
// Nothing here calls a model or reads env. The load path runs before any paid
// call: a drifted sample file or a stale source is refused with zero spend.

import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

import { classifyByRules } from '../../src/categorize/rules.js'
import { BUCKETS, kategoriQuestion, TAXO_VERSION } from '../../src/categorize/taxonomy.js'
import {
  BenchError,
  errorMessage,
  readJson,
  sha256,
  stableJson,
  writeJsonAtomic,
  writeTextAtomic,
} from './store.js'
import type { EmbeddingEntrySample } from './types.js'

export const DECISION_DIR = 'benchmarks/decisions'
export const DECISION_SAMPLES_DIR = 'benchmarks/decisions/samples'
export const DECISION_RUNS_DIR = 'benchmarks/decisions/runs'
/**
 * Superseded runs, kept byte-for-byte as history under
 * `superseded/v<samplesVersion>/<model-slug>.json`. The ACTIVE store
 * (`runs/`) still holds exactly one samples generation — a run is written into
 * it only at the committed samples — while this archive is read-only evidence
 * the report prints marked `superseded`, with the draw overlap. `run` never
 * writes here; moving a file in is a deliberate PR action.
 */
export const DECISION_SUPERSEDED_DIR = 'benchmarks/decisions/superseded'
export const DECISION_REPORT_FILE = 'benchmarks/decisions/report.md'

export const DECISION_NAMES_FILE = 'names.json'
export const DECISION_GOLD_FILE = 'gold.json'
export const DECISION_VERSION_FILE = 'version.json'

/** The committed catalog the draw reads. The sample version hashes it. */
export const DECISION_SOURCE_FILE = 'benchmarks/samples/embedding-entries.json'

/** The v1 draw: 500 names, stratified over the sealed rules head. */
export const DECISION_SAMPLE_COUNT = 500

/**
 * The v1 draw seed. Changing it is a new samples version, never an edit — and
 * it did NOT change at v2: that bump re-derived the draw because the sealed
 * rules head moved three names between strata (taxonomy v0.3), not because the
 * salt changed.
 */
export const DECISION_DRAW_SEED = 'rumaq-decision-v1-20261109'

/**
 * The defined decision sample versions. The manifest schema is identical; a
 * version moves for a deliberate re-seal — v1 was the 500-name draw and gold
 * set at taxonomy **v0.2**, v2 the same schema re-sealed at **v0.3** (the three
 * taxonomy boundaries resolved), v3 re-sealed at **v0.4** (stationery promoted
 * from the catch-all to its own `alat-tulis-kantor` bucket), and v4 re-sealed at
 * **v0.5** (the three criteria-text edges the rules head already answered). v1,
 * v2 and v3 stay PARSEABLE — the generator reads the committed manifest as
 * `previous` and the report reads archived run headers as superseded evidence —
 * but only the committed version may start a new run, and `loadDecisionSamples`
 * refuses a manifest whose taxonomy seal is not the production prompt.
 */
export const DECISION_SAMPLE_VERSIONS: readonly number[] = [1, 2, 3, 4]

/** The unmatched stratum: the sealed rules head returns null for these names. */
export const UNMATCHED_STRATUM = 'unmatched'

export function decisionSamplesFile(root: string, fileName: string): string {
  return path.join(root, DECISION_SAMPLES_DIR, fileName)
}

export function decisionRunsDir(root: string): string {
  return path.join(root, DECISION_RUNS_DIR)
}

export function decisionRunFile(root: string, slug: string): string {
  return path.join(decisionRunsDir(root), `${slug}.json`)
}

export function decisionSupersededDir(root: string, samplesVersion?: number): string {
  const base = path.join(root, DECISION_SUPERSEDED_DIR)
  return samplesVersion === undefined ? base : path.join(base, `v${samplesVersion}`)
}

export function decisionSupersededFile(root: string, samplesVersion: number, slug: string): string {
  return path.join(decisionSupersededDir(root, samplesVersion), `${slug}.json`)
}

export function decisionReportFile(root: string): string {
  return path.join(root, DECISION_REPORT_FILE)
}

/**
 * The prompt identity every run records: the taxonomy version plus a SHA-256
 * over the exact `kategoriQuestion()` the request carries (instructions + the
 * 49 sealed criteria, in declaration order). Any wording edit moves the hash.
 */
export function taxonomyHash(): string {
  return `sha256:${sha256(JSON.stringify(kategoriQuestion()))}`
}

/** One drawn name. `id` is stable and file-local; the entry id is the join key. */
export interface DecisionNameSample {
  id: string
  name: string
  sourceEntryId: string
}

/** One hand-labelled gold item. */
export interface DecisionGoldItem {
  id: string
  name: string
  sourceEntryId: string
  /** The expected bucket slug, always one of `BUCKETS`. */
  expected: string
  /**
   * The label this item carried before a deliberate re-label, when it moved.
   * It is recorded, not inferred: a re-labelled item says what it used to
   * expect, so a reader can see the taxonomy edit that moved it. Absent on
   * items that never moved.
   */
  previousExpected?: string
  /** One line quoting the taxonomy text the label rests on. */
  rationale: string
}

/** A catalog name that cannot be labelled because the taxonomy text conflicts. */
export interface DecisionGoldExcluded {
  name: string
  sourceEntryId: string
  candidates: string[]
  reason: string
}

export interface DecisionGoldFile {
  version: number
  method: string
  taxonomy: { version: string; hash: string }
  items: DecisionGoldItem[]
  excluded: DecisionGoldExcluded[]
}

/** One model probe: which ids the decisions endpoint accepts, and what it said. */
export interface DecisionProbe {
  model: string
  status: number
  accepted: boolean
  resolvedModel: string | null
  error: string | null
  probedAt: string
}

/** The committed draw rule, spelled out so it can be re-run from the manifest. */
export interface DecisionDrawRule {
  seed: string
  count: number
  /** Repo-relative committed source file. */
  source: string
  sourceSha256: string
  /** The stratification function, by name and rule version. */
  strata: string
  /** The allocation rule, in words. */
  allocation: string
  /** The within-stratum order, in words. */
  order: string
}

export interface DecisionSamplesVersionFile {
  version: number
  task: 'decision'
  created: string
  draw: DecisionDrawRule
  taxonomy: { version: string; hash: string }
  hashes: { names: string; gold: string }
  counts: { names: number; goldItems: number; goldExcluded: number }
  /** Selected names per stratum (sums to `counts.names`). */
  strata: Record<string, number>
  /** Catalog entries per stratum (the allocation's denominator). */
  strataCatalog: Record<string, number>
  probes: DecisionProbe[]
  /**
   * Free-text seal notes, in author order. They exist for facts a hash cannot
   * carry — why this generation was sealed, and whether it was measured. v1/v2
   * predate the field and read as `[]`; a re-seal preserves the previous notes
   * unless new ones are supplied. Never generated from a clock or a model.
   */
  notes: string[]
}

/** The loaded, verified sample set. */
export interface DecisionSamples {
  version: number
  created: string
  draw: DecisionDrawRule
  taxonomy: { version: string; hash: string }
  counts: { names: number; goldItems: number; goldExcluded: number }
  strata: Record<string, number>
  strataCatalog: Record<string, number>
  probes: DecisionProbe[]
  notes: string[]
  /** SHA-256 of `version.json` when loaded; recorded in every run. */
  manifestHash: string
  /**
   * SHA-256 (hex) of the committed `gold.json` bytes; recorded in every run so
   * a later re-seal cannot silently re-score an old measurement.
   */
  goldSha256: string
  names: DecisionNameSample[]
  gold: DecisionGoldFile
  /** Catalog entries in the order they appear in the committed source. */
  entries: EmbeddingEntrySample[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requireString(value: unknown, what: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new BenchError(`decision samples: ${what} must be a non-empty string`)
  }
  return value
}

function requireInt(value: unknown, what: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new BenchError(`decision samples: ${what} must be a non-negative integer`)
  }
  return value
}

/** Parse the committed catalog from the repo root (or an explicit path). */
export function loadCatalogEntries(filePath: string): EmbeddingEntrySample[] {
  const raw = readJson<unknown>(filePath)
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new BenchError(`decision samples: ${filePath} must be a non-empty JSON array`)
  }
  const entries = raw.map((entry, index) => {
    if (!isRecord(entry)) {
      throw new BenchError(`decision samples: ${filePath}[${index}] is not an object`)
    }
    return {
      id: requireString(entry.id, `${filePath}[${index}].id`),
      name: requireString(entry.name, `${filePath}[${index}].name`),
    }
  })
  const ids = new Set<string>()
  for (const entry of entries) {
    if (ids.has(entry.id)) {
      throw new BenchError(`decision samples: duplicate catalog entry id "${entry.id}"`)
    }
    ids.add(entry.id)
  }
  return entries
}

/** Stable codepoint order (no locale dependence). */
function compareCodepoint(left: string, right: string): number {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

function stratumOf(name: string): string {
  return classifyByRules(name) ?? UNMATCHED_STRATUM
}

/** Stratum order: the taxonomy's declaration order, then `unmatched`. */
function orderedStrata(sizes: ReadonlyMap<string, number>): string[] {
  const known = BUCKETS.filter((slug) => (sizes.get(slug) ?? 0) > 0)
  const extra = [...sizes.keys()].filter((slug) => !BUCKETS.includes(slug)).sort(compareCodepoint)
  return [...known, ...extra]
}

/**
 * The seeded within-stratum order: `sha256("<seed>:<sourceEntryId>")` ascending,
 * then entry id. A hash order is a uniform draw without replacement that is
 * reproducible from the manifest alone — no PRNG implementation can drift.
 */
function hashOrder(seed: string, entry: EmbeddingEntrySample): string {
  return createHash('sha256').update(`${seed}:${entry.id}`).digest('hex')
}

function allocate(
  sizes: ReadonlyMap<string, number>,
  order: readonly string[],
  count: number
): Map<string, number> {
  if (count < order.length) {
    throw new BenchError(
      `decision samples: cannot draw ${count} names over ${order.length} non-empty strata ` +
        'with a floor of one per stratum; raise the count or lower the floor deliberately'
    )
  }
  const total = order.reduce((sum, slug) => sum + (sizes.get(slug) ?? 0), 0)
  const quotas = new Map<string, number>()
  let assigned = 0
  for (const slug of order) {
    quotas.set(slug, 1)
    assigned += 1
  }
  const remaining = count - assigned
  const fractions: Array<{ slug: string; fraction: number; size: number }> = []
  let floors = 0
  for (const slug of order) {
    const size = sizes.get(slug) ?? 0
    const exact = (remaining * size) / total
    const whole = Math.floor(exact)
    quotas.set(slug, 1 + whole)
    floors += whole
    fractions.push({ slug, fraction: exact - whole, size })
  }
  let leftover = remaining - floors
  fractions.sort(
    (left, right) =>
      right.fraction - left.fraction ||
      right.size - left.size ||
      compareCodepoint(left.slug, right.slug)
  )
  for (const item of fractions) {
    if (leftover <= 0) break
    quotas.set(item.slug, (quotas.get(item.slug) ?? 0) + 1)
    leftover -= 1
  }
  // The proportional maths must consume the whole count; a rounding bug is a
  // refusal, never a short sample.
  const sum = [...quotas.values()].reduce((acc, value) => acc + value, 0)
  if (sum !== count) {
    throw new BenchError(
      `decision samples: allocation produced ${sum} names, expected ${count} (bug in the draw)`
    )
  }
  return quotas
}

export interface DecisionDraw {
  names: DecisionNameSample[]
  /** Selected names per stratum. */
  strata: Record<string, number>
  /** Catalog entries per stratum, the allocation's denominator. */
  strataCatalog: Record<string, number>
}

/**
 * Draw `count` names from the committed catalog:
 *   1. stratum = `classifyByRules(name) ?? "unmatched"` (the sealed rules head,
 *      never a model);
 *   2. one name per non-empty stratum, so every exercised bucket appears;
 *   3. the rest allocated in proportion to stratum size (largest remainder);
 *   4. within a stratum, ascending `sha256("<seed>:<entryId>")`.
 * The result is sorted by (stratum, name, id) and numbered `n001…`, so the file
 * order is stable and reviewable; the SELECTION is the seeded hash order.
 */
export function drawDecisionNames(
  entries: readonly EmbeddingEntrySample[],
  seed: string,
  count = DECISION_SAMPLE_COUNT
): DecisionDraw {
  const byStratum = new Map<string, EmbeddingEntrySample[]>()
  for (const entry of entries) {
    const slug = stratumOf(entry.name)
    const bucket = byStratum.get(slug)
    if (bucket) bucket.push(entry)
    else byStratum.set(slug, [entry])
  }
  const sizes = new Map([...byStratum.entries()].map(([slug, list]) => [slug, list.length]))
  const order = orderedStrata(sizes)
  const quotas = allocate(sizes, order, count)

  const selected: Array<{ stratum: string; entry: EmbeddingEntrySample }> = []
  for (const slug of order) {
    const candidates = [...(byStratum.get(slug) ?? [])].sort(
      (left, right) =>
        compareCodepoint(hashOrder(seed, left), hashOrder(seed, right)) ||
        compareCodepoint(left.id, right.id)
    )
    const quota = quotas.get(slug) ?? 0
    if (candidates.length < quota) {
      throw new BenchError(
        `decision samples: stratum "${slug}" has ${candidates.length} entries but needs ${quota}`
      )
    }
    for (const entry of candidates.slice(0, quota)) selected.push({ stratum: slug, entry })
  }
  selected.sort(
    (left, right) =>
      order.indexOf(left.stratum) - order.indexOf(right.stratum) ||
      compareCodepoint(left.entry.name, right.entry.name) ||
      compareCodepoint(left.entry.id, right.entry.id)
  )

  const names: DecisionNameSample[] = selected.map((item, index) => ({
    id: `n${String(index + 1).padStart(3, '0')}`,
    name: item.entry.name,
    sourceEntryId: item.entry.id,
  }))
  const strata: Record<string, number> = {}
  for (const slug of order) strata[slug] = 0
  for (const item of selected) strata[item.stratum] = (strata[item.stratum] ?? 0) + 1
  const strataCatalog: Record<string, number> = {}
  for (const slug of order) strataCatalog[slug] = sizes.get(slug) ?? 0
  return { names, strata, strataCatalog }
}

function parseGold(raw: unknown, filePath: string): DecisionGoldFile {
  if (!isRecord(raw)) throw new BenchError(`decision samples: ${filePath} must be a JSON object`)
  if (raw.version !== 1) {
    throw new BenchError(
      `decision samples: ${filePath} version must be 1, got ${String(raw.version)}`
    )
  }
  const method = requireString(raw.method, `${filePath} method`)
  if (!isRecord(raw.taxonomy)) {
    throw new BenchError(`decision samples: ${filePath} has no taxonomy block`)
  }
  const taxonomy = {
    version: requireString(raw.taxonomy.version, `${filePath} taxonomy.version`),
    hash: requireString(raw.taxonomy.hash, `${filePath} taxonomy.hash`),
  }
  if (!Array.isArray(raw.items) || raw.items.length === 0) {
    throw new BenchError(`decision samples: ${filePath} has no items array`)
  }
  const items = raw.items.map((entry, index) => {
    if (!isRecord(entry)) {
      throw new BenchError(`decision samples: ${filePath} items[${index}] is not an object`)
    }
    const expected = requireString(entry.expected, `${filePath} items[${index}].expected`)
    if (!BUCKETS.includes(expected)) {
      throw new BenchError(
        `decision samples: ${filePath} items[${index}] expected "${expected}" is not a taxonomy bucket`
      )
    }
    // A re-label records where the item came from. Optional (a label that never
    // moved has no previous), but when present it must be a real bucket and
    // must actually differ — otherwise the field is decoration.
    let previousExpected: string | undefined
    if (entry.previousExpected !== undefined) {
      previousExpected = requireString(
        entry.previousExpected,
        `${filePath} items[${index}].previousExpected`
      )
      if (!BUCKETS.includes(previousExpected)) {
        throw new BenchError(
          `decision samples: ${filePath} items[${index}].previousExpected "${previousExpected}" ` +
            'is not a taxonomy bucket'
        )
      }
      if (previousExpected === expected) {
        throw new BenchError(
          `decision samples: ${filePath} items[${index}] records previousExpected === expected ` +
            `("${expected}"); only a label that moved carries a previous expectation`
        )
      }
    }
    return {
      id: requireString(entry.id, `${filePath} items[${index}].id`),
      name: requireString(entry.name, `${filePath} items[${index}].name`),
      sourceEntryId: requireString(
        entry.sourceEntryId,
        `${filePath} items[${index}].sourceEntryId`
      ),
      expected,
      ...(previousExpected === undefined ? {} : { previousExpected }),
      rationale: requireString(entry.rationale, `${filePath} items[${index}].rationale`),
    }
  })
  const excludedRaw = raw.excluded
  if (!Array.isArray(excludedRaw)) {
    throw new BenchError(`decision samples: ${filePath} has no excluded array`)
  }
  const excluded = excludedRaw.map((entry, index) => {
    if (!isRecord(entry)) {
      throw new BenchError(`decision samples: ${filePath} excluded[${index}] is not an object`)
    }
    if (!Array.isArray(entry.candidates) || entry.candidates.length < 2) {
      throw new BenchError(
        `decision samples: ${filePath} excluded[${index}].candidates must name the competing buckets`
      )
    }
    const candidates = entry.candidates.map((candidate, candidateIndex) =>
      requireString(candidate, `${filePath} excluded[${index}].candidates[${candidateIndex}]`)
    )
    for (const candidate of candidates) {
      if (!BUCKETS.includes(candidate)) {
        throw new BenchError(
          `decision samples: ${filePath} excluded[${index}] names unknown bucket "${candidate}"`
        )
      }
    }
    return {
      name: requireString(entry.name, `${filePath} excluded[${index}].name`),
      sourceEntryId: requireString(
        entry.sourceEntryId,
        `${filePath} excluded[${index}].sourceEntryId`
      ),
      candidates,
      reason: requireString(entry.reason, `${filePath} excluded[${index}].reason`),
    }
  })
  return { version: 1, method, taxonomy, items, excluded }
}

/** Check every gold name is a real committed catalog entry with that exact name. */
export function validateGold(
  gold: DecisionGoldFile,
  entries: readonly EmbeddingEntrySample[]
): void {
  if (gold.taxonomy.version !== TAXO_VERSION || gold.taxonomy.hash !== taxonomyHash()) {
    throw new BenchError(
      `decision samples: gold.json is labelled against taxonomy ${gold.taxonomy.version} ` +
        `(${gold.taxonomy.hash}) but production is ${TAXO_VERSION} (${taxonomyHash()}); ` +
        'relabel deliberately instead of editing scored inputs.'
    )
  }
  const byId = new Map(entries.map((entry) => [entry.id, entry.name]))
  const ids = new Set<string>()
  const names = new Set<string>()
  const entryIds = new Set<string>()
  for (const item of gold.items) {
    if (!BUCKETS.includes(item.expected)) {
      throw new BenchError(
        `decision samples: gold item "${item.id}" expected "${item.expected}" is not a taxonomy bucket`
      )
    }
    if (ids.has(item.id)) {
      throw new BenchError(`decision samples: duplicate gold item id "${item.id}"`)
    }
    ids.add(item.id)
    if (names.has(item.name) || entryIds.has(item.sourceEntryId)) {
      throw new BenchError(
        `decision samples: gold item "${item.id}" repeats a name/entry (accuracy cannot score it twice)`
      )
    }
    names.add(item.name)
    entryIds.add(item.sourceEntryId)
    const catalogName = byId.get(item.sourceEntryId)
    if (catalogName === undefined) {
      throw new BenchError(
        `decision samples: gold item "${item.id}" points at unknown entry "${item.sourceEntryId}"`
      )
    }
    if (catalogName !== item.name) {
      throw new BenchError(
        `decision samples: gold item "${item.id}" name "${item.name}" does not match catalog ` +
          `entry "${item.sourceEntryId}" ("${catalogName}"); labels must quote the frozen catalog`
      )
    }
  }
  const excludedEntries = new Set<string>()
  for (const excluded of gold.excluded) {
    const catalogName = byId.get(excluded.sourceEntryId)
    if (catalogName === undefined) {
      throw new BenchError(
        `decision samples: excluded entry "${excluded.sourceEntryId}" is not in the catalog`
      )
    }
    if (catalogName !== excluded.name) {
      throw new BenchError(
        `decision samples: excluded name "${excluded.name}" does not match entry ` +
          `"${excluded.sourceEntryId}" ("${catalogName}")`
      )
    }
    if (entryIds.has(excluded.sourceEntryId)) {
      throw new BenchError(
        `decision samples: entry "${excluded.sourceEntryId}" is both excluded for ambiguity and ` +
          'scored as a gold item; an exclusion is never scored'
      )
    }
    if (excludedEntries.has(excluded.sourceEntryId)) {
      throw new BenchError(
        `decision samples: excluded entry "${excluded.sourceEntryId}" is listed more than once`
      )
    }
    excludedEntries.add(excluded.sourceEntryId)
    if (new Set(excluded.candidates).size < 2) {
      throw new BenchError(
        `decision samples: excluded entry "${excluded.sourceEntryId}" must name two distinct buckets`
      )
    }
  }
}

/** Parse a probe list, whether from version.json or a `--probes` file. */
export function parseProbes(raw: unknown, what: string): DecisionProbe[] {
  if (!Array.isArray(raw)) throw new BenchError(`decision samples: ${what} must be a JSON array`)
  return raw.map((probe, index) => {
    if (!isRecord(probe)) {
      throw new BenchError(`decision samples: ${what}[${index}] is not an object`)
    }
    if (typeof probe.accepted !== 'boolean') {
      throw new BenchError(`decision samples: ${what}[${index}].accepted must be boolean`)
    }
    const resolvedModel = probe.resolvedModel
    if (resolvedModel !== null && typeof resolvedModel !== 'string') {
      throw new BenchError(
        `decision samples: ${what}[${index}].resolvedModel must be a string or null`
      )
    }
    const error = probe.error
    if (error !== null && typeof error !== 'string') {
      throw new BenchError(`decision samples: ${what}[${index}].error must be a string or null`)
    }
    return {
      model: requireString(probe.model, `${what}[${index}].model`),
      status: requireInt(probe.status, `${what}[${index}].status`),
      accepted: probe.accepted,
      resolvedModel,
      error,
      probedAt: requireString(probe.probedAt, `${what}[${index}].probedAt`),
    }
  })
}

/** Read a `--probes` JSON array from disk. */
export function loadProbeFile(filePath: string): DecisionProbe[] {
  return parseProbes(readJson<unknown>(filePath), filePath)
}

/**
 * The seal notes, whether from version.json or a `--notes` file: free text,
 * author-ordered, never empty. They are the only place the manifest can say
 * *why* a generation exists (a re-seal shipped without a re-run, a deliberate
 * re-label); the report prints them verbatim so the claim is auditable.
 */
export function parseNotes(raw: unknown, what: string): string[] {
  if (!Array.isArray(raw)) throw new BenchError(`decision samples: ${what} must be a JSON array`)
  return raw.map((note, index) => requireString(note, `${what}[${index}]`))
}

/** Read a `--notes` JSON array of strings from disk. */
export function loadNotesFile(filePath: string): string[] {
  return parseNotes(readJson<unknown>(filePath), filePath)
}

function parseVersionFile(raw: unknown, filePath: string): DecisionSamplesVersionFile {
  if (!isRecord(raw)) throw new BenchError(`decision samples: ${filePath} must be a JSON object`)
  const version = requireInt(raw.version, `${filePath} version`)
  if (!DECISION_SAMPLE_VERSIONS.includes(version)) {
    throw new BenchError(
      `decision samples: ${filePath} version must be one of ` +
        `${DECISION_SAMPLE_VERSIONS.join(', ')}, got ${String(raw.version)}`
    )
  }
  if (raw.task !== 'decision') {
    throw new BenchError(`decision samples: ${filePath} task must be "decision"`)
  }
  if (!isRecord(raw.draw)) throw new BenchError(`decision samples: ${filePath} has no draw block`)
  const draw: DecisionDrawRule = {
    seed: requireString(raw.draw.seed, `${filePath} draw.seed`),
    count: requireInt(raw.draw.count, `${filePath} draw.count`),
    source: requireString(raw.draw.source, `${filePath} draw.source`),
    sourceSha256: requireString(raw.draw.sourceSha256, `${filePath} draw.sourceSha256`),
    strata: requireString(raw.draw.strata, `${filePath} draw.strata`),
    allocation: requireString(raw.draw.allocation, `${filePath} draw.allocation`),
    order: requireString(raw.draw.order, `${filePath} draw.order`),
  }
  if (!isRecord(raw.taxonomy)) {
    throw new BenchError(`decision samples: ${filePath} has no taxonomy block`)
  }
  const taxonomy = {
    version: requireString(raw.taxonomy.version, `${filePath} taxonomy.version`),
    hash: requireString(raw.taxonomy.hash, `${filePath} taxonomy.hash`),
  }
  if (!isRecord(raw.hashes))
    throw new BenchError(`decision samples: ${filePath} has no hashes block`)
  const hashes = {
    names: requireString(raw.hashes.names, `${filePath} hashes.names`),
    gold: requireString(raw.hashes.gold, `${filePath} hashes.gold`),
  }
  if (!isRecord(raw.counts))
    throw new BenchError(`decision samples: ${filePath} has no counts block`)
  const counts = {
    names: requireInt(raw.counts.names, `${filePath} counts.names`),
    goldItems: requireInt(raw.counts.goldItems, `${filePath} counts.goldItems`),
    goldExcluded: requireInt(raw.counts.goldExcluded, `${filePath} counts.goldExcluded`),
  }
  if (!isRecord(raw.strata)) {
    throw new BenchError(`decision samples: ${filePath} has no strata block`)
  }
  const strata: Record<string, number> = {}
  for (const [slug, value] of Object.entries(raw.strata)) {
    strata[slug] = requireInt(value, `${filePath} strata.${slug}`)
  }
  if (!isRecord(raw.strataCatalog)) {
    throw new BenchError(`decision samples: ${filePath} has no strataCatalog block`)
  }
  const strataCatalog: Record<string, number> = {}
  for (const [slug, value] of Object.entries(raw.strataCatalog)) {
    strataCatalog[slug] = requireInt(value, `${filePath} strataCatalog.${slug}`)
  }
  const probes = parseProbes(raw.probes, `${filePath} probes`)
  // v1/v2 manifests predate the field; absent means "no seal notes", not a
  // malformed manifest.
  const notes = raw.notes === undefined ? [] : parseNotes(raw.notes, `${filePath} notes`)
  return {
    version,
    task: 'decision',
    created: requireString(raw.created, `${filePath} created`),
    draw,
    taxonomy,
    hashes,
    counts,
    strata,
    strataCatalog,
    probes,
    notes,
  }
}

function parseNames(raw: unknown, filePath: string): DecisionNameSample[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new BenchError(`decision samples: ${filePath} must be a non-empty JSON array`)
  }
  return raw.map((entry, index) => {
    if (!isRecord(entry)) {
      throw new BenchError(`decision samples: ${filePath}[${index}] is not an object`)
    }
    return {
      id: requireString(entry.id, `${filePath}[${index}].id`),
      name: requireString(entry.name, `${filePath}[${index}].name`),
      sourceEntryId: requireString(entry.sourceEntryId, `${filePath}[${index}].sourceEntryId`),
    }
  })
}

/**
 * Load and verify the decision samples. Every check runs before a paid call:
 *   1. version.json exists and its shape is known;
 *   2. names.json and gold.json match the hashes in version.json;
 *   3. the committed catalog still matches `draw.sourceSha256`;
 *   4. the taxonomy version/hash still match production;
 *   5. gold names are real committed catalog names, labelled against this
 *      taxonomy;
 *   6. re-running the documented draw reproduces names.json exactly.
 */
export function loadDecisionSamples(root: string): DecisionSamples {
  const versionPath = decisionSamplesFile(root, DECISION_VERSION_FILE)
  let versionRaw: string
  try {
    versionRaw = readFileSync(versionPath, 'utf8')
  } catch (error) {
    throw new BenchError(
      `decision samples: cannot read ${versionPath} (${errorMessage(error)}). Generate them with ` +
        '`./scripts/bench.sh samples --task decision --version 1`.'
    )
  }
  let versionJson: unknown
  try {
    versionJson = JSON.parse(versionRaw)
  } catch (error) {
    throw new BenchError(
      `decision samples: ${versionPath} is not valid JSON: ${errorMessage(error)}`
    )
  }
  const manifest = parseVersionFile(versionJson, versionPath)

  let goldSha256 = ''
  for (const [key, fileName] of [
    ['names', DECISION_NAMES_FILE],
    ['gold', DECISION_GOLD_FILE],
  ] as const) {
    const filePath = decisionSamplesFile(root, fileName)
    let text: string
    try {
      text = readFileSync(filePath, 'utf8')
    } catch (error) {
      throw new BenchError(`decision samples: cannot read ${filePath}: ${errorMessage(error)}`)
    }
    const digest = sha256(text)
    if (`sha256:${digest}` !== manifest.hashes[key]) {
      throw new BenchError(
        `decision samples: ${filePath} does not match version.json (${manifest.hashes[key]} != sha256:${digest}). ` +
          'Regenerate the samples deliberately instead of editing them.'
      )
    }
    if (key === 'gold') goldSha256 = digest
  }

  const sourcePath = path.resolve(root, manifest.draw.source)
  let sourceText: string
  try {
    sourceText = readFileSync(sourcePath, 'utf8')
  } catch (error) {
    throw new BenchError(
      `decision samples: cannot read the draw source ${sourcePath}: ${errorMessage(error)}`
    )
  }
  const sourceActual = `sha256:${sha256(sourceText)}`
  if (sourceActual !== manifest.draw.sourceSha256) {
    throw new BenchError(
      `decision samples: ${manifest.draw.source} is ${sourceActual}, but version.json sealed ` +
        `${manifest.draw.sourceSha256}; the draw would no longer be the committed one.`
    )
  }
  const entries = loadCatalogEntries(sourcePath)

  if (manifest.taxonomy.version !== TAXO_VERSION) {
    throw new BenchError(
      `decision samples: version.json pins taxonomy ${manifest.taxonomy.version}, production is ` +
        `${TAXO_VERSION}; a new taxonomy needs a new samples version and re-run.`
    )
  }
  if (manifest.taxonomy.hash !== taxonomyHash()) {
    throw new BenchError(
      `decision samples: version.json pins taxonomy hash ${manifest.taxonomy.hash}, production ` +
        `is ${taxonomyHash()}; the prompt changed, so the sample's labels would score a different task.`
    )
  }

  const names = parseNames(
    readJson<unknown>(decisionSamplesFile(root, DECISION_NAMES_FILE)),
    decisionSamplesFile(root, DECISION_NAMES_FILE)
  )
  const gold = parseGold(
    readJson<unknown>(decisionSamplesFile(root, DECISION_GOLD_FILE)),
    decisionSamplesFile(root, DECISION_GOLD_FILE)
  )
  validateGold(gold, entries)

  if (names.length !== manifest.draw.count || names.length !== manifest.counts.names) {
    throw new BenchError(
      `decision samples: names.json holds ${names.length} names but version.json says ` +
        `${manifest.draw.count} (draw) / ${manifest.counts.names} (counts)`
    )
  }
  if (gold.items.length !== manifest.counts.goldItems) {
    throw new BenchError(
      `decision samples: gold.json holds ${gold.items.length} items but version.json says ` +
        `${manifest.counts.goldItems}`
    )
  }
  if (gold.excluded.length !== manifest.counts.goldExcluded) {
    throw new BenchError(
      `decision samples: gold.json holds ${gold.excluded.length} exclusions but version.json says ` +
        `${manifest.counts.goldExcluded}`
    )
  }

  const byId = new Map(entries.map((entry) => [entry.id, entry.name]))
  const seenNames = new Set<string>()
  const seenEntries = new Set<string>()
  for (const item of names) {
    if (seenNames.has(item.id)) {
      throw new BenchError(`decision samples: duplicate name id "${item.id}"`)
    }
    seenNames.add(item.id)
    if (seenEntries.has(item.sourceEntryId)) {
      throw new BenchError(
        `decision samples: names.json draws entry "${item.sourceEntryId}" more than once`
      )
    }
    seenEntries.add(item.sourceEntryId)
    const catalogName = byId.get(item.sourceEntryId)
    if (catalogName === undefined) {
      throw new BenchError(
        `decision samples: names.json item "${item.id}" points at unknown entry "${item.sourceEntryId}"`
      )
    }
    if (catalogName !== item.name) {
      throw new BenchError(
        `decision samples: names.json item "${item.id}" name "${item.name}" does not match ` +
          `catalog entry "${item.sourceEntryId}"`
      )
    }
  }

  // Recomputation is the strongest check: the committed file must be exactly
  // what the documented rule produces from the committed source.
  const redrawn = drawDecisionNames(entries, manifest.draw.seed, manifest.draw.count)
  if (stableJson(redrawn.names) !== stableJson(names)) {
    throw new BenchError(
      'decision samples: names.json is not the documented draw over the committed catalog ' +
        `(seed "${manifest.draw.seed}", count ${manifest.draw.count}). Regenerate with ` +
        '`./scripts/bench.sh samples --task decision --version 1 --force` after confirming the change.'
    )
  }
  for (const slug of Object.keys(manifest.strata)) {
    if ((redrawn.strata[slug] ?? 0) !== manifest.strata[slug]) {
      throw new BenchError(
        `decision samples: version.json strata.${slug} is ${manifest.strata[slug]} but the draw ` +
          `has ${redrawn.strata[slug] ?? 0}`
      )
    }
  }

  return {
    version: manifest.version,
    created: manifest.created,
    draw: manifest.draw,
    taxonomy: manifest.taxonomy,
    counts: manifest.counts,
    strata: manifest.strata,
    strataCatalog: manifest.strataCatalog,
    probes: manifest.probes,
    notes: manifest.notes,
    manifestHash: sha256(versionRaw),
    goldSha256,
    names,
    gold,
    entries,
  }
}

export interface GenerateDecisionSamplesOptions {
  root: string
  version: number
  seed?: string
  count?: number
  source?: string
  outDir?: string
  /** ISO timestamp; explicit keeps tests deterministic. */
  created?: string
  probes?: DecisionProbe[]
  /**
   * Seal notes (why this generation exists / whether it was measured). When
   * omitted, a re-seal preserves the previous manifest's notes; pass `[]` to
   * clear them deliberately.
   */
  notes?: string[]
  force?: boolean
}

export interface GeneratedDecisionSamples {
  version: number
  files: Array<{ fileName: string; bytes: number; sha256: string }>
  counts: { names: number; goldItems: number; goldExcluded: number }
  strata: Record<string, number>
}

/**
 * Regenerate `names.json` and `version.json` from the committed catalog. Gold
 * is hand-written and is NEVER generated: it is validated and sealed here.
 *
 * A version defines a sample set and a set cannot be redefined: regenerating an
 * EXISTING version needs `--force` (the old bytes stay in git history). Writing
 * a NEW version is the documented bump and needs no force — but it replaces
 * `version.json`, so the committed runs at the old version become superseded
 * evidence and the store refuses to mix them with new runs until they are
 * archived.
 */
export function generateDecisionSamples(
  options: GenerateDecisionSamplesOptions
): GeneratedDecisionSamples {
  const outDir = path.resolve(options.outDir ?? path.join(options.root, DECISION_SAMPLES_DIR))
  const versionPath = path.join(outDir, DECISION_VERSION_FILE)
  const namesPath = path.join(outDir, DECISION_NAMES_FILE)
  const goldPath = path.join(outDir, DECISION_GOLD_FILE)
  if (!DECISION_SAMPLE_VERSIONS.includes(options.version)) {
    throw new BenchError(
      `decision samples: version must be one of ${DECISION_SAMPLE_VERSIONS.join(', ')} ` +
        `(the defined decision sample versions), got ${options.version}`
    )
  }
  let previous: DecisionSamplesVersionFile | null = null
  if (existsSync(versionPath)) {
    previous = parseVersionFile(readJson<unknown>(versionPath), versionPath)
    if (previous.version === options.version && !options.force) {
      throw new BenchError(
        `decision samples: ${versionPath} already exists (v${previous.version}); the sample set is ` +
          'sealed — pass --force to regenerate it deliberately (the old bytes stay in git history).'
      )
    }
  }
  if (!existsSync(goldPath)) {
    throw new BenchError(
      `decision samples: ${goldPath} is missing. gold.json is hand-labelled and never generated; ` +
        'create it from the sealed taxonomy before generating the draw.'
    )
  }
  const sourcePath = path.resolve(options.source ?? path.join(options.root, DECISION_SOURCE_FILE))
  const entries = loadCatalogEntries(sourcePath)
  const seed = options.seed ?? DECISION_DRAW_SEED
  const count = options.count ?? DECISION_SAMPLE_COUNT
  const drawn = drawDecisionNames(entries, seed, count)
  const gold = parseGold(readJson<unknown>(goldPath), goldPath)
  validateGold(gold, entries)

  const sourceHash = `sha256:${sha256(readFileSync(sourcePath))}`
  const namesText = stableJson(drawn.names)
  const goldText = readFileSync(goldPath, 'utf8')
  const probes = [...(options.probes ?? previous?.probes ?? [])].sort(
    (left, right) =>
      compareCodepoint(left.model, right.model) ||
      compareCodepoint(left.probedAt, right.probedAt) ||
      left.status - right.status
  )
  // Seal notes survive a re-seal unless the maintainer supplies new ones (or
  // clears them with `[]`): the reason a generation exists outlives the bump.
  // Validate them here as well as at load time — a note that cannot be read
  // back must not be sealed into the manifest.
  const notes = parseNotes(options.notes ?? previous?.notes ?? [], 'notes')
  const manifest: DecisionSamplesVersionFile = {
    version: options.version,
    task: 'decision',
    // A re-seal at the same version keeps the sample's original creation time; a
    // version bump is a new sample set and gets its own.
    created:
      options.created ??
      (previous !== null && previous.version === options.version ? previous.created : undefined) ??
      new Date().toISOString(),
    draw: {
      seed,
      count,
      source: DECISION_SOURCE_FILE,
      sourceSha256: sourceHash,
      strata:
        'classifyByRules(name) from the sealed rules head (src/categorize/rules.ts); ' +
        `null becomes "${UNMATCHED_STRATUM}"`,
      allocation:
        'one name per non-empty stratum, the remainder proportional to stratum size by largest ' +
        'remainder (ties: larger stratum, then codepoint order)',
      order: 'within a stratum, ascending sha256("<seed>:<sourceEntryId>")',
    },
    taxonomy: { version: TAXO_VERSION, hash: taxonomyHash() },
    hashes: {
      names: `sha256:${sha256(namesText)}`,
      gold: `sha256:${sha256(goldText)}`,
    },
    counts: {
      names: drawn.names.length,
      goldItems: gold.items.length,
      goldExcluded: gold.excluded.length,
    },
    strata: drawn.strata,
    strataCatalog: drawn.strataCatalog,
    probes,
    notes,
  }

  writeTextAtomic(namesPath, namesText)
  writeJsonAtomic(versionPath, manifest)
  const files = [DECISION_NAMES_FILE, DECISION_GOLD_FILE, DECISION_VERSION_FILE].map((fileName) => {
    const filePath = path.join(outDir, fileName)
    const text = readFileSync(filePath)
    return { fileName, bytes: text.byteLength, sha256: `sha256:${sha256(text)}` }
  })
  return {
    version: options.version,
    files,
    counts: manifest.counts,
    strata: manifest.strata,
  }
}

/** The run-file identity of a model id; identical rule to the other tasks. */
export function decisionModelSlug(model: string): string {
  const slug = model
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  if (slug.length === 0) throw new BenchError(`model id "${model}" has an empty file slug`)
  return slug
}
