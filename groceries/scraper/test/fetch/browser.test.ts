// Tier-2 browser ladder tests — fake launcher, no chromium needed.

import { describe, expect, it, vi } from 'vite-plus/test'
import { Effect } from 'effect'

import {
  chromiumProxyOptions,
  createBrowserFetcher,
  type BrowserLauncher,
  type BrowserPage,
  type BrowserSession,
} from '../../src/fetch/browser.js'
import { BrowserTierRequired, FetchTransport } from '../../src/fetch/errors.js'
import { challengeHtml, exitError, f5BlockHtml } from '../helpers.js'
import type { StoreConfig } from '../../src/config.js'

const browserStore: StoreConfig = {
  slug: 'lotte-mart',
  name: 'Lotte Mart',
  kind: 'brochure',
  strategy: 'browser',
  region: 'jakarta',
  maxPages: 40,
}

/** Scripted launcher: each goto either throws (transport) or returns html. */
function scriptedLauncher(script: (string | Error)[]): {
  launcher: BrowserLauncher
  sessions: () => number
  gotos: () => number
  /** The per-navigation timeout the fetcher handed each goto, in call order. */
  gotoTimeouts: () => number[]
  closes: () => number
} {
  let sessions = 0
  let gotoCalls = 0
  const gotoTimeouts: number[] = []
  let pageCloses = 0
  return {
    launcher: {
      async launch(): Promise<BrowserSession> {
        sessions++
        let call = 0
        return {
          async newPage(): Promise<BrowserPage> {
            return {
              async goto(_url: string, timeoutMs: number) {
                gotoCalls++
                gotoTimeouts.push(timeoutMs)
                const step = script[Math.min(call, script.length - 1)]
                call++
                if (step instanceof Error) throw step
              },
              async waitFor() {},
              async content() {
                const step = script[Math.min(call - 1, script.length - 1)]
                return step instanceof Error ? '<html></html>' : step
              },
              async close() {
                pageCloses++
              },
            }
          },
          async close() {},
        }
      },
    },
    sessions: () => sessions,
    gotos: () => gotoCalls,
    gotoTimeouts: () => [...gotoTimeouts],
    closes: () => pageCloses,
  }
}

/** Launcher whose pages navigate fine but never render the wait anchor. */
function anchorlessLauncher(content: () => Promise<string>): BrowserLauncher {
  return {
    launch: async () => ({
      newPage: async () => ({
        goto: async () => {},
        waitFor: async () => {
          throw new Error('Timeout 30000ms exceeded')
        },
        content,
        close: async () => {},
      }),
      close: async () => {},
    }),
  }
}

