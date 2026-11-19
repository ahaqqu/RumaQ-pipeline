// Tip Top Supermarket (tiptop.co.id) — the first plain-fetch catalog store
// with per-card promo periods (issue #375 wave-2). The promo pages are
// server-rendered HTML with the discounted price directly in the card — no
// OCR, no R2, no novelty state (astro semantics), fetched Tier-1.
//
// Probed 2026-11-03 (live + Wayback snapshots 2025-02-09, 2025-05-21,
// 2025-09-17, 2026-02-12): the card template is unchanged across those 21
// months, anchored on the site's own classes (the template predates every
// CSS-framework churn risk):
//   - `/promo-products/katalog` (biweekly catalog) and `/promo-products/jsm`
//     (weekly Fri-Sun JSM) share one template; `/promo-products` redirects to
//     the katalog page, so those two paths are the whole source. Outside an
//     active period a page serves an explicit empty state
//     ("Maaf, Belum ada promo untuk saat ini") — the site's own legit-empty
//     declaration, a warn, never structural churn.
//   - card = `a.pop-link.product…` with `span.product__name`,
//     optional `span.product__price` ("Rp. 66.800"), and `<p>` lines:
//     "Harga /toples" (unit), "Promo Harga /bks" (unit, promo-window flavor),
//     "Beli 2 Gratis 1*" / "Diskon 50%" / "Harga Super Heboh" (promo text),
//     "*Varian Sama" (footnote). Brand teaser cards carry a name but no
//     price — they are skipped, never guessed.
//   - period: the tab header's "Periode 01-15 November 2026" h3 — rides every
//     item from that page as `period`; the payload's parsePeriod turns it
//     into validFrom/validUntil. Cross-month ranges ("30 Okt - 01 Nov") fall
//     through parsePeriod's range regex to its bare-single-date fallback and
//     yield an until-only pair — the until date happens to be the true end
//     of a JSM window, so the behavior is correct by construction; pinned by
//     the pipeline test (validFrom: null, validUntil: the last date).
//   - NO strikethrough/original price exists in the observed grammar (live
//     page plus every archived snapshot — one `product__price` span, zero
//     del/strike markup). The CatalogItem.originalPrice plumbing added for
//     this store (issue #375) is ready for the day the DOM grows one; this
//     parser commits to what the pages actually show.
//   - the card grid is SERVER-CAPPED at 12 (`<!--max 12 img -->` in the
//     page plus a client-side "Lihat Selengkapnya" toggle): a period with
//     more than 12 products publishes the first 12 only — the plugin warns
//     when a page rides the cap so the truncation is observable in
//     status.json. Deeper coverage is the per-period PDF (header "Download"
//     link) — a future indomaret-style brochure path; the capped sample is
//     the sanctioned source here per the issue's "plain-HTML price-source
//     path".

import * as cheerio from 'cheerio'
import { Effect } from 'effect'

import { parseIdrValue } from '../ocr/parse.js'
import type { StoreConfig } from '../config.js'
import { MaxPagesExceeded, ScrapeStructureError, type FetchError } from '../fetch/errors.js'
import type { CatalogItem, CatalogStorePlugin, FetchContext } from './types.js'

export const KATALOG_URL = 'https://www.tiptop.co.id/promo-products/katalog'
export const JSM_URL = 'https://www.tiptop.co.id/promo-products/jsm'

export const PROMO_PAGES = [KATALOG_URL, JSM_URL]

/** The site's own "no active promo" declaration (dormant jsm weeks). */
export const EMPTY_PROMO_SELECTOR = 'h3.search-result__main__head'
const EMPTY_PROMO_TEXT = 'belum ada promo'

/**
 * The card grid's server-side cap (`<!--max 12 img -->` plus a client-side
 * "Lihat Selengkapnya" toggle — the rest of a big period only exists behind
 * the per-period PDF). A page AT the cap is warned so a truncating period is
 * observable in status.json, never a silent partial.
 */
export const CARD_GRID_CAP = 12

/**
 * One parsed promo card — the normalization input.
 *
 * QA-11(b) field discipline (2026-11-18 OCR QA, issue #160): the card DOM
 * carries NO brand element — verified on the live page 2026-11-20 and in
 * every saved fixture (the card is `product__name`, `product__price`, the
 * unit line and promo text; the only "brand" on the site is a nav link to
 * /news/brand). So `brand` is null in the mapping and the name string is
 * never mined for one; the unit below IS the source's structured size line
 * and rides exactly when the card prints it (the QA's 3/10 raw_unit-NULL
 * tip-top rows are cards without the "Harga /x" line — nothing to populate
 * from).
 */
export interface TipTopCard {
  name: string
  /** Discounted price in integer IDR, null when the card shows none. */
  price: number | null
  /** Package noun from the "Harga /toples" line ("toples"), null when absent. */
  unit: string | null
  /** Promo text lines, verbatim off the card (footnotes and bare "Promo" dropped). */
  promoLabels: string[]
}

/** One promo page's parse: the period header text plus its cards. */
export interface TipTopPage {
  period: string | null
  cards: TipTopCard[]
}

/** "Harga /toples" / "Promo Harga /bks" → the package noun ("toples"). */
export function parseUnitLine(text: string): string | null {
  const match = /^(?:promo\s+)?harga\s*\/\s*(\S+)/i.exec(text.trim())
  return match ? match[1]! : null
}

