// Retry engine (Effect) — port of haqita scripts/common/http_client.py
// retry_call + QuotaExhaustedError. `withRetries` is the canonical generic
// engine (used by the fetch ladder and the publish client);
// `withQuotaPolicy` is the model-provider policy that understands quota errors
// (429 / RESOURCE_EXHAUSTED / out-of-credit 402, hard quota —
// daily/monthly/billing/insufficient — vs per-minute rate limit, retry-delay
// hints from the error payload — which is why this is not a `Schedule`:
// schedules cannot read the failed error to pick a delay) and model-gone
// fatals (404 NOT_FOUND / no-endpoints — a deprecated model never recovers).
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
    err.includes('429') ||
    err.includes('RESOURCE_EXHAUSTED') ||
    errLower.includes('rate limit') ||
    errLower.includes('too many requests')
  )
}

/** A per-minute/per-second throttle: transient by definition, never exhaustion. */
function isPerMinuteThrottle(errLower: string): boolean {
  return /per[ _-]?(minute|second)/.test(errLower) || errLower.includes('perminute')
}

/**
 * The HTTP status a provider error carries (our `OpenRouterError` and test
 * doubles alike expose `status`; plain Errors do not). Callers that wrap the
 * cause into their own typed error re-append it to the message so the retry
 * ladder keeps seeing a bare "status 429" even when the provider body did not
 * spell the code out.
 */
export function errorStatus(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const status = (error as { status?: unknown }).status
  return typeof status === 'number' ? status : undefined
}

/**
 * Billing wording is a spent-cap signal only when it names a cap: a 429 whose
 * message says the billing/spending cap is reached is hard quota (a provider's
 * cap message need not spell "quota"), while a configuration error like
 * "the billing account for the project is not enabled" is a permanent failure
 * of a different kind. Classifying the latter as quota sends the operator to
 * the quota dashboard instead of the key/billing setup.
 */
function isBillingCap(errLower: string): boolean {
  return errLower.includes('billing') && /(limit|cap|exceed|reached)/.test(errLower)
}

/**
 * A quota response that cannot succeed on retry: the day/month cap is spent,
 * the billing/spending cap is reached, or the provider says quota is
 * insufficient. A per-minute throttle is explicitly excluded — it is a
 * backoff signal the retry ladder absorbs; only a rate limit that outlives
 * the bounded retry counts as exhaustion (withQuotaPolicy's
 * `exhaustOnPersistentRateLimit`). The caller has already established a
 * quota/429/RESOURCE_EXHAUSTED context, so a named cap alone is a sufficient
 * hard-quota signal.
 */
function isHardQuota(errLower: string): boolean {
  if (isPerMinuteThrottle(errLower)) return false
  return (
    errLower.includes('per day') ||
    errLower.includes('daily') ||
    errLower.includes('perday') ||
    errLower.includes('per month') ||
    errLower.includes('monthly') ||
    errLower.includes('permonth') ||
    errLower.includes('insufficient quota') ||
    errLower.includes('quota exceeded') ||
    errLower.includes('exceeded your current quota') ||
    isBillingCap(errLower) ||
    errLower.includes('spending limit') ||
    errLower.includes('spending cap')
  )
}

/**
 * OpenRouter's out-of-credit signal. 402 Payment Required means the prepaid
 * balance is gone — the owner's topup condition — and is a spent cap by
 * definition, never a throttle to retry. The provider may also spell it out
 * in a 429 body, so the wording counts on its own.
 */
function isPaymentRequired(status: number | undefined, errLower: string): boolean {
  return (
    status === 402 ||
    errLower.includes('payment required') ||
    errLower.includes('insufficient credit') ||
    errLower.includes('out of credits') ||
    errLower.includes('credit limit')
  )
}

/**
 * A timeout/abort cause, wherever in the request lifecycle it fired — the
 * fetch phase (headers never arrived) or the body read (the headers arrived,
 * the body never finished: the same abort governs both, issue #190). The Bun
 * shape is empirically confirmed on production Bun 1.4.0: an exhausted
 * `AbortSignal.timeout` on a body read reports "The operation timed out."
 * (name TimeoutError). The Node shape — "The operation was aborted due to
 * timeout" (AbortError) — is unverified for this runtime: production is
 * Bun-only and this box runs nothing else to check against. Detection is
 * name-or-message precisely so the classification does not hinge on either
 * runtime's exact wording, covering both phases the same way. Shared by the
 * two transports that classify aborts (the OpenRouter wire's body-read
 * verdict, #190/#200, and the fetch ladder's document body budget, #218).
 */
