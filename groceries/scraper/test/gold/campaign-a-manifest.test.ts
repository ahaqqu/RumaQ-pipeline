import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { discoverySentinelCodeSchema } from '@rumaq/contract-v2'
import * as v from 'valibot'
import { describe, expect, it } from 'vite-plus/test'

import {
  draftThinkingLevelSchema,
  goldProvenanceSchema,
  hubValiditySchema,
  isoDateSchema,
  isoTimestampSchema,
  labelingGuideVersionSchema,
  mimeTypeSchema,
  nonEmptyStringSchema,
  positiveIntSchema,
  sha256HexSchema,
  storeCodeSchema,
} from '../../gold/schema.js'
import { prettyCanonicalJsonString, type DiscoveryManifest } from '../../src/discovery/manifest.js'

const CAMPAIGN_A_DIR = fileURLToPath(new URL('../../gold/superindo/campaign-a', import.meta.url))
const MANIFEST_PATH = path.join(CAMPAIGN_A_DIR, 'manifest.json')
const GOLD_SUBSET_6_PATH = path.join(CAMPAIGN_A_DIR, 'gold-subset-6.json')
const EXPECTED_MANIFEST_SHA256 = '7c49fce52d5ed4272feb663f95782984e75c4a1d711cd7cd6a2d0114fa07e961'
const EXPECTED_SUBSET_PAGE_HUBS: ReadonlyArray<
  readonly [number, 'katalog-super-hemat' | 'promo-koran']
> = [
  [2, 'katalog-super-hemat'],
  [3, 'katalog-super-hemat'],
  [6, 'katalog-super-hemat'],
  [8, 'katalog-super-hemat'],
  [12, 'promo-koran'],
  [13, 'promo-koran'],
]

const httpsSuperindoUrlSchema = v.pipe(
  nonEmptyStringSchema,
  v.check(
    (value) => value.startsWith('https://www.superindo.co.id/'),
    'Expected https://www.superindo.co.id/ URL'
  )
)

const discoveryManifestPageSchema = v.strictObject({
  pageNo: positiveIntSchema,
  hubPageNo: positiveIntSchema,
  sourceUrl: httpsSuperindoUrlSchema,
  imageUrl: httpsSuperindoUrlSchema,
  attribution: nonEmptyStringSchema,
  sha256Hex: sha256HexSchema,
  sizeBytes: positiveIntSchema,
  mimeType: mimeTypeSchema,
  width: positiveIntSchema,
  height: positiveIntSchema,
  caption: v.nullable(v.string()),
})

const discoveryManifestHubSchema = v.strictObject({
  hubSlug: v.picklist(['katalog-super-hemat', 'promo-koran']),
  hubUrl: httpsSuperindoUrlSchema,
  fancyboxFilter: nonEmptyStringSchema,
  sourceCampaignRef: nonEmptyStringSchema,
  title: nonEmptyStringSchema,
  htmlSha256Hex: sha256HexSchema,
  declaredSlideCount: v.nullable(positiveIntSchema),
  parsedSlideCount: positiveIntSchema,
  validity: v.strictObject({
    status: hubValiditySchema.entries.status,
    rawText: v.nullable(v.string()),
    validFrom: v.nullable(isoDateSchema),
    validUntilInclusive: v.nullable(isoDateSchema),
    reason: v.nullable(v.string()),
  }),
  pages: v.pipe(v.array(discoveryManifestPageSchema), v.minLength(1)),
})

const discoveryManifestSchema = v.strictObject({
  schemaVersion: v.literal(1),
  storeCode: storeCodeSchema,
  retailerSlug: nonEmptyStringSchema,
  regionCode: nonEmptyStringSchema,
  capturedAtUtc: isoTimestampSchema,
  capturedDateWib: isoDateSchema,
  pipelineReleaseRef: nonEmptyStringSchema,
  replayMode: v.boolean(),
  coverageStatus: v.picklist(['captured_pending_extraction', 'blocked_pending_review']),
  totalDiscoveredPages: positiveIntSchema,
  maxPagesBudget: positiveIntSchema,
  sentinels: v.array(discoverySentinelCodeSchema),
  hubs: v.pipe(v.array(discoveryManifestHubSchema), v.minLength(1)),
})

