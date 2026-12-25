import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Effect } from 'effect'
import { afterEach, describe, expect, it } from 'vite-plus/test'

import type { InternalSourceResponse, InternalSourceRevisionSummary } from '@rumaq/contract-v2'
import { BudgetExceededError, createBudgetGuard } from '../src/ai/ports.js'
import { buildDiscoveryManifest, formatWibDate } from '../src/discovery/manifest.js'
import { loadDiscoveryStateV2 } from '../src/discovery/state-v2.js'
import {
  fetchAndCaptureSuperindoHubs,
  parseKatalogHub,
  parsePromoKoranHub,
  SUPERINDO_KATALOG_URL,
  SUPERINDO_KORAN_URL,
  SUPERINDO_STORE_CODE,
} from '../src/discovery/superindo-v2.js'
import type { V2InternalClient } from '../src/discovery/v2-client.js'
import type { PlainFetcher } from '../src/fetch/plain.js'
import {
  activeRunsPath,
  defaultStatusFilePath,
  loadActiveRuns,
  runScheduled,
  runScheduledCli,
  saveActiveRuns,
  type ScheduledRunSummary,
} from '../src/orchestrator/run-scheduled.js'
import {
  EXTRACT_PAGE_FLEX_HEADROOM_USD,
  type ExtractOrReprocessOptions,
  type ExtractOrReprocessResult,
} from '../src/orchestrator/run-extract.js'
import { loadSuperindoHtmlFixture, makeSyntheticJpeg } from './discovery/fixtures.js'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rumaq-scheduled-'))
  tempDirs.push(dir)
  return dir
}

const STORE_SOURCE_ID = '01930000-0000-7000-8000-000000000201'
const DISCOVER_RUN_ID = '01930000-0000-7000-8000-000000000301'
const KATALOG_REV_ID = '01930000-0000-7000-8000-000000000401'
const KORAN_REV_ID = '01930000-0000-7000-8000-000000000402'
const EXTRACT_RUN_1 = '01930000-0000-7000-8000-000000000501'
const EXTRACT_RUN_2 = '01930000-0000-7000-8000-000000000502'
const CAMPAIGN_1 = '01930000-0000-7000-8000-000000000601'
const CAMPAIGN_2 = '01930000-0000-7000-8000-000000000602'
const FIXED_NOW = new Date('2026-05-12T04:00:00.000Z')
const AMBIGUOUS_NOW = new Date('2026-12-06T03:00:00.000Z')

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function makeFakeFetcher(options?: {
  katalogHtml?: string
  koranHtml?: string
  imageSeedOffset?: number
  skipPreparse?: boolean
}): { fetcher: PlainFetcher; katalogHashes: string[]; koranHashes: string[]; closeCount: number } {
  const katalogHtml = options?.katalogHtml ?? loadSuperindoHtmlFixture('katalog-super-hemat.html')
  const koranHtml = options?.koranHtml ?? loadSuperindoHtmlFixture('promo-koran.html')
  const seedOffset = options?.imageSeedOffset ?? 0

  const imageBytesByUrl = new Map<string, Uint8Array>()
  const katalogHashes: string[] = []
  const koranHashes: string[] = []

  if (!options?.skipPreparse) {
    const katalogParsed = parseKatalogHub(katalogHtml, SUPERINDO_KATALOG_URL)
    const koranParsed = parsePromoKoranHub(koranHtml, SUPERINDO_KORAN_URL)

    let seed = 1 + seedOffset
    for (const slide of katalogParsed.slides) {
      const bytes = makeSyntheticJpeg(seed++)
      imageBytesByUrl.set(slide.imageUrl, bytes)
      katalogHashes.push(sha256Hex(bytes))
    }
    for (const slide of koranParsed.slides) {
      const bytes = makeSyntheticJpeg(seed++)
      imageBytesByUrl.set(slide.imageUrl, bytes)
      koranHashes.push(sha256Hex(bytes))
    }
  }

  const state = { closeCount: 0 }
  const fetcher: PlainFetcher = {
    fetchHtml(url: string) {
      if (url === SUPERINDO_KATALOG_URL) return Effect.succeed(katalogHtml)
      if (url === SUPERINDO_KORAN_URL) return Effect.succeed(koranHtml)
      return Effect.die(new Error(`Unexpected fetchHtml URL: ${url}`))
    },
    fetchRendered(url: string) {
      return fetcher.fetchHtml(url)
    },
    fetchBytes(url: string) {
      const bytes = imageBytesByUrl.get(url)
      if (!bytes) return Effect.die(new Error(`Unexpected fetchBytes URL: ${url}`))
      return Effect.succeed({ bytes, contentType: 'image/jpeg' })
    },
    fetchDocument(url: string) {
      return fetcher.fetchBytes(url)
    },
    async close() {
      state.closeCount += 1
    },
  }
  return {
    fetcher,
    katalogHashes,
    koranHashes,
    get closeCount() {
      return state.closeCount
    },
  }
}

async function computeRefsForFixture(
  fetcher: PlainFetcher,
  nowDate: Date = FIXED_NOW
): Promise<{
  katalogRef: string
  koranRef: string
  katalogHashes: string[]
  koranHashes: string[]
}> {
  const captured = await fetchAndCaptureSuperindoHubs({ fetcher, maxPagesBudget: 40 })
  const built = buildDiscoveryManifest({
    katalog: captured.katalog,
    koran: captured.koran,
    capturedAtUtc: nowDate.toISOString(),
    capturedDateWib: formatWibDate(nowDate),
    pipelineReleaseRef: 'test@dev',
    replayMode: false,
    maxPagesBudget: 40,
  })
  const kat = built.manifest.hubs.find((h) => h.hubSlug === 'katalog-super-hemat')!
  const kor = built.manifest.hubs.find((h) => h.hubSlug === 'promo-koran')!
  return {
    katalogRef: kat.sourceCampaignRef,
    koranRef: kor.sourceCampaignRef,
    katalogHashes: captured.katalog.pages.map((p) => p.payload.sha256Hex),
    koranHashes: captured.koran.pages.map((p) => p.payload.sha256Hex),
  }
}

