// The product-name decision client (issue #373; wire moved to OpenRouter's
// decisions API): POST {state: [<product name>], model, questions:{kategori}}
// to https://openrouter.ai/api/alpha/decisions; the answer rides
// answers.kategori.{choice,confidence}. The key is OPEN_ROUTER_KEY
// (provisioned box-side; never read here in tests — the client is always
// injected). Failures are TYPED and the client never throws: the categorizer
// degrades to the sealed rules head, publishing never blocks.
//
// The default model is `perplexity/pplx-decider-v1.2`, chosen on the owner's
// rule "if quality is similar, choose the cheaper" after the #48 benchmark
// (200 real catalog names, 3 arms, 600 calls): 2.9x cheaper than
// `~typesafe/jev-latest` ($0.0371 vs $0.1085 per 1,000 decisions), mean
// confidence 0.838 vs 0.867, p50 934 ms vs 651 ms, and 97.5% agreement at the
// operating point (both confidence >= 0.60). `~typesafe/jev-latest` stays the
// documented alternative; either is selectable at run time with DECISION_MODEL.
//
// The wire differs from the retired direct-typesafe contract in two ways:
// `state` is an ARRAY of strings, and `criteria` is a RECORD keyed by the
// allowed choice (the taxonomy's slug → sealed text) instead of the old
// `- slug: text` string. The response is a superset: `model`, `provider` and
// `id` are ignored; `answers.kategori.choice/confidence` are read, and the
// `usage` block is read for the run's cost accounting (issue #537). An alias
// model id (`~typesafe/jev-latest`, the alternative) resolves server-side —
// the response's `model` names the concrete build.

import { Data, Effect } from 'effect'

import { kategoriQuestion } from './taxonomy.js'
import { isPermanentClientStatus, withRetries } from '../util/retry.js'
import { NO_USAGE, type OpenRouterUsage } from '../util/openrouter.js'

export const DECISION_URL = 'https://openrouter.ai/api/alpha/decisions'

/**
 * The default model (RumaQ-pipeline#48 benchmark). `~typesafe/jev-latest` is
 * the documented alternative — both are one OpenRouter model id, selectable
 * with the `DECISION_MODEL` env var or `options.model`.
 */
export const DECISION_MODEL = 'perplexity/pplx-decider-v1.2'

/**
 * A model id counts only when it has non-whitespace content. An empty
 * `DECISION_MODEL=` line (systemd EnvironmentFile sets it to "") means
 * "unset", not "send the empty model": the endpoint rejects that with a 400
 * on every call, so a typo would silently degrade the whole run to rules.
 */
function nonBlankModel(value: string | undefined): string | undefined {
  const trimmed = value?.trim()
  return trimmed ? trimmed : undefined
}

/** The effective model: explicit override > `DECISION_MODEL` env > default. */
export function resolveDecisionModel(override?: string): string {
  return nonBlankModel(override) ?? nonBlankModel(process.env.DECISION_MODEL) ?? DECISION_MODEL
}

/** Per-attempt timeout (#48 p50 934 ms, pplx arm — 10 s is generous slack). */
export const DEFAULT_DECISION_TIMEOUT_MS = 10_000

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>

/**
 * Anything the decision round trip can fail with, typed for the categorizer.
 *
 * Issue #537: `usage` rides the FAILURE channel too. A 2xx the provider billed
 * for can still fail here (the body's answer is unparseable, so the
 * categorizer degrades to rules) — the money was still spent, so the run's
 * `ai.usage.decision` must record it. Absent when nothing billable happened
 * (a missing key, a 429/5xx attempt that never got a 2xx, a transport error).
 */
export class DecisionError extends Data.TaggedError('DecisionError')<{
  message: string
  usage?: OpenRouterUsage
}> {}

/** Structural client — tests inject a stub; prod resolves OPEN_ROUTER_KEY. */
export interface DecisionClient {
  classify(name: string): Effect.Effect<DecisionAnswer, DecisionError>
}

export interface DecisionAnswer {
  choice: string
  confidence: number
  /**
   * Issue #537: the provider's usage for this billable reply — what
   * `ai.usage.decision` adds up. Zeros with `cost: null` when the response
   * carried no usage block (NO_USAGE), exactly like the chat wire's path.
   */
  usage: OpenRouterUsage
}

interface DecisionsResponse {
  answers?: Record<
    string,
    {
      type?: unknown
      choice?: unknown
      confidence?: unknown
      probabilities?: Record<string, unknown>
    }
  >
}

export interface DecisionOptions {
  apiKey?: string
  url?: string
  model?: string
  fetch?: FetchLike
  /** Per-attempt timeout. */
  timeoutMs?: number
  /** Extra attempts after the first — sealed contract: 1 retry on 429/5xx. */
  retries?: number
  backoffMs?: number
  sleep?: (ms: number) => Promise<void>
  log?: (message: string) => void
}

function parseAnswer(body: unknown): Omit<DecisionAnswer, 'usage'> {
  const answers = (body as DecisionsResponse | null)?.answers?.kategori
  const choice = typeof answers?.choice === 'string' ? answers.choice : undefined
  const confidence = typeof answers?.confidence === 'number' ? answers.confidence : undefined
  if (!choice || confidence === undefined) {
    throw new Error(
      `decision answer missing kategori choice/confidence: ${JSON.stringify(body).slice(0, 200)}`
    )
  }
  return { choice, confidence }
}

