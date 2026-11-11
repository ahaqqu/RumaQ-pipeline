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
  challengeServedArticle,
  type ChallengeKind as SharedChallengeKind,
} from './challenge.js'

// ---------------------------------------------------------------------------
// Card capture (issue #29) — cropped item-card screenshots for catalogue
// stores, taken while the card is in the live DOM. Bounds are constants, not
// knobs: a crop is a thumbnail (~30 KB at q80), the per-page cap keeps one
// campaign page bounded, and a crop past the byte cap is skipped — evidence
// never fails a run.
// ---------------------------------------------------------------------------

/** The MIME type every card crop is encoded as (Playwright's jpeg screenshot). */
export const CAPTURE_CONTENT_TYPE = 'image/jpeg'

/** Per-crop byte cap (256 KB): a thumbnail, never a page image. */
export const DEFAULT_CAPTURE_MAX_BYTES = 256 * 1024
/** Per-page card cap (250): bounds one campaign page's capture cost. */
export const DEFAULT_CAPTURE_MAX_CARDS = 250
/** JPEG quality for a crop — readable card text at thumbnail size. */
export const DEFAULT_CAPTURE_QUALITY = 80
/**
 * Wall-clock budget for ONE page's whole capture leg (thermos A4, PR #30):
 * the per-card limits alone bounded nothing — 250 cards × the 15 s of
 * scroll+screenshot below is 62 minutes for a single page, and a store visits
 * up to `maxPages` of them. A page that runs out of budget stops cropping and
 * its unreached items fall back to the page URL (the plugin's shortfall
 * warning names it), which is today's evidence — never a failed run.
 */
export const DEFAULT_CAPTURE_BUDGET_MS = 120_000

/**
 * Bound on the lazy-image settle wait that follows the prime pass (issue
 * #33). The first live run lost 1 of 5 sampled crops to a product image that
 * had not loaded when the card was screenshotted; scrolling every subject
 * into view first starts the lazy loads, and this window lets them finish.
 * It is a TOTAL per page, never a per-card wait: 250 cards × even 100 ms
 * would add 25 s to every page for a handful of blank crops.
 */
export const DEFAULT_PRIME_IMAGES_MS = 3_000

/**
 * Cap on the prime pass's SCROLL WALK (thermos A2, PR #34). The walk is a
 * warm-up, so it must never own the page's whole capture budget: a page whose
 * scrolls are slow-but-successful (250 cards at ~500 ms is 125 s) would
 * otherwise return ZERO crops, where the crop loop alone would have taken
 * every card it reached. The walk is still charged to the page's 120 s — it
 * just cannot be all of it; with the settle window above, priming costs a
 * page at most 23 s and the crops keep the rest.
 */
export const DEFAULT_PRIME_WALK_MS = 20_000

/** Per-card timeouts: a stuck card must not hold the page open. */
const CAPTURE_SCROLL_TIMEOUT_MS = 5_000
const CAPTURE_SCREENSHOT_TIMEOUT_MS = 10_000

/**
 * One card crop from the live DOM (issue #29). `key` is the caller-owned
 * identifier the plugin maps back to its parsed item (a product href, a
 * status id) — null when it could not be read. `skipped` names why a card
 * yielded no bytes; the plugin surfaces the tally as a warning, never a
 * failure, so that item falls back to the page URL.
 */
export interface CardCapture {
  key: string | null
  bytes?: Uint8Array
  contentType?: string
  skipped?: 'oversize' | 'screenshot-error'
}

/** What to crop and how tightly to bound it (issue #29). */
export interface CardCaptureOptions {
  /** CSS selector matching one card element each (a Playwright locator). */
  selector: string
  /**
   * Descendant selector carrying the card key; default: the card element
   * itself (Alfamart's card IS its product anchor).
   */
  keySelector?: string
  /** Attribute the key is read from (default `href`). */
  keyAttribute?: string
  /** Hard cap on cards cropped from one page (default 250). */
  maxCards?: number
  /** Crops past this many bytes are skipped, never uploaded (default 256 KB). */
  maxBytes?: number
  /** JPEG quality 1-100 (default 80). */
  quality?: number
  /** Wall-clock budget for this page's whole capture leg (default 120 s). */
  budgetMs?: number
}

