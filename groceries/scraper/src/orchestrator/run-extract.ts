// Thin checkpoint-resumable Phase 5 orchestrator for `extract` and `reprocess`:
// - Enforces --confirm-paid (exit 2) before any paid network call unless --dry-run
// - Registers exact prompt/model/pipeline release tuples via /internal/v1/releases/register
// - Persists raw paid AI responses atomically to <state-dir>/v2-spool/<runId>/pages/page-NN.raw.json + .sha256
//   BEFORE schema parsing (preserving rawText on INVALID_JSON / SCHEMA_VALIDATION_FAILED)
// - Runs one-time gemini-decision-2 + D2 image enrichment ONLY for newly proposed / uncached items
// - Validates every spooled artifact on --run-id resume; quarantines corrupt spool files fail-closed
// - Calls POST /internal/v1/campaigns/revisions/:revisionId/tiles-declared once all pages succeed

import { randomUUID } from 'node:crypto'
import * as v from 'valibot'

import {
  uuidSchema,
  type CanonicalizedItemInput,
  type CategoryInputModalityWire,
  type EvidenceMimeType,
  type IngestPageExtractionResponse,
  type InternalCampaignRevisionDetailResponse,
} from '@rumaq/contract-v2'
import {
  CANONICALIZATION_JSON_SCHEMA,
  CANONICALIZATION_PROMPT_INSTRUCTIONS,
  CANONICALIZATION_PROMPT_VERSION,
  CANONICALIZATION_SCHEMA_VERSION,
} from '../ai/canonicalization-schema.js'
import {
  box2dToEvidenceBbox,
  buildSuperindoExtractionPrompt,
  SUPERINDO_EXTRACTION_JSON_SCHEMA,
  SUPERINDO_EXTRACTION_PROMPT_VERSION,
  superindoExtractionSchema,
} from '../ai/extraction-schema.js'
import { printedPageValiditySchema, type PrintedPageValidity } from '../../gold/schema.js'
import {
  DEFAULT_CANONICALIZATION_THINKING_LEVEL,
  DEFAULT_GOOGLE_CANONICALIZATION_MODEL,
  DEFAULT_GOOGLE_DECISION_MODEL,
  DEFAULT_GOOGLE_EXTRACTION_MODEL,
  DEFAULT_SERVICE_TIER,
  GOOGLE_AI_STUDIO_PROVIDER,
  GoogleAiProviderError,
} from '../ai/google-ai-studio.js'
import {
  BudgetExceededError,
  createBudgetGuard,
  type AiUsage,
  type BudgetGuard,
  type BudgetSummary,
  type CanonicalizationInputItem,
  type CanonicalizationProvider,
  type CanonicalizedItemDraft,
  type DecisionChoiceResult,
  type DecisionProvider,
  type ExtractedPagePayload,
  type ExtractedPricedTile,
  type ExtractionProvider,
} from '../ai/ports.js'
import { AI_PRICING_VERSION, type AiServiceTier } from '../ai/pricing.js'
import {
  createCanonicalizationProvider,
  createDecisionProvider,
  createExtractionProvider,
} from '../ai/registry.js'
import { kategoriQuestion, TAXO_VERSION } from '../categorize/taxonomy.js'
import { canonicalJsonString } from '../discovery/manifest.js'
import { replayFreezeBundle } from '../discovery/replay.js'
import {
  createV2InternalClient,
  DEFAULT_V2_INGEST_URL,
  InternalApiError,
  type V2InternalClient,
} from '../discovery/v2-client.js'
import {
  createDecodedPageCache,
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
  loadAndVerifyRunSpool,
  padPageNo,
  quarantineCorruptSpoolFile,
  saveSpoolCheckpoint,
  sha256BufferHex,
  sha256TextHex,
  SpoolQuarantineError,
  writeSpooledEnrichment,
  writeSpooledPageRaw,
  type EnrichmentTargetProductInput,
  type PendingCanonicalizationItem,
  type PendingEnrichmentTarget,
  type SpoolCheckpoint,
  type SpooledCanonicalizationEnrichment,
  type SpooledCategoryEnrichment,
  type SpooledCategoryRetryResult,
  type SpooledImageEnrichment,
  type SpooledPageRaw,
} from './spool.js'

export const DEFAULT_ORCHESTRATOR_MAX_CALLS = 500
export const DEFAULT_ORCHESTRATOR_MAX_SPEND_USD = 25.0
export const ESTIMATED_WORST_CASE_USD_PER_PAGE = 0.2
export const EXTRACT_PAGE_FLEX_HEADROOM_USD = 0.15
export const DEFAULT_CANONICALIZER_BATCH_SIZE = 25
export const DEFAULT_MULTIMODAL_CONFIDENCE_THRESHOLD = 0.8
export const DEFAULT_AUTO_PUBLISH_MAX_TASKS = 100
export const DEFAULT_AUTO_PUBLISH_MAX_ITERATIONS = 40

export type ExtractCommandKind = 'extract' | 'reprocess'
export type PaidCommandKind = ExtractCommandKind | 'enrich-images' | 'scheduled-run'

export interface ExtractOrReprocessOptions {
  commandKind: ExtractCommandKind
  revisionId: string
  runId?: string
  storeCode?: string
  stateDir?: string
  freezeDir?: string
  dryRun?: boolean
  confirmPaid?: boolean
  maxCalls?: number
  maxSpendUsd?: number
  budgetGuard?: BudgetGuard
  onRunReady?: (runId: string) => Promise<void> | void
  maxImageGroundingCalls?: number
  skipImageEnrichment?: boolean
  enableCanonicalization?: boolean
  canonicalizerBatchSize?: number
  enableMultimodalDecisionRetry?: boolean
  multimodalConfidenceThreshold?: number
  serviceTier?: AiServiceTier
  autoPublish?: boolean
  autoPublishAttemptId?: string
  idempotencyKey?: string
  ingestUrl?: string
  ingestToken?: string
  geminiApiKey?: string
  pipelineReleaseRef?: string
  gitSha?: string
  internalClient?: V2InternalClient
  extractionProvider?: ExtractionProvider
  canonicalizationProvider?: CanonicalizationProvider
  decisionProvider?: DecisionProvider
  openFoodFacts?: OpenFoodFactsClient
  groundingProvider?: ImageGroundingProvider
  downloadOptions?: SsrfDownloadOptions
  now?: () => Date
  log?: (message: string) => void
}

export interface AutoPublishSummary {
  attempted: boolean
  skippedReason: 'disabled' | 'failed_pages' | 'conflict' | 'stalled' | null
  iterations: number
  publishedCount: number
  autoSplitCount: number
  validityBackfilledCount: number
  heldCount: number
  remainingCount: number
  batchId: string | null
  revisionCompleted: boolean
}

export interface ExtractOrReprocessResult {
  commandKind: ExtractCommandKind
  dryRun: boolean
  runId: string | null
  revisionId: string
  totalPages: number
  remainingPages: number
  pagesExtractedThisRun: number
  pagesReusedFromSpool: number
  canonicalizedCount: number
  categorizedCount: number
  multimodalRetriedCount: number
  imageEnrichedCount: number
  tilesDeclared: number | null
  estimatedWorstCaseUsd: number
  budget: BudgetSummary
  autoPublish: AutoPublishSummary | null
}

export class ConfirmPaidRequiredError extends Error {
  readonly exitCode = 2

  constructor(commandKind: PaidCommandKind) {
    super(
      `[${commandKind}] refused: --confirm-paid is required before executing paid AI calls (pass --dry-run to preview without spend)`
    )
    this.name = 'ConfirmPaidRequiredError'
  }
}

export class ExtractionPageFailedError extends Error {
  readonly pageNo: number
  readonly parseStatus: string

  constructor(pageNo: number, parseStatus: string, message: string) {
    super(message)
    this.name = 'ExtractionPageFailedError'
    this.pageNo = pageNo
    this.parseStatus = parseStatus
  }
}

function resolvePipelineReleaseRef(override?: string): string {
  if (override?.trim()) return override.trim()
  const commit = process.env.RUMAQ_BUILD_COMMIT?.trim()
  return `rumaq-pipeline@${commit || 'dev'}`
}

function resolveGitSha(override?: string): string {
  if (override?.trim()) return override.trim()
  return process.env.RUMAQ_BUILD_COMMIT?.trim() || 'dev'
}

interface CoverValidityContext {
  promptCover: { rawText: string; validFrom: string; validUntilInclusive: string } | null
  wireCover: { rawText: string; validFrom: string; validUntilInclusive: string } | null
  hubSlug?: string
}

function subtractOneUtcDay(isoDate: string): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate)
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const dt = new Date(Date.UTC(year, month - 1, day))
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) {
    return null
  }
  dt.setUTCDate(dt.getUTCDate() - 1)
  return dt.toISOString().slice(0, 10)
}

