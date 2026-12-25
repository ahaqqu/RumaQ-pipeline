import * as v from 'valibot'
import { campaignRevisionStateSchema } from './campaigns'
import { dispositionSchema } from './dispositions'
import { publicationStateSchema } from './publication'
import { commandKindSchema, runStateSchema } from './runs'
import { sourceModeSchema } from './sources'

// The internal wire contract, frozen at the cut (M4; addendum D2b's
// "promoted to a package"): the exact request and response bodies of the
// /internal/v1 surface the pipeline consumes, as kernel schemas. The
// module mounts these schemas instead of inline literals, and the fixtures
// in fixtures/internal/ are the frozen examples — a schema edit that stops
// parsing a fixture (or lets a tampered one through) fails wire.test.ts.
//
// Freeze discipline: a change to any of these is a wire-contract change —
// pipeline PR first (its vendored copy), then this package's version, then
// the module. The barrel re-exports everything a consumer needs.

export const MAX_EVIDENCE_PAGE_BYTES = 10 * 1024 * 1024
export const MIN_PRODUCT_IMAGE_CANDIDATE_BYTES = 2 * 1024
export const MAX_PRODUCT_IMAGE_CANDIDATE_BYTES = 5 * 1024 * 1024

// The idempotency key travels as the Idempotency-Key header, not the body;
// the bound is part of the contract all the same.
export const idempotencyKeySchema = v.pipe(v.string(), v.minLength(1), v.maxLength(200))

export const storeCodeSchema = v.pipe(v.string(), v.regex(/^[a-z0-9][a-z0-9-]{1,63}$/))
export type StoreCode = v.InferOutput<typeof storeCodeSchema>

export const sha256HexSchema = v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/))
export type Sha256Hex = v.InferOutput<typeof sha256HexSchema>

export const uuidSchema = v.pipe(
  v.string(),
  v.regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
)
export type Uuid = v.InferOutput<typeof uuidSchema>

export const isoDateSchema = v.pipe(v.string(), v.regex(/^\d{4}-\d{2}-\d{2}$/))
export type IsoDate = v.InferOutput<typeof isoDateSchema>

export const evidenceMimeTypeSchema = v.picklist(['image/jpeg', 'image/png', 'image/webp'])
export type EvidenceMimeType = v.InferOutput<typeof evidenceMimeTypeSchema>

