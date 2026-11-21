// Shared test helpers.

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { Cause, Effect, Exit } from 'effect'

import {
  OpenRouterError,
  type ChatClient,
  type ChatRequest,
  type ChatResult,
  type EmbeddingsClient,
  type EmbedRequest,
  type EmbedResult,
  type OpenRouterUsage,
} from '../src/util/openrouter.js'
import { errorStatus } from '../src/util/retry.js'

import type { BrowserLauncher, BrowserPage } from '../src/fetch/browser.js'
import type { CardCapture, CardCaptureOptions } from '../src/fetch/card-capture.js'
import type { RawOcrItem } from '../src/ocr/parse.js'
import type { FetchContext, ScrapeSignal } from '../src/stores/types.js'

/** Zero usage for fakes that do not care about accounting. */
export const TEST_USAGE: OpenRouterUsage = { promptTokens: 0, completionTokens: 0, cost: null }

/** The fixture root — one resolution for every suite (this file sits in `test/`). */
const FIXTURES_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures')

/**
 * The synthetic Trend Micro TSP bot-challenge interstitial (issue #417): both
 * markers, no `<title>`. ONE loader for the four suites that pin the sniff
 * (issues #12 B2 / #15 B2 — the path string used to be copied per file, exactly
 * the thing that drifts when a fixture moves).
 */
export function challengeHtml(): string {
  return readFileSync(path.join(FIXTURES_DIR, 'challenge/tsp-interstitial.html'), 'utf8')
}

/**
 * Issue #627 (part 2): model-shaped responses for the member/app-price tile
 * shapes — both prices, member-only, shelf-only, a member premium and a
 * discount+member tile. Synthetic (not a captured run): it pins what the
 * prompt asks the model for, and the parse/validate tests read it through the
 * same `parseOcrJson` + `validateProduct` path a real response takes.
 */
export function memberPriceTiles(): Record<string, RawOcrItem[]> {
  return JSON.parse(
    readFileSync(path.join(FIXTURES_DIR, 'ocr/member-price-tiles.json'), 'utf8')
  ) as Record<string, RawOcrItem[]>
}

/** The REAL F5 "Request Rejected" policy block, support ID sanitized (issue #13). */
export function f5BlockHtml(): string {
  return readFileSync(path.join(FIXTURES_DIR, 'challenge/f5-request-rejected.html'), 'utf8')
}

/**
 * A fake reply: plain text, a partial result, or an error to fail with.
 * `finishReason` defaults to `'stop'`; a truncation test sets `'length'`.
 */
export type FakeChatReply =
  | string
  | { text: string; usage?: OpenRouterUsage; finishReason?: ChatResult['finishReason'] }
  | Error
  | OpenRouterError

/** A fake embedding reply: one vector per input, or an error to fail with. */
export type FakeEmbedReply = number[][] | { vectors: number[][]; usage?: OpenRouterUsage } | Error

/**
 * A structural `ChatClient` double: `respond` receives what the stage actually
 * sent (so request-shape tests can assert on the prompt, the image data URL
 * and the generation config) and may throw or return an `Error` to fail the
 * call. `calls` keeps every request in order.
 */
export function fakeChatClient(
  respond: (request: ChatRequest, call: number) => FakeChatReply | Promise<FakeChatReply>
): ChatClient & { calls: ChatRequest[] } {
  const calls: ChatRequest[] = []
  return {
    calls,
    chat(request: ChatRequest): Effect.Effect<ChatResult, OpenRouterError> {
      return Effect.suspend(() => {
        calls.push(request)
        return Effect.tryPromise({
          try: async () => {
            const outcome = await respond(request, calls.length)
            if (outcome instanceof Error) throw outcome
            const result = typeof outcome === 'string' ? { text: outcome } : outcome
            return {
              text: result.text,
              model: request.model,
              finishReason: result.finishReason === undefined ? 'stop' : result.finishReason,
              usage: result.usage ?? TEST_USAGE,
            }
          },
          catch: (cause: unknown) => toOpenRouterError(cause),
        })
      })
    },
  }
}

/**
 * A structural `EmbeddingsClient` double: `respond` receives the batch (so
 * batching tests can assert the 100-text chunking) and may throw or return an
 * `Error` to fail the call.
 */
