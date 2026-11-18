// Port of haqita tests/ocr/test_gemini_quota.py — quota vs rate-limit
// classification and retry semantics for the Effect-based engine (with an
// injected no-op sleep).

import { describe, expect, it, vi } from 'vite-plus/test'
import { Cause, Data, Effect } from 'effect'

import {
  classifyQuotaError,
  isModelFatalError,
  isSaturationError,
  jitterWait,
  parseRetryDelay,
  publishRetryDefaults,
  QuotaExhausted,
  retryWait,
  withQuotaPolicy,
  withRetries,
} from '../../src/util/retry.js'

const DAILY_QUOTA_ERRORS = [
  '429 You have exhausted your daily quota. QuotaID: GenerateRequestsPerDayPerProjectPerModel-FreeTier',
  '429 RESOURCE_EXHAUSTED: quota metric per day limit exceeded',
  '429 Quota exceeded for quota metric GenerateRequests per day',
  'RESOURCE_EXHAUSTED: Quota exceeded for GenerateRequestsPerDayPerProjectPerModel',
  // Provider quota/insufficient-quota responses (owner directive 2026-11-07):
  // they cannot succeed on retry even without the words "per day".
  '429 RESOURCE_EXHAUSTED: You exceeded your current quota, please check your plan and billing details.',
  '429 RESOURCE_EXHAUSTED: insufficient quota',
  '429 Your project has exceeded its monthly spending limit.',
  'Quota exceeded for GenerateRequestsPerMonthPerProjectPerModel',
]

const RATE_LIMIT_ERRORS = [
  '429 RESOURCE_EXHAUSTED: retry in 30s',
  '429 rate limit exceeded. Please retry in 55.0s',
  '429 Quota exceeded for quota metric GenerateRequests per minute',
]

describe('parseRetryDelay', () => {
  it('extracts the delay plus a 15s buffer', () => {
    expect(parseRetryDelay('429 RESOURCE_EXHAUSTED: retry in 30s')).toBe(45)
    expect(parseRetryDelay('429 rate limit exceeded. Please retry in 55.0s')).toBe(70)
  })

  it('returns null when no delay is mentioned', () => {
    expect(parseRetryDelay('500 Internal Server Error')).toBeNull()
  })
})

describe('classifyQuotaError', () => {
  it.each(DAILY_QUOTA_ERRORS)('classifies hard quota messages: %s', (message) => {
    const error = classifyQuotaError(new Error(message))
    expect(error).toBeInstanceOf(QuotaExhausted)
    expect(error!.message).toMatch(/^(Daily )?quota exhausted/i)
  })

  it.each(RATE_LIMIT_ERRORS)('does not classify per-minute limits as fatal: %s', (message) => {
    expect(classifyQuotaError(new Error(message))).toBeNull()
  })

  it('returns null for non-quota errors', () => {
    expect(classifyQuotaError(new Error('Some other error'))).toBeNull()
  })

  // A quota classifier that over-fires is worse than one that under-fires: it
  // aborts the night with the wrong reason, sending the operator to the quota
  // dashboard instead of the real cause. A 5xx/network failure keeps the
  // generic exit-1 path.
  it.each([
    '500 INTERNAL: internal error encountered',
    'TypeError: fetch failed',
    'ECONNRESET: socket hang up',
    '400 INVALID_ARGUMENT: API key not valid. Please pass a valid API key.',
  ])('does not classify a non-quota failure as exhaustion: %s', (message) => {
    expect(classifyQuotaError(new Error(message))).toBeNull()
  })

  // "billing" alone is not a spent quota: a permission error must stay
  // `embedding_unavailable`, not masquerade as `embedding_quota`.
  it.each([
    '403 PERMISSION_DENIED: The billing account for the project is not enabled.',
    '400 FAILED_PRECONDITION: billing is not enabled for this project',
    '400 INVALID_ARGUMENT: unknown product brand "Quota Billing" at products[0]',
  ])('does not mistake billing/product wording for a spent quota: %s', (message) => {
    expect(classifyQuotaError(new Error(message))).toBeNull()
  })

  it('still classifies a named billing cap as hard quota', () => {
    expect(
      classifyQuotaError(new Error('429 RESOURCE_EXHAUSTED: project billing cap reached'))
    ).toBeInstanceOf(QuotaExhausted)
  })
})

