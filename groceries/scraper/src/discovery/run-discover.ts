// Discovery orchestrator (D2 Option A + D3 Option A):
// - Strictly isolated from ocr/, match/, categorize/, v1 publish/, and LLM keys
// - Supports live discovery, --freeze-dir, --replay (forbiddenNetworkFetcher), and --offline
// - Enforces both-hub atomic gate and writes v2 SHA-256 novelty strictly AFTER
//   verified page capture + confirm_captured for both hubs.

import { randomUUID } from 'node:crypto'
import path from 'node:path'

import type { DiscoverySentinelCode } from '@rumaq/contract-v2'
import type { PlainFetcher } from '../fetch/plain.js'
import { writeFreezeBundle } from './freeze.js'
import {
  createInternalDiscoveryClient,
  DEFAULT_V2_INGEST_URL,
  InternalApiError,
  type InternalDiscoveryClient,
} from './internal-client.js'
import {
  buildDiscoveryManifest,
  formatWibDate,
  hubRevisionManifestPayload,
  type DiscoveryManifest,
} from './manifest.js'
import { replayFreezeBundle } from './replay.js'
import { DiscoverySentinelError, type SuperindoHubSlug } from './sentinels.js'
import { advanceDiscoveryStateV2, loadDiscoveryStateV2, saveDiscoveryStateV2 } from './state-v2.js'
import {
  createSuperindoDiscoveryFetcher,
  fetchAndCaptureSuperindoHubs,
  SUPERINDO_ATTRIBUTION,
  SUPERINDO_DEFAULT_MAX_PAGES,
  SUPERINDO_STORE_CODE,
  type CapturedHub,
} from './superindo-v2.js'
import type { HubValidity } from './validity.js'

export interface DiscoverOptions {
  storeCode?: string
  stateDir?: string
  freezeDir?: string
  replayDir?: string
  campaignRefKatalog?: string
  campaignRefKoran?: string
  offline?: boolean
  maxPagesBudget?: number
  ingestUrl?: string
  ingestToken?: string
  idempotencyKeySeed?: string
  pipelineReleaseRef?: string
  now?: () => Date
  fetcher?: PlainFetcher
  internalClient?: InternalDiscoveryClient
  log?: (message: string) => void
}

export interface DiscoverHubResult {
  hubSlug: SuperindoHubSlug
  sourceCampaignRef: string
  campaignId: string | null
  revisionId: string | null
  revisionNo: number | null
  discoveredPages: number
  capturedPages: number
  validity: HubValidity
}

export interface DiscoverResult {
  storeCode: string
  runId: string | null
  offline: boolean
  replayMode: boolean
  stateUpdated: boolean
  stateFile: string | null
  freezeDir: string | null
  manifest: DiscoveryManifest
  hubs: DiscoverHubResult[]
}

const REGISTERED_V2_STORES = new Set<string>([SUPERINDO_STORE_CODE])

interface TrackedRevision {
  hubSlug: SuperindoHubSlug
  campaignId: string
  revisionId: string
  revisionNo: number
  version: number
  sourceCampaignRef: string
  manifestSha256Hex: string
  pageSha256Hexes: string[]
  settled: boolean
}

function resolvePipelineReleaseRef(override?: string): string {
  if (override?.trim()) return override.trim()
  const commit = process.env.RUMAQ_BUILD_COMMIT?.trim()
  return `rumaq-pipeline@${commit || 'dev'}`
}

function mapFailureSentinelCode(error: unknown): DiscoverySentinelCode | null {
  if (error instanceof DiscoverySentinelError) return error.code
  if (error instanceof InternalApiError) {
    if (error.errorCode === 'source_not_runnable' || error.errorCode === 'source_not_found') {
      return 'source_not_runnable'
    }
    if (error.errorCode === 'hash_mismatch') {
      return 'invalid_image_payload'
    }
  }
  return null
}

