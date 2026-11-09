// Embedding cache — the on-disk format and the in-memory representation
// (issue #63). The pre-#63 cache was one JSON object of decimal floats
// (`{"model":…,"vectors":{"name":[0.0123,…]}}`) parsed wholesale into JS
// number arrays and rewritten whole. After the qwen switch the production
// file was 216,883,109 bytes for 2,932 × 4,096 vectors: ~74 KB of decimal
// text per vector and a parse that held ~410 MB of RSS on its own (measured;
// see docs/DEPLOY.md) inside a run whose total peaked at anon-rss:1037060kB —
// which the agent's 1 GiB cgroup OOM-killed mid-rebuild (ahaqqu/vps#25 raised
// the ceiling to 2 GiB as a backstop).
//
// This module replaces that with a two-part file:
//
//   {"schema":"rumaq.scraper.embedding-cache","version":2,"model":"…",
//    "dims":4096,"count":2932,"encoding":"base64/float32le","sha256":"…",
//    "writtenAt":"…","ids":["…"]}
//   <base64 of one little-endian Float32 matrix, row-major>
//
// The header stays human-readable (`head -1 embeddings.json` names the model,
// the width, the entry count, the payload digest and the ids), the payload is
// 4 bytes/dim — the ~16 KB per 4,096-dim vector the issue asked for — and the
// loader decodes it straight into the Float32Array the matcher computes
// cosines over, so there is no intermediate `number[][]`.
//
// Integrity: `sha256` is the hex digest of the exact payload bytes (the matrix,
// not the base64 text). It is computed once when the file is written and
// verified after the loader has decoded the payload. A mismatch means the
// payload was substituted or damaged in a way the length checks cannot see —
// a valid-length blob from another run — so it is treated exactly like any
// other corruption: the cache is discarded (the journal says why) and the
// entries are re-embedded. Never silently trusted: a cache is derived data, a
// wrong vector is a wrong match.
//
// Memory: the live working set is exactly `count × dims × 4` bytes (48 MB for
// the current cache) and the budget guard refuses a file whose projected
// working set exceeds `maxBytes` BEFORE the matrix (or the base64 payload) is
// allocated. The decoder streams base64 in chunks into that one matrix, so a
// warm load peaks at ~working set + one chunk rather than the file + a
// decoded copy + the matrix. The default limit is derived from the box's
// MemoryHigh (see DEFAULT_EMBEDDING_CACHE_MAX_BYTES).
//
// Identity is the model id plus the vector width: a file whose `model` is not
// the requested cache identity is discarded (never merged — vectors from
// different models are incomparable), and a vector added through `cacheAdd`
// must match the cache's `dims`. The loader trusts the header's `dims` for a
// matching model; the next embed pass can only add rows of that width.
//
// Migration: the pre-#63 decimal-JSON file has no `schema` marker. The file
// loader recognises it, parses it once into the same Float32Array (streaming
// per vector, so the peak is the file plus one vector's text), writes the new
// format atomically over the same path and only then drops the parsed input
// buffer. A failed write leaves the old file byte-for-byte untouched, so a
// migration can never lose the cache: the run continues with the freshly
// parsed in-memory copy either way.

import { createHash } from 'node:crypto'

import { Data } from 'effect'

/** Header marker that identifies the post-#63 file (first bytes of the file). */
export const EMBEDDING_CACHE_SCHEMA = 'rumaq.scraper.embedding-cache'

/** Format version. Bumped only for an incompatible header/payload change. */
export const EMBEDDING_CACHE_VERSION = 2

/** Payload encoding: base64 text of a row-major little-endian Float32 matrix. */
export const EMBEDDING_CACHE_ENCODING = 'base64/float32le'

/**
 * Default working-set ceiling: 256 MiB.
 *
 * The box runs `rumaq-scraper-agent.service` at MemoryHigh=1536M /
 * MemoryMax=2G (ahaqqu/vps#25). A 256 MiB matrix leaves >1 GiB of that
 * watermark for bun's heap, the catalog, the OCR/vision path and the
 * matcher's own data, while the guard itself only trips above 16,384 vectors
 * at 4,096 dims — 5.6× the current cache, so the limit is a backstop against
 * unbounded growth, not an operating point. `EMBEDDING_CACHE_MAX_MB`
 * overrides it (see config.ts).
 */
