// Tier 2 — headless Chromium via Playwright (docs/plan/haqita-integration.md
// §2): Lotte sits behind Imperva Incapsula, and a real browser executing the
// challenge usually passes regardless of datacenter IP. The browser seam is
// an injectable launcher so tests run with a fake and the playwright-core
// import stays lazy — the plain-tier Superindo path never loads it, and the
// test suite needs no chromium install.

import { Effect } from 'effect'

import type { StoreConfig } from '../config.js'
import { proxyEvidenceLabel, storeEscalationProxyUrl, storeProxyUrl } from '../config.js'
import { WARNING_CAP, clampToCodePoint } from '../publish/payload.js'
import { isPermanentClientStatus, withRetries } from '../util/retry.js'
import { BrowserTierRequired, FetchError, FetchHttpStatus, FetchTransport } from './errors.js'
import {
  browserChallengeKind,
  challengeSelfResolves as fingerprintSelfResolves,
  challengeServedArticle,
  type ChallengeKind as SharedChallengeKind,
} from './challenge.js'
import {
  DEFAULT_CAPTURE_BUDGET_MS,
  DEFAULT_CAPTURE_MAX_BYTES,
  DEFAULT_CAPTURE_MAX_CARDS,
  DEFAULT_CAPTURE_QUALITY,
  captureCardShots,
  cardImagesComplete,
  type CardCapture,
  type CardCaptureOptions,
} from './card-capture.js'

/** Per-card timeouts: a stuck card must not hold the page open. */
const CAPTURE_SCROLL_TIMEOUT_MS = 5_000
const CAPTURE_SCREENSHOT_TIMEOUT_MS = 10_000

/**
 * The transport evidence one navigation observed (issue #133): the last
 * response's status, content-type and bounded redirect tail. A blocked-day
 * log must name WHICH wall served the empty page, so the tier carries what
 * it saw instead of leaving the plugin to guess from the body alone.
 */
export interface NavigationResponse {
  /** Effective HTTP status of the last response; null when unobservable. */
  status: number | null
  /** The last response's content-type header; null when absent/unobservable. */
  contentType: string | null
  /**
   * The redirect chain's bounded tail, final URL last ("a → b"); null when
   * the tier observed no redirect.
   */
  redirects: string | null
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
  /**
   * The navigation's transport evidence (issue #133), when the page
   * implementation could observe it. Absent = unobservable (a test fake, or
   * a navigation Playwright could not attach a response to) — the blocked-day
   * evidence block degrades to body-only markers instead of inventing a status.
   */
  nav?: NavigationResponse
}

/**
 * The redirect chain tail's bound in the evidence (issue #133): the
 * login-flow hop is the evidence, the long query string in front of it is
 * not — keep the tail's last characters, mark the cut with an ellipsis.
 */
const REDIRECT_TAIL_MAX_CHARS = 240

