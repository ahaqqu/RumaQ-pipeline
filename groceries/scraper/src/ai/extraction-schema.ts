import * as v from 'valibot'

import {
  expectedDispositionSchema,
  goldPageSchema,
  labelingGuideVersionSchema,
  memberPriceSchema,
  noPriceRegionCategorySchema,
  nonEmptyStringSchema,
  nonNegativeIntSchema,
  omissionCodeSchema,
  originalPriceSchema,
  pageTypeSchema,
  priceRoleSchema,
  printedPageValiditySchema,
  productSizeSchema,
  promoConditionsSchema,
  quantityLimitSchema,
  reasonCodeSchema,
  sha256HexSchema,
  validDatesSchema,
  type DraftThinkingLevel,
  type EvidenceBbox,
  type ExpectedIdentityDisposition,
  type GoldPage,
  type GoldRegion,
  type ValidDates,
} from '../../gold/schema.js'
import type { ExtractedPagePayload, ExtractedPricedTile } from './ports.js'

export const SUPERINDO_EXTRACTION_PROMPT_VERSION = 'superindo-extract-v2-2'

const box2dCoordinateSchema = v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(1000))

export const box2dSchema = v.tuple([
  box2dCoordinateSchema,
  box2dCoordinateSchema,
  box2dCoordinateSchema,
  box2dCoordinateSchema,
])

/**
 * Converts Gemini native `box_2d` (`[ymin, xmin, ymax, xmax]` in `0..1000`) to canonical
 * `evidenceBbox` (`[x1, y1, x2, y2]` in `0..1`).
 * Returns `null` for null/missing, out-of-range, non-finite, or inverted/degenerate inputs.
 */
export function box2dToEvidenceBbox(
  box2d: readonly number[] | null | undefined
): EvidenceBbox | null {
  if (!Array.isArray(box2d) || box2d.length !== 4) return null
  const [ymin, xmin, ymax, xmax] = box2d
  if (
    typeof ymin !== 'number' ||
    typeof xmin !== 'number' ||
    typeof ymax !== 'number' ||
    typeof xmax !== 'number'
  ) {
    return null
  }
  if (
    !Number.isFinite(ymin) ||
    !Number.isFinite(xmin) ||
    !Number.isFinite(ymax) ||
    !Number.isFinite(xmax)
  ) {
    return null
  }
  if (
    ymin < 0 ||
    ymin > 1000 ||
    xmin < 0 ||
    xmin > 1000 ||
    ymax < 0 ||
    ymax > 1000 ||
    xmax < 0 ||
    xmax > 1000
  ) {
    return null
  }
  const x1 = xmin / 1000
  const y1 = ymin / 1000
  const x2 = xmax / 1000
  const y2 = ymax / 1000
  if (x2 <= x1 || y2 <= y1) return null
  return [x1, y1, x2, y2]
}

export const extractedPricedTileSchema = v.pipe(
  v.strictObject({
    name: nonEmptyStringSchema,
    brand: v.nullable(nonEmptyStringSchema),
    size: v.nullable(productSizeSchema),
    pack: v.nullable(nonEmptyStringSchema),
    form: v.nullable(nonEmptyStringSchema),
    variant: v.nullable(nonEmptyStringSchema),
    priceRoles: v.array(priceRoleSchema),
    memberPrice: v.nullable(memberPriceSchema),
    originalPrice: v.nullable(originalPriceSchema),
    promoConditions: promoConditionsSchema,
    quantityLimit: v.nullable(quantityLimitSchema),
    validDates: v.nullable(validDatesSchema),
    expectedDisposition: expectedDispositionSchema,
    expectedReasonCode: v.nullable(reasonCodeSchema),
    notes: v.nullable(v.string()),
    box_2d: v.optional(v.nullable(box2dSchema)),
  }),
  v.check(
    (tile) => tile.expectedDisposition !== 'accepted' || tile.priceRoles.length > 0,
    'accepted priced tile must have non-empty priceRoles'
  ),
  v.check(
    (tile) => tile.expectedDisposition === 'accepted' || tile.expectedReasonCode !== null,
    'non-accepted priced tile must have a non-null expectedReasonCode'
  ),
  v.check(
    (tile) => tile.expectedDisposition !== 'accepted' || tile.expectedReasonCode === null,
    'accepted priced tile must have expectedReasonCode: null'
  ),
  v.check((tile) => {
    const memberRoles = tile.priceRoles.filter((role) => role.basis === 'member')
    if (tile.memberPrice === null) return memberRoles.length === 0
    return memberRoles.some((role) => role.amountIdr === tile.memberPrice?.amountIdr)
  }, 'memberPrice and basis:"member" priceRoles must stay consistent')
)

