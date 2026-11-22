// Catalog + embedding-cache persistence — the matcher's durable state in
// the state dir (catalog.json, embeddings.json), mirroring the novelty
// state's load/save idiom: typed IO errors, ENOENT is a fresh start, junk
// entries (and corrupt state) are dropped rather than crashing the daily
// run. Saves are atomic (temp file + rename) so an interrupted write can
// never leave a truncated file behind.
//
// Issue #63: `embeddings.json` is no longer decimal-float JSON. Its format,
// in-memory matrix and working-set guard live in embedding-cache.ts; this
// module owns the file plumbing: the format sniff, the streaming new-format
// read (header line, then base64 straight into the matrix), the one-time
// legacy migration, the atomic write, and the integrity check: the header's
// sha256 of the payload bytes is verified after the decode, so a substituted
// or damaged blob is discarded instead of being loaded as this cache's
// vectors. A stale `*.tmp-*` sibling left by an interrupted save is reaped on
// the next load. The cache is a derived store — a corrupt one is discarded
// and re-embedded, never a reason to fail the night — but a cache whose
// projected working set exceeds the configured budget FAILS the run with the
// typed `EmbeddingCacheTooLarge`: re-embedding it would cost money and
// re-create the OOM that #63 exists to end.

import { mkdir, open, readFile } from 'node:fs/promises'
import path from 'node:path'

import { Data, Effect } from 'effect'

import { pruneStaleAtomicTemps } from '../util/atomic-temp.js'
import { writeFileAtomic, writeFileAtomicParts, wrapIo } from '../util/io.js'
import {
  allocateEmbeddingCache,
  DEFAULT_EMBEDDING_CACHE_MAX_BYTES,
  EmbeddingBlobDecoder,
  EmbeddingCacheCorruptError,
  EmbeddingCacheTooLarge,
  embeddingCachePayloadSha256,
  embeddingCacheTooLarge,
  emptyCache,
  formatBytes,
  MAX_EMBEDDING_CACHE_HEADER_BYTES,
  parseEmbeddingCacheHeader,
  parseLegacyEmbeddingCache,
  projectedEmbeddingCacheBytes,
  serializeEmbeddingCacheHeader,
  type EmbeddingCache,
} from './embedding-cache.js'
import { emptyCatalog, type Catalog, type CatalogEntry } from './matcher.js'

export class CatalogIo extends Data.TaggedError('CatalogIo')<{
  op: string
  path: string
  cause: unknown
  message: string
}> {}

const io = wrapIo(CatalogIo)

/** True when the error is an fs ENOENT (missing state file → fresh start). */
function isEnoent(error: CatalogIo | EmbeddingCacheTooLarge): boolean {
  return error._tag === 'CatalogIo' && (error.cause as NodeJS.ErrnoException)?.code === 'ENOENT'
}

function isEntry(value: unknown): value is CatalogEntry {
  if (typeof value !== 'object' || value === null) return false
  const entry = value as Partial<CatalogEntry>
  return typeof entry.productKey === 'string' && typeof entry.name === 'string'
}

/**
 * The key-derivation epoch the on-disk catalog was written under. Epoch 1 is
 * the pre-switch derivation (`makeProductKey` over the raw sighting strings);
 * epoch 2 is the naming key switch (the multivariant naming spec's migration
 * step, docs/plan/multivariant-naming.md §7.3 — keys derive through the
 * naming normalizer's stages A–D). A catalog from a different epoch holds
 * product keys of ANOTHER identity format: matching against them would
 * publish pre-switch keys into the rebuilt registry, so the file is
 * discarded and the next run re-founds everything under the current
 * derivation — the local catalog is derived state (the registry is the
 * durable identity store), and this is the repo's simplest-destructive-change
 * rule applied to the one seam that could keep old-format keys alive.
 */
export const CATALOG_KEY_EPOCH = 2

export function loadCatalog(catalogFile: string): Effect.Effect<Catalog, CatalogIo> {
  return io('read', catalogFile, async () => {
    let parsed: { entries?: unknown; keyEpoch?: unknown }
    try {
      parsed = JSON.parse(await readFile(catalogFile, 'utf8')) as {
        entries?: unknown
        keyEpoch?: unknown
      }
    } catch (cause) {
      // Real IO errors (unreadable file) keep their typed mapping; a corrupt
      // file — e.g. truncated by a crash before saves were atomic — starts
      // fresh instead of bricking every subsequent run (same philosophy as
      // junk-entry dropping below).
      if ((cause as NodeJS.ErrnoException)?.code) throw cause
      return emptyCatalog()
    }
    // An epoch-less file predates the stamp (a pre-switch catalog): its keys
    // are the raw-string v1 keys the switch replaced — discard, never load.
    if (parsed.keyEpoch !== CATALOG_KEY_EPOCH) return emptyCatalog()
    const entries: Record<string, CatalogEntry> = {}
    if (parsed.entries && typeof parsed.entries === 'object') {
      for (const [key, value] of Object.entries(parsed.entries)) {
        if (isEntry(value)) entries[key] = value
      }
    }
    return { entries }
  }).pipe(
    Effect.catchIf(
      (error) => (error.cause as NodeJS.ErrnoException)?.code === 'ENOENT',
      () => Effect.succeed(emptyCatalog())
    )
  )
}

