// Shared test helpers.

import { Cause, Effect, Exit } from 'effect'

import type {
  BrowserLauncher,
  BrowserPage,
  CardCapture,
  CardCaptureOptions,
} from '../src/fetch/browser.js'
import type { FetchContext } from '../src/stores/types.js'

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
      >
    >
): FetchContext & { warnings: string[] } {
  const warnings: string[] = []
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
    warnings,
  }
}

/**
 * Fake Tier-2 launcher: every navigation resolves to `html` — or, given a
 * record, to the entry whose key the URL includes (issue #322: the Alfamart
 * pipeline test serves the /promo listing vs /promo/{slug} detail pages).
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
  html: string | Record<string, string>,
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
