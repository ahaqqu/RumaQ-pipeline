// Embedding client + cache tests — no network, injected client only.

import { describe, expect, it, vi } from 'vite-plus/test'
import { Effect } from 'effect'

import { tempStateDir } from '../support/temp-dir.js'
import { embeddingCacheModel, embedNames } from '../../src/match/embedding.js'
import {
  cacheAdd,
  cacheCount,
  cacheGet,
  cacheHas,
  EmbeddingCacheTooLarge,
  emptyCache,
} from '../../src/match/embedding-cache.js'
import {
  CATALOG_KEY_EPOCH,
  loadCatalog,
  loadEmbeddingCache,
  saveCatalog,
  saveEmbeddingCache,
} from '../../src/match/catalog-store.js'
import { emptyCatalog, type Catalog, type CatalogEntry } from '../../src/match/matcher.js'
import { DEFAULT_EMBEDDING_MODEL } from '../../src/config.js'
import { QuotaExhausted } from '../../src/util/retry.js'
import { exitError, fakeEmbeddingClient } from '../helpers.js'
import { readFile, readdir, writeFile, rm } from 'node:fs/promises'
import path from 'node:path'

describe('embedNames', () => {
  it('fills cache misses through the client and skips cached texts', async () => {
    const cache = emptyCache('m')
    cacheAdd(cache, 'Cached', [1])
    let calls = 0
    const c = fakeEmbeddingClient(() => {
      calls++
      return [[calls]]
    })
    const filled = await Effect.runPromise(
      embedNames(['Cached', 'Fresh'], cache, { model: 'm', client: c })
    )
    expect(calls).toBe(1)
    expect(Array.from(cacheGet(filled, 'Fresh')!)).toEqual([1])
    expect(Array.from(cacheGet(filled, 'Cached')!)).toEqual([1]) // untouched
  })

  it('batches misses — a cold cache pays one call per 100 texts, not per text', async () => {
    const cache = emptyCache('m')
    const texts = Array.from({ length: 150 }, (_, i) => `Name ${i}`)
    const batchSizes: number[] = []
    const c = fakeEmbeddingClient((request) => {
      batchSizes.push(request.input.length)
      return request.input.map(() => [1, 2])
    })
    const filled = await Effect.runPromise(embedNames(texts, cache, { model: 'm', client: c }))
    expect(batchSizes).toEqual([100, 50])
    expect(cacheCount(filled)).toBe(150)
    expect(filled.dims).toBe(2)
  })

  it('rejects a batch whose vector count does not match the inputs, writing nothing', async () => {
    // The count is compared AFTER `index`-restoring the order, so a subset
    // reply would pair text[1] with the vector that actually belongs to
    // text[5] — this guard is what keeps a misaligned reply out of the cache
    // file. A short batch must fail typed and leave the cache untouched.
    const cache = emptyCache('m')
    const c = fakeEmbeddingClient(() => [[1], [2]])
    const exit = await Effect.runPromiseExit(
      embedNames(['A', 'B', 'C'], cache, { model: 'm', client: c })
    )
    expect(exit._tag).toBe('Failure')
    expect(exitError(exit)!.message).toContain('returned 2 vectors for 3 texts')
    expect(cacheCount(cache)).toBe(0)
  })

  it('fails typed on empty vectors', async () => {
    const c = fakeEmbeddingClient(() => [[]])
    const exit = await Effect.runPromiseExit(
      embedNames(['X'], emptyCache('m'), { model: 'm', client: c })
    )
    expect(exit._tag).toBe('Failure')
  })

  it('fails typed on a reply whose width contradicts the cache', async () => {
    // Issue #63: rows share one matrix, so mixing 3,072-dim and 4,096-dim
    // vectors would poison every cosine. The provider changing width under a
    // fixed model id is a hard error, never a silent merge.
    const cache = emptyCache('m')
    cacheAdd(cache, 'A', [1, 0, 0])
    const c = fakeEmbeddingClient(() => [[1, 0]])
    const exit = await Effect.runPromiseExit(embedNames(['B'], cache, { model: 'm', client: c }))
    expect(exit._tag).toBe('Failure')
    expect(exitError(exit)!.message).toContain('has 2 dims but the cache holds 3-dim vectors')
    expect(cacheHas(cache, 'B')).toBe(false)
  })

  it('fails typed before appending past the working-set budget', async () => {
    // Two 2-float vectors fit in 16 bytes; a third must trip the guard before
    // the matrix grows, with the typed error the pipeline maps to
    // `embedding_cache_too_large`.
    const cache = emptyCache('m', { maxBytes: 16 })
    const c = fakeEmbeddingClient((request) => request.input.map(() => [1, 2]))
    const exit = await Effect.runPromiseExit(
      embedNames(['A', 'B', 'C'], cache, { model: 'm', client: c })
    )
    expect(exit._tag).toBe('Failure')
    const error = exitError(exit)!
    expect(error).toBeInstanceOf(EmbeddingCacheTooLarge)
    expect(error.message).toContain('embedding_cache_too_large')
    expect(cacheCount(cache)).toBe(2)
  })

  it('fails immediately with QuotaExhausted on a provider hard-quota response', async () => {
    let calls = 0
    const c = fakeEmbeddingClient(() => {
      calls++
      throw new Error('429 RESOURCE_EXHAUSTED: insufficient quota')
    })
    const sleep = vi.fn(async () => {})
    await expect(
      Effect.runPromise(embedNames(['X'], emptyCache('m'), { model: 'm', client: c, sleep }))
    ).rejects.toBeInstanceOf(QuotaExhausted)
    expect(calls).toBe(1)
    expect(sleep).not.toHaveBeenCalled()
  })

  it('treats a 429 that survives the bounded retry as exhaustion', async () => {
    let calls = 0
    const c = fakeEmbeddingClient(() => {
      calls++
      throw new Error('429 RESOURCE_EXHAUSTED: retry in 30s')
    })
    const sleep = vi.fn(async () => {})
    await expect(
      Effect.runPromise(
        embedNames(['X'], emptyCache('m'), { model: 'm', client: c, sleep, retries: 1 })
      )
    ).rejects.toBeInstanceOf(QuotaExhausted)
    expect(calls).toBe(2) // first attempt + one retry, then the run aborts
    expect(sleep).toHaveBeenCalledTimes(1)
  })

  it('detects a persistent SDK 429 from the status field even without "429" in the body', async () => {
    let calls = 0
    const throttled = Object.assign(new Error('Resource has been exhausted (e.g. check quota).'), {
      status: 429,
    })
    const c = fakeEmbeddingClient(() => {
      calls++
      throw throttled
    })
    const sleep = vi.fn(async () => {})
    await expect(
      Effect.runPromise(
        embedNames(['X'], emptyCache('m'), { model: 'm', client: c, sleep, retries: 1 })
      )
    ).rejects.toBeInstanceOf(QuotaExhausted)
    expect(calls).toBe(2)
  })
})