function finiteOrZero(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

/**
 * The `usage` block of a decisions reply, normalised to the pipeline's
 * OpenRouterUsage (issue #537). This wire names the token counts differently
 * from the chat-completions wire the other stages ride (`input_tokens` /
 * `output_tokens` here, `prompt_tokens` / `completion_tokens` there — the
 * benchmark's captured envelopes, scripts/decision-bench/payload.ts), so the
 * mapping lives next to the wire it belongs to rather than in a shared parser
 * that would read zeros off the wrong keys.
 *
 * `cost` stays null when the response carried no cost (never fabricate 0: a
 * missing cost is exactly what the stage aggregate's `costMissing` counter
 * exists to surface), and a missing usage block is NO_USAGE — a billable reply
 * with nothing reported still counts as a call with an unreported cost.
 */
export function parseDecisionUsage(body: unknown): OpenRouterUsage {
  const usage = (body as { usage?: { cost?: unknown } & Record<string, unknown> } | null)?.usage
  if (typeof usage !== 'object' || usage === null) return NO_USAGE
  return {
    promptTokens: finiteOrZero(usage.input_tokens),
    completionTokens: finiteOrZero(usage.output_tokens),
    cost: typeof usage.cost === 'number' && Number.isFinite(usage.cost) ? usage.cost : null,
  }
}

/**
 * The production decision client. One POST per name; the 1-retry contract
 * covers 429 and 5xx only (a 4xx like 401/400 can never succeed on retry —
 * same fatal classification as the publish client's). Failures resolve to a
 * typed DecisionError through the returned Effect; classify(name) itself never
 * throws for expected conditions — the caller catches and falls back to rules.
 */
export function createDecisionClient(options: DecisionOptions = {}): DecisionClient {
  const fetchFn = options.fetch ?? fetch
  const url = options.url ?? DECISION_URL
  const model = resolveDecisionModel(options.model)
  const timeoutMs = options.timeoutMs ?? DEFAULT_DECISION_TIMEOUT_MS
  const retries = options.retries ?? 1
  const backoffMs = options.backoffMs ?? 1000
  const sleep = options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)))
  const log = options.log ?? (() => {})

  const resolveApiKey = () => options.apiKey ?? process.env.OPEN_ROUTER_KEY

  return {
    classify(name: string): Effect.Effect<DecisionAnswer, DecisionError> {
      return Effect.suspend(() => {
        const apiKey = resolveApiKey()
        if (!apiKey) {
          return Effect.fail(
            new DecisionError({ message: 'OPEN_ROUTER_KEY not set (or pass options.apiKey)' })
          )
        }
        const body = JSON.stringify({
          state: [name],
          model,
          questions: kategoriQuestion(),
        })
        return withRetries(
          Effect.tryPromise({
            try: () =>
              fetchFn(url, {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  Authorization: `Bearer ${apiKey}`,
                },
                body,
                signal: AbortSignal.timeout(timeoutMs),
              }),
            catch: (cause: unknown) =>
              new DecisionRetryableError({
                message: `decision request failed: ${cause instanceof Error ? cause.message : String(cause)}`,
              }),
          }).pipe(
            Effect.flatMap((response) => {
              if (!response.ok) {
                const status = response.status
                const message = `decision endpoint returned HTTP ${status}`
                // 429/5xx are the sealed retryable set; a 4xx like 401/400
                // can never succeed on retry — fail now (as the fatal
                // DecisionError).
                return Effect.fail(
                  isPermanentClientStatus(status)
                    ? new DecisionError({ message })
                    : new DecisionRetryableError({ message })
                )
              }
              return Effect.tryPromise({
                try: () => response.json() as Promise<unknown>,
                catch: (cause: unknown) =>
                  // Parse failures are fatal — the same body never parses
                  // better on a retry.
                  new DecisionError({
                    message: `decision response parse failed: ${cause instanceof Error ? cause.message : String(cause)}`,
                  }),
              }).pipe(
                Effect.flatMap((parsed) => {
                  // Issue #537: read the usage FIRST, on the billable 2xx —
                  // an answer this run cannot use (an unparseable body) was
                  // still paid for, so it rides the failure channel's
                  // `usage` rather than vanishing with the error.
                  const usage = parseDecisionUsage(parsed)
                  return Effect.try({
                    try: () => parseAnswer(parsed),
                    catch: (cause: unknown) =>
                      new DecisionError({
                        message: cause instanceof Error ? cause.message : String(cause),
                        usage,
                      }),
                  }).pipe(Effect.map((answer): DecisionAnswer => ({ ...answer, usage })))
                })
              )
            })
          ),
          {
            retries,
            backoffMs,
            sleep,
            log,
            context: 'decision',
            // Only the retryable marker (429/5xx + transport) earns the one
            // sealed retry; everything else fails immediately.
            isFatal: (error) => !(error instanceof DecisionRetryableError),
          }
        ).pipe(
          // isFatal above guarantees a DecisionRetryableError can never escape
          // (it is always consumed by the one retry) — this normalizer only
          // makes that invariant visible to the type channel.
          Effect.mapError((error) =>
            error instanceof DecisionError ? error : new DecisionError({ message: error.message })
          )
        )
      })
    },
  }
}

/** Internal marker: a retryable decision failure (429/5xx — the sealed 1-retry set). */
export class DecisionRetryableError extends Data.TaggedError('DecisionRetryableError')<{
  message: string
}> {}
