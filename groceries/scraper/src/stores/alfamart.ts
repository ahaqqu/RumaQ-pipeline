// Alfamart (alfagift.id) — the first `catalog` + `browser` store (issue
// #322, design-arch §1.3). The site is a Nuxt shell whose gateway API is
// fingerprint-gated (FingerprintJS visitorId on every call); an anonymous
// headless browser renders everything, so the structured data is scraped
// from the rendered DOM — catalog semantics (astro): no OCR, no R2, no
// novelty state, items straight to validation.
//
// DOM contract — anchored on the site's own URL grammar, never on class
// names (Elementor/Nuxt churn kills class-based selectors):
//   - campaign links: anchors whose href matches /promo/{slug}, on the
//     /promo listing (freshest first — verified once at bring-up, see the
//     fixture test; the code commits to DOM listing order);
//   - product links: anchors whose href matches /p/{slug}-{id}; each
//     product anchor's card is found by a bounded ancestor climb (≤ 5
//     levels) to the nearest container that also carries an Rp price AND is
//     this card's own scope — every product anchor inside it is the same
//     /p/ product (issue #120). A shared row/carousel (a price-bearing
//     ancestor holding other anchors) is rejected, never priced from a
//     neighbour: out-of-area cards render no Rp of their own, and the old
//     nearest-price climb turned 38 Festival-Segar produce cards into the
//     first card's name/price. Issue #142: the accepted scope's NAME must
//     also be this card's own — it has to render inside one of this
//     product's /p/ anchors within the scope, so a bare link inside another
//     product's priced tile (the #691 Giv phantom: neighbour name, neighbour
//     560.000, crop bound to the anchor's href) is rejected as ambiguous,
//     never climbed into. Rejected cards are counted per distinct
//     product (`unscopedCards`, `ambiguousCards`) and the page warning and
//     churn verdict name the cause — out of area/unpriced, or no unambiguous
//     own price — instead of silently blaming the card grammar.
//   - emission: ONE sighting per product key per scrape (issue #142). Equal
//     prices dedupe with a count; disagreeing prices (the #691 phantom — the
//     same key at 6.500 and 20.900 from two hrefs) are resolved
//     deterministically to the lowest price (the customer-facing promo) with
//     a typed same-key warning and a run-report count, and each emitted
//     item's crop identity binds to exactly one product key — the shared
//     crop file across two keys becomes impossible at parse time.
// Teaser/event campaigns render zero product anchors by design (issue
// #360) — the detail-page anchor wait is optional and CAPPED (issue #114:
// ~9 s instead of the navigation's 30 s), so they ride the zero-card warning
// channel below, never a transport kill.
// Sentinels (issue #322, A4): structural churn goes red, never silently
// zero — the listing showing zero campaigns fails immediately, and so does
// the churn signature (empty ≥ 3 AND empty × 2 ≥ visited, e.g. a gateway 401
// leaving no cards anywhere; the red store is the ops signal,
// ALFAMART_PROXY_URL the day-one fix). Issue #114: the signature is evaluated
// after EVERY visit and fails the cycle immediately — the old post-loop
// check was unreachable when the per-store fetch budget cut the loop first,
// and the store died as `fetch_timed_out`: the operator lost the typed
// "0 product cards — the site structure changed or the gateway gated the
// browser" verdict, and the last warnings never reached the event feed. A
// single zero-card campaign is NOT churn on its own — a scheduled/future-dated
// teaser page legitimately renders zero cards today — so it is recorded as a
// warning (URL in status.json + the run report) and the loop continues,
// keeping the already-scraped items publishable.
// Issue #114 review A1: a COMPLETED all-empty cycle (every visited page empty,
// including a listing that shrank to 1–2 campaigns, below the ratio floor)
// still fails — a green store with zero items is exactly the silent zero the
// sentinel exists to prevent.
// Typed signal (issue #114): every visit records `{url, hydrated,
// productAnchors, waitTimedOut, waitedMs}` through `ctx.recordScrapeSignal`,
// so status.json names the empty campaigns and classifies each empty read:
// a hydrated-but-empty teaser (campaign h1 rendered — the site's content), a
// bare shell (no heading — the gateway blanked the page), or a rendered grid
// whose anchors yielded no priced card (card grammar, out of area, or an
// ambiguous scope). Pipeline-local: the run-report contract is untouched
// (status.json only, stripped before the report POSTs). The wait outcome
// rides the signal so a capped read (issue #114 review A2) is visible as "may
// be incomplete", never as a site verdict for a slow-but-healthy page.
//
// Probed 2026-10-30/31 (322-research §1): the shell and static assets serve
// to plain curl, but promo content exists only post-hydration — browser
// tier only; no anti-bot on the web shell itself. Re-probed 2026-11-01
// (issue #335): the gateway API (webcommerce-gw.alfagift.id) now hard-403s
// datacenter IPs before FingerprintJS — both plain GET and CORS preflight,
// so zero promo anchors render from the VPS — while the web shell itself
// still serves 200 to any IP. Scraping therefore requires residential
// egress: ALFAMART_PROXY_URL (validated through the lotte tunnel,
// http://127.0.0.1:18080 from the box — 109 anchors in ~18 s).

import * as cheerio from 'cheerio'

import { Effect } from 'effect'

import type { StoreConfig } from '../config.js'
import type { RenderedCards } from '../fetch/browser.js'
import type { CardCapture } from '../fetch/card-capture.js'
import { ScrapeStructureError, type FetchError } from '../fetch/errors.js'
import { makeProductKey } from '../publish/payload.js'
import {
  bindEvidenceIdentity,
  captureKeyPath,
  indexCaptures,
  itemCardCapture,
  settlePageEvidence,
  warnCaptureGap,
} from './evidence.js'
import {
  campaignPageClass,
  campaignPageClassCounts,
  describeCampaignPageClass,
  describeCampaignPageSplit,
} from './types.js'
import type {
  CampaignPageClass,
  CampaignPageRead,
  CatalogItem,
  CatalogStorePlugin,
  FetchContext,
  ItemEvidence,
} from './types.js'

