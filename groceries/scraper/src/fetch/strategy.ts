// Fetch strategy ladder (docs/plan/haqita-integration.md §2):
//   Tier 1 — plain fetch with realistic Chrome headers + cookie jar (plain.ts)
//   Tier 2 — headless Chromium via Playwright (browser.ts, for Lotte/Incapsula)
//   Tier 3 — per-store proxy via env (plumbed through the `proxy` option)

import type { Effect } from 'effect'

import type { StoreConfig } from './proxy.js'
import {
  createBrowserFetcher,
  type BrowserLauncher,
  type RenderedCards,
  type RenderedFetchOptions,
} from './browser.js'
import type { CardCaptureOptions } from './card-capture.js'
import type { FetchError } from './errors.js'
import { createFetcher, type CreateFetcherOptions, type PlainFetcher } from './plain.js'

export {
  createFetcher,
  DEFAULT_FETCH_TIMEOUT_MS,
  DEFAULT_HEADERS,
  type CreateFetcherOptions,
  type DownloadedImage,
  type FetchLike,
  type PlainFetcher,
} from './plain.js'

export interface StoreFetcher extends PlainFetcher {
  fetchRendered(url: string, opts?: RenderedFetchOptions): Effect.Effect<string, FetchError>
  fetchRenderedCards?(
    url: string,
    opts?: RenderedFetchOptions & { capture: CardCaptureOptions }
  ): Effect.Effect<RenderedCards, FetchError>
}

export interface CreateStoreFetcherOptions extends CreateFetcherOptions {
  /** Tier-2 launcher; defaults to real Playwright (lazy import inside). */
  launcher?: BrowserLauncher
  /** Tier-3 escalation launcher (issue #179 follow-up). */
  escalationLauncher?: BrowserLauncher
}

/**
 * The fetch ladder's dispatch (§2): a plain store gets Tier 1 for everything;
 * a browser store gets Tier-2 HTML with Tier-1 image downloads. Callers MUST
 * `close()` the returned fetcher when the store's run ends.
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
    const plain = createFetcher(store, {
      ...options,
      proxyUrl: store.proxyHtmlOnly ? null : options.proxyUrl,
    })
    return {
      fetchHtml: (url) => browser.fetchHtml(url),
      fetchRendered: (url, opts) => browser.fetchRendered(url, opts),
      fetchRenderedCards: (url, opts) => browser.fetchRenderedCards(url, opts),
      fetchBytes: (url) => plain.fetchBytes(url),
      fetchDocument: (url) => plain.fetchDocument(url),
      close: async () => {
        await browser.close()
        await plain.close()
      },
    }
  }
  return createFetcher(store, options)
}
