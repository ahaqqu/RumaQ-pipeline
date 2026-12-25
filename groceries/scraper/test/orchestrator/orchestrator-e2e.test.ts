// Comprehensive offline E2E mock-server replay test ($0 paid AI calls) covering:
// 1. Full `discover -> extract -> reprocess -> publish` lifecycle
// 2. `--confirm-paid` fail-closed exit code 2 before ANY paid or network call
// 3. `--dry-run` cost preview with zero paid calls
// 4. Checkpoint `--run-id` resume with 0 duplicate paid OCR/decision/enrichment calls
// 5. Atomic `pages/page-NN.raw.json` + `.sha256` persistence BEFORE schema parsing
//    (including `GoogleAiProviderError` `INVALID_JSON` / `SCHEMA_VALIDATION_FAILED`)
// 6. Corrupt-spool SHA-256 / JSON / schema fail-closed quarantine -> `v2-quarantine/` + `/quarantine` POST + non-zero exit
// 7. `--skip-image-enrichment`, `--max-image-grounding-calls`, `--max-calls`, `--max-spend-usd`
// 8. CLI subprocess `main.ts` verification for exit code 2 and zero-AI-key `publish`

import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { Effect } from 'effect'
import jpeg from 'jpeg-js'
import { afterEach, describe, expect, it } from 'vite-plus/test'
import * as v from 'valibot'

import {
  appendRunEventRequestSchema,
  autoPublishRevisionRequestSchema,
  commitPublicationBatchRequestSchema,
  declareDiscoveredTilesRequestSchema,
  ingestPageExtractionRequestSchema,
  ingestRunRequestSchema,
  quarantineRunRequestSchema,
  recordCanonicalizationsRequestSchema,
  recordCategorySuggestionsRequestSchema,
  registerCampaignRevisionRequestSchema,
  registerReleasesRequestSchema,
  revisionCoverageRequestSchema,
  type InternalSourceResponse,
  type PublicationState,
} from '@rumaq/contract-v2'
import { GoogleAiProviderError } from '../../src/ai/google-ai-studio.js'
import {
  BudgetExceededError,
  type CanonicalizationProvider,
  type DecisionProvider,
  type ExtractedPagePayload,
  type ExtractionProvider,
} from '../../src/ai/ports.js'
import { runDiscover } from '../../src/discovery/run-discover.js'
import {
  SUPERINDO_KATALOG_URL,
  SUPERINDO_KORAN_URL,
  SUPERINDO_STORE_CODE,
} from '../../src/discovery/superindo-v2.js'
import {
  buildOpenFoodFactsSearchUrl,
  createOpenFoodFactsClient,
  type OpenFoodFactsClient,
} from '../../src/enrichment/open-food-facts.js'
import type { ImageGroundingProvider } from '../../src/enrichment/gemini-grounding.js'
import type { PlainFetcher } from '../../src/fetch/plain.js'
import { runEnrichImages, runEnrichImagesCli } from '../../src/orchestrator/run-enrich-images.js'
import {
  buildWireParsedPayload,
  ConfirmPaidRequiredError,
  ExtractionPageFailedError,
  extractRevisionContext,
  runExtractCli,
  runExtractOrReprocess,
  runReprocessCli,
} from '../../src/orchestrator/run-extract.js'
import {
  PublishPreflightError,
  runPublish,
  runPublishCli,
} from '../../src/orchestrator/run-publish.js'
import {
  checkpointPath,
  enrichmentJsonSpoolPath,
  enrichmentShaSpoolPath,
  loadAndVerifyRunSpool,
  pageRawSpoolPath,
  pageShaSpoolPath,
  quarantineRunDir,
  saveSpoolCheckpoint,
  sha256TextHex,
  SpoolQuarantineError,
  writeSpooledEnrichment,
} from '../../src/orchestrator/spool.js'
import { loadSuperindoHtmlFixture, makeSyntheticJpeg } from '../discovery/fixtures.js'

const SCRAPER_ROOT = fileURLToPath(new URL('../..', import.meta.url))
const tempDirs: string[] = []
const activeServers: Server[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const server = activeServers.pop()!
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeUuid(n: number): string {
  return `01930000-0000-7000-8000-${String(n).padStart(12, '0')}`
}

function sha256Hex(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex')
}

function makePngBytes(width = 400, height = 400, sizeBytes = 4096): Uint8Array {
  const buf = new Uint8Array(sizeBytes).fill(0x2a)
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
  buf.set([0x00, 0x00, 0x00, 0x0d], 8)
  buf.set([0x49, 0x48, 0x44, 0x52], 12)
  const view = new DataView(buf.buffer)
  view.setUint32(16, width, false)
  view.setUint32(20, height, false)
  return buf
}

async function readRawBody(req: IncomingMessage): Promise<Uint8Array> {
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return new Uint8Array(Buffer.concat(chunks))
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

interface MockServerState {
  requests: Array<{ method: string; url: string }>
  runs: Map<
    string,
    {
      commandKind: string
      status: string
      quarantined: boolean
      quarantines: Array<Record<string, unknown>>
      events: Array<{ seq: number; eventType: string; payload: unknown }>
    }
  >
  revisions: Map<
    string,
    {
      revisionId: string
      campaignId: string
      storeSourceId: string
      sourceCampaignRef: string
      revisionNo: number
      title: string | null
      coverageState: 'discovered' | 'capturing' | 'complete' | 'coverage_failed' | 'review_required'
      discoveredPages: number
      discoveredTiles: number | null
      validDuring: { lower: string; upper: string } | null
      manifest: Record<string, unknown>
      version: number
      pages: Map<
        number,
        {
          pageId: string
          pageNo: number
          sha256Hex: string
          mimeType: 'image/jpeg' | 'image/png' | 'image/webp'
          bytes: Uint8Array
        }
      >
      extractedPageNos: Set<number>
      extractions: Array<Record<string, unknown>>
    }
  >
  categorySuggestions: Array<Record<string, unknown>>
  canonicalizations: Array<Record<string, unknown>>
  imageCandidates: Array<{
    headers: Record<string, string | string[] | undefined>
    sizeBytes: number
  }>
  batches: Map<
    string,
    {
      batchId: string
      state: PublicationState
      manifestHashHex: string
      approvedBy: string | null
      approvedAt: string | null
      publishedAt: string | null
      version: number
      itemCounts: { total: number; publish: number; withdraw: number }
    }
  >
  releases: {
    promptVersions: Map<string, string>
    modelReleases: Map<string, string>
    pipelineReleases: Map<string, string>
  }
  failNextExtractionCall?: boolean
  matchedExistingProductId?: string
  autoPublishCalls: Array<{
    revisionId: string
    idempotencyKey: string
    body: { maxTasks?: number }
  }>
  autoPublishHandler?: (input: {
    revisionId: string
    idempotencyKey: string
    body: { maxTasks?: number }
    callNo: number
  }) => { status: number; body: Record<string, unknown> }
}

async function startMockV2Server(
  token: string
): Promise<{ baseUrl: string; state: MockServerState }> {
  let uuidSeq = 1000
  const nextUuid = () => makeUuid(++uuidSeq)

  const state: MockServerState = {
    requests: [],
    runs: new Map(),
    revisions: new Map(),
    categorySuggestions: [],
    canonicalizations: [],
    imageCandidates: [],
    batches: new Map(),
    autoPublishCalls: [],
    releases: {
      promptVersions: new Map(),
      modelReleases: new Map(),
      pipelineReleases: new Map(),
    },
  }

  const sourceFixture: InternalSourceResponse = {
    storeSourceId: makeUuid(201),
    storeCode: SUPERINDO_STORE_CODE,
    name: 'Superindo (Jabodetabek-Palembang)',
    pluginSlug: 'superindo',
    retailerId: makeUuid(1),
    retailerSlug: 'superindo',
    retailerName: 'Superindo',
    regionId: makeUuid(101),
    regionCode: 'jabodetabek-palembang',
    regionName: 'Jabodetabek-Palembang',
    runMode: 'manual_only',
    publicVisibility: 'hidden',
    certificationState: 'uncertified',
    runnable: true,
    version: 1,
  }

  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      return sendJson(res, 401, { error: 'unauthorized' })
    }
    const method = req.method ?? 'GET'
    const url = (req.url ?? '').split('?')[0]!
    state.requests.push({ method, url })

    if (method === 'GET' && url === `/internal/v1/sources/${SUPERINDO_STORE_CODE}`) {
      return sendJson(res, 200, sourceFixture)
    }

    if (method === 'POST' && url === '/internal/v1/runs') {
      const body = v.parse(
        ingestRunRequestSchema,
        JSON.parse(Buffer.from(await readRawBody(req)).toString('utf8'))
      )
      const runId = nextUuid()
      state.runs.set(runId, {
        commandKind: body.commandKind,
        status: 'queued',
        quarantined: false,
        quarantines: [],
        events: [],
      })
      return sendJson(res, 201, { runId, status: 'queued' })
    }

    const stateMatch = /^\/internal\/v1\/runs\/([^/]+)\/state$/.exec(url)
    if (method === 'POST' && stateMatch) {
      const run = state.runs.get(stateMatch[1]!)
      if (!run) return sendJson(res, 404, { error: 'not_found' })
      if (run.quarantined) return sendJson(res, 409, { error: 'run_quarantined' })
      const body = JSON.parse(Buffer.from(await readRawBody(req)).toString('utf8')) as {
        to: string
      }
      run.status = body.to
      return sendJson(res, 200, { runId: stateMatch[1]!, status: body.to })
    }

    const eventsMatch = /^\/internal\/v1\/runs\/([^/]+)\/events$/.exec(url)
    if (method === 'POST' && eventsMatch) {
      const run = state.runs.get(eventsMatch[1]!)
      if (!run) return sendJson(res, 404, { error: 'not_found' })
      if (run.quarantined) return sendJson(res, 409, { error: 'run_quarantined' })
      const body = v.parse(
        appendRunEventRequestSchema,
        JSON.parse(Buffer.from(await readRawBody(req)).toString('utf8'))
      )
      const seq = run.events.length + 1
      run.events.push({ seq, eventType: body.eventType, payload: body.payload })
      return sendJson(res, 201, {
        runId: eventsMatch[1]!,
        seq,
        eventType: body.eventType,
        recordedAt: '2026-12-13T09:00:00.000Z',
      })
    }

    const quarantineMatch = /^\/internal\/v1\/runs\/([^/]+)\/quarantine$/.exec(url)
    if (method === 'POST' && quarantineMatch) {
      const run = state.runs.get(quarantineMatch[1]!)
      if (!run) return sendJson(res, 404, { error: 'not_found' })
      const body = v.parse(
        quarantineRunRequestSchema,
        JSON.parse(Buffer.from(await readRawBody(req)).toString('utf8'))
      )
      run.quarantined = true
      run.quarantines.push(body as unknown as Record<string, unknown>)
      const seq = run.events.length + 1
      run.events.push({ seq, eventType: 'artifact.corrupted', payload: body })
      return sendJson(res, 200, {
        runId: quarantineMatch[1]!,
        seq,
        quarantined: true,
      })
    }

    if (method === 'POST' && url === '/internal/v1/campaigns/revisions') {
      const body = v.parse(
        registerCampaignRevisionRequestSchema,
        JSON.parse(Buffer.from(await readRawBody(req)).toString('utf8'))
      )
      const campaignId = nextUuid()
      const revisionId = nextUuid()
      state.revisions.set(revisionId, {
        revisionId,
        campaignId,
        storeSourceId: body.storeSourceId,
        sourceCampaignRef: body.sourceCampaignRef,
        revisionNo: 1,
        title: body.title ?? null,
        coverageState: 'capturing',
        discoveredPages: body.discoveredPages,
        discoveredTiles: null,
        validDuring: body.validDuring ?? null,
        manifest: body.manifest,
        version: 1,
        pages: new Map(),
        extractedPageNos: new Set(),
        extractions: [],
      })
      return sendJson(res, 201, {
        campaignId,
        revisionId,
        revisionNo: 1,
        coverageState: 'capturing',
        version: 1,
      })
    }

    const putPageMatch = /^\/internal\/v1\/campaigns\/revisions\/([^/]+)\/pages\/(\d+)$/.exec(url)
    if (method === 'PUT' && putPageMatch) {
      const rev = state.revisions.get(putPageMatch[1]!)
      if (!rev) return sendJson(res, 404, { error: 'not_found' })
      const pageNo = Number(putPageMatch[2])
      const bytes = await readRawBody(req)
      const sha = sha256Hex(bytes)
      const mimeType = (req.headers['content-type'] as 'image/jpeg') ?? 'image/jpeg'
      const pageId = nextUuid()
      rev.pages.set(pageNo, { pageId, pageNo, sha256Hex: sha, mimeType, bytes })
      return sendJson(res, 201, {
        pageId,
        revisionId: rev.revisionId,
        pageNo,
        sha256Hex: sha,
        sizeBytes: bytes.byteLength,
        mimeType,
        outcome: 'captured',
      })
    }

    const covMatch = /^\/internal\/v1\/campaigns\/revisions\/([^/]+)\/coverage$/.exec(url)
    if (method === 'POST' && covMatch) {
      const rev = state.revisions.get(covMatch[1]!)
      if (!rev) return sendJson(res, 404, { error: 'not_found' })
      const body = v.parse(
        revisionCoverageRequestSchema,
        JSON.parse(Buffer.from(await readRawBody(req)).toString('utf8'))
      )
      if (body.action === 'confirm_captured') {
        rev.version += 1
        return sendJson(res, 200, {
          revisionId: rev.revisionId,
          coverageState: rev.coverageState,
          discoveredPages: rev.discoveredPages,
          capturedPages: rev.pages.size,
          version: rev.version,
        })
      }
      rev.coverageState = body.to
      rev.version += 1
      return sendJson(res, 200, {
        revisionId: rev.revisionId,
        coverageState: rev.coverageState,
        discoveredPages: rev.discoveredPages,
        capturedPages: rev.pages.size,
        version: rev.version,
      })
    }

    const revDetailMatch = /^\/internal\/v1\/campaigns\/revisions\/([^/]+)$/.exec(url)
    if (method === 'GET' && revDetailMatch) {
      const rev = state.revisions.get(revDetailMatch[1]!)
      if (!rev) return sendJson(res, 404, { error: 'not_found' })
      return sendJson(res, 200, {
        revisionId: rev.revisionId,
        campaignId: rev.campaignId,
        storeSourceId: rev.storeSourceId,
        sourceCampaignRef: rev.sourceCampaignRef,
        revisionNo: rev.revisionNo,
        title: rev.title,
        coverageState: rev.coverageState,
        discoveredPages: rev.discoveredPages,
        discoveredTiles: rev.discoveredTiles,
        validDuring: rev.validDuring,
        manifest: rev.manifest,
        version: rev.version,
        pages: [...rev.pages.values()]
          .sort((a, b) => a.pageNo - b.pageNo)
          .map((p) => ({
            pageId: p.pageId,
            pageNo: p.pageNo,
            sha256Hex: p.sha256Hex,
            mimeType: p.mimeType,
            sizeBytes: p.bytes.byteLength,
          })),
        extractedPageNos: [...rev.extractedPageNos].sort((a, b) => a - b),
      })
    }

    const pageBytesMatch =
      /^\/internal\/v1\/campaigns\/revisions\/([^/]+)\/pages\/(\d+)\/bytes$/.exec(url)
    if (method === 'GET' && pageBytesMatch) {
      const rev = state.revisions.get(pageBytesMatch[1]!)
      const page = rev?.pages.get(Number(pageBytesMatch[2]))
      if (!page) return sendJson(res, 404, { error: 'not_found' })
      res.writeHead(200, {
        'content-type': page.mimeType,
        'x-evidence-sha256': page.sha256Hex,
      })
      res.end(Buffer.from(page.bytes))
      return
    }

    if (method === 'POST' && url === '/internal/v1/releases/register') {
      const body = v.parse(
        registerReleasesRequestSchema,
        JSON.parse(Buffer.from(await readRawBody(req)).toString('utf8'))
      )
      const promptVersion = body.promptVersion
        ? (() => {
            const key = `${body.promptVersion.promptKey}:${body.promptVersion.version}`
            const id = state.releases.promptVersions.get(key) ?? nextUuid()
            state.releases.promptVersions.set(key, id)
            return { id, ...body.promptVersion }
          })()
        : null
      const modelRelease = body.modelRelease
        ? (() => {
            const key = `${body.modelRelease.provider}:${body.modelRelease.model}:${body.modelRelease.thinkingLevel}`
            const id = state.releases.modelReleases.get(key) ?? nextUuid()
            state.releases.modelReleases.set(key, id)
            return { id, ...body.modelRelease }
          })()
        : null
      const pipelineRelease = body.pipelineRelease
        ? (() => {
            const key = `${body.pipelineRelease.releaseRef}:${body.pipelineRelease.gitSha}`
            const id = state.releases.pipelineReleases.get(key) ?? nextUuid()
            state.releases.pipelineReleases.set(key, id)
            return { id, ...body.pipelineRelease }
          })()
        : null
      return sendJson(res, 200, { promptVersion, modelRelease, pipelineRelease })
    }

    const extMatch =
      /^\/internal\/v1\/campaigns\/revisions\/([^/]+)\/pages\/(\d+)\/extractions$/.exec(url)
    if (method === 'POST' && extMatch) {
      if (state.failNextExtractionCall) {
        state.failNextExtractionCall = false
        return sendJson(res, 503, { error: 'simulated_transient_db_outage' })
      }
      const rev = state.revisions.get(extMatch[1]!)
      if (!rev) return sendJson(res, 404, { error: 'not_found' })
      const pageNo = Number(extMatch[2])
      const body = v.parse(
        ingestPageExtractionRequestSchema,
        JSON.parse(Buffer.from(await readRawBody(req)).toString('utf8'))
      )
      const rawText = body.rawText ?? ''
      const rawSha = sha256Hex(rawText)
      rev.extractions.push({ pageNo, ...body })

      if (body.parseStatus !== 'parsed') {
        return sendJson(res, 201, {
          rawExtractionId: nextUuid(),
          rawResponseSha256Hex: rawSha,
          providerCallId: nextUuid(),
          parseStatus: body.parseStatus,
          parseError: body.parseError ?? null,
          tilesProcessed: 0,
          items: [],
          uncategorizedProductIds: [],
          proposalItemIdsNeedingCategorization: [],
          productIdsNeedingImageEnrichment: [],
          proposalItemIdsNeedingImageEnrichment: [],
          itemIdsNeedingCanonicalization: [],
        })
      }

      rev.extractedPageNos.add(pageNo)
      const parsed = (body.parsedPayload ?? JSON.parse(rawText)) as ExtractedPagePayload
      const items = parsed.regions.pricedTiles.map((tile, idx) => {
        const matchedProductId =
          idx === 0 && state.matchedExistingProductId ? state.matchedExistingProductId : null
        return {
          tileNo: idx + 1,
          sourceTileId: nextUuid(),
          extractionItemId: nextUuid(),
          offerId: nextUuid(),
          offerVersionId: nextUuid(),
          disposition: tile.expectedDisposition,
          reasonCode: tile.expectedReasonCode,
          warnings: [],
          identityDisposition: matchedProductId
            ? ('attach_existing_approved' as const)
            : ('new_product_requires_approval' as const),
          matchedProductId,
        }
      })

      const uncategorizedProductIds = items
        .map((it) => it.matchedProductId)
        .filter((id): id is string => id !== null)
      const proposalItemIdsNeedingCategorization = items
        .filter((it) => it.matchedProductId === null)
        .map((it) => it.extractionItemId)
      const productIdsNeedingImageEnrichment = [...uncategorizedProductIds]
      const proposalItemIdsNeedingImageEnrichment = [...proposalItemIdsNeedingCategorization]
      const itemIdsNeedingCanonicalization = [...proposalItemIdsNeedingCategorization]

      return sendJson(res, 201, {
        rawExtractionId: nextUuid(),
        rawResponseSha256Hex: rawSha,
        providerCallId: nextUuid(),
        parseStatus: 'parsed',
        parseError: null,
        tilesProcessed: items.length,
        items,
        uncategorizedProductIds,
        proposalItemIdsNeedingCategorization,
        productIdsNeedingImageEnrichment,
        proposalItemIdsNeedingImageEnrichment,
        itemIdsNeedingCanonicalization,
      })
    }

    if (method === 'POST' && url === '/internal/v1/extraction-items/canonicalizations') {
      const body = v.parse(
        recordCanonicalizationsRequestSchema,
        JSON.parse(Buffer.from(await readRawBody(req)).toString('utf8'))
      )
      state.canonicalizations.push(body as unknown as Record<string, unknown>)
      return sendJson(res, 201, {
        providerCallId: nextUuid(),
        results: body.items.map((it) => ({
          canonicalizationId: nextUuid(),
          extractionItemId: it.extractionItemId,
          reMatchedIdentityDisposition: it.isMultiSizeBundle
            ? ('multi_variant_quarantine' as const)
            : ('new_product_requires_approval' as const),
          reMatchedProductId: null,
          topCandidateSimilarity: null,
          splitSuggestionCount: it.suggestedSplitSkus.length,
          extractionTaskOpened: it.isMultiSizeBundle,
        })),
      })
    }

    const tilesDeclMatch = /^\/internal\/v1\/campaigns\/revisions\/([^/]+)\/tiles-declared$/.exec(
      url
    )
    if (method === 'POST' && tilesDeclMatch) {
      const rev = state.revisions.get(tilesDeclMatch[1]!)
      if (!rev) return sendJson(res, 404, { error: 'not_found' })
      const body = v.parse(
        declareDiscoveredTilesRequestSchema,
        JSON.parse(Buffer.from(await readRawBody(req)).toString('utf8'))
      )
      if (rev.discoveredTiles !== null) {
        return sendJson(res, 409, { error: 'discovered_tiles_immutable' })
      }
      if (body.expectedVersion !== rev.version) {
        return sendJson(res, 409, { error: 'revision_conflict' })
      }
      rev.discoveredTiles = body.discoveredTiles
      rev.version += 1
      return sendJson(res, 200, {
        revisionId: rev.revisionId,
        coverageState: rev.coverageState,
        discoveredPages: rev.discoveredPages,
        discoveredTiles: rev.discoveredTiles,
        version: rev.version,
      })
    }

    if (method === 'POST' && url === '/internal/v1/products/category-suggestions') {
      const body = v.parse(
        recordCategorySuggestionsRequestSchema,
        JSON.parse(Buffer.from(await readRawBody(req)).toString('utf8'))
      )
      state.categorySuggestions.push(body as unknown as Record<string, unknown>)
      const providerCallId = nextUuid()
      return sendJson(res, 201, {
        providerCallId,
        results: body.suggestions.map((s) => ({
          suggestionId: nextUuid(),
          productId: s.productId ?? null,
          extractionItemId: s.extractionItemId ?? null,
          taxonomyVersion: body.taxonomyVersion ?? 'v0.4',
          suggestedSlug: s.suggestedSlug,
          confidence: s.confidence,
          lowConfidence: s.confidence < 0.8,
          status: 'pending',
          cached: false,
          reviewTaskOpened: s.confidence < 0.8,
        })),
      })
    }

    if (method === 'PUT' && url === '/internal/v1/products/image-candidates') {
      const bytes = await readRawBody(req)
      const sha = sha256Hex(bytes)
      state.imageCandidates.push({ headers: { ...req.headers }, sizeBytes: bytes.byteLength })
      return sendJson(res, 201, {
        candidateId: nextUuid(),
        targetType: String(req.headers['x-target-type']),
        productId:
          req.headers['x-target-type'] === 'product' ? String(req.headers['x-target-id']) : null,
        extractionItemId:
          req.headers['x-target-type'] === 'extraction_item'
            ? String(req.headers['x-target-id'])
            : null,
        sha256Hex: sha,
        mimeType: 'image/png',
        sizeBytes: bytes.byteLength,
        width: 400,
        height: 400,
        source: String(req.headers['x-image-source']),
        imageKind: String(req.headers['x-image-kind']),
        brandMatchStatus: String(req.headers['x-brand-match-status']),
        sourceBrand: (req.headers['x-source-brand'] as string) ?? null,
        status: 'pending',
        providerCallId: req.headers['x-provider-call-status'] ? nextUuid() : null,
        outcome: 'created',
      })
    }

    const batchGetMatch = /^\/internal\/v1\/publication-batches\/([^/]+)$/.exec(url)
    if (method === 'GET' && batchGetMatch) {
      const batch = state.batches.get(batchGetMatch[1]!)
      if (!batch) return sendJson(res, 404, { error: 'not_found' })
      return sendJson(res, 200, {
        batchId: batch.batchId,
        state: batch.state,
        manifestHashHex: batch.manifestHashHex,
        approvedBy: batch.approvedBy,
        approvedAt: batch.approvedAt,
        publishedAt: batch.publishedAt,
        createdAt: '2026-12-13T08:00:00.000Z',
        version: batch.version,
        itemCounts: batch.itemCounts,
      })
    }

    const batchCommitMatch = /^\/internal\/v1\/publication-batches\/([^/]+)\/commit$/.exec(url)
    if (method === 'POST' && batchCommitMatch) {
      const batch = state.batches.get(batchCommitMatch[1]!)
      if (!batch) return sendJson(res, 404, { error: 'not_found' })
      const body = v.parse(
        commitPublicationBatchRequestSchema,
        JSON.parse(Buffer.from(await readRawBody(req)).toString('utf8'))
      )
      if (batch.state !== 'approved') {
        return sendJson(res, 409, { error: 'batch_not_approved' })
      }
      if (batch.manifestHashHex !== body.expectedManifestHashHex) {
        return sendJson(res, 409, { error: 'manifest_mismatch' })
      }
      batch.state = 'published'
      batch.publishedAt = '2026-12-13T09:30:00.000Z'
      return sendJson(res, 200, {
        batchId: batch.batchId,
        published: [makeUuid(9001), makeUuid(9002)],
        withdrawn: [],
        alreadyPublished: false,
      })
    }

    const autoPubMatch = /^\/internal\/v1\/campaigns\/revisions\/([^/]+)\/auto-publish$/.exec(url)
    if (method === 'POST' && autoPubMatch) {
      const revisionId = autoPubMatch[1]!
      const rev = state.revisions.get(revisionId)
      if (!rev) return sendJson(res, 404, { error: 'not_found' })
      const idempotencyKey = String(req.headers['idempotency-key'] ?? '')
      if (!idempotencyKey) return sendJson(res, 400, { error: 'bad_request' })
      const rawText = Buffer.from(await readRawBody(req)).toString('utf8')
      const body = v.parse(
        autoPublishRevisionRequestSchema,
        rawText.trim().length > 0 ? JSON.parse(rawText) : {}
      )
      state.autoPublishCalls.push({ revisionId, idempotencyKey, body })
      if (state.autoPublishHandler) {
        const result = state.autoPublishHandler({
          revisionId,
          idempotencyKey,
          body,
          callNo: state.autoPublishCalls.length,
        })
        return sendJson(res, result.status, result.body)
      }
      return sendJson(res, 200, {
        revisionId,
        publishedCount: 0,
        autoSplitCount: 0,
        validityBackfilledCount: 0,
        heldCount: 0,
        remainingCount: 0,
        batchId: null,
        revisionCompleted: true,
      })
    }

    return sendJson(res, 404, { error: 'not_found' })
  })

  activeServers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address() as { port: number }
  return { baseUrl: `http://127.0.0.1:${addr.port}`, state }
}

