// Standalone Phase 5 `enrich-images` backfill orchestrator:
// - Backfills missing product image candidates on an existing verified spool (`--revision-id` + `--run-id`)
//   with $0 duplicate OCR or categorization calls
// - Enforces `--confirm-paid` (exit 2) before any paid or network call unless `--dry-run`
// - Verifies revision coverage state + full SHA-256 spool integrity via `loadAndVerifyRunSpool`
// - Writes updated `SpooledImageEnrichment` (including `rejectedCandidates`) atomically and updates
//   `checkpoint.json`, leaving `groundingTelemetry: null` when capped so items remain retryable

import * as v from 'valibot'

import { uuidSchema } from '@rumaq/contract-v2'
import { GOOGLE_AI_STUDIO_PROVIDER } from '../ai/google-ai-studio.js'
import { createBudgetGuard, type BudgetGuard, type BudgetSummary } from '../ai/ports.js'
import { AI_PRICING_VERSION } from '../ai/pricing.js'
import {
  createV2InternalClient,
  DEFAULT_V2_INGEST_URL,
  type V2InternalClient,
} from '../discovery/v2-client.js'
import {
  createGeminiImageGroundingProvider,
  createOpenFoodFactsClient,
  DEFAULT_GEMINI_GROUNDING_THINKING_LEVEL,
  DEFAULT_MAX_IMAGE_GROUNDING_CALLS,
  enrichProductImages,
  type ImageGroundingProvider,
  type OpenFoodFactsClient,
  type SsrfDownloadOptions,
} from '../enrichment/index.js'
import {
  ConfirmPaidRequiredError,
  DEFAULT_ORCHESTRATOR_MAX_CALLS,
  DEFAULT_ORCHESTRATOR_MAX_SPEND_USD,
} from './run-extract.js'
import {
  loadAndVerifyRunSpool,
  saveSpoolCheckpoint,
  SpoolQuarantineError,
  writeSpooledEnrichment,
  type PendingEnrichmentTarget,
  type SpoolCheckpoint,
  type SpooledImageEnrichment,
} from './spool.js'

export interface EnrichImagesOptions {
  revisionId: string
  runId: string
  storeCode?: string
  stateDir?: string
  dryRun?: boolean
  confirmPaid?: boolean
  maxCalls?: number
  maxSpendUsd?: number
  maxImageGroundingCalls?: number
  ingestUrl?: string
  ingestToken?: string
  geminiApiKey?: string
  internalClient?: V2InternalClient
  openFoodFacts?: OpenFoodFactsClient
  groundingProvider?: ImageGroundingProvider
  downloadOptions?: SsrfDownloadOptions
  now?: () => Date
  log?: (message: string) => void
}

export interface EnrichImagesResult {
  commandKind: 'enrich-images'
  dryRun: boolean
  runId: string
  revisionId: string
  eligibleTargets: number
  alreadyPopulated: number
  alreadyAttempted: number
  imageEnrichedCount: number
  candidatesUploadedCount: number
  budget: BudgetSummary
}

interface EligibleImageTarget {
  spoolKey: string
  targetType: PendingEnrichmentTarget['targetType']
  targetId: string
  productInput: PendingEnrichmentTarget['productInput']
}

/**
 * Backfills missing product image candidates for an existing verified spool (`--revision-id` + `--run-id`).
 * Supports `--dry-run`, `--confirm-paid` (fail-closed exit 2), and atomic spool/checkpoint updates.
 */