/** The rendered DOM plus its card crops — one navigation, one live read. */
export interface RenderedCards {
  html: string
  cards: CardCapture[]
  /**
   * True when the page SUPPORTED capture and the capture leg ran (whether or
   * not it found cards). Plugins gate their shortfall warnings on this: a
   * page with no capture support (a test fake, a non-browser path) has no
   * crops to lose, and warning there would be noise, not an anomaly.
   */
  captureAttempted?: boolean
  /**
   * Why the capture leg produced nothing when the page could not be
   * captured at all (the DOM read still stands — the cards were read, only
   * the crops failed). Absent when capture was not requested, unsupported,
   * or simply found no cards.
   */
  captureNote?: string
}

/**
 * The card-capture loop's seam: the real launcher wraps Playwright locators,
 * tests wrap a fake. `screenshot` already knows the encoding (JPEG at the
 * configured quality) and returns the bytes; the loop owns the bounds and
 * the per-card failure posture.
 */
export interface CardCaptureTarget {
  count(): Promise<number>
  /** Scroll card `index` into view before it is cropped (lazy images). */
  scrollIntoView(index: number): Promise<void>
  screenshot(index: number): Promise<Uint8Array>
  key(index: number): Promise<string | null>
  /**
   * Resolve once this page's card images have decoded (issue #33), or after
   * `timeoutMs`. Optional: a target that cannot observe image state (a fake,
   * a page without `<img>`s) simply skips the settle wait, exactly as the
   * capture leg behaved before the prime pass existed.
   */
  waitForImages?(timeoutMs: number): Promise<void>
}

/**
 * Scroll every card subject into view once, then give the page's lazy images
 * a bounded window to finish (issue #33) — no screenshots, so the prime pass
 * cannot produce a bad crop of its own. The crop loop that follows still
 * scrolls each card into view: the prime pass only warms the loads.
 *
 * Bounded four ways, because the first live run's problem is quality, not
 * permission to add minutes: the scroll walk stops at `maxCards`, at the
 * page deadline (the prime pass counts toward the capture budget) and at its
 * OWN cap (`walkDeadline`, DEFAULT_PRIME_WALK_MS) — a slow page loses the
 * warm-up, never every crop on the page (thermos A2, PR #34); a failing
 * scroll is swallowed per card (a detached element is not a page failure);
 * and the settle wait can never exceed `waitMs` — not even when the target's
 * own promise hangs, which is why it races a timer.
 */
async function primeCardImages(
  target: CardCaptureTarget,
  options: {
    /** Cards whose images are to be primed (caller's bounded count). */
    cards: number
    /** Cap on the scroll walk alone — a warm-up never owns the whole budget. */
    walkDeadline: number
    /** Deadline of the page's whole capture leg (shared with the crop loop). */
    deadline: number
    now: () => number
    /** Total settle wait after the scroll pass (default: DEFAULT_PRIME_IMAGES_MS). */
    waitMs?: number
  }
): Promise<void> {
  const { cards, walkDeadline, deadline, now } = options
  for (let index = 0; index < cards; index++) {
    // The page's budget is gone: no crop will run, so the warm-up is moot.
    if (now() >= deadline) return
    // The walk's own share is gone: stop warming and let the settle — and
    // then the crops — use what is left. `break`, not `return`: the cards
    // already scrolled still need their loads finished.
    if (now() >= walkDeadline) break
    try {
      await target.scrollIntoView(index)
    } catch {
      // One unreachable card (detached, zero-size) never costs the others
      // their loads, and the crop loop reports that card on its own.
    }
  }
  if (!target.waitForImages) return
  const remaining = Math.min(options.waitMs ?? DEFAULT_PRIME_IMAGES_MS, deadline - now())
  if (remaining <= 0) return
  // The race is the guarantee, not the target's timeout: a wait that never
  // settles (a page wedged on a stalled image request) must still release
  // the capture loop, which then crops what painted.
  await Promise.race([
    target.waitForImages(remaining).catch(() => undefined),
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, remaining)
      // A settled race must not hold the process open for the leftover wait.
      timer.unref?.()
    }),
  ])
}

/**
 * The page-side predicate `waitForImages` polls (issue #33): every card
 * subject's `<img>` has finished loading. It runs INSIDE the browser
 * (Playwright serialises the function source), so it stays closure-free — the
 * selector arrives as the call argument — and reaches `document` through a
 * narrow cast because this package compiles with Node's types only. Exported
 * so the wait's contract is pinned without a browser.
 *
 * "Finished" is deliberately not "painted": an image that is still loading
 * (`complete === false`) keeps the window open, and an image with no source
 * at all is a lazy placeholder that has not even started — the blank-crop
 * case. "No source" includes an EMPTY `src`/`srcset` attribute (thermos A1,
 * PR #34): the HTML spec aborts that load and the element settles as
 * complete/0 px, so attribute PRESENCE is not a source — the same
 * not-started state as a missing attribute, which is why the values are
 * trimmed before deciding. But an image WITH a source that finished with zero
 * pixels is broken, and waiting out the window cannot paint it; settling on
 * it keeps one dead image from costing every page its full settle time. A
 * placeholder that PAINTS (a 1×1 GIF or a data-URI sprite swapped later) is
 * indistinguishable in-page from a real photo and still settles — the live
 * sample is where that residual would show.
 */
