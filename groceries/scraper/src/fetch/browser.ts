// Tier 2 — headless Chromium via Playwright (docs/plan/haqita-integration.md
// §2): Lotte sits behind Imperva Incapsula, and a real browser executing the
// challenge usually passes regardless of datacenter IP. The browser seam is
// an injectable launcher so tests run with a fake and the playwright-core
// import stays lazy — the plain-tier Superindo path never loads it, and the
// test suite needs no chromium install.

import { Effect } from 'effect'

import type { StoreConfig } from '../config.js'
import { storeProxyUrl } from '../config.js'
import { isPermanentClientStatus, withRetries } from '../util/retry.js'
import { BrowserTierRequired, FetchError, FetchHttpStatus, FetchTransport } from './errors.js'
import {
  browserChallengeKind,
  challengeSelfResolves as fingerprintSelfResolves,
  type ChallengeKind as SharedChallengeKind,
} from './challenge.js'

/** One browser tab: navigate, wait for rendered anchors, read content. */
export interface BrowserPage {
  goto(url: string, timeoutMs: number): Promise<void>
  /**
   * Wait for a rendered-DOM anchor (issue #322, design-arch §2.2): the real
   * implementation is page.waitForSelector. A timeout rejects — the caller
   * maps it to a retryable transport error so transient slowness rides the
   * retry engine.
   */
  waitFor(selector: string, timeoutMs: number): Promise<void>
  content(): Promise<string>
  close(): Promise<void>
}

/** One browser session (multi-tab); closed when the store's run ends. */
export interface BrowserSession {
  newPage(): Promise<BrowserPage>
  close(): Promise<void>
}

export interface BrowserLauncher {
  launch(): Promise<BrowserSession>
}

export interface BrowserFetcherOptions {
  retries?: number
  backoffMs?: number
  /** Per-navigation timeout; a stalled challenge becomes a retryable error. */
  timeoutMs?: number
  /**
   * Bounded window a challenge interstitial (Incapsula, or Trend Micro TSP
   * per issue #417) gets to self-resolve (its JS sets cookies and reloads
   * after domcontentloaded) before the verdict escalates to
   * BrowserTierRequired. Injectable for tests.
   */
  challengeSettleMs?: number
  launcher?: BrowserLauncher
  sleep?: (ms: number) => Promise<void>
  log?: (message: string) => void
}

// Incapsula fingerprints (same markers as scripts/check-lotte.ts) — with a
// size gate: real Lotte pages carry the protection script too, so marker
// presence alone would flag every healthy page. The interstitial challenge
// is tiny; a rendered listing page is hundreds of KB. If the browser tier
// still gets the challenge after the settle window below, no retry helps —
// the store needs Tier 3.
const CHALLENGE_MAX_HTML_BYTES = 10_000

/** How often the settle window re-reads the page while waiting. */
const CHALLENGE_POLL_INTERVAL_MS = 1_000

function looksLikeIncapsulaChallenge(html: string): boolean {
  if (html.length >= CHALLENGE_MAX_HTML_BYTES) return false
  return html.includes('_Incapsula_Resource') || /visid_incap_|incap_ses_|___utmvc/.test(html)
}

type ChallengeKind = 'Incapsula' | SharedChallengeKind

/**
 * Names the bot challenge an HTML body carries, or null when it looks
 * clean. Incapsula keeps its own size gate here — it is a browser-local
 * fingerprint (real Lotte pages carry the protection script, and the plain
 * tier never sees Lotte HTML), so the shared verdict table has no row for
 * it. The shared fingerprints walk the canonical table (issue #15 B1):
 * each row carries its browser-tier shape gate, so the TSP entry still
 * demands the markers-AND-no-title interstitial shape — its ~46 KB
 * script-only page is over the Incapsula gate, and a healthy page carrying
 * a TSP beacon must never read as a challenge — while the F5 policy block
 * (issue #13) needs NO shape gate: its "Request Rejected"/"Your support ID
 * is" conjunction is block-template text F5 never emits on a healthy
 * response. The named kind flows into the logs and the Tier-3 verdict so
 * the operator sees WHICH gate blocked the egress.
 */
