// Superindo v2 discovery parser, allowlist, sentinel checks, and Tier-1/3 fetch
// integration (Phase 4 §3.2 & §3.4).

import * as cheerio from 'cheerio'
import { Effect } from 'effect'

import { sniffChallengeVerdict } from '../fetch/challenge.js'
import type { FetchError } from '../fetch/errors.js'
import { createFetcher, type PlainFetcher } from '../fetch/plain.js'
import type { StoreConfig } from '../fetch/proxy.js'
import { sha256BytesHex, verifyImagePayload, type VerifiedImagePayload } from './image-probe.js'
import { DiscoverySentinelError, type SuperindoHubSlug } from './sentinels.js'

export const SUPERINDO_STORE_CODE = 'superindo-jabodetabek-palembang'
export const SUPERINDO_RETAILER_SLUG = 'superindo'
export const SUPERINDO_REGION_CODE = 'jabodetabek-palembang'
export const SUPERINDO_ATTRIBUTION = 'Superindo Indonesia'
export const SUPERINDO_DEFAULT_MAX_PAGES = 40

export const SUPERINDO_KATALOG_URL = 'https://www.superindo.co.id/promosi/katalog-super-hemat/'
export const SUPERINDO_KORAN_URL = 'https://www.superindo.co.id/promosi/promo-koran/'
export const SUPERINDO_KATALOG_FILTER = 'jabodetabek-palembang'
export const SUPERINDO_KORAN_FILTER = 'promo-koran'

const SUPERINDO_HOST_SUFFIX = 'superindo.co.id'

export const SUPERINDO_DISCOVERY_STORE: StoreConfig = {
  slug: 'superindo',
  name: 'Superindo',
  kind: 'brochure',
  strategy: 'plain',
  region: 'jakarta',
  website: 'https://www.superindo.co.id/',
  maxPages: SUPERINDO_DEFAULT_MAX_PAGES,
  proxyEnv: 'SUPERINDO_PROXY_URL',
}

export interface ParsedHubSlide {
  hubPageNo: number
  sourceUrl: string
  imageUrl: string
  attribution: string
  caption: string | null
  slideId: string | null
  captionSlug: string | null
}

export interface ParsedHub {
  hubSlug: SuperindoHubSlug
  hubUrl: string
  fancyboxFilter: string
  title: string
  htmlSha256Hex: string
  declaredSlideCount: number | null
  editionNumber: number | null
  slides: ParsedHubSlide[]
}

export interface CapturedHubSlide extends ParsedHubSlide {
  pageNo: number
  bytes: Uint8Array
  payload: VerifiedImagePayload
}

export interface CapturedHub extends Omit<ParsedHub, 'slides'> {
  html: string
  pages: CapturedHubSlide[]
}

/**
 * Strict v2 HTTPS-only host allowlist: only `https://superindo.co.id/...`
 * or `https://*.superindo.co.id/...` without embedded credentials.
 */
export function isAllowedSuperindoHttpsUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'https:') return false
    if (parsed.username !== '' || parsed.password !== '') return false
    const host = parsed.hostname.toLowerCase()
    return host === SUPERINDO_HOST_SUFFIX || host.endsWith(`.${SUPERINDO_HOST_SUFFIX}`)
  } catch {
    return false
  }
}

function assertNotChallenged(html: string, url: string, hubSlug: SuperindoHubSlug): void {
  const verdict = sniffChallengeVerdict(html, url)
  if (verdict !== null) {
    throw new DiscoverySentinelError({
      code: 'missing_hub',
      hubSlug,
      message: `Anti-bot challenge detected on ${hubSlug} (${url}): ${verdict.message}`,
      details: { url, verdictKind: verdict.kind },
    })
  }
}

function slugifyCaption(text: string | null): string | null {
  if (!text) return null
  const slug = text
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return slug.length > 0 ? slug : null
}

function extractSlideNumericId(attrId: string | undefined): string | null {
  if (!attrId) return null
  const match = /(\d+)/.exec(attrId)
  return match ? match[1]! : null
}

function extractEditionNumber(urls: readonly string[]): number | null {
  const editions = new Set<number>()
  for (const url of urls) {
    const match = /HEMAT[_-]E[_-](\d+)/i.exec(url)
    if (match) {
      editions.add(Number(match[1]))
    }
  }
  return editions.size === 1 ? [...editions][0]! : null
}