export const extractedNoPriceRegionSchema = v.strictObject({
  category: noPriceRegionCategorySchema,
  literalText: nonEmptyStringSchema,
})

export const extractedDeliberateOmissionSchema = v.strictObject({
  literalText: nonEmptyStringSchema,
  omissionCode: omissionCodeSchema,
  rationale: nonEmptyStringSchema,
})

export const superindoExtractionSchema = v.strictObject({
  printedPageValidity: v.nullable(printedPageValiditySchema),
  pageType: pageTypeSchema,
  regions: v.pipe(
    v.strictObject({
      pricedTiles: v.array(extractedPricedTileSchema),
      noPriceRegions: v.array(extractedNoPriceRegionSchema),
      deliberateOmissions: v.array(extractedDeliberateOmissionSchema),
    }),
    v.check(
      (regions) =>
        regions.pricedTiles.length +
          regions.noPriceRegions.length +
          regions.deliberateOmissions.length >=
        1,
      'Extracted page must account for at least one region'
    )
  ),
})

// Compile-time guard: schema output must stay assignable to ExtractedPagePayload.
type AssertAssignable<_T extends ExtractedPagePayload> = true
const _schemaMatchesPort: AssertAssignable<v.InferOutput<typeof superindoExtractionSchema>> = true
void _schemaMatchesPort

function nullableSchema(schema: Record<string, unknown>): Record<string, unknown> {
  return { anyOf: [schema, { type: 'null' }] }
}

const VALID_DATES_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['validFrom', 'validUntilInclusive', 'literalText', 'source'],
  properties: {
    validFrom: { type: 'string', description: 'ISO YYYY-MM-DD start date' },
    validUntilInclusive: { type: 'string', description: 'ISO YYYY-MM-DD inclusive end date' },
    literalText: { type: 'string' },
    source: { type: 'string', enum: ['tile', 'page_header', 'campaign_cover'] },
  },
}