export async function runEnrichImages(options: EnrichImagesOptions): Promise<EnrichImagesResult> {
  const dryRun = options.dryRun ?? false
  const confirmPaid = options.confirmPaid ?? false
  const maxCalls = options.maxCalls ?? DEFAULT_ORCHESTRATOR_MAX_CALLS
  const maxSpendUsd = options.maxSpendUsd ?? DEFAULT_ORCHESTRATOR_MAX_SPEND_USD
  const maxImageGroundingCalls = options.maxImageGroundingCalls ?? DEFAULT_MAX_IMAGE_GROUNDING_CALLS
  const stateDir = options.stateDir ?? 'state'
  const now = options.now ?? (() => new Date())
  const log = options.log ?? (() => {})

  // Fail-closed guard BEFORE any paid or network call when not in --dry-run.
  if (!dryRun && !confirmPaid) {
    throw new ConfirmPaidRequiredError('enrich-images')
  }

  const revisionId = v.parse(uuidSchema, options.revisionId)
  const runId = v.parse(uuidSchema, options.runId)

  const budgetGuard: BudgetGuard = createBudgetGuard({
    maxCalls,
    maxSpendUsd,
  })

  const client =
    options.internalClient ??
    createV2InternalClient({
      baseUrl: options.ingestUrl ?? process.env.RUMAQ_V2_INGEST_URL ?? DEFAULT_V2_INGEST_URL,
      token: options.ingestToken ?? process.env.RUMAQ_V2_INGEST_TOKEN ?? '',
    })

  const revision = await client.getCampaignRevision(revisionId)
  if (
    revision.coverageState === 'coverage_failed' ||
    revision.coverageState === 'review_required'
  ) {
    throw new Error(
      `Revision ${revisionId} is blocked (${revision.coverageState}); cannot enrich-images`
    )
  }

  const loadedSpool = await loadAndVerifyRunSpool({
    stateDir,
    runId,
    revisionId: revision.revisionId,
    client,
    now,
  })

  if (loadedSpool.checkpoint === null) {
    throw new Error(
      `[enrich-images] missing verified checkpoint.json for runId=${runId} under stateDir=${stateDir}`
    )
  }

  let checkpoint: SpoolCheckpoint = loadedSpool.checkpoint
  const ackedEnrichSet = new Set(checkpoint.ackedEnrichmentKeys)

  let alreadyPopulated = 0
  let alreadyAttempted = 0
  const eligibleMap = new Map<string, EligibleImageTarget>()

  for (const entry of loadedSpool.enrichments.values()) {
    if (entry.kind !== 'image') continue
    if (entry.candidates.length > 0) {
      alreadyPopulated += 1
      continue
    }
    if (entry.groundingTelemetry !== null) {
      alreadyAttempted += 1
      continue
    }
    eligibleMap.set(entry.spoolKey, {
      spoolKey: entry.spoolKey,
      targetType: entry.targetType,
      targetId: entry.targetId,
      productInput: entry.productInput,
    })
  }

  for (const pending of checkpoint.pendingEnrichmentTargets) {
    if (pending.kind !== 'image') continue
    if (ackedEnrichSet.has(pending.spoolKey)) continue
    if (loadedSpool.enrichments.has(pending.spoolKey)) continue
    if (eligibleMap.has(pending.spoolKey)) continue
    eligibleMap.set(pending.spoolKey, {
      spoolKey: pending.spoolKey,
      targetType: pending.targetType,
      targetId: pending.targetId,
      productInput: pending.productInput,
    })
  }

  const eligibleTargets = [...eligibleMap.values()].sort((a, b) =>
    a.spoolKey < b.spoolKey ? -1 : a.spoolKey > b.spoolKey ? 1 : 0
  )

  if (dryRun) {
    log(
      `[enrich-images] dry-run runId=${runId} revision=${revision.revisionId} ` +
        `eligibleTargets=${eligibleTargets.length} alreadyPopulated=${alreadyPopulated} ` +
        `alreadyAttempted=${alreadyAttempted} maxCalls=${maxCalls} ` +
        `maxSpendUsd=$${maxSpendUsd.toFixed(2)} maxImageGroundingCalls=${maxImageGroundingCalls}`
    )
    return {
      commandKind: 'enrich-images',
      dryRun: true,
      runId,
      revisionId: revision.revisionId,
      eligibleTargets: eligibleTargets.length,
      alreadyPopulated,
      alreadyAttempted,
      imageEnrichedCount: 0,
      candidatesUploadedCount: 0,
      budget: budgetGuard.summary(),
    }
  }

  const apiKey = options.geminiApiKey ?? process.env.GEMINI_API_KEY
  let openFoodFactsClient: OpenFoodFactsClient | null = options.openFoodFacts ?? null
  let groundingProvider: ImageGroundingProvider | null = options.groundingProvider ?? null

  const getOpenFoodFacts = (): OpenFoodFactsClient => {
    if (!openFoodFactsClient) {
      openFoodFactsClient = createOpenFoodFactsClient()
    }
    return openFoodFactsClient
  }

  const getGroundingProvider = (): ImageGroundingProvider | undefined => {
    if (groundingProvider) return groundingProvider
    if (maxImageGroundingCalls === 0) {
      groundingProvider = createGeminiImageGroundingProvider({
        apiKey: apiKey?.trim() || 'unused-zero-cap',
        budgetGuard,
        maxImageGroundingCalls: 0,
      })
      return groundingProvider
    }
    if (apiKey?.trim()) {
      groundingProvider = createGeminiImageGroundingProvider({
        apiKey,
        budgetGuard,
        maxImageGroundingCalls,
      })
      return groundingProvider
    }
    return undefined
  }

  if (eligibleTargets.length > 0) {
    await client.appendRunEvent(runId, {
      eventType: 'enrichment.started',
      payload: {
        revisionId: revision.revisionId,
        pendingTargets: eligibleTargets.length,
        mode: 'enrich-images',
      },
    })
  }

  let imageEnrichedCount = 0
  let candidatesUploadedCount = 0
  let registeredGroundingKey: string | null = null

  for (const target of eligibleTargets) {
    const result = await enrichProductImages(target.productInput, {
      openFoodFacts: getOpenFoodFacts(),
      groundingProvider: getGroundingProvider(),
      downloadOptions: options.downloadOptions,
    })

    const spooledImg: SpooledImageEnrichment = {
      schemaVersion: 1,
      kind: 'image',
      spoolKey: target.spoolKey,
      runId,
      targetType: target.targetType,
      targetId: target.targetId,
      productInput: target.productInput,
      candidates: result.candidates.map((c) => ({
        source: c.source,
        sourceUrl: c.sourceUrl,
        attribution: c.attribution,
        imageKind: c.imageKind,
        brandMatchStatus: c.brandMatchStatus,
        sourceBrand: c.sourceBrand,
        sha256Hex: c.sha256Hex,
        mimeType: c.mimeType,
        sizeBytes: c.sizeBytes,
        width: c.width,
        height: c.height,
        bytesBase64: Buffer.from(c.bytes).toString('base64'),
      })),
      usedGroundingFallback: result.usedGroundingFallback,
      groundingSkippedReason: result.groundingSkippedReason,
      groundingTelemetry: result.groundingTelemetry,
      rejectedCandidates: result.rejectedCandidates.map((r) => ({
        sourceUrl: r.sourceUrl.trim() || '(empty)',
        reason: r.reason.trim() || 'unknown error',
      })),
      recordedAtUtc: now().toISOString(),
    }

    await writeSpooledEnrichment(stateDir, spooledImg)
    loadedSpool.enrichments.set(target.spoolKey, spooledImg)

    if (spooledImg.groundingTelemetry) {
      const thinkingLevel =
        spooledImg.groundingTelemetry.thinkingLevel ?? DEFAULT_GEMINI_GROUNDING_THINKING_LEVEL
      const releaseKey = `${spooledImg.groundingTelemetry.model}:${thinkingLevel}`
      if (!checkpoint.groundingModelReleaseId || registeredGroundingKey !== releaseKey) {
        const reg = await client.registerReleases({
          modelRelease: {
            provider: GOOGLE_AI_STUDIO_PROVIDER,
            model: spooledImg.groundingTelemetry.model,
            thinkingLevel,
            pricingVersion: AI_PRICING_VERSION,
          },
        })
        registeredGroundingKey = releaseKey
        checkpoint = {
          ...checkpoint,
          groundingModelReleaseId: reg.modelRelease!.id,
          updatedAtUtc: now().toISOString(),
        }
        await saveSpoolCheckpoint(stateDir, checkpoint)
      }
    }

    for (let i = 0; i < spooledImg.candidates.length; i++) {
      const cand = spooledImg.candidates[i]!
      const attachTelemetry =
        i === 0 && spooledImg.groundingTelemetry && checkpoint.groundingModelReleaseId
      await client.putProductImageCandidate({
        bytes: new Uint8Array(Buffer.from(cand.bytesBase64, 'base64')),
        mimeType: cand.mimeType,
        sha256Hex: cand.sha256Hex,
        targetType: target.targetType,
        targetId: target.targetId,
        imageSource: cand.source,
        sourceUrl: cand.sourceUrl,
        attribution: cand.attribution,
        imageKind: cand.imageKind,
        brandMatchStatus: cand.brandMatchStatus,
        sourceBrand: cand.sourceBrand,
        runId,
        revisionId: revision.revisionId,
        ...(attachTelemetry
          ? {
              modelReleaseId: checkpoint.groundingModelReleaseId!,
              providerCall: spooledImg.groundingTelemetry!.providerCall,
            }
          : {}),
      })
      candidatesUploadedCount += 1
      await client.appendRunEvent(runId, {
        eventType: 'enrichment.image_staged',
        payload: {
          targetType: target.targetType,
          targetId: target.targetId,
          source: cand.source,
          sha256Hex: cand.sha256Hex,
        },
      })
    }

    imageEnrichedCount += 1
    ackedEnrichSet.add(target.spoolKey)
    checkpoint = {
      ...checkpoint,
      ackedEnrichmentKeys: [...ackedEnrichSet].sort(),
      pendingEnrichmentTargets: checkpoint.pendingEnrichmentTargets.filter(
        (t) => t.spoolKey !== target.spoolKey
      ),
      updatedAtUtc: now().toISOString(),
    }
    await saveSpoolCheckpoint(stateDir, checkpoint)
  }

  if (eligibleTargets.length > 0) {
    await client.appendRunEvent(runId, {
      eventType: 'enrichment.completed',
      payload: {
        revisionId: revision.revisionId,
        categorizedCount: 0,
        imageEnrichedCount,
      },
    })
  }

  const budget = budgetGuard.summary()
  log(
    `[enrich-images] ok runId=${runId} revision=${revision.revisionId} ` +
      `eligible=${eligibleTargets.length} enriched=${imageEnrichedCount} ` +
      `uploaded=${candidatesUploadedCount} spend=$${budget.spendUsd.toFixed(6)}`
  )

  return {
    commandKind: 'enrich-images',
    dryRun: false,
    runId,
    revisionId: revision.revisionId,
    eligibleTargets: eligibleTargets.length,
    alreadyPopulated,
    alreadyAttempted,
    imageEnrichedCount,
    candidatesUploadedCount,
    budget,
  }
}

