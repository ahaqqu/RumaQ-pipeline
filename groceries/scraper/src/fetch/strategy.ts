// Fetch strategy ladder (docs/plan/haqita-integration.md §2):
//   Tier 1 — plain fetch with realistic Chrome headers + cookie jar (this file)
//   Tier 2 — headless Chromium via Playwright (browser.ts, for Lotte/Incapsula)
//   Tier 3 — per-store proxy via env (plumbed through the `proxy` option)
//
// `createStoreFetcher` at the bottom of this file is the ladder's dispatch:
// plain stores get the Tier-1 fetcher, browser stores get Tier-2 HTML with
// Tier-1 image downloads (the brochure CDN is not challenge-protected).
//
// Port of haqita base_scraper.py DEFAULT_HEADERS + _request_with_retries,
// plus haqita's per-store HEADERS overrides (config headerOverrides).
// All failures are typed tagged errors; transport and HTTP-status failures
// are retried by the shared engine, content-type and tier errors are fatal.

import { Effect } from 'effect'

import type { StoreConfig } from '../config.js'
import { storeProxyUrl } from '../config.js'
import { isPermanentClientStatus, isTimeoutCause, withRetries } from '../util/retry.js'
import {
  createBrowserFetcher,
  type BrowserLauncher,
  type RenderedCards,
  type RenderedFetchOptions,
} from './browser.js'
import type { CardCaptureOptions } from './card-capture.js'
import {
  AntiBotChallenge,
  DocumentTooLarge,
  type FetchError,
  FetchHttpStatus,
  FetchTransport,
  NonImageContent,
  NotPdfContent,
} from './errors.js'
import { sniffChallengeVerdict } from './challenge.js'

export const DEFAULT_HEADERS: Record<string, string> = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7',
}

export type FetchLike = (url: string, init?: RequestInit & { proxy?: string }) => Promise<Response>

/** A downloaded binary plus the content type the server declared for it. */
export interface DownloadedImage {
  bytes: Uint8Array
  contentType: string | null
}

export interface StoreFetcher {
  fetchHtml(url: string): Effect.Effect<string, FetchError>
  /**
   * Rendered-DOM fetch with an optional waitForSelector anchor (issue #322,
   * design-arch §2.2 — Alfamart). The plain tier aliases it to fetchHtml:
   * nothing to wait for on Tier 1. The browser tier waits for the anchor
   * inside the navigation's retry engine; `waitForSelectorOptional` (issue
   * #360) downgrades an anchor timeout to a logged note — the DOM is read
   * as-is (teaser campaigns never render the anchor).
   */
  fetchRendered(url: string, opts?: RenderedFetchOptions): Effect.Effect<string, FetchError>
  /**
   * Rendered fetch PLUS per-card crops from the same live page (issue #29).
   * Browser tier only: the plain tier cannot screenshot, so it omits the
   * capability entirely — the pipeline then hands plugins no `captureCards`,
   * and catalogue stores without a browser keep today's page-URL evidence.
   */
  fetchRenderedCards?(
    url: string,
    opts?: RenderedFetchOptions & { capture: CardCaptureOptions }
  ): Effect.Effect<RenderedCards, FetchError>
  /**
   * Next.js Server Action POST (issue #25 — order.lottemart.co.id): POSTs
   * `body` (the wire-ready string, already the JSON array envelope) with the
   * `Next-Action: <actionId>` header, Content-Type text/plain;charset=UTF-8
   * and Accept: text/x-component. Rides the SAME machinery as fetchHtml: the
   * retry ladder, per-attempt timeout + budget signal, cookie jar (the
   * preceding GET warms the incap cookies this POST reuses), init.proxy, and
   * the sniffChallengeVerdict gate on the 200 body. Non-2xx fails typed
   * FetchHttpStatus (permanent 4xx are fatal — a rotated action id 404s and
   * fails fast, util/retry.ts); a challenge body over HTTP 200 fails typed
   * AntiBotChallenge — access, never structure. Everything decrypt/parse
   * beyond the flight text is the PLUGIN's job (its churn accounting).
   *
   * Optional, like `fetchRenderedCards`: only the plain tier implements it.
   * The browser tier OMITS it — the browser-cleared-cookies + page.request.post
   * escape hatch is deliberately unbuilt (issue #25 PR note: the fallback if
   * Imperva hard-gates plain POSTs even under the proxy).
   */
  fetchAction?(
    url: string,
    opts: { actionId: string; body: string }
  ): Effect.Effect<string, FetchError>
  fetchBytes(url: string): Effect.Effect<DownloadedImage, FetchError>
  /**
   * Raw-byte fetch with NO NonImageContent gate (issue #322, design-arch
   * §1.2): a document fetch (Indomaret's brochure PDFs) is honest about
   * being non-image — the gate exists to protect the OCR download path, not
   * the document path. Same request/retry/cookie-jar machinery as above.
   */
  fetchDocument(url: string): Effect.Effect<DownloadedImage, FetchError>
  /** Releases tier resources (closes the browser session); never throws. */
  close(): Promise<void>
}

