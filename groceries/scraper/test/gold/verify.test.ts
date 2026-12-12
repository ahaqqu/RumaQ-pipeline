import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { safeParse } from 'valibot'
import { describe, expect, it } from 'vite-plus/test'

import {
  adjudicationEntrySchema,
  coverageReportSchema,
  goldManifestSchema,
  goldPageSchema,
  type AdjudicationEntry,
  type GoldManifest,
  type GoldPage,
} from '../../gold/schema.js'
import { GoldVerificationError, runGoldVerifyCli, verifyGoldCorpus } from '../../gold/verify.js'
import { tempStateDirSync } from '../support/temp-dir.js'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')

function sha256Of(label: string): string {
  return createHash('sha256').update(label).digest('hex')
}

const PAGE1_HASH = sha256Of('synthetic-katalog-page-01')
const PAGE2_HASH = sha256Of('synthetic-katalog-page-02')
const PAGE3_HASH = sha256Of('synthetic-promo-koran-page-03')

function makeSyntheticManifest(): GoldManifest {
  return {
    schemaVersion: 1,
    storeCode: 'superindo-jabodetabek-palembang',
    retailerSlug: 'superindo',
    regionCode: 'jabodetabek-palembang',
    campaignIdRef: 'superindo-synthetic-campaign-a',
    capturedAtUtc: '2026-12-06T03:00:00.000Z',
    capturedDateWib: '2026-12-06',
    labelingGuideVersion: 'v1.0',
    ocrCallsUsed: 0,
    paidSpendUsd: 0,
    totalDiscoveredPages: 3,
    hubs: [
      {
        hubSlug: 'katalog-super-hemat',
        hubUrl: 'https://www.superindo.co.id/promosi/katalog-super-hemat/',
        sourceCampaignRef: 'superindo:jabodetabek-palembang:katalog-super-hemat:campaign-a',
        title: 'Katalog Super Hemat — Jabodetabek & Palembang',
        validity: {
          status: 'missing',
          rawText: null,
          validFrom: null,
          validUntilInclusive: null,
          reason: 'printed on brochure cover',
        },
        pages: [
          {
            pageNo: 1,
            hubPageNo: 1,
            sha256Hex: PAGE1_HASH,
            sizeBytes: 4096,
            mimeType: 'image/png',
            width: 1200,
            height: 1697,
            sourceUrl: 'https://www.superindo.co.id/promosi/katalog-super-hemat/',
            attribution: 'Superindo Indonesia',
            caption: null,
          },
          {
            pageNo: 2,
            hubPageNo: 2,
            sha256Hex: PAGE2_HASH,
            sizeBytes: 4200,
            mimeType: 'image/png',
            width: 1200,
            height: 1697,
            sourceUrl: 'https://www.superindo.co.id/promosi/katalog-super-hemat/',
            attribution: 'Superindo Indonesia',
            caption: null,
          },
        ],
      },
      {
        hubSlug: 'promo-koran',
        hubUrl: 'https://www.superindo.co.id/promosi/promo-koran/',
        sourceCampaignRef: 'superindo:jabodetabek-palembang:promo-koran:campaign-a',
        title: 'Promo Koran — Jabodetabek & Palembang',
        validity: {
          status: 'parsed',
          rawText: 'SSRK 14-17 Mei 2026',
          validFrom: '2026-05-14',
          validUntilInclusive: '2026-05-17',
          reason: null,
        },
        pages: [
          {
            pageNo: 3,
            hubPageNo: 1,
            sha256Hex: PAGE3_HASH,
            sizeBytes: 3800,
            mimeType: 'image/png',
            width: 1200,
            height: 1600,
            sourceUrl: 'https://www.superindo.co.id/promosi/promo-koran/',
            attribution: 'Superindo Indonesia',
            caption: 'SSRK 14-17 Mei',
          },
        ],
      },
    ],
  }
}

