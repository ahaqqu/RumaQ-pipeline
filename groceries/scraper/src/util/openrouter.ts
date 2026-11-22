// OpenRouter — the pipeline's single AI access point (owner decision
// 2026-11-08: one billing/topup, even where the chosen models stay Google's).
//
// This module owns the MODEL wire: the chat-completions and embeddings
// endpoints, `OPEN_ROUTER_KEY` resolution, the per-attempt abort timeout, the
// error vocabulary the retry engines already speak, and usage capture (the
// provider's own token counts and the `usage.cost` it reports). These call
// sites never build URLs, headers or request bodies themselves: one transport
// means one place to fix, and one place where "what was sent" is defined.
//
// Scope note: the decisions classifier talks to OpenRouter's separate ALPHA
// endpoint (`/api/alpha/decisions`, a different body and answer shape) and
// keeps its own small client in `categorize/decision.ts`. Folding it onto this
// transport is a worthwhile follow-up (one key resolver, one timeout policy),
// but it is not the same wire and not part of this migration.
//
// Errors are TYPED AND NON-THROWING: every method returns an Effect whose
// failure channel is `OpenRouterError`, never a thrown SDK exception. The
// classification reuses `util/retry.ts` (the same engine the pre-migration
// SDK path used), so the stage policies keep working unchanged:
//   - 429 / every 5xx / 408 / 425 / transport failure / per-attempt timeout /
//     per-attempt BODY-READ timeout (issue #190: the same abort governs the
//     body read, so a slow body fires it after the headers arrived — a
//     transport failure, not the payload problem a complete-but-malformed
//     body is) are `retryable` — the sealed retry set is ONE extra attempt
//     (the default), and a stage with its own ladder opts out with
//     `retries: 0`;
//   - 400 / 401 / 402 / 403 (and every other permanent 4xx) are fatal: they
//     can never succeed on retry, so the ladder fails fast instead of burning
//     a backoff and a second paid call;
//   - 402 (Payment Required: the credit ran out) and a spent-cap 429 are
//     classified as quota exhaustion by `util/retry.ts`, which is what makes
//     the stages' fail-closed paths (per-store isolation / run abort) fire;
//   - a 404 or an invalid-model 400 is model-fatal, so the stage fails the
//     page/store immediately instead of retrying a retired id.
//
// Retry ownership: the pipeline's three stages (OCR, verifier, embeddings)
// each already own an attempt ladder (`withQuotaPolicy` — server retry hints,
// bounded backoff, the verifier's #418 budget metering, embeddings'
// persistent-429-means-exhaustion rule). They construct this client with
// `retries: 0` so an attempt is ONE HTTP call and the ladder's accounting is
// exact; the sealed retry-once default is what every caller without a ladder
// gets.

import { Data, Effect } from 'effect'
import { literal, picklist, safeParse, strictObject, union, type InferOutput } from 'valibot'

import type { FetchLike } from '../fetch/strategy.js'
import { errorStatus, isPermanentClientStatus, withRetries } from './retry.js'

export type { FetchLike }

/** OpenRouter's documented base; `OPENROUTER_BASE_URL` overrides it. */
export const DEFAULT_OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1'

/**
 * Per-attempt abort timeout. A full brochure page at 150 DPI is a slow vision
 * request (the OCR lab's default was 180 s for the same pages); each attempt
 * gets its own abort, so a hung connection can never hold a store's page loop
 * for the life of the run.
 */
export const DEFAULT_OPENROUTER_TIMEOUT_MS = 180_000

/** The sealed retry set: one extra attempt after the first. */
export const DEFAULT_OPENROUTER_RETRIES = 1

/** First backoff step; doubles per attempt through the shared retry engine. */
export const DEFAULT_OPENROUTER_BACKOFF_MS = 1_000

/**
 * The usage every call reports: the provider's token counts plus the
 * provider-computed dollar cost. `cost` is null when the response carried no
 * `usage.cost` (never fabricate 0 — an unreported cost is exactly what the
 * stage aggregates' `costMissing` counter exists to surface).
 */
export interface OpenRouterUsage {
  promptTokens: number
  completionTokens: number
  cost: number | null
}

/** A call that never reached a billable response. */
export const NO_USAGE: OpenRouterUsage = { promptTokens: 0, completionTokens: 0, cost: null }