function makeSource(overrides: Partial<InternalSourceResponse> = {}): InternalSourceResponse {
  return {
    storeSourceId: STORE_SOURCE_ID,
    storeCode: SUPERINDO_STORE_CODE,
    name: 'Superindo Jabodetabek & Palembang',
    pluginSlug: 'superindo',
    retailerId: '01930000-0000-7000-8000-000000000101',
    retailerSlug: 'superindo',
    retailerName: 'Super Indo',
    regionId: '01930000-0000-7000-8000-000000000102',
    regionCode: 'jabodetabek-palembang',
    regionName: 'Jabodetabek & Palembang',
    runMode: 'scheduled',
    publicVisibility: 'public',
    certificationState: 'certified',
    runnable: true,
    version: 1,
    ...overrides,
  }
}

interface MockClientCalls {
  getSource: number
  listSourceRevisions: number
  ingestRun: number
  registeredRefs: string[]
  uploadedPages: Array<{ revisionId: string; pageNo: number }>
  coverageActions: Array<{ revisionId: string; action: string; to?: string }>
  advancedRunStates: Array<{ runId: string; to: string }>
}

function makeMockClient(options: {
  getSource?: () => InternalSourceResponse | Promise<InternalSourceResponse>
  revisions?: InternalSourceRevisionSummary[]
}): { client: V2InternalClient; calls: MockClientCalls } {
  const calls: MockClientCalls = {
    getSource: 0,
    listSourceRevisions: 0,
    ingestRun: 0,
    registeredRefs: [],
    uploadedPages: [],
    coverageActions: [],
    advancedRunStates: [],
  }
  let regCounter = 0

  const client: V2InternalClient = {
    async getSource() {
      calls.getSource += 1
      return options.getSource ? options.getSource() : makeSource()
    },
    async listSourceRevisions() {
      calls.listSourceRevisions += 1
      return {
        storeSourceId: STORE_SOURCE_ID,
        storeCode: SUPERINDO_STORE_CODE,
        revisions: options.revisions ?? [],
      }
    },
    async ingestRun() {
      calls.ingestRun += 1
      return { runId: DISCOVER_RUN_ID, status: 'queued' }
    },
    async advanceRunState(runId, to) {
      calls.advancedRunStates.push({ runId, to })
      return { runId, status: to }
    },
    async appendRunEvent(_runId, body) {
      return {
        runId: DISCOVER_RUN_ID,
        seq: 1,
        eventType: body.eventType,
        recordedAt: FIXED_NOW.toISOString(),
      }
    },
    async registerCampaignRevision(_key, body) {
      regCounter += 1
      calls.registeredRefs.push(body.sourceCampaignRef)
      const revisionId = regCounter === 1 ? KATALOG_REV_ID : KORAN_REV_ID
      const campaignId = regCounter === 1 ? CAMPAIGN_1 : CAMPAIGN_2
      return {
        campaignId,
        revisionId,
        revisionNo: 1,
        coverageState: 'capturing',
        version: 1,
        replayed: false,
      }
    },
    async putCampaignRevisionPage(input) {
      calls.uploadedPages.push({ revisionId: input.revisionId, pageNo: input.pageNo })
      return {
        pageId: '01930000-0000-7000-8000-000000000702',
        revisionId: input.revisionId,
        pageNo: input.pageNo,
        sha256Hex: input.sha256Hex,
        sizeBytes: input.bytes.byteLength,
        mimeType: input.mimeType,
        outcome: 'captured',
      }
    },
    async postRevisionCoverage(revisionId, body) {
      calls.coverageActions.push({
        revisionId,
        action: body.action,
        ...(body.action === 'mark_blocked' ? { to: body.to } : {}),
      })
      return {
        revisionId,
        coverageState: body.action === 'mark_blocked' ? body.to : 'capturing',
        discoveredPages: 1,
        capturedPages: 1,
        version: 2,
        changed: true,
      }
    },
    // Unused Phase 5 methods for mocked extractFn tests
    async getCampaignRevision() {
      throw new Error('unexpected getCampaignRevision')
    },
    async getCampaignRevisionPageBytes() {
      throw new Error('unexpected getCampaignRevisionPageBytes')
    },
    async registerReleases() {
      throw new Error('unexpected registerReleases')
    },
    async ingestPageExtraction() {
      throw new Error('unexpected ingestPageExtraction')
    },
    async declareDiscoveredTiles() {
      throw new Error('unexpected declareDiscoveredTiles')
    },
    async recordCanonicalizations() {
      throw new Error('unexpected recordCanonicalizations')
    },
    async recordCategorySuggestions() {
      throw new Error('unexpected recordCategorySuggestions')
    },
    async putProductImageCandidate() {
      throw new Error('unexpected putProductImageCandidate')
    },
    async quarantineRun() {
      throw new Error('unexpected quarantineRun')
    },
    async getPublicationBatch() {
      throw new Error('unexpected getPublicationBatch')
    },
    async commitPublicationBatch() {
      throw new Error('unexpected commitPublicationBatch')
    },
    async autoPublishRevision() {
      throw new Error('unexpected autoPublishRevision')
    },
  }
  return { client, calls }
}

