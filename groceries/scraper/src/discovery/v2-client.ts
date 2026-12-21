// Full typed client for RumaQ loopback /internal/v1/* Phase 4 & Phase 5 routes.
// Validates every request, header set, binary digest, and response against @rumaq/contract-v2.

import * as v from 'valibot'
import {
  MAX_PRODUCT_IMAGE_CANDIDATE_BYTES,
  MIN_PRODUCT_IMAGE_CANDIDATE_BYTES,
  autoPublishRevisionRequestSchema,
  autoPublishRevisionResponseSchema,
  commitPublicationBatchRequestSchema,
  commitPublicationBatchResponseSchema,
  declareDiscoveredTilesRequestSchema,
  declareDiscoveredTilesResponseSchema,
  evidenceMimeTypeSchema,
  idempotencyKeySchema,
  ingestPageExtractionRequestSchema,
  ingestPageExtractionResponseSchema,
  internalCampaignRevisionDetailResponseSchema,
  internalPublicationBatchResponseSchema,
  quarantineRunRequestSchema,
  quarantineRunResponseSchema,
  recordCanonicalizationsRequestSchema,
  recordCanonicalizationsResponseSchema,
  recordCategorySuggestionsRequestSchema,
  recordCategorySuggestionsResponseSchema,
  registerReleasesRequestSchema,
  registerReleasesResponseSchema,
  sha256HexSchema,
  uploadImageCandidateHeadersSchema,
  uploadImageCandidateResponseSchema,
  uuidSchema,
  type AutoPublishRevisionRequest,
  type AutoPublishRevisionResponse,
  type BrandMatchStatusWire,
  type CommitPublicationBatchRequest,
  type CommitPublicationBatchResponse,
  type DeclareDiscoveredTilesRequest,
  type DeclareDiscoveredTilesResponse,
  type EvidenceMimeType,
  type ImageKindWire,
  type ImageSourceWire,
  type ImageTargetTypeWire,
  type IngestPageExtractionRequest,
  type IngestPageExtractionResponse,
  type InternalCampaignRevisionDetailResponse,
  type InternalPublicationBatchResponse,
  type ProviderCallStatusWire,
  type QuarantineRunRequest,
  type QuarantineRunResponse,
  type RecordCanonicalizationsRequest,
  type RecordCanonicalizationsResponse,
  type RecordCategorySuggestionsRequest,
  type RecordCategorySuggestionsResponse,
  type RegisterReleasesRequest,
  type RegisterReleasesResponse,
  type UploadImageCandidateResponse,
} from '@rumaq/contract-v2'
import { sha256BytesHex } from './image-probe.js'
import {
  createAuthedInternalFetch,
  createInternalDiscoveryClient,
  DEFAULT_V2_INGEST_URL,
  InternalApiError,
  parseValidatedJson,
  type InternalClientOptions,
  type InternalDiscoveryClient,
} from './internal-client.js'

export {
  DEFAULT_V2_INGEST_URL,
  InternalApiError,
  type AutoPublishRevisionRequest,
  type AutoPublishRevisionResponse,
  type InternalClientOptions,
  type InternalDiscoveryClient,
}

export interface FrozenPageBytesResponse {
  revisionId: string
  pageNo: number
  sha256Hex: string
  mimeType: EvidenceMimeType
  bytes: Uint8Array
}

export interface ProductImageCandidateProviderTelemetry {
  status: ProviderCallStatusWire
  pricingVersion: string
  inputTokens?: number
  outputTokens?: number
  thinkingTokens?: number
  cachedInputTokens?: number
  latencyMs?: number
  estimatedCostUsd?: number | null
  externalInteractionId?: string | null
}

export interface PutProductImageCandidateInput {
  bytes: Uint8Array
  mimeType: EvidenceMimeType
  sha256Hex: string
  targetType: ImageTargetTypeWire
  targetId: string
  imageSource: ImageSourceWire
  sourceUrl: string
  attribution: string
  imageKind: ImageKindWire
  brandMatchStatus: BrandMatchStatusWire
  sourceBrand?: string | null
  runId?: string
  revisionId?: string
  modelReleaseId?: string
  providerCall?: ProductImageCandidateProviderTelemetry
}

