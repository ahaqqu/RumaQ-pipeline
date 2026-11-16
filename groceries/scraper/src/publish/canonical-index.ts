// Canonical-index client + local cache (contract v2 docs/plan/
// pipeline-contract.md §6). The backend owns the canonical product registry;
// the pipeline fetches a full snapshot on every run BEFORE matching and
// applies §6.3 exactly:
//
//   - the snapshot is validated with the vendored canonicalIndexSchema and
//     cached atomically (temp file + rename) only after validation;
//   - the cache is usable as a fallback only when BOTH `fetchedAt` and the
//     snapshot's `generatedAt` are at most 48 hours old;
//   - a fetched `indexVersion` LOWER than the cached one fails the run
//     (rollback/freshness violation); equal keeps the cached copy and
//     refreshes its `fetchedAt` (an equal-version response is still a full
//     fetch + validation this run — audit S4); higher replaces it;
//   - a fetch failure or invalid body falls back to the cache only when it is
//     fresh — otherwise the run fails before matching/publishing. There is no
//     fallback to the local catalog (§6.3, last bullet).
//
// The index endpoint rides the existing ingest bearer secret (§4 auth) and
// is derived from the ingest URL: <ingest-base>/api/internal/canonical-index.

import { mkdir, readFile } from 'node:fs/promises'
import path from 'node:path'

import { canonicalIndexSchema, type CanonicalIndex } from '@rumaq/contract'
import { Data, Effect } from 'effect'
import { safeParse } from 'valibot'

import { writeFileAtomic, wrapIo } from '../util/io.js'
import { isPermanentClientStatus, withRetries } from '../util/retry.js'
import type { FetchLike } from './client.js'

/** §6.3: the cache is usable only while both timestamps are within 48 h. */
export const CANONICAL_INDEX_MAX_AGE_MS = 48 * 60 * 60 * 1000

/**
 * Tolerance for a snapshot timestamped slightly in the future (Worker vs VPS
 * clock skew). Anything further ahead is not "fresh" — a backward clock jump
 * would otherwise make a stale cache look young for as long as the skew
 * lasts, defeating the 48 h rule.
 */
export const CANONICAL_INDEX_FUTURE_SKEW_MS = 5 * 60 * 1000

/** The cache file inside the state dir (metadata + snapshot, one atomic unit). */
export const CANONICAL_INDEX_FILE = 'canonical-index.json'

/** Full-snapshot GET timeout — a stalled Worker must fail into the cache path. */
export const DEFAULT_CANONICAL_INDEX_TIMEOUT_MS = 30_000

export class CanonicalIndexError extends Data.TaggedError('CanonicalIndexError')<{
  message: string
}> {}

/** What the run gets: the validated snapshot plus where this process got it. */
export interface CanonicalIndexSnapshot {
  index: CanonicalIndex
  indexVersion: number
  generatedAt: string
  /** When this process last obtained the bytes from the endpoint (§6.3's
   *  cache-age input) — a same-version confirmation refreshes it (audit S4). */
  fetchedAt: string
  /** 'fetch' = a new snapshot persisted this run; 'cache' = the bytes came
   *  from the cached copy (§6.3 fallback or a same-version confirmation). */
  source: 'fetch' | 'cache'
}

/** On-disk shape: metadata next to the snapshot it describes. */
export interface CanonicalIndexCacheFile {
  fetchedAt: string
  generatedAt: string
  indexVersion: number
  index: CanonicalIndex
}

export interface CanonicalIndexOptions {
  stateDir: string
  /** Full ingest endpoint URL (…/api/internal/ingest/prices). */
  ingestUrl?: string
  /** Same bearer secret as ingest. */
  ingestSecret?: string
  /** Override for the derived index endpoint (RUMAQ_CANONICAL_INDEX_URL). */
  canonicalIndexUrl?: string
  fetch?: FetchLike
  /** Injected clock — freshness math + cache `fetchedAt` must be testable. */
  now?: () => Date
  retries?: number
  backoffMs?: number
  timeoutMs?: number
  sleep?: (ms: number) => Promise<void>
  log?: (message: string) => void
  /**
   * Test seam for the atomic persist step. Production uses writeFileAtomic
   * (temp + rename); a failing writer must leave the previous snapshot intact
   * because the file is only touched when the rename succeeds.
   */
  writeCache?: (file: string, data: string) => Promise<void>
}

const io = wrapIo(CanonicalIndexError)

