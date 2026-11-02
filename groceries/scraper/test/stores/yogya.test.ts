// Yogya brochure plugin tests (issue #375) — hub campaign discovery and
// catalogue page extraction. Fixtures mirror the live pages probed
// 2026-11-03 (home.html's #katalog_promosi section is the real structure
// with ids 1/9/10/8/3 in DOM order; the campaign fixtures pin the swiper
// slide grammar, the encoded-space filename, and the /configuration/ icon
// exclusion).

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vite-plus/test'
import { Effect } from 'effect'

import {
  createYogyaPlugin,
  isAllowedYogyaUrl,
  isPromoCampaignUrl,
  parseCataloguePages,
  parsePromoCampaigns,
  HUB_URL,
} from '../../src/stores/yogya.js'
import { ScrapeStructureError } from '../../src/fetch/errors.js'
import { loadConfig, storeBySlug } from '../../src/config.js'
import { exitError, fullFetchContext } from '../helpers.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

function loadFixture(name: string): string {
  return readFileSync(path.join(__dirname, '../fixtures/yogya', name), 'utf8')
}

describe('parsePromoCampaigns', () => {
  it('extracts the hub section campaigns in DOM order, utm-stripped, deduped', () => {
    const campaigns = parsePromoCampaigns(loadFixture('home.html'))
    expect(campaigns).toEqual([
      'https://promo.yogyagroup.com/promo?id=1',
      'https://promo.yogyagroup.com/promo?id=9',
      'https://promo.yogyagroup.com/promo?id=10',
      'https://promo.yogyagroup.com/promo?id=8',
      'https://promo.yogyagroup.com/promo?id=3',
    ])
  })

  it('never leaves the #katalog_promosi section', () => {
    // The fixture carries a Main_Banner promo link OUTSIDE the section —
    // the anchor is the section, not the whole page.
    const campaigns = parsePromoCampaigns(loadFixture('home.html'))
    expect(campaigns.every((url) => /id=(1|9|10|8|3)$/.test(url))).toBe(true)
    expect(campaigns.some((url) => url.includes('id=20'))).toBe(false)
  })
})

describe('isPromoCampaignUrl / isAllowedYogyaUrl', () => {
  it('accepts the promo?id=<digits> grammar only', () => {
    expect(isPromoCampaignUrl('https://promo.yogyagroup.com/promo?id=8')).toBe(true)
    expect(isPromoCampaignUrl('https://promo.yogyagroup.com/promo?id=8&utm_medium=x')).toBe(true)
    expect(isPromoCampaignUrl('https://promo.yogyagroup.com/promo')).toBe(false)
    expect(isPromoCampaignUrl('https://promo.yogyagroup.com/promo?id=abc')).toBe(false)
    expect(isPromoCampaignUrl('https://promo.yogyagroup.com/other?id=8')).toBe(false)
    expect(isPromoCampaignUrl('https://evil.com/promo?id=8')).toBe(false)
  })

  it('allowlists the group hosts and rejects lookalikes', () => {
    expect(isAllowedYogyaUrl('https://www.yogyagroup.com/')).toBe(true)
    expect(isAllowedYogyaUrl('https://promo.yogyagroup.com/promo?id=1')).toBe(true)
    expect(isAllowedYogyaUrl('https://mno.yogyagroup.com/x.jpg')).toBe(true)
    expect(isAllowedYogyaUrl('https://yogyagroup.com.evil.com/x.jpg')).toBe(false)
    expect(isAllowedYogyaUrl('not a url')).toBe(false)
  })
})

describe('parseCataloguePages', () => {
  it('extracts the swiper pages in order, deduped, icons and off-host dropped', () => {
    const pages = parseCataloguePages(loadFixture('promo-serba-hemat.html'))
    expect(pages).toEqual([
      'https://mno.yogyagroup.com/production/digital-catalogue/3/SET-PDF_Template-AI-EDISI-22_2026-NASIONAL-01.jpg',
      'https://mno.yogyagroup.com/production/digital-catalogue/3/SET-PDF_Template-AI-EDISI-22_2026-NASIONAL-02.jpg',
      'https://mno.yogyagroup.com/production/digital-catalogue/3/SET-PDF_Template-AI-EDISI-22_2026-NASIONAL-03.jpg',
      'https://mno.yogyagroup.com/production/digital-catalogue/3/SET-PDF_Template-AI-EDISI-22_2026-NASIONAL-04.jpg',
    ])
  })

  it('keeps encoded-space filenames verbatim', () => {
    const pages = parseCataloguePages(loadFixture('promo-harga-heran.html'))
    expect(pages[0]).toBe(
      'https://mno.yogyagroup.com/production/digital-catalogue/1/HARHER%20NOTIF.jpg'
    )
    expect(pages).toHaveLength(3)
  })

  it('returns [] for a page without a carousel', () => {
    expect(parseCataloguePages('<html><body>challenge page</body></html>')).toEqual([])
  })
})

