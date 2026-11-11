// The card-capture leg's own tests (issues #29/#33) — the bounded crop loop
// and the lazy-image predicate pinned with a fake target, plus the fetcher's
// capture seam (best-effort, same navigation) with a fake launcher: the
// contract holds without a browser.

import { describe, expect, it } from 'vite-plus/test'
import { Effect } from 'effect'

import {
  captureCardShots,
  cardImagesComplete,
  CAPTURE_CONTENT_TYPE,
  DEFAULT_CAPTURE_MAX_CARDS,
  DEFAULT_PRIME_IMAGES_MS,
  type CardCaptureTarget,
} from '../../src/fetch/card-capture.js'
import {
  createBrowserFetcher,
  type BrowserLauncher,
  type BrowserPage,
  type BrowserSession,
} from '../../src/fetch/browser.js'
import type { StoreConfig } from '../../src/config.js'

const browserStore: StoreConfig = {
  slug: 'lotte-mart',
  name: 'Lotte Mart',
  kind: 'brochure',
  strategy: 'browser',
  region: 'jakarta',
  maxPages: 40,
}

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
