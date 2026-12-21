// Keep at 2026-12-10: app.model_releases is immutable on (provider, model, thinking_level), so bumping this breaks already-registered models (gemini-decision-1, gemini-4-hydrogen) with HTTP 409.
export const AI_PRICING_VERSION = '2026-12-10'

export interface ModelPricingRate {
  readonly model: string
  /** USD per 1,000,000 uncached input tokens. */
  readonly inputPerMillionUsd: number
  /** USD per 1,000,000 output + thinking tokens. */
  readonly outputPerMillionUsd: number
  /** USD per 1,000,000 cached input read tokens. */
  readonly cachedInputPerMillionUsd: number
}

export type AiServiceTier = 'flex' | 'standard'

export interface AiUsageTokenCounts {
  inputTokens: number
  outputTokens: number
  thinkingTokens?: number
  cachedInputTokens?: number
}

const TOKENS_PER_MILLION = 1_000_000
const FLEX_SERVICE_TIER_MULTIPLIER = 0.5

export const MODEL_PRICING_TABLE: Readonly<Record<string, ModelPricingRate>> = {
  'gemini-helium': {
    model: 'gemini-helium',
    inputPerMillionUsd: 1.5,
    outputPerMillionUsd: 7.5,
    cachedInputPerMillionUsd: 0.075,
  },
  'gemini-4-hydrogen': {
    model: 'gemini-4-hydrogen',
    inputPerMillionUsd: 1.5,
    outputPerMillionUsd: 7.5,
    cachedInputPerMillionUsd: 0.075,
  },
  'gemini-decision-1': {
    model: 'gemini-decision-1',
    inputPerMillionUsd: 0.1,
    outputPerMillionUsd: 0,
    cachedInputPerMillionUsd: 0,
  },
  'gemini-decision-2': {
    model: 'gemini-decision-2',
    inputPerMillionUsd: 0.1,
    outputPerMillionUsd: 0,
    cachedInputPerMillionUsd: 0,
  },
}

/** Looks up the versioned pricing rate for a model, returning `null` if unknown. */
export function getModelPricing(model: string): ModelPricingRate | null {
  return Object.prototype.hasOwnProperty.call(MODEL_PRICING_TABLE, model)
    ? (MODEL_PRICING_TABLE[model] ?? null)
    : null
}

function assertValidTokenCount(name: string, value: number): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`Token count "${name}" must be finite and non-negative, got ${value}`)
  }
}

/**
 * Computes estimated USD cost for a single model call from its token usage.
 * Applies a 0.5x multiplier when `serviceTier === 'flex'`.
 * Returns `null` only when `model` is absent from `MODEL_PRICING_TABLE`.
 */
export function estimateCallCostUsd(
  model: string,
  usage: AiUsageTokenCounts,
  serviceTier?: AiServiceTier
): number | null {
  const rate = getModelPricing(model)
  if (rate === null) return null

  const thinkingTokens = usage.thinkingTokens ?? 0
  const cachedInputTokens = usage.cachedInputTokens ?? 0

  assertValidTokenCount('inputTokens', usage.inputTokens)
  assertValidTokenCount('outputTokens', usage.outputTokens)
  assertValidTokenCount('thinkingTokens', thinkingTokens)
  assertValidTokenCount('cachedInputTokens', cachedInputTokens)

  const uncachedInputTokens = Math.max(0, usage.inputTokens - cachedInputTokens)
  const outputAndThinkingTokens = usage.outputTokens + thinkingTokens

  const baseCost =
    (uncachedInputTokens * rate.inputPerMillionUsd +
      cachedInputTokens * rate.cachedInputPerMillionUsd +
      outputAndThinkingTokens * rate.outputPerMillionUsd) /
    TOKENS_PER_MILLION
  return serviceTier === 'flex' ? baseCost * FLEX_SERVICE_TIER_MULTIPLIER : baseCost
}
