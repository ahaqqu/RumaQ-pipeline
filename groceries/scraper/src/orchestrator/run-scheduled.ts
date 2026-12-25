// Unattended scheduled-run orchestrator for Superindo v2 (ahaqqu/RumaQ-pipeline#267):
// - Preflight + per-revision DB kill-switch check (`runMode === 'scheduled'`, `certificationState === 'certified'`)
// - Free Superindo hub fetch + Phase 4 structural/count/validity sentinels ($0 AI)
// - Server-authoritative $0 dedup against GET /internal/v1/sources/:storeCode/revisions
// - Single shared BudgetGuard across all target revisions in the run
// - Crash/resume pointer in <state-dir>/v2-scheduled/<storeCode>/active-runs.json (fail-closed if missing)
// - Atomic 0644 key=value status file (v2-scheduled.status) + single-line JSON summary on every exit path
// - Exit codes: 0 = ok/noop/skipped/paused_mid_run, 1 = error/sentinel/auto_publish_incomplete,
//               2 = invalid args / missing --confirm-paid, 3 = budget_aborted

import { randomUUID } from 'node:crypto'
import { chmod, mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import * as v from 'valibot'

import {
  storeCodeSchema,
  uuidSchema,
  type DiscoverySentinelCode,
  type InternalSourceRevisionSummary,
} from '@rumaq/contract-v2'
import {
  BudgetExceededError,
  createBudgetGuard,
  type BudgetGuard,
  type CanonicalizationProvider,
  type DecisionProvider,
  type ExtractionProvider,
} from '../ai/ports.js'
import type { AiServiceTier } from '../ai/pricing.js'
import {
  buildDiscoveryManifest,
  formatWibDate,
  hubRevisionManifestPayload,
  type DiscoveryManifest,
  type HubManifest,
} from '../discovery/manifest.js'
import { DiscoverySentinelError, type SuperindoHubSlug } from '../discovery/sentinels.js'
import {
  advanceDiscoveryStateV2,
  loadDiscoveryStateV2,
  saveDiscoveryStateV2,
} from '../discovery/state-v2.js'
import {
  createSuperindoDiscoveryFetcher,
  fetchAndCaptureSuperindoHubs,
  SUPERINDO_ATTRIBUTION,
  SUPERINDO_DEFAULT_MAX_PAGES,
  SUPERINDO_STORE_CODE,
  type CapturedHub,
} from '../discovery/superindo-v2.js'
import {
  createV2InternalClient,
  DEFAULT_V2_INGEST_URL,
  InternalApiError,
  type V2InternalClient,
} from '../discovery/v2-client.js'
import type { HubValidity } from '../discovery/validity.js'
import type {
  ImageGroundingProvider,
  OpenFoodFactsClient,
  SsrfDownloadOptions,
} from '../enrichment/index.js'
import type { PlainFetcher } from '../fetch/plain.js'
import { atomicTempPath, pruneStaleAtomicTemps } from '../util/atomic-temp.js'
import { writeFileAtomic } from '../util/io.js'
import {
  ConfirmPaidRequiredError,
  DEFAULT_ORCHESTRATOR_MAX_CALLS,
  runExtractOrReprocess,
  type ExtractOrReprocessOptions,
  type ExtractOrReprocessResult,
} from './run-extract.js'

export const DEFAULT_SCHEDULED_MAX_SPEND_USD = 3.5
export const DEFAULT_SCHEDULED_MAX_CALLS = DEFAULT_ORCHESTRATOR_MAX_CALLS
export const DEFAULT_SCHEDULED_SERVICE_TIER: AiServiceTier = 'flex'
export const DEFAULT_SCHEDULED_SKIP_IMAGE_ENRICHMENT = true
export const DEFAULT_SCHEDULED_MAX_IMAGE_GROUNDING_CALLS = 0
export const DEFAULT_SCHEDULED_AUTO_PUBLISH = true

const REGISTERED_SCHEDULED_STORES = new Set<string>([SUPERINDO_STORE_CODE])

const activeRunEntrySchema = v.strictObject({
  runId: uuidSchema,
  startedAtUtc: v.pipe(v.string(), v.minLength(1)),
})

const activeRunsFileSchema = v.strictObject({
  schemaVersion: v.literal(1),
  storeCode: storeCodeSchema,
  runs: v.record(uuidSchema, activeRunEntrySchema),
})

export type ActiveRunEntry = v.InferOutput<typeof activeRunEntrySchema>
export type ActiveRunsFile = v.InferOutput<typeof activeRunsFileSchema>

export type ScheduledStatusFileState =
  | 'running'
  | 'ok'
  | 'failed'
  | 'budget_aborted'
  | 'sentinel_tripped'

export type ScheduledRunStatus =
  | 'ok'
  | 'skipped_not_scheduled'
  | 'noop_unchanged'
  | 'paused_mid_run'
  | 'budget_aborted'
  | 'sentinel_tripped'
  | 'failed'

export interface ScheduledRunSummary {
  event: 'v2_scheduled_summary'
  storeCode: string
  status: ScheduledRunStatus
  reason: string
  runMode: string | null
  durationMs: number
  revisionsFound: number
  revisionsSkippedUnchanged: number
  revisionsExtracted: number
  offersPublished: number
  tilesHeld: number
  spendUsd: number
  maxSpendUsd: number
  remainingBudgetUsd: number
  callsUsed: number
  serviceTier: AiServiceTier
  skipImageEnrichment: boolean
  dryRun: boolean
  error: string | null
}

export interface ScheduledRunResult {
  exitCode: 0 | 1 | 2 | 3
  summary: ScheduledRunSummary
}

export interface ScheduledRunOptions {
  storeCode?: string
  stateDir?: string
  statusFile?: string
  dryRun?: boolean
  confirmPaid?: boolean
  maxSpendUsd?: number
  maxCalls?: number
  skipImageEnrichment?: boolean
  maxImageGroundingCalls?: number
  serviceTier?: AiServiceTier
  autoPublish?: boolean
  maxPagesBudget?: number
  campaignRefKatalog?: string
  campaignRefKoran?: string
  idempotencyKeySeed?: string
  pipelineReleaseRef?: string
  gitSha?: string
  ingestUrl?: string
  ingestToken?: string
  geminiApiKey?: string
  internalClient?: V2InternalClient
  fetcher?: PlainFetcher
  budgetGuard?: BudgetGuard
  extractFn?: (options: ExtractOrReprocessOptions) => Promise<ExtractOrReprocessResult>
  extractionProvider?: ExtractionProvider
  canonicalizationProvider?: CanonicalizationProvider
  decisionProvider?: DecisionProvider
  openFoodFacts?: OpenFoodFactsClient
  groundingProvider?: ImageGroundingProvider
  downloadOptions?: SsrfDownloadOptions
  now?: () => Date
  log?: (message: string) => void
}

interface TargetRevision {
  hubSlug: SuperindoHubSlug
  sourceCampaignRef: string
  revisionId: string
  extractedPageNos: number[]
  createdAt: string
}

interface HubToRegister {
  hub: CapturedHub
  hubManifest: HubManifest
  validity: HubValidity
}

interface OpenRegisteredRevision {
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

export function activeRunsPath(stateDir: string, storeCode: string): string {
  v.parse(storeCodeSchema, storeCode)
  return path.join(stateDir, 'v2-scheduled', storeCode, 'active-runs.json')
}

export function defaultStatusFilePath(stateDir: string): string {
  return path.join(stateDir, 'v2-scheduled.status')
}

export async function loadActiveRuns(stateDir: string, storeCode: string): Promise<ActiveRunsFile> {
  const filePath = activeRunsPath(stateDir, storeCode)
  let raw: string
  try {
    raw = await readFile(filePath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return {
        schemaVersion: 1,
        storeCode,
        runs: {},
      }
    }
    throw new Error(`Failed reading active-runs file ${filePath}: ${String(error)}`, {
      cause: error,
    })
  }

  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(raw)
  } catch (error) {
    throw new Error(`Corrupt JSON in active-runs file ${filePath}: ${String(error)}`, {
      cause: error,
    })
  }

  const validated = v.safeParse(activeRunsFileSchema, parsedJson)
  if (!validated.success) {
    throw new Error(`Invalid schema in active-runs file ${filePath}`)
  }
  if (validated.output.storeCode !== storeCode) {
    throw new Error(
      `Store code mismatch in ${filePath}: expected ${storeCode}, got ${validated.output.storeCode}`
    )
  }
  return validated.output
}

export async function saveActiveRuns(stateDir: string, data: ActiveRunsFile): Promise<string> {
  const validated = v.parse(activeRunsFileSchema, data)
  const filePath = activeRunsPath(stateDir, validated.storeCode)
  await mkdir(path.dirname(filePath), { recursive: true })
  await writeFileAtomic(filePath, `${JSON.stringify(validated, null, 2)}\n`)
  return filePath
}

function sanitizeStatusSlug(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
  return cleaned || 'unknown'
}

export interface StatusFileFields {
  status: ScheduledStatusFileState
  updatedAtEpochSec: number
  reason: string
  spendUsd: number
  revisionsExtracted: number
  offersPublished: number
}

/** Atomically write v2-scheduled.status (mode 0644) matching /var/lib/rumaq-ops/backup.status format. */
export async function writeStatusFileAtomic(
  filePath: string,
  fields: StatusFileFields
): Promise<void> {
  const dir = path.dirname(filePath)
  await mkdir(dir, { recursive: true })
  await pruneStaleAtomicTemps(filePath)
  const temp = atomicTempPath(filePath)
  const content = [
    `status=${fields.status}`,
    `updated_at=${Math.floor(fields.updatedAtEpochSec)}`,
    `reason=${sanitizeStatusSlug(fields.reason)}`,
    `spend_usd=${roundUsd(fields.spendUsd).toFixed(6)}`,
    `revisions_extracted=${Math.max(0, Math.floor(fields.revisionsExtracted))}`,
    `offers_published=${Math.max(0, Math.floor(fields.offersPublished))}`,
    '',
  ].join('\n')

  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(temp, 'w', 0o644)
    const buffer = Buffer.from(content, 'utf8')
    let offset = 0
    while (offset < buffer.length) {
      const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset)
      if (bytesWritten === 0) throw new Error(`short write to ${temp}`)
      offset += bytesWritten
    }
    await handle.close()
    handle = undefined
    await chmod(temp, 0o644)
    await rename(temp, filePath)
  } catch (cause) {
    await handle?.close().catch(() => undefined)
    await rm(temp, { force: true }).catch(() => undefined)
    throw cause
  }
}

