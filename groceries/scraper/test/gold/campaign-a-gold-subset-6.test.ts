import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vite-plus/test'

import { verifyGoldCorpus } from '../../gold/verify.js'

const GOLD_SUPERINDO_DIR = fileURLToPath(new URL('../../gold/superindo', import.meta.url))
const CAMPAIGN_A_DIR = path.join(GOLD_SUPERINDO_DIR, 'campaign-a')
const SUBSET_DIR = path.join(GOLD_SUPERINDO_DIR, 'campaign-a-gold-subset-6')
const REPO_ROOT = path.resolve(GOLD_SUPERINDO_DIR, '../../../..')
const BENCHMARKS_DIR = path.join(REPO_ROOT, 'benchmarks/v2-phase4-pilot')

const EXPECTED_SOURCE_MANIFEST_SHA256 =
  '7c49fce52d5ed4272feb663f95782984e75c4a1d711cd7cd6a2d0114fa07e961'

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

interface SourceManifestPage {
  pageNo: number
  hubPageNo: number
  sha256Hex: string
  sizeBytes: number
  mimeType: string
  width: number
  height: number
  sourceUrl: string
  imageUrl: string
  attribution: string
  caption: string | null
}

interface SourceManifestHub {
  hubSlug: string
  hubUrl: string
  fancyboxFilter: string
  sourceCampaignRef: string
  title: string
  validity: unknown
  pages: SourceManifestPage[]
}