export const DEFAULT_EMBEDDING_CACHE_MAX_MB = 256

/** The default ceiling in bytes (DEFAULT_EMBEDDING_CACHE_MAX_MB). */
export const DEFAULT_EMBEDDING_CACHE_MAX_BYTES = DEFAULT_EMBEDDING_CACHE_MAX_MB * 1024 * 1024

/**
 * The cache's working set in bytes: one Float32 per dimension per row. The
 * budget guard is defined on exactly this quantity (never on the file size,
 * which also carries base64 overhead and the header).
 */
export function projectedEmbeddingCacheBytes(count: number, dims: number): number {
  return count * dims * 4
}

/** Human-readable bytes for log lines and the typed budget error. */
export function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${bytes} B`
}

/**
 * The startup guard's typed failure (issue #63). Raised by the loader before
 * it allocates the matrix, by the migration while it grows one, and by the
 * embed pass before it appends a row that would cross the limit. The pipeline
 * maps it to the `embedding_cache_too_large` failure code (exit 1, before
 * publish) so the OOM becomes a clean, actionable error.
 */
export class EmbeddingCacheTooLarge extends Data.TaggedError('EmbeddingCacheTooLarge')<{
  count: number
  dims: number
  projectedBytes: number
  limitBytes: number
  message: string
}> {}

/** Build the typed budget failure with one consistent, actionable message. */
export function embeddingCacheTooLarge(
  count: number,
  dims: number,
  limitBytes: number
): EmbeddingCacheTooLarge {
  const projectedBytes = projectedEmbeddingCacheBytes(count, dims)
  return new EmbeddingCacheTooLarge({
    count,
    dims,
    projectedBytes,
    limitBytes,
    message:
      `embedding_cache_too_large: the embedding cache's projected working set is ` +
      `${formatBytes(projectedBytes)} (${count} vectors × ${dims} dims × 4 bytes), over the ` +
      `${formatBytes(limitBytes)} limit (EMBEDDING_CACHE_MAX_MB); raise the limit, or delete the ` +
      'cache file to re-embed from scratch (a cache is derived data — re-creating it costs ' +
      'money, never results)',
  })
}

/**
 * A cache file that cannot be trusted: a broken header, a truncated or
 * non-base64 payload, an unsupported version, or a malformed legacy JSON
 * document. The file loader turns this into "start from an empty cache" (a
 * cache is disposable; re-embedding is cheaper than bricking the night), so
 * it never reaches the run as an Effect failure — but tests and the decoder
 * surface it with the precise byte-level reason.
 */
export class EmbeddingCacheCorruptError extends Error {
  constructor(readonly reason: string) {
    super(`embedding cache is corrupt: ${reason}`)
    this.name = 'EmbeddingCacheCorruptError'
  }
}

/**
 * The in-memory cache. Rows live in one row-major Float32Array (`ids[i]` is
 * the text at rows `i*dims … (i+1)*dims`); the map is the text → row index.
 * `vectors` may have spare capacity — only the first `ids.length` rows are
 * live, and the rest is zeroed allocation.
 */
export interface EmbeddingCache {
  /** Cache identity (see embeddingCacheModel): the embedding model id. */
  model: string
  /** Vector width. 0 for a cache that has never stored a vector. */
  dims: number
  /** Text ids, insertion order, one per live row. */
  ids: string[]
  /** Text → row index in `vectors`. */
  index: Map<string, number>
  /** Row-major matrix; the first `ids.length × dims` floats are live. */
  vectors: Float32Array
  /** Working-set ceiling in bytes for `ids.length × dims × 4` (not serialised). */
  maxBytes: number
}

export interface EmptyCacheOptions {
  dims?: number
  maxBytes?: number
}

/** A cache with no vectors, for `model`. */
export function emptyCache(model: string, options: EmptyCacheOptions = {}): EmbeddingCache {
  return {
    model,
    dims: options.dims ?? 0,
    ids: [],
    index: new Map(),
    vectors: new Float32Array(0),
    maxBytes: options.maxBytes ?? DEFAULT_EMBEDDING_CACHE_MAX_BYTES,
  }
}

