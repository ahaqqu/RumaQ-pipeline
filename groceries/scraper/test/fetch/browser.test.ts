// Tier-2 browser ladder tests — fake launcher, no chromium needed.

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it, vi } from 'vite-plus/test'
import { Effect } from 'effect'

import {
  captureCardShots,
  cardImagesComplete,
  CAPTURE_CONTENT_TYPE,
  createBrowserFetcher,
  DEFAULT_CAPTURE_MAX_CARDS,
  DEFAULT_PRIME_IMAGES_MS,
  type BrowserLauncher,
  type BrowserPage,
  type BrowserSession,
  type CardCaptureTarget,
} from '../../src/fetch/browser.js'
import { FetchTransport } from '../../src/fetch/errors.js'
import { exitError } from '../helpers.js'
import type { StoreConfig } from '../../src/config.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

const browserStore: StoreConfig = {
  slug: 'lotte-mart',
  name: 'Lotte Mart',
  kind: 'brochure',
  strategy: 'browser',
  region: 'jakarta',
  maxPages: 40,
}

/** The synthetic Trend Micro TSP interstitial (issue #417). */
function challengeHtml(): string {
  return readFileSync(path.join(__dirname, '../fixtures/challenge/tsp-interstitial.html'), 'utf8')
}

/** The REAL F5 "Request Rejected" policy block, support ID sanitized (issue #13). */
function f5BlockHtml(): string {
  return readFileSync(
    path.join(__dirname, '../fixtures/challenge/f5-request-rejected.html'),
    'utf8'
  )
}

