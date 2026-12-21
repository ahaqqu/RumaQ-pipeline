import { describe, expect, it } from 'vite-plus/test'

import { BudgetExceededError, createBudgetGuard } from '../../src/ai/ports.js'
import {
  AI_PRICING_VERSION,
  estimateCallCostUsd,
  getModelPricing,
  MODEL_PRICING_TABLE,
} from '../../src/ai/pricing.js'

describe('AI pricing table & cost estimation', () => {
  it('exposes the versioned pricing table for gemini-helium, legacy gemini-4-hydrogen, gemini-decision-1, and gemini-decision-2', () => {
    expect(AI_PRICING_VERSION).toBe('2026-12-10')
    expect(Object.keys(MODEL_PRICING_TABLE).sort()).toEqual([
      'gemini-4-hydrogen',
      'gemini-decision-1',
      'gemini-decision-2',
      'gemini-helium',
    ])
    expect(getModelPricing('gemini-helium')).toEqual({
      model: 'gemini-helium',
      inputPerMillionUsd: 1.5,
      outputPerMillionUsd: 7.5,
      cachedInputPerMillionUsd: 0.075,
    })
    expect(getModelPricing('gemini-4-hydrogen')).toEqual({
      model: 'gemini-4-hydrogen',
      inputPerMillionUsd: 1.5,
      outputPerMillionUsd: 7.5,
      cachedInputPerMillionUsd: 0.075,
    })
    expect(getModelPricing('gemini-decision-1')).toEqual({
      model: 'gemini-decision-1',
      inputPerMillionUsd: 0.1,
      outputPerMillionUsd: 0,
      cachedInputPerMillionUsd: 0,
    })
    expect(getModelPricing('gemini-decision-2')).toEqual({
      model: 'gemini-decision-2',
      inputPerMillionUsd: 0.1,
      outputPerMillionUsd: 0,
      cachedInputPerMillionUsd: 0,
    })
    expect(getModelPricing('unknown-model')).toBeNull()
  })

  it('computes exact USD cost for gemini-helium and legacy gemini-4-hydrogen including thinking, cached reads, and 0.5x flex multiplier', () => {
    for (const model of ['gemini-helium', 'gemini-4-hydrogen']) {
      const usage = {
        inputTokens: 1_000_000,
        cachedInputTokens: 200_000,
        outputTokens: 100_000,
        thinkingTokens: 300_000,
      }
      // standard: uncached = 800_000 * 1.5 / 1M = 1.20; cached = 200_000 * 0.075 / 1M = 0.015; output+thinking = 400_000 * 7.5 / 1M = 3.00
      expect(estimateCallCostUsd(model, usage)).toBeCloseTo(4.215, 10)
      expect(estimateCallCostUsd(model, usage, 'standard')).toBeCloseTo(4.215, 10)
      // flex (50% off): uncached = $0.75/1M, cached = $0.0375/1M, output+thinking = $3.75/1M
      expect(estimateCallCostUsd(model, usage, 'flex')).toBeCloseTo(2.1075, 10)
    }
    expect(
      estimateCallCostUsd('gemini-helium', { inputTokens: 1_000_000, outputTokens: 0 }, 'flex')
    ).toBeCloseTo(0.75, 10)
    expect(
      estimateCallCostUsd('gemini-helium', { inputTokens: 0, outputTokens: 1_000_000 }, 'flex')
    ).toBeCloseTo(3.75, 10)
    expect(
      estimateCallCostUsd(
        'gemini-helium',
        { inputTokens: 1_000_000, cachedInputTokens: 1_000_000, outputTokens: 0 },
        'flex'
      )
    ).toBeCloseTo(0.0375, 10)
  })

  it('computes exact USD cost for gemini-decision-1 and gemini-decision-2 ($0.10/1M input, $0 output)', () => {
    for (const model of ['gemini-decision-1', 'gemini-decision-2']) {
      const cost = estimateCallCostUsd(model, {
        inputTokens: 250_000,
        outputTokens: 0,
        thinkingTokens: 0,
        cachedInputTokens: 0,
      })
      expect(cost).toBeCloseTo(0.025, 10)
    }
  })

  it('returns null only on unknown models and rejects negative/non-finite counts', () => {
    expect(
      estimateCallCostUsd('does-not-exist', {
        inputTokens: 100,
        outputTokens: 10,
      })
    ).toBeNull()

    expect(() =>
      estimateCallCostUsd('gemini-helium', {
        inputTokens: -1,
        outputTokens: 0,
      })
    ).toThrow(RangeError)

    expect(() =>
      estimateCallCostUsd('gemini-helium', {
        inputTokens: 10,
        outputTokens: Number.NaN,
      })
    ).toThrow(RangeError)
  })
})