export interface ChatImage {
  /** e.g. 'image/jpeg' or 'image/png' — the page's sniffed content type. */
  mimeType: string
  /** Raw base64 (no data-URL prefix); the client builds the data URL. */
  base64: string
}

/**
 * The reasoning budget on the chat wire, in OpenRouter's normalised shape
 * (OpenRouter translates `reasoning` into each provider's own thinking
 * control, so one field covers Gemini's thinking budget on the OCR and
 * verifier stages alike):
 *
 *   - `{ max_tokens: 0 }` — do not reason at all;
 *   - `{ effort: 'low' | 'medium' | 'high' }` — bound the thinking budget.
 *
 * Validated by the schema below rather than by hand, because this is a wire
 * shape: the CLI token, the run-file field and the request body must be the
 * same vocabulary, and an effort the provider does not know must fail here
 * (exit 2, zero calls) instead of as a paid 400.
 */
export const chatReasoningSchema = union([
  strictObject({ max_tokens: literal(0) }),
  strictObject({ effort: picklist(['low', 'medium', 'high']) }),
])

export type ChatReasoning = InferOutput<typeof chatReasoningSchema>

/**
 * Validate an untrusted reasoning value (a CLI token, a run-file field).
 * Returns null for anything that is not one of the two documented shapes.
 */
export function parseChatReasoning(value: unknown): ChatReasoning | null {
  const parsed = safeParse(chatReasoningSchema, value)
  return parsed.success ? parsed.output : null
}

export interface ChatRequest {
  /** OpenRouter model id, e.g. 'google/gemini-3.8-flash'. */
  model: string
  /** The user turn's text — the OCR or verifier prompt, verbatim. */
  text: string
  /** The brochure page, attached after the text (the OCR path). */
  image?: ChatImage
  /** Determinism: the production config pins both (util/ocr generation.ts; here the caller). */
  temperature?: number
  seed?: number
  /** Per-request cap on generated tokens; unset means the provider default. */
  maxTokens?: number
  /**
   * Reasoning budget. Unset means the provider default AND no `reasoning` key
   * in the body at all — the body stays byte-identical for every caller that
   * does not opt in (the bench pins those hashes).
   */
  reasoning?: ChatReasoning
  /**
   * OpenRouter plugin attachments, e.g. `[{ id: 'web' }]` for server-side web
   * search (pipeline #177's category research — the explicit form of the
   * `:online` model-id suffix). Unset means no `plugins` key in the body at
   * all, same byte-identical guarantee as `reasoning` above.
   */
  plugins?: { id: string }[]
}

export interface ChatResult {
  /** The assistant reply — '' when the provider returned empty content. */
  text: string
  /** The concrete model build that answered (OpenRouter may route an alias). */
  model: string | null
  finishReason: string | null
  usage: OpenRouterUsage
}

export interface EmbedRequest {
  /** OpenRouter model id, e.g. 'google/gemini-embedding-001'. */
  model: string
  /** The batch, in input order; the result keeps that order. */
  input: string[]
}

export interface EmbedResult {
  /** One vector per input, in input order. */
  vectors: number[][]
  model: string | null
  usage: OpenRouterUsage
}

/**
 * One typed, non-throwing OpenRouter failure. `status` is the HTTP status when
 * the API answered (undefined for transport/timeout/config failures), and
 * `retryable` is the sealed retry set's verdict — the field the retry engine's
 * `isFatal` reads, so a stage ladder never has to re-derive it from text.
 */
export class OpenRouterError extends Data.TaggedError('OpenRouterError')<{
  message: string
  status?: number
  retryable: boolean
}> {}

/** The chat endpoint, as the vision stages see it (injectable for tests). */
export interface ChatClient {
  chat(request: ChatRequest): Effect.Effect<ChatResult, OpenRouterError>
}

/** The embeddings endpoint, as the matcher sees it (injectable for tests). */
export interface EmbeddingsClient {
  embed(request: EmbedRequest): Effect.Effect<EmbedResult, OpenRouterError>
}

/** Both endpoints — what `createOpenRouterClient` returns. */
export interface OpenRouterClient extends ChatClient, EmbeddingsClient {}

