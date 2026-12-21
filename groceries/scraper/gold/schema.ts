import * as v from 'valibot'

/** Validate an ISO 8601 calendar date (`YYYY-MM-DD`). */
export function isValidIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const [yearStr, monthStr, dayStr] = value.split('-')
  const year = Number(yearStr)
  const month = Number(monthStr)
  const day = Number(dayStr)
  const dt = new Date(Date.UTC(year, month - 1, day))
  return dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day
}

/** Validate an ISO 8601 date-time string with explicit timezone (`Z` or `±HH:MM`). */
export function isValidIsoTimestamp(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) {
    return false
  }
  return !Number.isNaN(Date.parse(value))
}

export const nonEmptyStringSchema = v.pipe(
  v.string(),
  v.check((value) => value.trim().length > 0, 'String must not be empty or whitespace-only')
)

export const sha256HexSchema = v.pipe(
  v.string(),
  v.regex(/^[0-9a-f]{64}$/, 'Must be a 64-character lowercase SHA-256 hex digest')
)

export const storeCodeSchema = v.pipe(
  v.string(),
  v.regex(/^[a-z0-9][a-z0-9-]{1,63}$/, 'Invalid storeCode format')
)

export const isoDateSchema = v.pipe(
  v.string(),
  v.check(isValidIsoDate, 'Must be a valid YYYY-MM-DD calendar date')
)

export const isoTimestampSchema = v.pipe(
  v.string(),
  v.check(isValidIsoTimestamp, 'Must be a valid ISO 8601 timestamp with timezone')
)

export const labelingGuideVersionSchema = v.pipe(
  v.string(),
  v.regex(/^v1\.\d+$/, 'Labeling guide version must follow v1.<minor> format (e.g. v1.0)')
)

export const positiveIntSchema = v.pipe(v.number(), v.integer(), v.minValue(1))
export const nonNegativeIntSchema = v.pipe(v.number(), v.integer(), v.minValue(0))

export const unitFloatSchema = v.pipe(v.number(), v.finite(), v.minValue(0), v.maxValue(1))

export const evidenceBboxSchema = v.pipe(
  v.tuple([unitFloatSchema, unitFloatSchema, unitFloatSchema, unitFloatSchema]),
  v.check(
    ([x1, y1, x2, y2]) => x1 < x2 && y1 < y2,
    'evidenceBbox [x1, y1, x2, y2] must satisfy x1 < x2 and y1 < y2'
  )
)
export type EvidenceBbox = v.InferOutput<typeof evidenceBboxSchema>

export const mimeTypeSchema = v.picklist(['image/jpeg', 'image/png', 'image/webp'])
export type EvidenceMimeType = v.InferOutput<typeof mimeTypeSchema>

export const pageTypeSchema = v.picklist([
  'cover',
  'product_grid',
  'flyer',
  'promo_koran',
  'banner_only',
])
export type GoldPageType = v.InferOutput<typeof pageTypeSchema>

export const adjudicationStatusSchema = v.picklist(['pending', 'adjudicated'])
export type AdjudicationStatus = v.InferOutput<typeof adjudicationStatusSchema>

export const goldProvenanceSchema = v.picklist(['manual_zero_ai', 'ai_draft_human_verified'])
export type GoldProvenance = v.InferOutput<typeof goldProvenanceSchema>

export const draftThinkingLevelSchema = v.picklist(['low', 'medium', 'high', 'xhigh'])
export type DraftThinkingLevel = v.InferOutput<typeof draftThinkingLevelSchema>

export const priceBasisSchema = v.picklist(['shelf', 'member'])
export type GoldPriceBasis = v.InferOutput<typeof priceBasisSchema>

export const referenceBasisSchema = v.picklist(['printed_original'])
export type GoldReferenceBasis = v.InferOutput<typeof referenceBasisSchema>

export const expectedDispositionSchema = v.picklist([
  'accepted',
  'rejected',
  'blocker',
  'quarantined',
])
export type ExpectedDisposition = v.InferOutput<typeof expectedDispositionSchema>

export const expectedIdentityDispositionSchema = v.picklist([
  'new_product_requires_approval',
  'attach_existing_approved',
  'ambiguous_requires_review',
  'multi_variant_quarantine',
  'not_applicable',
])
export type ExpectedIdentityDisposition = v.InferOutput<typeof expectedIdentityDispositionSchema>

