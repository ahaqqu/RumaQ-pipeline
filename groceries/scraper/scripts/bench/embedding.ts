// The embedding benchmark task: embed the frozen 82 real catalog variants and
// the 2,032 canonical names in batches of 100 through the production
// `/embeddings` client, then score each variant's TOP-1 pick over the canonical
// set by cosine similarity (the same `cosineSimilarity` the matcher uses).
//
// Raw vectors are never written: the run file keeps the prediction, the three
// similarities and whether it was right. The similarity trio is the cutoff
// calibration — production applies a cosine CUTOFF, not an argmax, so the
// report re-derives the threshold from the positive side (the item's true
// entry) and the negative side (its best wrong entry). A failed batch aborts
// the run before any file exists (a partial vector set cannot be scored; fail
// closed).
//
// Cost note: the per-item cost includes embedding the canonical side. A matching
// benchmark cannot score without it, and 2,032 texts dominate 82 items — the
// report's cost/1,000-items column is "what it costs to score 1,000 items
// against this catalog", not a marginal per-item price.

import { Effect } from 'effect'

import { cosineSimilarity, type EmbeddingClient } from '../../src/match/embedding.js'
import type { EmbedResult } from '../../src/util/openrouter.js'
import { BenchError, loadSamples, modelSlug, sanitizeError } from './store.js'
import { latencyTotals, round6, usageTotals } from './text.js'
import type { EmbeddingBatchRun, EmbeddingItemRun, EmbeddingRun } from './types.js'

/** The API's per-request batch ceiling the pipeline already pins. */
export const EMBEDDING_BATCH_SIZE = 100

export interface EmbeddingRunOptions {
  root: string
  model: string
  client: EmbeddingClient
  /** Monotonic-ish millisecond clock; injectable so tests are not timing-bound. */
  clock?: () => number
  /** Wall clock for the run header; injectable for deterministic tests. */
  now?: () => Date
}

/** Distinct texts in first-seen order: items first, then canonical entries. */
export function planTexts(itemTexts: readonly string[], entryNames: readonly string[]): string[] {
  const seen = new Set<string>()
  const texts: string[] = []
  for (const text of [...itemTexts, ...entryNames]) {
    if (seen.has(text)) continue
    seen.add(text)
    texts.push(text)
  }
  return texts
}

export function plannedBatchCount(textCount: number, batchSize = EMBEDDING_BATCH_SIZE): number {
  return Math.ceil(textCount / batchSize)
}

/**
 * Top-1 canonical entry for one vector. Ties keep the first entry in sample
 * order (name, then id), so the prediction is deterministic for equal scores.
 */
export function topEntry(
  vector: number[],
  entries: readonly { id: string; name: string }[],
  entryVectors: ReadonlyMap<string, number[]>
): { entryId: string; similarity: number } {
  let bestId = entries[0]!.id
  let best = Number.NEGATIVE_INFINITY
  for (const entry of entries) {
    const candidate = entryVectors.get(entry.id)
    if (!candidate) continue
    const similarity = cosineSimilarity(vector, candidate)
    if (similarity > best) {
      best = similarity
      bestId = entry.id
    }
  }
  return { entryId: bestId, similarity: best }
}

/**
 * Best WRONG entry for one vector: the highest cosine over entries whose name
 * differs from the true entry's name. Same-name duplicates (a canonical name
 * that two contract ids share) are the same product, so a cosine of 1.0
 * against one of them is not a false positive the cutoff could suppress — the
 * samples carry such pairs, and counting them would make every negative
 * distribution look like the positive one. Ties keep the first entry in sample
 * order, like `topEntry`. Null when the entry set has no other name.
 */
export function bestWrongEntry(
  vector: number[],
  trueEntry: { id: string; name: string },
  entries: readonly { id: string; name: string }[],
  entryVectors: ReadonlyMap<string, number[]>
): { entryId: string; similarity: number } | null {
  let bestId: string | null = null
  let best = Number.NEGATIVE_INFINITY
  for (const entry of entries) {
    if (entry.id === trueEntry.id || entry.name === trueEntry.name) continue
    const candidate = entryVectors.get(entry.id)
    if (!candidate) continue
    const similarity = cosineSimilarity(vector, candidate)
    if (similarity > best) {
      best = similarity
      bestId = entry.id
    }
  }
  return bestId === null ? null : { entryId: bestId, similarity: best }
}

/**
 * Run the frozen embedding sample once for one model. Returns the run record;
 * the caller owns the write guard and the atomic write. Throws without writing
 * anything when a batch fails or the vectors are unusable.
 */