function challengeKind(html: string): ChallengeKind | null {
  if (looksLikeIncapsulaChallenge(html)) return 'Incapsula'
  return browserChallengeKind(html)
}

/**
 * Whether the named gate gets the settle window (issue #15 C1: OPT-IN).
 * Incapsula is the browser-local kind and clears itself like the TSP
 * interstitial does (its JS sets cookies and reloads after
 * domcontentloaded); the shared fingerprints must declare `selfResolves`
 * in the verdict table; a kind in neither place defaults to NO settle
 * burn — the old blacklist (`kind !== 'F5 policy block'`) granted every
 * future kind the window by default, the exact burn a verdict-style gate
 * (no script, nothing to self-resolve) must never take.
 */
function challengeSelfResolves(kind: ChallengeKind): boolean {
  return kind === 'Incapsula' || fingerprintSelfResolves(kind)
}

/**
 * Spoken-form article for a verdict kind (issue #15 B3): "F5" is
 * pronounced eff-five — vowel-initial — so the escalation reads "an F5
 * policy block", while "a Trend Micro TSP challenge" stays
 * consonant-initial.
 */
function kindArticle(kind: ChallengeKind): string {
  return /^(F5|[AEIOU])/.test(kind) ? 'an' : 'a'
}

/**
 * The real launcher — playwright-core's chromium with a realistic context.
 * `playwright-core` is imported lazily: a Superindo-only run (or the test
 * suite) must not pay for it, and the VPS bundle keeps it external.
 */
export function playwrightLauncher(
  options: {
    proxyUrl?: string
    executablePath?: string
  } = {}
): BrowserLauncher {
  return {
    async launch(): Promise<BrowserSession> {
      const { chromium } = await import('playwright-core')
      const browser = await chromium.launch({
        headless: true,
        // /dev/shm is tiny on the VPS; Chromium crashes without this.
        args: ['--disable-dev-shm-usage'],
        ...(options.proxyUrl ? { proxy: { server: options.proxyUrl } } : {}),
        ...(options.executablePath ? { executablePath: options.executablePath } : {}),
      })
      const context = await browser.newContext({
        userAgent:
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        viewport: { width: 1366, height: 768 },
        locale: 'id-ID',
      })
      return {
        async newPage(): Promise<BrowserPage> {
          const page = await context.newPage()
          return {
            async goto(url: string, timeoutMs: number): Promise<void> {
              await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs })
            },
            async waitFor(selector: string, timeoutMs: number): Promise<void> {
              await page.waitForSelector(selector, { timeout: timeoutMs })
            },
            async content(): Promise<string> {
              return page.content()
            },
            async close(): Promise<void> {
              await page.close()
            },
          }
        },
        async close(): Promise<void> {
          await context.close()
          await browser.close()
        },
      }
    },
  }
}

/**
 * Options for a rendered-DOM fetch that can wait for a DOM anchor before the
 * read — one shape shared by every `fetchRendered` signature (BrowserFetcher,
 * the strategy ladder's StoreFetcher, and the plugin-facing FetchContext), so
 * the options never drift between tiers.
 */
export interface RenderedFetchOptions {
  /** Selector the wait must see before the DOM is read (URL-grammar anchors). */
  waitForSelector?: string
  /**
   * Downgrade an anchor timeout to a logged note — the DOM is read as-is
   * instead of failing the fetch (issue #360; see fetchRendered below).
   */
  waitForSelectorOptional?: boolean
}

