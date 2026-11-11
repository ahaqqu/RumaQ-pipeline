// Issue #63 — the embedding cache's on-disk format, working-set guard and
// migration. No network and no API calls: every vector here is synthesised
// locally.
//
// What this file pins down:
//   - write → read preserves each component within float32 precision, and the
//     cosine the matcher computes over the typed array stays within a
//     documented epsilon of the pre-#63 float64 path (the gates' measured
//     cutoff margin is ~0.004, far outside that epsilon);
//   - the file is a JSON header line plus exactly one base64 blob, and it is
//     materially smaller than the decimal JSON it replaces;
//   - a pre-#63 decimal-JSON cache migrates in place, once, with the old file
//     left byte-for-byte usable if the migration write fails;
//   - another model's cache (and a corrupt one) is discarded, never merged;
//   - a cache whose projected working set (count × dims × 4) exceeds the
//     configured limit fails typed BEFORE allocating, from both the startup
//     check and the loader;
//   - a truncated, non-base64 or unreadable payload fails with a clear reason
//     instead of crashing the nightly.

import { existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vite-plus/test'
import { Effect } from 'effect'
import { readFile, rm, utimes, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { deadPid } from '../support/dead-pid.js'
import { tempStateDir } from '../support/temp-dir.js'
import { cosineSimilarity } from '../../src/match/embedding.js'
import {
  allocateEmbeddingCache,
  cacheAdd,
  cacheCount,
  cacheGet,
  cacheHas,
  DEFAULT_EMBEDDING_CACHE_MAX_BYTES,
  EmbeddingBlobDecoder,
  EmbeddingCacheCorruptError,
  EmbeddingCacheTooLarge,
  EMBEDDING_CACHE_ENCODING,
  EMBEDDING_CACHE_SCHEMA,
  EMBEDDING_CACHE_VERSION,
  embeddingCachePayloadSha256,
  emptyCache,
  parseEmbeddingCacheHeader,
  projectedEmbeddingCacheBytes,
} from '../../src/match/embedding-cache.js'
import {
  checkEmbeddingCacheBudget,
  loadEmbeddingCache,
  saveEmbeddingCache,
} from '../../src/match/catalog-store.js'
import { exitError } from '../helpers.js'

/**
 * Documented cosine tolerance for the float32 store: the pre-#63 cache kept
 * f64 numbers parsed from decimal text, the post-#63 matrix keeps the same
 * values rounded to float32 (7 significant digits). For 4,096-dim vectors the
 * observed drift is ~1e-7; 1e-4 is a conservative ceiling and still 40× below
 * the smallest distance between the gates' cutoff (0.80) and the measured
 * positive floor (0.804) — storage precision can never flip a gate decision.
 */
const COSINE_EPSILON = 1e-4

/** Deterministic component in [-1, 1): a tiny LCG, so runs are reproducible. */
function component(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0
    return (state / 0x100000000) * 2 - 1
  }
}

function vector(seed: number, dims: number): number[] {
  const next = component(seed)
  return Array.from({ length: dims }, () => next())
}

/** An in-memory cache filled through the public API (f32-rounded rows). */
function cacheWith(model: string, texts: string[], dims: number) {
  const cache = emptyCache(model)
  texts.forEach((text, index) => cacheAdd(cache, text, vector(index + 1, dims)))
  return cache
}

describe('embedding cache file format (issue #63)', () => {
  it('round-trips vectors within float32 precision and keeps cosines within the documented epsilon', async () => {
    const dir = await tempStateDir('rumaq-embedding-cache')
    try {
      const file = path.join(dir, 'embeddings.json')
      const dims = 96
      const texts = ['Indomie Goreng', 'Beras Ramos 5 kg', 'Susu Ultra 1 L']
      // The old path's inputs: f64 decimals, as the JSON cache held them.
      const original = texts.map((_, index) => vector(index + 1, dims))
      const cache = emptyCache('qwen/qwen3-embedding-8b')
      texts.forEach((text, index) => cacheAdd(cache, text, original[index]!))
      await Effect.runPromise(saveEmbeddingCache(cache, file))

      const raw = await readFile(file, 'utf8')
      const [headerLine, ...rest] = raw.split('\n')
      const header = JSON.parse(headerLine!) as Record<string, unknown>
      // Human-inspectable header: the operator can answer "which model, how
      // wide, which entries" with `head -1`, without decoding the payload.
      expect(header.schema).toBe(EMBEDDING_CACHE_SCHEMA)
      expect(header.version).toBe(EMBEDDING_CACHE_VERSION)
      expect(header.encoding).toBe(EMBEDDING_CACHE_ENCODING)
      expect(header.model).toBe('qwen/qwen3-embedding-8b')
      expect(header.dims).toBe(dims)
      expect(header.count).toBe(texts.length)
      expect(header.ids).toEqual(texts)
      // Exactly one base64 blob line, no JSON payload.
      const blob = rest.join('\n').trim()
      expect(blob).toMatch(/^[A-Za-z0-9+/]+={0,2}$/)
      expect(Buffer.from(blob, 'base64').length).toBe(texts.length * dims * 4)
      // The header digest is the sha256 of the decoded payload bytes, so the
      // loader can prove the blob it read is the blob that was written.
      expect(header.sha256).toBe(
        createHash('sha256').update(Buffer.from(blob, 'base64')).digest('hex')
      )

      const loaded = await Effect.runPromise(loadEmbeddingCache(file, 'qwen/qwen3-embedding-8b'))
      expect(loaded.model).toBe('qwen/qwen3-embedding-8b')
      expect(loaded.dims).toBe(dims)
      expect(cacheCount(loaded)).toBe(texts.length)
      // The loader verified the digest; recomputing it over the loaded matrix
      // matches the header too (the digest covers the payload, not the text).
      expect(embeddingCachePayloadSha256(loaded)).toBe(header.sha256)

      // Components: float32 keeps ~7 significant digits; every value here is
      // O(1), so the absolute error is comfortably below 1e-6.
      let maxComponentError = 0
      texts.forEach((text, index) => {
        const row = cacheGet(loaded, text)!
        expect(row.length).toBe(dims)
        for (let d = 0; d < dims; d++) {
          expect(Number.isFinite(row[d]!)).toBe(true)
          maxComponentError = Math.max(maxComponentError, Math.abs(row[d]! - original[index]![d]!))
        }
      })
      expect(maxComponentError).toBeLessThan(1e-6)

      // Cosine over the loaded typed arrays vs the pre-#63 float64 path.
      let maxCosineDrift = 0
      for (let a = 0; a < texts.length; a++) {
        for (let b = 0; b < texts.length; b++) {
          const before = cosineSimilarity(original[a]!, original[b]!)
          const after = cosineSimilarity(cacheGet(loaded, texts[a]!)!, cacheGet(loaded, texts[b]!)!)
          maxCosineDrift = Math.max(maxCosineDrift, Math.abs(before - after))
        }
      }
      expect(maxCosineDrift).toBeLessThan(COSINE_EPSILON)

      // And the format is materially smaller than the decimal JSON it
      // replaces (same vectors, written the pre-#63 way).
      const legacy = JSON.stringify({
        model: 'qwen/qwen3-embedding-8b',
        vectors: Object.fromEntries(texts.map((text, index) => [text, original[index]!])),
      })
      expect(raw.length).toBeLessThan(legacy.length / 2)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('round-trips the empty cache and a re-added (overwritten) vector', async () => {
    const dir = await tempStateDir('rumaq-embedding-cache')
    try {
      const file = path.join(dir, 'embeddings.json')
      const empty = emptyCache('m')
      await Effect.runPromise(saveEmbeddingCache(empty, file))
      const loadedEmpty = await Effect.runPromise(loadEmbeddingCache(file, 'm'))
      expect(loadedEmpty.dims).toBe(0)
      expect(cacheCount(loadedEmpty)).toBe(0)

      const cache = emptyCache('m')
      cacheAdd(cache, 'A', [1, 2, 3])
      cacheAdd(cache, 'A', [4, 5, 6]) // overwrite, not a second row
      expect(cacheCount(cache)).toBe(1)
      expect(Array.from(cacheGet(cache, 'A')!)).toEqual([4, 5, 6])
      await Effect.runPromise(saveEmbeddingCache(cache, file))
      const loaded = await Effect.runPromise(loadEmbeddingCache(file, 'm'))
      expect(loaded.ids).toEqual(['A'])
      expect(Array.from(cacheGet(loaded, 'A')!)).toEqual([4, 5, 6])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('decodes a payload split across arbitrary chunk boundaries', () => {
    // Exactly-sized matrix (the loader's allocation): 2 rows × 3 dims.
    const header = parseEmbeddingCacheHeader(
      JSON.stringify({
        schema: EMBEDDING_CACHE_SCHEMA,
        version: EMBEDDING_CACHE_VERSION,
        model: 'm',
        dims: 3,
        count: 2,
        encoding: EMBEDDING_CACHE_ENCODING,
        // The decoder does not verify the digest; any well-formed value is a
        // valid header here.
        sha256: 'a'.repeat(64),
        writtenAt: 't',
        ids: ['A', 'B'],
      })
    )
    const cache = allocateEmbeddingCache(header, DEFAULT_EMBEDDING_CACHE_MAX_BYTES)
    cacheAdd(cache, 'A', [0.5, -1.25, 3])
    cacheAdd(cache, 'B', [2, 4, 8])
    const bytes = new Uint8Array(cache.vectors.buffer, 0, cache.vectors.byteLength)
    const base64 = Buffer.from(bytes).toString('base64')

    const decoder = new EmbeddingBlobDecoder(cache)
    // Odd sizes split base64 groups; the decoder must carry the remainder.
    for (let offset = 0; offset < base64.length; offset += 5) {
      decoder.push(base64.slice(offset, offset + 5))
    }
    decoder.finish()
    expect(Buffer.from(bytes).toString('base64')).toBe(base64)
    expect(decoder.decodedBytes).toBe(cache.vectors.byteLength)
  })
})

describe('embedding cache migration from the pre-#63 decimal JSON', () => {
  it('parses the old file once, writes the new format in place, and keeps every vector', async () => {
    const dir = await tempStateDir('rumaq-embedding-cache')
    try {
      const file = path.join(dir, 'embeddings.json')
      // JSON strings with escapes and multi-byte UTF-8 exercise the legacy
      // scanner (a quote/backslash may not end a string early).
      const vectors: Record<string, number[]> = {
        'Indomie Goreng': [0.25, -1.5, 3],
        'Susu "Indomilk" 1 L': [0.1, 0.2, 0.3],
        'Beras\\Mie': [-0.000125, 1e-7, 0.75],
        Kopiñ: [1, 2, 3],
        // Junk row the old loader also dropped: not an array of numbers.
        junk: [1, 'x', 2] as unknown as number[],
      }
      const legacyBytes = JSON.stringify({ model: 'm', vectors })
      await writeFile(file, legacyBytes)

      const log = vi.fn<(message: string) => void>()
      const migrated = await Effect.runPromise(loadEmbeddingCache(file, 'm', { log }))
      expect(migrated.model).toBe('m')
      expect(migrated.dims).toBe(3)
      expect(cacheCount(migrated)).toBe(4) // 4 of 5 rows: the non-number row is dropped, like before
      expect(cacheHas(migrated, 'Kopiñ')).toBe(true)
      expect(Array.from(cacheGet(migrated, 'Susu "Indomilk" 1 L')!)).toEqual([
        0.10000000149011612, 0.20000000298023224, 0.30000001192092896,
      ])
      expect(log.mock.calls.map(([message]) => message).join('\n')).toContain('migrated')

      const rewritten = await readFile(file, 'utf8')
      expect(rewritten.startsWith(`{"schema":"${EMBEDDING_CACHE_SCHEMA}"`)).toBe(true)
      expect(rewritten).not.toContain('"vectors"')

      // The migrated file reloads to the same vectors (no double migration).
      const reloaded = await Effect.runPromise(loadEmbeddingCache(file, 'm', { log }))
      expect(cacheCount(reloaded)).toBe(4)
      expect(Array.from(cacheGet(reloaded, 'Beras\\Mie')!)).toEqual([
        -0.0001250000059371814, 1.0000000116860974e-7, 0.75,
      ])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('a failed migration leaves the old file byte-for-byte usable', async () => {
    const dir = await tempStateDir('rumaq-embedding-cache')
    try {
      const file = path.join(dir, 'embeddings.json')
      const legacyBytes = JSON.stringify({ model: 'm', vectors: { A: [1, 2] } })
      await writeFile(file, legacyBytes)
      const log = vi.fn<(message: string) => void>()
      const failingWrite = vi.fn(async () => {
        throw new Error('ENOSPC: no space left on device')
      })
      const cache = await Effect.runPromise(
        loadEmbeddingCache(file, 'm', { log, migrateWrite: failingWrite })
      )
      // The run still gets the parsed cache...
      expect(cacheCount(cache)).toBe(1)
      expect(Array.from(cacheGet(cache, 'A')!)).toEqual([1, 2])
      // ...and the old file is untouched, so the cache is never lost.
      expect(await readFile(file, 'utf8')).toBe(legacyBytes)
      expect(log.mock.calls.map(([message]) => message).join('\n')).toContain(
        'migration write failed'
      )

      // A later load retries the migration and succeeds.
      const retried = await Effect.runPromise(loadEmbeddingCache(file, 'm'))
      expect(cacheCount(retried)).toBe(1)
      expect((await readFile(file, 'utf8')).startsWith('{"schema":"')).toBe(true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('a corrupt legacy document is discarded, not fatal', async () => {
    const dir = await tempStateDir('rumaq-embedding-cache')
    try {
      const file = path.join(dir, 'embeddings.json')
      const truncated = '{"model":"m","vectors":{"A":[1,2,'
      await writeFile(file, truncated)
      const log = vi.fn<(message: string) => void>()
      const cache = await Effect.runPromise(loadEmbeddingCache(file, 'm', { log }))
      expect(cacheCount(cache)).toBe(0)
      expect(log.mock.calls.map(([message]) => message).join('\n')).toContain('corrupt')
      // A discarded cache is never rewritten: the corrupt file stays for
      // forensics, and the next successful save replaces it.
      expect(await readFile(file, 'utf8')).toBe(truncated)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('discards a foreign legacy cache whose `vectors` precede `model` instead of failing over budget', async () => {
    // Our writer emits `model` first, but a re-serialised file (jq, a hand edit,
    // another tool) can invert the order. Identity must still win: the payload
    // belongs to another model, so its size is irrelevant and the run must not
    // die with `embedding_cache_too_large` for a cache it was going to discard.
    const dir = await tempStateDir('rumaq-embedding-cache')
    try {
      const file = path.join(dir, 'embeddings.json')
      const vectors = Object.fromEntries(
        Array.from({ length: 200 }, (_, index) => [`n${index}`, new Array(64).fill(0.5)])
      )
      await writeFile(file, JSON.stringify({ vectors, model: 'gemini-embedding-001' }))
      const log = vi.fn<(message: string) => void>()
      const cache = await Effect.runPromise(loadEmbeddingCache(file, 'm', { log, maxBytes: 1024 }))
      expect(cacheCount(cache)).toBe(0)
      expect(log.mock.calls.map(([message]) => message).join('\n')).toContain(
        'gemini-embedding-001'
      )
      // Discarded, not rewritten: the next successful save replaces it.
      expect(JSON.parse(await readFile(file, 'utf8')).model).toBe('gemini-embedding-001')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('still fails typed when a matching model has its `vectors` first and is over budget', async () => {
    // The deferral must not weaken the guard: identity matching means the
    // budget applies, whichever order the keys were written in.
    const dir = await tempStateDir('rumaq-embedding-cache')
    try {
      const file = path.join(dir, 'embeddings.json')
      const vectors = Object.fromEntries(
        Array.from({ length: 200 }, (_, index) => [`n${index}`, new Array(64).fill(0.5)])
      )
      await writeFile(file, JSON.stringify({ vectors, model: 'm' }))
      const exit = await Effect.runPromiseExit(loadEmbeddingCache(file, 'm', { maxBytes: 1024 }))
      expect(exit._tag).toBe('Failure')
      const error = exitError(exit)!
      expect(error).toBeInstanceOf(EmbeddingCacheTooLarge)
      expect(error.message).toContain('embedding_cache_too_large')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('embedding cache identity and corruption', () => {
  it('discards another model’s cache instead of merging vector spaces', async () => {
    const dir = await tempStateDir('rumaq-embedding-cache')
    try {
      const file = path.join(dir, 'embeddings.json')
      await Effect.runPromise(saveEmbeddingCache(cacheWith('old-model', ['A', 'B'], 4), file))
      const log = vi.fn<(message: string) => void>()
      const cache = await Effect.runPromise(loadEmbeddingCache(file, 'new-model', { log }))
      expect(cache).toEqual(emptyCache('new-model'))
      expect(log.mock.calls.map(([message]) => message).join('\n')).toContain('old-model')
      // The foreign file is not modified by a read.
      const raw = await readFile(file, 'utf8')
      expect(JSON.parse(raw.split('\n')[0]!).model).toBe('old-model')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('a truncated payload fails with the byte counts, and the loader starts empty', async () => {
    const dir = await tempStateDir('rumaq-embedding-cache')
    try {
      const file = path.join(dir, 'embeddings.json')
      await Effect.runPromise(saveEmbeddingCache(cacheWith('m', ['A', 'B', 'C'], 8), file))
      const raw = await readFile(file, 'utf8')
      const [header, blob] = raw.split('\n')
      // Cut 8 base64 characters (two whole groups = 6 bytes) off the payload:
      // a write that died mid-flight, leaving every group intact.
      await writeFile(file, `${header}\n${blob!.trim().slice(0, -8)}\n`)

      const log = vi.fn<(message: string) => void>()
      const cache = await Effect.runPromise(loadEmbeddingCache(file, 'm', { log }))
      expect(cache).toEqual(emptyCache('m'))
      const notes = log.mock.calls.map(([message]) => message).join('\n')
      expect(notes).toContain('truncated')
      expect(notes).toContain('90 of 96 bytes') // 3 × 8 × 4, six bytes short
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('discards a payload with one flipped byte — sha256 catches what the length checks cannot', async () => {
    const dir = await tempStateDir('rumaq-embedding-cache')
    try {
      const file = path.join(dir, 'embeddings.json')
      await Effect.runPromise(saveEmbeddingCache(cacheWith('m', ['A', 'B', 'C'], 8), file))
      const raw = await readFile(file, 'utf8')
      const [header, blob] = raw.split('\n')
      const payload = blob!.trim()
      // Flip one character in the middle (the first character of a whole
      // group): the payload keeps its length and still decodes to the declared
      // number of bytes, so only the digest can tell it from the written blob.
      const index = Math.floor(payload.length / 2)
      const flipped =
        payload.slice(0, index) + (payload[index] === 'A' ? 'B' : 'A') + payload.slice(index + 1)
      expect(flipped.length).toBe(payload.length)
      expect(Buffer.from(flipped, 'base64').length).toBe(Buffer.from(payload, 'base64').length)
      await writeFile(file, `${header}\n${flipped}\n`)

      const log = vi.fn<(message: string) => void>()
      const cache = await Effect.runPromise(loadEmbeddingCache(file, 'm', { log }))
      expect(cache).toEqual(emptyCache('m'))
      const notes = log.mock.calls.map(([message]) => message).join('\n')
      expect(notes).toContain('sha256')
      expect(notes).toContain('starting from an empty cache')
      // A read never rewrites: the damaged file stays for forensics and the
      // next successful save replaces it.
      expect(await readFile(file, 'utf8')).toBe(`${header}\n${flipped}\n`)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('a truncated payload and a digest mismatch take the same discard path', async () => {
    const dir = await tempStateDir('rumaq-embedding-cache')
    try {
      const file = path.join(dir, 'embeddings.json')
      await Effect.runPromise(saveEmbeddingCache(cacheWith('m', ['A', 'B'], 4), file))
      const raw = await readFile(file, 'utf8')
      const [header, blob] = raw.split('\n')
      const payload = blob!.trim()
      const cases = [
        { reason: 'truncated', bytes: `${header}\n${payload.slice(0, -8)}\n` },
        {
          reason: 'sha256',
          bytes: `${header}\n` + (payload[0] === 'A' ? 'B' : 'A') + payload.slice(1) + '\n',
        },
      ] as const
      for (const testCase of cases) {
        await writeFile(file, testCase.bytes)
        const log = vi.fn<(message: string) => void>()
        const cache = await Effect.runPromise(loadEmbeddingCache(file, 'm', { log }))
        // Both mean "a cache we cannot trust": empty in memory, untouched on
        // disk, one journal note naming the file and the reason, no failure.
        expect(cache).toEqual(emptyCache('m'))
        const notes = log.mock.calls.map(([message]) => message).join('\n')
        expect(notes).toContain(testCase.reason)
        expect(notes).toContain(file)
        expect(await readFile(file, 'utf8')).toBe(testCase.bytes)
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('reaps a stale temp file from an interrupted save, but leaves a young one', async () => {
    const dir = await tempStateDir('rumaq-embedding-cache')
    try {
      const file = path.join(dir, 'embeddings.json')
      await Effect.runPromise(saveEmbeddingCache(cacheWith('m', ['A'], 2), file))
      // A REAL dead pid, not a literal: the shared sweep (issue #91) keeps a
      // temp whose writer is alive, so a hardcoded pid that happens to exist on
      // the host (999 did on the CI runner) is kept for the right reason and
      // this case reads as a reaping bug. Each candidate is kept for exactly
      // one reason — age, target ownership — never liveness.
      const dead = deadPid()
      const stale = path.join(dir, `embeddings.json.tmp-${dead}-1`)
      const young = path.join(dir, `embeddings.json.tmp-${dead}-2`)
      const other = path.join(dir, `catalog.json.tmp-${dead}-3`)
      await writeFile(other, 'not ours')
      await writeFile(young, 'a save still in flight')
      await writeFile(stale, 'crashed mid-save')
      const longAgo = new Date(Date.now() - 60 * 60 * 1000)
      await utimes(stale, longAgo, longAgo)
      await utimes(other, longAgo, longAgo)

      const log = vi.fn<(message: string) => void>()
      const cache = await Effect.runPromise(loadEmbeddingCache(file, 'm', { log }))
      expect(cacheCount(cache)).toBe(1)
      expect(existsSync(stale)).toBe(false)
      expect(existsSync(young)).toBe(true)
      expect(existsSync(other)).toBe(true)
      expect(log.mock.calls.map(([message]) => message).join('\n')).toContain('stale temp file')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('a non-base64 payload fails with a clear reason instead of decoding garbage', async () => {
    const dir = await tempStateDir('rumaq-embedding-cache')
    try {
      const file = path.join(dir, 'embeddings.json')
      await Effect.runPromise(saveEmbeddingCache(cacheWith('m', ['A'], 4), file))
      const raw = await readFile(file, 'utf8')
      const [header, blob] = raw.split('\n')
      await writeFile(file, `${header}\n${'!'.repeat(blob!.trim().length)}\n`)
      const log = vi.fn<(message: string) => void>()
      await Effect.runPromise(loadEmbeddingCache(file, 'm', { log }))
      expect(log.mock.calls.map(([message]) => message).join('\n')).toContain('not base64')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('an unreadable header or an unknown version is a clear error, not a crash', async () => {
    const dir = await tempStateDir('rumaq-embedding-cache')
    try {
      const file = path.join(dir, 'embeddings.json')
      const goodHeader = {
        schema: EMBEDDING_CACHE_SCHEMA,
        version: EMBEDDING_CACHE_VERSION,
        model: 'm',
        dims: 2,
        count: 1,
        encoding: EMBEDDING_CACHE_ENCODING,
        sha256: 'a'.repeat(64),
        writtenAt: 't',
        ids: ['A'],
      }
      for (const [header, reason] of [
        ['{"schema":"oops', 'not JSON'],
        [JSON.stringify({ ...goodHeader, version: 99 }), 'version'],
        [JSON.stringify({ ...goodHeader, count: 2 }), 'ids'],
        [JSON.stringify({ ...goodHeader, schema: 'something-else' }), 'schema'],
        // A v2 file always carries the payload digest (review A2): a header
        // without one, or with a non-sha256 value, is not trustworthy.
        [JSON.stringify({ ...goodHeader, sha256: undefined }), 'sha256'],
        [JSON.stringify({ ...goodHeader, sha256: 'not-a-digest' }), 'sha256'],
      ] as const) {
        await writeFile(file, `${header}\n`)
        const log = vi.fn<(message: string) => void>()
        const cache = await Effect.runPromise(loadEmbeddingCache(file, 'm', { log }))
        expect(cache).toEqual(emptyCache('m'))
        expect(log.mock.calls.map(([message]) => message).join('\n')).toContain(reason)
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('the blob decoder reports the exact shortfall (and the header is validated first)', () => {
    const header = parseEmbeddingCacheHeader(
      JSON.stringify({
        schema: EMBEDDING_CACHE_SCHEMA,
        version: EMBEDDING_CACHE_VERSION,
        model: 'm',
        dims: 4,
        count: 2,
        encoding: EMBEDDING_CACHE_ENCODING,
        // The decoder does not verify the digest; any well-formed value is a
        // valid header here.
        sha256: 'a'.repeat(64),
        writtenAt: 't',
        ids: ['A', 'B'],
      })
    )
    const cache = allocateEmbeddingCache(header, DEFAULT_EMBEDDING_CACHE_MAX_BYTES)
    const complete = Buffer.from(new Float32Array(8).fill(0.5).buffer).toString('base64')
    const decoder = new EmbeddingBlobDecoder(cache)
    decoder.push(complete.slice(0, -4))
    expect(() => decoder.finish()).toThrow(EmbeddingCacheCorruptError)
    expect(() => decoder.finish()).toThrow(/truncated/)
  })
})

/**
 * Count `Float32Array` constructions while `run` executes, so "the guard runs
 * before the matrix is allocated" is an assertion and not just a comment.
 * Every other assertion in this file passes for a guard that allocates first
 * and checks afterwards — the error is still typed and still names the limit —
 * so this counter is what actually pins the ordering.
 */
async function countMatrixAllocations<T>(
  run: () => Promise<T>
): Promise<{ result: T; allocations: number }> {
  const Real = globalThis.Float32Array
  let allocations = 0
  const counting = new Proxy(Real, {
    construct(target, args) {
      allocations++
      return Reflect.construct(target, args)
    },
  })
  globalThis.Float32Array = counting as unknown as Float32ArrayConstructor
  try {
    return { result: await run(), allocations }
  } finally {
    globalThis.Float32Array = Real
  }
}

describe('embedding cache working-set guard', () => {
  /** A header-only file: if the guard ran late, the loader would report truncation. */
  function oversizedCacheFile(model: string): string {
    const count = 1_000
    const dims = 4_096
    return (
      JSON.stringify({
        schema: EMBEDDING_CACHE_SCHEMA,
        version: EMBEDDING_CACHE_VERSION,
        model,
        dims,
        count,
        encoding: EMBEDDING_CACHE_ENCODING,
        sha256: 'a'.repeat(64),
        writtenAt: 't',
        ids: Array.from({ length: count }, (_, index) => `entry-${index}`),
      }) + '\n'
    )
  }

  it('fails typed before allocating when count × dims × 4 exceeds the limit', async () => {
    const dir = await tempStateDir('rumaq-embedding-cache')
    try {
      const file = path.join(dir, 'embeddings.json')
      await writeFile(file, oversizedCacheFile('m'))
      const limit = 1024 * 1024
      const { result: exit, allocations } = await countMatrixAllocations(() =>
        Effect.runPromiseExit(loadEmbeddingCache(file, 'm', { maxBytes: limit }))
      )
      expect(exit._tag).toBe('Failure')
      // Not one matrix was allocated: the guard reads the header and fails
      // before `count × dims × 4` bytes of Float32Array exist.
      expect(allocations).toBe(0)
      const error = exitError(exit)!
      expect(error).toBeInstanceOf(EmbeddingCacheTooLarge)
      expect(error.message).toContain('embedding_cache_too_large')
      expect(error.message).toContain('1000 vectors × 4096 dims')
      expect((error as EmbeddingCacheTooLarge).projectedBytes).toBe(1_000 * 4_096 * 4)
      expect((error as EmbeddingCacheTooLarge).limitBytes).toBe(limit)
      // The oversized file is left in place (the operator raises the limit or
      // shrinks the cache); nothing was truncated or rewritten.
      expect(await readFile(file, 'utf8')).toBe(oversizedCacheFile('m'))
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('the startup check reads the header only and fails with the same typed error', async () => {
    const dir = await tempStateDir('rumaq-embedding-cache')
    try {
      const file = path.join(dir, 'embeddings.json')
      await writeFile(file, oversizedCacheFile('m'))
      const { result: exit, allocations } = await countMatrixAllocations(() =>
        Effect.runPromiseExit(checkEmbeddingCacheBudget(file, 'm', 1024 * 1024))
      )
      expect(exit._tag).toBe('Failure')
      expect(exitError(exit)).toBeInstanceOf(EmbeddingCacheTooLarge)
      expect(allocations).toBe(0)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('the startup check passes the real cache shape and reports its projected working set', async () => {
    const dir = await tempStateDir('rumaq-embedding-cache')
    try {
      const file = path.join(dir, 'embeddings.json')
      // The production shape: 2,932 vectors × 4,096 dims = 48,037,888 bytes.
      const count = 2_932
      const dims = 4_096
      const header =
        JSON.stringify({
          schema: EMBEDDING_CACHE_SCHEMA,
          version: EMBEDDING_CACHE_VERSION,
          model: 'qwen/qwen3-embedding-8b',
          dims,
          count,
          encoding: EMBEDDING_CACHE_ENCODING,
          sha256: 'a'.repeat(64),
          writtenAt: 't',
          ids: Array.from({ length: count }, (_, index) => `product-${index}`),
        }) + '\n'
      await writeFile(file, header)
      const check = await Effect.runPromise(
        checkEmbeddingCacheBudget(file, 'qwen/qwen3-embedding-8b')
      )
      expect(check).toEqual({
        source: 'new',
        count,
        dims,
        projectedBytes: 48_037_888,
      })
      // The shipped default fits it with room for 5.6× more vectors.
      expect(DEFAULT_EMBEDDING_CACHE_MAX_BYTES).toBe(256 * 1024 * 1024)
      expect(projectedEmbeddingCacheBytes(2_932, 4_096)).toBeLessThan(
        DEFAULT_EMBEDDING_CACHE_MAX_BYTES
      )
      // A missing file is a fresh start, never a failure.
      expect(
        await Effect.runPromise(checkEmbeddingCacheBudget(path.join(dir, 'nope.json'), 'm'))
      ).toEqual({ source: 'missing', count: 0, dims: 0, projectedBytes: 0 })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('an append over the budget fails typed, and a save re-checks it', async () => {
    const dir = await tempStateDir('rumaq-embedding-cache')
    try {
      const cache = emptyCache('m', { maxBytes: 8 })
      cacheAdd(cache, 'A', [1, 2]) // 8 bytes: exactly at the limit
      expect(cacheCount(cache)).toBe(1)
      // The embed pass checks before each append; the add itself refuses too
      // (the legacy migration relies on the same guard).
      expect(() => cacheAdd(cache, 'B', [3, 4])).toThrow(EmbeddingCacheTooLarge)
      expect(cacheCount(cache)).toBe(1)

      // Save is a defensive re-check for caches assembled outside those paths.
      cache.maxBytes = 4
      const exit = await Effect.runPromiseExit(
        saveEmbeddingCache(cache, path.join(dir, 'embeddings.json'))
      )
      expect(exit._tag).toBe('Failure')
      expect(exitError(exit)).toBeInstanceOf(EmbeddingCacheTooLarge)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