class IndexHttpError extends Data.TaggedError('IndexHttpError')<{
  status: number
  message: string
}> {}

class IndexFetchError extends Data.TaggedError('IndexFetchError')<{
  message: string
}> {}

/**
 * `/api/internal/ingest/prices` → `/api/internal/canonical-index`, preserving
 * any base path (a deployment mounted under a prefix keeps it). An ingest URL
 * without the known internal route uses the origin root.
 */
export function deriveCanonicalIndexUrl(ingestUrl: string): string {
  const url = new URL(ingestUrl)
  const marker = '/api/internal/'
  const at = url.pathname.indexOf(marker)
  const prefix = at >= 0 ? url.pathname.slice(0, at) : ''
  url.pathname = `${prefix}/api/internal/canonical-index`
  url.search = ''
  url.hash = ''
  return url.toString()
}

export function canonicalIndexCachePath(stateDir: string): string {
  return path.join(stateDir, CANONICAL_INDEX_FILE)
}

/** Parse the cache file; anything malformed/corrupt is "no cache" (log + refetch). */
export function parseCanonicalIndexCache(raw: string): CanonicalIndexCacheFile | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null) return null
  const value = parsed as Record<string, unknown>
  if (
    typeof value.fetchedAt !== 'string' ||
    !Number.isFinite(Date.parse(value.fetchedAt)) ||
    typeof value.generatedAt !== 'string' ||
    typeof value.indexVersion !== 'number' ||
    !Number.isInteger(value.indexVersion) ||
    value.indexVersion < 0
  ) {
    return null
  }
  const index = safeParse(canonicalIndexSchema, value.index)
  if (!index.success) return null
  // The metadata must describe the snapshot it wraps — a mismatch is a
  // hand-edited/corrupt cache, never a version to trust.
  if (index.output.indexVersion !== value.indexVersion) return null
  if (index.output.generatedAt !== value.generatedAt) return null
  return {
    fetchedAt: value.fetchedAt,
    generatedAt: value.generatedAt,
    indexVersion: value.indexVersion,
    index: index.output,
  }
}

/** §6.3: both the fetch time AND the snapshot's generation time must be ≤ 48 h. */
export function isCanonicalIndexCacheFresh(
  cached: Pick<CanonicalIndexCacheFile, 'fetchedAt' | 'generatedAt'>,
  nowMs: number
): boolean {
  const fetchedAtMs = Date.parse(cached.fetchedAt)
  const generatedAtMs = Date.parse(cached.generatedAt)
  if (!Number.isFinite(fetchedAtMs) || !Number.isFinite(generatedAtMs)) return false
  return (
    nowMs - fetchedAtMs <= CANONICAL_INDEX_MAX_AGE_MS &&
    nowMs - generatedAtMs <= CANONICAL_INDEX_MAX_AGE_MS &&
    // The other side of the window: an age far in the future is a clock
    // problem, not freshness.
    fetchedAtMs - nowMs <= CANONICAL_INDEX_FUTURE_SKEW_MS &&
    generatedAtMs - nowMs <= CANONICAL_INDEX_FUTURE_SKEW_MS
  )
}

function resolveConfig(options: CanonicalIndexOptions): { url: string; secret: string } | null {
  const secret = options.ingestSecret ?? process.env.RUMAQ_INGEST_SECRET
  const ingestUrl = options.ingestUrl ?? process.env.RUMAQ_INGEST_URL
  const explicit = options.canonicalIndexUrl ?? process.env.RUMAQ_CANONICAL_INDEX_URL
  let url: string
  try {
    url =
      explicit && explicit.length > 0
        ? explicit
        : ingestUrl
          ? deriveCanonicalIndexUrl(ingestUrl)
          : ''
  } catch {
    return null
  }
  if (!url || !secret) return null
  return { url, secret }
}

function readCache(
  file: string
): Effect.Effect<CanonicalIndexCacheFile | null, CanonicalIndexError> {
  return Effect.tryPromise({
    try: async () => {
      let raw: string
      try {
        raw = await readFile(file, 'utf8')
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException)?.code === 'ENOENT') return null
        throw cause
      }
      return parseCanonicalIndexCache(raw)
    },
    catch: (cause) =>
      new CanonicalIndexError({ message: `canonical index cache read failed: ${String(cause)}` }),
  })
}

