// AI verifier (gate 6) — port of haqita matcher.py AI_PROMPT_TEMPLATE +
// _verify_one_pair/_gemini_verify. Ambiguous embedding matches are sent to
// Gemini for a binary YES/NO; per-pair failures degrade to null (treated as
// "keep the match, flag for review" by the matcher, matching haqita), and a
// daily-quota error stops the remaining pairs — the run continues, because
// the OCR that produced these items is already paid for.
//
// Issue #418 resilience — the sweep is bounded three ways so a degraded
// model costs minutes, never the run (degradation only, never a guess):
//   1. backoff: waits are capped (VERIFIER_BACKOFF_CAP_MS) and jittered, so
//      a 503/429 storm cannot inflate a single pair's retries;
//   2. budget: at most maxCalls generateContent attempts and maxMs
//      wall-clock per run — past either, remaining pairs are null;
//   3. breaker: N consecutive hard-failed pairs skip the remaining sweep.

import { Data, Effect } from 'effect'

import { deterministicConfig } from './generation.js'
import type { GeminiClient } from './gemini.js'
import { lazyGeminiClient } from '../util/gemini.js'
import type { ModelChainState } from '../util/model-chain.js'
import { withModelFallback } from '../util/model-chain.js'
import {
  classifyQuotaError,
  isSaturationError,
  jitterWait,
  withQuotaPolicy,
  QuotaExhausted,
} from '../util/retry.js'

// Ported verbatim from haqita matcher.py — the prompt is load-bearing for
// verifier precision; change it deliberately, not casually.
export const AI_PROMPT_TEMPLATE = `You are comparing grocery products from two Indonesian supermarket brochures.
Decide if these two listings refer to the SAME physical product.

Product A ({storeA}): "{nameA}" — {unitA} — Rp {priceA}
Product B ({storeB}): "{nameB}" — {unitB} — Rp {priceB}

Rules:
- SAME: same brand, same variant, same (or very close) size
- DIFFERENT: different brand, different variant, OR clearly different size (e.g. 85g vs 250g)
- OCR spelling typos do NOT make products different
- Different pack sizes are DIFFERENT even if per-unit price is similar

Reply with exactly one word: YES or NO`

/**
 * Issue #418 backoff policy: the verifier is best-effort, so its waits are
 * bounded harder than the OCR ladder's — the cap applies BEFORE jitter: the
 * pre-jitter wait (transient or a server-parsed rate-limit hint) never
 * exceeds this, and every wait then carries ±25% jitter on top, so the worst
 * single wait is ≈ cap × 1.25. A server "retry in 120s" hint is honored only
 * up to the cap: retrying a 429 early just burns a counted attempt, which
 * the budget and breaker account for. The STAGE is bounded by the budget +
 * breaker below, not by this constant.
 */
export const VERIFIER_BACKOFF_CAP_MS = 30_000

export interface VerifyPair {
  storeA: string
  nameA: string
  unitA?: string | null
  priceA: number
  storeB: string
  nameB: string
  unitB?: string | null
  priceB: number
}

export function buildVerifyPrompt(pair: VerifyPair): string {
  return AI_PROMPT_TEMPLATE.replace('{storeA}', pair.storeA)
    .replace('{nameA}', pair.nameA)
    .replace('{unitA}', pair.unitA ?? '')
    .replace('{priceA}', pair.priceA.toLocaleString('en-US'))
    .replace('{storeB}', pair.storeB)
    .replace('{nameB}', pair.nameB)
    .replace('{unitB}', pair.unitB ?? '')
    .replace('{priceB}', pair.priceB.toLocaleString('en-US'))
}

/**
 * Issue #418 resilience telemetry for one verifier sweep — folded into
 * MatchStats by the matcher and surfaced in status.json + the run report so
 * the monitor sees a degraded verifier instead of inferring it from a
 * flagged-pairs spike.
 */
export interface VerifierMetrics {
  /** generateContent calls actually made (retries and rung re-tries included). */
  readonly calls: number
  /** 503 UNAVAILABLE responses seen across all attempts — the storm metric. */
  readonly saturationErrors: number
  /** The per-run call budget stopped the sweep early. */
  readonly callBudgetExhausted: boolean
  /** The per-run wall-clock budget stopped the sweep early. */
  readonly timeBudgetExhausted: boolean
  /** N consecutive failed pairs skipped the remaining sweep. */
  readonly breakerTripped: boolean
}

/** Zeroed metrics for the paths that never reach the sweep (no key). */
export function emptyVerifierMetrics(): VerifierMetrics {
  return {
    calls: 0,
    saturationErrors: 0,
    callBudgetExhausted: false,
    timeBudgetExhausted: false,
    breakerTripped: false,
  }
}

export interface VerifyOutcome {
  /** Per-pair answer: 'YES' | 'NO' | null (unparseable/retried-out/quota). */
  answers: ('YES' | 'NO' | null)[]
  /** True when the daily quota stopped the sweep early. */
  quotaExhausted: boolean
  /** Issue #418 resilience telemetry (see VerifierMetrics). */
  metrics: VerifierMetrics
}

