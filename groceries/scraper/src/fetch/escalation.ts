// The Tier-3 escalation machinery (issue #179 follow-up), extracted from
// browser.ts (#203): the navigation-timeout trigger predicate, the per-run
// escalation session (a PROMISE-backed launch-once guard — #202 review C3),
// and the bounded one-shot escalation navigation. The mutable state the two
// legs share (whether the escalation saved the fetch, its tab, the
// navigation's observed response) is RETURNED explicitly from
// escalateNavigation as a NavigationRead — browser.ts threads it into the
// capture leg; the only hidden state here is the per-run session memo inside
// createEscalationSessions's closure.

import { Effect } from 'effect'

import type { StoreConfig } from '../config.js'
import { proxyEvidenceLabel } from '../config.js'
import { boundedFailureLine, clampToCodePoint, FAILURE_LINE_CAP } from '../publish/payload.js'
import { BrowserTierRequired, type FetchError, FetchTransport } from './errors.js'
import type {
  BrowserLauncher,
  BrowserPage,
  BrowserSession,
  NavigationResponse,
  RenderedFetchOptions,
} from './browser.js'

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
export function isNavigationTimeout(error: FetchError): error is FetchTransport {
  return (
    error instanceof FetchTransport &&
    error.phase === 'navigation' &&
    error.cause instanceof Error &&
    error.cause.name === 'TimeoutError'
  )
}

/**
 * One navigation's read plus the leg state the primary and escalation legs
 * share, threaded EXPLICITLY (#203 — the pre-refactor code parked it in
 * readPage closure locals the extracted escalation wrote into): `nav` is the
 * evidence the caller persists, and `escalated`/`page` mark the reads the
 * ESCALATION leg produced — its tab stays open for the capture leg and the
 * caller's exit hook closes it. A failed escalation never returns: it closes
 * its tab before the failure surfaces, so `page` is set only on reads whose
 * DOM actually lives on it.
 */
export interface NavigationRead {
  /** The rendered DOM the read returned. */
  html: string
  /** The navigation's observed response, when the page could observe one. */
  nav: NavigationResponse | undefined
  /** True only when THIS read came from the Tier-3 escalation leg. */
  escalated: boolean
  /** The escalation tab, open only on an escalated (successful) read. */
  page: BrowserPage | undefined
}

/** The per-run escalation session source (one session per store run). */
export interface EscalationSessions {
  /**
   * The Tier-3 escalation session (issue #179 follow-up): lazily launched on
   * the first escalated navigation, ONE per store run (every escalated page
   * shares it — bounded launches), closed by the fetcher's close() backstop
   * (which grabs-and-clears via takeSession).
   */
  ensureEscalationSession(): Promise<BrowserSession>
  /**
   * Grab and clear the memoized session — the fetcher's close discipline:
   * whichever exit the store takes, the escalation session does not outlive
   * the fetcher. Undefined when the escalation never launched.
   */
  takeSession(): BrowserSession | undefined
}

/**
 * The per-run escalation session memo (the ONE hidden state the #203
 * extraction keeps, per its brief — everything else flows through explicit
 * returns). The launch-once guard is PROMISE-backed (#202 review C3): the
 * memo stores the LAUNCH PROMISE, so two concurrent first escalations share
 * one launch. The pre-refactor guard could not — it assigned `await
 * launcher.launch()` to the memo, and both concurrent callers saw the same
 * undefined memo before either assignment landed, double-launched, and the
 * losing session leaked (nothing held it for close). A settled launch
 * releases the promise guard and memoizes the session; a FAILED launch
 * releases the guard without memoizing, so the next escalation retries the
 * launch exactly like the pre-refactor memo did.
 */
export function createEscalationSessions(options: {
  store: StoreConfig
  /**
   * The Tier-3 session's launcher. Undefined when the store has no
   * escalation egress or launcher (the `canEscalate` gate in browser.ts) —
   * ensureEscalationSession is only reachable behind that gate, same
   * precondition the pre-refactor closure's `escalationLauncher!` read had.
   */
  escalationLauncher: BrowserLauncher | undefined
  log: (message: string) => void
}): EscalationSessions {
  const { store, escalationLauncher, log } = options
  let session: BrowserSession | undefined
  let launching: Promise<BrowserSession> | undefined
  return {
    ensureEscalationSession(): Promise<BrowserSession> {
      if (session) return Promise.resolve(session)
      if (!launching) {
        log(
          `[browser] launching the Tier-3 escalation session for ${store.slug} ` +
            `[proxy=${proxyEvidenceLabel(store)}]`
        )
        launching = escalationLauncher!.launch().then(
          (launched) => {
            session = launched
            launching = undefined
            return launched
          },
          (cause) => {
            launching = undefined
            throw cause
          }
        )
      }
      return launching
    },
    takeSession(): BrowserSession | undefined {
      const current = session
      session = undefined
      return current
    },
  }
}

