// Tip Top catalog plugin tests (issue #375) — card extraction from the
// promo pages' server-rendered HTML. Fixtures mirror the live page probed
// 2026-11-03 (katalog.html carries the live cards verbatim plus the
// promo-text variants observed in the 2025 Wayback snapshots; jsm-empty.html
// is the live dormant state verbatim; jsm-active.html pins the shared
// template's active shape).

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vite-plus/test'
import { Effect } from 'effect'

import {
  CARD_GRID_CAP,
  createTipTopPlugin,
  isEmptyPromoPage,
  JSM_URL,
  KATALOG_URL,
  parsePromoCards,
  parseUnitLine,
  toCatalogItem,
} from '../../src/stores/tiptop.js'
import { MaxPagesExceeded, ScrapeStructureError } from '../../src/fetch/errors.js'
import { loadConfig, storeBySlug } from '../../src/config.js'
import { exitError, fullFetchContext } from '../helpers.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

function loadFixture(name: string): string {
  return readFileSync(path.join(__dirname, '../fixtures/tiptop', name), 'utf8')
}

describe('parseUnitLine', () => {
  it('extracts the package noun from the unit grammar', () => {
    expect(parseUnitLine('Harga /toples')).toBe('toples')
    expect(parseUnitLine('Harga /pak')).toBe('pak')
  })

  it('accepts the promo-window flavor prefix', () => {
    expect(parseUnitLine('Promo Harga /bks')).toBe('bks')
  })

  it('rejects promo text and taglines', () => {
    expect(parseUnitLine('Beli 2 Gratis 1*')).toBeNull()
    expect(parseUnitLine('Diskon 50%')).toBeNull()
    // A "Harga" tagline without the slash grammar is promo text, not a unit.
    expect(parseUnitLine('Harga Super Heboh')).toBeNull()
  })
})

describe('parsePromoCards', () => {
  const page = () => parsePromoCards(loadFixture('katalog.html'))

  it('extracts the period header text', () => {
    expect(page().period).toBe('Periode 01-15 November 2026')
  })

  it('extracts every card with its name', () => {
    const cards = page().cards
    expect(cards).toHaveLength(6)
    expect(cards.map((card) => card.name)).toEqual([
      'Milkow Actigrow Susu Anak 1+ Madu Toples 900gr',
      'Belfoods Chicken Nugget Ceria 450gr',
      'Azzura Aneka Produk Kecantikan',
      'Promina Pudding Baby 9 Bulan Ke Atas Silky Pudding Chocolate/Strawberry Box 100gr',
      "Scotch Brite Sabut Scrub Dot Non-Scratch/Heavy Duty Scrub Sponges 2's",
      'Maggi Bumbu Penyedap Magic Lezat Sachet 12x7gr',
    ])
  })

  it('parses the discounted price and the unit line', () => {
    const [milkow, belfoods] = page().cards
    expect(milkow).toMatchObject({ price: 66800, unit: 'toples', promoLabels: [] })
    expect(belfoods).toMatchObject({ price: 35875, unit: 'bks', promoLabels: [] })
  })

  it('keeps brand teasers with a null price (the caller skips them)', () => {
    const azzura = page().cards[2]!
    expect(azzura).toMatchObject({ price: null, unit: null, promoLabels: [] })
  })

  it('carries promo text verbatim, dropping footnotes and bare "Promo"', () => {
    const promina = page().cards[3]!
    expect(promina).toMatchObject({
      price: null,
      promoLabels: ['Beli 2 Gratis 1*'],
    })
    const scotch = page().cards[4]!
    expect(scotch).toMatchObject({ price: null, promoLabels: ['Diskon 50%'] })
  })

  it('returns no period and no cards for the dormant empty state', () => {
    const page = parsePromoCards(loadFixture('jsm-empty.html'))
    expect(page.period).toBeNull()
    expect(page.cards).toEqual([])
  })
})

describe('isEmptyPromoPage', () => {
  it('detects the site own dormant declaration', () => {
    expect(isEmptyPromoPage(loadFixture('jsm-empty.html'))).toBe(true)
  })

  it('does not fire on an active page', () => {
    expect(isEmptyPromoPage(loadFixture('katalog.html'))).toBe(false)
    expect(isEmptyPromoPage(loadFixture('jsm-active.html'))).toBe(false)
  })
})