export interface OpenRouterOptions {
  /** Key override; defaults to `OPEN_ROUTER_KEY` at call time. */
  apiKey?: string
  /** Base URL override; defaults to `OPENROUTER_BASE_URL` then the constant. */
  baseUrl?: string
  /** Injectable transport (tests inject a fake; production uses global fetch). */
  fetch?: FetchLike
  /** Per-attempt abort timeout. */
  timeoutMs?: number
  /** Extra attempts after the first for the retry set (default 1). */
  retries?: number
  backoffMs?: number
  sleep?: (ms: number) => Promise<void>
  log?: (message: string) => void
}

/**
 * The effective base URL: explicit override > `OPENROUTER_BASE_URL` > the
 * documented default, with trailing slashes trimmed so endpoint paths never
 * double up. A blank env value counts as unset (the systemd `EnvironmentFile`
 * convention: `OPENROUTER_BASE_URL=` means "not configured", not "").
 */
export function resolveOpenRouterBaseUrl(
  override?: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  const trimmed = (override ?? env.OPENROUTER_BASE_URL ?? '').trim()
  return (trimmed || DEFAULT_OPENROUTER_BASE_URL).replace(/\/+$/, '')
}

/**
 * The effective key. Resolution stays per call for the library clients (so a
 * unit test or the OCR lab can construct one without a key), but `runPipeline`
 * preflights this at run start — issue #58, a run that cannot authenticate must
 * fail before its first fetch rather than at the first paid call.
 */
export function resolveOpenRouterKey(
  override?: string,
  env: NodeJS.ProcessEnv = process.env
): string | undefined {
  const trimmed = (override ?? env.OPEN_ROUTER_KEY ?? '').trim()
  return trimmed || undefined
}

/** The sealed retry set: 429, 408, 425 and every 5xx. */
function isRetryableStatus(status: number): boolean {
  return status === 429 || status === 408 || status === 425 || (status >= 500 && status <= 599)
}

/**
 * A stage ladder's fatal test: every permanent 4xx fails fast, and so does any
 * failure the client already marked final (a missing key, a malformed body) —
 * retrying those spends the ladder on an answer that cannot change.
 */
export function isOpenRouterFatal(error: unknown): boolean {
  if (error instanceof OpenRouterError) return !error.retryable
  const status = errorStatus(error)
  return status !== undefined && isPermanentClientStatus(status)
}

function numberOr0(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

/** `usage.cost` as the provider reports it (USD), or null when absent. */
function costOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function parseUsage(raw: unknown): OpenRouterUsage {
  const usage = (raw ?? {}) as { prompt_tokens?: unknown; completion_tokens?: unknown }
  const cost = costOrNull((raw as { cost?: unknown } | null)?.cost)
  return {
    promptTokens: numberOr0(usage.prompt_tokens),
    completionTokens: numberOr0(usage.completion_tokens),
    cost,
  }
}

/**
 * The assistant text of a chat completion. `content` is a string for every
 * provider the pipeline uses; a parts array (some multimodal providers) is
 * joined so the reply is never silently dropped.
 */
function parseChatContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((part) => {
      if (typeof part === 'string') return part
      const text = (part as { text?: unknown } | null)?.text
      return typeof text === 'string' ? text : ''
    })
    .join('')
}

function parseChatBody(body: unknown): ChatResult {
  const parsed = (body ?? {}) as {
    choices?: { message?: { content?: unknown }; finish_reason?: unknown }[]
    model?: unknown
    usage?: unknown
  }
  const choice = parsed.choices?.[0]
  if (!choice) {
    throw new Error(
      `response has no choices: ${JSON.stringify(body).slice(0, 200) || '(empty body)'}`
    )
  }
  return {
    text: parseChatContent(choice.message?.content),
    model: typeof parsed.model === 'string' ? parsed.model : null,
    finishReason: typeof choice.finish_reason === 'string' ? choice.finish_reason : null,
    usage: parseUsage(parsed.usage),
  }
}

/**
 * The embeddings of one batch, restored to input order (the API documents an
 * `index` per element; sorting keeps the caller's text↔vector pairing exact
 * even if a provider returns them out of order).
 */
