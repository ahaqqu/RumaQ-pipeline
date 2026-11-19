// Alfamart plugin tests (issue #322, design-arch §1.3) — parses trimmed
// structural snapshots of the real /promo listing and a /promo/{slug}
// campaign page (rendered-DOM fixtures saved 2026-10-31): the /promo/{slug}
// campaign grammar (freshest-first listing, pinned once), the /p/{slug}-{id}
// card grammar with the bounded ancestor climb, price/discount/name
// normalization, the zero-campaign and zero-cards sentinels, and the
// Chromium visit budget (maxPages slices the campaign list before any
// detail visit).

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vite-plus/test'
import { Effect } from 'effect'

import {
  analyzeCampaignPage,
  CAMPAIGN_ANCHOR_SELECTOR,
  CHURN_MIN_EMPTY,
  createAlfamartPlugin,
  DETAIL_ANCHOR_WAIT_MS,
  isAllowedAlfagiftUrl,
  isCampaignChurn,
  parseCampaignWindow,
  parseProductCards,
  parsePromoCampaigns,
  PROMO_LISTING_URL,
  PRODUCT_ANCHOR_SELECTOR,
  toCatalogItem,
} from '../../src/stores/alfamart.js'
import { bindEvidenceIdentity } from '../../src/stores/evidence.js'
import { ScrapeStructureError } from '../../src/fetch/errors.js'
import type { RenderedFetchOptions } from '../../src/fetch/browser.js'
import type { CardCapture, CardCaptureOptions } from '../../src/fetch/card-capture.js'
import { ITEM_EVIDENCE_MAX_BYTES, ITEM_EVIDENCE_MAX_CARDS } from '../../src/stores/evidence.js'
import { campaignPageClass, type FetchContext } from '../../src/stores/types.js'
import { exitError, fullFetchContext } from '../helpers.js'
import { loadConfig, storeBySlug } from '../../src/config.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

function loadFixture(name: string): string {
  return readFileSync(path.join(__dirname, '../fixtures/alfamart', name), 'utf8')
}

describe('parsePromoCampaigns — real /promo listing', () => {
  const html = loadFixture('promo.html')

  it('harvests 149 /promo/{slug} campaign URLs in DOM listing order', () => {
    const campaigns = parsePromoCampaigns(html)
    expect(campaigns.length).toBe(149)
    expect(campaigns[0]).toBe('https://alfagift.id/promo/Nestle-Super-Brand-Day-29-31-Oktober-2026')
  })

  it('pins the freshness contract: the listing leads with the currently-active campaigns', () => {
    // One-time bring-up verification (design-arch §1.3): the first entries
    // are the campaigns running today (saved 2026-10-31 — the Nestle Super
    // Brand Day runs 29-31 Oktober). The code commits to DOM listing order;
    // this test pins the verified property so a churned ordering fails loud.
    const campaigns = parsePromoCampaigns(html)
    expect(campaigns[0]).toContain('29-31-Oktober-2026')
    expect(campaigns[3]).toContain('30-Oktober---5-November-2026')
  })

  it('never follows product, nav, or off-host anchors', () => {
    const campaigns = parsePromoCampaigns(html)
    expect(campaigns.every((url) => url.startsWith('https://alfagift.id/promo/'))).toBe(true)
    expect(campaigns.some((url) => url.includes('/p/'))).toBe(false)
    expect(campaigns.some((url) => url.includes('alfamart.co.id'))).toBe(false)
    expect(campaigns).not.toContain('https://alfagift.id/promo')
  })

  it('returns [] for empty and structure-less HTML (the caller sentinels)', () => {
    expect(parsePromoCampaigns('')).toEqual([])
    expect(parsePromoCampaigns('<html><body><p>No promos</p></body></html>')).toEqual([])
  })
})

describe('parseProductCards — real campaign page', () => {
  const html = loadFixture('promo-detail.html')

  it('parses the three fixture cards via the /p/{slug}-{id} grammar', () => {
    const cards = parseProductCards(html)
    expect(cards.map((card) => card.productHref)).toEqual([
      '/p/filma-minyak-goreng-pouch-2-l-15798',
      '/p/tropical-minyak-goreng-kelapa-sawit-botol-2-l-712925',
      '/p/oatside-susu-oat-cair-barista-blend-kotak-1-l-773793',
    ])
  })

  it('takes the post-discount price, the badge discount, and the clean name', () => {
    const cards = parseProductCards(html)
    // The strikethrough original (46.200) renders BEFORE the promo price
    // (43.700) — the LAST Rp in card order is what the customer pays.
    expect(cards[0]).toMatchObject({
      name: 'FILMA Minyak Goreng Pouch 2 L',
      price: 43700,
      discountPct: 5,
    })
    expect(cards[1]).toMatchObject({
      name: 'Tropical Minyak Goreng Kelapa Sawit Botol 2 L',
      price: 41900,
      discountPct: 11,
    })
    expect(cards[2]).toMatchObject({
      name: 'OATSIDE Susu Oat Cair Barista Blend Kotak 1 L',
      price: 26900,
      discountPct: 22,
    })
  })

  it('extracts the product image URL (host-allowlisted)', () => {
    const cards = parseProductCards(html)
    expect(cards[0]!.imageUrl).toBe(
      'https://c.alfagift.id/product/1/1_A09350004612_20261030084321745_small.jpg'
    )
  })

  it('never picks up the campaign anchor as a card', () => {
    // The detail fixture carries a /promo/… back-link — off the /p/ grammar.
    expect(parseProductCards(html)).toHaveLength(3)
  })

  it('returns [] with no product anchors (the caller sentinels)', () => {
    expect(parseProductCards('<html><body></body></html>')).toEqual([])
    expect(parseProductCards('<html><body><a href="/promo/x">campaign</a></body></html>')).toEqual(
      []
    )
  })
})

/**
 * Issue #120: a card with no price of its own must never take the nearest
 * price. The live failure: on Festival-Segar 50 `/p/` anchors collapsed to 13
 * distinct name|price, with 38 out-of-area produce cards all becoming the
 * first card's `BenFarm Spicy Wings Ayam 400 g` @ 9.500; on Enfagrow 6 of 14
 * cards repeated the first card. Both fixtures below are REAL rendered-DOM
 * snapshots (2026-11-11, anonymous residential egress), trimmed to the grid;
 * the healthy fixture is the same day's 50-card Harga Super page.
 *
 * The rule under test: the first price-bearing ancestor is the card's scope
 * only when every `/p/` product inside it is the anchor's own href. A shared
 * `row list-product` holds all the neighbours, so it is rejected — never
 * mined for a name or price.
 */