export function extractRevisionContext(
  revision: InternalCampaignRevisionDetailResponse
): CoverValidityContext {
  const manifest = revision.manifest ?? {}
  const hubSlug =
    typeof manifest.hubSlug === 'string' && manifest.hubSlug.trim()
      ? manifest.hubSlug.trim()
      : undefined

  const rawValidity = manifest.validity as
    | {
        status?: unknown
        rawText?: unknown
        validFrom?: unknown
        validUntilInclusive?: unknown
      }
    | undefined

  if (
    rawValidity &&
    rawValidity.status === 'parsed' &&
    typeof rawValidity.validFrom === 'string' &&
    typeof rawValidity.validUntilInclusive === 'string'
  ) {
    const rawText =
      typeof rawValidity.rawText === 'string' && rawValidity.rawText.trim()
        ? rawValidity.rawText
        : `${rawValidity.validFrom}..${rawValidity.validUntilInclusive}`
    const cover = {
      rawText,
      validFrom: rawValidity.validFrom,
      validUntilInclusive: rawValidity.validUntilInclusive,
    }
    return { promptCover: cover, wireCover: cover, hubSlug }
  }

  // Postgres app.campaign_revisions.valid_during is a half-open [lower, upper) daterange,
  // so upper is exclusive (validUntilInclusive + 1 day).
  if (revision.validDuring) {
    const inclusiveEnd = subtractOneUtcDay(revision.validDuring.upper)
    if (inclusiveEnd !== null && revision.validDuring.lower <= inclusiveEnd) {
      const cover = {
        rawText: `${revision.validDuring.lower}..${inclusiveEnd}`,
        validFrom: revision.validDuring.lower,
        validUntilInclusive: inclusiveEnd,
      }
      return { promptCover: cover, wireCover: cover, hubSlug }
    }
  }

  return { promptCover: null, wireCover: null, hubSlug }
}

export function buildWireParsedPayload(payload: ExtractedPagePayload): Record<string, unknown> {
  return {
    ...payload,
    regions: {
      ...payload.regions,
      pricedTiles: payload.regions.pricedTiles.map((tile) => ({
        ...tile,
        promoConditions: { ...tile.promoConditions },
        evidenceBbox: box2dToEvidenceBbox(tile.box_2d),
      })),
    },
  }
}

function emptyUsage(): AiUsage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    cachedInputTokens: 0,
    totalTokens: 0,
    estimatedCostUsd: 0,
  }
}

function addUsage(a: AiUsage, b: AiUsage): AiUsage {
  const estimatedCostUsd =
    a.estimatedCostUsd === null && b.estimatedCostUsd === null
      ? null
      : (a.estimatedCostUsd ?? 0) + (b.estimatedCostUsd ?? 0)
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    thinkingTokens: a.thinkingTokens + b.thinkingTokens,
    cachedInputTokens: a.cachedInputTokens + b.cachedInputTokens,
    totalTokens: a.totalTokens + b.totalTokens,
    estimatedCostUsd,
  }
}

const RETRYABLE_CANON_ERROR_CODES = new Set([
  'INVALID_JSON',
  'SCHEMA_VALIDATION_FAILED',
  'EMPTY_OUTPUT',
])

function nextCanonChunkSize(currentLength: number): number | null {
  if (currentLength <= 1) return null
  if (currentLength > 5) return 5
  return 1
}

function validateBoundedValidity(
  candidate: PrintedPageValidity | null | undefined
): PrintedPageValidity | null {
  if (!candidate) return null
  const parsed = v.safeParse(printedPageValiditySchema, candidate)
  if (!parsed.success) return null
  return {
    rawText: parsed.output.rawText,
    validFrom: parsed.output.validFrom,
    validUntilInclusive: parsed.output.validUntilInclusive,
  }
}

function inferCoverValidityFromSpooledPages(
  spooledPages: ReadonlyMap<number, SpooledPageRaw>
): PrintedPageValidity | null {
  const candidates: Array<{
    pageNo: number
    priority: number
    validity: PrintedPageValidity
  }> = []
  for (const [pageNo, entry] of spooledPages.entries()) {
    if (entry.parseStatus !== 'parsed') continue
    const parsed = parseRawTextPayload(entry.rawText)
    if (!parsed.ok) continue
    const validity = validateBoundedValidity(parsed.payload.printedPageValidity)
    if (!validity) continue
    const priority = pageNo === 1 ? 0 : parsed.payload.pageType === 'cover' ? 1 : 2
    candidates.push({ pageNo, priority, validity })
  }
  candidates.sort((a, b) => a.priority - b.priority || a.pageNo - b.pageNo)
  return candidates[0]?.validity ?? null
}

async function canonicalizeBatchWithChunkRetry(options: {
  batch: readonly PendingCanonicalizationItem[]
  canonProvider: CanonicalizationProvider
  budgetGuard: BudgetGuard
  commandKind: ExtractCommandKind
  spoolKey: string
  log: (message: string) => void
}): Promise<{
  status: 'succeeded' | 'failed'
  errorMessage: string | null
  rawText: string
  interactionId: string | null
  usage: AiUsage
  wireItems: CanonicalizedItemInput[]
  budgetExceededError: BudgetExceededError | null
}> {
  const { batch, canonProvider, budgetGuard, commandKind, spoolKey, log } = options
  let totalUsage: AiUsage = emptyUsage()
  let lastRawText = ''
  let lastInteractionId: string | null = null
  const salvagedItems: CanonicalizedItemInput[] = []
  const errors: string[] = []
  let callsAttempted = 0
  let budgetExceededError: BudgetExceededError | null = null

  const runChunk = async (chunk: readonly PendingCanonicalizationItem[]): Promise<void> => {
    if (budgetExceededError !== null) return
    try {
      budgetGuard.assertCanSpend()
    } catch (error) {
      if (error instanceof BudgetExceededError && callsAttempted > 0) {
        budgetExceededError = error
        errors.push(error.message)
        log(
          `[${commandKind}] warn canonicalization batch=${spoolKey} halted mid-retry (${error.reason}); spooling ${salvagedItems.length} salvaged item(s) and cumulative usage before aborting`
        )
        return
      }
      throw error
    }
    callsAttempted += 1
    try {
      const canonRes = await canonProvider.canonicalizeBatch({
        items: chunk.map(toCanonicalizationInputItem),
        promptVersion: CANONICALIZATION_PROMPT_VERSION,
        thinkingLevel: DEFAULT_CANONICALIZATION_THINKING_LEVEL,
      })
      budgetGuard.record(canonRes.usage)
      totalUsage = addUsage(totalUsage, canonRes.usage)
      lastRawText = canonRes.rawText
      lastInteractionId = canonRes.interactionId ?? lastInteractionId
      salvagedItems.push(...canonRes.items.map(toWireCanonicalizedItem))
    } catch (error) {
      if (error instanceof GoogleAiProviderError && RETRYABLE_CANON_ERROR_CODES.has(error.code)) {
        if (error.usage) {
          budgetGuard.record(error.usage)
          totalUsage = addUsage(totalUsage, error.usage)
        }
        lastRawText = error.rawText ?? lastRawText
        lastInteractionId = error.interactionId ?? lastInteractionId

        const nextSize = nextCanonChunkSize(chunk.length)
        if (nextSize !== null) {
          log(
            `[${commandKind}] warn canonicalization batch=${spoolKey} size=${chunk.length} failed (${error.code}); splitting into chunks of ${nextSize}`
          )
          for (let i = 0; i < chunk.length; i += nextSize) {
            await runChunk(chunk.slice(i, i + nextSize))
            if (budgetExceededError !== null) return
          }
          return
        }

        const itemId = chunk[0]!.extractionItemId
        errors.push(`item ${itemId}: ${error.message}`)
        log(
          `[${commandKind}] warn canonicalization batch=${spoolKey} item=${itemId} failed (${error.code}); falling back to raw OCR text`
        )
        return
      }
      if (error instanceof BudgetExceededError && callsAttempted > 1) {
        budgetExceededError = error
        errors.push(error.message)
        return
      }
      throw error
    }
  }

  await runChunk(batch)

  return {
    status: salvagedItems.length > 0 ? 'succeeded' : 'failed',
    errorMessage: errors.length > 0 ? errors.join('; ') : null,
    rawText: lastRawText,
    interactionId: lastInteractionId,
    usage: totalUsage,
    wireItems: salvagedItems,
    budgetExceededError,
  }
}

function toProductInput(
  tile: ExtractedPricedTile | undefined,
  fallbackLabel: string
): EnrichmentTargetProductInput {
  if (!tile) {
    return {
      name: fallbackLabel,
      brand: null,
      sizeLabel: null,
      packLabel: null,
      variant: null,
      form: null,
    }
  }
  return {
    name: tile.name,
    brand: tile.brand,
    sizeLabel: tile.size?.raw ?? null,
    packLabel: tile.pack,
    variant: tile.variant,
    form: tile.form,
  }
}

function formatDecisionInput(product: EnrichmentTargetProductInput): string {
  const parts: string[] = []
  const lowerName = product.name.toLowerCase()
  if (product.brand && !lowerName.includes(product.brand.toLowerCase())) {
    parts.push(product.brand)
  }
  parts.push(product.name)
  if (product.variant && !lowerName.includes(product.variant.toLowerCase())) {
    parts.push(product.variant)
  }
  if (product.sizeLabel && !lowerName.includes(product.sizeLabel.toLowerCase())) {
    parts.push(product.sizeLabel)
  }
  if (product.packLabel && !lowerName.includes(product.packLabel.toLowerCase())) {
    parts.push(product.packLabel)
  }
  if (product.form && !lowerName.includes(product.form.toLowerCase())) {
    parts.push(product.form)
  }
  return parts.join(' ').trim()
}