describe('toCatalogItem', () => {
  it('maps a priced card with its page URL and period', () => {
    const card = parsePromoCards(loadFixture('katalog.html')).cards[0]!
    expect(toCatalogItem(card, KATALOG_URL, 'Periode 01-15 November 2026')).toEqual({
      name: 'Milkow Actigrow Susu Anak 1+ Madu Toples 900gr',
      brand: null,
      unit: 'toples',
      price: 66800,
      promoLabels: null,
      pageUrl: KATALOG_URL,
      period: 'Periode 01-15 November 2026',
    })
  })

  it('maps promo text into the promo labels', () => {
    const scotch = parsePromoCards(loadFixture('katalog.html')).cards[4]!
    // Promo-only cards have no price, so toCatalogItem skips them — the
    // promo-label mapping is pinned through a priced card instead.
    const maggie = parsePromoCards(loadFixture('katalog.html')).cards[5]!
    expect(toCatalogItem(maggie, KATALOG_URL, null)).toMatchObject({
      price: 5600,
      unit: 'pak',
      promoLabels: null,
      period: null,
    })
    expect(scotch.promoLabels).toEqual(['Diskon 50%'])
  })

  it('returns null for a card without a price', () => {
    const azzura = parsePromoCards(loadFixture('katalog.html')).cards[2]!
    expect(toCatalogItem(azzura, KATALOG_URL, null)).toBeNull()
  })
})

describe('tip-top plugin', () => {
  it('collects priced items from both promo pages, skipping teasers', async () => {
    const plugin = createTipTopPlugin(storeBySlug(loadConfig(), 'tip-top')!)
    const fetched: string[] = []
    const context = fullFetchContext({
      runStartedAt: '2026-11-03T00:00:00Z',
      fetchHtml: (url) =>
        Effect.sync(() => {
          fetched.push(url)
          return url === KATALOG_URL ? loadFixture('katalog.html') : loadFixture('jsm-active.html')
        }),
    })
    const items = await Effect.runPromise(plugin.listItems(context))
    expect(fetched).toEqual([KATALOG_URL, JSM_URL])
    // 3 priced katalog cards + 1 jsm card; the brand teaser and the two
    // promo-text-only cards (no price on the card) never publish.
    expect(items).toHaveLength(4)
    expect(items.every((item) => item.price > 0)).toBe(true)
    // Each item rides its own page's period and deep link.
    expect(items.filter((item) => item.pageUrl === KATALOG_URL)).toHaveLength(3)
    expect(items.filter((item) => item.pageUrl === JSM_URL)).toHaveLength(1)
    expect(items.find((item) => item.pageUrl === JSM_URL)!.period).toBe(
      'Periode 30 Okt - 01 Nov 2026'
    )
  })

  it('warns (not churn) when the jsm page serves its dormant empty state', async () => {
    const plugin = createTipTopPlugin(storeBySlug(loadConfig(), 'tip-top')!)
    const context = fullFetchContext({
      runStartedAt: '2026-11-03T00:00:00Z',
      fetchHtml: (url) =>
        Effect.sync(() =>
          url === KATALOG_URL ? loadFixture('katalog.html') : loadFixture('jsm-empty.html')
        ),
    })
    const items = await Effect.runPromise(plugin.listItems(context))
    expect(items).toHaveLength(3)
    expect(context.warnings).toHaveLength(1)
    expect(context.warnings[0]).toContain(JSM_URL)
  })

  it('returns [] with warnings (never churn) when both pages are dormant', async () => {
    const plugin = createTipTopPlugin(storeBySlug(loadConfig(), 'tip-top')!)
    const context = fullFetchContext({
      runStartedAt: '2026-11-03T00:00:00Z',
      fetchHtml: () => Effect.sync(() => loadFixture('jsm-empty.html')),
    })
    const items = await Effect.runPromise(plugin.listItems(context))
    expect(items).toEqual([])
    expect(context.warnings).toHaveLength(2)
  })

  it('fails the store when a non-dormant page holds no priced cards (churn sentinel)', async () => {
    const plugin = createTipTopPlugin(storeBySlug(loadConfig(), 'tip-top')!)
    const context = fullFetchContext({
      runStartedAt: '2026-11-03T00:00:00Z',
      fetchHtml: (url) =>
        Effect.sync(() =>
          url === KATALOG_URL
            ? '<html><body>challenge page</body></html>'
            : loadFixture('katalog.html')
        ),
    })
    const exit = await Effect.runPromiseExit(plugin.listItems(context))
    const error = exitError(exit)
    expect(error instanceof ScrapeStructureError).toBe(true)
    expect((error as ScrapeStructureError).message).toContain('held no priced cards')
  })

  it('warns when a page rides the server 12-card grid cap', async () => {
    const plugin = createTipTopPlugin(storeBySlug(loadConfig(), 'tip-top')!)
    // Synthesize a page AT the cap: the site's own <!--max 12 img --> grid
    // plus the client-side "Lihat Selengkapnya" toggle mean a bigger period
    // publishes only these — the warning makes the truncation observable.
    const card = (n: number) =>
      `<a href="https://www.tiptop.co.id/files/uploads/promoproduct/p${n}.jpg" class="pop-link product katalog katalog-box">` +
      `<img src="https://www.tiptop.co.id/files/uploads/promoproduct/p${n}-400x400.jpg" alt="Produk ${n}" class="product__img">` +
      `<span class="product__name">Produk Uji ${n}</span>` +
      `<span class="product__price">Rp. 10.000</span><p>Harga /pcs</p></a>`
    const capped = loadFixture('katalog.html').replace(
      '</div>\n                    </div>\n                </div>',
      Array.from({ length: CARD_GRID_CAP }, (_, i) => card(i + 1)).join('') + '</div>'
    )
    const context = fullFetchContext({
      runStartedAt: '2026-11-03T00:00:00Z',
      fetchHtml: (url) =>
        Effect.sync(() => (url === KATALOG_URL ? capped : loadFixture('jsm-empty.html'))),
    })
    const items = await Effect.runPromise(plugin.listItems(context))
    expect(items.length).toBeGreaterThanOrEqual(CARD_GRID_CAP)
    expect(context.warnings.some((warning) => warning.includes('12-card grid cap'))).toBe(true)
  })

  it('a promo list larger than maxPages fails typed before any fetch (issue #176)', async () => {
    // PROMO_PAGES is fixed at two, so only a cap configured below the list
    // can overflow — exactly the misconfiguration this verdict should name.
    const config = { ...storeBySlug(loadConfig(), 'tip-top')!, maxPages: 1 }
    const plugin = createTipTopPlugin(config)
    const fetched: string[] = []
    const exit = await Effect.runPromiseExit(
      plugin.listItems(
        fullFetchContext({
          runStartedAt: '2026-11-03T00:00:00Z',
          fetchHtml: (url) =>
            Effect.sync(() => {
              fetched.push(url)
              return loadFixture('katalog.html')
            }),
        })
      )
    )
    const error = exitError(exit) as MaxPagesExceeded
    expect(error._tag).toBe('MaxPagesExceeded')
    expect(error.message).toContain('the promo list holds 2 pages')
    expect(error.message).toContain('maxPages 1')
    expect(fetched).toEqual([])
  })
})

