// AI verifier (gate 6) — port of haqita matcher.py AI_PROMPT_TEMPLATE +
// _verify_one_pair/_gemini_verify. Ambiguous embedding matches are sent to the
// verifier model through OpenRouter (the pipeline's single AI access point
// since the owner's 2026-11-08 decision) for a binary YES/NO; the prompt is the
// haqita text plus issue #80's one price-instruction line (prompt v2), so it is
// no longer byte-identical to the pre-migration text. Per-pair failures degrade to null
// (treated as "keep the match, flag for review" by the matcher, matching
// haqita), and a daily-quota or out-of-credit (402) error stops the remaining
// pairs — the run continues, because the OCR that produced these items is
// already paid for.
//
// Issue #418 resilience — the sweep is bounded three ways so a degraded
// model costs minutes, never the run (degradation only, never a guess):
//   1. backoff: waits are capped (VERIFIER_BACKOFF_CAP_MS) and jittered, so
//      a 503/429 storm cannot inflate a single pair's retries;
//   2. budget: at most maxCalls generateContent attempts and maxMs
//      wall-clock per run — past either, remaining pairs are null;
//   3. breaker: N consecutive hard-failed pairs skip the remaining sweep.

import type { RunVerifierPrompt } from '@rumaq/contract'
import { Data, Effect } from 'effect'

import { deterministicConfig } from './generation.js'
import {
  createOpenRouterClient,
  isOpenRouterFatal,
  OpenRouterError,
  resolveOpenRouterKey,
  type ChatClient,
  type OpenRouterUsage,
} from '../util/openrouter.js'
import {
  classifyQuotaError,
  isSaturationError,
  jitterWait,
  withQuotaPolicy,
  QuotaExhausted,
} from '../util/retry.js'

// Ported from haqita matcher.py — the prompt is load-bearing for verifier
// precision; change it deliberately, not casually.
//
// Issue #80 (prompt v2) added ONE line: the price instruction. Evidence:
// benchmarks/verifier/probes/2026-11-09-price-anchoring.json (generated note
// beside it). On identical products with a price gap the pre-#80 prompt (v1)
// answered NO on 4 of the 11 gapped controls (6 in the committed shadow run)
// and both the instruction and the data change turned every one back to YES;
// the instruction left the identity verdicts on all 28 identity pairs
// unchanged, while stripping the price data flipped two of them. The committed
// shadow run (#79) was measured against v1 and is recognised as a known prompt
// version by the bench store.

/** The one line #80 added to the identity question; the bench's probe uses it verbatim. */
export const AI_PRICE_INSTRUCTION =
  'Note: a price difference between stores is expected and must not affect the identity verdict.'

export const AI_PROMPT_TEMPLATE = `You are comparing grocery products from two Indonesian supermarket brochures.
Decide if these two listings refer to the SAME physical product.

Product A ({storeA}): "{nameA}" — {unitA} — Rp {priceA}
Product B ({storeB}): "{nameB}" — {unitB} — Rp {priceB}

Rules:
- SAME: same brand, same variant, same (or very close) size
- DIFFERENT: different brand, different variant, OR clearly different size (e.g. 85g vs 250g)
- OCR spelling typos do NOT make products different
- Different pack sizes are DIFFERENT even if per-unit price is similar

${AI_PRICE_INSTRUCTION}

Reply with exactly one word: YES or NO`

/**
 * Prompt identity (pipeline #83): which verifier prompt produced a run's
 * decisions. The prompt has materially different versions — v1 split
 * objectively-identical products on large price gaps, v2 (#80) carries the
 * instruction that stops it — so a deploy changes verdicts, and before this
 * identity a night's decisions could not be attributed to a prompt from the
 * run history. It now rides the run report's `ai.verifierPrompt` next to
 * `ai.usage`, which is what makes #80's falsifier ("did over-merge start?")
 * evaluable across a deploy.
 *
 * These are committed LITERALS, not a runtime digest of today's text: the
 * report must name the prompt the build was measured with, and a literal is
 * what lets `VERIFIER_PROMPT_HASH` be pinned per version. `verify.test.ts`
 * asserts `sha256(AI_PROMPT_TEMPLATE) === VERIFIER_PROMPT_HASH`, so editing
 * the prompt without bumping the identity fails the suite instead of
 * silently re-labeling new rows with the old identity.
 *
 * The bench (`scripts/bench/verifier.ts`) imports these three values, so the
 * vocabulary exists once: the bench's v1-vs-v2 registry still pins every
 * historical identity, while its `production-gemini` arm reads the CURRENT
 * one from here.
 */
