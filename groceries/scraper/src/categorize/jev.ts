// Jev classification client (issue #373, probe contract #368 issuecomment
// 6553156255): POST {state, model:"jev-latest", questions:{kategori:{…}}} to
// /v1/systemone; the answer rides answers.kategori.{choice,confidence}. The
// key is JEV_API_KEY (provisioned box-side; never read here in tests — the
// client is always injected). Failures are TYPED and the client never throws:
// the categorizer degrades to the sealed rules head, publishing never blocks.

import { Data, Effect } from 'effect'

import { kategoriQuestion } from './taxonomy.js'
import { isPermanentClientStatus, withRetries } from '../util/retry.js'

export const JEV_URL = 'https://api.typesafe.ai/v1/systemone'
export const JEV_MODEL = 'jev-latest'

/** Per-attempt timeout (probe median 367 ms / max 758 ms — 10 s is slack). */
export const DEFAULT_JEV_TIMEOUT_MS = 10_000

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>

/** Anything the Jev round trip can fail with, typed for the categorizer. */
export class JevError extends Data.TaggedError('JevError')<{ message: string }> {}

/** Structural client — tests inject a stub; prod resolves JEV_API_KEY. */
export interface JevClient {
  classify(name: string): Effect.Effect<JevAnswer, JevError>
}

export interface JevAnswer {
  choice: string
  confidence: number
}

interface SystemOneResponse {
  answers?: Record<string, { choice?: unknown; confidence?: unknown }>
}

export interface JevOptions {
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

function parseAnswer(body: unknown): JevAnswer {
  const answers = (body as SystemOneResponse | null)?.answers?.kategori
  const choice = typeof answers?.choice === 'string' ? answers.choice : undefined
  const confidence = typeof answers?.confidence === 'number' ? answers.confidence : undefined
  if (!choice || confidence === undefined) {
    throw new Error(
      `Jev answer missing kategori choice/confidence: ${JSON.stringify(body).slice(0, 200)}`
    )
  }
  return { choice, confidence }
}

/**
 * The production Jev client. One POST per name; the 1-retry contract covers
 * 429 and 5xx only (a 4xx like 401/400 can never succeed on retry — same
 * fatal classification as the publish client's). Failures resolve to a typed
 * JevError through the returned Effect; classify(name) itself never throws
 * for expected conditions — the caller catches and falls back to rules.
 */
export function createJevClient(options: JevOptions = {}): JevClient {
  const fetchFn = options.fetch ?? fetch
  const url = options.url ?? JEV_URL
  const model = options.model ?? JEV_MODEL
  const timeoutMs = options.timeoutMs ?? DEFAULT_JEV_TIMEOUT_MS
  const retries = options.retries ?? 1
  const backoffMs = options.backoffMs ?? 1000
  const sleep = options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)))
  const log = options.log ?? (() => {})

  const resolveApiKey = () => options.apiKey ?? process.env.JEV_API_KEY

  return {
    classify(name: string): Effect.Effect<JevAnswer, JevError> {
      return Effect.suspend(() => {
        const apiKey = resolveApiKey()
        if (!apiKey) {
          return Effect.fail(
            new JevError({ message: 'JEV_API_KEY not set (or pass options.apiKey)' })
          )
        }
        const body = JSON.stringify({
          state: name,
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
              new JevRetryableError({
                message: `Jev request failed: ${cause instanceof Error ? cause.message : String(cause)}`,
              }),
          }).pipe(
            Effect.flatMap((response) => {
              if (!response.ok) {
                const status = response.status
                const message = `Jev endpoint returned HTTP ${status}`
                // 429/5xx are the sealed retryable set; a 4xx like 401/400
                // can never succeed on retry — fail now (as the fatal
                // JevError).
                return Effect.fail(
                  isPermanentClientStatus(status)
                    ? new JevError({ message })
                    : new JevRetryableError({ message })
                )
              }
              return Effect.tryPromise({
                try: () => response.json() as Promise<unknown>,
                catch: (cause: unknown) =>
                  // Parse failures are fatal — the same body never parses
                  // better on a retry.
                  new JevError({
                    message: `Jev response parse failed: ${cause instanceof Error ? cause.message : String(cause)}`,
                  }),
              }).pipe(
                Effect.flatMap((parsed) =>
                  Effect.try({
                    try: () => parseAnswer(parsed),
                    catch: (cause: unknown) =>
                      new JevError({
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
            context: 'jev',
            // Only the retryable marker (429/5xx + transport) earns the one
            // sealed retry; everything else fails immediately.
            isFatal: (error) => !(error instanceof JevRetryableError),
          }
        ).pipe(
          // isFatal above guarantees a JevRetryableError can never escape
          // (it is always consumed by the one retry) — this normalizer only
          // makes that invariant visible to the type channel.
          Effect.mapError((error) =>
            error instanceof JevError ? error : new JevError({ message: error.message })
          )
        )
      })
    },
  }
}

/** Internal marker: a retryable Jev failure (429/5xx — the sealed 1-retry set). */
export class JevRetryableError extends Data.TaggedError('JevRetryableError')<{
  message: string
}> {}