function makeSyntheticPages(): GoldPage[] {
  const page1: GoldPage = {
    schemaVersion: 1,
    labelingGuideVersion: 'v1.0',
    campaignIdRef: 'superindo-synthetic-campaign-a',
    hubSlug: 'katalog-super-hemat',
    pageNo: 1,
    evidenceSha256Hex: PAGE1_HASH,
    imageWidth: 1200,
    imageHeight: 1697,
    pageType: 'cover',
    printedPageValidity: {
      rawText: '14 - 20 Mei 2026',
      validFrom: '2026-05-14',
      validUntilInclusive: '2026-05-20',
    },
    ocrCallsUsed: 0,
    labeledBy: 'owner',
    labeledAt: '2026-12-06T08:00:00.000Z',
    adjudicationStatus: 'adjudicated',
    regions: [
      {
        kind: 'no_price_region',
        regionNo: 1,
        evidenceBbox: [0.02, 0.01, 0.98, 0.14],
        category: 'masthead',
        literalText: 'Katalog Super Hemat 14 - 20 Mei 2026',
      },
      {
        kind: 'priced_tile',
        tileNo: 1,
        evidenceBbox: [0.05, 0.18, 0.48, 0.55],
        name: 'Bango Kecap Manis Refill PCH 950gr',
        brand: 'Bango',
        size: { raw: '950gr', value: 950, unit: 'g' },
        pack: 'pch',
        form: 'refill',
        variant: null,
        priceRoles: [
          {
            basis: 'shelf',
            amountIdr: 24900,
            literalPriceText: 'Rp 24.900',
            perUnitBasis: null,
          },
          {
            basis: 'member',
            amountIdr: 22900,
            literalPriceText: 'Rp 22.900',
            perUnitBasis: null,
          },
        ],
        memberPrice: {
          amountIdr: 22900,
          literalPriceText: 'Rp 22.900',
          program: 'My Super Indo',
        },
        originalPrice: {
          amountIdr: 32900,
          literalPriceText: 'Rp 32.900',
          referenceBasis: 'printed_original',
        },
        promoConditions: {
          promoLabels: ['Diskon 25%'],
          multiBuy: null,
          paymentOrChannelCondition: null,
          regionalNote: null,
        },
        quantityLimit: {
          maxQty: 4,
          unit: 'pch',
          scope: 'unspecified',
          literalText: 'maks. 4 pch',
        },
        validDates: {
          validFrom: '2026-05-14',
          validUntilInclusive: '2026-05-20',
          literalText: '14 - 20 Mei 2026',
          source: 'campaign_cover',
        },
        expectedDisposition: 'accepted',
        expectedIdentityDisposition: 'attach_existing_approved',
        expectedReasonCode: null,
        notes: null,
      },
      {
        kind: 'priced_tile',
        tileNo: 2,
        evidenceBbox: [0.52, 0.18, 0.95, 0.55],
        name: 'Frisian Flag Susu UHT TPK 946ml',
        brand: 'Frisian Flag',
        size: { raw: '946ml', value: 946, unit: 'ml' },
        pack: 'tpk',
        form: 'cair',
        variant: null,
        priceRoles: [
          {
            basis: 'shelf',
            amountIdr: 15900,
            literalPriceText: 'Rp 15.900',
            perUnitBasis: null,
          },
        ],
        memberPrice: null,
        originalPrice: null,
        promoConditions: {
          promoLabels: ['Beli 3 Lebih Hemat'],
          multiBuy: {
            quantity: 3,
            basis: 'per_unit',
            amountIdr: 15900,
            literalText: 'Beli 3 Lebih Hemat, Harga Satuan 15.900',
          },
          paymentOrChannelCondition: null,
          regionalNote: null,
        },
        quantityLimit: {
          maxQty: 6,
          unit: 'tpk',
          scope: 'per_day',
          literalText: 'maks. 6 tpk/hari',
        },
        validDates: {
          validFrom: '2026-05-14',
          validUntilInclusive: '2026-05-20',
          literalText: '14 - 20 Mei 2026',
          source: 'page_header',
        },
        expectedDisposition: 'accepted',
        expectedIdentityDisposition: 'new_product_requires_approval',
        expectedReasonCode: null,
        notes: null,
      },
    ],
  }

  const page2: GoldPage = {
    schemaVersion: 1,
    labelingGuideVersion: 'v1.0',
    campaignIdRef: 'superindo-synthetic-campaign-a',
    hubSlug: 'katalog-super-hemat',
    pageNo: 2,
    evidenceSha256Hex: PAGE2_HASH,
    imageWidth: 1200,
    imageHeight: 1697,
    pageType: 'product_grid',
    printedPageValidity: null,
    ocrCallsUsed: 0,
    labeledBy: 'owner',
    labeledAt: '2026-12-06T08:15:00.000Z',
    adjudicationStatus: 'adjudicated',
    regions: [
      {
        kind: 'priced_tile',
        tileNo: 1,
        evidenceBbox: [0.05, 0.1, 0.48, 0.45],
        name: 'Merries Baby Diapers Good Skin Pants Bag NB-S 40s, M32+2s, L28s, XL26s',
        brand: 'Merries',
        size: null,
        pack: 'bag',
        form: null,
        variant: null,
        priceRoles: [
          {
            basis: 'shelf',
            amountIdr: 51900,
            literalPriceText: 'Rp 51.900',
            perUnitBasis: null,
          },
        ],
        memberPrice: null,
        originalPrice: null,
        promoConditions: {
          promoLabels: ['Diskon 25%', 'Harga Mulai 51.900'],
          multiBuy: null,
          paymentOrChannelCondition: null,
          regionalNote: null,
        },
        quantityLimit: null,
        validDates: {
          validFrom: '2026-05-14',
          validUntilInclusive: '2026-05-20',
          literalText: '14 - 20 Mei 2026',
          source: 'campaign_cover',
        },
        expectedDisposition: 'quarantined',
        expectedIdentityDisposition: 'multi_variant_quarantine',
        expectedReasonCode: 'harga_mulai_unresolved_variant',
        notes: 'Harga Mulai covers multiple diaper pack sizes with unprinted higher prices.',
      },
      {
        kind: 'deliberate_omission',
        omissionNo: 1,
        evidenceBbox: [0.52, 0.1, 0.95, 0.45],
        literalText: 'Diskon 30% Aneka Produk Perawatan Rumah',
        omissionCode: 'percent_discount_only_no_price',
        rationale: 'Percentage discount banner with zero Rupiah price printed.',
      },
    ],
  }

  const page3: GoldPage = {
    schemaVersion: 1,
    labelingGuideVersion: 'v1.0',
    campaignIdRef: 'superindo-synthetic-campaign-a',
    hubSlug: 'promo-koran',
    pageNo: 3,
    evidenceSha256Hex: PAGE3_HASH,
    imageWidth: 1200,
    imageHeight: 1600,
    pageType: 'promo_koran',
    printedPageValidity: {
      rawText: '14 - 17 Mei 2026',
      validFrom: '2026-05-14',
      validUntilInclusive: '2026-05-17',
    },
    ocrCallsUsed: 0,
    labeledBy: 'owner',
    labeledAt: '2026-12-06T08:30:00.000Z',
    adjudicationStatus: 'adjudicated',
    regions: [
      {
        kind: 'no_price_region',
        regionNo: 1,
        evidenceBbox: [0.02, 0.02, 0.98, 0.12],
        category: 'validity_header',
        literalText: 'Promo Koran 14 - 17 Mei 2026',
      },
      {
        kind: 'priced_tile',
        tileNo: 1,
        evidenceBbox: [0.05, 0.16, 0.48, 0.6],
        name: 'Ikan Bawal Hitam',
        brand: null,
        size: { raw: '100g', value: 100, unit: 'g' },
        pack: '100g',
        form: null,
        variant: null,
        priceRoles: [
          {
            basis: 'shelf',
            amountIdr: 8590,
            literalPriceText: 'Rp 8.590',
            perUnitBasis: '100g',
          },
        ],
        memberPrice: null,
        originalPrice: null,
        promoConditions: {
          promoLabels: ['Diskon 15%'],
          multiBuy: null,
          paymentOrChannelCondition: null,
          regionalNote: null,
        },
        quantityLimit: null,
        validDates: {
          validFrom: '2026-05-14',
          validUntilInclusive: '2026-05-17',
          literalText: '14 - 17 Mei 2026',
          source: 'page_header',
        },
        expectedDisposition: 'accepted',
        expectedIdentityDisposition: 'attach_existing_approved',
        expectedReasonCode: null,
        notes: 'Fresh seafood priced per 100g.',
      },
    ],
  }

  return [page1, page2, page3]
}

