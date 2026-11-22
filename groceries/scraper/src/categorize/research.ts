// The search-grounded category research client (pipeline #177): the
// categorizer's SECOND pass for the names the first pass flagged (low
// confidence, a rules↔model disagreement) or could not answer at all (no
// rules hit, no decision answer). One bounded chat-completions call per name
// with OpenRouter's web plugin attached (`plugins: [{id: 'web'}]`, the
// explicit form of the `:online` suffix): the model researches the product
// online to identify what it actually is, then classifies it into exactly one
// sealed bucket. The bucket text is the sealed CRITERIA map verbatim
// (imported, never copied — the same seal the decisions wire rides).
//
// The same posture as decision.ts: typed errors, the client never throws for
// expected conditions, ONE sealed retry on the 429/5xx/transport set (the
// chat transport's default ladder), and a failure never blocks publishing —
// the categorizer leaves the first pass's answer untouched.
//
// The default model is `deepseek/deepseek-v4.1-flash` (owner decision,
// pipeline #177): a cheap chat model is enough because the WORK here is the
// server-side web search, not the weights. `CATEGORY_RESEARCH_MODEL` selects
// another id.
//
// Usage (the #537 rule): read FIRST on the billable 2xx — a reply this pass
// cannot use (an unparseable body, an out-of-domain choice) was still paid
// for, so the usage rides both the answer and the typed failure and the
// caller meters either into `ai.usage.research`.

import { Data, Effect } from 'effect'

import { deterministicConfig } from '../ocr/generation.js'
import { createOpenRouterClient, type FetchLike, type OpenRouterUsage } from '../util/openrouter.js'
import { BUCKETS, CRITERIA } from './taxonomy.js'

/** The default research model (pipeline #177 owner decision). */
export const CATEGORY_RESEARCH_MODEL = 'deepseek/deepseek-v4.1-flash'

/**
 * The confidence a researched answer must reach to clear its flag (#177 owner
 * decision): at or above this the researched category publishes UNFLAGGED (no
 * review pair), below it the researched category publishes with the flag
 * riding exactly as before. Pinned by test, the REVIEW_AUTO_MIN_CONFIDENCE
 * style: 0.95 is "the web pass is sure" — an answer that sure replaces a human
 * look, anything less does not.
 */
export const RESEARCH_FLAG_FLOOR = 0.95

/** Research calls in flight budget per run when nothing overrides it (#177). */
export const CATEGORY_RESEARCH_MAX_CALLS_DEFAULT = 40

/**
 * Per-attempt timeout. THREE times the decisions wire's 10 s: the model turns
 * one or more web searches before it answers, and a 10 s cut would trade real
 * answers for timeouts on exactly the hard names this pass exists for. The
 * pass's wall time is bounded by the per-run call cap and the
 * consecutive-failure breaker in classify.ts, not by a short timeout.
 */
export const DEFAULT_RESEARCH_TIMEOUT_MS = 30_000

/**
 * A model id counts only when it has non-whitespace content. An empty
 * `CATEGORY_RESEARCH_MODEL=` line (systemd EnvironmentFile sets it to "")
 * means "unset", not "send the empty model": the endpoint rejects that with a
 * 400 on every call, so a typo would silently disable the whole pass (the
 * decision wire's `nonBlankModel` rule).
 */
function nonBlankModel(value: string | undefined): string | undefined {
  const trimmed = value?.trim()
  return trimmed ? trimmed : undefined
}

/** The effective model: explicit override > `CATEGORY_RESEARCH_MODEL` env > default. */
export function resolveResearchModel(override?: string): string {
  return (
    nonBlankModel(override) ??
    nonBlankModel(process.env.CATEGORY_RESEARCH_MODEL) ??
    CATEGORY_RESEARCH_MODEL
  )
}

/**
 * The effective per-run call cap: explicit override > `CATEGORY_RESEARCH_MAX_CALLS`
 * env > the default. A blank, absent or non-numeric value means the default
 * (the `resolveClassifyConcurrency` convention: a box that exports a typo must
 * not disable or unbound the pass); a numeric value is floored at 0 — 0 is the
 * operator's off lever (the pass makes no calls), and there is no ceiling
 * because the cap is already bounded by the flagged-name count and the
 * consecutive-failure breaker.
 */
export function resolveResearchMaxCalls(override?: number): number {
  const raw = override ?? Number.parseInt(process.env.CATEGORY_RESEARCH_MAX_CALLS ?? '', 10)
  const value = Number.isFinite(raw) ? Math.trunc(raw) : CATEGORY_RESEARCH_MAX_CALLS_DEFAULT
  return Math.max(0, value)
}

/**
 * Anything the research round trip can fail with, typed for the categorizer.
 * `usage` rides the failure too when the provider answered and charged (the
 * same shape DecisionError carries): a 2xx whose reply this pass cannot use
 * was still spent, and `ai.usage.research` must record it.
 */
export class ResearchError extends Data.TaggedError('ResearchError')<{
  message: string
  usage?: OpenRouterUsage
}> {}

/** The one name a research call answers. */
export interface ResearchState {
  name: string
  /** The OCR'd brand, when the extractor read one (null when it did not). */
  brand: string | null
  /** The store the sighting came from — a hint, never part of the answer. */
  store?: string
}

export interface ResearchAnswer {
  choice: string
  confidence: number
  /**
   * The provider's usage for this billable reply — what `ai.usage.research`
   * adds up. Zeros with `cost: null` when the response carried no usage block,
   * exactly like the other chat stages.
   */
  usage: OpenRouterUsage
}