/** Parse Katalog Super Hemat HTML fail-closed against expected structural selectors. */
export function parseKatalogHub(html: string, hubUrl: string = SUPERINDO_KATALOG_URL): ParsedHub {
  assertNotChallenged(html, hubUrl, 'katalog-super-hemat')
  const $ = cheerio.load(html)

  const hasRegionOption =
    $(`select#category option[data-value="${SUPERINDO_KATALOG_FILTER}"]`).length > 0
  const swiperContainer = $('.swiper-container')
  if (!hasRegionOption || swiperContainer.length === 0) {
    throw new DiscoverySentinelError({
      code: 'selector_drift',
      hubSlug: 'katalog-super-hemat',
      message:
        'katalog-super-hemat missing required structural selectors (select#category option[data-value="jabodetabek-palembang"] or .swiper-container)',
      details: { hasRegionOption, swiperContainers: swiperContainer.length, hubUrl },
    })
  }

  const seenUrls = new Set<string>()
  const slides: ParsedHubSlide[] = []

  swiperContainer.find('.swiper-slide').each((_, slideEl) => {
    const matchingLinks = $(slideEl).find(`a.fancybox[data-fancybox="${SUPERINDO_KATALOG_FILTER}"]`)
    if (matchingLinks.length === 0) return

    matchingLinks.each((__, linkEl) => {
      const href = $(linkEl).attr('href')?.trim()
      if (!href) {
        throw new DiscoverySentinelError({
          code: 'selector_drift',
          hubSlug: 'katalog-super-hemat',
          message: 'katalog-super-hemat fancybox slide link missing href',
          details: { hubUrl },
        })
      }
      if (!isAllowedSuperindoHttpsUrl(href)) {
        throw new DiscoverySentinelError({
          code: 'disallowed_image_host',
          hubSlug: 'katalog-super-hemat',
          message: `katalog-super-hemat disallowed image URL: ${href}`,
          details: { hubUrl, imageUrl: href },
        })
      }
      if (seenUrls.has(href)) {
        throw new DiscoverySentinelError({
          code: 'duplicate_image_url',
          hubSlug: 'katalog-super-hemat',
          message: `katalog-super-hemat duplicate image URL: ${href}`,
          details: { hubUrl, imageUrl: href },
        })
      }
      seenUrls.add(href)
      slides.push({
        hubPageNo: slides.length + 1,
        sourceUrl: hubUrl,
        imageUrl: href,
        attribution: SUPERINDO_ATTRIBUTION,
        caption: null,
        slideId: null,
        captionSlug: null,
      })
    })
  })

  if (slides.length === 0) {
    throw new DiscoverySentinelError({
      code: 'empty_hub',
      hubSlug: 'katalog-super-hemat',
      message: 'katalog-super-hemat yielded 0 slides',
      details: { hubUrl, fancyboxFilter: SUPERINDO_KATALOG_FILTER },
    })
  }

  return {
    hubSlug: 'katalog-super-hemat',
    hubUrl,
    fancyboxFilter: SUPERINDO_KATALOG_FILTER,
    title: 'Katalog Super Hemat — Jabodetabek & Palembang',
    htmlSha256Hex: sha256BytesHex(Buffer.from(html, 'utf8')),
    declaredSlideCount: null,
    editionNumber: extractEditionNumber(slides.map((s) => s.imageUrl)),
    slides,
  }
}