class Transient extends Data.TaggedError('Transient')<{ message: string }> {}

// Verbatim shape of the issue #306 live-log failure (code/message/status).
const MODEL_GONE_404 =
  '{"error":{"code":404,"message":"This model models/gemini-2.5-flash is no longer available to new users. Please update your code to use models/gemini-3.8-flash …","status":"NOT_FOUND"}}'

describe('isModelFatalError', () => {
  it('classifies the live 404 NOT_FOUND model-gone body as fatal', () => {
    expect(isModelFatalError(new Error(MODEL_GONE_404))).toBe(true)
    expect(isModelFatalError(new Error('404 NOT_FOUND: models/gemini-x not found'))).toBe(true)
  })

  it.each([
    '400 INVALID_ARGUMENT: Model models/gemini-x is not supported for generateContent',
    '400 INVALID_ARGUMENT: models/gemini-x not found for API version v1beta',
  ])('classifies explicit invalid-model 400s as fatal: %s', (message) => {
    expect(isModelFatalError(new Error(message))).toBe(true)
  })

  it.each([
    '503 UNAVAILABLE',
    '500 INTERNAL',
    '429 RESOURCE_EXHAUSTED: retry in 30s',
    '400 INVALID_ARGUMENT: Request payload size exceeds the limit',
    'ECONNRESET',
  ])('keeps transient and non-model errors retryable: %s', (message) => {
    expect(isModelFatalError(new Error(message))).toBe(false)
  })
})

// Verbatim shape of the issue #335 saturation incident (code/message/status).
const SATURATION_503 =
  '{"error":{"code":503,"message":"The model is overloaded. Please try again later.","status":"UNAVAILABLE"}}'

describe('isSaturationError', () => {
  it('classifies the issue #335 verbatim 503 UNAVAILABLE body as saturation', () => {
    expect(isSaturationError(new Error(SATURATION_503))).toBe(true)
    expect(isSaturationError(new Error('503 Service Unavailable'))).toBe(true)
  })

  it.each(['500 INTERNAL', '429 RESOURCE_EXHAUSTED: retry in 30s', 'ECONNRESET', '503', '200 OK'])(
    'keeps non-saturation errors out: %s',
    (message) => {
      expect(isSaturationError(new Error(message))).toBe(false)
    }
  )
})

describe('withRetries', () => {
  it('returns the value on success without sleeping', async () => {
    const sleep = vi.fn(async () => {})
    const result = await Effect.runPromise(withRetries(Effect.succeed(42), { sleep }))
    expect(result).toBe(42)
    expect(sleep).not.toHaveBeenCalled()
  })

  it('retries generic errors with backoff, then succeeds', async () => {
    const sleep = vi.fn(async () => {})
    let attempts = 0
    const effect = Effect.suspend(() => {
      attempts++
      return attempts < 3 ? Effect.fail(new Transient({ message: 'nope' })) : Effect.succeed('ok')
    })
    await expect(
      Effect.runPromise(withRetries(effect, { retries: 3, sleep, backoffMs: 1 }))
    ).resolves.toBe('ok')
    expect(attempts).toBe(3)
    expect(sleep).toHaveBeenCalledTimes(2)
  })

  it('re-fails with the last error after exhausting retries', async () => {
    const sleep = vi.fn(async () => {})
    let attempts = 0
    const effect = Effect.suspend(() => {
      attempts++
      return Effect.fail(new Transient({ message: 'still broken' }))
    })
    await expect(
      Effect.runPromise(withRetries(effect, { retries: 2, sleep, backoffMs: 1 }))
    ).rejects.toThrow('still broken')
    expect(attempts).toBe(3) // 1 initial + 2 retries
  })

  it('fails immediately on fatal errors without sleeping', async () => {
    const sleep = vi.fn(async () => {})
    class Fatal extends Data.TaggedError('Fatal')<{ message: string }> {}
    let attempts = 0
    const effect = Effect.suspend(() => {
      attempts++
      return Effect.fail(new Fatal({ message: 'credentials rejected' }))
    })
    await expect(
      Effect.runPromise(
        withRetries(effect, {
          retries: 3,
          sleep,
          backoffMs: 1,
          isFatal: (error) => (error as { _tag?: string })._tag === 'Fatal',
        })
      )
    ).rejects.toThrow('credentials rejected')
    expect(attempts).toBe(1)
    expect(sleep).not.toHaveBeenCalled()
  })
})

