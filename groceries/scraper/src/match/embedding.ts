// Text embeddings — replaces haqita's sentence-transformers model
// (paraphrase-multilingual-MiniLM-L12-v2) per docs/plan/haqita-integration.md
// §6: no torch on the disk-scarce VPS. Vectors are cached on disk keyed by
// input text so repeat runs (novelty-filtered) cost nothing; a model change
// discards the cache because vectors from different models are incomparable.
//
// Transport moved to OpenRouter's `/embeddings` endpoint (owner decision
// 2026-11-08: one AI access point), but the CACHE IDENTITY DID NOT MOVE. The
// wire id is `google/gemini-embedding-001`; the on-disk cache keeps the bare
// `gemini-embedding-001` model string, because OpenRouter is a pass-through
// for that model, so the existing ~900-vector cache stays valid with no
// re-embedding.
//
// That equality is the one assumption of the migration an offline test cannot
// prove (a dimension check does not: two 3072-d builds are not comparable).
// The post-topup probe in docs/OPENROUTER.md re-checks it against a vector
// already in `embeddings.json` and must print a cosine of >= 0.999 before the
// first nightly; if it does not, the cache has to be rebuilt (see that
// section) rather than compared against a foreign vector space.

import { Data, Effect } from 'effect'

import {
  createOpenRouterClient,
  isOpenRouterFatal,
  type EmbeddingsClient,
  type OpenRouterUsage,
} from '../util/openrouter.js'
import {
  classifyQuotaError,
  errorStatus,
  withQuotaPolicy,
  type QuotaExhausted,
} from '../util/retry.js'

/**
 * The embeddings surface as the matcher needs it. The production client is
 * `util/openrouter.ts`; tests inject a structural double.
 */
export type EmbeddingClient = EmbeddingsClient

/**
 * The cache's model identity for a wire model id. OpenRouter ids carry a
 * provider prefix; Google's embeddings are the one family whose vectors are
 * verified identical through both transports (OpenRouter is a pass-through),
 * so the `google/` prefix is stripped — the 900-vector production cache (keyed
 * `gemini-embedding-001`) keeps hitting. Any other provider prefix stays, so a
 * real model change still discards the cache.
 */
export function embeddingCacheModel(wireModel: string): string {
  const trimmed = wireModel.trim()
  return trimmed.startsWith('google/') ? trimmed.slice('google/'.length) : trimmed
}

export class EmbeddingError extends Data.TaggedError('EmbeddingError')<{
  message: string
}> {}

/** On-disk cache file shape (state dir, embeddings.json). */
export interface EmbeddingCache {
  model: string
  /** input text → vector */
  vectors: Record<string, number[]>
}

export function emptyCache(model: string): EmbeddingCache {
  return { model, vectors: {} }
}

/** Cosine similarity — the only metric the gates need. */
export function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0
  let normA = 0
  let normB = 0
  for (let i = 0; i < a.length && i < b.length; i++) {
    dot += a[i]! * b[i]!
    normA += a[i]! * a[i]!
    normB += b[i]! * b[i]!
  }
  if (normA === 0 || normB === 0) return 0
  return dot / Math.sqrt(normA * normB)
}

export interface EmbedOptions {
  apiKey?: string
  /** The OpenRouter wire model id (e.g. 'google/gemini-embedding-001'). */
  model: string
  /** Extra attempts after the first (quota-aware policy). */
  retries?: number
  client?: EmbeddingClient
  sleep?: (ms: number) => Promise<void>
  log?: (message: string) => void
  /** Usage accounting: token counts and cost per billable batch. */
  onUsage?: (usage: OpenRouterUsage) => void
}

/** Texts per embedContent call — the API's per-request batch ceiling. */
const BATCH_SIZE = 100