export function fakeEmbeddingClient(
  respond: (request: EmbedRequest, call: number) => FakeEmbedReply | Promise<FakeEmbedReply>
): EmbeddingsClient & { calls: EmbedRequest[] } {
  const calls: EmbedRequest[] = []
  return {
    calls,
    embed(request: EmbedRequest): Effect.Effect<EmbedResult, OpenRouterError> {
      return Effect.suspend(() => {
        calls.push(request)
        return Effect.tryPromise({
          try: async () => {
            const outcome = await respond(request, calls.length)
            if (outcome instanceof Error) throw outcome
            const result = Array.isArray(outcome) ? { vectors: outcome } : outcome
            return {
              vectors: result.vectors,
              model: request.model,
              usage: result.usage ?? TEST_USAGE,
            }
          },
          catch: (cause: unknown) => toOpenRouterError(cause),
        })
      })
    },
  }
}

/**
 * Wrap a thrown/returned test error as the typed client failure. The retry
 * verdict mirrors the real client's sealed set (429/408/425/5xx + transport/
 * timeout), so a test that throws `new Error('503 UNAVAILABLE')` exercises the
 * same ladder path production does instead of failing fast on a fabricated
 * non-retryable error.
 */
function toOpenRouterError(cause: unknown): OpenRouterError {
  if (cause instanceof OpenRouterError) return cause
  const status = errorStatus(cause)
  const message = cause instanceof Error ? cause.message : String(cause)
  const retryable =
    status !== undefined
      ? status === 429 || status === 408 || status === 425 || status >= 500
      : /\b(?:429|408|425|50[0-9])\b|timeout|timed out|abort|ECONN|socket hang up|fetch failed|network error/i.test(
          message
        )
  return new OpenRouterError({
    message,
    ...(status === undefined ? {} : { status }),
    retryable,
  })
}

/** Extract the failed error value from a runPromiseExit result (null on success). */
export function exitError<E>(exit: Exit.Exit<unknown, E>): E | null {
  return Exit.match(exit, {
    onSuccess: () => null,
    onFailure: (cause) => Cause.squash(cause) as E,
  })
}

/**
 * Completes a store-test FetchContext literal. The pipeline always hands
 * plugins every capability (fetchHtml, fetchRendered, fetchDocument,
 * renderPdf — plus captureCards/uploadEvidence on the catalogue paths);
 * tests for stores that never touch a capability leave it out,
 * and the dead defaults here die loudly if one ever does — a tripwire
 * against silent capability drift. The warn channel (issue #322, A4) is the
 * one non-dying default: it collects into the returned `warnings` array so
 * a test can assert what the plugin warned about.
 */
export function fullFetchContext(
  base: Pick<FetchContext, 'runStartedAt'> &
    Partial<
      Pick<
        FetchContext,
        | 'fetchHtml'
        | 'fetchRendered'
        | 'captureCards'
        | 'uploadEvidence'
        | 'fetchDocument'
        | 'renderPdf'
        | 'warn'
        | 'recordScrapeSignal'
        | 'fetchAction'
        | 'recordReject'
        | 'storeCheckpoint'
      >
    >
): FetchContext & { warnings: string[]; signals: ScrapeSignal[]; rejects: Record<string, number> } {
  const warnings: string[] = []
  // Issue #114: the typed scrape signal collects by default (it is an
  // observation sink, not a fetch capability), so a store test can assert the
  // per-page reads and the `emptyCampaigns: n/visited` summary without owning
  // the sink. A test that fakes it keeps its own assertions.
  const signals: ScrapeSignal[] = []
  // Issue #25: plugin-level item rejects collect by default (same reasoning
  // as the scrape signal — an observation sink, not a fetch capability), so
  // a store test can assert the histogram bumps (e.g. bblm_tier_pricing)
  // without owning the sink.
  const rejects: Record<string, number> = {}
  return {
    ...base,
    fetchHtml:
      base.fetchHtml ??
      ((url) => Effect.die(new Error(`unexpected fetchHtml(${url}) in this store test`))),
    fetchRendered:
      base.fetchRendered ??
      ((url) => Effect.die(new Error(`unexpected fetchRendered(${url}) in this store test`))),
    // Issue #29: a test that does not fake capture gets today's behaviour
    // (no capability → the plugin keeps the page URL); a test that fakes it
    // owns the bytes and the capture options it asserts on.
    ...(base.captureCards ? { captureCards: base.captureCards } : {}),
    // Issue #31: a test that does not fake the settle gets the capture-only
    // behaviour (items keep their bytes); a test that fakes it owns the
    // URL↔item mapping it asserts on.
    ...(base.uploadEvidence ? { uploadEvidence: base.uploadEvidence } : {}),
    fetchDocument:
      base.fetchDocument ??
      ((url) => Effect.die(new Error(`unexpected fetchDocument(${url}) in this store test`))),
    renderPdf:
      base.renderPdf ?? (() => Effect.die(new Error('unexpected renderPdf in this store test'))),
    warn: base.warn ?? ((message: string) => void warnings.push(message)),
    recordScrapeSignal:
      base.recordScrapeSignal ??
      ((signal: ScrapeSignal) => {
        signals.push(signal)
      }),
    // Issue #25: a test that does not fake the POST dies loudly instead of
    // hanging — a server-action store test must fake fetchAction explicitly
    // (the same tripwire pattern as fetchHtml above).
    fetchAction:
      base.fetchAction ??
      ((url, opts) =>
        Effect.die(
          new Error(`unexpected fetchAction(${url}, ${opts.actionId}) in this store test`)
        )),
    recordReject:
      base.recordReject ??
      ((reason: string, count: number) => {
        rejects[reason] = (rejects[reason] ?? 0) + count
      }),
    // Issue #204: a test that does not fake the checkpoint gets NO
    // capability (the plugin then runs with an empty checkpoint and
    // discards commits) — a test that fakes it owns the blob lifecycle.
    ...(base.storeCheckpoint ? { storeCheckpoint: base.storeCheckpoint } : {}),
    warnings,
    signals,
    rejects,
  }
}