// The model switch (google/gemini-embedding-001 → qwen/qwen3-embedding-8b) is
// deliberately cache-invalidating: the on-disk cache is keyed by the model id,
// so the gemini-era vectors self-invalidate and the first run re-embeds once.
// There is no dual-write and no cross-model merge — vectors from different
// models are not comparable (issue #63 keeps the identity, and now also the
// vector width, in the file header).
describe('embedding cache identity follows the model id', () => {
  it('keys the default model by its full wire id, stripping only the rollback prefix', () => {
    expect(DEFAULT_EMBEDDING_MODEL).toBe('qwen/qwen3-embedding-8b')
    expect(embeddingCacheModel(DEFAULT_EMBEDDING_MODEL)).toBe('qwen/qwen3-embedding-8b')
    // Rollback path: the gemini-era cache is keyed by the bare id, so a return
    // to `google/gemini-embedding-001` reuses it instead of re-embedding.
    expect(embeddingCacheModel('google/gemini-embedding-001')).toBe('gemini-embedding-001')
    expect(embeddingCacheModel('gemini-embedding-001')).toBe('gemini-embedding-001')
    // Any other model id is its own identity.
    expect(embeddingCacheModel('openai/text-embedding-3-large')).toBe(
      'openai/text-embedding-3-large'
    )
  })

  it('reuses a warm cache written under the same model id — zero embed calls', async () => {
    const embed = vi.fn()
    const c = fakeEmbeddingClient(() => {
      embed()
      return [[9, 9]]
    })
    const cache = emptyCache(embeddingCacheModel(DEFAULT_EMBEDDING_MODEL))
    cacheAdd(cache, 'Indomie Goreng', [0.1, 0.2])
    const filled = await Effect.runPromise(
      embedNames(['Indomie Goreng'], cache, { model: DEFAULT_EMBEDDING_MODEL, client: c })
    )
    expect(embed).not.toHaveBeenCalled()
    expect(Array.from(cacheGet(filled, 'Indomie Goreng')!)).toEqual([
      0.10000000149011612, 0.20000000298023224,
    ])
  })

  it('discards a gemini-era cache file: the next run re-embeds instead of comparing spaces', async () => {
    const dir = await tempStateDir('rumaq-embed')
    try {
      const file = path.join(dir, 'embeddings.json')
      // Exactly the pre-#63 shape the gemini pipeline wrote.
      await writeFile(
        file,
        JSON.stringify({ model: 'gemini-embedding-001', vectors: { A: [1, 2, 3] } })
      )
      const cache = await Effect.runPromise(
        loadEmbeddingCache(file, embeddingCacheModel(DEFAULT_EMBEDDING_MODEL))
      )
      expect(cache.model).toBe('qwen/qwen3-embedding-8b')
      expect(cacheCount(cache)).toBe(0)
      // A discarded cross-model file is left alone: the next successful save
      // replaces it. No merge, no in-place rewrite of another model's space.
      expect(await readFile(file, 'utf8')).toContain('"gemini-embedding-001"')
      const embed = vi.fn()
      const c = fakeEmbeddingClient(() => {
        embed()
        return [[0, 0, 0]]
      })
      const filled = await Effect.runPromise(
        embedNames(['A'], cache, { model: DEFAULT_EMBEDDING_MODEL, client: c })
      )
      expect(embed).toHaveBeenCalledTimes(1)
      expect(Array.from(cacheGet(filled, 'A')!)).toEqual([0, 0, 0])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('catalog-store', () => {
  it('round-trips a catalog and an embedding cache', async () => {
    const dir = await tempStateDir('rumaq-match')
    try {
      const entry: CatalogEntry = {
        productKey: 'indomie-goreng--indomie--85-g',
        name: 'Indomie Goreng',
        brand: 'Indomie',
        unit: '85 g',
        firstSeenAt: '2026-10-25T23:00:00Z',
        lastSeenAt: '2026-10-25T23:00:00Z',
        appearanceCount: 1,
        storesFound: ['superindo'],
        nameVariants: ['Indomie Goreng'],
        lastStoreSlug: 'superindo',
        lastPrice: 3500,
        lastEffectiveUnitPrice: 3500,
      }
      const catalog: Catalog = { entries: { [entry.productKey]: entry } }
      await Effect.runPromise(saveCatalog(catalog, path.join(dir, 'catalog.json')))
      const loaded = await Effect.runPromise(loadCatalog(path.join(dir, 'catalog.json')))
      expect(loaded).toEqual(catalog)

      const cache = emptyCache('m')
      cacheAdd(cache, 'Indomie Goreng', [0.1, 0.2])
      await Effect.runPromise(saveEmbeddingCache(cache, path.join(dir, 'embeddings.json')))
      const loadedCache = await Effect.runPromise(
        loadEmbeddingCache(path.join(dir, 'embeddings.json'), 'm')
      )
      expect(loadedCache.model).toBe('m')
      expect(loadedCache.dims).toBe(2)
      expect(loadedCache.ids).toEqual(['Indomie Goreng'])
      expect(Array.from(cacheGet(loadedCache, 'Indomie Goreng')!)).toEqual([
        0.10000000149011612, 0.20000000298023224,
      ])

      // Atomic saves leave no temp files behind — only the target remains.
      expect(await readdir(dir)).toEqual(['catalog.json', 'embeddings.json'])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('a corrupt file is a fresh start, not a dead nightly job', async () => {
    const dir = await tempStateDir('rumaq-match')
    try {
      // E.g. a catalog truncated by a crash before saves became atomic, and a
      // cache header that is not even complete.
      await writeFile(path.join(dir, 'catalog.json'), '{"entries": {"indomie')
      await writeFile(path.join(dir, 'embeddings.json'), '{"schema":"rumaq.scraper.embedding')
      expect(await Effect.runPromise(loadCatalog(path.join(dir, 'catalog.json')))).toEqual(
        emptyCatalog()
      )
      expect(
        await Effect.runPromise(loadEmbeddingCache(path.join(dir, 'embeddings.json'), 'm'))
      ).toEqual(emptyCache('m'))
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('missing files are a fresh start, not an error', async () => {
    const dir = await tempStateDir('rumaq-match')
    try {
      expect(await Effect.runPromise(loadCatalog(path.join(dir, 'nope.json')))).toEqual(
        emptyCatalog()
      )
      expect(await Effect.runPromise(loadEmbeddingCache(path.join(dir, 'nope.json'), 'm'))).toEqual(
        emptyCache('m')
      )
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('discards vectors from a different embedding model', async () => {
    const dir = await tempStateDir('rumaq-match')
    try {
      const file = path.join(dir, 'embeddings.json')
      const old = emptyCache('old-model')
      cacheAdd(old, 'A', [1])
      await Effect.runPromise(saveEmbeddingCache(old, file))
      const cache = await Effect.runPromise(loadEmbeddingCache(file, 'new-model'))
      expect(cache).toEqual(emptyCache('new-model'))
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('drops junk entries instead of crashing the run', async () => {
    const dir = await tempStateDir('rumaq-match')
    try {
      const file = path.join(dir, 'catalog.json')
      await writeFile(
        file,
        JSON.stringify({
          keyEpoch: CATALOG_KEY_EPOCH,
          entries: {
            good: {
              productKey: 'good',
              name: 'Good',
              brand: null,
              unit: null,
              firstSeenAt: 't',
              lastSeenAt: 't',
              appearanceCount: 1,
              storesFound: ['superindo'],
              nameVariants: ['Good'],
              lastStoreSlug: 'superindo',
              lastPrice: 1,
              lastEffectiveUnitPrice: 1,
            },
            junk: 'not-an-entry',
          },
        })
      )
      const catalog = await Effect.runPromise(loadCatalog(file))
      expect(Object.keys(catalog.entries)).toEqual(['good'])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('a catalog from another key epoch is discarded, not matched against', async () => {
    const dir = await tempStateDir('rumaq-match')
    try {
      const file = path.join(dir, 'catalog.json')
      const writeWithEpoch = async (epoch: number | undefined): Promise<void> => {
        const doc = {
          ...(epoch === undefined ? {} : { keyEpoch: epoch }),
          entries: {
            stale: {
              productKey: 'minyak-goreng-pouch-2l--bimoli--2-l',
              name: 'Minyak Goreng Pouch 2L',
              brand: 'bimoli',
              unit: null,
              firstSeenAt: 't',
              lastSeenAt: 't',
              appearanceCount: 1,
              storesFound: ['superindo'],
              nameVariants: ['Minyak Goreng Pouch 2L'],
              lastStoreSlug: 'superindo',
              lastPrice: 1,
              lastEffectiveUnitPrice: 1,
            },
          },
        }
        await writeFile(file, JSON.stringify(doc))
      }
      // Epoch-less = a pre-switch catalog (v1 raw-string keys): discarded.
      await writeWithEpoch(undefined)
      await expect(Effect.runPromise(loadCatalog(file))).resolves.toEqual(emptyCatalog())
      // A stamped epoch other than the current one: discarded the same way.
      await writeWithEpoch(CATALOG_KEY_EPOCH + 1)
      await expect(Effect.runPromise(loadCatalog(file))).resolves.toEqual(emptyCatalog())
      // The current epoch loads.
      await writeWithEpoch(CATALOG_KEY_EPOCH)
      const loaded = await Effect.runPromise(loadCatalog(file))
      expect(Object.keys(loaded.entries)).toEqual(['stale'])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('the saved keyEpoch stamp wins over a catalog field of the same name (#215 review C3)', async () => {
    const dir = await tempStateDir('rumaq-match')
    try {
      // C3: the stamp is spread LAST on save, so a future Catalog.keyEpoch
      // field can never override it — the file must carry the CURRENT epoch.
      const hijacked = { entries: {}, keyEpoch: CATALOG_KEY_EPOCH + 1 } as unknown as Catalog
      await Effect.runPromise(saveCatalog(hijacked, path.join(dir, 'catalog.json')))
      const raw = JSON.parse(await readFile(path.join(dir, 'catalog.json'), 'utf8')) as {
        keyEpoch?: number
      }
      expect(raw.keyEpoch).toBe(CATALOG_KEY_EPOCH)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