/** Run Superindo v2 discovery (live or frozen-byte replay, online or offline). */
export async function runDiscover(options: DiscoverOptions = {}): Promise<DiscoverResult> {
  const storeCode = options.storeCode ?? SUPERINDO_STORE_CODE
  const stateDir = options.stateDir ?? 'state'
  const offline = options.offline ?? false
  const replayMode = Boolean(options.replayDir)
  const maxPagesBudget = options.maxPagesBudget ?? SUPERINDO_DEFAULT_MAX_PAGES
  const log = options.log ?? (() => {})

  if (!REGISTERED_V2_STORES.has(storeCode)) {
    throw new DiscoverySentinelError({
      code: 'source_not_runnable',
      message: `Store ${JSON.stringify(storeCode)} is not registered for v2 discovery (allowed: ${[...REGISTERED_V2_STORES].join(', ')})`,
      details: { storeCode },
    })
  }

  let client: InternalDiscoveryClient | null = null
  let storeSourceId: string | null = null
  let runId: string | null = null
  let runStatus: 'queued' | 'discovering' | 'capturing' | 'failed' = 'queued'

  if (!offline) {
    client =
      options.internalClient ??
      createInternalDiscoveryClient({
        baseUrl: options.ingestUrl ?? process.env.RUMAQ_V2_INGEST_URL ?? DEFAULT_V2_INGEST_URL,
        token: options.ingestToken ?? process.env.RUMAQ_V2_INGEST_TOKEN ?? '',
      })

    let source
    try {
      source = await client.getSource(storeCode)
    } catch (error) {
      if (error instanceof InternalApiError && error.status === 404) {
        throw new DiscoverySentinelError({
          code: 'source_not_runnable',
          message: `Store source ${storeCode} not found on internal API`,
          details: { storeCode, status: 404 },
          cause: error,
        })
      }
      throw error
    }
    if (!source.runnable || source.pluginSlug !== 'superindo') {
      throw new DiscoverySentinelError({
        code: 'source_not_runnable',
        message: `Store source ${storeCode} is not runnable (runMode=${source.runMode}, pluginSlug=${source.pluginSlug})`,
        details: { storeCode, runMode: source.runMode, pluginSlug: source.pluginSlug },
      })
    }
    storeSourceId = source.storeSourceId

    const pipelineReleaseRef = resolvePipelineReleaseRef(options.pipelineReleaseRef)
    const runSeed = options.idempotencyKeySeed ?? randomUUID()
    const ingested = await client.ingestRun(`discover:${storeCode}:${runSeed}`, {
      commandKind: 'discover',
      pipelineReleaseRef,
      config: {
        storeCode,
        replayMode,
        maxPagesBudget,
      },
    })
    runId = ingested.runId
    await client.advanceRunState(runId, 'discovering')
    runStatus = 'discovering'
  }

  const openRevisions: TrackedRevision[] = []
  let liveFetcher: PlainFetcher | null = null

  try {
    const nowDate = (options.now ?? (() => new Date()))()
    const capturedAtUtc = nowDate.toISOString()
    const capturedDateWib = formatWibDate(nowDate)
    const pipelineReleaseRef = resolvePipelineReleaseRef(options.pipelineReleaseRef)

    let katalog: CapturedHub
    let koran: CapturedHub
    let manifest: DiscoveryManifest
    let katalogValidity: HubValidity
    let koranValidity: HubValidity

    if (options.replayDir) {
      const replayed = await replayFreezeBundle({
        replayDir: options.replayDir,
        maxPagesBudget,
        campaignRefKatalog: options.campaignRefKatalog,
        campaignRefKoran: options.campaignRefKoran,
      })
      katalog = replayed.katalog
      koran = replayed.koran
      manifest = replayed.manifest
      katalogValidity = replayed.katalogValidity
      koranValidity = replayed.koranValidity
    } else {
      const fetcher = options.fetcher ?? createSuperindoDiscoveryFetcher({ log })
      if (!options.fetcher) {
        liveFetcher = fetcher
      }
      const captured = await fetchAndCaptureSuperindoHubs({
        fetcher,
        maxPagesBudget,
      })
      katalog = captured.katalog
      koran = captured.koran
      const built = buildDiscoveryManifest({
        katalog,
        koran,
        capturedAtUtc,
        capturedDateWib,
        pipelineReleaseRef,
        replayMode: false,
        maxPagesBudget,
        campaignRefKatalog: options.campaignRefKatalog,
        campaignRefKoran: options.campaignRefKoran,
      })
      manifest = built.manifest
      katalogValidity = built.katalogValidity
      koranValidity = built.koranValidity
    }

    if (options.freezeDir && pathResolvedDifferent(options.freezeDir, options.replayDir)) {
      await writeFreezeBundle({
        freezeDir: options.freezeDir,
        manifest,
        katalog,
        koran,
      })
    }

    const katalogHubManifest = manifest.hubs.find((h) => h.hubSlug === 'katalog-super-hemat')!
    const koranHubManifest = manifest.hubs.find((h) => h.hubSlug === 'promo-koran')!

    if (offline) {
      if (koranValidity.status === 'ambiguous') {
        throw new DiscoverySentinelError({
          code: 'validity_ambiguous',
          hubSlug: 'promo-koran',
          message: koranValidity.reason ?? 'promo-koran caption validity is ambiguous',
          details: {
            rawText: koranValidity.rawText,
            capturedDateWib: manifest.capturedDateWib,
          },
        })
      }

      log(
        `[discover] offline ${storeCode}: katalog=${katalog.pages.length}p, koran=${koran.pages.length}p`
      )
      return {
        storeCode,
        runId: null,
        offline: true,
        replayMode,
        stateUpdated: false,
        stateFile: null,
        freezeDir: options.freezeDir ?? null,
        manifest,
        hubs: [
          {
            hubSlug: 'katalog-super-hemat',
            sourceCampaignRef: katalogHubManifest.sourceCampaignRef,
            campaignId: null,
            revisionId: null,
            revisionNo: null,
            discoveredPages: katalog.pages.length,
            capturedPages: katalog.pages.length,
            validity: katalogValidity,
          },
          {
            hubSlug: 'promo-koran',
            sourceCampaignRef: koranHubManifest.sourceCampaignRef,
            campaignId: null,
            revisionId: null,
            revisionNo: null,
            discoveredPages: koran.pages.length,
            capturedPages: koran.pages.length,
            validity: koranValidity,
          },
        ],
      }
    }

    // Online mode (D2 Option A + D3 Option A)
    const activeClient = client!
    const activeRunId = runId!
    const activeStoreSourceId = storeSourceId!

    for (const [hubManifest, validity] of [
      [katalogHubManifest, katalogValidity],
      [koranHubManifest, koranValidity],
    ] as const) {
      await activeClient.appendRunEvent(activeRunId, {
        eventType: 'discovery.hub_parsed',
        payload: {
          hubSlug: hubManifest.hubSlug,
          parsedSlideCount: hubManifest.parsedSlideCount,
          declaredSlideCount: hubManifest.declaredSlideCount,
          validityStatus: validity.status,
        },
      })
    }

    await activeClient.advanceRunState(activeRunId, 'capturing')
    runStatus = 'capturing'

    const hubInputs = [
      { hub: katalog, hubManifest: katalogHubManifest, validity: katalogValidity },
      { hub: koran, hubManifest: koranHubManifest, validity: koranValidity },
    ] as const

    for (const { hub, hubManifest, validity } of hubInputs) {
      const slice = hubRevisionManifestPayload(manifest, hubManifest)
      const registered = await activeClient.registerCampaignRevision(
        `${activeRunId}:${hub.hubSlug}:register`,
        {
          runId: activeRunId,
          storeSourceId: activeStoreSourceId,
          sourceCampaignRef: hubManifest.sourceCampaignRef,
          title: hubManifest.title,
          validDuring: validity.status === 'parsed' ? validity.validDuring : null,
          discoveredPages: hub.pages.length,
          manifestSha256Hex: slice.manifestSha256Hex,
          manifest: slice.manifest,
        }
      )
      openRevisions.push({
        hubSlug: hub.hubSlug,
        campaignId: registered.campaignId,
        revisionId: registered.revisionId,
        revisionNo: registered.revisionNo,
        version: registered.version,
        sourceCampaignRef: hubManifest.sourceCampaignRef,
        manifestSha256Hex: slice.manifestSha256Hex,
        pageSha256Hexes: hub.pages.map((p) => p.payload.sha256Hex),
        settled: false,
      })

      await activeClient.appendRunEvent(activeRunId, {
        eventType: 'discovery.manifest_registered',
        payload: {
          hubSlug: hub.hubSlug,
          campaignId: registered.campaignId,
          revisionId: registered.revisionId,
          revisionNo: registered.revisionNo,
          discoveredPages: hub.pages.length,
          manifestSha256Hex: slice.manifestSha256Hex,
        },
      })

      for (const page of hub.pages) {
        const receipt = await activeClient.putCampaignRevisionPage({
          revisionId: registered.revisionId,
          pageNo: page.hubPageNo,
          bytes: page.bytes,
          mimeType: page.payload.mimeType,
          sha256Hex: page.payload.sha256Hex,
          sourceUrl: page.sourceUrl,
          attribution: SUPERINDO_ATTRIBUTION,
          runId: activeRunId,
        })
        await activeClient.appendRunEvent(activeRunId, {
          eventType: 'discovery.page_captured',
          payload: {
            hubSlug: hub.hubSlug,
            revisionId: registered.revisionId,
            pageNo: page.hubPageNo,
            sha256Hex: receipt.sha256Hex,
            outcome: receipt.outcome,
          },
        })
      }
    }

    // If promo-koran validity is ambiguous, bytes have now been captured for review:
    // mark promo-koran review_required (and sibling coverage_failed), fail run, never advance novelty.
    if (koranValidity.status === 'ambiguous') {
      for (const rev of openRevisions) {
        const to = rev.hubSlug === 'promo-koran' ? 'review_required' : 'coverage_failed'
        await activeClient.postRevisionCoverage(rev.revisionId, {
          action: 'mark_blocked',
          runId: activeRunId,
          expectedVersion: rev.version,
          to,
          reasonCode: 'validity_ambiguous',
          details: {
            hubSlug: 'promo-koran',
            rawText: koranValidity.rawText,
            reason: koranValidity.reason,
          },
        })
        rev.settled = true
      }
      await activeClient.advanceRunState(activeRunId, 'failed')
      runStatus = 'failed'
      throw new DiscoverySentinelError({
        code: 'validity_ambiguous',
        hubSlug: 'promo-koran',
        message: koranValidity.reason ?? 'promo-koran caption validity is ambiguous',
        details: {
          rawText: koranValidity.rawText,
          capturedDateWib: manifest.capturedDateWib,
        },
      })
    }

    // Both-hub atomic confirmation gate (D2 Option A + D3 Option A: run remains in 'capturing'
    // with discovery.completed event appended by the server). Note: confirm_captured keeps
    // coverage_state = 'capturing', so `settled` is marked only AFTER all hubs confirm so a
    // failure on hub 1 still marks hub 0 `coverage_failed` in the catch block.
    const confirmedHubs: DiscoverHubResult[] = []
    for (let i = 0; i < openRevisions.length; i++) {
      const rev = openRevisions[i]!
      const validity = hubInputs[i]!.validity
      const coverage = await activeClient.postRevisionCoverage(rev.revisionId, {
        action: 'confirm_captured',
        runId: activeRunId,
        expectedVersion: rev.version,
      })
      confirmedHubs.push({
        hubSlug: rev.hubSlug,
        sourceCampaignRef: rev.sourceCampaignRef,
        campaignId: rev.campaignId,
        revisionId: rev.revisionId,
        revisionNo: rev.revisionNo,
        discoveredPages: coverage.discoveredPages,
        capturedPages: coverage.capturedPages,
        validity,
      })
    }
    for (const rev of openRevisions) {
      rev.settled = true
    }

    // Novelty-after-ack invariant: state.json is written ONLY after both hubs are
    // verified uploaded AND confirmed via confirm_captured.
    const currentState = await loadDiscoveryStateV2(stateDir, storeCode)
    const nextState = advanceDiscoveryStateV2(currentState, {
      runId: activeRunId,
      updatedAtUtc: nowDate.toISOString(),
      hubs: openRevisions.map((rev) => ({
        hubSlug: rev.hubSlug,
        sourceCampaignRef: rev.sourceCampaignRef,
        revisionId: rev.revisionId,
        manifestSha256Hex: rev.manifestSha256Hex,
        pageSha256Hexes: rev.pageSha256Hexes,
      })),
    })
    const stateFile = await saveDiscoveryStateV2(stateDir, nextState)

    log(
      `[discover] ${storeCode} run=${activeRunId}: katalog=${katalog.pages.length}p, koran=${koran.pages.length}p`
    )

    return {
      storeCode,
      runId: activeRunId,
      offline: false,
      replayMode,
      stateUpdated: true,
      stateFile,
      freezeDir: options.freezeDir ?? null,
      manifest,
      hubs: confirmedHubs,
    }
  } catch (error) {
    if (!offline && client && runId && runStatus !== 'failed') {
      const sentinelCode = mapFailureSentinelCode(error)
      for (const rev of openRevisions) {
        if (rev.settled) continue
        await client
          .postRevisionCoverage(rev.revisionId, {
            action: 'mark_blocked',
            runId,
            expectedVersion: rev.version,
            to: 'coverage_failed',
            reasonCode: sentinelCode ?? 'invalid_image_payload',
            details: {
              error: error instanceof Error ? error.message : String(error),
            },
          })
          .catch(() => undefined)
      }
      if (
        sentinelCode !== null &&
        !(error instanceof DiscoverySentinelError && error.code === 'validity_ambiguous')
      ) {
        await client
          .appendRunEvent(runId, {
            eventType: 'discovery.sentinel_tripped',
            payload: {
              sentinelCode,
              hubSlug: error instanceof DiscoverySentinelError ? error.hubSlug : null,
              message: error instanceof Error ? error.message : String(error),
              details: error instanceof DiscoverySentinelError ? error.details : {},
            },
          })
          .catch(() => undefined)
      }
      await client.advanceRunState(runId, 'failed').catch(() => undefined)
    }
    throw error
  } finally {
    if (liveFetcher) {
      await liveFetcher.close().catch(() => undefined)
    }
  }
}

function pathResolvedDifferent(a: string, b: string | undefined): boolean {
  if (!b) return true
  return path.resolve(a) !== path.resolve(b)
}

/** CLI entrypoint invoked dynamically from main.ts when command === 'discover'. */
export async function runDiscoverCli(options: DiscoverOptions): Promise<number> {
  try {
    const result = await runDiscover({
      ...options,
      log: (msg) => process.stdout.write(`${msg}\n`),
    })
    process.stdout.write(
      `[discover] ok store=${result.storeCode} totalPages=${result.manifest.totalDiscoveredPages} ` +
        `offline=${result.offline} replay=${result.replayMode}` +
        `${result.runId ? ` runId=${result.runId}` : ''}\n`
    )
    return 0
  } catch (error) {
    const code = error instanceof DiscoverySentinelError ? ` [${error.code}]` : ''
    process.stderr.write(
      `[discover] failed${code}: ${error instanceof Error ? error.message : String(error)}\n`
    )
    return 1
  }
}