export const httpsUrlSchema = v.pipe(v.string(), v.url(), v.regex(/^https:\/\//i))

export const discoverySentinelCodeSchema = v.picklist([
  'coverage_limit_exceeded',
  'empty_hub',
  'missing_hub',
  'selector_drift',
  'disallowed_image_host',
  'duplicate_image_url',
  'duplicate_content_hash',
  'rotation_or_deferral',
  'invalid_image_payload',
  'validity_ambiguous',
  'source_not_runnable',
])
export type DiscoverySentinelCode = v.InferOutput<typeof discoverySentinelCodeSchema>

export const discoveryEventTypeSchema = v.picklist([
  'discovery.hub_parsed',
  'discovery.sentinel_tripped',
  'discovery.manifest_registered',
  'discovery.page_captured',
  'discovery.completed',
  'discovery.blocked',
])
export type DiscoveryEventType = v.InferOutput<typeof discoveryEventTypeSchema>

export const runEventTypeSchema = v.picklist([
  'discovery.hub_parsed',
  'discovery.sentinel_tripped',
  'discovery.manifest_registered',
  'discovery.page_captured',
  'discovery.completed',
  'discovery.blocked',
  'extraction.started',
  'extraction.page_succeeded',
  'extraction.page_failed',
  'extraction.completed',
  'reprocess.started',
  'reprocess.page_succeeded',
  'reprocess.page_failed',
  'reprocess.completed',
  'enrichment.started',
  'enrichment.canonicalized',
  'enrichment.categorized',
  'enrichment.image_staged',
  'enrichment.completed',
  'publish.started',
  'publish.committed',
  'publish.failed',
  'spool.quarantined',
])
export type RunEventType = v.InferOutput<typeof runEventTypeSchema>

export const sourceVisibilitySchema = v.picklist(['public', 'hidden'])
export type InternalSourceVisibility = v.InferOutput<typeof sourceVisibilitySchema>

export const sourceCertificationStateSchema = v.picklist([
  'uncertified',
  'certified',
  'recertification_required',
])
export type InternalSourceCertificationState = v.InferOutput<typeof sourceCertificationStateSchema>

// POST /internal/v1/runs — the idempotent ingest request.
export const ingestRunRequestSchema = v.strictObject({
  commandKind: commandKindSchema,
  pipelineReleaseRef: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
  config: v.optional(v.record(v.string(), v.unknown()), {}),
})
export type IngestRunRequest = v.InferOutput<typeof ingestRunRequestSchema>

// The 201 receipt: the first attempt and the idempotent replay share it.
export const ingestRunResponseSchema = v.object({
  runId: v.string(),
  status: v.picklist(['queued']),
})
export type IngestRunResponse = v.InferOutput<typeof ingestRunResponseSchema>

// POST /internal/v1/runs/:runId/state — the checkpoint advance request.
export const advanceRunRequestSchema = v.strictObject({ to: runStateSchema })
export type AdvanceRunRequest = v.InferOutput<typeof advanceRunRequestSchema>

// The 200 advance response: the run's new status.
export const advanceRunResponseSchema = v.object({ runId: v.string(), status: runStateSchema })
export type AdvanceRunResponse = v.InferOutput<typeof advanceRunResponseSchema>

// GET /internal/v1/sources/:storeCode — preflight source status.
export const internalSourceResponseSchema = v.object({
  storeSourceId: uuidSchema,
  storeCode: storeCodeSchema,
  name: v.pipe(v.string(), v.minLength(1)),
  pluginSlug: v.pipe(v.string(), v.minLength(1)),
  retailerId: uuidSchema,
  retailerSlug: v.pipe(v.string(), v.minLength(1)),
  retailerName: v.pipe(v.string(), v.minLength(1)),
  regionId: v.nullable(uuidSchema),
  regionCode: v.nullable(v.string()),
  regionName: v.nullable(v.string()),
  runMode: sourceModeSchema,
  publicVisibility: sourceVisibilitySchema,
  certificationState: sourceCertificationStateSchema,
  runnable: v.boolean(),
  version: v.pipe(v.number(), v.integer(), v.minValue(1)),
})
export type InternalSourceResponse = v.InferOutput<typeof internalSourceResponseSchema>

// GET /internal/v1/sources/:storeCode/revisions — read-only revision listing
// for unattended $0 deduplication and open capturing revision resume.
export const internalSourceRevisionSummarySchema = v.object({
  revisionId: uuidSchema,
  revisionNo: v.pipe(v.number(), v.integer(), v.minValue(1)),
  sourceCampaignRef: v.pipe(v.string(), v.minLength(1)),
  coverageState: v.picklist(['capturing', 'complete']),
  discoveredPages: v.pipe(v.number(), v.integer(), v.minValue(1)),
  extractedPageNos: v.array(v.pipe(v.number(), v.integer(), v.minValue(1))),
  discoveredTiles: v.nullable(v.pipe(v.number(), v.integer(), v.minValue(0))),
  pageSha256Hexes: v.array(sha256HexSchema),
  createdAt: v.string(),
})
export type InternalSourceRevisionSummary = v.InferOutput<
  typeof internalSourceRevisionSummarySchema
>

export const internalSourceRevisionsResponseSchema = v.object({
  storeSourceId: uuidSchema,
  storeCode: storeCodeSchema,
  revisions: v.array(internalSourceRevisionSummarySchema),
})
export type InternalSourceRevisionsResponse = v.InferOutput<
  typeof internalSourceRevisionsResponseSchema
>

// POST /internal/v1/runs/:runId/events — typed run event append (Phase 4 + Phase 5).
export const appendRunEventRequestSchema = v.strictObject({
  eventType: runEventTypeSchema,
  payload: v.optional(v.record(v.string(), v.unknown()), {}),
})
export type AppendRunEventRequest = v.InferOutput<typeof appendRunEventRequestSchema>

export const appendRunEventResponseSchema = v.object({
  runId: uuidSchema,
  seq: v.pipe(v.number(), v.integer(), v.minValue(1)),
  eventType: runEventTypeSchema,
  recordedAt: v.string(),
})
export type AppendRunEventResponse = v.InferOutput<typeof appendRunEventResponseSchema>

// POST /internal/v1/campaigns/revisions — register campaign & revision.
export const validDuringSchema = v.strictObject({
  lower: isoDateSchema,
  upper: isoDateSchema,
})
export type ValidDuring = v.InferOutput<typeof validDuringSchema>

export const registerCampaignRevisionRequestSchema = v.strictObject({
  runId: uuidSchema,
  storeSourceId: uuidSchema,
  sourceCampaignRef: v.pipe(v.string(), v.minLength(1), v.maxLength(500), v.regex(/\S/)),
  title: v.optional(
    v.nullable(v.pipe(v.string(), v.minLength(1), v.maxLength(500), v.regex(/\S/)))
  ),
  validDuring: v.optional(v.nullable(validDuringSchema)),
  discoveredPages: v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(1000)),
  manifestSha256Hex: sha256HexSchema,
  manifest: v.record(v.string(), v.unknown()),
})
export type RegisterCampaignRevisionRequest = v.InferOutput<
  typeof registerCampaignRevisionRequestSchema
>

export const registerCampaignRevisionResponseSchema = v.object({
  campaignId: uuidSchema,
  revisionId: uuidSchema,
  revisionNo: v.pipe(v.number(), v.integer(), v.minValue(1)),
  coverageState: v.picklist(['capturing']),
  version: v.pipe(v.number(), v.integer(), v.minValue(1)),
})
export type RegisterCampaignRevisionResponse = v.InferOutput<
  typeof registerCampaignRevisionResponseSchema
>

// PUT /internal/v1/campaigns/revisions/:revisionId/pages/:pageNo — raw page upload.
export const capturePageHeadersSchema = v.strictObject({
  'content-type': evidenceMimeTypeSchema,
  'x-evidence-sha256': sha256HexSchema,
  'x-evidence-source-url': httpsUrlSchema,
  'x-evidence-attribution': v.pipe(v.string(), v.minLength(1), v.maxLength(500), v.regex(/\S/)),
  'x-run-id': uuidSchema,
})
export type CapturePageHeaders = v.InferOutput<typeof capturePageHeadersSchema>

export const capturePageOutcomeSchema = v.picklist(['captured', 'replayed'])
export type CapturePageOutcome = v.InferOutput<typeof capturePageOutcomeSchema>

export const capturePageResponseSchema = v.object({
  pageId: uuidSchema,
  revisionId: uuidSchema,
  pageNo: v.pipe(v.number(), v.integer(), v.minValue(1)),
  sha256Hex: sha256HexSchema,
  sizeBytes: v.pipe(v.number(), v.integer(), v.minValue(1)),
  mimeType: evidenceMimeTypeSchema,
  outcome: capturePageOutcomeSchema,
})
export type CapturePageResponse = v.InferOutput<typeof capturePageResponseSchema>

// POST /internal/v1/campaigns/revisions/:revisionId/coverage — confirm or block.
export const confirmRevisionCapturedRequestSchema = v.strictObject({
  action: v.literal('confirm_captured'),
  runId: uuidSchema,
  expectedVersion: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))),
})
export type ConfirmRevisionCapturedRequest = v.InferOutput<
  typeof confirmRevisionCapturedRequestSchema
