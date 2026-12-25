// Producer-side parity check for the vendored v2 internal wire contract
// (@rumaq/contract-v2): every fixture in contract-v2/fixtures/internal/*.json
// parses with its exported Valibot schema, no fixture is orphaned, and tampered
// payloads are rejected.

import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vite-plus/test'
import * as v from 'valibot'

import {
  MAX_EVIDENCE_PAGE_BYTES,
  MAX_PRODUCT_IMAGE_CANDIDATE_BYTES,
  MIN_PRODUCT_IMAGE_CANDIDATE_BYTES,
  advanceRunRequestSchema,
  advanceRunResponseSchema,
  appendRunEventRequestSchema,
  appendRunEventResponseSchema,
  autoPublishRevisionRequestSchema,
  autoPublishRevisionResponseSchema,
  capturePageHeadersSchema,
  capturePageResponseSchema,
  commitPublicationBatchRequestSchema,
  commitPublicationBatchResponseSchema,
  declareDiscoveredTilesRequestSchema,
  declareDiscoveredTilesResponseSchema,
  discoverySentinelCodeSchema,
  errorBodySchema,
  ingestPageExtractionRequestSchema,
  ingestPageExtractionResponseSchema,
  ingestRunRequestSchema,
  ingestRunResponseSchema,
  internalCampaignRevisionDetailResponseSchema,
  internalPublicationBatchResponseSchema,
  internalSourceResponseSchema,
  internalSourceRevisionsResponseSchema,
  quarantineRunRequestSchema,
  quarantineRunResponseSchema,
  recordCanonicalizationsRequestSchema,
  recordCanonicalizationsResponseSchema,
  recordCategorySuggestionsRequestSchema,
  recordCategorySuggestionsResponseSchema,
  registerCampaignRevisionRequestSchema,
  registerCampaignRevisionResponseSchema,
  registerReleasesRequestSchema,
  registerReleasesResponseSchema,
  revisionCoverageRequestSchema,
  revisionCoverageResponseSchema,
  runEventTypeSchema,
  uploadImageCandidateHeadersSchema,
  uploadImageCandidateResponseSchema,
  type AppendRunEventRequest,
  type CapturePageHeaders,
  type IngestRunRequest,
  type MarkRevisionBlockedRequest,
  type RegisterCampaignRevisionRequest,
  type UploadImageCandidateHeaders,
} from '@rumaq/contract-v2'

const FIXTURES_DIR = fileURLToPath(
  new URL('../../../../contract-v2/fixtures/internal', import.meta.url)
)