function makeSyntheticAdjudications(): AdjudicationEntry[] {
  return [
    {
      id: 'adj-p02-t01-001',
      pageNo: 2,
      tileNo: 1,
      field: 'expectedDisposition',
      pass1Value: 'accepted',
      finalValue: 'quarantined',
      guideRuleRef: 'v1.0#4.8-harga-mulai',
      rationale: 'Harga Mulai covers four diaper pack sizes with unprinted higher tier prices.',
      adjudicatedBy: 'owner',
      adjudicatedAt: '2026-12-06T09:00:00.000Z',
    },
  ]
}

function writeSyntheticCorpus(
  overrides?: Partial<{
    manifest: Record<string, unknown>
    pages: Array<Record<string, unknown>>
    adjudicationsRaw: string
    skipPageNo: number
    extraOrphanFile: boolean
  }>
): string {
  const dir = tempStateDirSync('gold-corpus')
  const labelsDir = path.join(dir, 'labels')
  mkdirSync(labelsDir, { recursive: true })

  const manifest = overrides?.manifest ?? makeSyntheticManifest()
  writeFileSync(path.join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')

  const pages = overrides?.pages ?? makeSyntheticPages()
  for (const page of pages) {
    const pageNo = Number(page.pageNo)
    if (overrides?.skipPageNo === pageNo) continue
    const file = path.join(labelsDir, `page-${String(pageNo).padStart(2, '0')}.gold.json`)
    writeFileSync(file, `${JSON.stringify(page, null, 2)}\n`, 'utf8')
  }

  if (overrides?.extraOrphanFile) {
    writeFileSync(path.join(labelsDir, 'page-99.gold.json'), '{"orphan":true}\n', 'utf8')
  }

  const adjRaw =
    overrides?.adjudicationsRaw ??
    `${makeSyntheticAdjudications()
      .map((entry) => JSON.stringify(entry))
      .join('\n')}\n`
  writeFileSync(path.join(dir, 'adjudications.jsonl'), adjRaw, 'utf8')

  return dir
}

function expectFailureCode(dir: string, expectedCode: string): GoldVerificationError {
  try {
    verifyGoldCorpus(dir)
    throw new Error(`Expected verifyGoldCorpus to fail with ${expectedCode}, but it succeeded`)
  } catch (error) {
    expect(error).toBeInstanceOf(GoldVerificationError)
    const err = error as GoldVerificationError
    const codes = err.issues.map((issue) => issue.code)
    expect(codes).toContain(expectedCode)
    return err
  }
}

describe('gold corpus schema & fail-closed validator', () => {
  it('validates a 2-hub synthetic corpus and writes deterministic JSON + Markdown reports', () => {
    const dir = writeSyntheticCorpus()

    const first = verifyGoldCorpus(dir, { writeReport: true })
    const second = verifyGoldCorpus(dir, { writeReport: true })

    expect(first.report).toEqual(second.report)
    expect(first.markdown).toBe(second.markdown)
    expect(safeParse(coverageReportSchema, first.report).success).toBe(true)

    const diskJson = readFileSync(path.join(dir, 'coverage-report.json'), 'utf8')
    const diskMd = readFileSync(path.join(dir, 'coverage-report.md'), 'utf8')
    expect(diskMd).toBe(first.markdown)
    expect(JSON.parse(diskJson)).toEqual(first.report)

    expect(first.report.attestation).toEqual({
      ocrCallsUsed: 0,
      paidSpendUsd: 0,
      gateC2Signed: false,
      zeroAiAssistanceAttested: true,
    })
    expect(first.report.totals).toEqual({
      hubs: 2,
      pages: 3,
      adjudicatedPages: 3,
      pendingPages: 0,
      regions: 7,
      pricedTiles: 4,
      noPriceRegions: 2,
      deliberateOmissions: 1,
      adjudications: 1,
    })
    expect(first.report.hubs).toEqual([
      {
        hubSlug: 'katalog-super-hemat',
        sourceCampaignRef: 'superindo:jabodetabek-palembang:katalog-super-hemat:campaign-a',
        pages: 2,
        adjudicatedPages: 2,
        pricedTiles: 3,
        noPriceRegions: 1,
        deliberateOmissions: 1,
      },
      {
        hubSlug: 'promo-koran',
        sourceCampaignRef: 'superindo:jabodetabek-palembang:promo-koran:campaign-a',
        pages: 1,
        adjudicatedPages: 1,
        pricedTiles: 1,
        noPriceRegions: 1,
        deliberateOmissions: 0,
      },
    ])
    expect(first.report.expectedDispositionCounts).toEqual({
      accepted: 3,
      rejected: 0,
      blocker: 0,
      quarantined: 1,
    })
    expect(first.report.specialConditionCounts).toEqual({
      memberPrice: 1,
      originalPrice: 1,
      multiBuy: 1,
      quantityLimit: 2,
      per100g: 1,
    })
    expect(first.markdown).toContain('`ocrCallsUsed` | `0`')
    expect(first.markdown).toContain('`katalog-super-hemat`')
    expect(first.markdown).toContain('`promo-koran`')
  })

  it('fails closed when a manifest page gold file is missing', () => {
    const dir = writeSyntheticCorpus({ skipPageNo: 2 })
    expectFailureCode(dir, 'MISSING_GOLD_FILE')
  })

  it('fails closed on SHA-256 mismatch vs manifest.json', () => {
    const pages = makeSyntheticPages()
    pages[1]!.evidenceSha256Hex = sha256Of('tampered-image-bytes')
    const dir = writeSyntheticCorpus({ pages: pages as unknown as Array<Record<string, unknown>> })
    expectFailureCode(dir, 'SHA256_MISMATCH')
  })

  it('fails closed when an accepted priced_tile is missing bounded validDates', () => {
    const pages = makeSyntheticPages()
    const tile = pages[0]!.regions[1]!
    if (tile.kind !== 'priced_tile') throw new Error('expected priced_tile')
    tile.validDates = null

    expect(safeParse(goldPageSchema, pages[0]).success).toBe(false)
    const dir = writeSyntheticCorpus({ pages: pages as unknown as Array<Record<string, unknown>> })
    expectFailureCode(dir, 'PAGE_SCHEMA_INVALID')
  })

  it('fails closed when an accepted priced_tile has empty priceRoles', () => {
    const pages = makeSyntheticPages()
    const tile = pages[0]!.regions[1]!
    if (tile.kind !== 'priced_tile') throw new Error('expected priced_tile')
    tile.priceRoles = []

    expect(safeParse(goldPageSchema, pages[0]).success).toBe(false)
    const dir = writeSyntheticCorpus({ pages: pages as unknown as Array<Record<string, unknown>> })
    expectFailureCode(dir, 'PAGE_SCHEMA_INVALID')
  })

  it('fails closed when a non-accepted priced_tile omits expectedReasonCode', () => {
    const pages = makeSyntheticPages()
    const tile = pages[1]!.regions[0]!
    if (tile.kind !== 'priced_tile') throw new Error('expected priced_tile')
    tile.expectedReasonCode = null

    expect(safeParse(goldPageSchema, pages[1]).success).toBe(false)
    const dir = writeSyntheticCorpus({ pages: pages as unknown as Array<Record<string, unknown>> })
    expectFailureCode(dir, 'PAGE_SCHEMA_INVALID')
  })

  it('fails closed on inverted or out-of-range evidenceBbox', () => {
    const invertedPages = makeSyntheticPages()
    invertedPages[0]!.regions[1]!.evidenceBbox = [0.6, 0.2, 0.4, 0.5]
    expect(safeParse(goldPageSchema, invertedPages[0]).success).toBe(false)
    const dirInverted = writeSyntheticCorpus({
      pages: invertedPages as unknown as Array<Record<string, unknown>>,
    })
    expectFailureCode(dirInverted, 'PAGE_SCHEMA_INVALID')

    const outOfRangePages = makeSyntheticPages()
    outOfRangePages[0]!.regions[1]!.evidenceBbox = [0.1, 0.2, 1.05, 0.5]
    expect(safeParse(goldPageSchema, outOfRangePages[0]).success).toBe(false)
    const dirRange = writeSyntheticCorpus({
      pages: outOfRangePages as unknown as Array<Record<string, unknown>>,
    })
    expectFailureCode(dirRange, 'PAGE_SCHEMA_INVALID')
  })

  it('fails closed when any page has adjudicationStatus !== adjudicated', () => {
    const pages = makeSyntheticPages()
    pages[2]!.adjudicationStatus = 'pending'
    const dir = writeSyntheticCorpus({ pages: pages as unknown as Array<Record<string, unknown>> })
    expectFailureCode(dir, 'UNADJUDICATED_PAGE')
  })

  it('fails closed when ocrCallsUsed !== 0 on manifest or page', () => {
    const badManifest = makeSyntheticManifest() as unknown as Record<string, unknown>
    badManifest.ocrCallsUsed = 1
    expect(safeParse(goldManifestSchema, badManifest).success).toBe(false)
    const dirManifest = writeSyntheticCorpus({ manifest: badManifest })
    expectFailureCode(dirManifest, 'NON_ZERO_OCR_CALLS')

    const pages = makeSyntheticPages() as unknown as Array<Record<string, unknown>>
    pages[0]!.ocrCallsUsed = 2
    const dirPage = writeSyntheticCorpus({ pages })
    expectFailureCode(dirPage, 'NON_ZERO_OCR_CALLS')
  })

  it('fails closed on non-contiguous tileNo', () => {
    const pages = makeSyntheticPages()
    const secondTile = pages[0]!.regions[2]!
    if (secondTile.kind !== 'priced_tile') throw new Error('expected priced_tile')
    secondTile.tileNo = 3
    const dir = writeSyntheticCorpus({ pages: pages as unknown as Array<Record<string, unknown>> })
    expectFailureCode(dir, 'NON_CONTIGUOUS_TILE_NO')
  })

  it('fails closed on memberPrice / priceRoles inconsistency', () => {
    const pages = makeSyntheticPages()
    const tile = pages[0]!.regions[1]!
    if (tile.kind !== 'priced_tile') throw new Error('expected priced_tile')
    tile.memberPrice = {
      amountIdr: 19900,
      literalPriceText: 'Rp 19.900',
      program: 'My Super Indo',
    }
    const dir = writeSyntheticCorpus({ pages: pages as unknown as Array<Record<string, unknown>> })
    expectFailureCode(dir, 'MEMBER_PRICE_ROLE_MISMATCH')
  })

  it('fails closed on orphan gold file in labels/ or invalid adjudication log', () => {
    const orphanDir = writeSyntheticCorpus({ extraOrphanFile: true })
    expectFailureCode(orphanDir, 'ORPHAN_GOLD_FILE')

    const badAdjEntry = {
      ...makeSyntheticAdjudications()[0]!,
      pageNo: 99,
    }
    expect(safeParse(adjudicationEntrySchema, badAdjEntry).success).toBe(true)
    const badAdjDir = writeSyntheticCorpus({
      adjudicationsRaw: `${JSON.stringify(badAdjEntry)}\n`,
    })
    expectFailureCode(badAdjDir, 'UNKNOWN_ADJUDICATION_PAGE')
  })

  it('runs CLI helper and scripts/gold-verify.sh cleanly', () => {
    const dir = writeSyntheticCorpus()
    const stdout: string[] = []
    const stderr: string[] = []

    const code = runGoldVerifyCli([dir, '--write-report'], {
      stdout: (chunk) => stdout.push(chunk),
      stderr: (chunk) => stderr.push(chunk),
    })

    expect(code).toBe(0)
    expect(stderr.join('')).toBe('')
    expect(stdout.join('')).toContain('ocrCallsUsed=0')

    const scriptResult = spawnSync(
      path.join(REPO_ROOT, 'scripts/gold-verify.sh'),
      [dir, '--json'],
      { encoding: 'utf8' }
    )
    expect(scriptResult.status).toBe(0)
    const parsed = JSON.parse(scriptResult.stdout) as {
      ok: boolean
      report: { totals: { pages: number } }
    }
    expect(parsed.ok).toBe(true)
    expect(parsed.report.totals.pages).toBe(3)
  })

  it('fails closed when ocrCallsUsed is omitted on a page (A1)', () => {
    const pages = makeSyntheticPages() as unknown as Array<Record<string, unknown>>
    delete pages[0]!.ocrCallsUsed
    expect(safeParse(goldPageSchema, pages[0]).success).toBe(false)
    const dir = writeSyntheticCorpus({ pages })
    expectFailureCode(dir, 'PAGE_SCHEMA_INVALID')
  })

  it('fails closed when a page has empty regions: [] (A2)', () => {
    const pages = makeSyntheticPages() as unknown as Array<Record<string, unknown>>
    pages[1]!.regions = []
    expect(safeParse(goldPageSchema, pages[1]).success).toBe(false)
    const dir = writeSyntheticCorpus({ pages })
    expectFailureCode(dir, 'PAGE_SCHEMA_INVALID')
  })

  it('fails closed on non-null expectedReasonCode for accepted tile or non-snake_case reason code (A3)', () => {
    const acceptedWithReason = makeSyntheticPages()
    const acceptedTile = acceptedWithReason[0]!.regions[1]!
    if (acceptedTile.kind !== 'priced_tile') throw new Error('expected priced_tile')
    acceptedTile.expectedReasonCode = 'stale_reason'
    expect(safeParse(goldPageSchema, acceptedWithReason[0]).success).toBe(false)
    const dirAcceptedReason = writeSyntheticCorpus({
      pages: acceptedWithReason as unknown as Array<Record<string, unknown>>,
    })
    expectFailureCode(dirAcceptedReason, 'PAGE_SCHEMA_INVALID')

    const nonSnakePages = makeSyntheticPages()
    const quarantinedTile = nonSnakePages[1]!.regions[0]!
    if (quarantinedTile.kind !== 'priced_tile') throw new Error('expected priced_tile')
    quarantinedTile.expectedReasonCode = 'HargaMulai-Unresolved'
    expect(safeParse(goldPageSchema, nonSnakePages[1]).success).toBe(false)
    const dirNonSnake = writeSyntheticCorpus({
      pages: nonSnakePages as unknown as Array<Record<string, unknown>>,
    })
    expectFailureCode(dirNonSnake, 'PAGE_SCHEMA_INVALID')
  })

  it('supports v1.1 ai_draft_human_verified provenance with optional/nullable evidenceBbox and verifiedTileCount', () => {
    const manifest = {
      ...makeSyntheticManifest(),
      labelingGuideVersion: 'v1.1',
      provenance: 'ai_draft_human_verified',
      draftModel: 'gemini-4-hydrogen',
      draftThinkingLevel: 'high',
      ocrCallsUsed: 3,
      paidSpendUsd: 0.045,
    }
    const pages = makeSyntheticPages().map((page) => {
      const pricedCount = page.regions.filter((r) => r.kind === 'priced_tile').length
      return {
        ...page,
        labelingGuideVersion: 'v1.1',
        provenance: 'ai_draft_human_verified',
        draftModel: 'gemini-4-hydrogen',
        draftThinkingLevel: 'high',
        verifiedTileCount: pricedCount,
        ocrCallsUsed: 1,
        regions: page.regions.map((region) => ({
          ...region,
          evidenceBbox: region.kind === 'no_price_region' ? undefined : null,
        })),
      }
    })

    const dir = writeSyntheticCorpus({
      manifest: manifest as unknown as Record<string, unknown>,
      pages: pages as unknown as Array<Record<string, unknown>>,
    })

    const result = verifyGoldCorpus(dir, { writeReport: true })
    expect(result.report.provenance).toBe('ai_draft_human_verified')
    expect(result.report.labelingGuideVersion).toBe('v1.1')
    expect(result.report.attestation).toEqual({
      ocrCallsUsed: 3,
      paidSpendUsd: 0.045,
      gateC2Signed: false,
      zeroAiAssistanceAttested: false,
    })
    expect(result.markdown).toContain('`provenance` | `ai_draft_human_verified`')
  })

  it('fails closed when adjudicated ai_draft_human_verified page omits or mismatches verifiedTileCount', () => {
    const baseManifest = {
      ...makeSyntheticManifest(),
      labelingGuideVersion: 'v1.1',
      provenance: 'ai_draft_human_verified',
      draftModel: 'gemini-4-hydrogen',
      draftThinkingLevel: 'high',
      ocrCallsUsed: 3,
      paidSpendUsd: 0.03,
    }
    const basePages = makeSyntheticPages().map((page) => ({
      ...page,
      labelingGuideVersion: 'v1.1',
      provenance: 'ai_draft_human_verified',
      draftModel: 'gemini-4-hydrogen',
      draftThinkingLevel: 'high',
      verifiedTileCount: page.regions.filter((r) => r.kind === 'priced_tile').length,
      ocrCallsUsed: 1,
    }))

    const missingCountPages = structuredClone(basePages) as Array<Record<string, unknown>>
    missingCountPages[0]!.verifiedTileCount = null
    expect(safeParse(goldPageSchema, missingCountPages[0]).success).toBe(false)
    const dirMissing = writeSyntheticCorpus({
      manifest: baseManifest as unknown as Record<string, unknown>,
      pages: missingCountPages,
    })
    expectFailureCode(dirMissing, 'PAGE_SCHEMA_INVALID')

    const mismatchPages = structuredClone(basePages) as Array<Record<string, unknown>>
    mismatchPages[0]!.verifiedTileCount = 99
    expect(safeParse(goldPageSchema, mismatchPages[0]).success).toBe(false)
    const dirMismatch = writeSyntheticCorpus({
      manifest: baseManifest as unknown as Record<string, unknown>,
      pages: mismatchPages,
    })
    expectFailureCode(dirMismatch, 'PAGE_SCHEMA_INVALID')
  })

  it('prevents ai_draft_human_verified pages from sneaking into a manual_zero_ai corpus', () => {
    const pages = makeSyntheticPages().map((page, index) =>
      index === 0
        ? {
            ...page,
            provenance: 'ai_draft_human_verified',
            draftModel: 'gemini-4-hydrogen',
            draftThinkingLevel: 'high',
            verifiedTileCount: page.regions.filter((r) => r.kind === 'priced_tile').length,
            ocrCallsUsed: 1,
          }
        : page
    )
    const dir = writeSyntheticCorpus({
      pages: pages as unknown as Array<Record<string, unknown>>,
    })
    expectFailureCode(dir, 'PROVENANCE_MISMATCH')
  })

  it('supports pinned subset manifests (sourceManifestSha256Hex) with non-contiguous page numbers', () => {
    const baseManifest = makeSyntheticManifest()
    const subsetManifest: GoldManifest = {
      ...baseManifest,
      sourceManifestSha256Hex: sha256Of('pinned-full-discovery-manifest'),
      totalDiscoveredPages: 5,
      hubs: [
        {
          ...baseManifest.hubs[0]!,
          pages: [baseManifest.hubs[0]!.pages[1]!],
        },
        {
          ...baseManifest.hubs[1]!,
          pages: [
            {
              ...baseManifest.hubs[1]!.pages[0]!,
              pageNo: 5,
              goldFile: 'labels/page-05.gold.json',
            },
          ],
        },
      ],
    }

    const allPages = makeSyntheticPages()
    const subsetPages = [
      allPages[1]!,
      {
        ...allPages[2]!,
        pageNo: 5,
      },
    ]

    const dir = writeSyntheticCorpus({
      manifest: subsetManifest as unknown as Record<string, unknown>,
      pages: subsetPages as unknown as Array<Record<string, unknown>>,
    })

    const result = verifyGoldCorpus(dir, { writeReport: true })
    expect(result.report.totals.pages).toBe(2)
    expect(result.report.pageSummaries.map((p) => p.pageNo)).toEqual([2, 5])
  })

  it('fails closed when a pinned subset manifest has pageNo exceeding totalDiscoveredPages', () => {
    const baseManifest = makeSyntheticManifest()
    const badSubsetManifest: GoldManifest = {
      ...baseManifest,
      sourceManifestSha256Hex: sha256Of('pinned-full-discovery-manifest'),
      totalDiscoveredPages: 3,
      hubs: [
        baseManifest.hubs[0]!,
        {
          ...baseManifest.hubs[1]!,
          pages: [
            {
              ...baseManifest.hubs[1]!.pages[0]!,
              pageNo: 4,
              goldFile: 'labels/page-04.gold.json',
            },
          ],
        },
      ],
    }

    const allPages = makeSyntheticPages()
    const pages = [
      allPages[0]!,
      allPages[1]!,
      {
        ...allPages[2]!,
        pageNo: 4,
      },
    ]

    const dir = writeSyntheticCorpus({
      manifest: badSubsetManifest as unknown as Record<string, unknown>,
      pages: pages as unknown as Array<Record<string, unknown>>,
    })
    expectFailureCode(dir, 'SUBSET_PAGE_NO_OUT_OF_RANGE')
  })

  it('keeps fail-closed totalDiscoveredPages and contiguous pageNo checks when sourceManifestSha256Hex is omitted', () => {
    const baseManifest = makeSyntheticManifest()
    const mismatchTotalManifest: GoldManifest = {
      ...baseManifest,
      totalDiscoveredPages: 5,
    }
    const dirMismatch = writeSyntheticCorpus({
      manifest: mismatchTotalManifest as unknown as Record<string, unknown>,
    })
    expectFailureCode(dirMismatch, 'TOTAL_PAGES_MISMATCH')

    const nonContiguousManifest: GoldManifest = {
      ...baseManifest,
      totalDiscoveredPages: 2,
      hubs: [
        {
          ...baseManifest.hubs[0]!,
          pages: [baseManifest.hubs[0]!.pages[1]!],
        },
        baseManifest.hubs[1]!,
      ],
    }
    const allPages = makeSyntheticPages()
    const dirNonContiguous = writeSyntheticCorpus({
      manifest: nonContiguousManifest as unknown as Record<string, unknown>,
      pages: [allPages[1]!, allPages[2]!] as unknown as Array<Record<string, unknown>>,
    })
    expectFailureCode(dirNonContiguous, 'NON_CONTIGUOUS_MANIFEST_PAGE_NO')
  })
})