export async function runEmbedding(options: EmbeddingRunOptions): Promise<EmbeddingRun> {
  const samples = loadSamples(options.root)
  const clock = options.clock ?? (() => performance.now())
  const startedAt = (options.now?.() ?? new Date()).toISOString()

  const texts = planTexts(
    samples.items.map((item) => item.text),
    samples.entries.map((entry) => entry.name)
  )

  const batches: EmbeddingBatchRun[] = []
  const vectors = new Map<string, number[]>()
  let dimension: number | null = null

  for (let start = 0, index = 0; start < texts.length; start += EMBEDDING_BATCH_SIZE, index++) {
    const batch = texts.slice(start, start + EMBEDDING_BATCH_SIZE)
    const started = clock()
    let result: EmbedResult
    try {
      result = await Effect.runPromise(options.client.embed({ model: options.model, input: batch }))
    } catch (error) {
      throw new BenchError(
        `embedding: batch ${index + 1}/${plannedBatchCount(texts.length)} failed for ` +
          `"${options.model}" (${sanitizeError(error)}); no run file written.`
      )
    }
    const latencyMs = Math.max(0, Math.round(clock() - started))
    if (result.vectors.length !== batch.length) {
      throw new BenchError(
        `embedding: batch ${index + 1} asked for ${batch.length} vectors and got ` +
          `${result.vectors.length}; no run file written.`
      )
    }
    for (let offset = 0; offset < batch.length; offset++) {
      const vector = result.vectors[offset]!
      if (!Array.isArray(vector) || vector.length === 0) {
        throw new BenchError(
          `embedding: batch ${index + 1} carried an empty vector; no run written`
        )
      }
      if (dimension === null) dimension = vector.length
      else if (vector.length !== dimension) {
        throw new BenchError(
          `embedding: vector dimensions changed within the run (${dimension} → ${vector.length}); ` +
            'refusing to compare vectors from different spaces.'
        )
      }
      vectors.set(batch[offset]!, vector)
    }
    batches.push({
      index,
      texts: batch.length,
      usage: { ...result.usage },
      latencyMs,
    })
  }

  // topEntry is keyed by ENTRY ID while the embedding map is keyed by the
  // embedded text; build the id-keyed view once (duplicate names share a vector).
  const entryVectors = new Map<string, number[]>()
  for (const entry of samples.entries) {
    const vector = vectors.get(entry.name)
    if (!vector) {
      throw new BenchError(
        `embedding: no vector for canonical entry "${entry.id}" (internal error)`
      )
    }
    entryVectors.set(entry.id, vector)
  }
  const entryById = new Map(samples.entries.map((entry) => [entry.id, entry]))

  const items: EmbeddingItemRun[] = samples.items.map((item) => {
    const vector = vectors.get(item.text)
    if (!vector) {
      throw new BenchError(`embedding: no vector for frozen item "${item.id}" (internal error)`)
    }
    const trueEntry = entryById.get(item.entryId)
    const trueVector = entryVectors.get(item.entryId)
    if (!trueEntry || !trueVector) {
      throw new BenchError(
        `embedding: no canonical entry "${item.entryId}" for frozen item "${item.id}" (internal error)`
      )
    }
    const predicted = topEntry(vector, samples.entries, entryVectors)
    const wrong = bestWrongEntry(vector, trueEntry, samples.entries, entryVectors)
    return {
      id: item.id,
      entryId: item.entryId,
      predictedEntryId: predicted.entryId,
      top1Similarity: round6(predicted.similarity),
      trueSimilarity: round6(cosineSimilarity(vector, trueVector)),
      runnerUpSimilarity: wrong === null ? null : round6(wrong.similarity),
      correct: predicted.entryId === item.entryId,
    }
  })

  const correct = items.filter((item) => item.correct).length
  const hardIds = new Set(samples.items.filter((item) => item.hard).map((item) => item.id))
  const hardItems = items.filter((item) => hardIds.has(item.id))
  const hardCorrect = hardItems.filter((item) => item.correct).length

  return {
    schema: 1,
    task: 'embedding',
    model: options.model,
    modelSlug: modelSlug(options.model),
    samples: { version: samples.version, manifestHash: samples.manifestHash },
    batchSize: EMBEDDING_BATCH_SIZE,
    startedAt,
    finishedAt: (options.now?.() ?? new Date()).toISOString(),
    batches,
    items,
    totals: {
      batches: batches.length,
      texts: texts.length,
      entries: samples.entries.length,
      items: items.length,
      correct,
      recallAt1: items.length === 0 ? 0 : correct / items.length,
      hardItems: hardItems.length,
      hardCorrect,
      hardRecallAt1: hardItems.length === 0 ? 0 : hardCorrect / hardItems.length,
      usage: usageTotals(batches.map((batch) => batch.usage)),
      latencyMs: latencyTotals(batches.map((batch) => batch.latencyMs)),
    },
  }
}