/**
 * Fake Tier-2 launcher: every navigation resolves to `html` — a fixed page, a
 * record keyed by a URL fragment (issue #322: the Alfamart pipeline test
 * serves the /promo listing vs /promo/{slug} detail pages), or a function of
 * the navigated URL (issue #114: the listing plus bare-shell campaign pages).
 * The function form exists because every Alfamart campaign URL contains
 * `alfagift.id/promo`, so a fragment record cannot serve the listing AND a
 * campaign fall-through that must not be the listing.
 * `state` is live — pages counts tabs, closed flips on session close, waits
 * counts waitForSelector calls, navigations records every goto URL, and
 * captures records the card-capture options each page was asked for.
 *
 * Card capture (issue #29) is opt-in: `options.cards` supplies the crops a
 * page returns (a list, or a function of the navigated URL). Omitting it
 * leaves the page WITHOUT the capture capability — the shipped behaviour of
 * a tier that cannot screenshot.
 */
export function fakeBrowserLauncher(
  html: string | Record<string, string> | ((url: string) => string),
  options: { cards?: CardCapture[] | ((url: string) => CardCapture[]) } = {}
): {
  launcher: BrowserLauncher
  state: {
    pages: number
    closed: boolean
    waits: number
    navigations: string[]
    captures: CardCaptureOptions[]
  }
} {
  const state = {
    pages: 0,
    closed: false,
    waits: 0,
    navigations: [] as string[],
    captures: [] as CardCaptureOptions[],
  }
  // The fake page remembers the last navigated URL: content() has no URL
  // context, so the per-URL mapping rides goto.
  let lastUrl = ''
  const htmlFor = (url: string): string => {
    if (typeof html === 'function') return html(url)
    if (typeof html === 'string') return html
    for (const [fragment, pageHtml] of Object.entries(html)) {
      if (url.includes(fragment)) return pageHtml
    }
    return '<html><body></body></html>'
  }
  const cardsFor = (url: string): CardCapture[] => {
    if (!options.cards) return []
    return typeof options.cards === 'function' ? options.cards(url) : options.cards
  }
  return {
    state,
    launcher: {
      async launch() {
        return {
          async newPage(): Promise<BrowserPage> {
            state.pages++
            let pageUrl = ''
            const page: BrowserPage = {
              async goto(url: string) {
                pageUrl = url
                lastUrl = url
                state.navigations.push(url)
              },
              async waitFor(selector: string) {
                state.waits++
                if (selector === '__never__') throw new Error('waitFor timeout')
              },
              async content() {
                return htmlFor(lastUrl)
              },
              async close() {},
            }
            if (options.cards) {
              page.captureCards = async (captureOptions: CardCaptureOptions) => {
                state.captures.push(captureOptions)
                return cardsFor(pageUrl)
              }
            }
            return page
          },
          async close() {
            state.closed = true
          },
        }
      },
    },
  }
}