const goldSubset6PageSchema = v.strictObject({
  pageNo: positiveIntSchema,
  hubPageNo: positiveIntSchema,
  hubSlug: v.picklist(['katalog-super-hemat', 'promo-koran']),
  sourceCampaignRef: nonEmptyStringSchema,
  goldFile: nonEmptyStringSchema,
  sourceUrl: httpsSuperindoUrlSchema,
  imageUrl: httpsSuperindoUrlSchema,
  attribution: nonEmptyStringSchema,
  sha256Hex: sha256HexSchema,
  sizeBytes: positiveIntSchema,
  mimeType: mimeTypeSchema,
  width: positiveIntSchema,
  height: positiveIntSchema,
  caption: v.nullable(v.string()),
})

const goldSubset6Schema = v.strictObject({
  schemaVersion: v.literal(1),
  campaignIdRef: v.literal('superindo-campaign-a-gold-subset-6'),
  storeCode: storeCodeSchema,
  retailerSlug: nonEmptyStringSchema,
  regionCode: nonEmptyStringSchema,
  manifestSha256Hex: sha256HexSchema,
  labelingGuideVersion: labelingGuideVersionSchema,
  provenance: goldProvenanceSchema,
  draftModel: nonEmptyStringSchema,
  draftThinkingLevel: draftThinkingLevelSchema,
  totalPages: v.literal(6),
  pages: v.pipe(v.array(goldSubset6PageSchema), v.length(6)),
})

function collectDirEntries(dir: string, prefix = ''): string[] {
  const entries: string[] = []
  for (const name of readdirSync(dir).sort()) {
    const rel = prefix ? `${prefix}/${name}` : name
    const full = path.join(dir, name)
    const stat = lstatSync(full)
    expect(stat.isSymbolicLink()).toBe(false)
    if (stat.isDirectory()) {
      entries.push(`${rel}/`, ...collectDirEntries(full, rel))
    } else {
      expect(stat.isFile()).toBe(true)
      entries.push(rel)
    }
  }
  return entries
}