function parseEmbedBody(body: unknown): {
  vectors: number[][]
  model: string | null
  usage: OpenRouterUsage
} {
  const parsed = (body ?? {}) as {
    data?: { embedding?: unknown; index?: unknown }[]
    model?: unknown
    usage?: unknown
  }
  if (!Array.isArray(parsed.data) || parsed.data.length === 0) {
    throw new Error(
      `response has no data array: ${JSON.stringify(body).slice(0, 200) || '(empty body)'}`
    )
  }
  const ordered = parsed.data
    .map((entry, position) => ({
      index: typeof entry.index === 'number' ? entry.index : position,
      embedding: entry.embedding,
    }))
    .sort((a, b) => a.index - b.index)
  return {
    vectors: ordered.map((entry) => {
      if (
        !Array.isArray(entry.embedding) ||
        entry.embedding.length === 0 ||
        !entry.embedding.every((value) => typeof value === 'number')
      ) {
        throw new Error('response carries an empty or non-numeric embedding')
      }
      return entry.embedding
    }),
    model: typeof parsed.model === 'string' ? parsed.model : null,
    usage: parseUsage(parsed.usage),
  }
}

/** A failed HTTP response, carrying the body excerpt for the message. */
class HttpFailure extends Error {
  constructor(
    readonly status: number,
    readonly excerpt: string
  ) {
    super(`HTTP ${status}${excerpt ? `: ${excerpt}` : ''}`)
    this.name = 'HttpFailure'
  }
}

/**
 * A timeout/abort cause, wherever in the request lifecycle it fired. The Bun
 * shape is empirically confirmed on production Bun 1.4.0: an exhausted
 * `AbortSignal.timeout` on a body read reports "The operation timed out."
 * (name TimeoutError). The Node shape — "The operation was aborted due to
 * timeout" (AbortError) — is unverified for this runtime: production is
 * Bun-only and this box runs nothing else to check against. Detection is
 * name-or-message precisely so the classification does not hinge on either
 * runtime's exact wording, covering both phases (the fetch and the body
 * read, issue #190) the same way.
 */
function isTimeoutCause(cause: unknown): boolean {
  const detail = cause instanceof Error ? cause.message : String(cause)
  const name = cause instanceof Error ? cause.name : ''
  return (
    name === 'TimeoutError' ||
    name === 'AbortError' ||
    /abort(?:ed)?|timed? ?out|timeout/i.test(detail)
  )
}

function failure(context: string, cause: unknown, timeoutMs: number): OpenRouterError {
  if (cause instanceof HttpFailure) {
    return new OpenRouterError({
      message: `OpenRouter ${context} failed (HTTP ${cause.status}${cause.excerpt ? `: ${cause.excerpt}` : ''})`,
      status: cause.status,
      retryable: isRetryableStatus(cause.status),
    })
  }
  const detail = cause instanceof Error ? cause.message : String(cause)
  const timedOut = isTimeoutCause(cause)
  return new OpenRouterError({
    message: timedOut
      ? `OpenRouter ${context} timed out after ${timeoutMs}ms`
      : `OpenRouter ${context} request failed: ${detail}`,
    // A transport failure or a per-attempt timeout is transient by definition
    // (the next attempt gets its own connection and its own abort).
    retryable: true,
  })
}

/** A body excerpt for the message: one line, bounded, no key material. */
function excerpt(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 300)
}

function bodyOf(request: ChatRequest | EmbedRequest, context: 'chat' | 'embedding'): string {
  if (context === 'chat') {
    const chat = request as ChatRequest
    const parts: Record<string, unknown>[] = [{ type: 'text', text: chat.text }]
    if (chat.image) {
      parts.push({
        type: 'image_url',
        image_url: { url: `data:${chat.image.mimeType};base64,${chat.image.base64}` },
      })
    }
    return JSON.stringify({
      model: chat.model,
      messages: [{ role: 'user', content: parts }],
      ...(chat.temperature === undefined ? {} : { temperature: chat.temperature }),
      ...(chat.seed === undefined ? {} : { seed: chat.seed }),
      ...(chat.maxTokens === undefined ? {} : { max_tokens: chat.maxTokens }),
      // Last key and fully omitted when unset: a caller that does not ask for
      // a reasoning budget sends the same bytes it always did.
      ...(chat.reasoning === undefined ? {} : { reasoning: chat.reasoning }),
      ...(chat.plugins === undefined ? {} : { plugins: chat.plugins }),
    })
  }
  const embed = request as EmbedRequest
  return JSON.stringify({ model: embed.model, input: embed.input })
}

/**
 * Build a client against one base URL. Construction is free and key-free —
 * a run that never calls the model never resolves a key.
 */