export function saveCatalog(catalog: Catalog, catalogFile: string): Effect.Effect<void, CatalogIo> {
  return io('ensure-dir', path.dirname(catalogFile), () =>
    mkdir(path.dirname(catalogFile), { recursive: true })
  ).pipe(
    Effect.flatMap(() =>
      // Temp file + rename: a kill mid-save (OOM under MemoryMax=1G,
      // disk-full) must never leave a truncated catalog behind. The wire
      // format stamps the key epoch (CATALOG_KEY_EPOCH) so a future
      // derivation change can discard stale catalogs the same way. The
      // stamp is spread LAST (#215 review C3) so a future Catalog.keyEpoch
      // field can never override it.
      io('write', catalogFile, () =>
        writeFileAtomic(
          catalogFile,
          JSON.stringify({ ...catalog, keyEpoch: CATALOG_KEY_EPOCH }, null, 2) + '\n'
        )
      )
    )
  )
}

// --- Embedding cache file --------------------------------------------------

/** First bytes of the post-#63 cache file: the header's schema marker. */
const NEW_FORMAT_PREFIX = '{"schema":"'

/** Read size for the header line (it grows with the id list, ~100 KB today). */
const HEADER_READ_CHUNK = 64 * 1024

/** Read size for the base64 payload; decoded straight into the matrix. */
const BLOB_READ_CHUNK = 1024 * 1024

/** Where a load's cache came from — journal material, not state. */
export type EmbeddingCacheSource = 'new' | 'migrated' | 'legacy' | 'mismatch' | 'corrupt'

interface EmbeddingCacheRead {
  cache: EmbeddingCache
  source: EmbeddingCacheSource
  /** Journal lines for anything surprising (migration, discard, corruption). */
  notes: string[]
}

type EmbeddingCacheReadResult =
  | { kind: 'ok'; value: EmbeddingCacheRead }
  | { kind: 'too-large'; error: EmbeddingCacheTooLarge }

/**
 * What the startup budget check learned without allocating the matrix. The
 * pipeline logs it so a warm cache's size is visible in the journal on every
 * night; `legacy` defers to the migration, which enforces the same budget
 * row by row (the decimal header has no count/dims to project from).
 */
export interface EmbeddingCacheBudgetCheck {
  source: 'new' | 'legacy' | 'mismatch' | 'corrupt' | 'missing'
  count: number
  dims: number
  projectedBytes: number
}

async function readPrefix(file: string): Promise<Buffer> {
  const handle = await open(file, 'r')
  try {
    const prefix = Buffer.allocUnsafe(NEW_FORMAT_PREFIX.length)
    const { bytesRead } = await handle.read(prefix, 0, prefix.length, 0)
    return prefix.subarray(0, bytesRead)
  } finally {
    await handle.close()
  }
}

function isNewFormat(prefix: Buffer): boolean {
  return prefix.toString('latin1') === NEW_FORMAT_PREFIX
}

/**
 * Read the header line (bytes up to the first newline). Bounded so a corrupt
 * file cannot make the loader assemble an unbounded string.
 */
async function readHeaderLine(
  handle: Awaited<ReturnType<typeof open>>,
  maxBytes: number
): Promise<string> {
  const parts: Buffer[] = []
  let total = 0
  for (;;) {
    const chunk = Buffer.allocUnsafe(HEADER_READ_CHUNK)
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, total)
    if (bytesRead === 0) {
      throw new EmbeddingCacheCorruptError(
        'the header line has no newline before the end of the file'
      )
    }
    const newline = chunk.subarray(0, bytesRead).indexOf(0x0a)
    if (newline !== -1) {
      parts.push(chunk.subarray(0, newline))
      return Buffer.concat(parts).toString('utf8')
    }
    parts.push(chunk.subarray(0, bytesRead))
    total += bytesRead
    if (total > maxBytes) {
      throw new EmbeddingCacheCorruptError(
        `the header line exceeds ${formatBytes(maxBytes)} (no newline found)`
      )
    }
  }
}