describe('BudgetGuard', () => {
  it('aborts fail-closed before calling provider when maxCalls is reached', () => {
    const guard = createBudgetGuard({ maxCalls: 2, maxSpendUsd: 5.0 })

    guard.assertCanSpend()
    guard.record({
      inputTokens: 1000,
      outputTokens: 200,
      thinkingTokens: 100,
      cachedInputTokens: 0,
      totalTokens: 1300,
      estimatedCostUsd: 0.00375,
    })

    guard.assertCanSpend()
    guard.record({
      inputTokens: 1000,
      outputTokens: 200,
      thinkingTokens: 100,
      cachedInputTokens: 0,
      totalTokens: 1300,
      estimatedCostUsd: 0.00375,
    })

    expect(() => guard.assertCanSpend()).toThrow(BudgetExceededError)
    try {
      guard.assertCanSpend()
    } catch (error) {
      expect(error).toBeInstanceOf(BudgetExceededError)
      const err = error as BudgetExceededError
      expect(err.reason).toBe('max_calls')
      expect(err.callsUsed).toBe(2)
      expect(err.maxCalls).toBe(2)
    }

    expect(guard.summary()).toEqual({
      maxCalls: 2,
      maxSpendUsd: 5.0,
      callsUsed: 2,
      remainingCalls: 0,
      spendUsd: 0.0075,
      remainingSpendUsd: 4.9925,
      inputTokens: 2000,
      outputTokens: 400,
      thinkingTokens: 200,
      cachedInputTokens: 0,
      totalTokens: 2600,
      unpricedCalls: 0,
    })
  })

  it('aborts fail-closed before calling provider when maxSpendUsd is reached or projected over cap', () => {
    const guard = createBudgetGuard({ maxCalls: 10, maxSpendUsd: 0.05 })

    guard.assertCanSpend(0.03)
    guard.record({
      inputTokens: 10_000,
      outputTokens: 2_000,
      thinkingTokens: 1_000,
      cachedInputTokens: 0,
      totalTokens: 13_000,
      estimatedCostUsd: 0.0375,
    })

    // Projected additional spend would breach 0.05
    expect(() => guard.assertCanSpend(0.02)).toThrow(BudgetExceededError)

    guard.assertCanSpend()
    guard.record({
      inputTokens: 5_000,
      outputTokens: 1_000,
      thinkingTokens: 0,
      cachedInputTokens: 0,
      totalTokens: 6_000,
      estimatedCostUsd: 0.015,
    })

    expect(() => guard.assertCanSpend()).toThrow(BudgetExceededError)
    try {
      guard.assertCanSpend()
    } catch (error) {
      expect(error).toBeInstanceOf(BudgetExceededError)
      expect((error as BudgetExceededError).reason).toBe('max_spend')
    }
  })

  it('aborts immediately when maxCalls or maxSpendUsd is zero', () => {
    expect(() => createBudgetGuard({ maxCalls: 0, maxSpendUsd: 1 }).assertCanSpend()).toThrow(
      BudgetExceededError
    )
    expect(() => createBudgetGuard({ maxCalls: 1, maxSpendUsd: 0 }).assertCanSpend()).toThrow(
      BudgetExceededError
    )
  })
})