interface CookieJar {
  /** host → (cookie name → value) */
  jars: Map<string, Map<string, string>>
}

function jarCookieHeader(jar: CookieJar, url: string): string | undefined {
  try {
    const host = new URL(url).hostname
    const cookies = jar.jars.get(host)
    if (!cookies || cookies.size === 0) return undefined
    return [...cookies.entries()].map(([name, value]) => `${name}=${value}`).join('; ')
  } catch {
    return undefined
  }
}

function storeCookies(jar: CookieJar, url: string, response: Response): void {
  const setCookies =
    typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : []
  if (setCookies.length === 0) return
  try {
    const host = new URL(url).hostname
    let cookies = jar.jars.get(host)
    if (!cookies) {
      cookies = new Map()
      jar.jars.set(host, cookies)
    }
    for (const raw of setCookies) {
      const [pair] = raw.split(';')
      const eq = pair.indexOf('=')
      if (eq <= 0) continue
      cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim())
    }
  } catch {
    // Malformed URL — nothing to persist.
  }
}

function isImageContentType(contentType: string): boolean {
  const mimeType = contentType.split(';')[0]!.trim().toLowerCase()
  return mimeType.startsWith('image/') || mimeType === 'application/octet-stream'
}

/** The PDF format's own marker — the check pdftoppm's input implies. */
function isPdfBytes(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 4 &&
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46
  )
}

/** First bytes as hex for the failure message — names what was received. */
function leadingBytesHex(bytes: Uint8Array, count = 8): string {
  return [...bytes.slice(0, count)].map((byte) => byte.toString(16).padStart(2, '0')).join(' ')
}

/**
 * The armed no-progress timer for one document attempt (issue #218). Armed
 * BEFORE the fetch — the headers count as the first progress — and re-armed on
 * every received chunk, so a slow-but-moving body never trips it while a
 * frozen peer fails within the window instead of at the total cap. Disposed on
 * every exit path so no timer outlives the attempt.
 */
interface StallTimer {
  readonly signal: AbortSignal
  touch(): void
  dispose(): void
}

function armStallTimer(stallMs: number): StallTimer {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const arm = () => {
    if (timer !== undefined) clearTimeout(timer)
    timer = setTimeout(
      () => controller.abort(new DOMException(`no progress for ${stallMs}ms`, 'TimeoutError')),
      stallMs
    )
  }
  arm()
  return {
    signal: controller.signal,
    touch: arm,
    dispose: () => {
      if (timer !== undefined) clearTimeout(timer)
    },
  }
}

/**
 * Read a document body with progress accounting (issue #218). Replaces the
 * bare `arrayBuffer()` the tier used before: the per-attempt signal governs
 * the body read too (issue #190's finding — the production 30 s bound killed a
 * healthy 10 MiB PDF mid-read), so the read is bounded by its OWN budget
 * instead — the stall timer re-armed per chunk, the attempt's total cap, and
 * the byte cap that fails typed rather than buffering unbounded. The reader is
 * cancelled on every exit so a failed attempt tells the peer to stop sending
 * instead of draining it in the background.
 */
async function readDocumentBody(
  url: string,
  response: Response,
  stall: StallTimer,
  budget: DocumentBodyBudget
): Promise<Uint8Array> {
  const reader = response.body?.getReader()
  if (!reader) throw new Error('response carries no body stream')
  const chunks: Uint8Array[] = []
  let received = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      stall.touch()
      if (done) break
      received += value.byteLength
      if (received > budget.maxBytes) {
        throw new DocumentTooLarge({
          url,
          bytes: received,
          maxBytes: budget.maxBytes,
          message:
            `Document download for ${url} exceeded the ${budget.maxBytes}-byte cap ` +
            `(read ${received} bytes)`,
        })
      }
      chunks.push(value)
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
  const bytes = new Uint8Array(received)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}