describe('parseProductCards — price scoping never inherits a neighbour (issue #120)', () => {
  const festivalHtml = loadFixture('promo-detail-festival-segar.html')
  const enfagrowHtml = loadFixture('promo-detail-enfagrow.html')
  const healthyHtml = loadFixture('promo-detail-healthy-50.html')
  const doubledateHtml = loadFixture('promo-detail-doubledate.html')
  const allOutOfAreaHtml = loadFixture('promo-detail-all-out-of-area.html')

  /** Minimal card markup for the rule's unit cases. */
  function card(href: string, name: string, body: string): string {
    return (
      `<div class="list-product-items"><div class="card">` +
      `<a href="${href}"><p>${name}</p>${body}</a>` +
      `</div></div>`
    )
  }

  it('Festival-Segar: rejects the 38 cards with no price of their own instead of cloning the first card', () => {
    const analysis = analyzeCampaignPage(festivalHtml)
    expect(analysis.productAnchors).toBe(50)
    expect(analysis.productCards).toBe(50)
    expect(analysis.unscopedCards).toBe(38)
    // All 38 out-of-area cards climb into the shared priced row: they have no
    // price this parser can attribute to them, so they are ambiguous skips.
    expect(analysis.ambiguousCards).toBe(38)
    expect(analysis.hydrated).toBe(true)
    // The 12 cards that carry their own Rp — the real page's 13th distinct
    // pair was the inherited BenFarm clone, and it is gone.
    expect(analysis.cards.map((entry) => [entry.name, entry.price])).toEqual([
      ['BenFarm Spicy Wings Ayam 400 g', 59900],
      ["Wall's Cornetto Es Krim Disc Oreo 110 ml", 13500],
      ['Cimory Minuman Yogurt Stroberi 240 ml', 9100],
      ['Cimory Minuman Yogurt Tanpa Gula Tambahan Tropical Fruits 240 ml', 7900],
      ["Wall's Magnum Es Krim Vanila Klasik 80 ml", 19100],
      ['Glico Wings Frostbite Es Krim Cokelat Double Crunchy Stik 70 ml', 5700],
      ['Cimory Yogurt Bites Almond & Dates 120 g', 8700],
      ['Sari Roti Kasur Susu 162 g', 12000],
      ['Sari Roti Sandwich Rasa Pandan Isi Selai Sarikaya 49 g', 6000],
      ['MyRoti Roti Steam Cake Rasa Pisang 56 g', 7500],
      ['MyRoti Roti Pie Isi Keju 67 g', 7500],
      ['MyRoti Soft Cake Rasa Keju 75 g', 9500],
    ])
    // The pre-#120 failure: 38 out-of-area cards all became the first card's
    // name/price. The surviving BenFarm row is the REAL BenFarm card at its
    // own price — not the neighbour's 9.500.
    expect(
      analysis.cards.filter((entry) => entry.name === 'BenFarm Spicy Wings Ayam 400 g')
    ).toHaveLength(1)
    expect(
      analysis.cards.find((entry) => entry.name === 'BenFarm Spicy Wings Ayam 400 g')!.price
    ).toBe(59900)
    // The out-of-area products never appear at all: they have no price of
    // their own, so there is nothing honest to publish.
    const hrefs = analysis.cards.map((entry) => entry.productHref)
    expect(hrefs).not.toContain('/p/ubi-merah-400--500-g-840706')
    expect(hrefs).not.toContain('/p/kencur-50-g-840711')
  })

  it('Enfagrow carousel: rejects the 6 cards with no price instead of repeating the first card', () => {
    const analysis = analyzeCampaignPage(enfagrowHtml)
    expect(analysis.productAnchors).toBe(14)
    expect(analysis.productCards).toBe(14)
    expect(analysis.unscopedCards).toBe(6)
    expect(analysis.ambiguousCards).toBe(6)
    expect(analysis.cards.map((entry) => [entry.name, entry.price])).toEqual([
      ['Enfagrow A+ Gentle Care Susu Bubuk Pertumbuhan Anak Pencernaan 800 g', 556500],
      ['Enfagrow A+ Neurapro 4 Susu Bubuk Pertumbuhan Anak Vanila 400 g', 219500],
      ['Enfagrow A+ 3 Susu Formula Bubuk Pertumbuhan Anak 1-3 Tahun Vanila 1800 g', 976500],
      ['Enfagrow Essential 4 Susu Formula Bubuk Pertumbuhan Anak >3 Tahun Vanila 1800 g', 445900],
      ['Enfagrow Essential 3 Susu Formula Bubuk Pertumbuhan Anak 1-3 Tahun Vanila 1.8 kg', 455000],
      ['Enfagrow A+ 3 Susu Bubuk Pertumbuhan Anak 1-3 Tahun Vanila 3 kg', 1622900],
      ['Enfagrow A+ Neurapro 3 Susu Bubuk Pertumbuhan Anak 1-3 Tahun Vanila 3.6 kg', 1740700],
      ['Enfagrow A+ Neurapro 4 Susu Bubuk Pertumbuhan Anak 3-12 Tahun Vanila 3 kg', 1304300],
    ])
    // The first card (the one the old parser cloned six times) is out of
    // area and carries no price: it is absent, never repeated.
    expect(
      analysis.cards.some(
        (entry) =>
          entry.productHref ===
          '/p/enfagrow-essential-3-susu-bubuk-pertumbuhan-anak-1-3-tahun-vanila-240-g-819250'
      )
    ).toBe(false)
  })

  it('keeps the healthy 50-card page intact — every card still extracts', () => {
    // No-regression proof for issue #120: the scoping rule must not cost a
    // normal campaign page a single card. This is a live 50/50 page from the
    // same day (Harga Super 1-30 November 2026).
    const analysis = analyzeCampaignPage(healthyHtml)
    expect(analysis.productAnchors).toBe(50)
    expect(analysis.productCards).toBe(50)
    expect(analysis.unscopedCards).toBe(0)
    expect(analysis.ambiguousCards).toBe(0)
    expect(analysis.cards).toHaveLength(50)
    expect(new Set(analysis.cards.map((entry) => entry.productHref)).size).toBe(50)
    expect(new Set(analysis.cards.map((entry) => `${entry.name}|${entry.price}`)).size).toBe(50)
  })

  it('Double-Date: 48 own-price cards survive, the 2 out-of-area cards are skipped (review B2)', () => {
    // The third live 50-anchor page: pre-#120 the two out-of-area cards
    // inherited "Cussons Baby Soft & Smooth Krim Bayi 50 g" @ 30.600 from the
    // shared row, collapsing 50 anchors to 49 distinct name|price.
    const analysis = analyzeCampaignPage(doubledateHtml)
    expect(analysis.productAnchors).toBe(50)
    expect(analysis.productCards).toBe(50)
    expect(analysis.unscopedCards).toBe(2)
    expect(analysis.ambiguousCards).toBe(2)
    expect(analysis.cards).toHaveLength(48)
    expect(new Set(analysis.cards.map((entry) => `${entry.name}|${entry.price}`)).size).toBe(48)
  })

  it('all-out-of-area 50-card page: every card is skipped as unpriced, not blamed on the grammar (review A1)', () => {
    // The live failure shape with NO priced card anywhere: the page carries
    // 50 anchors, each with a name and "Produk tidak tersedia di area Anda",
    // and not one Rp. Nothing can be inherited, so the page yields zero cards
    // and every product is an unpriced skip. A1: the zero-card warning must
    // name out-of-area, not "the card grammar changed".
    const analysis = analyzeCampaignPage(allOutOfAreaHtml)
    expect(analysis.productAnchors).toBe(50)
    expect(analysis.productCards).toBe(50)
    expect(analysis.unscopedCards).toBe(50)
    expect(analysis.ambiguousCards).toBe(0)
    expect(analysis.cards).toEqual([])
    expect(analysis.hydrated).toBe(true)
  })

  it('says "no unambiguous own price" when the card scope holds another product (review A2)', () => {
    // The main card has a price in its wrapper, but the wrapper also holds a
    // recommendation anchor: the price cannot be attributed to the card
    // alone, so it is skipped as AMBIGUOUS — not because it has no price.
    const html =
      '<html><body><h1>Promo</h1><div class="row list-product">' +
      '<div class="list-product-items"><div class="card">' +
      '<a href="/p/main-product-1"><p>Main Product</p></a>' +
      '<p>Rp 10.000</p>' +
      '<a href="/p/recommendation-2"><p>Recommendation</p><p>Rp 20.000</p></a>' +
      '</div></div></div></body></html>'
    const analysis = analyzeCampaignPage(html)
    expect(analysis.productCards).toBe(2)
    expect(analysis.unscopedCards).toBe(1)
    expect(analysis.ambiguousCards).toBe(1)
    expect(analysis.cards.map((entry) => entry.productHref)).toEqual(['/p/recommendation-2'])
  })

  it('counts distinct products, not anchors, when a card repeats its own link (review B1)', () => {
    // One product with an image anchor and a name anchor (2 anchors, 1 card)
    // plus one priced sibling. The skipped product is counted ONCE, and the
    // warning's denominator is the 2 product cards, never the 3 anchors.
    const html =
      '<html><body><h1>Promo</h1><div class="row list-product">' +
      '<div class="list-product-items"><div class="card">' +
      '<a href="/p/repeat-product-1"><img src="https://c.alfagift.id/x.jpg"></a>' +
      '<a href="/p/repeat-product-1"><p>Repeat Product</p></a>' +
      '</div></div></div>' +
      '<div class="row list-product"><div class="list-product-items"><div class="card">' +
      '<a href="/p/priced-sibling-2"><p>Priced Sibling</p><p>Rp 5.000</p></a>' +
      '</div></div></div></body></html>'
    const analysis = analyzeCampaignPage(html)
    expect(analysis.productAnchors).toBe(3)
    expect(analysis.productCards).toBe(2)
    expect(analysis.unscopedCards).toBe(1)
    expect(analysis.cards.map((entry) => entry.productHref)).toEqual(['/p/priced-sibling-2'])
  })

  it('regression: no two rows share name+price unless the page really repeats them', () => {
    // The inheritance signature is TWO DISTINCT products with the same
    // name|price. The parser dedupes by product href, so any repeated pair in
    // this set is a neighbour's data, not a repeated card.
    for (const html of [
      festivalHtml,
      enfagrowHtml,
      healthyHtml,
      doubledateHtml,
      loadFixture('promo-detail.html'),
    ]) {
      const cards = parseProductCards(html)
      const pairs = new Map<string, string[]>()
      for (const entry of cards) {
        const pair = `${entry.name}|${entry.price}`
        pairs.set(pair, [...(pairs.get(pair) ?? []), entry.productHref])
      }
      for (const hrefs of pairs.values()) expect(hrefs).toHaveLength(1)
    }
  })

  it('still keeps a page that really repeats a card — scoping, not a name|price dedupe', () => {
    const html =
      '<html><body><main><div class="row list-product">' +
      card('/p/indomie-goreng-1', 'Indomie Goreng 85 g', '<p>Rp 3.500</p>') +
      // A second distinct product that legitimately has the same name+price.
      card('/p/indomie-goreng-2', 'Indomie Goreng 85 g', '<p>Rp 3.500</p>') +
      // The same product link repeated (the live grid ships some cards
      // twice): the href dedupe keeps one row.
      card('/p/indomie-goreng-1', 'Indomie Goreng 85 g', '<p>Rp 3.500</p>') +
      '</div></main></body></html>'
    const cards = parseProductCards(html)
    expect(cards.map((entry) => entry.productHref)).toEqual([
      '/p/indomie-goreng-1',
      '/p/indomie-goreng-2',
    ])
  })

  it('accepts a price in the card wrapper and cards that repeat their own link', () => {
    // The live healthy card keeps its price INSIDE the anchor, but the rule
    // must not over-reject the other healthy shape: a price in the card
    // wrapper, and an image anchor plus a name anchor for the SAME product
    // (two `/p/` anchors, one product).
    const wrapper =
      '<html><body><main><div class="row list-product"><div class="list-product-items">' +
      '<div class="card">' +
      '<a href="/p/solo-product-1"><img src="https://c.alfagift.id/x.jpg"></a>' +
      '<a href="/p/solo-product-1"><p>Solo Product</p></a>' +
      '<p class="price">Rp 12.500</p>' +
      '</div></div></div></main></body></html>'
    expect(parseProductCards(wrapper)).toEqual([
      expect.objectContaining({
        productHref: '/p/solo-product-1',
        name: 'Solo Product',
        price: 12500,
      }),
    ])
  })
})

