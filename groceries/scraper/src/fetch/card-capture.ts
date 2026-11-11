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
  /**
   * CSS selector matching one card element each (a Playwright locator). The
   * crop is always THAT element's own card — Alfamart's card IS its product
   * anchor — never a shared row/price container (issue #120: price scoping is
   * the parser's job, in stores/alfamart.ts; capture only ever crops the
   * card's own subject).
   */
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