describe('withQuotaPolicy', () => {
  it('fails fast on a model-gone 404 — no retries, no sleeps', async () => {
    const sleep = vi.fn(async () => {})
    let attempts = 0
    const effect = Effect.suspend(() => {
      attempts++
      return Effect.fail(new Transient({ message: MODEL_GONE_404 }))
    })
    await expect(Effect.runPromise(withQuotaPolicy(effect, { retries: 3, sleep }))).rejects.toThrow(
      /no longer available/
    )
    expect(attempts).toBe(1)
    expect(sleep).not.toHaveBeenCalled()
  })

  it('propagates QuotaExhausted immediately without retrying', async () => {
    const sleep = vi.fn(async () => {})
    let attempts = 0
    const effect = Effect.suspend(() => {
      attempts++
      return Effect.fail(
        classifyQuotaError(new Error(DAILY_QUOTA_ERRORS[0]!)) ??
          new Transient({ message: 'unreachable' })
      )
    })
    await expect(Effect.runPromise(withQuotaPolicy(effect, { retries: 3, sleep }))).rejects.toThrow(
      /Daily quota exhausted/
    )
    expect(attempts).toBe(1)
    expect(sleep).not.toHaveBeenCalled()
  })

  it.each(RATE_LIMIT_ERRORS)('retries (not fatal) per-minute limits: %s', async (message) => {
    const sleep = vi.fn(async () => {})
    const effect = Effect.fail(new Transient({ message }))
    try {
      await Effect.runPromise(withQuotaPolicy(effect, { retries: 1, sleep }))
      throw new Error('should have rejected')
    } catch (error) {
      expect(error).not.toBeInstanceOf(QuotaExhausted)
      expect(sleep).toHaveBeenCalled()
    }
  })

  it('rejects with the original error when a per-minute limit exhausts all retries', async () => {
    const sleep = vi.fn(async () => {})
    const message = '429 RESOURCE_EXHAUSTED: retry in 30s'
    const effect = Effect.fail(new Transient({ message }))
    await expect(Effect.runPromise(withQuotaPolicy(effect, { retries: 1, sleep }))).rejects.toThrow(
      message
    )
    // attempt 0 sleeps the parsed delay; attempt 1 is final → no second sleep.
    expect(sleep).toHaveBeenCalledTimes(1)
    expect(sleep).toHaveBeenCalledWith(45_000)
  })

  it('treats a 429 that outlives the bounded retry as quota exhaustion when opted in', async () => {
    const sleep = vi.fn(async () => {})
    let attempts = 0
    const effect = Effect.suspend(() => {
      attempts++
      return Effect.fail(new Transient({ message: '429 RESOURCE_EXHAUSTED: retry in 30s' }))
    })
    const exit = await Effect.runPromiseExit(
      withQuotaPolicy(effect, { retries: 1, sleep, exhaustOnPersistentRateLimit: true })
    )
    expect(exit._tag).toBe('Failure')
    if (exit._tag === 'Failure') {
      const error = Cause.squash(exit.cause)
      expect(error).toBeInstanceOf(QuotaExhausted)
      expect((error as Error).message).toMatch(/persisted through 2 attempt\(s\)/)
    }
    expect(attempts).toBe(2)
    expect(sleep).toHaveBeenCalledTimes(1)
  })

  it('does NOT treat a 429 that succeeds on retry as exhaustion (opted in)', async () => {
    const sleep = vi.fn(async () => {})
    let attempts = 0
    const effect = Effect.suspend(() => {
      attempts++
      return attempts === 1
        ? Effect.fail(new Transient({ message: '429 RESOURCE_EXHAUSTED: retry in 30s' }))
        : Effect.succeed('ok')
    })
    await expect(
      Effect.runPromise(
        withQuotaPolicy(effect, { retries: 2, sleep, exhaustOnPersistentRateLimit: true })
      )
    ).resolves.toBe('ok')
    expect(attempts).toBe(2)
    expect(sleep).toHaveBeenCalledTimes(1)
  })

  it('reads the SDK numeric status when the error body omits the 429 code', async () => {
    const sleep = vi.fn(async () => {})
    let attempts = 0
    const throttled = Object.assign(new Error('Resource has been exhausted (e.g. check quota).'), {
      status: 429,
    })
    const effect = Effect.suspend(() => {
      attempts++
      return Effect.fail(throttled)
    })
    const exit = await Effect.runPromiseExit(
      withQuotaPolicy(effect, { retries: 1, sleep, exhaustOnPersistentRateLimit: true })
    )
    expect(exit._tag).toBe('Failure')
    if (exit._tag === 'Failure') {
      expect(Cause.squash(exit.cause)).toBeInstanceOf(QuotaExhausted)
    }
    expect(attempts).toBe(2)
  })

  it('waits the rate-limit delay for an SDK 429 whose body omits the code', async () => {
    // The status suffix errorText appends also fixes the wait schedule on the
    // ladders that never opted into exhaustOnPersistentRateLimit (OCR, the AI
    // verifier): a bare SDK 429 now takes the 60s rate-limit fallback instead
    // of the 1s exponential step. Pin it so the shared blast radius stays
    // deliberate.
    const sleep = vi.fn(async () => {})
    const throttled = Object.assign(new Error('Resource has been exhausted (e.g. check quota).'), {
      status: 429,
    })
    const exit = await Effect.runPromiseExit(
      withQuotaPolicy(Effect.fail(throttled), { retries: 1, sleep })
    )
    expect(exit._tag).toBe('Failure')
    expect(sleep).toHaveBeenCalledWith(60_000)
  })

  // Audit T2 default-path pin: no `backoffMs` passed, so the base must stay
  // byte-identical to the old hardcoded `2 ** n * 1000` (1000, 2000, …).
  it('retries transient errors with exponential backoff, then re-fails', async () => {
    const sleep = vi.fn(async () => {})
    let attempts = 0
    const effect = Effect.suspend(() => {
      attempts++
      return Effect.fail(new Transient({ message: 'Some other error' }))
    })
    await expect(Effect.runPromise(withQuotaPolicy(effect, { retries: 2, sleep }))).rejects.toThrow(
      'Some other error'
    )
    expect(attempts).toBe(3)
    expect(sleep).toHaveBeenNthCalledWith(1, 1000)
    expect(sleep).toHaveBeenNthCalledWith(2, 2000)
  })

  // Audit T2: the documented RetryOptions.backoffMs knob now bites in
  // withQuotaPolicy's transient ladder — waits scale with the base, the same
  // `backoffMs * 2 ** attempt` schedule withRetries already had.
  it('scales transient waits with backoffMs when the knob is passed', async () => {
    const sleep = vi.fn(async () => {})
    let attempts = 0
    const effect = Effect.suspend(() => {
      attempts++
      return Effect.fail(new Transient({ message: 'Some other error' }))
    })
    await expect(
      Effect.runPromise(withQuotaPolicy(effect, { retries: 2, sleep, backoffMs: 250 }))
    ).rejects.toThrow('Some other error')
    expect(attempts).toBe(3)
    expect(sleep).toHaveBeenNthCalledWith(1, 250)
    expect(sleep).toHaveBeenNthCalledWith(2, 500)
  })

  it('logs retry waits when a logger is provided', async () => {
    const log = vi.fn()
    const sleep = vi.fn(async () => {})
    let attempt = 0
    const effect = Effect.suspend(() => {
      attempt++
      return attempt === 1
        ? Effect.fail(new Transient({ message: '429 RESOURCE_EXHAUSTED: retry in 30s' }))
        : Effect.succeed(1)
    })
    await Effect.runPromise(
      withQuotaPolicy(effect, { retries: 2, sleep, log, context: 'gemini_ocr' })
    )
    expect(log).toHaveBeenCalledWith(expect.stringContaining('Rate limit hit'))
    expect(sleep).toHaveBeenCalledWith(45_000)
  })
})

