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
// `- slug: text` string. The response is a superset: `usage`, `model`,
// `provider` and `id` are ignored; `answers.kategori.choice/confidence` are
// read. An alias model id (`~typesafe/jev-latest`, the alternative) resolves
// server-side — the response's `model` names the concrete build.

import { Data, Effect } from 'effect'

import { kategoriQuestion } from './taxonomy.js'
import { isPermanentClientStatus, withRetries } from '../util/retry.js'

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

/** Anything the decision round trip can fail with, typed for the categorizer. */
export class DecisionError extends Data.TaggedError('DecisionError')<{ message: string }> {}

/** Structural client — tests inject a stub; prod resolves OPEN_ROUTER_KEY. */
export interface DecisionClient {
  classify(name: string): Effect.Effect<DecisionAnswer, DecisionError>
}

export interface DecisionAnswer {
  choice: string
  confidence: number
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

function parseAnswer(body: unknown): DecisionAnswer {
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
                Effect.flatMap((parsed) =>
                  Effect.try({
                    try: () => parseAnswer(parsed),
                    catch: (cause: unknown) =>
                      new DecisionError({
                        message: cause instanceof Error ? cause.message : String(cause),
                      }),
                  })
                )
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
