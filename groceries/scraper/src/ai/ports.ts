import type {
  EvidenceMimeType,
  ExpectedDisposition,
  GoldPageType,
  MemberPrice,
  NoPriceRegionCategory,
  OmissionCode,
  OriginalPrice,
  PriceRole,
  PrintedPageValidity,
  ProductSize,
  PromoConditions,
  QuantityLimit,
  ValidDates,
} from '../../gold/schema.js'

/** Thinking depth supported by Gemini Interactions API (`gemini-4-*`). */
export type ThinkingLevel = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh'

/** Normalized token and cost accounting returned by every AI provider call. */
export interface AiUsage {
  /** Total prompt input tokens, including cached input tokens. */
  inputTokens: number
  /** Generated response output tokens (excluding thinking tokens). */
  outputTokens: number
  /** Model reasoning / thought tokens. */
  thinkingTokens: number
  /** Cached input tokens billed at the cached-read rate. */
  cachedInputTokens: number
  /** Total tokens reported for the call. */
  totalTokens: number
  /** Estimated USD cost using the versioned pricing table, or null for unknown models. */
  estimatedCostUsd: number | null
}

export type Box2d = [number, number, number, number]

export interface ExtractedPricedTile {
  name: string
  brand: string | null
  size: ProductSize | null
  pack: string | null
  form: string | null
  variant: string | null
  priceRoles: PriceRole[]
  memberPrice: MemberPrice | null
  originalPrice: OriginalPrice | null
  promoConditions: PromoConditions
  quantityLimit: QuantityLimit | null
  validDates: ValidDates | null
  expectedDisposition: ExpectedDisposition
  expectedReasonCode: string | null
  notes: string | null
  box_2d?: Box2d | null
}

export interface ExtractedNoPriceRegion {
  category: NoPriceRegionCategory
  literalText: string
}

export interface ExtractedDeliberateOmission {
  literalText: string
  omissionCode: OmissionCode
  rationale: string
}

export interface ExtractedPageRegions {
  pricedTiles: ExtractedPricedTile[]
  noPriceRegions: ExtractedNoPriceRegion[]
  deliberateOmissions: ExtractedDeliberateOmission[]
}

/** Provider-agnostic structured payload extracted from a brochure page image. */
export interface ExtractedPagePayload {
  printedPageValidity: PrintedPageValidity | null
  pageType: GoldPageType
  regions: ExtractedPageRegions
}

export interface ExtractionPageRequest {
  imageBytes: Uint8Array
  mimeType: EvidenceMimeType
  prompt: string
  promptVersion: string
  thinkingLevel?: ThinkingLevel
  timeoutMs?: number
  signal?: AbortSignal
}

export interface ExtractionPageResult {
  provider: string
  model: string
  promptVersion: string
  thinkingLevel: ThinkingLevel
  payload: ExtractedPagePayload
  usage: AiUsage
  rawText: string
  interactionId?: string
}

/** Provider-agnostic interface for vision page extraction. */
export interface ExtractionProvider {
  readonly provider: string
  readonly model: string
  extractPage(request: ExtractionPageRequest): Promise<ExtractionPageResult>
}

export type CanonicalSizeUnit = 'g' | 'ml' | 'pcs'

export type CanonicalPackLabel =
  | 'Bag'
  | 'Pouch'
  | 'Botol'
  | 'Box'
  | 'Kaleng'
  | 'Pack'
  | 'Sachet'
  | 'Cup'
  | 'Tub'
  | 'Toples'
  | 'Karton'
  | 'Tepak'

export interface CanonicalizationInputItem {
  extractionItemId: string
  tileNo: number
  rawName: string
  rawBrand: string | null
  sizeRaw: string | null
  sizeValue: number | null
  sizeUnit: string | null
  pack: string | null
  form: string | null
  variant: string | null
  shelfPriceIdr: number | null
  memberPriceIdr: number | null
  promoLabels: string[]
  notes: string | null
}

export interface SuggestedSplitSku {
  brand: string | null
  name: string
  variant: string | null
  sizeValue: number | null
  sizeUnit: CanonicalSizeUnit | null
  packCount: number
  packLabel: CanonicalPackLabel | null
  form: string | null
  shelfPriceIdr: number | null
  memberPriceIdr: number | null
}

export interface CanonicalizedItemDraft {
  extractionItemId: string
  brand: string | null
  name: string
  variant: string | null
  sizeValue: number | null
  sizeUnit: CanonicalSizeUnit | null
  packCount: number
  sizeLabel: string | null
  packLabel: CanonicalPackLabel | null
  form: string | null
  isMultiSizeBundle: boolean
  suggestedSplitSkus: SuggestedSplitSku[]
  notes: string | null
}

export interface CanonicalizeBatchRequest {
  items: CanonicalizationInputItem[]
  promptVersion: string
  thinkingLevel?: ThinkingLevel
  timeoutMs?: number
  signal?: AbortSignal
}

export interface CanonicalizeBatchResult {
  provider: string
  model: string
  promptVersion: string
  thinkingLevel: ThinkingLevel
  items: CanonicalizedItemDraft[]
  usage: AiUsage
  rawText: string
  interactionId?: string
}

/** Provider-agnostic interface for post-OCR text-only SKU canonicalization. */
export interface CanonicalizationProvider {
  readonly provider: string
  readonly model: string
  canonicalizeBatch(request: CanonicalizeBatchRequest): Promise<CanonicalizeBatchResult>
}

export interface DecisionImageInput {
  bytes: Uint8Array
  mimeType: EvidenceMimeType
  resolution?: 'low' | 'medium' | 'high'
}