// Issue #418: the opt-in wait shaping (cap + jitter) and the opt-in
// fail-fast class on withQuotaPolicy — the verifier's budget error must
// escape the ladder without a sleep or a retry.

describe('retryWait / jitterWait', () => {
  it('caps both exponential and server-parsed waits when backoffCapMs is set', () => {
    expect(retryWait(31_000, { backoffCapMs: 30_000 })).toBe(30_000)
    expect(retryWait(2_000, { backoffCapMs: 30_000 })).toBe(2_000)
    expect(retryWait(120_000, {})).toBe(120_000) // cap off = unchanged
  })

  it('applies jitter after the cap and defaults to identity', () => {
    expect(retryWait(45_000, { backoffCapMs: 30_000, jitter: (ms) => ms + 5 })).toBe(30_005)
    expect(retryWait(1_000)).toBe(1_000)
  })

  it('jitterWait stays within ±ratio of the wait (rounded, non-negative)', () => {
    for (let i = 0; i < 50; i++) {
      const jittered = jitterWait(10_000, 0.25, Math.random)
      expect(jittered).toBeGreaterThanOrEqual(7_500)
      expect(jittered).toBeLessThanOrEqual(12_500)
    }
    expect(jitterWait(1_000, 0.25, () => 1)).toBe(1_250)
    expect(jitterWait(1_000, 0.25, () => 0)).toBe(750)
    expect(jitterWait(0, 0.25, () => 1)).toBe(0)
  })
})