function fetchIndexBody(
  url: string,
  secret: string,
  options: CanonicalIndexOptions
): Effect.Effect<unknown, IndexHttpError | IndexFetchError> {
  const fetchFn = options.fetch ?? fetch
  const retries = options.retries ?? 2
  const backoffMs = options.backoffMs ?? 2000
  const timeoutMs = options.timeoutMs ?? DEFAULT_CANONICAL_INDEX_TIMEOUT_MS
  const sleep = options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)))
  const log = options.log ?? (() => {})

  return withRetries(
    Effect.tryPromise({
      try: () =>
        fetchFn(url, {
          method: 'GET',
          headers: { Authorization: `Bearer ${secret}` },
          signal: AbortSignal.timeout(timeoutMs),
        }),
      catch: (cause) =>
        new IndexFetchError({ message: `canonical index GET failed: ${String(cause)}` }),
    }).pipe(
      Effect.flatMap((response): Effect.Effect<unknown, IndexHttpError | IndexFetchError> => {
        if (!response.ok) {
          return Effect.fail(
            new IndexHttpError({
              status: response.status,
              message: `canonical index GET returned HTTP ${response.status}`,
            })
          )
        }
        return Effect.tryPromise({
          try: () => response.json() as Promise<unknown>,
          catch: (cause) =>
            new IndexFetchError({
              message: `canonical index response was not JSON: ${String(cause)}`,
            }),
        })
      })
    ),
    {
      retries,
      backoffMs,
      sleep,
      log,
      context: 'canonical-index',
      // A bad secret or dead route never recovers on retry; 429/408/425/5xx
      // back off like the ingest client.
      isFatal: (error) => error instanceof IndexHttpError && isPermanentClientStatus(error.status),
    }
  )
}

/**
 * Fetch, validate, and resolve the canonical index for one run. Never returns
 * a stale/missing snapshot: every non-fresh path is a failed run (§6.3), and
 * there is deliberately no local-catalog fallback.
 */