describe('campaign page classes — product vs promotions/undefined (issue #114 fixtures)', () => {
  // The two page classes the churn verdict must tell apart, both REAL
  // rendered-DOM snapshots: a healthy product campaign (3 cards; the live
  // page carries 50) and a teaser whose gateway call is literally
  // `v2/products/promotions/undefined` — campaign chrome hydrated, product
  // grid empty, zero /p/ anchors. The teaser must never read as a card
  // failure on its own, and its hydration proof separates it from a bare
  // shell.
  const productHtml = loadFixture('promo-detail.html')
  const teaserHtml = loadFixture('promo-teaser.html')
  // The plain Nuxt shell: what a curl gets and what a gateway-blanked page
  // leaves behind (live: 4,398 bytes, zero h1, zero /p/ anchors).
  const shellHtml = '<html><body><div id="__nuxt"></div></body></html>'

  it('parses the product campaign page into its cards and anchors', () => {
    const analysis = analyzeCampaignPage(productHtml)
    expect(analysis.cards).toHaveLength(3)
    expect(analysis.productAnchors).toBe(3)
    // Anchors alone prove hydration; the trimmed fixture carries no h1.
    expect(analysis.hydrated).toBe(true)
  })

  it('reads the promotions/undefined page as hydrated-but-empty — the teaser class', () => {
    const analysis = analyzeCampaignPage(teaserHtml)
    // The gateway served no product promotion: zero cards, zero anchors…
    expect(analysis.cards).toEqual([])
    expect(analysis.productAnchors).toBe(0)
    // …but the campaign h1 rendered, so this is the site's content — the
    // warning class, never a store failure by itself.
    expect(analysis.hydrated).toBe(true)
  })

  it('reads a bare shell as NOT hydrated — the gateway blanked the page', () => {
    const analysis = analyzeCampaignPage(shellHtml)
    expect(analysis.cards).toEqual([])
    expect(analysis.productAnchors).toBe(0)
    expect(analysis.hydrated).toBe(false)
  })

  it('classes a rendered grid whose cards did not parse as unparsed-grid — never "no products" (review A3)', () => {
    // A hydrated campaign whose /p/ anchors are there and whose price scope
    // is valid, but whose name grammar changed: the anchors prove the grid
    // rendered, so this must NOT read as "the site served no products" (or as
    // out of area — the price IS there, issue #120).
    const unparsed =
      '<html><body><h1>Promo</h1><div class="row list-product">' +
      '<a href="/p/some-product-1"><img src="https://c.alfagift.id/x.jpg"><span>Some Product</span><p>Rp 1.000</p></a>' +
      '</div></body></html>'
    const analysis = analyzeCampaignPage(unparsed)
    expect(analysis.cards).toEqual([])
    expect(analysis.productAnchors).toBe(1)
    expect(analysis.hydrated).toBe(true)
    expect(campaignPageClass(analysis)).toBe('unparsed-grid')
    // The fixture-backed classes stay distinct.
    expect(campaignPageClass(analyzeCampaignPage(teaserHtml))).toBe('hydrated-empty')
    expect(campaignPageClass(analyzeCampaignPage(shellHtml))).toBe('bare-shell')
  })

  it('pins the churn predicate: floor of 3 AND at least half the visits empty', () => {
    // One or two empty pages never trip, whatever the ratio. The completed
    // all-empty cycle below 3 (maxPages 1–2) is NOT this predicate's job: the
    // plugin-level guard fails it after the loop (review A1).
    expect(isCampaignChurn(1, 1)).toBe(false)
    expect(isCampaignChurn(2, 2)).toBe(false)
    expect(isCampaignChurn(2, 4)).toBe(false)
    // Three empty pages are judged on the ratio — not on page 1.
    expect(isCampaignChurn(3, 3)).toBe(true)
    expect(isCampaignChurn(3, 4)).toBe(true)
    expect(isCampaignChurn(3, 5)).toBe(true)
    expect(isCampaignChurn(3, 6)).toBe(true)
    expect(isCampaignChurn(3, 7)).toBe(false)
    expect(isCampaignChurn(4, 8)).toBe(true)
    // The 2026-11-11 QA shape: 5 empty of the 7 visited.
    expect(isCampaignChurn(5, 7)).toBe(true)
    expect(CHURN_MIN_EMPTY).toBe(3)
  })
})

describe('toCatalogItem', () => {
  it('normalizes to the astro shape: promo label, null unit/brand, campaign deep link', () => {
    const card = {
      productHref: '/p/filma-minyak-goreng-pouch-2-l-15798',
      name: 'FILMA Minyak Goreng Pouch 2 L',
      price: 43700,
      discountPct: 5,
      imageUrl: 'https://c.alfagift.id/product/1/x.jpg',
    }
    const campaignUrl = 'https://alfagift.id/promo/Murah-Banget-30-Oktober---5-November-2026'
    // QA-11(b): brand/unit stay null — the alfagift card renders neither as
    // structured data (live probe 2026-11-20 + every fixture); the name
    // string is never mined for a brand.
    expect(toCatalogItem(card, campaignUrl)).toEqual({
      name: 'FILMA Minyak Goreng Pouch 2 L',
      brand: null,
      unit: null,
      price: 43700,
      promoLabels: ['Diskon 5%'],
      pageUrl: campaignUrl,
      period: null,
    })
  })

  it('carries no promo label when the card shows no discount', () => {
    const card = {
      productHref: '/p/xyz-1',
      name: 'Ordinary Product',
      price: 12000,
      discountPct: null,
      imageUrl: null,
    }
    expect(toCatalogItem(card, 'https://alfagift.id/promo/x').promoLabels).toBeNull()
  })
})

describe('parseCampaignWindow — the campaign heading states its window (QA-11a)', () => {
  // The real /promo listing and the trimmed campaign page, as the plugin
  // flow tests serve them.
  const listing = loadFixture('promo.html')
  const detail = loadFixture('promo-detail.html')

  it.each([
    ['JSM 20-23 November 2026', '20-23 November 2026'],
    ['Harga Super 1-30 November 2026', '1-30 November 2026'],
    ['Murah Banget 13-19 November 2026', '13-19 November 2026'],
    // The QA report's window: "1 November - 15 Desember 2026".
    ['1 November - 15 Desember 2026', '1 November - 15 Desember 2026'],
    ['Murah Banget 30 Oktober - 5 November 2026', '30 Oktober - 5 November 2026'],
    // Live 2026-11-20 cross-year campaign: both dates carry their own year.
    [
      'Frestea Starfestival 16 November 2026 - 15 Februari 2027',
      '16 November 2026 - 15 Februari 2027',
    ],
    ['Double Date 11.11 November 2026', '11 November 2026'],
    // The year-less fixture heading: verbatim text, the payload's year-less
    // anchoring (QA-03) supplies the observation year downstream.
    ['Festival Segar Alfagift 1-30 November', '1-30 November'],
    // No window in the heading — null, never a guessed period.
    ['Promo Gajian', null],
    ['Belanja Hemat Dapatkan Diskon 50%', null],
    ['', null],
  ])('%s → %s', (heading, expected) => {
    expect(parseCampaignWindow(heading)).toBe(expected)
  })

  it('extracts the window from every fixture campaign heading that states one', () => {
    expect(analyzeCampaignPage(loadFixture('promo-detail-healthy-50.html')).period).toBe(
      '1-30 November 2026'
    )
    expect(analyzeCampaignPage(loadFixture('promo-detail-murah-banget-live.html')).period).toBe(
      '13-19 November 2026'
    )
    expect(analyzeCampaignPage(loadFixture('promo-detail-doubledate.html')).period).toBe(
      '11 November 2026'
    )
    expect(analyzeCampaignPage(loadFixture('promo-detail-festival-segar.html')).period).toBe(
      '1-30 November'
    )
    expect(analyzeCampaignPage(loadFixture('promo-detail-all-out-of-area.html')).period).toBe(
      '1-30 November 2026'
    )
    expect(analyzeCampaignPage(loadFixture('promo-detail-enfagrow.html')).period).toBe(
      '1-30 November 2026'
    )
    expect(analyzeCampaignPage(loadFixture('promo-teaser.html')).period).toBe('11 November 2026')
  })

  it('a heading without a window yields null period — never a wrong one', () => {
    // The trimmed campaign fixture carries no h1 at all; the bare shell
    // carries nothing either. Both stay null.
    expect(analyzeCampaignPage(loadFixture('promo-detail.html')).period).toBeNull()
    expect(
      analyzeCampaignPage('<html><body><div id="__nuxt"></div></body></html>').period
    ).toBeNull()
    // A heading that renders but states no window: the items keep null period.
    const windowless =
      '<html><body><h1>Promo Gajian</h1><div class="row list-product">' +
      '<div class="list-product-items"><div class="card">' +
      '<a href="/p/windowless-product-1"><p>Windowless Product</p><p>Rp 10.000</p></a>' +
      '</div></div></div></body></html>'
    const analysis = analyzeCampaignPage(windowless)
    expect(analysis.hydrated).toBe(true)
    expect(analysis.period).toBeNull()
    expect(analysis.cards[0]).toMatchObject({ name: 'Windowless Product', price: 10000 })
  })

  it('rides the window on the catalog item from its own campaign page', () => {
    const card = {
      productHref: '/p/filma-minyak-goreng-pouch-2-l-15798',
      name: 'FILMA Minyak Goreng Pouch 2 L',
      price: 43700,
      discountPct: 5,
      imageUrl: null,
    }
    // The verbatim window text — parsePeriod turns it into
    // validFrom/validUntil downstream, exactly like Tip Top's "Periode" header.
    const item = toCatalogItem(
      card,
      'https://alfagift.id/promo/Harga-Super-1-30-November-2026',
      '1-30 November 2026'
    )
    expect(item.period).toBe('1-30 November 2026')
    // Each campaign page keeps its OWN window: two live campaigns do not mix.
    const other = toCatalogItem(
      card,
      'https://alfagift.id/promo/JSM-20-23-November-2026',
      '20-23 November 2026'
    )
    expect(other.period).toBe('20-23 November 2026')
  })

  it('plugin flow: items read from a windowed campaign carry that campaign window', async () => {
    // One windowed campaign (h1 + one priced card) behind the listing: every
    // item the plugin returns from THIS page carries the page's window.
    const windowedHtml =
      '<html><body><main><div class="container"><div class="content-wrapper">' +
      '<h1>Harga Super 1-30 November 2026</h1></div></div>' +
      '<div class="py-3 pb-4"><div class="row list-product">' +
      '<div class="list-product-items"><div class="card">' +
      '<a href="/p/windowed-product-1"><p>Windowed Product</p><p>Rp 43.700</p></a>' +
      '</div></div></div></div></body></html>'
    // The listing's first campaign (DOM order, pinned by the freshness test)
    // is the one page maxPages 1 visits — its h1 states the Harga Super window.
    const campaignUrl = 'https://alfagift.id/promo/Nestle-Super-Brand-Day-29-31-Oktober-2026'
    const { plugin, ctx } = makeCtx({
      fetchRendered: (url) => Effect.succeed(url === PROMO_LISTING_URL ? listing : windowedHtml),
      maxPages: 1,
    })
    const items = await Effect.runPromise(plugin.listItems(ctx))
    expect(items).toHaveLength(1)
    expect(items[0]!.pageUrl).toBe(campaignUrl)
    expect(items[0]!.period).toBe('1-30 November 2026')
  })

  it('plugin flow: a campaign page without a window leaves the period null', async () => {
    // The shipped promo-detail fixture has no h1 — the items keep period
    // null instead of inheriting a wrong window.
    const { plugin, ctx } = makeCtx({
      fetchRendered: (url) => Effect.succeed(url === PROMO_LISTING_URL ? listing : detail),
      maxPages: 1,
    })
    const items = await Effect.runPromise(plugin.listItems(ctx))
    expect(items.length).toBeGreaterThan(0)
    for (const item of items) expect(item.period).toBeNull()
  })
})