/** Decode the base64 payload from `startOffset` to EOF into the matrix. */
async function streamEmbeddingBlob(
  handle: Awaited<ReturnType<typeof open>>,
  startOffset: number,
  decoder: EmbeddingBlobDecoder
): Promise<void> {
  const chunk = Buffer.allocUnsafe(BLOB_READ_CHUNK)
  let position = startOffset
  for (;;) {
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, position)
    if (bytesRead === 0) break
    position += bytesRead
    decoder.push(chunk.toString('utf8', 0, bytesRead))
  }
  decoder.finish()
}

/**
 * The atomic write: header line, then the matrix encoded as base64 in
 * 768 KiB byte chunks (whole base64 groups each) so neither the payload
 * string nor a whole-file concatenation is ever materialised — the write
 * peak stays at the live matrix plus one ~1 MB part.
 */
function* embeddingCacheParts(header: string, cache: EmbeddingCache): Generator<string> {
  yield `${header}\n`
  const byteLength = cache.ids.length * cache.dims * 4
  const bytes = new Uint8Array(cache.vectors.buffer, cache.vectors.byteOffset, byteLength)
  const chunkBytes = 3 * 256 * 1024
  for (let offset = 0; offset < byteLength; offset += chunkBytes) {
    const end = Math.min(offset + chunkBytes, byteLength)
    yield Buffer.from(bytes.buffer, bytes.byteOffset + offset, end - offset).toString('base64')
  }
  yield '\n'
}

/** Write `cache` to `cacheFile` atomically, in the post-#63 format. */
export async function writeEmbeddingCacheFile(
  cache: EmbeddingCache,
  cacheFile: string
): Promise<void> {
  await mkdir(path.dirname(cacheFile), { recursive: true })
  // One extra pass over the matrix (~48 MB for the current cache, tens of ms)
  // stamps the header with the payload digest the loader verifies — see
  // embeddingCachePayloadSha256.
  const sha256 = embeddingCachePayloadSha256(cache)
  await writeFileAtomicParts(
    cacheFile,
    embeddingCacheParts(serializeEmbeddingCacheHeader(cache, sha256), cache)
  )
}

export interface LoadEmbeddingCacheOptions {
  /** Working-set ceiling in bytes (see DEFAULT_EMBEDDING_CACHE_MAX_BYTES). */
  maxBytes?: number
  /** Journal sink for migration/discard notes. */
  log?: (message: string) => void
  /**
   * Test seam for the legacy migration write: production passes nothing and
   * gets the real atomic writer. Tests use it to prove a failed migration
   * leaves the old file byte-for-byte usable.
   */
  migrateWrite?: (cache: EmbeddingCache, cacheFile: string) => Promise<void>
}

/**
 * Read `file` into a cache, migrating the pre-#63 decimal-JSON format in
 * place. Domain outcomes are returned (not thrown) so the Effect wrapper can
 * map them to the two policies: corruption → empty cache + journal note,
 * over budget → typed `EmbeddingCacheTooLarge`. fs errors still throw and are
 * mapped to `CatalogIo`.
 */