export interface V2InternalClient extends InternalDiscoveryClient {
  getCampaignRevision(revisionId: string): Promise<InternalCampaignRevisionDetailResponse>
  getCampaignRevisionPageBytes(revisionId: string, pageNo: number): Promise<FrozenPageBytesResponse>
  registerReleases(body: RegisterReleasesRequest): Promise<RegisterReleasesResponse>
  ingestPageExtraction(
    revisionId: string,
    pageNo: number,
    idempotencyKey: string,
    body: IngestPageExtractionRequest
  ): Promise<IngestPageExtractionResponse>
  declareDiscoveredTiles(
    revisionId: string,
    body: DeclareDiscoveredTilesRequest
  ): Promise<DeclareDiscoveredTilesResponse>
  recordCanonicalizations(
    idempotencyKey: string,
    body: RecordCanonicalizationsRequest
  ): Promise<RecordCanonicalizationsResponse>
  recordCategorySuggestions(
    idempotencyKey: string,
    body: RecordCategorySuggestionsRequest
  ): Promise<RecordCategorySuggestionsResponse>
  putProductImageCandidate(
    input: PutProductImageCandidateInput
  ): Promise<UploadImageCandidateResponse>
  quarantineRun(runId: string, body: QuarantineRunRequest): Promise<QuarantineRunResponse>
  getPublicationBatch(batchId: string): Promise<InternalPublicationBatchResponse>
  commitPublicationBatch(
    batchId: string,
    idempotencyKey: string,
    body: CommitPublicationBatchRequest
  ): Promise<CommitPublicationBatchResponse>
  autoPublishRevision(
    revisionId: string,
    idempotencyKey: string,
    body?: AutoPublishRevisionRequest
  ): Promise<AutoPublishRevisionResponse>
}

function assertPositivePageNo(pageNo: number): number {
  if (!Number.isInteger(pageNo) || pageNo < 1) {
    throw new RangeError(`pageNo must be a positive integer, got ${pageNo}`)
  }
  return pageNo
}