describe('isAllowedAlfagiftUrl', () => {
  it('allows alfagift.id and subdomains, rejects lookalikes', () => {
    expect(isAllowedAlfagiftUrl('https://alfagift.id/p/x-1')).toBe(true)
    expect(isAllowedAlfagiftUrl('https://c.alfagift.id/product/1/x.jpg')).toBe(true)
    expect(isAllowedAlfagiftUrl('https://alfagift.id.evil.com/p/x-1')).toBe(false)
    expect(isAllowedAlfagiftUrl('/p/x-1')).toBe(false)
  })
})

function makeCtx(options: { fetchRendered: FetchContext['fetchRendered']; maxPages?: number }) {
  const store = storeBySlug(loadConfig(), 'alfamart')!
  const config = options.maxPages !== undefined ? { ...store, maxPages: options.maxPages } : store
  const fetched: string[] = []
  const plugin = createAlfamartPlugin(config)
  const ctx = fullFetchContext({
    runStartedAt: '2026-10-31T00:00:00Z',
    fetchRendered: (url, opts) => {
      fetched.push(url)
      return options.fetchRendered(url, opts)
    },
  })
  return { plugin, ctx, fetched, warnings: ctx.warnings, signals: ctx.signals }
}

describe('alfamart plugin — real listing and campaign fixtures', () => {
  const listing = loadFixture('promo.html')
  const detail = loadFixture('promo-detail.html')
  const serveAlfamart = (url: string): string => (url === PROMO_LISTING_URL ? listing : detail)

  it('walks listing → campaigns and dedupes shared products by href', async () => {
    const { plugin, ctx, fetched } = makeCtx({
      fetchRendered: (url) => Effect.succeed(serveAlfamart(url)),
    })
    const items = await Effect.runPromise(plugin.listItems(ctx))
    // The fixture's 3 cards repeat on every visited campaign — one item per
    // product href across the whole run.
    expect(items).toHaveLength(3)
    expect(items.every((item) => item.pageUrl?.includes('/promo/'))).toBe(true)
    // 1 listing + 40 campaign visits at the shipped maxPages.
    expect(fetched).toHaveLength(41)
    expect(fetched[0]).toBe(PROMO_LISTING_URL)
  })

  it('caps the Chromium budget: maxPages slices the campaign list before any visit', async () => {
    const { plugin, ctx, fetched } = makeCtx({
      fetchRendered: (url) => Effect.succeed(serveAlfamart(url)),
      maxPages: 2,
    })
    const items = await Effect.runPromise(plugin.listItems(ctx))
    expect(items).toHaveLength(3) // same 3 products on both campaigns, deduped
    expect(fetched).toHaveLength(3) // 1 listing + 2 campaigns — the budget held
  })

  it('sends the waitForSelector anchors from the URL grammar', async () => {
    const waits: (string | undefined)[] = []
    const { plugin } = makeCtx({
      fetchRendered: (url) => Effect.succeed(serveAlfamart(url)),
    })
    const ctx = fullFetchContext({
      runStartedAt: '2026-10-31T00:00:00Z',
      fetchRendered: (url, opts) => {
        waits.push(opts?.waitForSelector)
        return Effect.succeed(serveAlfamart(url))
      },
    })
    await Effect.runPromise(plugin.listItems(ctx))
    expect(waits[0]).toBe(CAMPAIGN_ANCHOR_SELECTOR)
    for (const wait of waits.slice(1)) expect(wait).toBe(PRODUCT_ANCHOR_SELECTOR)
  })

  it('opts the campaign-detail fetch into the optional, CAPPED anchor wait — the listing stays strict (issues #360, #114)', async () => {
    // Teaser/event campaigns (e.g. /promo/UCOllect, gateway call literally
    // `v2/products/promotions/undefined`) hydrate with zero /p/ anchors
    // forever: a strict detail wait would kill the store as FetchTransport
    // before the zero-card warning branch can run. Only the detail calls opt
    // in — zero campaigns on the listing is still structure churn. Issue #114
    // caps the optional wait at 9 s: an empty page must not burn the whole
    // 30 s navigation window for a DOM the plugin reads anyway.
    const opts: (RenderedFetchOptions | undefined)[] = []
    const { plugin } = makeCtx({
      fetchRendered: (url) => Effect.succeed(serveAlfamart(url)),
    })
    const ctx = fullFetchContext({
      runStartedAt: '2026-10-31T00:00:00Z',
      fetchRendered: (url, o) => {
        opts.push(o)
        return Effect.succeed(serveAlfamart(url))
      },
    })
    await Effect.runPromise(plugin.listItems(ctx))
    // 1 listing + 40 campaign visits at the shipped maxPages.
    expect(opts).toHaveLength(41)
    // The listing wait stays strict AND uncapped (30 s nav default).
    expect(opts[0]).toEqual({ waitForSelector: CAMPAIGN_ANCHOR_SELECTOR })
    for (const detailOpts of opts.slice(1)) {
      expect(detailOpts).toMatchObject({
        waitForSelector: PRODUCT_ANCHOR_SELECTOR,
        waitForSelectorOptional: true,
        waitForSelectorTimeoutMs: DETAIL_ANCHOR_WAIT_MS,
      })
      // Review A2: the wait outcome sink rides the same options, so the
      // per-page signal can record whether the DOM may be incomplete.
      expect(typeof detailOpts!.onWait).toBe('function')
    }
    // The cap sits in the investigation's 8–10 s window (30.7 s empty page vs
    // 8.5 s healthy before the cap).
    expect(DETAIL_ANCHOR_WAIT_MS).toBeGreaterThanOrEqual(8_000)
    expect(DETAIL_ANCHOR_WAIT_MS).toBeLessThanOrEqual(10_000)
  })

  it('sentinels a listing with zero campaigns', async () => {
    const { plugin, ctx } = makeCtx({
      fetchRendered: () => Effect.succeed('<html><body>gated shell</body></html>'),
    })
    const exit = await Effect.runPromiseExit(plugin.listItems(ctx))
    expect(exit._tag).toBe('Failure')
    const error = exitError(exit) as ScrapeStructureError
    expect(error._tag).toBe('ScrapeStructureError')
    expect(error.message).toContain('0 promo campaigns')
  })

  it('FAILS FAST when every visited campaign rendered zero cards — the gateway-401 churn signature (issue #114)', async () => {
    const { plugin, ctx, fetched, signals } = makeCtx({
      fetchRendered: (url) =>
        Effect.succeed(url === PROMO_LISTING_URL ? listing : '<html><body>empty</body></html>'),
    })
    const exit = await Effect.runPromiseExit(plugin.listItems(ctx))
    expect(exit._tag).toBe('Failure')
    const error = exitError(exit) as ScrapeStructureError
    expect(error._tag).toBe('ScrapeStructureError')
    // The verdict lands at the floor (3 empty of 3), NOT after the 40-page
    // budget: 1 listing + 3 detail visits, so the store budget can never cut
    // the loop before the typed verdict exists (the 2026-11-11 failure mode).
    expect(error.message).toContain('3/3 visited campaign pages rendered 0 product cards')
    expect(error.message).toContain('discarding the cycle')
    expect(error.message).toContain(
      '0 hydrated but empty, 0 grid rendered but unparsed, 3 bare shell'
    )
    expect(fetched).toHaveLength(1 + CHURN_MIN_EMPTY)
    expect(fetched.length).toBeLessThanOrEqual(4)
    // The typed per-page signal rides every visit; the last one is the
    // store-level summary the pipeline folds into status.json.
    expect(signals.at(-1)).toMatchObject({ visited: 3, empty: 3 })
    expect(signals.at(-1)!.pages).toHaveLength(3)
    expect(signals.at(-1)!.pages.every((page) => page.productAnchors === 0)).toBe(true)
    expect(signals.at(-1)!.pages.every((page) => page.hydrated === false)).toBe(true)
  })

  it('does not fire the floor on one or two legitimately empty pages (issue #114)', async () => {
    // Two scheduled teasers among the 40 visits: 2 × 2 ≥ visited at page 4
    // (2 × 2 = 4), yet the floor says three empty pages are the smallest
    // signature that separates "the gateway gated every page" from a normal
    // cycle. The healthy items still publish.
    const campaigns = parsePromoCampaigns(listing)
    const empty = new Set(campaigns.slice(0, 2))
    const { plugin, ctx, warnings, fetched } = makeCtx({
      fetchRendered: (url) =>
        Effect.succeed(
          url === PROMO_LISTING_URL
            ? listing
            : empty.has(url)
              ? loadFixture('promo-teaser.html')
              : detail
        ),
    })
    const items = await Effect.runPromise(plugin.listItems(ctx))
    expect(items).toHaveLength(3)
    // The items all came from healthy campaigns — the teasers contributed none.
    expect(items.every((item) => !empty.has(item.pageUrl!))).toBe(true)
    expect(fetched).toHaveLength(41) // the whole budget was walked
    expect(warnings).toHaveLength(2)
    for (const warning of warnings) {
      expect(warning).toContain('campaign header hydrated')
    }
  })

  it('sentinels at the floored churn threshold — 3 empty of 4 visited (issue #114)', async () => {
    // maxPages 4, the first two and the fourth visited campaigns empty:
    // 3 × 2 ≥ 4 trips the ratio AND the floor at the fourth visit.
    const campaigns = parsePromoCampaigns(listing)
    const empty = new Set([campaigns[0]!, campaigns[1]!, campaigns[3]!])
    const { plugin, ctx } = makeCtx({
      fetchRendered: (url) =>
        Effect.succeed(
          url === PROMO_LISTING_URL
            ? listing
            : empty.has(url)
              ? '<html><body>empty</body></html>'
              : detail
        ),
      maxPages: 4,
    })
    const exit = await Effect.runPromiseExit(plugin.listItems(ctx))
    expect(exit._tag).toBe('Failure')
    const error = exitError(exit) as ScrapeStructureError
    expect(error._tag).toBe('ScrapeStructureError')
    expect(error.message).toContain('3/4 visited campaign pages rendered 0 product cards')
  })

  it('does not verdict on two empty of four — the floor replaces the bare ratio (issue #114)', async () => {
    // Pre-#114 the post-loop ratio failed this cycle (2 × 2 ≥ 4); the floor
    // deliberately does not: two empty campaigns are still a plausible
    // teaser pair, so the healthy pages publish with their warnings.
    const campaigns = parsePromoCampaigns(listing)
    const empty = new Set([campaigns[0]!, campaigns[1]!])
    const { plugin, ctx, warnings } = makeCtx({
      fetchRendered: (url) =>
        Effect.succeed(
          url === PROMO_LISTING_URL
            ? listing
            : empty.has(url)
              ? '<html><body>empty</body></html>'
              : detail
        ),
      maxPages: 4,
    })
    const items = await Effect.runPromise(plugin.listItems(ctx))
    expect(items).toHaveLength(3) // deduped cards from the two healthy campaigns
    expect(warnings).toHaveLength(2)
  })

  it('fails a COMPLETED all-empty cycle below the ratio floor — maxPages 2 (review A1)', async () => {
    // The reviewer's probe: a /promo listing that shrank to 2 campaigns, both
    // empty, visits = empty = 2 — the floor never trips (2 < 3), yet this is a
    // green store with ZERO items: exactly the silent zero the sentinel
    // exists to prevent. The post-loop guard must discard the cycle.
    const { plugin, ctx, fetched, signals } = makeCtx({
      fetchRendered: (url) =>
        Effect.succeed(url === PROMO_LISTING_URL ? listing : '<html><body>empty</body></html>'),
      maxPages: 2,
    })
    const exit = await Effect.runPromiseExit(plugin.listItems(ctx))
    expect(exit._tag).toBe('Failure')
    const error = exitError(exit) as ScrapeStructureError
    expect(error._tag).toBe('ScrapeStructureError')
    expect(error.message).toContain('2/2 visited campaign pages rendered 0 product cards')
    expect(error.message).toContain('every visited campaign page was empty')
    expect(error.message).toContain('completed all-empty cycle (2 of 2 planned pages)')
    // Both visits happened (nothing was cut short), and the typed signal still
    // names the cycle for status.json.
    expect(fetched).toHaveLength(3) // listing + 2 campaigns
    expect(signals.at(-1)).toMatchObject({ visited: 2, empty: 2 })
    expect(signals.at(-1)!.emptyClasses).toEqual({
      'hydrated-empty': 0,
      'unparsed-grid': 0,
      'bare-shell': 2,
    })
  })

  it('records a capped product-anchor wait in the per-page signal and says so (review A2)', async () => {
    // Two visits: an empty teaser whose anchor wait hit the 9 s cap, then a
    // healthy page whose wait resolved. The signal must carry both outcomes,
    // and the zero-card warning must name the cap — a slow-but-healthy page
    // must not be dressed as a site verdict.
    const campaigns = parsePromoCampaigns(listing)
    const { plugin, ctx, signals, warnings } = makeCtx({
      fetchRendered: (url, opts) => {
        if (url !== PROMO_LISTING_URL) {
          opts?.onWait?.({
            selector: PRODUCT_ANCHOR_SELECTOR,
            timedOut: url === campaigns[0],
            waitedMs: url === campaigns[0] ? DETAIL_ANCHOR_WAIT_MS : 120,
          })
        }
        return Effect.succeed(
          url === PROMO_LISTING_URL
            ? listing
            : url === campaigns[0]
              ? loadFixture('promo-teaser.html')
              : detail
        )
      },
      maxPages: 2,
    })
    await Effect.runPromise(plugin.listItems(ctx))
    const last = signals.at(-1)!
    expect(last.pages).toHaveLength(2)
    expect(last.pages[0]).toMatchObject({ waitTimedOut: true, waitedMs: DETAIL_ANCHOR_WAIT_MS })
    expect(last.pages[1]).toMatchObject({ waitTimedOut: false, waitedMs: 120 })
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain(
      `the product-anchor wait timed out after ${DETAIL_ANCHOR_WAIT_MS}ms`
    )
    expect(warnings[0]).toContain('campaign header hydrated')
  })

  it('names how many empty reads hit the anchor cap in the churn verdict (review A2)', async () => {
    const { plugin, ctx } = makeCtx({
      fetchRendered: (url, opts) => {
        if (url !== PROMO_LISTING_URL) {
          opts?.onWait?.({ selector: PRODUCT_ANCHOR_SELECTOR, timedOut: true, waitedMs: 9_000 })
        }
        return Effect.succeed(
          url === PROMO_LISTING_URL ? listing : '<html><body>empty</body></html>'
        )
      },
    })
    const exit = await Effect.runPromiseExit(plugin.listItems(ctx))
    expect(exit._tag).toBe('Failure')
    const error = exitError(exit) as ScrapeStructureError
    expect(error.message).toContain(`3 hit the ${DETAIL_ANCHOR_WAIT_MS}ms product-anchor cap`)
  })

  it('branches the zero-card warning on a rendered grid — the unparsed-grid class (review A3)', async () => {
    // A hydrated page WITH /p/ anchors and a price but no heading-like name:
    // the price scope is valid, yet no card parses, so this is a card-grammar
    // problem — never "the site served no products", and never mislabelled as
    // out of area (issue #120: a price-less card is the out-of-area wording).
    const unparsed =
      '<html><body><h1>Promo</h1><div class="row list-product">' +
      '<a href="/p/some-product-1"><img src="https://c.alfagift.id/x.jpg"><span>Some Product</span><p>Rp 1.000</p></a>' +
      '</div></body></html>'
    const { plugin, ctx, signals, warnings } = makeCtx({
      fetchRendered: (url) => Effect.succeed(url === PROMO_LISTING_URL ? listing : unparsed),
      maxPages: 4,
    })
    // Every visited page is unparsed → the cycle fails, with the class split.
    const exit = await Effect.runPromiseExit(plugin.listItems(ctx))
    const error = exitError(exit) as ScrapeStructureError
    expect(error.message).toContain(
      '0 hydrated but empty, 3 grid rendered but unparsed, 0 bare shell'
    )
    expect(warnings[0]).toContain('the card grammar changed')
    expect(warnings[0]).toContain('the product grid rendered anchors but no card matched')
    expect(warnings[0]).not.toContain('the site served no products')
    expect(signals.at(-1)!.pages[0]!.productAnchors).toBe(1)
  })

  it('distinguishes a hydrated teaser from a bare shell in the typed signal (issue #114)', async () => {
    const campaigns = parsePromoCampaigns(listing)
    // First visit: the real promotions/undefined fixture (campaign h1
    // rendered, grid empty). Second and third: the gateway-blanked shell.
    const { plugin, ctx, signals } = makeCtx({
      fetchRendered: (url) =>
        Effect.succeed(
          url === PROMO_LISTING_URL
            ? listing
            : url === campaigns[0]
              ? loadFixture('promo-teaser.html')
              : '<html><body><div id="__nuxt"></div></body></html>'
        ),
    })
    const exit = await Effect.runPromiseExit(plugin.listItems(ctx))
    expect(exit._tag).toBe('Failure')
    const error = exitError(exit) as ScrapeStructureError
    // The verdict names the split: the teaser is the site's content, the two
    // bare shells are the gateway blanking the page.
    expect(error.message).toContain(
      '1 hydrated but empty, 0 grid rendered but unparsed, 2 bare shell'
    )
    const last = signals.at(-1)!
    expect(last.pages.map((page) => page.hydrated)).toEqual([true, false, false])
    expect(last.pages.map((page) => page.productAnchors)).toEqual([0, 0, 0])
  })

  it('keeps a single zero-card teaser campaign as a warning — the healthy items still publish', async () => {
    // A scheduled/future-dated teaser campaign legitimately renders zero
    // cards today (issue #322, A4): one odd page must not discard the cycle.
    const teaser = parsePromoCampaigns(listing)[0]!
    const { plugin, ctx, warnings, fetched } = makeCtx({
      fetchRendered: (url) =>
        Effect.succeed(
          url === PROMO_LISTING_URL
            ? listing
            : url === teaser
              ? '<html><body>teaser</body></html>'
              : detail
        ),
    })
    const items = await Effect.runPromise(plugin.listItems(ctx))
    // The 39 healthy campaigns still yielded the deduped 3 cards.
    expect(items).toHaveLength(3)
    expect(items.every((item) => item.pageUrl !== teaser)).toBe(true)
    expect(warnings).toEqual([
      expect.stringContaining(
        `Alfamart campaign page rendered 0 product cards — skipped as a possible teaser: ${teaser}`
      ),
    ])
    // The whole budget was walked — no early abort on the teaser.
    expect(fetched).toHaveLength(41)
  })

  it('publishes below the churn threshold — warnings surface, no sentinel', async () => {
    // maxPages 4, 1 of the 4 visited campaigns empty: below the signature, so
    // the healthy campaigns ride through with one warning.
    const campaigns = parsePromoCampaigns(listing)
    const empty = campaigns[2]!
    const { plugin, ctx, warnings } = makeCtx({
      fetchRendered: (url) =>
        Effect.succeed(
          url === PROMO_LISTING_URL
            ? listing
            : url === empty
              ? '<html><body>empty</body></html>'
              : detail
        ),
      maxPages: 4,
    })
    const items = await Effect.runPromise(plugin.listItems(ctx))
    expect(items).toHaveLength(3) // deduped cards from the 3 healthy campaigns
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain(empty)
  })
})

