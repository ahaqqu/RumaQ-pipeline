// Retry engine (Effect) — port of haqita scripts/common/http_client.py
// retry_call + QuotaExhaustedError. `withRetries` is the canonical generic
// engine (used by the fetch ladder and the publish client);
// `withQuotaPolicy` is the Gemini-specific policy that understands SDK quota
// errors (429 / RESOURCE_EXHAUSTED, daily quota vs per-minute rate limit,
// retry-delay hints from the error payload — which is why this is not a
// `Schedule`: schedules cannot read the failed error to pick a delay) and
// model-gone fatals (404 NOT_FOUND — a deprecated model never recovers).
// Everywhere in this package `retries` counts EXTRA attempts after the first
// (so `retries: 2` makes at most 3 calls). Sleep stays injectable so tests
// are fast and deterministic.

import { Data, Effect } from 'effect'

export class QuotaExhausted extends Data.TaggedError('QuotaExhausted')<{
  message: string
}> {}

export function parseRetryDelay(errorMessage: string): number | null {
  const patterns = [
    /retry in (\d+\.?\d*)s/i,
    /retrydelay.*?(\d+)s/i,
    /please retry in (\d+\.?\d*)s/i,
  ]
  for (const pattern of patterns) {
    const match = pattern.exec(errorMessage)
    if (match?.[1]) return Math.round(parseFloat(match[1])) + 15
  }
  return null
}

function isQuotaSignal(err: string, errLower: string): boolean {
  return (
    err.includes('429') || err.includes('RESOURCE_EXHAUSTED') || errLower.includes('rate limit')
  )
}

function isDailyQuota(err: string, errLower: string): boolean {
  return (
    errLower.includes('quota') &&
    (errLower.includes('per day') || errLower.includes('daily') || err.includes('PerDay'))
  )
}