/**
 * Wrap a batch failure, preserving the provider's numeric status in the
 * message. The retry ladder classifies on message text, and an OpenRouter
 * body is not guaranteed to spell "429" — without the status a persistent
 * throttle would surface as a generic embedding error (exit 1) instead of
 * quota exhaustion.
 */
function batchFailureMessage(batch: string[], cause: unknown): string {
  const detail = cause instanceof Error ? cause.message : String(cause)
  const status = errorStatus(cause)
  return (
    `Embedding batch failed (${batch.length} texts, first "${batch[0]!.slice(0, 60)}"): ${detail}` +
    (status === undefined ? '' : ` (status ${status})`)
  )
}

/**
 * Embed `texts`, filling cache misses through OpenRouter's batch embeddings
 * endpoint. Cached texts are never re-requested; misses ride batched calls (a
 * cold cache — model bump or fresh box — costs O(catalog/100) round trips,
 * not O(catalog)). Embeddings are a HARD dependency of matching: a provider
 * quota/insufficient-quota response (including OpenRouter's out-of-credit
 * 402) — or a 429 that outlives the bounded retry — fails with
 * `QuotaExhausted`, and any other embedding failure with `EmbeddingError`.
 * The caller must abort the run on both; there is no exact-only fallback
 * (owner directive 2026-11-07: fail the night, re-ingest later — a wrong
 * published row is harder to repair than a missing run).
 */
export function embedNames(
  texts: string[],
  cache: EmbeddingCache,
  options: EmbedOptions
): Effect.Effect<Record<string, number[]>, EmbeddingError | QuotaExhausted> {
  const misses = [...new Set(texts)].filter((text) => !(text in cache.vectors))
  if (misses.length === 0) return Effect.succeed(cache.vectors)

  // The client is built lazily: a run whose items all hit the cache needs no
  // OPEN_ROUTER_KEY. The stage ladder below owns retry (its
  // persistent-429-means-exhaustion rule is what keeps matching fail-closed),
  // so the client makes exactly one HTTP call per attempt.
  let client = options.client
  const resolveClient = (): EmbeddingClient => {
    client ??= createOpenRouterClient({
      apiKey: options.apiKey,
      sleep: options.sleep,
      log: options.log,
      retries: 0,
    })
    return client
  }

  return Effect.gen(function* () {
    const activeClient = resolveClient()
    for (let start = 0; start < misses.length; start += BATCH_SIZE) {
      const batch = misses.slice(start, start + BATCH_SIZE)
      const response = yield* withQuotaPolicy(
        activeClient
          .embed({ model: options.model, input: batch })
          .pipe(
            Effect.mapError(
              (error) =>
                classifyQuotaError(error) ??
                new EmbeddingError({ message: batchFailureMessage(batch, error) })
            )
          ),
        {
          retries: options.retries ?? 2,
          context: 'openrouter_embedding',
          sleep: options.sleep,
          log: options.log,
          // A 429 that survives the bounded retry is exhaustion, not a
          // transient throttle: matching must not proceed without vectors.
          exhaustOnPersistentRateLimit: true,
          // Permanent 4xx (bad key, dead model id) never recover — fail now
          // instead of spending the ladder on them.
          isFatal: isOpenRouterFatal,
        }
      )
      const vectors = response.vectors
      if (vectors.length !== batch.length) {
        return yield* Effect.fail(
          new EmbeddingError({
            message: `Embedding batch returned ${vectors.length} vectors for ${batch.length} texts`,
          })
        )
      }
      // A billable batch: record it before validating shape, so a
      // pathologically-shaped reply still counts against the night's spend.
      options.onUsage?.(response.usage)
      for (let i = 0; i < vectors.length; i++) {
        const values = vectors[i]!
        if (values.length === 0) {
          return yield* Effect.fail(
            new EmbeddingError({
              message: `Empty embedding vector for "${batch[i]!.slice(0, 60)}"`,
            })
          )
        }
        cache.vectors[batch[i]!] = values
      }
    }
    return cache.vectors
  })
}
