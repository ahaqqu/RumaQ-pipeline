// Shared shapes for the OCR prompt lab (issue #367 follow-up, manual action I).
// Pure data only: nothing here imports the SDK or reads env, so the scorer and
// the sampler are fully testable offline.

import type { RejectHistogram } from '../../src/ocr/parse.js'

/** One stored brochure page, addressed the same way the pipeline stores it. */
export interface PageRef {
  store: string
  /** Compact scrape period (YYYYMMDD) — the images/<period> directory. */
  period: string
  filename: string
  /** Local path to the page image (absolute or relative to the CWD). */
  path: string
}

export type PromptKind = 'current' | 'candidate'
export type ConfigKind = 'default' | 'pinned' | 'candidate'

/**
 * Why one call failed, in the lab's retry vocabulary. Only `unavailable`,
 * `rate_limit`, `timeout` and `network` are transient (worth a retry); the
 * rest are deterministic for this run — `auth` and `bad_request` are operator
 * mistakes, `quota` is a spent cap, and `fatal` covers a dead model or an
 * unrecognised error.
 */
export type CallFailureKind =
  | 'unavailable'
  | 'rate_limit'
  | 'timeout'
  | 'network'
  | 'auth'
  | 'quota'
  | 'bad_request'
  | 'fatal'

/** A lab run plan: the sampled pages plus where they came from. */
export interface LabRunPlan {
  generatedAt: string
  pagesDir: string
  period: string
  stores: string[]
  pages: PageRef[]
}

/** One (page × prompt × generation-config × repeat) cell of the call matrix. */
export interface VariantRef {
  id: string
  prompt: PromptKind
  config: ConfigKind
  repeat: number
}

/** What one variant call actually sends — recorded so a run is reproducible. */
export interface GenerationConfig {
  temperature?: number
  topP?: number
  topK?: number
  seed?: number
  responseMimeType?: string
  responseSchema?: boolean
  /** Gemini 3.x thinking budget; undefined means the provider default. */
  thinkingBudget?: number
}

/** Metadata for one generateContent attempt (never contains credentials). */
export interface CallRecord {
  id: string
  variantId: string
  store: string
  period: string
  filename: string
  model: string
  promptHash: string
  generation: GenerationConfig
  startedAt: string
  latencyMs: number
  ok: boolean
  /**
   * Sends this cell used in the invocation that wrote this record (1 when it
   * never retried). Absent on records written before retries existed.
   */
  attempts?: number
  error?: string
  /** Classified failure when ok is false. Absent on pre-retry records. */
  errorClass?: CallFailureKind
  /** Raw response text path, relative to the run directory. */
  textPath?: string
  /** Provider usage metadata when the SDK reports it. */
  usage?: unknown
}

/** One item as the scorer sees it (valid or rejected). */
export interface ScoredItem {
  name: string
  brand: string | null
  unit: string | null
  price: number | null
  originalPrice: number | null
  promo: string[] | null
  /** The raw price exactly as the model emitted it (before parsing). */
  rawPrice: string
  /** The raw `priceText` grounding string ('' when the model emitted none). */
  priceText: string
  valid: boolean
  /** Rejection reason when valid is false (parse.ts vocabulary). */
  reason?: string
  /** Auto-detected quality smells, no human labels required. */
  flags: string[]
}

/** The pipeline's reject histogram (`validateProduct` reasons) — one shape. */
export type RejectCounts = RejectHistogram

/** Everything one model response scores without a human label. */
export interface PageScore {
  store: string
  period: string
  filename: string
  variantId: string
  jsonOk: boolean
  jsonError?: string
  /** Items the array contained (0 when JSON parsing failed). */
  rawCount: number
  validCount: number
  rejects: RejectCounts
  /** Valid items only — the ones that would publish. */
  unitMissing: number
  brandMissing: number
  promoMissing: number
  /**
   * Banner-like names split by publish outcome: `bannerLike` is the smell in
   * *published* rows (the 4.1% figure in the review), `bannerLikeRejected` is
   * the smell in rejected rows (the review's 34). Keeping them apart is what
   * makes the harness number comparable to the report.
   */
  bannerLike: number
  bannerLikeRejected: number
  /** Valid items whose `priceText` grounding string is missing or disagrees. */
  priceTextMissing: number
  priceTextMismatch: number
  duplicateNames: number
  unitUnparsable: number
  priceOutliers: number
  medianPrice: number | null
  items: ScoredItem[]
}

