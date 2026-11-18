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
  rotateCampaigns,
  HUB_URL,
} from '../../src/stores/yogya.js'
import { AntiBotChallenge, ScrapeStructureError } from '../../src/fetch/errors.js'
import { loadConfig, storeBySlug } from '../../src/config.js'
import { challengeHtml, exitError, f5BlockHtml, fullFetchContext } from '../helpers.js'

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
    // Page counts are volatile (the live campaign dropped from 3 slides to
    // 1 within a day) — the fixture pins the grammar, not a total.
    expect(pages.length).toBeGreaterThanOrEqual(1)
  })

  it('returns [] for a page without a carousel', () => {
    expect(parseCataloguePages('<html><body>challenge page</body></html>')).toEqual([])
  })
})

describe('rotateCampaigns', () => {
  const campaigns = ['a', 'b', 'c', 'd', 'e']

  it('rotates deterministically by the run epoch day', () => {
    // Two timestamps on the same UTC day rotate identically; consecutive
    // days start at consecutive campaigns.
    expect(rotateCampaigns(campaigns, '2026-11-03T00:00:00Z')).toEqual(
      rotateCampaigns(campaigns, '2026-11-03T23:59:59Z')
    )
    expect(rotateCampaigns(campaigns, '2026-11-03T00:00:00Z')).not.toEqual(
      rotateCampaigns(campaigns, '2026-11-04T00:00:00Z')
    )
    // A rotation is a permutation of the input (no campaign lost or duplicated).
    expect([...rotateCampaigns(campaigns, '2026-11-03T00:00:00Z')].sort()).toEqual(campaigns)
  })

  it('falls back to offset 0 on an invalid timestamp and is stable for singletons', () => {
    expect(rotateCampaigns(campaigns, 'not a date')).toEqual(campaigns)
    expect(rotateCampaigns(['only'], '2026-11-03T00:00:00Z')).toEqual(['only'])
  })
})