export function cardImagesComplete(selector: string): boolean {
  const scope = globalThis as unknown as {
    document: {
      querySelectorAll(selector: string): Iterable<{
        querySelectorAll(selector: string): Iterable<{
          complete: boolean
          naturalWidth: number
          getAttribute(name: string): string | null
        }>
      }>
    }
  }
  for (const card of Array.from(scope.document.querySelectorAll(selector))) {
    for (const image of Array.from(card.querySelectorAll('img'))) {
      if (!image.complete) return false
      // Blank attributes are not sources (thermos A1, PR #34): `src=""`
      // aborts the load and reports complete/0 px — a placeholder that never
      // started, not a broken photo.
      const sourced =
        (image.getAttribute('src') ?? '').trim() !== '' ||
        (image.getAttribute('srcset') ?? '').trim() !== ''
      if (image.naturalWidth === 0 && !sourced) return false
    }
  }
  return true
}

/**
 * Crop each card, bounded (issue #29): at most `maxCards` cards per page, at
 * most `maxBytes` per crop (`oversize` skip), and every per-card failure
 * degrades that ONE card to a `screenshot-error` skip — capture must never
 * fail the run, and the caller turns the tally into a warning. Read-only in
 * effect: the page is scrolled, the DOM is untouched. Since issue #33 one
 * prime pass (scroll every subject, bounded lazy-image settle) runs first, so
 * a card is not screenshotted before its product photo has loaded.
 */
export async function captureCardShots(
  target: CardCaptureTarget,
  options: {
    maxCards: number
    maxBytes: number
    /** Wall-clock budget for the whole leg (prime pass + crops); unset = no bound. */
    budgetMs?: number
    /** Clock seam so the budget is testable without waiting it out. */
    now?: () => number
    /** Settle wait after the prime pass; default DEFAULT_PRIME_IMAGES_MS. */
    primeWaitMs?: number
  }
): Promise<CardCapture[]> {
  const cards: CardCapture[] = []
  let count = 0
  try {
    count = await target.count()
  } catch {
    // An unreadable card count yields no crops at all — the plugin's
    // shortfall warning reports the page, exactly like a per-card skip.
    return cards
  }
  const bounded = Math.min(Math.max(0, count), options.maxCards)
  const now = options.now ?? Date.now
  const startedAt = now()
  const deadline = options.budgetMs === undefined ? Infinity : startedAt + options.budgetMs
  // Prime before the first crop (issue #33): the deadline above is shared, so
  // the warm-up is charged to this page's budget, not to a second one — but
  // only its OWN share of it (thermos A2, PR #34): a page whose scrolls are
  // slow must lose the warm-up, never every crop on the page.
  await primeCardImages(target, {
    cards: bounded,
    walkDeadline: Math.min(deadline, startedAt + DEFAULT_PRIME_WALK_MS),
    deadline,
    now,
    waitMs: options.primeWaitMs,
  })
  for (let index = 0; index < bounded; index++) {
    // Out of budget: stop reaching for cards instead of paying a per-card
    // timeout for each one. The unreached cards are simply absent, so the
    // plugin sees fewer crops than items and warns.
    if (now() >= deadline) break
    let key: string | null = null
    try {
      key = await target.key(index)
    } catch {
      key = null
    }
    try {
      await target.scrollIntoView(index)
      const bytes = await target.screenshot(index)
      if (bytes.byteLength > options.maxBytes) {
        cards.push({ key, skipped: 'oversize' })
        continue
      }
      cards.push({ key, bytes, contentType: CAPTURE_CONTENT_TYPE })
    } catch {
      cards.push({ key, skipped: 'screenshot-error' })
    }
  }
  return cards
}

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
  /**
   * Crop this page's item cards (issue #29, OPTIONAL): a page implementation
   * that cannot screenshot omits it, and the fetcher reports no crops — the
   * plugin then keeps today's page-URL evidence. Rejections are recorded as
   * a note by createBrowserFetcher, never as a failed fetch.
   */
  captureCards?(options: CardCaptureOptions): Promise<CardCapture[]>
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
  /**
   * Issue #54/#64: the store's deadline signal. Aborting it closes the browser
   * session (and with it any in-flight navigation/wait), so a wedged page
   * cannot outlive the store's FETCH budget (or the run deadline, which
   * interrupts an in-flight store). Unset = today's behaviour.
   */
  signal?: AbortSignal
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
 * each row carries the shape gate the FETCH tiers demand (issue #12 A1
 * made it ONE gate, read by this tier and the plain tier alike), so the TSP
 * entry still demands the markers-AND-no-title interstitial shape — its
 * ~46 KB script-only page is over the Incapsula gate, and a healthy page
 * carrying a TSP beacon must never read as a challenge — while the F5
 * policy block (issue #13) needs NO shape gate: its "Request
 * Rejected"/"Your support ID is" conjunction is block-template text F5
 * never emits on a healthy response. The named kind flows into the logs and
 * the Tier-3 verdict so the operator sees WHICH gate blocked the egress.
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
 * The browser-local Incapsula fingerprint's spoken-form article (issue #15
 * S2): the shared kinds read theirs from the verdict table's own row, so
 * per-KIND knowledge lives in the table — Incapsula is the one kind the table
 * does not own (it is browser-local: real Lotte pages carry the protection
 * script and the plain tier never sees Lotte HTML).
 */