export class VerifierError extends Data.TaggedError('VerifierError')<{
  message: string
}> {}

/**
 * The per-run budget (issue #418) blocked an attempt. Escapes the transient
 * ladder (withQuotaPolicy `isFatal`) and the model chain (never an advance
 * reason) to stop the whole sweep — remaining pairs degrade to null.
 */
export class VerifierBudgetExhausted extends Data.TaggedError('VerifierBudgetExhausted')<{
  message: string
}> {}

export interface VerifyOptions {
  apiKey?: string
  /** A single pinned id, or the verifier's own per-run chain state. */
  model: string | ModelChainState
  /** Extra attempts after the first per pair (quota-aware policy). */
  retries?: number
  client?: GeminiClient
  sleep?: (ms: number) => Promise<void>
  log?: (message: string) => void
  /**
   * Per-run budget (issue #418): at most this many generateContent attempts
   * for the whole sweep. Undefined disables the limit; production always
   * passes a value from config (RUMAQ_VERIFIER_MAX_CALLS).
   */
  maxCalls?: number
  /**
   * Per-run budget (issue #418): at most this much wall-clock for the whole
   * sweep, checked before every attempt. Undefined disables the limit;
   * production always passes a value from config (RUMAQ_VERIFIER_MAX_MS).
   */
  maxMs?: number
  /**
   * Circuit breaker (issue #418): this many CONSECUTIVE hard-failed pairs
   * (ladder + every model rung exhausted) skip the remaining sweep. A
   * YES/NO resets the count; an unparseable-but-alive reply neither
   * advances nor resets it. Undefined disables the breaker; production
   * always passes a value from config (RUMAQ_VERIFIER_BREAKER_THRESHOLD).
   */
  breakerThreshold?: number
  /** Injectable clock for the wall-clock budget (defaults to Date.now). */
  now?: () => number
  /**
   * Jitter for retry waits (production default: ±25% via jitterWait, on top
   * of VERIFIER_BACKOFF_CAP_MS). Injectable so tests stay deterministic.
   */
  jitter?: (waitMs: number) => number
}

function parseAnswer(text: string | undefined | null): 'YES' | 'NO' | null {
  const reply = (text ?? '').trim().toUpperCase()
  if (reply.includes('YES')) return 'YES'
  if (reply.includes('NO')) return 'NO'
  return null
}

/**
 * Send pairs to Gemini for binary verification. One call per pair, retried
 * transiently, with the model-fallback chain wrapping each pair (issue
 * #347): a model-fatal 404 or saturation advances the verifier's own chain
 * and the pair is retried on the next rung instead of being nulled. A pair
 * that still fails yields null and the sweep continues (counting toward the
 * breaker). Every attempt is metered against the per-run budget (issue
 * #418): once the call or wall-clock budget is hit, the sweep stops and
 * remaining pairs report null — flagged for review, never guessed. Quota
 * exhaustion is handled internally (`quotaExhausted: true`, the whole chain
 * quota-dead); the only failures that escape are a client bootstrap problem
 * (missing API key) and — internally caught — VerifierBudgetExhausted.
 */