export function isTimeoutCause(cause: unknown): boolean {
  const detail = cause instanceof Error ? cause.message : String(cause)
  const name = cause instanceof Error ? cause.name : ''
  return (
    name === 'TimeoutError' ||
    name === 'AbortError' ||
    /abort(?:ed)?|timed? ?out|timeout/i.test(detail)
  )
}

/** Maps a thrown/typed provider error to its typed retry classification. */
export function classifyQuotaError(cause: unknown): QuotaExhausted | null {
  const errStr = errorText(cause)
  const errLower = errStr.toLowerCase()
  const paymentRequired = isPaymentRequired(errorStatus(cause), errLower)
  const quotaContext =
    paymentRequired ||
    isQuotaSignal(errStr, errLower) ||
    errLower.includes('quota') ||
    isBillingCap(errLower) ||
    errLower.includes('spending limit') ||
    errLower.includes('spending cap')
  if (!quotaContext) return null
  if (!paymentRequired && !isHardQuota(errLower)) return null
  const window = /per[ _-]?day|daily|perday/.test(errLower) ? 'Daily quota' : 'Quota'
  return new QuotaExhausted({ message: `${window} exhausted: ${errStr.slice(0, 200)}` })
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
 * A provider error that can never succeed on retry: the model id itself is
 * gone. 404 NOT_FOUND means a deprecated or unknown model for this key's
 * cohort (issue #306 live evidence: "This model models/gemini-2.5-flash is no
 * longer available to new users", status NOT_FOUND); OpenRouter answers the
 * same condition with `404 No endpoints found for <id>`; some invalid-model
 * 400s spell the model problem out instead. A dead model never recovers by
 * retrying — call sites fail fast. The typed call-site errors (VerifierError
 * etc.) embed the provider message verbatim, so classification matches the
 * payload text rather than the wrapper type.
 */
export function isModelFatalError(error: unknown): boolean {
  const text = errorText(error)
  // Status-based first: a 404 from a model endpoint is a dead id whatever the
  // body says. OpenRouter answers an unknown/unroutable id with
  // `404 No endpoints found for <id>` and does not spell NOT_FOUND, so the
  // text test below would miss it and a dead id would burn its whole ladder.
  if (errorStatus(error) === 404) return true
  if (text.includes('404') && text.includes('NOT_FOUND')) return true
  if (/no endpoints found|model not found|is not a valid model|not a valid model id/i.test(text)) {
    return true
  }
  return (
    /\b400\b|INVALID_ARGUMENT/.test(text) &&
    /models?\/[\w.:-]+ (is )?(not found|no longer available|not supported)/i.test(text)
  )
}

/**
 * A 503 UNAVAILABLE that outlived the stage's transient ladder — the shape of
 * the issue #335 saturation incident
 * (`{"error":{"code":503,...,"status":"UNAVAILABLE"}}`). Like
 * `isModelFatalError` it classifies on the embedded message text, so it sees
 * through the typed call-site wrappers verbatim. It is only ever consulted
 * on an error that escaped `withQuotaPolicy` — i.e. the ladder already gave
 * up — so a one-off 503 is ordinary transient noise, while a run of them is
 * the night's 503 storm: the verifier counts them
 * (`budget.saturationErrors`) for the run report. It no longer selects a
 * fallback model (the vision chain is retired).
 */
export function isSaturationError(error: unknown): boolean {
  // Status-based first: OpenRouter relays a provider 503 with a generic body
  // (no "UNAVAILABLE" token), so a ladder-escaped HTTP 503 still counts as
  // saturation — that is the #335 saturation incident's whole point.
  if (errorStatus(error) === 503) return true
  const text = errorText(error)
  return /\b503\b/.test(text) && /UNAVAILABLE/i.test(text)
}

export interface RetryOptions {
  /** Extra attempts after the first (default 3). */
  retries?: number
  /**
   * Exponential backoff base in ms — transient waits grow as
   * `backoffMs * 2 ** attempt` (default 1000). Honoured by both engines
   * (`withRetries` and `withQuotaPolicy`); server-parsed rate-limit delays
   * ignore it and sleep what the provider asked for instead.
   */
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
  /**
   * Opt-in for call sites where a throttle that outlives the bounded retry
   * means the quota is effectively spent. When the final attempt fails on a
   * 429/RESOURCE_EXHAUSTED/rate-limit signal, fail with `QuotaExhausted`
   * instead of the raw provider error — the embedding stage's rule: a single
   * 429 that succeeds on retry is transient, a persistent one is exhaustion.
   * Off by default so the OCR/verifier ladders keep their per-store/flagged
   * degradation semantics.
   */
  exhaustOnPersistentRateLimit?: boolean
}

/** The knobs the publish retry policy resolves (a slice of PublishOptions-like
 * option bags); structural so the publish modules need no import cycle. */
export interface PublishRetryOverrides {
  retries?: number
  backoffMs?: number
}

/**
 * The publish family's ONE retry ladder (audit T1): 3 extra attempts on a 5s
 * exponential base. Shared by the ingest POST (publish/client.ts) and the
 * brochure PUT (publish/brochures.ts) — they previously retyped the same
 * 3×5000 defaults by hand. The run-report client (publish/runs.ts) lowers the
 * count to ONE extra attempt via the override — deliberate, not drift:
 * reporting is strictly best-effort telemetry (a monitor outage must never
 * stall or fail the run), and that two-call behavior is pinned by
 * test/publish/runs.test.ts ("retries once on a server error") since the
 * module was scaffolded.
 */
export const PUBLISH_RETRY = { retries: 3, backoffMs: 5000 } as const

/**
 * Resolve the publish retry policy for one call site: an explicit option wins
 * (operator tuning), then the call-site override (runs.ts's single extra
 * attempt), then the shared `PUBLISH_RETRY` ladder.
 */
export function publishRetryDefaults(
  options: PublishRetryOverrides,
  overrides: PublishRetryOverrides = {}
): { retries: number; backoffMs: number } {
  return {
    retries: options.retries ?? overrides.retries ?? PUBLISH_RETRY.retries,
    backoffMs: options.backoffMs ?? overrides.backoffMs ?? PUBLISH_RETRY.backoffMs,
  }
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
 * Quota-aware retry for model calls: `QuotaExhausted` propagates
 * immediately — out of this engine, so the CALLER decides what a spent cap
 * means (the embedding stage aborts the run, exit code 2; the OCR stage maps
 * it into its own per-store `VisionModelError`) — model-gone errors
 * (404 NOT_FOUND / invalid-model 400, `isModelFatalError`) fail fast — a
 * deprecated model never recovers by retrying —, per-minute rate limits
 * sleep the delay parsed from the error payload (60s fallback), everything
 * else backs off exponentially. On the final attempt the real error is
 * re-failed — a persistent rate limit surfaces as itself — unless the caller
 * opted into `exhaustOnPersistentRateLimit`, which converts that final
 * rate-limit error into `QuotaExhausted` (the embedding stage's hard
 * dependency rule). An opt-in `isFatal` (default absent, behavior unchanged)
 * lets a call site add its own fail-fast class — the verifier's budget
 * exhaustion (issue #418) — checked after the two built-ins.
 */
export function withQuotaPolicy<A, E>(
  effect: Effect.Effect<A, E>,
  options: RetryOptions = {}
): Effect.Effect<A, E | QuotaExhausted> {
  const retries = options.retries ?? 2
  // Audit T2: the documented `backoffMs` knob shapes the transient exponential
  // ladder here too (withRetries always honored it); 1000 keeps the default
  // schedule byte-identical — 1000 * 2**n ≡ the old 2**n * 1000.
  const backoffMs = options.backoffMs ?? 1000
  const context = options.context ?? 'call'
  const sleep = options.sleep ?? defaultSleep
  const log = options.log ?? (() => {})

  const attempt = (n: number): Effect.Effect<A, E | QuotaExhausted> =>
    Effect.suspend(() => effect).pipe(
      Effect.catchIf(
        () => true,
        (error) => {
          if (error instanceof QuotaExhausted) return Effect.fail(error)
          if (isModelFatalError(error)) return Effect.fail(error)
          if (options.isFatal?.(error)) return Effect.fail(error)
          const errStr = errorText(error)
          const isRateLimit = isQuotaSignal(errStr, errStr.toLowerCase())
          if (n >= retries) {
            if (options.exhaustOnPersistentRateLimit && isRateLimit) {
              return Effect.fail(
                new QuotaExhausted({
                  message:
                    `Rate limit persisted through ${retries + 1} attempt(s) — ` +
                    `treating it as quota exhaustion: ${errStr.slice(0, 200)}`,
                })
              )
            }
            return Effect.fail(error)
          }
          // parseRetryDelay speaks seconds (haqita convention); sleep speaks ms.
          const waitTime = retryWait(
            isRateLimit ? (parseRetryDelay(errStr) ?? 60) * 1000 : backoffMs * 2 ** n,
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
  const message = error instanceof Error ? error.message : String(error)
  const status = errorStatus(error)
  if (status === undefined || new RegExp(`\\b${status}\\b`).test(message)) return message
  return `${message} (status ${status})`
}
