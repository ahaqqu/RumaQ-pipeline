// Key-sorted deterministic discovery manifest builder and per-hub
// sourceCampaignRef derivation (D2 Option A: two per-hub campaigns coordinated
// by one shared discovery run).

import { createHash } from 'node:crypto'

import type { DiscoverySentinelCode, EvidenceMimeType } from '@rumaq/contract-v2'
import type { SuperindoHubSlug } from './sentinels.js'
import {
  SUPERINDO_DEFAULT_MAX_PAGES,
  SUPERINDO_REGION_CODE,
  SUPERINDO_RETAILER_SLUG,
  SUPERINDO_STORE_CODE,
  type CapturedHub,
} from './superindo-v2.js'
import {
  aggregatePromoKoranValidity,
  katalogMissingValidity,
  type HubValidity,
} from './validity.js'

export interface ManifestPage {
  pageNo: number
  hubPageNo: number
  sourceUrl: string
  imageUrl: string
  attribution: string
  sha256Hex: string
  sizeBytes: number
  mimeType: EvidenceMimeType
  width: number
  height: number
  caption: string | null
}

export interface ManifestValidity {
  status: 'missing' | 'parsed' | 'ambiguous'
  rawText: string | null
  validFrom: string | null
  validUntilInclusive: string | null
  reason: string | null
}

export interface HubManifest {
  hubSlug: SuperindoHubSlug
  hubUrl: string
  fancyboxFilter: string
  sourceCampaignRef: string
  title: string
  htmlSha256Hex: string
  declaredSlideCount: number | null
  parsedSlideCount: number
  validity: ManifestValidity
  pages: ManifestPage[]
}

export interface DiscoveryManifest {
  schemaVersion: 1
  storeCode: string
  retailerSlug: string
  regionCode: string
  capturedAtUtc: string
  capturedDateWib: string
  pipelineReleaseRef: string
  replayMode: boolean
  coverageStatus: 'captured_pending_extraction' | 'blocked_pending_review'
  totalDiscoveredPages: number
  maxPagesBudget: number
  sentinels: DiscoverySentinelCode[]
  hubs: HubManifest[]
}

/** Recursively sort object keys lexicographically for deterministic serialization. */
export function sortJsonKeys<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => sortJsonKeys(item)) as unknown as T
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(record).sort()) {
      const entry = record[key]
      if (entry !== undefined) {
        sorted[key] = sortJsonKeys(entry)
      }
    }
    return sorted as T
  }
  return value
}

export function canonicalJsonString(value: unknown): string {
  return JSON.stringify(sortJsonKeys(value))
}

export function prettyCanonicalJsonString(value: unknown): string {
  return `${JSON.stringify(sortJsonKeys(value), null, 2)}\n`
}

export function sha256CanonicalJson(value: unknown): string {
  return createHash('sha256').update(canonicalJsonString(value)).digest('hex')
}

/** Format an ISO UTC timestamp as YYYY-MM-DD in Asia/Jakarta (UTC+7). */
export function formatWibDate(date: Date): string {
  const wibMs = date.getTime() + 7 * 60 * 60 * 1000
  return new Date(wibMs).toISOString().slice(0, 10)
}