// Audit T1: the publish family resolves ONE shared retry ladder
// (3 extra attempts, 5s base) instead of retyping the defaults per module.
describe('publishRetryDefaults', () => {
  it('shares the 3×5s publish ladder by default', () => {
    expect(publishRetryDefaults({})).toEqual({ retries: 3, backoffMs: 5000 })
  })

  it('lets a call-site override lower the ladder — runs.ts reports best-effort with one extra attempt', () => {
    expect(publishRetryDefaults({}, { retries: 1 })).toEqual({ retries: 1, backoffMs: 5000 })
  })

  it('an explicit option beats both the override and the shared default', () => {
    expect(publishRetryDefaults({ retries: 7, backoffMs: 100 }, { retries: 1 })).toEqual({
      retries: 7,
      backoffMs: 100,
    })
  })
})

describe('withQuotaPolicy — opt-in isFatal (issue #418)', () => {
  class Budget extends Data.TaggedError('Budget')<{ message: string }> {}

  it('fails fast on the caller-fatal class: no retry, no sleep', async () => {
    const sleep = vi.fn(async () => {})
    let attempts = 0
    const effect = Effect.suspend(() => {
      attempts++
      return Effect.fail(new Budget({ message: 'call budget spent' }))
    })
    await expect(
      Effect.runPromise(
        withQuotaPolicy(effect, {
          retries: 3,
          sleep,
          isFatal: (error) => error instanceof Budget,
        })
      )
    ).rejects.toThrow('call budget spent')
    expect(attempts).toBe(1)
    expect(sleep).not.toHaveBeenCalled()
  })

  it('leaves the built-in classes intact: a transient 503 still retries', async () => {
    const sleep = vi.fn(async () => {})
    let attempts = 0
    const effect = Effect.suspend(() => {
      attempts++
      return attempts < 2
        ? Effect.fail(new Transient({ message: '503 UNAVAILABLE' }))
        : Effect.succeed('ok')
    })
    await expect(
      Effect.runPromise(
        withQuotaPolicy(effect, {
          retries: 2,
          sleep,
          isFatal: () => false,
        })
      )
    ).resolves.toBe('ok')
    expect(attempts).toBe(2)
    expect(sleep).toHaveBeenCalledTimes(1)
  })
})
