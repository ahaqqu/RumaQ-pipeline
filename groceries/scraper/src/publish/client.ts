// Publish client — POST the v2 ingest payload to RumaQ with bearer auth and
// retry/backoff (docs/plan/haqita-integration.md §6 publish/, contract v2
// docs/plan/pipeline-contract.md §4–§5). --publish hits the real endpoint
// once RUMAQ_INGEST_URL is configured. Credential rejection and missing
// config are fatal (never retried); server errors back off.
//
// Chunking is a hard wire requirement, not an optimization: the backend
// refuses a payload above its per-invocation D1 query budget (50 queries,
// backend/src/lib/d1.ts). Recomputed from `ingestPricesV2`'s
// `assertQueryBudget` for a COLD chunk (every product new, ≤9 stores):
//
//   store upsert batch ceil(9/50)                                  1
//   price_sources select ceil(9/90)                                1
//   price_products select ceil(items/90)                           …
//   batches ceil((items inserts + items aliases + items obs + 1 bump)/50)
//   version read                                                   1
//
// 400 items → 1+1+5+25+1 = 33 of 50 (66%), i.e. 17 queries spare; the cold
// ceiling lands at exactly 50 for 649 items (650 is refused). A created
// product writes its size columns in the same INSERT (pipeline #116), so a
// sized payload leaves the cold ceiling unchanged.
//
// A WARM chunk (every product existing) spends one alias and one observation
// per item, plus one size-fill UPDATE per product whose stored size columns
// are all null and whose item carries a `size`, plus the shared-timestamp
// batches (one per 90 products) and the version bump:
//
//   batches ceil((items aliases + items obs + items fills
//                  + ceil(items/90) timestamp batches + 1 bump)/50)
//
// 400 sized items → 1+1+5+25+1 = 33 of 50 (25 batches over 1206 statements);
// 900 unsized items → 1+1+10+37+1 = 50, 901 refused; with a size on every item
// and every stored size null (the worst case, one fill each) 647 items →
// 1+1+8+39+1 = 50, 648 refused. INGEST_CHUNK_SIZE is 400, deliberately below
// every ceiling so store/query growth cannot re-cross the refusal line, bounds
// each request's retry cost, and keeps every chunk declaring only the stores
// its items use (the backend 400s an undeclared store, §4.3). The refusal
// happens before any product or observation write (only the idempotent store
// metadata upserts precede the budget check). Each chunk is validated before
// its POST; any chunk failure fails the run, so the caller retires the outbox
// only after every chunk succeeded.

import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'

import {
  ingestReceiptSchema,
  validateIngestV2,
  type IngestReceipt,
  type IngestReceiptProduct,
  type IngestPayloadV2,
} from '@rumaq/contract'
import { Data, Effect } from 'effect'
import { safeParse } from 'valibot'

import { isPermanentClientStatus, publishRetryDefaults, withRetries } from '../util/retry.js'

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>

/**
 * Maximum items per ingest POST. The backend's measured ceiling is 649 cold
 * (first run after the reset: every product new), 900 warm unsized, and 647
 * warm when every item carries a size and every stored size is null (one fill
 * statement each); one item past any of those is refused before any product
 * or observation write (the header carries the arithmetic). 400 sits
 * comfortably below every ceiling and is the single constant both the
 * producer and its tests use.
 */
export const INGEST_CHUNK_SIZE = 400

export class PublishConfigError extends Data.TaggedError('PublishConfigError')<{
  message: string
}> {}

/** 401/403 from the ingest endpoint — a bad secret never succeeds on retry. */
export class PublishRejected extends Data.TaggedError('PublishRejected')<{
  status: number
  message: string
}> {}

/** Non-ok ingest response; `status` decides fatal 4xx vs retryable 5xx. */
export class PublishHttpStatus extends Data.TaggedError('PublishHttpStatus')<{
  status: number
  message: string
}> {}

/** Retryable publish failure (transport, bad response body). */
export class PublishError extends Data.TaggedError('PublishError')<{
  message: string
}> {}

/** A chunk that cannot be sent at all (contract violation) — fatal, no retry. */
export class PublishContractError extends Data.TaggedError('PublishContractError')<{
  message: string
}> {}

