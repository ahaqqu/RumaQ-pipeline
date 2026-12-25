// Strict typed client for RumaQ loopback /internal/v1/* discovery routes.
// Validates every request and response against @rumaq/contract-v2 schemas.

import * as v from 'valibot'
import {
  advanceRunRequestSchema,
  advanceRunResponseSchema,
  appendRunEventRequestSchema,
  appendRunEventResponseSchema,
  capturePageHeadersSchema,
  capturePageResponseSchema,
  errorBodySchema,
  idempotencyKeySchema,
  ingestRunRequestSchema,
  ingestRunResponseSchema,
  internalSourceResponseSchema,
  internalSourceRevisionsResponseSchema,
  registerCampaignRevisionRequestSchema,
  registerCampaignRevisionResponseSchema,
  revisionCoverageRequestSchema,
  revisionCoverageResponseSchema,
  storeCodeSchema,
  uuidSchema,
  type AdvanceRunResponse,
  type AppendRunEventRequest,
  type AppendRunEventResponse,
  type CapturePageResponse,
  type EvidenceMimeType,
  type IngestRunRequest,
  type IngestRunResponse,
  type InternalSourceResponse,
  type InternalSourceRevisionsResponse,
  type RegisterCampaignRevisionRequest,
  type RegisterCampaignRevisionResponse,
  type RevisionCoverageRequest,
  type RevisionCoverageResponse,
  type RunState,
} from '@rumaq/contract-v2'
import type { FetchLike } from '../fetch/plain.js'

export const DEFAULT_V2_INGEST_URL = 'http://127.0.0.1:8095'
const DEFAULT_API_TIMEOUT_MS = 30_000

export class InternalApiError extends Error {
  readonly status: number
  readonly errorCode: string
  readonly endpoint: string

  constructor(status: number, errorCode: string, endpoint: string, message?: string) {
    super(message ?? `${endpoint} failed with HTTP ${status} (${errorCode})`)
    this.name = 'InternalApiError'
    this.status = status
    this.errorCode = errorCode
    this.endpoint = endpoint
  }
}

export interface InternalClientOptions {
  baseUrl: string
  token: string
  fetch?: FetchLike
  timeoutMs?: number
}

export interface InternalDiscoveryClient {
  getSource(storeCode: string): Promise<InternalSourceResponse>
  listSourceRevisions(storeCode: string): Promise<InternalSourceRevisionsResponse>
  ingestRun(idempotencyKey: string, body: IngestRunRequest): Promise<IngestRunResponse>
  advanceRunState(runId: string, to: RunState): Promise<AdvanceRunResponse>
  appendRunEvent(runId: string, body: AppendRunEventRequest): Promise<AppendRunEventResponse>
  registerCampaignRevision(
    idempotencyKey: string,
    body: RegisterCampaignRevisionRequest
  ): Promise<RegisterCampaignRevisionResponse>
  putCampaignRevisionPage(input: {
    revisionId: string
    pageNo: number
    bytes: Uint8Array
    mimeType: EvidenceMimeType
    sha256Hex: string
    sourceUrl: string
    attribution: string
    runId: string
  }): Promise<CapturePageResponse>
  postRevisionCoverage(
    revisionId: string,
    body: RevisionCoverageRequest
  ): Promise<RevisionCoverageResponse>
}

async function parseErrorCode(response: Response): Promise<string> {
  try {
    const raw = (await response.json()) as unknown
    const parsed = v.safeParse(errorBodySchema, raw)
    if (parsed.success) return parsed.output.error
  } catch {
    // Non-JSON error body falls back to HTTP status string.
  }
  return `http_${response.status}`
}

export async function parseValidatedJson<
  TSchema extends v.BaseSchema<unknown, unknown, v.BaseIssue<unknown>>,
>(response: Response, schema: TSchema, endpoint: string): Promise<v.InferOutput<TSchema>> {
  let raw: unknown
  try {
    raw = await response.json()
  } catch (cause) {
    throw new InternalApiError(
      response.status,
      'invalid_json',
      endpoint,
      `${endpoint} returned invalid JSON: ${String(cause)}`
    )
  }
  const parsed = v.safeParse(schema, raw)
  if (!parsed.success) {
    throw new InternalApiError(
      response.status,
      'contract_mismatch',
      endpoint,
      `${endpoint} response failed contract-v2 validation`
    )
  }
  return parsed.output
}

export function createAuthedInternalFetch(
  options: InternalClientOptions
): (
  method: string,
  pathSuffix: string,
  init: { headers?: Record<string, string>; body?: BodyInit }
) => Promise<Response> {
  const baseUrl = options.baseUrl.trim().replace(/\/+$/, '')
  const token = options.token.trim()
  if (!baseUrl) {
    throw new Error('InternalDiscoveryClient requires a non-empty baseUrl')
  }
  if (!token) {
    throw new Error('InternalDiscoveryClient requires a non-empty bearer token')
  }
  // Validate base URL syntax up front.
  new URL(baseUrl)

  const fetchFn = options.fetch ?? fetch
  const timeoutMs = options.timeoutMs ?? DEFAULT_API_TIMEOUT_MS

  return async (
    method: string,
    pathSuffix: string,
    init: { headers?: Record<string, string>; body?: BodyInit }
  ): Promise<Response> => {
    const url = `${baseUrl}${pathSuffix}`
    const response = await fetchFn(url, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(init.headers ?? {}),
      },
      ...(init.body !== undefined ? { body: init.body } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) {
      const errorCode = await parseErrorCode(response)
      throw new InternalApiError(response.status, errorCode, `${method} ${pathSuffix}`)
    }
    return response
  }
}

