// Brochure image upload (issue #293 design-arch §2.3): PUT each current-run
// NEW brochure page to the Worker's internal endpoint. The scraper holds no
// R2 credentials — the PUT rides the same bearer channel as the ingest POST
// (RUMAQ_INGEST_URL / RUMAQ_INGEST_SECRET), reusing publish/client.ts's
// error vocabulary and retry engine. The PUT is idempotent, so at-least-once
// runs are safe; a 404 is fatal by design (a wrong URL is a config error —
// the Worker must deploy before the scraper, else the nightly goes red on
// purpose).

import { createHash } from 'node:crypto'

import { Effect } from 'effect'

// The upload cap's one definition (util/pdf.ts) mirrors RumaQ's
// BROCHURE_MAX_BYTES (backend/src/lib/brochures.ts) — the renderer's
// re-encode threshold derives from it, and the upload boundary below
// enforces it so no PUT can 413 on size from this side of the Worker.
import { BROCHURE_UPLOAD_MAX_BYTES } from '../util/pdf.js'
import { isPermanentClientStatus, publishRetryDefaults, withRetries } from '../util/retry.js'
import {
  PublishConfigError,
  PublishError,
  PublishHttpStatus,
  PublishRejected,
  PublishUploadOversize,
  type FetchLike,
  type PublishFailure,
} from './client.js'

export type { PublishFailure }

export interface BrochureUploadTarget {
  storeSlug: string
  /** Compact scrape date (YYYYMMDD) — also the sweep's age segment. */
  date: string
  filename: string
  contentType: string
}

export interface BrochureUploadOptions {
  ingestUrl?: string
  ingestSecret?: string
  dryRun: boolean
  fetch?: FetchLike
  retries?: number
  backoffMs?: number
  /** Per-attempt PUT timeout; a stalled endpoint becomes a retryable PublishError. */
  timeoutMs?: number
  sleep?: (ms: number) => Promise<void>
  log?: (message: string) => void
}

/** Default per-attempt PUT timeout (matches the ingest POST's). */
export const DEFAULT_BROCHURE_TIMEOUT_MS = 60_000

/** …/api/internal/ingest/prices → <origin>/api/internal/brochures */
export function deriveBrochuresBase(ingestUrl: string): string {
  const marker = '/api/internal/ingest/'
  const idx = ingestUrl.indexOf(marker)
  const origin = idx >= 0 ? ingestUrl.slice(0, idx) : ingestUrl.replace(/\/+$/, '')
  return `${origin}/api/internal/brochures`
}

/** The stored, relative same-origin URL observations point at. */
export function brochureObjectUrl(target: BrochureUploadTarget): string {
  return `/api/brochures/${target.storeSlug}/${target.date}/${target.filename}`
}

/**
 * The object name of one catalogue item's cropped card screenshot (issue
 * #29). Keyed on the page URL plus the item's OWN identity — the capture key
 * the plugin read off the card (Alfamart's `/p/{slug}-{id}`, Hari-Hari's
 * status id) — so the SAME item on a re-run/replay resolves to the SAME
 * object (the PUT is idempotent by construction, and a replay never
 * re-uploads) while two distinct products are never conflated. The product
 * name is deliberately NOT the identity (thermos A1, PR #30): names repeat on
 * a page, so a name-keyed object let one product's crop overwrite another's
 * and both observations pointed at the survivor. `identity` may be the
 * `name:<raw name>` fallback for a capture that carried no readable key —
 * namespaced so it can never collide with a real key. The generated charset
 * (`item-` + 16 lowercase hex + `.jpg`) is inside the backend's filename
 * pattern (`[A-Za-z0-9._()-]{1,200}`), so the key always parses.
 */
export function itemEvidenceFilename(pageUrl: string, identity: string): string {
  const digest = createHash('sha1').update(`${pageUrl}\n${identity}`).digest('hex')
  return `item-${digest.slice(0, 16)}.jpg`
}

/**
 * The identity an item's crop is keyed on (thermos A1, PR #30): the capture
 * key when the plugin read one, else the raw product name under a `name:`
 * namespace. Exported so the fallback is defined once, where the key is.
 */
export function itemEvidenceIdentity(evidenceKey: string | null, productName: string): string {
  return evidenceKey !== null && evidenceKey.length > 0 ? evidenceKey : `name:${productName}`
}

/**
 * Upload one brochure image. Dry-run skips the PUT entirely (mirroring the
 * ingest POST skip) but still WARNs when the bytes would be refused at the
 * cap below — a rehearsal must observe the coming failure class, not show
 * green on a run a real run would fail. Failures reuse the publish client's
 * typed errors: bytes past BROCHURE_UPLOAD_MAX_BYTES are refused before any
 * HTTP request (PublishUploadOversize — issue #8 defense in depth); 401/403
 * are PublishRejected; every permanent 4xx (400 bad key, 404 wrong URL, 413
 * oversize, 415 type) is fatal; 5xx and transport errors retry.
 */