export function parsePromoCards(html: string): TipTopPage {
  const $ = cheerio.load(html)

  // Period: the tab header h3 that starts with "Periode" ("Promo Katalog" is
  // the sibling heading). First match wins; absent on the empty state.
  let period: string | null = null
  $('header.tab__content__header h3').each((_, element) => {
    if (period) return
    const text = $(element).text().replace(/\s+/g, ' ').trim()
    if (/^periode/i.test(text)) period = text
  })

  const cards: TipTopCard[] = []
  $('a.pop-link').each((_, anchor) => {
    const card = $(anchor)
    const name = card.find('span.product__name').first().text().replace(/\s+/g, ' ').trim()
    if (!name) return

    const priceText = card.find('span.product__price').first().text().trim()
    const price = priceText ? parseIdrValue(priceText) : null

    // The unit line is whatever p matches the "Harga /x" grammar (observed as
    // the p after the price span, but the grammar — not the position — is the
    // contract); promo-only cards carry none.
    const unit: string | null = (() => {
      let found: string | null = null
      card.find('p').each((__, p) => {
        if (found) return
        found = parseUnitLine(($(p).text() ?? '') as string)
      })
      return found
    })()

    // Promo text: every p that is not the unit line, a bare "Promo" filler,
    // or an asterisk footnote ("*Varian Sama" — a purchase condition, not a
    // price mechanic; parsePromo has no pattern for it either way).
    const promoLabels: string[] = []
    card.find('p').each((__, p) => {
      const text = (($(p).text() ?? '') as string).replace(/\s+/g, ' ').trim()
      if (!text) return
      if (parseUnitLine(text)) return
      if (/^promo$/i.test(text)) return
      if (text.startsWith('*')) return
      promoLabels.push(text)
    })

    cards.push({ name, price, unit, promoLabels })
  })

  return { period, cards }
}

export function isEmptyPromoPage(html: string): boolean {
  const $ = cheerio.load(html)
  const head = $(EMPTY_PROMO_SELECTOR).first().text()
  return head.toLowerCase().includes(EMPTY_PROMO_TEXT)
}

/**
 * TipTopCard → the catalog item the pipeline validates. Cards without a
 * parseable price (brand teasers, promo-only bundles) are skipped, never
 * guessed — a published item always carries the price the customer pays.
 */
export function toCatalogItem(
  card: TipTopCard,
  pageUrl: string,
  period: string | null
): CatalogItem | null {
  if (card.price === null) return null
  return {
    name: card.name,
    brand: null,
    unit: card.unit,
    price: card.price,
    promoLabels: card.promoLabels.length > 0 ? card.promoLabels : null,
    pageUrl,
    period,
  }
}

export function createTipTopPlugin(config: StoreConfig): CatalogStorePlugin {
  return {
    config,
    listItems(ctx: FetchContext): Effect.Effect<CatalogItem[], FetchError> {
      return Effect.gen(function* () {
        // maxPages caps fetched promo pages (the vision quota guard never
        // applies here — no OCR — but the cap stays the store's page budget).
        // Issue #176 (owner decision): a list larger than the budget fails
        // typed instead of silently scraping a prefix. PROMO_PAGES is fixed
        // at two, so only a cap configured below the list can trip this —
        // which is exactly when it should trip.
        if (PROMO_PAGES.length > config.maxPages) {
          return yield* new MaxPagesExceeded({
            url: PROMO_PAGES[0]!,
            message:
              `tip-top: the promo list holds ${PROMO_PAGES.length} pages — ` +
              `maxPages ${config.maxPages}; raise maxPages to cover the tail ` +
              '(issue #176: overflow fails the store, never a truncated publish)',
          })
        }
        const visited = PROMO_PAGES
        const items: CatalogItem[] = []
        const churnedPages: string[] = []
        for (const url of visited) {
          const html = yield* ctx.fetchHtml(url)
          if (isEmptyPromoPage(html)) {
            // The site's own dormant declaration (jsm outside Fri-Sun) — not
            // churn, but recorded so a page dormant for weeks stays visible.
            ctx.warn(`Tip Top page shows no active promo (site empty-state): ${url}`)
            continue
          }
          const page = parsePromoCards(html)
          if (page.cards.length >= CARD_GRID_CAP) {
            ctx.warn(
              `Tip Top page rides the server's 12-card grid cap — a larger period publishes ` +
                `only the first ${CARD_GRID_CAP} cards here (deeper coverage is the per-period ` +
                `PDF): ${url}`
            )
          }
          let pageCounted = 0
          for (const card of page.cards) {
            const item = toCatalogItem(card, url, page.period)
            if (item) {
              items.push(item)
              pageCounted++
            }
          }
          // A page that is neither dormant nor holding priced cards is a
          // structural anomaly (template redesign, challenge page).
          if (pageCounted === 0) churnedPages.push(url)
        }
        // The churn signature (FetchContext contract): ≥ half the visited
        // pages yielded nothing. With the two promo pages, one anomalous page
        // already fails the store — the dormant state is explicit above, so
        // marker-less emptiness has no legit reading.
        if (visited.length > 0 && churnedPages.length * 2 >= visited.length) {
          return yield* new ScrapeStructureError({
            url: KATALOG_URL,
            message:
              `Tip Top ${churnedPages.length}/${visited.length} promo pages held no priced cards ` +
              'and no empty-state marker — the site structure changed (issue #375 sentinel: ' +
              `never a silent zero; churned: ${churnedPages.join(', ')})`,
          })
        }
        return items
      })
    },
  }
}