export interface BrowserFetcher {
  fetchHtml(url: string): Effect.Effect<string, FetchError>
  /**
   * Rendered-DOM fetch with an optional waitForSelector anchor (issue #322,
   * design-arch §2.2 — Alfamart). The wait rides the same retry engine as
   * the navigation: a selector timeout is a retryable transport error, so
   * transient render slowness retries before failing.
   *
   * `waitForSelectorOptional` (issue #360) downgrades that anchor timeout to
   * a logged note — the DOM is read as-is instead of failing the fetch.
   * Alfamart teaser/event campaigns (e.g. /promo/UCOllect, whose gateway
   * call is literally `v2/products/promotions/undefined`) hydrate with zero
   * product anchors forever, and the plugin's zero-card warning branch (A4)
   * can only decide the page's fate when fetchRendered returns. Default
   * false: navigation failures still ride the retry ladder, and every
   * existing wait stays strict.
   */
  fetchRendered(url: string, opts?: RenderedFetchOptions): Effect.Effect<string, FetchError>
  /** Closes the browser session if one was launched; never throws. */
  close(): Promise<void>
}

/**
 * Browser-tier HTML fetcher: lazily launches one session per store run,
 * one tab per request, retries transport/status failures, and fails fast
 * when the browser tier itself is served an Incapsula challenge (that is a
 * Tier-3 proxy decision, not a retry).
 */