export const PROMO_LISTING_URL = 'https://alfagift.id/promo'

// The waitForSelector anchors ARE the URL grammar (churn-proof by design).
export const CAMPAIGN_ANCHOR_SELECTOR = 'a[href^="/promo/"]'
export const PRODUCT_ANCHOR_SELECTOR = 'a[href^="/p/"]'

/**
 * Issue #114: the campaign-detail anchor wait is capped well below the
 * navigation's 30 s timeout. The optional wait exists to catch a healthy page
 * whose cards paint late (~1.4–2.2 s observed), while a teaser/undefined page
 * never renders the anchor at all: before the cap, each empty page burned the
 * full 30 s window for a DOM the plugin reads anyway (5/7 empty pages ≈ 30.7 s
 * each vs 8.5 s for a healthy 50-card page). 9 s is ~4× the slowest healthy
 * paint and bounds a 40-page all-empty day to ~440 s — inside the store
 * budget, so the fail-fast churn verdict below always gets to fire first.
 *
 * Residual risk (issue #114 review A2): the cap is a TIMING bound, not proof
 * the page was empty. A page whose cards paint after 9 s is recorded as
 * `waitTimedOut` in the per-page signal, and the zero-card warning plus the
 * churn verdict name how many empty reads hit the cap — an operator must
 * weigh that before treating such a cycle as a site change (three capped
 * reads would still trip the churn floor). The healthy-paint window has been
 * ~1.4–2.2 s across probes, so this is a narrow residual risk, not a normal
 * path; the alternative (no cap) is the 30 s/page churn day that hid the
 * verdict behind `fetch_timed_out` in the first place.
 */
export const DETAIL_ANCHOR_WAIT_MS = 9_000

/**
 * Issue #114: the churn floor. The ratio alone (`empty × 2 ≥ visited`) is
 * true from page 1 on an all-empty day, so a fail-fast version must not judge
 * a single (or two) legitimately empty teaser page. Three empty pages with at
 * least half of the visits empty is the smallest signature that still
 * distinguishes the gateway-gated cycle (5/7 on the 2026-11-11 QA run) from a
 * healthy run with one or two scheduled teasers.
 */
export const CHURN_MIN_EMPTY = 3

/**
 * Issue #120 review A1/A2: the two observable reasons a product has no own
 * price. "unpriced" means no Rp in five ancestor levels (typically out of
 * area); "ambiguous" means the first price-bearing ancestor also held another
 * product — the shared row for an out-of-area card, or a recommendation link
 * inside a priced card. Neither is a card-grammar change, so the warning and
 * the churn verdict name them instead of blaming the site structure.
 */
const OUT_OF_AREA_NOTE = 'out of area or unpriced'
const AMBIGUOUS_NOTE =
  'a price scope holding another product (out of area or a recommendation link)'

/**
 * Issue #114: the churn signature — `empty ≥ 3 AND empty × 2 ≥ visited`.
 * Evaluated after EVERY campaign visit (fail-fast) and exported so the
 * predicate has one definition the tests and the plugin share.
 */
export function isCampaignChurn(empty: number, visited: number): boolean {
  return empty >= CHURN_MIN_EMPTY && empty * 2 >= visited
}

// Scraped hrefs are external input: only alfagift.id or a subdomain of it
// is followed (verbatim isAllowedImageUrl pattern from superindo.ts).
const HOST_SUFFIX = 'alfagift.id'

export function isAllowedAlfagiftUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase()
    return host === HOST_SUFFIX || host.endsWith(`.${HOST_SUFFIX}`)
  } catch {
    return false
  }
}

/**
 * Campaign href grammar: /promo/{slug} — at least one non-empty segment
 * after /promo/ (the live site also ships sub-directory slugs like
 * /promo/S-26-Procal/Promise-Gold-…); the bare listing never matches.
 */
function isCampaignHref(pathname: string): boolean {
  return pathname.startsWith('/promo/') && pathname.length > '/promo/'.length
}

/** Product href grammar: /p/{slug}-{id} — the id segment is numeric. */
function isProductHref(pathname: string): boolean {
  return /^\/p\/[a-z0-9-]+-\d+$/.test(pathname)
}

/**
 * Resolve an href to the product pathname it identifies, or null when it is
 * off-host, off-grammar or malformed. One definition for the card loop and
 * the scope check below, so "is this a product?" cannot drift between them.
 */
function resolveProductHref(href: string | undefined): string | null {
  if (!href) return null
  try {
    const resolved = new URL(href, PROMO_LISTING_URL)
    if (!isAllowedAlfagiftUrl(resolved.toString())) return null
    if (!isProductHref(resolved.pathname)) return null
    return resolved.pathname
  } catch {
    return null
  }
}

/**
 * Campaign detail URLs from the listing DOM, in DOM order, order-preserving
 * deduped, host-allowlisted, off-grammar and off-host hrefs dropped. The
 * freshness contract: the listing sorts fresh campaigns first (verified
 * against the saved fixture at bring-up — the first entries are the
 * currently-active campaigns); the code commits to DOM listing order, no
 * date parsing from slug grammar.
 */
export function parsePromoCampaigns(html: string): string[] {
  const $ = cheerio.load(html)
  const campaigns: string[] = []
  $('a[href]').each((_, element) => {
    const href = $(element).attr('href')
    if (!href) return
    try {
      const resolved = new URL(href, PROMO_LISTING_URL)
      if (!isAllowedAlfagiftUrl(resolved.toString())) return
      if (!isCampaignHref(resolved.pathname)) return
      const url = resolved.origin + resolved.pathname
      if (!campaigns.includes(url)) campaigns.push(url)
    } catch {
      // Malformed href — never a candidate.
    }
  })
  return campaigns
}

/** One parsed product card — the normalization input (design-arch §1.3). */
export interface AlfamartCard {
  /** Product href (/p/{slug}-{id}) — the within-run dedupe key. */
  productHref: string
  name: string
  /** The promo (post-discount) price in integer IDR. */
  price: number
  /** Discount percent from the card's badge, null when the card shows none. */
  discountPct: number | null
  /** Card image URL (extracted for the fixture contract; no CatalogItem field). */
  imageUrl: string | null
}