>

export const markRevisionBlockedRequestSchema = v.strictObject({
  action: v.literal('mark_blocked'),
  runId: uuidSchema,
  expectedVersion: v.pipe(v.number(), v.integer(), v.minValue(1)),
  to: v.picklist(['coverage_failed', 'review_required']),
  reasonCode: discoverySentinelCodeSchema,
  details: v.optional(v.record(v.string(), v.unknown()), {}),
})
export type MarkRevisionBlockedRequest = v.InferOutput<typeof markRevisionBlockedRequestSchema>

export const revisionCoverageRequestSchema = v.variant('action', [
  confirmRevisionCapturedRequestSchema,
  markRevisionBlockedRequestSchema,
])
export type RevisionCoverageRequest = v.InferOutput<typeof revisionCoverageRequestSchema>

export const revisionCoverageResponseSchema = v.object({
  revisionId: uuidSchema,
  coverageState: campaignRevisionStateSchema,
  discoveredPages: v.pipe(v.number(), v.integer(), v.minValue(1)),
  capturedPages: v.pipe(v.number(), v.integer(), v.minValue(0)),
  version: v.pipe(v.number(), v.integer(), v.minValue(1)),
})
export type RevisionCoverageResponse = v.InferOutput<typeof revisionCoverageResponseSchema>

// ---------------------------------------------------------------------------
// Phase 5 Internal API Contracts (P5-3)
// ---------------------------------------------------------------------------

// 1. GET /internal/v1/campaigns/revisions/:revisionId
export const internalRevisionPageSummarySchema = v.object({
  pageId: uuidSchema,
  pageNo: v.pipe(v.number(), v.integer(), v.minValue(1)),
  sha256Hex: sha256HexSchema,
  mimeType: evidenceMimeTypeSchema,
  sizeBytes: v.pipe(v.number(), v.integer(), v.minValue(1)),
})
export type InternalRevisionPageSummary = v.InferOutput<typeof internalRevisionPageSummarySchema>

export const internalCampaignRevisionDetailResponseSchema = v.object({
  revisionId: uuidSchema,
  campaignId: uuidSchema,
  storeSourceId: uuidSchema,
  sourceCampaignRef: v.pipe(v.string(), v.minLength(1)),
  revisionNo: v.pipe(v.number(), v.integer(), v.minValue(1)),
  title: v.nullable(v.string()),
  coverageState: campaignRevisionStateSchema,
  discoveredPages: v.pipe(v.number(), v.integer(), v.minValue(1)),
  discoveredTiles: v.nullable(v.pipe(v.number(), v.integer(), v.minValue(0))),
  validDuring: v.nullable(validDuringSchema),
  manifest: v.record(v.string(), v.unknown()),
  version: v.pipe(v.number(), v.integer(), v.minValue(1)),
  pages: v.array(internalRevisionPageSummarySchema),
  extractedPageNos: v.array(v.pipe(v.number(), v.integer(), v.minValue(1))),
})
export type InternalCampaignRevisionDetailResponse = v.InferOutput<
  typeof internalCampaignRevisionDetailResponseSchema
>

// 3. POST /internal/v1/releases/register
export const modelProviderSchema = v.picklist(['google-ai-studio', 'google_ai'])
export type ModelProviderWire = v.InferOutput<typeof modelProviderSchema>

export const thinkingLevelSchema = v.picklist(['', 'minimal', 'low', 'medium', 'high', 'xhigh'])
export type ThinkingLevelWire = v.InferOutput<typeof thinkingLevelSchema>

