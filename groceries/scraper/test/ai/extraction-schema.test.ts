import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import * as v from 'valibot'
import { describe, expect, it } from 'vite-plus/test'

import { goldPageSchema } from '../../gold/schema.js'
import { verifyGoldCorpus } from '../../gold/verify.js'
import {
  buildSuperindoExtractionPrompt,
  extractionToDraftGoldPage,
  SUPERINDO_EXTRACTION_JSON_SCHEMA,
  SUPERINDO_EXTRACTION_PROMPT_VERSION,
  superindoExtractionSchema,
} from '../../src/ai/extraction-schema.js'
import type { ExtractedPagePayload } from '../../src/ai/ports.js'
import { tempStateDirSync } from '../support/temp-dir.js'

const SAMPLE_SHA256 = createHash('sha256').update('sample-page-02').digest('hex')

function makeSampleExtractionPayload(): ExtractedPagePayload {
  return {
    printedPageValidity: {
      rawText: 'Periode 7 - 13 Des 2026',
      validFrom: '2026-12-07',
      validUntilInclusive: '2026-12-13',
    },
    pageType: 'product_grid',
    regions: {
      pricedTiles: [
        {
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
          validDates: null,
          expectedDisposition: 'accepted',
          expectedReasonCode: null,
          notes: null,
        },
        {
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
            promoLabels: ['Harga Spesial'],
            multiBuy: null,
            paymentOrChannelCondition: null,
            regionalNote: null,
          },
          quantityLimit: null,
          validDates: {
            validFrom: '2026-12-08',
            validUntilInclusive: '2026-12-10',
            literalText: 'Khusus 8-10 Des 2026',
            source: 'tile',
          },
          expectedDisposition: 'accepted',
          expectedReasonCode: null,
          notes: null,
        },
        {
          name: 'Merries Baby Diapers Good Skin Pants NB-S 40s, M32+2s, L28s, XL26s',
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
            promoLabels: ['Harga Mulai 51.900'],
            multiBuy: null,
            paymentOrChannelCondition: null,
            regionalNote: null,
          },
          quantityLimit: null,
          validDates: null,
          expectedDisposition: 'quarantined',
          expectedReasonCode: 'harga_mulai_unresolved_variant',
          notes: 'Harga Mulai covers multiple pack sizes.',
        },
      ],
      noPriceRegions: [
        {
          category: 'validity_header',
          literalText: 'Katalog Super Hemat Periode 7 - 13 Des 2026',
        },
      ],
      deliberateOmissions: [
        {
          literalText: 'Diskon 30% Semua Produk Garnier',
          omissionCode: 'percent_discount_only_no_price',
          rationale: 'Percentage discount only with no Rupiah price printed.',
        },
      ],
    },
  }
}