const FIXTURE_SCHEMAS = {
  'ingest-run-request.json': ingestRunRequestSchema,
  'ingest-run-response.json': ingestRunResponseSchema,
  'advance-run-request.json': advanceRunRequestSchema,
  'advance-run-response.json': advanceRunResponseSchema,
  'source-response.json': internalSourceResponseSchema,
  'source-revisions-response.json': internalSourceRevisionsResponseSchema,
  'append-run-event-request.json': appendRunEventRequestSchema,
  'append-run-event-phase5-request.json': appendRunEventRequestSchema,
  'append-run-event-response.json': appendRunEventResponseSchema,
  'register-revision-request.json': registerCampaignRevisionRequestSchema,
  'register-revision-response.json': registerCampaignRevisionResponseSchema,
  'capture-page-headers.json': capturePageHeadersSchema,
  'capture-page-response.json': capturePageResponseSchema,
  'coverage-confirm-request.json': revisionCoverageRequestSchema,
  'coverage-block-request.json': revisionCoverageRequestSchema,
  'coverage-response.json': revisionCoverageResponseSchema,
  'revision-detail-response.json': internalCampaignRevisionDetailResponseSchema,
  'register-releases-request.json': registerReleasesRequestSchema,
  'register-releases-response.json': registerReleasesResponseSchema,
  'ingest-extraction-request.json': ingestPageExtractionRequestSchema,
  'ingest-extraction-response.json': ingestPageExtractionResponseSchema,
  'declare-tiles-request.json': declareDiscoveredTilesRequestSchema,
  'declare-tiles-response.json': declareDiscoveredTilesResponseSchema,
  'canonicalizations-request.json': recordCanonicalizationsRequestSchema,
  'canonicalizations-response.json': recordCanonicalizationsResponseSchema,
  'category-suggestions-request.json': recordCategorySuggestionsRequestSchema,
  'category-suggestions-response.json': recordCategorySuggestionsResponseSchema,
  'category-suggestions-multimodal-request.json': recordCategorySuggestionsRequestSchema,
  'category-suggestions-multimodal-response.json': recordCategorySuggestionsResponseSchema,
  'upload-image-candidate-headers.json': uploadImageCandidateHeadersSchema,
  'upload-image-candidate-response.json': uploadImageCandidateResponseSchema,
  'quarantine-run-request.json': quarantineRunRequestSchema,
  'quarantine-run-response.json': quarantineRunResponseSchema,
  'publication-batch-response.json': internalPublicationBatchResponseSchema,
  'commit-publication-batch-request.json': commitPublicationBatchRequestSchema,
  'commit-publication-batch-response.json': commitPublicationBatchResponseSchema,
  'auto-publish-revision-request.json': autoPublishRevisionRequestSchema,
  'auto-publish-revision-response.json': autoPublishRevisionResponseSchema,
  'error-body.json': errorBodySchema,
} as const

type FixtureName = keyof typeof FIXTURE_SCHEMAS

function readFixture(name: FixtureName): unknown {
  return JSON.parse(readFileSync(join(FIXTURES_DIR, name), 'utf8'))
}