export const registerPromptVersionInputSchema = v.strictObject({
  promptKey: v.pipe(v.string(), v.minLength(1), v.maxLength(200), v.regex(/\S/)),
  version: v.pipe(v.string(), v.minLength(1), v.maxLength(200), v.regex(/\S/)),
  sha256Hex: sha256HexSchema,
  schemaVersion: v.pipe(v.string(), v.minLength(1), v.maxLength(200), v.regex(/\S/)),
  schemaSha256Hex: sha256HexSchema,
})
export type RegisterPromptVersionInput = v.InferOutput<typeof registerPromptVersionInputSchema>

export const registerModelReleaseInputSchema = v.strictObject({
  provider: modelProviderSchema,
  model: v.pipe(v.string(), v.minLength(1), v.maxLength(200), v.regex(/\S/)),
  thinkingLevel: v.optional(thinkingLevelSchema, ''),
  pricingVersion: v.pipe(v.string(), v.minLength(1), v.maxLength(100), v.regex(/\S/)),
})
export type RegisterModelReleaseInput = v.InferOutput<typeof registerModelReleaseInputSchema>

export const registerPipelineReleaseInputSchema = v.strictObject({
  releaseRef: v.pipe(v.string(), v.minLength(1), v.maxLength(200), v.regex(/\S/)),
  gitSha: v.pipe(v.string(), v.minLength(1), v.maxLength(100), v.regex(/\S/)),
})
export type RegisterPipelineReleaseInput = v.InferOutput<typeof registerPipelineReleaseInputSchema>

export const registerReleasesRequestSchema = v.strictObject({
  promptVersion: v.optional(registerPromptVersionInputSchema),
  modelRelease: v.optional(registerModelReleaseInputSchema),
  pipelineRelease: v.optional(registerPipelineReleaseInputSchema),
})
export type RegisterReleasesRequest = v.InferOutput<typeof registerReleasesRequestSchema>

export const registeredPromptVersionSchema = v.object({
  id: uuidSchema,
  promptKey: v.string(),
  version: v.string(),
  sha256Hex: sha256HexSchema,
  schemaVersion: v.string(),
  schemaSha256Hex: sha256HexSchema,
})
export type RegisteredPromptVersion = v.InferOutput<typeof registeredPromptVersionSchema>

export const registeredModelReleaseSchema = v.object({
  id: uuidSchema,
  provider: modelProviderSchema,
  model: v.string(),
  thinkingLevel: thinkingLevelSchema,
  pricingVersion: v.string(),
})
export type RegisteredModelRelease = v.InferOutput<typeof registeredModelReleaseSchema>

export const registeredPipelineReleaseSchema = v.object({
  id: uuidSchema,
  releaseRef: v.string(),
  gitSha: v.string(),
})
export type RegisteredPipelineRelease = v.InferOutput<typeof registeredPipelineReleaseSchema>

export const registerReleasesResponseSchema = v.object({
  promptVersion: v.nullable(registeredPromptVersionSchema),
  modelRelease: v.nullable(registeredModelReleaseSchema),
  pipelineRelease: v.nullable(registeredPipelineReleaseSchema),
})
export type RegisterReleasesResponse = v.InferOutput<typeof registerReleasesResponseSchema>

// 4. POST /internal/v1/campaigns/revisions/:revisionId/pages/:pageNo/extractions
export const rawExtractionParseStatusSchema = v.picklist([
  'parsed',
  'invalid_json',
  'schema_failed',
])
export type RawExtractionParseStatusWire = v.InferOutput<typeof rawExtractionParseStatusSchema>

export const identityDispositionSchema = v.picklist([
  'attach_existing_approved',
  'new_product_requires_approval',
  'ambiguous_requires_review',
  'multi_variant_quarantine',
])
export type IdentityDispositionWire = v.InferOutput<typeof identityDispositionSchema>

export const providerCallStatusSchema = v.picklist(['succeeded', 'failed'])
export type ProviderCallStatusWire = v.InferOutput<typeof providerCallStatusSchema>

export const providerCallTelemetrySchema = v.strictObject({
  externalInteractionId: v.optional(v.nullable(v.pipe(v.string(), v.maxLength(500)))),
  status: providerCallStatusSchema,
  inputTokens: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0))),
  outputTokens: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0))),
  thinkingTokens: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0))),
  cachedInputTokens: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0))),
  latencyMs: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0))),
  estimatedCostUsd: v.nullable(v.pipe(v.number(), v.minValue(0))),
  pricingVersion: v.pipe(v.string(), v.minLength(1), v.maxLength(100), v.regex(/\S/)),
})
export type ProviderCallTelemetry = v.InferOutput<typeof providerCallTelemetrySchema>

export const coverValidityFallbackSchema = v.strictObject({
  rawText: v.optional(v.string()),
  literalText: v.optional(v.string()),
  validFrom: isoDateSchema,
  validUntilInclusive: isoDateSchema,
})
export type CoverValidityFallbackWire = v.InferOutput<typeof coverValidityFallbackSchema>

