// Yogya / Toserba Yogya (issue #375 wave-2) — brochure store over the
// group's own digital-catalogue pages: the homepage's "katalog promosi"
// section links the active campaigns, and each campaign page server-renders
// its full-page catalogue JPGs in a static swiper carousel — no OCR-free
// structured data and no PDF step (probed 2026-11-03: 1080x1527 JPEGs,
// ~475 KB/page). The hub rides the Tier-2 browser ladder since issue #417:
// on 2026-11-04 www.yogyagroup.com began serving a Trend Micro TSP
// bot-challenge interstitial over HTTP 200 to the VPS egress, which a
// plain fetch parses as "valid" HTML with zero campaigns — the browser
// tier's settle window gives the challenge its self-resolution shot, and a
// persisting challenge escalates to the Tier-3 proxy decision (lotte-mart
// pattern). Two sentinels below still sniff the verdict table's markers —
// the hub's (zero campaigns) and each campaign page's (zero catalogue
// images) — so a challenge that slips past the fetch tiers' shape gates
// (e.g. a titled variant) is diagnosed as AntiBotChallenge, never as a fake
// "structure changed" (issue #12 A2).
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
// Quota guard: maxPages clamps the flattened page list, and a FIXED hub
// order would clamp the same tail every run (live 2026-11-03: 5 concurrent
// campaigns carry 81 pages against a 40-page budget — hub order truncates
// Pasti Hemat and starves the rest permanently, because the page list is
// rebuilt identically each run and novelty never sees the dropped pages).
// The campaign order therefore ROTATES deterministically by the run's epoch
// day (rotateCampaigns — indomaret's self-healing pattern): consecutive
// runs start at consecutive campaigns, so every campaign gets its turn at
// the budget while MD5 novelty keeps already-OCR'd pages free on revisit.
// Any budget truncation/deferral is a warn, never silent.

import * as cheerio from 'cheerio'
import { Effect } from 'effect'

import type { StoreConfig } from '../config.js'
import { sniffSentinelChallengeVerdict } from '../fetch/challenge.js'
import { AntiBotChallenge, ScrapeStructureError, type FetchError } from '../fetch/errors.js'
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
 * Deterministic per-run rotation of the campaign list (review A1): with a
 * fixed hub order the maxPages clamp truncates the same campaigns every
 * run — the "next run's novelty pass" rationale is false because the page
 * list is rebuilt identically. Rotating by the run's epoch day spreads the
 * budget across campaigns over consecutive runs. Invalid runStartedAt
 * falls back to offset 0 (never NaN).
 */