/**
 * A brochure page whose bytes exceed BROCHURE_UPLOAD_MAX_BYTES, refused at
 * the upload boundary BEFORE any HTTP request (RumaQ-pipeline issue #8
 * defense in depth). The renderer already re-encodes oversize pages (util/
 * pdf.ts), so this firing in production means an upstream invariant broke —
 * most plausibly a stale or wrong-repo artifact that predates the re-encode
 * (the 2026-11-03 nightly's actual root cause). The distinct tag keeps that
 * diagnosis a one-line read in status.json, instead of a remote HTTP 413
 * that looks like a backend change.
 */
export class PublishUploadOversize extends Data.TaggedError('PublishUploadOversize')<{
  message: string
}> {}

export type PublishFailure =
  | PublishConfigError
  | PublishRejected
  | PublishHttpStatus
  | PublishError
  | PublishContractError
  | PublishUploadOversize

export interface PublishOptions {
  ingestUrl?: string
  ingestSecret?: string
  stateDir: string
  dryRun: boolean
  fetch?: FetchLike
  retries?: number
  backoffMs?: number
  /** Per-attempt POST timeout; a stalled ingest endpoint becomes a retryable PublishError. */
  timeoutMs?: number
  sleep?: (ms: number) => Promise<void>
  log?: (message: string) => void
}

/** Default per-attempt timeout for the ingest POST (payloads can be large). */
export const DEFAULT_PUBLISH_TIMEOUT_MS = 60_000

export interface PublishResult {
  mode: 'dry-run' | 'published'
  /** File the payload was written to (dry-run) — empty when published. */
  payloadFile?: string
  /**
   * The merged receipt from every chunk (§5): one receipt per POST, the
   * caller sees one run-level receipt. Present only for a real publish.
   */
  response?: IngestReceipt
  /** Number of POSTs made (0 for dry-run) — visible for logs/tests. */
  chunks?: number
}

function resolveConfig(
  options: PublishOptions
): Effect.Effect<{ url: string; secret: string }, PublishConfigError> {
  return Effect.suspend(() => {
    const url = options.ingestUrl ?? process.env.RUMAQ_INGEST_URL
    const secret = options.ingestSecret ?? process.env.RUMAQ_INGEST_SECRET
    if (!url)
      return Effect.fail(
        new PublishConfigError({ message: 'RUMAQ_INGEST_URL not set — cannot publish' })
      )
    if (!secret)
      return Effect.fail(
        new PublishConfigError({ message: 'RUMAQ_INGEST_SECRET not set — cannot publish' })
      )
    return Effect.succeed({ url, secret })
  })
}

/**
 * Split a validated run payload into per-POST chunks of at most
 * `chunkSize` items. Each chunk declares only the stores its own items use
 * (§4.3: an undeclared store is a 400). Item order is preserved; the store
 * objects are copied from the run payload verbatim.
 *
 * An empty run still produces one (empty) chunk: the backend has always
 * accepted the nightly's empty snapshot, and posting it keeps the receipt's
 * run identity alive. Pure — exported for the chunking tests.
 */
export function chunkIngestPayload(
  payload: IngestPayloadV2,
  chunkSize: number = INGEST_CHUNK_SIZE
): IngestPayloadV2[] {
  if (!Number.isInteger(chunkSize) || chunkSize < 1) {
    throw new Error(`chunk size must be a positive integer, got ${chunkSize}`)
  }
  if (payload.items.length === 0) {
    return [{ ...payload, stores: [], items: [] }]
  }
  const chunks: IngestPayloadV2[] = []
  for (let start = 0; start < payload.items.length; start += chunkSize) {
    const items = payload.items.slice(start, start + chunkSize)
    const storeSlugs = new Set(items.map((item) => item.storeSlug))
    chunks.push({
      schemaVersion: payload.schemaVersion,
      scrapedAt: payload.scrapedAt,
      stores: payload.stores.filter((store) => storeSlugs.has(store.slug)),
      items,
    })
  }
  return chunks
}

/**
 * Merge per-chunk receipts into the run-level receipt (§5): counts sum; the
 * `products` list is the union by `productKey` (a product can legitimately
 * appear in more than one chunk when its observations span chunks — the id
 * must agree, and any chunk that created it wins the status); `indexVersion`
 * is the latest backend version seen across the sequential chunks.
 *
 * Exported for the receipt tests. Throws on a backend inconsistency (two
 * different ids for one key) — that is corruption, never a value to guess at.
 */