function buildImageCandidateWireHeaders(input: PutProductImageCandidateInput): {
  contentType: EvidenceMimeType
  headers: Record<string, string>
  sha256Hex: string
} {
  const validMimeType = v.parse(evidenceMimeTypeSchema, input.mimeType)
  const rawHeaders: Record<string, string> = {
    'x-evidence-sha256': input.sha256Hex,
    'x-target-type': input.targetType,
    'x-target-id': input.targetId,
    'x-image-source': input.imageSource,
    'x-source-url': input.sourceUrl,
    'x-attribution': input.attribution,
    'x-image-kind': input.imageKind,
    'x-brand-match-status': input.brandMatchStatus,
  }

  if (
    input.sourceBrand !== undefined &&
    input.sourceBrand !== null &&
    input.sourceBrand.trim() !== ''
  ) {
    rawHeaders['x-source-brand'] = input.sourceBrand.trim()
  }
  if (input.runId !== undefined) rawHeaders['x-run-id'] = input.runId
  if (input.revisionId !== undefined) rawHeaders['x-revision-id'] = input.revisionId
  if (input.modelReleaseId !== undefined) rawHeaders['x-model-release-id'] = input.modelReleaseId

  if (input.providerCall) {
    rawHeaders['x-provider-call-status'] = input.providerCall.status
    rawHeaders['x-provider-pricing-version'] = input.providerCall.pricingVersion
    if (input.providerCall.inputTokens !== undefined) {
      rawHeaders['x-provider-input-tokens'] = String(input.providerCall.inputTokens)
    }
    if (input.providerCall.outputTokens !== undefined) {
      rawHeaders['x-provider-output-tokens'] = String(input.providerCall.outputTokens)
    }
    if (input.providerCall.thinkingTokens !== undefined) {
      rawHeaders['x-provider-thinking-tokens'] = String(input.providerCall.thinkingTokens)
    }
    if (input.providerCall.cachedInputTokens !== undefined) {
      rawHeaders['x-provider-cached-input-tokens'] = String(input.providerCall.cachedInputTokens)
    }
    if (input.providerCall.latencyMs !== undefined) {
      rawHeaders['x-provider-latency-ms'] = String(input.providerCall.latencyMs)
    }
    if (input.providerCall.estimatedCostUsd !== undefined) {
      rawHeaders['x-provider-estimated-cost-usd'] =
        input.providerCall.estimatedCostUsd === null
          ? 'null'
          : input.providerCall.estimatedCostUsd.toFixed(6)
    }
    if (
      input.providerCall.externalInteractionId !== undefined &&
      input.providerCall.externalInteractionId !== null
    ) {
      rawHeaders['x-provider-external-interaction-id'] = input.providerCall.externalInteractionId
    }
  }

  const validated = v.parse(uploadImageCandidateHeadersSchema, rawHeaders)

  const wireHeaders: Record<string, string> = {
    'Content-Type': validMimeType,
    'X-Evidence-Sha256': validated['x-evidence-sha256'],
    'X-Target-Type': validated['x-target-type'],
    'X-Target-Id': validated['x-target-id'],
    'X-Image-Source': validated['x-image-source'],
    'X-Source-Url': validated['x-source-url'],
    'X-Attribution': validated['x-attribution'],
    'X-Image-Kind': validated['x-image-kind'],
    'X-Brand-Match-Status': validated['x-brand-match-status'],
  }

  if (validated['x-source-brand']) wireHeaders['X-Source-Brand'] = validated['x-source-brand']
  if (validated['x-run-id']) wireHeaders['X-Run-Id'] = validated['x-run-id']
  if (validated['x-revision-id']) wireHeaders['X-Revision-Id'] = validated['x-revision-id']
  if (validated['x-model-release-id']) {
    wireHeaders['X-Model-Release-Id'] = validated['x-model-release-id']
  }
  if (validated['x-provider-call-status']) {
    wireHeaders['X-Provider-Call-Status'] = validated['x-provider-call-status']
  }
  if (validated['x-provider-pricing-version']) {
    wireHeaders['X-Provider-Pricing-Version'] = validated['x-provider-pricing-version']
  }
  if (validated['x-provider-input-tokens']) {
    wireHeaders['X-Provider-Input-Tokens'] = validated['x-provider-input-tokens']
  }
  if (validated['x-provider-output-tokens']) {
    wireHeaders['X-Provider-Output-Tokens'] = validated['x-provider-output-tokens']
  }
  if (validated['x-provider-thinking-tokens']) {
    wireHeaders['X-Provider-Thinking-Tokens'] = validated['x-provider-thinking-tokens']
  }
  if (validated['x-provider-cached-input-tokens']) {
    wireHeaders['X-Provider-Cached-Input-Tokens'] = validated['x-provider-cached-input-tokens']
  }
  if (validated['x-provider-latency-ms']) {
    wireHeaders['X-Provider-Latency-Ms'] = validated['x-provider-latency-ms']
  }
  if (validated['x-provider-estimated-cost-usd']) {
    wireHeaders['X-Provider-Estimated-Cost-Usd'] = validated['x-provider-estimated-cost-usd']
  }
  if (validated['x-provider-external-interaction-id']) {
    wireHeaders['X-Provider-External-Interaction-Id'] =
      validated['x-provider-external-interaction-id']
  }

  return {
    contentType: validMimeType,
    headers: wireHeaders,
    sha256Hex: validated['x-evidence-sha256'],
  }
}