function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000
}

function resolvePipelineReleaseRef(override?: string): string {
  if (override?.trim()) return override.trim()
  const commit = process.env.RUMAQ_BUILD_COMMIT?.trim()
  return `rumaq-pipeline@${commit || 'dev'}`
}

function stringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function findMatchingRevision(
  revisions: readonly InternalSourceRevisionSummary[],
  sourceCampaignRef: string,
  pageSha256Hexes: readonly string[]
): InternalSourceRevisionSummary | null {
  const matches = revisions.filter(
    (rev) =>
      rev.sourceCampaignRef === sourceCampaignRef &&
      stringArraysEqual(rev.pageSha256Hexes, pageSha256Hexes)
  )
  if (matches.length === 0) return null
  matches.sort((a, b) => {
    if (b.revisionNo !== a.revisionNo) return b.revisionNo - a.revisionNo
    return b.createdAt.localeCompare(a.createdAt)
  })
  return matches[0]!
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

function isSourceScheduledAndCertified(source: {
  runMode: string
  certificationState: string
  pluginSlug: string
}): boolean {
  return (
    source.runMode === 'scheduled' &&
    source.certificationState === 'certified' &&
    source.pluginSlug === 'superindo'
  )
}

/** Execute one unattended Superindo v2 scheduled tick. */
export async function runScheduled(options: ScheduledRunOptions = {}): Promise<ScheduledRunResult> {
  const storeCode = options.storeCode ?? SUPERINDO_STORE_CODE
  const stateDir = options.stateDir ?? 'state'
  const statusFile = options.statusFile ?? defaultStatusFilePath(stateDir)
  const dryRun = options.dryRun ?? false
  const confirmPaid = options.confirmPaid ?? false
  const maxSpendUsd = options.maxSpendUsd ?? DEFAULT_SCHEDULED_MAX_SPEND_USD
  const maxCalls = options.maxCalls ?? DEFAULT_SCHEDULED_MAX_CALLS
  const skipImageEnrichment = options.skipImageEnrichment ?? DEFAULT_SCHEDULED_SKIP_IMAGE_ENRICHMENT
  const maxImageGroundingCalls = skipImageEnrichment
    ? 0
    : (options.maxImageGroundingCalls ?? DEFAULT_SCHEDULED_MAX_IMAGE_GROUNDING_CALLS)
  const serviceTier: AiServiceTier = options.serviceTier ?? DEFAULT_SCHEDULED_SERVICE_TIER
  const autoPublish = options.autoPublish ?? DEFAULT_SCHEDULED_AUTO_PUBLISH
  const maxPagesBudget = options.maxPagesBudget ?? SUPERINDO_DEFAULT_MAX_PAGES
  const now = options.now ?? (() => new Date())
  const log = options.log ?? (() => {})
  const extractFn = options.extractFn ?? runExtractOrReprocess

  const startedAtMs = now().getTime()

  // Fail-closed guard BEFORE any network or paid call when not in --dry-run.
  if (!dryRun && !confirmPaid) {
    throw new ConfirmPaidRequiredError('scheduled-run')
  }

  const budgetGuard: BudgetGuard =
    options.budgetGuard ??
    createBudgetGuard({
      maxCalls,
      maxSpendUsd,
    })

  let runMode: string | null = null
  let revisionsFound = 0
  let revisionsSkippedUnchanged = 0
  let revisionsExtracted = 0
  let offersPublished = 0
  let tilesHeld = 0

  const buildSummary = (
    status: ScheduledRunStatus,
    reason: string,
    error: string | null
  ): ScheduledRunSummary => {
    const budget = budgetGuard.summary()
    return {
      event: 'v2_scheduled_summary',
      storeCode,
      status,
      reason,
      runMode,
      durationMs: Math.max(0, now().getTime() - startedAtMs),
      revisionsFound,
      revisionsSkippedUnchanged,
      revisionsExtracted,
      offersPublished,
      tilesHeld,
      spendUsd: roundUsd(budget.spendUsd),
      maxSpendUsd: roundUsd(budget.maxSpendUsd),
      remainingBudgetUsd: roundUsd(budget.remainingSpendUsd),
      callsUsed: budget.callsUsed,
      serviceTier,
      skipImageEnrichment,
      dryRun,
      error,
    }
  }

  const writeStatus = async (status: ScheduledStatusFileState, reason: string): Promise<void> => {
    if (dryRun) return
    const budget = budgetGuard.summary()
    await writeStatusFileAtomic(statusFile, {
      status,
      updatedAtEpochSec: now().getTime() / 1000,
      reason,
      spendUsd: budget.spendUsd,
      revisionsExtracted,
      offersPublished,
    })
  }

  if (!REGISTERED_SCHEDULED_STORES.has(storeCode)) {
    const msg = `Store ${JSON.stringify(storeCode)} is not registered for v2 scheduled runs (allowed: ${[...REGISTERED_SCHEDULED_STORES].join(', ')})`
    await writeStatus('failed', 'unsupported_store').catch(() => undefined)
    return { exitCode: 1, summary: buildSummary('failed', 'unsupported_store', msg) }
  }

  await writeStatus('running', 'starting')

  const client =
    options.internalClient ??
    createV2InternalClient({
      baseUrl: options.ingestUrl ?? process.env.RUMAQ_V2_INGEST_URL ?? DEFAULT_V2_INGEST_URL,
      token: options.ingestToken ?? process.env.RUMAQ_V2_INGEST_TOKEN ?? '',
    })

  // 1. Preflight kill-switch check: must be scheduled + certified + superindo.
  let source
  try {
    source = await client.getSource(storeCode)
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    await writeStatus('failed', 'preflight_failed').catch(() => undefined)
    return { exitCode: 1, summary: buildSummary('failed', 'preflight_failed', msg) }
  }
  runMode = source.runMode
  const storeSourceId = source.storeSourceId

  if (!isSourceScheduledAndCertified(source)) {
    log(
      `[scheduled-run] skipped store=${storeCode} runMode=${source.runMode} cert=${source.certificationState} plugin=${source.pluginSlug} spend=$0.00`
    )
    await writeStatus('ok', 'skipped_not_scheduled')
    return {
      exitCode: 0,
      summary: buildSummary('skipped_not_scheduled', 'skipped_not_scheduled', null),
    }
  }

  // 2. Live Superindo hub fetch + Phase 4 structural/count/validity sentinels ($0 AI).
  const nowDate = now()
  const capturedAtUtc = nowDate.toISOString()
  const capturedDateWib = formatWibDate(nowDate)
  const pipelineReleaseRef = resolvePipelineReleaseRef(options.pipelineReleaseRef)

  let katalog: CapturedHub
  let koran: CapturedHub
  let manifest: DiscoveryManifest
  let katalogValidity: HubValidity
  let koranValidity: HubValidity
  let liveFetcher: PlainFetcher | null = null

  try {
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
  } catch (error) {
    const isSentinel = error instanceof DiscoverySentinelError
    const status: ScheduledRunStatus = isSentinel ? 'sentinel_tripped' : 'failed'
    const statusFileState: ScheduledStatusFileState = isSentinel ? 'sentinel_tripped' : 'failed'
    const reason = isSentinel ? error.code : 'fetch_failed'
    const msg = error instanceof Error ? error.message : String(error)
    await writeStatus(statusFileState, reason).catch(() => undefined)
    return { exitCode: 1, summary: buildSummary(status, reason, msg) }
  } finally {
    if (liveFetcher) {
      await liveFetcher.close().catch(() => undefined)
    }
  }

  // 3. Server-authoritative $0 deduplication against GET /internal/v1/sources/:storeCode/revisions.
  let existingRevisions: InternalSourceRevisionSummary[]
  try {
    const listed = await client.listSourceRevisions(storeCode)
    existingRevisions = listed.revisions
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    await writeStatus('failed', 'revisions_fetch_failed').catch(() => undefined)
    return { exitCode: 1, summary: buildSummary('failed', 'revisions_fetch_failed', msg) }
  }

  const katalogHubManifest = manifest.hubs.find((h) => h.hubSlug === 'katalog-super-hemat')!
  const koranHubManifest = manifest.hubs.find((h) => h.hubSlug === 'promo-koran')!
  const allHubs = [
    { hub: katalog, hubManifest: katalogHubManifest, validity: katalogValidity },
    { hub: koran, hubManifest: koranHubManifest, validity: koranValidity },
  ] as const

  const targetRevisions: TargetRevision[] = []
  const hubsToRegister: HubToRegister[] = []
  revisionsFound = allHubs.length

  for (const entry of allHubs) {
    const pageSha256Hexes = entry.hub.pages.map((p) => p.payload.sha256Hex)
    const match = findMatchingRevision(
      existingRevisions,
      entry.hubManifest.sourceCampaignRef,
      pageSha256Hexes
    )
    if (!match) {
      hubsToRegister.push(entry)
      continue
    }
    if (match.coverageState === 'complete') {
      revisionsSkippedUnchanged += 1
      log(
        `[scheduled-run] hub=${entry.hub.hubSlug} ref=${entry.hubManifest.sourceCampaignRef} unchanged (complete rev=${match.revisionId}), skipping ($0)`
      )
      continue
    }
    // coverageState === 'capturing': reuse existing revisionId (never allocate duplicate).
    targetRevisions.push({
      hubSlug: entry.hub.hubSlug,
      sourceCampaignRef: entry.hubManifest.sourceCampaignRef,
      revisionId: match.revisionId,
      extractedPageNos: [...match.extractedPageNos],
      createdAt: match.createdAt,
    })
    log(
      `[scheduled-run] hub=${entry.hub.hubSlug} ref=${entry.hubManifest.sourceCampaignRef} reusing capturing rev=${match.revisionId}`
    )
  }

  const koranIsNew = hubsToRegister.some((h) => h.hub.hubSlug === 'promo-koran')

  // Dry-run stops before registering any revisions or making any paid calls.
  if (dryRun) {
    if (targetRevisions.length === 0 && hubsToRegister.length === 0) {
      return { exitCode: 0, summary: buildSummary('noop_unchanged', 'noop_unchanged', null) }
    }
    if (koranValidity.status === 'ambiguous' && koranIsNew) {
      const msg = koranValidity.reason ?? 'promo-koran caption validity is ambiguous'
      return { exitCode: 1, summary: buildSummary('sentinel_tripped', 'validity_ambiguous', msg) }
    }
    log(
      `[scheduled-run] dry-run store=${storeCode} toRegister=${hubsToRegister.length} toResume=${targetRevisions.length} skipped=${revisionsSkippedUnchanged} spend=$0.00`
    )
    return { exitCode: 0, summary: buildSummary('ok', 'dry_run_ok', null) }
  }

  // Prune stale active-runs.json entries for revisions that are already complete on the server.
  let activeRuns: ActiveRunsFile
  try {
    activeRuns = await loadActiveRuns(stateDir, storeCode)
    const completeRevIds = new Set(
      existingRevisions
        .filter((rev) => rev.coverageState === 'complete')
        .map((rev) => rev.revisionId)
    )
    const staleIds = Object.keys(activeRuns.runs).filter((revId) => completeRevIds.has(revId))
    if (staleIds.length > 0) {
      const nextRuns = { ...activeRuns.runs }
      for (const revId of staleIds) {
        delete nextRuns[revId]
      }
      activeRuns = { ...activeRuns, runs: nextRuns }
      await saveActiveRuns(stateDir, activeRuns)
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    await writeStatus('failed', 'active_runs_corrupt').catch(() => undefined)
    return { exitCode: 1, summary: buildSummary('failed', 'active_runs_corrupt', msg) }
  }

  // 4. Register & capture ONLY genuinely new/changed hubs.
  if (hubsToRegister.length > 0) {
    let discoverRunId: string | null = null
    let discoverRunStatus: 'queued' | 'discovering' | 'capturing' | 'failed' = 'queued'
    const openRevisions: OpenRegisteredRevision[] = []

    try {
      const runSeed = options.idempotencyKeySeed ?? randomUUID()
      const ingested = await client.ingestRun(`discover:${storeCode}:${runSeed}`, {
        commandKind: 'discover',
        pipelineReleaseRef,
        config: {
          storeCode,
          replayMode: false,
          maxPagesBudget,
          scheduled: true,
        },
      })
      discoverRunId = ingested.runId
      await client.advanceRunState(discoverRunId, 'discovering')
      discoverRunStatus = 'discovering'

      for (const { hubManifest, validity } of hubsToRegister) {
        await client.appendRunEvent(discoverRunId, {
          eventType: 'discovery.hub_parsed',
          payload: {
            hubSlug: hubManifest.hubSlug,
            parsedSlideCount: hubManifest.parsedSlideCount,
            declaredSlideCount: hubManifest.declaredSlideCount,
            validityStatus: validity.status,
          },
        })
      }

      await client.advanceRunState(discoverRunId, 'capturing')
      discoverRunStatus = 'capturing'

      for (const { hub, hubManifest, validity } of hubsToRegister) {
        const slice = hubRevisionManifestPayload(manifest, hubManifest)
        const registered = await client.registerCampaignRevision(
          `${discoverRunId}:${hub.hubSlug}:register`,
          {
            runId: discoverRunId,
            storeSourceId,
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

        await client.appendRunEvent(discoverRunId, {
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
          const receipt = await client.putCampaignRevisionPage({
            revisionId: registered.revisionId,
            pageNo: page.hubPageNo,
            bytes: page.bytes,
            mimeType: page.payload.mimeType,
            sha256Hex: page.payload.sha256Hex,
            sourceUrl: page.sourceUrl,
            attribution: SUPERINDO_ATTRIBUTION,
            runId: discoverRunId,
          })
          await client.appendRunEvent(discoverRunId, {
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

      // If promo-koran validity is ambiguous on a newly captured campaign, bytes are captured
      // for admin review and marked review_required (sibling coverage_failed); do not advance state.
      if (koranValidity.status === 'ambiguous' && koranIsNew) {
        for (const rev of openRevisions) {
          const to = rev.hubSlug === 'promo-koran' ? 'review_required' : 'coverage_failed'
          await client.postRevisionCoverage(rev.revisionId, {
            action: 'mark_blocked',
            runId: discoverRunId,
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
        await client.advanceRunState(discoverRunId, 'failed')
        discoverRunStatus = 'failed'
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

      for (const rev of openRevisions) {
        await client.postRevisionCoverage(rev.revisionId, {
          action: 'confirm_captured',
          runId: discoverRunId,
          expectedVersion: rev.version,
        })
      }
      for (const rev of openRevisions) {
        rev.settled = true
      }

      const currentState = await loadDiscoveryStateV2(stateDir, storeCode)
      const nextState = advanceDiscoveryStateV2(currentState, {
        runId: discoverRunId,
        updatedAtUtc: now().toISOString(),
        hubs: openRevisions.map((rev) => ({
          hubSlug: rev.hubSlug,
          sourceCampaignRef: rev.sourceCampaignRef,
          revisionId: rev.revisionId,
          manifestSha256Hex: rev.manifestSha256Hex,
          pageSha256Hexes: rev.pageSha256Hexes,
        })),
      })
      await saveDiscoveryStateV2(stateDir, nextState)

      const registeredAt = now().toISOString()
      for (const rev of openRevisions) {
        targetRevisions.push({
          hubSlug: rev.hubSlug,
          sourceCampaignRef: rev.sourceCampaignRef,
          revisionId: rev.revisionId,
          extractedPageNos: [],
          createdAt: registeredAt,
        })
      }
    } catch (error) {
      if (discoverRunId && discoverRunStatus !== 'failed') {
        const sentinelCode = mapFailureSentinelCode(error)
        for (const rev of openRevisions) {
          if (rev.settled) continue
          await client
            .postRevisionCoverage(rev.revisionId, {
              action: 'mark_blocked',
              runId: discoverRunId,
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
            .appendRunEvent(discoverRunId, {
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
        await client.advanceRunState(discoverRunId, 'failed').catch(() => undefined)
      }
      const isSentinel = error instanceof DiscoverySentinelError
      const status: ScheduledRunStatus = isSentinel ? 'sentinel_tripped' : 'failed'
      const statusFileState: ScheduledStatusFileState = isSentinel ? 'sentinel_tripped' : 'failed'
      const reason = isSentinel ? error.code : 'capture_failed'
      const msg = error instanceof Error ? error.message : String(error)
      await writeStatus(statusFileState, reason).catch(() => undefined)
      return { exitCode: 1, summary: buildSummary(status, reason, msg) }
    }
  }

  // 5. Zero-target no-op ($0 AI).
  if (targetRevisions.length === 0) {
    log(`[scheduled-run] noop store=${storeCode} skipped=${revisionsSkippedUnchanged} spend=$0.00`)
    await writeStatus('ok', 'noop_unchanged')
    return { exitCode: 0, summary: buildSummary('noop_unchanged', 'noop_unchanged', null) }
  }

  // Process oldest revisions first.
  targetRevisions.sort((a, b) => a.createdAt.localeCompare(b.createdAt))

  // 6. Run extraction + auto-publish with shared BudgetGuard.
  for (const target of targetRevisions) {
    // Mid-run kill switch: re-check runMode + certification before each revision.
    let currentSource
    try {
      currentSource = await client.getSource(storeCode)
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      await writeStatus('failed', 'kill_switch_check_failed').catch(() => undefined)
      return { exitCode: 1, summary: buildSummary('failed', 'kill_switch_check_failed', msg) }
    }
    runMode = currentSource.runMode
    if (!isSourceScheduledAndCertified(currentSource)) {
      log(
        `[scheduled-run] paused_mid_run store=${storeCode} runMode=${currentSource.runMode} cert=${currentSource.certificationState} beforeRev=${target.revisionId}`
      )
      await writeStatus('ok', 'paused_mid_run')
      return { exitCode: 0, summary: buildSummary('paused_mid_run', 'paused_mid_run', null) }
    }

    const activeEntry = activeRuns.runs[target.revisionId]
    if (!activeEntry && target.extractedPageNos.length > 0) {
      const msg =
        `Revision ${target.revisionId} (${target.sourceCampaignRef}) already has ` +
        `${target.extractedPageNos.length} extracted page(s) on server (${target.extractedPageNos.join(', ')}), ` +
        `but no local active-runs.json entry exists at ${activeRunsPath(stateDir, storeCode)}. ` +
        `Inspect the revision or run v2-extract-vps.sh --mode=reprocess --revision-id=${target.revisionId} instead of starting a partial run.`
      await writeStatus('failed', 'missing_active_run').catch(() => undefined)
      return { exitCode: 1, summary: buildSummary('failed', 'missing_active_run', msg) }
    }

    try {
      const res = await extractFn({
        commandKind: 'extract',
        revisionId: target.revisionId,
        ...(activeEntry ? { runId: activeEntry.runId, autoPublishAttemptId: randomUUID() } : {}),
        storeCode,
        stateDir,
        confirmPaid: true,
        dryRun: false,
        budgetGuard,
        maxCalls,
        maxSpendUsd,
        serviceTier,
        skipImageEnrichment,
        maxImageGroundingCalls,
        autoPublish,
        internalClient: client,
        ...(options.extractionProvider ? { extractionProvider: options.extractionProvider } : {}),
        ...(options.canonicalizationProvider
          ? { canonicalizationProvider: options.canonicalizationProvider }
          : {}),
        ...(options.decisionProvider ? { decisionProvider: options.decisionProvider } : {}),
        ...(options.openFoodFacts ? { openFoodFacts: options.openFoodFacts } : {}),
        ...(options.groundingProvider ? { groundingProvider: options.groundingProvider } : {}),
        ...(options.downloadOptions ? { downloadOptions: options.downloadOptions } : {}),
        ...(options.pipelineReleaseRef ? { pipelineReleaseRef: options.pipelineReleaseRef } : {}),
        ...(options.gitSha ? { gitSha: options.gitSha } : {}),
        ...(options.geminiApiKey ? { geminiApiKey: options.geminiApiKey } : {}),
        now,
        log,
        onRunReady: async (runId) => {
          activeRuns = {
            ...activeRuns,
            runs: {
              ...activeRuns.runs,
              [target.revisionId]: {
                runId,
                startedAtUtc: activeEntry?.startedAtUtc ?? now().toISOString(),
              },
            },
          }
          await saveActiveRuns(stateDir, activeRuns)
        },
      })

      offersPublished += res.autoPublish?.publishedCount ?? 0
      tilesHeld += res.autoPublish?.heldCount ?? 0

      if (autoPublish && !res.autoPublish?.revisionCompleted) {
        const msg =
          `Auto-publish incomplete for revision ${target.revisionId} ` +
          `(skippedReason=${res.autoPublish?.skippedReason ?? 'none'}, remaining=${res.autoPublish?.remainingCount ?? 'unknown'})`
        await writeStatus('failed', 'auto_publish_incomplete').catch(() => undefined)
        return { exitCode: 1, summary: buildSummary('failed', 'auto_publish_incomplete', msg) }
      }

      revisionsExtracted += 1
      if (target.revisionId in activeRuns.runs) {
        const nextRuns = { ...activeRuns.runs }
        delete nextRuns[target.revisionId]
        activeRuns = { ...activeRuns, runs: nextRuns }
        await saveActiveRuns(stateDir, activeRuns)
      }
    } catch (error) {
      if (error instanceof BudgetExceededError) {
        await writeStatus('budget_aborted', 'budget_aborted').catch(() => undefined)
        return {
          exitCode: 3,
          summary: buildSummary('budget_aborted', 'budget_aborted', error.message),
        }
      }
      const msg = error instanceof Error ? error.message : String(error)
      await writeStatus('failed', 'extract_failed').catch(() => undefined)
      return { exitCode: 1, summary: buildSummary('failed', 'extract_failed', msg) }
    }
  }

  await writeStatus('ok', 'ok')
  return { exitCode: 0, summary: buildSummary('ok', 'ok', null) }
}

/** CLI entrypoint invoked dynamically from main.ts when command === 'scheduled-run'. */
export async function runScheduledCli(
  options: ScheduledRunOptions,
  io: { stdout?: (msg: string) => void; stderr?: (msg: string) => void } = {}
): Promise<number> {
  const stdout = io.stdout ?? ((msg: string) => process.stdout.write(msg))
  const stderr = io.stderr ?? ((msg: string) => process.stderr.write(msg))
  try {
    const result = await runScheduled({
      ...options,
      log: (msg) => stdout(`${msg}\n`),
    })
    stdout(`${JSON.stringify(result.summary)}\n`)
    if (result.summary.error) {
      stderr(`[scheduled-run] ${result.summary.status}: ${result.summary.error}\n`)
    }
    return result.exitCode
  } catch (error) {
    if (error instanceof ConfirmPaidRequiredError) {
      const summary: ScheduledRunSummary = {
        event: 'v2_scheduled_summary',
        storeCode: options.storeCode ?? SUPERINDO_STORE_CODE,
        status: 'failed',
        reason: 'confirm_paid_required',
        runMode: null,
        durationMs: 0,
        revisionsFound: 0,
        revisionsSkippedUnchanged: 0,
        revisionsExtracted: 0,
        offersPublished: 0,
        tilesHeld: 0,
        spendUsd: 0,
        maxSpendUsd: roundUsd(options.maxSpendUsd ?? DEFAULT_SCHEDULED_MAX_SPEND_USD),
        remainingBudgetUsd: roundUsd(options.maxSpendUsd ?? DEFAULT_SCHEDULED_MAX_SPEND_USD),
        callsUsed: 0,
        serviceTier: options.serviceTier ?? DEFAULT_SCHEDULED_SERVICE_TIER,
        skipImageEnrichment: options.skipImageEnrichment ?? DEFAULT_SCHEDULED_SKIP_IMAGE_ENRICHMENT,
        dryRun: options.dryRun ?? false,
        error: error.message,
      }
      stdout(`${JSON.stringify(summary)}\n`)
      stderr(`${error.message}\n`)
      return error.exitCode
    }
    const msg = error instanceof Error ? error.message : String(error)
    const dryRun = options.dryRun ?? false
    if (!dryRun) {
      const stateDir = options.stateDir ?? 'state'
      const statusFile = options.statusFile ?? defaultStatusFilePath(stateDir)
      await writeStatusFileAtomic(statusFile, {
        status: 'failed',
        updatedAtEpochSec: (options.now ?? (() => new Date()))().getTime() / 1000,
        reason: 'unexpected_error',
        spendUsd: 0,
        revisionsExtracted: 0,
        offersPublished: 0,
      }).catch(() => undefined)
    }
    const summary: ScheduledRunSummary = {
      event: 'v2_scheduled_summary',
      storeCode: options.storeCode ?? SUPERINDO_STORE_CODE,
      status: 'failed',
      reason: 'unexpected_error',
      runMode: null,
      durationMs: 0,
      revisionsFound: 0,
      revisionsSkippedUnchanged: 0,
      revisionsExtracted: 0,
      offersPublished: 0,
      tilesHeld: 0,
      spendUsd: 0,
      maxSpendUsd: roundUsd(options.maxSpendUsd ?? DEFAULT_SCHEDULED_MAX_SPEND_USD),
      remainingBudgetUsd: roundUsd(options.maxSpendUsd ?? DEFAULT_SCHEDULED_MAX_SPEND_USD),
      callsUsed: 0,
      serviceTier: options.serviceTier ?? DEFAULT_SCHEDULED_SERVICE_TIER,
      skipImageEnrichment: options.skipImageEnrichment ?? DEFAULT_SCHEDULED_SKIP_IMAGE_ENRICHMENT,
      dryRun,
      error: msg,
    }
    stdout(`${JSON.stringify(summary)}\n`)
    stderr(`[scheduled-run] failed: ${msg}\n`)
    return 1
  }
}