export function mergeIngestReceipts(
  receipts: readonly IngestReceipt[],
  scrapedAt: string
): IngestReceipt {
  if (receipts.length === 0) {
    throw new Error('cannot merge an empty receipt list')
  }
  const products = new Map<string, IngestReceiptProduct>()
  let accepted = 0
  let productsCreated = 0
  let observationsUpserted = 0
  let indexVersion = 0
  for (const receipt of receipts) {
    // Chunks are sequential POSTs against one backend, and §6.2 defines the
    // version as monotonic (it only ever increments). A lower value means the
    // backend rolled back mid-run — a state §6.3 refuses to accept from the
    // cache, so the receipt path must not silently keep the higher one.
    if (receipt.indexVersion < indexVersion) {
      throw new Error(
        `backend indexVersion regressed between chunks: v${indexVersion} then ` +
          `v${receipt.indexVersion} — refusing to trust the run`
      )
    }
    accepted += receipt.accepted
    productsCreated += receipt.productsCreated
    observationsUpserted += receipt.observationsUpserted
    if (receipt.indexVersion > indexVersion) indexVersion = receipt.indexVersion
    for (const product of receipt.products) {
      const existing = products.get(product.productKey)
      if (!existing) {
        products.set(product.productKey, product)
        continue
      }
      if (existing.productId !== product.productId) {
        throw new Error(
          `backend returned conflicting productId for '${product.productKey}': ` +
            `${existing.productId} vs ${product.productId}`
        )
      }
      if (product.status === 'created') existing.status = 'created'
    }
  }
  const merged: IngestReceipt = {
    schemaVersion: 2,
    scrapedAt,
    indexVersion,
    accepted,
    skipped: 0,
    productsCreated,
    observationsUpserted,
    products: [...products.values()],
  }
  // The merge is arithmetic over already-validated receipts, but the run
  // trusts this single object for the report/state: validate it once at the
  // boundary so a future merge bug is caught here, not by the admin monitor.
  const checked = safeParse(ingestReceiptSchema, merged)
  if (!checked.success) {
    throw new Error(`merged ingest receipt is invalid: ${issueText(checked.issues)}`)
  }
  return checked.output
}

/** Render schema issues from either the contract helper or valibot itself. */
function issueText(
  issues: readonly { path?: readonly (string | number | { key?: unknown })[]; message: string }[]
): string {
  return issues
    .map((issue) => {
      const path = (issue.path ?? [])
        .map((part) =>
          typeof part === 'object' && part !== null ? String(part.key) : String(part)
        )
        .join('.')
      return path.length > 0 ? `${path}: ${issue.message}` : issue.message
    })
    .join('; ')
}

/**
 * Cap for the non-ok body excerpt: long enough to carry a few contract
 * `issues`, short enough that a Worker error page cannot flood the journal.
 */
export const ERROR_DETAIL_MAX = 400

/**
 * A bounded, whitespace-collapsed excerpt of a non-ok response body. The
 * internal routes answer `{error, issues}` (contract §7) — paths and schema
 * messages, no secrets and no raw store data — and that is the only
 * actionable part of a fatal 400. A read failure is swallowed: the status is
 * the signal, the detail is a bonus.
 */
function errorDetail(response: Response): Effect.Effect<string> {
  // `.catch` keeps the read total: a body that cannot be read must never
  // replace the status as the failure's message.
  return Effect.promise(() => response.text().catch(() => '')).pipe(
    Effect.map((text) => {
      const flat = text.replace(/\s+/g, ' ').trim()
      return flat.length > 0 ? `: ${flat.slice(0, ERROR_DETAIL_MAX)}` : ''
    })
  )
}

/**
 * §5: `products[]` contains one entry per distinct `productKey` in the
 * payload, so the run may only trust a receipt whose map covers exactly the
 * keys it sent. A schema-valid but incomplete receipt is still a contract
 * violation: the outbox would be retired while `status.publish.products`
 * silently under-reports the mapping the deploy check reads.
 */