describe('createBrowserFetcher', () => {
  it('returns rendered content through one lazily-launched session', async () => {
    const { launcher, sessions } = scriptedLauncher(['<html><body>promo listing</body></html>'])
    const fetcher = createBrowserFetcher(browserStore, {
      launcher,
      sleep: async () => {},
    })
    const html = await Effect.runPromise(
      fetcher.fetchHtml('https://www.lottemart.co.id/all-promo-mart')
    )
    expect(html).toContain('promo listing')
    const html2 = await Effect.runPromise(
      fetcher.fetchHtml('https://www.lottemart.co.id/all-promo-mart')
    )
    expect(html2).toContain('promo listing')
    // One session for the whole store run, tabs per request.
    expect(sessions()).toBe(1)
    await fetcher.close()
  })

  it('retries navigation failures as retryable transports', async () => {
    const { launcher } = scriptedLauncher([
      new Error('net::ERR_CONNECTION_RESET'),
      '<html><body>ok</body></html>',
    ])
    const fetcher = createBrowserFetcher(browserStore, {
      launcher,
      retries: 2,
      backoffMs: 1,
      sleep: async () => {},
    })
    const html = await Effect.runPromise(fetcher.fetchHtml('https://www.lottemart.co.id/'))
    expect(html).toContain('ok')
    await fetcher.close()
  })

  it('escalates to Tier 3 when the challenge persists through the settle window', async () => {
    const { launcher, gotos } = scriptedLauncher([
      '<html><script src="/_Incapsula_Resource?SWHDLEDF"></script></html>',
    ])
    const fetcher = createBrowserFetcher(browserStore, {
      launcher,
      retries: 3,
      backoffMs: 1,
      challengeSettleMs: 2_000,
      sleep: async () => {},
    })
    const failure = await Effect.runPromiseExit(fetcher.fetchHtml('https://www.lottemart.co.id/'))
    expect(failure._tag).toBe('Failure')
    expect(exitError(failure)).toMatchObject({ _tag: 'BrowserTierRequired' })
    // "an Incapsula challenge" is pinned here (issue #15 S2): the browser
    // tier reads the article from its own local constant for the kind it
    // checks before the shared table (the table's Incapsula row, issue #25,
    // declares "an" as well — the copies agree).
    expect((exitError(failure) as Error).message).toContain('an Incapsula challenge')
    // The challenge verdict is a Tier-3 decision, not a retry: one navigation
    // even though the settle window polled the page several times.
    expect(gotos()).toBe(1)
    await fetcher.close()
  })

  it('passes an interstitial that self-resolves within the settle window', async () => {
    // The Incapsula challenge JS sets the incap cookies and reloads AFTER
    // domcontentloaded — the first content() read races it. A page that
    // clears by a later poll must be served, not escalated to Tier 3.
    const interstitial = '<html><script src="/_Incapsula_Resource?SWHDLEDF"></script></html>'
    const real = '<html><body>promo listing</body></html>'
    let reads = 0
    const launcher: BrowserLauncher = {
      launch: async () => ({
        newPage: async () => ({
          goto: async () => {},
          waitFor: async () => {},
          content: async () => {
            reads++
            return reads <= 2 ? interstitial : real
          },
          close: async () => {},
        }),
        close: async () => {},
      }),
    }
    const fetcher = createBrowserFetcher(browserStore, {
      launcher,
      challengeSettleMs: 3_000,
      sleep: async () => {},
    })
    const html = await Effect.runPromise(fetcher.fetchHtml('https://www.lottemart.co.id/'))
    expect(html).toContain('promo listing')
    await fetcher.close()
  })

  it('a full-size page carrying the protection script is NOT a challenge', async () => {
    // Real Lotte pages embed _Incapsula_Resource on every page; only the
    // tiny interstitial is the challenge (bit us in review — marker-only
    // detection flagged every healthy page).
    const bigHealthy =
      '<html><head><script src="/_Incapsula_Resource?SWUDLSDL"></script></head><body>' +
      '<img src="/media/promo/page.jpg">'.repeat(500) +
      '</body></html>'
    const { launcher } = scriptedLauncher([bigHealthy])
    const fetcher = createBrowserFetcher(browserStore, { launcher, sleep: async () => {} })
    const html = await Effect.runPromise(fetcher.fetchHtml('https://www.lottemart.co.id/'))
    expect(html).toContain('promo/page.jpg')
    await fetcher.close()
  })

  it('escalates to Tier 3 when a Trend Micro TSP interstitial persists (issue #417)', async () => {
    // The Yogya regression: the TSP gate serves the script-only challenge
    // over HTTP 200. The settle window applies (same ladder as Incapsula)
    // and a persisting challenge escalates to the Tier-3 decision, naming
    // WHICH gate blocked the egress.
    const { launcher, gotos } = scriptedLauncher([challengeHtml()])
    const fetcher = createBrowserFetcher(browserStore, {
      launcher,
      retries: 3,
      backoffMs: 1,
      challengeSettleMs: 2_000,
      sleep: async () => {},
    })
    const failure = await Effect.runPromiseExit(fetcher.fetchHtml('https://www.yogyagroup.com/'))
    expect(failure._tag).toBe('Failure')
    expect(exitError(failure)).toMatchObject({ _tag: 'BrowserTierRequired' })
    const message = (exitError(failure) as Error).message
    expect(message).toContain('Trend Micro TSP')
    // The article now comes from the table row (issue #15 S2) — the TSP row
    // declares "a", so the wording is unchanged.
    expect(message).toContain('a Trend Micro TSP challenge')
    expect(gotos()).toBe(1)
    await fetcher.close()
  })

  it('a titled page carrying TSP markers is NOT a challenge (issue #417 shape gate)', async () => {
    // The TSP detection mode can beacon on a healthy page (like Lotte's
    // always-on protection script); the browser tier keys on the
    // markers-AND-no-title INTERSTITIAL shape, so a titled, content-bearing
    // page is served — never escalated.
    const healthyWithBeacon =
      '<html><head><title>Katalog Promosi — Yogya</title></head><body>' +
      '<script>window["bobcmn"]="beacon";</script>' +
      '<div id="katalog_promosi"><a href="/promo?id=1">k</a></div>' +
      '</body></html>'
    const { launcher } = scriptedLauncher([healthyWithBeacon])
    const fetcher = createBrowserFetcher(browserStore, {
      launcher,
      challengeSettleMs: 5_000,
      sleep: async () => {},
    })
    const html = await Effect.runPromise(fetcher.fetchHtml('https://www.yogyagroup.com/'))
    expect(html).toContain('katalog_promosi')
    await fetcher.close()
  })

  it('escalates an F5 policy block straight to Tier 3, no settle burn (issue #13)', async () => {
    // The 2026-11-05 drift: the edge now serves a fixed "Request Rejected"
    // policy block over HTTP 200. Unlike the TSP interstitial it HAS a
    // title and NO self-resolution script — waiting out the settle window
    // would poll an unchanging body for the full window before the same
    // escalation — so the verdict lands on the FIRST read: one navigation,
    // zero settle polls, no retry burn, and the block page never flows
    // through as content.
    const { launcher, gotos } = scriptedLauncher([f5BlockHtml()])
    const sleeps = vi.fn(async () => {})
    const fetcher = createBrowserFetcher(browserStore, {
      launcher,
      retries: 3,
      backoffMs: 1,
      challengeSettleMs: 8_000,
      sleep: sleeps,
    })
    const failure = await Effect.runPromiseExit(fetcher.fetchHtml('https://www.yogyagroup.com/'))
    expect(failure._tag).toBe('Failure')
    expect(exitError(failure)).toMatchObject({ _tag: 'BrowserTierRequired' })
    expect((exitError(failure) as Error).message).toContain('F5 policy block')
    expect((exitError(failure) as Error).message).toContain('never self-resolves')
    // One navigation (no retry ladder), and the settle window never ran
    // (no per-second polls) — the policy block escalated immediately.
    expect(gotos()).toBe(1)
    expect(sleeps).not.toHaveBeenCalled()
    await fetcher.close()
  })

  it('a mid-settle TSP-to-F5 swap reports the settle window it burned (issue #15 A1)', async () => {
    // The challenge's own reload can land on the F5 policy block: the
    // FIRST read is the TSP interstitial (self-resolving — the settle
    // window runs), every later read is the fixed block page. The
    // escalation must key on the first read's kind — wording re-derived
    // from the persisted F5 kind would claim "no settle window burned"
    // while the window HAD burned (the mirror inaccuracy of the pre-#13
    // message this ladder set out to fix).
    const interstitial = challengeHtml()
    let reads = 0
    const launcher: BrowserLauncher = {
      launch: async () => ({
        newPage: async () => ({
          goto: async () => {},
          waitFor: async () => {},
          content: async () => {
            reads++
            return reads === 1 ? interstitial : f5BlockHtml()
          },
          close: async () => {},
        }),
        close: async () => {},
      }),
    }
    const sleeps = vi.fn(async () => {})
    const fetcher = createBrowserFetcher(browserStore, {
      launcher,
      retries: 3,
      backoffMs: 1,
      challengeSettleMs: 2_000,
      sleep: sleeps,
    })
    const failure = await Effect.runPromiseExit(fetcher.fetchHtml('https://www.yogyagroup.com/'))
    expect(failure._tag).toBe('Failure')
    const error = exitError(failure)
    expect(error).toMatchObject({ _tag: 'BrowserTierRequired' })
    expect((error as Error).message).toContain('F5 policy block')
    // The settle window ran, and the message says so — never the
    // no-settle wording.
    expect((error as Error).message).toContain('waited 2000ms for self-resolution')
    expect((error as Error).message).not.toContain('no settle window burned')
    // The window really ran: the settle polls happened.
    expect(sleeps).toHaveBeenCalled()
    await fetcher.close()
  })

  it('the F5 escalation reads "an F5 policy block" (issue #15 B3)', async () => {
    // "F5" is vowel-initial when spoken (eff-five) — the escalation
    // message must not read "a F5".
    const { launcher } = scriptedLauncher([f5BlockHtml()])
    const fetcher = createBrowserFetcher(browserStore, { launcher, sleep: async () => {} })
    const failure = await Effect.runPromiseExit(fetcher.fetchHtml('https://www.yogyagroup.com/'))
    expect(failure._tag).toBe('Failure')
    const message = (exitError(failure) as Error).message
    expect(message).toContain('an F5 policy block')
    expect(message).not.toContain('a F5')
    await fetcher.close()
  })

  it('fails typed after exhausting navigation retries', async () => {
    const { launcher, closes } = scriptedLauncher([new Error('net::ERR_TIMED_OUT')])
    const fetcher = createBrowserFetcher(browserStore, {
      launcher,
      retries: 2,
      backoffMs: 1,
      sleep: async () => {},
    })
    const failure = await Effect.runPromiseExit(fetcher.fetchHtml('https://www.lottemart.co.id/'))
    expect(failure._tag).toBe('Failure')
    expect(exitError(failure)).toMatchObject({ _tag: 'FetchTransport' })
    // The tab is closed on the failure path too — its lifecycle is local to
    // the request that opened it, not the store-end session close.
    expect(closes()).toBe(1)
    await fetcher.close()
  })

  it('close() swallows launcher errors and never fails the run', async () => {
    const launcher: BrowserLauncher = {
      launch: async () => ({
        newPage: async () => {
          throw new Error('no tabs')
        },
        close: async () => {
          throw new Error('close boom')
        },
      }),
    }
    const fetcher = createBrowserFetcher(browserStore, { launcher, sleep: async () => {} })
    // Never launched (fetchHtml not called) — close on an unlaunched session.
    await expect(fetcher.close()).resolves.toBeUndefined()
    // And after a failed launch attempt, close still never throws.
    await Effect.runPromiseExit(fetcher.fetchHtml('https://www.lottemart.co.id/'))
    await expect(fetcher.close()).resolves.toBeUndefined()
  })

  it('a failed page read maps to FetchTransport, not a defect', async () => {
    const launcher: BrowserLauncher = {
      launch: async () => ({
        newPage: async () => ({
          goto: async () => {},
          waitFor: async () => {},
          content: async () => {
            throw new Error('detached frame')
          },
          close: async () => {},
        }),
        close: async () => {},
      }),
    }
    const fetcher = createBrowserFetcher(browserStore, {
      launcher,
      retries: 0,
      sleep: async () => {},
    })
    const failure = await Effect.runPromiseExit(fetcher.fetchHtml('https://www.lottemart.co.id/'))
    expect(failure._tag).toBe('Failure')
    expect(exitError(failure)).toBeInstanceOf(FetchTransport)
    await fetcher.close()
  })

  it('a strict anchor wait maps the timeout to FetchTransport (default, no flag)', async () => {
    // The listing wait and every waitForSelector call site without the flag
    // keep today's strictness: an anchor timeout rides the retry ladder and
    // fails the fetch when exhausted.
    const fetcher = createBrowserFetcher(browserStore, {
      launcher: anchorlessLauncher(async () => '<html><body>never read</body></html>'),
      retries: 0,
      backoffMs: 1,
      sleep: async () => {},
    })
    const failure = await Effect.runPromiseExit(
      fetcher.fetchRendered('https://alfagift.id/promo', {
        waitForSelector: 'a[href^="/promo/"]',
      })
    )
    expect(failure._tag).toBe('Failure')
    expect(exitError(failure)).toMatchObject({ _tag: 'FetchTransport' })
    await fetcher.close()
  })

  it('an optional anchor wait reads the DOM as-is instead of failing (issue #360)', async () => {
    // Alfamart teaser/event campaigns (e.g. /promo/UCOllect) hydrate with
    // ZERO product anchors forever — a strict wait kills the store as
    // FetchTransport before the plugin's zero-card warning branch (A4) can
    // decide. With the flag the timeout is swallowed per attempt: logged,
    // then the content is read anyway (one wait, no retry ladder — a
    // swallowed wait never re-enters it).
    const logs: string[] = []
    let waits = 0
    const launcher: BrowserLauncher = {
      launch: async () => ({
        newPage: async () => ({
          goto: async () => {},
          waitFor: async () => {
            waits++
            throw new Error('Timeout 30000ms exceeded')
          },
          content: async () => '<html><body>teaser shell, zero /p/ anchors</body></html>',
          close: async () => {},
        }),
        close: async () => {},
      }),
    }
    const fetcher = createBrowserFetcher(browserStore, {
      launcher,
      retries: 2,
      backoffMs: 1,
      sleep: async () => {},
      log: (message) => logs.push(message),
    })
    const html = await Effect.runPromise(
      fetcher.fetchRendered('https://alfagift.id/promo/UCOllect', {
        waitForSelector: 'a[href^="/p/"]',
        waitForSelectorOptional: true,
      })
    )
    expect(html).toContain('teaser shell')
    expect(waits).toBe(1)
    expect(
      logs.some(
        (line) =>
          line.includes('anchor "a[href^="/p/"]" did not appear within 30000ms') &&
          // The underlying wait failure is named too — a non-timeout cause
          // must not masquerade as a full-window timeout.
          line.includes('reading the DOM as-is (optional wait): Error: Timeout 30000ms exceeded')
      )
    ).toBe(true)
    await fetcher.close()
  })

  it('caps an optional anchor wait at the caller timeout (issue #114)', async () => {
    // Alfamart pays ~30.7 s per empty campaign page when the optional product
    // anchor wait inherits the 30 s navigation timeout; 9 s keeps a healthy
    // page's paint window (~1.4–2.2 s) several times over while bounding an
    // all-empty cycle. The fake records the timeout the fetcher hands the
    // page, so the cap is asserted on the wire, not on a constant.
    const waits: number[] = []
    const launcher: BrowserLauncher = {
      launch: async () => ({
        newPage: async () => ({
          goto: async () => {},
          waitFor: async (_selector: string, timeoutMs: number) => {
            waits.push(timeoutMs)
            throw new Error(`Timeout ${timeoutMs}ms exceeded`)
          },
          content: async () => '<html><body>teaser shell</body></html>',
          close: async () => {},
        }),
        close: async () => {},
      }),
    }
    const logs: string[] = []
    const outcomes: { selector: string; timedOut: boolean; waitedMs: number }[] = []
    const fetcher = createBrowserFetcher(browserStore, {
      launcher,
      retries: 2,
      backoffMs: 1,
      sleep: async () => {},
      log: (message) => logs.push(message),
    })
    const html = await Effect.runPromise(
      fetcher.fetchRendered('https://alfagift.id/promo/UCOllect', {
        waitForSelector: 'a[href^="/p/"]',
        waitForSelectorOptional: true,
        waitForSelectorTimeoutMs: 9_000,
        onWait: (outcome) => outcomes.push(outcome),
      })
    )
    expect(html).toContain('teaser shell')
    // The cap applies to the WAIT only — one swallowed wait, no retry ladder.
    expect(waits).toEqual([9_000])
    expect(
      logs.some((line) => line.includes('anchor "a[href^="/p/"]" did not appear within 9000ms'))
    ).toBe(true)
    // Review A2: the swallowed wait is REPORTED as a timeout, so a caller can
    // carry "this DOM may be incomplete" instead of a site verdict.
    expect(outcomes).toEqual([
      { selector: 'a[href^="/p/"]', timedOut: true, waitedMs: expect.any(Number) },
    ])
    expect(outcomes[0]!.waitedMs).toBeGreaterThanOrEqual(0)
    await fetcher.close()
  })

  it('reports a resolved anchor wait to the observer (issue #114 review A2)', async () => {
    const outcomes: { selector: string; timedOut: boolean; waitedMs: number }[] = []
    const launcher: BrowserLauncher = {
      launch: async () => ({
        newPage: async () => ({
          goto: async () => {},
          waitFor: async () => {},
          content: async () => '<html><body><a href="/p/x-1">Rp 1.000</a></body></html>',
          close: async () => {},
        }),
        close: async () => {},
      }),
    }
    const fetcher = createBrowserFetcher(browserStore, {
      launcher,
      retries: 2,
      backoffMs: 1,
      sleep: async () => {},
      log: () => {},
    })
    await Effect.runPromise(
      fetcher.fetchRendered('https://alfagift.id/promo/x', {
        waitForSelector: 'a[href^="/p/"]',
        onWait: (outcome) => outcomes.push(outcome),
      })
    )
    expect(outcomes).toEqual([
      { selector: 'a[href^="/p/"]', timedOut: false, waitedMs: expect.any(Number) },
    ])
    await fetcher.close()
  })

  it('an optional anchor wait still escalates challenge content to Tier 3', async () => {
    // The flag only downgrades the anchor timeout — the Incapsula verdict
    // after the content read stays fatal, exactly as on strict waits.
    const interstitial = '<html><script src="/_Incapsula_Resource?SWHDLEDF"></script></html>'
    const fetcher = createBrowserFetcher(browserStore, {
      launcher: anchorlessLauncher(async () => interstitial),
      retries: 2,
      backoffMs: 1,
      challengeSettleMs: 2_000,
      sleep: async () => {},
    })
    const failure = await Effect.runPromiseExit(
      fetcher.fetchRendered('https://alfagift.id/promo/UCOllect', {
        waitForSelector: 'a[href^="/p/"]',
        waitForSelectorOptional: true,
      })
    )
    expect(failure._tag).toBe('Failure')
    expect(exitError(failure)).toMatchObject({ _tag: 'BrowserTierRequired' })
    await fetcher.close()
  })

  it('carries the navigation response evidence on the rendered read (issue #133)', async () => {
    const nav = {
      status: 302,
      contentType: 'text/html; charset=utf-8',
      redirects: 'https://x.com/hariharips → https://x.com/i/flow/login',
    }
    const launcher: BrowserLauncher = {
      launch: async () => ({
        newPage: async () => ({
          goto: async () => nav,
          waitFor: async () => {},
          content: async () => '<html><body>wall</body></html>',
          close: async () => {},
        }),
        close: async () => {},
      }),
    }
    const fetcher = createBrowserFetcher(browserStore, { launcher, sleep: async () => {} })
    const read = await Effect.runPromise(
      fetcher.fetchRenderedCards('https://x.com/hariharips', { capture: { selector: 'article' } })
    )
    // The fake page has no capture capability, so the cards are empty — but
    // the transport evidence still rides the read for the blocked-day log.
    expect(read.nav).toEqual(nav)
    expect(read.cards).toEqual([])
    await fetcher.close()
  })

  it('carries the nav evidence through the capture-success return too (review A4)', async () => {
    const nav = { status: 200, contentType: 'text/html', redirects: null }
    const capturedCard = { key: '/status/123' }
    const launcher: BrowserLauncher = {
      launch: async () => ({
        newPage: async () => ({
          goto: async () => nav,
          waitFor: async () => {},
          content: async () => '<html><body>tweets</body></html>',
          captureCards: async () => [capturedCard],
          close: async () => {},
        }),
        close: async () => {},
      }),
    }
    const fetcher = createBrowserFetcher(browserStore, { launcher, sleep: async () => {} })
    const read = await Effect.runPromise(
      fetcher.fetchRenderedCards('https://x.com/hariharips', { capture: { selector: 'article' } })
    )
    // The evidence survives the SAME read that carries crops — the hari-hari
    // blocked-day log reads it from this return site in production.
    expect(read.nav).toEqual(nav)
    expect(read.cards).toEqual([capturedCard])
    expect(read.captureAttempted).toBe(true)
    await fetcher.close()
  })
})

