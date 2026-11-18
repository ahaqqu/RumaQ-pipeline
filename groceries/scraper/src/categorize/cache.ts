// Name-hash category cache (issue #373, "decision-model primary — each
// unique product name classified once"): the categorizer's durable state in
// the state dir (category-cache.json), mirroring catalog.json /
// embeddings.json — typed IO errors, ENOENT (or a corrupt file) is a fresh
// start, atomic saves. Keys are sha-256 of the product name; a taxoVersion
// bump invalidates wholesale (a v0.3 answer must never masquerade as a v0.2
// one), the same way the embedding cache keys on its model.

import { createHash } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import path from 'node:path'

import { Data, Effect } from 'effect'

import { BUCKETS } from './taxonomy.js'
import { writeFileAtomic, wrapIo } from '../util/io.js'

export class CategoryCacheIo extends Data.TaggedError('CategoryCacheIo')<{
  op: string
  path: string
  cause: unknown
  message: string
}> {}

const io = wrapIo(CategoryCacheIo)

/**
 * Where the name was answered: the decision model (primary), the sealed rules
 * head, or the search-grounded research pass (pipeline #177). A research
 * entry is FINAL like a model one — the pass is the last word on that name
 * for the taxonomy version — while a rules entry stays an upgrade candidate.
 * The tag used to be `'jev'`; an entry carrying the old tag fails
 * `isEntry` and recomputes once (fail-safe by design — a stale label never
 * masquerades as a fresh answer).
 */
export type CategorySource = 'model' | 'rules' | 'research'

export interface CategoryCacheEntry {
  category: string
  taxoVersion: string
  confidence: number | null
  source: CategorySource
}

export interface CategoryCache {
  taxoVersion: string
  entries: Record<string, CategoryCacheEntry>
}

export function emptyCache(taxoVersion: string): CategoryCache {
  return { taxoVersion, entries: {} }
}

/** The cache key: sha-256 of the exact product name (hex). */
export function nameHash(name: string): string {
  return createHash('sha256').update(name, 'utf8').digest('hex')
}

function isEntry(value: unknown): value is CategoryCacheEntry {
  if (typeof value !== 'object' || value === null) return false
  const entry = value as Partial<CategoryCacheEntry>
  return (
    // The category must be a SEALED bucket slug (issue #373): a hand-edited
    // or drifted cache entry must fail safe — the name recomputes (decision /
    // rules) instead of propagating a non-bucket string into the payload
    // and the explorer's filter domain.
    typeof entry.category === 'string' &&
    BUCKETS.includes(entry.category) &&
    typeof entry.taxoVersion === 'string' &&
    (entry.source === 'model' || entry.source === 'rules' || entry.source === 'research') &&
    (entry.confidence === null || typeof entry.confidence === 'number')
  )
}

/**
 * Load the cache. A taxoVersion mismatch returns an empty cache — entries
 * from another taxonomy version are incomparable (the embedding cache's
 * model-change precedent).
 */
export function loadCategoryCache(
  cacheFile: string,
  taxoVersion: string
): Effect.Effect<CategoryCache, CategoryCacheIo> {
  return io('read', cacheFile, async () => {
    let parsed: { taxoVersion?: unknown; entries?: unknown }
    try {
      parsed = JSON.parse(await readFile(cacheFile, 'utf8')) as {
        taxoVersion?: unknown
        entries?: unknown
      }
    } catch (cause) {
      // Corrupt file (truncated by a crash): pay the re-classification cost,
      // never brick the run. Real IO errors keep their typed mapping.
      if ((cause as NodeJS.ErrnoException)?.code) throw cause
      return emptyCache(taxoVersion)
    }
    if (
      parsed.taxoVersion !== taxoVersion ||
      !parsed.entries ||
      typeof parsed.entries !== 'object'
    ) {
      return emptyCache(taxoVersion)
    }
    const entries: Record<string, CategoryCacheEntry> = {}
    for (const [key, value] of Object.entries(parsed.entries)) {
      if (isEntry(value)) entries[key] = value
    }
    return { taxoVersion, entries }
  }).pipe(
    Effect.catchIf(
      (error) => (error.cause as NodeJS.ErrnoException)?.code === 'ENOENT',
      () => Effect.succeed(emptyCache(taxoVersion))
    )
  )
}

/**
 * The exact bytes the cache file holds: entry keys and entry fields in a fixed
 * order. The classifier's name pass runs several decision calls in flight, so
 * the in-memory `entries` object is populated in COMPLETION order — serializing
 * it as-is would make category-cache.json churn between two runs of the same
 * input and turn a no-op diff into noise. Sorted keys make the file a function
 * of the answers only.
 */
function serializeCache(cache: CategoryCache): CategoryCache {
  const entries: Record<string, CategoryCacheEntry> = {}
  for (const key of Object.keys(cache.entries).sort()) {
    const entry = cache.entries[key]!
    entries[key] = {
      category: entry.category,
      taxoVersion: entry.taxoVersion,
      confidence: entry.confidence,
      source: entry.source,
    }
  }
  return { taxoVersion: cache.taxoVersion, entries }
}

export function saveCategoryCache(
  cache: CategoryCache,
  cacheFile: string
): Effect.Effect<void, CategoryCacheIo> {
  return io('ensure-dir', path.dirname(cacheFile), () =>
    mkdir(path.dirname(cacheFile), { recursive: true })
  ).pipe(
    Effect.flatMap(() =>
      // Temp file + rename: an interrupted save can never truncate the cache.
      io('write', cacheFile, () =>
        writeFileAtomic(cacheFile, JSON.stringify(serializeCache(cache)) + '\n')
      )
    )
  )
}