export const validDateSourceSchema = v.picklist(['tile', 'page_header', 'campaign_cover'])
export type ValidDateSource = v.InferOutput<typeof validDateSourceSchema>

export const noPriceRegionCategorySchema = v.picklist([
  'masthead',
  'validity_header',
  'brand_banner',
  'payment_banner',
  'disclaimer',
  'decorative',
])
export type NoPriceRegionCategory = v.InferOutput<typeof noPriceRegionCategorySchema>

export const omissionCodeSchema = v.picklist([
  'percent_discount_only_no_price',
  'harga_mulai_multi_sku',
  'bundle_without_unit_clarity',
  'non_grocery_service',
  'out_of_region_callout',
  'illegible_source_print',
])
export type OmissionCode = v.InferOutput<typeof omissionCodeSchema>

export const hubValiditySchema = v.strictObject({
  status: v.picklist(['parsed', 'missing', 'ambiguous']),
  rawText: v.nullable(v.string()),
  validFrom: v.nullable(isoDateSchema),
  validUntilInclusive: v.nullable(isoDateSchema),
  reason: v.optional(v.nullable(v.string()), null),
})
export type HubValidity = v.InferOutput<typeof hubValiditySchema>

export const goldManifestPageSchema = v.strictObject({
  pageNo: positiveIntSchema,
  hubPageNo: v.optional(positiveIntSchema),
  goldFile: v.optional(nonEmptyStringSchema),
  sha256Hex: sha256HexSchema,
  sizeBytes: positiveIntSchema,
  mimeType: mimeTypeSchema,
  width: positiveIntSchema,
  height: positiveIntSchema,
  sourceUrl: v.optional(nonEmptyStringSchema),
  imageUrl: v.optional(nonEmptyStringSchema),
  attribution: v.optional(nonEmptyStringSchema),
  caption: v.optional(v.nullable(v.string()), null),
})
export type GoldManifestPage = v.InferOutput<typeof goldManifestPageSchema>

export const goldManifestHubSchema = v.strictObject({
  hubSlug: nonEmptyStringSchema,
  hubUrl: v.optional(nonEmptyStringSchema),
  fancyboxFilter: v.optional(nonEmptyStringSchema),
  sourceCampaignRef: nonEmptyStringSchema,
  title: nonEmptyStringSchema,
  validity: v.optional(v.nullable(hubValiditySchema), null),
  pages: v.pipe(v.array(goldManifestPageSchema), v.minLength(1)),
})
export type GoldManifestHub = v.InferOutput<typeof goldManifestHubSchema>

export const goldManifestSchema = v.pipe(
  v.strictObject({
    schemaVersion: v.literal(1),
    storeCode: storeCodeSchema,
    retailerSlug: nonEmptyStringSchema,
    regionCode: nonEmptyStringSchema,
    campaignIdRef: nonEmptyStringSchema,
    capturedAtUtc: isoTimestampSchema,
    capturedDateWib: isoDateSchema,
    labelingGuideVersion: labelingGuideVersionSchema,
    provenance: v.optional(goldProvenanceSchema),
    draftModel: v.optional(v.nullable(nonEmptyStringSchema)),
    draftThinkingLevel: v.optional(v.nullable(draftThinkingLevelSchema)),
    ocrCallsUsed: nonNegativeIntSchema,
    paidSpendUsd: v.optional(v.pipe(v.number(), v.finite(), v.minValue(0)), 0),
    sourceManifestSha256Hex: v.optional(sha256HexSchema),
    totalDiscoveredPages: v.optional(positiveIntSchema),
    hubs: v.pipe(v.array(goldManifestHubSchema), v.minLength(1)),
  }),
  v.check(
    (manifest) =>
      (manifest.provenance ?? 'manual_zero_ai') !== 'manual_zero_ai' || manifest.ocrCallsUsed === 0,
    'manual_zero_ai manifest must have ocrCallsUsed === 0'
  ),
  v.check(
    (manifest) =>
      (manifest.provenance ?? 'manual_zero_ai') !== 'manual_zero_ai' || manifest.paidSpendUsd === 0,
    'manual_zero_ai manifest must have paidSpendUsd === 0'
  )
)
export type GoldManifest = v.InferOutput<typeof goldManifestSchema>