export function createOpenRouterClient(options: OpenRouterOptions = {}): OpenRouterClient {
  const fetchFn = options.fetch ?? (fetch as FetchLike)
  const baseUrl = resolveOpenRouterBaseUrl(options.baseUrl)
  const timeoutMs = options.timeoutMs ?? DEFAULT_OPENROUTER_TIMEOUT_MS
  const retries = options.retries ?? DEFAULT_OPENROUTER_RETRIES
  const backoffMs = options.backoffMs ?? DEFAULT_OPENROUTER_BACKOFF_MS
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const log = options.log ?? (() => {})

  const send = <A>(
    path: string,
    context: 'chat' | 'embedding',
    request: ChatRequest | EmbedRequest,
    parse: (body: unknown) => A
  ): Effect.Effect<A, OpenRouterError> => {
    const url = `${baseUrl}${path}`
    const body = bodyOf(request, context)
    const attempt = Effect.suspend((): Effect.Effect<A, OpenRouterError> => {
      const apiKey = resolveOpenRouterKey(options.apiKey)
      if (!apiKey) {
        return Effect.fail(
          new OpenRouterError({
            message: 'OPEN_ROUTER_KEY not set (or pass options.apiKey)',
            retryable: false,
          })
        )
      }
      return Effect.tryPromise({
        try: async () => {
          const response = await fetchFn(url, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${apiKey}`,
            },
            body,
            // A FRESH signal per attempt: this attempt's timeout ends at
            // the attempt, never at the whole retry ladder.
            signal: AbortSignal.timeout(timeoutMs),
          })
          if (!response.ok) {
            // The body excerpt names the provider's reason (bad model id,
            // out of credits, rate limited) — read it best-effort so the
            // typed error and the logs stay diagnosable.
            const text = await response.text().catch(() => '')
            throw new HttpFailure(response.status, excerpt(text))
          }
          return response
        },
        catch: (cause: unknown) => failure(context, cause, timeoutMs),
      }).pipe(
        // A body that arrived but is not JSON is a payload problem, not a
        // transport one: fatal, never a second paid call. A body cut WITHOUT
        // an abort — the server closes after the headers, the stream
        // truncates — still surfaces as a parse error and stays fatal
        // (pre-existing): pinned on production Bun 1.4.0, json() rejects it
        // as "Failed to parse JSON" ("socket hang up" likewise), neither
        // wording reads as a timeout. Only an ABORT-classified cut is the
        // opposite (issue #190): the same per-attempt abort governs the body
        // read, so the signal firing mid-body ends the read here — the
        // headers arrived, the body never finished. That is a transport
        // failure by the module's own rule, retryable like every other one
        // (the nightly 2026-11-19 lost a whole superindo store-day to one
        // such timeout being classified fatal and skipping the OCR ladder).
        Effect.flatMap((response) =>
          Effect.tryPromise({
            try: () => response.json() as Promise<unknown>,
            catch: (cause: unknown) =>
              isTimeoutCause(cause)
                ? new OpenRouterError({
                    message: `OpenRouter ${context} response body read timed out after ${timeoutMs}ms`,
                    retryable: true,
                  })
                : new OpenRouterError({
                    message: `OpenRouter ${context} response was not valid JSON: ${
                      cause instanceof Error ? cause.message : String(cause)
                    }`,
                    retryable: false,
                  }),
          })
        ),
        // A body that parses as JSON but not into the documented shape is
        // likewise final.
        Effect.flatMap((parsed) =>
          Effect.try({
            try: () => parse(parsed),
            catch: (cause: unknown) =>
              new OpenRouterError({
                message: `OpenRouter ${context} response parse failed: ${
                  cause instanceof Error ? cause.message : String(cause)
                }`,
                retryable: false,
              }),
          })
        )
      )
    })
    return withRetries(attempt, {
      retries,
      backoffMs,
      sleep,
      log,
      context: `openrouter:${context}`,
      // Only the sealed retry set is retried; everything else is final now.
      isFatal: (error) => !(error instanceof OpenRouterError) || !error.retryable,
    })
  }

  return {
    chat: (request) => send('/chat/completions', 'chat', request, parseChatBody),
    embed: (request) => send('/embeddings', 'embedding', request, parseEmbedBody),
  }
}