// Issue #130: a credentialed proxy URL must split before it reaches Chromium
// — --proxy-server cannot carry credentials and playwright-core strips
// userinfo from proxy.server, so a verbatim URL would silently lose its auth
// and 407 at the proxy. The origin rides `server`; the userinfo becomes the
// username/password Playwright answers auth challenges with.
describe('chromiumProxyOptions (issue #130)', () => {
  it('splits userinfo credentials out of the proxy URL, decoding them', () => {
    // The Apify username carries the comma-separated parameters; the key is
    // percent-encoded in the composed URL (apifyProxyUrl) and decodes back.
    const composed = `http://groups-RESIDENTIAL,session-hari_hari_abc:${encodeURIComponent(
      'a@b:c/d%e'
    )}@proxy.apify.com:8000`
    const options = chromiumProxyOptions(composed)
    expect(options.server).toBe('http://proxy.apify.com:8000')
    expect(options.username).toBe('groups-RESIDENTIAL,session-hari_hari_abc')
    expect(options.password).toBe('a@b:c/d%e')
  })

  it('passes a credential-free proxy URL through untouched', () => {
    const url = 'http://residential-proxy.example:8080'
    expect(chromiumProxyOptions(url)).toEqual({ server: url })
  })

  it('degrades a non-URL proxy value to the verbatim server', () => {
    expect(chromiumProxyOptions('not a url')).toEqual({ server: 'not a url' })
  })
})