/**
 * The failure vocabulary for a document attempt (issue #218), using the
 * #190/#200 body-read classification: a timeout/abort cause — the total cap
 * exhausted, the stall window tripped, or the store's own deadline signal
 * firing — is the transport class ("timed out", retryable), while a cut
 * without an abort (socket hang up, server closed mid-body) keeps the
 * pre-existing "Body read failed" wording, equally retryable. The typed
 * non-transports (HTTP status, DocumentTooLarge) pass through unchanged so
 * the ladder's isFatal sees them as themselves.
 */
function documentFailure(
  url: string,
  cause: unknown,
  budget: DocumentBodyBudget
): FetchTransport | FetchHttpStatus | DocumentTooLarge {
  if (cause instanceof FetchHttpStatus || cause instanceof DocumentTooLarge) return cause
  const detail = cause instanceof Error ? cause.message : String(cause)
  if (isTimeoutCause(cause)) {
    // Both bounds are named neutrally — WHICH one fired is the cause detail's
    // job (the stall timer aborts with "no progress for Nms", the total cap
    // with the runtime's timeout reason), so the ops line never claims a
    // stall that did not happen.
    return new FetchTransport({
      url,
      cause,
      message:
        `Document body read timed out for ${url} — stall window ${budget.stallMs}ms, ` +
        `attempt budget ${budget.totalMs}ms: ${detail}`,
    })
  }
  return new FetchTransport({ url, cause, message: `Body read failed for ${url}: ${detail}` })
}

export interface CreateFetcherOptions {
  fetch?: FetchLike
  retries?: number
  backoffMs?: number
  /** Per-attempt request timeout; a stalled peer becomes a retryable FetchTransport. */
  timeoutMs?: number
  /**
   * The document body budget (issue #218): stall window, whole-attempt cap
   * and byte cap for fetchDocument. Partial on purpose — unspecified bounds
   * fall to the measured DEFAULT_DOCUMENT_* constants. Injectable so tests
   * shrink the windows; production never overrides them.
   */
  documentBudget?: Partial<DocumentBodyBudget>
  sleep?: (ms: number) => Promise<void>
  log?: (message: string) => void
  /**
   * Tier-3 override: a string rides it verbatim; `null` forces DIRECT egress
   * for this tier (issue #179: the dispatch keeps a proxyHtmlOnly store's
   * image tier off the residential proxy even though the store HAS a Tier-3
   * source); unset resolves the store's own Tier-3 source (storeProxyUrl).
   */
  proxyUrl?: string | null
  /**
   * Issue #54: the store's deadline signal. It is combined with the
   * per-attempt timeout, so a run budget that fires aborts an in-flight
   * request immediately instead of letting it wait out the full attempt
   * window. Unset = timeout only (the pre-#54 behaviour).
   */
  signal?: AbortSignal
}

/** Default per-attempt timeout for page/image fetches (C5: no hung daily job). */
export const DEFAULT_FETCH_TIMEOUT_MS = 30_000

/**
 * The document (brochure PDF) body budget (issue #218), sized from measured
 * evidence rather than guessed. Measured 2026-11-23, one full GET per orig.pdf
 * on the live host: the fleet's seven grosir editions run 7.76–13.19 MiB and
 * complete in 1.1–3.4 s from this box (2.5–8 MiB/s; the host ignores Range and
 * sends no Content-Length, so only a full read learns a size). The nightly's
 * own evidence bounds the VPS from below: the 2026-11-22 fetch leg fetched the
 * hub, downloaded the 9.2 MiB SBS edition, parsed it AND started the next
 * 10.1 MiB edition inside its 57.7 s, so the box sustains ≥170 KiB/s against
 * this host. 120 s covers the largest observed PDF at ≥113 KiB/s — above that
 * demonstrated floor with margin, while staying an order under the stall
 * evidence (a body that drips slower than ~113 KiB/s for its whole length is
 * indistinguishable from a wedged peer and SHOULD be retried fresh). The
 * per-attempt timeout above does not serve this path: `AbortSignal.timeout`
 * governs the body read too (issue #190's finding), so a 30 s all-in bound
 * kills a healthy multi-MiB download mid-read — exactly the production
 * failure. A stall window bounds a frozen peer, a total bound caps a slow
 * drip, a byte cap bounds memory; the whole attempt rides the existing
 * bounded retry ladder.
 */