export function createInternalDiscoveryClient(
  options: InternalClientOptions
): InternalDiscoveryClient {
  const doFetch = createAuthedInternalFetch(options)

  return {
    async getSource(storeCode: string): Promise<InternalSourceResponse> {
      const validStoreCode = v.parse(storeCodeSchema, storeCode)
      const endpoint = `GET /internal/v1/sources/${validStoreCode}`
      const res = await doFetch('GET', `/internal/v1/sources/${validStoreCode}`, {})
      return parseValidatedJson(res, internalSourceResponseSchema, endpoint)
    },

    async listSourceRevisions(storeCode: string): Promise<InternalSourceRevisionsResponse> {
      const validStoreCode = v.parse(storeCodeSchema, storeCode)
      const endpoint = `GET /internal/v1/sources/${validStoreCode}/revisions`
      const res = await doFetch('GET', `/internal/v1/sources/${validStoreCode}/revisions`, {})
      return parseValidatedJson(res, internalSourceRevisionsResponseSchema, endpoint)
    },

    async ingestRun(idempotencyKey: string, body: IngestRunRequest): Promise<IngestRunResponse> {
      const validKey = v.parse(idempotencyKeySchema, idempotencyKey)
      const validBody = v.parse(ingestRunRequestSchema, body)
      const endpoint = 'POST /internal/v1/runs'
      const res = await doFetch('POST', '/internal/v1/runs', {
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': validKey,
        },
        body: JSON.stringify(validBody),
      })
      return parseValidatedJson(res, ingestRunResponseSchema, endpoint)
    },

    async advanceRunState(runId: string, to: RunState): Promise<AdvanceRunResponse> {
      const validRunId = v.parse(uuidSchema, runId)
      const validBody = v.parse(advanceRunRequestSchema, { to })
      const endpoint = `POST /internal/v1/runs/${validRunId}/state`
      const res = await doFetch('POST', `/internal/v1/runs/${validRunId}/state`, {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(validBody),
      })
      return parseValidatedJson(res, advanceRunResponseSchema, endpoint)
    },

    async appendRunEvent(
      runId: string,
      body: AppendRunEventRequest
    ): Promise<AppendRunEventResponse> {
      const validRunId = v.parse(uuidSchema, runId)
      const validBody = v.parse(appendRunEventRequestSchema, body)
      const endpoint = `POST /internal/v1/runs/${validRunId}/events`
      const res = await doFetch('POST', `/internal/v1/runs/${validRunId}/events`, {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(validBody),
      })
      return parseValidatedJson(res, appendRunEventResponseSchema, endpoint)
    },

    async registerCampaignRevision(
      idempotencyKey: string,
      body: RegisterCampaignRevisionRequest
    ): Promise<RegisterCampaignRevisionResponse> {
      const validKey = v.parse(idempotencyKeySchema, idempotencyKey)
      const validBody = v.parse(registerCampaignRevisionRequestSchema, body)
      const endpoint = 'POST /internal/v1/campaigns/revisions'
      const res = await doFetch('POST', '/internal/v1/campaigns/revisions', {
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': validKey,
        },
        body: JSON.stringify(validBody),
      })
      return parseValidatedJson(res, registerCampaignRevisionResponseSchema, endpoint)
    },

    async putCampaignRevisionPage(input): Promise<CapturePageResponse> {
      const validRevisionId = v.parse(uuidSchema, input.revisionId)
      if (!Number.isInteger(input.pageNo) || input.pageNo < 1) {
        throw new RangeError(`pageNo must be a positive integer, got ${input.pageNo}`)
      }
      const validHeaders = v.parse(capturePageHeadersSchema, {
        'content-type': input.mimeType,
        'x-evidence-sha256': input.sha256Hex,
        'x-evidence-source-url': input.sourceUrl,
        'x-evidence-attribution': input.attribution,
        'x-run-id': input.runId,
      })
      const endpoint = `PUT /internal/v1/campaigns/revisions/${validRevisionId}/pages/${input.pageNo}`
      const res = await doFetch(
        'PUT',
        `/internal/v1/campaigns/revisions/${validRevisionId}/pages/${input.pageNo}`,
        {
          headers: {
            'Content-Type': validHeaders['content-type'],
            'X-Evidence-Sha256': validHeaders['x-evidence-sha256'],
            'X-Evidence-Source-Url': validHeaders['x-evidence-source-url'],
            'X-Evidence-Attribution': validHeaders['x-evidence-attribution'],
            'X-Run-Id': validHeaders['x-run-id'],
          },
          body: Buffer.from(input.bytes),
        }
      )
      const parsed = await parseValidatedJson(res, capturePageResponseSchema, endpoint)
      if (
        parsed.revisionId !== validRevisionId ||
        parsed.pageNo !== input.pageNo ||
        parsed.sha256Hex !== input.sha256Hex
      ) {
        throw new InternalApiError(
          res.status,
          'receipt_mismatch',
          endpoint,
          `${endpoint} returned mismatched page receipt`
        )
      }
      return parsed
    },

    async postRevisionCoverage(
      revisionId: string,
      body: RevisionCoverageRequest
    ): Promise<RevisionCoverageResponse> {
      const validRevisionId = v.parse(uuidSchema, revisionId)
      const validBody = v.parse(revisionCoverageRequestSchema, body)
      const endpoint = `POST /internal/v1/campaigns/revisions/${validRevisionId}/coverage`
      const res = await doFetch(
        'POST',
        `/internal/v1/campaigns/revisions/${validRevisionId}/coverage`,
        {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(validBody),
        }
      )
      return parseValidatedJson(res, revisionCoverageResponseSchema, endpoint)
    },
  }
}