export const printedPageValiditySchema = v.pipe(
  v.strictObject({
    rawText: nonEmptyStringSchema,
    validFrom: isoDateSchema,
    validUntilInclusive: isoDateSchema,
  }),
  v.check(
    ({ validFrom, validUntilInclusive }) => validFrom <= validUntilInclusive,
    'printedPageValidity validFrom must be <= validUntilInclusive'
  )
)
export type PrintedPageValidity = v.InferOutput<typeof printedPageValiditySchema>

export const productSizeSchema = v.strictObject({
  raw: nonEmptyStringSchema,
  value: v.nullable(v.pipe(v.number(), v.finite(), v.minValue(0))),
  unit: v.nullable(nonEmptyStringSchema),
})
export type ProductSize = v.InferOutput<typeof productSizeSchema>

export const priceRoleSchema = v.strictObject({
  basis: priceBasisSchema,
  amountIdr: positiveIntSchema,
  literalPriceText: nonEmptyStringSchema,
  perUnitBasis: v.nullable(nonEmptyStringSchema),
})
export type PriceRole = v.InferOutput<typeof priceRoleSchema>

export const memberPriceSchema = v.strictObject({
  amountIdr: positiveIntSchema,
  literalPriceText: nonEmptyStringSchema,
  program: nonEmptyStringSchema,
})
export type MemberPrice = v.InferOutput<typeof memberPriceSchema>

export const originalPriceSchema = v.strictObject({
  amountIdr: positiveIntSchema,
  literalPriceText: nonEmptyStringSchema,
  referenceBasis: referenceBasisSchema,
})
export type OriginalPrice = v.InferOutput<typeof originalPriceSchema>

export const multiBuySchema = v.strictObject({
  quantity: v.pipe(v.number(), v.integer(), v.minValue(2)),
  basis: v.picklist(['total', 'per_unit']),
  amountIdr: positiveIntSchema,
  literalText: nonEmptyStringSchema,
})
export type MultiBuy = v.InferOutput<typeof multiBuySchema>

export const pwpConditionSchema = v.strictObject({
  minSpendIdr: v.nullable(v.pipe(v.number(), v.integer(), v.minValue(0))),
  literalText: nonEmptyStringSchema,
})
export type PwpCondition = v.InferOutput<typeof pwpConditionSchema>

export const promoConditionsSchema = v.strictObject({
  promoLabels: v.array(nonEmptyStringSchema),
  multiBuy: v.nullable(multiBuySchema),
  paymentOrChannelCondition: v.nullable(nonEmptyStringSchema),
  regionalNote: v.nullable(nonEmptyStringSchema),
  pwp: v.optional(v.nullable(pwpConditionSchema)),
})
export type PromoConditions = v.InferOutput<typeof promoConditionsSchema>

export const quantityLimitSchema = v.strictObject({
  maxQty: positiveIntSchema,
  unit: v.nullable(nonEmptyStringSchema),
  scope: v.picklist(['per_transaction', 'per_day', 'unspecified']),
  literalText: nonEmptyStringSchema,
})
export type QuantityLimit = v.InferOutput<typeof quantityLimitSchema>

export const validDatesSchema = v.pipe(
  v.strictObject({
    validFrom: isoDateSchema,
    validUntilInclusive: isoDateSchema,
    literalText: nonEmptyStringSchema,
    source: validDateSourceSchema,
  }),
  v.check(
    ({ validFrom, validUntilInclusive }) => validFrom <= validUntilInclusive,
    'validDates validFrom must be <= validUntilInclusive'
  )
)
export type ValidDates = v.InferOutput<typeof validDatesSchema>

export const reasonCodeSchema = v.pipe(
  v.string(),
  v.regex(/^[a-z][a-z0-9_]*$/, 'expectedReasonCode must be snake_case')
)

export const pricedTileSchema = v.pipe(
  v.strictObject({
    kind: v.literal('priced_tile'),
    tileNo: positiveIntSchema,
    evidenceBbox: v.optional(v.nullable(evidenceBboxSchema)),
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
    expectedIdentityDisposition: expectedIdentityDispositionSchema,
    expectedReasonCode: v.nullable(reasonCodeSchema),
    notes: v.nullable(v.string()),
  }),
  v.check(
    (tile) => tile.expectedDisposition !== 'accepted' || tile.priceRoles.length > 0,
    'accepted priced_tile must have non-empty priceRoles'
  ),
  v.check(
    (tile) => tile.expectedDisposition !== 'accepted' || tile.validDates !== null,
    'accepted priced_tile must have bounded validDates'
  ),
  v.check(
    (tile) => tile.expectedDisposition === 'accepted' || tile.expectedReasonCode !== null,
    'non-accepted priced_tile must have a non-null expectedReasonCode'
  ),
  v.check(
    (tile) => tile.expectedDisposition !== 'accepted' || tile.expectedReasonCode === null,
    'accepted priced_tile must have expectedReasonCode: null'
  )
)
export type PricedTile = v.InferOutput<typeof pricedTileSchema>

