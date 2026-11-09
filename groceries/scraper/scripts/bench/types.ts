// Shared shapes for the append-only model benchmark (vision + embedding).
// Pure data only: nothing here imports the network, reads env, or touches the
// clock, so every run/report shape is unit-testable offline.
//
// The store's contract is in benchmarks/README.md:
//   - a run file is written once, never rewritten without --force;
//   - a run is comparable to another run only at the same samples version;
//   - the report is derived from committed run files and is never hand-edited.

import type { RejectHistogram } from '../../src/ocr/parse.js'
import type { ChatReasoning } from '../../src/util/openrouter.js'

export type Task = 'vision' | 'embedding'

export const TASKS: readonly Task[] = ['vision', 'embedding']

/**
 * A run's reasoning budget as the CLI, the run-file suffix and the report name
 * it: `off` = `{ max_tokens: 0 }`, `low|medium|high` = `{ effort }`, `default` =
 * the field was not sent (the provider's own budget).
 */
export type ReasoningLabel = 'default' | 'off' | 'low' | 'medium' | 'high'

/** The three frozen sample files, keyed as `version.json.hashes` keys. */
export interface SamplesHashes {
  visionPages: string
  embeddingItems: string
  embeddingEntries: string
}

/** Counts duplicated in the manifest so `status` can print them without parsing. */
export interface SamplesCounts {
  visionPages: number
  embeddingItems: number
  embeddingHardItems: number
  embeddingEntries: number
}

/** `samples/version.json` — the manifest every run records and every report checks. */
export interface SamplesVersionFile {
  version: number
  tasks: Task[]
  hashes: SamplesHashes
  counts: SamplesCounts
  created: string
  /** Provenance of the snapshot the samples were derived from (no secrets). */
  sources?: {
    canonicalIndexVersion?: number
    canonicalIndexFetchedAt?: string
    catalogEntries?: number
  }
}

/** One frozen vision page: the plan entry plus the committed-image identity. */
export interface VisionPageSample {
  /** Stable short id (`p01`…), assigned in sorted page order. */
  id: string
  store: string
  period: string
  filename: string
  /**
   * Repo-relative path of the committed page bytes
   * (`benchmarks/samples/vision/<store>/<period>/<filename>` for v1). A run
   * without `--pages-dir` reads exactly this file.
   */
  path: string
  /** Size of that file in bytes; a cheap truncation check beside the digest. */
  bytes: number
  /** SHA-256 of the page image; every run verifies the bytes against it. */
  sha256: string
}

/** One real catalog name variant scored against the canonical catalog. */
export interface EmbeddingItemSample {
  /** Stable short id (`v001`…), assigned in sorted (entryId, text) order. */
  id: string
  /** The variant spelling as the pipeline observed it. */
  text: string
  /** Canonical product id the entry points at (`embedding-entries.json[].id`). */
  entryId: string
  /** Token Jaccard(variant, canonical name) < 0.7 — the shortfall bucket. */
  hard: boolean
}

/** One canonical product the embedding task scores against. */
export interface EmbeddingEntrySample {
  /** Canonical product id (RumaQ contract). */
  id: string
  name: string
}

/** The loaded sample set: manifest fields plus the parsed arrays. */
export interface Samples {
  version: number
  counts: SamplesCounts
  hashes: SamplesHashes
  created: string
  sources?: SamplesVersionFile['sources']
  /** SHA-256 of `samples/version.json` itself, recorded in every run. */
  manifestHash: string
  pages: VisionPageSample[]
  items: EmbeddingItemSample[]
  entries: EmbeddingEntrySample[]
}

/** What a run records about the sample set it used. */
export interface RunSamplesRef {
  version: number
  /** SHA-256 of `samples/version.json` when the run executed. */
  manifestHash: string
}

/** One billable reply's usage, as the provider reported it. */
export interface UsageRecord {
  promptTokens: number
  completionTokens: number
  /** Provider `usage.cost` in USD; null when the reply carried none. */
  cost: number | null
}

/** Aggregated usage: measured cost only (`costMissing` is never estimated). */
export interface UsageTotals extends UsageRecord {
  cost: number
  /** Calls whose reply carried no `usage.cost`. */
  costMissing: number
}

export interface LatencyTotals {
  p50: number | null
  max: number | null
}

// ---------------------------------------------------------------------------
// Vision run
// ---------------------------------------------------------------------------