async function readEmbeddingCacheBody(
  file: string,
  model: string,
  options: LoadEmbeddingCacheOptions
): Promise<EmbeddingCacheReadResult> {
  const maxBytes = options.maxBytes ?? DEFAULT_EMBEDDING_CACHE_MAX_BYTES
  const legacy = (note: string): EmbeddingCacheReadResult => ({
    kind: 'ok',
    value: { cache: emptyCache(model, { maxBytes }), source: 'mismatch', notes: [note] },
  })
  try {
    const prefix = await readPrefix(file)
    if (isNewFormat(prefix)) {
      const handle = await open(file, 'r')
      try {
        const headerLine = await readHeaderLine(handle, MAX_EMBEDDING_CACHE_HEADER_BYTES)
        const header = parseEmbeddingCacheHeader(headerLine)
        if (header.model !== model) {
          return legacy(
            `[embedding-cache] ${file} holds model "${header.model}", not "${model}" — discarding ` +
              'it (vectors from different models are incomparable; the next save rewrites it)'
          )
        }
        // The guard runs inside allocateEmbeddingCache, before the matrix (or
        // the payload) is allocated.
        const cache = allocateEmbeddingCache(header, maxBytes)
        const decoder = new EmbeddingBlobDecoder(cache)
        await streamEmbeddingBlob(handle, Buffer.byteLength(headerLine, 'utf8') + 1, decoder)
        // Integrity (review A2): the length checks prove the payload is
        // well-formed base64 of the declared size, not that it is *this*
        // cache's data. A substituted 48 MB blob of the same shape passes
        // every other check and would silently poison cosines, so the digest
        // the writer stamped is verified before the cache is used. A mismatch
        // is corruption: discard + re-embed, never trust.
        const actual = embeddingCachePayloadSha256(cache)
        if (actual !== header.sha256) {
          throw new EmbeddingCacheCorruptError(
            `the vector payload does not match the header's sha256 (header ${header.sha256.slice(0, 12)}…, ` +
              `payload ${actual.slice(0, 12)}…) — the file was substituted or damaged`
          )
        }
        return { kind: 'ok', value: { cache, source: 'new', notes: [] } }
      } finally {
        await handle.close()
      }
    }

    // Pre-#63 decimal JSON: one read, then a per-vector parse into the same
    // matrix (the legacy document itself is the only large allocation), then
    // an atomic rewrite that only replaces the old file when it succeeded.
    const bytes = await readFile(file)
    const parsed = parseLegacyEmbeddingCache(bytes, model, maxBytes)
    if (parsed.kind === 'mismatch') {
      return legacy(
        `[embedding-cache] ${file} is the legacy decimal-JSON cache of model "${parsed.model}", ` +
          `not "${model}" — discarding it (the next save rewrites it in the base64 format)`
      )
    }
    const cache = parsed.cache
    const write = options.migrateWrite ?? writeEmbeddingCacheFile
    try {
      await write(cache, file)
      return {
        kind: 'ok',
        value: {
          cache,
          source: 'migrated',
          notes: [
            `[embedding-cache] migrated ${file} from the decimal-JSON format to base64 float32: ` +
              `${cache.ids.length} vectors × ${cache.dims} dims, ` +
              `${formatBytes(projectedEmbeddingCacheBytes(cache.ids.length, cache.dims))} working set`,
          ],
        },
      }
    } catch (cause) {
      // The atomic writer left the old file alone: this run uses the parsed
      // copy and the next successful save migrates again. Never data loss.
      return {
        kind: 'ok',
        value: {
          cache,
          source: 'legacy',
          notes: [
            `[embedding-cache] ${file} is still the legacy decimal-JSON format; the in-place ` +
              `migration write failed (${cause instanceof Error ? cause.message : String(cause)}) ` +
              '— the old file is untouched and this run uses the parsed copy',
          ],
        },
      }
    }
  } catch (cause) {
    if (cause instanceof EmbeddingCacheTooLarge) return { kind: 'too-large', error: cause }
    if (cause instanceof EmbeddingCacheCorruptError) {
      // A cache is disposable: re-embedding is cheaper than bricking the run.
      return {
        kind: 'ok',
        value: {
          cache: emptyCache(model, { maxBytes }),
          source: 'corrupt',
          notes: [`[embedding-cache] ${file}: ${cause.message} — starting from an empty cache`],
        },
      }
    }
    throw cause
  }
}

/**
 * Remove `embeddings.json.tmp-*` siblings left behind by a crashed or
 * OOM-killed atomic save (review A5), returning their file names for the log.
 * The writer removes its own temp when its catch runs; a SIGKILL cannot.
 *
 * The rule is the shared one (issue #91, `util/atomic-temp.ts`), including its
 * ten-minute bound: only this cache's own temps, only ones older than the
 * bound, and never one whose writer pid is still live — a save in flight must
 * not lose its temp to the loader. Best-effort by design: a temp this loader
 * cannot inspect or remove is never a reason to fail the run.
 */
async function reapStaleEmbeddingCacheTemps(cacheFile: string): Promise<string[]> {
  const removed = await pruneStaleAtomicTemps(cacheFile)
  return removed.map((candidate) => path.basename(candidate))
}

/**
 * Read the cache, first reaping a stale temp file from an interrupted save.
 * The reap note is logged directly (not through the result's `notes`) so it
 * still appears when the read itself fails or the file does not exist yet.
 */
async function readEmbeddingCacheFile(
  file: string,
  model: string,
  options: LoadEmbeddingCacheOptions
): Promise<EmbeddingCacheReadResult> {
  const reaped = await reapStaleEmbeddingCacheTemps(file)
  if (reaped.length > 0) {
    options.log?.(
      `[embedding-cache] removed ${reaped.length} stale temp file(s) from an interrupted save: ` +
        reaped.join(', ')
    )
  }
  return readEmbeddingCacheBody(file, model, options)
}

