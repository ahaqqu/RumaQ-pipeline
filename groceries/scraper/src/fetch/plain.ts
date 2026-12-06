// Tier 1 plain fetch transport + cookie jar + challenge sniffing + retry
// ladder (extracted from strategy.ts so plain-tier stores and v2 discovery do
// not transitively pull in Playwright browser/escalation or publish/match).

import { Effect } from 'effect'

import { isPermanentClientStatus, withRetries } from '../util/retry.js'
import { sniffChallengeVerdict } from './challenge.js'
import {
  AntiBotChallenge,
  type FetchError,
  FetchHttpStatus,
  FetchTransport,
  NonImageContent,
  NotPdfContent,
} from './errors.js'
import { storeProxyUrl, type StoreConfig } from './proxy.js'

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

/** Tier-1 plain fetcher capability (browser-free). */
export interface PlainFetcher {
  fetchHtml(url: string): Effect.Effect<string, FetchError>
  fetchRendered(url: string): Effect.Effect<string, FetchError>
  fetchAction?(
    url: string,
    opts: { actionId: string; body: string }
  ): Effect.Effect<string, FetchError>
  fetchBytes(url: string): Effect.Effect<DownloadedImage, FetchError>
  fetchDocument(url: string): Effect.Effect<DownloadedImage, FetchError>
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

export interface CreateFetcherOptions {
  fetch?: FetchLike
  retries?: number
  backoffMs?: number
  /** Per-attempt request timeout; a stalled peer becomes a retryable FetchTransport. */
  timeoutMs?: number
  sleep?: (ms: number) => Promise<void>
  log?: (message: string) => void
  /** Tier-3 override: string rides it verbatim; null forces DIRECT egress. */
  proxyUrl?: string | null
  /** Store deadline signal combined with the per-attempt timeout. */
  signal?: AbortSignal
}

/** Default per-attempt timeout for page/image fetches (C5: no hung daily job). */
export const DEFAULT_FETCH_TIMEOUT_MS = 30_000

export function createFetcher(
  store: StoreConfig,
  options: CreateFetcherOptions = {}
): PlainFetcher {
  const fetchFn = options.fetch ?? fetch
  const retries = options.retries ?? 3
  const backoffMs = options.backoffMs ?? 2000
  const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS
  const sleep = options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)))
  const log = options.log ?? (() => {})
  const proxyUrl =
    options.proxyUrl === null ? undefined : (options.proxyUrl ?? storeProxyUrl(store))
  const signal = options.signal
  const jar: CookieJar = { jars: new Map() }

  const request = (
    url: string,
    accept: string,
    post?: { body: string; extraHeaders: Record<string, string> }
  ): Effect.Effect<Response, FetchTransport | FetchHttpStatus> => {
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
    return Effect.tryPromise({
      try: () =>
        fetchFn(url, {
          ...init,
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
          isFatal: (error) =>
            error instanceof FetchHttpStatus && isPermanentClientStatus(error.status),
        }),
      Effect.tap((response) => Effect.sync(() => storeCookies(jar, url, response)))
    )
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
      Effect.flatMap((html) => {
        const verdict = sniffChallengeVerdict(html, url)
        return verdict !== null
          ? Effect.fail(new AntiBotChallenge({ url, message: verdict.message }))
          : Effect.succeed(html)
      })
    )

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
    fetchAction: fetchActionEffect,
    fetchRendered: (url) => fetchHtmlEffect(url),
    fetchBytes(url: string): Effect.Effect<DownloadedImage, FetchError> {
      return request(url, '*/*').pipe(
        Effect.flatMap(
          (response): Effect.Effect<DownloadedImage, NonImageContent | FetchTransport> => {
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
      return request(url, 'application/pdf,*/*').pipe(
        Effect.flatMap((response) =>
          Effect.tryPromise({
            try: async () => ({
              bytes: new Uint8Array(await response.arrayBuffer()),
              contentType: response.headers.get('content-type'),
            }),
            catch: (cause: unknown) =>
              new FetchTransport({
                url,
                cause,
                message: `Body read failed for ${url}: ${String(cause)}`,
              }),
          })
        ),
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