export const noPriceRegionSchema = v.strictObject({
  kind: v.literal('no_price_region'),
  regionNo: positiveIntSchema,
  evidenceBbox: v.optional(v.nullable(evidenceBboxSchema)),
  category: noPriceRegionCategorySchema,
  literalText: nonEmptyStringSchema,
})
export type NoPriceRegion = v.InferOutput<typeof noPriceRegionSchema>

export const deliberateOmissionSchema = v.strictObject({
  kind: v.literal('deliberate_omission'),
  omissionNo: positiveIntSchema,
  evidenceBbox: v.optional(v.nullable(evidenceBboxSchema)),
  literalText: nonEmptyStringSchema,
  omissionCode: omissionCodeSchema,
  rationale: nonEmptyStringSchema,
})
export type DeliberateOmission = v.InferOutput<typeof deliberateOmissionSchema>

export const goldRegionSchema = v.variant('kind', [
  pricedTileSchema,
  noPriceRegionSchema,
  deliberateOmissionSchema,
])
export type GoldRegion = v.InferOutput<typeof goldRegionSchema>

export const goldPageSchema = v.pipe(
  v.strictObject({
    schemaVersion: v.literal(1),
    labelingGuideVersion: labelingGuideVersionSchema,
    campaignIdRef: nonEmptyStringSchema,
    hubSlug: nonEmptyStringSchema,
    pageNo: positiveIntSchema,
    evidenceSha256Hex: sha256HexSchema,
    imageWidth: positiveIntSchema,
    imageHeight: positiveIntSchema,
    pageType: pageTypeSchema,
    printedPageValidity: v.nullable(printedPageValiditySchema),
    provenance: v.optional(goldProvenanceSchema),
    draftModel: v.optional(v.nullable(nonEmptyStringSchema)),
    draftThinkingLevel: v.optional(v.nullable(draftThinkingLevelSchema)),
    verifiedTileCount: v.optional(v.nullable(nonNegativeIntSchema)),
    ocrCallsUsed: nonNegativeIntSchema,
    labeledBy: nonEmptyStringSchema,
    labeledAt: isoTimestampSchema,
    adjudicationStatus: adjudicationStatusSchema,
    regions: v.pipe(
      v.array(goldRegionSchema),
      v.minLength(1, 'Page must account for at least one region')
    ),
  }),
  v.check(
    (page) => (page.provenance ?? 'manual_zero_ai') !== 'manual_zero_ai' || page.ocrCallsUsed === 0,
    'manual_zero_ai page must have ocrCallsUsed === 0'
  ),
  v.check(
    (page) =>
      page.provenance !== 'ai_draft_human_verified' ||
      page.adjudicationStatus !== 'adjudicated' ||
      (page.verifiedTileCount !== null && page.verifiedTileCount !== undefined),
    'adjudicated ai_draft_human_verified page must specify verifiedTileCount'
  ),
  v.check(
    (page) =>
      page.provenance !== 'ai_draft_human_verified' ||
      page.adjudicationStatus !== 'adjudicated' ||
      page.verifiedTileCount ===
        page.regions.filter((region) => region.kind === 'priced_tile').length,
    'adjudicated ai_draft_human_verified verifiedTileCount must match priced_tile count'
  )
)
export type GoldPage = v.InferOutput<typeof goldPageSchema>

export const adjudicationEntrySchema = v.strictObject({
  id: nonEmptyStringSchema,
  pageNo: positiveIntSchema,
  tileNo: v.nullable(positiveIntSchema),
  field: nonEmptyStringSchema,
  pass1Value: v.unknown(),
  finalValue: v.unknown(),
  guideRuleRef: nonEmptyStringSchema,
  rationale: nonEmptyStringSchema,
  adjudicatedBy: nonEmptyStringSchema,
  adjudicatedAt: isoTimestampSchema,
})
export type AdjudicationEntry = v.InferOutput<typeof adjudicationEntrySchema>