function makeExtractResult(
  opts: ExtractOrReprocessOptions,
  overrides: Partial<ExtractOrReprocessResult> = {}
): ExtractOrReprocessResult {
  const budget = opts.budgetGuard!.summary()
  return {
    commandKind: opts.commandKind,
    dryRun: false,
    runId: opts.runId ?? EXTRACT_RUN_1,
    revisionId: opts.revisionId,
    totalPages: 2,
    remainingPages: 0,
    pagesExtractedThisRun: 2,
    pagesReusedFromSpool: 0,
    canonicalizedCount: 0,
    categorizedCount: 0,
    multimodalRetriedCount: 0,
    imageEnrichedCount: 0,
    tilesDeclared: 10,
    estimatedWorstCaseUsd: 0,
    budget,
    autoPublish: opts.autoPublish
      ? {
          attempted: true,
          skippedReason: null,
          iterations: 1,
          publishedCount: 5,
          autoSplitCount: 0,
          validityBackfilledCount: 0,
          heldCount: 1,
          remainingCount: 0,
          batchId: '01930000-0000-7000-8000-000000000801',
          revisionCompleted: true,
        }
      : {
          attempted: false,
          skippedReason: 'disabled',
          iterations: 0,
          publishedCount: 0,
          autoSplitCount: 0,
          validityBackfilledCount: 0,
          heldCount: 0,
          remainingCount: 0,
          batchId: null,
          revisionCompleted: false,
        },
    ...overrides,
  }
}

async function readStatusMap(filePath: string): Promise<Record<string, string>> {
  const raw = await readFile(filePath, 'utf8')
  const map: Record<string, string> = {}
  for (const line of raw.trim().split('\n')) {
    const eq = line.indexOf('=')
    if (eq > 0) map[line.slice(0, eq)] = line.slice(eq + 1)
  }
  return map
}