export function createV2InternalClient(options: InternalClientOptions): V2InternalClient {
  const discoveryClient = createInternalDiscoveryClient(options)
  const doFetch = createAuthedInternalFetch(options)

  return {
    ...discoveryClient,

    async getCampaignRevision(revisionId: string): Promise<InternalCampaignRevisionDetailResponse> {
      const validRevisionId = v.parse(uuidSchema, revisionId)
      const path = `/internal/v1/campaigns/revisions/${validRevisionId}`
      const res = await doFetch('GET', path, {})
      return parseValidatedJson(res, internalCampaignRevisionDetailResponseSchema, `GET ${path}`)
    },

    async getCampaignRevisionPageBytes(
      revisionId: string,
      pageNo: number
    ): Promise<FrozenPageBytesResponse> {
      const validRevisionId = v.parse(uuidSchema, revisionId)
      const validPageNo = assertPositivePageNo(pageNo)
      const path = `/internal/v1/campaigns/revisions/${validRevisionId}/pages/${validPageNo}/bytes`
      const endpoint = `GET ${path}`
      const res = await doFetch('GET', path, {})

      const shaParsed = v.safeParse(sha256HexSchema, res.headers.get('x-evidence-sha256'))
      if (!shaParsed.success) {
        throw new InternalApiError(
          res.status,
          'missing_or_invalid_sha256_header',
          endpoint,
          `${endpoint} response missing valid X-Evidence-Sha256 header`
        )
      }

      const rawContentType = res.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
      const mimeParsed = v.safeParse(evidenceMimeTypeSchema, rawContentType)
      if (!mimeParsed.success) {
        throw new InternalApiError(
          res.status,
          'invalid_content_type',
          endpoint,
          `${endpoint} returned unexpected Content-Type "${String(rawContentType)}"`
        )
      }

      const bytes = new Uint8Array(await res.arrayBuffer())
      const computedSha = sha256BytesHex(bytes)
      if (computedSha !== shaParsed.output) {
        throw new InternalApiError(
          res.status,
          'sha256_mismatch',
          endpoint,
          `${endpoint} SHA-256 mismatch: header=${shaParsed.output}, computed=${computedSha}`
        )
      }

      return {
        revisionId: validRevisionId,
        pageNo: validPageNo,
        sha256Hex: shaParsed.output,
        mimeType: mimeParsed.output,
        bytes,
      }
    },

    async registerReleases(body: RegisterReleasesRequest): Promise<RegisterReleasesResponse> {
      const validBody = v.parse(registerReleasesRequestSchema, body)
      const path = '/internal/v1/releases/register'
      const res = await doFetch('POST', path, {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(validBody),
      })
      return parseValidatedJson(res, registerReleasesResponseSchema, `POST ${path}`)
    },

    async ingestPageExtraction(
      revisionId: string,
      pageNo: number,
      idempotencyKey: string,
      body: IngestPageExtractionRequest
    ): Promise<IngestPageExtractionResponse> {
      const validRevisionId = v.parse(uuidSchema, revisionId)
      const validPageNo = assertPositivePageNo(pageNo)
      const validKey = v.parse(idempotencyKeySchema, idempotencyKey)
      const validBody = v.parse(ingestPageExtractionRequestSchema, body)
      const path = `/internal/v1/campaigns/revisions/${validRevisionId}/pages/${validPageNo}/extractions`
      const res = await doFetch('POST', path, {
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': validKey,
        },
        body: JSON.stringify(validBody),
      })
      return parseValidatedJson(res, ingestPageExtractionResponseSchema, `POST ${path}`)
    },

    async declareDiscoveredTiles(
      revisionId: string,
      body: DeclareDiscoveredTilesRequest
    ): Promise<DeclareDiscoveredTilesResponse> {
      const validRevisionId = v.parse(uuidSchema, revisionId)
      const validBody = v.parse(declareDiscoveredTilesRequestSchema, body)
      const path = `/internal/v1/campaigns/revisions/${validRevisionId}/tiles-declared`
      const res = await doFetch('POST', path, {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(validBody),
      })
      return parseValidatedJson(res, declareDiscoveredTilesResponseSchema, `POST ${path}`)
    },

    async recordCanonicalizations(
      idempotencyKey: string,
      body: RecordCanonicalizationsRequest
    ): Promise<RecordCanonicalizationsResponse> {
      const validKey = v.parse(idempotencyKeySchema, idempotencyKey)
      const validBody = v.parse(recordCanonicalizationsRequestSchema, body)
      const path = '/internal/v1/extraction-items/canonicalizations'
      const res = await doFetch('POST', path, {
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': validKey,
        },
        body: JSON.stringify(validBody),
      })
      return parseValidatedJson(res, recordCanonicalizationsResponseSchema, `POST ${path}`)
    },

    async recordCategorySuggestions(
      idempotencyKey: string,
      body: RecordCategorySuggestionsRequest
    ): Promise<RecordCategorySuggestionsResponse> {
      const validKey = v.parse(idempotencyKeySchema, idempotencyKey)
      const validBody = v.parse(recordCategorySuggestionsRequestSchema, body)
      const path = '/internal/v1/products/category-suggestions'
      const res = await doFetch('POST', path, {
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': validKey,
        },
        body: JSON.stringify(validBody),
      })
      return parseValidatedJson(res, recordCategorySuggestionsResponseSchema, `POST ${path}`)
    },

    async putProductImageCandidate(
      input: PutProductImageCandidateInput
    ): Promise<UploadImageCandidateResponse> {
      if (
        input.bytes.byteLength < MIN_PRODUCT_IMAGE_CANDIDATE_BYTES ||
        input.bytes.byteLength > MAX_PRODUCT_IMAGE_CANDIDATE_BYTES
      ) {
        throw new RangeError(
          `Product image candidate bytes (${input.bytes.byteLength}) outside [${MIN_PRODUCT_IMAGE_CANDIDATE_BYTES}, ${MAX_PRODUCT_IMAGE_CANDIDATE_BYTES}]`
        )
      }
      const { headers, sha256Hex } = buildImageCandidateWireHeaders(input)
      const computedSha = sha256BytesHex(input.bytes)
      if (computedSha !== sha256Hex) {
        throw new Error(
          `Product image candidate sha256 mismatch before upload: declared=${sha256Hex}, computed=${computedSha}`
        )
      }

      const path = '/internal/v1/products/image-candidates'
      const endpoint = `PUT ${path}`
      const res = await doFetch('PUT', path, {
        headers,
        body: Buffer.from(input.bytes),
      })
      const parsed = await parseValidatedJson(res, uploadImageCandidateResponseSchema, endpoint)
      if (parsed.sha256Hex !== sha256Hex) {
        throw new InternalApiError(
          res.status,
          'receipt_mismatch',
          endpoint,
          `${endpoint} returned mismatched sha256Hex receipt`
        )
      }
      return parsed
    },

    async quarantineRun(runId: string, body: QuarantineRunRequest): Promise<QuarantineRunResponse> {
      const validRunId = v.parse(uuidSchema, runId)
      const validBody = v.parse(quarantineRunRequestSchema, body)
      const path = `/internal/v1/runs/${validRunId}/quarantine`
      const res = await doFetch('POST', path, {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(validBody),
      })
      return parseValidatedJson(res, quarantineRunResponseSchema, `POST ${path}`)
    },

    async getPublicationBatch(batchId: string): Promise<InternalPublicationBatchResponse> {
      const validBatchId = v.parse(uuidSchema, batchId)
      const path = `/internal/v1/publication-batches/${validBatchId}`
      const res = await doFetch('GET', path, {})
      return parseValidatedJson(res, internalPublicationBatchResponseSchema, `GET ${path}`)
    },

    async commitPublicationBatch(
      batchId: string,
      idempotencyKey: string,
      body: CommitPublicationBatchRequest
    ): Promise<CommitPublicationBatchResponse> {
      const validBatchId = v.parse(uuidSchema, batchId)
      const validKey = v.parse(idempotencyKeySchema, idempotencyKey)
      const validBody = v.parse(commitPublicationBatchRequestSchema, body)
      const path = `/internal/v1/publication-batches/${validBatchId}/commit`
      const res = await doFetch('POST', path, {
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': validKey,
        },
        body: JSON.stringify(validBody),
      })
      return parseValidatedJson(res, commitPublicationBatchResponseSchema, `POST ${path}`)
    },

    async autoPublishRevision(
      revisionId: string,
      idempotencyKey: string,
      body: AutoPublishRevisionRequest = {}
    ): Promise<AutoPublishRevisionResponse> {
      const validRevisionId = v.parse(uuidSchema, revisionId)
      const validKey = v.parse(idempotencyKeySchema, idempotencyKey)
      const validBody = v.parse(autoPublishRevisionRequestSchema, body)
      const path = `/internal/v1/campaigns/revisions/${validRevisionId}/auto-publish`
      const res = await doFetch('POST', path, {
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': validKey,
        },
        body: JSON.stringify(validBody),
      })
      return parseValidatedJson(res, autoPublishRevisionResponseSchema, `POST ${path}`)
    },
  }
}