function parseRawTextPayload(
  rawText: string
):
  | { ok: true; payload: ExtractedPagePayload }
  | { ok: false; parseStatus: 'invalid_json' | 'schema_failed'; parseError: string } {
  let decoded: unknown
  try {
    decoded = JSON.parse(rawText)
  } catch (error) {
    return {
      ok: false,
      parseStatus: 'invalid_json',
      parseError: `Invalid JSON in raw response: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
  const validated = v.safeParse(superindoExtractionSchema, decoded)
  if (!validated.success) {
    const issueSummary = validated.issues
      .map((issue) => {
        const p =
          issue.path && issue.path.length > 0
            ? issue.path.map((seg) => String(seg.key)).join('.')
            : '<root>'
        return `${p}: ${issue.message}`
      })
      .join('; ')
    return {
      ok: false,
      parseStatus: 'schema_failed',
      parseError: `Extraction payload failed schema validation: ${issueSummary}`,
    }
  }
  return { ok: true, payload: validated.output }
}

function collectEnrichmentTargets(
  pageNo: number,
  ingestRes: IngestPageExtractionResponse,
  payload: ExtractedPagePayload
): PendingEnrichmentTarget[] {
  const targets: PendingEnrichmentTarget[] = []
  const itemByExtractionId = new Map(ingestRes.items.map((item) => [item.extractionItemId, item]))
  const itemByProductId = new Map<string, (typeof ingestRes.items)[number]>()
  for (const item of ingestRes.items) {
    if (item.matchedProductId && !itemByProductId.has(item.matchedProductId)) {
      itemByProductId.set(item.matchedProductId, item)
    }
  }

  const tileForItem = (item: (typeof ingestRes.items)[number] | undefined) =>
    item ? payload.regions.pricedTiles[item.tileNo - 1] : undefined

  for (const productId of ingestRes.uncategorizedProductIds) {
    const item = itemByProductId.get(productId)
    const tile = tileForItem(item)
    targets.push({
      key: `cat:product:${productId}`,
      spoolKey: `cat-product-${productId}`,
      kind: 'category',
      targetType: 'product',
      targetId: productId,
      productInput: toProductInput(tile, `product:${productId}`),
      pageNo,
      box2d: tile?.box_2d ?? null,
      extractionItemId: item?.extractionItemId ?? null,
    })
  }

  for (const extractionItemId of ingestRes.proposalItemIdsNeedingCategorization) {
    const item = itemByExtractionId.get(extractionItemId)
    const tile = tileForItem(item)
    targets.push({
      key: `cat:extraction_item:${extractionItemId}`,
      spoolKey: `cat-item-${extractionItemId}`,
      kind: 'category',
      targetType: 'extraction_item',
      targetId: extractionItemId,
      productInput: toProductInput(tile, `item:${extractionItemId}`),
      pageNo,
      box2d: tile?.box_2d ?? null,
      extractionItemId,
    })
  }

  for (const productId of ingestRes.productIdsNeedingImageEnrichment) {
    const item = itemByProductId.get(productId)
    const tile = tileForItem(item)
    targets.push({
      key: `img:product:${productId}`,
      spoolKey: `img-product-${productId}`,
      kind: 'image',
      targetType: 'product',
      targetId: productId,
      productInput: toProductInput(tile, `product:${productId}`),
      pageNo,
      box2d: tile?.box_2d ?? null,
      extractionItemId: item?.extractionItemId ?? null,
    })
  }

  for (const extractionItemId of ingestRes.proposalItemIdsNeedingImageEnrichment) {
    const item = itemByExtractionId.get(extractionItemId)
    const tile = tileForItem(item)
    targets.push({
      key: `img:extraction_item:${extractionItemId}`,
      spoolKey: `img-item-${extractionItemId}`,
      kind: 'image',
      targetType: 'extraction_item',
      targetId: extractionItemId,
      productInput: toProductInput(tile, `item:${extractionItemId}`),
      pageNo,
      box2d: tile?.box_2d ?? null,
      extractionItemId,
    })
  }

  return targets
}

function collectPendingCanonicalizationItems(
  pageNo: number,
  ingestRes: IngestPageExtractionResponse,
  payload: ExtractedPagePayload
): PendingCanonicalizationItem[] {
  const itemByExtractionId = new Map(ingestRes.items.map((item) => [item.extractionItemId, item]))
  const collected: PendingCanonicalizationItem[] = []
  for (const extractionItemId of ingestRes.itemIdsNeedingCanonicalization) {
    const item = itemByExtractionId.get(extractionItemId)
    if (!item) continue
    const tile = payload.regions.pricedTiles[item.tileNo - 1]
    if (!tile) continue
    const shelfPriceIdr = tile.priceRoles.find((role) => role.basis === 'shelf')?.amountIdr ?? null
    const memberPriceIdr =
      tile.memberPrice?.amountIdr ??
      tile.priceRoles.find((role) => role.basis === 'member')?.amountIdr ??
      null
    collected.push({
      extractionItemId,
      pageNo,
      tileNo: item.tileNo,
      rawName: tile.name,
      rawBrand: tile.brand,
      sizeRaw: tile.size?.raw ?? null,
      sizeValue: tile.size?.value ?? null,
      sizeUnit: tile.size?.unit ?? null,
      pack: tile.pack,
      form: tile.form,
      variant: tile.variant,
      shelfPriceIdr,
      memberPriceIdr,
      promoLabels: [...tile.promoConditions.promoLabels],
      notes: tile.notes,
    })
  }
  return collected
}

function mergePendingCanonicalizationItems(
  existing: readonly PendingCanonicalizationItem[],
  incoming: readonly PendingCanonicalizationItem[]
): PendingCanonicalizationItem[] {
  const merged = [...existing]
  const seen = new Set(existing.map((item) => item.extractionItemId))
  for (const item of incoming) {
    if (seen.has(item.extractionItemId)) continue
    seen.add(item.extractionItemId)
    merged.push(item)
  }
  return merged
}

function toCanonicalizationInputItem(item: PendingCanonicalizationItem): CanonicalizationInputItem {
  return {
    extractionItemId: item.extractionItemId,
    tileNo: item.tileNo,
    rawName: item.rawName,
    rawBrand: item.rawBrand,
    sizeRaw: item.sizeRaw,
    sizeValue: item.sizeValue,
    sizeUnit: item.sizeUnit,
    pack: item.pack,
    form: item.form,
    variant: item.variant,
    shelfPriceIdr: item.shelfPriceIdr,
    memberPriceIdr: item.memberPriceIdr,
    promoLabels: [...item.promoLabels],
    notes: item.notes,
  }
}

function toWireCanonicalizedItem(draft: CanonicalizedItemDraft): CanonicalizedItemInput {
  return {
    extractionItemId: draft.extractionItemId,
    brand: draft.brand,
    name: draft.name,
    variant: draft.variant,
    sizeValue: draft.sizeValue,
    sizeUnit: draft.sizeUnit,
    packCount: draft.packCount,
    sizeLabel: draft.sizeLabel,
    packLabel: draft.packLabel,
    form: draft.form,
    isMultiSizeBundle: draft.isMultiSizeBundle,
    suggestedSplitSkus: draft.suggestedSplitSkus.map((sku) => ({
      brand: sku.brand,
      name: sku.name,
      variant: sku.variant,
      sizeValue: sku.sizeValue,
      sizeUnit: sku.sizeUnit,
      packCount: sku.packCount,
      packLabel: sku.packLabel,
      form: sku.form,
      shelfPriceIdr: sku.shelfPriceIdr,
      memberPriceIdr: sku.memberPriceIdr,
    })),
    notes: draft.notes,
  }
}

function mergePendingTargets(
  existing: readonly PendingEnrichmentTarget[],
  ackedKeys: ReadonlySet<string>,
  incoming: readonly PendingEnrichmentTarget[],
  skipImageEnrichment: boolean
): PendingEnrichmentTarget[] {
  const merged = [...existing]
  const seen = new Set(existing.map((t) => t.key))
  for (const target of incoming) {
    if (skipImageEnrichment && target.kind === 'image') continue
    if (ackedKeys.has(target.spoolKey)) continue
    if (seen.has(target.key)) continue
    seen.add(target.key)
    merged.push(target)
  }
  return merged
}

async function loadFrozenPagesFromFreezeDir(
  freezeDir: string,
  revision: InternalCampaignRevisionDetailResponse
): Promise<Map<number, { bytes: Uint8Array; sha256Hex: string; mimeType: string }>> {
  const replayed = await replayFreezeBundle({ replayDir: freezeDir })
  const allFreezePages = [...replayed.katalog.pages, ...replayed.koran.pages]
  const bySha = new Map(allFreezePages.map((p) => [p.payload.sha256Hex, p]))

  const mapped = new Map<number, { bytes: Uint8Array; sha256Hex: string; mimeType: string }>()
  for (const page of revision.pages) {
    const found = bySha.get(page.sha256Hex)
    if (!found) {
      throw new Error(
        `Freeze bundle ${freezeDir} is missing page ${page.pageNo} (sha256=${page.sha256Hex})`
      )
    }
    const actualSha = sha256BufferHex(found.bytes)
    if (actualSha !== page.sha256Hex) {
      throw new Error(
        `Freeze bundle SHA-256 mismatch for page ${page.pageNo}: expected ${page.sha256Hex}, computed ${actualSha}`
      )
    }
    mapped.set(page.pageNo, {
      bytes: found.bytes,
      sha256Hex: actualSha,
      mimeType: found.payload.mimeType,
    })
  }
  return mapped
}

/**
 * Executes `extract` or `reprocess` for a captured campaign revision.
 * Supports `--dry-run`, `--confirm-paid`, checkpoint `--run-id` resume,
 * atomic raw response spooling, and fail-closed quarantine.
 */
export async function runExtractOrReprocess(
  options: ExtractOrReprocessOptions
): Promise<ExtractOrReprocessResult> {
  const { commandKind } = options
  const dryRun = options.dryRun ?? false
  const confirmPaid = options.confirmPaid ?? false
  const skipImageEnrichment = options.skipImageEnrichment ?? false
  const enableCanonicalization = options.enableCanonicalization ?? true
  const canonicalizerBatchSize = options.canonicalizerBatchSize ?? DEFAULT_CANONICALIZER_BATCH_SIZE
  if (
    !Number.isInteger(canonicalizerBatchSize) ||
    canonicalizerBatchSize < 1 ||
    canonicalizerBatchSize > 50
  ) {
    throw new RangeError(
      `canonicalizerBatchSize must be an integer in 1..50, got ${canonicalizerBatchSize}`
    )
  }
  const enableMultimodalDecisionRetry = options.enableMultimodalDecisionRetry ?? false
  const multimodalConfidenceThreshold =
    options.multimodalConfidenceThreshold ?? DEFAULT_MULTIMODAL_CONFIDENCE_THRESHOLD
  const serviceTier: AiServiceTier = options.serviceTier ?? DEFAULT_SERVICE_TIER
  const autoPublish = options.autoPublish ?? true
  const maxCalls = options.maxCalls ?? DEFAULT_ORCHESTRATOR_MAX_CALLS
  const maxSpendUsd = options.maxSpendUsd ?? DEFAULT_ORCHESTRATOR_MAX_SPEND_USD
  const maxImageGroundingCalls = options.maxImageGroundingCalls ?? DEFAULT_MAX_IMAGE_GROUNDING_CALLS
  const stateDir = options.stateDir ?? 'state'
  const storeCode = options.storeCode ?? 'superindo-jabodetabek-palembang'
  const now = options.now ?? (() => new Date())
  const log = options.log ?? (() => {})

  // Fail-closed guard BEFORE any paid or network call when not in --dry-run.
  if (!dryRun && !confirmPaid) {
    throw new ConfirmPaidRequiredError(commandKind)
  }

  const budgetGuard: BudgetGuard =
    options.budgetGuard ??
    createBudgetGuard({
      maxCalls,
      maxSpendUsd,
    })

  const client =
    options.internalClient ??
    createV2InternalClient({
      baseUrl: options.ingestUrl ?? process.env.RUMAQ_V2_INGEST_URL ?? DEFAULT_V2_INGEST_URL,
      token: options.ingestToken ?? process.env.RUMAQ_V2_INGEST_TOKEN ?? '',
    })

  const revision = await client.getCampaignRevision(options.revisionId)
  if (revision.pages.length === 0) {
    throw new Error(`Revision ${options.revisionId} has 0 captured pages`)
  }
  if (
    revision.coverageState === 'coverage_failed' ||
    revision.coverageState === 'review_required'
  ) {
    throw new Error(
      `Revision ${options.revisionId} is blocked (${revision.coverageState}); cannot ${commandKind}`
    )
  }

  const sortedPages = [...revision.pages].sort((a, b) => a.pageNo - b.pageNo)

  let freezePagesByNo: Map<
    number,
    { bytes: Uint8Array; sha256Hex: string; mimeType: string }
  > | null = null
  if (commandKind === 'reprocess' && options.freezeDir) {
    freezePagesByNo = await loadFrozenPagesFromFreezeDir(options.freezeDir, revision)
  }

  // Dry-run path: verify revision + optional spool/freeze bundle, print worst-case cost, exit 0 ($0 spent).
  if (dryRun) {
    let alreadyAcked = new Set<number>()
    if (options.runId) {
      const loaded = await loadAndVerifyRunSpool({
        stateDir,
        runId: options.runId,
        revisionId: revision.revisionId,
        commandKind,
        client,
        now,
      })
      if (loaded.checkpoint) {
        alreadyAcked = new Set(loaded.checkpoint.ackedPageNos)
      }
    } else if (commandKind === 'extract') {
      alreadyAcked = new Set(revision.extractedPageNos)
    }

    const remainingPages = sortedPages.filter((p) => !alreadyAcked.has(p.pageNo)).length
    const estimatedWorstCaseUsd =
      Math.round(remainingPages * ESTIMATED_WORST_CASE_USD_PER_PAGE * 100) / 100
    log(
      `[${commandKind}] dry-run revision=${revision.revisionId} ref=${revision.sourceCampaignRef} ` +
        `totalPages=${sortedPages.length} remainingPages=${remainingPages} ` +
        `estimatedWorstCaseUsd=$${estimatedWorstCaseUsd.toFixed(2)} ` +
        `maxCalls=${maxCalls} maxSpendUsd=$${maxSpendUsd.toFixed(2)} ` +
        `serviceTier=${serviceTier} ` +
        `skipImageEnrichment=${skipImageEnrichment} maxImageGroundingCalls=${maxImageGroundingCalls}`
    )
    return {
      commandKind,
      dryRun: true,
      runId: options.runId ?? null,
      revisionId: revision.revisionId,
      totalPages: sortedPages.length,
      remainingPages,
      pagesExtractedThisRun: 0,
      pagesReusedFromSpool: 0,
      canonicalizedCount: 0,
      categorizedCount: 0,
      multimodalRetriedCount: 0,
      imageEnrichedCount: 0,
      tilesDeclared: revision.discoveredTiles,
      estimatedWorstCaseUsd,
      budget: budgetGuard.summary(),
      autoPublish: null,
    }
  }

  // Register exact release tuples before creating/resuming run work.
  const pipelineReleaseRef = resolvePipelineReleaseRef(options.pipelineReleaseRef)
  const gitSha = resolveGitSha(options.gitSha)
  const baselinePrompt = buildSuperindoExtractionPrompt()
  const promptSha256Hex = sha256TextHex(baselinePrompt)
  const schemaSha256Hex = sha256TextHex(canonicalJsonString(SUPERINDO_EXTRACTION_JSON_SCHEMA))
  const extractionModel = options.extractionProvider?.model ?? DEFAULT_GOOGLE_EXTRACTION_MODEL

  const registeredReleases = await client.registerReleases({
    promptVersion: {
      promptKey: 'superindo_extract',
      version: SUPERINDO_EXTRACTION_PROMPT_VERSION,
      sha256Hex: promptSha256Hex,
      schemaVersion: 'superindo-extraction-v1',
      schemaSha256Hex,
    },
    modelRelease: {
      provider: GOOGLE_AI_STUDIO_PROVIDER,
      model: extractionModel,
      thinkingLevel: 'high',
      pricingVersion: AI_PRICING_VERSION,
    },
    pipelineRelease: {
      releaseRef: pipelineReleaseRef,
      gitSha,
    },
  })

  const promptVersionId = registeredReleases.promptVersion!.id
  const extractionModelReleaseId = registeredReleases.modelRelease!.id
  const pipelineReleaseId = registeredReleases.pipelineRelease!.id

  // Obtain or resume runId.
  let runId: string
  if (options.runId) {
    runId = v.parse(uuidSchema, options.runId)
  } else {
    const runSeed =
      options.idempotencyKey ?? `${commandKind}:${revision.revisionId}:${randomUUID()}`
    const ingested = await client.ingestRun(runSeed, {
      commandKind,
      pipelineReleaseRef,
      config: {
        storeCode,
        revisionId: revision.revisionId,
        ...(options.freezeDir ? { freezeDir: options.freezeDir } : {}),
        skipImageEnrichment,
        maxImageGroundingCalls,
        serviceTier,
      },
    })
    runId = ingested.runId
  }

  // Validate existing local spool fail-closed before touching anything.
  const loadedSpool = await loadAndVerifyRunSpool({
    stateDir,
    runId,
    revisionId: revision.revisionId,
    commandKind,
    client,
    now,
  })

  let checkpoint: SpoolCheckpoint =
    loadedSpool.checkpoint ??
    ({
      schemaVersion: 1,
      runId,
      revisionId: revision.revisionId,
      commandKind,
      storeCode,
      promptVersionId,
      extractionModelReleaseId,
      pipelineReleaseId,
      canonicalizerPromptVersionId: null,
      canonicalizerModelReleaseId: null,
      decisionModelReleaseId: null,
      groundingModelReleaseId: null,
      ackedPageNos: [],
      failedPageNos: [],
      pageTileCounts: {},
      pendingCanonicalizationItems: [],
      ackedCanonicalizationBatchKeys: [],
      ackedEnrichmentKeys: [],
      pendingEnrichmentTargets: [],
      tilesDeclared: revision.discoveredTiles !== null,
      updatedAtUtc: now().toISOString(),
    } satisfies SpoolCheckpoint)

  if (!loadedSpool.checkpoint) {
    await saveSpoolCheckpoint(stateDir, checkpoint)
  }

  if (options.onRunReady) {
    await options.onRunReady(runId)
  }

  await client.appendRunEvent(runId, {
    eventType: commandKind === 'extract' ? 'extraction.started' : 'reprocess.started',
    payload: {
      revisionId: revision.revisionId,
      totalPages: sortedPages.length,
      resumed: Boolean(options.runId),
      freezeDir: options.freezeDir ?? null,
    },
  })

  const apiKey = options.geminiApiKey ?? process.env.GEMINI_API_KEY
  let extractionProvider: ExtractionProvider | null = options.extractionProvider ?? null
  let canonicalizationProvider: CanonicalizationProvider | null =
    options.canonicalizationProvider ?? null
  let decisionProvider: DecisionProvider | null = options.decisionProvider ?? null
  let openFoodFactsClient: OpenFoodFactsClient | null = options.openFoodFacts ?? null
  let groundingProvider: ImageGroundingProvider | null = options.groundingProvider ?? null

  const getExtractionProvider = (): ExtractionProvider => {
    if (!extractionProvider) {
      extractionProvider = createExtractionProvider({ apiKey, serviceTier })
    }
    return extractionProvider
  }

  const getCanonicalizationProvider = (): CanonicalizationProvider => {
    if (!canonicalizationProvider) {
      canonicalizationProvider = createCanonicalizationProvider({ apiKey, serviceTier })
    }
    return canonicalizationProvider
  }

  const getDecisionProvider = (): DecisionProvider => {
    if (!decisionProvider) {
      decisionProvider = createDecisionProvider({ apiKey })
    }
    return decisionProvider
  }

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

  const revContext = extractRevisionContext(revision)
  if (!revContext.wireCover) {
    const restoredCover =
      validateBoundedValidity(checkpoint.inferredCoverValidity) ??
      inferCoverValidityFromSpooledPages(loadedSpool.pages)
    if (restoredCover) {
      revContext.wireCover = restoredCover
      revContext.promptCover = restoredCover
      if (!checkpoint.inferredCoverValidity) {
        checkpoint = {
          ...checkpoint,
          inferredCoverValidity: restoredCover,
          updatedAtUtc: now().toISOString(),
        }
        await saveSpoolCheckpoint(stateDir, checkpoint)
      }
    }
  }
  const ackedPageSet = new Set(checkpoint.ackedPageNos)
  const serverExtractedSet =
    commandKind === 'extract' ? new Set(revision.extractedPageNos) : new Set<number>()

  let pagesExtractedThisRun = 0
  let pagesReusedFromSpool = 0
  let canonicalizedCount = 0
  let categorizedCount = 0
  let multimodalRetriedCount = 0
  let imageEnrichedCount = 0

  for (const page of sortedPages) {
    // Skip pages already ACKed in this run's checkpoint or (for extract) already extracted on server.
    if (ackedPageSet.has(page.pageNo)) {
      pagesReusedFromSpool += 1
      continue
    }
    if (!options.runId && serverExtractedSet.has(page.pageNo)) {
      pagesReusedFromSpool += 1
      continue
    }

    let spooledPage = loadedSpool.pages.get(page.pageNo)
    if (spooledPage) {
      pagesReusedFromSpool += 1
    } else {
      // Load frozen page bytes (never refetches retailer HTML).
      let pageBytes: Uint8Array
      let fetchedSha256: string
      if (freezePagesByNo) {
        const frozen = freezePagesByNo.get(page.pageNo)
        if (!frozen) {
          throw new Error(`Missing frozen page ${page.pageNo} in freezeDir`)
        }
        pageBytes = frozen.bytes
        fetchedSha256 = frozen.sha256Hex
      } else {
        const fetched = await client.getCampaignRevisionPageBytes(revision.revisionId, page.pageNo)
        pageBytes = fetched.bytes
        fetchedSha256 = fetched.sha256Hex
      }

      if (fetchedSha256 !== page.sha256Hex) {
        await quarantineCorruptSpoolFile({
          stateDir,
          runId,
          corruptFilePath: `${stateDir}/v2-spool/${runId}/pages/page-${padPageNo(page.pageNo)}.bytes`,
          kind: 'declared_hash_mismatch',
          pageRef: `revision:${revision.revisionId}:page:${page.pageNo}`,
          revisionId: revision.revisionId,
          pageNo: page.pageNo,
          declaredSha256Hex: page.sha256Hex,
          computedSha256Hex: fetchedSha256,
          reason: `Frozen page ${page.pageNo} SHA-256 mismatch: expected ${page.sha256Hex}, got ${fetchedSha256}`,
          client,
          now,
        })
      }

      const pageBudgetHeadroomUsd =
        serviceTier === 'flex' ? EXTRACT_PAGE_FLEX_HEADROOM_USD : ESTIMATED_WORST_CASE_USD_PER_PAGE
      budgetGuard.assertCanSpend(pageBudgetHeadroomUsd)
      const provider = getExtractionProvider()
      const prompt = buildSuperindoExtractionPrompt({
        hubSlug: revContext.hubSlug,
        pageNo: page.pageNo,
        sourceCampaignRef: revision.sourceCampaignRef,
        coverValidity: revContext.promptCover,
      })

      const startedAt = Date.now()
      let rawText: string
      let interactionId: string | null = null
      let usage: AiUsage
      let parseStatus: 'parsed' | 'invalid_json' | 'schema_failed' = 'parsed'
      let parseError: string | null = null

      try {
        const extracted = await provider.extractPage({
          imageBytes: pageBytes,
          mimeType: page.mimeType,
          prompt,
          promptVersion: SUPERINDO_EXTRACTION_PROMPT_VERSION,
          thinkingLevel: 'high',
        })
        budgetGuard.record(extracted.usage)
        rawText = extracted.rawText
        interactionId = extracted.interactionId ?? null
        usage = extracted.usage
      } catch (error) {
        if (
          error instanceof GoogleAiProviderError &&
          (error.code === 'INVALID_JSON' ||
            error.code === 'SCHEMA_VALIDATION_FAILED' ||
            error.code === 'EMPTY_OUTPUT')
        ) {
          usage = error.usage ?? emptyUsage()
          if (error.usage) {
            budgetGuard.record(error.usage)
          }
          rawText = error.rawText ?? ''
          interactionId = error.interactionId ?? null
          parseStatus = error.code === 'SCHEMA_VALIDATION_FAILED' ? 'schema_failed' : 'invalid_json'
          parseError = error.message
        } else {
          throw error
        }
      }

      const latencyMs = Math.max(0, Date.now() - startedAt)

      // Persist raw paid response atomically BEFORE schema parsing!
      const rawEntry: SpooledPageRaw = {
        schemaVersion: 1,
        runId,
        revisionId: revision.revisionId,
        pageNo: page.pageNo,
        provider: provider.provider,
        model: provider.model,
        promptVersion: SUPERINDO_EXTRACTION_PROMPT_VERSION,
        thinkingLevel: 'high',
        rawText,
        rawTextSha256Hex: sha256TextHex(rawText),
        interactionId,
        usage,
        latencyMs,
        parseStatus,
        parseError,
        recordedAtUtc: now().toISOString(),
      }
      await writeSpooledPageRaw(stateDir, rawEntry)
      spooledPage = rawEntry
      loadedSpool.pages.set(page.pageNo, rawEntry)
      pagesExtractedThisRun += 1
    }

    // Parse rawText AFTER atomic spool persistence.
    let parsedPayload: ExtractedPagePayload | null = null
    let effectiveParseStatus = spooledPage.parseStatus
    let effectiveParseError = spooledPage.parseError

    if (effectiveParseStatus === 'parsed') {
      const parsedResult = parseRawTextPayload(spooledPage.rawText)
      if (parsedResult.ok) {
        parsedPayload = parsedResult.payload
      } else {
        effectiveParseStatus = parsedResult.parseStatus
        effectiveParseError = parsedResult.parseError
      }
    }

    let promotedInferredCover: PrintedPageValidity | null = null
    if (effectiveParseStatus === 'parsed' && parsedPayload && !revContext.wireCover) {
      const candidateCover = validateBoundedValidity(parsedPayload.printedPageValidity)
      if (candidateCover) {
        revContext.wireCover = candidateCover
        revContext.promptCover = candidateCover
        promotedInferredCover = candidateCover
      }
    }

    const wireRawText =
      Buffer.byteLength(spooledPage.rawText, 'utf8') > 0
        ? spooledPage.rawText
        : '(empty model output)'
    const wireRawSha = sha256TextHex(wireRawText)

    const ingestRes = await client.ingestPageExtraction(
      revision.revisionId,
      page.pageNo,
      `${runId}:${commandKind}:page:${page.pageNo}`,
      {
        runId,
        promptVersionId,
        modelReleaseId: extractionModelReleaseId,
        pipelineReleaseId,
        rawText: wireRawText,
        sha256Hex: wireRawSha,
        mimeType: effectiveParseStatus === 'invalid_json' ? 'text/plain' : 'application/json',
        parseStatus: effectiveParseStatus,
        parseError: effectiveParseError,
        parsedPayload: parsedPayload ? buildWireParsedPayload(parsedPayload) : null,
        providerCall: {
          externalInteractionId: spooledPage.interactionId,
          status: effectiveParseStatus === 'parsed' ? 'succeeded' : 'failed',
          inputTokens: spooledPage.usage.inputTokens,
          outputTokens: spooledPage.usage.outputTokens,
          thinkingTokens: spooledPage.usage.thinkingTokens,
          cachedInputTokens: spooledPage.usage.cachedInputTokens,
          latencyMs: spooledPage.latencyMs,
          estimatedCostUsd: spooledPage.usage.estimatedCostUsd,
          pricingVersion: AI_PRICING_VERSION,
        },
        coverValidity: revContext.wireCover,
        taxonomyVersion: TAXO_VERSION,
      }
    )

    if (effectiveParseStatus !== 'parsed' || !parsedPayload) {
      checkpoint = {
        ...checkpoint,
        failedPageNos: [...new Set([...checkpoint.failedPageNos, page.pageNo])].sort(
          (a, b) => a - b
        ),
        updatedAtUtc: now().toISOString(),
      }
      await saveSpoolCheckpoint(stateDir, checkpoint)
      await client.appendRunEvent(runId, {
        eventType: commandKind === 'extract' ? 'extraction.page_failed' : 'reprocess.page_failed',
        payload: {
          revisionId: revision.revisionId,
          pageNo: page.pageNo,
          parseStatus: effectiveParseStatus,
          parseError: effectiveParseError,
          rawExtractionId: ingestRes.rawExtractionId,
        },
      })
      throw new ExtractionPageFailedError(
        page.pageNo,
        effectiveParseStatus,
        `Page ${page.pageNo} extraction failed (${effectiveParseStatus}): ${effectiveParseError ?? 'unknown error'}`
      )
    }

    const newTargets = collectEnrichmentTargets(page.pageNo, ingestRes, parsedPayload)
    const newCanonItems = collectPendingCanonicalizationItems(page.pageNo, ingestRes, parsedPayload)
    const ackedEnrichSet = new Set(checkpoint.ackedEnrichmentKeys)
    ackedPageSet.add(page.pageNo)

    checkpoint = {
      ...checkpoint,
      ackedPageNos: [...ackedPageSet].sort((a, b) => a - b),
      pageTileCounts: {
        ...checkpoint.pageTileCounts,
        [String(page.pageNo)]: parsedPayload.regions.pricedTiles.length,
      },
      pendingCanonicalizationItems: mergePendingCanonicalizationItems(
        checkpoint.pendingCanonicalizationItems ?? [],
        newCanonItems
      ),
      pendingEnrichmentTargets: mergePendingTargets(
        checkpoint.pendingEnrichmentTargets,
        ackedEnrichSet,
        newTargets,
        skipImageEnrichment
      ),
      ...(promotedInferredCover ? { inferredCoverValidity: promotedInferredCover } : {}),
      updatedAtUtc: now().toISOString(),
    }
    await saveSpoolCheckpoint(stateDir, checkpoint)

    await client.appendRunEvent(runId, {
      eventType:
        commandKind === 'extract' ? 'extraction.page_succeeded' : 'reprocess.page_succeeded',
      payload: {
        revisionId: revision.revisionId,
        pageNo: page.pageNo,
        tilesProcessed: ingestRes.tilesProcessed,
        rawExtractionId: ingestRes.rawExtractionId,
      },
    })
  }

  // Batched post-OCR SKU canonicalization across the revision (only for unmatched items
  // returned by `itemIdsNeedingCanonicalization`; approved alias matches skip at $0).
  const pendingCanonItems = [...(checkpoint.pendingCanonicalizationItems ?? [])]
  if (enableCanonicalization && pendingCanonItems.length > 0) {
    if (!checkpoint.canonicalizerPromptVersionId || !checkpoint.canonicalizerModelReleaseId) {
      const canonProvider = getCanonicalizationProvider()
      const canonPromptSha = sha256TextHex(CANONICALIZATION_PROMPT_INSTRUCTIONS)
      const canonSchemaSha = sha256TextHex(canonicalJsonString(CANONICALIZATION_JSON_SCHEMA))
      const reg = await client.registerReleases({
        promptVersion: {
          promptKey: 'canonicalize_sku',
          version: CANONICALIZATION_PROMPT_VERSION,
          sha256Hex: canonPromptSha,
          schemaVersion: CANONICALIZATION_SCHEMA_VERSION,
          schemaSha256Hex: canonSchemaSha,
        },
        modelRelease: {
          provider: GOOGLE_AI_STUDIO_PROVIDER,
          model: canonProvider.model || DEFAULT_GOOGLE_CANONICALIZATION_MODEL,
          thinkingLevel: DEFAULT_CANONICALIZATION_THINKING_LEVEL,
          pricingVersion: AI_PRICING_VERSION,
        },
      })
      checkpoint = {
        ...checkpoint,
        canonicalizerPromptVersionId: reg.promptVersion!.id,
        canonicalizerModelReleaseId: reg.modelRelease!.id,
        updatedAtUtc: now().toISOString(),
      }
      await saveSpoolCheckpoint(stateDir, checkpoint)
    }

    const ackedBatchSet = new Set(checkpoint.ackedCanonicalizationBatchKeys ?? [])
    let batchCounter = ackedBatchSet.size

    for (let offset = 0; offset < pendingCanonItems.length; offset += canonicalizerBatchSize) {
      const batch = pendingCanonItems.slice(offset, offset + canonicalizerBatchSize)
      batchCounter += 1
      const spoolKey = `canon-batch-${padPageNo(batchCounter)}`
      if (ackedBatchSet.has(spoolKey)) continue

      const existing = loadedSpool.enrichments.get(spoolKey)
      let spooledCanon: SpooledCanonicalizationEnrichment
      let midRetryBudgetError: BudgetExceededError | null = null
      if (existing && existing.kind === 'canonicalization') {
        spooledCanon = existing
      } else {
        const canonProvider = getCanonicalizationProvider()
        const startedAt = Date.now()
        const {
          status,
          errorMessage,
          rawText,
          interactionId,
          usage,
          wireItems,
          budgetExceededError,
        } = await canonicalizeBatchWithChunkRetry({
          batch,
          canonProvider,
          budgetGuard,
          commandKind,
          spoolKey,
          log,
        })
        midRetryBudgetError = budgetExceededError

        const latencyMs = Math.max(0, Date.now() - startedAt)
        spooledCanon = {
          schemaVersion: 1,
          kind: 'canonicalization',
          spoolKey,
          runId,
          revisionId: revision.revisionId,
          batchKey: spoolKey,
          provider: canonProvider.provider,
          model: canonProvider.model,
          promptVersion: CANONICALIZATION_PROMPT_VERSION,
          thinkingLevel: DEFAULT_CANONICALIZATION_THINKING_LEVEL,
          status,
          errorMessage,
          rawText,
          interactionId,
          inputItemIds: batch.map((item) => item.extractionItemId),
          items: wireItems,
          usage,
          latencyMs,
          recordedAtUtc: now().toISOString(),
        }
        await writeSpooledEnrichment(stateDir, spooledCanon)
        loadedSpool.enrichments.set(spoolKey, spooledCanon)
      }

      await client.recordCanonicalizations(`${runId}:canon:${spoolKey}`, {
        runId,
        revisionId: revision.revisionId,
        promptVersionId: checkpoint.canonicalizerPromptVersionId!,
        modelReleaseId: checkpoint.canonicalizerModelReleaseId!,
        pipelineReleaseId,
        providerCall: {
          externalInteractionId: spooledCanon.interactionId,
          status: spooledCanon.status,
          inputTokens: spooledCanon.usage.inputTokens,
          outputTokens: spooledCanon.usage.outputTokens,
          thinkingTokens: spooledCanon.usage.thinkingTokens,
          cachedInputTokens: spooledCanon.usage.cachedInputTokens,
          latencyMs: spooledCanon.latencyMs,
          estimatedCostUsd: spooledCanon.usage.estimatedCostUsd,
          pricingVersion: AI_PRICING_VERSION,
        },
        items: spooledCanon.items,
      })

      const batchItemIdSet = new Set(spooledCanon.inputItemIds)
      let updatedTargets = checkpoint.pendingEnrichmentTargets
      if (spooledCanon.status === 'succeeded' && spooledCanon.items.length > 0) {
        const draftByItemId = new Map(
          spooledCanon.items.map((item) => [item.extractionItemId, item])
        )
        updatedTargets = checkpoint.pendingEnrichmentTargets.map((target) => {
          const itemId =
            target.extractionItemId ??
            (target.targetType === 'extraction_item' ? target.targetId : null)
          const draft = itemId ? draftByItemId.get(itemId) : undefined
          if (!draft) return target
          return {
            ...target,
            productInput: {
              name: draft.name,
              brand: draft.brand,
              sizeLabel: draft.sizeLabel,
              packLabel: draft.packLabel,
              variant: draft.variant,
              form: draft.form,
            },
          }
        })
        canonicalizedCount += spooledCanon.items.length
      }

      ackedBatchSet.add(spoolKey)
      checkpoint = {
        ...checkpoint,
        pendingCanonicalizationItems: (checkpoint.pendingCanonicalizationItems ?? []).filter(
          (item) => !batchItemIdSet.has(item.extractionItemId)
        ),
        ackedCanonicalizationBatchKeys: [...ackedBatchSet].sort(),
        pendingEnrichmentTargets: updatedTargets,
        updatedAtUtc: now().toISOString(),
      }
      await saveSpoolCheckpoint(stateDir, checkpoint)

      await client.appendRunEvent(runId, {
        eventType: 'enrichment.canonicalized',
        payload: {
          revisionId: revision.revisionId,
          batchKey: spoolKey,
          status: spooledCanon.status,
          itemCount: spooledCanon.items.length,
        },
      })

      if (midRetryBudgetError) {
        throw midRetryBudgetError
      }
    }
  }

  // Process pending one-time categorization & D2 image enrichment for uncached/new items.
  // Prioritize all `category` targets (grouped by pageNo for single-decode crop caching)
  // before external `image` enrichment so cheap decision calls complete cleanly even if
  // external image providers degrade.
  const pendingTargets = [...checkpoint.pendingEnrichmentTargets].sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'category' ? -1 : 1
    return (a.pageNo ?? Number.MAX_SAFE_INTEGER) - (b.pageNo ?? Number.MAX_SAFE_INTEGER)
  })
  if (pendingTargets.length > 0) {
    await client.appendRunEvent(runId, {
      eventType: 'enrichment.started',
      payload: {
        revisionId: revision.revisionId,
        pendingTargets: pendingTargets.length,
        skipImageEnrichment,
      },
    })
  }

  const pageSummaryByNo = new Map(sortedPages.map((p) => [p.pageNo, p]))
  const decodedPageCache = createDecodedPageCache()
  let lastFetchedPage: {
    pageNo: number
    bytes: Uint8Array
    mimeType: EvidenceMimeType
  } | null = null

  const loadPageBytesForCrop = async (
    pageNo: number
  ): Promise<{ bytes: Uint8Array; mimeType: EvidenceMimeType } | null> => {
    const summary = pageSummaryByNo.get(pageNo)
    if (!summary) return null
    if (lastFetchedPage && lastFetchedPage.pageNo === pageNo) {
      return lastFetchedPage
    }
    if (freezePagesByNo) {
      const frozen = freezePagesByNo.get(pageNo)
      if (!frozen) return null
      lastFetchedPage = { pageNo, bytes: frozen.bytes, mimeType: summary.mimeType }
      return lastFetchedPage
    }
    const fetched = await client.getCampaignRevisionPageBytes(revision.revisionId, pageNo)
    if (fetched.sha256Hex !== summary.sha256Hex) {
      await quarantineCorruptSpoolFile({
        stateDir,
        runId,
        corruptFilePath: `${stateDir}/v2-spool/${runId}/pages/page-${padPageNo(pageNo)}.bytes`,
        kind: 'declared_hash_mismatch',
        pageRef: `revision:${revision.revisionId}:page:${pageNo}`,
        revisionId: revision.revisionId,
        pageNo,
        declaredSha256Hex: summary.sha256Hex,
        computedSha256Hex: fetched.sha256Hex,
        reason: `Frozen page ${pageNo} SHA-256 mismatch during crop retry: expected ${summary.sha256Hex}, got ${fetched.sha256Hex}`,
        client,
        now,
      })
    }
    lastFetchedPage = { pageNo, bytes: fetched.bytes, mimeType: fetched.mimeType }
    return lastFetchedPage
  }

  const ackedEnrichSet = new Set(checkpoint.ackedEnrichmentKeys)
  for (const target of pendingTargets) {
    if (ackedEnrichSet.has(target.spoolKey)) continue
    if (target.kind === 'image' && skipImageEnrichment) continue

    if (target.kind === 'category') {
      const existing = loadedSpool.enrichments.get(target.spoolKey)
      let spooledCat: SpooledCategoryEnrichment
      if (existing && existing.kind === 'category') {
        spooledCat = existing
      } else {
        budgetGuard.assertCanSpend()
        const provider = getDecisionProvider()
        const question = kategoriQuestion().kategori
        const decisionInputText = formatDecisionInput(target.productInput)
        const startedAt = Date.now()
        const textRes = await provider.decideChoice({
          questionId: 'kategori',
          input: decisionInputText,
          instructions: question.instructions,
          criteria: question.criteria,
        })
        const textLatencyMs = Math.max(0, Date.now() - startedAt)
        budgetGuard.record(textRes.usage)

        let winningRes: DecisionChoiceResult = textRes
        let winningModality: CategoryInputModalityWire = 'text_only'
        let retryResult: SpooledCategoryRetryResult | null = null

        if (
          enableMultimodalDecisionRetry &&
          textRes.confidence < multimodalConfidenceThreshold &&
          target.pageNo !== undefined &&
          target.pageNo !== null &&
          target.box2d !== undefined &&
          target.box2d !== null
        ) {
          const pageData = await loadPageBytesForCrop(target.pageNo)
          const pageSummary = pageSummaryByNo.get(target.pageNo)
          if (pageData && pageSummary) {
            const crop = decodedPageCache.cropTile(
              `page:${target.pageNo}:${pageSummary.sha256Hex}`,
              pageData.bytes,
              pageData.mimeType,
              target.box2d
            )
            if (crop) {
              budgetGuard.assertCanSpend()
              const mmStartedAt = Date.now()
              try {
                const mmRes = await provider.decideChoice({
                  questionId: 'kategori',
                  input: decisionInputText,
                  image: {
                    bytes: crop.bytes,
                    mimeType: crop.mimeType,
                    resolution: 'medium',
                  },
                  instructions: question.instructions,
                  criteria: question.criteria,
                })
                const mmLatencyMs = Math.max(0, Date.now() - mmStartedAt)
                budgetGuard.record(mmRes.usage)
                multimodalRetriedCount += 1
                retryResult = {
                  provider: mmRes.provider,
                  model: mmRes.model,
                  questionId: mmRes.questionId,
                  choice: mmRes.choice,
                  confidence: mmRes.confidence,
                  probabilities: { ...mmRes.probabilities },
                  usage: mmRes.usage,
                  latencyMs: mmLatencyMs,
                  recordedAtUtc: now().toISOString(),
                }
                if (mmRes.confidence > textRes.confidence) {
                  winningRes = mmRes
                  winningModality = 'text_and_crop'
                }
              } catch (error) {
                if (error instanceof GoogleAiProviderError) {
                  if (error.usage) {
                    budgetGuard.record(error.usage)
                  }
                  log(
                    `[${commandKind}] warn multimodal decision retry failed for ${target.spoolKey} (${error.code}); keeping text-only result`
                  )
                } else {
                  throw error
                }
              }
            }
          }
        }

        spooledCat = {
          schemaVersion: 1,
          kind: 'category',
          spoolKey: target.spoolKey,
          runId,
          targetType: target.targetType,
          targetId: target.targetId,
          productInput: target.productInput,
          provider: winningRes.provider,
          model: winningRes.model,
          questionId: winningRes.questionId,
          choice: winningRes.choice,
          confidence: winningRes.confidence,
          probabilities: { ...winningRes.probabilities },
          usage: textRes.usage,
          latencyMs: textLatencyMs,
          winningModality,
          retryResult,
          recordedAtUtc: now().toISOString(),
        }
        await writeSpooledEnrichment(stateDir, spooledCat)
        loadedSpool.enrichments.set(target.spoolKey, spooledCat)
      }

      if (!checkpoint.decisionModelReleaseId) {
        const reg = await client.registerReleases({
          modelRelease: {
            provider: GOOGLE_AI_STUDIO_PROVIDER,
            model: spooledCat.model || DEFAULT_GOOGLE_DECISION_MODEL,
            thinkingLevel: '',
            pricingVersion: AI_PRICING_VERSION,
          },
        })
        checkpoint = {
          ...checkpoint,
          decisionModelReleaseId: reg.modelRelease!.id,
          updatedAtUtc: now().toISOString(),
        }
        await saveSpoolCheckpoint(stateDir, checkpoint)
      }

      const winningModality: CategoryInputModalityWire = spooledCat.winningModality ?? 'text_only'
      await client.recordCategorySuggestions(
        `${runId}:cat:${target.targetType}:${target.targetId}`,
        {
          runId,
          revisionId: revision.revisionId,
          modelReleaseId: checkpoint.decisionModelReleaseId!,
          taxonomyVersion: TAXO_VERSION,
          providerCall: {
            status: 'succeeded',
            inputTokens: spooledCat.usage.inputTokens,
            outputTokens: spooledCat.usage.outputTokens,
            thinkingTokens: spooledCat.usage.thinkingTokens,
            cachedInputTokens: spooledCat.usage.cachedInputTokens,
            latencyMs: spooledCat.latencyMs,
            estimatedCostUsd: spooledCat.usage.estimatedCostUsd,
            pricingVersion: AI_PRICING_VERSION,
          },
          ...(spooledCat.retryResult
            ? {
                additionalProviderCalls: [
                  {
                    status: 'succeeded',
                    capability: 'categorize_decision_multimodal',
                    inputTokens: spooledCat.retryResult.usage.inputTokens,
                    outputTokens: spooledCat.retryResult.usage.outputTokens,
                    thinkingTokens: spooledCat.retryResult.usage.thinkingTokens,
                    cachedInputTokens: spooledCat.retryResult.usage.cachedInputTokens,
                    latencyMs: spooledCat.retryResult.latencyMs,
                    estimatedCostUsd: spooledCat.retryResult.usage.estimatedCostUsd,
                    pricingVersion: AI_PRICING_VERSION,
                  },
                ],
              }
            : {}),
          suggestions: [
            {
              productId: target.targetType === 'product' ? target.targetId : null,
              extractionItemId: target.targetType === 'extraction_item' ? target.targetId : null,
              suggestedSlug: spooledCat.choice,
              confidence: spooledCat.confidence,
              probabilities: spooledCat.probabilities,
              inputModality: winningModality,
            },
          ],
        }
      )

      categorizedCount += 1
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
      await client.appendRunEvent(runId, {
        eventType: 'enrichment.categorized',
        payload: {
          targetType: target.targetType,
          targetId: target.targetId,
          suggestedSlug: spooledCat.choice,
          confidence: spooledCat.confidence,
          inputModality: winningModality,
        },
      })
      continue
    }

    // D2 image enrichment
    const existing = loadedSpool.enrichments.get(target.spoolKey)
    let spooledImg: SpooledImageEnrichment
    if (existing && existing.kind === 'image') {
      spooledImg = existing
    } else {
      const result = await enrichProductImages(target.productInput, {
        openFoodFacts: getOpenFoodFacts(),
        groundingProvider: getGroundingProvider(),
        downloadOptions: options.downloadOptions,
      })
      spooledImg = {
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
    }

    if (spooledImg.groundingTelemetry && !checkpoint.groundingModelReleaseId) {
      const reg = await client.registerReleases({
        modelRelease: {
          provider: GOOGLE_AI_STUDIO_PROVIDER,
          model: spooledImg.groundingTelemetry.model,
          thinkingLevel:
            spooledImg.groundingTelemetry.thinkingLevel ?? DEFAULT_GEMINI_GROUNDING_THINKING_LEVEL,
          pricingVersion: AI_PRICING_VERSION,
        },
      })
      checkpoint = {
        ...checkpoint,
        groundingModelReleaseId: reg.modelRelease!.id,
        updatedAtUtc: now().toISOString(),
      }
      await saveSpoolCheckpoint(stateDir, checkpoint)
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

  decodedPageCache.clear()
  lastFetchedPage = null

  if (pendingTargets.length > 0) {
    await client.appendRunEvent(runId, {
      eventType: 'enrichment.completed',
      payload: {
        revisionId: revision.revisionId,
        canonicalizedCount,
        categorizedCount,
        multimodalRetriedCount,
        imageEnrichedCount,
      },
    })
  }

  // Declare total discovered tiles once all pages succeed (write-once when revision.discoveredTiles === null).
  let declaredTiles: number | null = revision.discoveredTiles
  if (
    !checkpoint.tilesDeclared &&
    revision.discoveredTiles === null &&
    Object.keys(checkpoint.pageTileCounts).length === sortedPages.length
  ) {
    const totalTiles = Object.values(checkpoint.pageTileCounts).reduce((sum, n) => sum + n, 0)
    const declared = await client.declareDiscoveredTiles(revision.revisionId, {
      discoveredTiles: totalTiles,
      expectedVersion: revision.version,
    })
    declaredTiles = declared.discoveredTiles
    checkpoint = {
      ...checkpoint,
      tilesDeclared: true,
      updatedAtUtc: now().toISOString(),
    }
    await saveSpoolCheckpoint(stateDir, checkpoint)
  }

  await client.appendRunEvent(runId, {
    eventType: commandKind === 'extract' ? 'extraction.completed' : 'reprocess.completed',
    payload: {
      revisionId: revision.revisionId,
      totalPages: sortedPages.length,
      pagesExtractedThisRun,
      pagesReusedFromSpool,
      canonicalizedCount,
      categorizedCount,
      multimodalRetriedCount,
      imageEnrichedCount,
      tilesDeclared: declaredTiles,
    },
  })

  const budget = budgetGuard.summary()
  log(
    `[${commandKind}] ok runId=${runId} revision=${revision.revisionId} ` +
      `pages=${sortedPages.length} new=${pagesExtractedThisRun} reused=${pagesReusedFromSpool} ` +
      `canon=${canonicalizedCount} cat=${categorizedCount} mmRetry=${multimodalRetriedCount} img=${imageEnrichedCount} spend=$${budget.spendUsd.toFixed(6)}`
  )

  const autoPublishSummary: AutoPublishSummary = {
    attempted: false,
    skippedReason: null,
    iterations: 0,
    publishedCount: 0,
    autoSplitCount: 0,
    validityBackfilledCount: 0,
    heldCount: 0,
    remainingCount: 0,
    batchId: null,
    revisionCompleted: false,
  }

  if (!autoPublish) {
    autoPublishSummary.skippedReason = 'disabled'
  } else if (checkpoint.failedPageNos.length > 0) {
    autoPublishSummary.skippedReason = 'failed_pages'
    log(
      `[${commandKind}] warn auto-publish skipped: ${checkpoint.failedPageNos.length} failed page(s) in checkpoint (${checkpoint.failedPageNos.join(', ')})`
    )
  } else {
    autoPublishSummary.attempted = true
    const resumeAutoPublishAttemptId =
      options.autoPublishAttemptId?.trim() || (options.runId ? randomUUID() : null)
    let prevRemainingCount: number | null = null
    for (let chunkNo = 1; chunkNo <= DEFAULT_AUTO_PUBLISH_MAX_ITERATIONS; chunkNo += 1) {
      try {
        const autoPublishIdempotencyKey = resumeAutoPublishAttemptId
          ? `${runId}:auto-publish:${resumeAutoPublishAttemptId}:${chunkNo}`
          : `${runId}:auto-publish:${chunkNo}`
        const apRes = await client.autoPublishRevision(
          revision.revisionId,
          autoPublishIdempotencyKey,
          { maxTasks: DEFAULT_AUTO_PUBLISH_MAX_TASKS }
        )
        autoPublishSummary.iterations = chunkNo
        autoPublishSummary.publishedCount += apRes.publishedCount
        autoPublishSummary.autoSplitCount += apRes.autoSplitCount
        autoPublishSummary.validityBackfilledCount += apRes.validityBackfilledCount
        autoPublishSummary.heldCount += apRes.heldCount
        autoPublishSummary.remainingCount = apRes.remainingCount
        if (apRes.batchId !== null) {
          autoPublishSummary.batchId = apRes.batchId
        }
        autoPublishSummary.revisionCompleted = apRes.revisionCompleted

        if (apRes.remainingCount === 0) {
          break
        }
        if (
          prevRemainingCount !== null &&
          apRes.remainingCount >= prevRemainingCount &&
          apRes.publishedCount === 0 &&
          apRes.autoSplitCount === 0 &&
          apRes.validityBackfilledCount === 0
        ) {
          autoPublishSummary.skippedReason = 'stalled'
          log(
            `[${commandKind}] warn auto-publish skipped/stopped: no progress after chunk=${chunkNo} remaining=${apRes.remainingCount}`
          )
          break
        }
        prevRemainingCount = apRes.remainingCount
      } catch (error) {
        if (error instanceof InternalApiError && error.status === 409) {
          autoPublishSummary.skippedReason = 'conflict'
          log(
            `[${commandKind}] warn auto-publish skipped/stopped: HTTP 409 (${error.errorCode}): ${error.message}`
          )
          break
        }
        throw error
      }
    }
    if (autoPublishSummary.iterations > 0) {
      log(
        `[${commandKind}] auto-publish published=${autoPublishSummary.publishedCount} ` +
          `autoSplit=${autoPublishSummary.autoSplitCount} ` +
          `validityBackfilled=${autoPublishSummary.validityBackfilledCount} ` +
          `held=${autoPublishSummary.heldCount} ` +
          `remaining=${autoPublishSummary.remainingCount} ` +
          `completed=${autoPublishSummary.revisionCompleted}`
      )
    }
  }

  return {
    commandKind,
    dryRun: false,
    runId,
    revisionId: revision.revisionId,
    totalPages: sortedPages.length,
    remainingPages: 0,
    pagesExtractedThisRun,
    pagesReusedFromSpool,
    canonicalizedCount,
    categorizedCount,
    multimodalRetriedCount,
    imageEnrichedCount,
    tilesDeclared: declaredTiles,
    estimatedWorstCaseUsd: 0,
    budget,
    autoPublish: autoPublishSummary,
  }
}

async function runCliCommon(
  commandKind: ExtractCommandKind,
  options: Omit<ExtractOrReprocessOptions, 'commandKind'>,
  io: { stdout?: (msg: string) => void; stderr?: (msg: string) => void } = {}
): Promise<number> {
  const stdout = io.stdout ?? ((msg: string) => process.stdout.write(msg))
  const stderr = io.stderr ?? ((msg: string) => process.stderr.write(msg))
  try {
    const result = await runExtractOrReprocess({
      ...options,
      commandKind,
      log: (msg) => stdout(`${msg}\n`),
    })
    if (result.dryRun) {
      stdout(
        `[${commandKind}] dry-run ok revisionId=${result.revisionId} remainingPages=${result.remainingPages} estimatedWorstCaseUsd=$${result.estimatedWorstCaseUsd.toFixed(2)}\n`
      )
    } else {
      stdout(
        `[${commandKind}] ok runId=${result.runId} revisionId=${result.revisionId} pages=${result.totalPages} spend=$${result.budget.spendUsd.toFixed(6)}\n`
      )
    }
    return 0
  } catch (error) {
    if (error instanceof ConfirmPaidRequiredError) {
      stderr(`${error.message}\n`)
      return error.exitCode
    }
    if (error instanceof SpoolQuarantineError) {
      stderr(`[${commandKind}] quarantined corrupt spool: ${error.message}\n`)
      return 1
    }
    stderr(`[${commandKind}] failed: ${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  }
}

/** CLI entrypoint invoked dynamically from main.ts when command === 'extract'. */
export async function runExtractCli(
  options: Omit<ExtractOrReprocessOptions, 'commandKind'>,
  io?: { stdout?: (msg: string) => void; stderr?: (msg: string) => void }
): Promise<number> {
  return runCliCommon('extract', options, io)
}

/** CLI entrypoint invoked dynamically from main.ts when command === 'reprocess'. */
export async function runReprocessCli(
  options: Omit<ExtractOrReprocessOptions, 'commandKind'>,
  io?: { stdout?: (msg: string) => void; stderr?: (msg: string) => void }
): Promise<number> {
  return runCliCommon('reprocess', options, io)
}