describe('runScheduled (ahaqqu/RumaQ-pipeline#267)', () => {
  it('skips cleanly at $0 when runMode !== scheduled and writes atomic 0644 status file', async () => {
    const stateDir = await makeTempDir()
    const statusFile = defaultStatusFilePath(stateDir)
    const { client, calls } = makeMockClient({
      getSource: () => makeSource({ runMode: 'manual_only', certificationState: 'certified' }),
    })
    let fetchCalled = false
    const fetcher: PlainFetcher = {
      fetchHtml() {
        fetchCalled = true
        return Effect.die(new Error('should not fetch'))
      },
      fetchRendered() {
        fetchCalled = true
        return Effect.die(new Error('should not fetch'))
      },
      fetchBytes() {
        fetchCalled = true
        return Effect.die(new Error('should not fetch'))
      },
      fetchDocument() {
        fetchCalled = true
        return Effect.die(new Error('should not fetch'))
      },
      async close() {},
    }

    const result = await runScheduled({
      stateDir,
      confirmPaid: true,
      internalClient: client,
      fetcher,
      now: () => FIXED_NOW,
    })

    expect(result.exitCode).toBe(0)
    expect(result.summary.event).toBe('v2_scheduled_summary')
    expect(result.summary.status).toBe('skipped_not_scheduled')
    expect(result.summary.runMode).toBe('manual_only')
    expect(result.summary.spendUsd).toBe(0)
    expect(result.summary.serviceTier).toBe('flex')
    expect(result.summary.skipImageEnrichment).toBe(true)
    expect(fetchCalled).toBe(false)
    expect(calls.listSourceRevisions).toBe(0)
    expect(calls.ingestRun).toBe(0)

    const status = await readStatusMap(statusFile)
    expect(status.status).toBe('ok')
    expect(status.reason).toBe('skipped_not_scheduled')
    expect(status.spend_usd).toBe('0.000000')
    expect(status.revisions_extracted).toBe('0')
    expect(status.offers_published).toBe('0')
    const st = await stat(statusFile)
    expect(st.mode & 0o777).toBe(0o644)
  })

  it('skips cleanly at $0 when certificationState !== certified', async () => {
    const stateDir = await makeTempDir()
    const { client } = makeMockClient({
      getSource: () =>
        makeSource({ runMode: 'scheduled', certificationState: 'recertification_required' }),
    })

    const result = await runScheduled({
      stateDir,
      confirmPaid: true,
      internalClient: client,
      now: () => FIXED_NOW,
    })

    expect(result.exitCode).toBe(0)
    expect(result.summary.status).toBe('skipped_not_scheduled')
    expect(result.summary.spendUsd).toBe(0)
  })

  it('returns noop_unchanged at $0 when both hubs match existing complete revisions', async () => {
    const stateDir = await makeTempDir()
    const fake = makeFakeFetcher()
    const refs = await computeRefsForFixture(fake.fetcher)
    const { client, calls } = makeMockClient({
      revisions: [
        {
          revisionId: KATALOG_REV_ID,
          revisionNo: 1,
          sourceCampaignRef: refs.katalogRef,
          coverageState: 'complete',
          discoveredPages: refs.katalogHashes.length,
          extractedPageNos: refs.katalogHashes.map((_, i) => i + 1),
          discoveredTiles: 10,
          pageSha256Hexes: refs.katalogHashes,
          createdAt: '2026-12-23T04:00:00.000Z',
        },
        {
          revisionId: KORAN_REV_ID,
          revisionNo: 1,
          sourceCampaignRef: refs.koranRef,
          coverageState: 'complete',
          discoveredPages: refs.koranHashes.length,
          extractedPageNos: refs.koranHashes.map((_, i) => i + 1),
          discoveredTiles: 5,
          pageSha256Hexes: refs.koranHashes,
          createdAt: '2026-12-23T04:00:00.000Z',
        },
      ],
    })
    let extractCalled = false

    const result = await runScheduled({
      stateDir,
      confirmPaid: true,
      internalClient: client,
      fetcher: fake.fetcher,
      now: () => FIXED_NOW,
      extractFn: async () => {
        extractCalled = true
        throw new Error('should not extract')
      },
    })

    expect(result.exitCode).toBe(0)
    expect(result.summary.status).toBe('noop_unchanged')
    expect(result.summary.revisionsFound).toBe(2)
    expect(result.summary.revisionsSkippedUnchanged).toBe(2)
    expect(result.summary.revisionsExtracted).toBe(0)
    expect(result.summary.spendUsd).toBe(0)
    expect(calls.ingestRun).toBe(0)
    expect(calls.registeredRefs).toEqual([])
    expect(extractCalled).toBe(false)

    const status = await readStatusMap(defaultStatusFilePath(stateDir))
    expect(status.status).toBe('ok')
    expect(status.reason).toBe('noop_unchanged')
  })

  it('registers and extracts only the new hub when the other hub is unchanged complete', async () => {
    const stateDir = await makeTempDir()
    const fake = makeFakeFetcher()
    const refs = await computeRefsForFixture(fake.fetcher)
    const { client, calls } = makeMockClient({
      revisions: [
        {
          revisionId: KORAN_REV_ID,
          revisionNo: 1,
          sourceCampaignRef: refs.koranRef,
          coverageState: 'complete',
          discoveredPages: refs.koranHashes.length,
          extractedPageNos: refs.koranHashes.map((_, i) => i + 1),
          discoveredTiles: 5,
          pageSha256Hexes: refs.koranHashes,
          createdAt: '2026-12-23T04:00:00.000Z',
        },
      ],
    })
    const extractedRevIds: string[] = []

    const result = await runScheduled({
      stateDir,
      confirmPaid: true,
      internalClient: client,
      fetcher: fake.fetcher,
      now: () => FIXED_NOW,
      extractFn: async (opts) => {
        extractedRevIds.push(opts.revisionId)
        await opts.onRunReady?.(EXTRACT_RUN_1)
        opts.budgetGuard!.record({
          inputTokens: 100,
          outputTokens: 50,
          thinkingTokens: 0,
          cachedInputTokens: 0,
          totalTokens: 150,
          estimatedCostUsd: 0.42,
        })
        return makeExtractResult(opts)
      },
    })

    expect(result.exitCode).toBe(0)
    expect(result.summary.status).toBe('ok')
    expect(result.summary.revisionsFound).toBe(2)
    expect(result.summary.revisionsSkippedUnchanged).toBe(1)
    expect(result.summary.revisionsExtracted).toBe(1)
    expect(result.summary.offersPublished).toBe(5)
    expect(result.summary.tilesHeld).toBe(1)
    expect(result.summary.spendUsd).toBe(0.42)
    expect(calls.registeredRefs).toEqual([refs.katalogRef])
    expect(extractedRevIds).toEqual([KATALOG_REV_ID])
    expect(calls.coverageActions.every((c) => c.action === 'confirm_captured')).toBe(true)

    const stateV2 = await loadDiscoveryStateV2(stateDir, SUPERINDO_STORE_CODE)
    expect(stateV2.hubs['katalog-super-hemat']?.lastRevisionId).toBe(KATALOG_REV_ID)

    const active = await loadActiveRuns(stateDir, SUPERINDO_STORE_CODE)
    expect(active.runs).toEqual({})
  })

  it('reuses an existing capturing revision without allocating a duplicate revision', async () => {
    const stateDir = await makeTempDir()
    const fake = makeFakeFetcher()
    const refs = await computeRefsForFixture(fake.fetcher)
    const { client, calls } = makeMockClient({
      revisions: [
        {
          revisionId: KATALOG_REV_ID,
          revisionNo: 1,
          sourceCampaignRef: refs.katalogRef,
          coverageState: 'capturing',
          discoveredPages: refs.katalogHashes.length,
          extractedPageNos: [],
          discoveredTiles: null,
          pageSha256Hexes: refs.katalogHashes,
          createdAt: '2026-12-23T04:00:00.000Z',
        },
        {
          revisionId: KORAN_REV_ID,
          revisionNo: 1,
          sourceCampaignRef: refs.koranRef,
          coverageState: 'complete',
          discoveredPages: refs.koranHashes.length,
          extractedPageNos: refs.koranHashes.map((_, i) => i + 1),
          discoveredTiles: 5,
          pageSha256Hexes: refs.koranHashes,
          createdAt: '2026-12-23T04:00:00.000Z',
        },
      ],
    })
    const seenRevIds: string[] = []

    const result = await runScheduled({
      stateDir,
      confirmPaid: true,
      internalClient: client,
      fetcher: fake.fetcher,
      now: () => FIXED_NOW,
      extractFn: async (opts) => {
        seenRevIds.push(opts.revisionId)
        await opts.onRunReady?.(EXTRACT_RUN_1)
        return makeExtractResult(opts)
      },
    })

    expect(result.exitCode).toBe(0)
    expect(calls.ingestRun).toBe(0)
    expect(calls.registeredRefs).toEqual([])
    expect(seenRevIds).toEqual([KATALOG_REV_ID])
  })

  it('shares one BudgetGuard across revisions and aborts exit 3 with 0.15 Flex headroom', async () => {
    const stateDir = await makeTempDir()
    const fake = makeFakeFetcher()
    const { client } = makeMockClient({})
    const seenGuards = new Set<unknown>()
    const budgetGuard = createBudgetGuard({ maxCalls: 10, maxSpendUsd: 0.3 })

    const result = await runScheduled({
      stateDir,
      confirmPaid: true,
      maxSpendUsd: 0.3,
      budgetGuard,
      internalClient: client,
      fetcher: fake.fetcher,
      now: () => FIXED_NOW,
      extractFn: async (opts) => {
        seenGuards.add(opts.budgetGuard)
        await opts.onRunReady?.(opts.revisionId === KATALOG_REV_ID ? EXTRACT_RUN_1 : EXTRACT_RUN_2)
        // Revision 1 spends $0.20 (leaving $0.10 < $0.15 Flex headroom).
        if (opts.revisionId === KATALOG_REV_ID) {
          opts.budgetGuard!.assertCanSpend(EXTRACT_PAGE_FLEX_HEADROOM_USD)
          opts.budgetGuard!.record({
            inputTokens: 100,
            outputTokens: 20,
            thinkingTokens: 0,
            cachedInputTokens: 0,
            totalTokens: 120,
            estimatedCostUsd: 0.2,
          })
          return makeExtractResult(opts)
        }
        // Revision 2 checks with the exact same shared guard + 0.15 headroom and aborts before overshooting $0.30!
        opts.budgetGuard!.assertCanSpend(EXTRACT_PAGE_FLEX_HEADROOM_USD)
        throw new Error('should have thrown BudgetExceededError')
      },
    })

    expect(seenGuards.size).toBe(1)
    expect(result.exitCode).toBe(3)
    expect(result.summary.status).toBe('budget_aborted')
    expect(result.summary.spendUsd).toBe(0.2)
    expect(result.summary.remainingBudgetUsd).toBe(0.1)
    expect(result.summary.revisionsExtracted).toBe(1)

    const status = await readStatusMap(defaultStatusFilePath(stateDir))
    expect(status.status).toBe('budget_aborted')
    expect(status.reason).toBe('budget_aborted')

    // active-runs.json retains the aborted revision 2 pointer for resume.
    const active = await loadActiveRuns(stateDir, SUPERINDO_STORE_CODE)
    expect(active.runs[KORAN_REV_ID]?.runId).toBe(EXTRACT_RUN_2)
    expect(active.runs[KATALOG_REV_ID]).toBeUndefined()
  })

  it('stops cleanly mid-run (paused_mid_run, exit 0) when runMode flips away from scheduled', async () => {
    const stateDir = await makeTempDir()
    const fake = makeFakeFetcher()
    let sourceCalls = 0
    const { client } = makeMockClient({
      getSource: () => {
        sourceCalls += 1
        // Preflight (1) + before rev 1 (2) -> scheduled; before rev 2 (3) -> manual_only!
        return makeSource({ runMode: sourceCalls <= 2 ? 'scheduled' : 'manual_only' })
      },
    })
    const extracted: string[] = []

    const result = await runScheduled({
      stateDir,
      confirmPaid: true,
      internalClient: client,
      fetcher: fake.fetcher,
      now: () => FIXED_NOW,
      extractFn: async (opts) => {
        extracted.push(opts.revisionId)
        await opts.onRunReady?.(EXTRACT_RUN_1)
        return makeExtractResult(opts)
      },
    })

    expect(result.exitCode).toBe(0)
    expect(result.summary.status).toBe('paused_mid_run')
    expect(result.summary.runMode).toBe('manual_only')
    expect(extracted).toEqual([KATALOG_REV_ID])

    const status = await readStatusMap(defaultStatusFilePath(stateDir))
    expect(status.status).toBe('ok')
    expect(status.reason).toBe('paused_mid_run')
  })

  it('resumes saved runId from active-runs.json after crash/retry without double-spend and deletes on success', async () => {
    const stateDir = await makeTempDir()
    const fake = makeFakeFetcher()
    const refs = await computeRefsForFixture(fake.fetcher)

    await saveActiveRuns(stateDir, {
      schemaVersion: 1,
      storeCode: SUPERINDO_STORE_CODE,
      runs: {
        [KATALOG_REV_ID]: {
          runId: EXTRACT_RUN_1,
          startedAtUtc: '2026-12-23T04:05:00.000Z',
        },
      },
    })

    const { client } = makeMockClient({
      revisions: [
        {
          revisionId: KATALOG_REV_ID,
          revisionNo: 1,
          sourceCampaignRef: refs.katalogRef,
          coverageState: 'capturing',
          discoveredPages: refs.katalogHashes.length,
          extractedPageNos: [1, 2],
          discoveredTiles: null,
          pageSha256Hexes: refs.katalogHashes,
          createdAt: '2026-12-23T04:00:00.000Z',
        },
        {
          revisionId: KORAN_REV_ID,
          revisionNo: 1,
          sourceCampaignRef: refs.koranRef,
          coverageState: 'complete',
          discoveredPages: refs.koranHashes.length,
          extractedPageNos: refs.koranHashes.map((_, i) => i + 1),
          discoveredTiles: 5,
          pageSha256Hexes: refs.koranHashes,
          createdAt: '2026-12-23T04:00:00.000Z',
        },
      ],
    })

    let observedRunId: string | undefined
    const result = await runScheduled({
      stateDir,
      confirmPaid: true,
      internalClient: client,
      fetcher: fake.fetcher,
      now: () => FIXED_NOW,
      extractFn: async (opts) => {
        observedRunId = opts.runId
        return makeExtractResult(opts, {
          pagesExtractedThisRun: 0,
          pagesReusedFromSpool: 2,
        })
      },
    })

    expect(result.exitCode).toBe(0)
    expect(observedRunId).toBe(EXTRACT_RUN_1)
    const activeAfter = await loadActiveRuns(stateDir, SUPERINDO_STORE_CODE)
    expect(activeAfter.runs).toEqual({})
    expect(path.basename(activeRunsPath(stateDir, SUPERINDO_STORE_CODE))).toBe('active-runs.json')
  })

  it('fails closed (exit 1) when server has extractedPageNos > 0 without local active-runs.json entry', async () => {
    const stateDir = await makeTempDir()
    const fake = makeFakeFetcher()
    const refs = await computeRefsForFixture(fake.fetcher)
    const { client } = makeMockClient({
      revisions: [
        {
          revisionId: KATALOG_REV_ID,
          revisionNo: 1,
          sourceCampaignRef: refs.katalogRef,
          coverageState: 'capturing',
          discoveredPages: refs.katalogHashes.length,
          extractedPageNos: [1, 2],
          discoveredTiles: null,
          pageSha256Hexes: refs.katalogHashes,
          createdAt: '2026-12-23T04:00:00.000Z',
        },
        {
          revisionId: KORAN_REV_ID,
          revisionNo: 1,
          sourceCampaignRef: refs.koranRef,
          coverageState: 'complete',
          discoveredPages: refs.koranHashes.length,
          extractedPageNos: refs.koranHashes.map((_, i) => i + 1),
          discoveredTiles: 5,
          pageSha256Hexes: refs.koranHashes,
          createdAt: '2026-12-23T04:00:00.000Z',
        },
      ],
    })
    let extractCalled = false

    const result = await runScheduled({
      stateDir,
      confirmPaid: true,
      internalClient: client,
      fetcher: fake.fetcher,
      now: () => FIXED_NOW,
      extractFn: async () => {
        extractCalled = true
        throw new Error('should not extract')
      },
    })

    expect(result.exitCode).toBe(1)
    expect(result.summary.status).toBe('failed')
    expect(result.summary.reason).toBe('missing_active_run')
    expect(result.summary.error).toContain('active-runs.json')
    expect(result.summary.error).toContain(`--mode=reprocess --revision-id=${KATALOG_REV_ID}`)
    expect(extractCalled).toBe(false)
  })

  it('exits 1 with auto_publish_incomplete when autoPublish.revisionCompleted is false and keeps active-runs.json', async () => {
    const stateDir = await makeTempDir()
    const fake = makeFakeFetcher()
    const refs = await computeRefsForFixture(fake.fetcher)
    const { client } = makeMockClient({
      revisions: [
        {
          revisionId: KORAN_REV_ID,
          revisionNo: 1,
          sourceCampaignRef: refs.koranRef,
          coverageState: 'complete',
          discoveredPages: refs.koranHashes.length,
          extractedPageNos: refs.koranHashes.map((_, i) => i + 1),
          discoveredTiles: 5,
          pageSha256Hexes: refs.koranHashes,
          createdAt: '2026-12-23T04:00:00.000Z',
        },
      ],
    })

    const result = await runScheduled({
      stateDir,
      confirmPaid: true,
      autoPublish: true,
      internalClient: client,
      fetcher: fake.fetcher,
      now: () => FIXED_NOW,
      extractFn: async (opts) => {
        await opts.onRunReady?.(EXTRACT_RUN_1)
        return makeExtractResult(opts, {
          autoPublish: {
            attempted: true,
            skippedReason: 'conflict',
            iterations: 1,
            publishedCount: 0,
            autoSplitCount: 0,
            validityBackfilledCount: 0,
            heldCount: 0,
            remainingCount: 12,
            batchId: null,
            revisionCompleted: false,
          },
        })
      },
    })

    expect(result.exitCode).toBe(1)
    expect(result.summary.status).toBe('failed')
    expect(result.summary.reason).toBe('auto_publish_incomplete')
    const status = await readStatusMap(defaultStatusFilePath(stateDir))
    expect(status.status).toBe('failed')
    expect(status.reason).toBe('auto_publish_incomplete')

    const active = await loadActiveRuns(stateDir, SUPERINDO_STORE_CODE)
    expect(active.runs[KATALOG_REV_ID]?.runId).toBe(EXTRACT_RUN_1)
  })

  it('trips sentinel (exit 1, status=sentinel_tripped) on broken hub HTML without spending AI tokens', async () => {
    const stateDir = await makeTempDir()
    const fake = makeFakeFetcher({
      katalogHtml: '<html><body>no slides here</body></html>',
      skipPreparse: true,
    })
    const { client, calls } = makeMockClient({})

    const result = await runScheduled({
      stateDir,
      confirmPaid: true,
      internalClient: client,
      fetcher: fake.fetcher,
      now: () => FIXED_NOW,
    })

    expect(result.exitCode).toBe(1)
    expect(result.summary.status).toBe('sentinel_tripped')
    expect(result.summary.spendUsd).toBe(0)
    expect(calls.ingestRun).toBe(0)
    const status = await readStatusMap(defaultStatusFilePath(stateDir))
    expect(status.status).toBe('sentinel_tripped')
  })

  it('captures bytes and marks review_required/coverage_failed on promo-koran validity_ambiguous without advancing state', async () => {
    const stateDir = await makeTempDir()
    const fake = makeFakeFetcher()
    const { client, calls } = makeMockClient({})

    const result = await runScheduled({
      stateDir,
      confirmPaid: true,
      internalClient: client,
      fetcher: fake.fetcher,
      now: () => AMBIGUOUS_NOW,
    })

    expect(result.exitCode).toBe(1)
    expect(result.summary.status).toBe('sentinel_tripped')
    expect(result.summary.reason).toBe('validity_ambiguous')
    expect(calls.coverageActions.some((c) => c.to === 'review_required')).toBe(true)
    expect(calls.coverageActions.some((c) => c.to === 'coverage_failed')).toBe(true)
    expect(calls.advancedRunStates.some((s) => s.to === 'failed')).toBe(true)

    const stateV2 = await loadDiscoveryStateV2(stateDir, SUPERINDO_STORE_CODE)
    expect(stateV2.hubs).toEqual({})
  })

  it('supports dry-run without registering revisions, writing status file, or spending tokens', async () => {
    const stateDir = await makeTempDir()
    const fake = makeFakeFetcher()
    const { client, calls } = makeMockClient({})

    const result = await runScheduled({
      stateDir,
      dryRun: true,
      confirmPaid: false,
      internalClient: client,
      fetcher: fake.fetcher,
      now: () => FIXED_NOW,
    })

    expect(result.exitCode).toBe(0)
    expect(result.summary.dryRun).toBe(true)
    expect(result.summary.status).toBe('ok')
    expect(result.summary.reason).toBe('dry_run_ok')
    expect(result.summary.spendUsd).toBe(0)
    expect(calls.ingestRun).toBe(0)
    await expect(stat(defaultStatusFilePath(stateDir))).rejects.toThrow()
  })

  it('runScheduledCli exits 2 without --confirm-paid and emits single-line JSON summary', async () => {
    const stateDir = await makeTempDir()
    const outChunks: string[] = []
    const errChunks: string[] = []

    const exitCode = await runScheduledCli(
      { stateDir, dryRun: false, confirmPaid: false },
      {
        stdout: (msg) => outChunks.push(msg),
        stderr: (msg) => errChunks.push(msg),
      }
    )

    expect(exitCode).toBe(2)
    const lines = outChunks.join('').trim().split('\n')
    expect(lines.length).toBe(1)
    const parsed = JSON.parse(lines[0]!) as ScheduledRunSummary
    expect(parsed.event).toBe('v2_scheduled_summary')
    expect(parsed.status).toBe('failed')
    expect(parsed.reason).toBe('confirm_paid_required')
    expect(errChunks.join('')).toContain('--confirm-paid')
  })

  it('maps generic BudgetExceededError thrown mid-extract cleanly to exit 3', async () => {
    const stateDir = await makeTempDir()
    const fake = makeFakeFetcher()
    const { client } = makeMockClient({})

    const result = await runScheduled({
      stateDir,
      confirmPaid: true,
      internalClient: client,
      fetcher: fake.fetcher,
      now: () => FIXED_NOW,
      extractFn: async () => {
        throw new BudgetExceededError({
          reason: 'max_calls',
          callsUsed: 10,
          maxCalls: 10,
          spendUsd: 1.5,
          maxSpendUsd: 3.5,
          message: 'AI budget exhausted: 10/10 calls used',
        })
      },
    })

    expect(result.exitCode).toBe(3)
    expect(result.summary.status).toBe('budget_aborted')
  })

  it('ignores validity_ambiguous on already-known promo-koran for noop_unchanged (live and dry-run)', async () => {
    const stateDir = await makeTempDir()
    const fake = makeFakeFetcher()
    const refs = await computeRefsForFixture(fake.fetcher, AMBIGUOUS_NOW)
    const { client, calls } = makeMockClient({
      revisions: [
        {
          revisionId: KATALOG_REV_ID,
          revisionNo: 1,
          sourceCampaignRef: refs.katalogRef,
          coverageState: 'complete',
          discoveredPages: refs.katalogHashes.length,
          extractedPageNos: refs.katalogHashes.map((_, i) => i + 1),
          discoveredTiles: 10,
          pageSha256Hexes: refs.katalogHashes,
          createdAt: '2026-12-01T04:00:00.000Z',
        },
        {
          revisionId: KORAN_REV_ID,
          revisionNo: 1,
          sourceCampaignRef: refs.koranRef,
          coverageState: 'complete',
          discoveredPages: refs.koranHashes.length,
          extractedPageNos: refs.koranHashes.map((_, i) => i + 1),
          discoveredTiles: 5,
          pageSha256Hexes: refs.koranHashes,
          createdAt: '2026-12-01T04:00:00.000Z',
        },
      ],
    })

    const liveRes = await runScheduled({
      stateDir,
      confirmPaid: true,
      internalClient: client,
      fetcher: fake.fetcher,
      now: () => AMBIGUOUS_NOW,
    })
    expect(liveRes.exitCode).toBe(0)
    expect(liveRes.summary.status).toBe('noop_unchanged')
    expect(calls.ingestRun).toBe(0)

    const dryRes = await runScheduled({
      stateDir,
      dryRun: true,
      confirmPaid: false,
      internalClient: client,
      fetcher: fake.fetcher,
      now: () => AMBIGUOUS_NOW,
    })
    expect(dryRes.exitCode).toBe(0)
    expect(dryRes.summary.status).toBe('noop_unchanged')
  })

  it('registers and extracts a valid new katalog when an already-known promo-koran is ambiguous', async () => {
    const stateDir = await makeTempDir()
    const fake = makeFakeFetcher()
    const refs = await computeRefsForFixture(fake.fetcher, AMBIGUOUS_NOW)
    const { client, calls } = makeMockClient({
      revisions: [
        {
          revisionId: KORAN_REV_ID,
          revisionNo: 1,
          sourceCampaignRef: refs.koranRef,
          coverageState: 'complete',
          discoveredPages: refs.koranHashes.length,
          extractedPageNos: refs.koranHashes.map((_, i) => i + 1),
          discoveredTiles: 5,
          pageSha256Hexes: refs.koranHashes,
          createdAt: '2026-12-01T04:00:00.000Z',
        },
      ],
    })
    const extractedRevIds: string[] = []

    const result = await runScheduled({
      stateDir,
      confirmPaid: true,
      internalClient: client,
      fetcher: fake.fetcher,
      now: () => AMBIGUOUS_NOW,
      extractFn: async (opts) => {
        extractedRevIds.push(opts.revisionId)
        await opts.onRunReady?.(EXTRACT_RUN_1)
        return makeExtractResult(opts)
      },
    })

    expect(result.exitCode).toBe(0)
    expect(result.summary.status).toBe('ok')
    expect(calls.registeredRefs).toEqual([refs.katalogRef])
    expect(calls.coverageActions.every((c) => c.action === 'confirm_captured')).toBe(true)
    expect(extractedRevIds).toEqual([KATALOG_REV_ID])
  })

  it('passes a fresh autoPublishAttemptId on each resumed run so retries bypass stale server idempotency', async () => {
    const stateDir = await makeTempDir()
    const fake = makeFakeFetcher()
    const refs = await computeRefsForFixture(fake.fetcher)
    await saveActiveRuns(stateDir, {
      schemaVersion: 1,
      storeCode: SUPERINDO_STORE_CODE,
      runs: {
        [KATALOG_REV_ID]: {
          runId: EXTRACT_RUN_1,
          startedAtUtc: '2026-05-11T04:05:00.000Z',
        },
      },
    })
    const { client } = makeMockClient({
      revisions: [
        {
          revisionId: KATALOG_REV_ID,
          revisionNo: 1,
          sourceCampaignRef: refs.katalogRef,
          coverageState: 'capturing',
          discoveredPages: refs.katalogHashes.length,
          extractedPageNos: [1, 2],
          discoveredTiles: null,
          pageSha256Hexes: refs.katalogHashes,
          createdAt: '2026-05-11T04:00:00.000Z',
        },
        {
          revisionId: KORAN_REV_ID,
          revisionNo: 1,
          sourceCampaignRef: refs.koranRef,
          coverageState: 'complete',
          discoveredPages: refs.koranHashes.length,
          extractedPageNos: refs.koranHashes.map((_, i) => i + 1),
          discoveredTiles: 5,
          pageSha256Hexes: refs.koranHashes,
          createdAt: '2026-05-11T04:00:00.000Z',
        },
      ],
    })

    const attemptIds: Array<string | undefined> = []
    for (let i = 0; i < 2; i++) {
      await runScheduled({
        stateDir,
        confirmPaid: true,
        internalClient: client,
        fetcher: fake.fetcher,
        now: () => FIXED_NOW,
        extractFn: async (opts) => {
          attemptIds.push(opts.autoPublishAttemptId)
          return makeExtractResult(opts, {
            autoPublish: {
              attempted: true,
              skippedReason: 'conflict',
              iterations: 1,
              publishedCount: 0,
              autoSplitCount: 0,
              validityBackfilledCount: 0,
              heldCount: 0,
              remainingCount: 1,
              batchId: null,
              revisionCompleted: false,
            },
          })
        },
      })
    }

    expect(attemptIds[0]).toBeTruthy()
    expect(attemptIds[1]).toBeTruthy()
    expect(attemptIds[0]).not.toBe(attemptIds[1])
  })

  it('prunes stale active-runs.json entries for revisions that are now complete on the server', async () => {
    const stateDir = await makeTempDir()
    const fake = makeFakeFetcher()
    const refs = await computeRefsForFixture(fake.fetcher)
    await saveActiveRuns(stateDir, {
      schemaVersion: 1,
      storeCode: SUPERINDO_STORE_CODE,
      runs: {
        [KATALOG_REV_ID]: {
          runId: EXTRACT_RUN_1,
          startedAtUtc: '2026-05-10T04:00:00.000Z',
        },
      },
    })
    const { client } = makeMockClient({
      revisions: [
        {
          revisionId: KATALOG_REV_ID,
          revisionNo: 1,
          sourceCampaignRef: refs.katalogRef,
          coverageState: 'complete',
          discoveredPages: refs.katalogHashes.length,
          extractedPageNos: refs.katalogHashes.map((_, i) => i + 1),
          discoveredTiles: 10,
          pageSha256Hexes: refs.katalogHashes,
          createdAt: '2026-05-10T04:00:00.000Z',
        },
        {
          revisionId: KORAN_REV_ID,
          revisionNo: 1,
          sourceCampaignRef: refs.koranRef,
          coverageState: 'complete',
          discoveredPages: refs.koranHashes.length,
          extractedPageNos: refs.koranHashes.map((_, i) => i + 1),
          discoveredTiles: 5,
          pageSha256Hexes: refs.koranHashes,
          createdAt: '2026-05-10T04:00:00.000Z',
        },
      ],
    })

    const result = await runScheduled({
      stateDir,
      confirmPaid: true,
      internalClient: client,
      fetcher: fake.fetcher,
      now: () => FIXED_NOW,
    })

    expect(result.exitCode).toBe(0)
    expect(result.summary.status).toBe('noop_unchanged')
    const activeAfter = await loadActiveRuns(stateDir, SUPERINDO_STORE_CODE)
    expect(activeAfter.runs).toEqual({})
  })

  it('runScheduledCli finalizes status file to failed/unexpected_error when an unexpected error is thrown', async () => {
    const stateDir = await makeTempDir()
    const statusFile = defaultStatusFilePath(stateDir)
    const outChunks: string[] = []
    const errChunks: string[] = []

    const exitCode = await runScheduledCli(
      {
        stateDir,
        statusFile,
        dryRun: false,
        confirmPaid: true,
        maxCalls: -1, // triggers RangeError in createBudgetGuard
      },
      {
        stdout: (msg) => outChunks.push(msg),
        stderr: (msg) => errChunks.push(msg),
      }
    )

    expect(exitCode).toBe(1)
    const status = await readStatusMap(statusFile)
    expect(status.status).toBe('failed')
    expect(status.reason).toBe('unexpected_error')
    const parsed = JSON.parse(outChunks.join('').trim()) as ScheduledRunSummary
    expect(parsed.status).toBe('failed')
    expect(parsed.reason).toBe('unexpected_error')
  })
})