describe('alfamart plugin — cards without their own price (issue #120)', () => {
  const listing = loadFixture('promo.html')
  const firstCampaign = parsePromoCampaigns(listing)[0]!

  /** One visit of a campaign page (maxPages 1), serving `html` for it. */
  function visit(html: string) {
    return makeCtx({
      fetchRendered: (url) => Effect.succeed(url === PROMO_LISTING_URL ? listing : html),
      maxPages: 1,
    })
  }

  it('publishes only the Festival-Segar cards that carry their own price, and warns the skipped count', async () => {
    const { plugin, ctx, warnings } = visit(loadFixture('promo-detail-festival-segar.html'))
    const items = await Effect.runPromise(plugin.listItems(ctx))
    // 12 of the live page's 50 anchors have an Rp inside their own card; the
    // other 38 are out of area and are not published at all.
    expect(items).toHaveLength(12)
    // The old behaviour published 38 rows of the first card's name at the
    // shared row's last price — plausible-looking, wrong rows.
    expect(items.filter((item) => item.name === 'BenFarm Spicy Wings Ayam 400 g')).toEqual([
      expect.objectContaining({ name: 'BenFarm Spicy Wings Ayam 400 g', price: 59900 }),
    ])
    expect(items.some((item) => item.price === 9500 && item.name.startsWith('BenFarm'))).toBe(false)
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('skipped 38 of 50 product card(s)')
    // The 38 cards are out of area and climb into the shared priced row, so
    // the warning says the price scope was shared — never that the price is
    // "missing" while the card actually holds one (review A2), and never just
    // "the card grammar changed" (review A1).
    expect(warnings[0]).toContain('no unambiguous own price')
    expect(warnings[0]).toContain('price scope holding another product')
    expect(warnings[0]).toContain('out of area')
    expect(warnings[0]).toContain("a neighbouring card's name/price was not used")
    expect(warnings[0]).toContain(firstCampaign)
  })

  it('publishes only the Enfagrow cards that carry their own price', async () => {
    const { plugin, ctx, warnings } = visit(loadFixture('promo-detail-enfagrow.html'))
    const items = await Effect.runPromise(plugin.listItems(ctx))
    expect(items).toHaveLength(8)
    // The first card was cloned onto 6 neighbours pre-#120 (same name, price
    // and image). It has no price of its own, so it is absent — and the six
    // are absent too, not repeated.
    expect(
      items.filter(
        (item) =>
          item.name === 'Enfagrow Essential 3 Susu Bubuk Pertumbuhan Anak 1-3 Tahun Vanila 240 g'
      )
    ).toEqual([])
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('skipped 6 of 14 product card(s)')
  })

  it('names out-of-area on an all-unpriced page and in the 3/3 churn verdict (review A1)', async () => {
    // The reviewer's probe: 50 anchors, 0 priced cards on every visited page.
    // The zero-card warning and the churn verdict must name out of area /
    // unpriced, not "the card grammar changed" / "the site structure changed
    // or the gateway gated the browser".
    const { plugin, ctx, warnings } = makeCtx({
      fetchRendered: (url) =>
        Effect.succeed(
          url === PROMO_LISTING_URL ? listing : loadFixture('promo-detail-all-out-of-area.html')
        ),
      maxPages: 3,
    })
    const exit = await Effect.runPromiseExit(plugin.listItems(ctx))
    expect(exit._tag).toBe('Failure')
    const error = exitError(exit) as ScrapeStructureError
    expect(error.message).toContain('3/3 visited campaign pages rendered 0 product cards')
    // 50 distinct products on each of the three empty pages.
    expect(error.message).toContain(
      '150 card(s) on 3 empty page(s) have no price of their own (out of area or unpriced)'
    )
    expect(error.message).not.toContain('the site structure changed')
    expect(warnings).toHaveLength(3)
    for (const warning of warnings) {
      expect(warning).toContain('every card is out of area or unpriced')
      expect(warning).not.toContain('card grammar changed')
    }
  })

  it('warns "no unambiguous own price" when a card holds a recommendation link (review A2)', async () => {
    // The main card HAS a price in its wrapper, but the same scope also holds
    // a recommendation anchor, so the parser cannot attribute the price to
    // the card alone. The warning must not claim it has no price.
    const html =
      '<html><body><h1>Promo</h1><div class="row list-product">' +
      '<div class="list-product-items"><div class="card">' +
      '<a href="/p/main-product-1"><p>Main Product</p></a>' +
      '<p>Rp 10.000</p>' +
      '<a href="/p/recommendation-2"><p>Recommendation</p><p>Rp 20.000</p></a>' +
      '</div></div></div></body></html>'
    const { plugin, ctx, warnings } = visit(html)
    const items = await Effect.runPromise(plugin.listItems(ctx))
    expect(items).toHaveLength(1)
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('skipped 1 of 2 product card(s)')
    expect(warnings[0]).toContain('no unambiguous own price')
    expect(warnings[0]).toContain('price scope holding another product')
    expect(warnings[0]).not.toContain('no price in their own card')
  })

  it('reports the skip against distinct product cards, not raw anchors (review B1)', async () => {
    // Two product identities, three anchors: the repeated own-link product is
    // skipped once and the denominator is 2, not 3.
    const html =
      '<html><body><h1>Promo</h1><div class="row list-product">' +
      '<div class="list-product-items"><div class="card">' +
      '<a href="/p/repeat-product-1"><img src="https://c.alfagift.id/x.jpg"></a>' +
      '<a href="/p/repeat-product-1"><p>Repeat Product</p></a>' +
      '</div></div></div>' +
      '<div class="row list-product"><div class="list-product-items"><div class="card">' +
      '<a href="/p/priced-sibling-2"><p>Priced Sibling</p><p>Rp 5.000</p></a>' +
      '</div></div></div></body></html>'
    const { plugin, ctx, warnings } = visit(html)
    const items = await Effect.runPromise(plugin.listItems(ctx))
    expect(items).toHaveLength(1)
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('skipped 1 of 2 product card(s)')
  })

  it('keeps the healthy 50-card page complete and silent — no regression, no skip warning', async () => {
    const { plugin, ctx, warnings } = visit(loadFixture('promo-detail-healthy-50.html'))
    const items = await Effect.runPromise(plugin.listItems(ctx))
    expect(items).toHaveLength(50)
    expect(new Set(items.map((item) => `${item.name}|${item.price}`)).size).toBe(50)
    // No card lacked its own price, so there is nothing to review.
    expect(warnings).toEqual([])
  })
})