describe('yogya plugin', () => {
  function contextWith(htmlFor: (url: string) => string) {
    return fullFetchContext({
      runStartedAt: '2026-11-03T00:00:00Z',
      fetchHtml: (url) => Effect.sync(() => htmlFor(url)),
    })
  }

  // Exact id matching matters: 'id=1' would also match 'id=10'. The three
  // campaigns without a dedicated fixture ride the serba one — every
  // campaign is healthy in these scenarios (the churn cases get their own
  // tests below).
  const htmlFor = (url: string): string => {
    if (url === HUB_URL) return loadFixture('home.html')
    if (/id=1$/.test(url)) return loadFixture('promo-harga-heran.html')
    return loadFixture('promo-serba-hemat.html')
  }

  it('walks the hub campaigns in DOM order and flattens their pages', async () => {
    const plugin = createYogyaPlugin(storeBySlug(loadConfig(), 'yogya')!)
    const fetched: string[] = []
    const context = fullFetchContext({
      runStartedAt: '2026-11-03T00:00:00Z',
      fetchHtml: (url) =>
        Effect.sync(() => {
          fetched.push(url)
          return htmlFor(url)
        }),
    })
    const pages = await Effect.runPromise(plugin.listBrochurePages(context))
    // The hub + the 5 campaign pages, every campaign healthy.
    expect(fetched[0]).toBe(HUB_URL)
    expect(fetched).toHaveLength(6)
    expect(pages).toHaveLength(19) // 3 (harga heran) + 4 x 4 (serba-shaped)
    expect(
      pages.every((page) => page.brochureUrl.startsWith('https://promo.yogyagroup.com/'))
    ).toBe(true)
  })

  it('clamps the flattened page list at maxPages in hub order', async () => {
    const config = { ...storeBySlug(loadConfig(), 'yogya')!, maxPages: 5 }
    const plugin = createYogyaPlugin(config)
    const pages = await Effect.runPromise(plugin.listBrochurePages(contextWith(htmlFor)))
    // Harga Heran's 3 pages + the first 2 of the next campaign — hub order;
    // the budget break happens before the third campaign is even fetched.
    expect(pages).toHaveLength(5)
    expect(pages[0]!.imageUrl).toContain('/1/HARHER%20NOTIF.jpg')
    expect(pages[4]!.imageUrl).toContain('NASIONAL-02.jpg')
  })

  it('fails with the churn sentinel when the hub shows no campaigns', async () => {
    const plugin = createYogyaPlugin(storeBySlug(loadConfig(), 'yogya')!)
    const exit = await Effect.runPromiseExit(
      plugin.listBrochurePages(contextWith(() => '<html><body>challenge page</body></html>'))
    )
    const error = exitError(exit)
    expect(error instanceof ScrapeStructureError).toBe(true)
    expect((error as ScrapeStructureError).message).toContain('0 promo campaigns')
  })

  it('fails with the churn signature when most campaigns render nothing', async () => {
    const plugin = createYogyaPlugin(storeBySlug(loadConfig(), 'yogya')!)
    const exit = await Effect.runPromiseExit(
      plugin.listBrochurePages(
        contextWith((url) =>
          url === HUB_URL ? loadFixture('home.html') : '<html><body></body></html>'
        )
      )
    )
    const error = exitError(exit)
    expect(error instanceof ScrapeStructureError).toBe(true)
    expect((error as ScrapeStructureError).message).toContain('rendered 0 catalogue images')
  })
})

describe('yogya config entry', () => {
  it('is registered as a plain brochure store', () => {
    const store = storeBySlug(loadConfig(), 'yogya')!
    expect(store.kind).toBe('brochure')
    expect(store.strategy).toBe('plain')
    expect(store.region).toBe('yogyakarta')
    expect(store.website).toBe('https://www.yogyagroup.com/')
  })
})