describe('superindo campaign-a-gold-subset-6 verified corpus & Gate C2 evidence', () => {
  it('enforces D4 hygiene (zero images/HTML/symlinks committed under campaign-a-gold-subset-6/)', () => {
    const entries = collectDirEntries(SUBSET_DIR)
    expect(entries).toEqual([
      'adjudications.jsonl',
      'coverage-report.json',
      'coverage-report.md',
      'labels/',
      'labels/page-02.gold.json',
      'labels/page-03.gold.json',
      'labels/page-06.gold.json',
      'labels/page-08.gold.json',
      'labels/page-12.gold.json',
      'labels/page-13.gold.json',
      'manifest.json',
    ])

    for (const entry of entries) {
      if (entry.endsWith('/')) continue
      expect(entry).not.toMatch(/\.(?:jpe?g|png|webp|html)$/i)
      expect(entry).toMatch(/\.(?:json|jsonl|md)$/)
    }
  })

  it('passes verifyGoldCorpus with 6 adjudicated pages, 163 priced tiles, and ai_draft_human_verified provenance', () => {
    const result = verifyGoldCorpus(SUBSET_DIR)

    expect(result.manifest.campaignIdRef).toBe('superindo-campaign-a-gold-subset-6')
    expect(result.manifest.labelingGuideVersion).toBe('v1.1')
    expect(result.manifest.provenance).toBe('ai_draft_human_verified')
    expect(result.manifest.draftModel).toBe('gemini-4-hydrogen')
    expect(result.manifest.draftThinkingLevel).toBe('high')
    expect(result.manifest.sourceManifestSha256Hex).toBe(EXPECTED_SOURCE_MANIFEST_SHA256)
    expect(result.manifest.totalDiscoveredPages).toBe(13)

    expect(result.report.provenance).toBe('ai_draft_human_verified')
    expect(result.report.totals).toEqual({
      hubs: 2,
      pages: 6,
      adjudicatedPages: 6,
      pendingPages: 0,
      regions: 195,
      pricedTiles: 163,
      noPriceRegions: 31,
      deliberateOmissions: 1,
      adjudications: 2,
    })
    expect(result.report.attestation.ocrCallsUsed).toBe(6)
    expect(result.pages.map((p) => p.pageNo)).toEqual([2, 3, 6, 8, 12, 13])
    expect(result.adjudications.map((a) => a.id)).toEqual(['adj-p08-t14-001', 'adj-p13-t45-001'])
  })

  it('matches every page SHA-256 and dimensions against campaign-a/manifest.json and gold-subset-6.json', () => {
    const sourceBytes = readFileSync(path.join(CAMPAIGN_A_DIR, 'manifest.json'))
    const sourceSha = createHash('sha256').update(sourceBytes).digest('hex')
    expect(sourceSha).toBe(EXPECTED_SOURCE_MANIFEST_SHA256)

    const sourceManifest = JSON.parse(sourceBytes.toString('utf8')) as {
      hubs: SourceManifestHub[]
    }
    const sourceByPage = new Map<number, { hub: SourceManifestHub; page: SourceManifestPage }>()
    for (const hub of sourceManifest.hubs) {
      for (const page of hub.pages) {
        sourceByPage.set(page.pageNo, { hub, page })
      }
    }

    const subsetPin = JSON.parse(
      readFileSync(path.join(CAMPAIGN_A_DIR, 'gold-subset-6.json'), 'utf8')
    ) as {
      manifestSha256Hex: string
      pages: Array<
        SourceManifestPage & { hubSlug: string; sourceCampaignRef: string; goldFile: string }
      >
    }
    expect(subsetPin.manifestSha256Hex).toBe(EXPECTED_SOURCE_MANIFEST_SHA256)
    const pinByPage = new Map(subsetPin.pages.map((p) => [p.pageNo, p]))

    const verified = verifyGoldCorpus(SUBSET_DIR)
    const manifestPages = verified.manifest.hubs.flatMap((hub) =>
      hub.pages.map((page) => ({ hub, page }))
    )
    expect(manifestPages).toHaveLength(6)

    for (const { hub, page } of manifestPages) {
      const src = sourceByPage.get(page.pageNo)
      const pin = pinByPage.get(page.pageNo)
      expect(src).toBeDefined()
      expect(pin).toBeDefined()
      if (!src || !pin) continue

      expect(hub.hubSlug).toBe(src.hub.hubSlug)
      expect(hub.hubUrl).toBe(src.hub.hubUrl)
      expect(hub.fancyboxFilter).toBe(src.hub.fancyboxFilter)
      expect(hub.sourceCampaignRef).toBe(src.hub.sourceCampaignRef)
      expect(hub.title).toBe(src.hub.title)
      expect(hub.validity).toEqual(src.hub.validity)

      expect(page.sha256Hex).toBe(src.page.sha256Hex)
      expect(page.sha256Hex).toBe(pin.sha256Hex)
      expect(page.width).toBe(src.page.width)
      expect(page.width).toBe(pin.width)
      expect(page.height).toBe(src.page.height)
      expect(page.height).toBe(pin.height)
      expect(page.sizeBytes).toBe(src.page.sizeBytes)
      expect(page.mimeType).toBe(src.page.mimeType)
      expect(page.hubPageNo).toBe(src.page.hubPageNo)
      expect(page.imageUrl).toBe(src.page.imageUrl)
      expect(page.sourceUrl).toBe(src.page.sourceUrl)
      expect(page.attribution).toBe(src.page.attribution)
      expect(page.caption).toBe(src.page.caption)
      expect(page.goldFile).toBe(pin.goldFile)

      const goldPage = verified.pages.find((gp) => gp.pageNo === page.pageNo)
      expect(goldPage).toBeDefined()
      expect(goldPage?.evidenceSha256Hex).toBe(src.page.sha256Hex)
      expect(goldPage?.imageWidth).toBe(src.page.width)
      expect(goldPage?.imageHeight).toBe(src.page.height)
    }
  })

  it('commits sanitized Gate C2 benchmark reports free of host paths and secrets', () => {
    const entries = collectDirEntries(BENCHMARKS_DIR)
    expect(entries).toEqual([
      'decision-benchmark.json',
      'decision-benchmark.md',
      'diff-high-vs-medium.md',
      'ocr-scorecard.json',
      'ocr-scorecard.md',
    ])

    for (const entry of entries) {
      const text = readFileSync(path.join(BENCHMARKS_DIR, entry), 'utf8')
      expect(text).not.toMatch(/\/home\/|\/Users\/|AIza[0-9A-Za-z_-]{10,}|GEMINI_API_KEY/)
    }
  })
})