/**
 * Whole-attempt wall-clock cap for one document download (headers + body).
 * The per-attempt DEFAULT_FETCH_TIMEOUT_MS is deliberately not applied here:
 * it would fire mid-body (see the sizing note above) and reintroduce #218.
 */
export const DEFAULT_DOCUMENT_TIMEOUT_MS = 120_000

/**
 * No-progress window for a document body read: headers and every received
 * chunk count as progress and re-arm it, so a slow-but-moving body survives
 * while a frozen one fails within this window instead of at the total cap.
 */
export const DEFAULT_DOCUMENT_STALL_MS = 30_000

/**
 * Hard byte cap on one document download — a memory guard, not a bandwidth
 * budget (the bytes buffer in memory before the renderer sees them), and a
 * DOWNLOAD-INPUT bound: it caps the one fetch, never the render. Kept
 * deliberately separate from util/pdf.ts PDF_MAX_OUTPUT_BYTES (the
 * render-OUTPUT budget, sized from per-page PNG math) — conceptually
 * distinct budgets that happen to share the 512 MiB value; that constant
 * carries the reverse reference. The value is a round headroom pick, not
 * derived arithmetic: the largest observed brochure is 13.19 MiB (~38×
 * margin), and maxPages 40 of that edition is the output budget's concern.
 * A crafted huge body fails typed (DocumentTooLarge, fatal — a bigger body
 * never shrinks on retry) instead of exhausting the box.
 */
export const DOCUMENT_MAX_BYTES = 512 * 1024 * 1024

/** The three bounds one document download is read under (see notes above). */
export interface DocumentBodyBudget {
  /** Max ms without any progress (headers count); re-armed per chunk. */
  stallMs: number
  /** Whole-attempt wall-clock cap, headers + body. */
  totalMs: number
  /** Hard byte cap; beyond it the download fails typed, never buffers. */
  maxBytes: number
}