export const coverageHubSummarySchema = v.strictObject({
  hubSlug: nonEmptyStringSchema,
  sourceCampaignRef: nonEmptyStringSchema,
  pages: nonNegativeIntSchema,
  adjudicatedPages: nonNegativeIntSchema,
  pricedTiles: nonNegativeIntSchema,
  noPriceRegions: nonNegativeIntSchema,
  deliberateOmissions: nonNegativeIntSchema,
})
export type CoverageHubSummary = v.InferOutput<typeof coverageHubSummarySchema>

export const coveragePageSummarySchema = v.strictObject({
  pageNo: positiveIntSchema,
  hubSlug: nonEmptyStringSchema,
  pageType: pageTypeSchema,
  evidenceSha256Hex: sha256HexSchema,
  adjudicationStatus: adjudicationStatusSchema,
  pricedTiles: nonNegativeIntSchema,
  noPriceRegions: nonNegativeIntSchema,
  deliberateOmissions: nonNegativeIntSchema,
})
export type CoveragePageSummary = v.InferOutput<typeof coveragePageSummarySchema>

export const coverageReportSchema = v.pipe(
  v.strictObject({
    schemaVersion: v.literal(1),
    storeCode: storeCodeSchema,
    campaignIdRef: nonEmptyStringSchema,
    labelingGuideVersion: labelingGuideVersionSchema,
    provenance: v.optional(goldProvenanceSchema),
    manifestSha256Hex: sha256HexSchema,
    attestation: v.strictObject({
      ocrCallsUsed: nonNegativeIntSchema,
      paidSpendUsd: v.pipe(v.number(), v.finite(), v.minValue(0)),
      gateC2Signed: v.boolean(),
      zeroAiAssistanceAttested: v.boolean(),
    }),
    totals: v.strictObject({
      hubs: nonNegativeIntSchema,
      pages: nonNegativeIntSchema,
      adjudicatedPages: nonNegativeIntSchema,
      pendingPages: nonNegativeIntSchema,
      regions: nonNegativeIntSchema,
      pricedTiles: nonNegativeIntSchema,
      noPriceRegions: nonNegativeIntSchema,
      deliberateOmissions: nonNegativeIntSchema,
      adjudications: nonNegativeIntSchema,
    }),
    hubs: v.array(coverageHubSummarySchema),
    expectedDispositionCounts: v.strictObject({
      accepted: nonNegativeIntSchema,
      rejected: nonNegativeIntSchema,
      blocker: nonNegativeIntSchema,
      quarantined: nonNegativeIntSchema,
    }),
    expectedIdentityDispositionCounts: v.strictObject({
      new_product_requires_approval: nonNegativeIntSchema,
      attach_existing_approved: nonNegativeIntSchema,
      ambiguous_requires_review: nonNegativeIntSchema,
      multi_variant_quarantine: nonNegativeIntSchema,
      not_applicable: nonNegativeIntSchema,
    }),
    dispositionMatrix: v.record(
      expectedDispositionSchema,
      v.record(expectedIdentityDispositionSchema, nonNegativeIntSchema)
    ),
    specialConditionCounts: v.strictObject({
      memberPrice: nonNegativeIntSchema,
      originalPrice: nonNegativeIntSchema,
      multiBuy: nonNegativeIntSchema,
      quantityLimit: nonNegativeIntSchema,
      per100g: nonNegativeIntSchema,
    }),
    omissionCodeCounts: v.strictObject({
      percent_discount_only_no_price: nonNegativeIntSchema,
      harga_mulai_multi_sku: nonNegativeIntSchema,
      bundle_without_unit_clarity: nonNegativeIntSchema,
      non_grocery_service: nonNegativeIntSchema,
      out_of_region_callout: nonNegativeIntSchema,
      illegible_source_print: nonNegativeIntSchema,
    }),
    pageSummaries: v.array(coveragePageSummarySchema),
  }),
  v.check(
    (report) =>
      (report.provenance ?? 'manual_zero_ai') !== 'manual_zero_ai' ||
      (report.attestation.ocrCallsUsed === 0 &&
        report.attestation.paidSpendUsd === 0 &&
        report.attestation.zeroAiAssistanceAttested === true),
    'manual_zero_ai report must attest zero OCR calls and zero paid spend'
  )
)
export type CoverageReport = v.InferOutput<typeof coverageReportSchema>