/** Number of live vectors. */
export function cacheCount(cache: EmbeddingCache): number {
  return cache.ids.length
}

/** True when `text` has a vector in the cache. */
export function cacheHas(cache: EmbeddingCache, text: string): boolean {
  return cache.index.has(text)
}

/**
 * The vector for `text` as a view into the matrix, or undefined. The view is
 * valid until the next `cacheAdd` that grows the matrix — the matcher only
 * reads vectors after the embed pass has finished growing it, and the loader
 * never grows after returning, so callers are safe as long as they do not
 * hold a view across an add.
 */
export function cacheGet(cache: EmbeddingCache, text: string): Float32Array | undefined {
  const row = cache.index.get(text)
  if (row === undefined) return undefined
  return cache.vectors.subarray(row * cache.dims, (row + 1) * cache.dims)
}

/**
 * Minimum rows a growth step reserves: small caches (tests, a first catalog
 * entry) should not reallocate for every row, and the doubling below is what
 * keeps a cold fill amortised.
 */
const MINIMUM_GROW_ROWS = 256

/**
 * Ensure the matrix has room for `rows` rows, doubling the current capacity
 * but never beyond the cache's working-set budget. Allocation is a new
 * Float32Array plus a copy of the live rows — the transient peak is the new
 * matrix plus the old one (never more than twice the live working set, and
 * clamped to the budget).
 */
function ensureCapacity(cache: EmbeddingCache, rows: number): void {
  const needed = rows * cache.dims
  if (cache.vectors.length >= needed) return
  const maxRows = cache.dims === 0 ? 0 : Math.floor(cache.maxBytes / (cache.dims * 4))
  const doubling = Math.max(cache.vectors.length * 2, MINIMUM_GROW_ROWS * cache.dims)
  const targetRows = Math.min(Math.max(rows, doubling / cache.dims), maxRows)
  if (needed > targetRows * cache.dims) {
    // Callers check the budget before adding; reaching here is a programming
    // error, not a run-time condition, so it fails loudly instead of OOMing.
    throw new Error(
      `embedding cache add needs ${formatBytes(needed)} but the ${formatBytes(cache.maxBytes)} ` +
        'budget was not checked by the caller'
    )
  }
  const grown = new Float32Array(targetRows * cache.dims)
  grown.set(cache.vectors.subarray(0, cache.ids.length * cache.dims))
  cache.vectors = grown
}

/**
 * Add (or overwrite) the vector for `text`. The vector must have exactly
 * `cache.dims` entries; a caller adding the first vector fixes the cache's
 * width. Callers are responsible for the working-set budget (see
 * `embeddingCacheTooLarge`) — the embed pass checks it per row.
 */
export function cacheAdd(cache: EmbeddingCache, text: string, values: ArrayLike<number>): void {
  if (cache.dims === 0) {
    if (values.length === 0) return
    cache.dims = values.length
  }
  if (values.length !== cache.dims) {
    throw new Error(
      `embedding vector for "${text.slice(0, 60)}" has ${values.length} dims, ` +
        `cache expects ${cache.dims}`
    )
  }
  const existing = cache.index.get(text)
  if (existing !== undefined) {
    cache.vectors.set(values, existing * cache.dims)
    return
  }
  // The budget is enforced here as well as at the call sites: a direct add is
  // the last gate before the matrix allocates, and an over-budget cache must
  // fail typed rather than grow toward an OOM.
  const rows = cache.ids.length + 1
  if (projectedEmbeddingCacheBytes(rows, cache.dims) > cache.maxBytes) {
    throw embeddingCacheTooLarge(rows, cache.dims, cache.maxBytes)
  }
  ensureCapacity(cache, rows)
  const row = cache.ids.length
  cache.index.set(text, row)
  cache.ids.push(text)
  cache.vectors.set(values, row * cache.dims)
}

/** The new-format header as written to the file's first line. */
export interface EmbeddingCacheHeader {
  schema: string
  version: number
  model: string
  dims: number
  count: number
  encoding: string
  /** Hex sha256 of the payload bytes (see embeddingCachePayloadSha256). */
  sha256: string
  writtenAt: string
  ids: string[]
}