/**
 * Load the embedding cache. A model change returns an empty cache — vectors
 * from different embedding models are incomparable, so stale vectors must
 * never be compared against fresh ones. A pre-#63 decimal-JSON file is
 * migrated in place (see readEmbeddingCacheFile); a corrupt one is discarded
 * with a journal note; one whose projected working set exceeds `maxBytes`
 * fails typed, before allocating.
 */
export function loadEmbeddingCache(
  cacheFile: string,
  model: string,
  options: LoadEmbeddingCacheOptions = {}
): Effect.Effect<EmbeddingCache, CatalogIo | EmbeddingCacheTooLarge> {
  const maxBytes = options.maxBytes ?? DEFAULT_EMBEDDING_CACHE_MAX_BYTES
  return io('read', cacheFile, () => readEmbeddingCacheFile(cacheFile, model, options)).pipe(
    Effect.flatMap((result) => {
      if (result.kind === 'too-large') return Effect.fail(result.error)
      for (const note of result.value.notes) options.log?.(note)
      return Effect.succeed(result.value.cache)
    }),
    Effect.catchIf(isEnoent, () => Effect.succeed(emptyCache(model, { maxBytes })))
  )
}

/**
 * The startup guard (issue #63): read only the header and compute the
 * projected working set (`count × dims × 4`) BEFORE the run fetches anything.
 * A new-format cache over `maxBytes` fails with `EmbeddingCacheTooLarge` here,
 * with no matrix allocated and the old file untouched; a missing, corrupt or
 * legacy cache returns normally (the loader and the migration enforce the
 * same limit when the match stage reaches them).
 */
async function inspectEmbeddingCacheBudget(
  file: string,
  model: string,
  maxBytes: number
): Promise<
  | { kind: 'ok'; check: EmbeddingCacheBudgetCheck }
  | { kind: 'too-large'; error: EmbeddingCacheTooLarge }
> {
  try {
    const prefix = await readPrefix(file)
    if (!isNewFormat(prefix)) return { kind: 'ok', check: budgetCheck('legacy') }
    const handle = await open(file, 'r')
    try {
      const header = parseEmbeddingCacheHeader(
        await readHeaderLine(handle, MAX_EMBEDDING_CACHE_HEADER_BYTES)
      )
      if (header.model !== model) return { kind: 'ok', check: budgetCheck('mismatch') }
      const projectedBytes = projectedEmbeddingCacheBytes(header.count, header.dims)
      if (projectedBytes > maxBytes) {
        return {
          kind: 'too-large',
          error: embeddingCacheTooLarge(header.count, header.dims, maxBytes),
        }
      }
      return {
        kind: 'ok',
        check: { source: 'new', count: header.count, dims: header.dims, projectedBytes },
      }
    } finally {
      await handle.close()
    }
  } catch (cause) {
    if (cause instanceof EmbeddingCacheTooLarge) return { kind: 'too-large', error: cause }
    if (cause instanceof EmbeddingCacheCorruptError)
      return { kind: 'ok', check: budgetCheck('corrupt') }
    throw cause
  }
}

function budgetCheck(source: EmbeddingCacheBudgetCheck['source']): EmbeddingCacheBudgetCheck {
  return { source, count: 0, dims: 0, projectedBytes: 0 }
}

export function checkEmbeddingCacheBudget(
  cacheFile: string,
  model: string,
  maxBytes: number = DEFAULT_EMBEDDING_CACHE_MAX_BYTES
): Effect.Effect<EmbeddingCacheBudgetCheck, CatalogIo | EmbeddingCacheTooLarge> {
  return io('read', cacheFile, () => inspectEmbeddingCacheBudget(cacheFile, model, maxBytes)).pipe(
    Effect.flatMap((result) =>
      result.kind === 'too-large' ? Effect.fail(result.error) : Effect.succeed(result.check)
    ),
    Effect.catchIf(isEnoent, () => Effect.succeed(budgetCheck('missing')))
  )
}

/**
 * Save the cache in the post-#63 format. The working-set guard runs before
 * serialisation so a cache that grew past the budget during the embed pass
 * fails here — still before publish — instead of writing a file the next run
 * would refuse (or an OOM while writing it).
 */
export function saveEmbeddingCache(
  cache: EmbeddingCache,
  cacheFile: string
): Effect.Effect<void, CatalogIo | EmbeddingCacheTooLarge> {
  const projected = projectedEmbeddingCacheBytes(cache.ids.length, cache.dims)
  if (projected > cache.maxBytes) {
    return Effect.fail(embeddingCacheTooLarge(cache.ids.length, cache.dims, cache.maxBytes))
  }
  return io('write', cacheFile, () => writeEmbeddingCacheFile(cache, cacheFile))
}