/** Parse Promo Koran HTML fail-closed against .koran-slider and input.jumlah_promo_koran. */
export function parsePromoKoranHub(html: string, hubUrl: string = SUPERINDO_KORAN_URL): ParsedHub {
  assertNotChallenged(html, hubUrl, 'promo-koran')
  const $ = cheerio.load(html)

  const koranSlider = $('.koran-slider')
  const countInput = $('input.jumlah_promo_koran')
  if (koranSlider.length === 0 || countInput.length === 0) {
    throw new DiscoverySentinelError({
      code: 'selector_drift',
      hubSlug: 'promo-koran',
      message:
        'promo-koran missing required structural selectors (.koran-slider or input.jumlah_promo_koran)',
      details: {
        koranSliders: koranSlider.length,
        countInputs: countInput.length,
        hubUrl,
      },
    })
  }

  const rawDeclared = (
    countInput.first().attr('value') ?? String(countInput.first().val() ?? '')
  ).trim()
  if (!/^\d+$/.test(rawDeclared)) {
    throw new DiscoverySentinelError({
      code: 'selector_drift',
      hubSlug: 'promo-koran',
      message: `promo-koran input.jumlah_promo_koran has non-numeric value: ${JSON.stringify(rawDeclared)}`,
      details: { rawDeclared, hubUrl },
    })
  }
  const declaredSlideCount = Number(rawDeclared)

  const seenUrls = new Set<string>()
  const slides: ParsedHubSlide[] = []

  koranSlider.find('.swiper-slide').each((_, slideEl) => {
    const slide = $(slideEl)
    const link = slide.find(`a.fancybox[data-fancybox="${SUPERINDO_KORAN_FILTER}"]`).first()
    if (link.length === 0) {
      throw new DiscoverySentinelError({
        code: 'selector_drift',
        hubSlug: 'promo-koran',
        message: 'promo-koran .swiper-slide missing a.fancybox[data-fancybox="promo-koran"]',
        details: { slideAttrId: slide.attr('id') ?? null, hubUrl },
      })
    }
    const href = link.attr('href')?.trim()
    if (!href) {
      throw new DiscoverySentinelError({
        code: 'selector_drift',
        hubSlug: 'promo-koran',
        message: 'promo-koran fancybox link missing href',
        details: { slideAttrId: slide.attr('id') ?? null, hubUrl },
      })
    }
    if (!isAllowedSuperindoHttpsUrl(href)) {
      throw new DiscoverySentinelError({
        code: 'disallowed_image_host',
        hubSlug: 'promo-koran',
        message: `promo-koran disallowed image URL: ${href}`,
        details: { hubUrl, imageUrl: href },
      })
    }
    if (seenUrls.has(href)) {
      throw new DiscoverySentinelError({
        code: 'duplicate_image_url',
        hubSlug: 'promo-koran',
        message: `promo-koran duplicate image URL: ${href}`,
        details: { hubUrl, imageUrl: href },
      })
    }
    seenUrls.add(href)

    const rawCaptionBlock = link.find('.caption').text().trim()
    const parts = rawCaptionBlock ? rawCaptionBlock.split('|').map((p) => p.trim()) : []
    const dataCaption = link.attr('data-caption')?.trim() ?? ''
    const caption = dataCaption || parts[0] || null
    const slideId = (parts[1] || null) ?? extractSlideNumericId(slide.attr('id'))
    const captionSlug = (parts[2] || null) ?? slugifyCaption(caption)

    slides.push({
      hubPageNo: slides.length + 1,
      sourceUrl: hubUrl,
      imageUrl: href,
      attribution: SUPERINDO_ATTRIBUTION,
      caption,
      slideId,
      captionSlug,
    })
  })

  if (slides.length === 0) {
    throw new DiscoverySentinelError({
      code: 'empty_hub',
      hubSlug: 'promo-koran',
      message: 'promo-koran yielded 0 slides',
      details: { hubUrl, declaredSlideCount },
    })
  }

  if (declaredSlideCount !== slides.length) {
    throw new DiscoverySentinelError({
      code: 'rotation_or_deferral',
      hubSlug: 'promo-koran',
      message: `promo-koran slide count mismatch: input.jumlah_promo_koran=${declaredSlideCount} !== parsed=${slides.length}`,
      details: { hubUrl, declaredSlideCount, parsedSlideCount: slides.length },
    })
  }

  return {
    hubSlug: 'promo-koran',
    hubUrl,
    fancyboxFilter: SUPERINDO_KORAN_FILTER,
    title: 'Promo Koran — Superindo',
    htmlSha256Hex: sha256BytesHex(Buffer.from(html, 'utf8')),
    declaredSlideCount,
    editionNumber: null,
    slides,
  }
}

/** Validate cross-hub invariants (no duplicate URLs across hubs, total <= maxPagesBudget). */
export function validateParsedHubs(
  katalog: ParsedHub,
  koran: ParsedHub,
  maxPagesBudget: number = SUPERINDO_DEFAULT_MAX_PAGES
): void {
  const katalogUrls = new Set(katalog.slides.map((s) => s.imageUrl))
  for (const slide of koran.slides) {
    if (katalogUrls.has(slide.imageUrl)) {
      throw new DiscoverySentinelError({
        code: 'duplicate_image_url',
        hubSlug: 'promo-koran',
        message: `cross-hub duplicate image URL: ${slide.imageUrl}`,
        details: { imageUrl: slide.imageUrl },
      })
    }
  }

  const totalDiscoveredPages = katalog.slides.length + koran.slides.length
  if (totalDiscoveredPages > maxPagesBudget) {
    throw new DiscoverySentinelError({
      code: 'coverage_limit_exceeded',
      message: `total discovered pages (${totalDiscoveredPages}) exceeds maxPagesBudget (${maxPagesBudget})`,
      details: {
        totalDiscoveredPages,
        maxPagesBudget,
        katalogPages: katalog.slides.length,
        koranPages: koran.slides.length,
      },
    })
  }
}