describe('alfamart plugin — item-card evidence (issue #29)', () => {
  const listing = loadFixture('promo.html')
  const detail = loadFixture('promo-detail.html')
  const serveAlfamart = (url: string): string => (url === PROMO_LISTING_URL ? listing : detail)
  const FILMA_HREF = '/p/filma-minyak-goreng-pouch-2-l-15798'
  const TROPICAL_HREF = '/p/tropical-minyak-goreng-kelapa-sawit-botol-2-l-712925'
  const OATSIDE_HREF = '/p/oatside-susu-oat-cair-barista-blend-kotak-1-l-773793'
  // Distinct byte patterns stand in for the JPEG crops, so every assertion
  // can tell WHICH card's evidence reached which item.
  const filmaJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x01])
  const tropicalJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x02])

  function captureContext(cardsFor: (url: string) => CardCapture[]): {
    ctx: ReturnType<typeof fullFetchContext>
    captureOptions: CardCaptureOptions[]
  } {
    const captureOptions: CardCaptureOptions[] = []
    const ctx = fullFetchContext({
      runStartedAt: '2026-10-31T00:00:00Z',
      fetchRendered: (url) => Effect.succeed(serveAlfamart(url)),
      captureCards: (url, opts) => {
        captureOptions.push(opts!.capture)
        return Effect.succeed({
          html: serveAlfamart(url),
          // The listing is fetched through fetchRendered — never captured.
          cards: url === PROMO_LISTING_URL ? [] : cardsFor(url),
          captureAttempted: url !== PROMO_LISTING_URL,
        })
      },
    })
    return { ctx, captureOptions }
  }

  it('attaches each card crop to its item and asks for the bounded capture', async () => {
    const { ctx, captureOptions } = captureContext(() => [
      { key: FILMA_HREF, bytes: filmaJpeg, contentType: 'image/jpeg' },
      { key: TROPICAL_HREF, bytes: tropicalJpeg, contentType: 'image/jpeg' },
      // The third card's crop failed inside the page (oversize is the only
      // reason the CAPTURE loop itself reports).
      { key: OATSIDE_HREF, skipped: 'oversize' },
    ])
    const plugin = createAlfamartPlugin(storeBySlug(loadConfig(), 'alfamart')!)
    const items = await Effect.runPromise(plugin.listItems(ctx))

    const byName = (name: string) => items.find((item) => item.name === name)!
    expect(byName('FILMA Minyak Goreng Pouch 2 L').evidence).toEqual({
      bytes: filmaJpeg,
      contentType: 'image/jpeg',
      // The capture key rides the evidence (thermos A1, PR #30): it is what
      // the upload's object name is derived from, never the display name.
      key: FILMA_HREF,
    })
    expect(byName('Tropical Minyak Goreng Kelapa Sawit Botol 2 L').evidence?.bytes).toEqual(
      tropicalJpeg
    )
    // No crop → no evidence: the item keeps today's campaign-URL evidence.
    expect(byName('OATSIDE Susu Oat Cair Barista Blend Kotak 1 L').evidence).toBeUndefined()

    // The capture is bounded and keyed by the card's own href, on the SAME
    // navigation as the DOM read (one capture call per campaign page).
    expect(captureOptions).toHaveLength(40)
    expect(captureOptions[0]).toMatchObject({
      selector: PRODUCT_ANCHOR_SELECTOR,
      keyAttribute: 'href',
      maxCards: ITEM_EVIDENCE_MAX_CARDS,
      maxBytes: ITEM_EVIDENCE_MAX_BYTES,
    })
  })

  it('warns one shortfall line per page and never fails the run (issue #29)', async () => {
    const { ctx } = captureContext(() => [
      { key: FILMA_HREF, bytes: filmaJpeg, contentType: 'image/jpeg' },
      { key: TROPICAL_HREF, skipped: 'screenshot-error' },
    ])
    const plugin = createAlfamartPlugin(storeBySlug(loadConfig(), 'alfamart')!)
    const items = await Effect.runPromise(plugin.listItems(ctx))
    expect(items).toHaveLength(3)
    expect(ctx.warnings[0]).toContain('captured 1/3 item-card crops')
    expect(ctx.warnings[0]).toContain('1 screenshot error(s)')
    expect(ctx.warnings[0]).toContain(`on ${parsePromoCampaigns(listing)[0]}`)
  })

  it('drops an oversize crop at the plugin boundary too (defense in depth)', async () => {
    const oversized = new Uint8Array(ITEM_EVIDENCE_MAX_BYTES + 1).fill(9)
    const { ctx } = captureContext(() => [
      { key: FILMA_HREF, bytes: oversized, contentType: 'image/jpeg' },
    ])
    const plugin = createAlfamartPlugin(storeBySlug(loadConfig(), 'alfamart')!)
    const items = await Effect.runPromise(plugin.listItems(ctx))
    expect(items.every((item) => item.evidence === undefined)).toBe(true)
  })

  it('counts items, not raw captures, so an unparsed card cannot mask a shortfall (thermos A2)', async () => {
    // The capture selector `a[href^="/p/"]` is deliberately broader than the
    // parse grammar `^/p/[a-z0-9-]+-\d+$`, so a captured-but-unparsed card is
    // routine. Counting raw capture bytes let it stand in for a real item's
    // missing crop and silenced the warning entirely.
    const detail =
      '<html><body>' +
      '<a href="/p/mask-a-111"><p>Mask Product A</p><p>Rp 1.000</p></a>' +
      '<a href="/p/mask-b"><p>Mask Product B</p></a>' +
      '</body></html>'
    const ctx = fullFetchContext({
      runStartedAt: '2026-10-31T00:00:00Z',
      fetchRendered: (url) => Effect.succeed(url === PROMO_LISTING_URL ? listing : detail),
      captureCards: (url) =>
        Effect.succeed({
          html: url === PROMO_LISTING_URL ? listing : detail,
          captureAttempted: url !== PROMO_LISTING_URL,
          cards:
            url === PROMO_LISTING_URL
              ? []
              : [
                  // The only parsed item's own crop failed.
                  { key: '/p/mask-a-111', skipped: 'screenshot-error' },
                  // Captured, but parses to no item (no numeric id segment).
                  { key: '/p/mask-b', bytes: new Uint8Array([1, 2, 3]) },
                ],
        }),
    })
    const plugin = createAlfamartPlugin(storeBySlug(loadConfig(), 'alfamart')!)
    const items = await Effect.runPromise(plugin.listItems(ctx))
    expect(items).toHaveLength(1)
    expect(items[0]!.evidence).toBeUndefined()
    // The shortfall must still be reported: 0 of 1 item got its crop.
    expect(ctx.warnings[0]).toContain('captured 0/1 item-card crops')
  })

  it('surfaces a page-level capture failure as a warning, items unchanged', async () => {
    const ctx = fullFetchContext({
      runStartedAt: '2026-10-31T00:00:00Z',
      fetchRendered: (url) => Effect.succeed(serveAlfamart(url)),
      captureCards: (url) =>
        Effect.succeed({
          html: serveAlfamart(url),
          cards: [],
          captureAttempted: true,
          // The note carries the CAUSE, not a label (thermos A5, PR #30).
          captureNote: 'TimeoutError: locator.screenshot: Timeout 10000ms exceeded',
        }),
    })
    const plugin = createAlfamartPlugin(storeBySlug(loadConfig(), 'alfamart')!)
    const items = await Effect.runPromise(plugin.listItems(ctx))
    expect(items).toHaveLength(3)
    expect(items.every((item) => item.evidence === undefined)).toBe(true)
    // ONE warning per page, naming the cause: the shortfall line would have to
    // guess at it ("per-page cap or unreadable card" for a page whose capture
    // threw), so it must not also fire.
    expect(ctx.warnings.length).toBeGreaterThan(0)
    expect(ctx.warnings.every((warning) => warning.includes('card capture failed'))).toBe(true)
    expect(
      ctx.warnings.every((warning) => warning.includes('TimeoutError: locator.screenshot'))
    ).toBe(true)
    expect(ctx.warnings.some((warning) => warning.includes('item-card crops'))).toBe(false)
  })
})