function assertReceiptCoversPayload(payload: IngestPayloadV2, receipt: IngestReceipt): void {
  const sent = new Set(payload.items.map((item) => item.productKey))
  const returned = new Set(receipt.products.map((product) => product.productKey))
  const missing = [...sent].filter((key) => !returned.has(key))
  const extra = [...returned].filter((key) => !sent.has(key))
  if (missing.length === 0 && extra.length === 0) return
  const detail = [
    missing.length > 0 ? `missing ${missing.length} key(s), e.g. '${missing[0]}'` : '',
    extra.length > 0 ? `unexpected ${extra.length} key(s), e.g. '${extra[0]}'` : '',
  ]
    .filter((part) => part.length > 0)
    .join('; ')
  throw new Error(`ingest receipt does not map the payload's productKeys — ${detail}`)
}

/** A backend-bug guard, not a shape check: v2 requires skipped to be 0. */
function skippedGuard(raw: unknown): string | null {
  if (typeof raw !== 'object' || raw === null) return null
  const skipped = (raw as { skipped?: unknown }).skipped
  return typeof skipped === 'number' && skipped !== 0
    ? `ingest receipt reported skipped=${skipped} — v2 requires 0 (backend bug); no IDs are trusted`
    : null
}

function parseIngestReceipt(raw: unknown, chunkLabel: string): IngestReceipt {
  const skipped = skippedGuard(raw)
  if (skipped) throw new Error(skipped)
  const parsed = safeParse(ingestReceiptSchema, raw)
  if (!parsed.success) {
    throw new Error(`${chunkLabel} returned an invalid ingest receipt: ${issueText(parsed.issues)}`)
  }
  return parsed.output
}

function postChunk(
  chunk: IngestPayloadV2,
  chunkLabel: string,
  options: PublishOptions
): Effect.Effect<IngestReceipt, PublishFailure> {
  const fetchFn = options.fetch ?? fetch
  // The shared publish ladder (audit T1): 3 extra attempts on a 5s base.
  const { retries, backoffMs } = publishRetryDefaults(options)
  const timeoutMs = options.timeoutMs ?? DEFAULT_PUBLISH_TIMEOUT_MS
  const sleep = options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)))
  const log = options.log ?? (() => {})

  return Effect.suspend(() => {
    // Belt-and-braces: the producer validated the whole run payload before
    // this call, and each chunk is a subset — but the wire boundary never
    // trusts an unvalidated body, and a chunk is exactly what goes out.
    const validated = validateIngestV2(chunk)
    if (!validated.success) {
      return Effect.fail(
        new PublishContractError({
          message: `${chunkLabel} failed ingest v2 validation before POST: ${issueText(
            validated.issues
          )}`,
        })
      )
    }
    return resolveConfig(options).pipe(
      Effect.flatMap(({ url, secret }) =>
        withRetries(
          Effect.tryPromise({
            // The signal is built inside the attempt body so each retry gets a
            // fresh timeout window; an abort lands in `catch` as a retryable
            // PublishError, never a defect.
            try: () =>
              fetchFn(url, {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  Authorization: `Bearer ${secret}`,
                },
                body: JSON.stringify(validated.output),
                signal: AbortSignal.timeout(timeoutMs),
              }),
            catch: (cause: unknown) =>
              new PublishError({ message: `${chunkLabel} POST failed: ${String(cause)}` }),
          }).pipe(
            Effect.flatMap((response): Effect.Effect<IngestReceipt, PublishFailure> => {
              if (!response.ok) {
                return errorDetail(response).pipe(
                  Effect.flatMap((detail): Effect.Effect<IngestReceipt, PublishFailure> => {
                    if (response.status === 401 || response.status === 403) {
                      return Effect.fail(
                        new PublishRejected({
                          status: response.status,
                          message: `${chunkLabel} rejected credentials (HTTP ${response.status})${detail}`,
                        })
                      )
                    }
                    return Effect.fail(
                      new PublishHttpStatus({
                        status: response.status,
                        message: `${chunkLabel} returned HTTP ${response.status}${detail}`,
                      })
                    )
                  })
                )
              }
              return Effect.tryPromise({
                try: async () => {
                  let raw: unknown
                  try {
                    raw = await response.json()
                  } catch (cause: unknown) {
                    throw new PublishError({
                      message: `${chunkLabel} response was not JSON: ${String(cause)}`,
                    })
                  }
                  try {
                    return parseIngestReceipt(raw, chunkLabel)
                  } catch (cause: unknown) {
                    // A malformed receipt is never partially trusted; it is
                    // retryable (a truncated 200 can be transient) and fails
                    // the run after the bounded retries.
                    throw new PublishError({ message: String(cause) })
                  }
                },
                catch: (cause: unknown) =>
                  cause instanceof PublishError
                    ? cause
                    : new PublishError({
                        message: `${chunkLabel} receipt failed: ${String(cause)}`,
                      }),
              })
            })
          ),
          {
            retries,
            backoffMs,
            sleep,
            log,
            context: 'publish',
            // 401/403 are PublishRejected; every other permanent 4xx (400 bad
            // payload, 404 wrong URL, 410, …) can never succeed on retry and
            // fails fast too. 429 (backoff signal), 408 and 425 stay retryable.
            // A contract violation is local and fatal, never retried.
            isFatal: (error) =>
              error instanceof PublishRejected ||
              error instanceof PublishContractError ||
              (error instanceof PublishHttpStatus && isPermanentClientStatus(error.status)),
          }
        )
      )
    )
  })
}