export const ingestPageExtractionRequestSchema = v.strictObject({
  runId: uuidSchema,
  promptVersionId: uuidSchema,
  modelReleaseId: uuidSchema,
  pipelineReleaseId: uuidSchema,
  rawText: v.optional(v.string()),
  rawTextBase64: v.optional(v.string()),
  sha256Hex: v.optional(sha256HexSchema),
  mimeType: v.optional(v.picklist(['application/json', 'text/plain'])),
  parseStatus: rawExtractionParseStatusSchema,
  parseError: v.optional(v.nullable(v.string())),
  parsedPayload: v.optional(v.nullable(v.record(v.string(), v.unknown()))),
  providerCall: providerCallTelemetrySchema,
  coverValidity: v.optional(v.nullable(coverValidityFallbackSchema)),
  defaultRegionIds: v.optional(v.array(uuidSchema)),
  taxonomyVersion: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(50), v.regex(/\S/))),
})
export type IngestPageExtractionRequest = v.InferOutput<typeof ingestPageExtractionRequestSchema>

export const ingestedTileSummarySchema = v.object({
  tileNo: v.pipe(v.number(), v.integer(), v.minValue(1)),
  sourceTileId: uuidSchema,
  extractionItemId: uuidSchema,
  offerId: uuidSchema,
  offerVersionId: uuidSchema,
  disposition: dispositionSchema,
  reasonCode: v.nullable(v.string()),
  warnings: v.array(v.string()),
  identityDisposition: identityDispositionSchema,
  matchedProductId: v.nullable(uuidSchema),
})
export type IngestedTileSummaryWire = v.InferOutput<typeof ingestedTileSummarySchema>

export const ingestPageExtractionResponseSchema = v.object({
  rawExtractionId: uuidSchema,
  rawResponseSha256Hex: sha256HexSchema,
  providerCallId: uuidSchema,
  parseStatus: rawExtractionParseStatusSchema,
  parseError: v.nullable(v.string()),
  tilesProcessed: v.pipe(v.number(), v.integer(), v.minValue(0)),
  items: v.array(ingestedTileSummarySchema),
  uncategorizedProductIds: v.array(uuidSchema),
  proposalItemIdsNeedingCategorization: v.array(uuidSchema),
  productIdsNeedingImageEnrichment: v.array(uuidSchema),
  proposalItemIdsNeedingImageEnrichment: v.array(uuidSchema),
  itemIdsNeedingCanonicalization: v.array(uuidSchema),
})
export type IngestPageExtractionResponse = v.InferOutput<typeof ingestPageExtractionResponseSchema>

// 5. POST /internal/v1/campaigns/revisions/:revisionId/tiles-declared
export const declareDiscoveredTilesRequestSchema = v.strictObject({
  discoveredTiles: v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(100000)),
  expectedVersion: v.pipe(v.number(), v.integer(), v.minValue(1)),
})
export type DeclareDiscoveredTilesRequest = v.InferOutput<
  typeof declareDiscoveredTilesRequestSchema
>

export const declareDiscoveredTilesResponseSchema = v.object({
  revisionId: uuidSchema,
  coverageState: campaignRevisionStateSchema,
  discoveredPages: v.pipe(v.number(), v.integer(), v.minValue(1)),
  discoveredTiles: v.pipe(v.number(), v.integer(), v.minValue(0)),
  version: v.pipe(v.number(), v.integer(), v.minValue(1)),
})
export type DeclareDiscoveredTilesResponse = v.InferOutput<
  typeof declareDiscoveredTilesResponseSchema
>

// 6. POST /internal/v1/products/category-suggestions
export const categorySuggestionStatusSchema = v.picklist([
  'pending',
  'accepted',
  'overridden',
  'rejected',
])
export type CategorySuggestionStatusWire = v.InferOutput<typeof categorySuggestionStatusSchema>

export const categoryInputModalitySchema = v.picklist(['text_only', 'text_and_crop'])
export type CategoryInputModalityWire = v.InferOutput<typeof categoryInputModalitySchema>

export const categorySuggestionInputSchema = v.strictObject({
  productId: v.optional(v.nullable(uuidSchema)),
  extractionItemId: v.optional(v.nullable(uuidSchema)),
  suggestedSlug: v.pipe(v.string(), v.minLength(1), v.maxLength(100), v.regex(/^[a-z0-9-]+$/)),
  confidence: v.pipe(v.number(), v.minValue(0), v.maxValue(1)),
  probabilities: v.optional(
    v.nullable(v.record(v.string(), v.pipe(v.number(), v.minValue(0), v.maxValue(1))))
  ),
  inputModality: v.optional(categoryInputModalitySchema),
})
export type CategorySuggestionInput = v.InferOutput<typeof categorySuggestionInputSchema>

export const categoryAdditionalProviderCallSchema = v.strictObject({
  ...providerCallTelemetrySchema.entries,
  capability: v.optional(v.picklist(['categorize_decision', 'categorize_decision_multimodal'])),
})
export type CategoryAdditionalProviderCallTelemetry = v.InferOutput<
  typeof categoryAdditionalProviderCallSchema
>