export function verifyPairs(
  pairs: VerifyPair[],
  options: VerifyOptions
): Effect.Effect<VerifyOutcome, VerifierError> {
  // The client (and its API key requirement) is resolved lazily: a run with
  // no ambiguous pairs makes no verifier calls.
  const resolveClient = lazyGeminiClient({
    client: options.client,
    apiKey: options.apiKey,
    tag: VerifierError,
  })

  const now = options.now ?? (() => Date.now())
  const jitter = options.jitter ?? ((waitMs: number) => jitterWait(waitMs))

  // Sweep state hoisted above the Effect so the stop-early catchTags below
  // can finish it (the matcher's counters pattern): answers is the
  // progressively-filled result, budget meters every attempt, and the
  // breaker rides consecutiveFailures.
  const answers: ('YES' | 'NO' | null)[] = []
  let consecutiveFailures = 0
  let breakerTripped = false
  const startedAt = now()
  const deadline = options.maxMs !== undefined ? startedAt + options.maxMs : undefined
  const budget = {
    calls: 0,
    saturationErrors: 0,
    callBudgetExhausted: false,
    timeBudgetExhausted: false,
    /** The pre-attempt gate: metered, so it also governs the retry path. */
    blocked(): VerifierBudgetExhausted | null {
      if (options.maxCalls !== undefined && budget.calls >= options.maxCalls) {
        budget.callBudgetExhausted = true
        return new VerifierBudgetExhausted({
          message: `verifier call budget exhausted (${budget.calls} calls)`,
        })
      }
      if (deadline !== undefined && now() >= deadline) {
        budget.timeBudgetExhausted = true
        return new VerifierBudgetExhausted({
          message: `verifier wall-clock budget exhausted after ${now() - startedAt}ms`,
        })
      }
      return null
    },
  }

  // The null-swallow lives in the sweep, not here: a model-fatal VerifierError
  // must escape so withModelFallback can advance the chain before the pair is
  // given up on (the text-based classifiers see through the wrapper verbatim).
  const verifyOne = (
    pair: VerifyPair,
    client: GeminiClient,
    model: string
  ): Effect.Effect<'YES' | 'NO' | null, QuotaExhausted | VerifierBudgetExhausted | VerifierError> =>
    withQuotaPolicy(
      Effect.suspend(
        (): Effect.Effect<
          { text?: string },
          QuotaExhausted | VerifierBudgetExhausted | VerifierError
        > => {
          // Metered before every attempt: withQuotaPolicy retries and
          // model-chain re-tries re-enter this suspend, so each SDK call
          // counts toward the budget exactly once.
          const blocked = budget.blocked()
          if (blocked) return Effect.fail(blocked)
          budget.calls += 1
          return Effect.tryPromise({
            try: () =>
              client.models.generateContent({
                model,
                contents: [{ parts: [{ text: buildVerifyPrompt(pair) }] }],
                // Issue #373 review item 1: the verifier is a binary YES/NO
                // decision — the same explicit temperature/seed as the OCR
                // stage (one builder, so the record cannot drift).
                config: deterministicConfig(),
              }),
            catch: (cause: unknown) => {
              if (isSaturationError(cause)) budget.saturationErrors += 1
              return (
                classifyQuotaError(cause) ??
                new VerifierError({
                  message: `AI verification failed for "${pair.nameA}" vs "${pair.nameB}": ${
                    cause instanceof Error ? cause.message : String(cause)
                  }`,
                })
              )
            },
          })
        }
      ),
      {
        retries: options.retries ?? 3,
        context: 'ai_verifier',
        sleep: options.sleep,
        log: options.log,
        backoffCapMs: VERIFIER_BACKOFF_CAP_MS,
        jitter,
        // The budget stops the whole sweep — never retried, never a
        // model-chain rung trigger (advanceReason ignores it).
        isFatal: (error) => error instanceof VerifierBudgetExhausted,
      }
    ).pipe(Effect.map((response) => parseAnswer((response as { text?: string }).text)))

  const outcome = (quotaExhausted: boolean): VerifyOutcome => ({
    answers,
    quotaExhausted,
    metrics: {
      calls: budget.calls,
      saturationErrors: budget.saturationErrors,
      callBudgetExhausted: budget.callBudgetExhausted,
      timeBudgetExhausted: budget.timeBudgetExhausted,
      breakerTripped,
    },
  })

  return Effect.gen(function* () {
    if (pairs.length === 0) return
    const activeClient = yield* resolveClient()

    for (const pair of pairs) {
      if (breakerTripped) break
      let pairFailed = false
      const answer = yield* withModelFallback(
        options.model,
        (model) => verifyOne(pair, activeClient, model),
        options.log
      ).pipe(
        // Transient errors that outlived the ladder leave the pair
        // unverifiable (null) — the matcher keeps the pair and flags it for
        // review, exactly like haqita's _verify_one_pair returning None.
        // The flag distinguishes an error-degraded pair (breaker input)
        // from an unparseable reply (the model is alive); the budget error
        // is deliberately NOT caught — it stops the sweep at the catchTag.
        Effect.catchIf(
          (error): error is VerifierError => error instanceof VerifierError,
          (): Effect.Effect<'YES' | 'NO' | null> => {
            pairFailed = true
            return Effect.succeed(null)
          }
        )
      )
      if (pairFailed) {
        answers.push(null)
        consecutiveFailures += 1
        if (
          options.breakerThreshold !== undefined &&
          consecutiveFailures >= options.breakerThreshold
        ) {
          breakerTripped = true
          options.log?.(
            `[ai_verifier] Breaker tripped: ${consecutiveFailures} consecutive failed pairs — ` +
              'skipping the remaining pairs (flagged for review)'
          )
        }
        continue
      }
      if (answer !== null) consecutiveFailures = 0
      answers.push(answer)
    }
    // Breaker-skipped pairs never make a call and never get one: null them.
    while (answers.length < pairs.length) answers.push(null)
  }).pipe(
    Effect.map(() => outcome(false)),
    // The per-run budget stops the sweep mid-pair: remaining pairs (the
    // interrupted one included) degrade to null — flagged for review.
    Effect.catchTag('VerifierBudgetExhausted', (error) =>
      Effect.sync(() => {
        options.log?.(
          `[ai_verifier] ${error.message} — ${pairs.length - answers.length} remaining ` +
            'pair(s) flagged for review'
        )
        while (answers.length < pairs.length) answers.push(null)
        return outcome(false)
      })
    ),
    // Daily quota on the LAST rung stops the sweep: remaining pairs get null
    // and the run's paid-for OCR still publishes.
    Effect.catchTag('QuotaExhausted', (error) =>
      Effect.sync(() => {
        options.log?.(`[ai_verifier] Stopping early: ${error.message}`)
        while (answers.length < pairs.length) answers.push(null)
        return outcome(true)
      })
    )
  )
}