export function createFetcher(
  store: StoreConfig,
  options: CreateFetcherOptions = {}
): StoreFetcher {
  const fetchFn = options.fetch ?? fetch
  const retries = options.retries ?? 3
  const backoffMs = options.backoffMs ?? 2000
  const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS
  const documentBudget: DocumentBodyBudget = {
    stallMs: options.documentBudget?.stallMs ?? DEFAULT_DOCUMENT_STALL_MS,
    totalMs: options.documentBudget?.totalMs ?? DEFAULT_DOCUMENT_TIMEOUT_MS,
    maxBytes: options.documentBudget?.maxBytes ?? DOCUMENT_MAX_BYTES,
  }
  const sleep = options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)))
  const log = options.log ?? (() => {})
  // `null` is the explicit-direct sentinel (issue #179): the caller decided
  // this tier stays off the proxy, so no store-level resolution applies.
  const proxyUrl =
    options.proxyUrl === null ? undefined : (options.proxyUrl ?? storeProxyUrl(store))
  const signal = options.signal
  const jar: CookieJar = { jars: new Map() }
  /**
   * The one wire shape every tier-1 capability composes: realistic Chrome
   * headers + store overrides, the warmed cookie jar, redirect-following and
   * the tier's proxy. `post` adds method/body plus the extra headers AFTER
   * the store overrides — the per-request Accept stays the `accept` argument
   * (fetchAction passes text/x-component), and a store headerOverride can
   * never shadow the action's own headers. Signal composition is the CALLER's
   * (request() bounds the attempt with DEFAULT_FETCH_TIMEOUT_MS; the document
   * attempt composes its own body budget, issue #218).
   */
  const buildInit = (
    url: string,
    accept: string,
    post?: { body: string; extraHeaders: Record<string, string> }
  ): RequestInit & { proxy?: string } => {
    const headers: Record<string, string> = {
      ...DEFAULT_HEADERS,
      ...store.headerOverrides,
      Accept: accept,
      ...(post?.extraHeaders ?? {}),
    }
    const cookie = jarCookieHeader(jar, url)
    if (cookie) headers.Cookie = cookie
    const init: RequestInit & { proxy?: string } = {
      headers,
      redirect: 'follow',
      ...(post ? { method: 'POST', body: post.body } : {}),
    }
    if (proxyUrl) init.proxy = proxyUrl
    return init
  }

  const request = (
    url: string,
    accept: string,
    post?: { body: string; extraHeaders: Record<string, string> }
  ): Effect.Effect<Response, FetchTransport | FetchHttpStatus> => {
    const init = buildInit(url, accept, post)
    return Effect.tryPromise({
      // The signal is created inside the attempt body so every retry gets a
      // fresh timeout window — an already-aborted shared signal would fail
      // every later attempt instantly. An abort lands in `catch`, i.e. a
      // retryable FetchTransport, never a defect.
      try: () =>
        fetchFn(url, {
          ...init,
          // The deadline signal aborts the attempt when the store's budget
          // fires; the timeout still bounds a peer that stalls without one.
          signal: signal
            ? AbortSignal.any([AbortSignal.timeout(timeoutMs), signal])
            : AbortSignal.timeout(timeoutMs),
        }),
      catch: (cause) =>
        new FetchTransport({ url, cause, message: `Fetch failed for ${url}: ${String(cause)}` }),
    }).pipe(
      Effect.flatMap((response) =>
        response.ok
          ? Effect.succeed(response)
          : Effect.fail(
              new FetchHttpStatus({
                url,
                status: response.status,
                statusText: response.statusText,
                message: `HTTP ${response.status} ${response.statusText} for ${url}`,
              })
            )
      ),
      (effect) =>
        withRetries(effect, {
          retries,
          backoffMs,
          sleep,
          log,
          context: `fetch ${url}`,
          // Permanent client errors never succeed on retry; transient ones
          // (429 backoff signal, 408 request timeout, 425 too early) stay
          // retryable. Transport errors stay retryable.
          isFatal: (error) =>
            error instanceof FetchHttpStatus && isPermanentClientStatus(error.status),
        }),
      Effect.tap((response) => Effect.sync(() => storeCookies(jar, url, response)))
    )
  }

  /**
   * The document attempt (issue #218): one bounded whole-attempt unit —
   * fetch, status gate, progress-aware body read — riding the SAME retry
   * ladder the other capabilities use. Before #218 the ladder wrapped only
   * fetch+status, so a body cut at the 30 s all-in bound failed the store
   * with zero retries; now the abort-classified body-read failure is
   * retryable and each attempt composes a FRESH total-cap signal and stall
   * timer. The store-deadline signal, by contrast, is the SHARED run signal:
   * once it has fired, AbortSignal.any aborts every later attempt instantly
   * (only the backoff sleeps elapse between them) — pre-existing request()
   * semantics, deliberately unchanged. Permanent 4xx and the byte cap stay
   * fatal: a wrong status or an oversize body cannot change on retry.
   */
  const documentRequest = (url: string): Effect.Effect<DownloadedImage, FetchError> => {
    const attempt = Effect.tryPromise({
      try: async (): Promise<DownloadedImage> => {
        const stall = armStallTimer(documentBudget.stallMs)
        try {
          const response = await fetchFn(url, {
            ...buildInit(url, 'application/pdf,*/*'),
            signal: signal
              ? AbortSignal.any([AbortSignal.timeout(documentBudget.totalMs), stall.signal, signal])
              : AbortSignal.any([AbortSignal.timeout(documentBudget.totalMs), stall.signal]),
          })
          stall.touch() // the headers arrived: progress
          if (!response.ok) {
            throw new FetchHttpStatus({
              url,
              status: response.status,
              statusText: response.statusText,
              message: `HTTP ${response.status} ${response.statusText} for ${url}`,
            })
          }
          return {
            bytes: await readDocumentBody(url, response, stall, documentBudget),
            contentType: response.headers.get('content-type'),
          }
        } finally {
          stall.dispose()
        }
      },
      catch: (cause: unknown) => documentFailure(url, cause, documentBudget),
    })
    return withRetries(attempt, {
      retries,
      backoffMs,
      sleep,
      log,
      context: `fetch document ${url}`,
      isFatal: (error) =>
        (error instanceof FetchHttpStatus && isPermanentClientStatus(error.status)) ||
        error instanceof DocumentTooLarge,
    })
  }

  const fetchHtmlEffect = (url: string): Effect.Effect<string, FetchError> =>
    request(url, DEFAULT_HEADERS.Accept).pipe(
      Effect.flatMap((response) =>
        Effect.tryPromise({
          try: () => response.text(),
          catch: (cause: unknown) =>
            new FetchTransport({
              url,
              cause,
              message: `Body read failed for ${url}: ${String(cause)}`,
            }),
        })
      ),
      // Issue #417: a bot-challenge interstitial arrives as HTTP 200 and
      // parses as "valid" HTML the caller then empties — the Yogya hub's
      // Trend Micro TSP gate produced a misleading ScrapeStructureError
      // ("structure changed") for what is an access problem. Sniff the
      // canonical verdict table (challenge.ts, issue #15 B1) here so the
      // verdict is a typed AntiBotChallenge with the table's own copy —
      // one row per fingerprint, no per-site message building. Fatal by
      // construction: retrying the same challenged request only burns the
      // ladder, exactly like the NonImageContent gate above. Issue #13 adds
      // the F5 "Request Rejected" policy block (the edge's 2026-11-05
      // escalation): same 200-disguised access failure, same typed verdict.
      Effect.flatMap((html) => {
        const verdict = sniffChallengeVerdict(html, url)
        return verdict !== null
          ? Effect.fail(new AntiBotChallenge({ url, message: verdict.message }))
          : Effect.succeed(html)
      })
    )

  /**
   * The server-action POST (issue #25): fetchHtmlEffect minus the HTML Accept
   * plus the Next-Action/Content-Type headers — the same retry ladder, jar
   * tap, proxy and challenge sniff, so a challenged POST is the same typed
   * access failure a challenged GET is. The flight text it returns is NOT
   * validated here: decrypt/parse/shape are the plugin's page-level churn
   * domain (a garbage flight is churn data, never a fetch-layer verdict).
   */
  const fetchActionEffect = (
    url: string,
    opts: { actionId: string; body: string }
  ): Effect.Effect<string, FetchError> =>
    request(url, 'text/x-component', {
      body: opts.body,
      extraHeaders: {
        'Next-Action': opts.actionId,
        'Content-Type': 'text/plain;charset=UTF-8',
      },
    }).pipe(
      Effect.flatMap((response) =>
        Effect.tryPromise({
          try: () => response.text(),
          catch: (cause: unknown) =>
            new FetchTransport({
              url,
              cause,
              message: `Body read failed for ${url}: ${String(cause)}`,
            }),
        })
      ),
      Effect.flatMap((text) => {
        const verdict = sniffChallengeVerdict(text, url)
        return verdict !== null
          ? Effect.fail(new AntiBotChallenge({ url, message: verdict.message }))
          : Effect.succeed(text)
      })
    )

  return {
    fetchHtml: fetchHtmlEffect,
    // Issue #25: the plain tier carries the server-action POST (the browser
    // dispatch below deliberately omits it — the escape hatch is unbuilt).
    fetchAction: fetchActionEffect,
    // Tier 1 renders nothing — the wait capability is a browser-tier
    // concept, aliased away here (design-arch §2.2). The waitForSelector
    // option is deliberately ignored: a plain GET has nothing to wait for.
    fetchRendered: (url) => fetchHtmlEffect(url),
    fetchBytes(url: string): Effect.Effect<DownloadedImage, FetchError> {
      // Deliberately NOT the #218 document budget: brochure images are small
      // (KiB each) and have never shown a slow-body failure, so they keep the
      // plain attempt bound. The budget exists for the multi-MiB PDF path.
      return request(url, '*/*').pipe(
        Effect.flatMap(
          (response): Effect.Effect<DownloadedImage, NonImageContent | FetchTransport> => {
            // Scraped image hrefs are external input: a body served as HTML
            // (or anything clearly not an image) must never reach the OCR
            // bytes. An absent header or a generic octet-stream passes — CDNs
            // often omit it. Fatal by construction: wrong content never
            // succeeds on retry.
            const contentType = response.headers.get('content-type')
            if (contentType && !isImageContentType(contentType)) {
              return Effect.fail(
                new NonImageContent({
                  url,
                  contentType,
                  message: `Non-image content-type "${contentType}" for ${url}`,
                })
              )
            }
            return Effect.tryPromise({
              try: async () => ({
                bytes: new Uint8Array(await response.arrayBuffer()),
                contentType,
              }),
              catch: (cause: unknown) =>
                new FetchTransport({
                  url,
                  cause,
                  message: `Body read failed for ${url}: ${String(cause)}`,
                }),
            })
          }
        )
      )
    },
    fetchDocument(url: string): Effect.Effect<DownloadedImage, FetchError> {
      // application/pdf is just another content type here: no image gate —
      // fetchBytes' NonImageContent guard must not reject a document fetch.
      // The attempt rides the #218 document body budget (stall window, total
      // cap, byte cap) with the whole attempt inside the bounded retry
      // ladder; the magic-byte sanity below stays OUTSIDE it (design-arch
      // §1.2): a 200 HTML challenge page served for the PDF URL (Cloudflare
      // fronts indomaret.co.id) would otherwise surface as a misleading
      // poppler "Syntax Error". The leading %PDF marker is checked on the
      // bytes, not the declared header, so a real PDF with a wrong
      // content-type still renders; anything else fails typed, naming what
      // was actually received. Fatal by construction: wrong content never
      // succeeds on retry.
      return documentRequest(url).pipe(
        Effect.flatMap((downloaded) => {
          if (isPdfBytes(downloaded.bytes)) return Effect.succeed(downloaded)
          return Effect.fail(
            new NotPdfContent({
              url,
              contentType: downloaded.contentType,
              message:
                `Not a PDF: ${url} served ` +
                `${downloaded.contentType ?? 'no content-type'} ` +
                `(leading bytes: ${leadingBytesHex(downloaded.bytes)})`,
            })
          )
        })
      )
    },
    async close(): Promise<void> {
      // The plain tier holds no resources.
    },
  }
}