function makeFixtureFetcher(): PlainFetcher {
  const katalogHtml = loadSuperindoHtmlFixture('katalog-super-hemat.html')
  const koranHtml = loadSuperindoHtmlFixture('promo-koran.html')
  let seq = 0

  return {
    fetchHtml(url: string) {
      if (url === SUPERINDO_KATALOG_URL) return Effect.succeed(katalogHtml)
      if (url === SUPERINDO_KORAN_URL) return Effect.succeed(koranHtml)
      return Effect.die(new Error(`Unexpected fetchHtml(${url})`))
    },
    fetchRendered(url: string) {
      return this.fetchHtml(url)
    },
    fetchAction() {
      return Effect.die(new Error('Unexpected fetchAction'))
    },
    fetchBytes() {
      seq += 1
      return Effect.succeed({
        bytes: makeSyntheticJpeg(seq),
        contentType: 'image/jpeg',
      })
    },
    fetchDocument() {
      return Effect.die(new Error('Unexpected fetchDocument'))
    },
    async close() {},
  }
}

function samplePayload(productName: string, brand: string | null = 'Bimoli'): ExtractedPagePayload {
  return {
    printedPageValidity: {
      rawText: 'Berlaku 3 - 9 Des 2026',
      validFrom: '2026-12-03',
      validUntilInclusive: '2026-12-09',
    },
    pageType: 'product_grid',
    regions: {
      pricedTiles: [
        {
          name: productName,
          brand,
          size: { raw: '2L', value: 2, unit: 'L' },
          pack: 'pch',
          form: 'cair',
          variant: null,
          priceRoles: [
            { basis: 'shelf', amountIdr: 36900, literalPriceText: 'Rp 36.900', perUnitBasis: null },
          ],
          memberPrice: null,
          originalPrice: {
            amountIdr: 42900,
            literalPriceText: 'Rp 42.900',
            referenceBasis: 'printed_original',
          },
          promoConditions: {
            promoLabels: ['Super Hemat'],
            multiBuy: null,
            paymentOrChannelCondition: null,
            regionalNote: null,
          },
          quantityLimit: null,
          validDates: null,
          expectedDisposition: 'accepted',
          expectedReasonCode: null,
          notes: null,
          box_2d: [100, 150, 400, 450],
        },
      ],
      noPriceRegions: [],
      deliberateOmissions: [],
    },
  }
}