export function uploadBrochure(
  bytes: Uint8Array,
  target: BrochureUploadTarget,
  options: BrochureUploadOptions
): Effect.Effect<void, PublishFailure> {
  return Effect.suspend(() => {
    const log = options.log ?? (() => {})
    if (options.dryRun) {
      // Rehearsal observability (thermos A2, PR #9): the PUT stays skipped —
      // zero HTTP, same as the ingest POST skip — but an oversize page must
      // not pass silently: the cap refusal below is what a real run does,
      // and rehearsal is where an operator should first see it coming.
      if (bytes.byteLength > BROCHURE_UPLOAD_MAX_BYTES) {
        log(
          `[brochure-upload] WARN: ${target.filename} is ${bytes.byteLength} bytes — past the ` +
            `${BROCHURE_UPLOAD_MAX_BYTES}-byte ingest cap; a real run refuses this upload ` +
            `(PublishUploadOversize) before any HTTP request. The deployed artifact likely ` +
            `predates the renderer's re-encode (stale or wrong-repo deploy; see issue #8)`
        )
      }
      return Effect.void
    }
    const fetchFn = options.fetch ?? fetch
    // The shared publish ladder (audit T1): 3 extra attempts on a 5s base.
    const { retries, backoffMs } = publishRetryDefaults(options)
    const timeoutMs = options.timeoutMs ?? DEFAULT_BROCHURE_TIMEOUT_MS

    return resolveConfig(target, options).pipe(
      // Upload-boundary cap (RumaQ-pipeline issue #8, defense in depth): the
      // renderer refuses to return an oversize page, but the bytes re-read from
      // disk here are the LAST look before the Worker — the one boundary that
      // must never exceed the ingest cap, whatever produced them (a stale or
      // wrong-repo artifact predating the re-encode shipped exactly this 413 on
      // 2026-11-03). Refused typed with zero HTTP traffic: no doomed PUT, no
      // remote 413 to misread as a backend change.
      Effect.filterOrFail(
        () => bytes.byteLength <= BROCHURE_UPLOAD_MAX_BYTES,
        () =>
          new PublishUploadOversize({
            message:
              `Brochure page ${target.filename} is ${bytes.byteLength} bytes — past the ` +
              `${BROCHURE_UPLOAD_MAX_BYTES}-byte ingest cap; upload refused before any HTTP ` +
              `request. The renderer's re-encode should have bounded this page — the deployed ` +
              `artifact likely predates it (stale or wrong-repo deploy; see issue #8)`,
          })
      ),
      Effect.flatMap(({ endpoint, secret }) =>
        withRetries(
          Effect.tryPromise({
            // Fresh AbortSignal per attempt (client.ts precedent): each retry
            // gets its own timeout window; an abort is retryable, never a defect.
            try: () =>
              fetchFn(endpoint, {
                method: 'PUT',
                headers: {
                  'Content-Type': target.contentType,
                  Authorization: `Bearer ${secret}`,
                },
                body: bytes as unknown as BodyInit,
                signal: AbortSignal.timeout(timeoutMs),
              }),
            catch: (cause: unknown) =>
              new PublishError({ message: `Brochure upload failed: ${String(cause)}` }),
          }).pipe(
            Effect.flatMap(
              (
                response
              ): Effect.Effect<void, PublishRejected | PublishHttpStatus | PublishError> => {
                if (response.status === 401 || response.status === 403) {
                  return Effect.fail(
                    new PublishRejected({
                      status: response.status,
                      message: `Brochure endpoint rejected credentials (HTTP ${response.status})`,
                    })
                  )
                }
                if (!response.ok) {
                  return Effect.fail(
                    new PublishHttpStatus({
                      status: response.status,
                      message: `Brochure upload returned HTTP ${response.status}`,
                    })
                  )
                }
                return Effect.void
              }
            )
          ),
          {
            retries,
            backoffMs,
            sleep: options.sleep,
            log,
            context: 'brochure-upload',
            // Same fatal set as the ingest POST: credentials and permanent
            // 4xx (including 404 — deploy order) can never succeed on retry.
            isFatal: (error) =>
              error instanceof PublishRejected ||
              (error instanceof PublishHttpStatus && isPermanentClientStatus(error.status)),
          }
        )
      ),
      Effect.asVoid
    )
  })
}

function resolveConfig(
  target: BrochureUploadTarget,
  options: BrochureUploadOptions
): Effect.Effect<{ endpoint: string; secret: string }, PublishConfigError> {
  return Effect.suspend(() => {
    const url = options.ingestUrl ?? process.env.RUMAQ_INGEST_URL
    const secret = options.ingestSecret ?? process.env.RUMAQ_INGEST_SECRET
    if (!url)
      return Effect.fail(
        new PublishConfigError({ message: 'RUMAQ_INGEST_URL not set — cannot upload brochure' })
      )
    if (!secret)
      return Effect.fail(
        new PublishConfigError({ message: 'RUMAQ_INGEST_SECRET not set — cannot upload brochure' })
      )
    const endpoint = `${deriveBrochuresBase(url)}/${target.storeSlug}/${target.date}/${encodeURIComponent(target.filename)}`
    return Effect.succeed({ endpoint, secret })
  })
}