/** The digest shape the format accepts: lowercase hex sha256. */
const SHA256_HEX = /^[0-9a-f]{64}$/

/** Largest header line the loader will assemble (ids for ~1M entries). */
export const MAX_EMBEDDING_CACHE_HEADER_BYTES = 8 * 1024 * 1024

/** Hard cap on the id list, independent of the byte budget (dims can be 0). */
const MAX_EMBEDDING_CACHE_IDS = 1_000_000

/**
 * Hex sha256 of the exact payload bytes a save writes: the live matrix,
 * `count × dims × 4` bytes, row-major little-endian — never the trailing
 * capacity of a grown matrix and never the base64 text. Used by the writer (to
 * stamp the header) and by the loader (to verify what it decoded).
 */
export function embeddingCachePayloadSha256(cache: EmbeddingCache): string {
  const bytes = new Uint8Array(
    cache.vectors.buffer,
    cache.vectors.byteOffset,
    cache.ids.length * cache.dims * 4
  )
  return createHash('sha256').update(bytes).digest('hex')
}

/** Serialise only the header line (the payload is streamed separately). */
export function serializeEmbeddingCacheHeader(cache: EmbeddingCache, sha256: string): string {
  const header: EmbeddingCacheHeader = {
    schema: EMBEDDING_CACHE_SCHEMA,
    version: EMBEDDING_CACHE_VERSION,
    model: cache.model,
    dims: cache.dims,
    count: cache.ids.length,
    encoding: EMBEDDING_CACHE_ENCODING,
    sha256,
    writtenAt: new Date().toISOString(),
    ids: cache.ids,
  }
  return JSON.stringify(header)
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Validate a header line and return it typed. Throws
 * `EmbeddingCacheCorruptError` with the offending field for anything that is
 * not exactly this format — a future version is refused explicitly rather
 * than misread.
 */
export function parseEmbeddingCacheHeader(line: string): EmbeddingCacheHeader {
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch (cause) {
    throw new EmbeddingCacheCorruptError(
      `the header line is not JSON (${cause instanceof Error ? cause.message : String(cause)})`
    )
  }
  if (!isObject(parsed))
    throw new EmbeddingCacheCorruptError('the header line is not a JSON object')
  const header = parsed as Partial<EmbeddingCacheHeader>
  if (header.schema !== EMBEDDING_CACHE_SCHEMA) {
    throw new EmbeddingCacheCorruptError(
      `the header schema is ${JSON.stringify(header.schema)}, expected ${JSON.stringify(EMBEDDING_CACHE_SCHEMA)}`
    )
  }
  if (header.version !== EMBEDDING_CACHE_VERSION) {
    throw new EmbeddingCacheCorruptError(
      `the header version is ${JSON.stringify(header.version)}; this build reads version ` +
        `${EMBEDDING_CACHE_VERSION} (a newer format needs a newer scraper)`
    )
  }
  if (header.encoding !== EMBEDDING_CACHE_ENCODING) {
    throw new EmbeddingCacheCorruptError(
      `the header encoding is ${JSON.stringify(header.encoding)}, expected ${JSON.stringify(EMBEDDING_CACHE_ENCODING)}`
    )
  }
  if (typeof header.model !== 'string' || header.model.length === 0) {
    throw new EmbeddingCacheCorruptError('the header has no model id')
  }
  if (typeof header.sha256 !== 'string' || !SHA256_HEX.test(header.sha256)) {
    // A v2 file always carries the payload digest; a header without one was
    // written by a pre-merge build or edited by hand, and its payload cannot
    // be trusted (see the module header).
    throw new EmbeddingCacheCorruptError(
      'the header has no valid sha256 payload digest (expected 64 lowercase hex characters)'
    )
  }
  const dims = header.dims
  const count = header.count
  if (typeof dims !== 'number' || !Number.isInteger(dims) || dims < 0) {
    throw new EmbeddingCacheCorruptError(`the header dims is ${JSON.stringify(dims)}`)
  }
  if (typeof count !== 'number' || !Number.isInteger(count) || count < 0) {
    throw new EmbeddingCacheCorruptError(`the header count is ${JSON.stringify(count)}`)
  }
  if (count > 0 && dims === 0) {
    throw new EmbeddingCacheCorruptError(`the header declares ${count} vectors of 0 dims`)
  }
  if (!Array.isArray(header.ids) || header.ids.length !== count) {
    throw new EmbeddingCacheCorruptError(
      `the header lists ${Array.isArray(header.ids) ? header.ids.length : 'no'} ids for ${count} vectors`
    )
  }
  if (header.ids.length > MAX_EMBEDDING_CACHE_IDS) {
    throw new EmbeddingCacheCorruptError(
      `the header lists ${header.ids.length} ids (cap ${MAX_EMBEDDING_CACHE_IDS})`
    )
  }
  const ids: string[] = []
  for (const id of header.ids) {
    if (typeof id !== 'string')
      throw new EmbeddingCacheCorruptError('the header ids are not all strings')
    ids.push(id)
  }
  return {
    schema: header.schema,
    version: header.version,
    model: header.model,
    dims,
    count,
    encoding: header.encoding,
    sha256: header.sha256,
    writtenAt: typeof header.writtenAt === 'string' ? header.writtenAt : '',
    ids,
  }
}

/**
 * Turn a validated header into an allocated cache — the budget check runs
 * first and the matrix is allocated only after it passes. `count × dims × 4`
 * is exactly the working set the guard is defined on, so a file that would
 * exceed the limit never gets as far as an allocation.
 */
export function allocateEmbeddingCache(
  header: EmbeddingCacheHeader,
  maxBytes: number
): EmbeddingCache {
  if (projectedEmbeddingCacheBytes(header.count, header.dims) > maxBytes) {
    throw embeddingCacheTooLarge(header.count, header.dims, maxBytes)
  }
  const unique = new Set(header.ids)
  if (unique.size !== header.ids.length) {
    throw new EmbeddingCacheCorruptError(
      'the header repeats an id (duplicate rows cannot be addressed)'
    )
  }
  return {
    model: header.model,
    dims: header.dims,
    ids: [...header.ids],
    index: new Map(header.ids.map((id, row) => [id, row])),
    vectors: new Float32Array(header.count * header.dims),
    maxBytes,
  }
}

/** Whitespace the base64 payload may carry (the writer adds one trailing \n). */
const BLOB_WHITESPACE = /[\s\uFEFF]/g

/** Non-global twin of BLOB_WHITESPACE: `.test` must not carry lastIndex state. */
const HAS_BLOB_WHITESPACE = /[\s\uFEFF]/

/**
 * Streaming decoder for the new format's base64 payload. Feed it a chunk of
 * base64 text at a time (`push`) and call `finish` at EOF: bytes are decoded
 * straight into the cache's pre-allocated matrix, one 4-character group at a
 * time across chunk boundaries, so memory stays at the matrix plus a single
 * chunk (no whole-file string, no decoded copy). Every failure mode — bad
 * characters, extra bytes, a truncated payload, a dangling group — throws
 * `EmbeddingCacheCorruptError` naming the actual and expected byte counts.
 */
export class EmbeddingBlobDecoder {
  private readonly bytes: Uint8Array
  private carry = ''
  private written = 0

  constructor(private readonly cache: EmbeddingCache) {
    this.bytes = new Uint8Array(
      cache.vectors.buffer,
      cache.vectors.byteOffset,
      cache.vectors.byteLength
    )
  }

  /** Bytes decoded so far (for tests and diagnostics). */
  get decodedBytes(): number {
    return this.written
  }

  /** Decode the next chunk of base64 text; may be called with split groups. */
  push(text: string): void {
    // Hot path: the writer emits no whitespace and the reader's 1 MiB chunks
    // are whole base64 groups, so the common case skips the replace/concat/
    // slice copies entirely (three short-lived copies of every chunk
    // otherwise). A split or whitespace-carrying chunk still goes through the
    // general path below.
    let cleaned = text
    if (HAS_BLOB_WHITESPACE.test(text)) cleaned = text.replace(BLOB_WHITESPACE, '')
    if (cleaned.length === 0) return
    const combined = this.carry.length === 0 ? cleaned : this.carry + cleaned
    const usable = combined.length - (combined.length % 4)
    if (usable > 0) {
      const piece = usable === combined.length ? combined : combined.slice(0, usable)
      const decoded = Buffer.from(piece, 'base64')
      // Native base64 decode skips characters it does not recognise, so a
      // damaged payload would quietly decode short. Every group is 4 chars →
      // 3 bytes (less only for the final '='-padded group), so the length check
      // is what proves the chunk was genuinely base64 — no regex scan over
      // ~85 MB of text on the warm path.
      const padding = piece.endsWith('==') ? 2 : piece.endsWith('=') ? 1 : 0
      const expected = (piece.length / 4) * 3 - padding
      if (decoded.length !== expected) {
        throw new EmbeddingCacheCorruptError(
          'the vector blob is not base64 (the payload was not written by this pipeline or was damaged in transit)'
        )
      }
      if (this.written + decoded.length > this.bytes.length) {
        throw new EmbeddingCacheCorruptError(
          `the vector blob holds more than the header declares (${this.bytes.length} bytes of ` +
            `${this.cache.ids.length} × ${this.cache.dims} floats)`
        )
      }
      this.bytes.set(decoded, this.written)
      this.written += decoded.length
    }
    this.carry = usable === combined.length ? '' : combined.slice(usable)
  }

  /** Assert the payload is complete and exactly the declared size. */
  finish(): void {
    if (this.carry.length !== 0) {
      throw new EmbeddingCacheCorruptError(
        `the vector blob ends mid-base64-group (${this.carry.length} dangling character(s)) — ` +
          'truncated write?'
      )
    }
    if (this.written !== this.bytes.length) {
      throw new EmbeddingCacheCorruptError(
        `the vector blob is truncated: ${this.written} of ${this.bytes.length} bytes ` +
          `(header declares ${this.cache.ids.length} vectors × ${this.cache.dims} dims)`
      )
    }
  }
}

// --- Legacy (pre-#63) decimal-JSON cache -----------------------------------
//
// `{"model":"…","vectors":{"name":[0.0123,…],…}}`, written by
// `JSON.stringify(cache)` in one line. Migration parses it once, per vector:
// the array text is sliced out and handed to JSON.parse on its own (a few
// tens of KB), so the only large allocation is the destination matrix. The
// legacy document itself is already resident as a Buffer when this runs — the
// whole point is that the old path's `JSON.parse` of the entire 217 MB file
// produced millions of JS numbers on top of that.

const C_QUOTE = 0x22
const C_BACKSLASH = 0x5c
const C_COMMA = 0x2c
const C_COLON = 0x3a
const C_OPEN_BRACE = 0x7b
const C_CLOSE_BRACE = 0x7d
const C_OPEN_BRACKET = 0x5b
const C_CLOSE_BRACKET = 0x5d

function isJsonWhitespace(byte: number): boolean {
  return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d
}

/** Minimal byte cursor for the legacy document (our own writer's shape). */
class LegacyCursor {
  pos = 0

  constructor(readonly bytes: Uint8Array) {}

  peek(): number {
    return this.pos < this.bytes.length ? this.bytes[this.pos]! : -1
  }

  skipWhitespace(): void {
    while (this.pos < this.bytes.length && isJsonWhitespace(this.bytes[this.pos]!)) this.pos++
  }

  expect(byte: number, what: string): void {
    if (this.peek() !== byte) {
      throw new EmbeddingCacheCorruptError(
        `legacy cache: expected ${what} at byte ${this.pos}${this.peek() === -1 ? ' (end of file)' : ''}`
      )
    }
    this.pos++
  }

  /** Read a JSON string (quotes included for JSON.parse) and advance past it. */
  readString(): string {
    const start = this.pos
    this.expect(C_QUOTE, '"')
    for (;;) {
      if (this.pos >= this.bytes.length) {
        throw new EmbeddingCacheCorruptError(`legacy cache: unterminated string from byte ${start}`)
      }
      const byte = this.bytes[this.pos]!
      if (byte === C_BACKSLASH) {
        // JSON escapes are ASCII (`\" \\ \/ \b \f \n \r \t \uXXXX`), so the
        // backslash always consumes exactly one following byte for scanning
        // purposes; \uXXXX digits are ordinary bytes and cannot be a quote.
        this.pos += 2
        continue
      }
      if (byte === C_QUOTE) break
      this.pos++
    }
    const end = this.pos
    this.pos = end + 1
    try {
      return JSON.parse(Buffer.from(this.bytes.subarray(start, end + 1)).toString('utf8')) as string
    } catch (cause) {
      throw new EmbeddingCacheCorruptError(
        `legacy cache: invalid string at byte ${start} (${cause instanceof Error ? cause.message : String(cause)})`
      )
    }
  }

  /** Skip a vector array, returning its [start, end) byte range (with brackets). */
  skipArray(): { start: number; end: number } {
    const start = this.pos
    this.expect(C_OPEN_BRACKET, '[')
    let depth = 1
    let inString = false
    while (this.pos < this.bytes.length) {
      const byte = this.bytes[this.pos]!
      if (inString) {
        if (byte === C_BACKSLASH) {
          this.pos += 2
          continue
        }
        if (byte === C_QUOTE) inString = false
        this.pos++
        continue
      }
      if (byte === C_QUOTE) {
        inString = true
      } else if (byte === C_OPEN_BRACKET) {
        depth++
      } else if (byte === C_CLOSE_BRACKET) {
        depth--
        if (depth === 0) {
          this.pos++
          return { start, end: this.pos }
        }
      }
      this.pos++
    }
    throw new EmbeddingCacheCorruptError(
      `legacy cache: unterminated vector array from byte ${start}`
    )
  }
}

export type LegacyEmbeddingCacheParse =
  | { kind: 'ok'; cache: EmbeddingCache }
  | { kind: 'mismatch'; model: string }

/**
 * The parsed payload plus a *deferred* budget failure. The failure is not
 * thrown from here because the document's `model` may still be ahead of
 * `vectors` in a re-serialised file: a foreign model's oversized payload must
 * be discarded, not turned into a run failure. The caller throws it once
 * identity is known.
 */
interface LegacyVectorsParse {
  cache: EmbeddingCache
  overBudget?: EmbeddingCacheTooLarge
}

/**
 * Parse a pre-#63 cache document into the post-#63 cache. Rows are added one
 * at a time through the same budget check and the same matrix, so the legacy
 * path obeys the working-set guard too. Junk rows (non-number arrays, or a
 * width that contradicts the first vector) are dropped exactly like the old
 * loader dropped junk entries; a model id that is not the requested one
 * returns `mismatch` (the caller discards it — never merges spaces).
 *
 * The budget failure is deferred until the document's identity is known: our
 * writer emits `model` first, but a re-serialised file can put `vectors` in
 * front of it, and a *foreign* model's oversized cache must be discarded, not
 * turned into a run failure. A matching model still fails typed.
 */
export function parseLegacyEmbeddingCache(
  bytes: Uint8Array,
  requestedModel: string,
  maxBytes: number
): LegacyEmbeddingCacheParse {
  const cursor = new LegacyCursor(bytes)
  cursor.skipWhitespace()
  cursor.expect(C_OPEN_BRACE, '{')
  let model: string | null = null
  let cache: EmbeddingCache | null = null
  let overBudget: EmbeddingCacheTooLarge | undefined
  cursor.skipWhitespace()
  if (cursor.peek() === C_CLOSE_BRACE) {
    throw new EmbeddingCacheCorruptError('legacy cache: the document is empty')
  }
  for (;;) {
    cursor.skipWhitespace()
    if (cursor.peek() === C_CLOSE_BRACE) {
      cursor.pos++
      break
    }
    const key = cursor.readString()
    cursor.skipWhitespace()
    cursor.expect(C_COLON, ':')
    cursor.skipWhitespace()
    if (key === 'model') {
      model = cursor.readString()
      // Our writer emits `model` first: a file from another model is
      // discarded without parsing its payload (the gemini-era case).
      if (model !== requestedModel) return { kind: 'mismatch', model }
    } else if (key === 'vectors') {
      const payload = parseLegacyVectors(cursor, requestedModel, maxBytes)
      cache = payload.cache
      overBudget = payload.overBudget
    } else {
      throw new EmbeddingCacheCorruptError(
        `legacy cache: unexpected top-level key ${JSON.stringify(key)} at byte ${cursor.pos}`
      )
    }
    cursor.skipWhitespace()
    const next = cursor.peek()
    if (next === C_COMMA) {
      cursor.pos++
      continue
    }
    if (next === C_CLOSE_BRACE) {
      cursor.pos++
      break
    }
    throw new EmbeddingCacheCorruptError(
      `legacy cache: expected ',' or '}' at byte ${cursor.pos}${next === -1 ? ' (end of file)' : ''}`
    )
  }
  cursor.skipWhitespace()
  if (cursor.pos < bytes.length) {
    throw new EmbeddingCacheCorruptError(
      `legacy cache: unexpected trailing data at byte ${cursor.pos}`
    )
  }
  if (model === null)
    throw new EmbeddingCacheCorruptError('legacy cache: the document has no "model"')
  // Reaching here means `model` matched the request (a mismatch returned
  // above), so an over-budget payload is this model's cache and the guard
  // applies. A foreign model's oversized payload was discarded instead.
  if (overBudget !== undefined) throw overBudget
  return { kind: 'ok', cache: cache ?? emptyCache(requestedModel, { maxBytes }) }
}

function parseLegacyVectors(
  cursor: LegacyCursor,
  model: string,
  maxBytes: number
): LegacyVectorsParse {
  const cache = emptyCache(model, { maxBytes })
  cursor.expect(C_OPEN_BRACE, '{')
  let dims = 0
  let overBudget: EmbeddingCacheTooLarge | undefined
  for (;;) {
    cursor.skipWhitespace()
    if (cursor.peek() === C_CLOSE_BRACE) {
      cursor.pos++
      return { cache, overBudget }
    }
    const text = cursor.readString()
    cursor.skipWhitespace()
    cursor.expect(C_COLON, ':')
    cursor.skipWhitespace()
    if (cursor.peek() !== C_OPEN_BRACKET) {
      throw new EmbeddingCacheCorruptError(
        `legacy cache: the value for "${text.slice(0, 60)}" is not an array at byte ${cursor.pos}`
      )
    }
    const { start, end } = cursor.skipArray()
    // Once the payload is over budget no further row can be kept, so the rest
    // are skipped without parsing them: the document's `model` may still be
    // ahead, and a foreign model's oversized cache must be discarded rather
    // than failed (see LegacyVectorsParse).
    if (overBudget === undefined) {
      let values: unknown
      try {
        values = JSON.parse(Buffer.from(cursor.bytes.subarray(start, end)).toString('utf8'))
      } catch (cause) {
        throw new EmbeddingCacheCorruptError(
          `legacy cache: the vector for "${text.slice(0, 60)}" is not JSON ` +
            `(${cause instanceof Error ? cause.message : String(cause)})`
        )
      }
      if (
        Array.isArray(values) &&
        values.length > 0 &&
        values.every((value) => typeof value === 'number' && Number.isFinite(value))
      ) {
        if (dims === 0) dims = values.length
        // A width that contradicts the cache is dropped, never rescaled: the
        // matrix has one width and a padded/truncated row would poison cosines.
        if (values.length === dims) {
          if (projectedEmbeddingCacheBytes(cache.ids.length + 1, dims) > maxBytes) {
            overBudget = embeddingCacheTooLarge(cache.ids.length + 1, dims, maxBytes)
          } else {
            cacheAdd(cache, text, values as number[])
          }
        }
      }
    }
    cursor.skipWhitespace()
    const next = cursor.peek()
    if (next === C_COMMA) {
      cursor.pos++
      continue
    }
    if (next === C_CLOSE_BRACE) {
      cursor.pos++
      return { cache, overBudget }
    }
    throw new EmbeddingCacheCorruptError(
      `legacy cache: expected ',' or '}' after a vector at byte ${cursor.pos}${next === -1 ? ' (end of file)' : ''}`
    )
  }
}