function postPayload(
  payload: IngestPayloadV2,
  options: PublishOptions
): Effect.Effect<{ receipt: IngestReceipt; chunks: number }, PublishFailure> {
  return resolveConfig(options).pipe(
    Effect.flatMap(({ url, secret }) =>
      Effect.suspend(() => {
        const chunks = chunkIngestPayload(payload)
        const logger = options.log ?? (() => {})
        logger(
          `[publish] ${payload.items.length} item(s) across ${chunks.length} chunk(s) ` +
            `(max ${INGEST_CHUNK_SIZE}/POST)`
        )
        return Effect.forEach(
          chunks,
          (chunk, index) => {
            const label = `[publish] chunk ${index + 1}/${chunks.length} (${chunk.items.length} item(s))`
            const chunkOptions: PublishOptions = {
              ...options,
              // Resolved once at the run level: every chunk uses the same
              // endpoint and secret.
              ingestUrl: url,
              ingestSecret: secret,
            }
            return postChunk(chunk, label, chunkOptions)
          },
          { concurrency: 1 }
        ).pipe(
          // The merge throws on a backend inconsistency (same productKey, two
          // ids, a version regression). Keep that in the typed channel — a
          // throw inside Effect.map would become a defect and bypass the run's
          // failure reporting. Coverage is checked after the merge for the
          // same reason (§5).
          Effect.flatMap((receipts) =>
            Effect.try({
              try: () => mergeIngestReceipts(receipts, payload.scrapedAt),
              catch: (cause) =>
                new PublishError({
                  message: `merging ingest receipts failed: ${String(cause)}`,
                }),
            }).pipe(
              Effect.flatMap((receipt) =>
                Effect.try({
                  try: () => assertReceiptCoversPayload(payload, receipt),
                  catch: (cause) => new PublishError({ message: String(cause) }),
                }).pipe(Effect.map(() => ({ receipt, chunks: chunks.length })))
              )
            )
          )
        )
      })
    )
  )
}

export function publishPayload(
  payload: IngestPayloadV2,
  options: PublishOptions
): Effect.Effect<PublishResult, PublishFailure> {
  return Effect.suspend(() => {
    if (!options.dryRun) {
      return postPayload(payload, options).pipe(
        Effect.map(
          ({ receipt, chunks }) =>
            ({ mode: 'published', response: receipt, chunks }) as PublishResult
        )
      )
    }
    // Dry-run writes the FULL run payload as one rehearsal file: chunking is a
    // wire concern of the live path, not a change to the operator's artifact.
    const file = path.join(
      options.stateDir,
      `payload-${payload.scrapedAt.replace(/[:.]/g, '-')}.json`
    )
    return Effect.tryPromise({
      try: async () => {
        await mkdir(options.stateDir, { recursive: true })
        await writeFile(file, JSON.stringify(payload, null, 2) + '\n', 'utf8')
      },
      catch: (cause: unknown) =>
        new PublishError({ message: `Dry-run payload write failed: ${String(cause)}` }),
    }).pipe(Effect.map(() => ({ mode: 'dry-run', payloadFile: file, chunks: 0 }) as PublishResult))
  })
}