/** JSON Schema passed to Gemini Interactions `response_format` for structured output. */
export const SUPERINDO_EXTRACTION_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['printedPageValidity', 'pageType', 'regions'],
  properties: {
    printedPageValidity: nullableSchema({
      type: 'object',
      additionalProperties: false,
      required: ['rawText', 'validFrom', 'validUntilInclusive'],
      properties: {
        rawText: { type: 'string' },
        validFrom: { type: 'string', description: 'ISO YYYY-MM-DD start date' },
        validUntilInclusive: { type: 'string', description: 'ISO YYYY-MM-DD inclusive end date' },
      },
    }),
    pageType: {
      type: 'string',
      enum: ['cover', 'product_grid', 'flyer', 'promo_koran', 'banner_only'],
    },
    regions: {
      type: 'object',
      additionalProperties: false,
      required: ['pricedTiles', 'noPriceRegions', 'deliberateOmissions'],
      properties: {
        pricedTiles: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: [
              'name',
              'brand',
              'size',
              'pack',
              'form',
              'variant',
              'priceRoles',
              'memberPrice',
              'originalPrice',
              'promoConditions',
              'quantityLimit',
              'validDates',
              'expectedDisposition',
              'expectedReasonCode',
              'notes',
            ],
            properties: {
              name: { type: 'string' },
              brand: { type: ['string', 'null'] },
              size: nullableSchema({
                type: 'object',
                additionalProperties: false,
                required: ['raw', 'value', 'unit'],
                properties: {
                  raw: { type: 'string' },
                  value: { type: ['number', 'null'] },
                  unit: { type: ['string', 'null'] },
                },
              }),
              pack: { type: ['string', 'null'] },
              form: { type: ['string', 'null'] },
              variant: { type: ['string', 'null'] },
              priceRoles: {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['basis', 'amountIdr', 'literalPriceText', 'perUnitBasis'],
                  properties: {
                    basis: { type: 'string', enum: ['shelf', 'member'] },
                    amountIdr: { type: 'integer' },
                    literalPriceText: { type: 'string' },
                    perUnitBasis: { type: ['string', 'null'] },
                  },
                },
              },
              memberPrice: nullableSchema({
                type: 'object',
                additionalProperties: false,
                required: ['amountIdr', 'literalPriceText', 'program'],
                properties: {
                  amountIdr: { type: 'integer' },
                  literalPriceText: { type: 'string' },
                  program: { type: 'string' },
                },
              }),
              originalPrice: nullableSchema({
                type: 'object',
                additionalProperties: false,
                required: ['amountIdr', 'literalPriceText', 'referenceBasis'],
                properties: {
                  amountIdr: { type: 'integer' },
                  literalPriceText: { type: 'string' },
                  referenceBasis: { type: 'string', enum: ['printed_original'] },
                },
              }),
              promoConditions: {
                type: 'object',
                additionalProperties: false,
                required: ['promoLabels', 'multiBuy', 'paymentOrChannelCondition', 'regionalNote'],
                properties: {
                  promoLabels: { type: 'array', items: { type: 'string' } },
                  multiBuy: nullableSchema({
                    type: 'object',
                    additionalProperties: false,
                    required: ['quantity', 'basis', 'amountIdr', 'literalText'],
                    properties: {
                      quantity: { type: 'integer' },
                      basis: { type: 'string', enum: ['total', 'per_unit'] },
                      amountIdr: { type: 'integer' },
                      literalText: { type: 'string' },
                    },
                  }),
                  paymentOrChannelCondition: { type: ['string', 'null'] },
                  regionalNote: { type: ['string', 'null'] },
                  pwp: nullableSchema({
                    type: 'object',
                    additionalProperties: false,
                    required: ['minSpendIdr', 'literalText'],
                    properties: {
                      minSpendIdr: { type: ['integer', 'null'], minimum: 0 },
                      literalText: { type: 'string' },
                    },
                  }),
                },
              },
              quantityLimit: nullableSchema({
                type: 'object',
                additionalProperties: false,
                required: ['maxQty', 'unit', 'scope', 'literalText'],
                properties: {
                  maxQty: { type: 'integer' },
                  unit: { type: ['string', 'null'] },
                  scope: {
                    type: 'string',
                    enum: ['per_transaction', 'per_day', 'unspecified'],
                  },
                  literalText: { type: 'string' },
                },
              }),
              validDates: nullableSchema(VALID_DATES_JSON_SCHEMA),
              expectedDisposition: {
                type: 'string',
                enum: ['accepted', 'rejected', 'blocker', 'quarantined'],
              },
              expectedReasonCode: { type: ['string', 'null'] },
              notes: { type: ['string', 'null'] },
              box_2d: nullableSchema({
                type: 'array',
                items: { type: 'integer', minimum: 0, maximum: 1000 },
                minItems: 4,
                maxItems: 4,
                description:
                  'Optional product tile bounding box [ymin, xmin, ymax, xmax] as 4 integers in 0..1000',
              }),
            },
          },
        },
        noPriceRegions: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['category', 'literalText'],
            properties: {
              category: {
                type: 'string',
                enum: [
                  'masthead',
                  'validity_header',
                  'brand_banner',
                  'payment_banner',
                  'disclaimer',
                  'decorative',
                ],
              },
              literalText: { type: 'string' },
            },
          },
        },
        deliberateOmissions: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['literalText', 'omissionCode', 'rationale'],
            properties: {
              literalText: { type: 'string' },
              omissionCode: {
                type: 'string',
                enum: [
                  'percent_discount_only_no_price',
                  'harga_mulai_multi_sku',
                  'bundle_without_unit_clarity',
                  'non_grocery_service',
                  'out_of_region_callout',
                  'illegible_source_print',
                ],
              },
              rationale: { type: 'string' },
            },
          },
        },
      },
    },
  },
}