/**
 * Strip price/percent fragments from a candidate name and collapse
 * whitespace — "5% FILMA Minyak Goreng Pouch 2 L" survives as the name.
 */
function cleanName(text: string): string {
  return text
    .replace(/Rp[\s\u00a0]*[\d.,]+/gi, ' ')
    .replace(/\d+\s*%/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function parseIdr(match: string): number {
  // Indonesian dot-thousands: "43.700" → 43700.
  return Number(match.replace(/\./g, ''))
}

/**
 * Product cards from a campaign detail page. Each /p/{slug}-{id} anchor is
 * the card primitive: a bounded ancestor climb (≤ 5 levels) finds the
 * nearest container that carries an Rp price AND belongs to this card alone
 * (issue #120); fields are probed within that container only. The listed
 * price is what the customer pays — the LAST Rp in card order (the
 * strikethrough original renders before the post-discount price; pinned by
 * the fixture). A card with no parseable price of its OWN is rejected, never
 * guessed and never inherited from a neighbouring card.
 */
export function parseProductCards(html: string): AlfamartCard[] {
  return parseCardsFrom(cheerio.load(html)).cards
}

/**
 * The cards from an ALREADY-loaded document — the parse half of
 * `analyzeCampaignPage`, so one visit loads the DOM once (the page is ~150 KB
 * and every visit would otherwise pay a second parse for the signal).
 *
 * Returns the cards plus the scope-skip counts, so the caller can surface
 * them instead of silently dropping out-of-area cards:
 *  - `productCards` — distinct `/p/{slug}-{id}` products in the DOM (the
 *    denominator: a product with an image anchor and a name anchor is ONE
 *    card, never two);
 *  - `unscopedCards` — distinct products rejected for having no unambiguous
 *    own price;
 *  - `ambiguousCards` — the subset of those whose price-bearing ancestor also
 *    held another product (a shared row/carousel, or a recommendation link
 *    inside the card), i.e. the card may have a price but not one this parser
 *    can honestly attribute.
 */
function parseCardsFrom($: ReturnType<typeof cheerio.load>): {
  cards: AlfamartCard[]
  productCards: number
  unscopedCards: number
  ambiguousCards: number
} {
  type Node = ReturnType<typeof $>
  const cards: AlfamartCard[] = []
  const seen = new Set<string>()
  const productHrefs = new Set<string>()
  // First rejection reason per product, keyed by product href: a repeated
  // own-link anchor can climb to a different scope, but the skip is one
  // product either way (issue #120 review B1).
  const rejected = new Map<string, 'unpriced' | 'ambiguous'>()

  const priceIn = ($node: Node): number | null => {
    const matches = [...$node.text().matchAll(/Rp[\s\u00a0]*([\d.]+)/gi)]
    const last = matches.at(-1)
    return last ? parseIdr(last[1]) : null
  }

  /**
   * Every distinct product href a scope holds, INCLUDING the scope element
   * itself when it is a product anchor (jQuery's `find` does not match self).
   * One href means the scope is this card's own — a card may legitimately
   * repeat its own link (image and name anchors for one product). Two or more
   * mean the scope is shared with other products (the live `row list-product`
   * holds all 50), so its price and first heading belong to a neighbour.
   *
   * Cached per DOM element: every out-of-area card on a page climbs into the
   * SAME shared row, and rescanning its 50 anchors per card is wasted work
   * (38 cards × the row on Festival-Segar). The cache is per parse, so a
   * re-used document never leaks a stale scope.
   */
  const scopeHrefsCache = new WeakMap<object, Set<string>>()
  const productHrefsIn = ($node: Node): Set<string> => {
    const element = $node.get(0)
    const cached = element ? scopeHrefsCache.get(element) : undefined
    if (cached) return cached
    const hrefs = new Set<string>()
    const self = resolveProductHref($node.attr('href'))
    if (self) hrefs.add(self)
    $node.find('a[href]').each((_, child) => {
      const href = resolveProductHref($(child).attr('href'))
      if (href) hrefs.add(href)
    })
    if (element) scopeHrefsCache.set(element, hrefs)
    return hrefs
  }

  /**
   * Issue #142: the first heading-like name that renders inside one of THIS
   * product's own `/p/` anchors within the card scope (the scope itself when
   * the scope IS the anchor — a level-0 card, where every healthy alfagift
   * card carries its name). Anchors of other products inside the scope are
   * skipped, and so is every heading that belongs to no product anchor at
   * all — that text is the scope's foreign content, and naming the card from
   * it is how the #691 phantom bound a neighbour's name and price to this
   * card's href. Same normalization as the scope-wide scan (cleanName, ≥3
   * chars, first in DOM order per own anchor).
   */
  const ownProductName = ($card: Node, productHref: string): string => {
    let name = ''
    const scanAnchor = ($scope: Node): void => {
      $scope.find('p, h1, h2, h3, h4, h5, h6').each((_, nameElement) => {
        if (name) return
        const candidate = cleanName($(nameElement).text() ?? '')
        if (candidate.length >= 3) name = candidate
      })
    }
    if (resolveProductHref($card.attr('href')) === productHref) {
      scanAnchor($card)
      if (name) return name
    }
    $card.find('a[href]').each((_, anchorElement) => {
      if (name) return
      if (resolveProductHref($(anchorElement).attr('href')) !== productHref) return
      scanAnchor($(anchorElement))
    })
    return name
  }

  $('a[href]').each((_, anchorElement) => {
    const anchor = $(anchorElement)
    const productHref = resolveProductHref(anchor.attr('href'))
    if (!productHref) return
    productHrefs.add(productHref)
    if (seen.has(productHref)) return

    // Bounded ancestor climb: the anchor itself already carries the prices
    // on alfagift (the card wraps it), so level 0 usually wins. Issue #120:
    // the first price-bearing ancestor is accepted only when its product
    // hrefs are exactly this anchor's own. A shared row/carousel would
    // donate a neighbour's name and price to an out-of-area card (the
    // Festival-Segar failure: 38 produce cards became the first card's
    // "BenFarm Spicy Wings Ayam 400 g" @ 9.500), so it is rejected — and the
    // rejection is final: every higher ancestor is a superset of the scope,
    // so climbing further can only be less specific.
    let card: Node | null = null
    let ambiguous = false
    let node: Node = anchor
    for (let level = 0; level <= 5 && node.length > 0; level++) {
      if (priceIn(node) !== null) {
        const scopeHrefs = productHrefsIn(node)
        if (scopeHrefs.size === 1 && scopeHrefs.has(productHref)) card = node
        else ambiguous = true
        break
      }
      node = node.parent()
    }
    if (!card) {
      // No price at all in five ancestor levels (unpriced / out of area), or
      // the first price-bearing ancestor is shared (ambiguous: the card may
      // carry a price, but not one this parser can attribute to it alone).
      // Count the PRODUCT once for review; never price it from a neighbour.
      if (!rejected.has(productHref)) {
        rejected.set(productHref, ambiguous ? 'ambiguous' : 'unpriced')
      }
      return
    }

    const price = priceIn(card)
    if (price === null) return

    // Name: the first heading-like text line in the card, price fragments
    // stripped — never keyed on class names.
    let name = ''
    card.find('p, h1, h2, h3, h4, h5, h6').each((_, nameElement) => {
      if (name) return
      const candidate = cleanName($(nameElement).text() ?? '')
      if (candidate.length >= 3) name = candidate
    })
    // Issue #142: that first line must be attributable to THIS product — it
    // has to render inside one of this product's own /p/ anchors within the
    // card scope (the scope itself when the scope IS the anchor). A scope
    // that passes the href check but names another product (a bare link
    // inside foreign card content — the #691 Giv shape: neighbour name,
    // neighbour price, crop bound to the anchor's href) would publish a
    // misbound name/price/crop triple, so it is rejected as ambiguous and
    // counted — never climbed into. A scope with NO heading-like text at all
    // stays the old signal: a name-grammar change (the unparsed-grid class),
    // not a phantom.
    const ownName = ownProductName(card, productHref)
    if (!name) return
    if (!ownName) {
      if (!rejected.has(productHref)) rejected.set(productHref, 'ambiguous')
      return
    }
    name = ownName

    const discountMatch = card.text().match(/(\d+)\s*%/)
    const image = card.find('img[src]').first().attr('src') ?? null

    seen.add(productHref)
    cards.push({
      productHref,
      name,
      price,
      discountPct: discountMatch ? Number(discountMatch[1]) : null,
      imageUrl: image && isAllowedAlfagiftUrl(image) ? image : null,
    })
  })

  // A product whose repeated anchor parsed after an earlier rejection is a
  // published card, not a skip — count distinct REJECTED products, never raw
  // anchors (issue #120 review B1).
  const rejectedHrefs = [...rejected.keys()].filter((href) => !seen.has(href))
  return {
    cards,
    productCards: productHrefs.size,
    unscopedCards: rejectedHrefs.length,
    ambiguousCards: rejectedHrefs.filter((href) => rejected.get(href) === 'ambiguous').length,
  }
}

/** One campaign page's parse plus the typed churn signal (issue #114). */
export interface CampaignPageAnalysis {
  cards: AlfamartCard[]
  /**
   * Raw product anchors in the rendered DOM — `PRODUCT_ANCHOR_SELECTOR`, the
   * same selector the browser tier waits on. Unlike `cards.length` it counts
   * anchors the card grammar rejected, so "the grid rendered but the card
   * shape changed" is distinguishable from "the grid never rendered".
   */
  productAnchors: number
  /**
   * Issue #120 review B1: distinct `/p/{slug}-{id}` products in the DOM —
   * the denominator for a skip warning. A product that repeats its own link
   * (image anchor + name anchor) is ONE card here while `productAnchors` is
   * two, so "skipped N of M product card(s)" is honest.
   */
  productCards: number
  /**
   * Issue #120: distinct products rejected because no price-bearing ancestor
   * was the card's OWN scope — no Rp inside the card at all (out of area or
   * unpriced), or the first price-bearing ancestor also held another `/p/`
   * product (a shared row/carousel, or a recommendation link inside the
   * card). Counted once per product, never per anchor. These are the cards
   * the old nearest-price climb silently mispriced from a neighbour; they are
   * never published, and the plugin's warning names the count and the cause.
   */
  unscopedCards: number
  /**
   * Issue #120 review A2: the subset of `unscopedCards` whose price-bearing
   * ancestor held another product — the card may have a price of its own, but
   * not one this parser can attribute unambiguously. The warning must say
   * "no unambiguous own price", never "no price in their own card".
   */
  ambiguousCards: number
  /**
   * Whether the page hydrated: true with any product anchor, or with a
   * non-empty `h1`. The plain Nuxt shell — what a plain curl gets, and what a
   * gateway-blanked page leaves behind — carries no h1 at all (verified
   * 2026-11-11: the 4,398-byte shell has zero h1 and zero product anchors),
   * so `hydrated: false` with zero anchors is a bare shell, not a teaser.
   */
  hydrated: boolean
}

/**
 * A non-empty document heading, the cheapest class-name-free hydration
 * signal. Deliberately NOT scoped to a campaign header: the store's contract
 * is "a page that rendered its own chrome", and the observed bare shell has
 * no heading at all. A future generic page h1 would weaken the distinction,
 * which is why the per-page signal keeps the anchor count next to it (a page
 * with anchors is classed by the anchors, not by this proxy).
 */
function hasPageHeading($: ReturnType<typeof cheerio.load>): boolean {
  return $('h1')
    .toArray()
    .some((element) => $(element).text().trim().length >= 3)
}

/**
 * Issue #114: parse a campaign page once and return the cards plus the typed
 * per-page signal. One cheerio load per visit: the anchor count and hydration
 * check ride the same document as the card parse.
 */
export function analyzeCampaignPage(html: string): CampaignPageAnalysis {
  const $ = cheerio.load(html)
  const parsed = parseCardsFrom($)
  // Issue #114 review B3: the SAME constant the browser tier waits on — a
  // selector change must move both or the signal counts a different grid.
  const productAnchors = $(PRODUCT_ANCHOR_SELECTOR).length
  return {
    cards: parsed.cards,
    productAnchors,
    productCards: parsed.productCards,
    unscopedCards: parsed.unscopedCards,
    ambiguousCards: parsed.ambiguousCards,
    hydrated: productAnchors > 0 || hasPageHeading($),
  }
}

/** AlfamartCard → the catalog item the pipeline validates (astro semantics). */
export function toCatalogItem(card: AlfamartCard, campaignUrl: string): CatalogItem {
  return {
    name: card.name,
    brand: null,
    unit: null,
    price: card.price,
    // parsePromo's /diskon\s+(\d+)\s*%/ pattern claims discount_pct with
    // zero new parser code (design-arch §1.3).
    promoLabels: card.discountPct !== null ? [`Diskon ${card.discountPct}%`] : null,
    // The CAMPAIGN URL is the deep link: one campaign = one outbox batch
    // keyed by page; per-product /p/ deep links need a CatalogItem contract
    // extension — deferred (PM §6.4).
    pageUrl: campaignUrl,
  }
}

export function createAlfamartPlugin(config: StoreConfig): CatalogStorePlugin {
  return {
    config,
    listItems(ctx: FetchContext): Effect.Effect<CatalogItem[], FetchError> {
      return Effect.gen(function* () {
        const listing = yield* ctx.fetchRendered(PROMO_LISTING_URL, {
          waitForSelector: CAMPAIGN_ANCHOR_SELECTOR,
        })
        const campaigns = parsePromoCampaigns(listing)
        if (campaigns.length === 0) {
          return yield* new ScrapeStructureError({
            url: PROMO_LISTING_URL,
            message:
              'Alfamart listing showed 0 promo campaigns — the site structure changed ' +
              'or the gateway gated the browser (issue #322 sentinel: never a silent zero)',
          })
        }

        // Chromium visit budget = maxPages campaign visits/cycle (design-arch
        // §5): the slice happens BEFORE any detail visit, so the budget is
        // hard-bounded at 1 + maxPages navigations regardless of how many
        // campaigns are live.
        const items: CatalogItem[] = []
        const seenHrefs = new Set<string>()
        const plan = campaigns.slice(0, config.maxPages)
        // Issue #29: a tier that cannot screenshot (the plain tier) keeps
        // today's page-URL evidence and gets no capture warnings.
        const canCapture = typeof ctx.captureCards === 'function'
        const emptyCampaignUrls: string[] = []
        // Issue #114: the typed per-page signal, reported after every visit so
        // an interrupted store (a budget cut, a crash) still leaves status.json
        // naming what the cycle saw. The classes (issue #114 review A3) are
        // part of the signal: a hydrated-but-empty page is a teaser (site
        // content), a bare shell is the gateway blanking the page, and a
        // rendered grid whose cards did not parse is a card-grammar problem.
        const campaignPages: CampaignPageRead[] = []
        // The class split of the EMPTY reads, counted once here and shared by
        // the warning, the churn error and the pipeline's journal line
        // (issue #114 review B2).
        const emptyClasses = campaignPageClassCounts()
        // Issue #120 review A1/A2: what the EMPTY pages' skipped scopes say
        // about the cause. A rendered grid whose cards carry no price of
        // their own is out of area/unpriced (or ambiguous), NOT a grammar
        // change; the churn verdict must name that instead of blaming the
        // site structure. Counted per distinct card, not per anchor.
        const emptyScopeSkips = { cards: 0, ambiguous: 0, pages: 0 }
        // Issue #142: deterministic same-key-per-scrape resolution. One
        // sighting per product key survives a scrape (the payload's product
        // key — makeProductKey of the card name, the identity these
        // null-brand/unit items publish under). Equal prices dedupe with a
        // count; DISAGREEING prices are the grammar defect the #691 pairs
        // proved: the lowest price (the actual customer-facing promo) is kept
        // deterministically and every conflict is warned through the typed
        // channel and counted for the run report — never silently, and never
        // papered over. A settled loser is tombstoned (`droppedRun`) so the
        // survivor can replace it wherever it appeared; page-local losers are
        // spliced out before the shortfall measure and the settle see them.
        type SameKeySlot = { kind: 'page'; ref: CatalogItem } | { kind: 'run'; index: number }
        type SameKeySighting = {
          slot: SameKeySlot
          price: number
          name: string
          hasEvidence: boolean
        }
        const sameKey = new Map<string, SameKeySighting>()
        const droppedRun = new Set<number>()
        let sameKeyDuplicates = 0
        const sameKeyConflicts: { name: string; kept: number; dropped: number }[] = []
        // Issue #142 scope 4: one crop identity serves exactly one product
        // key per scrape (bindEvidenceIdentity). A conflict drops the
        // EVIDENCE (never the price) and warns — the item falls back to the
        // campaign URL.
        const evidenceIdentities = new Map<string, string>()
        let evidenceIdentityConflicts = 0
        for (const campaignUrl of plan) {
          // One navigation per campaign, exactly as before: when the tier can
          // screenshot, the visit ALSO crops each /p/ card while the page is
          // live (issue #29) — the card is the review evidence; the plugin
          // never re-visits a page for it.
          // Issue #114: the detail anchor wait is capped at 9 s (an optional
          // wait on a page that will never render the anchor otherwise burns
          // the navigation's 30 s for a DOM that is read anyway). Review A2:
          // the wait outcome is carried into the per-page signal, so a capped
          // read is never presented as a site verdict without its timing.
          let waitOutcome: { timedOut: boolean; waitedMs: number } | undefined
          const detailOptions = {
            waitForSelector: PRODUCT_ANCHOR_SELECTOR,
            waitForSelectorOptional: true,
            waitForSelectorTimeoutMs: DETAIL_ANCHOR_WAIT_MS,
            onWait: (outcome: { timedOut: boolean; waitedMs: number }) => {
              waitOutcome = outcome
            },
          }
          const visit: RenderedCards = canCapture
            ? yield* ctx.captureCards!(campaignUrl, {
                ...detailOptions,
                capture: itemCardCapture(PRODUCT_ANCHOR_SELECTOR),
              })
            : {
                html: yield* ctx.fetchRendered(campaignUrl, detailOptions),
                cards: [] as CardCapture[],
              }
          const analysis = analyzeCampaignPage(visit.html)
          const parsed = analysis.cards
          const pageRead: CampaignPageRead = {
            url: campaignUrl,
            hydrated: analysis.hydrated,
            productAnchors: analysis.productAnchors,
            waitTimedOut: waitOutcome?.timedOut ?? false,
            waitedMs: waitOutcome?.waitedMs ?? 0,
          }
          campaignPages.push(pageRead)
          if (parsed.length === 0) {
            // Not a churn verdict on its own — and genuinely reachable since
            // issue #360: teaser/event campaigns (e.g. /promo/UCOllect, whose
            // gateway call is literally `v2/products/promotions/undefined`)
            // held 0 /p/ anchors for 93s+ observed 2026-11-01, while real
            // campaigns render 50 anchors in ~25s through the tunnel. The
            // optional detail wait reads the DOM anyway, so an anchor-less
            // teaser lands here instead of killing the store as FetchTransport.
            // Record it, keep going — the churn signature below decides the
            // cycle's fate (A4).
            const kind = campaignPageClass(pageRead)
            emptyClasses[kind] += 1
            emptyCampaignUrls.push(campaignUrl)
            if (analysis.unscopedCards > 0) {
              emptyScopeSkips.cards += analysis.unscopedCards
              emptyScopeSkips.ambiguous += analysis.ambiguousCards
              emptyScopeSkips.pages += 1
            }
            // Issue #114: the warning carries the typed class, so the operator
            // reading the log/status can tell a hydrated teaser, a rendered
            // grid whose card grammar broke, and a gateway-blanked bare shell
            // apart without a live probe (review A3). A capped wait says so:
            // the page may simply have painted after the cap (review A2).
            const timingNote = pageRead.waitTimedOut
              ? `the product-anchor wait timed out after ${pageRead.waitedMs}ms`
              : ''
            // Issue #120 review A1/A2: a rendered grid whose cards carry no
            // price of their own is not necessarily a grammar change —
            // out-of-area cards are rejected, not mispriced. When EVERY
            // product was rejected for scope, name that cause (out of area /
            // unpriced, or no unambiguous own price) instead of blaming the
            // grammar; when only some were, keep the grammar verdict and add
            // the scope count.
            const allScopeSkipped =
              analysis.productCards > 0 && analysis.unscopedCards === analysis.productCards
            let message: string
            if (kind === 'unparsed-grid') {
              if (allScopeSkipped) {
                message =
                  `Alfamart campaign page rendered 0 priced cards from ` +
                  `${pageRead.productAnchors} product anchor(s) — ` +
                  (analysis.ambiguousCards > 0
                    ? `every card lacks an unambiguous own price (each had ${AMBIGUOUS_NOTE})`
                    : `every card is ${OUT_OF_AREA_NOTE} (no price in its own card scope)`)
              } else {
                message =
                  `Alfamart campaign page rendered 0 priced cards from ` +
                  `${pageRead.productAnchors} product anchor(s) — the card grammar changed` +
                  (analysis.unscopedCards > 0
                    ? `; ${analysis.unscopedCards} card(s) have no unambiguous own price`
                    : '')
              }
            } else {
              message =
                'Alfamart campaign page rendered 0 product cards — skipped as a possible teaser'
            }
            const detail = allScopeSkipped
              ? timingNote
                ? ` (${timingNote})`
                : ''
              : ` (${describeCampaignPageClass(kind)}${timingNote ? `; ${timingNote}` : ''})`
            ctx.warn(`${message}: ${campaignUrl}${detail}`)
          } else if (analysis.unscopedCards > 0) {
            // Issue #120: some cards on a healthy page carry no unambiguous
            // own price. They are rejected, never priced from the shared row;
            // the warning names the cause and is the review surface for the
            // skip, per page. Review A2: an own-priced card can still be
            // ambiguous when its scope holds another product (a recommendation
            // link), so "no price in their own card" must not be claimed.
            const unpriced = analysis.unscopedCards - analysis.ambiguousCards
            const cause =
              analysis.ambiguousCards === 0
                ? `with no price in their own card (${OUT_OF_AREA_NOTE})`
                : analysis.ambiguousCards === analysis.unscopedCards
                  ? `with no unambiguous own price — ${analysis.ambiguousCards} had ${AMBIGUOUS_NOTE}`
                  : `with no unambiguous own price — ${analysis.ambiguousCards} had ${AMBIGUOUS_NOTE}, ` +
                    `${unpriced} had no price of their own (${OUT_OF_AREA_NOTE})`
            ctx.warn(
              `Alfamart: skipped ${analysis.unscopedCards} of ${analysis.productCards} ` +
                `product card(s) ${cause}; a neighbouring card's name/price was not used: ` +
                campaignUrl
            )
          }
          // Issue #114: the typed signal, refreshed after EVERY visit.
          ctx.recordScrapeSignal?.({
            visited: campaignPages.length,
            empty: emptyCampaignUrls.length,
            emptyClasses: { ...emptyClasses },
            pages: [...campaignPages],
          })
          // Issue #114: fail-fast churn verdict, evaluated after every visit
          // (never only after the loop). The check runs BEFORE the next fetch
          // — the loop cannot be cut by the store budget with the signature
          // already established — and the capped wait above keeps a churn day
          // well inside the budget, so this typed verdict, not
          // `fetch_timed_out`, is the outcome the operator sees. A budget cut
          // before the signature is reached is still an honest timeout.
          if (isCampaignChurn(emptyCampaignUrls.length, campaignPages.length)) {
            return yield* campaignChurnError(
              emptyCampaignUrls,
              emptyClasses,
              campaignPages,
              plan.length,
              'churn-signature',
              emptyScopeSkips
            )
          }
          if (parsed.length === 0) continue
          // One index for the page (thermos B1, PR #30): resolving a card key
          // to its crop is a map lookup, not a fresh URL parse per item.
          const evidenceByPath = indexCaptures(visit.cards, (key) =>
            captureKeyPath(key, campaignUrl)
          )
          // This page's items, kept so the shortfall is measured against the
          // items the page contributed (a product already claimed by an
          // earlier campaign is skipped by the dedupe and is not this page's
          // shortfall).
          const pageItems: CatalogItem[] = []
          for (const card of parsed) {
            // Within-run dedupe key: the product href (astro's product_id
            // has no DOM equivalent; campaigns overlap on shared promos).
            if (seenHrefs.has(card.productHref)) continue
            seenHrefs.add(card.productHref)
            const item = toCatalogItem(card, campaignUrl)
            // The card's crop, keyed by the same /p/ pathname the parse
            // resolved — a skipped or oversize crop leaves no evidence, and
            // the item keeps today's campaign-URL evidence.
            const evidence = evidenceByPath.get(card.productHref) ?? null
            // Issue #142: one sighting per product key per scrape (the
            // payload key these items publish under).
            const productKey = makeProductKey(card.name, null, null)
            // Issue #142: a crop binds to exactly the product whose anchor
            // yielded it — an identity already owned by another product key
            // must not serve a second one (the #691 shared-crop-file
            // artifact). The evidence drops; the price data stays.
            let bound: ItemEvidence | null = evidence
            if (
              evidence &&
              bindEvidenceIdentity(evidenceIdentities, evidence.key, productKey) === 'conflict'
            ) {
              bound = null
              evidenceIdentityConflicts += 1
              ctx.warn(
                `Alfamart: card crop "${evidence.key}" is already bound to another product ` +
                  'key — evidence dropped, the item keeps its page URL ' +
                  '(issue #142 crop-to-key binding)'
              )
            }
            const existing = sameKey.get(productKey)
            if (!existing) {
              pageItems.push(bound ? { ...item, evidence: bound } : item)
              sameKey.set(productKey, {
                slot: { kind: 'page', ref: pageItems[pageItems.length - 1]! },
                price: card.price,
                name: card.name,
                hasEvidence: bound !== null,
              })
              continue
            }
            if (existing.price === card.price) {
              // The same product at the same deal: the first sighting stays
              // (deterministic), the duplicate is counted. A crop-less
              // survivor may adopt the duplicate's own crop — the price
              // agrees, so the deal is identical and the crop's identity was
              // bound to this same product key above. A settled survivor is
              // copied forward (tombstoned) so its page's shortfall measure
              // and settle are not re-run for it.
              sameKeyDuplicates += 1
              if (!existing.hasEvidence && bound !== null) {
                const base =
                  existing.slot.kind === 'page' ? existing.slot.ref : items[existing.slot.index]!
                const adopted: CatalogItem = { ...base, evidence: bound }
                if (existing.slot.kind === 'page') {
                  pageItems[pageItems.indexOf(existing.slot.ref)] = adopted
                } else {
                  droppedRun.add(existing.slot.index)
                  pageItems.push(adopted)
                }
                sameKey.set(productKey, {
                  slot: { kind: 'page', ref: adopted },
                  price: existing.price,
                  name: existing.name,
                  hasEvidence: true,
                })
              }
              continue
            }
            // Disagreeing prices for one product key: the grammar defect the
            // #691 pairs proved (a neighbour's price riding a sighting).
            // Deterministic winner: the LOWEST price — what the customer
            // actually pays at the campaign; the higher value is by
            // definition not the promo the customer-facing card sells. The
            // winner keeps its OWN item and its OWN crop (the loser's crop
            // never rides it — that is the misbind vector), and the conflict
            // is warned + counted below.
            sameKeyConflicts.push({
              name: card.name,
              kept: Math.min(existing.price, card.price),
              dropped: Math.max(existing.price, card.price),
            })
            if (card.price >= existing.price) continue
            if (existing.slot.kind === 'run') droppedRun.add(existing.slot.index)
            else pageItems.splice(pageItems.indexOf(existing.slot.ref), 1)
            pageItems.push(bound ? { ...item, evidence: bound } : item)
            sameKey.set(productKey, {
              slot: { kind: 'page', ref: pageItems[pageItems.length - 1]! },
              price: card.price,
              name: card.name,
              hasEvidence: bound !== null,
            })
          }
          // A shortfall is a warning, never a failure (issue #29): the run
          // keeps publishing, and the affected items fall back to the page
          // URL. One line per page, with the reasons tallied. Gated on the
          // capture having RUN — a tier/page that cannot screenshot has no
          // crops to lose. Measured BEFORE the settle below, which releases
          // the bytes the measure counts.
          warnCaptureGap(ctx.warn, {
            storeName: 'Alfamart',
            pageUrl: campaignUrl,
            items: pageItems,
            captures: visit.cards,
            captureAttempted: visit.captureAttempted,
            captureNote: visit.captureNote,
          })
          // Settle this page's crops NOW (issue #31): upload them while this
          // is the only page's material resident, and append only the items
          // that carry object URLs. Retaining the bytes until the whole run
          // was scraped was the ~2.5 GB worst case; the run's peak is one
          // page's crops, and a failed upload is a warning with the item on
          // the campaign URL — never a failed store.
          const settled = yield* settlePageEvidence(ctx.uploadEvidence, campaignUrl, pageItems)
          const settledBase = items.length
          items.push(...settled)
          // Issue #142: the settle returns index-aligned items (new objects —
          // the bytes are released), so every sighting still tracked as a
          // page slot becomes a run index for the rest of the scrape.
          for (const sighting of sameKey.values()) {
            if (sighting.slot.kind !== 'page') continue
            const at = pageItems.indexOf(sighting.slot.ref)
            sighting.slot = { kind: 'run', index: settledBase + at }
          }
        }
        // Issue #142: the typed same-key summary — the operator's (and the
        // run report's, via the existing per-store warnings) view of the
        // phantom pressure this scrape saw. Zero-count segments are omitted
        // so a clean read never mentions defects it did not see; the
        // per-conflict detail is bounded so a poisoned page cannot flood the
        // journal.
        if (sameKeyDuplicates > 0 || sameKeyConflicts.length > 0 || evidenceIdentityConflicts > 0) {
          const parts: string[] = []
          if (sameKeyDuplicates > 0)
            parts.push(`${sameKeyDuplicates} duplicate sighting(s) deduped`)
          if (sameKeyConflicts.length > 0) {
            parts.push(`${sameKeyConflicts.length} price conflict(s) resolved to the lowest price`)
          }
          if (evidenceIdentityConflicts > 0) {
            parts.push(`${evidenceIdentityConflicts} crop(s) unbound from a second product key`)
          }
          ctx.warn(`Alfamart same-key resolution: ${parts.join(', ')} (issue #142)`)
          for (const conflict of sameKeyConflicts.slice(0, 5)) {
            ctx.warn(
              `Alfamart same-key resolution: "${conflict.name}" sighted at ${conflict.dropped} ` +
                `and ${conflict.kept} in one scrape — kept ${conflict.kept} (lowest, the ` +
                'customer-facing promo); the higher sighting is a card-grammar defect ' +
                '(issue #142)'
            )
          }
          if (sameKeyConflicts.length > 5) {
            ctx.warn(
              `Alfamart same-key resolution: +${sameKeyConflicts.length - 5} more price ` +
                'conflict(s) resolved to the lowest price (issue #142)'
            )
          }
        }
        // Issue #114 review A1: a COMPLETED all-empty cycle must never publish
        // as a green store with zero items — including a cycle too small for
        // the ratio floor (a /promo listing that shrank to 1–2 campaigns, the
        // production shape the floor cannot judge: 1-of-1 and 2-of-2 are
        // exactly 100 % empty). The floor still guards 1–2 empty pages among
        // many; this guard restores the zero-item invariant for the cycle that
        // finished with nothing at all. Fail-fast already owns ≥ 3.
        if (campaignPages.length > 0 && emptyCampaignUrls.length === campaignPages.length) {
          return yield* campaignChurnError(
            emptyCampaignUrls,
            emptyClasses,
            campaignPages,
            plan.length,
            'all-empty-cycle',
            emptyScopeSkips
          )
        }
        // Issue #142: a same-key loser settled on an earlier page is
        // tombstoned, never published — the deterministic survivor is the one
        // sighting that leaves the plugin.
        return items.filter((_, index) => !droppedRun.has(index))
      })
    },
  }
}

/**
 * Issue #114: the churn verdict. The message keeps the pre-#114 opening
 * (`N/M visited campaign pages rendered 0 product cards … discarding the
 * cycle`) so the operator's search and the monitor's prose still match, and
 * adds WHICH rule tripped, how far into the plan it tripped, the class split
 * the typed signal distinguishes, and how many empty reads were capped (a
 * slow-but-healthy page must not masquerade as a site change). Issue #120
 * review A1/A2: when the empty pages' cards were rejected for scope, the
 * cause (out of area/unpriced, or an ambiguous price scope) replaces the
 * blanket "site structure changed or the gateway gated" claim.
 */
function campaignChurnError(
  emptyCampaignUrls: string[],
  emptyClasses: Record<CampaignPageClass, number>,
  campaignPages: CampaignPageRead[],
  planned: number,
  trigger: 'churn-signature' | 'all-empty-cycle',
  scopeSkips: { cards: number; ambiguous: number; pages: number }
): ScrapeStructureError {
  const empty = emptyCampaignUrls.length
  const visited = campaignPages.length
  const emptySet = new Set(emptyCampaignUrls)
  const capped = campaignPages.filter((page) => emptySet.has(page.url) && page.waitTimedOut).length
  const shown = emptyCampaignUrls.slice(0, 5).join(', ')
  const why =
    trigger === 'churn-signature'
      ? `the churn signature (empty ≥ ${CHURN_MIN_EMPTY} and empty × 2 ≥ visited) tripped ` +
        `after ${visited} of ${planned} planned pages`
      : `every visited campaign page was empty — a completed all-empty cycle ` +
        `(${visited} of ${planned} planned pages)`
  const timing =
    capped > 0 ? `; ${capped} hit the ${DETAIL_ANCHOR_WAIT_MS}ms product-anchor cap` : ''
  // Issue #120 review A1/A2: when the empty pages' cards were rejected for
  // scope, the cause is out of area / unpriced (or an ambiguous price scope),
  // not a site-structure change. Name it first; keep the gateway/structure
  // sentence only for the empty pages that were not scope skips (bare shells,
  // teasers, grammar breaks).
  const scopeCause =
    scopeSkips.pages > 0
      ? `${scopeSkips.cards} card(s) on ${scopeSkips.pages} empty page(s) have no ` +
        (scopeSkips.ambiguous === scopeSkips.cards
          ? `unambiguous own price (each had ${AMBIGUOUS_NOTE})`
          : scopeSkips.ambiguous > 0
            ? `unambiguous own price (${scopeSkips.ambiguous} had ${AMBIGUOUS_NOTE}, ` +
              `the rest had no price of their own either: ${OUT_OF_AREA_NOTE})`
            : `price of their own (${OUT_OF_AREA_NOTE})`)
      : ''
  const otherCause =
    scopeSkips.pages < empty ? 'the site structure changed or the gateway gated the browser' : ''
  const cause =
    [scopeCause, otherCause].filter(Boolean).join('; ') ||
    'the site structure changed or the gateway gated the browser'
  return new ScrapeStructureError({
    url: PROMO_LISTING_URL,
    message:
      `Alfamart ${empty}/${visited} visited campaign pages rendered 0 product cards — ` +
      `${cause}; ${why} — discarding ` +
      `the cycle (${describeCampaignPageSplit(emptyClasses)}; empty: ${shown}` +
      `${empty > 5 ? ', …' : ''}${timing})`,
  })
}