export function createBrowserFetcher(
  store: StoreConfig,
  options: BrowserFetcherOptions = {}
): BrowserFetcher {
  const retries = options.retries ?? 2
  const backoffMs = options.backoffMs ?? 2000
  const timeoutMs = options.timeoutMs ?? 30_000
  const challengeSettleMs = options.challengeSettleMs ?? 8_000
  const sleep = options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)))
  const log = options.log ?? (() => {})
  const launcher = options.launcher ?? playwrightLauncher({ proxyUrl: storeProxyUrl(store) })

  let session: BrowserSession | undefined
  const ensureSession = async (): Promise<BrowserSession> => {
    if (!session) {
      log(`[browser] launching chromium for ${store.slug}`)
      session = await launcher.launch()
    }
    return session
  }

  const readRendered = (
    url: string,
    opts?: RenderedFetchOptions
  ): Effect.Effect<string, FetchError> =>
    Effect.gen(function* () {
      const active = yield* Effect.tryPromise({
        try: () => ensureSession(),
        catch: (cause: unknown) =>
          new FetchTransport({
            url,
            cause,
            message: `Browser launch failed for ${store.slug}: ${String(cause)}`,
          }),
      })
      const page = yield* Effect.tryPromise({
        try: () => active.newPage(),
        catch: (cause: unknown) =>
          new FetchTransport({
            url,
            cause,
            message: `New page failed for ${url}: ${String(cause)}`,
          }),
      })
      const readContent = (): Effect.Effect<string, FetchTransport> =>
        Effect.tryPromise({
          try: () => page.content(),
          catch: (cause: unknown) =>
            new FetchTransport({
              url,
              cause,
              message: `Content read failed for ${url}: ${String(cause)}`,
            }),
        })
      // Wait out an interstitial that is still resolving (Incapsula, or
      // Trend Micro TSP — issue #417): the challenge's own JS sets its
      // cookies and triggers a reload AFTER domcontentloaded, so the first
      // content() read can race it. Poll until the challenge clears or the
      // settle window closes — the caller then re-checks and escalates to
      // Tier 3 only if the challenge persists.
      const settleChallenge = (initial: string): Effect.Effect<string, FetchTransport> =>
        Effect.gen(function* () {
          let html = initial
          for (let waited = 0; waited < challengeSettleMs; waited += CHALLENGE_POLL_INTERVAL_MS) {
            yield* Effect.promise(() => sleep(CHALLENGE_POLL_INTERVAL_MS))
            html = yield* readContent()
            if (challengeKind(html) === null) return html
          }
          return html
        })
      const html = yield* withRetries(
        Effect.gen(function* () {
          yield* Effect.tryPromise({
            try: () => page.goto(url, timeoutMs),
            catch: (cause: unknown) =>
              new FetchTransport({
                url,
                cause,
                message: `Navigation failed for ${url}: ${String(cause)}`,
              }),
          })
          const waitForSelector = opts?.waitForSelector
          if (waitForSelector) {
            const anchoredWait = Effect.tryPromise({
              try: () => page.waitFor(waitForSelector, timeoutMs),
              catch: (cause: unknown) =>
                new FetchTransport({
                  url,
                  cause,
                  message:
                    `Rendered anchor "${waitForSelector}" never appeared for ${url} ` +
                    `within ${timeoutMs}ms: ${String(cause)}`,
                }),
            })
            // An optional wait (issue #360) swallows the anchor timeout per
            // attempt — log and read the DOM as-is so the caller's zero-card
            // machinery decides the page's fate; a swallowed wait never
            // re-enters the retry ladder, while the navigation failures
            // above still retry as today. The log names the underlying
            // failure, not just the window: a mid-wait navigation or closed
            // target must not read as a full-window timeout.
            yield* opts?.waitForSelectorOptional
              ? anchoredWait.pipe(
                  Effect.catchIf(
                    () => true,
                    (error) =>
                      Effect.sync(() =>
                        log(
                          `[browser ${url}] anchor "${waitForSelector}" did not appear within ` +
                            `${timeoutMs}ms — reading the DOM as-is (optional wait): ` +
                            `${String(error.cause)}`
                        )
                      )
                  )
                )
              : anchoredWait
          }
          let response = yield* readContent()
          const firstKind = challengeKind(response)
          // Issue #15 A1: whether the settle window RAN is captured from
          // the FIRST read's kind, never re-derived from the persisted one
          // — a mid-settle TSP→F5 swap (the challenge's own reload lands
          // on the policy block) DID burn the window, and the escalation
          // must not claim otherwise.
          const settleRan = firstKind !== null && challengeSelfResolves(firstKind)
          if (settleRan) {
            log(
              `[browser ${url}] ${firstKind} interstitial — waiting up to ` +
                `${challengeSettleMs}ms for the challenge to self-resolve`
            )
            response = yield* settleChallenge(response)
          }
          const persisted = challengeKind(response)
          if (persisted !== null) {
            // Keyed on settleRan (issue #15 A1): a self-resolving
            // challenge that persisted says "still" (the settle window
            // ran); a kind that opted out of self-resolution (issue #15
            // C1) was escalated on the first read — the message must not
            // claim a settle wait that never happened.
            const settleNote = settleRan
              ? `still served ${kindArticle(persisted)} ${persisted} challenge ` +
                `(waited ${challengeSettleMs}ms for self-resolution)`
              : `served ${kindArticle(persisted)} ${persisted} (this verdict never ` +
                'self-resolves — no settle window burned)'
            return yield* new BrowserTierRequired({
              url,
              message:
                `Browser tier ${settleNote} for ${url} — ` +
                'Tier 3 (per-store proxy) is required for this egress IP',
            })
          }
          return response
        }),
        {
          retries,
          backoffMs,
          sleep,
          log,
          context: `browser ${url}`,
          isFatal: (error) =>
            error instanceof BrowserTierRequired ||
            (error instanceof FetchHttpStatus && isPermanentClientStatus(error.status)),
        }
      ).pipe(
        // The tab's lifecycle is local to this request: close it whatever
        // the outcome (success, retries exhausted, or the fatal challenge
        // verdict) — the session close at store end stays as the backstop.
        Effect.onExit(() => Effect.promise(() => page.close().catch(() => undefined)))
      )
      return html
    })

  return {
    fetchHtml: (url) => readRendered(url),
    fetchRendered: (url, opts) => readRendered(url, opts),
    async close(): Promise<void> {
      try {
        await session?.close()
      } catch {
        // A close failure must never fail an already-completed store run.
      } finally {
        session = undefined
      }
    },
  }
}