/** Maps a thrown SDK error to its typed retry classification. */
export function classifyQuotaError(cause: unknown): QuotaExhausted | null {
  const errStr = String(cause)
  const errLower = errStr.toLowerCase()
  if (isQuotaSignal(errStr, errLower) && isDailyQuota(errStr, errLower)) {
    return new QuotaExhausted({ message: `Daily quota exhausted: ${errStr.slice(0, 200)}` })
  }
  return null
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/**
 * A 4xx that can never succeed on retry. 429 (backoff signal), 408
 * (request timeout) and 425 (too early) are semantically transient client
 * statuses and stay retryable; everything else in 400–499 fails fast so a
 * dead route never burns the ladder's attempts and backoff waits.
 */
export function isPermanentClientStatus(status: number): boolean {
  return status >= 400 && status < 500 && status !== 429 && status !== 408 && status !== 425
}

/**
 * A Gemini error that can never succeed on retry: the model id itself is
 * gone. 404 NOT_FOUND on generateContent/embedContent means a deprecated or
 * unknown model for this key's cohort (issue #306 live evidence: "This model
 * models/gemini-2.5-flash is no longer available to new users", status
 * NOT_FOUND); some invalid-model 400s spell the model problem out instead.
 * A dead model never recovers by retrying — call sites fail fast. The typed
 * call-site errors (VerifierError etc.) embed the SDK message verbatim, so
 * classification matches the payload text rather than the wrapper type.
 */
export function isModelFatalError(error: unknown): boolean {
  const text = errorText(error)
  if (text.includes('404') && text.includes('NOT_FOUND')) return true
  return (
    /\b400\b|INVALID_ARGUMENT/.test(text) &&
    /models?\/[\w.:-]+ (is )?(not found|no longer available|not supported)/i.test(text)
  )
}

/**
 * A 503 UNAVAILABLE that outlived the rung's transient ladder — the shape of
 * the issue #335 saturation incident
 * (`{"error":{"code":503,...,"status":"UNAVAILABLE"}}`). Like
 * `isModelFatalError` it classifies on the embedded message text, so it sees
 * through the typed call-site wrappers verbatim. It is only ever consulted
 * on an error that escaped `withQuotaPolicy` — i.e. the rung's ladder already
 * gave up — so a one-off 503 never advances the model chain; persistent
 * saturation does (issue #347).
 */
export function isSaturationError(error: unknown): boolean {
  const text = errorText(error)
  return /\b503\b/.test(text) && /UNAVAILABLE/i.test(text)
}

export interface RetryOptions {
  /** Extra attempts after the first (default 3). */
  retries?: number
  backoffMs?: number
  /** Errors that never succeed on retry — failed immediately, no sleep. */
  isFatal?: (error: unknown) => boolean
  /** Label used in retry log lines. */
  context?: string
  /** Injectable for tests; defaults to real sleeping. */
  sleep?: (ms: number) => Promise<void>
  log?: (message: string) => void
  /**
   * Upper bound on the PRE-JITTER wait — exponential transient waits AND
   * parsed rate-limit delays alike; jitter (if any) rides after the cap, so
   * the worst single wait is ≈ cap × 1.25, not the cap itself. Off by
   * default (the engines' existing behavior); the AI verifier passes a cap
   * so a degraded model cannot inflate the stage with unbounded server-hint
   * sleeps (issue #418).
   */
  backoffCapMs?: number
  /**
   * Jitter applied to the computed wait (after capping) — spreads retries
   * out so a saturated upstream never sees a synchronized herd. Off by
   * default; production passes `jitterWait` (below). Injectable so tests
   * stay deterministic.
   */
  jitter?: (waitMs: number) => number
}

/** The effective wait for an attempt: exponential or server-parsed, then
 * capped, then jittered — the order that keeps the cap meaningful while
 * letting jitter still spread the herd around it. */
export function retryWait(
  waitMs: number,
  options: Pick<RetryOptions, 'backoffCapMs' | 'jitter'> = {}
): number {
  const capped =
    options.backoffCapMs !== undefined ? Math.min(waitMs, options.backoffCapMs) : waitMs
  return options.jitter ? options.jitter(capped) : capped
}

/**
 * Production jitter: ±ratio symmetric multiplicative noise (default ±25%),
 * rounded so sleeps stay integer milliseconds. Tests inject a stub `jitter`
 * instead and never see randomness.
 */
export function jitterWait(
  waitMs: number,
  ratio = 0.25,
  random: () => number = Math.random
): number {
  return Math.max(0, Math.round(waitMs * (1 + ratio * (2 * random() - 1))))
}

/**
 * Generic retry with exponential backoff: `backoffMs * 2 ** attempt`. The
 * last error is always re-failed as-is (never masked), and fatal errors
 * short-circuit without sleeping.
 */
export function withRetries<A, E>(
  effect: Effect.Effect<A, E>,
  options: RetryOptions = {}
): Effect.Effect<A, E> {
  const retries = options.retries ?? 3
  const backoffMs = options.backoffMs ?? 1000
  const context = options.context ?? 'call'
  const sleep = options.sleep ?? defaultSleep
  const log = options.log ?? (() => {})

  const attempt = (n: number): Effect.Effect<A, E> =>
    Effect.suspend(() => effect).pipe(
      Effect.catchIf(
        () => true,
        (error) => {
          if (options.isFatal?.(error) || n >= retries) return Effect.fail(error)
          const wait = retryWait(backoffMs * 2 ** n, options)
          return Effect.sync(() => {
            log(
              `[${context}] Attempt ${n + 1} failed (${errorText(error)}). Retrying in ${wait}ms...`
            )
          }).pipe(
            Effect.flatMap(() => Effect.promise(() => sleep(wait))),
            Effect.flatMap(() => attempt(n + 1))
          )
        }
      )
    )
  return attempt(0)
}

/**
 * Quota-aware retry for Gemini SDK calls: `QuotaExhausted` propagates
 * immediately (the caller aborts the run — exit code 2), model-gone errors
 * (404 NOT_FOUND / invalid-model 400, `isModelFatalError`) fail fast — a
 * deprecated model never recovers by retrying —, per-minute rate limits
 * sleep the delay parsed from the error payload (60s fallback), everything
 * else backs off exponentially. On the final attempt the real error is
 * re-failed — a persistent rate limit surfaces as itself. An opt-in
 * `isFatal` (default absent, behavior unchanged) lets a call site add its
 * own fail-fast class — the verifier's budget exhaustion (issue #418) —
 * checked after the two built-ins.
 */
export function withQuotaPolicy<A, E>(
  effect: Effect.Effect<A, E>,
  options: Omit<RetryOptions, 'isFatal'> & { isFatal?: (error: unknown) => boolean } = {}
): Effect.Effect<A, E> {
  const retries = options.retries ?? 2
  const context = options.context ?? 'call'
  const sleep = options.sleep ?? defaultSleep
  const log = options.log ?? (() => {})

  const attempt = (n: number): Effect.Effect<A, E> =>
    Effect.suspend(() => effect).pipe(
      Effect.catchIf(
        () => true,
        (error) => {
          if (error instanceof QuotaExhausted) return Effect.fail(error)
          if (isModelFatalError(error)) return Effect.fail(error)
          if (options.isFatal?.(error)) return Effect.fail(error)
          if (n >= retries) return Effect.fail(error)
          const errStr = errorText(error)
          const isRateLimit = isQuotaSignal(errStr, errStr.toLowerCase())
          // parseRetryDelay speaks seconds (haqita convention); sleep speaks ms.
          const waitTime = retryWait(
            isRateLimit ? (parseRetryDelay(errStr) ?? 60) * 1000 : 2 ** n * 1000,
            options
          )
          return Effect.sync(() => {
            if (isRateLimit) {
              log(
                `[${context}] Rate limit hit. Sleeping ${waitTime}ms (attempt ${n + 1}/${retries + 1})...`
              )
            } else {
              log(`[${context}] Transient error: ${errStr}. Retrying in ${waitTime}ms...`)
            }
          }).pipe(
            Effect.flatMap(() => Effect.promise(() => sleep(waitTime))),
            Effect.flatMap(() => attempt(n + 1))
          )
        }
      )
    )
  return attempt(0)
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