export function loadCanonicalIndex(
  options: CanonicalIndexOptions
): Effect.Effect<CanonicalIndexSnapshot, CanonicalIndexError> {
  const log = options.log ?? (() => {})
  const now = options.now ?? (() => new Date())
  const file = canonicalIndexCachePath(options.stateDir)

  return Effect.suspend(() => {
    const nowMs = now().getTime()
    const nowIso = new Date(nowMs).toISOString()

    const fallback = (
      cached: CanonicalIndexCacheFile | null,
      reason: string
    ): Effect.Effect<CanonicalIndexSnapshot, CanonicalIndexError> => {
      if (cached && isCanonicalIndexCacheFresh(cached, nowMs)) {
        log(
          `[index] ${reason} — using cached snapshot v${cached.indexVersion} ` +
            `(fetchedAt ${cached.fetchedAt}, generatedAt ${cached.generatedAt})`
        )
        return Effect.succeed({
          index: cached.index,
          indexVersion: cached.indexVersion,
          generatedAt: cached.generatedAt,
          fetchedAt: cached.fetchedAt,
          source: 'cache',
        })
      }
      const detail = cached
        ? `cached snapshot is stale (fetchedAt ${cached.fetchedAt}, generatedAt ${cached.generatedAt})`
        : 'no cached snapshot exists'
      return Effect.fail(
        new CanonicalIndexError({
          message: `canonical index unavailable — ${detail}: ${reason}`,
        })
      )
    }

    const resolveFetched = (
      raw: unknown,
      cached: CanonicalIndexCacheFile | null
    ): Effect.Effect<CanonicalIndexSnapshot, CanonicalIndexError> => {
      const parsed = safeParse(canonicalIndexSchema, raw)
      if (!parsed.success) {
        const issues = parsed.issues
          .map(
            (issue) =>
              `${issue.path?.map((part) => String(part.key)).join('.') ?? ''}: ${issue.message}`
          )
          .join('; ')
        return fallback(cached, `invalid canonical index body (${issues})`)
      }
      const index = parsed.output

      // §6.3 version rule. A rollback is a hard failure, never a fallback: the
      // backend's canonical version must never move backwards under us.
      if (cached && index.indexVersion < cached.indexVersion) {
        return Effect.fail(
          new CanonicalIndexError({
            message:
              `canonical index version regression: endpoint returned v${index.indexVersion} ` +
              `but the cache holds v${cached.indexVersion} — refusing to run`,
          })
        )
      }
      if (cached && index.indexVersion === cached.indexVersion) {
        log(
          `[index] endpoint confirms v${index.indexVersion} unchanged — keeping the cached snapshot (fetchedAt refreshed)`
        )
        // Audit S4 (issue #138): an equal-version response is still a full
        // fetch + validation this run, so the confirmation is recorded — the
        // cache's `fetchedAt` (§6.3's cache-age input, and DEPLOY.md's
        // post-deploy "fetchedAt is from this run" check) reflects the last
        // confirmation, not the first fetch. Every other byte is preserved:
        // the snapshot is the cached copy, and `generatedAt` still bounds
        // data age at 48 h, so a refresh can never make an older dataset
        // look younger.
        const refreshed: CanonicalIndexCacheFile = {
          fetchedAt: nowIso,
          generatedAt: cached.generatedAt,
          indexVersion: cached.indexVersion,
          index: cached.index,
        }
        const write = options.writeCache ?? writeFileAtomic
        return io('write', file, () => write(file, JSON.stringify(refreshed, null, 2) + '\n')).pipe(
          Effect.map(
            () =>
              ({
                index: cached.index,
                indexVersion: cached.indexVersion,
                generatedAt: cached.generatedAt,
                fetchedAt: nowIso,
                source: 'cache',
              }) satisfies CanonicalIndexSnapshot
          ),
          Effect.catchIf(
            // A failed refresh loses provenance, not data — the cached bytes
            // are already durable (the version-bump write below fails closed
            // because there the snapshot is NOT yet on disk). The run keeps
            // the cached copy and reports the last durably recorded fetch.
            (error) => error instanceof CanonicalIndexError,
            (error) => {
              log(
                `[index] fetchedAt refresh for v${cached.indexVersion} failed — keeping the cached snapshot: ${error.message}`
              )
              return Effect.succeed({
                index: cached.index,
                indexVersion: cached.indexVersion,
                generatedAt: cached.generatedAt,
                fetchedAt: cached.fetchedAt,
                source: 'cache',
              } satisfies CanonicalIndexSnapshot)
            }
          )
        )
      }

      // Higher version (or first snapshot): validate succeeded, so persist
      // atomically BEFORE using it. A failed write is a failed run and leaves
      // the previous snapshot in place (writeFileAtomic renames last).
      const cacheFile: CanonicalIndexCacheFile = {
        fetchedAt: nowIso,
        generatedAt: index.generatedAt,
        indexVersion: index.indexVersion,
        index,
      }
      const write = options.writeCache ?? writeFileAtomic
      return io('ensure-dir', options.stateDir, () =>
        mkdir(options.stateDir, { recursive: true })
      ).pipe(
        Effect.flatMap(() =>
          io('write', file, () => write(file, JSON.stringify(cacheFile, null, 2) + '\n'))
        ),
        Effect.map(
          () =>
            ({
              index,
              indexVersion: index.indexVersion,
              generatedAt: index.generatedAt,
              fetchedAt: nowIso,
              source: 'fetch',
            }) satisfies CanonicalIndexSnapshot
        ),
        Effect.catchIf(
          // A cache-write IO failure keeps the previous snapshot (never a
          // truncated file) but the run cannot know its index is durable —
          // fail closed rather than silently running uncached.
          (error) => error instanceof CanonicalIndexError,
          (error) =>
            Effect.fail(
              new CanonicalIndexError({
                message: `canonical index v${index.indexVersion} fetched and validated but the cache write failed: ${error.message}`,
              })
            )
        )
      )
    }

    return readCache(file).pipe(
      Effect.flatMap((cached) => {
        if (cached) {
          log(
            `[index] cache v${cached.indexVersion} present (fetchedAt ${cached.fetchedAt}, ` +
              `generatedAt ${cached.generatedAt})`
          )
        }
        const config = resolveConfig(options)
        if (!config) {
          return fallback(
            cached,
            'canonical index endpoint is not configured (RUMAQ_INGEST_URL/SECRET missing)'
          )
        }
        return fetchIndexBody(config.url, config.secret, options).pipe(
          Effect.match({
            onFailure: (error) => ({ ok: false as const, reason: error.message }),
            onSuccess: (raw) => ({ ok: true as const, raw }),
          }),
          Effect.flatMap((outcome) =>
            outcome.ok ? resolveFetched(outcome.raw, cached) : fallback(cached, outcome.reason)
          )
        )
      })
    )
  })
}