const INCAPSULA_ARTICLE = 'an'

/**
 * Spoken-form article for a verdict kind (issue #15 B3, folded into the
 * table by issue #15 S2): "F5" is pronounced eff-five — vowel-initial — so
 * the escalation reads "an F5 policy block", while "a Trend Micro TSP
 * challenge" stays consonant-initial. A future row declares its own article
 * instead of teaching this function a new pronunciation.
 */
function kindArticle(kind: ChallengeKind): string {
  return kind === 'Incapsula' ? INCAPSULA_ARTICLE : challengeServedArticle(kind)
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
            /**
             * Cropped per-card screenshots (issue #29): Playwright's locator
             * screenshot is the crop — scrollIntoViewIfNeeded first so lazy
             * card images have painted, then JPEG bytes bounded by
             * captureCardShots (the loop owns the caps and skips).
             */
            async captureCards(options: CardCaptureOptions): Promise<CardCapture[]> {
              const subject = page.locator(options.selector)
              const keyAttribute = options.keyAttribute ?? 'href'
              const quality = options.quality ?? DEFAULT_CAPTURE_QUALITY
              return captureCardShots(
                {
                  count: () => subject.count(),
                  async scrollIntoView(index: number): Promise<void> {
                    await subject
                      .nth(index)
                      .scrollIntoViewIfNeeded({ timeout: CAPTURE_SCROLL_TIMEOUT_MS })
                  },
                  async screenshot(index: number): Promise<Uint8Array> {
                    const buffer = await subject.nth(index).screenshot({
                      type: 'jpeg',
                      quality,
                      timeout: CAPTURE_SCREENSHOT_TIMEOUT_MS,
                    })
                    return new Uint8Array(buffer)
                  },
                  async key(index: number): Promise<string | null> {
                    const carrier = options.keySelector
                      ? subject.nth(index).locator(options.keySelector).first()
                      : subject.nth(index)
                    return carrier.getAttribute(keyAttribute)
                  },
                  /**
                   * Lazy-image settle (issue #33): the prime pass scrolled
                   * every subject into view, so this waits until each card's
                   * `<img>` has finished loading (see cardImagesComplete). A
                   * card without an `<img>` is already as good as it gets
                   * and does not hold the wait open.
                   */
                  async waitForImages(timeoutMs: number): Promise<void> {
                    await page.waitForFunction(cardImagesComplete, options.selector, {
                      timeout: timeoutMs,
                      polling: 100,
                    })
                  },
                },
                {
                  maxCards: options.maxCards ?? DEFAULT_CAPTURE_MAX_CARDS,
                  maxBytes: options.maxBytes ?? DEFAULT_CAPTURE_MAX_BYTES,
                  budgetMs: options.budgetMs ?? DEFAULT_CAPTURE_BUDGET_MS,
                }
              )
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
  /**
   * Rendered-DOM fetch PLUS per-card crops taken from the same live page
   * (issue #29): one navigation, so a catalogue page is visited exactly as
   * often as before. The navigation, anchor waits and challenge verdicts are
   * `fetchRendered`'s — only the capture leg is new, and it is best-effort:
   * a page without capture support (test fakes, plain tiers) returns no
   * cards, and a capture failure returns a `captureNote` instead of failing
   * the fetch.
   */
  fetchRenderedCards(
    url: string,
    opts?: RenderedFetchOptions & { capture: CardCaptureOptions }
  ): Effect.Effect<RenderedCards, FetchError>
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
  let closing: Promise<void> | undefined
  /**
   * Idempotent session close (issue #54): the deadline abort handler, the
   * page finalizer and the store finalizer can all race to close one session.
   * The first call owns the close; later calls await the same promise.
   */
  const close = async (): Promise<void> => {
    if (closing) return closing
    const current = session
    session = undefined
    closing = (async () => {
      try {
        await current?.close()
      } catch {
        // A close failure must never fail an already-completed store run.
      }
    })()
    try {
      await closing
    } finally {
      closing = undefined
    }
  }
  if (options.signal) {
    const onAbort = (): void => {
      log(`[browser ${store.slug}] store abort signalled — closing the browser session`)
      void close()
    }
    if (options.signal.aborted) onAbort()
    else options.signal.addEventListener('abort', onAbort, { once: true })
  }
  const ensureSession = async (): Promise<BrowserSession> => {
    if (!session) {
      log(`[browser] launching chromium for ${store.slug}`)
      session = await launcher.launch()
    }
    return session
  }

  const readPage = (
    url: string,
    opts?: RenderedFetchOptions & { capture?: CardCaptureOptions }
  ): Effect.Effect<RenderedCards, FetchError> => {
    // The tab created for THIS request: closed on every exit (success,
    // retries exhausted, or the fatal challenge verdict) and only AFTER the
    // capture leg below has used the live DOM. The session close at store end
    // stays as the backstop.
    let page: BrowserPage | undefined
    return Effect.gen(function* () {
      const active = yield* Effect.tryPromise({
        try: () => ensureSession(),
        catch: (cause: unknown) =>
          new FetchTransport({
            url,
            cause,
            message: `Browser launch failed for ${store.slug}: ${String(cause)}`,
          }),
      })
      page = yield* Effect.tryPromise({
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
          try: () => page!.content(),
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
            try: () => page!.goto(url, timeoutMs),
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
              try: () => page!.waitFor(waitForSelector, timeoutMs),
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
      )
      // Card capture (issue #29) is BEST-EFFORT and runs after the retried
      // navigation+wait+challenge block, on this request's still-live page: the
      // crops are evidence, so a capture failure must never fail an otherwise
      // healthy fetch — it becomes a note and the plugin keeps today's page-URL
      // evidence for that page. A page implementation without capture support
      // (test fakes, a plain path) simply reports no cards.
      const capture = opts?.capture
      const captureFn = capture ? page.captureCards?.bind(page) : undefined
      if (!capture || !captureFn) return { html, cards: [] as CardCapture[] }
      const captured: {
        cards: CardCapture[]
        captureAttempted: boolean
        captureNote?: string
      } = yield* Effect.tryPromise({
        try: async () => ({ cards: await captureFn(capture), captureAttempted: true }),
        // The typed error carries the CAUSE, not a label (thermos A5, PR
        // #30): captureNote is what the operator reads, and "card capture
        // failed (card capture failed)" names nothing.
        catch: (cause: unknown) =>
          new FetchTransport({
            url,
            cause,
            message: cause instanceof Error ? cause.message : String(cause),
          }),
      }).pipe(
        Effect.catch((error) =>
          Effect.sync(() => {
            log(
              `[browser ${url}] card capture failed — this page's items fall back to the ` +
                `page URL: ${error.message}`
            )
            return {
              cards: [] as CardCapture[],
              captureAttempted: true,
              captureNote: error.message,
            }
          })
        )
      )
      return {
        html,
        cards: captured.cards,
        captureAttempted: captured.captureAttempted,
        ...(captured.captureNote === undefined ? {} : { captureNote: captured.captureNote }),
      }
    }).pipe(
      Effect.onExit(() =>
        Effect.promise(async () => {
          await page?.close().catch(() => undefined)
        })
      )
    )
  }

  const readRendered = (
    url: string,
    opts?: RenderedFetchOptions
  ): Effect.Effect<string, FetchError> => readPage(url, opts).pipe(Effect.map((read) => read.html))

  return {
    fetchHtml: (url) => readRendered(url),
    fetchRendered: (url, opts) => readRendered(url, opts),
    fetchRenderedCards: (url, opts) => readPage(url, opts),
    close,
  }
}