export interface SuperindoExtractionPromptOptions {
  hubSlug?: string
  pageNo?: number
  sourceCampaignRef?: string
  coverValidity?: {
    rawText: string
    validFrom: string
    validUntilInclusive: string
  } | null
}

/**
 * Builds the versioned Superindo brochure extraction prompt aligned with
 * `gold/labeling-guide-v1.md` rules plus optional single-prompt `box_2d` coordinates.
 */
export function buildSuperindoExtractionPrompt(options?: SuperindoExtractionPromptOptions): string {
  const contextLines: string[] = []
  if (options?.hubSlug) contextLines.push(`- Hub: ${options.hubSlug}`)
  if (options?.pageNo !== undefined) contextLines.push(`- Page No: ${options.pageNo}`)
  if (options?.sourceCampaignRef) contextLines.push(`- Campaign Ref: ${options.sourceCampaignRef}`)
  if (options?.coverValidity) {
    contextLines.push(
      `- Campaign Cover Validity (fallback only if tile and page header omit dates): "${options.coverValidity.rawText}" (${options.coverValidity.validFrom} to ${options.coverValidity.validUntilInclusive})`
    )
  }

  const contextBlock =
    contextLines.length > 0 ? `\nPage Context:\n${contextLines.join('\n')}\n` : ''

  return [
    `Prompt Version: ${SUPERINDO_EXTRACTION_PROMPT_VERSION}`,
    'You are extracting structured product promotions from a Superindo Indonesia brochure page image.',
    contextBlock,
    'Hard Rules (verbatim visual truth, zero invention):',
    '1. Account for every visible block in strict top-to-bottom, left-to-right reading order under `regions.pricedTiles`, `regions.noPriceRegions`, and `regions.deliberateOmissions`. Do NOT include bounding boxes on `noPriceRegions` or `deliberateOmissions`.',
    '2. `name`: transcribe the exact printed product title. `brand`: explicitly printed brand only, or `null` for unbranded fresh produce/meat/seafood/generic items.',
    '3. `size`, `pack`, `form`, `variant`: transcribe only what is printed (`pack` lowercase like `pch`, `btl`, `tpk`, `kaleng`, `pck`, `bag`, `100g`; `null` if absent).',
    '4. Per-100g fresh pricing (`/100g`, `/100gr`): record `size: { raw: "100g", value: 100, unit: "g" }`, `pack: "100g"`, and `perUnitBasis: "100g"` on each quoted `priceRoles` entry. NEVER multiply `/100g` by 10 to invent a `/kg` price.',
    '5. `priceRoles` vs `memberPrice`: NEVER flatten shelf and `My Super Indo` (or other loyalty) member prices into one number. Emit separate `basis: "shelf"` and `basis: "member"` entries when both are printed. For member-only tiles, emit `basis: "member"` ONLY and populate `memberPrice` — never fabricate a `shelf` price.',
    '6. `originalPrice`: populate ONLY when a struck-through or explicitly labeled original Rupiah amount is visibly printed (`referenceBasis: "printed_original"`). NEVER back-calculate from `Diskon X%`.',
    '7. Multi-buy & `quantityLimit`: distinguish `multiBuy.basis` (`"total"` e.g. `Beli 2 Rp 25.000` vs `"per_unit"` e.g. `Beli 3 Lebih Hemat Harga Satuan Rp 15.900`). For `Beli 1 Gratis 1` on a single priced SKU, record paid single-unit `priceRoles` and `multiBuy` (`quantity: 2, basis: "total"`). Quarantine `total`-only multi-buy without a single-unit shelf price using `expectedReasonCode: "ambiguous_multi_buy"`.',
    '8. `validDates`: most specific source wins (`"tile"` > `"page_header"` > `"campaign_cover"`). Set `printedPageValidity` if the page header/footer prints a date window. If no bounded date window is grounded from tile, page header, or campaign cover, set `validDates: null`, `expectedDisposition: "quarantined"`, `expectedReasonCode: "missing_validity"`.',
    '9. `Harga Mulai` & multi-variant tiles: concrete tiles quoting `"Harga Mulai Rp ..."` across multiple sizes/SKUs with unprinted higher prices MUST be `pricedTiles` with `expectedDisposition: "quarantined"` and `expectedReasonCode: "harga_mulai_unresolved_variant"`. Distinct products/cuts sharing one tile with unresolved sizes use `expectedDisposition: "quarantined"` and `expectedReasonCode: "missing_size_on_multi_variant"` or `"multi_variant_requires_split"`.',
    '10. `expectedReasonCode`: MUST be `null` when `expectedDisposition === "accepted"`, and MUST be a snake_case code (`harga_mulai_unresolved_variant`, `ambiguous_multi_buy`, `missing_size_on_multi_variant`, `multi_variant_requires_split`, `missing_validity`, `illegible_price`, `member_only_no_shelf_price`) when non-`accepted`.',
    '11. `deliberateOmissions`: use `percent_discount_only_no_price`, `harga_mulai_multi_sku` (broad category/brand banner with no concrete SKU), `bundle_without_unit_clarity`, `non_grocery_service`, `out_of_region_callout`, or `illegible_source_print`.',
    '12. Optional `box_2d`: on each `pricedTiles` item, you may optionally emit `box_2d: [ymin, xmin, ymax, xmax]` as 4 integers in `0..1000` framing that product tile (or `null` if uncertain).',
    '13. Superindo PWP / *Tebus Murah*: when a tile is a Purchase-With-Purchase (*Tebus Murah*, e.g. `Tebus Murah min. belanja Rp 120.000`), populate `promoConditions.pwp` with `{ minSpendIdr: <integer Rupiah minimum spend or null if not printed>, literalText: <exact printed condition> }` and include `"PWP"` and/or `"TEBUS MURAH"` in `promoConditions.promoLabels`. NEVER classify PWP as `memberPrice` (or `basis: "member"`) unless the tile explicitly states it is `My Super Indo` member-only.',
  ]
    .filter((line) => line !== '')
    .join('\n')
}