describe('superindo extraction schema, prompt builder, and GoldPage mapper', () => {
  it('omits evidenceBbox / cropping fields from SUPERINDO_EXTRACTION_JSON_SCHEMA', () => {
    const serialized = JSON.stringify(SUPERINDO_EXTRACTION_JSON_SCHEMA)
    expect(serialized).not.toContain('evidenceBbox')
    expect(serialized).not.toContain('bbox')
  })

  it('builds a versioned prompt aligned with labeling-guide-v1 rules', () => {
    const prompt = buildSuperindoExtractionPrompt({
      hubSlug: 'katalog-super-hemat',
      pageNo: 2,
      sourceCampaignRef: 'superindo:jabodetabek-palembang:katalog-super-hemat:edisi-49-2026',
      coverValidity: {
        rawText: '7 - 13 Des 2026',
        validFrom: '2026-12-07',
        validUntilInclusive: '2026-12-13',
      },
    })

    expect(prompt).toContain(SUPERINDO_EXTRACTION_PROMPT_VERSION)
    expect(prompt).toContain('superindo-extract-v2-1')
    expect(prompt).toContain('/100g')
    expect(prompt).toContain('My Super Indo')
    expect(prompt).toContain('originalPrice')
    expect(prompt).toContain('Harga Mulai')
    expect(prompt).toContain('Do NOT output bounding boxes')
    expect(prompt).toContain('Page No: 2')
  })

  it('validates a structured Superindo payload and rejects invalid variants fail-closed', () => {
    const payload = makeSampleExtractionPayload()
    expect(v.safeParse(superindoExtractionSchema, payload).success).toBe(true)

    const emptyPage = {
      printedPageValidity: null,
      pageType: 'banner_only',
      regions: { pricedTiles: [], noPriceRegions: [], deliberateOmissions: [] },
    }
    expect(v.safeParse(superindoExtractionSchema, emptyPage).success).toBe(false)

    const badAccepted = structuredClone(payload)
    badAccepted.regions.pricedTiles[0]!.priceRoles = []
    expect(v.safeParse(superindoExtractionSchema, badAccepted).success).toBe(false)

    const badQuarantined = structuredClone(payload)
    badQuarantined.regions.pricedTiles[2]!.expectedReasonCode = null
    expect(v.safeParse(superindoExtractionSchema, badQuarantined).success).toBe(false)
  })

  it('transforms extraction output into a valid v1.1 pending GoldPage and resolves validDates', () => {
    const payload = makeSampleExtractionPayload()
    const draft = extractionToDraftGoldPage(payload, {
      campaignIdRef: 'superindo-campaign-a-gold-subset-6',
      hubSlug: 'katalog-super-hemat',
      pageNo: 2,
      evidenceSha256Hex: SAMPLE_SHA256,
      imageWidth: 800,
      imageHeight: 1131,
      labeledAt: '2026-12-10T01:00:00.000Z',
    })

    expect(v.safeParse(goldPageSchema, draft).success).toBe(true)
    expect(draft.provenance).toBe('ai_draft_human_verified')
    expect(draft.labelingGuideVersion).toBe('v1.1')
    expect(draft.draftModel).toBe('gemini-4-hydrogen')
    expect(draft.draftThinkingLevel).toBe('high')
    expect(draft.adjudicationStatus).toBe('pending')
    expect(draft.ocrCallsUsed).toBe(1)
    expect(draft.verifiedTileCount).toBeNull()

    const tile1 = draft.regions[0]!
    expect(tile1.kind).toBe('priced_tile')
    if (tile1.kind !== 'priced_tile') throw new Error('expected priced_tile')
    expect(tile1.tileNo).toBe(1)
    expect(tile1.evidenceBbox).toBeNull()
    expect(tile1.validDates).toEqual({
      validFrom: '2026-12-07',
      validUntilInclusive: '2026-12-13',
      literalText: 'Periode 7 - 13 Des 2026',
      source: 'page_header',
    })

    const tile2 = draft.regions[1]!
    if (tile2.kind !== 'priced_tile') throw new Error('expected priced_tile')
    expect(tile2.validDates?.source).toBe('tile')

    const tile3 = draft.regions[2]!
    if (tile3.kind !== 'priced_tile') throw new Error('expected priced_tile')
    expect(tile3.expectedIdentityDisposition).toBe('multi_variant_quarantine')
  })

  it('quarantines an accepted tile with missing_validity when neither tile, header, nor cover provides dates', () => {
    const payload = makeSampleExtractionPayload()
    payload.printedPageValidity = null
    payload.regions.pricedTiles = [payload.regions.pricedTiles[0]!]

    const draft = extractionToDraftGoldPage(payload, {
      campaignIdRef: 'superindo-campaign-a-gold-subset-6',
      hubSlug: 'katalog-super-hemat',
      pageNo: 2,
      evidenceSha256Hex: SAMPLE_SHA256,
      imageWidth: 800,
      imageHeight: 1131,
      labeledAt: '2026-12-10T01:00:00.000Z',
    })

    expect(v.safeParse(goldPageSchema, draft).success).toBe(true)
    const tile = draft.regions[0]!
    if (tile.kind !== 'priced_tile') throw new Error('expected priced_tile')
    expect(tile.expectedDisposition).toBe('quarantined')
    expect(tile.expectedReasonCode).toBe('missing_validity')
  })

  it('passes verifyGoldCorpus after human verification stamps adjudicationStatus and verifiedTileCount', () => {
    const payload = makeSampleExtractionPayload()
    const draft = extractionToDraftGoldPage(payload, {
      campaignIdRef: 'superindo-campaign-a-gold-subset-6',
      hubSlug: 'katalog-super-hemat',
      pageNo: 1,
      evidenceSha256Hex: SAMPLE_SHA256,
      imageWidth: 800,
      imageHeight: 1131,
      labeledAt: '2026-12-10T01:00:00.000Z',
    })

    const verifiedPage = {
      ...draft,
      adjudicationStatus: 'adjudicated' as const,
      verifiedTileCount: 3,
      labeledBy: 'owner',
    }

    const dir = tempStateDirSync('ai-draft-gold')
    mkdirSync(path.join(dir, 'labels'), { recursive: true })
    writeFileSync(
      path.join(dir, 'manifest.json'),
      JSON.stringify({
        schemaVersion: 1,
        storeCode: 'superindo-jabodetabek-palembang',
        retailerSlug: 'superindo',
        regionCode: 'jabodetabek-palembang',
        campaignIdRef: 'superindo-campaign-a-gold-subset-6',
        capturedAtUtc: '2026-12-08T11:45:31.303Z',
        capturedDateWib: '2026-12-08',
        labelingGuideVersion: 'v1.1',
        provenance: 'ai_draft_human_verified',
        draftModel: 'gemini-4-hydrogen',
        draftThinkingLevel: 'high',
        ocrCallsUsed: 1,
        paidSpendUsd: 0.015,
        totalDiscoveredPages: 1,
        hubs: [
          {
            hubSlug: 'katalog-super-hemat',
            sourceCampaignRef: 'superindo:jabodetabek-palembang:katalog-super-hemat:edisi-49-2026',
            title: 'Katalog Super Hemat',
            pages: [
              {
                pageNo: 1,
                sha256Hex: SAMPLE_SHA256,
                sizeBytes: 265380,
                mimeType: 'image/jpeg',
                width: 800,
                height: 1131,
              },
            ],
          },
        ],
      }),
      'utf8'
    )
    writeFileSync(path.join(dir, 'labels/page-01.gold.json'), JSON.stringify(verifiedPage), 'utf8')
    writeFileSync(path.join(dir, 'adjudications.jsonl'), '', 'utf8')

    const result = verifyGoldCorpus(dir)
    expect(result.report.provenance).toBe('ai_draft_human_verified')
    expect(result.report.totals.pricedTiles).toBe(3)
    expect(result.report.attestation.ocrCallsUsed).toBe(1)
  })
})
