import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { afterEach, describe, expect, it } from 'vite-plus/test'

import { createV2InternalClient, InternalApiError } from '../../src/discovery/v2-client.js'

const activeServers: Server[] = []

afterEach(async () => {
  while (activeServers.length > 0) {
    const server = activeServers.pop()!
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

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

const UUID_1 = '01930000-0000-7000-8000-000000000001'
const UUID_2 = '01930000-0000-7000-8000-000000000002'
const UUID_3 = '01930000-0000-7000-8000-000000000003'
const UUID_4 = '01930000-0000-7000-8000-000000000004'
const UUID_5 = '01930000-0000-7000-8000-000000000005'
const UUID_6 = '01930000-0000-7000-8000-000000000006'
const UUID_7 = '01930000-0000-7000-8000-000000000007'
const UUID_8 = '01930000-0000-7000-8000-000000000008'

describe('V2InternalClient (/internal/v1/* Phase 4 + Phase 5 routes)', () => {
  it('calls every Phase 5 route with validated payloads, metadata headers, and SHA-256 verification', async () => {
    const token = 'v2-internal-secret-token'
    const frozenPageBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
    const frozenPageSha = createHash('sha256').update(frozenPageBytes).digest('hex')
    const candidateImageBytes = new Uint8Array(2400).fill(0xab)
    candidateImageBytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
    const candidateSha = createHash('sha256').update(candidateImageBytes).digest('hex')
    const rawOcrText = JSON.stringify({
      printedPageValidity: null,
      pageType: 'product_grid',
      regions: { pricedTiles: [], noPriceRegions: [], deliberateOmissions: [] },
    })
    const rawOcrSha = createHash('sha256').update(rawOcrText).digest('hex')

    const observedRequests: Array<{
      method: string
      url: string
      headers: Record<string, string | string[] | undefined>
    }> = []
    let corruptBytesHeader = false

    const server = createServer(async (req, res) => {
      if (req.headers.authorization !== `Bearer ${token}`) {
        return sendJson(res, 401, { error: 'unauthorized' })
      }
      const method = req.method ?? 'GET'
      const url = (req.url ?? '').split('?')[0]!
      observedRequests.push({ method, url, headers: { ...req.headers } })

      if (method === 'GET' && url === `/internal/v1/campaigns/revisions/${UUID_1}`) {
        return sendJson(res, 200, {
          revisionId: UUID_1,
          campaignId: UUID_2,
          storeSourceId: UUID_3,
          sourceCampaignRef: 'superindo:jabodetabek-palembang:katalog-super-hemat:edisi-49',
          revisionNo: 1,
          title: 'Katalog Super Hemat',
          coverageState: 'capturing',
          discoveredPages: 1,
          discoveredTiles: null,
          validDuring: null,
          manifest: { schemaVersion: 1 },
          version: 2,
          pages: [
            {
              pageId: UUID_4,
              pageNo: 1,
              sha256Hex: frozenPageSha,
              mimeType: 'image/jpeg',
              sizeBytes: frozenPageBytes.byteLength,
            },
          ],
          extractedPageNos: [],
        })
      }

      if (method === 'GET' && url === `/internal/v1/campaigns/revisions/${UUID_1}/pages/1/bytes`) {
        res.writeHead(200, {
          'content-type': 'image/jpeg',
          'x-evidence-sha256': corruptBytesHeader ? '0'.repeat(64) : frozenPageSha,
        })
        res.end(Buffer.from(frozenPageBytes))
        return
      }

      if (method === 'POST' && url === '/internal/v1/releases/register') {
        await readRawBody(req)
        return sendJson(res, 200, {
          promptVersion: {
            id: UUID_4,
            promptKey: 'superindo_extract',
            version: 'superindo-extract-v2-1',
            sha256Hex: 'a'.repeat(64),
            schemaVersion: 'superindo-extraction-v1',
            schemaSha256Hex: 'b'.repeat(64),
          },
          modelRelease: {
            id: UUID_5,
            provider: 'google-ai-studio',
            model: 'gemini-4-hydrogen',
            thinkingLevel: 'high',
            pricingVersion: '2026-12-10',
          },
          pipelineRelease: {
            id: UUID_6,
            releaseRef: 'rumaq-pipeline@2.0.0',
            gitSha: 'fa7df2d',
          },
        })
      }

      if (
        method === 'POST' &&
        url === `/internal/v1/campaigns/revisions/${UUID_1}/pages/1/extractions`
      ) {
        expect(req.headers['idempotency-key']).toBe('extract-page-1-key')
        await readRawBody(req)
        return sendJson(res, 201, {
          rawExtractionId: UUID_7,
          rawResponseSha256Hex: rawOcrSha,
          providerCallId: UUID_8,
          parseStatus: 'parsed',
          parseError: null,
          tilesProcessed: 0,
          items: [],
          uncategorizedProductIds: [],
          proposalItemIdsNeedingCategorization: [],
          productIdsNeedingImageEnrichment: [],
          proposalItemIdsNeedingImageEnrichment: [],
          itemIdsNeedingCanonicalization: [],
        })
      }

      if (method === 'POST' && url === '/internal/v1/extraction-items/canonicalizations') {
        expect(req.headers['idempotency-key']).toBe('canon-key-1')
        await readRawBody(req)
        return sendJson(res, 201, {
          providerCallId: UUID_8,
          results: [
            {
              canonicalizationId: UUID_7,
              extractionItemId: UUID_6,
              reMatchedIdentityDisposition: 'new_product_requires_approval',
              reMatchedProductId: null,
              topCandidateSimilarity: null,
              splitSuggestionCount: 0,
              extractionTaskOpened: false,
            },
          ],
        })
      }

      if (
        method === 'POST' &&
        url === `/internal/v1/campaigns/revisions/${UUID_1}/tiles-declared`
      ) {
        await readRawBody(req)
        return sendJson(res, 200, {
          revisionId: UUID_1,
          coverageState: 'capturing',
          discoveredPages: 1,
          discoveredTiles: 18,
          version: 3,
        })
      }

      if (method === 'POST' && url === '/internal/v1/products/category-suggestions') {
        expect(req.headers['idempotency-key']).toBe('cat-key-1')
        await readRawBody(req)
        return sendJson(res, 201, {
          providerCallId: UUID_8,
          results: [
            {
              suggestionId: UUID_7,
              productId: UUID_6,
              extractionItemId: null,
              taxonomyVersion: 'v0.4',
              suggestedSlug: 'minyak-goreng',
              confidence: 0.98,
              lowConfidence: false,
              status: 'pending',
              cached: false,
              reviewTaskOpened: false,
            },
          ],
        })
      }

      if (method === 'PUT' && url === '/internal/v1/products/image-candidates') {
        const body = await readRawBody(req)
        expect(body.byteLength).toBe(candidateImageBytes.byteLength)
        expect(req.headers['x-evidence-sha256']).toBe(candidateSha)
        expect(req.headers['x-target-type']).toBe('product')
        expect(req.headers['x-target-id']).toBe(UUID_6)
        expect(req.headers['x-image-source']).toBe('gemini_search_grounding')
        expect(req.headers['x-image-kind']).toBe('exact_packshot')
        expect(req.headers['x-brand-match-status']).toBe('matched')
        expect(req.headers['x-source-brand']).toBe('Bimoli')
        expect(req.headers['x-provider-call-status']).toBe('succeeded')
        expect(req.headers['x-provider-estimated-cost-usd']).toBe('null')
        return sendJson(res, 201, {
          candidateId: UUID_7,
          targetType: 'product',
          productId: UUID_6,
          extractionItemId: null,
          sha256Hex: candidateSha,
          mimeType: 'image/png',
          sizeBytes: candidateImageBytes.byteLength,
          width: 600,
          height: 600,
          source: 'gemini_search_grounding',
          imageKind: 'exact_packshot',
          brandMatchStatus: 'matched',
          sourceBrand: 'Bimoli',
          status: 'pending',
          providerCallId: UUID_8,
          outcome: 'created',
        })
      }

      if (method === 'POST' && url === `/internal/v1/runs/${UUID_2}/quarantine`) {
        await readRawBody(req)
        return sendJson(res, 201, {
          runId: UUID_2,
          seq: 4,
          quarantined: true,
        })
      }

      if (method === 'GET' && url === `/internal/v1/publication-batches/${UUID_3}`) {
        return sendJson(res, 200, {
          batchId: UUID_3,
          state: 'approved',
          manifestHashHex: 'c'.repeat(64),
          approvedBy: UUID_4,
          approvedAt: '2026-12-12T10:00:00.000Z',
          publishedAt: null,
          createdAt: '2026-12-12T09:50:00.000Z',
          version: 3,
          itemCounts: { total: 2, publish: 2, withdraw: 0 },
        })
      }

      if (method === 'POST' && url === `/internal/v1/publication-batches/${UUID_3}/commit`) {
        expect(req.headers['idempotency-key']).toBe('commit-key-1')
        await readRawBody(req)
        return sendJson(res, 200, {
          batchId: UUID_3,
          published: [UUID_5, UUID_6],
          withdrawn: [],
          alreadyPublished: false,
        })
      }

      if (method === 'POST' && url === `/internal/v1/campaigns/revisions/${UUID_1}/auto-publish`) {
        expect(req.headers['idempotency-key']).toBe('auto-pub-key-1')
        const parsedBody = JSON.parse(Buffer.from(await readRawBody(req)).toString('utf8')) as {
          maxTasks?: number
        }
        expect(parsedBody).toEqual({ maxTasks: 100 })
        return sendJson(res, 200, {
          revisionId: UUID_1,
          publishedCount: 12,
          autoSplitCount: 2,
          validityBackfilledCount: 3,
          heldCount: 1,
          remainingCount: 0,
          batchId: UUID_3,
          revisionCompleted: true,
        })
      }

      if (method === 'POST' && url === `/internal/v1/runs/${UUID_2}/events`) {
        await readRawBody(req)
        return sendJson(res, 201, {
          runId: UUID_2,
          seq: 5,
          eventType: 'extraction.completed',
          recordedAt: '2026-12-12T10:05:00.000Z',
        })
      }

      return sendJson(res, 404, { error: 'not_found' })
    })

    activeServers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address() as { port: number }
    const client = createV2InternalClient({
      baseUrl: `http://127.0.0.1:${addr.port}`,
      token,
    })

    const rev = await client.getCampaignRevision(UUID_1)
    expect(rev.pages).toHaveLength(1)

    const pageBytes = await client.getCampaignRevisionPageBytes(UUID_1, 1)
    expect(pageBytes.sha256Hex).toBe(frozenPageSha)
    expect(pageBytes.bytes).toEqual(frozenPageBytes)

    // Corrupted X-Evidence-Sha256 header triggers fail-closed sha256_mismatch.
    corruptBytesHeader = true
    await expect(client.getCampaignRevisionPageBytes(UUID_1, 1)).rejects.toMatchObject({
      name: 'InternalApiError',
      errorCode: 'sha256_mismatch',
    })
    corruptBytesHeader = false

    const releases = await client.registerReleases({
      promptVersion: {
        promptKey: 'superindo_extract',
        version: 'superindo-extract-v2-1',
        sha256Hex: 'a'.repeat(64),
        schemaVersion: 'superindo-extraction-v1',
        schemaSha256Hex: 'b'.repeat(64),
      },
      modelRelease: {
        provider: 'google-ai-studio',
        model: 'gemini-4-hydrogen',
        thinkingLevel: 'high',
        pricingVersion: '2026-12-10',
      },
      pipelineRelease: {
        releaseRef: 'rumaq-pipeline@2.0.0',
        gitSha: 'fa7df2d',
      },
    })
    expect(releases.modelRelease?.model).toBe('gemini-4-hydrogen')

    const ingested = await client.ingestPageExtraction(UUID_1, 1, 'extract-page-1-key', {
      runId: UUID_2,
      promptVersionId: UUID_4,
      modelReleaseId: UUID_5,
      pipelineReleaseId: UUID_6,
      rawText: rawOcrText,
      sha256Hex: rawOcrSha,
      mimeType: 'application/json',
      parseStatus: 'parsed',
      providerCall: {
        externalInteractionId: 'int-1',
        status: 'succeeded',
        inputTokens: 1000,
        outputTokens: 200,
        thinkingTokens: 300,
        cachedInputTokens: 0,
        latencyMs: 42000,
        estimatedCostUsd: 0.00525,
        pricingVersion: '2026-12-10',
      },
    })
    expect(ingested.rawExtractionId).toBe(UUID_7)

    const canonRes = await client.recordCanonicalizations('canon-key-1', {
      runId: UUID_2,
      revisionId: UUID_1,
      promptVersionId: UUID_4,
      modelReleaseId: UUID_5,
      pipelineReleaseId: UUID_6,
      providerCall: {
        status: 'succeeded',
        inputTokens: 800,
        outputTokens: 200,
        thinkingTokens: 100,
        latencyMs: 650,
        estimatedCostUsd: 0.00345,
        pricingVersion: '2026-12-10',
      },
      items: [
        {
          extractionItemId: UUID_6,
          brand: 'Bango',
          name: 'Kecap Manis',
          variant: null,
          sizeValue: 520,
          sizeUnit: 'ml',
          packCount: 1,
          sizeLabel: '520 ml',
          packLabel: 'Pouch',
          form: null,
          isMultiSizeBundle: false,
          suggestedSplitSkus: [],
          notes: null,
        },
      ],
    })
    expect(canonRes.results[0]!.canonicalizationId).toBe(UUID_7)

    const declared = await client.declareDiscoveredTiles(UUID_1, {
      discoveredTiles: 18,
      expectedVersion: 2,
    })
    expect(declared.discoveredTiles).toBe(18)

    const catRes = await client.recordCategorySuggestions('cat-key-1', {
      runId: UUID_2,
      revisionId: UUID_1,
      modelReleaseId: UUID_5,
      taxonomyVersion: 'v0.4',
      providerCall: {
        status: 'succeeded',
        inputTokens: 400,
        outputTokens: 0,
        latencyMs: 350,
        estimatedCostUsd: 0.00004,
        pricingVersion: '2026-12-10',
      },
      suggestions: [
        {
          productId: UUID_6,
          extractionItemId: null,
          suggestedSlug: 'minyak-goreng',
          confidence: 0.98,
        },
      ],
    })
    expect(catRes.results[0]!.suggestedSlug).toBe('minyak-goreng')

    const imgRes = await client.putProductImageCandidate({
      bytes: candidateImageBytes,
      mimeType: 'image/png',
      sha256Hex: candidateSha,
      targetType: 'product',
      targetId: UUID_6,
      imageSource: 'gemini_search_grounding',
      sourceUrl: 'https://retail.example.id/bimoli.png',
      attribution: 'Retail ID',
      imageKind: 'exact_packshot',
      brandMatchStatus: 'matched',
      sourceBrand: 'Bimoli',
      runId: UUID_2,
      revisionId: UUID_1,
      modelReleaseId: UUID_5,
      providerCall: {
        status: 'succeeded',
        pricingVersion: '2026-12-10',
        inputTokens: 150,
        outputTokens: 40,
        latencyMs: 900,
        estimatedCostUsd: null,
      },
    })
    expect(imgRes.outcome).toBe('created')

    const qRes = await client.quarantineRun(UUID_2, {
      kind: 'spool_corrupted',
      pageRef: `revision:${UUID_1}:page:1`,
      declaredSha256Hex: frozenPageSha,
      computedSha256Hex: 'd'.repeat(64),
      revisionId: UUID_1,
      pageNo: 1,
    })
    expect(qRes.quarantined).toBe(true)

    const batch = await client.getPublicationBatch(UUID_3)
    expect(batch.state).toBe('approved')

    const committed = await client.commitPublicationBatch(UUID_3, 'commit-key-1', {
      expectedManifestHashHex: 'c'.repeat(64),
      runId: UUID_2,
    })
    expect(committed.published).toEqual([UUID_5, UUID_6])

    const autoPublished = await client.autoPublishRevision(UUID_1, 'auto-pub-key-1', {
      maxTasks: 100,
    })
    expect(autoPublished).toEqual({
      revisionId: UUID_1,
      publishedCount: 12,
      autoSplitCount: 2,
      validityBackfilledCount: 3,
      heldCount: 1,
      remainingCount: 0,
      batchId: UUID_3,
      revisionCompleted: true,
    })

    const evRes = await client.appendRunEvent(UUID_2, {
      eventType: 'extraction.completed',
      payload: { pages: 1 },
    })
    expect(evRes.eventType).toBe('extraction.completed')
    expect(observedRequests.length).toBeGreaterThanOrEqual(11)

    // Pre-upload SHA mismatch fails locally before HTTP call.
    await expect(
      client.putProductImageCandidate({
        bytes: candidateImageBytes,
        mimeType: 'image/png',
        sha256Hex: 'e'.repeat(64),
        targetType: 'product',
        targetId: UUID_6,
        imageSource: 'open_food_facts',
        sourceUrl: 'https://images.openfoodfacts.org/bimoli.png',
        attribution: 'Open Food Facts contributors',
        imageKind: 'exact_packshot',
        brandMatchStatus: 'matched',
      })
    ).rejects.toThrow(/sha256 mismatch/)

    // Inherited discovery method check (error handling)
    await expect(client.getSource('nonexistent')).rejects.toBeInstanceOf(InternalApiError)
  })

  it('calls GET /internal/v1/sources/:storeCode/revisions and validates strictly against contract-v2', async () => {
    const token = 'v2-internal-secret-token'
    const shaA = '1'.repeat(64)
    const shaB = '2'.repeat(64)
    let returnCorrupt = false

    const server = createServer((req, res) => {
      if (req.headers.authorization !== `Bearer ${token}`) {
        return sendJson(res, 401, { error: 'unauthorized' })
      }
      if (
        req.method === 'GET' &&
        req.url === '/internal/v1/sources/superindo-jabodetabek-palembang/revisions'
      ) {
        if (returnCorrupt) {
          return sendJson(res, 200, { storeSourceId: 'not-a-uuid', revisions: [] })
        }
        return sendJson(res, 200, {
          storeSourceId: UUID_3,
          storeCode: 'superindo-jabodetabek-palembang',
          revisions: [
            {
              revisionId: UUID_1,
              revisionNo: 1,
              sourceCampaignRef: 'superindo:katalog-super-hemat:edisi-52-2026',
              coverageState: 'complete',
              discoveredPages: 2,
              extractedPageNos: [1, 2],
              discoveredTiles: 18,
              pageSha256Hexes: [shaA, shaB],
              createdAt: '2026-12-24T04:00:00.000Z',
            },
          ],
        })
      }
      return sendJson(res, 404, { error: 'not_found' })
    })

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    activeServers.push(server)
    const addr = server.address() as { port: number }
    const client = createV2InternalClient({
      baseUrl: `http://127.0.0.1:${addr.port}`,
      token,
    })

    const res = await client.listSourceRevisions('superindo-jabodetabek-palembang')
    expect(res.storeSourceId).toBe(UUID_3)
    expect(res.revisions).toHaveLength(1)
    expect(res.revisions[0]?.coverageState).toBe('complete')
    expect(res.revisions[0]?.pageSha256Hexes).toEqual([shaA, shaB])

    returnCorrupt = true
    await expect(client.listSourceRevisions('superindo-jabodetabek-palembang')).rejects.toThrow(
      /contract-v2 validation/
    )
  })
})