/**
 * Issue #142: the phantom-sighting shapes behind the #691 review-card noise,
 * rebuilt from the production evidence on the page-captured card grammar
 * (promo-detail-murah-banget-live.html). The two phantom fixtures carry their
 * provenance in their headers: PAGE-CAPTURED live grammar, EVIDENCE-DERIVED
 * phantom cards (the cited campaigns ended before this fix and hold no
 * Wayback snapshots — disclosed in the fixture headers and the PR body).
 */
describe('parseProductCards — the #142 phantom shapes', () => {
  const liveHtml = loadFixture('promo-detail-murah-banget-live.html')
  const climbHtml = loadFixture('promo-detail-142-climb-phantom.html')
  const sameKeyHtml = loadFixture('promo-detail-142-same-key-phantom.html')

  it('pins the live 2026-11-16 grammar: bundle-price card, plain cards, out-of-area skips', () => {
    // No-regression pin for the grammar the phantom fixtures were rebuilt on.
    const analysis = analyzeCampaignPage(liveHtml)
    expect(analysis.productAnchors).toBe(4)
    expect(analysis.productCards).toBe(4)
    // The bundle card carries THREE Rp values in its own anchor ("Beli 2 :
    // Rp 5.750/pcs" before the del+promo pair) — the LAST Rp is what the
    // customer pays, so the bundle price must not win.
    expect(analysis.cards.map((entry) => [entry.name, entry.price])).toEqual([
      ['Bimoli Minyak Goreng Pouch 2 L', 41900],
      ['ABC Sambal Asli Botol 130 ml', 8000],
      ['Sania Minyak Goreng Pouch 2 L', 41000],
    ])
    // The Soulyu card is the page's out-of-area shape: no Rp anywhere in its
    // card — rejected, never priced from a neighbour. Its climb lands in the
    // shared priced row (the live page's 9 such cards do the same), so it
    // counts as ambiguous: the scope held other products' prices.
    expect(analysis.unscopedCards).toBe(1)
    expect(analysis.ambiguousCards).toBe(1)
    expect(analysis.hydrated).toBe(true)
  })

  it('rejects the climb scope whose name belongs to another product (the Giv 560.000 shape)', () => {
    // The phantom scope: ONE bare /p/ anchor (no name, no price of its own)
    // inside a priced tile naming a DIFFERENT product. Pre-#142 the climb
    // accepted it — foreign name, neighbour's 560.000, crop bound to the
    // anchor's (Mulberry) href. The grammar rule: the scope's name must be
    // attributable to this product's own anchor, or the card is rejected.
    const analysis = analyzeCampaignPage(climbHtml)
    // 4 anchors over 3 distinct products: the mis-linked Giv anchor and the
    // real Mulberry card share one href (that shared identity IS the
    // crop-file double-bind vector).
    expect(analysis.productAnchors).toBe(4)
    expect(analysis.productCards).toBe(3)
    // The phantoms never publish, and nothing carries a neighbour price.
    expect(analysis.cards.map((entry) => [entry.name, entry.price])).toEqual([
      ['Giv Mulberry & Collagen Refill 770 ml', 13900],
      ['Giv White Flower & Vanilla Refill 770 ml', 13900],
    ])
    for (const card of analysis.cards) {
      expect(card.price).not.toBe(560000)
      expect(card.price).not.toBe(126000)
    }
    // The mis-linked Giv anchor did not steal the Mulberry identity: its
    // real card (own name, own price) is the one row for that href.
    expect(
      analysis.cards.filter(
        (entry) => entry.productHref === '/p/giv-mulberry-collagen-refill-844763'
      )
    ).toHaveLength(1)
    expect(
      analysis.cards.find((entry) => entry.productHref === '/p/giv-mulberry-collagen-refill-844763')
        ?.name
    ).toBe('Giv Mulberry & Collagen Refill 770 ml')
    // The standalone phantom (the Rhino 126.000 shape — no real card behind
    // the href) is counted once, as ambiguous: the scope held another
    // product's naming. The mis-linked Giv anchor's rejection does NOT count
    // (issue #120 review B1): its product published through its real card.
    expect(analysis.unscopedCards).toBe(1)
    expect(analysis.ambiguousCards).toBe(1)
  })

  it('plugin run over the climb fixture: publishes the two real Giv cards and warns the skip', async () => {
    const listing = loadFixture('promo.html')
    const { plugin, ctx, warnings } = makeCtx({
      fetchRendered: (url) => Effect.succeed(url === PROMO_LISTING_URL ? listing : climbHtml),
      maxPages: 1,
    })
    const items = await Effect.runPromise(plugin.listItems(ctx))
    expect(items.map((item) => [item.name, item.price])).toEqual([
      ['Giv Mulberry & Collagen Refill 770 ml', 13900],
      ['Giv White Flower & Vanilla Refill 770 ml', 13900],
    ])
    // The standalone phantom is the one skip (3 of 4 anchors parsed to 3
    // distinct products; its scope named another product).
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('skipped 1 of 3 product card(s)')
    expect(warnings[0]).toContain('no unambiguous own price')
  })

  it('emits ONE sighting per product key: the Leci 6.500/20.900 same-key phantom', () => {
    // Two DIFFERENT /p/ hrefs whose rendered names normalize to one product
    // key, at two prices (6.500 true, 20.900 the neighbour's) — the base
    // parser publishes BOTH (the plugin dedupes only by href), which is the
    // entry-vs-item disagreement by construction. The parse still emits both
    // cards (it cannot tell which incohered); the PLUGIN resolves one
    // sighting per key. Pinned here at the analysis level: both hrefs parse,
    // and the plugin-level resolution is pinned in its own describe below.
    const analysis = analyzeCampaignPage(sameKeyHtml)
    expect(analysis.productAnchors).toBe(4)
    const leciHrefs = analysis.cards
      .filter((entry) => entry.name === 'Leci 320 ml Kaleng')
      .map((entry) => entry.productHref)
    expect(leciHrefs).toEqual(['/p/leci-320-ml-kaleng-844901', '/p/leci-teh-kaleng-promo-844905'])
    expect(
      analysis.cards.find((entry) => entry.productHref === '/p/leci-320-ml-kaleng-844901')?.price
    ).toBe(6500)
  })
})

/**
 * Issue #142 scope 3: deterministic same-key-per-scrape resolution. One
 * sighting per product key per scrape; equal prices dedupe (counted); a price
 * CONFLICT is a grammar defect the dedupe must not paper over — the lowest
 * price (the actual customer-facing promo) survives, the conflict is warned
 * through the typed channel and counted for the run report. Never silent.
 */