/** Structural client — tests inject a stub; prod resolves OPEN_ROUTER_KEY. */
export interface ResearchClient {
  research(state: ResearchState): Effect.Effect<ResearchAnswer, ResearchError>
}

export interface ResearchOptions {
  apiKey?: string
  baseUrl?: string
  model?: string
  fetch?: FetchLike
  /** Per-attempt timeout (30 s: web search is slower than the 10 s decisions call). */
  timeoutMs?: number
  /** Extra attempts after the first — the transport's sealed retryable set. */
  retries?: number
  backoffMs?: number
  sleep?: (ms: number) => Promise<void>
  log?: (message: string) => void
}

/**
 * The research prompt (English, the verifier's register): state, the task,
 * the sealed bucket text verbatim, and the answer shape. The criteria are the
 * sealed CRITERIA map in declaration order — the model's choice vocabulary IS
 * the bucket list, so an answer can be membership-checked without parsing prose.
 */
export function buildResearchPrompt(state: ResearchState): string {
  const lines = [
    'You are classifying a grocery product from an Indonesian supermarket brochure.',
    'The name alone is ambiguous. Research this product online to identify what it actually is, then classify it into exactly one bucket below.',
    '',
    `Product name: ${state.name}`,
    state.brand ? `Brand: ${state.brand}` : null,
    state.store ? `Store: ${state.store}` : null,
    '',
    'Buckets (choose exactly one slug):',
    ...BUCKETS.map((slug) => `- ${slug}: ${CRITERIA[slug]}`),
    '',
    'Reply ONLY JSON: {"choice":"<bucket-slug>","confidence":<0..1>}',
  ]
  return lines.filter((line) => line !== null).join('\n')
}

/**
 * Parse the reply into a research answer. A choice outside the sealed 49
 * buckets is not an answer (issue #373's domain rule — a guessed bucket must
 * never ride the payload), and a missing or non-finite confidence cannot ride
 * the flag policy. Both fail the call; the caller keeps today's answer. A
 * finite confidence clamps into [0, 1].
 */
function parseResearchAnswer(text: string): { choice: string; confidence: number } {
  // Reply-ONLY-JSON is instructed, but a model that fences its reply anyway
  // still answered: parse the fenced block before giving up on a paid reply.
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)\s*```/)
  const raw = (fenced ? fenced[1] : text).trim()
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error(`research answer is not JSON: ${JSON.stringify(text.slice(0, 200))}`)
  }
  const body = parsed as { choice?: unknown; confidence?: unknown }
  const choice = typeof body.choice === 'string' ? body.choice : undefined
  if (choice === undefined || !BUCKETS.includes(choice)) {
    throw new Error(`research answer is not a sealed bucket: ${JSON.stringify(text.slice(0, 200))}`)
  }
  const confidence =
    typeof body.confidence === 'number' && Number.isFinite(body.confidence)
      ? body.confidence
      : undefined
  if (confidence === undefined) {
    throw new Error(`research answer missing confidence: ${JSON.stringify(text.slice(0, 200))}`)
  }
  return { choice, confidence: Math.min(1, Math.max(0, confidence)) }
}

/**
 * The production research client. One POST per name on the chat-completions
 * wire with the web plugin attached. The 1-retry contract is the transport's
 * sealed retryable set, not 429/5xx alone: 429/5xx (408/425 included) plus
 * transport failures and the timeout class — the issue #190 body-read timeout
 * included, because research rides the same util/openrouter.ts client whose
 * body-read catch classifies an abort-cut read retryable. One extra attempt,
 * so a retryable failure costs at most 2 calls (research is the one consumer
 * that keeps the sealed default instead of `retries: 0`); exhaustion still
 * resolves to a typed ResearchError through the returned Effect, and
 * research(state) never throws for expected conditions — the caller keeps
 * the first pass's answer.
 */
export function createResearchClient(options: ResearchOptions = {}): ResearchClient {
  const client = createOpenRouterClient({
    apiKey: options.apiKey,
    baseUrl: options.baseUrl,
    fetch: options.fetch,
    timeoutMs: options.timeoutMs ?? DEFAULT_RESEARCH_TIMEOUT_MS,
    retries: options.retries ?? 1,
    backoffMs: options.backoffMs,
    sleep: options.sleep,
    log: options.log,
  })
  const model = resolveResearchModel(options.model)

  return {
    research(state: ResearchState): Effect.Effect<ResearchAnswer, ResearchError> {
      return client
        .chat({
          model,
          text: buildResearchPrompt(state),
          // The extraction/verifier answer is not creative: the same explicit
          // temperature/seed every other stage pins (one builder, so the
          // record cannot drift).
          ...deterministicConfig(),
          plugins: [{ id: 'web' }],
        })
        .pipe(
          Effect.mapError(
            (error) => new ResearchError({ message: `research request failed: ${error.message}` })
          ),
          Effect.flatMap((response) =>
            Effect.try({
              // Issue #537: read the usage FIRST, on the billable 2xx — an
              // answer this pass cannot use (an unparseable body, an
              // out-of-domain choice) was still paid for, so it rides the
              // failure channel's `usage` rather than vanishing with the error.
              try: () => ({ ...parseResearchAnswer(response.text), usage: response.usage }),
              catch: (cause: unknown) =>
                new ResearchError({
                  message: cause instanceof Error ? cause.message : String(cause),
                  usage: response.usage,
                }),
            })
          )
        )
    },
  }
}