export interface DecisionChoiceRequest {
  questionId?: string
  input: string
  image?: DecisionImageInput | null
  instructions: string
  criteria: Readonly<Record<string, string>>
  signal?: AbortSignal
}

export interface DecisionChoiceResult {
  provider: string
  model: string
  questionId: string
  choice: string
  confidence: number
  probabilities: Readonly<Record<string, number>>
  usage: AiUsage
}

/** Provider-agnostic interface for calibrated closed-set choice decisions. */
export interface DecisionProvider {
  readonly provider: string
  readonly model: string
  decideChoice(request: DecisionChoiceRequest): Promise<DecisionChoiceResult>
}

export interface BudgetGuardOptions {
  maxCalls: number
  maxSpendUsd: number
}

export interface BudgetSummary {
  maxCalls: number
  maxSpendUsd: number
  callsUsed: number
  remainingCalls: number
  spendUsd: number
  remainingSpendUsd: number
  inputTokens: number
  outputTokens: number
  thinkingTokens: number
  cachedInputTokens: number
  totalTokens: number
  unpricedCalls: number
}

export type BudgetExceedReason = 'max_calls' | 'max_spend'

/** Thrown before a provider call when call or USD spend caps would be exceeded. */
export class BudgetExceededError extends Error {
  readonly reason: BudgetExceedReason
  readonly callsUsed: number
  readonly maxCalls: number
  readonly spendUsd: number
  readonly maxSpendUsd: number

  constructor(params: {
    reason: BudgetExceedReason
    callsUsed: number
    maxCalls: number
    spendUsd: number
    maxSpendUsd: number
    message: string
  }) {
    super(params.message)
    this.name = 'BudgetExceededError'
    this.reason = params.reason
    this.callsUsed = params.callsUsed
    this.maxCalls = params.maxCalls
    this.spendUsd = params.spendUsd
    this.maxSpendUsd = params.maxSpendUsd
  }
}

/** Tracks call count, token totals, and USD spend, failing closed before caps are breached. */
export class BudgetGuard {
  readonly maxCalls: number
  readonly maxSpendUsd: number

  private callsUsed = 0
  private spendUsd = 0
  private inputTokens = 0
  private outputTokens = 0
  private thinkingTokens = 0
  private cachedInputTokens = 0
  private totalTokens = 0
  private unpricedCalls = 0

  constructor(options: BudgetGuardOptions) {
    if (!Number.isInteger(options.maxCalls) || options.maxCalls < 0) {
      throw new RangeError(
        `BudgetGuard maxCalls must be a non-negative integer, got ${options.maxCalls}`
      )
    }
    if (!Number.isFinite(options.maxSpendUsd) || options.maxSpendUsd < 0) {
      throw new RangeError(
        `BudgetGuard maxSpendUsd must be a finite non-negative number, got ${options.maxSpendUsd}`
      )
    }
    this.maxCalls = options.maxCalls
    this.maxSpendUsd = options.maxSpendUsd
  }

  /** Asserts that another AI call is permitted under `maxCalls` and `maxSpendUsd`. */
  assertCanSpend(estimatedAdditionalSpendUsd = 0): void {
    if (!Number.isFinite(estimatedAdditionalSpendUsd) || estimatedAdditionalSpendUsd < 0) {
      throw new RangeError(
        `estimatedAdditionalSpendUsd must be finite and non-negative, got ${estimatedAdditionalSpendUsd}`
      )
    }

    if (this.callsUsed >= this.maxCalls) {
      throw new BudgetExceededError({
        reason: 'max_calls',
        callsUsed: this.callsUsed,
        maxCalls: this.maxCalls,
        spendUsd: this.spendUsd,
        maxSpendUsd: this.maxSpendUsd,
        message: `AI budget exhausted: ${this.callsUsed}/${this.maxCalls} calls used`,
      })
    }

    if (
      this.maxSpendUsd <= 0 ||
      this.spendUsd >= this.maxSpendUsd ||
      this.spendUsd + estimatedAdditionalSpendUsd > this.maxSpendUsd
    ) {
      throw new BudgetExceededError({
        reason: 'max_spend',
        callsUsed: this.callsUsed,
        maxCalls: this.maxCalls,
        spendUsd: this.spendUsd,
        maxSpendUsd: this.maxSpendUsd,
        message: `AI spend budget exhausted: $${this.spendUsd.toFixed(6)} / $${this.maxSpendUsd.toFixed(6)}`,
      })
    }
  }

  /** Records actual usage from a completed provider call. */
  record(usage: AiUsage): void {
    this.callsUsed += 1
    this.inputTokens += usage.inputTokens
    this.outputTokens += usage.outputTokens
    this.thinkingTokens += usage.thinkingTokens
    this.cachedInputTokens += usage.cachedInputTokens
    this.totalTokens += usage.totalTokens
    if (usage.estimatedCostUsd === null) {
      this.unpricedCalls += 1
    } else {
      this.spendUsd += usage.estimatedCostUsd
    }
  }

  /** Returns a point-in-time snapshot of calls, spend, and token counters. */
  summary(): BudgetSummary {
    return {
      maxCalls: this.maxCalls,
      maxSpendUsd: this.maxSpendUsd,
      callsUsed: this.callsUsed,
      remainingCalls: Math.max(0, this.maxCalls - this.callsUsed),
      spendUsd: this.spendUsd,
      remainingSpendUsd: Math.max(0, this.maxSpendUsd - this.spendUsd),
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
      thinkingTokens: this.thinkingTokens,
      cachedInputTokens: this.cachedInputTokens,
      totalTokens: this.totalTokens,
      unpricedCalls: this.unpricedCalls,
    }
  }
}

export function createBudgetGuard(options: BudgetGuardOptions): BudgetGuard {
  return new BudgetGuard(options)
}