/** One page attempt. `ok` is call success; parse/validation defects are separate. */
export interface VisionPageRun {
  id: string
  store: string
  period: string
  filename: string
  /** Digest of the image bytes actually sent (verified against the sample). */
  sha256: string
  ok: boolean
  /** Sanitized failure text for a failed call; null on a billable reply. */
  error: string | null
  /** Rows the model returned, before validation. */
  parsedRows: number
  validRows: number
  /**
   * The publishable rows, name + validated price only. The report's pairwise
   * agreement (normalised-name row pairing, price agreement) is computed from
   * these offline, so a baseline model added later can still be compared
   * without re-running.
   */
  validItems: { name: string; price: number }[]
  /** The reply carried no parseable JSON array (the call was still paid for). */
  invalidJson: boolean
  rejects: RejectHistogram
  usage: UsageRecord
  latencyMs: number
  /**
   * Schema 2 only: the reply text exactly as the provider returned it, so a
   * parser/prompt change can be re-scored offline without re-spending. `null`
   * when no reply text arrived (the call failed) or when it exceeded the
   * raw-reply cap (`RAW_REPLY_MAX_BYTES`, a failed page whose text is dropped);
   * `""` when a paid reply was empty, which production counts as a failed call.
   * Schema-1 runs committed before the capture existed have no such field and
   * cannot be backfilled.
   */
  rawReply?: string | null
}

export interface VisionTotals {
  pages: number
  pagesOk: number
  parsedRows: number
  validRows: number
  invalidJson: number
  /** `rejects.banner_like`: a banner tile rejected as a fake identity. */
  bannerRows: number
  rejects: RejectHistogram
  usage: UsageTotals
  latencyMs: LatencyTotals
}

export interface VisionRun {
  /** 2 adds `rawReply` per page; 1 is the pre-capture shape, still parsed. */
  schema: 1 | 2
  task: 'vision'
  /** The OpenRouter model id, verbatim. */
  model: string
  /** File-name identity; see `modelSlug`. */
  modelSlug: string
  samples: RunSamplesRef
  /** The production prompt identity the run sent (imported, never retyped). */
  prompt: { id: string; hash: string }
  generation: { temperature: number; seed: number }
  /**
   * The reasoning budget this run sent, in the transport's wire shape
   * (`util/openrouter.ts`). Absent means the run sent no `reasoning` field —
   * the provider's default budget, which is what every pre-existing run did.
   */
  reasoning?: ChatReasoning
  /** Local pages root the images were read from (not a secret). */
  pagesDir: string
  startedAt: string
  finishedAt: string
  pages: VisionPageRun[]
  totals: VisionTotals
}

// ---------------------------------------------------------------------------
// Embedding run
// ---------------------------------------------------------------------------

/** One `/embeddings` call. Raw vectors are never written to disk. */
export interface EmbeddingBatchRun {
  /** Zero-based batch index in text order. */
  index: number
  /** Texts in the batch (≤ 100). */
  texts: number
  usage: UsageRecord
  latencyMs: number
}

/**
 * One scored item: the prediction and its similarities, never the vectors.
 *
 * The three similarity fields are the calibration block `bench.sh report`
 * derives the cosine-cutoff sweep from: the bench scores the argmax, while
 * production matches on a cutoff, so the constant in `src/config.ts` is
 * re-derived from the positive side (`trueSimilarity`) and the negative side
 * (`runnerUpSimilarity`), not assumed. All are optional because the field was
 * added after the first committed runs: a pre-calibration file carries the
 * top-1 score as `similarity` and no pair, and must keep parsing.
 */
export interface EmbeddingItemRun {
  id: string
  entryId: string
  predictedEntryId: string
  /** Cosine similarity of the top-1 pick (the argmax over the canonical set). */
  top1Similarity?: number
  /** Cosine similarity of the item's TRUE canonical entry — the recall label. */
  trueSimilarity?: number
  /**
   * Best cosine over a WRONG entry: the highest score among entries whose name
   * differs from the true entry's name. A duplicate canonical name is the same
   * product name under another contract id, so it cannot discriminate and is
   * excluded. Null when the entry set carries no other name.
   */
  runnerUpSimilarity?: number | null
  /** Pre-calibration name for `top1Similarity`; no consumer reads it. */
  similarity?: number
  correct: boolean
}

export interface EmbeddingTotals {
  /** Calls made (all succeeded — a failed batch aborts the run). */
  batches: number
  /** Distinct texts embedded (items first, then canonical entries). */
  texts: number
  entries: number
  items: number
  correct: number
  recallAt1: number
  hardItems: number
  hardCorrect: number
  hardRecallAt1: number
  usage: UsageTotals
  latencyMs: LatencyTotals
}

export interface EmbeddingRun {
  schema: 1
  task: 'embedding'
  model: string
  modelSlug: string
  samples: RunSamplesRef
  /** Texts per call; the API ceiling this bench pins. */
  batchSize: number
  startedAt: string
  finishedAt: string
  batches: EmbeddingBatchRun[]
  items: EmbeddingItemRun[]
  totals: EmbeddingTotals
}

export type BenchRun = VisionRun | EmbeddingRun
