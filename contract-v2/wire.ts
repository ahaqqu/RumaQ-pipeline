import * as v from 'valibot'
import { campaignRevisionStateSchema } from './campaigns'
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

// POST /internal/v1/runs/:runId/events — typed discovery event append.
export const appendRunEventRequestSchema = v.strictObject({
  eventType: discoveryEventTypeSchema,
  payload: v.optional(v.record(v.string(), v.unknown()), {}),
})
export type AppendRunEventRequest = v.InferOutput<typeof appendRunEventRequestSchema>

export const appendRunEventResponseSchema = v.object({
  runId: uuidSchema,
  seq: v.pipe(v.number(), v.integer(), v.minValue(1)),
  eventType: discoveryEventTypeSchema,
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

// Every non-2xx internal response body.
export const errorBodySchema = v.object({ error: v.string() })
export type ErrorBody = v.InferOutput<typeof errorBodySchema>