export interface CreateStoreFetcherOptions extends CreateFetcherOptions {
  /** Tier-2 launcher; defaults to real Playwright (lazy import inside). */
  launcher?: BrowserLauncher
  /**
   * The Tier-3 ESCALATION session's launcher (issue #179 follow-up): the
   * fresh-session transport a timed-out browser navigation may re-attempt
   * through. Defaults (inside createBrowserFetcher) to a real Playwright
   * launch on `storeEscalationProxyUrl(store)` — built only when the store
   * has a Tier-3 source. Injectable for tests, like `launcher`.
   */
  escalationLauncher?: BrowserLauncher
}

/**
 * The fetch ladder's dispatch (§2): a plain store gets Tier 1 for everything;
 * a browser store gets Tier-2 HTML (the challenge-protected listing page)
 * with Tier-1 image downloads — the brochure CDN is not protected. Callers
 * MUST `close()` the returned fetcher when the store's run ends so the
 * browser session never outlives the pipeline.
 */
export function createStoreFetcher(
  store: StoreConfig,
  options: CreateStoreFetcherOptions = {}
): StoreFetcher {
  if (store.strategy === 'browser') {
    const browser = createBrowserFetcher(store, {
      retries: options.retries,
      backoffMs: options.backoffMs,
      timeoutMs: options.timeoutMs,
      launcher: options.launcher,
      escalationLauncher: options.escalationLauncher,
      sleep: options.sleep,
      log: options.log,
      signal: options.signal,
    })
    // Image bytes ride the plain tier with the store's own cookie jar — and
    // by default that tier inherits the store's Tier-3 source (hari-hari's
    // X-facing media, #130). Issue #179's scope guard: a proxyHtmlOnly store
    // proxies ONLY the challenge-gated HTML surface (the browser tier above),
    // so its image/document tier is forced DIRECT — yogya's ~19 MB/run of
    // mno.yogyagroup.com catalogue JPGs must not ride the ~$8/GB residential
    // proxy (the CDN is not challenge-gated). The browser tier itself keeps
    // resolving the full store proxy (storeProxyUrl inside
    // createBrowserFetcher) — the ladder's shape is untouched.
    const plain = createFetcher(store, {
      ...options,
      proxyUrl: store.proxyHtmlOnly ? null : options.proxyUrl,
    })
    return {
      fetchHtml: (url) => browser.fetchHtml(url),
      fetchRendered: (url, opts) => browser.fetchRendered(url, opts),
      fetchRenderedCards: (url, opts) => browser.fetchRenderedCards(url, opts),
      fetchBytes: (url) => plain.fetchBytes(url),
      // Document fetches ride the plain tier too (no browser store calls it
      // today; the gate-free bytes path is a plain-tier capability).
      fetchDocument: (url) => plain.fetchDocument(url),
      close: async () => {
        await browser.close()
        await plain.close()
      },
    }
  }
  return createFetcher(store, options)
}