// Issue #179 follow-up (yogya hub navigation timeouts): the 2026-11-19/20
// nightlies died as `FetchTransport: Navigation failed for https://
// www.yogyagroup.com/: TimeoutError: goto: Timeout 30000ms exceeded` — a
// transport class the challenge-verdict trigger (the ONLY Tier-3 escalation
// trigger shipped with #184) can never see, because a timed-out goto produces
// no HTML to fingerprint. The browser tier now gives a spent navigation
// timeout ONE bounded escalation attempt on the store's Tier-3 session, with
// env-NAME-only evidence and today's typed failure preserved when the
// escalation also fails. The fake key below is a fixture, never a secret.
describe('Tier-3 escalation on navigation timeouts (issue #179 follow-up)', () => {
  const FAKE_KEY = 'fake-apify-key-yogya'
  const HUB = 'https://www.yogyagroup.com/'

  /** Playwright's timeout family, the shape the two nightlies died of. */
  function gotoTimeout(): Error {
    const error = new Error('goto: Timeout 30000ms exceeded')
    error.name = 'TimeoutError'
    return error
  }

  const apifyStore: StoreConfig = {
    slug: 'yogya',
    name: 'Yogya',
    kind: 'brochure',
    strategy: 'browser',
    region: 'yogyakarta',
    website: HUB,
    maxPages: 40,
    proxyEnv: 'YOGYA_PROXY_URL',
    apifyKeyEnv: 'YOGYA_APIFY_KEY',
  }

  function setYogyaEnv(): void {
    process.env.YOGYA_APIFY_KEY = FAKE_KEY
    delete process.env.YOGYA_PROXY_URL
  }

  function restoreYogyaEnv(): void {
    delete process.env.YOGYA_APIFY_KEY
    delete process.env.YOGYA_PROXY_URL
  }

  it('escalates a spent navigation timeout exactly once, on its own session, and succeeds with the labeled evidence', async () => {
    setYogyaEnv()
    try {
      const primary = scriptedLauncher([gotoTimeout()])
      const escalation = scriptedLauncher(['<html><body>hub via the proxy session</body></html>'])
      const logs: string[] = []
      const fetcher = createBrowserFetcher(apifyStore, {
        launcher: primary.launcher,
        escalationLauncher: escalation.launcher,
        retries: 2,
        backoffMs: 1,
        sleep: async () => {},
        log: (message) => logs.push(message),
      })
      // The escalation SAVED the fetch: the run progresses on the escalated
      // DOM instead of reddening as discovery_failed.
      const html = await Effect.runPromise(fetcher.fetchHtml(HUB))
      expect(html).toContain('hub via the proxy session')
      // Bounded: the primary ladder spent itself (1 + 2 retries), the
      // escalation is EXACTLY ONE more navigation — no retry storm.
      expect(primary.gotos()).toBe(3)
      expect(escalation.gotos()).toBe(1)
      // The escalation rode its OWN session (the fresh Tier-3 egress), one
      // per store run, distinct from the primary's.
      expect(primary.sessions()).toBe(1)
      expect(escalation.sessions()).toBe(1)
      // The evidence lines carry the env-NAME-only attribution…
      const logged = logs.join('\n')
      expect(logged).toContain('[proxy=per-store (YOGYA_APIFY_KEY)]')
      expect(logged).toContain('Tier-3 escalation navigation succeeded')
      // …and never any credential material (#133 discipline).
      expect(logged).not.toContain(FAKE_KEY)
      expect(logged).not.toContain('proxy.apify.com')
      expect(logged).not.toContain('groups-RESIDENTIAL')
      await fetcher.close()
    } finally {
      restoreYogyaEnv()
    }
  })

  it("a still-failing escalation surfaces today's typed transport failure, labeled and bounded", async () => {
    setYogyaEnv()
    try {
      const primary = scriptedLauncher([gotoTimeout()])
      const escalation = scriptedLauncher([gotoTimeout()])
      const logs: string[] = []
      const fetcher = createBrowserFetcher(apifyStore, {
        launcher: primary.launcher,
        escalationLauncher: escalation.launcher,
        retries: 1,
        backoffMs: 1,
        sleep: async () => {},
        log: (message) => logs.push(message),
      })
      const failure = await Effect.runPromiseExit(fetcher.fetchHtml(HUB))
      expect(failure._tag).toBe('Failure')
      const error = exitError(failure)
      expect(error).toBeInstanceOf(FetchTransport)
      const message = (error as Error).message
      // Today's typed failure, verbatim head — fail-loud preserved.
      expect(
        message.startsWith(
          `Navigation failed for ${HUB}: TimeoutError: goto: Timeout 30000ms exceeded`
        )
      ).toBe(true)
      // …enriched with the escalation outcome and the env-NAME attribution.
      expect(message).toContain('the Tier-3 escalation navigation also failed')
      expect(message.endsWith(' [proxy=per-store (YOGYA_APIFY_KEY)]')).toBe(true)
      // The #199 clamp discipline: the evidence line stays within the
      // contract's 500-char cap, attribution tail intact.
      expect(message.length).toBeLessThanOrEqual(500)
      // Thermos B1 on #202: the REPORT copy is
      // truncateFailureMessage(String(error)) — the tag prefix rides IN
      // FRONT of the message — so the whole stringified form must respect
      // the 500 cap with the tail intact, not just the bare message.
      const stringified = String(error)
      expect(stringified.startsWith('FetchTransport: ')).toBe(true)
      expect(stringified.length).toBeLessThanOrEqual(500)
      expect(stringified.endsWith(' [proxy=per-store (YOGYA_APIFY_KEY)]')).toBe(true)
      // Exactly one escalation navigation despite the retries above.
      expect(primary.gotos()).toBe(2)
      expect(escalation.gotos()).toBe(1)
      // No credential material anywhere in the failure or the logs.
      const logged = logs.join('\n')
      expect(message).not.toContain(FAKE_KEY)
      expect(logged).not.toContain(FAKE_KEY)
      expect(logged).not.toContain('proxy.apify.com')
      await fetcher.close()
    } finally {
      restoreYogyaEnv()
    }
  })

  it('without a Tier-3 source there is nothing to engage — the failure names the unset env', async () => {
    // browserStore carries no apifyKeyEnv/proxyEnv; an escalation launcher is
    // injected to PROVE it is never used.
    const primary = scriptedLauncher([gotoTimeout()])
    const escalation = scriptedLauncher(['<html>must never be served</html>'])
    const fetcher = createBrowserFetcher(browserStore, {
      launcher: primary.launcher,
      escalationLauncher: escalation.launcher,
      retries: 0,
      backoffMs: 1,
      sleep: async () => {},
    })
    const failure = await Effect.runPromiseExit(fetcher.fetchHtml('https://www.lottemart.co.id/'))
    expect(failure._tag).toBe('Failure')
    const error = exitError(failure)
    expect(error).toBeInstanceOf(FetchTransport)
    const message = (error as Error).message
    // Today's typed failure, plus the label naming WHY nothing escalated
    // (proxyEvidenceLabel's unset shape, env NAMES only).
    expect(
      message.startsWith('Navigation failed for https://www.lottemart.co.id/: TimeoutError: goto:')
    ).toBe(true)
    expect(message.endsWith(' [proxy=none (per-store proxy unset)]')).toBe(true)
    expect(message.length).toBeLessThanOrEqual(500)
    // No escalation session was ever launched or navigated.
    expect(escalation.sessions()).toBe(0)
    expect(escalation.gotos()).toBe(0)
    await fetcher.close()
  })

  it('a non-timeout navigation failure never escalates — the transport class is unchanged', async () => {
    setYogyaEnv()
    try {
      const primary = scriptedLauncher([new Error('net::ERR_CONNECTION_RESET')])
      const escalation = scriptedLauncher(['<html>must never be served</html>'])
      const fetcher = createBrowserFetcher(apifyStore, {
        launcher: primary.launcher,
        escalationLauncher: escalation.launcher,
        retries: 0,
        backoffMs: 1,
        sleep: async () => {},
      })
      const failure = await Effect.runPromiseExit(fetcher.fetchHtml(HUB))
      expect(failure._tag).toBe('Failure')
      const error = exitError(failure)
      expect(error).toBeInstanceOf(FetchTransport)
      const message = (error as Error).message
      expect(message).toContain('net::ERR_CONNECTION_RESET')
      // No escalation, no label — the pre-#179-follow-up failure, verbatim.
      expect(message).not.toContain('escalation')
      expect(message).not.toContain('[proxy=')
      expect(escalation.sessions()).toBe(0)
      await fetcher.close()
    } finally {
      restoreYogyaEnv()
    }
  })

  it('an anchor-wait timeout is not a navigation timeout — no escalation even for a TimeoutError cause', async () => {
    setYogyaEnv()
    try {
      // The page navigates fine but never renders the anchor; the wait fails
      // with Playwright's timeout NAME — the phase marker is what keeps the
      // escalation trigger exactly on navigations.
      const waitTimeout = new Error('page.waitForSelector: Timeout 30000ms exceeded')
      waitTimeout.name = 'TimeoutError'
      const escalation = scriptedLauncher(['<html>must never be served</html>'])
      const launcher: BrowserLauncher = {
        launch: async () => ({
          newPage: async () => ({
            goto: async () => {},
            waitFor: async () => {
              throw waitTimeout
            },
            content: async () => '<html><body>shell</body></html>',
            close: async () => {},
          }),
          close: async () => {},
        }),
      }
      const fetcher = createBrowserFetcher(apifyStore, {
        launcher,
        escalationLauncher: escalation.launcher,
        retries: 0,
        backoffMs: 1,
        sleep: async () => {},
      })
      const failure = await Effect.runPromiseExit(
        fetcher.fetchRendered(HUB, { waitForSelector: '#katalog_promosi' })
      )
      expect(failure._tag).toBe('Failure')
      const error = exitError(failure)
      expect(error).toBeInstanceOf(FetchTransport)
      expect((error as Error).message).toContain('Rendered anchor')
      expect((error as Error).message).not.toContain('[proxy=')
      expect(escalation.sessions()).toBe(0)
      await fetcher.close()
    } finally {
      restoreYogyaEnv()
    }
  })

  it('a persisting challenge on the escalation session propagates typed as the Tier-3 verdict, not a transport wrap', async () => {
    setYogyaEnv()
    try {
      const primary = scriptedLauncher([gotoTimeout()])
      // The proxy session got the challenge too — and it persisted through
      // the settle window. The verdict must stay the store loop's `blocked`
      // mapping (pipeline #75), never a transport disguise.
      const escalation = scriptedLauncher([challengeHtml()])
      const fetcher = createBrowserFetcher(apifyStore, {
        launcher: primary.launcher,
        escalationLauncher: escalation.launcher,
        retries: 0,
        backoffMs: 1,
        challengeSettleMs: 2_000,
        sleep: async () => {},
      })
      const failure = await Effect.runPromiseExit(fetcher.fetchHtml(HUB))
      expect(failure._tag).toBe('Failure')
      const error = exitError(failure)
      expect(error).toBeInstanceOf(BrowserTierRequired)
      const message = (error as Error).message
      expect(message).toContain(HUB)
      // The verdict is the challenge ladder's own wording — not wrapped into
      // the escalation-failure transport shape, no proxy label appended.
      expect(message).toContain('Trend Micro TSP')
      expect(message).not.toContain('escalation navigation also failed')
      expect(message).not.toContain('[proxy=')
      // One escalation navigation even though the settle window polled.
      expect(escalation.gotos()).toBe(1)
      await fetcher.close()
    } finally {
      restoreYogyaEnv()
    }
  })

  it('the escalation is bounded per page: two timed-out pages escalate once each on one shared session', async () => {
    setYogyaEnv()
    try {
      const primary = scriptedLauncher([gotoTimeout()])
      const escalation = scriptedLauncher(['<html><body>hub page</body></html>'])
      const fetcher = createBrowserFetcher(apifyStore, {
        launcher: primary.launcher,
        escalationLauncher: escalation.launcher,
        retries: 0,
        backoffMs: 1,
        sleep: async () => {},
      })
      const first = await Effect.runPromise(fetcher.fetchHtml(HUB))
      const second = await Effect.runPromise(
        fetcher.fetchHtml('https://promo.yogyagroup.com/promo?id=47')
      )
      expect(first).toContain('hub page')
      expect(second).toContain('hub page')
      // One escalation navigation PER affected page, both on the SAME
      // lazily-launched escalation session (bounded launches per run).
      expect(escalation.gotos()).toBe(2)
      expect(escalation.sessions()).toBe(1)
      // The primary session is not re-launched either.
      expect(primary.sessions()).toBe(1)
      await fetcher.close()
    } finally {
      restoreYogyaEnv()
    }
  })
})