export interface DraftGoldPageContext {
  campaignIdRef: string
  hubSlug: string
  pageNo: number
  evidenceSha256Hex: string
  imageWidth: number
  imageHeight: number
  labelingGuideVersion?: string
  draftModel?: string
  draftThinkingLevel?: DraftThinkingLevel
  labeledBy?: string
  labeledAt?: string
  ocrCallsUsed?: number
  coverValidity?: {
    literalText: string
    validFrom: string
    validUntilInclusive: string
  } | null
}

function inferIdentityDisposition(tile: ExtractedPricedTile): ExpectedIdentityDisposition {
  if (tile.expectedDisposition === 'rejected' || tile.expectedDisposition === 'blocker') {
    return 'not_applicable'
  }
  if (
    tile.expectedReasonCode === 'harga_mulai_unresolved_variant' ||
    tile.expectedReasonCode === 'missing_size_on_multi_variant' ||
    tile.expectedReasonCode === 'multi_variant_requires_split'
  ) {
    return 'multi_variant_quarantine'
  }
  return 'ambiguous_requires_review'
}

function resolveTileValidDates(
  tile: ExtractedPricedTile,
  printedPageValidity: ExtractedPagePayload['printedPageValidity'],
  coverValidity: DraftGoldPageContext['coverValidity']
): ValidDates | null {
  if (tile.validDates !== null) return tile.validDates
  if (printedPageValidity !== null) {
    return {
      validFrom: printedPageValidity.validFrom,
      validUntilInclusive: printedPageValidity.validUntilInclusive,
      literalText: printedPageValidity.rawText,
      source: 'page_header',
    }
  }
  if (coverValidity) {
    return {
      validFrom: coverValidity.validFrom,
      validUntilInclusive: coverValidity.validUntilInclusive,
      literalText: coverValidity.literalText,
      source: 'campaign_cover',
    }
  }
  return null
}