export const recordCategorySuggestionsRequestSchema = v.strictObject({
  runId: uuidSchema,
  revisionId: v.optional(v.nullable(uuidSchema)),
  modelReleaseId: uuidSchema,
  taxonomyVersion: v.optional(
    v.pipe(v.string(), v.minLength(1), v.maxLength(50), v.regex(/\S/)),
    'v0.4'
  ),
  providerCall: providerCallTelemetrySchema,
  additionalProviderCalls: v.optional(
    v.pipe(v.array(categoryAdditionalProviderCallSchema), v.maxLength(500))
  ),
  suggestions: v.pipe(v.array(categorySuggestionInputSchema), v.maxLength(500)),
})
export type RecordCategorySuggestionsRequest = v.InferOutput<
  typeof recordCategorySuggestionsRequestSchema
>

export const categorySuggestionResultSchema = v.object({
  suggestionId: uuidSchema,
  productId: v.nullable(uuidSchema),
  extractionItemId: v.nullable(uuidSchema),
  taxonomyVersion: v.string(),
  suggestedSlug: v.string(),
  confidence: v.number(),
  lowConfidence: v.boolean(),
  status: categorySuggestionStatusSchema,
  cached: v.boolean(),
  reviewTaskOpened: v.boolean(),
  inputModality: v.optional(categoryInputModalitySchema),
})
export type CategorySuggestionResult = v.InferOutput<typeof categorySuggestionResultSchema>

export const recordCategorySuggestionsResponseSchema = v.object({
  providerCallId: uuidSchema,
  results: v.array(categorySuggestionResultSchema),
})
export type RecordCategorySuggestionsResponse = v.InferOutput<
  typeof recordCategorySuggestionsResponseSchema
>

// 7. PUT /internal/v1/products/image-candidates
export const imageTargetTypeSchema = v.picklist(['product', 'extraction_item'])
export type ImageTargetTypeWire = v.InferOutput<typeof imageTargetTypeSchema>

export const imageSourceSchema = v.picklist([
  'open_food_facts',
  'gemini_search_grounding',
  'manual_upload',
])
export type ImageSourceWire = v.InferOutput<typeof imageSourceSchema>

export const imageKindSchema = v.picklist(['exact_packshot', 'illustrative_placeholder'])
export type ImageKindWire = v.InferOutput<typeof imageKindSchema>

export const brandMatchStatusSchema = v.picklist([
  'matched',
  'unverified',
  'mismatch',
  'unbranded_illustrative',
])
export type BrandMatchStatusWire = v.InferOutput<typeof brandMatchStatusSchema>

export const imageCandidateStatusSchema = v.picklist(['pending', 'selected', 'rejected'])
export type ImageCandidateStatusWire = v.InferOutput<typeof imageCandidateStatusSchema>

export const imageCandidateOutcomeSchema = v.picklist(['created', 'replayed'])
export type ImageCandidateOutcome = v.InferOutput<typeof imageCandidateOutcomeSchema>

const nonNegativeIntHeaderSchema = v.pipe(v.string(), v.regex(/^\d{1,10}$/))
const optionalUsdHeaderSchema = v.pipe(v.string(), v.regex(/^(?:null|\d+(?:\.\d{1,6})?)$/))

export const uploadImageCandidateHeadersSchema = v.strictObject({
  'x-evidence-sha256': sha256HexSchema,
  'x-target-type': imageTargetTypeSchema,
  'x-target-id': uuidSchema,
  'x-image-source': imageSourceSchema,
  'x-source-url': httpsUrlSchema,
  'x-attribution': v.pipe(v.string(), v.minLength(1), v.maxLength(500), v.regex(/\S/)),
  'x-image-kind': imageKindSchema,
  'x-brand-match-status': brandMatchStatusSchema,
  'x-source-brand': v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(200), v.regex(/\S/))),
  'x-run-id': v.optional(uuidSchema),
  'x-revision-id': v.optional(uuidSchema),
  'x-model-release-id': v.optional(uuidSchema),
  'x-provider-call-status': v.optional(providerCallStatusSchema),
  'x-provider-pricing-version': v.optional(
    v.pipe(v.string(), v.minLength(1), v.maxLength(100), v.regex(/\S/))
  ),
  'x-provider-input-tokens': v.optional(nonNegativeIntHeaderSchema),
  'x-provider-output-tokens': v.optional(nonNegativeIntHeaderSchema),
  'x-provider-thinking-tokens': v.optional(nonNegativeIntHeaderSchema),
  'x-provider-cached-input-tokens': v.optional(nonNegativeIntHeaderSchema),
  'x-provider-latency-ms': v.optional(nonNegativeIntHeaderSchema),
  'x-provider-estimated-cost-usd': v.optional(optionalUsdHeaderSchema),
  'x-provider-external-interaction-id': v.optional(v.pipe(v.string(), v.maxLength(500))),
})
export type UploadImageCandidateHeaders = v.InferOutput<typeof uploadImageCandidateHeadersSchema>