describe('vendored contract-v2 internal wire fixtures', () => {
  it('validates every vendored fixture against its exported Valibot schema', () => {
    for (const [name, schema] of Object.entries(FIXTURE_SCHEMAS)) {
      const parsed = v.safeParse(schema, readFixture(name as FixtureName))
      expect({ fixture: name, ok: parsed.success }).toEqual({ fixture: name, ok: true })
    }
  })

  it('accounts for every JSON fixture file on disk with zero orphans', () => {
    const onDisk = readdirSync(FIXTURES_DIR)
      .filter((name) => name.endsWith('.json'))
      .sort()
    expect(onDisk).toEqual(Object.keys(FIXTURE_SCHEMAS).sort())
  })

  it('rejects tampered ingest run requests and responses', () => {
    const base = readFixture('ingest-run-request.json') as IngestRunRequest
    expect(v.safeParse(ingestRunRequestSchema, { ...base, extra: true }).success).toBe(false)
    expect(v.safeParse(ingestRunRequestSchema, { ...base, commandKind: 'scrape' }).success).toBe(
      false
    )
    expect(v.safeParse(ingestRunRequestSchema, { commandKind: base.commandKind }).success).toBe(
      false
    )
    const response = readFixture('ingest-run-response.json') as Record<string, unknown>
    expect(v.safeParse(ingestRunResponseSchema, { ...response, status: 'failed' }).success).toBe(
      false
    )
  })

  it('rejects tampered advance run requests and responses', () => {
    const advance = readFixture('advance-run-request.json') as { to: string }
    expect(v.safeParse(advanceRunRequestSchema, { to: advance.to, extra: 1 }).success).toBe(false)
    expect(v.safeParse(advanceRunRequestSchema, { to: 'done' }).success).toBe(false)
    const response = readFixture('advance-run-response.json') as { runId: string; status: string }
    expect(
      v.safeParse(advanceRunResponseSchema, { runId: response.runId, status: 'done' }).success
    ).toBe(false)
  })

  it('rejects tampered discovery event requests and responses', () => {
    const base = readFixture('append-run-event-request.json') as AppendRunEventRequest
    expect(v.safeParse(appendRunEventRequestSchema, { ...base, extra: 1 }).success).toBe(false)
    expect(
      v.safeParse(appendRunEventRequestSchema, { ...base, eventType: 'run.bogus' }).success
    ).toBe(false)
    expect(
      v.safeParse(appendRunEventResponseSchema, {
        ...(readFixture('append-run-event-response.json') as Record<string, unknown>),
        seq: 0,
      }).success
    ).toBe(false)
  })

  it('rejects tampered source responses and unknown sentinel codes', () => {
    const base = readFixture('source-response.json') as Record<string, unknown>
    expect(
      v.safeParse(internalSourceResponseSchema, { ...base, storeCode: 'Bad_Code' }).success
    ).toBe(false)
    expect(v.safeParse(internalSourceResponseSchema, { ...base, runMode: 'always' }).success).toBe(
      false
    )
    expect(discoverySentinelCodeSchema.options).toHaveLength(11)
    expect(v.safeParse(discoverySentinelCodeSchema, 'unknown_sentinel').success).toBe(false)
  })

  it('rejects tampered revision registration requests and responses', () => {
    const base = readFixture('register-revision-request.json') as RegisterCampaignRevisionRequest
    expect(
      v.safeParse(registerCampaignRevisionRequestSchema, { ...base, extra: true }).success
    ).toBe(false)
    expect(
      v.safeParse(registerCampaignRevisionRequestSchema, { ...base, discoveredPages: 0 }).success
    ).toBe(false)
    expect(
      v.safeParse(registerCampaignRevisionRequestSchema, { ...base, title: '   ' }).success
    ).toBe(false)
    expect(
      v.safeParse(registerCampaignRevisionRequestSchema, { ...base, sourceCampaignRef: '   ' })
        .success
    ).toBe(false)
    expect(
      v.safeParse(registerCampaignRevisionRequestSchema, { ...base, manifestSha256Hex: 'abcd' })
        .success
    ).toBe(false)
    expect(
      v.safeParse(registerCampaignRevisionRequestSchema, {
        ...base,
        validDuring: { lower: '12-03-2026', upper: '2026-12-10' },
      }).success
    ).toBe(false)
    expect(
      v.safeParse(registerCampaignRevisionResponseSchema, {
        ...(readFixture('register-revision-response.json') as Record<string, unknown>),
        coverageState: 'complete',
      }).success
    ).toBe(false)
  })

  it('rejects tampered capture-page headers and responses and enforces 10 MiB constant', () => {
    expect(MAX_EVIDENCE_PAGE_BYTES).toBe(10 * 1024 * 1024)
    const headers = readFixture('capture-page-headers.json') as CapturePageHeaders
    expect(v.safeParse(capturePageHeadersSchema, { ...headers, extra: 'x' }).success).toBe(false)
    expect(
      v.safeParse(capturePageHeadersSchema, { ...headers, 'content-type': 'image/gif' }).success
    ).toBe(false)
    expect(
      v.safeParse(capturePageHeadersSchema, {
        ...headers,
        'x-evidence-source-url': 'http://insecure.example.com/page.jpg',
      }).success
    ).toBe(false)
    expect(
      v.safeParse(capturePageHeadersSchema, { ...headers, 'x-evidence-sha256': 'bad' }).success
    ).toBe(false)
    expect(
      v.safeParse(capturePageResponseSchema, {
        ...(readFixture('capture-page-response.json') as Record<string, unknown>),
        outcome: 'deleted',
      }).success
    ).toBe(false)
  })

  it('rejects tampered coverage requests and responses', () => {
    const confirm = readFixture('coverage-confirm-request.json') as Record<string, unknown>
    expect(v.safeParse(revisionCoverageRequestSchema, { ...confirm, extra: true }).success).toBe(
      false
    )
    const block = readFixture('coverage-block-request.json') as MarkRevisionBlockedRequest
    expect(v.safeParse(revisionCoverageRequestSchema, { ...block, to: 'complete' }).success).toBe(
      false
    )
    expect(
      v.safeParse(revisionCoverageRequestSchema, { ...block, reasonCode: 'invented_code' }).success
    ).toBe(false)
    expect(
      v.safeParse(revisionCoverageResponseSchema, {
        ...(readFixture('coverage-response.json') as Record<string, unknown>),
        discoveredPages: 0,
      }).success
    ).toBe(false)
  })

  it('validates errorBodySchema and rejects non-string errors', () => {
    expect(v.safeParse(errorBodySchema, { error: 'bad_request' }).success).toBe(true)
    expect(v.safeParse(errorBodySchema, { error: 400 }).success).toBe(false)
    expect(v.safeParse(errorBodySchema, { error: 'bad_request', detail: 'x' }).success).toBe(true)
  })

  it('enforces Phase 5 wire bounds and rejects tampered Phase 5 payloads', () => {
    expect(MIN_PRODUCT_IMAGE_CANDIDATE_BYTES).toBe(2 * 1024)
    expect(MAX_PRODUCT_IMAGE_CANDIDATE_BYTES).toBe(5 * 1024 * 1024)
    expect(runEventTypeSchema.options).toContain('extraction.page_succeeded')
    expect(runEventTypeSchema.options).toContain('spool.quarantined')

    const imgHeaders = readFixture(
      'upload-image-candidate-headers.json'
    ) as UploadImageCandidateHeaders
    expect(
      v.safeParse(uploadImageCandidateHeadersSchema, {
        ...imgHeaders,
        'x-source-url': 'http://insecure.example.com/img.png',
      }).success
    ).toBe(false)
    expect(
      v.safeParse(uploadImageCandidateHeadersSchema, {
        ...imgHeaders,
        'x-image-kind': 'brochure_crop',
      }).success
    ).toBe(false)
    expect(
      v.safeParse(uploadImageCandidateHeadersSchema, {
        ...imgHeaders,
        'x-brand-match-status': 'guessed',
      }).success
    ).toBe(false)

    const imgResponse = readFixture('upload-image-candidate-response.json') as Record<
      string,
      unknown
    >
    expect(
      v.safeParse(uploadImageCandidateResponseSchema, { ...imgResponse, width: 199 }).success
    ).toBe(false)
    expect(
      v.safeParse(uploadImageCandidateResponseSchema, { ...imgResponse, height: 4097 }).success
    ).toBe(false)

    expect(runEventTypeSchema.options).toContain('enrichment.canonicalized')
    const canonReq = readFixture('canonicalizations-request.json') as Record<string, unknown>
    expect(
      v.safeParse(recordCanonicalizationsRequestSchema, { ...canonReq, extraField: 1 }).success
    ).toBe(false)
    const mmCatReq = readFixture('category-suggestions-multimodal-request.json') as Record<
      string,
      unknown
    >
    expect(
      v.safeParse(recordCategorySuggestionsRequestSchema, { ...mmCatReq, extraField: 1 }).success
    ).toBe(false)

    const autoPubReq = readFixture('auto-publish-revision-request.json') as Record<string, unknown>
    expect(
      v.safeParse(autoPublishRevisionRequestSchema, { ...autoPubReq, extraField: 1 }).success
    ).toBe(false)
    expect(v.safeParse(autoPublishRevisionRequestSchema, { maxTasks: 0 }).success).toBe(false)
    expect(v.safeParse(autoPublishRevisionRequestSchema, { maxTasks: 201 }).success).toBe(false)

    const autoPubRes = readFixture('auto-publish-revision-response.json') as Record<string, unknown>
    expect(
      v.safeParse(autoPublishRevisionResponseSchema, { ...autoPubRes, remainingCount: -1 }).success
    ).toBe(false)
  })
})
