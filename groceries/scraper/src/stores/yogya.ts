// Yogya / Toserba Yogya (issue #375 wave-2) — plain-fetch brochure store
// over the group's own digital-catalogue pages, the superindo shape: the
// homepage's "katalog promosi" section links the active campaigns, and each
// campaign page server-renders its full-page catalogue JPGs in a static
// swiper carousel — no OCR-free structured data, but no anti-bot either and
// no PDF step (probed 2026-11-03: 1080x1527 JPEGs, ~475 KB/page).
//
// Domain note (verified 2026-11-03): yogya.co.id serves a stale TLS
// certificate for *.pel.co.id — a misconfigured/mispointed domain, not
// Yogya's infra. The real first-party surface is www.yogyagroup.com (the
// group site) with the catalogue CDN on mno.yogyagroup.com; both are
// host-allowlisted below. Campaign pages live on promo.yogyagroup.com and
// are reached only through the homepage's section anchors — the homepage is
// the hub, and its DOM order is the freshness contract (campaign banners
// rotate with the editions, so the code commits to DOM order, never URL
// ids).
//
// Page grammar (anchored on the site's own markup, never class churn):
//   - hub: <a> whose href is promo.yogyagroup.com/promo?id=<digits> inside
//     the #katalog_promosi section — the campaign cards (utm params vary,
//     only the id grammar is committed to);
//   - campaign: <div class="swiper-slide"><div class="swiper-zoom-container">
//     <img class="temp" src="https://mno.yogyagroup.com/production/
//     digital-catalogue/<id>/<file>.jpg"> — the /configuration/ UI icons
//     (MAPS/YOGYA ONLINE buttons) share the CDN path prefix and are excluded
//     by it, not by class guessing.
//
// Quota guard: maxPages clamps the flattened page list in hub document
// order — a big first edition (Serba Hemat ran 40 pages) can consume the
// whole budget and later campaigns ride the next run's novelty pass. That
// is the indomaret hub-order precedent; the scraper monitor's per-store
// counts make the spend visible.

import * as cheerio from 'cheerio'
import { Effect } from 'effect'

import type { StoreConfig } from '../config.js'
import { ScrapeStructureError, type FetchError } from '../fetch/errors.js'
import type { BrochurePage, BrochureStorePlugin, FetchContext } from './types.js'

export const HUB_URL = 'https://www.yogyagroup.com/'

// Scraped hrefs/srcs are external input: only the group's own hosts are
// followed — the campaign pages and the catalogue CDN.
const PROMO_HOST_SUFFIX = 'yogyagroup.com'
const CDN_HOST = 'mno.yogyagroup.com'
const CATALOGUE_PATH = '/digital-catalogue/'
/** The campaign pages' own UI icons live under this CDN sub-path — not pages. */
const CONFIGURATION_PATH = '/configuration/'

export function isAllowedYogyaUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase()
    return host === PROMO_HOST_SUFFIX || host.endsWith(`.${PROMO_HOST_SUFFIX}`)
  } catch {
    return false
  }
}

/** Campaign href grammar: promo.yogyagroup.com/promo?id=<digits>. */
export function isPromoCampaignUrl(url: string): boolean {
  try {
    const parsed = new URL(url)
    return (
      parsed.hostname.toLowerCase() === 'promo.yogyagroup.com' &&
      parsed.pathname === '/promo' &&
      /^\d+$/.test(parsed.searchParams.get('id') ?? '')
    )
  } catch {
    return false
  }
}

/**
 * Campaign URLs from the hub's #katalog_promosi section, in DOM order,
 * order-preserving deduped, utm params stripped (the deep link needs only
 * the id — a cleaner observation URL). Off-grammar and off-host hrefs drop.
 */
export function parsePromoCampaigns(html: string): string[] {
  const $ = cheerio.load(html)
  const campaigns: string[] = []
  $('#katalog_promosi a[href]').each((_, element) => {
    const href = $(element).attr('href')
    if (!href) return
    let resolved: URL
    try {
      resolved = new URL(href, HUB_URL)
    } catch {
      return
    }
    const url = resolved.toString()
    if (!isAllowedYogyaUrl(url) || !isPromoCampaignUrl(url)) return
    resolved.search = `id=${resolved.searchParams.get('id')!}`
    const clean = resolved.toString()
    if (!campaigns.includes(clean)) campaigns.push(clean)
  })
  return campaigns
}

/**
 * Catalogue page images from one campaign page: swiper-slide imgs on the
 * group CDN under /digital-catalogue/ (the /configuration/ UI icons are
 * excluded by path). DOM order is page order; order-preserving dedupe.
 */
export function parseCataloguePages(html: string): string[] {
  const $ = cheerio.load(html)
  const pages: string[] = []
  $('.swiper-slide img').each((_, element) => {
    const src = $(element).attr('src')
    if (!src) return
    let url: URL
    try {
      url = new URL(src)
    } catch {
      return
    }
    if (url.hostname.toLowerCase() !== CDN_HOST) return
    if (!url.pathname.includes(CATALOGUE_PATH)) return
    if (url.pathname.includes(CONFIGURATION_PATH)) return
    if (!pages.includes(url.toString())) pages.push(url.toString())
  })
  return pages
}

export function createYogyaPlugin(config: StoreConfig): BrochureStorePlugin {
  return {
    config,
    listBrochurePages(ctx: FetchContext): Effect.Effect<BrochurePage[], FetchError> {
      return Effect.gen(function* () {
        const hub = yield* ctx.fetchHtml(HUB_URL)
        const campaigns = parsePromoCampaigns(hub)
        if (campaigns.length === 0) {
          return yield* new ScrapeStructureError({
            url: HUB_URL,
            message:
              'Yogya hub showed 0 promo campaigns in #katalog_promosi — the site structure ' +
              'changed (issue #375 sentinel: never a silent zero)',
          })
        }

        // maxPages is the store-wide page budget: the flattened page list is
        // clamped in hub document order (indomaret precedent), so the
        // Gemini quota never sees more than maxPages pages per run.
        const pages: BrochurePage[] = []
        const churnedCampaigns: string[] = []
        for (const campaignUrl of campaigns) {
          if (pages.length >= config.maxPages) break
          const html = yield* ctx.fetchHtml(campaignUrl)
          const imageUrls = parseCataloguePages(html)
          if (imageUrls.length === 0) {
            // A campaign page whose carousel holds no catalogue images is a
            // structural anomaly (redesign, challenge page) — counted for
            // the churn signature below, never silently zero.
            churnedCampaigns.push(campaignUrl)
            continue
          }
          for (const imageUrl of imageUrls) {
            if (pages.length >= config.maxPages) break
            pages.push({ imageUrl, brochureUrl: campaignUrl })
          }
        }
        // The churn signature (FetchContext contract): ≥ half the visited
        // campaigns yielded nothing.
        if (campaigns.length > 0 && churnedCampaigns.length * 2 >= campaigns.length) {
          return yield* new ScrapeStructureError({
            url: HUB_URL,
            message:
              `Yogya ${churnedCampaigns.length}/${campaigns.length} visited campaign pages ` +
              'rendered 0 catalogue images — the site structure changed (issue #375 sentinel: ' +
              `never a silent zero; churned: ${churnedCampaigns.slice(0, 5).join(', ')}` +
              `${churnedCampaigns.length > 5 ? ', …' : ''})`,
          })
        }
        return pages
      })
    },
  }
}