describe('Phase 5 orchestrator E2E (offline, $0 AI spend)', () => {
  it('runs full discover -> extract -> reprocess -> publish lifecycle and enforces --confirm-paid & --dry-run', async () => {
    const token = 'mock-internal-token'
    const { baseUrl, state } = await startMockV2Server(token)
    const stateDir = makeTempDir('rumaq-p5-7-state-')
    const freezeDir = makeTempDir('rumaq-p5-7-freeze-')

    // 1. Discover -> populates revisions + freeze bundle
    const disc = await runDiscover({
      storeCode: SUPERINDO_STORE_CODE,
      stateDir,
      freezeDir,
      ingestUrl: baseUrl,
      ingestToken: token,
      fetcher: makeFixtureFetcher(),
      now: () => new Date('2026-05-12T03:00:00.000Z'),
    })
    const katalogHub = disc.hubs.find((h) => h.hubSlug === 'katalog-super-hemat')!
    const katalogRevId = katalogHub.revisionId!
    const katalogPages = katalogHub.capturedPages
    const koranRevId = disc.hubs.find((h) => h.hubSlug === 'promo-koran')!.revisionId!
    expect(katalogRevId).toBeTruthy()
    expect(katalogPages).toBe(11)
    expect(koranRevId).toBeTruthy()

    let extractCalls = 0
    let decisionCalls = 0
    let offCalls = 0
    let groundingCalls = 0
    const pngBytes = makePngBytes(400, 400, 4096)
    const pngSha = sha256Hex(pngBytes)

    const extractionProvider: ExtractionProvider = {
      provider: 'google-ai-studio',
      model: 'gemini-4-hydrogen',
      async extractPage() {
        extractCalls += 1
        const payload = samplePayload(`BIMOLI MINYAK GORENG ${extractCalls}`, 'Bimoli')
        return {
          provider: 'google-ai-studio',
          model: 'gemini-4-hydrogen',
          promptVersion: 'superindo-extract-v2-1',
          thinkingLevel: 'high',
          payload,
          usage: {
            inputTokens: 1000,
            outputTokens: 250,
            thinkingTokens: 400,
            cachedInputTokens: 0,
            totalTokens: 1650,
            estimatedCostUsd: 0.006375,
          },
          rawText: JSON.stringify(payload),
          interactionId: `int-${extractCalls}`,
        }
      },
    }

    const decisionProvider: DecisionProvider = {
      provider: 'google-ai-studio',
      model: 'gemini-decision-1',
      async decideChoice() {
        decisionCalls += 1
        return {
          provider: 'google-ai-studio',
          model: 'gemini-decision-1',
          questionId: 'kategori',
          choice: 'minyak-goreng',
          confidence: 0.97,
          probabilities: { 'minyak-goreng': 0.97, 'bumbu-bahan-masak': 0.03 },
          usage: {
            inputTokens: 300,
            outputTokens: 0,
            thinkingTokens: 0,
            cachedInputTokens: 0,
            totalTokens: 300,
            estimatedCostUsd: 0.00003,
          },
        }
      },
    }

    const openFoodFacts: OpenFoodFactsClient = {
      async searchProductImages(product) {
        offCalls += 1
        return {
          query: product.name,
          candidates: [
            {
              source: 'open_food_facts',
              sourceUrl: 'https://images.openfoodfacts.org/bimoli.png',
              attribution: 'Open Food Facts contributors',
              imageKind: 'exact_packshot',
              brandMatchStatus: 'matched',
              sourceBrand: 'Bimoli',
            },
          ],
          filteredMismatches: 0,
        }
      },
    }

    const groundingProvider: ImageGroundingProvider = {
      model: 'gemini-2.5-flash',
      maxCalls: 50,
      callsUsed: () => groundingCalls,
      remainingCalls: () => 50 - groundingCalls,
      async findProductImages() {
        groundingCalls += 1
        return {
          candidates: [],
          filteredMismatches: 0,
          telemetry: {
            model: 'gemini-2.5-flash',
            externalInteractionId: 'g-1',
            providerCall: {
              externalInteractionId: 'g-1',
              status: 'succeeded',
              inputTokens: 100,
              outputTokens: 20,
              latencyMs: 120,
              estimatedCostUsd: null,
              pricingVersion: '2026-12-10',
            },
          },
        }
      },
    }

    const mockImageFetch: typeof fetch = async () =>
      new Response(Buffer.from(pngBytes), {
        status: 200,
        headers: { 'content-type': 'image/png' },
      })

    // 2. Paid command without --confirm-paid MUST fail closed with exit code 2 before ANY network call
    const reqCountBefore = state.requests.length
    await expect(
      runExtractOrReprocess({
        commandKind: 'extract',
        revisionId: katalogRevId,
        stateDir,
        ingestUrl: baseUrl,
        ingestToken: token,
        confirmPaid: false,
        dryRun: false,
        extractionProvider,
      })
    ).rejects.toBeInstanceOf(ConfirmPaidRequiredError)
    const cliCodeNoConfirm = await runExtractCli({
      revisionId: katalogRevId,
      stateDir,
      ingestUrl: baseUrl,
      ingestToken: token,
      confirmPaid: false,
      dryRun: false,
    })
    expect(cliCodeNoConfirm).toBe(2)
    expect(state.requests.length).toBe(reqCountBefore)
    expect(extractCalls).toBe(0)

    // 3. --dry-run prints cost preview with 0 paid calls
    const dryRes = await runExtractOrReprocess({
      commandKind: 'extract',
      revisionId: katalogRevId,
      stateDir,
      ingestUrl: baseUrl,
      ingestToken: token,
      dryRun: true,
      extractionProvider,
    })
    expect(dryRes.dryRun).toBe(true)
    expect(dryRes.remainingPages).toBe(katalogPages)
    expect(dryRes.estimatedWorstCaseUsd).toBe(2.2)
    expect(extractCalls).toBe(0)

    // 4. `extract --confirm-paid` processes all katalog pages + enrichment + tiles-declared
    const extRes = await runExtractOrReprocess({
      commandKind: 'extract',
      revisionId: katalogRevId,
      stateDir,
      ingestUrl: baseUrl,
      ingestToken: token,
      confirmPaid: true,
      enableCanonicalization: false,
      extractionProvider,
      decisionProvider,
      openFoodFacts,
      groundingProvider,
      downloadOptions: {
        fetch: mockImageFetch,
        dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      },
    })
    expect(extRes.pagesExtractedThisRun).toBe(katalogPages)
    expect(extRes.categorizedCount).toBe(katalogPages)
    expect(extRes.imageEnrichedCount).toBe(katalogPages)
    expect(extRes.tilesDeclared).toBe(katalogPages)
    expect(extractCalls).toBe(katalogPages)
    expect(decisionCalls).toBe(katalogPages)
    expect(offCalls).toBe(katalogPages)
    expect(groundingCalls).toBe(0) // OFF succeeded -> 0 grounding calls

    // Verify atomic spool files on disk
    expect(existsSync(checkpointPath(stateDir, extRes.runId!))).toBe(true)
    expect(existsSync(pageRawSpoolPath(stateDir, extRes.runId!, 1))).toBe(true)
    expect(existsSync(pageShaSpoolPath(stateDir, extRes.runId!, 1))).toBe(true)
    expect(existsSync(pageRawSpoolPath(stateDir, extRes.runId!, katalogPages))).toBe(true)
    expect(existsSync(pageShaSpoolPath(stateDir, extRes.runId!, katalogPages))).toBe(true)
    expect(state.imageCandidates.length).toBe(katalogPages)
    expect(state.imageCandidates[0]!.headers['x-evidence-sha256']).toBe(pngSha)

    // Verify box_2d [100, 150, 400, 450] was deterministically converted to evidenceBbox [0.15, 0.1, 0.45, 0.4]
    // while preserving box_2d on the parsedPayload sent to POST .../extractions
    const postedPage1 = state.revisions.get(katalogRevId)!.extractions[0] as {
      parsedPayload?: {
        regions?: {
          pricedTiles?: Array<{
            box_2d?: [number, number, number, number] | null
            evidenceBbox?: [number, number, number, number] | null
          }>
        }
      }
    }
    const postedTile1 = postedPage1.parsedPayload?.regions?.pricedTiles?.[0]
    expect(postedTile1?.box_2d).toEqual([100, 150, 400, 450])
    expect(postedTile1?.evidenceBbox).toEqual([0.15, 0.1, 0.45, 0.4])

    // 5. `reprocess --confirm-paid --freeze-dir` reads local frozen bytes (zero R2 byte download!)
    const requestsBeforeReprocess = state.requests.length
    const repRes = await runExtractOrReprocess({
      commandKind: 'reprocess',
      revisionId: koranRevId,
      freezeDir,
      stateDir,
      ingestUrl: baseUrl,
      ingestToken: token,
      confirmPaid: true,
      enableCanonicalization: false,
      extractionProvider,
      decisionProvider,
      openFoodFacts,
      groundingProvider,
      downloadOptions: {
        fetch: mockImageFetch,
        dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      },
    })
    expect(repRes.pagesExtractedThisRun).toBe(1)
    expect(repRes.tilesDeclared).toBe(1)
    const reprocessReqs = state.requests.slice(requestsBeforeReprocess)
    expect(reprocessReqs.some((r) => r.url.endsWith('/bytes'))).toBe(false)

    // Also test reprocess WITHOUT --freeze-dir reading frozen bytes from RumaQ R2
    const reqsBeforeR2Reprocess = state.requests.length
    const r2RepRes = await runExtractOrReprocess({
      commandKind: 'reprocess',
      revisionId: koranRevId,
      stateDir,
      ingestUrl: baseUrl,
      ingestToken: token,
      confirmPaid: true,
      skipImageEnrichment: true,
      enableCanonicalization: false,
      extractionProvider,
      decisionProvider,
    })
    expect(r2RepRes.pagesExtractedThisRun).toBe(1)
    const r2Reqs = state.requests.slice(reqsBeforeR2Reprocess)
    expect(
      r2Reqs.some((r) => r.url === `/internal/v1/campaigns/revisions/${koranRevId}/pages/1/bytes`)
    ).toBe(true)

    // 6. `publish` preflight + commit (zero AI keys)
    const batchId = makeUuid(801)
    const manifestHashHex = 'c'.repeat(64)
    state.batches.set(batchId, {
      batchId,
      state: 'awaiting_approval',
      manifestHashHex,
      approvedBy: null,
      approvedAt: null,
      publishedAt: null,
      version: 1,
      itemCounts: { total: 2, publish: 2, withdraw: 0 },
    })

    // Unapproved batch fails closed
    await expect(
      runPublish({
        batchId,
        manifestSha256: manifestHashHex,
        idempotencyKey: 'pub-1',
        ingestUrl: baseUrl,
        ingestToken: token,
      })
    ).rejects.toBeInstanceOf(PublishPreflightError)

    // Approve batch, test hash mismatch failure
    const batch = state.batches.get(batchId)!
    batch.state = 'approved'
    batch.approvedBy = makeUuid(101)
    batch.approvedAt = '2026-12-13T09:10:00.000Z'

    await expect(
      runPublish({
        batchId,
        manifestSha256: 'd'.repeat(64),
        idempotencyKey: 'pub-2',
        ingestUrl: baseUrl,
        ingestToken: token,
      })
    ).rejects.toBeInstanceOf(PublishPreflightError)

    // Dry-run publish leaves batch in approved
    const dryPub = await runPublish({
      batchId,
      manifestSha256: manifestHashHex,
      idempotencyKey: 'pub-3',
      dryRun: true,
      ingestUrl: baseUrl,
      ingestToken: token,
    })
    expect(dryPub.committed).toBeNull()
    expect(batch.state).toBe('approved')

    // Real publish commits atomically
    const pubCode = await runPublishCli({
      batchId,
      manifestSha256: manifestHashHex,
      idempotencyKey: 'pub-4',
      ingestUrl: baseUrl,
      ingestToken: token,
    })
    expect(pubCode).toBe(0)
    expect(batch.state).toBe('published')
  })

  it('resumes with --run-id making 0 duplicate paid OCR/decision/image calls for already-spooled items', async () => {
    const token = 'resume-token'
    const { baseUrl, state } = await startMockV2Server(token)
    const stateDir = makeTempDir('rumaq-p5-7-resume-')

    const disc = await runDiscover({
      storeCode: SUPERINDO_STORE_CODE,
      stateDir,
      ingestUrl: baseUrl,
      ingestToken: token,
      fetcher: makeFixtureFetcher(),
      now: () => new Date('2026-05-12T03:00:00.000Z'),
    })
    const katalogHub = disc.hubs.find((h) => h.hubSlug === 'katalog-super-hemat')!
    const katalogRevId = katalogHub.revisionId!
    const katalogPages = katalogHub.capturedPages

    // Simulate page 1 succeeding completely, then server returning 503 AFTER page 2 raw OCR was spooled!
    let extractCalls = 0
    let decisionCalls = 0
    let offCalls = 0

    const extractionProvider: ExtractionProvider = {
      provider: 'google-ai-studio',
      model: 'gemini-4-hydrogen',
      async extractPage() {
        extractCalls += 1
        if (extractCalls === 2) {
          // Next POST .../extractions after page 2 AI call will fail transiently
          state.failNextExtractionCall = true
        }
        const payload = samplePayload(`INDOMIE ${extractCalls}`, 'Indomie')
        return {
          provider: 'google-ai-studio',
          model: 'gemini-4-hydrogen',
          promptVersion: 'superindo-extract-v2-1',
          thinkingLevel: 'high',
          payload,
          usage: {
            inputTokens: 500,
            outputTokens: 100,
            thinkingTokens: 100,
            cachedInputTokens: 0,
            totalTokens: 700,
            estimatedCostUsd: 0.00225,
          },
          rawText: JSON.stringify(payload),
          interactionId: `int-res-${extractCalls}`,
        }
      },
    }

    const decisionProvider: DecisionProvider = {
      provider: 'google-ai-studio',
      model: 'gemini-decision-1',
      async decideChoice() {
        decisionCalls += 1
        return {
          provider: 'google-ai-studio',
          model: 'gemini-decision-1',
          questionId: 'kategori',
          choice: 'mi-instan-pasta',
          confidence: 0.99,
          probabilities: { 'mi-instan-pasta': 0.99 },
          usage: {
            inputTokens: 200,
            outputTokens: 0,
            thinkingTokens: 0,
            cachedInputTokens: 0,
            totalTokens: 200,
            estimatedCostUsd: 0.00002,
          },
        }
      },
    }

    const openFoodFacts: OpenFoodFactsClient = {
      async searchProductImages(product) {
        offCalls += 1
        return {
          query: product.name,
          candidates: [],
          filteredMismatches: 0,
        }
      },
    }

    await expect(
      runExtractOrReprocess({
        commandKind: 'extract',
        revisionId: katalogRevId,
        stateDir,
        ingestUrl: baseUrl,
        ingestToken: token,
        confirmPaid: true,
        enableCanonicalization: false,
        extractionProvider,
        decisionProvider,
        openFoodFacts,
      })
    ).rejects.toThrow(/503|simulated_transient_db_outage/)

    // Find the runId created on disk
    const spoolDirs = readdirSync(path.join(stateDir, 'v2-spool'))
    expect(spoolDirs).toHaveLength(1)
    const runId = spoolDirs[0]!

    // Both pages were paid-extracted and spooled locally BEFORE crash; page 1 was ACKed, page 2 was spooled before ACK
    expect(extractCalls).toBe(2)
    expect(existsSync(pageRawSpoolPath(stateDir, runId, 1))).toBe(true)
    expect(existsSync(pageRawSpoolPath(stateDir, runId, 2))).toBe(true)

    // Resume with --run-id: MUST make ZERO duplicate extractPage calls for pages 1 & 2!
    const resumed = await runExtractOrReprocess({
      commandKind: 'extract',
      revisionId: katalogRevId,
      runId,
      stateDir,
      ingestUrl: baseUrl,
      ingestToken: token,
      confirmPaid: true,
      enableCanonicalization: false,
      extractionProvider,
      decisionProvider,
      openFoodFacts,
    })
    expect(extractCalls).toBe(katalogPages) // ZERO duplicate paid OCR calls!
    expect(resumed.pagesExtractedThisRun).toBe(katalogPages - 2)
    expect(resumed.pagesReusedFromSpool).toBe(2)
    expect(resumed.categorizedCount).toBe(katalogPages)
    expect(decisionCalls).toBe(katalogPages)
    expect(offCalls).toBe(katalogPages)
    expect(resumed.tilesDeclared).toBe(katalogPages)

    // Resume a second time when everything is already ACKed -> 0 duplicate decision/OFF calls too!
    const secondResume = await runExtractOrReprocess({
      commandKind: 'extract',
      revisionId: katalogRevId,
      runId,
      stateDir,
      ingestUrl: baseUrl,
      ingestToken: token,
      confirmPaid: true,
      enableCanonicalization: false,
      extractionProvider,
      decisionProvider,
      openFoodFacts,
    })
    expect(extractCalls).toBe(katalogPages)
    expect(decisionCalls).toBe(katalogPages)
    expect(offCalls).toBe(katalogPages)
    expect(secondResume.categorizedCount).toBe(0)
    expect(secondResume.imageEnrichedCount).toBe(0)
  })

  it('persists rawText atomically BEFORE schema parsing when GoogleAiProviderError INVALID_JSON / SCHEMA_VALIDATION_FAILED occurs', async () => {
    const token = 'rawtext-token'
    const { baseUrl, state } = await startMockV2Server(token)
    const stateDir = makeTempDir('rumaq-p5-7-malformed-')

    const disc = await runDiscover({
      storeCode: SUPERINDO_STORE_CODE,
      stateDir,
      ingestUrl: baseUrl,
      ingestToken: token,
      fetcher: makeFixtureFetcher(),
      now: () => new Date('2026-05-12T03:00:00.000Z'),
    })
    const koranRevId = disc.hubs.find((h) => h.hubSlug === 'promo-koran')!.revisionId!

    const badRawText = '{"printedPageValidity": null, "truncated": '
    const badProvider: ExtractionProvider = {
      provider: 'google-ai-studio',
      model: 'gemini-4-hydrogen',
      async extractPage() {
        throw new GoogleAiProviderError({
          code: 'INVALID_JSON',
          model: 'gemini-4-hydrogen',
          message: 'Gemini interaction returned invalid JSON',
          rawText: badRawText,
          interactionId: 'int-malformed-1',
          usage: {
            inputTokens: 900,
            outputTokens: 120,
            thinkingTokens: 300,
            cachedInputTokens: 0,
            totalTokens: 1320,
            estimatedCostUsd: 0.0045,
          },
        })
      },
    }

    await expect(
      runExtractOrReprocess({
        commandKind: 'extract',
        revisionId: koranRevId,
        stateDir,
        ingestUrl: baseUrl,
        ingestToken: token,
        confirmPaid: true,
        extractionProvider: badProvider,
      })
    ).rejects.toBeInstanceOf(ExtractionPageFailedError)

    const [runId] = readdirSync(path.join(stateDir, 'v2-spool'))
    const spooledJson = JSON.parse(readFileSync(pageRawSpoolPath(stateDir, runId!, 1), 'utf8')) as {
      rawText: string
      interactionId: string
      parseStatus: string
      usage: { inputTokens: number }
    }
    expect(spooledJson.rawText).toBe(badRawText)
    expect(spooledJson.interactionId).toBe('int-malformed-1')
    expect(spooledJson.parseStatus).toBe('invalid_json')
    expect(spooledJson.usage.inputTokens).toBe(900)

    const rev = state.revisions.get(koranRevId)!
    expect(rev.extractions).toHaveLength(1)
    expect(rev.extractions[0]!.parseStatus).toBe('invalid_json')
    expect(rev.extractions[0]!.rawText).toBe(badRawText)
    expect(rev.discoveredTiles).toBeNull() // tiles-declared NOT called on failure

    // Also verify SCHEMA_VALIDATION_FAILED preserves rawText and posts schema_failed
    const badSchemaRawText = JSON.stringify({
      pageType: 'product_grid',
      regions: { pricedTiles: [] },
    })
    const badSchemaProvider: ExtractionProvider = {
      provider: 'google-ai-studio',
      model: 'gemini-4-hydrogen',
      async extractPage() {
        throw new GoogleAiProviderError({
          code: 'SCHEMA_VALIDATION_FAILED',
          model: 'gemini-4-hydrogen',
          message: 'Extraction payload failed schema validation: missing regions',
          rawText: badSchemaRawText,
          interactionId: 'int-schema-bad-1',
          usage: {
            inputTokens: 700,
            outputTokens: 80,
            thinkingTokens: 100,
            cachedInputTokens: 0,
            totalTokens: 880,
            estimatedCostUsd: 0.0024,
          },
        })
      },
    }

    await expect(
      runExtractOrReprocess({
        commandKind: 'reprocess',
        revisionId: koranRevId,
        stateDir,
        ingestUrl: baseUrl,
        ingestToken: token,
        confirmPaid: true,
        extractionProvider: badSchemaProvider,
      })
    ).rejects.toBeInstanceOf(ExtractionPageFailedError)

    const schemaSpoolDirs = readdirSync(path.join(stateDir, 'v2-spool')).filter(
      (id) => id !== runId
    )
    expect(schemaSpoolDirs).toHaveLength(1)
    const schemaSpooled = JSON.parse(
      readFileSync(pageRawSpoolPath(stateDir, schemaSpoolDirs[0]!, 1), 'utf8')
    ) as { rawText: string; parseStatus: string; interactionId: string }
    expect(schemaSpooled.rawText).toBe(badSchemaRawText)
    expect(schemaSpooled.parseStatus).toBe('schema_failed')
    expect(schemaSpooled.interactionId).toBe('int-schema-bad-1')
    expect(rev.extractions).toHaveLength(2)
    expect(rev.extractions[1]!.parseStatus).toBe('schema_failed')
  })

  it('quarantines corrupt spool files intact to v2-quarantine/, posts /quarantine, and exits non-zero', async () => {
    const token = 'quarantine-token'
    const { baseUrl, state } = await startMockV2Server(token)
    const stateDir = makeTempDir('rumaq-p5-7-quarantine-')

    const disc = await runDiscover({
      storeCode: SUPERINDO_STORE_CODE,
      stateDir,
      ingestUrl: baseUrl,
      ingestToken: token,
      fetcher: makeFixtureFetcher(),
      now: () => new Date('2026-05-12T03:00:00.000Z'),
    })
    const koranRevId = disc.hubs.find((h) => h.hubSlug === 'promo-koran')!.revisionId!

    let aiCalls = 0
    const extractionProvider: ExtractionProvider = {
      provider: 'google-ai-studio',
      model: 'gemini-4-hydrogen',
      async extractPage() {
        aiCalls += 1
        const payload = samplePayload('TEST ITEM', 'TestBrand')
        return {
          provider: 'google-ai-studio',
          model: 'gemini-4-hydrogen',
          promptVersion: 'superindo-extract-v2-1',
          thinkingLevel: 'high',
          payload,
          usage: {
            inputTokens: 100,
            outputTokens: 50,
            thinkingTokens: 50,
            cachedInputTokens: 0,
            totalTokens: 200,
            estimatedCostUsd: 0.0009,
          },
          rawText: JSON.stringify(payload),
        }
      },
    }

    const res = await runExtractOrReprocess({
      commandKind: 'extract',
      revisionId: koranRevId,
      stateDir,
      ingestUrl: baseUrl,
      ingestToken: token,
      confirmPaid: true,
      skipImageEnrichment: true,
      enableCanonicalization: false,
      extractionProvider,
      decisionProvider: {
        provider: 'google-ai-studio',
        model: 'gemini-decision-1',
        async decideChoice() {
          return {
            provider: 'google-ai-studio',
            model: 'gemini-decision-1',
            questionId: 'kategori',
            choice: 'minyak-goreng',
            confidence: 0.95,
            probabilities: { 'minyak-goreng': 0.95 },
            usage: {
              inputTokens: 100,
              outputTokens: 0,
              thinkingTokens: 0,
              cachedInputTokens: 0,
              totalTokens: 100,
              estimatedCostUsd: 0.00001,
            },
          }
        },
      },
    })
    const runId = res.runId!
    expect(aiCalls).toBe(1)

    // Tamper with pages/page-01.raw.json so SHA-256 sidecar mismatches
    const rawPath = pageRawSpoolPath(stateDir, runId, 1)
    const tamperedBytes = '{"tampered": true}\n'
    writeFileSync(rawPath, tamperedBytes, 'utf8')

    // Resuming with --run-id MUST quarantine intact, call /quarantine, and return non-zero
    const exitCode = await runExtractCli({
      revisionId: koranRevId,
      runId,
      stateDir,
      ingestUrl: baseUrl,
      ingestToken: token,
      confirmPaid: true,
      extractionProvider,
    })
    expect(exitCode).toBe(1)
    expect(aiCalls).toBe(1) // zero new AI calls!

    // Original file moved intact to v2-quarantine/<runId>/<timestamp>-page-01.raw.json
    expect(existsSync(rawPath)).toBe(false)
    const qDir = quarantineRunDir(stateDir, runId)
    const qFiles = readdirSync(qDir)
    expect(qFiles.some((f) => f.endsWith('-page-01.raw.json'))).toBe(true)
    const movedFile = qFiles.find((f) => f.endsWith('-page-01.raw.json'))!
    expect(readFileSync(path.join(qDir, movedFile), 'utf8')).toBe(tamperedBytes)

    // Server recorded quarantine and blocks subsequent advanceRunState
    const runRecord = state.runs.get(runId)!
    expect(runRecord.quarantined).toBe(true)
    expect(runRecord.quarantines).toHaveLength(1)
    expect(runRecord.quarantines[0]!.kind).toBe('spool_corrupted')

    // Also test corrupt enrichment JSON quarantine on a fresh run
    const res2 = await runExtractOrReprocess({
      commandKind: 'reprocess',
      revisionId: koranRevId,
      stateDir,
      ingestUrl: baseUrl,
      ingestToken: token,
      confirmPaid: true,
      skipImageEnrichment: true,
      enableCanonicalization: false,
      extractionProvider,
      decisionProvider: {
        provider: 'google-ai-studio',
        model: 'gemini-decision-1',
        async decideChoice() {
          return {
            provider: 'google-ai-studio',
            model: 'gemini-decision-1',
            questionId: 'kategori',
            choice: 'minyak-goreng',
            confidence: 0.95,
            probabilities: { 'minyak-goreng': 0.95 },
            usage: {
              inputTokens: 100,
              outputTokens: 0,
              thinkingTokens: 0,
              cachedInputTokens: 0,
              totalTokens: 100,
              estimatedCostUsd: 0.00001,
            },
          }
        },
      },
    })
    const runId2 = res2.runId!
    const enrichDir = path.dirname(enrichmentJsonSpoolPath(stateDir, runId2, 'dummy'))
    const enrichJsonFile = readdirSync(enrichDir).find((f) => f.endsWith('.json'))!
    const enrichKey = enrichJsonFile.replace(/\.json$/, '')
    const corruptEnrichPath = enrichmentJsonSpoolPath(stateDir, runId2, enrichKey)
    const corruptContent = '{broken json'
    writeFileSync(corruptEnrichPath, corruptContent, 'utf8')
    writeFileSync(
      enrichmentShaSpoolPath(stateDir, runId2, enrichKey),
      `${sha256Hex(corruptContent)}\n`,
      'utf8'
    )

    await expect(
      runReprocessCli({
        revisionId: koranRevId,
        runId: runId2,
        stateDir,
        ingestUrl: baseUrl,
        ingestToken: token,
        confirmPaid: true,
        extractionProvider,
      })
    ).resolves.toBe(1)
    expect(state.runs.get(runId2)!.quarantined).toBe(true)
    const qFiles2 = readdirSync(quarantineRunDir(stateDir, runId2))
    expect(qFiles2.some((f) => f.endsWith(`-${enrichJsonFile}`))).toBe(true)

    // Also test corrupt checkpoint.json schema quarantine
    const cpFile = checkpointPath(stateDir, runId2)
    writeFileSync(cpFile, '{"schemaVersion": 999}', 'utf8')
    await expect(
      runExtractOrReprocess({
        commandKind: 'reprocess',
        revisionId: koranRevId,
        runId: runId2,
        stateDir,
        ingestUrl: baseUrl,
        ingestToken: token,
        confirmPaid: true,
        extractionProvider,
      })
    ).rejects.toBeInstanceOf(SpoolQuarantineError)
  })

  it('enforces --skip-image-enrichment, --max-image-grounding-calls, --max-calls, and --max-spend-usd', async () => {
    const token = 'caps-token'
    const { baseUrl, state } = await startMockV2Server(token)
    const stateDir = makeTempDir('rumaq-p5-7-caps-')

    const disc = await runDiscover({
      storeCode: SUPERINDO_STORE_CODE,
      stateDir,
      ingestUrl: baseUrl,
      ingestToken: token,
      fetcher: makeFixtureFetcher(),
      now: () => new Date('2026-05-12T03:00:00.000Z'),
    })
    const katalogHub = disc.hubs.find((h) => h.hubSlug === 'katalog-super-hemat')!
    const katalogRevId = katalogHub.revisionId!
    const koranRevId = disc.hubs.find((h) => h.hubSlug === 'promo-koran')!.revisionId!

    const extractionProvider: ExtractionProvider = {
      provider: 'google-ai-studio',
      model: 'gemini-4-hydrogen',
      async extractPage() {
        const payload = samplePayload('SARDINES KALENG', 'ABC')
        return {
          provider: 'google-ai-studio',
          model: 'gemini-4-hydrogen',
          promptVersion: 'superindo-extract-v2-1',
          thinkingLevel: 'high',
          payload,
          usage: {
            inputTokens: 1000,
            outputTokens: 100,
            thinkingTokens: 100,
            cachedInputTokens: 0,
            totalTokens: 1200,
            estimatedCostUsd: 0.15,
          },
          rawText: JSON.stringify(payload),
        }
      },
    }

    const decisionProvider: DecisionProvider = {
      provider: 'google-ai-studio',
      model: 'gemini-decision-1',
      async decideChoice() {
        return {
          provider: 'google-ai-studio',
          model: 'gemini-decision-1',
          questionId: 'kategori',
          choice: 'ikan-seafood',
          confidence: 0.92,
          probabilities: { 'ikan-seafood': 0.92 },
          usage: {
            inputTokens: 200,
            outputTokens: 0,
            thinkingTokens: 0,
            cachedInputTokens: 0,
            totalTokens: 200,
            estimatedCostUsd: 0.00002,
          },
        }
      },
    }

    let offCalls = 0
    const emptyOff: OpenFoodFactsClient = {
      async searchProductImages(product) {
        offCalls += 1
        return { query: product.name, candidates: [], filteredMismatches: 0 }
      },
    }

    let groundingCalls = 0
    const cappedGrounding: ImageGroundingProvider = {
      model: 'gemini-2.5-flash',
      maxCalls: 1,
      callsUsed: () => groundingCalls,
      remainingCalls: () => Math.max(0, 1 - groundingCalls),
      async findProductImages() {
        groundingCalls += 1
        return {
          candidates: [],
          filteredMismatches: 0,
          telemetry: {
            model: 'gemini-2.5-flash',
            externalInteractionId: 'g-cap',
            providerCall: {
              status: 'succeeded',
              inputTokens: 100,
              outputTokens: 10,
              latencyMs: 50,
              estimatedCostUsd: null,
              pricingVersion: '2026-12-10',
            },
          },
        }
      },
    }

    // 1. --skip-image-enrichment skips OFF + grounding completely
    const skipRes = await runExtractOrReprocess({
      commandKind: 'extract',
      revisionId: koranRevId,
      stateDir,
      ingestUrl: baseUrl,
      ingestToken: token,
      confirmPaid: true,
      skipImageEnrichment: true,
      enableCanonicalization: false,
      extractionProvider,
      decisionProvider,
      openFoodFacts: emptyOff,
      groundingProvider: cappedGrounding,
    })
    expect(skipRes.categorizedCount).toBe(1)
    expect(skipRes.imageEnrichedCount).toBe(0)
    expect(offCalls).toBe(0)
    expect(groundingCalls).toBe(0)

    // 2. --max-calls=1 stops cleanly with BudgetExceededError before 2nd paid call
    await expect(
      runExtractOrReprocess({
        commandKind: 'extract',
        revisionId: katalogRevId,
        stateDir,
        ingestUrl: baseUrl,
        ingestToken: token,
        confirmPaid: true,
        maxCalls: 1,
        enableCanonicalization: false,
        extractionProvider,
        decisionProvider,
      })
    ).rejects.toBeInstanceOf(BudgetExceededError)

    // 3. --max-spend-usd=0.20 stops before 2nd $0.15 call
    await expect(
      runExtractOrReprocess({
        commandKind: 'reprocess',
        revisionId: katalogRevId,
        stateDir,
        ingestUrl: baseUrl,
        ingestToken: token,
        confirmPaid: true,
        maxSpendUsd: 0.2,
        enableCanonicalization: false,
        extractionProvider,
        decisionProvider,
      })
    ).rejects.toBeInstanceOf(BudgetExceededError)

    // 4. Grounding cap=1 across all 11 katalog pages limits groundingCalls to 1
    const capRes = await runExtractOrReprocess({
      commandKind: 'reprocess',
      revisionId: katalogRevId,
      stateDir,
      ingestUrl: baseUrl,
      ingestToken: token,
      confirmPaid: true,
      maxImageGroundingCalls: 1,
      enableCanonicalization: false,
      extractionProvider,
      decisionProvider,
      openFoodFacts: emptyOff,
      groundingProvider: cappedGrounding,
    })
    expect(capRes.imageEnrichedCount).toBe(11)
    expect(offCalls).toBe(11)
    expect(groundingCalls).toBe(1)
    expect(state.imageCandidates).toHaveLength(0)
  })

  it('subprocess main.ts enforces exit code 2 on missing --confirm-paid and runs publish with zero AI keys', async () => {
    const token = 'subprocess-token'
    const { baseUrl, state } = await startMockV2Server(token)
    const revId = makeUuid(301)
    const batchId = makeUuid(802)
    const manifestSha = 'f'.repeat(64)

    state.batches.set(batchId, {
      batchId,
      state: 'approved',
      manifestHashHex: manifestSha,
      approvedBy: makeUuid(101),
      approvedAt: '2026-12-13T09:00:00.000Z',
      publishedAt: null,
      version: 2,
      itemCounts: { total: 1, publish: 1, withdraw: 0 },
    })

    const cleanEnv: NodeJS.ProcessEnv = { ...process.env }
    delete cleanEnv.GEMINI_API_KEY
    delete cleanEnv.OPEN_ROUTER_KEY
    cleanEnv.RUMAQ_V2_INGEST_URL = baseUrl
    cleanEnv.RUMAQ_V2_INGEST_TOKEN = token

    const runCliSubprocess = (
      cliArgs: string[]
    ): Promise<{ code: number | null; stdout: string; stderr: string }> =>
      new Promise((resolve, reject) => {
        const child = spawn('bun', ['src/main.ts', ...cliArgs], {
          cwd: SCRAPER_ROOT,
          env: cleanEnv,
        })
        let stdout = ''
        let stderr = ''
        child.stdout.on('data', (chunk) => {
          stdout += String(chunk)
        })
        child.stderr.on('data', (chunk) => {
          stderr += String(chunk)
        })
        child.on('error', reject)
        child.on('close', (code) => resolve({ code, stdout, stderr }))
      })

    // Missing --confirm-paid exits with code 2 (extract and enrich-images)
    const extractRes = await runCliSubprocess(['extract', `--revision-id=${revId}`])
    expect(extractRes.code).toBe(2)
    expect(extractRes.stderr).toContain('--confirm-paid')
    expect(state.requests).toHaveLength(0)

    const enrichRes = await runCliSubprocess([
      'enrich-images',
      `--revision-id=${revId}`,
      `--run-id=${makeUuid(901)}`,
    ])
    expect(enrichRes.code).toBe(2)
    expect(enrichRes.stderr).toContain('--confirm-paid')
    expect(state.requests).toHaveLength(0)

    // Publish succeeds with ZERO AI keys in env
    const pubRes = await runCliSubprocess([
      'publish',
      `--batch-id=${batchId}`,
      `--manifest-sha256=${manifestSha}`,
      '--idempotency-key=subproc-pub-1',
    ])
    expect(pubRes.code).toBe(0)
    expect(pubRes.stdout).toContain('[publish] ok')
    expect(state.batches.get(batchId)!.state).toBe('published')
  }, 45_000)

  it('extractRevisionContext converts half-open validDuring [lower, upper) to inclusive validUntilInclusive', () => {
    const baseRevision = {
      revisionId: makeUuid(301),
      campaignId: makeUuid(300),
      storeSourceId: makeUuid(201),
      sourceCampaignRef: 'superindo:jabodetabek-palembang:promo-koran:test',
      revisionNo: 1,
      title: 'Promo Koran',
      coverageState: 'capturing' as const,
      discoveredPages: 1,
      discoveredTiles: null,
      validDuring: { lower: '2026-04-09', upper: '2026-04-16' },
      manifest: { hubSlug: 'promo-koran' },
      version: 1,
      pages: [],
      extractedPageNos: [],
    }

    const ctx = extractRevisionContext(baseRevision)
    expect(ctx.hubSlug).toBe('promo-koran')
    expect(ctx.promptCover).toEqual({
      rawText: '2026-04-09..2026-04-15',
      validFrom: '2026-04-09',
      validUntilInclusive: '2026-04-15',
    })
    expect(ctx.wireCover).toEqual(ctx.promptCover)

    // Month boundary rollover: 2026-03-01 exclusive upper -> 2026-02-28 inclusive
    const monthBoundary = extractRevisionContext({
      ...baseRevision,
      validDuring: { lower: '2026-02-25', upper: '2026-03-01' },
    })
    expect(monthBoundary.wireCover?.validUntilInclusive).toBe('2026-02-28')

    // Empty/degenerate [lower, lower) range does not emit an inverted window
    const emptyRange = extractRevisionContext({
      ...baseRevision,
      validDuring: { lower: '2026-04-09', upper: '2026-04-09' },
    })
    expect(emptyRange.wireCover).toBeNull()
  })

  it('prioritizes all category enrichments before image enrichments and completes cleanly on persistent OFF 503 + transient grounding error', async () => {
    const token = 'off-503-resilience-token'
    const { baseUrl, state } = await startMockV2Server(token)
    const stateDir = makeTempDir('rumaq-p5-off-resilience-')

    const disc = await runDiscover({
      storeCode: SUPERINDO_STORE_CODE,
      stateDir,
      ingestUrl: baseUrl,
      ingestToken: token,
      fetcher: makeFixtureFetcher(),
      now: () => new Date('2026-05-12T03:00:00.000Z'),
    })
    const katalogHub = disc.hubs.find((h) => h.hubSlug === 'katalog-super-hemat')!
    const katalogRevId = katalogHub.revisionId!
    const katalogPages = katalogHub.capturedPages // 11 pages

    const enrichmentOrder: string[] = []
    let extractCalls = 0
    let decisionCalls = 0
    let offFetchCalls = 0
    let groundingCalls = 0

    const extractionProvider: ExtractionProvider = {
      provider: 'google-ai-studio',
      model: 'gemini-4-hydrogen',
      async extractPage() {
        extractCalls += 1
        const payload = samplePayload(`MINYAK BIMOLI ${extractCalls}`, 'Bimoli')
        return {
          provider: 'google-ai-studio',
          model: 'gemini-4-hydrogen',
          promptVersion: 'superindo-extract-v2-1',
          thinkingLevel: 'high',
          payload,
          usage: {
            inputTokens: 500,
            outputTokens: 100,
            thinkingTokens: 100,
            cachedInputTokens: 0,
            totalTokens: 700,
            estimatedCostUsd: 0.00225,
          },
          rawText: JSON.stringify(payload),
          interactionId: `int-resilience-${extractCalls}`,
        }
      },
    }

    const decisionProvider: DecisionProvider = {
      provider: 'google-ai-studio',
      model: 'gemini-decision-1',
      async decideChoice(req) {
        decisionCalls += 1
        enrichmentOrder.push(`category:${req.input}`)
        return {
          provider: 'google-ai-studio',
          model: 'gemini-decision-1',
          questionId: 'kategori',
          choice: 'minyak-goreng',
          confidence: 0.96,
          probabilities: { 'minyak-goreng': 0.96 },
          usage: {
            inputTokens: 200,
            outputTokens: 0,
            thinkingTokens: 0,
            cachedInputTokens: 0,
            totalTokens: 200,
            estimatedCostUsd: 0.00002,
          },
        }
      },
    }

    // Real OFF client with persistent 503 -> retries, trips circuit breaker after 3 failures
    let fakeNowMs = 1_000_000
    const persistent503Off = createOpenFoodFactsClient({
      maxRetries: 1,
      retryBaseDelayMs: 0,
      minIntervalMs: 0,
      circuitBreakerThreshold: 3,
      circuitBreakerCooldownMs: 60_000,
      now: () => fakeNowMs,
      sleep: async () => {},
      fetch: async () => {
        offFetchCalls += 1
        return new Response('Service Unavailable', { status: 503 })
      },
    })

    // Grounding throws transient upstream 503 error for every item
    const transientErrorGrounding: ImageGroundingProvider = {
      model: 'gemini-2.5-flash',
      maxCalls: 50,
      callsUsed: () => groundingCalls,
      remainingCalls: () => 50 - groundingCalls,
      async findProductImages(req) {
        groundingCalls += 1
        enrichmentOrder.push(`image:${req.product.name}`)
        throw new Error('Gemini 503 grounding transient failure')
      },
    }

    const exitCode = await runExtractCli({
      revisionId: katalogRevId,
      stateDir,
      ingestUrl: baseUrl,
      ingestToken: token,
      confirmPaid: true,
      enableCanonicalization: false,
      extractionProvider,
      decisionProvider,
      openFoodFacts: persistent503Off,
      groundingProvider: transientErrorGrounding,
    })

    expect(exitCode).toBe(0)
    expect(extractCalls).toBe(katalogPages)
    expect(decisionCalls).toBe(katalogPages)
    // Circuit breaker opened after 3 OFF failures (3 * 2 attempts = 6 fetches) and short-circuited remaining 8 items
    expect(offFetchCalls).toBe(6)
    expect(groundingCalls).toBe(katalogPages)
    expect(state.categorySuggestions).toHaveLength(katalogPages)
    expect(state.imageCandidates).toHaveLength(0)
    expect(state.revisions.get(katalogRevId)!.discoveredTiles).toBe(katalogPages)

    // Verify ALL category enrichments ran strictly BEFORE ANY image enrichment
    expect(enrichmentOrder).toHaveLength(katalogPages * 2)
    expect(enrichmentOrder.slice(0, katalogPages).every((e) => e.startsWith('category:'))).toBe(
      true
    )
    expect(enrichmentOrder.slice(katalogPages).every((e) => e.startsWith('image:'))).toBe(true)
  })

  it('resumes an interrupted spool via --run-id after ackedPageNos + partial ackedEnrichmentKeys with 0 duplicate OCR or category calls', async () => {
    const token = 'partial-enrich-resume-token'
    const { baseUrl, state } = await startMockV2Server(token)
    const stateDir = makeTempDir('rumaq-p5-partial-enrich-resume-')

    const disc = await runDiscover({
      storeCode: SUPERINDO_STORE_CODE,
      stateDir,
      ingestUrl: baseUrl,
      ingestToken: token,
      fetcher: makeFixtureFetcher(),
      now: () => new Date('2026-05-12T03:00:00.000Z'),
    })
    const katalogHub = disc.hubs.find((h) => h.hubSlug === 'katalog-super-hemat')!
    const katalogRevId = katalogHub.revisionId!
    const katalogPages = katalogHub.capturedPages // 11 pages

    let extractCalls = 0
    let decisionCalls = 0
    let offCalls = 0
    let failOnImageItemNo = 2

    const extractionProvider: ExtractionProvider = {
      provider: 'google-ai-studio',
      model: 'gemini-4-hydrogen',
      async extractPage() {
        extractCalls += 1
        const payload = samplePayload(`MINYAK RESUME ${extractCalls}`, 'Bimoli')
        return {
          provider: 'google-ai-studio',
          model: 'gemini-4-hydrogen',
          promptVersion: 'superindo-extract-v2-1',
          thinkingLevel: 'high',
          payload,
          usage: {
            inputTokens: 400,
            outputTokens: 80,
            thinkingTokens: 80,
            cachedInputTokens: 0,
            totalTokens: 560,
            estimatedCostUsd: 0.002,
          },
          rawText: JSON.stringify(payload),
          interactionId: `int-part-${extractCalls}`,
        }
      },
    }

    const decisionProvider: DecisionProvider = {
      provider: 'google-ai-studio',
      model: 'gemini-decision-1',
      async decideChoice() {
        decisionCalls += 1
        return {
          provider: 'google-ai-studio',
          model: 'gemini-decision-1',
          questionId: 'kategori',
          choice: 'minyak-goreng',
          confidence: 0.95,
          probabilities: { 'minyak-goreng': 0.95 },
          usage: {
            inputTokens: 150,
            outputTokens: 0,
            thinkingTokens: 0,
            cachedInputTokens: 0,
            totalTokens: 150,
            estimatedCostUsd: 0.000015,
          },
        }
      },
    }

    // First attempt: all 11 pages OCR'd + all 11 categories run first, then image #2 is interrupted by BudgetExceededError
    const flakyOff: OpenFoodFactsClient = {
      async searchProductImages(product) {
        offCalls += 1
        if (offCalls === failOnImageItemNo) {
          throw new Error('simulated mid-image crash')
        }
        return { query: product.name, candidates: [], filteredMismatches: 0 }
      },
    }

    // Use a groundingProvider that throws BudgetExceededError on item #2 to interrupt the run mid-enrichment!
    let groundingCalls = 0
    const interruptingGrounding: ImageGroundingProvider = {
      model: 'gemini-2.5-flash',
      maxCalls: 50,
      callsUsed: () => groundingCalls,
      remainingCalls: () => 50 - groundingCalls,
      async findProductImages() {
        groundingCalls += 1
        if (groundingCalls === failOnImageItemNo) {
          throw new BudgetExceededError({
            reason: 'max_calls',
            callsUsed: 500,
            maxCalls: 500,
            spendUsd: 1,
            maxSpendUsd: 25,
            message: 'simulated interruption mid-image-enrichment',
          })
        }
        return {
          candidates: [],
          filteredMismatches: 0,
          telemetry: {
            model: 'gemini-2.5-flash',
            externalInteractionId: `g-${groundingCalls}`,
            providerCall: {
              status: 'succeeded',
              inputTokens: 50,
              outputTokens: 10,
              latencyMs: 50,
              estimatedCostUsd: null,
              pricingVersion: '2026-12-10',
            },
          },
        }
      },
    }

    await expect(
      runExtractOrReprocess({
        commandKind: 'extract',
        revisionId: katalogRevId,
        stateDir,
        ingestUrl: baseUrl,
        ingestToken: token,
        confirmPaid: true,
        enableCanonicalization: false,
        extractionProvider,
        decisionProvider,
        openFoodFacts: flakyOff,
        groundingProvider: interruptingGrounding,
      })
    ).rejects.toBeInstanceOf(BudgetExceededError)

    const [runId] = readdirSync(path.join(stateDir, 'v2-spool'))
    expect(runId).toBeTruthy()
    expect(extractCalls).toBe(katalogPages)
    expect(decisionCalls).toBe(katalogPages) // All 11 categories completed BEFORE image #2 failed!

    // Also verify partial category resume: roll back last 2 category keys in checkpoint.json
    // (preserving existing checkpoint.json schema) so 9 categories + 1 image are acked, 2 categories + 10 images remain
    const cpFile = checkpointPath(stateDir, runId!)
    const cp = JSON.parse(readFileSync(cpFile, 'utf8')) as {
      ackedPageNos: number[]
      ackedEnrichmentKeys: string[]
      pendingEnrichmentTargets: Array<{
        key: string
        spoolKey: string
        kind: 'category' | 'image'
        targetType: 'product' | 'extraction_item'
        targetId: string
        productInput: Record<string, unknown>
      }>
    }
    expect(cp.ackedPageNos).toHaveLength(katalogPages)
    // Remove last 2 cat-* keys from ackedEnrichmentKeys and re-add them at the END of pendingEnrichmentTargets
    // (after image targets!) to test both partial ackedEnrichmentKeys AND priority sorting on resume
    const catKeys = cp.ackedEnrichmentKeys.filter((k) => k.startsWith('cat-'))
    const imgKeys = cp.ackedEnrichmentKeys.filter((k) => k.startsWith('img-'))
    expect(catKeys).toHaveLength(katalogPages)
    expect(imgKeys).toHaveLength(1)

    const rolledBackCatKeys = new Set(catKeys.slice(-2))
    cp.ackedEnrichmentKeys = [
      ...catKeys.filter((k) => !rolledBackCatKeys.has(k)),
      ...imgKeys,
    ].sort()
    for (const spoolKey of rolledBackCatKeys) {
      const spooledCat = JSON.parse(
        readFileSync(enrichmentJsonSpoolPath(stateDir, runId!, spoolKey), 'utf8')
      ) as {
        targetType: 'product' | 'extraction_item'
        targetId: string
        productInput: Record<string, unknown>
      }
      // Remove spooled file so if it runs again it actually invokes decisionProvider
      rmSync(enrichmentJsonSpoolPath(stateDir, runId!, spoolKey))
      rmSync(enrichmentShaSpoolPath(stateDir, runId!, spoolKey))
      cp.pendingEnrichmentTargets.push({
        key: `cat:${spooledCat.targetType}:${spooledCat.targetId}`,
        spoolKey,
        kind: 'category',
        targetType: spooledCat.targetType,
        targetId: spooledCat.targetId,
        productInput: spooledCat.productInput,
      })
    }
    writeFileSync(cpFile, `${JSON.stringify(cp, null, 2)}\n`, 'utf8')

    // Resume via --run-id with healthy providers -> 0 duplicate OCR calls, 0 duplicate category calls (only the 2 un-acked!)
    failOnImageItemNo = 999
    const resumeOrder: string[] = []
    const resumed = await runExtractOrReprocess({
      commandKind: 'extract',
      revisionId: katalogRevId,
      runId,
      stateDir,
      ingestUrl: baseUrl,
      ingestToken: token,
      confirmPaid: true,
      enableCanonicalization: false,
      extractionProvider,
      decisionProvider: {
        ...decisionProvider,
        async decideChoice(req) {
          resumeOrder.push(`category:${req.input}`)
          return decisionProvider.decideChoice(req)
        },
      },
      openFoodFacts: {
        async searchProductImages(product) {
          resumeOrder.push(`image:${product.name}`)
          return { query: product.name, candidates: [], filteredMismatches: 0 }
        },
      },
      groundingProvider: {
        model: 'gemini-2.5-flash',
        maxCalls: 0,
        callsUsed: () => 0,
        remainingCalls: () => 0,
        async findProductImages() {
          throw new Error('should not be called')
        },
      },
    })

    expect(extractCalls).toBe(katalogPages) // 0 duplicate OCR calls
    expect(resumed.pagesExtractedThisRun).toBe(0)
    expect(resumed.pagesReusedFromSpool).toBe(katalogPages)
    expect(resumed.categorizedCount).toBe(2) // ONLY the 2 un-acked categories ran!
    expect(decisionCalls).toBe(katalogPages + 2) // 0 duplicate category calls for the 9 acked!
    expect(resumed.imageEnrichedCount).toBe(katalogPages - 1) // 10 remaining images ran
    expect(resumed.tilesDeclared).toBe(katalogPages)
    expect(state.categorySuggestions).toHaveLength(katalogPages + 2)
    // The 2 resumed categories ran BEFORE any of the 10 remaining images!
    expect(resumeOrder.slice(0, 2).every((e) => e.startsWith('category:'))).toBe(true)
    expect(resumeOrder.slice(2).every((e) => e.startsWith('image:'))).toBe(true)
  })

  it('enrich-images backfills missing image candidates on a verified spool ($0 duplicate OCR/category), enforces --confirm-paid, and keeps capped items retryable', async () => {
    const token = 'enrich-images-token'
    const { baseUrl, state } = await startMockV2Server(token)
    const stateDir = makeTempDir('rumaq-p5-enrich-images-')

    const disc = await runDiscover({
      storeCode: SUPERINDO_STORE_CODE,
      stateDir,
      ingestUrl: baseUrl,
      ingestToken: token,
      fetcher: makeFixtureFetcher(),
      now: () => new Date('2026-05-12T03:00:00.000Z'),
    })
    const katalogHub = disc.hubs.find((h) => h.hubSlug === 'katalog-super-hemat')!
    const katalogRevId = katalogHub.revisionId!

    let extractCalls = 0
    let decisionCalls = 0
    const pngBytes = makePngBytes(400, 400, 4096)
    const pngSha = sha256Hex(pngBytes)

    const extractionProvider: ExtractionProvider = {
      provider: 'google-ai-studio',
      model: 'gemini-4-hydrogen',
      async extractPage() {
        extractCalls += 1
        const payload = samplePayload(`PRODUCT ${String(extractCalls).padStart(2, '0')}`, 'Bimoli')
        return {
          provider: 'google-ai-studio',
          model: 'gemini-4-hydrogen',
          promptVersion: 'superindo-extract-v2-1',
          thinkingLevel: 'high',
          payload,
          usage: {
            inputTokens: 400,
            outputTokens: 80,
            thinkingTokens: 80,
            cachedInputTokens: 0,
            totalTokens: 560,
            estimatedCostUsd: 0.002,
          },
          rawText: JSON.stringify(payload),
          interactionId: `int-ei-${extractCalls}`,
        }
      },
    }

    const decisionProvider: DecisionProvider = {
      provider: 'google-ai-studio',
      model: 'gemini-decision-1',
      async decideChoice() {
        decisionCalls += 1
        return {
          provider: 'google-ai-studio',
          model: 'gemini-decision-1',
          questionId: 'kategori',
          choice: 'minyak-goreng',
          confidence: 0.95,
          probabilities: { 'minyak-goreng': 0.95 },
          usage: {
            inputTokens: 150,
            outputTokens: 0,
            thinkingTokens: 0,
            cachedInputTokens: 0,
            totalTokens: 150,
            estimatedCostUsd: 0.000015,
          },
        }
      },
    }

    // Initial extract run with --skip-image-enrichment so OCR & categories are done and we can seed
    // a mixed spool state matching Campaign A (populated, attempted, failed/unpopulated, and pending).
    const extRes = await runExtractOrReprocess({
      commandKind: 'extract',
      revisionId: katalogRevId,
      stateDir,
      ingestUrl: baseUrl,
      ingestToken: token,
      confirmPaid: true,
      skipImageEnrichment: true,
      enableCanonicalization: false,
      extractionProvider,
      decisionProvider,
    })
    const runId = extRes.runId!
    expect(extractCalls).toBe(11)
    expect(decisionCalls).toBe(11)

    // Seed 4 image spool states in sorted spoolKey order:
    // - img-item-...01: legacy spool WITHOUT rejectedCandidates/thinkingLevel, candidates present -> alreadyPopulated (skip!)
    // - img-item-...02: legacy spool WITHOUT rejectedCandidates/thinkingLevel, 0 candidates + telemetry present -> alreadyAttempted (skip!)
    // - img-item-...03: failed spool (0 candidates, groundingTelemetry: null) -> eligible #1
    // - img-item-...04: failed spool (0 candidates, groundingTelemetry: null) -> eligible #2
    // - img-item-...05: un-acked pendingEnrichmentTarget (not yet in enrichments/) -> eligible #3
    const ext01 = makeUuid(5001)
    const ext02 = makeUuid(5002)
    const ext03 = makeUuid(5003)
    const ext04 = makeUuid(5004)
    const ext05 = makeUuid(5005)

    const baseInput = {
      name: 'Minyak Goreng 2L',
      brand: 'Bimoli',
      sizeLabel: '2L',
      packLabel: 'pch',
      variant: null,
    }

    // Write legacy spool #1 (no rejectedCandidates field) directly to prove backward compatibility
    const legacyPopulated = {
      schemaVersion: 1,
      kind: 'image',
      spoolKey: `img-item-${ext01}`,
      runId,
      targetType: 'extraction_item',
      targetId: ext01,
      productInput: { ...baseInput, name: 'Populated Item' },
      candidates: [
        {
          source: 'open_food_facts',
          sourceUrl: 'https://images.openfoodfacts.org/populated.png',
          attribution: 'Open Food Facts contributors',
          imageKind: 'exact_packshot',
          brandMatchStatus: 'matched',
          sourceBrand: 'Bimoli',
          sha256Hex: pngSha,
          mimeType: 'image/png',
          sizeBytes: pngBytes.byteLength,
          width: 400,
          height: 400,
          bytesBase64: Buffer.from(pngBytes).toString('base64'),
        },
      ],
      usedGroundingFallback: false,
      groundingSkippedReason: 'off_had_candidates',
      groundingTelemetry: null,
      recordedAtUtc: '2026-12-13T09:00:00.000Z',
    }
    const legacyPopJson = `${JSON.stringify(legacyPopulated, null, 2)}\n`
    writeFileSync(enrichmentJsonSpoolPath(stateDir, runId, legacyPopulated.spoolKey), legacyPopJson)
    writeFileSync(
      enrichmentShaSpoolPath(stateDir, runId, legacyPopulated.spoolKey),
      `${sha256TextHex(legacyPopJson)}\n`
    )

    // Write legacy spool #2 (no thinkingLevel, no rejectedCandidates, 0 candidates + telemetry present)
    const legacyAttempted = {
      schemaVersion: 1,
      kind: 'image',
      spoolKey: `img-item-${ext02}`,
      runId,
      targetType: 'extraction_item',
      targetId: ext02,
      productInput: { ...baseInput, name: 'Already Attempted Item' },
      candidates: [],
      usedGroundingFallback: true,
      groundingSkippedReason: null,
      groundingTelemetry: {
        model: 'gemini-4-hydrogen',
        externalInteractionId: 'int-old-attempted',
        providerCall: {
          externalInteractionId: 'int-old-attempted',
          status: 'succeeded',
          inputTokens: 100,
          outputTokens: 20,
          latencyMs: 50,
          estimatedCostUsd: 0.0003,
          pricingVersion: '2026-12-10',
        },
      },
      recordedAtUtc: '2026-12-13T09:00:00.000Z',
    }
    const legacyAttJson = `${JSON.stringify(legacyAttempted, null, 2)}\n`
    writeFileSync(enrichmentJsonSpoolPath(stateDir, runId, legacyAttempted.spoolKey), legacyAttJson)
    writeFileSync(
      enrichmentShaSpoolPath(stateDir, runId, legacyAttempted.spoolKey),
      `${sha256TextHex(legacyAttJson)}\n`
    )

    // Write failed spools #3 & #4 using writeSpooledEnrichment
    await writeSpooledEnrichment(stateDir, {
      schemaVersion: 1,
      kind: 'image',
      spoolKey: `img-item-${ext03}`,
      runId,
      targetType: 'extraction_item',
      targetId: ext03,
      productInput: { ...baseInput, name: 'Eligible Item 03' },
      candidates: [],
      usedGroundingFallback: true,
      groundingSkippedReason: null,
      groundingTelemetry: null,
      rejectedCandidates: [
        { sourceUrl: 'gemini:google_search_grounding', reason: 'grounding_error: 404 retired' },
      ],
      recordedAtUtc: '2026-12-13T09:00:00.000Z',
    })
    await writeSpooledEnrichment(stateDir, {
      schemaVersion: 1,
      kind: 'image',
      spoolKey: `img-item-${ext04}`,
      runId,
      targetType: 'extraction_item',
      targetId: ext04,
      productInput: { ...baseInput, name: 'Eligible Item 04' },
      candidates: [],
      usedGroundingFallback: true,
      groundingSkippedReason: null,
      groundingTelemetry: null,
      recordedAtUtc: '2026-12-13T09:00:00.000Z',
    })

    // Update checkpoint with acked 1..4 and pending #5
    const loadedBefore = await loadAndVerifyRunSpool({
      stateDir,
      runId,
      revisionId: katalogRevId,
    })
    expect(loadedBefore.checkpoint).not.toBeNull()
    await saveSpoolCheckpoint(stateDir, {
      ...loadedBefore.checkpoint!,
      ackedEnrichmentKeys: [
        ...loadedBefore.checkpoint!.ackedEnrichmentKeys,
        `img-item-${ext01}`,
        `img-item-${ext02}`,
        `img-item-${ext03}`,
        `img-item-${ext04}`,
      ].sort(),
      pendingEnrichmentTargets: [
        {
          key: `img:extraction_item:${ext05}`,
          spoolKey: `img-item-${ext05}`,
          kind: 'image',
          targetType: 'extraction_item',
          targetId: ext05,
          productInput: { ...baseInput, name: 'Pending Target 05' },
        },
      ],
      updatedAtUtc: '2026-12-13T09:05:00.000Z',
    })

    // 1. Missing --confirm-paid fails closed (exit 2) before any network call
    const reqCountBeforeGuard = state.requests.length
    await expect(
      runEnrichImages({
        revisionId: katalogRevId,
        runId,
        stateDir,
        ingestUrl: baseUrl,
        ingestToken: token,
      })
    ).rejects.toBeInstanceOf(ConfirmPaidRequiredError)
    expect(
      await runEnrichImagesCli({
        revisionId: katalogRevId,
        runId,
        stateDir,
        ingestUrl: baseUrl,
        ingestToken: token,
      })
    ).toBe(2)
    expect(state.requests.length).toBe(reqCountBeforeGuard)

    // 2. Missing checkpoint fails closed (exit 1)
    expect(
      await runEnrichImagesCli({
        revisionId: katalogRevId,
        runId: makeUuid(9999),
        stateDir,
        ingestUrl: baseUrl,
        ingestToken: token,
        confirmPaid: true,
      })
    ).toBe(1)

    // 3. --dry-run counts eligibleTargets=3, alreadyPopulated=1, alreadyAttempted=1 at $0 spend
    const dryLogs: string[] = []
    const dryRes = await runEnrichImages({
      revisionId: katalogRevId,
      runId,
      stateDir,
      ingestUrl: baseUrl,
      ingestToken: token,
      dryRun: true,
      maxCalls: 200,
      maxSpendUsd: 4.5,
      maxImageGroundingCalls: 2,
      log: (m) => dryLogs.push(m),
    })
    expect(dryRes.dryRun).toBe(true)
    expect(dryRes.eligibleTargets).toBe(3)
    expect(dryRes.alreadyPopulated).toBe(1)
    expect(dryRes.alreadyAttempted).toBe(1)
    expect(dryRes.budget.spendUsd).toBe(0)
    expect(dryLogs.join('\n')).toContain('eligibleTargets=3 alreadyPopulated=1 alreadyAttempted=1')

    // 4. --confirm-paid with maxImageGroundingCalls=2:
    //    - Item 03: OFF empty -> grounding #1 finds valid PNG -> uploaded with telemetry!
    //    - Item 04: OFF 503 (recorded in rejectedCandidates) -> grounding #2 finds valid PNG -> uploaded with telemetry!
    //    - Item 05: OFF empty -> capped by max_grounding_calls_reached -> groundingTelemetry stays null (retryable!)
    const seenProducts: string[] = []
    let offCalls = 0
    let groundingCalls = 0

    const makeMockOff = (): OpenFoodFactsClient => ({
      async searchProductImages(product) {
        offCalls += 1
        seenProducts.push(product.name)
        if (product.name === 'Eligible Item 04') {
          throw new Error('HTTP 503')
        }
        return { query: product.name, candidates: [], filteredMismatches: 0 }
      },
    })

    const makeCappedGrounding = (cap: number): ImageGroundingProvider => {
      let used = 0
      return {
        model: 'gemini-helium',
        maxCalls: cap,
        callsUsed: () => used,
        remainingCalls: () => Math.max(0, cap - used),
        async findProductImages(req) {
          used += 1
          groundingCalls += 1
          return {
            candidates: [
              {
                source: 'gemini_search_grounding',
                sourceUrl: `https://cdn.example.id/${req.product.name.toLowerCase().replaceAll(' ', '-')}.png`,
                attribution: 'Retail CDN',
                imageKind: 'exact_packshot',
                brandMatchStatus: 'matched',
                sourceBrand: 'Bimoli',
              },
            ],
            filteredMismatches: 0,
            telemetry: {
              model: 'gemini-helium',
              thinkingLevel: 'low',
              externalInteractionId: `int-g-${groundingCalls}`,
              providerCall: {
                externalInteractionId: `int-g-${groundingCalls}`,
                status: 'succeeded',
                inputTokens: 120,
                outputTokens: 30,
                thinkingTokens: 10,
                cachedInputTokens: 0,
                latencyMs: 85,
                estimatedCostUsd: 0.00048,
                pricingVersion: '2026-12-10',
              },
            },
          }
        },
      }
    }

    const cliOut: string[] = []
    const cliCode = await runEnrichImagesCli(
      {
        revisionId: katalogRevId,
        runId,
        stateDir,
        ingestUrl: baseUrl,
        ingestToken: token,
        confirmPaid: true,
        maxImageGroundingCalls: 2,
        openFoodFacts: makeMockOff(),
        groundingProvider: makeCappedGrounding(2),
        downloadOptions: {
          dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
          fetch: async () =>
            new Response(Buffer.from(pngBytes), {
              status: 200,
              headers: { 'content-type': 'image/png' },
            }),
        },
      },
      { stdout: (m) => cliOut.push(m) }
    )
    expect(cliCode).toBe(0)
    expect(cliOut.join('')).toContain('[enrich-images] ok')
    expect(extractCalls).toBe(11) // 0 duplicate OCR calls!
    expect(decisionCalls).toBe(11) // 0 duplicate category calls!
    expect(seenProducts).toEqual(['Eligible Item 03', 'Eligible Item 04', 'Pending Target 05'])
    expect(offCalls).toBe(3)
    expect(groundingCalls).toBe(2)
    expect(state.imageCandidates).toHaveLength(2)

    // Verify grounding model release was registered with thinkingLevel: 'low' and attached on candidate uploads
    const groundingReleaseId = state.releases.modelReleases.get(
      'google-ai-studio:gemini-helium:low'
    )
    expect(groundingReleaseId).toBeTruthy()
    expect(state.imageCandidates[0]!.headers['x-model-release-id']).toBe(groundingReleaseId)
    expect(state.imageCandidates[0]!.headers['x-provider-input-tokens']).toBe('120')

    // Verify run events only used valid runEventTypeSchema values
    const runEvents = state.runs.get(runId)!.events.map((e) => e.eventType)
    expect(runEvents).toContain('enrichment.started')
    expect(runEvents).toContain('enrichment.image_staged')
    expect(runEvents).toContain('enrichment.completed')

    // Verify spool persistence for item 04 (rejectedCandidates) and item 05 (groundingTelemetry === null)
    const verifiedAfterFirst = await loadAndVerifyRunSpool({
      stateDir,
      runId,
      revisionId: katalogRevId,
    })
    const spooled04 = verifiedAfterFirst.enrichments.get(`img-item-${ext04}`)
    expect(spooled04?.kind).toBe('image')
    if (spooled04?.kind === 'image') {
      expect(spooled04.candidates).toHaveLength(1)
      expect(spooled04.groundingTelemetry?.thinkingLevel).toBe('low')
      expect(spooled04.rejectedCandidates).toEqual([
        {
          sourceUrl: buildOpenFoodFactsSearchUrl({ ...baseInput, name: 'Eligible Item 04' }),
          reason: 'off_error: HTTP 503',
        },
      ])
    }
    const spooled05 = verifiedAfterFirst.enrichments.get(`img-item-${ext05}`)
    expect(spooled05?.kind).toBe('image')
    if (spooled05?.kind === 'image') {
      expect(spooled05.candidates).toEqual([])
      expect(spooled05.groundingSkippedReason).toBe('max_grounding_calls_reached')
      expect(spooled05.groundingTelemetry).toBeNull()
    }
    expect(verifiedAfterFirst.checkpoint?.groundingModelReleaseId).toBe(groundingReleaseId)
    expect(verifiedAfterFirst.checkpoint?.pendingEnrichmentTargets).toEqual([])

    // 5. Second enrich-images run retries ONLY capped item 05!
    seenProducts.length = 0
    const secondRes = await runEnrichImages({
      revisionId: katalogRevId,
      runId,
      stateDir,
      ingestUrl: baseUrl,
      ingestToken: token,
      confirmPaid: true,
      maxImageGroundingCalls: 5,
      openFoodFacts: makeMockOff(),
      groundingProvider: makeCappedGrounding(5),
      downloadOptions: {
        dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
        fetch: async () =>
          new Response(Buffer.from(pngBytes), {
            status: 200,
            headers: { 'content-type': 'image/png' },
          }),
      },
    })
    expect(secondRes.eligibleTargets).toBe(1)
    expect(secondRes.alreadyPopulated).toBe(3)
    expect(secondRes.alreadyAttempted).toBe(1)
    expect(secondRes.candidatesUploadedCount).toBe(1)
    expect(seenProducts).toEqual(['Pending Target 05'])
    expect(state.imageCandidates).toHaveLength(3)

    // 6. Third dry-run shows 0 eligible targets remaining
    const thirdDry = await runEnrichImages({
      revisionId: katalogRevId,
      runId,
      stateDir,
      ingestUrl: baseUrl,
      ingestToken: token,
      dryRun: true,
    })
    expect(thirdDry.eligibleTargets).toBe(0)
    expect(thirdDry.alreadyPopulated).toBe(4)
    expect(thirdDry.alreadyAttempted).toBe(1)
  })

  it('wires #932 end-to-end: $0 alias skip, batched Canonicalizer, conditional < 0.80 multimodal box_2d retry, canonicalized OFF, resume, and quarantine', async () => {
    const token = 'slice-932-token'
    const { baseUrl, state } = await startMockV2Server(token)
    const stateDir = makeTempDir('rumaq-p5-932-e2e-')

    // Seed an existing approved product so tile #1 hits alias skip ($0 canonicalizer cost)
    const existingApprovedProdId = makeUuid(9001)
    state.matchedExistingProductId = existingApprovedProdId

    // Serve real decodable 400x400 JPEGs (unique hash per page) so cropTileFromPageBytes crops real pixels for multimodal retry
    let jpegSeq = 0
    const baseFetcher = makeFixtureFetcher()
    const realJpegFetcher: PlainFetcher = {
      ...baseFetcher,
      fetchBytes() {
        jpegSeq += 1
        const buf = new Uint8Array(400 * 400 * 4).fill(80 + ((jpegSeq * 13) % 150))
        const pageJpeg = new Uint8Array(
          jpeg.encode(
            {
              width: 400,
              height: 400,
              data: buf,
            },
            85
          ).data
        )
        return Effect.succeed({
          bytes: pageJpeg,
          contentType: 'image/jpeg',
        })
      },
    }

    const disc = await runDiscover({
      storeCode: SUPERINDO_STORE_CODE,
      stateDir,
      ingestUrl: baseUrl,
      ingestToken: token,
      fetcher: realJpegFetcher,
      now: () => new Date('2026-05-12T03:00:00.000Z'),
    })
    const koranRevId = disc.hubs.find((h) => h.hubSlug === 'promo-koran')!.revisionId!

    // Page 1 returns 2 tiles:
    // - Tile 1 matches existingApprovedProdId ($0 alias skip -> NOT sent to canonicalizer!)
    // - Tile 2 is unmatched noisy OCR ("MAMY POKO DIAPERS BABY PANTS L52'S, XL46'S") -> canonicalized AND <0.80 text confidence triggers multimodal crop retry!
    const extractionProvider: ExtractionProvider = {
      provider: 'google-ai-studio',
      model: 'gemini-4-hydrogen',
      async extractPage() {
        const payload: ExtractedPagePayload = {
          printedPageValidity: null,
          pageType: 'promo_koran',
          regions: {
            pricedTiles: [
              {
                name: 'BIMOLI MINYAK GORENG PCH 2L',
                brand: 'Bimoli',
                size: { raw: '2L', value: 2000, unit: 'ml' },
                pack: 'pch',
                form: null,
                variant: null,
                priceRoles: [
                  {
                    basis: 'shelf',
                    amountIdr: 34900,
                    literalPriceText: 'Rp 34.900',
                    perUnitBasis: null,
                  },
                ],
                memberPrice: null,
                originalPrice: null,
                promoConditions: {
                  promoLabels: [],
                  multiBuy: null,
                  paymentOrChannelCondition: null,
                  regionalNote: null,
                },
                quantityLimit: null,
                validDates: null,
                expectedDisposition: 'accepted',
                expectedReasonCode: null,
                notes: null,
                box_2d: [100, 100, 400, 400],
              },
              {
                name: "MAMY POKO PANTS BOY & GIRL BAG L52'S, XL46'S",
                brand: 'MamyPoko',
                size: { raw: "L52'S, XL46'S", value: null, unit: null },
                pack: 'BAG',
                form: 'Pants',
                variant: null,
                priceRoles: [
                  {
                    basis: 'shelf',
                    amountIdr: 129900,
                    literalPriceText: 'Rp 129.900',
                    perUnitBasis: null,
                  },
                ],
                memberPrice: null,
                originalPrice: null,
                promoConditions: {
                  promoLabels: [],
                  multiBuy: null,
                  paymentOrChannelCondition: null,
                  regionalNote: null,
                },
                quantityLimit: null,
                validDates: null,
                expectedDisposition: 'accepted',
                expectedReasonCode: null,
                notes: null,
                box_2d: [500, 500, 900, 900],
              },
            ],
            noPriceRegions: [],
            deliberateOmissions: [],
          },
        }
        return {
          provider: 'google-ai-studio',
          model: 'gemini-4-hydrogen',
          promptVersion: 'superindo-extract-v2-1',
          thinkingLevel: 'high',
          payload,
          usage: {
            inputTokens: 1000,
            outputTokens: 200,
            thinkingTokens: 100,
            cachedInputTokens: 0,
            totalTokens: 1300,
            estimatedCostUsd: 0.00375,
          },
          rawText: JSON.stringify(payload),
          interactionId: 'int-932-ocr',
        }
      },
    }

    let canonCalls = 0
    const seenCanonIds: string[] = []
    const canonicalizationProvider: CanonicalizationProvider = {
      provider: 'google-ai-studio',
      model: 'gemini-4-hydrogen',
      async canonicalizeBatch(req) {
        canonCalls += 1
        for (const item of req.items) seenCanonIds.push(item.extractionItemId)
        return {
          provider: 'google-ai-studio',
          model: 'gemini-4-hydrogen',
          promptVersion: req.promptVersion,
          thinkingLevel: 'low',
          items: req.items.map((item) => ({
            extractionItemId: item.extractionItemId,
            brand: 'MamyPoko',
            name: 'Pants Boy & Girl',
            variant: 'L / XL',
            sizeValue: null,
            sizeUnit: null,
            packCount: 1,
            sizeLabel: null,
            packLabel: 'Bag',
            form: 'Celana',
            isMultiSizeBundle: true,
            suggestedSplitSkus: [
              {
                brand: 'MamyPoko',
                name: 'Pants Boy & Girl',
                variant: 'L',
                sizeValue: 52,
                sizeUnit: 'pcs',
                packCount: 1,
                packLabel: 'Bag',
                form: 'Celana',
                shelfPriceIdr: 129900,
                memberPriceIdr: null,
              },
              {
                brand: 'MamyPoko',
                name: 'Pants Boy & Girl',
                variant: 'XL',
                sizeValue: 46,
                sizeUnit: 'pcs',
                packCount: 1,
                packLabel: 'Bag',
                form: 'Celana',
                shelfPriceIdr: 129900,
                memberPriceIdr: null,
              },
            ],
            notes: null,
          })),
          usage: {
            inputTokens: 800,
            outputTokens: 300,
            thinkingTokens: 100,
            cachedInputTokens: 0,
            totalTokens: 1200,
            estimatedCostUsd: 0.0042,
          },
          rawText: '{"items":[]}',
          interactionId: 'int-932-canon',
        }
      },
    }

    const decisionCallsObserved: Array<{ input: string; hasImage: boolean }> = []
    const decisionProvider: DecisionProvider = {
      provider: 'google-ai-studio',
      model: 'gemini-decision-1',
      async decideChoice(req) {
        const hasImage = Boolean(req.image)
        decisionCallsObserved.push({ input: req.input, hasImage })
        // Existing product (Bimoli) scores high on text-only (>=0.80 -> 0 multimodal retry!)
        if (req.input.toLowerCase().includes('bimoli')) {
          return {
            provider: 'google-ai-studio',
            model: 'gemini-decision-1',
            questionId: 'kategori',
            choice: 'minyak-goreng',
            confidence: 0.96,
            probabilities: { 'minyak-goreng': 0.96 } as Record<string, number>,
            usage: {
              inputTokens: 200,
              outputTokens: 0,
              thinkingTokens: 0,
              cachedInputTokens: 0,
              totalTokens: 200,
              estimatedCostUsd: 0.00002,
            },
          }
        }
        // Canonicalized MamyPoko scores 0.72 text-only -> triggers multimodal crop retry -> 0.94!
        if (!hasImage) {
          return {
            provider: 'google-ai-studio',
            model: 'gemini-decision-1',
            questionId: 'kategori',
            choice: 'lainnya',
            confidence: 0.72,
            probabilities: { lainnya: 0.72 } as Record<string, number>,
            usage: {
              inputTokens: 210,
              outputTokens: 0,
              thinkingTokens: 0,
              cachedInputTokens: 0,
              totalTokens: 210,
              estimatedCostUsd: 0.000021,
            },
          }
        }
        return {
          provider: 'google-ai-studio',
          model: 'gemini-decision-1',
          questionId: 'kategori',
          choice: 'popok-perlengkapan-bayi',
          confidence: 0.94,
          probabilities: { 'popok-perlengkapan-bayi': 0.94 } as Record<string, number>,
          usage: {
            inputTokens: 280,
            outputTokens: 0,
            thinkingTokens: 0,
            cachedInputTokens: 0,
            totalTokens: 280,
            estimatedCostUsd: 0.000028,
          },
        }
      },
    }

    const offQueriedNames: string[] = []
    const openFoodFacts: OpenFoodFactsClient = {
      async searchProductImages(product) {
        offQueriedNames.push(`${product.brand ?? ''}:${product.name}:${product.packLabel ?? ''}`)
        return { query: product.name, candidates: [], filteredMismatches: 0 }
      },
    }

    const res = await runExtractOrReprocess({
      commandKind: 'extract',
      revisionId: koranRevId,
      stateDir,
      ingestUrl: baseUrl,
      ingestToken: token,
      confirmPaid: true,
      canonicalizerBatchSize: 25,
      enableMultimodalDecisionRetry: true,
      extractionProvider,
      canonicalizationProvider,
      decisionProvider,
      openFoodFacts,
      groundingProvider: {
        model: 'gemini-4-hydrogen',
        maxCalls: 0,
        callsUsed: () => 0,
        remainingCalls: () => 0,
        async findProductImages() {
          throw new Error('should not call grounding')
        },
      },
    })

    // 1. Only tile #2 (unmatched) was canonicalized; tile #1 (matched existing product) skipped at $0!
    expect(canonCalls).toBe(1)
    expect(seenCanonIds).toHaveLength(1)
    expect(res.canonicalizedCount).toBe(1)
    expect(res.categorizedCount).toBe(2)
    expect(res.multimodalRetriedCount).toBe(1)
    expect(res.tilesDeclared).toBe(2)
    expect(state.canonicalizations).toHaveLength(1)

    // 2. Decision calls: Bimoli text-only (0.96), MamyPoko text-only using canonicalized text (0.72), MamyPoko multimodal crop (0.94)!
    expect(decisionCallsObserved).toHaveLength(3)
    expect(decisionCallsObserved[0]!.hasImage).toBe(false)
    expect(decisionCallsObserved[1]!.hasImage).toBe(false)
    expect(decisionCallsObserved[1]!.input).toBe('MamyPoko Pants Boy & Girl L / XL Bag Celana')
    expect(decisionCallsObserved[2]!.hasImage).toBe(true)
    expect(decisionCallsObserved[2]!.input).toBe('MamyPoko Pants Boy & Girl L / XL Bag Celana')

    // 3. Category suggestions wire telemetry includes additionalProviderCalls + winning inputModality = 'text_and_crop'
    const mmCatSuggestion = state.categorySuggestions.find((s) =>
      Array.isArray(s.additionalProviderCalls)
    ) as {
      additionalProviderCalls?: Array<{ capability?: string; inputTokens: number }>
      suggestions: Array<{ inputModality?: string; suggestedSlug: string; confidence: number }>
    }
    expect(mmCatSuggestion).toBeTruthy()
    expect(mmCatSuggestion.additionalProviderCalls).toHaveLength(1)
    expect(mmCatSuggestion.additionalProviderCalls![0]!.capability).toBe(
      'categorize_decision_multimodal'
    )
    expect(mmCatSuggestion.suggestions[0]!.inputModality).toBe('text_and_crop')
    expect(mmCatSuggestion.suggestions[0]!.suggestedSlug).toBe('popok-perlengkapan-bayi')
    expect(mmCatSuggestion.suggestions[0]!.confidence).toBe(0.94)

    // 4. OFF image search received clean canonicalized name for tile #2!
    expect(offQueriedNames).toContain('MamyPoko:Pants Boy & Girl:Bag')

    // 5. Verify spooled canon-batch-01.json + cat-item-* with retryResult & resume produces 0 duplicate calls
    const runId = res.runId!
    const verified = await loadAndVerifyRunSpool({
      stateDir,
      runId,
      revisionId: koranRevId,
    })
    expect(verified.enrichments.get('canon-batch-01')?.kind).toBe('canonicalization')
    const resumed = await runExtractOrReprocess({
      commandKind: 'extract',
      revisionId: koranRevId,
      runId,
      stateDir,
      ingestUrl: baseUrl,
      ingestToken: token,
      confirmPaid: true,
      extractionProvider,
      canonicalizationProvider,
      decisionProvider,
      openFoodFacts,
    })
    expect(canonCalls).toBe(1)
    expect(decisionCallsObserved).toHaveLength(3)
    expect(resumed.canonicalizedCount).toBe(0)

    // 6. Corrupt canon-batch-01.json fails closed with SpoolQuarantineError
    const canonPath = enrichmentJsonSpoolPath(stateDir, runId, 'canon-batch-01')
    writeFileSync(canonPath, '{"corrupted": true}\n', 'utf8')
    await expect(
      runExtractOrReprocess({
        commandKind: 'extract',
        revisionId: koranRevId,
        runId,
        stateDir,
        ingestUrl: baseUrl,
        ingestToken: token,
        confirmPaid: true,
        extractionProvider,
        canonicalizationProvider,
        decisionProvider,
      })
    ).rejects.toBeInstanceOf(SpoolQuarantineError)
    expect(state.runs.get(runId)!.quarantined).toBe(true)
  })

  it('gracefully falls back to raw OCR text when canonicalizer fails with INVALID_JSON while recording failed spend', async () => {
    const token = 'slice-932-fallback-token'
    const { baseUrl, state } = await startMockV2Server(token)
    const stateDir = makeTempDir('rumaq-p5-932-fallback-')

    const disc = await runDiscover({
      storeCode: SUPERINDO_STORE_CODE,
      stateDir,
      ingestUrl: baseUrl,
      ingestToken: token,
      fetcher: makeFixtureFetcher(),
      now: () => new Date('2026-05-12T03:00:00.000Z'),
    })
    const koranRevId = disc.hubs.find((h) => h.hubSlug === 'promo-koran')!.revisionId!

    const decisionInputs: string[] = []
    const res = await runExtractOrReprocess({
      commandKind: 'extract',
      revisionId: koranRevId,
      stateDir,
      ingestUrl: baseUrl,
      ingestToken: token,
      confirmPaid: true,
      skipImageEnrichment: true,
      extractionProvider: {
        provider: 'google-ai-studio',
        model: 'gemini-4-hydrogen',
        async extractPage() {
          const payload = samplePayload('RAW NOISY KRP UDANG 380G', 'Finna')
          return {
            provider: 'google-ai-studio',
            model: 'gemini-4-hydrogen',
            promptVersion: 'superindo-extract-v2-1',
            thinkingLevel: 'high',
            payload,
            usage: {
              inputTokens: 500,
              outputTokens: 100,
              thinkingTokens: 50,
              cachedInputTokens: 0,
              totalTokens: 650,
              estimatedCostUsd: 0.001875,
            },
            rawText: JSON.stringify(payload),
          }
        },
      },
      canonicalizationProvider: {
        provider: 'google-ai-studio',
        model: 'gemini-4-hydrogen',
        async canonicalizeBatch() {
          throw new GoogleAiProviderError({
            code: 'INVALID_JSON',
            model: 'gemini-4-hydrogen',
            message: 'bad json',
            rawText: '{bad',
            interactionId: 'int-bad-canon',
            usage: {
              inputTokens: 400,
              outputTokens: 50,
              thinkingTokens: 20,
              cachedInputTokens: 0,
              totalTokens: 470,
              estimatedCostUsd: 0.001125,
            },
          })
        },
      },
      decisionProvider: {
        provider: 'google-ai-studio',
        model: 'gemini-decision-1',
        async decideChoice(req) {
          decisionInputs.push(req.input)
          return {
            provider: 'google-ai-studio',
            model: 'gemini-decision-1',
            questionId: 'kategori',
            choice: 'biskuit-kue-kerupuk',
            confidence: 0.91,
            probabilities: { 'biskuit-kue-kerupuk': 0.91 },
            usage: {
              inputTokens: 150,
              outputTokens: 0,
              thinkingTokens: 0,
              cachedInputTokens: 0,
              totalTokens: 150,
              estimatedCostUsd: 0.000015,
            },
          }
        },
      },
    })

    expect(res.canonicalizedCount).toBe(0)
    expect(res.categorizedCount).toBe(1)
    // Failed canonicalizer call telemetry was recorded to server + BudgetGuard
    expect(state.canonicalizations).toHaveLength(1)
    expect(state.canonicalizations[0]!.providerCall).toMatchObject({
      status: 'failed',
      inputTokens: 400,
    })
    expect(res.budget.callsUsed).toBe(3) // 1 OCR + 1 failed canon + 1 decision
    expect(decisionInputs[0]).toContain('RAW NOISY KRP UDANG 380G')
  })

  it('defaults to Arm B text-only (no multimodal retry) when enableMultimodalDecisionRetry is omitted', async () => {
    const token = 'slice-932-arm-b-default-token'
    const { baseUrl, state } = await startMockV2Server(token)
    const stateDir = makeTempDir('rumaq-p5-932-arm-b-default-')

    // Serve real decodable 400x400 JPEGs (unique hash per page) so a multimodal retry WOULD fire if enabled by default.
    let jpegSeq = 0
    const baseFetcher = makeFixtureFetcher()
    const realJpegFetcher: PlainFetcher = {
      ...baseFetcher,
      fetchBytes() {
        jpegSeq += 1
        const buf = new Uint8Array(400 * 400 * 4).fill(80 + ((jpegSeq * 13) % 150))
        const pageJpeg = new Uint8Array(
          jpeg.encode(
            {
              width: 400,
              height: 400,
              data: buf,
            },
            85
          ).data
        )
        return Effect.succeed({
          bytes: pageJpeg,
          contentType: 'image/jpeg',
        })
      },
    }

    const disc = await runDiscover({
      storeCode: SUPERINDO_STORE_CODE,
      stateDir,
      ingestUrl: baseUrl,
      ingestToken: token,
      fetcher: realJpegFetcher,
      now: () => new Date('2026-05-12T03:00:00.000Z'),
    })
    const koranRevId = disc.hubs.find((h) => h.hubSlug === 'promo-koran')!.revisionId!

    const decisionCallsObserved: Array<{ input: string; hasImage: boolean }> = []
    const res = await runExtractOrReprocess({
      commandKind: 'extract',
      revisionId: koranRevId,
      stateDir,
      ingestUrl: baseUrl,
      ingestToken: token,
      confirmPaid: true,
      skipImageEnrichment: true,
      extractionProvider: {
        provider: 'google-ai-studio',
        model: 'gemini-4-hydrogen',
        async extractPage() {
          const payload: ExtractedPagePayload = {
            printedPageValidity: null,
            pageType: 'promo_koran',
            regions: {
              pricedTiles: [
                {
                  name: 'FINNA KRP UDANG 380G',
                  brand: 'Finna',
                  size: { raw: '380g', value: 380, unit: 'g' },
                  pack: 'BAG',
                  form: null,
                  variant: null,
                  priceRoles: [
                    {
                      basis: 'shelf',
                      amountIdr: 25900,
                      literalPriceText: 'Rp 25.900',
                      perUnitBasis: null,
                    },
                  ],
                  memberPrice: null,
                  originalPrice: null,
                  promoConditions: {
                    promoLabels: [],
                    multiBuy: null,
                    paymentOrChannelCondition: null,
                    regionalNote: null,
                  },
                  quantityLimit: null,
                  validDates: null,
                  expectedDisposition: 'accepted',
                  expectedReasonCode: null,
                  notes: null,
                  box_2d: [100, 100, 600, 600],
                },
              ],
              noPriceRegions: [],
              deliberateOmissions: [],
            },
          }
          return {
            provider: 'google-ai-studio',
            model: 'gemini-4-hydrogen',
            promptVersion: 'superindo-extract-v2-1',
            thinkingLevel: 'high',
            payload,
            usage: {
              inputTokens: 500,
              outputTokens: 100,
              thinkingTokens: 50,
              cachedInputTokens: 0,
              totalTokens: 650,
              estimatedCostUsd: 0.001875,
            },
            rawText: JSON.stringify(payload),
          }
        },
      },
      canonicalizationProvider: {
        provider: 'google-ai-studio',
        model: 'gemini-4-hydrogen',
        async canonicalizeBatch(req) {
          return {
            provider: 'google-ai-studio',
            model: 'gemini-4-hydrogen',
            promptVersion: req.promptVersion,
            thinkingLevel: 'low',
            items: req.items.map((item) => ({
              extractionItemId: item.extractionItemId,
              brand: 'Finna',
              name: 'Kerupuk Udang',
              variant: null,
              sizeValue: 380,
              sizeUnit: 'g',
              packCount: 1,
              sizeLabel: '380 g',
              packLabel: 'Bag',
              form: null,
              isMultiSizeBundle: false,
              suggestedSplitSkus: [],
              notes: null,
            })),
            usage: {
              inputTokens: 400,
              outputTokens: 150,
              thinkingTokens: 40,
              cachedInputTokens: 0,
              totalTokens: 590,
              estimatedCostUsd: 0.002,
            },
            rawText: '{"items":[]}',
          }
        },
      },
      decisionProvider: {
        provider: 'google-ai-studio',
        model: 'gemini-decision-1',
        async decideChoice(req) {
          decisionCallsObserved.push({ input: req.input, hasImage: Boolean(req.image) })
          return {
            provider: 'google-ai-studio',
            model: 'gemini-decision-1',
            questionId: 'kategori',
            choice: 'lainnya',
            confidence: 0.65,
            probabilities: { lainnya: 0.65 },
            usage: {
              inputTokens: 180,
              outputTokens: 0,
              thinkingTokens: 0,
              cachedInputTokens: 0,
              totalTokens: 180,
              estimatedCostUsd: 0.000018,
            },
          }
        },
      },
    })

    expect(res.canonicalizedCount).toBe(1)
    expect(res.categorizedCount).toBe(1)
    expect(res.multimodalRetriedCount).toBe(0)
    expect(decisionCallsObserved).toHaveLength(1)
    expect(decisionCallsObserved[0]!.hasImage).toBe(false)
    expect(decisionCallsObserved[0]!.input).toBe('Finna Kerupuk Udang 380 g Bag')

    const catSuggestion = state.categorySuggestions[0] as {
      additionalProviderCalls?: Array<{ capability?: string }>
      suggestions: Array<{ inputModality?: string; confidence: number }>
    }
    expect(
      (catSuggestion.additionalProviderCalls ?? []).some(
        (c) => c.capability === 'categorize_decision_multimodal'
      )
    ).toBe(false)
    expect(catSuggestion.suggestions[0]!.inputModality).toBe('text_only')
  })

  it('splits failed canonicalizer batch (25 -> 5 -> 1), salvages 24 items, falls back 1 poison item, and records cumulative usage', async () => {
    const token = 'chunk-retry-token'
    const { baseUrl, state } = await startMockV2Server(token)
    const stateDir = makeTempDir('rumaq-p5-canon-retry-')

    const disc = await runDiscover({
      storeCode: SUPERINDO_STORE_CODE,
      stateDir,
      ingestUrl: baseUrl,
      ingestToken: token,
      fetcher: makeFixtureFetcher(),
      now: () => new Date('2026-05-12T03:00:00.000Z'),
    })
    const koranRevId = disc.hubs.find((h) => h.hubSlug === 'promo-koran')!.revisionId!

    const batchSizes: number[] = []
    const decisionInputs: string[] = []
    const poisonName = 'POISON_RAW_TILE_07'
    const makeTile = (idx: number) => ({
      name: idx === 7 ? poisonName : `RAW ITEM ${String(idx).padStart(2, '0')}`,
      brand: 'BrandX',
      size: { raw: '100g', value: 100, unit: 'g' },
      pack: 'pck',
      form: null,
      variant: null,
      priceRoles: [
        {
          basis: 'shelf' as const,
          amountIdr: 10000 + idx * 100,
          literalPriceText: 'Rp 10.000',
          perUnitBasis: null,
        },
      ],
      memberPrice: null,
      originalPrice: null,
      promoConditions: {
        promoLabels: [],
        multiBuy: null,
        paymentOrChannelCondition: null,
        regionalNote: null,
      },
      quantityLimit: null,
      validDates: null,
      expectedDisposition: 'accepted' as const,
      expectedReasonCode: null,
      notes: null,
    })

    const res = await runExtractOrReprocess({
      commandKind: 'extract',
      revisionId: koranRevId,
      stateDir,
      ingestUrl: baseUrl,
      ingestToken: token,
      confirmPaid: true,
      skipImageEnrichment: true,
      canonicalizerBatchSize: 25,
      extractionProvider: {
        provider: 'google-ai-studio',
        model: 'gemini-helium',
        async extractPage() {
          const payload: ExtractedPagePayload = {
            printedPageValidity: {
              rawText: '1-7 Des 2026',
              validFrom: '2026-12-01',
              validUntilInclusive: '2026-12-07',
            },
            pageType: 'promo_koran',
            regions: {
              pricedTiles: Array.from({ length: 25 }, (_, i) => makeTile(i)),
              noPriceRegions: [],
              deliberateOmissions: [],
            },
          }
          return {
            provider: 'google-ai-studio',
            model: 'gemini-helium',
            promptVersion: 'superindo-extract-v2-2',
            thinkingLevel: 'high',
            payload,
            usage: {
              inputTokens: 100,
              outputTokens: 50,
              thinkingTokens: 0,
              cachedInputTokens: 0,
              totalTokens: 150,
              estimatedCostUsd: 0.001,
            },
            rawText: JSON.stringify(payload),
          }
        },
      },
      canonicalizationProvider: {
        provider: 'google-ai-studio',
        model: 'gemini-helium',
        async canonicalizeBatch(req) {
          batchSizes.push(req.items.length)
          const containsPoison = req.items.some((item) => item.rawName === poisonName)
          const callUsage = {
            inputTokens: 100,
            outputTokens: 10,
            thinkingTokens: 0,
            cachedInputTokens: 0,
            totalTokens: 110,
            estimatedCostUsd: 0.0005,
          }
          if (req.items.length === 25) {
            throw new GoogleAiProviderError({
              code: 'SCHEMA_VALIDATION_FAILED',
              model: 'gemini-helium',
              message: 'bad batch of 25',
              usage: callUsage,
              rawText: '{"items":[]}',
            })
          }
          if (req.items.length === 5 && containsPoison) {
            throw new GoogleAiProviderError({
              code: 'INVALID_JSON',
              model: 'gemini-helium',
              message: 'bad chunk of 5',
              usage: callUsage,
              rawText: '{broken',
            })
          }
          if (req.items.length === 1 && containsPoison) {
            throw new GoogleAiProviderError({
              code: 'EMPTY_OUTPUT',
              model: 'gemini-helium',
              message: 'empty poison item',
              usage: callUsage,
              rawText: '',
            })
          }
          return {
            provider: 'google-ai-studio',
            model: 'gemini-helium',
            promptVersion: req.promptVersion,
            thinkingLevel: 'low',
            items: req.items.map((item) => ({
              extractionItemId: item.extractionItemId,
              brand: item.rawBrand,
              name: `CLEAN ${item.rawName}`,
              variant: null,
              sizeValue: 100,
              sizeUnit: 'g',
              packCount: 1,
              sizeLabel: '100 g',
              packLabel: 'Pack',
              form: null,
              isMultiSizeBundle: false,
              suggestedSplitSkus: [],
              notes: null,
            })),
            usage: callUsage,
            rawText: '{"items":[...]}',
          }
        },
      },
      decisionProvider: {
        provider: 'google-ai-studio',
        model: 'gemini-decision-2',
        async decideChoice(req) {
          decisionInputs.push(req.input)
          return {
            provider: 'google-ai-studio',
            model: 'gemini-decision-2',
            questionId: 'kategori',
            choice: 'lainnya',
            confidence: 0.9,
            probabilities: { lainnya: 0.9 },
            usage: {
              inputTokens: 50,
              outputTokens: 0,
              thinkingTokens: 0,
              cachedInputTokens: 0,
              totalTokens: 50,
              estimatedCostUsd: 0.000005,
            },
          }
        },
      },
    })

    // 1x25 (fail) -> 5x5 (4 ok, 1 fail) -> 5x1 (4 ok, 1 fail) = 11 canonicalizer calls total
    expect(batchSizes).toEqual([25, 5, 5, 1, 1, 1, 1, 1, 5, 5, 5])
    expect(res.canonicalizedCount).toBe(24)
    expect(res.categorizedCount).toBe(25)
    expect(decisionInputs.some((input) => input.includes(poisonName))).toBe(true)
    expect(decisionInputs.filter((input) => input.includes('CLEAN RAW ITEM')).length).toBe(24)
    expect(state.canonicalizations).toHaveLength(1)
    expect(state.canonicalizations[0]!.items).toHaveLength(24)
    expect(state.canonicalizations[0]!.providerCall).toMatchObject({
      status: 'succeeded',
      inputTokens: 11 * 100,
      outputTokens: 11 * 10,
    })
    expect(
      (state.canonicalizations[0]!.providerCall as { estimatedCostUsd: number }).estimatedCostUsd
    ).toBeCloseTo(11 * 0.0005, 10)
    expect(res.budget.callsUsed).toBe(1 + 11 + 25)
    expect(res.budget.spendUsd).toBeCloseTo(0.001 + 11 * 0.0005 + 25 * 0.000005, 10)
  })

  it('promotes inferredCoverValidity from page 1 to remaining pages and preserves it across checkpoint resume', async () => {
    const token = 'inferred-cover-token'
    const { baseUrl, state } = await startMockV2Server(token)
    const stateDir = makeTempDir('rumaq-p5-inferred-cover-')

    const disc = await runDiscover({
      storeCode: SUPERINDO_STORE_CODE,
      stateDir,
      ingestUrl: baseUrl,
      ingestToken: token,
      fetcher: makeFixtureFetcher(),
      now: () => new Date('2026-05-12T03:00:00.000Z'),
    })
    const katalogRevId = disc.hubs.find((h) => h.hubSlug === 'katalog-super-hemat')!.revisionId!
    const rev = state.revisions.get(katalogRevId)!
    // Simulate a revision with NO cover validity metadata and NO validDuring daterange
    rev.manifest = {
      ...(rev.manifest ?? {}),
      validity: { status: 'missing', rawText: null, validFrom: null, validUntilInclusive: null },
    }
    rev.validDuring = null

    const promptsByPage = new Map<number, string>()
    let page2FailOnce = true
    const makePayload = (pageNo: number): ExtractedPagePayload => ({
      printedPageValidity:
        pageNo === 1
          ? {
              rawText: '1 - 14 Des 2026',
              validFrom: '2026-12-01',
              validUntilInclusive: '2026-12-14',
            }
          : null,
      pageType: pageNo === 1 ? 'cover' : 'product_grid',
      regions: {
        pricedTiles: [
          {
            name: `Produk Halaman ${pageNo}`,
            brand: null,
            size: null,
            pack: null,
            form: null,
            variant: null,
            priceRoles: [
              {
                basis: 'shelf',
                amountIdr: 15000,
                literalPriceText: 'Rp 15.000',
                perUnitBasis: null,
              },
            ],
            memberPrice: null,
            originalPrice: null,
            promoConditions: {
              promoLabels: [],
              multiBuy: null,
              paymentOrChannelCondition: null,
              regionalNote: null,
            },
            quantityLimit: null,
            validDates: null,
            expectedDisposition: 'accepted',
            expectedReasonCode: null,
            notes: null,
          },
        ],
        noPriceRegions: [],
        deliberateOmissions: [],
      },
    })

    const runId = '01930000-0000-7000-8000-000000000999'
    const runWithPagePrompts = () =>
      runExtractOrReprocess({
        commandKind: 'extract',
        revisionId: katalogRevId,
        idempotencyKey: 'inferred-cover-key',
        stateDir,
        ingestUrl: baseUrl,
        ingestToken: token,
        confirmPaid: true,
        skipImageEnrichment: true,
        enableCanonicalization: false,
        extractionProvider: {
          provider: 'google-ai-studio',
          model: 'gemini-helium',
          async extractPage(req) {
            const pageMatch = /Page No: (\d+)/.exec(req.prompt)
            const pageNo = Number(pageMatch?.[1] ?? 0)
            promptsByPage.set(pageNo, req.prompt)
            if (pageNo === 2 && page2FailOnce) {
              page2FailOnce = false
              throw new GoogleAiProviderError({
                code: 'INTERACTION_FAILED',
                model: 'gemini-helium',
                message: 'simulated crash on page 2',
              })
            }
            const payload = makePayload(pageNo)
            return {
              provider: 'google-ai-studio',
              model: 'gemini-helium',
              promptVersion: 'superindo-extract-v2-2',
              thinkingLevel: 'high',
              payload,
              usage: {
                inputTokens: 100,
                outputTokens: 50,
                thinkingTokens: 0,
                cachedInputTokens: 0,
                totalTokens: 150,
                estimatedCostUsd: 0.001,
              },
              rawText: JSON.stringify(payload),
            }
          },
        },
        decisionProvider: {
          provider: 'google-ai-studio',
          model: 'gemini-decision-2',
          async decideChoice() {
            return {
              provider: 'google-ai-studio',
              model: 'gemini-decision-2',
              questionId: 'kategori',
              choice: 'lainnya',
              confidence: 0.9,
              probabilities: { lainnya: 0.9 },
              usage: {
                inputTokens: 50,
                outputTokens: 0,
                thinkingTokens: 0,
                cachedInputTokens: 0,
                totalTokens: 50,
                estimatedCostUsd: 0.000005,
              },
            }
          },
        },
      })

    await expect(runWithPagePrompts()).rejects.toThrow(/simulated crash on page 2/)
    const extractRunEntry = [...state.runs.entries()].find(
      ([, run]) => run.commandKind === 'extract'
    )
    expect(extractRunEntry).toBeDefined()
    const activeRunId = extractRunEntry![0]
    expect(activeRunId).not.toBe(runId)

    const cpAfterPage1 = JSON.parse(readFileSync(checkpointPath(stateDir, activeRunId), 'utf8'))
    expect(cpAfterPage1.inferredCoverValidity).toEqual({
      rawText: '1 - 14 Des 2026',
      validFrom: '2026-12-01',
      validUntilInclusive: '2026-12-14',
    })
    expect(rev.extractions[0]!.coverValidity).toEqual({
      rawText: '1 - 14 Des 2026',
      validFrom: '2026-12-01',
      validUntilInclusive: '2026-12-14',
    })

    // Resume using activeRunId: Page 1 is skipped, Page 2 gets inferredCoverValidity from checkpoint
    promptsByPage.clear()
    await runExtractOrReprocess({
      commandKind: 'extract',
      revisionId: katalogRevId,
      runId: activeRunId,
      stateDir,
      ingestUrl: baseUrl,
      ingestToken: token,
      confirmPaid: true,
      skipImageEnrichment: true,
      enableCanonicalization: false,
      extractionProvider: {
        provider: 'google-ai-studio',
        model: 'gemini-helium',
        async extractPage(req) {
          const pageMatch = /Page No: (\d+)/.exec(req.prompt)
          const pageNo = Number(pageMatch?.[1] ?? 0)
          promptsByPage.set(pageNo, req.prompt)
          const payload = makePayload(pageNo)
          return {
            provider: 'google-ai-studio',
            model: 'gemini-helium',
            promptVersion: 'superindo-extract-v2-2',
            thinkingLevel: 'high',
            payload,
            usage: {
              inputTokens: 100,
              outputTokens: 50,
              thinkingTokens: 0,
              cachedInputTokens: 0,
              totalTokens: 150,
              estimatedCostUsd: 0.001,
            },
            rawText: JSON.stringify(payload),
          }
        },
      },
      decisionProvider: {
        provider: 'google-ai-studio',
        model: 'gemini-decision-2',
        async decideChoice() {
          return {
            provider: 'google-ai-studio',
            model: 'gemini-decision-2',
            questionId: 'kategori',
            choice: 'lainnya',
            confidence: 0.9,
            probabilities: { lainnya: 0.9 },
            usage: {
              inputTokens: 50,
              outputTokens: 0,
              thinkingTokens: 0,
              cachedInputTokens: 0,
              totalTokens: 50,
              estimatedCostUsd: 0.000005,
            },
          }
        },
      },
    })

    expect(promptsByPage.has(1)).toBe(false)
    expect(promptsByPage.get(2)).toContain('Campaign Cover Validity')
    expect(promptsByPage.get(2)).toContain('2026-12-01 to 2026-12-14')
    const page2Ext = rev.extractions.find((e) => e.pageNo === 2)!
    expect(page2Ext.coverValidity).toEqual({
      rawText: '1 - 14 Des 2026',
      validFrom: '2026-12-01',
      validUntilInclusive: '2026-12-14',
    })
  })

  it('buildWireParsedPayload preserves promoConditions.pwp safely', () => {
    const baseTile = {
      name: 'Minyak Goreng 2L',
      brand: 'Bimoli',
      size: { raw: '2L', value: 2, unit: 'l' },
      pack: 'pch',
      form: null,
      variant: null,
      priceRoles: [
        {
          basis: 'shelf' as const,
          amountIdr: 25000,
          literalPriceText: 'Rp 25.000',
          perUnitBasis: null,
        },
      ],
      memberPrice: null,
      originalPrice: null,
      quantityLimit: null,
      validDates: null,
      expectedDisposition: 'accepted' as const,
      expectedReasonCode: null,
      notes: null,
      box_2d: [100, 100, 500, 500] as [number, number, number, number],
    }

    const wire = buildWireParsedPayload({
      printedPageValidity: null,
      pageType: 'product_grid',
      regions: {
        pricedTiles: [
          {
            ...baseTile,
            promoConditions: {
              promoLabels: ['PWP', 'TEBUS MURAH'],
              multiBuy: null,
              paymentOrChannelCondition: null,
              regionalNote: null,
              pwp: { minSpendIdr: 120000, literalText: 'Tebus Murah min. belanja Rp 120.000' },
            },
          },
          {
            ...baseTile,
            promoConditions: {
              promoLabels: [],
              multiBuy: null,
              paymentOrChannelCondition: null,
              regionalNote: null,
              pwp: null,
            },
          },
          {
            ...baseTile,
            promoConditions: {
              promoLabels: [],
              multiBuy: null,
              paymentOrChannelCondition: null,
              regionalNote: null,
            },
          },
        ],
        noPriceRegions: [],
        deliberateOmissions: [],
      },
    }) as { regions: { pricedTiles: Array<{ promoConditions: Record<string, unknown> }> } }

    expect(wire.regions.pricedTiles[0]!.promoConditions.pwp).toEqual({
      minSpendIdr: 120000,
      literalText: 'Tebus Murah min. belanja Rp 120.000',
    })
    expect(wire.regions.pricedTiles[1]!.promoConditions.pwp).toBeNull()
    expect('pwp' in wire.regions.pricedTiles[2]!.promoConditions).toBe(false)
  })

  it('spools, records cumulative usage, and acks salvaged items before re-throwing mid-retry BudgetExceededError', async () => {
    const token = 'mid-retry-budget-token'
    const { baseUrl, state } = await startMockV2Server(token)
    const stateDir = makeTempDir('rumaq-p5-canon-budget-')

    const disc = await runDiscover({
      storeCode: SUPERINDO_STORE_CODE,
      stateDir,
      ingestUrl: baseUrl,
      ingestToken: token,
      fetcher: makeFixtureFetcher(),
      now: () => new Date('2026-05-12T03:00:00.000Z'),
    })
    const koranRevId = disc.hubs.find((h) => h.hubSlug === 'promo-koran')!.revisionId!

    const makeTile = (idx: number) => ({
      name: `RAW BUDGET ITEM ${String(idx).padStart(2, '0')}`,
      brand: 'BrandB',
      size: { raw: '250g', value: 250, unit: 'g' },
      pack: 'pck',
      form: null,
      variant: null,
      priceRoles: [
        {
          basis: 'shelf' as const,
          amountIdr: 12000 + idx * 100,
          literalPriceText: 'Rp 12.000',
          perUnitBasis: null,
        },
      ],
      memberPrice: null,
      originalPrice: null,
      promoConditions: {
        promoLabels: [],
        multiBuy: null,
        paymentOrChannelCondition: null,
        regionalNote: null,
      },
      quantityLimit: null,
      validDates: null,
      expectedDisposition: 'accepted' as const,
      expectedReasonCode: null,
      notes: null,
    })

    let canonCalls = 0
    const batchSizes: number[] = []
    await expect(
      runExtractOrReprocess({
        commandKind: 'extract',
        revisionId: koranRevId,
        idempotencyKey: 'mid-retry-budget-run',
        stateDir,
        ingestUrl: baseUrl,
        ingestToken: token,
        confirmPaid: true,
        skipImageEnrichment: true,
        canonicalizerBatchSize: 10,
        // 1 OCR call + 1 failed batch(10) + 1 ok chunk(5) = 3 calls allowed -> hits cap before 2nd chunk(5)
        maxCalls: 3,
        maxSpendUsd: 5,
        extractionProvider: {
          provider: 'google-ai-studio',
          model: 'gemini-helium',
          async extractPage() {
            const payload: ExtractedPagePayload = {
              printedPageValidity: {
                rawText: '1-7 Des 2026',
                validFrom: '2026-12-01',
                validUntilInclusive: '2026-12-07',
              },
              pageType: 'promo_koran',
              regions: {
                pricedTiles: Array.from({ length: 10 }, (_, i) => makeTile(i)),
                noPriceRegions: [],
                deliberateOmissions: [],
              },
            }
            return {
              provider: 'google-ai-studio',
              model: 'gemini-helium',
              promptVersion: 'superindo-extract-v2-2',
              thinkingLevel: 'high',
              payload,
              usage: {
                inputTokens: 100,
                outputTokens: 50,
                thinkingTokens: 0,
                cachedInputTokens: 0,
                totalTokens: 150,
                estimatedCostUsd: 0.001,
              },
              rawText: JSON.stringify(payload),
            }
          },
        },
        canonicalizationProvider: {
          provider: 'google-ai-studio',
          model: 'gemini-helium',
          async canonicalizeBatch(req) {
            canonCalls += 1
            batchSizes.push(req.items.length)
            const callUsage = {
              inputTokens: 200,
              outputTokens: 20,
              thinkingTokens: 0,
              cachedInputTokens: 0,
              totalTokens: 220,
              estimatedCostUsd: 0.0008,
            }
            if (req.items.length === 10) {
              throw new GoogleAiProviderError({
                code: 'SCHEMA_VALIDATION_FAILED',
                model: 'gemini-helium',
                message: 'batch of 10 failed',
                usage: callUsage,
                rawText: '{"items":[]}',
              })
            }
            return {
              provider: 'google-ai-studio',
              model: 'gemini-helium',
              promptVersion: req.promptVersion,
              thinkingLevel: 'low',
              items: req.items.map((item) => ({
                extractionItemId: item.extractionItemId,
                brand: item.rawBrand,
                name: `CLEAN ${item.rawName}`,
                variant: null,
                sizeValue: 250,
                sizeUnit: 'g',
                packCount: 1,
                sizeLabel: '250 g',
                packLabel: 'Pack',
                form: null,
                isMultiSizeBundle: false,
                suggestedSplitSkus: [],
                notes: null,
              })),
              usage: callUsage,
              rawText: '{"items":[...]}',
            }
          },
        },
      })
    ).rejects.toBeInstanceOf(BudgetExceededError)

    expect(batchSizes).toEqual([10, 5])
    expect(canonCalls).toBe(2)

    const extractRunId = [...state.runs.entries()].find(
      ([, run]) => run.commandKind === 'extract'
    )![0]
    const spooled = JSON.parse(
      readFileSync(enrichmentJsonSpoolPath(stateDir, extractRunId, 'canon-batch-01'), 'utf8')
    )
    expect(spooled.status).toBe('succeeded')
    expect(spooled.items).toHaveLength(5)
    expect(spooled.usage.inputTokens).toBe(400)
    expect(spooled.usage.outputTokens).toBe(40)
    expect(spooled.usage.estimatedCostUsd).toBeCloseTo(0.0016, 10)

    expect(state.canonicalizations).toHaveLength(1)
    expect(state.canonicalizations[0]!.items).toHaveLength(5)
    expect(state.canonicalizations[0]!.providerCall).toMatchObject({
      status: 'succeeded',
      inputTokens: 400,
      outputTokens: 40,
    })

    const cp = JSON.parse(readFileSync(checkpointPath(stateDir, extractRunId), 'utf8'))
    expect(cp.ackedCanonicalizationBatchKeys).toEqual(['canon-batch-01'])
    expect(cp.pendingCanonicalizationItems).toEqual([])
    const canonicalizedTargets = cp.pendingEnrichmentTargets.filter(
      (t: { productInput: { name: string } }) =>
        t.productInput.name.startsWith('CLEAN RAW BUDGET ITEM')
    )
    expect(canonicalizedTargets).toHaveLength(5)

    // Resume with higher budget: 0 duplicate canonicalizer calls for canon-batch-01
    let resumedCanonCalls = 0
    const resumed = await runExtractOrReprocess({
      commandKind: 'extract',
      revisionId: koranRevId,
      runId: extractRunId,
      stateDir,
      ingestUrl: baseUrl,
      ingestToken: token,
      confirmPaid: true,
      skipImageEnrichment: true,
      maxCalls: 20,
      maxSpendUsd: 5,
      canonicalizationProvider: {
        provider: 'google-ai-studio',
        model: 'gemini-helium',
        async canonicalizeBatch() {
          resumedCanonCalls += 1
          throw new Error('should not re-call canonicalizer for acked batch')
        },
      },
      decisionProvider: {
        provider: 'google-ai-studio',
        model: 'gemini-decision-2',
        async decideChoice() {
          return {
            provider: 'google-ai-studio',
            model: 'gemini-decision-2',
            questionId: 'kategori',
            choice: 'lainnya',
            confidence: 0.9,
            probabilities: { lainnya: 0.9 },
            usage: {
              inputTokens: 50,
              outputTokens: 0,
              thinkingTokens: 0,
              cachedInputTokens: 0,
              totalTokens: 50,
              estimatedCostUsd: 0.000005,
            },
          }
        },
      },
    })
    expect(resumedCanonCalls).toBe(0)
    expect(resumed.categorizedCount).toBe(10)
  })

  it('auto-publish loop chunks until remainingCount=0, respects --no-auto-publish & failedPageNos, and degrades gracefully on 409', async () => {
    const token = 'test-v2-auto-pub-token'
    const { baseUrl, state } = await startMockV2Server(token)
    const stateDir = makeTempDir('rumaq-autopub-state-')

    const discovered = await runDiscover({
      storeCode: SUPERINDO_STORE_CODE,
      stateDir,
      ingestUrl: baseUrl,
      ingestToken: token,
      fetcher: makeFixtureFetcher(),
      now: () => new Date('2026-05-12T03:00:00.000Z'),
    })
    const revId = discovered.hubs.find((h) => h.hubSlug === 'promo-koran')!.revisionId!
    const rev = state.revisions.get(revId)!
    const singlePage = rev.pages.get(1)!
    rev.pages.clear()
    rev.pages.set(1, singlePage)
    rev.discoveredPages = 1

    const makeSinglePageExtraction = (): ExtractionProvider => ({
      provider: 'google-ai-studio',
      model: 'gemini-helium',
      async extractPage() {
        const payload: ExtractedPagePayload = {
          printedPageValidity: null,
          pageType: 'promo_koran',
          regions: {
            pricedTiles: [],
            noPriceRegions: [{ category: 'masthead', literalText: 'Super Indo Promo' }],
            deliberateOmissions: [],
          },
        }
        return {
          provider: 'google-ai-studio',
          model: 'gemini-helium',
          promptVersion: 'superindo-extract-v2-2',
          thinkingLevel: 'high',
          payload,
          usage: {
            inputTokens: 100,
            outputTokens: 50,
            thinkingTokens: 0,
            cachedInputTokens: 0,
            totalTokens: 150,
            estimatedCostUsd: 0.001,
          },
          rawText: JSON.stringify(payload),
        }
      },
    })

    // 1. Multi-chunk auto-publish loop (remainingCount: 2 -> 0)
    const batchId1 = makeUuid(9501)
    const batchId2 = makeUuid(9502)
    state.autoPublishHandler = ({ revisionId, callNo }) => {
      if (callNo === 1) {
        return {
          status: 200,
          body: {
            revisionId,
            publishedCount: 7,
            autoSplitCount: 1,
            validityBackfilledCount: 2,
            heldCount: 1,
            remainingCount: 2,
            batchId: batchId1,
            revisionCompleted: false,
          },
        }
      }
      return {
        status: 200,
        body: {
          revisionId,
          publishedCount: 5,
          autoSplitCount: 2,
          validityBackfilledCount: 1,
          heldCount: 0,
          remainingCount: 0,
          batchId: batchId2,
          revisionCompleted: true,
        },
      }
    }

    const logs1: string[] = []
    const res1 = await runExtractOrReprocess({
      commandKind: 'extract',
      revisionId: revId,
      stateDir,
      ingestUrl: baseUrl,
      ingestToken: token,
      confirmPaid: true,
      skipImageEnrichment: true,
      extractionProvider: makeSinglePageExtraction(),
      log: (msg) => logs1.push(msg),
    })

    expect(state.autoPublishCalls).toHaveLength(2)
    expect(state.autoPublishCalls[0]).toEqual({
      revisionId: revId,
      idempotencyKey: `${res1.runId}:auto-publish:1`,
      body: { maxTasks: 100 },
    })
    expect(state.autoPublishCalls[1]).toEqual({
      revisionId: revId,
      idempotencyKey: `${res1.runId}:auto-publish:2`,
      body: { maxTasks: 100 },
    })
    expect(res1.autoPublish).toEqual({
      attempted: true,
      skippedReason: null,
      iterations: 2,
      publishedCount: 12,
      autoSplitCount: 3,
      validityBackfilledCount: 3,
      heldCount: 1,
      remainingCount: 0,
      batchId: batchId2,
      revisionCompleted: true,
    })
    expect(
      logs1.some((line) =>
        line.includes(
          '[extract] auto-publish published=12 autoSplit=3 validityBackfilled=3 held=1 remaining=0 completed=true'
        )
      )
    ).toBe(true)

    // 2. --no-auto-publish skips calling autoPublishRevision
    state.autoPublishCalls.length = 0
    const res2 = await runExtractOrReprocess({
      commandKind: 'extract',
      revisionId: revId,
      runId: res1.runId!,
      stateDir,
      ingestUrl: baseUrl,
      ingestToken: token,
      confirmPaid: true,
      skipImageEnrichment: true,
      autoPublish: false,
      extractionProvider: makeSinglePageExtraction(),
    })
    expect(state.autoPublishCalls).toHaveLength(0)
    expect(res2.autoPublish?.attempted).toBe(false)
    expect(res2.autoPublish?.skippedReason).toBe('disabled')

    // 3. failedPageNos in checkpoint skips calling autoPublishRevision
    const cpRaw = JSON.parse(readFileSync(checkpointPath(stateDir, res1.runId!), 'utf8'))
    await saveSpoolCheckpoint(stateDir, { ...cpRaw, failedPageNos: [1] })
    const logs3: string[] = []
    const res3 = await runExtractOrReprocess({
      commandKind: 'extract',
      revisionId: revId,
      runId: res1.runId!,
      stateDir,
      ingestUrl: baseUrl,
      ingestToken: token,
      confirmPaid: true,
      skipImageEnrichment: true,
      extractionProvider: makeSinglePageExtraction(),
      log: (msg) => logs3.push(msg),
    })
    expect(state.autoPublishCalls).toHaveLength(0)
    expect(res3.autoPublish?.attempted).toBe(false)
    expect(res3.autoPublish?.skippedReason).toBe('failed_pages')
    expect(logs3.some((line) => line.includes('[extract] warn auto-publish skipped'))).toBe(true)

    // 4. 409 conflict degrades gracefully (exit 0, warning logged, telemetry preserved)
    await saveSpoolCheckpoint(stateDir, { ...cpRaw, failedPageNos: [] })
    state.autoPublishHandler = () => ({
      status: 409,
      body: { error: 'precondition_failed' },
    })
    const stdout4: string[] = []
    const stderr4: string[] = []
    const exitCode4 = await runExtractCli(
      {
        revisionId: revId,
        runId: res1.runId!,
        stateDir,
        ingestUrl: baseUrl,
        ingestToken: token,
        confirmPaid: true,
        skipImageEnrichment: true,
        extractionProvider: makeSinglePageExtraction(),
      },
      {
        stdout: (msg) => stdout4.push(msg),
        stderr: (msg) => stderr4.push(msg),
      }
    )
    expect(exitCode4).toBe(0)
    expect(state.autoPublishCalls).toHaveLength(1)
    expect(stderr4).toEqual([])
    expect(stdout4.join('').includes('[extract] warn auto-publish skipped/stopped: HTTP 409')).toBe(
      true
    )
    expect(stdout4.join('').includes(`[extract] ok runId=${res1.runId}`)).toBe(true)

    // 5. Stall guard stops even when heldCount > 0 if remainingCount does not decrease
    state.autoPublishCalls.length = 0
    state.autoPublishHandler = ({ revisionId }) => ({
      status: 200,
      body: {
        revisionId,
        publishedCount: 0,
        autoSplitCount: 0,
        validityBackfilledCount: 0,
        heldCount: 1,
        remainingCount: 1,
        batchId: null,
        revisionCompleted: false,
      },
    })
    const logs5: string[] = []
    const res5 = await runExtractOrReprocess({
      commandKind: 'extract',
      revisionId: revId,
      runId: res1.runId!,
      stateDir,
      ingestUrl: baseUrl,
      ingestToken: token,
      confirmPaid: true,
      skipImageEnrichment: true,
      extractionProvider: makeSinglePageExtraction(),
      log: (msg) => logs5.push(msg),
    })
    expect(state.autoPublishCalls).toHaveLength(2)
    expect(state.autoPublishCalls[0]!.idempotencyKey).toMatch(
      new RegExp(`^${res1.runId}:auto-publish:[^:]+:1$`)
    )
    expect(state.autoPublishCalls[1]!.idempotencyKey).toMatch(
      new RegExp(`^${res1.runId}:auto-publish:[^:]+:2$`)
    )
    expect(state.autoPublishCalls[0]!.idempotencyKey).not.toBe(`${res1.runId}:auto-publish:1`)
    expect(res5.autoPublish).toEqual({
      attempted: true,
      skippedReason: 'stalled',
      iterations: 2,
      publishedCount: 0,
      autoSplitCount: 0,
      validityBackfilledCount: 0,
      heldCount: 2,
      remainingCount: 1,
      batchId: null,
      revisionCompleted: false,
    })
    expect(logs5.some((line) => line.includes('no progress after chunk=2 remaining=1'))).toBe(true)
  })
})