// Issues #130/#179 follow-up (the 2026-11-19/20/21 nightlies): hari-hari's
// and yogya's proxied navigations died as `TimeoutError: goto: Timeout
// 30000ms exceeded` — primary ladder AND the fresh-session Tier-3 escalation,
// every stall EXACTLY the 30 s goto cap, never a faster error and never an
// auth/fingerprint shape. The budget is the failure, not the targets: a
// navigation riding the store's Tier-3 proxy (the Apify residential path)
// gets the raised budget (STORE_PROXY_GOTO_TIMEOUT_MS, default 90 s) while
// DIRECT navigations keep today's 30 s. These pins read the budget OFF THE
// WIRE — the goto option value the fetcher hands the page — never off a
// constant elsewhere. The fake key below is a fixture, never a secret.
describe('proxied navigation budget (issues #130/#179)', () => {
  const FAKE_KEY = 'fake-apify-key-budget'
  const HUB = 'https://www.yogyagroup.com/'

  const apifyStore: StoreConfig = {
    slug: 'yogya',
    name: 'Yogya',
    kind: 'brochure',
    strategy: 'browser',
    region: 'yogyakarta',
    website: HUB,
    maxPages: 40,
    proxyEnv: 'YOGYA_PROXY_URL',
    apifyKeyEnv: 'YOGYA_APIFY_KEY',
  }

  /** The proxied shape: the Apify key set, the legacy fallback unset. */
  function setProxiedEnv(): void {
    process.env.YOGYA_APIFY_KEY = FAKE_KEY
    delete process.env.YOGYA_PROXY_URL
  }

  /** The legacy shape: a fixed per-store URL, no Apify key. */
  function setLegacyProxyEnv(): void {
    process.env.YOGYA_PROXY_URL = 'http://legacy-proxy.example:8080'
    delete process.env.YOGYA_APIFY_KEY
  }

  /**
   * Restore the env these tests touch. The YOGYA_* vars are never legitimately
   * set in the suite (the same delete discipline the #179-follow-up block
   * uses); the goto-override backup keeps a pre-existing operator value.
   */
  function restoreEnv(gotoBackup: string | undefined): void {
    delete process.env.YOGYA_APIFY_KEY
    delete process.env.YOGYA_PROXY_URL
    if (gotoBackup === undefined) delete process.env.STORE_PROXY_GOTO_TIMEOUT_MS
    else process.env.STORE_PROXY_GOTO_TIMEOUT_MS = gotoBackup
  }

  /** Playwright's timeout family at the NEW budget — the name is what counts. */
  function gotoTimeout(): Error {
    const error = new Error('goto: Timeout 90000ms exceeded')
    error.name = 'TimeoutError'
    return error
  }

  it("a proxied store's goto rides the raised budget — pinned on the goto option value", async () => {
    setProxiedEnv()
    try {
      const primary = scriptedLauncher(['<html><body>hub</body></html>'])
      const fetcher = createBrowserFetcher(apifyStore, {
        launcher: primary.launcher,
        retries: 0,
        backoffMs: 1,
        sleep: async () => {},
      })
      const html = await Effect.runPromise(fetcher.fetchHtml(HUB))
      expect(html).toContain('hub')
      // The raised budget on the wire: the goto option the fetcher handed the
      // page — Apify residential routing gets 90 s, not the 30 s cap three
      // nightlies died of.
      expect(primary.gotoTimeouts()).toEqual([90_000])
      await fetcher.close()
    } finally {
      restoreEnv(undefined)
    }
  })

  it("a DIRECT store keeps today's 30 s — the override env never touches direct egress", async () => {
    // browserStore carries no apifyKeyEnv/proxyEnv (direct egress); the
    // override is SET here to prove it is read only for the proxied shape.
    const gotoBackup = process.env.STORE_PROXY_GOTO_TIMEOUT_MS
    process.env.STORE_PROXY_GOTO_TIMEOUT_MS = '120000'
    try {
      const primary = scriptedLauncher(['<html><body>mart</body></html>'])
      const fetcher = createBrowserFetcher(browserStore, {
        launcher: primary.launcher,
        retries: 0,
        backoffMs: 1,
        sleep: async () => {},
      })
      await Effect.runPromise(fetcher.fetchHtml('https://www.lottemart.co.id/'))
      expect(primary.gotoTimeouts()).toEqual([30_000])
      await fetcher.close()
    } finally {
      restoreEnv(gotoBackup)
    }
  })

  it('the Tier-3 escalation inherits the proxied budget (one read, one closure)', async () => {
    setProxiedEnv()
    try {
      const primary = scriptedLauncher([gotoTimeout()])
      const escalation = scriptedLauncher(['<html><body>hub via the fresh session</body></html>'])
      const fetcher = createBrowserFetcher(apifyStore, {
        launcher: primary.launcher,
        escalationLauncher: escalation.launcher,
        retries: 0,
        backoffMs: 1,
        sleep: async () => {},
      })
      const html = await Effect.runPromise(fetcher.fetchHtml(HUB))
      expect(html).toContain('hub via the fresh session')
      // The primary attempt rode the raised budget…
      expect(primary.gotoTimeouts()).toEqual([90_000])
      // …and the escalation's fresh-session navigation rode the SAME budget:
      // one closure variable feeds both legs of the shared read, so a 90 s
      // stall is re-attempted at 90 s on the fresh egress too — never
      // silently re-capped at 30 s. (The trigger keys on the TimeoutError
      // NAME, so the escalation fires at the raised budget unchanged.)
      expect(escalation.gotoTimeouts()).toEqual([90_000])
      await fetcher.close()
    } finally {
      restoreEnv(undefined)
    }
  })

  it('STORE_PROXY_GOTO_TIMEOUT_MS overrides the raised budget', async () => {
    setProxiedEnv()
    const gotoBackup = process.env.STORE_PROXY_GOTO_TIMEOUT_MS
    process.env.STORE_PROXY_GOTO_TIMEOUT_MS = '120000'
    try {
      const primary = scriptedLauncher(['<html><body>hub</body></html>'])
      const fetcher = createBrowserFetcher(apifyStore, {
        launcher: primary.launcher,
        retries: 0,
        backoffMs: 1,
        sleep: async () => {},
      })
      await Effect.runPromise(fetcher.fetchHtml(HUB))
      expect(primary.gotoTimeouts()).toEqual([120_000])
      await fetcher.close()
    } finally {
      restoreEnv(gotoBackup)
    }
  })

  it('a garbage override (`90m` would mean 90 ms) keeps the shipped default', async () => {
    // strictPositiveIntEnv's digits-only rule: for a wall-clock budget a
    // trailing unit is a typo, and "90 ms" navigations would fail every page
    // instantly — the default wins instead.
    setProxiedEnv()
    const gotoBackup = process.env.STORE_PROXY_GOTO_TIMEOUT_MS
    process.env.STORE_PROXY_GOTO_TIMEOUT_MS = '90m'
    try {
      const primary = scriptedLauncher(['<html><body>hub</body></html>'])
      const fetcher = createBrowserFetcher(apifyStore, {
        launcher: primary.launcher,
        retries: 0,
        backoffMs: 1,
        sleep: async () => {},
      })
      await Effect.runPromise(fetcher.fetchHtml(HUB))
      expect(primary.gotoTimeouts()).toEqual([90_000])
      await fetcher.close()
    } finally {
      restoreEnv(gotoBackup)
    }
  })

  it('a legacy proxyEnv source rides the raised budget too — the seam is the egress, not the provider', async () => {
    // The raise keys on "a Tier-3 source is in effect" (resolveStoreProxy's
    // precedence), not on the Apify composition specifically: any residential
    // proxy pays the same routing latency, and the next legacy-proxy stall
    // must not need another patch.
    setLegacyProxyEnv()
    try {
      const primary = scriptedLauncher(['<html><body>hub</body></html>'])
      const fetcher = createBrowserFetcher(apifyStore, {
        launcher: primary.launcher,
        retries: 0,
        backoffMs: 1,
        sleep: async () => {},
      })
      await Effect.runPromise(fetcher.fetchHtml(HUB))
      expect(primary.gotoTimeouts()).toEqual([90_000])
      await fetcher.close()
    } finally {
      restoreEnv(undefined)
    }
  })

  it('an explicit options.timeoutMs still wins over the egress-aware default', async () => {
    // The harness's override — unchanged precedence for both egress shapes.
    setProxiedEnv()
    try {
      const primary = scriptedLauncher(['<html><body>hub</body></html>'])
      const fetcher = createBrowserFetcher(apifyStore, {
        launcher: primary.launcher,
        timeoutMs: 42_000,
        retries: 0,
        backoffMs: 1,
        sleep: async () => {},
      })
      await Effect.runPromise(fetcher.fetchHtml(HUB))
      expect(primary.gotoTimeouts()).toEqual([42_000])
      await fetcher.close()
    } finally {
      restoreEnv(undefined)
    }
  })
})