/** Agreement of two runs of the same pages (repeat, pinned, or candidate). */
export interface Agreement {
  left: string
  right: string
  pages: number
  /** Name-matched pairs with a valid item on both sides — the field denominator. */
  matchedPairs: number
  /** All name-matched pairs, including pairs the validator rejected. */
  namePairs: number
  leftItems: number
  rightItems: number
  /** Mean |a−b| / max(a,b) over page item counts (0 = identical counts). */
  countDelta: number
  /** Mean token-Jaccard of the matched name sets per page. */
  nameJaccard: number
  /** Share of matched pairs with an identical parsed price (0–1). */
  priceAgree: number
  /** Share of matched pairs with the same canonical unit (0–1). */
  unitAgree: number
  /** Share of matched pairs with the same originalPrice, null-safe (0–1). */
  originalAgree: number
  /** Share of matched pairs with the same promo presence (0–1). */
  promoAgree: number
}

/** One generated spot-check row (the owner fills verdict/error_type/note). */
export interface SpotCheckRow {
  itemId: string
  store: string
  pageImage: string
  pageUrl: string
  prompt: string
  name: string
  unit: string
  price: string
  priceText: string
  originalPrice: string
  promo: string
  autoFlags: string
  verdict: string
  errorType: string
  note: string
}

/** Stable monitor vocabulary for a run- or store-level failure. */
export type FailureCodeName =
  | 'embedding_quota'
  | 'ocr_quota'
  | 'ocr_chain_exhausted'
  | 'ocr_timeout'
  | 'browser_tier'
  | 'publish_auth'
  | 'publish_http'
  | 'publish_oversize'
  | 'publish_rejected'
  | 'fetch_failure'
  | 'run_incomplete'
  | 'store_failure'

/** A run- or store-level failure, classified so the monitor never sees a quiet zero. */
export interface FailureCode {
  code: FailureCodeName
  message: string
}

/** The prompt/config identity a run actually used — the drift audit trail. */
export interface PromptMetrics {
  model: string
  promptHash: string
  temperature: number | null
  topP: number | null
  seed: number | null
  responseSchema: boolean
  thinkingBudget: number | null
  retries: number
}

/**
 * Extraction quality per store. The proposed pipeline counters fill these
 * exactly; this tool derives what status.json/catalog.json can support today
 * and says so in `quality.source`.
 */
export interface QualityMetrics {
  source: 'catalog-last-sighting' | 'none'
  items: number
  unitMissing: number
  brandMissing: number
  promoMissing: number | null
  duplicateNameRate: number
  medianPrice: number | null
}

/** The metrics block the run report should carry (see docs/AI-PROMPT-REVIEW.md). */
export interface StoreMetrics {
  store: string
  pages: { found: number; failed: number; empty: number }
  items: { accepted: number; rejected: number; rejectRate: number }
  rejects: RejectCounts
  /** Reject reasons actually in `rejects` (status caps at 10; the log may be complete). */
  rejectsSampled: number
  quality: QualityMetrics
  /** Issue #463's per-store counter; absent on older runs. */
  provisionalMatches: number | null
  failure: FailureCode | null
}

export interface RunMetrics {
  startedAt: string | null
  finishedAt: string | null
  stage: string | null
  prompt: PromptMetrics
  publish: { mode: string; accepted: number | null; skipped: number | null } | null
  match: {
    exact: number
    embedding: number
    ai: number
    solo: number
    provisional: number
    verifierPairs: number
    verifierCalls: number
    embeddingsDegraded: boolean
    reviewItems: number
  } | null
  failure: FailureCode | null
}

export interface RejectedLogSummary {
  path: string | null
  lines: number
  from: string | null
  to: string | null
  byStore: Record<string, number>
  byReason: Record<string, number>
  topPages: { page: string; count: number }[]
}

export interface MetricsReport {
  generatedAt: string
  run: RunMetrics
  stores: StoreMetrics[]
  rejectedLog: RejectedLogSummary
}