const draftContextSchema = v.object({
  campaignIdRef: nonEmptyStringSchema,
  hubSlug: nonEmptyStringSchema,
  pageNo: v.pipe(v.number(), v.integer(), v.minValue(1)),
  evidenceSha256Hex: sha256HexSchema,
  imageWidth: v.pipe(v.number(), v.integer(), v.minValue(1)),
  imageHeight: v.pipe(v.number(), v.integer(), v.minValue(1)),
  labelingGuideVersion: v.optional(labelingGuideVersionSchema, 'v1.1'),
  draftModel: v.optional(nonEmptyStringSchema, 'gemini-helium'),
  draftThinkingLevel: v.optional(v.picklist(['low', 'medium', 'high', 'xhigh']), 'high'),
  ocrCallsUsed: v.optional(nonNegativeIntSchema, 1),
})

/**
 * Pure transformer converting an AI-extracted page payload into a schema-valid
 * pending `GoldPage` (`provenance: 'ai_draft_human_verified'`, `verifiedTileCount: null`).
 */
export function extractionToDraftGoldPage(
  payload: ExtractedPagePayload,
  context: DraftGoldPageContext
): GoldPage {
  const parsedPayload = v.parse(superindoExtractionSchema, payload)
  const parsedCtx = v.parse(draftContextSchema, context)

  const regions: GoldRegion[] = []

  parsedPayload.regions.pricedTiles.forEach((tile, index) => {
    const resolvedValidDates = resolveTileValidDates(
      tile,
      parsedPayload.printedPageValidity,
      context.coverValidity
    )
    const missingDatesForAccepted =
      tile.expectedDisposition === 'accepted' && resolvedValidDates === null
    const expectedDisposition = missingDatesForAccepted ? 'quarantined' : tile.expectedDisposition
    const expectedReasonCode = missingDatesForAccepted
      ? 'missing_validity'
      : tile.expectedReasonCode

    regions.push({
      kind: 'priced_tile',
      tileNo: index + 1,
      evidenceBbox: box2dToEvidenceBbox(tile.box_2d),
      name: tile.name,
      brand: tile.brand,
      size: tile.size,
      pack: tile.pack,
      form: tile.form,
      variant: tile.variant,
      priceRoles: tile.priceRoles,
      memberPrice: tile.memberPrice,
      originalPrice: tile.originalPrice,
      promoConditions: tile.promoConditions,
      quantityLimit: tile.quantityLimit,
      validDates: resolvedValidDates,
      expectedDisposition,
      expectedIdentityDisposition: inferIdentityDisposition({
        ...tile,
        expectedDisposition,
        expectedReasonCode,
      }),
      expectedReasonCode,
      notes: tile.notes,
    })
  })

  parsedPayload.regions.noPriceRegions.forEach((region, index) => {
    regions.push({
      kind: 'no_price_region',
      regionNo: index + 1,
      evidenceBbox: null,
      category: region.category,
      literalText: region.literalText,
    })
  })

  parsedPayload.regions.deliberateOmissions.forEach((omission, index) => {
    regions.push({
      kind: 'deliberate_omission',
      omissionNo: index + 1,
      evidenceBbox: null,
      literalText: omission.literalText,
      omissionCode: omission.omissionCode,
      rationale: omission.rationale,
    })
  })

  const draft: GoldPage = {
    schemaVersion: 1,
    labelingGuideVersion: parsedCtx.labelingGuideVersion,
    campaignIdRef: parsedCtx.campaignIdRef,
    hubSlug: parsedCtx.hubSlug,
    pageNo: parsedCtx.pageNo,
    evidenceSha256Hex: parsedCtx.evidenceSha256Hex,
    imageWidth: parsedCtx.imageWidth,
    imageHeight: parsedCtx.imageHeight,
    pageType: parsedPayload.pageType,
    printedPageValidity: parsedPayload.printedPageValidity,
    provenance: 'ai_draft_human_verified',
    draftModel: parsedCtx.draftModel,
    draftThinkingLevel: parsedCtx.draftThinkingLevel,
    verifiedTileCount: null,
    ocrCallsUsed: parsedCtx.ocrCallsUsed,
    labeledBy: context.labeledBy?.trim() || parsedCtx.draftModel,
    labeledAt: context.labeledAt ?? new Date().toISOString(),
    adjudicationStatus: 'pending',
    regions,
  }

  return v.parse(goldPageSchema, draft)
}