export function rotateCampaigns(campaigns: string[], runStartedAt: string): string[] {
  if (campaigns.length <= 1) return campaigns
  const epochDays = Math.floor(Date.parse(runStartedAt) / 86_400_000)
  const offset = Number.isFinite(epochDays)
    ? ((epochDays % campaigns.length) + campaigns.length) % campaigns.length
    : 0
  return [...campaigns.slice(offset), ...campaigns.slice(0, offset)]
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
          // A 200 challenge interstitial parses as "valid" HTML with zero
          // campaigns (issue #417) — when the hub carries a known challenge
          // fingerprint the verdict must name the challenge, never wear the
          // structure sentinel. The browser tier normally catches the
          // interstitial upstream (settle window → BrowserTierRequired);
          // this sniff is the backstop for shape variants the fetcher
          // misses. It walks the canonical verdict table (issue #15 B1) —
          // the TSP interstitial (#417) and the F5 "Request Rejected"
          // policy block (#13, a TITLED page the fetcher's shape gates have
          // no marker for) alike: access problem, never a fake "structure
          // changed".
          const verdict = sniffSentinelChallengeVerdict(hub, 'Yogya hub', '#katalog_promosi')
          if (verdict !== null) {
            return yield* new AntiBotChallenge({ url: HUB_URL, message: verdict.message })
          }
          return yield* new ScrapeStructureError({
            url: HUB_URL,
            message:
              'Yogya hub showed 0 promo campaigns in #katalog_promosi — the site structure ' +
              'changed (issue #375 sentinel: never a silent zero)',
          })
        }

        // maxPages is the store-wide page budget over the ROTATED campaign
        // order (review A1): the rotation, not hub DOM order, decides which
        // campaigns the budget reaches this run, so consecutive runs cover
        // different campaigns instead of starving the same tail forever.
        const rotated = rotateCampaigns(campaigns, ctx.runStartedAt)
        const pages: BrochurePage[] = []
        const churnedCampaigns: string[] = []
        /**
         * The first churned campaign whose body carries a challenge
         * fingerprint (issue #12 A2): a TITLED challenge variant passes the
         * fetch tiers' shape gates, so it reaches the parser as a page with
         * no carousel. The churn sentinel below re-labels that failure as an
         * access problem instead of claiming the site structure changed.
         */
        let challengedCampaign: { url: string; message: string } | null = null
        const fetchedCampaigns: string[] = []
        let truncatedBy: string | null = null
        const deferredCampaigns: string[] = []
        for (const campaignUrl of rotated) {
          if (truncatedBy !== null) {
            // The budget is spent — remaining campaigns are deferred, not
            // fetched (review A1: the deferral is a warn below, and the
            // rotation gives them the budget on a later run).
            deferredCampaigns.push(campaignUrl)
            continue
          }
          const html = yield* ctx.fetchHtml(campaignUrl)
          const imageUrls = parseCataloguePages(html)
          // Fetched = the page was actually visited (churned pages count —
          // the fetch happened; only deferred campaigns stay out).
          fetchedCampaigns.push(campaignUrl)
          if (imageUrls.length === 0) {
            // A campaign page whose carousel holds no catalogue images is a
            // structural anomaly (redesign, challenge page) — counted for
            // the churn signature below, never silently zero.
            churnedCampaigns.push(campaignUrl)
            // Challenge evidence is markers-only (the sentinel evidence
            // class, issue #12 A1): the page already yielded nothing, so the
            // markers decide the wording of an outcome that is never green.
            if (challengedCampaign === null) {
              const verdict = sniffSentinelChallengeVerdict(
                html,
                campaignUrl,
                'campaign catalogue images'
              )
              if (verdict !== null) {
                challengedCampaign = { url: campaignUrl, message: verdict.message }
              }
            }
            continue
          }
          const fit = config.maxPages - pages.length
          if (imageUrls.length <= fit) {
            for (const imageUrl of imageUrls) {
              pages.push({ imageUrl, brochureUrl: campaignUrl })
            }
            continue
          }
          // The campaign does not fit whole: queue its head, mark the
          // truncation, and defer everything after it.
          for (const imageUrl of imageUrls.slice(0, fit)) {
            pages.push({ imageUrl, brochureUrl: campaignUrl })
          }
          truncatedBy = campaignUrl
        }
        // Review A1: a budget clamp is a warn naming what was dropped — the
        // rotation covers it on a later run, but the shortfall must be
        // observable in status.json, never silent.
        if (truncatedBy !== null || deferredCampaigns.length > 0) {
          ctx.warn(
            `Yogya page budget (${config.maxPages}) reached — ` +
              (truncatedBy ? `campaign truncated mid-list: ${truncatedBy}` : 'budget exhausted') +
              (deferredCampaigns.length > 0
                ? `; deferred to a later run (rotation covers them): ${deferredCampaigns.join(', ')}`
                : '')
          )
        }
        // The churn signature (FetchContext contract): ≥ half the FETCHED
        // campaigns yielded nothing (review A2: below the threshold the
        // churned campaigns are still a one-line warn — never silent).
        if (fetchedCampaigns.length > 0 && churnedCampaigns.length * 2 >= fetchedCampaigns.length) {
          // Issue #12 A2: when a churned page carried challenge markers the
          // outcome is an ACCESS problem — same verdict the hub sentinel
          // raises, never the "structure changed" disguise. Only this
          // wording changes: the churn signature above still decides WHETHER
          // the store fails, so no healthy run turns red on markers alone.
          if (challengedCampaign !== null) {
            return yield* new AntiBotChallenge({
              url: challengedCampaign.url,
              message: challengedCampaign.message,
            })
          }
          return yield* new ScrapeStructureError({
            url: HUB_URL,
            message:
              `Yogya ${churnedCampaigns.length}/${fetchedCampaigns.length} visited campaign pages ` +
              'rendered 0 catalogue images — the site structure changed (issue #375 sentinel: ' +
              `never a silent zero; churned: ${churnedCampaigns.slice(0, 5).join(', ')}` +
              `${churnedCampaigns.length > 5 ? ', …' : ''})`,
          })
        }
        if (churnedCampaigns.length > 0) {
          ctx.warn(
            `Yogya ${churnedCampaigns.length}/${fetchedCampaigns.length} campaign pages rendered ` +
              `no catalogue images (below the churn threshold): ${churnedCampaigns.join(', ')}` +
              // A challenged minority stays a warn (the run is otherwise
              // healthy), but it must not read as plain churn: the page was
              // served a challenge, not a redesign (issue #12 A2).
              (challengedCampaign === null
                ? ''
                : ` — ${challengedCampaign.url} carried a bot-challenge fingerprint ` +
                  '(an access problem, not a site structure change)')
          )
        }
        return pages
      })
    },
  }
}