export const uploadImageCandidateResponseSchema = v.object({
  candidateId: uuidSchema,
  targetType: imageTargetTypeSchema,
  productId: v.nullable(uuidSchema),
  extractionItemId: v.nullable(uuidSchema),
  sha256Hex: sha256HexSchema,
  mimeType: evidenceMimeTypeSchema,
  sizeBytes: v.pipe(v.number(), v.integer(), v.minValue(1)),
  width: v.pipe(v.number(), v.integer(), v.minValue(200), v.maxValue(4096)),
  height: v.pipe(v.number(), v.integer(), v.minValue(200), v.maxValue(4096)),
  source: imageSourceSchema,
  imageKind: imageKindSchema,
  brandMatchStatus: brandMatchStatusSchema,
  sourceBrand: v.nullable(v.string()),
  status: imageCandidateStatusSchema,
  providerCallId: v.nullable(uuidSchema),
  outcome: imageCandidateOutcomeSchema,
})
export type UploadImageCandidateResponse = v.InferOutput<typeof uploadImageCandidateResponseSchema>

// 8. POST /internal/v1/runs/:runId/quarantine
export const quarantineCorruptionKindSchema = v.picklist([
  'declared_hash_mismatch',
  'readback_mismatch',
  'spool_corrupted',
  'malformed_replay',
])
export type QuarantineCorruptionKind = v.InferOutput<typeof quarantineCorruptionKindSchema>

export const quarantineRunRequestSchema = v.strictObject({
  kind: quarantineCorruptionKindSchema,
  pageRef: v.pipe(v.string(), v.minLength(1), v.maxLength(500), v.regex(/\S/)),
  declaredSha256Hex: v.optional(v.nullable(sha256HexSchema)),
  computedSha256Hex: v.optional(v.nullable(sha256HexSchema)),
  revisionId: v.optional(uuidSchema),
  pageNo: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))),
  detail: v.optional(v.record(v.string(), v.unknown())),
})
export type QuarantineRunRequest = v.InferOutput<typeof quarantineRunRequestSchema>

export const quarantineRunResponseSchema = v.object({
  runId: uuidSchema,
  seq: v.pipe(v.number(), v.integer(), v.minValue(1)),
  quarantined: v.literal(true),
})
export type QuarantineRunResponse = v.InferOutput<typeof quarantineRunResponseSchema>

// 9. GET /internal/v1/publication-batches/:batchId
export const internalPublicationBatchItemCountsSchema = v.object({
  total: v.pipe(v.number(), v.integer(), v.minValue(0)),
  publish: v.pipe(v.number(), v.integer(), v.minValue(0)),
  withdraw: v.pipe(v.number(), v.integer(), v.minValue(0)),
})
export type InternalPublicationBatchItemCounts = v.InferOutput<
  typeof internalPublicationBatchItemCountsSchema
>

export const internalPublicationBatchResponseSchema = v.object({
  batchId: uuidSchema,
  state: publicationStateSchema,
  manifestHashHex: sha256HexSchema,
  approvedBy: v.nullable(uuidSchema),
  approvedAt: v.nullable(v.string()),
  publishedAt: v.nullable(v.string()),
  createdAt: v.string(),
  version: v.pipe(v.number(), v.integer(), v.minValue(1)),
  itemCounts: internalPublicationBatchItemCountsSchema,
})
export type InternalPublicationBatchResponse = v.InferOutput<
  typeof internalPublicationBatchResponseSchema
>

// 10. POST /internal/v1/publication-batches/:batchId/commit
export const commitPublicationBatchRequestSchema = v.strictObject({
  expectedManifestHashHex: sha256HexSchema,
  runId: v.optional(uuidSchema),
})
export type CommitPublicationBatchRequest = v.InferOutput<
  typeof commitPublicationBatchRequestSchema
>

export const commitPublicationBatchResponseSchema = v.object({
  batchId: uuidSchema,
  published: v.array(uuidSchema),
  withdrawn: v.array(uuidSchema),
  alreadyPublished: v.boolean(),
})
export type CommitPublicationBatchResponse = v.InferOutput<
  typeof commitPublicationBatchResponseSchema
>

// 11. POST /internal/v1/extraction-items/canonicalizations
export const canonicalPackLabelSchema = v.picklist([
  'Bag',
  'Pouch',
  'Botol',
  'Box',
  'Kaleng',
  'Pack',
  'Sachet',
  'Cup',
  'Tub',
  'Toples',
  'Karton',
  'Tepak',
])
export type CanonicalPackLabelWire = v.InferOutput<typeof canonicalPackLabelSchema>

export const canonicalSizeUnitSchema = v.picklist(['g', 'ml', 'pcs'])
export type CanonicalSizeUnitWire = v.InferOutput<typeof canonicalSizeUnitSchema>

const nonEmptyTrimmedText = (maxLength: number) =>
  v.pipe(v.string(), v.minLength(1), v.maxLength(maxLength), v.regex(/\S/))