/** Scripted launcher: each goto either throws (transport) or returns html. */
function scriptedLauncher(script: (string | Error)[]): {
  launcher: BrowserLauncher
  sessions: () => number
  gotos: () => number
  closes: () => number
} {
  let sessions = 0
  let gotoCalls = 0
  let pageCloses = 0
  return {
    launcher: {
      async launch(): Promise<BrowserSession> {
        sessions++
        let call = 0
        return {
          async newPage(): Promise<BrowserPage> {
            return {
              async goto() {
                gotoCalls++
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
    expect((exitError(failure) as Error).message).toContain('Trend Micro TSP')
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
})

// Issue #29: the bounded per-card crop loop. A fake target stands in for the
// Playwright locator, so the bounds, the scroll-before-crop order and the
// never-fail posture are asserted without a browser.
describe('captureCardShots (issue #29)', () => {
  const BOUNDS = { maxCards: 3, maxBytes: 8 }

  function fakeTarget(cards: {
    count?: () => Promise<number>
    bytes?: (index: number) => Promise<Uint8Array>
    key?: (index: number) => Promise<string | null>
    scroll?: (index: number) => Promise<void>
    waitForImages?: (timeoutMs: number) => Promise<void>
  }): CardCaptureTarget & { scrolled: number[]; events: string[] } {
    const scrolled: number[] = []
    const events: string[] = []
    const target: CardCaptureTarget & { scrolled: number[]; events: string[] } = {
      scrolled,
      events,
      count: cards.count ?? (async () => 3),
      async scrollIntoView(index: number) {
        events.push(`scroll:${index}`)
        // Recorded before the injected scroll runs: a card that cannot be
        // scrolled was still visited by the pass.
        scrolled.push(index)
        if (cards.scroll) await cards.scroll(index)
      },
      async screenshot(index: number) {
        events.push(`shot:${index}`)
        return (cards.bytes ?? (async (i: number) => new Uint8Array([i, 1, 2])))(index)
      },
      async key(index: number) {
        events.push(`key:${index}`)
        return (cards.key ?? (async (i: number) => `/p/card-${i}`))(index)
      },
    }
    if (cards.waitForImages) {
      target.waitForImages = async (timeoutMs: number) => {
        events.push('wait:images')
        await cards.waitForImages!(timeoutMs)
      }
    }
    return target
  }

  it('crops every card within the bounds, scrolling each into view first', async () => {
    const target = fakeTarget({})
    const cards = await captureCardShots(target, BOUNDS)
    expect(cards).toHaveLength(3)
    // Two walks: the prime pass (issue #33) scrolls every subject before the
    // first crop, then the crop loop scrolls each card again right before it
    // is screenshotted.
    expect(target.scrolled).toEqual([0, 1, 2, 0, 1, 2])
    expect(target.events.slice(0, 3)).toEqual(['scroll:0', 'scroll:1', 'scroll:2'])
    expect(target.events.indexOf('shot:0')).toBeGreaterThan(target.events.indexOf('scroll:2'))
    expect(cards[0]).toEqual({
      key: '/p/card-0',
      bytes: new Uint8Array([0, 1, 2]),
      contentType: CAPTURE_CONTENT_TYPE,
    })
  })

  it('settles lazy images once, after the prime pass and before any crop (issue #33)', async () => {
    // The live run's blank crops: a card was screenshotted before its product
    // photo had loaded. The prime pass starts the loads, one settle wait lets
    // them finish, and only then does the first screenshot happen.
    const waits: number[] = []
    const target = fakeTarget({
      waitForImages: async (timeoutMs) => {
        waits.push(timeoutMs)
      },
    })
    const cards = await captureCardShots(target, BOUNDS)
    expect(cards).toHaveLength(3)
    expect(waits).toEqual([DEFAULT_PRIME_IMAGES_MS])
    expect(target.events).toEqual([
      'scroll:0',
      'scroll:1',
      'scroll:2',
      'wait:images',
      'key:0',
      'scroll:0',
      'shot:0',
      'key:1',
      'scroll:1',
      'shot:1',
      'key:2',
      'scroll:2',
      'shot:2',
    ])
  })

  it('a hanging image never stalls the crops — the settle wait is bounded (issue #33)', async () => {
    // A page wedged on a stalled image request must still release the capture
    // loop: the wait is raced against its own timer, never trusted to the
    // target's promise.
    const target = fakeTarget({ waitForImages: () => new Promise<void>(() => {}) })
    const startedAt = Date.now()
    const cards = await captureCardShots(target, { ...BOUNDS, primeWaitMs: 25 })
    expect(cards).toHaveLength(3)
    expect(Date.now() - startedAt).toBeLessThan(2_000)
  })

  it('caps the prime walk so a slow page still crops (thermos A2)', async () => {
    // The prime walk is capture work, so it is charged to the page budget —
    // but a warm-up must never own the WHOLE budget: a page whose scrolls are
    // slow (250 cards × 500 ms = 125 s) spent every second walking and
    // returned no crops at all, where the crop loop alone had taken every
    // card it reached. The walk stops at its own cap; the crops keep the
    // rest of the shared deadline.
    let clock = 0
    const target = fakeTarget({
      count: async () => 5,
      scroll: async () => {
        clock += 60_000 // each scroll eats a minute of the fake clock
      },
    })
    const cards = await captureCardShots(target, {
      maxCards: 5,
      maxBytes: 8,
      budgetMs: 120_000,
      now: () => clock,
    })
    // Walk: card 0 at 0 s, then 60 s past the 20 s walk cap -> break. Crops:
    // card 0 at 60 s (its own scroll takes the clock to 120 s), then out of
    // budget. The crop the walk would otherwise have cost is still taken.
    expect(cards.map((card) => card.key)).toEqual(['/p/card-0'])
    expect(target.scrolled).toEqual([0, 0])
  })

  it('a card that cannot be primed does not cost the others their crops (issue #33)', async () => {
    // Per-card failure tolerance carries over to the prime pass: one
    // unscrollable card (a detached element mid-scroll) is swallowed, and the
    // crop loop still reports that card on its own terms.
    const calls = new Map<number, number>()
    const target = fakeTarget({
      scroll: async (index) => {
        const seen = (calls.get(index) ?? 0) + 1
        calls.set(index, seen)
        if (index === 1 && seen === 1) throw new Error('element detached mid-scroll')
      },
    })
    const cards = await captureCardShots(target, BOUNDS)
    expect(cards.map((card) => card.skipped)).toEqual([undefined, undefined, undefined])
    expect(cards.map((card) => card.key)).toEqual(['/p/card-0', '/p/card-1', '/p/card-2'])
  })

  it('skips a crop past the byte cap (oversize) — never truncates it', async () => {
    const target = fakeTarget({
      bytes: async (index) =>
        index === 1 ? new Uint8Array(BOUNDS.maxBytes + 1).fill(7) : new Uint8Array([index]),
    })
    const cards = await captureCardShots(target, BOUNDS)
    expect(cards[1]).toEqual({ key: '/p/card-1', skipped: 'oversize' })
    expect(cards[1]!.bytes).toBeUndefined()
    // The cap is inclusive: exactly maxBytes still uploads.
    const atCap = await captureCardShots(
      fakeTarget({ bytes: async () => new Uint8Array(BOUNDS.maxBytes).fill(1) }),
      BOUNDS
    )
    expect(atCap.every((card) => card.bytes !== undefined)).toBe(true)
  })

  it('stops cropping when the page budget is spent (thermos A4)', async () => {
    // The per-card timeouts bound one card; without a page budget 250 cards
    // could burn 62 minutes on a single campaign page.
    let clock = 0
    const target = fakeTarget({
      count: async () => 5,
      bytes: async () => {
        clock += 40_000 // each card eats 40 s of the fake clock
        return new Uint8Array([1])
      },
    })
    const cards = await captureCardShots(target, {
      maxCards: 5,
      maxBytes: 8,
      budgetMs: 120_000,
      now: () => clock,
    })
    // The prime pass walks every subject first (scrolling costs no clock in
    // this fake), then the crop loop checks the deadline BEFORE each card:
    // 0 -> shot, 40 -> shot, 80 -> shot, 120 -> stop.
    expect(cards).toHaveLength(3)
    expect(target.scrolled).toEqual([0, 1, 2, 3, 4, 0, 1, 2])
    // No budget = no time bound (the pre-existing behaviour).
    const unbounded = await captureCardShots(fakeTarget({ count: async () => 4 }), {
      maxCards: 4,
      maxBytes: 8,
    })
    expect(unbounded).toHaveLength(4)
  })

  it('never crops past maxCards — the per-page cost bound', async () => {
    const target = fakeTarget({ count: async () => 300 })
    const cards = await captureCardShots(target, {
      maxCards: DEFAULT_CAPTURE_MAX_CARDS,
      maxBytes: 8,
    })
    expect(cards).toHaveLength(DEFAULT_CAPTURE_MAX_CARDS)
    expect(target.scrolled.at(-1)).toBe(DEFAULT_CAPTURE_MAX_CARDS - 1)
  })

  it('degrades one failed card to a skip — the rest still crop', async () => {
    const target = fakeTarget({
      bytes: async (index) => {
        if (index === 1) throw new Error('element detached')
        return new Uint8Array([index])
      },
    })
    const cards = await captureCardShots(target, BOUNDS)
    expect(cards.map((card) => card.skipped)).toEqual([undefined, 'screenshot-error', undefined])
    expect(cards[1]!.key).toBe('/p/card-1')
  })

  it('a keyless card still crops (the caller cannot map it) and an unreadable count yields none', async () => {
    const keyless = await captureCardShots(
      fakeTarget({
        key: async (index) => {
          if (index === 0) throw new Error('no attribute')
          return `/p/card-${index}`
        },
      }),
      BOUNDS
    )
    expect(keyless[0]!.key).toBeNull()
    expect(keyless[0]!.bytes).toBeDefined()

    const none = await captureCardShots(
      fakeTarget({
        count: async () => {
          throw new Error('locator detached')
        },
      }),
      BOUNDS
    )
    expect(none).toEqual([])
  })
})

// The predicate the lazy-image settle polls inside the page (issue #33). It
// runs in the browser, so the test stands a fake `document` in for the page's.
describe('cardImagesComplete (issue #33)', () => {
  interface FakeImage {
    complete: boolean
    naturalWidth: number
    src?: string | null
    srcset?: string | null
  }

  /** Run `read` with a fake page document in place of the browser's. */
  function withCards<T>(cards: FakeImage[][], read: () => T): T {
    const scope = globalThis as unknown as { document?: unknown }
    const previous = scope.document
    scope.document = {
      querySelectorAll: (selector: string) =>
        selector !== 'a[href^="/p/"]'
          ? []
          : cards.map((images) => ({
              querySelectorAll: (imageSelector: string) =>
                imageSelector !== 'img'
                  ? []
                  : images.map((image) => ({
                      complete: image.complete,
                      naturalWidth: image.naturalWidth,
                      getAttribute: (name: string) =>
                        name === 'src'
                          ? (image.src ?? null)
                          : name === 'srcset'
                            ? (image.srcset ?? null)
                            : null,
                    })),
            })),
    }
    try {
      return read()
    } finally {
      if (previous === undefined) delete scope.document
      else scope.document = previous
    }
  }

  it('settles once every card image has finished loading', () => {
    expect(
      withCards([[{ complete: true, naturalWidth: 300, src: '/a.jpg' }]], () =>
        cardImagesComplete('a[href^="/p/"]')
      )
    ).toBe(true)
    // No card carries an image at all: nothing to wait for.
    expect(withCards([[]], () => cardImagesComplete('a[href^="/p/"]'))).toBe(true)
    expect(withCards([], () => cardImagesComplete('a[href^="/p/"]'))).toBe(true)
  })

  it('keeps waiting while an image is still loading', () => {
    expect(
      withCards(
        [
          [{ complete: true, naturalWidth: 300, src: '/a.jpg' }],
          [{ complete: false, naturalWidth: 0, src: '/b.jpg' }],
        ],
        () => cardImagesComplete('a[href^="/p/"]')
      )
    ).toBe(false)
  })

  it('keeps waiting for a lazy placeholder that has no source yet', () => {
    // The blank-crop case: the card is in the DOM with its photo still to be
    // swapped in by the site's lazy loader.
    expect(
      withCards([[{ complete: true, naturalWidth: 0, src: null, srcset: null }]], () =>
        cardImagesComplete('a[href^="/p/"]')
      )
    ).toBe(false)
  })

  it('keeps waiting for an EMPTY source attribute — presence is not a source (thermos A1)', () => {
    // `src=""` aborts the load and settles as complete/0 px, exactly like a
    // missing attribute: the placeholder never started. Reading the
    // attribute's presence as a source settled it at once and handed the crop
    // a blank product photo — the very case the settle window exists for.
    for (const placeholder of [
      { complete: true, naturalWidth: 0, src: '', srcset: null },
      { complete: true, naturalWidth: 0, src: '   ', srcset: null },
      { complete: true, naturalWidth: 0, src: null, srcset: '' },
    ]) {
      expect(withCards([[placeholder]], () => cardImagesComplete('a[href^="/p/"]'))).toBe(false)
    }
  })

  it('settles a broken image rather than burning the settle window on it', () => {
    // A source that finished with zero pixels cannot be painted by waiting:
    // one dead product photo must not cost every page its full window.
    expect(
      withCards([[{ complete: true, naturalWidth: 0, src: '/gone.jpg' }]], () =>
        cardImagesComplete('a[href^="/p/"]')
      )
    ).toBe(true)
  })
})

// Issue #29's capture leg on the real fetcher seam (thermos C1, PR #30): the
// two contracts the plugins rely on and nothing asserted — a capture failure
// must never fail the fetch, and capture must ride the SAME navigation.
describe('createBrowserFetcher — card capture (issue #29)', () => {
  const CAPTURE = { selector: 'a[href]', maxCards: 5, maxBytes: 8 }

  function captureLauncher(outcome: { throw?: Error; cards?: number }) {
    const state = { gotos: 0, captures: 0 }
    const launcher: BrowserLauncher = {
      async launch(): Promise<BrowserSession> {
        return {
          async newPage(): Promise<BrowserPage> {
            return {
              async goto() {
                state.gotos++
              },
              async waitFor() {},
              async content() {
                return '<html><body><a href="/p/x-1">x</a></body></html>'
              },
              async captureCards() {
                state.captures++
                if (outcome.throw) throw outcome.throw
                return Array.from({ length: outcome.cards ?? 1 }, (_, index) => ({
                  key: `/p/x-${index}`,
                  bytes: new Uint8Array([index]),
                  contentType: CAPTURE_CONTENT_TYPE,
                }))
              },
              async close() {},
            }
          },
          async close() {},
        }
      },
    }
    return { launcher, state }
  }

  it('degrades a capture failure to a cause-carrying note — the fetch still succeeds', async () => {
    const { launcher } = captureLauncher({
      throw: new Error('TimeoutError: locator.screenshot: Timeout 10000ms exceeded'),
    })
    const fetcher = createBrowserFetcher(browserStore, { launcher, log: () => {} })
    const read = await Effect.runPromise(
      fetcher.fetchRenderedCards('https://example.test/promo/x', { capture: CAPTURE })
    )
    await fetcher.close()
    // The DOM read stands: the page's items still publish.
    expect(read.html).toContain('/p/x-1')
    expect(read.cards).toEqual([])
    // The leg RAN and failed, and the note names the cause rather than a label
    // (thermos A5: the plugin turns this into exactly one warning).
    expect(read.captureAttempted).toBe(true)
    expect(read.captureNote).toBe('TimeoutError: locator.screenshot: Timeout 10000ms exceeded')
  })

  it('crops on the SAME navigation that reads the page — no extra visit', async () => {
    const { launcher, state } = captureLauncher({ cards: 3 })
    const fetcher = createBrowserFetcher(browserStore, { launcher, log: () => {} })
    const read = await Effect.runPromise(
      fetcher.fetchRenderedCards('https://example.test/promo/x', { capture: CAPTURE })
    )
    await fetcher.close()
    expect(state.captures).toBe(1)
    expect(read.cards).toHaveLength(3)
    expect(read.captureAttempted).toBe(true)
    // One navigation for the HTML and the crops together.
    expect(state.gotos).toBe(1)
  })

  it('reports no capture at all when the tier cannot screenshot', async () => {
    const state = { gotos: 0 }
    const launcher: BrowserLauncher = {
      async launch(): Promise<BrowserSession> {
        return {
          async newPage(): Promise<BrowserPage> {
            return {
              async goto() {
                state.gotos++
              },
              async waitFor() {},
              async content() {
                return '<html></html>'
              },
              async close() {},
            }
          },
          async close() {},
        }
      },
    }
    const fetcher = createBrowserFetcher(browserStore, { launcher, log: () => {} })
    const read = await Effect.runPromise(
      fetcher.fetchRenderedCards('https://example.test/promo/x', { capture: CAPTURE })
    )
    await fetcher.close()
    // No capability: no crops and NO captureAttempted — the plugins gate their
    // warnings on it, so a plain page must never warn about lost crops.
    expect(read.cards).toEqual([])
    expect(read.captureAttempted).toBeUndefined()
  })
})