export const VERIFIER_PROMPT_VERSION = 2

/** Stable id for the pair-question template (also the bench's `production-gemini` id). */
export const VERIFIER_PROMPT_ID = 'ocr.verifier.ai_prompt_template'

/**
 * `sha256(AI_PROMPT_TEMPLATE)` as BARE lowercase hex. The contract's
 * `ai.verifierPrompt.sha256` is `/^[0-9a-f]{64}$/` — the bench's `sha256:`
 * display prefix is a store-format concern and is re-added only inside the
 * bench, never on the wire.
 */
export const VERIFIER_PROMPT_HASH =
  '01274416be4f0f03241df30a4cec72290297750f34c1001d5c691e908fb5baae'

/**
 * The report's `ai.verifierPrompt` value — the three identity fields exactly
 * as the run report sends them, defined next to the prompt they describe so
 * the report site has nothing to assemble or translate. Readonly so a
 * consumer cannot mutate the run's identity in place.
 *
 * Typed as the contract's own `RunVerifierPrompt` rather than a hand-written
 * copy (the `StoreFailure` precedent in status/failures.ts): the value that is
 * posted must BE a wire shape, so a field this producer grows that the strict
 * schema does not carry is a compile error here instead of a 400 that costs the
 * whole run report — the failure mode the additive-strict contract is built to
 * avoid.
 */
export const VERIFIER_PROMPT_IDENTITY: Readonly<RunVerifierPrompt> = {
  version: VERIFIER_PROMPT_VERSION,
  id: VERIFIER_PROMPT_ID,
  sha256: VERIFIER_PROMPT_HASH,
}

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
  /** Chat calls actually made (ladder retries included). */
  readonly calls: number
  /** 503 UNAVAILABLE responses seen across all attempts — the storm metric. */
  readonly saturationErrors: number
  /**
   * Wall-clock this sweep actually spent, measured from its own start to the
   * outcome (issue #418: the number the run-level budget is spent against —
   * since issue #159 the matcher folds it into MatchStats.verifierMs and the
   * next phase's allowance is what is LEFT of it).
   */
  readonly elapsedMs: number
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
    elapsedMs: 0,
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
 * ladder (withQuotaPolicy `isFatal`) to stop the whole sweep — remaining
 * pairs degrade to null.
 */
export class VerifierBudgetExhausted extends Data.TaggedError('VerifierBudgetExhausted')<{
  message: string
}> {}

export interface VerifyOptions {
  apiKey?: string
  /** The single verifier model id (no fallback chain — fail closed). */
  model: string
  /** Extra attempts after the first per pair (quota-aware policy). */
  retries?: number
  client?: ChatClient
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
   * (ladder spent, no fallback left) skip the remaining sweep. A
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
  /**
   * Usage accounting: one callback per billable reply, so the run can report
   * verifier tokens and cost (owner decision 2026-11-08).
   */
  onUsage?: (usage: OpenRouterUsage) => void
}

/**
 * The verifier's reply → YES | NO | null. Exported (not copied) so the shadow
 * benchmark derives its verdict with the SAME parser the production sweep uses;
 * a prompt/parser change moves both together. Pure: no clock, no I/O.
 */
export function parseVerifyAnswer(text: string | undefined | null): 'YES' | 'NO' | null {
  const reply = (text ?? '').trim().toUpperCase()
  if (reply.includes('YES')) return 'YES'
  if (reply.includes('NO')) return 'NO'
  return null
}

/**
 * Send pairs through OpenRouter for binary verification. One chat call per
 * pair, retried transiently ON THE SAME model id (no fallback chain — the
 * owner's fail-closed rule). A pair that still fails yields null and the sweep
 * continues (counting toward the breaker). Every attempt is metered against
 * the per-run budget (issue #418): once the call or wall-clock budget is hit,
 * the sweep stops and remaining pairs report null — flagged for review, never
 * guessed. Quota exhaustion (a spent cap or OpenRouter's 402 out-of-credit) is
 * handled internally (`quotaExhausted: true`); the only failure that escapes
 * is a missing API key, surfaced up front exactly as the retired SDK bootstrap
 * did.
 */
