// Canonical-index client + cache matrix (§6.3) — fetch/validate/persist, the
// fallback freshness rules, and the version monotonicity rule. All HTTP is a
// fake; the state dir is a temp directory; the clock is injected so the 47 h /
// 49 h boundaries are exact.

import { readFile, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'

import { describe, expect, it } from 'vite-plus/test'
import { Effect } from 'effect'
import { tempStateDir } from '../support/temp-dir.js'

import type { CanonicalIndex } from '@rumaq/contract'

import { exitError } from '../helpers.js'
import {
  CANONICAL_INDEX_FILE,
  CANONICAL_INDEX_MAX_AGE_MS,
  CanonicalIndexError,
  canonicalIndexCachePath,
  deriveCanonicalIndexUrl,
  isCanonicalIndexCacheFresh,
  loadCanonicalIndex,
  parseCanonicalIndexCache,
  type CanonicalIndexCacheFile,
} from '../../src/publish/canonical-index.js'

const FIXTURES = new URL('../../../../contract/fixtures/', import.meta.url)
const NOW_MS = Date.parse('2026-11-06T12:00:00Z')
const NOW = () => new Date(NOW_MS)
const HOUR = 60 * 60 * 1000

function validIndex(): CanonicalIndex {
  return JSON.parse(readFileSync(new URL('valid/canonical-index.json', FIXTURES), 'utf8'))
}

function indexVersion(indexVersion: number, over: Partial<CanonicalIndex> = {}): CanonicalIndex {
  return { ...validIndex(), indexVersion, ...over }
}

function cacheFile(over: Partial<CanonicalIndexCacheFile> = {}): CanonicalIndexCacheFile {
  const version = over.indexVersion ?? over.index?.indexVersion ?? 42
  const generatedAt =
    over.generatedAt ?? over.index?.generatedAt ?? new Date(NOW_MS - HOUR).toISOString()
  const index = over.index ?? indexVersion(version, { generatedAt })
  return {
    fetchedAt: new Date(NOW_MS - HOUR).toISOString(),
    generatedAt,
    indexVersion: version,
    index,
    ...over,
  }
}

async function seedCache(stateDir: string, cache: CanonicalIndexCacheFile): Promise<void> {
  await writeFile(canonicalIndexCachePath(stateDir), JSON.stringify(cache) + '\n', 'utf8')
}

async function readCache(stateDir: string): Promise<CanonicalIndexCacheFile> {
  return JSON.parse(await readFile(canonicalIndexCachePath(stateDir), 'utf8'))
}

function respondWith(body: unknown, status = 200) {
  return async (_url: string, _init?: RequestInit) => new Response(JSON.stringify(body), { status })
}

const failFetch = async (_url: string, _init?: RequestInit) =>
  new Response('upstream down', { status: 500 })

function load(
  stateDir: string,
  overrides: Partial<Parameters<typeof loadCanonicalIndex>[0]> = {}
): ReturnType<typeof loadCanonicalIndex> {
  return loadCanonicalIndex({
    stateDir,
    ingestUrl: 'https://api.example.com/api/internal/ingest/prices',
    ingestSecret: 's3cret',
    now: NOW,
    retries: 0,
    sleep: async () => {},
    log: () => {},
    ...overrides,
  })
}

describe('deriveCanonicalIndexUrl', () => {
  it('derives the sibling internal route from the ingest endpoint', () => {
    expect(deriveCanonicalIndexUrl('https://api.example.com/api/internal/ingest/prices')).toBe(
      'https://api.example.com/api/internal/canonical-index'
    )
  })

  it('preserves a deployment base path', () => {
    expect(deriveCanonicalIndexUrl('https://example.com/base/api/internal/ingest/prices')).toBe(
      'https://example.com/base/api/internal/canonical-index'
    )
  })
})

describe('loadCanonicalIndex — fetch, validate, cache', () => {
  it('fetches with the ingest bearer, validates, and writes the metadata cache atomically', async () => {
    const stateDir = await tempStateDir('rumaq-canonical-index')
    const calls: Array<{ url: string; init?: RequestInit }> = []
    const fetchMock = async (url: string, init?: RequestInit) => {
      calls.push({ url, init })
      return new Response(JSON.stringify(indexVersion(42)), { status: 200 })
    }
    const snapshot = await Effect.runPromise(load(stateDir, { fetch: fetchMock }))

    expect(snapshot.source).toBe('fetch')
    expect(snapshot.indexVersion).toBe(42)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe('https://api.example.com/api/internal/canonical-index')
    expect(calls[0]!.init?.method).toBe('GET')
    expect(new Headers(calls[0]!.init?.headers).get('Authorization')).toBe('Bearer s3cret')

    const cache = await readCache(stateDir)
    expect(cache.indexVersion).toBe(42)
    expect(cache.fetchedAt).toBe(new Date(NOW_MS).toISOString())
    expect(cache.generatedAt).toBe(indexVersion(42).generatedAt)
    expect(cache.index).toEqual(indexVersion(42))
  })

  it('rejects an invalid body and fails when no fresh cache exists (no local fallback)', async () => {
    const stateDir = await tempStateDir('rumaq-canonical-index')
    const invalid = JSON.parse(
      readFileSync(new URL('invalid/index-bad-status.json', FIXTURES), 'utf8')
    )
    const exit = await Effect.runPromiseExit(load(stateDir, { fetch: respondWith(invalid) }))
    expect(exit._tag).toBe('Failure')
    expect(exitError(exit)).toBeInstanceOf(CanonicalIndexError)
    expect(String(exitError(exit))).toContain('invalid canonical index body')
    await expect(readFile(canonicalIndexCachePath(stateDir), 'utf8')).rejects.toThrow()
  })

  it('fails on a missing index with no cache — a failed run, never the local catalog', async () => {
    const stateDir = await tempStateDir('rumaq-canonical-index')
    const exit = await Effect.runPromiseExit(load(stateDir, { fetch: failFetch }))
    expect(exit._tag).toBe('Failure')
    expect(String(exitError(exit))).toContain('no cached snapshot exists')
  })
})

describe('loadCanonicalIndex — §6.3 freshness fallback', () => {
  it('uses a 47-hour-old cache when the fetch fails (both timestamps fresh)', async () => {
    const stateDir = await tempStateDir('rumaq-canonical-index')
    await seedCache(stateDir, {
      fetchedAt: new Date(NOW_MS - 47 * HOUR).toISOString(),
      generatedAt: new Date(NOW_MS - 47 * HOUR).toISOString(),
      indexVersion: 42,
      index: indexVersion(42, {
        generatedAt: new Date(NOW_MS - 47 * HOUR).toISOString(),
      }),
    })
    const snapshot = await Effect.runPromise(load(stateDir, { fetch: failFetch }))
    expect(snapshot.source).toBe('cache')
    expect(snapshot.indexVersion).toBe(42)
    expect(snapshot.fetchedAt).toBe(new Date(NOW_MS - 47 * HOUR).toISOString())
  })

  it('fails when the cache was fetched 49 hours ago, even if generated recently', async () => {
    const stateDir = await tempStateDir('rumaq-canonical-index')
    const generatedAt = new Date(NOW_MS - HOUR).toISOString()
    await seedCache(stateDir, {
      fetchedAt: new Date(NOW_MS - 49 * HOUR).toISOString(),
      generatedAt,
      indexVersion: 42,
      index: indexVersion(42, { generatedAt }),
    })
    const exit = await Effect.runPromiseExit(load(stateDir, { fetch: failFetch }))
    expect(exit._tag).toBe('Failure')
    expect(String(exitError(exit))).toContain('stale')
  })

  it('fails when the snapshot was generated 49 hours ago, even if fetched recently', async () => {
    const stateDir = await tempStateDir('rumaq-canonical-index')
    const generatedAt = new Date(NOW_MS - 49 * HOUR).toISOString()
    await seedCache(stateDir, {
      fetchedAt: new Date(NOW_MS - HOUR).toISOString(),
      generatedAt,
      indexVersion: 42,
      index: indexVersion(42, { generatedAt }),
    })
    const exit = await Effect.runPromiseExit(load(stateDir, { fetch: failFetch }))
    expect(exit._tag).toBe('Failure')
    expect(String(exitError(exit))).toContain('stale')
  })

  it('falls back to a fresh cache when the body is invalid', async () => {
    const stateDir = await tempStateDir('rumaq-canonical-index')
    const cached = cacheFile()
    await seedCache(stateDir, cached)
    const invalid = JSON.parse(
      readFileSync(new URL('invalid/index-bad-status.json', FIXTURES), 'utf8')
    )
    const snapshot = await Effect.runPromise(load(stateDir, { fetch: respondWith(invalid) }))
    expect(snapshot.source).toBe('cache')
    expect(snapshot.indexVersion).toBe(cached.indexVersion)
  })

  it('fails when the body is invalid AND the cache is stale', async () => {
    const stateDir = await tempStateDir('rumaq-canonical-index')
    const generatedAt = new Date(NOW_MS - 49 * HOUR).toISOString()
    await seedCache(stateDir, {
      fetchedAt: new Date(NOW_MS - 49 * HOUR).toISOString(),
      generatedAt,
      indexVersion: 42,
      index: indexVersion(42, { generatedAt }),
    })
    const invalid = JSON.parse(
      readFileSync(new URL('invalid/index-bad-status.json', FIXTURES), 'utf8')
    )
    const exit = await Effect.runPromiseExit(load(stateDir, { fetch: respondWith(invalid) }))
    expect(exit._tag).toBe('Failure')
    expect(String(exitError(exit))).toContain('stale')
  })

  it('fails when the endpoint is unconfigured and there is no fresh cache', async () => {
    const stateDir = await tempStateDir('rumaq-canonical-index')
    const exit = await Effect.runPromiseExit(
      load(stateDir, { ingestUrl: '', ingestSecret: '', fetch: failFetch })
    )
    expect(exit._tag).toBe('Failure')
    expect(String(exitError(exit))).toContain('not configured')
  })

  it('uses a fresh cache when the endpoint is unconfigured (offline rehearsal)', async () => {
    const stateDir = await tempStateDir('rumaq-canonical-index')
    await seedCache(stateDir, cacheFile())
    const snapshot = await Effect.runPromise(
      load(stateDir, { ingestUrl: '', ingestSecret: '', fetch: failFetch })
    )
    expect(snapshot.source).toBe('cache')
  })

  it('treats a future-dated snapshot as not fresh (clock jump, not youth)', () => {
    const ahead = (ms: number) => new Date(NOW_MS + ms).toISOString()
    // The other side of the window: an age far in the future would otherwise
    // read as "young" forever and defeat the 48 h rule.
    expect(
      isCanonicalIndexCacheFresh(
        { fetchedAt: ahead(10 * 24 * HOUR), generatedAt: ahead(10 * 24 * HOUR) },
        NOW_MS
      )
    ).toBe(false)
    // Worker/VPS skew of a minute stays fresh.
    expect(
      isCanonicalIndexCacheFresh(
        { fetchedAt: ahead(HOUR / 60), generatedAt: ahead(HOUR / 60) },
        NOW_MS
      )
    ).toBe(true)
  })

  it('exports the 48 h boundary it enforces', () => {
    const generatedAt = new Date(NOW_MS - CANONICAL_INDEX_MAX_AGE_MS).toISOString()
    expect(isCanonicalIndexCacheFresh({ fetchedAt: generatedAt, generatedAt }, NOW_MS)).toBe(true)
    expect(
      isCanonicalIndexCacheFresh(
        {
          fetchedAt: generatedAt,
          generatedAt: new Date(NOW_MS - CANONICAL_INDEX_MAX_AGE_MS - 1).toISOString(),
        },
        NOW_MS
      )
    ).toBe(false)
  })
})

describe('loadCanonicalIndex — §6.3 version rule', () => {
  it('keeps the cached copy when the fetched version is equal — and refreshes fetchedAt (S4)', async () => {
    const stateDir = await tempStateDir('rumaq-canonical-index')
    const generatedAt = new Date(NOW_MS - 2 * HOUR).toISOString()
    const cached = {
      fetchedAt: new Date(NOW_MS - 2 * HOUR).toISOString(),
      generatedAt,
      indexVersion: 42,
      index: indexVersion(42, { generatedAt }),
    }
    await seedCache(stateDir, cached)
    const snapshot = await Effect.runPromise(
      load(stateDir, { fetch: respondWith(indexVersion(42, { generatedAt })) })
    )
    // An equal-version response is still a full fetch + validation this run:
    // the confirmation is recorded, so DEPLOY.md's post-deploy check
    // ("fetchedAt is from this run") holds on any night without a version
    // bump. The bytes are the cached copy, so source stays 'cache' and every
    // other byte of the file is preserved.
    expect(snapshot.source).toBe('cache')
    expect(snapshot.fetchedAt).toBe(new Date(NOW_MS).toISOString())
    const written = await readCache(stateDir)
    expect(written).toEqual({ ...cached, fetchedAt: new Date(NOW_MS).toISOString() })
    // The refreshed metadata still describes the snapshot it wraps.
    expect(parseCanonicalIndexCache(JSON.stringify(written))).not.toBeNull()
  })

  it('replaces the cache when the fetched version is higher', async () => {
    const stateDir = await tempStateDir('rumaq-canonical-index')
    await seedCache(stateDir, cacheFile({ indexVersion: 42 }))
    const fresh = indexVersion(43, { generatedAt: new Date(NOW_MS).toISOString() })
    const snapshot = await Effect.runPromise(load(stateDir, { fetch: respondWith(fresh) }))
    expect(snapshot.source).toBe('fetch')
    expect(snapshot.indexVersion).toBe(43)
    expect((await readCache(stateDir)).indexVersion).toBe(43)
  })

  it('fails the run on a version regression, even with a fresh cache', async () => {
    const stateDir = await tempStateDir('rumaq-canonical-index')
    await seedCache(stateDir, cacheFile({ indexVersion: 43 }))
    const exit = await Effect.runPromiseExit(
      load(stateDir, { fetch: respondWith(indexVersion(42)) })
    )
    expect(exit._tag).toBe('Failure')
    expect(String(exitError(exit))).toContain('version regression')
  })
})

describe('loadCanonicalIndex — cache-write failure', () => {
  it('leaves the previous snapshot intact and fails closed', async () => {
    const stateDir = await tempStateDir('rumaq-canonical-index')
    const previous = cacheFile({ indexVersion: 41 })
    await seedCache(stateDir, previous)
    const fresh = indexVersion(42, { generatedAt: new Date(NOW_MS).toISOString() })
    const exit = await Effect.runPromiseExit(
      load(stateDir, {
        fetch: respondWith(fresh),
        writeCache: async () => {
          throw new Error('disk full')
        },
      })
    )
    expect(exit._tag).toBe('Failure')
    expect(String(exitError(exit))).toContain('cache write failed')
    // The old snapshot is still exactly what was there — no truncation, no
    // partial v42 metadata.
    expect(await readCache(stateDir)).toEqual(previous)
  })

  it('equal-version confirmation survives a failed fetchedAt refresh (provenance-only write)', async () => {
    const stateDir = await tempStateDir('rumaq-canonical-index')
    const cached = cacheFile({ indexVersion: 42 })
    await seedCache(stateDir, cached)
    const snapshot = await Effect.runPromise(
      load(stateDir, {
        fetch: respondWith(indexVersion(42, { generatedAt: cached.generatedAt })),
        writeCache: async () => {
          throw new Error('disk full')
        },
      })
    )
    // Unlike the version-bump write (fails closed — there the snapshot is not
    // yet durable), a failed refresh loses provenance only: the cached bytes
    // are already on disk. The run proceeds on the cached copy and reports
    // the last durably recorded fetch time.
    expect(snapshot.source).toBe('cache')
    expect(snapshot.fetchedAt).toBe(cached.fetchedAt)
    expect(await readCache(stateDir)).toEqual(cached)
  })
})

describe('parseCanonicalIndexCache', () => {
  it('rejects corrupt JSON, mismatched metadata, and an invalid snapshot', async () => {
    expect(parseCanonicalIndexCache('{')).toBeNull()
    const valid = cacheFile()
    expect(parseCanonicalIndexCache(JSON.stringify(valid))).not.toBeNull()
    expect(parseCanonicalIndexCache(JSON.stringify({ ...valid, indexVersion: 41 }))).toBeNull()
    expect(
      parseCanonicalIndexCache(
        JSON.stringify({ ...valid, index: { ...valid.index, status: 'published' } })
      )
    ).toBeNull()
  })

  it('names the cache file the pipeline owns', () => {
    expect(CANONICAL_INDEX_FILE).toBe('canonical-index.json')
    expect(canonicalIndexCachePath('/state')).toBe('/state/canonical-index.json')
  })
})