/**
 * The bounded Tier-3 escalation (issue #179 follow-up): the
 * navigation-timeout class never produced HTML, so the challenge ladder's
 * verdict — the only trigger the Tier-3 decision had — could not fire on it,
 * and a hub whose egress wedges fails as a plain transport error forever.
 * When the retry ladder spends itself on a navigation timeout, this
 * re-attempts the page ONCE on the escalation session (the store's Tier-3
 * source, a fresh per-run session id — a genuinely different egress, not a
 * third identical retry). Evidence lines carry the env-NAME-only `proxy=`
 * label (proxyEvidenceLabel — the #133 discipline; the composed URL and the
 * key never appear); a still-failing escalation re-fails TODAY'S typed
 * transport error (fail-loud, no new swallowing), enriched with the
 * escalation outcome; a persisting-challenge verdict from the escalation
 * session propagates typed as-is (the store loop's blocked mapping names the
 * env var). The escalation itself never loops: one navigation, one page.
 *
 * The legs' shared state comes back EXPLICITLY (#203): the returned
 * NavigationRead carries the escalated DOM, the navigation's observed
 * response, and — on success only — the OPEN escalation tab (`page`) the
 * caller's capture leg reads and exit hook closes. A failed escalation
 * closes its own tab before the mapped failure surfaces (the onError
 * below), so the caller never holds a dead tab.
 */
export function escalateNavigation(deps: {
  store: StoreConfig
  url: string
  opts?: RenderedFetchOptions
  original: FetchTransport
  /** The canEscalate gate (a Tier-3 source AND a launcher both exist). */
  canEscalate: boolean
  ensureEscalationSession: () => Promise<BrowserSession>
  /** The shared per-navigation read — ONE definition, no drifted copy. */
  navigateAndRead: (
    target: BrowserPage,
    navUrl: string,
    readOpts?: RenderedFetchOptions
  ) => Effect.Effect<NavigationRead, FetchError>
  log: (message: string) => void
}): Effect.Effect<NavigationRead, FetchError> {
  const { store, url, opts, original, canEscalate, ensureEscalationSession, navigateAndRead, log } =
    deps
  return Effect.gen(function* () {
    // Env NAMES only — the label the escalation's evidence lines carry, read
    // through the same precedence the fetch tiers compose from (#199's
    // hoisted seam).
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
          clampToCodePoint(original.message, Math.max(1, FAILURE_LINE_CAP - ` [${label}]`.length)) +
          ` [${label}]`,
      })
    }
    log(
      `[browser ${url}] navigation timed out after the retry ladder — one bounded ` +
        `Tier-3 escalation attempt follows [${label}]`
    )
    // The tab this attempt opens: the failure path closes it (onError), the
    // success path hands it back OPEN inside the read (`page`) for the
    // caller's capture leg.
    let opened: BrowserPage | undefined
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
      const page = yield* Effect.tryPromise({
        try: () => session.newPage(),
        catch: (cause: unknown) =>
          new FetchTransport({
            url,
            cause,
            message: `Escalation new page failed for ${url}: ${String(cause)}`,
          }),
      })
      opened = page
      return yield* navigateAndRead(page, url, opts)
    })
    const read = yield* attempt.pipe(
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
      // Success marks the escalation IN THE READ ITSELF (`escalated: true`,
      // `page` handed back open) — the caller keeps the tab for the capture
      // leg (it reads the DOM the fetch actually returned) and closes it
      // with the read's exit hook. The `opened!` is safe by construction:
      // the map only runs after the attempt succeeded, and the attempt
      // assigns `opened` before navigateAndRead can yield.
      Effect.map((navRead) => ({ ...navRead, escalated: true, page: opened! })),
      // The failure path closes the tab right here, before the mapped
      // failure surfaces (the pre-refactor onExit's `if (!escalated)`
      // branch: a failed escalation never leaves its tab behind). The
      // success path skips this — the tab rides the returned read.
      Effect.onError(() =>
        Effect.promise(async () => {
          await opened?.close().catch(() => undefined)
        })
      )
    )
    log(`[browser ${url}] Tier-3 escalation navigation succeeded [${label}]`)
    return read
  })
}