describe('escalation failure line survives the report copy (thermos B1 on #202)', () => {
  const FAKE_KEY = 'fake-apify-key-yogya'
  const HUB = 'https://www.yogyagroup.com/'
  const LABEL = ' [proxy=per-store (YOGYA_APIFY_KEY)]'

  function setYogyaEnv(): void {
    process.env.YOGYA_APIFY_KEY = FAKE_KEY
    delete process.env.YOGYA_PROXY_URL
  }

  function restoreYogyaEnv(): void {
    delete process.env.YOGYA_APIFY_KEY
    delete process.env.YOGYA_PROXY_URL
  }

  /** Playwright-shaped timeout cause, padded with call-log frames to ~len chars. */
  function callLogCause(len: number): Error {
    const frames =
      len <= 30 ? '' : `\n    at Browser.goto (${'/x'.repeat(Math.ceil((len - 30) / 2))})`
    const error = new Error(`goto: Timeout 30000ms exceeded${frames}`)
    error.name = 'TimeoutError'
    return error
  }

  const apifyStore: StoreConfig = {
    slug: 'yogya',
    name: 'Yogya',
    kind: 'brochure',
    strategy: 'browser',
    region: 'yogyakarta',
    website: HUB,
    maxPages: 40,
    proxyEnv: 'YOGYA_PROXY_URL',
    apifyKeyEnv: 'YOGYA_APIFY_KEY',
  }

  it('String(error) stays within 500 chars INCLUDING the tag prefix, label tail intact, across realistic cause sizes', async () => {
    setYogyaEnv()
    try {
      for (const causeLen of [0, 60, 200, 400, 900, 2000]) {
        const cause = callLogCause(causeLen)
        const primary = scriptedLauncher([cause])
        const escalation = scriptedLauncher([cause])
        const fetcher = createBrowserFetcher(apifyStore, {
          launcher: primary.launcher,
          escalationLauncher: escalation.launcher,
          retries: 0,
          backoffMs: 1,
          sleep: async () => {},
        })
        const failure = await Effect.runPromiseExit(fetcher.fetchHtml(HUB))
        expect(failure._tag).toBe('Failure')
        const error = exitError(failure)
        expect(error).toBeInstanceOf(FetchTransport)
        const stringified = String(error)
        // The report copy is truncateFailureMessage(String(error)): the tag
        // prefix ("FetchTransport: ", 16 chars) rides IN FRONT of the
        // composed line, and the head-kept truncation would slice the label
        // off a line composed to the full WARNING_CAP. The composition
        // budgets for the prefix, so the whole stringified form fits.
        expect(stringified.startsWith('FetchTransport: ')).toBe(true)
        expect(stringified.length).toBeLessThanOrEqual(500)
        // The attribution tail survives — the whole point of the line.
        expect(stringified.endsWith(LABEL)).toBe(true)
        // The escalation outcome note survives too; only the head/detail
        // detail is sacrificed on the pathological nights.
        expect(stringified).toContain('the Tier-3 escalation navigation also failed')
        expect(escalation.gotos()).toBe(1)
        await fetcher.close()
      }
    } finally {
      restoreYogyaEnv()
    }
  })

  it('the no-source failure line survives String() with the tag prefix too (thermos B1 on #202)', async () => {
    const cause = callLogCause(2000)
    const primary = scriptedLauncher([cause])
    const escalation = scriptedLauncher(['<html>must never be served</html>'])
    const fetcher = createBrowserFetcher(browserStore, {
      launcher: primary.launcher,
      escalationLauncher: escalation.launcher,
      retries: 0,
      backoffMs: 1,
      sleep: async () => {},
    })
    const failure = await Effect.runPromiseExit(fetcher.fetchHtml(HUB))
    expect(failure._tag).toBe('Failure')
    const error = exitError(failure)
    expect(error).toBeInstanceOf(FetchTransport)
    const stringified = String(error)
    expect(stringified.startsWith('FetchTransport: ')).toBe(true)
    expect(stringified.length).toBeLessThanOrEqual(500)
    expect(stringified.endsWith(' [proxy=none (per-store proxy unset)]')).toBe(true)
    expect(escalation.sessions()).toBe(0)
    await fetcher.close()
  })
})