describe('alfamart plugin — same-key-per-scrape resolution (issue #142)', () => {
  const listing = loadFixture('promo.html')

  /** Serve `pages` by campaign URL for the first N campaigns (maxPages N). */
  function serveCampaigns(pages: Record<string, string>) {
    return makeCtx({
      fetchRendered: (url) =>
        Effect.succeed(
          url === PROMO_LISTING_URL ? listing : (pages[url] ?? '<html><body>teaser</body></html>')
        ),
      maxPages: Object.keys(pages).length,
    })
  }

  it('resolves the same-key fixture to one sighting at the lowest price, with typed warnings', async () => {
    const firstCampaign = parsePromoCampaigns(listing)[0]!
    const { plugin, ctx, warnings } = serveCampaigns({
      [firstCampaign]: loadFixture('promo-detail-142-same-key-phantom.html'),
    })
    const items = await Effect.runPromise(plugin.listItems(ctx))
    // One Leci sighting survives — the lowest price, the true row. The
    // phantom (20.900, different href) is dropped, never published.
    const leci = items.filter((item) => item.name === 'Leci 320 ml Kaleng')
    expect(leci).toHaveLength(1)
    expect(leci[0]!.price).toBe(6500)
    expect(items.map((item) => item.name)).toEqual([
      'Leci 320 ml Kaleng',
      'Larutan Penyegar 500 ml',
      'Indomie Goreng Asin 40 g',
    ])
    // Typed warning channel: the summary count plus the bounded per-conflict
    // detail, greppable as "same-key resolution" and naming both prices.
    const resolution = warnings.filter((warning) => warning.includes('same-key resolution'))
    expect(resolution.length).toBeGreaterThanOrEqual(2)
    expect(resolution.some((warning) => warning.includes('1 price conflict(s) resolved'))).toBe(
      true
    )
    expect(
      resolution.some(
        (warning) =>
          warning.includes('Leci 320 ml Kaleng') &&
          warning.includes('6500') &&
          warning.includes('20900')
      )
    ).toBe(true)
    // The phantom pressure rides the existing warnings into the run report —
    // the operator sees it per store per run without a contract change.
  })

  it('dedupes equal-price same-key sightings across campaign pages and counts them', async () => {
    const [first, second] = parsePromoCampaigns(listing)
    const card = (href: string, name: string, price: string) =>
      `<div class="list-product-items"><div class="card">` +
      `<a href="${href}"><p>${name}</p><p>Rp ${price}</p></a></div></div>`
    const { plugin, ctx, warnings } = serveCampaigns({
      [first!]: `<html><body><h1>C1</h1><div class="row list-product">${card(
        '/p/indomie-goreng-asin-40-g-845010',
        'Indomie Goreng Asin 40 g',
        '3.500'
      )}</div></body></html>`,
      [second!]: `<html><body><h1>C2</h1><div class="row list-product">${card(
        '/p/indomie-goreng-asin-promo-845011',
        'Indomie Goreng Asin 40 g',
        '3.500'
      )}</div></body></html>`,
    })
    const items = await Effect.runPromise(plugin.listItems(ctx))
    // Equal prices: one sighting survives — the FIRST page's row (deterministic).
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ name: 'Indomie Goreng Asin 40 g', price: 3500 })
    expect(items[0]!.pageUrl).toBe(first)
    const resolution = warnings.filter((warning) => warning.includes('same-key resolution'))
    expect(resolution.some((warning) => warning.includes('1 duplicate sighting(s) deduped'))).toBe(
      true
    )
    // No conflict fired: equal prices are a plain dedupe, not a defect.
    expect(resolution.some((warning) => warning.includes('price conflict'))).toBe(false)
  })

  it('keeps the lowest price across pages even when the true row is scraped SECOND', async () => {
    // Determinism check: the winner must not depend on page order luck — the
    // lower price wins wherever it appears, and the already-appended (higher)
    // sighting is replaced before the run's item list is returned.
    const [first, second] = parsePromoCampaigns(listing)
    const card = (href: string, name: string, price: string) =>
      `<div class="list-product-items"><div class="card">` +
      `<a href="${href}"><p>${name}</p><p>Rp ${price}</p></a></div></div>`
    const name = 'Kecap Manis Sederhana 520 ml'
    const { plugin, ctx, warnings } = serveCampaigns({
      [first!]: `<html><body><h1>C1</h1><div class="row list-product">${card(
        '/p/kecap-manis-520-ml-845020',
        name,
        '20.900'
      )}</div></body></html>`,
      [second!]: `<html><body><h1>C2</h1><div class="row list-product">${card(
        '/p/kecap-manis-promo-520-ml-845021',
        name,
        '6.500'
      )}</div></body></html>`,
    })
    const items = await Effect.runPromise(plugin.listItems(ctx))
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ name, price: 6500 })
    expect(warnings.some((warning) => warning.includes('same-key resolution'))).toBe(true)
    expect(warnings.some((warning) => warning.includes('6500') && warning.includes('20900'))).toBe(
      true
    )
  })

  it('the surviving sighting keeps its OWN crop; the phantom crop never rides it', async () => {
    const firstCampaign = parsePromoCampaigns(listing)[0]!
    const html = loadFixture('promo-detail-142-same-key-phantom.html')
    const trueCrop = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x11])
    const phantomCrop = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x22])
    const ctx = fullFetchContext({
      runStartedAt: '2026-10-31T00:00:00Z',
      fetchRendered: (url) => Effect.succeed(url === PROMO_LISTING_URL ? listing : html),
      captureCards: (url, opts) => {
        void opts
        return Effect.succeed({
          html: url === PROMO_LISTING_URL ? listing : html,
          captureAttempted: url !== PROMO_LISTING_URL,
          cards:
            url === PROMO_LISTING_URL
              ? []
              : [
                  {
                    key: '/p/leci-320-ml-kaleng-844901',
                    bytes: trueCrop,
                    contentType: 'image/jpeg',
                  },
                  {
                    key: '/p/leci-teh-kaleng-promo-844905',
                    bytes: phantomCrop,
                    contentType: 'image/jpeg',
                  },
                ],
        })
      },
    })
    const plugin = createAlfamartPlugin(storeBySlug(loadConfig(), 'alfamart')!)
    const items = await Effect.runPromise(plugin.listItems(ctx))
    const leci = items.filter((item) => item.name === 'Leci 320 ml Kaleng')
    expect(leci).toHaveLength(1)
    expect(leci[0]!.price).toBe(6500)
    // The survivor's crop is its own anchor's — the dropped sighting's crop
    // (the misbound-file vector) must not ride the survivor. (Larutan's own
    // 20.900 card is a different product and legitimately publishes.)
    expect(leci[0]!.evidence?.bytes).toEqual(trueCrop)
    expect(items.filter((item) => item.evidence?.bytes?.[4] === 0x22)).toHaveLength(0)
    void firstCampaign
  })

  it('a later equal-price sighting with a crop donates it to a crop-less survivor', async () => {
    // Evidence adoption is safe only when prices AGREE (the same product, the
    // same deal): the first sighting had no crop (oversize capture), the
    // second page's sighting did.
    const [first, second] = parsePromoCampaigns(listing)
    const card = (href: string, name: string, price: string) =>
      `<div class="list-product-items"><div class="card">` +
      `<a href="${href}"><p>${name}</p><p>Rp ${price}</p></a></div></div>`
    const crop = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x33])
    const pageHtml = (url: string): string =>
      url === first
        ? `<html><body><h1>C1</h1><div class="row list-product">${card(
            '/p/sari-roti-kasur-162-g-845030',
            'Sari Roti Kasur Susu 162 g',
            '12.000'
          )}</div></body></html>`
        : `<html><body><h1>C2</h1><div class="row list-product">${card(
            '/p/sari-roti-kasur-promo-845031',
            'Sari Roti Kasur Susu 162 g',
            '12.000'
          )}</div></body></html>`
    const ctx = fullFetchContext({
      runStartedAt: '2026-10-31T00:00:00Z',
      fetchRendered: (url) => Effect.succeed(url === PROMO_LISTING_URL ? listing : pageHtml(url)),
      captureCards: (url) =>
        Effect.succeed({
          html: url === PROMO_LISTING_URL ? listing : pageHtml(url),
          captureAttempted: url !== PROMO_LISTING_URL,
          cards:
            url === second
              ? [{ key: '/p/sari-roti-kasur-promo-845031', bytes: crop, contentType: 'image/jpeg' }]
              : [{ key: '/p/sari-roti-kasur-162-g-845030', skipped: 'oversize' }],
        }),
    })
    const plugin = createAlfamartPlugin({
      ...storeBySlug(loadConfig(), 'alfamart')!,
      maxPages: 2,
    })
    const items = await Effect.runPromise(plugin.listItems(ctx))
    expect(items).toHaveLength(1)
    expect(items[0]!.evidence?.bytes).toEqual(crop)
    expect(items[0]!.evidence?.key).toBe('/p/sari-roti-kasur-promo-845031')
  })

  it('binds one crop identity to exactly one product key (crop-to-key guard)', () => {
    // The executable invariant behind "a shared crop file across two product
    // keys must become impossible at parse time": an identity already bound to
    // key A refuses key B. (Unreachable through the href grammar today — the
    // item href IS the capture identity — so this is pinned at the helper,
    // not through a mocked plugin run.)
    const bindings = new Map<string, string>()
    expect(bindEvidenceIdentity(bindings, '/p/a-1', 'a-1--')).toBe('ok')
    expect(bindEvidenceIdentity(bindings, '/p/a-1', 'a-1--')).toBe('ok')
    expect(bindEvidenceIdentity(bindings, null, 'b--')).toBe('ok')
    expect(bindEvidenceIdentity(bindings, '/p/a-1', 'b--')).toBe('conflict')
    expect(bindEvidenceIdentity(bindings, '/p/c-3', 'c-3--')).toBe('ok')
  })
})

describe('alfamart config entry', () => {
  it('registers the catalog/browser shape with its proxy slot', () => {
    const config = storeBySlug(loadConfig(), 'alfamart')!
    expect(config).toMatchObject({
      slug: 'alfamart',
      name: 'Alfamart',
      kind: 'catalog',
      strategy: 'browser',
      region: 'jakarta',
      website: 'https://alfagift.id/',
      maxPages: 40,
      proxyEnv: 'ALFAMART_PROXY_URL',
    })
  })
})