/** CLI entrypoint invoked dynamically from main.ts when command === 'enrich-images'. */
export async function runEnrichImagesCli(
  options: EnrichImagesOptions,
  io: { stdout?: (msg: string) => void; stderr?: (msg: string) => void } = {}
): Promise<number> {
  const stdout = io.stdout ?? ((msg: string) => process.stdout.write(msg))
  const stderr = io.stderr ?? ((msg: string) => process.stderr.write(msg))
  try {
    const result = await runEnrichImages({
      ...options,
      log: (msg) => stdout(`${msg}\n`),
    })
    if (result.dryRun) {
      stdout(
        `[enrich-images] dry-run ok runId=${result.runId} revisionId=${result.revisionId} ` +
          `eligibleTargets=${result.eligibleTargets} alreadyPopulated=${result.alreadyPopulated} ` +
          `alreadyAttempted=${result.alreadyAttempted}\n`
      )
    } else {
      stdout(
        `[enrich-images] ok runId=${result.runId} revisionId=${result.revisionId} ` +
          `enriched=${result.imageEnrichedCount} uploaded=${result.candidatesUploadedCount} ` +
          `spend=$${result.budget.spendUsd.toFixed(6)}\n`
      )
    }
    return 0
  } catch (error) {
    if (error instanceof ConfirmPaidRequiredError) {
      stderr(`${error.message}\n`)
      return error.exitCode
    }
    if (error instanceof SpoolQuarantineError) {
      stderr(`[enrich-images] quarantined corrupt spool: ${error.message}\n`)
      return 1
    }
    stderr(`[enrich-images] failed: ${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  }
}