describe('yogya plugin', () => {
  const RUN_STARTED_AT = '2026-11-03T00:00:00Z'

  function contextWith(htmlFor: (url: string) => string) {
    return fullFetchContext({
      runStartedAt: RUN_STARTED_AT,
      fetchHtml: (url) => Effect.sync(() => htmlFor(url)),
    })
  }

  // Exact id matching matters: 'id=1' would also match 'id=10'. The four
  // campaigns without a dedicated fixture ride the serba one — every
  // campaign is healthy in these scenarios (the churn cases get their own
  // tests below).
  const htmlFor = (url: string): string => {
    if (url === HUB_URL) return loadFixture('home.html')
    if (/id=1$/.test(url)) return loadFixture('promo-harga-heran.html')
    return loadFixture('promo-serba-hemat.html')
  }

  // The per-campaign page counts the fixtures carry, resolved from the
  // fixtures themselves — page counts are volatile upstream (review B1),
  // so the scenarios derive totals instead of pinning them.
  const campaigns = parsePromoCampaigns(loadFixture('home.html'))
  const rotatedOrder = rotateCampaigns(campaigns, RUN_STARTED_AT)
  const totalPagesIfUncapped = rotatedOrder.reduce(
    (sum, url) => sum + parseCataloguePages(htmlFor(url)).length,
    0
  )

  it('walks the hub campaigns in DOM order and flattens their pages', async () => {
    const plugin = createYogyaPlugin(storeBySlug(loadConfig(), 'yogya')!)
    const fetched: string[] = []
    const context = fullFetchContext({
      runStartedAt: RUN_STARTED_AT,
      fetchHtml: (url) =>
        Effect.sync(() => {
          fetched.push(url)
          return htmlFor(url)
        }),
    })
    const pages = await Effect.runPromise(plugin.listBrochurePages(context))
    // The hub + the 5 campaign pages in ROTATED order, every campaign
    // healthy; totals derive from the fixtures (page counts are volatile).
    expect(fetched[0]).toBe(HUB_URL)
    expect(fetched).toHaveLength(6)
    expect(fetched.slice(1)).toEqual(rotatedOrder)
    expect(pages).toHaveLength(totalPagesIfUncapped)
    expect(
      pages.every((page) => page.brochureUrl.startsWith('https://promo.yogyagroup.com/'))
    ).toBe(true)
  })

  it('clamps the flattened page list at maxPages in rotated order, with a warn (review A1)', async () => {
    const config = { ...storeBySlug(loadConfig(), 'yogya')!, maxPages: 5 }
    const plugin = createYogyaPlugin(config)
    const context = contextWith(htmlFor)
    const pages = await Effect.runPromise(plugin.listBrochurePages(context))
    // The rotation's first campaigns fill the budget; the rest defer without
    // being fetched. The truncation is a warn, never silent.
    expect(pages).toHaveLength(5)
    expect(pages[0]!.imageUrl).toContain('/1/HARHER%20NOTIF.jpg')
    expect(context.warnings).toHaveLength(1)
    expect(context.warnings[0]).toContain('budget')
    expect(context.warnings[0]).toContain('deferred')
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

  it('raises AntiBotChallenge when the hub is a TSP challenge interstitial (issue #417)', async () => {
    // The 2026-11-04 regression: a 200 challenge body parses as "valid"
    // HTML with zero campaigns — the hub sentinel must name the challenge,
    // never wear the "structure changed" disguise. The synthetic fixture
    // pins the interstitial shape (window["bobcmn"] + /TSPD/, no title).
    const plugin = createYogyaPlugin(storeBySlug(loadConfig(), 'yogya')!)
    const exit = await Effect.runPromiseExit(plugin.listBrochurePages(contextWith(challengeHtml)))
    const error = exitError(exit)
    expect(error instanceof AntiBotChallenge).toBe(true)
    expect((error as AntiBotChallenge).message).toContain('bot-challenge interstitial')
    expect((error as AntiBotChallenge).message).toContain('not a site structure change')
  })

  it('never yields the "0 promo campaigns" sentinel for an F5 policy block (issue #13)', async () => {
    // The 2026-11-05 drift: the edge escalated to an F5 "Request Rejected"
    // policy block over HTTP 200 — a TITLED page, so the TSP shape gate
    // never matches it, and a markers-only TSP backstop missed it too:
    // the block page reached the parser and fired the misleading
    // ScrapeStructureError("0 promo campaigns … site structure changed").
    // The fixture is the REAL 246-byte body (support ID sanitized).
    const plugin = createYogyaPlugin(storeBySlug(loadConfig(), 'yogya')!)
    const exit = await Effect.runPromiseExit(plugin.listBrochurePages(contextWith(f5BlockHtml)))
    const error = exitError(exit)
    expect(error instanceof AntiBotChallenge).toBe(true)
    expect(error instanceof ScrapeStructureError).toBe(false)
    expect((error as AntiBotChallenge).message).toContain('Request Rejected')
    expect((error as AntiBotChallenge).message).toContain('policy block')
    // The exact misleading wording the drift produced — a block page must
    // never reach it.
    expect((error as AntiBotChallenge).message).not.toContain('0 promo campaigns')
  })

  it('warns (no sentinel) when a minority of campaigns render nothing (review A2)', async () => {
    const plugin = createYogyaPlugin(storeBySlug(loadConfig(), 'yogya')!)
    // Only id=1 renders nothing: 1 churned of 5 fetched is below the ≥half
    // signature — a one-line warn, and the healthy campaigns still publish.
    const context = fullFetchContext({
      runStartedAt: RUN_STARTED_AT,
      fetchHtml: (url) =>
        Effect.sync(() => {
          if (url === HUB_URL) return loadFixture('home.html')
          if (/id=1$/.test(url)) return '<html><body></body></html>'
          return loadFixture('promo-serba-hemat.html')
        }),
    })
    const pages = await Effect.runPromise(plugin.listBrochurePages(context))
    expect(context.warnings).toHaveLength(1)
    expect(context.warnings[0]).toContain('below the churn threshold')
    expect(context.warnings[0]).toContain('id=1')
    expect(pages.length).toBeGreaterThan(0)
  })

  it('names the challenge when challenged campaign pages churn (issue #12 A2)', async () => {
    // A TITLED challenge variant passes both fetch tiers' shape gates (a
    // healthy titled page may carry the beacon), so it reaches this parser as
    // a campaign page with no carousel. Before #12 A2 that became the churn
    // sentinel's "site structure changed" — the exact disguise #417 removed
    // for the hub. The sentinel's markers re-label it as an access problem.
    const plugin = createYogyaPlugin(storeBySlug(loadConfig(), 'yogya')!)
    const titledChallenge =
      '<html><head><title>Katalog Promosi</title></head><body>' +
      '<script>window["bobcmn"]="1";</script>/TSPD/</body></html>'
    const exit = await Effect.runPromiseExit(
      plugin.listBrochurePages(
        contextWith((url) => (url === HUB_URL ? loadFixture('home.html') : titledChallenge))
      )
    )
    const error = exitError(exit)
    expect(error instanceof ScrapeStructureError).toBe(false)
    expect(error instanceof AntiBotChallenge).toBe(true)
    expect((error as AntiBotChallenge).message).toContain('Trend Micro TSP')
    expect((error as AntiBotChallenge).message).toContain('instead of campaign catalogue images')
    expect((error as AntiBotChallenge).message).toContain('not a site structure change')
    // The verdict names the page that was served the challenge.
    expect((error as AntiBotChallenge).url).toContain('promo.yogyagroup.com')
  })

  it('keeps a challenged minority a warn, and says it was a challenge (issue #12 A2)', async () => {
    // Only id=1 is a titled challenge: 1 churned of 5 stays below the churn
    // signature (no red run, the healthy campaigns publish), but the warning
    // must not read as plain churn.
    const plugin = createYogyaPlugin(storeBySlug(loadConfig(), 'yogya')!)
    const titledChallenge =
      '<html><head><title>Katalog Promosi</title></head><body>' +
      '<script>window["bobcmn"]="1";</script>/TSPD/</body></html>'
    const context = contextWith((url) => {
      if (url === HUB_URL) return loadFixture('home.html')
      if (/id=1$/.test(url)) return titledChallenge
      return loadFixture('promo-serba-hemat.html')
    })
    const pages = await Effect.runPromise(plugin.listBrochurePages(context))
    expect(pages.length).toBeGreaterThan(0)
    expect(context.warnings).toHaveLength(1)
    expect(context.warnings[0]).toContain('below the churn threshold')
    expect(context.warnings[0]).toContain('bot-challenge fingerprint')
    expect(context.warnings[0]).toContain('not a site structure change')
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
  it('is registered as a browser-tier brochure store with the Tier-3 proxy lever', () => {
    const store = storeBySlug(loadConfig(), 'yogya')!
    expect(store.kind).toBe('brochure')
    // Issue #417: plain → browser (the lotte-mart pattern) after the hub
    // began serving the Trend Micro TSP challenge over HTTP 200.
    expect(store.strategy).toBe('browser')
    expect(store.proxyEnv).toBe('YOGYA_PROXY_URL')
    expect(store.region).toBe('yogyakarta')
    expect(store.website).toBe('https://www.yogyagroup.com/')
  })

  it('carries the Apify key env and pins the CDN image tier DIRECT (issue #179 scope guard)', () => {
    const store = storeBySlug(loadConfig(), 'yogya')!
    // The Apify key is the Tier-3 source's first candidate (the #130
    // precedence, reused — no second composition).
    expect(store.apifyKeyEnv).toBe('YOGYA_APIFY_KEY')
    // Cost scope guard (issue #179): the proxy rides ONLY the challenge-gated
    // HTML surface (hub + campaign pages, the browser tier); the
    // mno.yogyagroup.com CDN catalogue JPGs (~19 MB/run) stay DIRECT — the
    // CDN is not challenge-gated (probe 2026-11-19), and ~19 MB/run must not
    // ride the ~$8/GB residential proxy.
    expect(store.proxyHtmlOnly).toBe(true)
  })
})