describe('superindo campaign-a frozen discovery manifest (D4/D5)', () => {
  const rawBytes = readFileSync(MANIFEST_PATH)
  const rawText = rawBytes.toString('utf8')
  const parsedJson: unknown = JSON.parse(rawText)

  it('matches the frozen SHA-256 byte-for-byte and parses cleanly under strict Valibot schema', () => {
    const actualSha256 = createHash('sha256').update(rawBytes).digest('hex')
    expect(actualSha256).toBe(EXPECTED_MANIFEST_SHA256)

    const result = v.safeParse(discoveryManifestSchema, parsedJson)
    expect(result.success).toBe(true)
    if (!result.success) return

    const manifest: DiscoveryManifest = result.output
    expect(prettyCanonicalJsonString(manifest)).toBe(rawText)
  })

  it('satisfies exact campaign-a structural and page invariants', () => {
    const manifest: DiscoveryManifest = v.parse(discoveryManifestSchema, parsedJson)

    expect(manifest.schemaVersion).toBe(1)
    expect(manifest.storeCode).toBe('superindo-jabodetabek-palembang')
    expect(manifest.retailerSlug).toBe('superindo')
    expect(manifest.regionCode).toBe('jabodetabek-palembang')
    expect(manifest.capturedDateWib).toBe('2026-12-08')
    expect(manifest.totalDiscoveredPages).toBe(13)
    expect(manifest.sentinels).toEqual([])
    expect(manifest.replayMode).toBe(false)
    expect(manifest.coverageStatus).toBe('captured_pending_extraction')

    expect(manifest.hubs).toHaveLength(2)
    const [katalog, koran] = manifest.hubs
    expect(katalog?.hubSlug).toBe('katalog-super-hemat')
    expect(katalog?.pages).toHaveLength(11)
    expect(katalog?.parsedSlideCount).toBe(11)
    expect(katalog?.validity.status).toBe('missing')

    expect(koran?.hubSlug).toBe('promo-koran')
    expect(koran?.pages).toHaveLength(2)
    expect(koran?.parsedSlideCount).toBe(2)
    expect(koran?.validity).toEqual({
      status: 'parsed',
      rawText: 'SSRK 7-10 des 1',
      validFrom: '2026-12-07',
      validUntilInclusive: '2026-12-10',
      reason: null,
    })

    const allPages = manifest.hubs.flatMap((hub) => hub.pages)
    expect(allPages).toHaveLength(13)
    expect(allPages.map((page) => page.pageNo)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13])

    const shaSet = new Set<string>()
    for (const page of allPages) {
      expect(page.sha256Hex).toMatch(/^[0-9a-f]{64}$/)
      shaSet.add(page.sha256Hex)
      expect(page.mimeType).toBe('image/jpeg')
      expect(page.sizeBytes).toBeGreaterThan(0)
      expect(page.width).toBeGreaterThan(0)
      expect(page.height).toBeGreaterThan(0)
      expect(page.sourceUrl.startsWith('https://www.superindo.co.id/')).toBe(true)
      expect(page.imageUrl.startsWith('https://www.superindo.co.id/')).toBe(true)
    }
    expect(shaSet.size).toBe(13)
  })

  it('enforces public-repo D4 hygiene (JSON-only, zero copyrighted binary assets)', () => {
    const entries = collectDirEntries(CAMPAIGN_A_DIR)
    expect(entries).toEqual(['gold-subset-6.json', 'manifest.json'])

    for (const entry of entries) {
      expect(entry.endsWith('.json')).toBe(true)
      expect(entry).not.toMatch(/\.(?:jpe?g|png|webp|html)$/i)
      expect(path.basename(entry)).not.toBe('SHA256SUMS')
      expect(path.basename(entry)).not.toBe('bundle.json')
    }
  })

  it('pins gold-subset-6.json 100% to the 6 owner-chosen Campaign A pages in manifest.json', () => {
    const manifest: DiscoveryManifest = v.parse(discoveryManifestSchema, parsedJson)
    const subsetRawText = readFileSync(GOLD_SUBSET_6_PATH, 'utf8')
    const subsetJson: unknown = JSON.parse(subsetRawText)
    const subset = v.parse(goldSubset6Schema, subsetJson)

    expect(prettyCanonicalJsonString(subset)).toBe(subsetRawText)
    expect(subset.storeCode).toBe(manifest.storeCode)
    expect(subset.retailerSlug).toBe(manifest.retailerSlug)
    expect(subset.regionCode).toBe(manifest.regionCode)
    expect(subset.manifestSha256Hex).toBe(EXPECTED_MANIFEST_SHA256)
    expect(subset.labelingGuideVersion).toBe('v1.1')
    expect(subset.provenance).toBe('ai_draft_human_verified')
    expect(subset.draftModel).toBe('gemini-4-hydrogen')
    expect(subset.draftThinkingLevel).toBe('high')

    const manifestByPageNo = new Map(
      manifest.hubs.flatMap((hub) =>
        hub.pages.map((page) => [
          page.pageNo,
          { hubSlug: hub.hubSlug, sourceCampaignRef: hub.sourceCampaignRef, page },
        ])
      )
    )

    expect(subset.pages.map((page) => [page.pageNo, page.hubSlug])).toEqual(
      EXPECTED_SUBSET_PAGE_HUBS
    )

    for (const subsetPage of subset.pages) {
      const expected = manifestByPageNo.get(subsetPage.pageNo)
      expect(expected).toBeDefined()
      if (!expected) continue

      expect(subsetPage.hubSlug).toBe(expected.hubSlug)
      expect(subsetPage.sourceCampaignRef).toBe(expected.sourceCampaignRef)
      expect(subsetPage.hubPageNo).toBe(expected.page.hubPageNo)
      expect(subsetPage.sha256Hex).toBe(expected.page.sha256Hex)
      expect(subsetPage.sizeBytes).toBe(expected.page.sizeBytes)
      expect(subsetPage.mimeType).toBe(expected.page.mimeType)
      expect(subsetPage.width).toBe(expected.page.width)
      expect(subsetPage.height).toBe(expected.page.height)
      expect(subsetPage.sourceUrl).toBe(expected.page.sourceUrl)
      expect(subsetPage.imageUrl).toBe(expected.page.imageUrl)
      expect(subsetPage.attribution).toBe(expected.page.attribution)
      expect(subsetPage.caption).toBe(expected.page.caption)
      expect(subsetPage.goldFile).toBe(
        `labels/page-${String(subsetPage.pageNo).padStart(2, '0')}.gold.json`
      )
    }
  })
})