function isoWeekStamp(isoDate: string): string {
  const [y, m, d] = isoDate.split('-').map(Number)
  const utc = new Date(Date.UTC(y!, m! - 1, d!))
  const dayNum = utc.getUTCDay() || 7
  utc.setUTCDate(utc.getUTCDate() + 4 - dayNum)
  const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1))
  const weekNo = Math.ceil(((utc.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7)
  return `${utc.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`
}

function contentSetMerkle12(pageHashes: readonly string[]): string {
  return createHash('sha256').update(pageHashes.join(':')).digest('hex').slice(0, 12)
}

export function deriveHubCampaignRef(options: {
  hub: CapturedHub
  capturedDateWib: string
  validity: HubValidity
  overrideRef?: string
}): string {
  if (options.overrideRef?.trim()) {
    return options.overrideRef.trim()
  }
  const { hub, capturedDateWib, validity } = options
  const prefix = `${SUPERINDO_RETAILER_SLUG}:${SUPERINDO_REGION_CODE}:${hub.hubSlug}`
  const merkle12 = contentSetMerkle12(hub.pages.map((p) => p.payload.sha256Hex))

  if (hub.hubSlug === 'katalog-super-hemat') {
    if (hub.editionNumber !== null) {
      const year = capturedDateWib.slice(0, 4)
      return `${prefix}:edisi-${hub.editionNumber}-${year}`
    }
    return `${prefix}:${isoWeekStamp(capturedDateWib)}-merkle-${merkle12}`
  }

  const primary = hub.pages[0]
  if (primary?.slideId && primary.captionSlug) {
    const year = (validity.validFrom ?? capturedDateWib).slice(0, 4)
    return `${prefix}:${primary.slideId}-${primary.captionSlug}-${year}`
  }
  return `${prefix}:${capturedDateWib}-merkle-${merkle12}`
}

function toManifestValidity(v: HubValidity): ManifestValidity {
  return {
    status: v.status,
    rawText: v.rawText,
    validFrom: v.validFrom,
    validUntilInclusive: v.validUntilInclusive,
    reason: v.reason,
  }
}

export interface BuildDiscoveryManifestResult {
  manifest: DiscoveryManifest
  koranValidity: HubValidity
  katalogValidity: HubValidity
}

/** Build a deterministic, key-sorted discovery manifest across both Superindo hubs. */
export function buildDiscoveryManifest(options: {
  katalog: CapturedHub
  koran: CapturedHub
  capturedAtUtc: string
  capturedDateWib: string
  pipelineReleaseRef: string
  replayMode: boolean
  maxPagesBudget?: number
  campaignRefKatalog?: string
  campaignRefKoran?: string
}): BuildDiscoveryManifestResult {
  const katalogValidity = katalogMissingValidity()
  const koranValidity = aggregatePromoKoranValidity(
    options.koran.pages.map((p) => p.caption),
    options.capturedDateWib
  )

  const sentinels: DiscoverySentinelCode[] =
    koranValidity.status === 'ambiguous' ? ['validity_ambiguous'] : []

  const buildHubManifest = (
    hub: CapturedHub,
    validity: HubValidity,
    overrideRef?: string
  ): HubManifest =>
    sortJsonKeys({
      hubSlug: hub.hubSlug,
      hubUrl: hub.hubUrl,
      fancyboxFilter: hub.fancyboxFilter,
      sourceCampaignRef: deriveHubCampaignRef({
        hub,
        capturedDateWib: options.capturedDateWib,
        validity,
        overrideRef,
      }),
      title: hub.title,
      htmlSha256Hex: hub.htmlSha256Hex,
      declaredSlideCount: hub.declaredSlideCount,
      parsedSlideCount: hub.pages.length,
      validity: toManifestValidity(validity),
      pages: hub.pages.map((page) => ({
        pageNo: page.pageNo,
        hubPageNo: page.hubPageNo,
        sourceUrl: page.sourceUrl,
        imageUrl: page.imageUrl,
        attribution: page.attribution,
        sha256Hex: page.payload.sha256Hex,
        sizeBytes: page.payload.sizeBytes,
        mimeType: page.payload.mimeType,
        width: page.payload.width,
        height: page.payload.height,
        caption: page.caption,
      })),
    })

  const katalogHub = buildHubManifest(options.katalog, katalogValidity, options.campaignRefKatalog)
  const koranHub = buildHubManifest(options.koran, koranValidity, options.campaignRefKoran)

  const manifest: DiscoveryManifest = sortJsonKeys({
    schemaVersion: 1,
    storeCode: SUPERINDO_STORE_CODE,
    retailerSlug: SUPERINDO_RETAILER_SLUG,
    regionCode: SUPERINDO_REGION_CODE,
    capturedAtUtc: options.capturedAtUtc,
    capturedDateWib: options.capturedDateWib,
    pipelineReleaseRef: options.pipelineReleaseRef,
    replayMode: options.replayMode,
    coverageStatus: sentinels.length > 0 ? 'blocked_pending_review' : 'captured_pending_extraction',
    totalDiscoveredPages: katalogHub.pages.length + koranHub.pages.length,
    maxPagesBudget: options.maxPagesBudget ?? SUPERINDO_DEFAULT_MAX_PAGES,
    sentinels,
    hubs: [katalogHub, koranHub],
  })

  return { manifest, katalogValidity, koranValidity }
}

/** Extract the per-hub manifest payload and SHA-256 submitted to POST /campaigns/revisions. */
export function hubRevisionManifestPayload(
  manifest: DiscoveryManifest,
  hub: HubManifest
): { manifest: Record<string, unknown>; manifestSha256Hex: string } {
  const slice = sortJsonKeys({
    schemaVersion: manifest.schemaVersion,
    storeCode: manifest.storeCode,
    retailerSlug: manifest.retailerSlug,
    regionCode: manifest.regionCode,
    capturedAtUtc: manifest.capturedAtUtc,
    capturedDateWib: manifest.capturedDateWib,
    pipelineReleaseRef: manifest.pipelineReleaseRef,
    ...hub,
  }) as Record<string, unknown>
  return {
    manifest: slice,
    manifestSha256Hex: sha256CanonicalJson(slice),
  }
}