export const suggestedSplitSkuSchema = v.pipe(
  v.strictObject({
    brand: v.nullable(nonEmptyTrimmedText(200)),
    name: nonEmptyTrimmedText(300),
    variant: v.nullable(nonEmptyTrimmedText(200)),
    sizeValue: v.nullable(v.pipe(v.number(), v.finite(), v.gtValue(0))),
    sizeUnit: v.nullable(canonicalSizeUnitSchema),
    packCount: v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(10000)),
    packLabel: v.nullable(canonicalPackLabelSchema),
    form: v.nullable(nonEmptyTrimmedText(100)),
    shelfPriceIdr: v.nullable(v.pipe(v.number(), v.integer(), v.minValue(0))),
    memberPriceIdr: v.nullable(v.pipe(v.number(), v.integer(), v.minValue(0))),
  }),
  v.check(
    (sku) => (sku.sizeValue === null) === (sku.sizeUnit === null),
    'sizeValue and sizeUnit must be both null or both non-null'
  )
)
export type SuggestedSplitSkuWire = v.InferOutput<typeof suggestedSplitSkuSchema>

export const canonicalizedItemInputSchema = v.pipe(
  v.strictObject({
    extractionItemId: uuidSchema,
    brand: v.nullable(nonEmptyTrimmedText(200)),
    name: nonEmptyTrimmedText(300),
    variant: v.nullable(nonEmptyTrimmedText(200)),
    sizeValue: v.nullable(v.pipe(v.number(), v.finite(), v.gtValue(0))),
    sizeUnit: v.nullable(canonicalSizeUnitSchema),
    packCount: v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(10000)),
    sizeLabel: v.nullable(nonEmptyTrimmedText(100)),
    packLabel: v.nullable(canonicalPackLabelSchema),
    form: v.nullable(nonEmptyTrimmedText(100)),
    isMultiSizeBundle: v.boolean(),
    suggestedSplitSkus: v.pipe(v.array(suggestedSplitSkuSchema), v.maxLength(20)),
    notes: v.nullable(v.pipe(v.string(), v.maxLength(500))),
  }),
  v.check(
    (item) => (item.sizeValue === null) === (item.sizeUnit === null),
    'sizeValue and sizeUnit must be both null or both non-null'
  ),
  v.check(
    (item) =>
      !item.isMultiSizeBundle ||
      item.suggestedSplitSkus.length === 0 ||
      item.suggestedSplitSkus.length >= 2,
    'suggestedSplitSkus must have 0 or >= 2 entries when isMultiSizeBundle is true'
  ),
  v.check(
    (item) => item.isMultiSizeBundle || item.suggestedSplitSkus.length === 0,
    'suggestedSplitSkus must be empty when isMultiSizeBundle is false'
  )
)
export type CanonicalizedItemInput = v.InferOutput<typeof canonicalizedItemInputSchema>

export const recordCanonicalizationsRequestSchema = v.strictObject({
  runId: uuidSchema,
  revisionId: uuidSchema,
  promptVersionId: uuidSchema,
  modelReleaseId: uuidSchema,
  pipelineReleaseId: uuidSchema,
  providerCall: providerCallTelemetrySchema,
  items: v.pipe(v.array(canonicalizedItemInputSchema), v.maxLength(50)),
})
export type RecordCanonicalizationsRequest = v.InferOutput<
  typeof recordCanonicalizationsRequestSchema
>

export const recordCanonicalizationItemResultSchema = v.object({
  canonicalizationId: uuidSchema,
  extractionItemId: uuidSchema,
  reMatchedIdentityDisposition: identityDispositionSchema,
  reMatchedProductId: v.nullable(uuidSchema),
  topCandidateSimilarity: v.nullable(v.pipe(v.number(), v.minValue(0), v.maxValue(1))),
  splitSuggestionCount: v.pipe(v.number(), v.integer(), v.minValue(0)),
  extractionTaskOpened: v.boolean(),
})
export type RecordCanonicalizationItemResult = v.InferOutput<
  typeof recordCanonicalizationItemResultSchema
>

export const recordCanonicalizationsResponseSchema = v.object({
  providerCallId: uuidSchema,
  results: v.array(recordCanonicalizationItemResultSchema),
})
export type RecordCanonicalizationsResponse = v.InferOutput<
  typeof recordCanonicalizationsResponseSchema
>

// 12. POST /internal/v1/campaigns/revisions/:revisionId/auto-publish
export const autoPublishRevisionRequestSchema = v.strictObject({
  maxTasks: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(200))),
})
export type AutoPublishRevisionRequest = v.InferOutput<typeof autoPublishRevisionRequestSchema>

export const autoPublishRevisionResponseSchema = v.object({
  revisionId: uuidSchema,
  publishedCount: v.pipe(v.number(), v.integer(), v.minValue(0)),
  autoSplitCount: v.pipe(v.number(), v.integer(), v.minValue(0)),
  validityBackfilledCount: v.pipe(v.number(), v.integer(), v.minValue(0)),
  heldCount: v.pipe(v.number(), v.integer(), v.minValue(0)),
  remainingCount: v.pipe(v.number(), v.integer(), v.minValue(0)),
  batchId: v.nullable(uuidSchema),
  revisionCompleted: v.boolean(),
})
export type AutoPublishRevisionResponse = v.InferOutput<typeof autoPublishRevisionResponseSchema>

// Every non-2xx internal response body.
export const errorBodySchema = v.object({ error: v.string() })
export type ErrorBody = v.InferOutput<typeof errorBodySchema>