/** One browser tab: navigate, wait for rendered anchors, read content. */
export interface BrowserPage {
  /**
   * Navigate and wait for domcontentloaded. Returns the navigation's
   * observed response (issue #133) when the implementation can see one;
   * void = unobservable (a test fake), which the evidence block reports as
   * an unknown status rather than a fabricated one.
   */
  goto(url: string, timeoutMs: number): Promise<NavigationResponse | void>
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
  /**
   * The Tier-3 ESCALATION session's launcher (issue #179 follow-up): the
   * fresh-session transport a timed-out navigation may re-attempt through
   * the store's Tier-3 source. Default: when the caller PINNED a `launcher`
   * (the pipeline test harness — test hermeticity), the escalation rides the
   * same pinned transport; otherwise a real Playwright launch on
   * `storeEscalationProxyUrl(store)`, built only when a Tier-3 source is
   * configured (no source = nothing to engage = no escalation).
   */
  escalationLauncher?: BrowserLauncher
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

/**
 * The browser tier's Incapsula check, NAMED for evidence consumers
 * (issue #133). Issue #25 moved the fingerprint into the shared verdict
 * table (challenge.ts) with the same size gate — the plain tier now reads
 * Lotte HTML (order.lottemart.co.id) — but this local check still runs FIRST
 * on identical evidence (challengeKind below), so browser behavior is
 * unchanged and evidence code that names WHICH wall served an empty page
 * keeps importing this instead of re-deriving the fingerprint.
 */
export function incapsulaChallengeKind(html: string): 'Incapsula' | null {
  return looksLikeIncapsulaChallenge(html) ? 'Incapsula' : null
}

type ChallengeKind = 'Incapsula' | SharedChallengeKind

/**
 * Names the bot challenge an HTML body carries, or null when it looks
 * clean. The browser-local Incapsula check runs first (same markers, same
 * 10 KB size gate the shared verdict table's row has carried since issue
 * #25 — healthy Lotte pages embed the protection script, so size is the
 * verdict boundary). The shared fingerprints then walk the canonical table
 * (issue #15 B1): each row carries the shape gate the FETCH tiers demand
 * (issue #12 A1 made it ONE gate, read by this tier and the plain tier
 * alike), so the TSP entry still demands the markers-AND-no-title
 * interstitial shape — its ~46 KB script-only page is over the Incapsula
 * gate, and a healthy page carrying a TSP beacon must never read as a
 * challenge — while the F5 policy block (issue #13) needs NO shape gate:
 * its "Request Rejected"/"Your support ID is" conjunction is block-template
 * text F5 never emits on a healthy response. The named kind flows into the
 * logs and the Tier-3 verdict so the operator sees WHICH gate blocked the
 * egress.
 */
function challengeKind(html: string): ChallengeKind | null {
  if (looksLikeIncapsulaChallenge(html)) return 'Incapsula'
  return browserChallengeKind(html)
}

/**
 * Whether the named gate gets the settle window (issue #15 C1: OPT-IN).
 * The Incapsula check above matches the shared table's row (issue #25,
 * `selfResolves: true` — its JS sets cookies and reloads after
 * domcontentloaded, exactly what this tier always assumed); the shared
 * fingerprints must declare `selfResolves` in the verdict table, and a kind
 * in neither place defaults to NO settle burn — the old blacklist
 * (`kind !== 'F5 policy block'`) granted every future kind the window by
 * default, the exact burn a verdict-style gate (no script, nothing to
 * self-resolve) must never take.
 */
function challengeSelfResolves(kind: ChallengeKind): boolean {
  return kind === 'Incapsula' || fingerprintSelfResolves(kind)
}

/**
 * The browser-local Incapsula article (issue #15 S2). The shared row now
 * declares "an" too (issue #25); the local constant stays so this tier's
 * escalation copy never depends on the table's phrasing for the one kind it
 * checks before the table.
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
 * The escalation trigger class (issue #179 follow-up): a NAVIGATION-phase
 * transport failure whose cause is a navigation timeout — Playwright's
 * TimeoutError family (`goto: Timeout 30000ms exceeded`, the two consecutive
 * yogya nightly failures). The phase marker keeps every other transport
 * shape out: anchor-wait and content-read failures carry no `phase`, and a
 * non-timeout navigation failure (a reset connection) is not a timeout —
 * none of them escalate, so the trigger stays exactly the class the two
 * nightlies died of.
 */
function isNavigationTimeout(error: FetchError): error is FetchTransport {
  return (
    error instanceof FetchTransport &&
    error.phase === 'navigation' &&
    error.cause instanceof Error &&
    error.cause.name === 'TimeoutError'
  )
}

/**
 * The typed-failure evidence line's budget (thermos B1 on #202):
 * `String(TaggedError)` prefixes the tag — `FetchTransport: `, 16 chars —
 * and the run report's copy is `truncateFailureMessage(String(error))`: a
 * head-kept cut at the contract's 500 cap. A line composed to the full
 * `WARNING_CAP` therefore loses its last 17 chars in the report — exactly
 * the `proxy=` attribution tail the line exists to carry. Every typed
 * failure line the escalation composes budgets against the cap MINUS the tag
 * prefix, and the (unbounded, Playwright-call-log-shaped) head is clamped
 * FIRST, so note and tail survive `String(error)` on the worst-case night.
 * Priority under the budget: tail (attribution) > note (the escalation
 * outcome) > head (the original failure's own words) — the inverse of
 * `boundedWarningLine`, whose head is bounded by construction.
 */
const FAILURE_TAG_PREFIX = 'FetchTransport: '
const FAILURE_LINE_CAP = WARNING_CAP - FAILURE_TAG_PREFIX.length
/** Room reserved for the escalation's own error text when the head runs long. */
const FAILURE_DETAIL_RESERVE = 120

function boundedFailureLine(head: string, note: string, detail: string, tail: string): string {
  const headRoom = Math.max(
    1,
    FAILURE_LINE_CAP - tail.length - note.length - FAILURE_DETAIL_RESERVE
  )
  const headLine = clampToCodePoint(head, headRoom)
  // ' (' + ')' wrap the detail; the room check keeps both brackets attachable.
  const detailRoom = FAILURE_LINE_CAP - tail.length - note.length - headLine.length - 4
  const detailLine =
    detail.length > 0 && detailRoom > 0 ? ` (${clampToCodePoint(detail, detailRoom)})` : ''
  return `${headLine}${note}${detailLine}${tail}`
}

/**
 * The proxy option Chromium gets (issue #130): Chromium's --proxy-server
 * cannot carry credentials, and playwright-core strips userinfo from
 * `proxy.server` before it builds the flag — a credentialed URL passed
 * verbatim would silently lose its auth and 407 at the proxy. So a
 * credentialed proxy URL splits here: the origin rides `server`, the
 * userinfo becomes the username/password Playwright answers the proxy's
 * auth challenges with. A URL without userinfo passes through untouched.
 */
export function chromiumProxyOptions(proxyUrl: string): {
  server: string
  username?: string
  password?: string
} {
  try {
    const url = new URL(proxyUrl)
    if (!url.username) return { server: proxyUrl }
    return {
      server: `${url.protocol}//${url.host}`,
      username: decodeURIComponent(url.username),
      ...(url.password ? { password: decodeURIComponent(url.password) } : {}),
    }
  } catch {
    // Not parseable as a URL — hand it over as-is and let the launch fail
    // with Playwright's own diagnosis.
    return { server: proxyUrl }
  }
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
        ...(options.proxyUrl ? { proxy: chromiumProxyOptions(options.proxyUrl) } : {}),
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
            async goto(url: string, timeoutMs: number): Promise<NavigationResponse> {
              const response = await page.goto(url, {
                waitUntil: 'domcontentloaded',
                timeout: timeoutMs,
              })
              if (response === null) {
                return { status: null, contentType: null, redirects: null }
              }
              // Redirect chain (issue #133): response.request() is the FINAL
              // request; redirectedFrom() walks it backwards to the first
              // hop. Bounded to the tail — a login-flow redirect's URLs are
              // the evidence, the leading query-string noise is not.
              const chain = [response.url()]
              let request = response.request()
              while (request.redirectedFrom() !== null) {
                request = request.redirectedFrom()!
                chain.unshift(request.url())
              }
              const joined = chain.join(' → ')
              return {
                status: response.status(),
                contentType: response.headers()['content-type'] ?? null,
                redirects:
                  joined.length <= REDIRECT_TAIL_MAX_CHARS
                    ? joined
                    : `…${joined.slice(-REDIRECT_TAIL_MAX_CHARS)}`,
              }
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
  /**
   * Per-wait timeout for `waitForSelector` (issue #114). Unset = the fetcher's
   * navigation timeout (30 s by default). Callers use it for an anchor a page
   * may legitimately never render: Alfamart caps its optional product anchor
   * at 9 s, because an empty campaign otherwise burns the whole 30 s window
   * waiting for a DOM the plugin reads anyway (5/7 QA pages paid ~30.7 s each
   * vs 8.5 s for a healthy page). The navigation timeout itself is unchanged.
   */
  waitForSelectorTimeoutMs?: number
  /**
   * Observation sink for the anchor wait (issue #114 review A2). Reports
   * whether the wait resolved or hit its timeout, and how long it spent, so a
   * plugin can carry "this DOM may be incomplete" in its status signal instead
   * of presenting a capped read as a site verdict. Called once per attempt (a
   * retried attempt reports again; the last outcome is what the DOM reflects);
   * a strict wait reports only a resolution — a failure propagates as usual.
   */
  onWait?: (outcome: AnchorWaitOutcome) => void
}

/** The outcome of one anchor wait, reported to `RenderedFetchOptions.onWait`. */
export interface AnchorWaitOutcome {
  selector: string
  /** True when the wait hit its timeout (an optional wait still reads the DOM). */
  timedOut: boolean
  /** Wall time the wait spent, ms. */
  waitedMs: number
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
  /**
   * The escalation egress (issue #179 follow-up): the store's Tier-3 source
   * composed on the ESCALATION session id (a fresh residential IP vs the
   * primary's, config.ts) — the transport a timed-out navigation re-attempts
   * through. A caller that pinned `launcher` owns the whole transport choice
   * (the pipeline test harness must never boot real chromium from an
   * escalation), so the pinned launcher rides for the escalation too;
   * otherwise the default is a real launch on the escalation source — built
   * only when a source is configured; with no source there is nothing to
   * engage and the escalation never runs.
   */
  const escalationProxyUrl = storeEscalationProxyUrl(store)
  const escalationLauncher =
    options.escalationLauncher ??
    (options.launcher !== undefined
      ? options.launcher
      : escalationProxyUrl !== undefined
        ? playwrightLauncher({ proxyUrl: escalationProxyUrl })
        : undefined)
  /**
   * The escalation engages only when BOTH exist: a Tier-3 source (the
   * egress to engage) and a launcher for it. The env evidence lines still
   * name the unengaged state (`proxy=none (YOGYA_APIFY_KEY or
   * YOGYA_PROXY_URL unset)`) — env NAMES only, never values.
   */
  const canEscalate = escalationProxyUrl !== undefined && escalationLauncher !== undefined

  let session: BrowserSession | undefined
  let escalationSession: BrowserSession | undefined
  let closing: Promise<void> | undefined
  /**
   * Idempotent session close (issue #54): the deadline abort handler, the
   * page finalizer and the store finalizer can all race to close one session.
   * The first call owns the close; later calls await the same promise. The
   * escalation session closes with the same discipline (issue #179
   * follow-up): whichever exit the store takes, neither session outlives the
   * fetcher.
   */
  const close = async (): Promise<void> => {
    if (closing) return closing
    const current = session
    const currentEscalation = escalationSession
    session = undefined
    escalationSession = undefined
    closing = (async () => {
      try {
        await current?.close()
      } catch {
        // A close failure must never fail an already-completed store run.
      }
      try {
        await currentEscalation?.close()
      } catch {
        // Same discipline for the escalation session.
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
  /**
   * The escalation session (issue #179 follow-up): lazily launched on the
   * first escalated navigation, ONE per store run (every escalated page
   * shares it — bounded launches), closed by the fetcher's close() backstop.
   */
  const ensureEscalationSession = async (): Promise<BrowserSession> => {
    if (!escalationSession) {
      log(
        `[browser] launching the Tier-3 escalation session for ${store.slug} ` +
          `[proxy=${proxyEvidenceLabel(store)}]`
      )
      escalationSession = await escalationLauncher!.launch()
    }
    return escalationSession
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
    // The LAST attempt's observed response (issue #133): each retry
    // overwrites it, so the value that survives is the one matching the
    // returned DOM. Undefined when the page cannot observe one.
    let navMeta: NavigationResponse | undefined
    // The Tier-3 escalation state (issue #179 follow-up): the escalation
    // runs at most ONCE per page fetch (the trigger below is the
    // navigation-timeout class, and this flag can never re-arm), its tab is
    // closed with this request's exit, and its success hands the escalated
    // DOM to the capture leg below.
    let escalated = false
    let escalationPage: BrowserPage | undefined
    /**
     * The per-navigation read shared by the primary session and the
     * escalation session (issue #179 follow-up): goto → anchor wait →
     * content → challenge settle → typed verdict. ONE definition — the
     * escalation re-runs the exact primary semantics (same timeout, same
     * settle window, same verdict shapes) rather than a drifted copy; the
     * only caller-side difference is the number of attempts (the primary
     * rides `withRetries`, the escalation is one shot).
     */
    const navigateAndRead = (
      target: BrowserPage,
      navUrl: string,
      readOpts?: RenderedFetchOptions
    ): Effect.Effect<string, FetchError> =>
      Effect.gen(function* () {
        const readContent = (): Effect.Effect<string, FetchTransport> =>
          Effect.tryPromise({
            try: () => target.content(),
            catch: (cause: unknown) =>
              new FetchTransport({
                url: navUrl,
                cause,
                message: `Content read failed for ${navUrl}: ${String(cause)}`,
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
        const nav = yield* Effect.tryPromise({
          try: async () => (await target.goto(navUrl, timeoutMs)) ?? null,
          catch: (cause: unknown) =>
            new FetchTransport({
              url: navUrl,
              cause,
              // The navigation phase marker (issue #179 follow-up): what the
              // transport-timeout escalation keys on. Anchor waits and
              // content reads below stay unmarked — they are not
              // navigations.
              phase: 'navigation',
              message: `Navigation failed for ${navUrl}: ${String(cause)}`,
            }),
        })
        if (nav !== null) navMeta = nav
        const waitForSelector = readOpts?.waitForSelector
        if (waitForSelector) {
          // Issue #114: a caller may cap the anchor wait below the
          // navigation timeout (an anchor a page legitimately never renders).
          const waitTimeoutMs = readOpts?.waitForSelectorTimeoutMs ?? timeoutMs
          // Issue #114 review A2: the caller observes the wait outcome, so a
          // capped read can be recorded as "the DOM may be incomplete"
          // instead of a site verdict. One report per attempt.
          const waitStartedAt = Date.now()
          const reportWait = (timedOut: boolean) =>
            Effect.sync(() =>
              readOpts?.onWait?.({
                selector: waitForSelector,
                timedOut,
                waitedMs: Date.now() - waitStartedAt,
              })
            )
          const anchoredWait = Effect.tryPromise({
            try: () => target.waitFor(waitForSelector, waitTimeoutMs),
            catch: (cause: unknown) =>
              new FetchTransport({
                url: navUrl,
                cause,
                message:
                  `Rendered anchor "${waitForSelector}" never appeared for ${navUrl} ` +
                  `within ${waitTimeoutMs}ms: ${String(cause)}`,
              }),
          })
          // An optional wait (issue #360) swallows the anchor timeout per
          // attempt — log and read the DOM as-is so the caller's zero-card
          // machinery decides the page's fate; a swallowed wait never
          // re-enters the retry ladder, while the navigation failures
          // above still retry as today. The log names the underlying
          // failure, not just the window: a mid-wait navigation or closed
          // target must not read as a full-window timeout.
          yield* readOpts?.waitForSelectorOptional
            ? anchoredWait.pipe(
                Effect.tap(() => reportWait(false)),
                Effect.catchIf(
                  () => true,
                  (error) =>
                    reportWait(true).pipe(
                      Effect.andThen(
                        Effect.sync(() =>
                          log(
                            `[browser ${navUrl}] anchor "${waitForSelector}" did not appear ` +
                              `within ${waitTimeoutMs}ms — reading the DOM as-is ` +
                              `(optional wait): ${String(error.cause)}`
                          )
                        )
                      )
                    )
                )
              )
            : anchoredWait.pipe(Effect.tap(() => reportWait(false)))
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
            `[browser ${navUrl}] ${firstKind} interstitial — waiting up to ` +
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
            url: navUrl,
            message:
              `Browser tier ${settleNote} for ${navUrl} — ` +
              'Tier 3 (per-store proxy) is required for this egress IP',
          })
        }
        return response
      })
    /**
     * The bounded Tier-3 escalation (issue #179 follow-up): the
     * navigation-timeout class above never produced HTML, so the challenge
     * ladder's verdict — the only trigger the Tier-3 decision had — could
     * not fire on it, and a hub whose egress wedges fails as a plain
     * transport error forever. When the retry ladder spends itself on a
     * navigation timeout, this re-attempts the page ONCE on the escalation
     * session (the store's Tier-3 source, a fresh per-run session id — a
     * genuinely different egress, not a third identical retry). Evidence
     * lines carry the env-NAME-only `proxy=` label (proxyEvidenceLabel — the
     * #133 discipline; the composed URL and the key never appear); a
     * still-failing escalation re-fails TODAY'S typed transport error
     * (fail-loud, no new swallowing), enriched with the escalation outcome;
     * a persisting-challenge verdict from the escalation session propagates
     * typed as-is (the store loop's blocked mapping names the env var). The
     * escalation itself never loops: one navigation, one page, this flag.
     */
    const escalateNavigation = (original: FetchTransport): Effect.Effect<string, FetchError> =>
      Effect.gen(function* () {
        // Env NAMES only — the label the escalation's evidence lines carry,
        // read through the same precedence the fetch tiers compose from
        // (#199's hoisted seam).
        const label = `proxy=${proxyEvidenceLabel(store)}`
        if (!canEscalate) {
          // No Tier-3 source to engage: today's typed transport failure with
          // the evidence line naming WHY nothing escalated. The composition
          // budgets for the String() tag prefix (thermos B1 on #202), so the
          // report copy keeps the attribution tail on the worst-case night.
          return yield* new FetchTransport({
            url,
            cause: original.cause,
            phase: 'navigation',
            message:
              clampToCodePoint(
                original.message,
                Math.max(1, FAILURE_LINE_CAP - ` [${label}]`.length)
              ) + ` [${label}]`,
          })
        }
        log(
          `[browser ${url}] navigation timed out after the retry ladder — one bounded ` +
            `Tier-3 escalation attempt follows [${label}]`
        )
        const attempt = Effect.gen(function* () {
          const session = yield* Effect.tryPromise({
            try: () => ensureEscalationSession(),
            catch: (cause: unknown) =>
              new FetchTransport({
                url,
                cause,
                message: `Escalation browser launch failed for ${store.slug}: ${String(cause)}`,
              }),
          })
          const opened = yield* Effect.tryPromise({
            try: () => session.newPage(),
            catch: (cause: unknown) =>
              new FetchTransport({
                url,
                cause,
                message: `Escalation new page failed for ${url}: ${String(cause)}`,
              }),
          })
          escalationPage = opened
          return yield* navigateAndRead(opened, url, opts)
        })
        const html = yield* attempt.pipe(
          // A persisting challenge ON the escalation egress re-fails here
          // UNCAUGHT (the predicate excludes it): it stays the Tier-3 verdict
          // the store loop maps to `blocked` (the proxy could not clear it) —
          // typed, never swallowed. Everything else the escalation failed
          // with maps to TODAY'S typed failure (same tag, same original
          // cause), enriched with the escalation outcome and the env-name
          // attribution. The tail-carrying clamp keeps the label on the line
          // whatever the escalation's own message did.
          Effect.catchIf(
            (escError): escError is Exclude<FetchError, BrowserTierRequired> =>
              !(escError instanceof BrowserTierRequired),
            (escError) =>
              Effect.fail(
                new FetchTransport({
                  url,
                  cause: original.cause,
                  phase: 'navigation',
                  // The tail-carrying budget (thermos B1 on #202): the line
                  // fits `String(error)` — tag prefix included — so the run
                  // report's head-kept truncation never cuts the attribution.
                  message: boundedFailureLine(
                    original.message,
                    ' — the Tier-3 escalation navigation also failed',
                    escError.message,
                    ` [${label}]`
                  ),
                })
              )
          ),
          // Success marks the escalation before the exit hook runs, so the
          // escalation tab survives for the capture leg below (it reads the
          // DOM the fetch actually returned) and closes with this read's
          // onExit; on failure the tab closes right here.
          Effect.tap(() => Effect.sync(() => (escalated = true))),
          Effect.onExit(() =>
            Effect.promise(async () => {
              if (!escalated) {
                await escalationPage?.close().catch(() => undefined)
                escalationPage = undefined
              }
            })
          )
        )
        log(`[browser ${url}] Tier-3 escalation navigation succeeded [${label}]`)
        return html
      })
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
      const html = yield* withRetries(navigateAndRead(page!, url, opts), {
        retries,
        backoffMs,
        sleep,
        log,
        context: `browser ${url}`,
        isFatal: (error) =>
          error instanceof BrowserTierRequired ||
          (error instanceof FetchHttpStatus && isPermanentClientStatus(error.status)),
      }).pipe(
        // Issue #179 follow-up: when the retry ladder spends itself on a
        // navigation TIMEOUT (the class whose failures never reach the
        // challenge-verdict trigger below — no HTML, no verdict, no Tier-3
        // turn), the page gets ONE bounded escalation attempt on the Tier-3
        // session before the typed failure surfaces.
        Effect.catchIf(isNavigationTimeout, (error) => escalateNavigation(error))
      )
      // Card capture (issue #29) is BEST-EFFORT and runs after the retried
      // navigation+wait+challenge block, on the page the returned DOM came
      // from — the primary tab normally, the escalation tab when the
      // Tier-3 escalation saved the fetch (issue #179 follow-up; that tab
      // stays open until this read's exit below, exactly so the crops match
      // the escalated DOM): the crops are evidence, so a capture failure
      // must never fail an otherwise healthy fetch — it becomes a note and
      // the plugin keeps today's page-URL evidence for that page. A page
      // implementation without capture support (test fakes, a plain path)
      // simply reports no cards.
      const capture = opts?.capture
      const domPage = escalated && escalationPage !== undefined ? escalationPage : page!
      const captureFn = capture ? domPage.captureCards?.bind(domPage) : undefined
      if (!capture || !captureFn) {
        return { html, cards: [] as CardCapture[], ...(navMeta ? { nav: navMeta } : {}) }
      }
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
        ...(navMeta ? { nav: navMeta } : {}),
      }
    }).pipe(
      Effect.onExit(() =>
        Effect.promise(async () => {
          await page?.close().catch(() => undefined)
          // The escalation tab (issue #179 follow-up): still open when the
          // escalation succeeded (the capture leg read it), never left
          // behind on any exit.
          await escalationPage?.close().catch(() => undefined)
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