/** Assert zero duplicate SHA-256 content hashes within a hub revision. */
export function assertUniqueHubContentHashes(
  hubSlug: SuperindoHubSlug,
  pages: readonly Pick<CapturedHubSlide, 'hubPageNo' | 'imageUrl' | 'payload'>[]
): void {
  const seen = new Map<string, { hubPageNo: number; imageUrl: string }>()
  for (const page of pages) {
    const existing = seen.get(page.payload.sha256Hex)
    if (existing) {
      throw new DiscoverySentinelError({
        code: 'duplicate_content_hash',
        hubSlug,
        message: `${hubSlug} duplicate content hash ${page.payload.sha256Hex} on pages ${existing.hubPageNo} and ${page.hubPageNo}`,
        details: {
          hubSlug,
          sha256Hex: page.payload.sha256Hex,
          firstPageNo: existing.hubPageNo,
          duplicatePageNo: page.hubPageNo,
        },
      })
    }
    seen.set(page.payload.sha256Hex, { hubPageNo: page.hubPageNo, imageUrl: page.imageUrl })
  }
}

export function createSuperindoDiscoveryFetcher(
  options: { log?: (msg: string) => void; signal?: AbortSignal } = {}
): PlainFetcher {
  return createFetcher(SUPERINDO_DISCOVERY_STORE, {
    log: options.log,
    signal: options.signal,
  })
}

async function runFetchEffect<A>(effect: Effect.Effect<A, FetchError>): Promise<A> {
  return Effect.runPromise(effect)
}

/** Fetch, parse, and verify both Superindo hubs through the Tier-1/Tier-3 fetch ladder. */
export async function fetchAndCaptureSuperindoHubs(options: {
  fetcher: PlainFetcher
  maxPagesBudget?: number
}): Promise<{ katalog: CapturedHub; koran: CapturedHub }> {
  const maxPagesBudget = options.maxPagesBudget ?? SUPERINDO_DEFAULT_MAX_PAGES

  const fetchHubHtml = async (url: string, hubSlug: SuperindoHubSlug): Promise<string> => {
    try {
      return await runFetchEffect(options.fetcher.fetchHtml(url))
    } catch (error) {
      throw new DiscoverySentinelError({
        code: 'missing_hub',
        hubSlug,
        message: `Failed to fetch ${hubSlug} (${url}): ${error instanceof Error ? error.message : String(error)}`,
        details: { url, hubSlug },
        cause: error,
      })
    }
  }

  const katalogHtml = await fetchHubHtml(SUPERINDO_KATALOG_URL, 'katalog-super-hemat')
  const koranHtml = await fetchHubHtml(SUPERINDO_KORAN_URL, 'promo-koran')

  const katalogParsed = parseKatalogHub(katalogHtml, SUPERINDO_KATALOG_URL)
  const koranParsed = parsePromoKoranHub(koranHtml, SUPERINDO_KORAN_URL)

  validateParsedHubs(katalogParsed, koranParsed, maxPagesBudget)

  const downloadHubPages = async (
    parsed: ParsedHub,
    html: string,
    pageNoOffset: number
  ): Promise<CapturedHub> => {
    const pages: CapturedHubSlide[] = []
    for (const slide of parsed.slides) {
      let downloaded: { bytes: Uint8Array; contentType: string | null }
      try {
        downloaded = await runFetchEffect(options.fetcher.fetchBytes(slide.imageUrl))
      } catch (error) {
        throw new DiscoverySentinelError({
          code: 'invalid_image_payload',
          hubSlug: parsed.hubSlug,
          message: `Failed to download image ${slide.imageUrl}: ${error instanceof Error ? error.message : String(error)}`,
          details: { hubSlug: parsed.hubSlug, imageUrl: slide.imageUrl, pageNo: slide.hubPageNo },
          cause: error,
        })
      }
      const payload = verifyImagePayload(downloaded.bytes, {
        declaredContentType: downloaded.contentType,
        hubSlug: parsed.hubSlug,
        imageUrl: slide.imageUrl,
        pageNo: slide.hubPageNo,
      })
      pages.push({
        ...slide,
        pageNo: pageNoOffset + slide.hubPageNo,
        bytes: downloaded.bytes,
        payload,
      })
    }
    assertUniqueHubContentHashes(parsed.hubSlug, pages)
    return {
      hubSlug: parsed.hubSlug,
      hubUrl: parsed.hubUrl,
      fancyboxFilter: parsed.fancyboxFilter,
      title: parsed.title,
      htmlSha256Hex: parsed.htmlSha256Hex,
      declaredSlideCount: parsed.declaredSlideCount,
      editionNumber: parsed.editionNumber,
      html,
      pages,
    }
  }

  const katalog = await downloadHubPages(katalogParsed, katalogHtml, 0)
  const koran = await downloadHubPages(koranParsed, koranHtml, katalog.pages.length)
  return { katalog, koran }
}