export function verifyPairs(
  pairs: VerifyPair[],
  options: VerifyOptions
): Effect.Effect<VerifyOutcome, VerifierError> {
  // The client is built lazily: a run with no ambiguous pairs makes no
  // verifier calls, and an injected test double needs no key. A MISSING key
  // still fails the whole sweep up front (the pre-migration bootstrap
  // contract: the matcher logs "verifier unavailable" and keeps every pair
  // flagged) instead of walking 111 pairs into a dead client and tripping the
  // breaker on a configuration problem.
  let client = options.client
  const resolveClient = (): Effect.Effect<ChatClient, VerifierError> =>
    Effect.suspend(() => {
      if (client) return Effect.succeed(client)
      if (!resolveOpenRouterKey(options.apiKey)) {
        return Effect.fail(
          new VerifierError({ message: 'OPEN_ROUTER_KEY not set (or pass options.apiKey)' })
        )
      }
      // The per-attempt ladder below owns retry (and meters every attempt
      // against the #418 budget), so the client makes exactly one HTTP call
      // per attempt.
      client = createOpenRouterClient({
        apiKey: options.apiKey,
        sleep: options.sleep,
        log: options.log,
        retries: 0,
      })
      return Effect.succeed(client)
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
  // escapes verifyOne so the sweep can count it as a failed pair (the
  // text-based classifiers see through the wrapper verbatim).
  const verifyOne = (
    pair: VerifyPair,
    activeClient: ChatClient,
    model: string
  ): Effect.Effect<
    'YES' | 'NO' | null,
    QuotaExhausted | VerifierBudgetExhausted | VerifierError | OpenRouterError
  > =>
    withQuotaPolicy(
      Effect.suspend(
        (): Effect.Effect<
          { text: string; usage: OpenRouterUsage },
          QuotaExhausted | VerifierBudgetExhausted | VerifierError | OpenRouterError
        > => {
          // Metered before every attempt: withQuotaPolicy retries re-enter
          // this suspend, so each chat call counts toward the budget exactly
          // once.
          const blocked = budget.blocked()
          if (blocked) return Effect.fail(blocked)
          budget.calls += 1
          return activeClient
            .chat({
              model,
              text: buildVerifyPrompt(pair),
              // Issue #373 review item 1: the verifier is a binary YES/NO
              // decision — the same explicit temperature/seed as the OCR
              // stage (one builder, so the record cannot drift).
              ...deterministicConfig(),
            })
            .pipe(
              Effect.mapError((error) => {
                // Count a relayed 503 once per attempt (the storm metric).
                if (isSaturationError(error)) budget.saturationErrors += 1
                return classifyQuotaError(error) ?? error
              })
            )
        }
      ),
      {
        retries: options.retries ?? 3,
        context: 'ai_verifier',
        sleep: options.sleep,
        log: options.log,
        backoffCapMs: VERIFIER_BACKOFF_CAP_MS,
        jitter,
        // The budget stops the whole sweep — never retried. Permanent 4xx
        // (a bad key, an out-of-credit 402 that survived the quota mapping, a
        // dead model id) fail fast as well.
        isFatal: (error) => error instanceof VerifierBudgetExhausted || isOpenRouterFatal(error),
      }
    ).pipe(
      Effect.map((response) => {
        // A billable reply: meter it even when the text is unparseable — the
        // call was paid for either way.
        options.onUsage?.(response.usage)
        return parseVerifyAnswer(response.text)
      })
    )

  const outcome = (quotaExhausted: boolean): VerifyOutcome => ({
    answers,
    quotaExhausted,
    metrics: {
      calls: budget.calls,
      saturationErrors: budget.saturationErrors,
      // The sweep's OWN wall time — the spend the run-level budget accumulates
      // across phases (never the run's age: the time between phases belongs to
      // scraping, not to the verifier).
      elapsedMs: now() - startedAt,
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
      const answer = yield* verifyOne(pair, activeClient, options.model).pipe(
        // Transient errors that outlived the ladder leave the pair
        // unverifiable (null) — the matcher keeps the pair and flags it for
        // review, exactly like haqita's _verify_one_pair returning None.
        // The flag distinguishes an error-degraded pair (breaker input)
        // from an unparseable reply (the model is alive); the budget error
        // is deliberately NOT caught — it stops the sweep at the catchTag.
        Effect.catchIf(
          (error): error is VerifierError | OpenRouterError =>
            error instanceof VerifierError || error instanceof OpenRouterError,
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
    // Daily quota on the single model stops the sweep: remaining pairs get null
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