describe('tip-top config entry', () => {
  it('is registered as a plain catalog store', () => {
    const store = storeBySlug(loadConfig(), 'tip-top')!
    expect(store.kind).toBe('catalog')
    expect(store.strategy).toBe('plain')
    expect(store.website).toBe('https://www.tiptop.co.id/')
  })
})

describe('toCatalogItem — brand/unit provenance (QA-11b)', () => {
  it('brand stays null — the card DOM has no brand element (live probe 2026-11-20)', () => {
    // The card is product__name + product__price + the "Harga /x" line and
    // promo text; the only "brand" on the site is a nav link. The name
    // string is never mined for a brand.
    const card = parsePromoCards(loadFixture('katalog.html')).cards[0]!
    const item = toCatalogItem(card, KATALOG_URL, null)
    expect(item).not.toBeNull()
    expect(item!.brand).toBeNull()
    expect(item!.unit).toBe('toples')
  })

  it('unit stays null for a priced card without the "Harga /x" line', () => {
    // The QA's 3/10 raw_unit-NULL tip-top rows are exactly this shape: the
    // card prints a price but no unit line — nothing to populate from, and
    // the name is never mined for a size.
    const html =
      '<a class="pop-link product katalog" href="x">' +
      '<span class="product__name">Molto Pembersih Professional</span>' +
      '<span class="product__price">Rp. 21.900</span>' +
      '</a>'
    const card = parsePromoCards(html).cards[0]!
    expect(card.price).toBe(21900)
    expect(card.unit).toBeNull()
    const item = toCatalogItem(card, KATALOG_URL, null)
    expect(item).not.toBeNull()
    expect(item!.unit).toBeNull()
  })
})
