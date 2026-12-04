// Pipeline orchestration: per store — scrape → novelty filter → OCR →
// match → classify → publish (issue #159). Each store's publish phase runs at
// its own completion boundary, so a store's data lands while the remaining
// stores still fetch and one store's publish failure strands only that store
// (the owner directive: incremental bulk updates, not one end-of-run bulk).
// Stage status is written to status.json on every exit so a failed run can be
// inspected without digging through logs; novelty state makes re-runs cheap.
// All failure modes collapse into one typed `PipelineFailure` carrying the
// process exit code (0 ok / 1 failure / 2 quota).

import { existsSync } from 'node:fs'
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { Data, Effect } from 'effect'

import {
  loadConfig,
  dormantStoreSlugs,
  proxyEvidenceLabel,
  storeProxyEnvName,
  storeProxyUrl,
  stripTrailingProxyFragment,
  type ScraperConfig,
  type StoreConfig,
} from './config.js'
import {
  FETCH_NEAR_BUDGET_RATIO,
  POST_DEADLINE_HEADROOM_MS,
  type RunDeadlines,
} from './deadlines.js'
import {
  checkEmbeddingCacheBudget,
  loadCatalog,
  loadEmbeddingCache,
  saveCatalog,
  saveEmbeddingCache,
  type CatalogIo,
} from './match/catalog-store.js'
import {
  formatBytes,
  EmbeddingCacheTooLarge,
  type EmbeddingCache,
} from './match/embedding-cache.js'
import type { EmbeddingClient, EmbeddingError } from './match/embedding.js'
import { buildIndexLookup, type IndexLookup } from './match/index-match.js'
import {
  runMatch,
  type Catalog,
  type MatchInputItem,
  type MatchOutcome,
  type MatchStats,
  type ReviewItemRecord,
} from './match/matcher.js'
import {
  classifyImages,
  loadState,
  loadStoreCheckpoint,
  loadXState,
  PHASH_WINDOW_DAYS,
  pruneImages,
  rememberPerceptual,
  rememberProcessed,
  resetNoveltyState,
  saveState,
  saveStoreCheckpoint,
  saveXState,
  StateIo,
  type ScraperState,
} from './fetch/state.js'
import type { BrowserLauncher } from './fetch/browser.js'
import { AntiBotChallenge, BrowserTierRequired, type FetchError } from './fetch/errors.js'
import { createStoreFetcher, type FetchLike, type StoreFetcher } from './fetch/strategy.js'
import { createOcr, type Ocr, type OcrError, type VisionModelError } from './ocr/vision.js'
import { VERIFIER_PROMPT_IDENTITY } from './ocr/verify.js'
import {
  createAuditPlan,
  createShadowOcr,
  newAuditAccumulator,
  openStoreShare,
  parseAuditGate,
  recordSample,
  resolveShadowModel,
  runShadowAudit,
  summarizeAudit,
  summarizeAuditHealth,
  takeSample,
  type AuditHealth,
  type AuditPlan,
} from './ocr/audit.js'
import { classifyItems, storeTaxonomy, type ClassifyItem } from './categorize/classify.js'
import { createDecisionClient, type DecisionClient } from './categorize/decision.js'
import { createResearchClient, type ResearchClient } from './categorize/research.js'
import { loadCategoryCache, type CategoryCache } from './categorize/cache.js'
import { TAXO_VERSION } from './categorize/taxonomy.js'
import {
  bumpReject,
  emptyRejectHistogram,
  membershipPairState,
  reasonBucket,
  validateProduct,
  type RawOcrItem,
  type RejectHistogram,
  type ValidatedProduct,
} from './ocr/parse.js'
import {
  countValidated,
  needsSecondPass,
  printedPriceValues,
  reconcilePasses,
  recordPageRecall,
  shortfallTiles,
  type StoreRecall,
  unclaimedTiles,
} from './ocr/recall.js'
import {
  addAiUsage,
  aiUsageCalls,
  buildAiConfig,
  buildMonitoring,
  formatAiUsage,
  type AiConfig,
  type AiUsageRecorder,
  type ProvisionalSampleRow,
  type RunMonitoring,
} from './status/monitoring.js'
import {
  failureStage,
  runLevelFailure,
  scrapeFailureCode,
  storeFailure,
  type StoreFailure,
} from './status/failures.js'
import { type ChatClient, type OpenRouterError } from './util/openrouter.js'
import { preflightOpenRouter } from './preflight.js'
import {
  assertPayloadValid,
  boundedWarningLine,
  buildPayload,
  clampToCodePoint,
  WARNING_CAP,
  type ImageProducts,
} from './publish/payload.js'
import { deriveLiveProductKey } from './naming/live-key.js'
import { loadCanonicalIndex, type CanonicalIndexError } from './publish/canonical-index.js'
import { loadOutbox, retireOutbox, type OutboxIo } from './publish/outbox.js'
import { postRunReport, receiptReportFields } from './publish/runs.js'
import {
  brochureObjectUrl,
  itemEvidenceFilename,
  itemEvidenceIdentity,
  uploadBrochure,
  type BrochureUploadOptions,
  type BrochureUploadTarget,
} from './publish/brochures.js'
import {
  REJECTED_ITEM_LIMITS,
  RUN_FAILURES_LIMIT,
  type IngestReceipt,
  type IngestReceiptProduct,
  type RejectedItem,
  type RunAudit,
  type RunFailure,
  type RunReport,
  type RunTaxonomy,
} from '@rumaq/contract'
import {
  mergeIngestReceipts,
  publishPayload,
  PublishConfigError,
  PublishRejected,
  type FetchLike as PublishFetch,
  type PublishFailure,
  type PublishOptions,
} from './publish/client.js'
import { scopedPlugins } from './stores/index.js'
import { compareStatusIds } from './stores/harihari.js'
import {
  describeCampaignPageSplit,
  isCatalogPlugin,
  isHybridPlugin,
  type BrochurePage,
  type BrochureStorePlugin,
  type CampaignPageRead,
  type CatalogItem,
  type CatalogStorePlugin,
  type FetchContext,
  type HybridFetch,
  type HybridStorePlugin,
  type ScrapeSignal,
  type StorePlugin,
} from './stores/types.js'
import { extendRunLockLease } from './run-lock.js'
import { StoreFetchBudget } from './util/fetch-budget.js'
import { wrapIo } from './util/io.js'
import { createLog, logRejectedItem, type LogFn } from './util/log.js'
import { renderPdfPages } from './util/pdf.js'
import { QuotaExhausted } from './util/retry.js'
import {
  runTimingSnapshot,
  storeTimingSnapshot,
  StageClock,
  timedSleep,
  type RunTiming,
  type StoreTiming,
} from './util/timing.js'

export class PipelineFailure extends Data.TaggedError('PipelineFailure')<{
  message: string
  exitCode: number
  /**
   * Stable machine-readable reason for status.json and — since issue #537 —
   * the run report's typed `failures` entry (`runLevelFailure` maps it to the
   * contract's closed code enum). The report's free-text `error` still opens
   * with it. Unset for generic failures.
   */
  code?: PipelineFailureCode
}> {}

/**
 * Failure codes whose reason must survive to the monitor. `embedding_quota`
 * is exit 2 (the contract's quota code) and `embedding_unavailable` is exit 1;
 * both abort before publish (owner directive 2026-11-07). `missing_credential`
 * is the issue #58 run-start preflight: the run never fetched anything.
 * `embedding_cache_too_large` is the issue #63 working-set guard: the cache
 * cannot fit `EMBEDDING_CACHE_MAX_MB`, so the run refuses before fetching (or
 * before the cold re-embed) instead of being OOM-killed mid-parse.
 */
export type PipelineFailureCode =
  | 'embedding_quota'
  | 'embedding_unavailable'
  | 'embedding_cache_too_large'
  | 'missing_credential'
  /**
   * Issue #537: one or more stores failed and the run is red because of them.
   * A run-level marker only — the stores themselves are named by the report's
   * per-store/`failures` typed objects, so the run-level summary adds no
   * synthetic entry for it (runLevelFailure returns null).
   */
  | 'store_failed'
  /** Issue #537: the run died in the publish stage; nothing was published. */
  | 'publish_failed'

/**
 * Issue #58: the one nightly failure that must NOT take the usual soft exit 0.
 * A blank OpenRouter credential cannot heal by tomorrow's timer, so the CLI
 * reds the unit instead of looking like a retryable bad night.
 */
export function isMissingCredential(error: unknown): error is PipelineFailure {
  return error instanceof PipelineFailure && error.code === 'missing_credential'
}

export type PipelineStage = 'scrape' | 'match' | 'publish' | 'done'

/**
 * Issue #54, rescoped by #64: the NEW store-outcome classes the deadline
 * machinery records. A store entry without a failureClass failed with the
 * legacy scrape-error semantics (`entry.error` set by the per-store catch);
 * these two are deliberately distinct so the monitor can tell "the store was
 * cut off on time" from "the store's scrape raised".
 *
 * - `fetch timed out`: the store's accounted FETCH work (navigation, listing
 *   scrape, image download — `timing.fetchMs`) reached STORE_FETCH_TIMEOUT_MS
 *   while the fetch leg was still running. Its browser was closed / fetch
 *   aborted, the store was skipped, the run continued. Issue #64: OCR is NOT
 *   inside this budget — a store that is merely busy OCR-ing many pages
 *   finishes and publishes. Issue #104: upload time is NOT inside it either —
 *   the per-page evidence PUTs a catalogue store performs inside its fetch leg
 *   are uploadMs, so the wall clock (fetch + upload) can no longer spend a
 *   budget that was promised to the fetch leg alone.
 * - `deadline`: RUN_DEADLINE_MS elapsed before the store started, or while it
 *   was in flight (fetch OR OCR — the global deadline is the only wall-clock
 *   bound on OCR). Fetching stopped; matching/publishing ran on what was
 *   already staged.
 *
 * `failureClass` is status.json's own vocabulary (it predates the contract
 * field and stays: the monitoring block and the journal lines read it). Since
 * issue #537 the run report carries the same outcome as the typed
 * `failure: { store, code, message, blocked? }` object — `fetch timed out`
 * maps to `fetch_timed_out`, `deadline` to `deadline`.
 */
export type StoreFailureClass = 'fetch timed out' | 'deadline'

/**
 * Issue #54: the run's wall-clock budgets and what they did. Always present on
 * a status.json so one file shows the configured limits and any deadline hit
 * without reading the journal.
 */
export interface RunDeadlineStatus {
  /**
   * STORE_FETCH_TIMEOUT_MS: one store's fetch-leg budget. Measured as
   * accounted fetch work (`timing.fetchMs`), so OCR and upload time are
   * outside it (issues #64, #104).
   */
  storeFetchTimeoutMs: number
  /** RUN_DEADLINE_MS: the run's fetching budget (match/publish follow). */
  runDeadlineMs: number
  /** ISO time the global deadline stopped fetching; unset when it never hit. */
  hitAt?: string
  /** Stores skipped entirely because the deadline was already reached. */
  skippedStores: string[]
  /** Store whose in-flight leg the global deadline interrupted, if any. */
  interruptedStore?: string
  /**
   * Issue #64: stores whose in-flight FETCH leg spent the per-store budget and
   * were aborted. Kept separate from `skippedStores` because the two mean
   * different things: a deadline skip is "the run ran out of time", a fetch
   * timeout is "this store's fetch never finished" — the monitor and an
   * operator must be able to tell a busy night from a broken store without
   * reading the journal.
   */
  fetchTimedOutStores: string[]
}

/**
 * Issue #294: at most this many review pairs ride one run report. Matches
 * the ingest side's per-report pair upsert budget (a db.batch chunk).
 */
const REVIEW_ITEM_PAIRS_CAP = 200

/**
 * The review-pair reasons the strict run-report schema accepts (the contract's
 * picklist). QA-06/QA-10/F7 (2026-11-18 OCR QA, #160) added pipeline-only
 * reasons — 'identity_gate', 'determinism', 'provisional' — which stay
 * status.json/review-side only: a reason outside this list (or the
 * status-only `provisional`/`gateRule` fields) would 400 the WHOLE report on
 * the strict schema.
 */
const CONTRACT_REVIEW_REASONS: ReadonlySet<ReviewItemRecord['reason']> = new Set([
  'price_ratio',
  'verifier_unresolved',
  'taxonomy',
])

/** A report-eligible pair: a contract reason, no status-only fields. */
type ReportReviewPair = Omit<ReviewItemRecord, 'provisional' | 'gateRule' | 'reason'> & {
  reason: 'price_ratio' | 'verifier_unresolved' | 'taxonomy'
}

/**
 * Shape one run's review items for the report: keep the contract reasons,
 * strip the status-only fields, cap at REVIEW_ITEM_PAIRS_CAP. Pure and
 * exported for tests — reportRun's queue composition must never drift from
 * what the strict schema accepts. `total` counts every input record (the
 * monitor number stays the pre-slice, pre-filter total); `truncated` is true
 * when anything did not ride the report, whether the cap or the reason
 * filter dropped it.
 */
export function reviewPairsForReport(pairs: readonly ReviewItemRecord[]): {
  pairs: ReportReviewPair[]
  total: number
  truncated: boolean
} {
  const reportPairs = pairs
    .filter((record): record is ReviewItemRecord & { reason: ReportReviewPair['reason'] } =>
      CONTRACT_REVIEW_REASONS.has(record.reason)
    )
    .map(({ provisional: _provisional, gateRule: _gateRule, ...pair }) => pair)
    .slice(0, REVIEW_ITEM_PAIRS_CAP)
  return { pairs: reportPairs, total: pairs.length, truncated: reportPairs.length < pairs.length }
}

/**
 * F7 (2026-11-18 OCR QA, #160): the provisional monitoring block, built from
 * the run's own state — the count is the match accumulator's
 * provisionalMatches, the bounded sample the first ≤5 'provisional' review
 * records (each carries the item, its store and the resolved target).
 * Undefined when the run had no provisional sightings, so the block is never
 * an empty zero and older runs keep their shape.
 */
function provisionalMonitoring(
  status: PipelineStatus
): { provisional: { count: number; sample: ProvisionalSampleRow[] } } | {} {
  const records = (status.reviewItems ?? []).filter((record) => record.reason === 'provisional')
  const count = status.match?.provisionalMatches ?? 0
  if (records.length === 0 && count === 0) return {}
  const sample: ProvisionalSampleRow[] = records.slice(0, 5).map((record) => ({
    store: record.itemStore,
    name: record.itemName,
    brand: record.itemBrand,
    unit: record.itemUnit,
    productKey: record.itemProductKey,
    canonicalName: record.entryName,
  }))
  return { provisional: { count, sample } }
}

/**
 * Issue #362: at most this many per-item reject reasons ride one store's run
 * report — a bounded sample of "which items, why" (a catastrophic OCR page
 * can reject dozens). itemsRejected keeps the true count; the log keeps the
 * full audit trail.
 */
const REJECTED_ITEMS_CAP = 10

export interface PipelineStatus {
  runStartedAt: string
  /**
   * Where the run failed — or `done` on success (issue #106). The stage is
   * advanced as the run progresses (`scrape` → `match` → `publish` → `done`)
   * and, on the failure path, re-attributed to the stage that OWNS the
   * failure (`failureStage`): a run red because a store's fetch timed out
   * reports `scrape` even though match/publish ran over the staged data
   * afterwards. Since issue #159 the match/publish stages are per-store
   * phases interleaved with the store loop — each store's phase advances the
   * stage as it runs, so the value names the last stage ANY store reached;
   * a scrape-loop failure is still re-attributed to `scrape`. The same value
   * rides status.json and the run report, so the monitor's "where did it
   * fail" and the box's file cannot disagree; what the run still did is
   * recorded by the `match`/`publish` blocks and the `timing` spans.
   */
  stage: PipelineStage
  /**
   * Machine-readable failure recorded on the error path. `code` is the same
   * reason the report's free-text `error` opens with (`embedding_quota` /
   * `embedding_unavailable` / …), so an operator can answer "why did the night
   * fail" from either surface; since issue #537 it also selects the report's
   * run-level typed `failures.code` (runLevelFailure). status.json keeps the
   * full block on every exit.
   */
  failure?: { code?: PipelineFailureCode; message: string }
  match?: MatchStats
  /**
   * Pairs the matcher flagged for human review (issue #294), frozen at flag
   * time. Unset when the run had no items to match. The run report carries a
   * 200-item slice of these (reportRun) — the full list lives here so the
   * monitor number is unaffected by the payload cap.
   */
  reviewItems?: ReviewItemRecord[]
  /**
   * §6 canonical index actually used for this run — version + provenance of
   * the snapshot (fresh fetch or §6.3 cache fallback). Status.json only: the
   * strict run-report schema has no block for it yet.
   */
  canonicalIndex?: {
    indexVersion: number
    generatedAt: string
    fetchedAt: string
    source: 'fetch' | 'cache'
    /**
     * §6.4 lookup coverage computed from this snapshot: matchable products,
     * fixed name+size keys, names with range-sized targets, unique stripped
     * names the second tier can resolve, and the ambiguous keys dropped
     * (canonical name families, exact-key and alias collisions). Derived
     * from the actual lookup build — never hardcoded — so "size families now
     * resolve" is visible in status.json without reading the `[index]` log.
     */
    matchable?: number
    exactSizeKeys?: number
    rangeNames?: number
    uniqueNames?: number
    ambiguousKeys?: number
  }
  /** Outcome of the publish stage — unset until publish was reached. */
  publish?: {
    mode: 'dry-run' | 'published'
    accepted?: number
    skipped?: number
    /**
     * Contract v2 §5: the merged receipt's product map (`productKey` →
     * backend `productId`) and the backend's canonical-index version after
     * the write. The map is status.json-only; the report carries the
     * canonical version as its top-level `indexVersion` and the bounded
     * `{created, existing}` split of this map as its top-level `products`
     * (issue #463) — never the identities. Undefined on a dry-run (no
     * receipt), and then the report omits both fields.
     */
    products?: IngestReceiptProduct[]
    indexVersion?: number
  }
  /**
   * Issue #409: per-stage wall-clock timing, so one status.json answers
   * "which process took long" (a nightly can run ~70 minutes). Finalized on
   * both the success and failure paths before the report posts and the
   * status file is written. totalMs is finishedAt − runStartedAt;
   * fetchMs/ocrMs/uploadMs sum the per-store blocks (stores run
   * sequentially); matchMs/taxonomyMs/publishMs time the global stages (the
   * match sweep, the taxonomy pass, the payload build + ingest POST —
   * single sweeps over all stores, hence run-level only). sleepMs
   * accumulates every requested wait duration across all scopes (fetch
   * ladder backoffs, OCR/verifier backoffs, ingest backoffs, browser
   * challenge polls) — the hidden cost made visible. It is a cross-cutting
   * breakdown, NOT a partition: stage spans are wall clock, so a stage's
   * span includes any waits inside it and sleepMs OVERLAPS the stage times
   * (the remainder is the actual work time). Waits are counted by their
   * requested duration, whatever the journal calls them ("Sleeping Nms"
   * quota waits, "Retrying in Nms" ladder/publish waits). Rides status.json
   * AND the run report (additive, like modelsUsed).
   */
  timing?: RunTiming
  /**
   * Issue #54: the run's wall-clock budgets and the deadline effects (skipped
   * stores, the fetch-timeout stores, the interrupted store, when the
   * deadline hit). status.json only; the strict run-report schema has no
   * deadline block, so the report carries the classes through `stage` + the
   * `error` text (contract follow-up).
   */
  deadlines?: RunDeadlineStatus
  /**
   * Issue #373 review item 1: the effective generation config of every AI
   * stage (model, temperature, seed, prompt id/hash, whether a
   * response schema was sent, retries). Set once from the SAME builders the
   * call sites pass to generateContent, so a run is reproducible on paper.
   * status.json only — the strict run-report schema has no block for it
   * (it is the RumaQ contract follow-up named in the PR body).
   */
  ai: AiConfig
  /**
   * Issue #373 review items 3 + 4: the monitoring block — per-store pages /
   * items / full reject histogram / quality counters / audit health, the
   * failure code, and the items-published-per-successful-run scalar.
   * status.json only, additive, no contract change. Built on BOTH the success
   * and failure paths just before the status file is written.
   */
  monitoring?: RunMonitoring
  stores: Record<
    string,
    {
      pagesFound: number
      newImages: number
      existingImages: number
      skipped: number
      itemsExtracted: number
      itemsRejected: number
      /**
       * QA-04 (2026-11-18 OCR QA, pipeline issue #160): rows that published
       * under the contract's explicit member-only rule — a membership badge on
       * the tile, a lone price that is the member price, `memberPrice` null.
       * The FLAG the QA report asks for: the row publishes (the contract maps
       * member-only tiles deliberately), but the count makes the substitution
       * visible instead of silent. status.json only — reportRun strips it (the
       * strict report schema has no field, and the published payload cannot
       * carry one without a contract change); the strip is pinned by the
       * price-semantics test's `reported` assertion, because a leaked field
       * would 400 the WHOLE report at the strict ingest (the A1 finding on
       * this PR).
       */
      memberOnlyFlagged?: number
      /**
       * Issue #373 review item 4: fresh pages whose OCR call raised. A page
       * failure fails the whole store today (the error rides `error`), so this
       * is 0 or 1 in practice — but it turns "the store died mid-OCR" into a
       * page-health number instead of an inference from an items dip.
       * status.json only — reportRun strips it (the contract has no field).
       */
      pagesFailed?: number
      /**
       * Issue #373 review item 4: fresh pages that actually reached an OCR
       * call. `newImages` is the DISCOVERED fresh-page count, so on a store
       * that dies mid-OCR (the first raised page ends the store) the two
       * differ — reporting discovered pages as OCR'd would show a full bar on
       * a failed night, the quiet-zero distortion this block exists to end.
       * status.json only — reportRun strips it (the contract has no field).
       */
      pagesOcr?: number
      /**
       * Issue #373 review item 3/4: the FULL reject histogram, bucketed by
       * stability (`price_invalid: 0` → `price_invalid`), accumulated during
       * validation. The 10-row `rejectedItems` sample stays the report's copy;
       * this is the count the monitor graphs. status.json only — reportRun
       * strips it.
       */
      rejects?: RejectHistogram
      /**
       * Issue #373 review item 3: shadow-audit health for this store (samples
       * attempted, failures, total diffs). Kept OUT of the contract-typed
       * `audit` object above (a strict contract field cannot grow) and folded
       * into the monitoring block. status.json only — reportRun strips it.
       */
      auditHealth?: AuditHealth
      /**
       * OCR QA 2026-11-18 (QA-05): per-page recall accounting — tilesVisible
       * (distinct printed Rupiah amounts in each page's OCR output) vs
       * tilesExtracted (validated products), the raw shortfall that used to
       * be silent, and how many pages spent their ONE enumeration second
       * pass. The PUBLISHED reject (`rejects.tile_unextracted` +
       * `itemsRejected`) is the stricter claimed-based residual (A1: a tile
       * printing two amounts claims both and never fabricates a phantom);
       * this block keeps the per-page RAW gap. status.json only — reportRun
       * strips it (the strict report store schema has no field for it and
       * must never grow one without a RumaQ contract PR).
       */
      recall?: StoreRecall
      /** Set when this store's run failed — the run still publishes the rest. */
      error?: string
      /**
       * Issue #54: the deadline class when the store was cut off by a budget
       * (`fetch timed out`) or skipped because the run deadline was reached
       * (`deadline`). Absent for a legacy scrape error, which keeps the
       * pre-#54 `error`-only shape. status.json only; the report strips it
       * and carries the same class as the typed `failure.code`.
       */
      failureClass?: StoreFailureClass
      /**
       * Issue #537: the store's TYPED outcome — the contract's per-store
       * `failure` object (`{ store, code, message, blocked? }`), the
       * machine-readable counterpart of `error`. Set on every outcome the run
       * already distinguishes: the two budget classes, a bot-challenge block,
       * an OCR failure, and any other scrape error. Rides status.json AND the
       * run report (the contract carries it additively); a blocked store is a
       * reported outcome, not a run failure (pipeline #75).
       */
      failure?: StoreFailure
      /**
       * By-design skip (§2): a Tier-2 store the browser tier cannot reach
       * while its per-store proxy env var is unset. Expected, so the run
       * stays green and the monitor shows the gap per store.
       */
      needsProxy?: boolean
      /**
       * QA-08 (OCR QA 2026-11-18): the hybrid store's run this cycle was a
       * SILENT skip — either the one-fetch/day policy skipped it (the day's
       * spend already recorded in x-state.json) or the X fetch failed and the
       * blocked-day rule skipped it. Without the marker such a run carries
       * pagesFound 0, no items and NO error — indistinguishable from a quiet
       * day (the exact hari-hari blind spot the finding names). The marker
       * feeds the monitoring block's `runState: 'blocked_day'` classification.
       * status.json only — reportRun strips it (the contract has no field).
       */
      blockedDay?: boolean
      /**
       * Non-fatal anomalies the store rode through (issue #322, A4): e.g. a
       * zero-card teaser campaign, a brochure page without a usable pdfUrl.
       * Each carries the offending URL; the healthy items still publish.
       * Rides status.json AND the run report (the report schema carries it
       * additively, unlike brochuresUploaded below).
       */
      warnings?: string[]
      /**
       * Issue #114: the store's typed scrape signal — for Alfamart, the
       * per-visited-campaign read `{url, hydrated, productAnchors}` plus the
       * store-level `emptyCampaigns: n/visited` churn summary (a hydrated
       * teaser vs a gateway-blanked bare shell). Recorded after EVERY visit,
       * so an interrupted store still carries what the cycle saw (the 2026-11-11
       * QA run's `fetch_timed_out` lost exactly this evidence). status.json
       * only — the run-report contract has no field for it, so reportRun
       * strips it before posting (a RumaQ contract PR would be needed to carry
       * it to the monitor).
       */
      scrapeSignal?: {
        /** `n/visited` — e.g. "5/7" empty campaign pages of those visited. */
        emptyCampaigns: string
        /** Per visited campaign page, in visit order. */
        pages: CampaignPageRead[]
      }
      /**
       * Issue #159: this store's own publish outcome, decided at its
       * completion boundary — the per-store half of the run-level `publish`
       * block (whose receipt is the merge of every store's). `published`
       * carries the store receipt's accepted count and its chunk count;
       * `failed` carries the ingest error, and the store's outbox then stays
       * pending for the next run's replay (other stores are never blocked by
       * it). Unset when the store had nothing to POST (a zero-item phase —
       * retire-only) or never reached a phase at all (a scrape failure, a
       * deadline/fetch-timeout cut-off): those outcomes are visible through
       * `error`/`failure`. status.json only — reportRun strips it (the strict
       * report schema has no field; the typed per-store `failure` is the
       * report's surface, and a per-store accepted count would need a
       * RumaQ-first contract change).
       */
      publishOutcome?: {
        mode: 'published' | 'failed'
        accepted?: number
        chunks?: number
        error?: string
      }
      /**
       * The vision model id this store actually OCR'd with (one element —
       * the fallback chain is retired). Absent when the store made no
       * successful OCR call. Rides status.json AND the run report (the
       * report schema carries it additively, like warnings), so an
       * OCR_MODEL override is visible per store.
       */
      modelsUsed?: string[]
      /**
       * The first REJECTED_ITEMS_CAP rejects with their reasons (issue #362),
       * mirroring rejected-items.log so the monitor answers "which items,
       * why" without ssh. Unset when nothing was rejected. Rides status.json
       * AND the run report (the report schema carries it additively, like
       * modelsUsed); itemsRejected keeps counting past the cap.
       */
      rejectedItems?: RejectedItem[]
      /**
       * Shadow-OCR agreement metrics for the sampled fresh pages (issue #367,
       * phase 1), recomputed after each sampled page lands. Absent when the
       * RUMAQ_OCR_AUDIT gate is off or nothing was sampled. Rides status.json
       * AND the run report (the report schema carries it additively, like
       * rejectedItems); the shadow results themselves never re-enter
       * products, matching, or publishing.
       */
      audit?: RunAudit
      /**
       * Taxonomy-classification metrics (issue #373) — the per-store surface
       * for the unconditional classification pass. Absent when the store had
       * no classifiable item. Rides status.json AND the run report (the
       * report schema carries it additively, like audit); the classifications
       * themselves ride every payload item as category + taxoVersion.
       */
      taxonomy?: RunTaxonomy
      /**
       * §6.2: this store's items whose match resolved to a provisional
       * canonical-index product. Rides status.json AND the run report as the
       * store's additive `provisionalMatches` count (issue #463); reportRun
       * additionally appends a human warning naming the count. Unset when the
       * store had none, so the report omits the field rather than sending 0.
       */
      provisionalMatches?: number
      /**
       * Images uploaded to R2 this run (issue #293): brochure pages plus, for
       * catalogue stores, each item's cropped card screenshot (issue #29).
       * status.json only — reportRun strips it before posting.
       */
      brochuresUploaded?: number
      /**
       * Issue #409: this store's stage timing (see the report schema's
       * runStoreTimingSchema for the mapping). fetchMs covers source-page
       * discovery plus novelty classification (incl. image downloads);
       * ocrMs the primary + shadow OCR calls; uploadMs the R2 brochure
       * PUTs; sleepMs the requested wait durations waited inside this
       * store's scope — a cross-cutting breakdown that OVERLAPS the wall-
       * clock spans above, not a partition of them (the journal lines are
       * "Sleeping Nms" quota waits and "Retrying in Nms" ladder/publish
       * waits); totalMs the wall clock around the store's whole run —
       * frozen even when the store FAILED (the partial block is what
       * survived). Match/taxonomy/publish are run-level stage spans (the
       * per-store phases fold into them — the contract's per-store timing
       * schema has no fields for them), so they carry no per-store share:
       * their time is status.timing.matchMs/taxonomyMs/publishMs.
       * Rides status.json AND the run report (additive, like modelsUsed).
       */
      timing?: StoreTiming
    }
  >
}

export interface PipelineOptions {
  stateDir: string
  /** Default true until go-live (PR4) flips the timer to --publish. */
  dryRun: boolean
  fetch?: FetchLike
  /** Tier-2 browser launcher override (tests inject a fake). */
  launcher?: BrowserLauncher
  /**
   * PDF → page-image renderer override (issue #322): tests inject a fake so
   * the suite never needs poppler's pdftoppm; the default is util/pdf.ts's
   * real renderer at 150 DPI.
   */
  renderPdf?: typeof renderPdfPages
  ocrClient?: ChatClient
  embedClient?: EmbeddingClient
  verifyClient?: ChatClient
  /** Decision-client override (issue #373; tests inject a stub). Default:
   * createDecisionClient() — resolved lazily, OPEN_ROUTER_KEY read at classify
   * time, and a missing key degrades to the rules head instead of failing. */
  decisionClient?: DecisionClient
  /** Research-client override (pipeline #177; tests inject a stub). Default:
   * createResearchClient() — the second pass for the names the first pass
   * flagged; a failure leaves the first pass's answer untouched, so like the
   * decision client it can never fail a run. */
  researchClient?: ResearchClient
  /** OpenRouter key override; defaults to OPEN_ROUTER_KEY. */
  openRouterApiKey?: string
  /**
   * Per-store OCR prompt override — the pipeline lab's candidate seam (issue
   * #161). Unset in production, where `createOcr` sends `getPrompt(slug)`
   * byte-for-byte. The lab passes a candidate prompt so a full dry-run
   * exercises the real transport end to end. Returns undefined for the
   * shipped prompt; the shadow-OCR audit deliberately keeps the default.
   */
  ocrPrompt?: (storeSlug: string) => string | undefined
  /**
   * Test observation hook for the per-stage usage accumulator. Production
   * leaves it unset: the run's default recorder folds every billable reply
   * into `status.ai.usage` (which status.json carries on success AND
   * failure), and an injected hook observes the same numbers.
   */
  onUsage?: AiUsageRecorder
  publishFetch?: PublishFetch
  /** Ingest endpoint overrides; default to the RUMAQ_INGEST_* env vars. */
  ingestUrl?: string
  ingestSecret?: string
  log?: LogFn
  /** Injectable sleep so tests never wait out real retry backoff. */
  sleep?: (ms: number) => Promise<void>
  /** Injectable clock for deterministic scrapedAt in tests. */
  now?: () => Date
  /**
   * Store scope for on-demand runs (docs/plan/scrape-now.md §2): an explicit
   * slug list narrows the run to those stores; unset = every configured
   * store (the nightly). An empty filtered list is a typed failure.
   */
  stores?: string[]
  /**
   * Issue #54: programmatic deadline overrides (tests, embedded runs). Unset
   * fields fall back to the env-driven config (`STORE_FETCH_TIMEOUT_MS` /
   * `RUN_DEADLINE_MS`). Production never sets these — config.ts is the one
   * operator surface.
   */
  deadlines?: Partial<RunDeadlines>
  /**
   * Issue #54/#64/#104: the current store's abort signal, threaded by the
   * store loop into the fetch ladder. Tests may also supply one; it is
   * aborted when the store's FETCH budget fires (or when the run deadline
   * interrupts the in-flight store) so an in-flight plain fetch or browser
   * session stops instead of lingering until its own per-attempt timeout.
   */
  abortSignal?: AbortSignal
  /**
   * Issue #64/#104: invoked once by the store's fetch leg the moment it is
   * over — listing scraped, candidate images downloaded, before the first OCR
   * call. The store loop uses it to freeze the leg's accounted fetch work
   * (`timing.fetchMs`, the per-store budget's own measure), decide the
   * overrun flag, and disarm the per-store fetch budget, so a store that is
   * busy OCR-ing or uploading is never raced by it (those are bounded by
   * their own per-call timeouts and by RUN_DEADLINE_MS). Production never
   * sets it; the store loop owns the callback.
   */
  onFetchLegDone?: () => void
  /**
   * Issue #219 (re-ingest loop): purge each SCOPED store's novelty state
   * (state.json, x-state.json, store-state.json, images/) before its phase,
   * so every currently-live page re-classifies as new and re-OCRs. Set only
   * by a Scrape-Now command that carries resetNovelty (main.ts forwards the
   * agent's --reset-novelty); unset/false = the old gate stands and the run
   * is byte-identical to every run before this flag existed. A purge failure
   * fails that store's run typed (per-store isolation) instead of silently
   * scraping with a half-purged gate.
   */
  resetNovelty?: boolean
  /**
   * Issue #219: the claimed command carried wipeIngest — the Worker already
   * wiped the scoped store's ingest rows before queuing (audited there). The
   * run takes NO wipe action; this flag only surfaces the request in the
   * run's log (which the agent tails into the admin event feed) so the
   * admin UI shows what kind of re-ingest this was.
   */
  wipeIngest?: boolean
}

// Shared fs-IO wrapper (util/io.ts) — same tagged-error mapping as the
// state and outbox modules.
const ioTry = wrapIo(StateIo)

function writeStatus(stateDir: string, status: PipelineStatus): Effect.Effect<void> {
  return Effect.tryPromise({
    try: async () => {
      await mkdir(stateDir, { recursive: true })
      await writeFile(
        path.join(stateDir, 'status.json'),
        JSON.stringify(status, null, 2) + '\n',
        'utf8'
      )
    },
    // status.json is best-effort observability — never fails the run.
    catch: (cause: unknown) =>
      new StateIo({
        op: 'write',
        path: path.join(stateDir, 'status.json'),
        cause,
        message: `status write failed: ${String(cause)}`,
      }),
  }).pipe(Effect.ignore)
}

type StoreRunError =
  | FetchError
  | StateIo
  | OcrError
  | VisionModelError
  | QuotaExhausted
  | OpenRouterError
  | OutboxIo
  | CatalogIo
  | PublishFailure
  | CanonicalIndexError

function processStore(
  plugin: BrochureStorePlugin,
  config: ScraperConfig,
  options: PipelineOptions,
  scrapedAt: string,
  entry: PipelineStatus['stores'][string],
  audit: AuditPlan,
  log: LogFn,
  clock: StageClock
): Effect.Effect<ImageProducts[], StoreRunError> {
  const store = plugin.config
  const stateFile = path.join(options.stateDir, store.slug, 'state.json')
  // Compact scrape date — the images dir suffix and the R2 key's age segment.
  const compactDate = scrapedAt.slice(0, 10).replace(/-/g, '')
  const imagesDir = path.join(options.stateDir, store.slug, 'images', compactDate)

  const fetcher = createStoreFetcher(store, {
    fetch: options.fetch,
    log,
    sleep: options.sleep,
    launcher: options.launcher,
    // Issue #54/#64: the store's FETCH budget (or the run deadline) aborts
    // in-flight fetches through this signal (browser close / plain-fetch
    // signal); the store-loop timer is the authoritative cut-off.
    signal: options.abortSignal,
  })

  return Effect.gen(function* () {
    clock.start('fetch')
    const pages = yield* plugin.listBrochurePages({
      fetchHtml: (url) => fetcher.fetchHtml(url),
      fetchRendered: (url, opts) => fetcher.fetchRendered(url, opts),
      fetchDocument: (url) => fetcher.fetchDocument(url),
      renderPdf: options.renderPdf ?? renderPdfPages,
      warn: warningChannel(store.slug, entry, log).warn,
      runStartedAt: scrapedAt,
    })
    clock.stop('fetch')
    entry.pagesFound = pages.length

    return yield* runBrochureFlow({
      store,
      config,
      pages,
      options,
      scrapedAt,
      entry,
      audit,
      log,
      fetcher,
      imagesDir,
      stateFile,
      compactDate,
      clock,
    })
  }).pipe(
    // The browser session (Tier-2 stores) must never outlive the store's
    // run, whatever exit it takes; close() itself never throws.
    Effect.onExit(() => Effect.promise(() => fetcher.close()))
  )
}

interface BrochureFlowInput {
  store: StoreConfig
  config: ScraperConfig
  pages: BrochurePage[]
  options: PipelineOptions
  scrapedAt: string
  entry: PipelineStatus['stores'][string]
  audit: AuditPlan
  log: LogFn
  fetcher: StoreFetcher
  imagesDir: string
  stateFile: string
  compactDate: string
  /** Issue #409: the store's clock — fetch/ocr/upload spans accumulate here. */
  clock: StageClock
}

/**
 * The brochure flow's shared body (issue #375): novelty-classify the given
 * pages, OCR the fresh ones, append each image's validated items to the
 * outbox, upload to R2, and checkpoint the novelty state. Used verbatim by
 * the brochure stores (processStore) and by the hybrid stores'
 * media-page half (processHybridStore) — one flow, one at-least-once
 * discipline, however the pages arrived.
 */
function runBrochureFlow(input: BrochureFlowInput): Effect.Effect<ImageProducts[], StoreRunError> {
  const { store, config, pages, options, scrapedAt, entry, audit, log, fetcher, clock } = input
  const { imagesDir, stateFile, compactDate } = input
  // Contract v2 provenance (§4.2): the page's 1-based position in the
  // store's discovered page list. Catalog sources have no page/OCR model and
  // leave both null; a legacy outbox line replays as null (no backfill).
  const pageByImageUrl = new Map<string, number>()
  pages.forEach((page, index) => {
    if (!pageByImageUrl.has(page.imageUrl)) pageByImageUrl.set(page.imageUrl, index + 1)
  })
  const ocr: Ocr = createOcr({
    // ONE model id (DEFAULT_VISION_MODEL, or the OCR_MODEL override): a
    // retryable failure retries the same id with backoff, and a spent ladder
    // fails the page/store/run visibly instead of degrading to another model.
    model: config.ocr.model,
    storeSlug: store.slug,
    // Issue #161: the pipeline lab's candidate prompt rides the SAME
    // createOcr the nightly uses — never a copied call site. Production
    // leaves `ocrPrompt` unset, so the shipped prompt is sent byte-for-byte.
    prompt: options.ocrPrompt?.(store.slug),
    // config.ocr.maxRetries counts retries (extra attempts), matching the
    // retry engine's naming — no total-vs-extra conversion needed.
    retries: config.ocr.maxRetries,
    apiKey: options.openRouterApiKey,
    client: options.ocrClient,
    sleep: options.sleep,
    log,
    onUsage: (usage) => options.onUsage?.('ocr', usage),
  })
  // Shadow OCR (issue #367): created per store (the prompt is per-store) only
  // when the audit gate is active — an off gate builds nothing and makes zero
  // calls. The prompt mirrors the primary's (with the originalPrice rule).
  const shadowOcr: Ocr | null =
    audit.gate.mode === 'off'
      ? null
      : createShadowOcr({
          model: audit.shadowModel,
          storeSlug: store.slug,
          apiKey: options.openRouterApiKey,
          client: options.ocrClient,
          sleep: options.sleep,
          log,
          // A shadow call is a paid OCR call: it counts in the ocr stage.
          onUsage: (usage) => options.onUsage?.('ocr', usage),
        })
  // The store's running audit state (issue #367), folded into entry.audit
  // after each sampled page so a later failure keeps what was measured.
  const auditAcc = newAuditAccumulator()
  // Issue #373 review: claim this store's share of the run budget ONCE, before
  // the page loop — the share is the floor of what no earlier store spent over
  // the stores left, so the tail stores keep their slot instead of being
  // starved by the run total. An off gate builds no shadow OCR and never
  // touches the plan.
  if (shadowOcr) openStoreShare(audit)
  let freshPageIndex = 0

  return Effect.gen(function* () {
    const state: ScraperState = yield* loadState(stateFile)
    // Novelty classification downloads the candidate images — fetch work,
    // not OCR (issue #409 mapping).
    clock.start('fetch')
    const classified = yield* classifyImages(pages, state, {
      imagesDir,
      minImageSizeKb: config.novelty.minImageSizeKb,
      minDimensionPx: config.novelty.minDimensionPx,
      fetcher,
      log,
      // F8: ONE clock for the perceptual window — the run's own `now` (the
      // same clock the recorded `at` derives from), never the bare wall
      // clock a test/embedded run may have frozen differently.
      now: options.now,
    })
    clock.stop('fetch')
    entry.newImages = classified.newImages.length
    entry.existingImages = classified.existingImages.length
    entry.skipped = classified.skipped.length
    // B2 (thermos review on F8): a perceptual skip must never be SILENT. The
    // measured blind spot: a PRICE-TEXT-ONLY refresh (same layout, same
    // photos, all price digits changed) hashes 0–2 bits from the processed
    // original — indistinguishable from a re-encode — so the store reads as
    // a quiet zero for up to the whole window while its NEW prices went
    // unpublished. The skip reason (both hashes, the matched md5) stays in
    // the journal and the run's skip records; this warning is the
    // status.json/report surface the monitor watches. One bounded line per
    // store run, naming the count and the first matched pair; the audit
    // detail stays in the logs.
    const perceptualSkips = classified.skipped.filter((skip) =>
      skip.reason.startsWith('perceptual_duplication')
    )
    if (perceptualSkips.length > 0) {
      entry.warnings = [
        ...(entry.warnings ?? []),
        perceptualSkipWarning(perceptualSkips, PHASH_WINDOW_DAYS),
      ]
    }
    // Issue #64: the fetch leg is over — listing parsed, candidate images
    // downloaded. Everything from here is OCR/upload work, which the per-store
    // FETCH budget must not race: OCR time scales with the page count, so a
    // store reading 21 fresh pages is busy, not hung (the yogya abort this
    // issue fixes). OCR keeps its own per-call timeout and the run deadline.
    options.onFetchLegDone?.()

    const imageProducts: ImageProducts[] = []
    // Per-run items file: each image's validated items are appended as one
    // JSON line as soon as the image is OCR'd, so a crashed run leaves the
    // publishable payload on disk.
    const runItemsFile = path.join(
      options.stateDir,
      store.slug,
      `run-${scrapedAt.replace(/[:.]/g, '-')}.jsonl`
    )
    yield* ioTry('ensure-dir', path.dirname(runItemsFile), () =>
      mkdir(path.dirname(runItemsFile), { recursive: true })
    )

    for (const image of classified.newImages) {
      const bytes = yield* ioTry('read', image.filePath, () => readFile(image.filePath)).pipe(
        Effect.map((buffer) => new Uint8Array(buffer))
      )
      clock.start('ocr')
      // An ATTEMPT is a page this run actually put through OCR — the count
      // monitoring reports, so a failed page lands in `ocr` AND `failed`
      // instead of inflating `ocr` with pages never attempted.
      entry.pagesOcr = (entry.pagesOcr ?? 0) + 1
      const rawItems = yield* ocr.ocrImage(bytes, image.contentType).pipe(
        // Issue #373 review item 4: a page that raises is a page-health number.
        // The error still fails the store (per-store isolation is unchanged),
        // but monitoring now counts the failed page instead of inferring it
        // from an itemsExtracted dip.
        Effect.tapError(() =>
          Effect.sync(() => {
            entry.pagesFailed = (entry.pagesFailed ?? 0) + 1
          })
        )
      )
      clock.stop('ocr')
      // Observability: the id that just succeeded is what this store actually
      // OCR'd with. There is one model per run now, so this is a one-element
      // list (the field stays: it rides the run report and makes an
      // OCR_MODEL override visible per store).
      const usedModel = config.ocr.model
      entry.modelsUsed = [usedModel]
      // Brochure object URL (issue #293): every OCR'd page gets its own
      // relative same-origin URL — the per-image grouping key for the
      // brochures view and the sweep's servable-shape predicate.
      const uploadTarget = {
        storeSlug: store.slug,
        date: compactDate,
        filename: image.filename,
        contentType: image.contentType,
      }
      // The evidence URL this page's observations publish, decided ONCE here
      // and carried by BOTH the outbox line and the in-memory batch — a replay
      // therefore re-emits exactly what this run would publish, with no second
      // expression of the same decision to keep in step. Live: the R2 object
      // URL (issue #293). Dry (issue #32): the retailer's source deep-link,
      // because a dry run makes no PUT — its object URL would name an object
      // that never existed, and its staged line OUTLIVES it (a dry run never
      // retires the outbox), so the next live replay would publish a 404ing
      // evidence URL. Nulling is not the fix here: a catalogue item's crop is
      // an extra its page URL can stand in for (PR #30, A3), but a brochure
      // page's object URL IS the observation's only evidence — so a dry run
      // falls back to where every pre-#293 run pointed, the source page.
      const evidenceUrl = options.dryRun ? image.brochureUrl : brochureObjectUrl(uploadTarget)
      // OCR QA 2026-11-18 (QA-05): per-page recall accounting. tilesVisible
      // counts the distinct printed Rupiah amounts the OCR output reports
      // (the RAW count — a tile printing two amounts counts both); a raw
      // shortfall (visible − extracted − rejected) at or above
      // RECALL_SHORTFALL_TRIGGER buys this page's ONE enumeration second pass
      // with the `enumerate` prompt variant, reconciled by normalized
      // name+price (plus the price-equality + name-containment duplicate rule)
      // so a tile can never double-count. The trigger stays RAW deliberately:
      // a claimed-based trigger would never fire, because a merged tile's
      // sibling prices ride the merged item's own promo and are claimed. The
      // merged set feeds the SAME appendValidatedBatch below — the outbox line
      // is still written once per page. Bounded spend by construction: at most
      // one extra OCR call, and only when the first pass already shows a gap.
      const visibleValues = printedPriceValues(rawItems)
      const tilesVisible = visibleValues.size
      const firstPass = countValidated(rawItems, image.filename)
      let pageRawItems = rawItems
      let secondPass = false
      if (needsSecondPass(tilesVisible, firstPass.extracted, firstPass.rejected)) {
        secondPass = true
        log(
          `[pipeline] ${store.slug}: recall second pass on ${image.filename} ` +
            `(visible ${tilesVisible}, extracted ${firstPass.extracted}, rejected ${firstPass.rejected})`
        )
        clock.start('ocr')
        // Best effort by design: the first pass already succeeded, so a failed
        // recovery attempt costs a log line and nothing else — the store must
        // not fail on it (the same swallow rule the shadow audit runs under).
        const secondRaw = yield* ocr
          .ocrImage(bytes, image.contentType, { variant: 'enumerate' })
          .pipe(
            Effect.catch((error) =>
              Effect.sync(() => {
                log(
                  `[pipeline] ${store.slug}: second pass failed, first pass stands: ` +
                    `${error instanceof Error ? error.message : String(error)}`
                )
                return null
              })
            )
          )
        clock.stop('ocr')
        if (secondRaw) {
          const merged = reconcilePasses(rawItems, secondRaw)
          log(
            `[pipeline] ${store.slug}: second pass added ` +
              `${merged.length - rawItems.length} item(s) for ${image.filename}`
          )
          pageRawItems = merged
        }
      }
      const { products, rejectedCount } = yield* appendValidatedBatch(
        options,
        store.slug,
        runItemsFile,
        entry,
        // The outbox line carries the same evidence URL this run would
        // publish, plus sourceUrl (issue #380) — the retailer campaign page,
        // so a replayed batch keeps its "open source page" evidence.
        {
          brochureUrl: evidenceUrl,
          sourceUrl: image.brochureUrl,
          imageFilename: image.filename,
          page: pageByImageUrl.get(image.imageUrl) ?? null,
          // The one configured model — the id that actually read this page.
          ocrModel: usedModel,
          rawItems: pageRawItems,
        },
        scrapedAt
      )
      // QA-05: the shortfall AFTER reconciliation. The recall record keeps the
      // page's RAW gap (visible − extracted − rejected; extracted-then-
      // rejected tiles already surfaced under their own reason and are
      // subtracted) — the quality signal the QA run asked for.
      const rawShortfall = shortfallTiles(tilesVisible, products.length, rejectedCount)
      // The PUBLISHED residual (thermos A1, PR #188 review): printed-price
      // values NO emitted item claimed. Every batch item — product or reject —
      // claims the price-string values it consumed (its shelf price plus every
      // Rp-style string its own name/promo/period carries), so a tile printing
      // TWO amounts (the F6b BELI-N dual-price tile, QA-01's one-day-price
      // chip) claims both and never fabricates a phantom `tile_unextracted`
      // into itemsRejected (contract surface), the rejectedItems sample,
      // rejected-items.log or rejectRate. What remains — a value the visible
      // count saw but nothing in the batch consumed — is the guard's count.
      const unclaimed = unclaimedTiles(visibleValues, printedPriceValues(pageRawItems))
      if (unclaimed > 0) {
        entry.itemsRejected += unclaimed
        ;(entry.rejects ??= emptyRejectHistogram()).tile_unextracted += unclaimed
        const unextractedName = `${unclaimed} priced tile(s) visible in the OCR output but unextracted`
        log(
          `[pipeline] ${store.slug}: ${image.filename} shortfall ${unclaimed} tile(s) counted as tile_unextracted`
        )
        yield* recordRejectSample(options, store.slug, entry, image.filename, {
          name: unextractedName,
          reason: 'tile_unextracted',
        })
      }
      entry.recall = recordPageRecall(entry.recall, {
        image: image.filename,
        tilesVisible,
        tilesExtracted: products.length,
        tilesUnextracted: rawShortfall,
        secondPass,
      })
      // Shadow-OCR audit (issue #367): only fresh pages ever reach this loop
      // (MD5-cached images are existingImages), so the gate here can never
      // re-OCR a page that was already paid for. One shadow call with ONE
      // transient retry — a failure is swallowed inside runShadowAudit (the
      // store never fails) but is COUNTED in entry.auditHealth, and the diff
      // lands in entry.audit as measurement only.
      // Issue #373 review item 3: takeSample applies the RUN-level budget on
      // top of the gate — this store's even share plus the run total — so the
      // #367 Indomaret-36 pattern (one store, 36 samples, 36 failures) cannot
      // repeat. A failed attempt spends its slot and is COUNTED (recordSample).
      if (shadowOcr && takeSample(audit, freshPageIndex, auditAcc.attempts)) {
        // The shadow sample is an OCR model call — it counts as ocrMs (the
        // gate is measurement-only; off by default it never opens a span).
        clock.start('ocr')
        const shadowItems = yield* runShadowAudit(
          shadowOcr,
          store.slug,
          bytes,
          image.contentType,
          log
        )
        clock.stop('ocr')
        recordSample(auditAcc, { primary: products, shadowItems, imageFilename: image.filename })
        // The contract object only exists once a sample produced items (as
        // before); the health counters are written on EVERY attempt, so a
        // failed sample is visible instead of "audit was off" — and a later
        // store failure keeps whatever was measured.
        if (shadowItems) entry.audit = summarizeAudit(auditAcc)
        entry.auditHealth = summarizeAuditHealth(auditAcc)
      }
      freshPageIndex += 1
      imageProducts.push({
        storeSlug: store.slug,
        // The same evidence URL as the outbox line above: one decision, one
        // field — the payload's brochureUrl and the review pair's LEFT link
        // both resolve to it (payload.ts takes the first present of
        // itemBrochureUrls → brochureUrl).
        brochureUrl: evidenceUrl,
        // Issue #380: the retailer campaign page, kept next to brochureUrl so
        // a live observation's review card can link both the page image and
        // its source page. Distinct the moment brochureUrl is an object URL
        // (live); on a dry run the two coincide, which is the point.
        sourceUrl: image.brochureUrl,
        page: pageByImageUrl.get(image.imageUrl) ?? null,
        ocrModel: usedModel,
        products,
      })

      // Publish-stage upload (issue #293): AFTER the outbox append, BEFORE
      // rememberProcessed — an upload failure leaves this run's items in the
      // outbox for next-run replay, and the image is not remembered, so the
      // next run re-downloads, re-OCRs, and re-uploads (idempotent PUT). A
      // referenced-but-missing object cannot persist beyond the retry
      // horizon. Same bounded duplicate-OCR cost the append-before-remember
      // comment above already accepts.
      const uploadOptions: BrochureUploadOptions = {
        ingestUrl: options.ingestUrl,
        ingestSecret: options.ingestSecret,
        dryRun: options.dryRun,
        fetch: options.publishFetch,
        sleep: options.sleep,
        log,
      }
      // Always called: dry-run skips the PUT inside uploadBrochure but still
      // WARNs on oversize bytes (thermos A2, PR #9) — a rehearsal must observe
      // the coming refusal, so the guard cannot sit behind a call-site skip.
      // The status counter stays production-only: nothing uploaded, nothing
      // counted.
      clock.start('upload')
      yield* uploadBrochure(bytes, uploadTarget, uploadOptions)
      clock.stop('upload')
      if (!options.dryRun) {
        entry.brochuresUploaded = (entry.brochuresUploaded ?? 0) + 1
      }

      // The outbox append happened inside appendValidatedBatch — BEFORE the
      // novelty state here: if the run dies (or the append fails) between the
      // two, the worst case is one duplicate OCR of this image on the next
      // run — never paid-for items stranded outside every run-*.jsonl. A
      // same-UTC-day recovery dedupes through the (product_id, source_id,
      // observed_date) upsert; a cross-day recovery costs one extra
      // re-observation row — bounded, and preferable to stranding.
      // The perceptual hash (F8) rides the SAME checkpoint for the same
      // reason: recorded only once the image is genuinely processed, so the
      // next run's perceptual fallback can never mask an image whose OCR
      // never succeeded. An image without a hash (undecodable bytes) records
      // nothing and simply never participates in the comparison.
      rememberProcessed(state, image.md5)
      if (image.phash && image.dimensions) {
        rememberPerceptual(state, {
          md5: image.md5,
          phash: image.phash,
          width: image.dimensions.width,
          height: image.dimensions.height,
          at: scrapedAt,
        })
      }
      state.lastRun = scrapedAt
      yield* saveState(state, stateFile)
    }

    state.lastRun = scrapedAt
    yield* saveState(state, stateFile)

    return imageProducts
  })
}

/**
 * CatalogItem → the raw-item shape validateProduct consumes. The same
 * name/price gates an OCR item faces, so a catalog source can never sneak a
 * junk price past the payload.
 */
function catalogItemToRaw(item: CatalogItem): RawOcrItem {
  return {
    name: item.name,
    brand: item.brand,
    unit: item.unit,
    price: item.price,
    // Issue #204 (LOTTE member cards): a catalog source's printed member
    // price rides the same sanitize path as the OCR field (#627 part 2) —
    // the shelf price is never substituted, the backend compares on the
    // lower of the two.
    memberPrice: item.memberPrice ?? null,
    // Issue #375: a catalog source's original/strikethrough price rides the
    // same sanitize path as the OCR field (null when the card shows none —
    // no catalog source has yet).
    originalPrice: item.originalPrice ?? null,
    // Issue #363: a catalog price comes from the site's rendered card text,
    // not OCR, so the OCR misread bounds (the 1M cap) must not apply — only
    // the parse-level gates stay shared.
    priceFromDom: true,
    promo: item.promoLabels ?? null,
    // Issue #375 (Tip Top): the source's own period text rides the payload's
    // parsePeriod — the same flow an OCR item's period takes.
    period: item.period ?? null,
    // Issue #31: item evidence does NOT ride the raw item. The plugin settled
    // its page's crops before returning, so the run holds URLs (on the
    // CatalogItem) and never bytes; validation has nothing to read here.
  }
}

/**
 * The "settle was skipped" line for a store run (issue #31, thermos B1) —
 * null when every captured crop came back settled.
 *
 * Capture is a plugin capability and the settle is the plugin's call, so the
 * pipeline cannot make the handoff happen; it can only notice that it did not.
 * An item still carrying `ItemEvidence` here came from a plugin that captured
 * but never called `FetchContext.uploadEvidence`: the raw item never carries
 * the bytes and the payload reads only `evidenceUrl`, so without this line the
 * crops are dropped in silence (the shortfall measure already ran before the
 * settle and found them captured, and `brochuresUploaded` just stays low).
 * Evidence is best-effort by contract — this is a warning, never a run failure.
 */
export function unsettledEvidenceWarning(
  storeSlug: string,
  items: readonly CatalogItem[]
): string | null {
  const unsettled = items.filter((item) => item.evidence)
  if (unsettled.length === 0) return null
  // The pages whose crops were dropped, capped: one line names the problem
  // without listing a thousand items.
  const pageUrls = new Set<string>()
  for (const item of unsettled) if (item.pageUrl) pageUrls.add(item.pageUrl)
  const pages = [...pageUrls].slice(0, 2)
  return (
    `${storeSlug}: ${unsettled.length} of ${items.length} captured item crop(s) reached the ` +
    'stage unsettled — the plugin never called FetchContext.uploadEvidence, so those crops are ' +
    'dropped and their items keep the page URL' +
    (pages.length > 0 ? ` (pages: ${pages.join(', ')})` : '')
  )
}

/**
 * The one bounded perceptual-skip warning line (B2, thermos review on F8).
 * The skip reason (both hashes, the matched md5) stays in the journal and
 * the run's skip records; this line is the status.json/report surface the
 * monitor watches — naming the count and the first matched pair, the audit
 * detail stays in the logs.
 *
 * The embedded basenames are the line's only unbounded part (#192 review
 * residual): a pathologically long object name would push the line past the
 * contract's per-warning 500-char cap (`contract/src/index.ts` warnings —
 * `maxLength(500)`, no exported constant yet, same as INGEST_ITEM_CAPS) and
 * 400 the WHOLE run report at publish — a failure the report POST swallows
 * (Effect.ignore), so one long name would lose every store's report
 * silently. The fixed text is measured, the remainder is the names' budget
 * split evenly across the (at most three) shown names with their ', ' joins
 * accounted for, and every basename is clamped capPairUrl-style
 * (`clampToCodePoint`, payload.ts) — so the composed line can never exceed
 * the cap regardless of name length.
 */
export function perceptualSkipWarning(
  skips: ReadonlyArray<{ imageUrl: string; reason: string }>,
  windowDays: number
): string {
  const firstMatch = /processed (\S{8})/.exec(skips[0]?.reason ?? '')?.[1]
  const head =
    `perceptual_duplication: ${skips.length} page(s) skipped — same picture as ` +
    `an image processed within the ${windowDays}-day window` +
    (firstMatch ? ` (first match: processed md5 ${firstMatch}…; files: ` : '')
  const tail =
    (firstMatch ? ')' : '') +
    '. A price-text-only refresh is perceptually identical and is NOT ' +
    're-OCR’d during the window (owner-accepted trade-off).'
  const shown = skips.slice(0, 3)
  // names only render when firstMatch does (the caller never passes an empty
  // list); the budget math keys on the shown count so even three
  // pathological names together stay inside the cap.
  const nameCap = Math.max(
    1,
    Math.floor((WARNING_CAP - head.length - tail.length - 2 * (shown.length - 1)) / shown.length)
  )
  const names = shown.map((skip) =>
    clampToCodePoint(skip.imageUrl.slice(skip.imageUrl.lastIndexOf('/') + 1), nameCap)
  )
  return head + (firstMatch ? names.join(', ') : '') + tail
}

/**
 * The capped reject-sample protocol, ONE definition (thermos B1, PR #188
 * review — the brochure batch and the recall shortfall block had drifted):
 * the first REJECTED_ITEMS_CAP rejects ride the run report (issue #362), each
 * field truncated to the contract caps (thermos A1, PR #364 — the strings are
 * unbounded upstream and one over-cap field would 400 the ENTIRE report at
 * the strict ingest), and the full untruncated line always appends to
 * rejected-items.log.
 */
function recordRejectSample(
  options: PipelineOptions,
  storeSlug: string,
  entry: PipelineStatus['stores'][string],
  imageFilename: string,
  reject: { name?: string; reason: string }
): Effect.Effect<void, StateIo> {
  return Effect.gen(function* () {
    if ((entry.rejectedItems?.length ?? 0) < REJECTED_ITEMS_CAP) {
      ;(entry.rejectedItems ??= []).push({
        source: imageFilename.slice(0, REJECTED_ITEM_LIMITS.source),
        name: reject.name?.slice(0, REJECTED_ITEM_LIMITS.name),
        reason: reject.reason.slice(0, REJECTED_ITEM_LIMITS.reason),
      })
    }
    yield* ioTry('append', path.join(options.stateDir, 'rejected-items.log'), () =>
      logRejectedItem(options.stateDir, {
        storeSlug,
        imageFilename,
        name: reject.name,
        reason: reject.reason,
      })
    )
  })
}

/**
 * Validate one batch of raw items, log the rejects, update the entry
 * counters, and append the batch to the run's outbox file — the at-least-once
 * mechanics shared by the brochure and catalog store paths, so the outbox
 * line shape and the reject logging have exactly one definition. Returns the
 * validated products (plus their per-item evidence URLs, when the batch
 * carried any — issue #29).
 */
function appendValidatedBatch(
  options: PipelineOptions,
  storeSlug: string,
  runItemsFile: string,
  entry: PipelineStatus['stores'][string],
  batch: {
    brochureUrl: string | null
    /** Issue #380: the retailer campaign/listing page, riding the outbox line. */
    sourceUrl: string | null
    imageFilename: string
    /** Contract v2 provenance: source page position / OCR model actually used. */
    page?: number | null
    ocrModel?: string | null
    /**
     * Issue #29: per-raw-item evidence URLs, index-aligned with rawItems —
     * filtered here alongside the products so the retained list still maps
     * 1:1 onto the validated products the outbox line carries.
     */
    itemBrochureUrls?: (string | null)[]
    rawItems: RawOcrItem[]
  },
  scrapedAt: string
): Effect.Effect<ValidatedBatch, StoreRunError> {
  return Effect.gen(function* () {
    const products: ValidatedProduct[] = []
    // Kept URLs are pushed only for VALIDATED items, in the same order, so
    // the pair (products[i], itemBrochureUrls[i]) is the item↔crop mapping
    // every downstream consumer (payload, match pairs, replay) relies on.
    const keptUrls: (string | null)[] = []
    let sawUrl = false
    // The batch's reject tally (QA-05): every raw item lands in exactly one
    // of the two buckets, so products.length + rejectedCount === rawItems.
    let rejectedCount = 0
    for (const [index, raw] of batch.rawItems.entries()) {
      // QA-01: the validation-time date checks need the run's observation date
      // — the same date the staged line carries (`scrapedAt`) and the date the
      // payload will publish under, so the off-day reject here and the
      // payload-time selection can never disagree.
      const [product, rejectReason] = validateProduct(raw, batch.imageFilename, {
        observedDate: scrapedAt.slice(0, 10),
      })
      if (product) {
        // QA-04 (2026-11-18 OCR QA): a membership badge with a lone price
        // publishes the contract's explicit member-only representation
        // (price = the member price, memberPrice null) — and is FLAGGED so
        // the substitution is never silent. The pair-missing shape never
        // reaches this branch (validateProduct rejects it); the flag rides
        // status.json only (the published payload cannot carry it — the
        // contract surface is unchanged).
        if (membershipPairState(product) === 'member_only') {
          entry.memberOnlyFlagged = (entry.memberOnlyFlagged ?? 0) + 1
        }
        products.push(product)
        if (batch.itemBrochureUrls) {
          const url = batch.itemBrochureUrls[index] ?? null
          if (url !== null) sawUrl = true
          keptUrls.push(url)
        }
      } else {
        rejectedCount += 1
        entry.itemsRejected++
        // Issue #373 review items 3 + 4: every reject lands in the FULL
        // histogram (banner_like included) — the 10-row sample below stays the
        // report's copy, the histogram is the monitor's count.
        bumpReject((entry.rejects ??= emptyRejectHistogram()), rejectReason!)
        const name = raw.name ? String(raw.name) : undefined
        // Issue #362: the first 10 rejects ride the run report (same data the
        // log line below carries); the count increments for every reject
        // regardless, and the log stays the full audit trail. The report copy
        // truncates each field to the contract caps (thermos A1, PR #364):
        // the strings are unbounded upstream (an OCR/catalog name can be any
        // length, and a price_invalid reason embeds the raw price string) and
        // one over-cap field would 400 the ENTIRE report at the strict
        // ingest — silently losing every store's run data.
        yield* recordRejectSample(options, storeSlug, entry, batch.imageFilename, {
          name,
          reason: rejectReason!,
        })
      }
    }
    entry.itemsExtracted += products.length
    const itemBrochureUrls = sawUrl ? keptUrls : undefined
    // The line carries this run's scrapedAt so a later replay keeps the
    // original observed date, and sourceUrl (#380) so the replayed batch
    // keeps the retailer campaign/listing page evidence. Legacy lines
    // predate the field and replay without it — no backfill. itemBrochureUrls
    // (issue #29) rides it too, written only when at least one item has a
    // crop — a batch with no evidence keeps the legacy line shape exactly.
    yield* ioTry('append', runItemsFile, () =>
      appendFile(
        runItemsFile,
        JSON.stringify({
          storeSlug,
          brochureUrl: batch.brochureUrl,
          sourceUrl: batch.sourceUrl,
          // Contract v2 provenance (§4.2) — replayed batches keep the source
          // page position and OCR model; catalog/legacy batches carry null.
          page: batch.page ?? null,
          ocrModel: batch.ocrModel ?? null,
          ...(itemBrochureUrls ? { itemBrochureUrls } : {}),
          products,
          scrapedAt,
        }) + '\n',
        'utf8'
      )
    )
    return { products, itemBrochureUrls, rejectedCount }
  })
}

/** The validated half of one staged batch (issue #29 added the URL list). */
interface ValidatedBatch {
  products: ValidatedProduct[]
  /**
   * Per-item evidence URLs aligned with `products` — `null` for an item with
   * no crop, and absent when NO item in the batch has one (a legacy-shaped
   * batch).
   */
  itemBrochureUrls?: (string | null)[]
  /**
   * How many raw items the batch rejected (OCR QA 2026-11-18, QA-05): the
   * brochure flow subtracts it from the page's tilesVisible so the
   * `tile_unextracted` class owns only tiles that left NEITHER a product NOR
   * a reject — an extracted-then-rejected tile must not be counted twice.
   */
  rejectedCount: number
}

/**
 * The plugin warning channel (issue #322, A4): a zero-card teaser campaign
 * (or a brochure page without a usable pdfUrl) is not structural churn on
 * its own — the plugin records it via ctx.warn and keeps going, and the
 * collected warnings attach to the store's status entry (push-time, so they
 * survive a later failure) to ride status.json and the run report with the
 * offending URL. Only the plugins' churn sentinels fail the store.
 */
function warningChannel(
  slug: string,
  entry: PipelineStatus['stores'][string],
  log: LogFn
): { warn: (message: string) => void } {
  const collected: string[] = []
  return {
    warn: (message) => {
      collected.push(message)
      entry.warnings = collected
      log(`[pipeline] ${slug}: ${message}`)
    },
  }
}

/**
 * Issue #114: the typed scrape-signal channel shared by catalogue plugins.
 * One concern: fold the plugin's incremental `ScrapeSignal` into the store's
 * status entry as the store-level `emptyCampaigns: n/visited` summary plus the
 * per-page reads, and keep it status.json-only — reportRun strips it (the
 * RumaQ contract has no field; carrying it to the monitor needs a contract
 * PR). The per-page human lines are the plugin's warnings, already logged and
 * report-carried; this hook is the machine-readable surface.
 */
function scrapeSignalChannel(entry: PipelineStatus['stores'][string]): {
  record: (signal: ScrapeSignal) => void
  /** The one-line journal summary of the last signal, or null when none. */
  summary: () => string | null
} {
  let last: ScrapeSignal | undefined
  return {
    record: (signal) => {
      last = signal
      entry.scrapeSignal = {
        emptyCampaigns: `${signal.empty}/${signal.visited}`,
        pages: signal.pages,
      }
    },
    summary: () => {
      if (!last) return null
      // Issue #114 review B2: ONE class-split wording, shared with the store's
      // warning and churn error (`describeCampaignPageSplit`).
      return (
        `empty campaigns ${last.empty}/${last.visited} visited ` +
        `(${describeCampaignPageSplit(last.emptyClasses)})`
      )
    },
  }
}

/**
 * Catalog stores (Astro): no images, no novelty state, no OCR — items go
 * straight to validation. Each source page becomes one outbox batch, the
 * same at-least-once file the brochure stores write, so a crash between
 * scrape and publish replays the items next run instead of losing them.
 */
function processCatalogStore(
  plugin: CatalogStorePlugin,
  options: PipelineOptions,
  scrapedAt: string,
  entry: PipelineStatus['stores'][string],
  log: LogFn,
  clock: StageClock
): Effect.Effect<ImageProducts[], StoreRunError> {
  const store = plugin.config
  const fetcher = createStoreFetcher(store, {
    fetch: options.fetch,
    log,
    sleep: options.sleep,
    // The launcher must ride the catalog path too (issue #322, design-arch
    // §2.1/D5): the first catalog+browser store would otherwise boot real
    // Playwright inside tests and bypass every injected fake.
    launcher: options.launcher,
    // Issue #54/#64: see processStore — the fetch budget (and the run
    // deadline) abort in-flight work through this signal.
    signal: options.abortSignal,
  })

  // Compact scrape date — the R2 key's age segment for item evidence, the
  // same segment the brochure flow uses (issue #29).
  const compactDate = scrapedAt.slice(0, 10).replace(/-/g, '')
  // One warning channel for the whole store (the plugin's captures AND the
  // pipeline's item-evidence uploads write to it, issue #29).
  const warnChannel = warningChannel(store.slug, entry, log)
  // The browser tier's per-card capture (issue #29) — absent on the plain
  // tier, where the plugin keeps today's page-URL evidence.
  const captureCards = captureCapability(fetcher)
  // Issue #25: the server-action POST — present on the plain tier only
  // (the browser dispatch omits it; the escape hatch is deliberately
  // unbuilt). Absent = the plugin's responsibility to degrade (lotte-grosir
  // is plain-strategy, so the pipeline always hands it one).
  const fetchAction = actionCapability(fetcher)
  // Issue #114: the typed churn signal, folded into status.json as it arrives.
  const scrapeSignal = scrapeSignalChannel(entry)
  // Issue #204: the plugin checkpoint capability. The plugin stages its blob
  // (commit) and the pipeline persists it ONLY after the store's batches are
  // appended to the run outbox (append-before-remember): a crash between
  // listItems and the append leaves the previous checkpoint in force, so the
  // next run re-fetches the affected editions instead of skipping them with
  // nothing staged to replay. A failed persist is a warn — the checkpoint is
  // an optimization (the next run re-derives everything), never truth.
  const checkpointFile = path.join(options.stateDir, store.slug, 'store-state.json')
  let stagedCheckpoint: unknown
  let staged = false
  const storeCheckpoint = {
    load: () => loadStoreCheckpoint(checkpointFile),
    commit: (state: unknown) => {
      stagedCheckpoint = state
      staged = true
    },
  }

  return Effect.gen(function* () {
    // Issue #31: the plugin settles each page's crops through this uploader
    // WHILE that page's items are the only ones resident, so the fetch leg
    // (not a post-scrape stage) is where evidence PUTs happen. One uploader
    // per store run keeps the breaker's per-run meaning.
    const uploadEvidence = createItemEvidenceUploader({
      store,
      compactDate,
      options,
      entry,
      log,
      warn: warnChannel.warn,
      clock,
    })
    clock.start('fetch')
    const items = yield* plugin.listItems({
      fetchHtml: (url) => fetcher.fetchHtml(url),
      fetchRendered: (url, opts) => fetcher.fetchRendered(url, opts),
      captureCards,
      uploadEvidence,
      fetchDocument: (url) => fetcher.fetchDocument(url),
      renderPdf: options.renderPdf ?? renderPdfPages,
      warn: warnChannel.warn,
      // Issue #114: the typed churn evidence (per-page read + the
      // `emptyCampaigns: n/visited` summary) lands on status.json, so a store
      // the budget later cuts still names what the cycle saw.
      recordScrapeSignal: scrapeSignal.record,
      // Issue #25: the server-action POST capability and the plugin-level
      // reject channel (§11.3) — the plugin's bblm_tier_pricing rows bump the
      // named histogram bucket here; unknown reasons fall to 'other' via
      // reasonBucket, so the mechanism cannot mistrinate.
      fetchAction,
      recordReject: (reason, count) => {
        const histogram = (entry.rejects ??= emptyRejectHistogram())
        histogram[reasonBucket(reason)] += count
      },
      // Issue #204: the checkpoint capability (load + stage; the write
      // happens after the outbox append below).
      storeCheckpoint,
      runStartedAt: scrapedAt,
    })
    clock.stop('fetch')
    // Issue #64: a catalogue store's whole network leg is listItems (listing
    // scrape + per-page evidence PUTs); the catalog flow below is local
    // validation and outbox appends. Report the fetch leg done here so the
    // per-store budget stops racing the store.
    options.onFetchLegDone?.()
    // The catalog flow is local validation + outbox appends; the crops were
    // already uploaded per page (issue #31), so only their URLs reach it.
    const imageProducts = yield* runCatalogFlow({
      store,
      items,
      options,
      scrapedAt,
      entry,
      log,
      warn: warnChannel.warn,
    })
    // Issue #204: the batches are appended — the staged checkpoint (if the
    // plugin committed one) is now durable-safe to write. A failed write is
    // a warn, never a store failure: the next run re-derives everything.
    if (staged) {
      const saved = yield* saveStoreCheckpoint(stagedCheckpoint, checkpointFile)
      if (!saved) {
        warnChannel.warn(
          `${store.slug}: checkpoint write failed (${checkpointFile}) — the next run re-fetches every edition`
        )
      }
    }
    return imageProducts
  }).pipe(
    Effect.onExit(() =>
      // Issue #114: one journal line per catalogue store names the churn
      // evidence the typed signal recorded (the per-page detail stays in
      // status.json) — on success AND on the failure path, so a store that
      // reddened still reports what it saw before the verdict/timeout. A
      // finalizer must never change the store's outcome: a closed stdout
      // (EPIPE) logging this line must not defect the exit, and the browser
      // close still runs either way.
      Effect.sync(() => {
        try {
          const summary = scrapeSignal.summary()
          if (summary) log(`[pipeline] ${store.slug}: ${summary}`)
        } catch {
          // Observability only; the store outcome is already decided.
        }
      }).pipe(Effect.andThen(Effect.promise(() => fetcher.close())))
    )
  )
}

/**
 * The browser tier's card-capture capability, expressed once (thermos B3, PR
 * #30): `StoreFetcher.fetchRenderedCards` is optional (the plain tier omits
 * it), and `FetchContext.captureCards` is the plugin-facing shape it feeds.
 * One adapter, so the two catalogue entry points cannot drift on whether
 * capture is offered.
 */
function captureCapability(fetcher: StoreFetcher): FetchContext['captureCards'] {
  const cards = fetcher.fetchRenderedCards
  return cards === undefined ? undefined : (url, opts) => cards(url, opts)
}

/**
 * The plain tier's server-action POST capability, expressed once (issue #25,
 * mirroring captureCapability above): `StoreFetcher.fetchAction` is optional
 * (the browser tier omits it), and `FetchContext.fetchAction` is the
 * plugin-facing shape it feeds. One adapter, so the two catalogue entry
 * points cannot drift on whether a POST is offered.
 */
function actionCapability(fetcher: StoreFetcher): FetchContext['fetchAction'] {
  const action = fetcher.fetchAction
  return action === undefined ? undefined : (url, opts) => action(url, opts)
}

/**
 * Consecutive failed evidence uploads after which a run stops attempting
 * them. A systematic failure (wrong URL, dead credentials, a deploy-order
 * 404) would otherwise pay a retry ladder per item — ~1,000 PUTs on an
 * alfamart night. Past three the store keeps today's page-URL evidence and
 * the warning names the cause. Exported with the pool size below so the bound
 * the tests pin is the bound the code ships.
 *
 * The counter is per RUN and, under the pool, COMPLETION-ordered (thermos B2,
 * PR #34): any success resets it, including a success that was already in
 * flight when a failure landed, so a mixed failure/success run keeps
 * uploading and only a fault where every attempt fails stops the run. A
 * retried-then-succeeded PUT is a success — the ladder inside uploadBrochure
 * is what turns a transient 429/5xx into one, and the breaker only ever sees
 * the ladder's final outcome.
 */
export const EVIDENCE_UPLOAD_BREAKER = 3

/**
 * How many evidence PUTs one page batch keeps in flight (issue #33). The
 * first live run paid the evidence leg sequentially: 999 PUTs × ~0.69 s =
 * 686 s, the dominant added cost of #29 (capture itself was ~37 s for 30
 * pages), so the pool is what turns that leg into ~2 minutes at the same
 * measured latency. Six is deliberately small — the brochures endpoint is
 * shared by every store's page images, the VPS has one small uplink, and the
 * breaker has to stay cheap: with N in flight, a systematic fault can waste
 * at most EVIDENCE_UPLOAD_BREAKER + N - 1 PUTs before scheduling stops.
 *
 * That bound is in PUTs, not requests (thermos B2, PR #34): each PUT carries
 * the upload's retry ladder (`retries: 3`, so up to four attempts), so a
 * retryable systematic fault costs up to 8 × 4 = 32 HTTP requests — one
 * page's worth, never one per item — while a fatal 401/403/400/404 costs
 * exactly the 8 (no retries). The pre-pool code peaked at ~12 requests
 * (three PUTs × four attempts).
 */
export const EVIDENCE_UPLOAD_CONCURRENCY = 6

/** Per-run state of the evidence-upload breaker (one catalogue store run). */
interface EvidenceUploadCircuit {
  consecutiveFailures: number
  disabled: boolean
}

/**
 * Issue #29/#31: the pipeline half of catalogue item evidence — the
 * capability a catalogue/hybrid plugin receives as
 * `FetchContext.uploadEvidence` and calls once per page, while that page's
 * items (and their crops) are the only thing resident.
 *
 * The upload itself is unchanged since #29: each crop rides
 * publish/brochures.ts (same endpoint, bearer channel, retry engine and
 * idempotent PUT as page images) under the deterministic per-item key, the
 * PUTs run in a bounded pool (EVIDENCE_UPLOAD_CONCURRENCY) with
 * index-aligned results, and a failure is a per-page warning that leaves the
 * item on the page URL — evidence never costs the price data.
 *
 * What #31 changes is WHEN, and therefore what memory the run retains. #29
 * uploaded after the whole batch was staged, so every crop of every page was
 * retained until the store run finished (maxPages × 250 × 256 KB worst case,
 * ~2.5 GB at Alfamart's page count). This uploader runs per PAGE: the
 * returned items carry only the stored object URL, and the bytes are dropped
 * here, so the run's peak retained crop memory is one page's crops.
 *
 * The breaker keeps its per-RUN meaning: one circuit per store run, created
 * with this uploader, so a dead object store still disables uploads for
 * every following page instead of re-paying a retry ladder per page.
 */
export function createItemEvidenceUploader(input: {
  store: StoreConfig
  /** Compact scrape date (YYYYMMDD) — the object key's age segment. */
  compactDate: string
  options: PipelineOptions
  entry: PipelineStatus['stores'][string]
  log: LogFn
  warn: (message: string) => void
  clock: StageClock
}): (pageUrl: string, items: readonly CatalogItem[]) => Effect.Effect<CatalogItem[]> {
  const { store, compactDate, options, entry, log, warn, clock } = input
  const uploadOptions: BrochureUploadOptions = {
    ingestUrl: options.ingestUrl,
    ingestSecret: options.ingestSecret,
    dryRun: options.dryRun,
    fetch: options.publishFetch,
    sleep: options.sleep,
    log,
  }
  // One breaker for the whole store run (issue #29), not one per page.
  const circuit: EvidenceUploadCircuit = { consecutiveFailures: 0, disabled: false }

  return (pageUrl, items) =>
    Effect.gen(function* () {
      // Index-aligned result: urls[i] is items[i]'s object URL (or null).
      // Filled in place, so the outbox line's positional item↔crop contract is
      // independent of the order the pool's PUTs complete in.
      const urls: (string | null)[] = items.map(() => null)
      let attempted = 0
      let failures = 0
      let firstFailure: string | null = null
      // Issue #31: the page's PUTs now happen INSIDE its fetch leg, so the
      // fetch span pauses for them — the time is uploadMs, never counted in
      // fetchMs as well (issue #409's spans stay a partition). ONE upload span
      // wraps the page's whole pool: per-PUT open/close pairs would overwrite
      // each other's start (the clock keeps one open span per label), and the
      // pool's wall clock is the number the stage is for. This uploader calls
      // pages sequentially, but the fetch pause is refcounted (issue #115), so
      // a future concurrent uploader's pause cannot be undone by this one's
      // resume. The upload span itself is still single-slot: keep the calls
      // sequential until that changes too.
      clock.pause('fetch')
      clock.start('upload')
      yield* Effect.forEach(
        items,
        (item, index) =>
          Effect.gen(function* () {
            const evidence = item.evidence
            if (!evidence || evidence.bytes.byteLength === 0) return
            // The breaker (see EVIDENCE_UPLOAD_BREAKER): once the run has
            // proven uploads cannot succeed, stop attempting — every remaining
            // item keeps the page URL, which is exactly the pre-#29 evidence.
            // Checked at scheduling time, so the pool's in-flight PUTs finish
            // and nothing new starts.
            if (circuit.disabled) return
            const target: BrochureUploadTarget = {
              storeSlug: store.slug,
              date: compactDate,
              // Deterministic per-item key: the same page + the item's own
              // capture key always resolves to the same object, so a re-run (or
              // a duplicate promo on a second campaign page) re-PUTs rather than
              // accumulating objects. The identity is the card key, never the
              // NAME (thermos A1, PR #30): names repeat on a page, so a
              // name-keyed object let one product's crop overwrite another's.
              // The page in the key is the ITEM's own page URL when it has one
              // (Hari-Hari's price items carry the tweet deep link) — the same
              // input #29 hashed from its per-page batches, so moving the upload
              // earlier renames no object a replay might already reference. An
              // item with no page of its own is keyed on the page the plugin
              // settled (thermos B2, PR #38): #29 hashed the empty group key for
              // those, and no store produces one today.
              filename: itemEvidenceFilename(
                item.pageUrl ?? pageUrl,
                itemEvidenceIdentity(evidence.key, String(item.name ?? ''))
              ),
              contentType: evidence.contentType,
            }
            attempted++
            // Always called: dry-run skips the PUT inside uploadBrochure but
            // still WARNs on oversize bytes, so the guard cannot sit behind a
            // call-site skip.
            const outcome = yield* uploadBrochure(evidence.bytes, target, uploadOptions).pipe(
              Effect.result
            )
            if (outcome._tag === 'Failure') {
              failures++
              firstFailure ??= String(outcome.failure)
              circuit.consecutiveFailures++
              if (!circuit.disabled && circuit.consecutiveFailures >= EVIDENCE_UPLOAD_BREAKER) {
                circuit.disabled = true
                warn(
                  `item evidence: disabling card-crop uploads for the rest of this run after ` +
                    `${circuit.consecutiveFailures} consecutive failures — the remaining items keep ` +
                    `the page URL (last failure: ${firstFailure})`
                )
              }
              return
            }
            circuit.consecutiveFailures = 0
            // A dry run makes no PUT (uploadBrochure skips it), so there is no
            // object to point the observation at (thermos A3, PR #30). Staging
            // the URL anyway left an outbox line referencing an object that was
            // never created — and a dry-run line survives to the next LIVE run,
            // which replays it and publishes a brochureUrl that 404s. Null keeps
            // the item on the page URL, which is what this run would have
            // published.
            if (options.dryRun) return
            entry.brochuresUploaded = (entry.brochuresUploaded ?? 0) + 1
            urls[index] = brochureObjectUrl(target)
          }),
        { concurrency: EVIDENCE_UPLOAD_CONCURRENCY }
      ).pipe(
        // Close the pair on every exit (a defect included) and hand the fetch
        // span back: the plugin's page loop continues inside it.
        Effect.ensuring(
          Effect.sync(() => {
            clock.stop('upload')
            clock.resume('fetch')
          })
        )
      )
      if (failures > 0) {
        // One warning per page, never per item: a systematic failure (wrong
        // URL, credentials) is one operator-visible line, and every affected
        // item keeps the page URL — the price data still publishes.
        warn(
          `item evidence: ${failures}/${attempted} card crop upload(s) failed on ` +
            `${pageUrl.length > 0 ? pageUrl : '(items without a page)'} — those items keep ` +
            `the page URL (first failure: ${firstFailure})`
        )
      }
      // Issue #31, the structural half: return the items WITHOUT the bytes.
      // These returned items are what the plugin appends to the run's list, so
      // no crop outlives its page — the peak resident set is one page's crops,
      // and the only evidence that flows on is the object URL.
      return items.map((item, index) => ({
        ...item,
        evidence: null,
        evidenceUrl: urls[index] ?? null,
      }))
    })
}

/**
 * The catalog flow's shared body (issue #375): group validated-shape items
 * by source page, one outbox batch per page. Used verbatim by the catalog
 * stores (processCatalogStore) and by the hybrid stores' text-item half
 * (processHybridStore) — one flow, one at-least-once discipline.
 */
function runCatalogFlow(input: {
  store: StoreConfig
  items: CatalogItem[]
  options: PipelineOptions
  scrapedAt: string
  entry: PipelineStatus['stores'][string]
  log: LogFn
  /** The store's warning channel (status.json + run report). */
  warn: (message: string) => void
}): Effect.Effect<ImageProducts[], StoreRunError> {
  const { store, items, options, scrapedAt, entry, log, warn } = input
  return Effect.gen(function* () {
    // Issue #31 (thermos B1): the pipeline no longer sees crop bytes — the
    // plugin settles them through FetchContext.uploadEvidence while the page is
    // the only material resident. An item that still carries them here skipped
    // that handoff; say so once, because nothing downstream can (the raw item
    // drops the bytes and the payload reads only evidenceUrl).
    const unsettled = unsettledEvidenceWarning(store.slug, items)
    if (unsettled !== null) warn(unsettled)

    // Pages that yielded at least one item; a page URL is optional on
    // CatalogItem, and an item without one has no page to count. (The
    // hybrid flow overwrites this afterwards with its tweet-page count.)
    const pageUrls = new Set<string>()
    for (const item of items) if (item.pageUrl) pageUrls.add(item.pageUrl)
    entry.pagesFound = pageUrls.size

    const byPage = new Map<string, CatalogItem[]>()
    for (const item of items) {
      const pageUrl = item.pageUrl ?? ''
      const pageItems = byPage.get(pageUrl)
      if (pageItems) pageItems.push(item)
      else byPage.set(pageUrl, [item])
    }

    // Per-run items file: one JSON line per page batch as soon as it is
    // validated, so a crashed run leaves the publishable payload on disk.
    const runItemsFile = path.join(
      options.stateDir,
      store.slug,
      `run-${scrapedAt.replace(/[:.]/g, '-')}.jsonl`
    )
    yield* ioTry('ensure-dir', path.dirname(runItemsFile), () =>
      mkdir(path.dirname(runItemsFile), { recursive: true })
    )

    const imageProducts: ImageProducts[] = []
    for (const [pageUrl, pageItems] of byPage) {
      // A catalog item without a source page carries no deep-link rather
      // than an empty URL — the same value is the page's sourceUrl (#380).
      // It is also the FALLBACK brochureUrl for items whose evidence could
      // not be captured/uploaded (issue #29), which is today's behaviour for
      // every item.
      const sourceUrl = pageUrl.length > 0 ? pageUrl : null
      const rawItems = pageItems.map(catalogItemToRaw)
      // Issue #31: the page settled its crops while it was live, so the
      // plugin already handed back ONLY object URLs (or null) — the bytes
      // never reach this flow. Index-aligned with rawItems, so a dry-run line
      // still carries no URL it never uploaded (thermos A3, PR #30) and a
      // replay still reuses exactly what was PUT.
      const itemBrochureUrls = pageItems.map((item) => item.evidenceUrl ?? null)
      const { products, itemBrochureUrls: keptUrls } = yield* appendValidatedBatch(
        options,
        store.slug,
        runItemsFile,
        entry,
        {
          brochureUrl: sourceUrl,
          sourceUrl,
          imageFilename: pageUrl,
          // Catalog data never goes through OCR: no source page number and
          // no model — the v2 provenance fields are explicitly null.
          page: null,
          ocrModel: null,
          itemBrochureUrls,
          rawItems,
        },
        scrapedAt
      )
      imageProducts.push({
        storeSlug: store.slug,
        brochureUrl: sourceUrl,
        sourceUrl,
        // Present only when at least one item carries a crop, so an
        // evidence-less batch keeps the legacy shape end to end.
        ...(keptUrls ? { itemBrochureUrls: keptUrls } : {}),
        products,
        scrapedAt,
      })
    }
    log(
      `[pipeline] catalog flow ${store.slug}: ${entry.itemsExtracted} items from ${byPage.size} page(s)`
    )
    return imageProducts
  })
}

/**
 * The hybrid store flow (issue #375, Hari-Hari): ONE source publishing
 * prices in two shapes, each riding its existing pipeline. The
 * platform-spend gate lives here, not in the plugin:
 *   - one X profile fetch per Asia/Jakarta calendar day (x-state.json's
 *     lastFetchDate) — the day is spent by the ATTEMPT, written before the
 *     fetch, so a blocked day is a skipped day and a manual same-day
 *     (same-WIB-day) Scrape-Now can never double-fetch, and an early-morning
 *     manual scrape cannot starve that night's 06:00 WIB automated fetch. A
 *     skip is green: pending outbox lines still replayed into this run's
 *     payload, warnings tell the story.
 *   - the snowflake watermark + window-gap detector: the plugin returns the
 *     full parsed status-id window (newest first); if the oldest id in the
 *     window is NEWER than the persisted watermark, the window failed to
 *     reach back to the previous position — tweets may have been missed
 *     between runs. That is a loud warning (status.json + run report), and
 *     the affected promo period routes to the manual fallback (IG/FB) per
 *     the issue — never a silent partial catalog.
 * The bot-challenge verdicts are deliberately NOT caught here (see
 * isHybridAccessVerdict): the store loop's existing mapping (needsProxy when
 * the proxy env var is unset, a reported per-store block once it is set) is
 * the lotte pattern the issue mandates.
 */
/**
 * The Asia/Jakarta calendar day of an ISO UTC timestamp, as YYYY-MM-DD
 * (en-CA; no dependency) — the one-fetch/day gate's key (review A2): the
 * nightly fires 06:00 WIB, so the operator's day is the meaningful
 * boundary.
 */
function jakartaDate(isoUtc: string): string {
  return new Date(isoUtc).toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' })
}

/**
 * Whether a hybrid plugin's failure is an ACCESS verdict the store loop must
 * own, instead of the blocked-day skip below (issue #12 C1).
 *
 * Both challenge tags carry the same meaning — "this egress cannot reach the
 * store" — and the store loop turns either one into the needs-proxy/blocked
 * outcome (`scrapeFailureCode` → 'blocked'), which is the operator-actionable
 * row the monitor reads. Swallowing them here instead spends the day's fetch
 * on a warning that names the wrong cause and leaves no `needsProxy` marker.
 * Everything else (transport, HTTP status, structural churn) keeps the
 * blocked-day semantics: the day is spent, the next run retries, and the
 * window-gap detector catches whatever was missed.
 */
export function isHybridAccessVerdict(error: unknown): boolean {
  return error instanceof BrowserTierRequired || error instanceof AntiBotChallenge
}

function processHybridStore(
  plugin: HybridStorePlugin,
  config: ScraperConfig,
  options: PipelineOptions,
  scrapedAt: string,
  entry: PipelineStatus['stores'][string],
  audit: AuditPlan,
  log: LogFn,
  clock: StageClock
): Effect.Effect<ImageProducts[], StoreRunError> {
  const store = plugin.config
  const stateFile = path.join(options.stateDir, store.slug, 'state.json')
  const xStateFile = path.join(options.stateDir, store.slug, 'x-state.json')
  // Compact scrape date — the images dir suffix and the R2 key's age segment.
  const compactDate = scrapedAt.slice(0, 10).replace(/-/g, '')
  const imagesDir = path.join(options.stateDir, store.slug, 'images', compactDate)
  const warnChannel = warningChannel(store.slug, entry, log)

  const fetcher = createStoreFetcher(store, {
    fetch: options.fetch,
    log,
    sleep: options.sleep,
    launcher: options.launcher,
    // Issue #54/#64: the store's FETCH budget (or the run deadline) aborts
    // in-flight fetches through this signal (browser close / plain-fetch
    // signal); the store-loop timer is the authoritative cut-off.
    signal: options.abortSignal,
  })

  return Effect.gen(function* () {
    const xState = yield* loadXState(xStateFile)
    // Review A2: the gate keys on the Asia/Jakarta calendar day (en-CA
    // renders ISO YYYY-MM-DD; no dependency) — the operator's day, not the
    // UTC date the 23:00 UTC fire time would otherwise spend 7 hours early.
    const today = jakartaDate(scrapedAt)
    if (xState.lastFetchDate === today) {
      const message =
        `X profile already fetched today (${today}) — one fetch/day policy, ` +
        'this run skipped the store (issue #375)'
      warnChannel.warn(message)
      // QA-08: the run must not read as a quiet day — the store never looked
      // at the source this cycle (the x-state marker above is the skip
      // record; this marker is its status.json surface).
      entry.blockedDay = true
      // Issue #64: nothing was fetched this run, so the per-store fetch budget
      // has nothing to bound — disarm it before the immediate return.
      options.onFetchLegDone?.()
      return []
    }
    // Spend the day BEFORE the fetch: an attempt is a spend. Persisted even
    // when everything after this point fails — a blocked day is a skipped
    // day, the next run retries (issue #375 transport rules).
    yield* saveXState({ ...xState, lastFetchDate: today }, xStateFile)

    // Issue #31: the profile page settles its tweet-card crops through this
    // uploader right after its price items are known — the same per-page
    // discipline as the catalog flow, one uploader (and breaker) per store
    // run.
    const uploadEvidence = createItemEvidenceUploader({
      store,
      compactDate,
      options,
      entry,
      log,
      warn: warnChannel.warn,
      clock,
    })
    clock.start('fetch')
    const result = yield* plugin
      .listHybrid({
        fetchHtml: (url) => fetcher.fetchHtml(url),
        fetchRendered: (url, opts) => fetcher.fetchRendered(url, opts),
        // Issue #29: the same one-profile page also crops each tweet card.
        captureCards: captureCapability(fetcher),
        uploadEvidence,
        fetchDocument: (url) => fetcher.fetchDocument(url),
        renderPdf: options.renderPdf ?? renderPdfPages,
        warn: warnChannel.warn,
        runStartedAt: scrapedAt,
      })
      .pipe(
        // Any non-verdict X-side failure (transport, HTTP status) is a
        // blocked day, not a red run: the day's spend is already persisted
        // above, the warning names the failure, and the window-gap detector
        // catches whatever was missed once access recovers (issue #375). A
        // bot-challenge verdict is NOT that: it rises to the store loop's
        // needs-proxy mapping (issue #12 C1), so a hybrid store that can
        // raise the sniff keeps the operator-actionable row.
        Effect.catchIf(
          (error) => !isHybridAccessVerdict(error),
          (error) =>
            Effect.sync(() => {
              // Issue #130 evidence gap (2026-11-19 night): the blocked-day
              // warning must answer WHICH egress the failed X fetch rode —
              // the transport-failure path carried no attribution, so a 30s
              // nav TIMEOUT under the new Apify key could not be told apart
              // from a direct-egress failure in status.json. The fragment is
              // the SAME env-name-only label the rendered-page evidence block
              // carries (proxyEvidenceLabel reads the same precedence the
              // fetch tiers compose from); the error string is the line's
              // only unbounded part, clamped #192-style so head and the
              // attribution tail always survive within the contract's
              // per-warning cap.
              // Thermos C1 on #202: a transport-timeout escalation failure
              // already carries its own ` [proxy=…]` fragment — strip it and
              // append the canonical label once, so the escalated night
              // carries exactly one attribution, and the tail-carrying clamp
              // still guarantees it survives.
              const errorLine = stripTrailingProxyFragment(String(error))
              warnChannel.warn(
                boundedWarningLine(
                  'X source fetch failed — blocked day skipped (next run retries): ',
                  errorLine,
                  ` [proxy=${proxyEvidenceLabel(store)}]`
                )
              )
              return {
                items: [],
                pages: [],
                window: null,
                failedEmbedIds: [],
              } satisfies HybridFetch
            })
        )
      )
    clock.stop('fetch')

    // Review A1: embeds that failed in a PREVIOUS run and are gone from
    // today's window are lost tweets — the guest window is the only
    // retrieval surface, so an id that slid out unprocessed can never be
    // re-fetched logged-out. Same manual-fallback semantics as the gap.
    // (A blocked day keeps the list: the ids may still be in tomorrow's
    // window, and the embed sweep retries them there.)
    if (result.window !== null && xState.failedEmbedIds.length > 0) {
      const windowSet = new Set(result.window)
      const lost = xState.failedEmbedIds.filter((id) => !windowSet.has(id))
      if (lost.length > 0) {
        warnChannel.warn(
          `Embed failures from earlier runs left the guest window unprocessed ` +
            `(${lost.join(', ')}) — those tweets can no longer be fetched logged-out; ` +
            'the affected promo period must be backfilled through the manual fallback ' +
            '(IG/FB) (issue #375 gap semantics for partial embed failures)'
        )
      }
    }

    // Watermark + window-gap detector. Ids are decimal strings (snowflakes
    // exceed 2^53); compareStatusIds orders them without BigInt.
    if (result.window === null) {
      // The blocked/empty day above: no ids seen, no watermark update — the
      // NEXT successful window's gap check catches anything missed today.
      log(`[pipeline] ${store.slug}: no status window this run (blocked day) — watermark kept`)
      // QA-08: the run must not read as a quiet day. A null window is the
      // ONE shape both silent skips produce — the plugin's zero-status-ids
      // verdict (the login wall / challenge the QA run saw) and the
      // transport-failure catch above — so the marker classifies this store
      // as `blocked_day` in the monitoring block.
      entry.blockedDay = true
    } else if (result.window.length > 0) {
      const newest = result.window[0]!
      const oldest = result.window[result.window.length - 1]!
      if (xState.watermark !== null && compareStatusIds(oldest, xState.watermark) > 0) {
        warnChannel.warn(
          `Window gap: oldest fetched status ${oldest} is newer than the watermark ` +
            `${xState.watermark} — the window failed to reach the previous position and ` +
            'tweets may have been missed between runs; the affected promo period must be ' +
            'backfilled through the manual fallback (IG/FB) instead of publishing partial ' +
            '(issue #375 window-gap detector)'
        )
      }
      const watermark =
        xState.watermark !== null && compareStatusIds(xState.watermark, newest) > 0
          ? xState.watermark
          : newest
      yield* saveXState(
        {
          lastFetchDate: today,
          watermark,
          oldestWindowId: oldest,
          failedEmbedIds: result.failedEmbedIds,
        },
        xStateFile
      )
    }

    // Text-tweet prices ride the catalog flow (per-tweet outbox batches,
    // astro semantics); page scans ride the brochure flow (novelty + OCR +
    // R2 upload, superindo semantics). Both share THIS store's fetcher —
    // one browser session, one profile fetch.
    const catalogBatches = yield* runCatalogFlow({
      store,
      items: result.items,
      options,
      scrapedAt,
      entry,
      log,
      warn: warnChannel.warn,
    })
    const brochureBatches = yield* runBrochureFlow({
      store,
      config,
      pages: result.pages,
      options,
      scrapedAt,
      entry,
      audit,
      log,
      fetcher,
      imagesDir,
      stateFile,
      compactDate,
      clock,
    })
    // pagesFound counts the source surfaces that produced material: the
    // text tweets' URLs plus the media-carrying tweets' URLs.
    const sourceUrls = new Set<string>()
    for (const item of result.items) if (item.pageUrl) sourceUrls.add(item.pageUrl)
    for (const page of result.pages) sourceUrls.add(page.brochureUrl)
    entry.pagesFound = sourceUrls.size
    log(
      `[pipeline] hybrid store ${store.slug}: ${catalogBatches.length} text batch(es), ` +
        `${brochureBatches.length} OCR batch(es)`
    )
    return [...catalogBatches, ...brochureBatches]
  }).pipe(Effect.onExit(() => Effect.promise(() => fetcher.close())))
}

/**
 * Owner directive 2026-11-07: embeddings are a hard dependency of matching.
 * The matcher aborts on an exhausted embedding quota (exit 2, the contract's
 * quota code) or on any other embedding unavailability (exit 1). Both fail
 * BEFORE the catalog/cache checkpoints and before publish, so the run leaves
 * no partial store data: the staged items stay in the outbox and the next
 * run replays them. The error opens with the stable code because the strict
 * run-report schema has no failure object — `exitCode`/`status`/`stage` plus
 * this `error` string are its equivalent, and RumaQ's monitor renders them.
 */
function matchFailure(
  error: EmbeddingError | QuotaExhausted | EmbeddingCacheTooLarge,
  publishedAccepted: number
): PipelineFailure {
  // Issue #63: the working-set guard is its own reason — the night failed
  // because the cache cannot fit, not because the provider was unavailable.
  if (error instanceof EmbeddingCacheTooLarge) return embeddingCacheFailure(error)
  const quota = error instanceof QuotaExhausted
  const code: PipelineFailureCode = quota ? 'embedding_quota' : 'embedding_unavailable'
  // Issue #159: the abort now fires at a store's phase, so earlier stores may
  // already have published. The sentence says which: "nothing was published"
  // only when no receipt exists yet, otherwise the accepted-so-far count.
  const published =
    publishedAccepted === 0
      ? 'nothing was published'
      : `stores publishing before this one already accepted ${publishedAccepted} item(s)`
  return new PipelineFailure({
    code,
    exitCode: quota ? 2 : 1,
    message:
      `${code}: ${error.message} — run aborted before publish; ${published}. ` +
      'Staged items stay in the outbox and the next scheduled/manual run re-ingests them.',
  })
}

/**
 * Issue #63: the embedding cache's projected working set is over
 * `EMBEDDING_CACHE_MAX_MB`. Exit 1: the night fails cleanly and retries after
 * the operator raises the limit or shrinks the cache — never an OOM kill whose
 * only trace is a journal line.
 */
function embeddingCacheFailure(error: EmbeddingCacheTooLarge): PipelineFailure {
  return new PipelineFailure({
    code: 'embedding_cache_too_large',
    exitCode: 1,
    message:
      `${error.message} — run aborted before publish; nothing was published. ` +
      'Staged items stay in the outbox and the next run retries once the cache or the limit is adjusted.',
  })
}

function toPipelineFailure(error: unknown): PipelineFailure {
  if (error instanceof PipelineFailure) return error
  if (error instanceof EmbeddingCacheTooLarge) return embeddingCacheFailure(error)
  if (error instanceof QuotaExhausted) {
    return new PipelineFailure({ message: error.message, exitCode: 2 })
  }
  return new PipelineFailure({ message: String(error), exitCode: 1 })
}

/**
 * A needs-proxy skip is expected, not a failure: it neither reddens the run
 * nor holds its outbox back — the store fetched nothing this run, and its
 * pre-run pending items were already replayed into this run's payload.
 *
 * Issue #537 / pipeline #75: a `blocked` outcome is the same kind of
 * expected external state even when the Tier-3 proxy IS configured — the
 * store served a bot challenge this egress could not clear, which says
 * nothing about the other stores' data. It is reported per store (typed
 * `failure`, `blocked: true`) and must not fail a night where the others
 * published. Every other failure keeps the fail-the-run behaviour.
 *
 * The verdict read here is the contract's own `blocked` flag, NOT a re-check
 * of the code list or of `needsProxy`: `blocked` means "expected external
 * block, must not fail the run" and the producer sets it on both expected
 * states (a needs-proxy skip and a proxy-configured block). Re-deriving the
 * policy from `code`/`needsProxy` would be a second definition of one fact —
 * and a future non-fatal code that sets the flag would not red the run
 * automatically. `runsThatRedTheNight` below is what makes "the others
 * published" true before this predicate's leniency is trusted.
 */
function storeFailed(entry: PipelineStatus['stores'][string]): boolean {
  return entry.error !== undefined && entry.failure?.blocked !== true
}

/** One store's slot in a run: its plugin (for the slug) and its status entry. */
type StoreRun = { plugin: { config: { slug: string } }; entry: PipelineStatus['stores'][string] }

/**
 * Issue #537 / pipeline #75: the stores whose outcome reds the night.
 *
 * `storeFailed` answers per store, and it is deliberately lenient about a
 * `blocked` outcome — but only because the REST of the run still did the
 * work. A night where every store was blocked (a whole-egress block, exactly
 * the night the Tier-3 proxies exist for) published nothing at all: exiting 0
 * there would reset the monitor's last-success age and show health on the
 * worst run of the month, since the typed fields the monitor would need to
 * tell the difference are not read by any consumer yet. So "blocked is not a
 * failure" is scoped to what the ticket says — a night where the others
 * published — and a run with no clean store reds.
 *
 * A needs-proxy skip stays exempt in every combination: with no proxies
 * configured no store can come through, and that is the documented Tier-3
 * posture (a configuration gap the operator fixes, not a nightly failure).
 */
function runsThatRedTheNight(runs: ReadonlyArray<StoreRun>): StoreRun[] {
  const failed = runs.filter(({ entry }) => storeFailed(entry))
  if (failed.length > 0) return failed
  const proxyBlocked = runs.filter(
    ({ entry }) => entry.failure?.blocked === true && !entry.needsProxy
  )
  if (proxyBlocked.length === 0) return []
  if (runs.some(({ entry }) => entry.error === undefined)) return []
  // Nothing came through and at least one store was blocked WITH a proxy
  // configured: name the proxy-blocked stores as the night's failure.
  return proxyBlocked
}

/**
 * How often the per-store FETCH budget re-reads the pipeline clock while a
 * fetch leg is running. The spend is measured through the store's StageClock
 * (whose `now` is the same `options.now` the per-store timing block records),
 * so a faked clock crosses it deterministically in tests; 250 ms is only the
 * resolution of a fifteen-minute budget, nothing production can notice.
 */
const FETCH_BUDGET_POLL_MS = 250

/**
 * Issue #64, re-scoped by #104: the per-store FETCH budget poll.
 *
 * The spend is the store clock's accounted `fetch` span — the fetch work the
 * run reports as `timing.fetchMs`, not raw wall clock from the store's
 * start. The span pauses for the per-page evidence PUTs a catalogue store
 * performs while the page is live (issue #31, uploadMs), so upload time cannot
 * spend the fetch budget: on 2026-11-11 alfamart's 444.6 s of fetch work plus
 * 155.5 s of evidence PUTs summed to the 600 s budget and killed a store whose
 * fetch work had only reached 444.6 s (issue #104).
 *
 * Resolves:
 * - `'disarmed'` once the leg reported completion inside its budget. The
 *   store loop turns it into `Effect.never`, so OCR/upload cannot outlive the
 *   scope the budget was promised for; a store that keeps OCR-ing is bounded
 *   by the run deadline only.
 * - `'spent'` when the fetch work reaches the budget while the leg is still
 *   running.
 * - `'run-deadline'` when the wall clock reaches the run deadline. This check
 *   runs AFTER the fetch-work bound, so a stepped clock that crosses both
 *   stays deterministic in tests; the class itself follows the earlier bound
 *   (`StoreFetchBudget.failureClass`, review A1), not whichever check ran
 *   first.
 *
 * `overran` closes the polling gap — a fetch leg that finishes past its budget
 * is still recorded as a timeout instead of slipping through on the last poll.
 * `noteFetchWork` is the near-wire reading: the budget object owns the armed
 * mark and fires its once-per-store warning (issue #104) on the first poll or
 * leg completion that reaches it.
 */
function waitForStoreFetchBudget(input: {
  /** The store's budget state — bound, leg flags, near-wire mark. */
  budget: StoreFetchBudget
  /** Accounted fetch work so far — the store clock's `fetch` span. */
  fetchMs: () => number
  now: () => number
}): Effect.Effect<'spent' | 'disarmed' | 'run-deadline'> {
  const { budget, fetchMs, now } = input
  if (budget.overran) return Effect.succeed('spent')
  if (budget.done) return Effect.succeed('disarmed')
  const spentMs = fetchMs()
  // The fetch-work bound is checked BEFORE the run deadline's wall clock: when
  // a stepped clock crosses both, the class must follow the EARLIER bound (the
  // store budget when it is the earlier one, the run deadline when it is).
  // The warning is evaluated before the spent check too: a leg that jumps past
  // the mark and straight to 100 % between two polls still crossed it, and an
  // operator reading the timeout row should see it was approaching the wire
  // first.
  budget.noteFetchWork(spentMs)
  if (spentMs >= budget.budgetMs) return Effect.succeed('spent')
  if (budget.runDeadlineReached(now())) return Effect.succeed('run-deadline')
  return Effect.sleep(FETCH_BUDGET_POLL_MS).pipe(
    Effect.andThen(Effect.suspend(() => waitForStoreFetchBudget(input)))
  )
}

/**
 * Issue #159: the run-level state the per-store publish phases share. The
 * canonical index (and its lookup) are fetched ONCE at run start and frozen —
 * every phase matches against the SAME snapshot — while the local catalog and
 * the embedding cache load lazily on the first phase that needs them and
 * checkpoint after every phase, so a run killed mid-way keeps the matching
 * work of the stores it already published. Receipts accumulate per store and
 * re-merge into the run-level `publish` block after each phase.
 */
interface StorePhaseShared {
  /** Local catalog, loaded once (§6 match state), mutated by every phase. */
  catalog: Catalog | null
  /** Shared embedding cache, loaded once (§6.3), checkpointed per phase. */
  cache: EmbeddingCache | null
  /** Shared category cache (issue #373), loaded once, saved per phase. */
  categoryCache: CategoryCache | null
  /** One receipt per store phase that POSTed; merged into status.publish. */
  receipts: IngestReceipt[]
  /** Everything the phases staged (replay + fresh), for monitoring + dry. */
  allImageProducts: ImageProducts[]
  /** Identity-keyed match outcomes across phases (the dry payload reads it). */
  outcomeByProduct: Map<ValidatedProduct, MatchOutcome>
  /** Identity-keyed classifications across phases (the dry payload reads it). */
  categoryByProduct: Map<ValidatedProduct, { category: string; taxoVersion: string }>
  /** Verifier calls already spent this run (the per-run budget's usage). */
  verifierCallsUsed: number
  /**
   * Verifier wall-clock already spent this run (MatchStats.verifierMs, the
   * sweep's own elapsed time). The per-run #418 wall-clock budget is spent
   * VERIFIER time — never the run's age: the minutes between phases belong
   * to scraping, and charging them to the verifier would zero the allowance
   * of every late store on a normal night.
   */
  verifierMsUsed: number
}

interface StorePhaseInput {
  slug: string
  entry: PipelineStatus['stores'][string]
  options: PipelineOptions
  config: ScraperConfig
  scrapedAt: string
  log: LogFn
  status: PipelineStatus
  runClock: StageClock
  runSleep: (ms: number) => Promise<void>
  now: () => Date
  indexLookup: IndexLookup
  storeNames: Record<string, string>
  catalogFile: string
  embeddingsFile: string
  catCacheFile: string
  decision: DecisionClient
  /** The search-grounded second pass for flagged names (pipeline #177). */
  research: ResearchClient
  shared: StorePhaseShared
  publishOptions: PublishOptions
  /** The run's per-stage AI usage recorder (owner decision 2026-11-08). */
  recordUsage: AiUsageRecorder
  /** Fold one phase's match stats into the run-level accumulator. */
  addMatchStats: (stats: MatchStats) => void
  /** Re-merge the receipts and refresh the run-level publish block. */
  rebuildPublishStatus: () => Effect.Effect<void, PipelineFailure>
}

/**
 * One store's publish phase (issue #159): everything between "this store's
 * scrape ended" and "its data is in RumaQ", run at the store-completion
 * boundary instead of one end-of-run sweep — match → classify → payload →
 * ingest POST → outbox retire, over THAT store's staged batches.
 *
 * The batches come from `loadOutbox` at phase time, which reads every
 * `run-*.jsonl`: the previous runs' pending lines (the replay) AND the lines
 * this run appended during the scrape. For a completed store that set is
 * exactly the batches its scrape returned (each one is appended before it is
 * pushed), so the phase works from one consistent set of parsed objects and
 * the in-memory copies are not re-pushed.
 *
 * Failure matrix (the owner's blast-radius rule: a store must never block
 * another store's publish):
 * - match/embedding failure (quota, unavailable, cache over budget): a
 *   RUN-level abort, still before any publish by THIS store — matching is a
 *   hard dependency and an approximated row is unrepairable (owner directive
 *   2026-11-07). Stores that already published stand; later stores keep
 *   their staged items for the next run.
 * - ingest POST failure: a PER-STORE typed outcome (`publish_failed`) unless
 *   it is provably run-wide — a missing ingest config or a rejected
 *   credential fails every store identically, so those two abort the run at
 *   the first occurrence. A per-store failure never retires the store's
 *   outbox; the healthy stores keep publishing.
 * - a payload the producer-side contract check refuses: per-store (the bug
 *   is in THIS store's items; the other stores' payloads are independent).
 * - the catalog/embedding-cache checkpoint failing after a successful match:
 *   a run-level abort (as the end-of-run sweep's save always was) — the
 *   next run would otherwise re-derive this phase's catalog work invisibly.
 *
 * A phase whose publish succeeded retires the store's outbox (the per-store
 * retire that already existed); a dry run never reaches this function's
 * publish step — the rehearsal writes one end-of-run payload instead.
 */
function runStorePhase(input: StorePhaseInput): Effect.Effect<void, PipelineFailure | CatalogIo> {
  const { slug, entry, options, config, scrapedAt, log, status, runClock, runSleep, now, shared } =
    input

  return Effect.gen(function* () {
    // The store's staged batches: previous runs' pending outboxes (the
    // replay) plus the lines this run appended during the scrape. A load
    // failure keeps the store's items pending and is a per-store outcome —
    // the other stores' phases must not depend on this store's disk.
    const batches = yield* loadOutbox(options.stateDir, slug, log).pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          const message = `outbox load failed: ${String(error)} — the store's staged items stay pending`
          log(`[phase] ${slug}: ${message}`)
          entry.error = message
          entry.failure = storeFailure(slug, 'other', message)
          return null as ImageProducts[] | null
        })
      )
    )
    if (batches === null) return
    shared.allImageProducts.push(...batches)
    log(
      `[phase] ${slug}: publish phase over ${batches.length} staged batch(es) ` +
        '(pending replay + this run)'
    )

    // --- Match (§6): the frozen run-start index snapshot, the shared cache.
    status.stage = 'match'
    const matchInput: MatchInputItem[] = []
    for (const batch of batches) {
      for (const [index, product] of batch.products.entries()) {
        matchInput.push({
          storeSlug: batch.storeSlug,
          product,
          // Issue #380/#29: the item's own crop when it has one, the batch's
          // page URL otherwise — the same fallback rule the end-of-run sweep
          // applied to the same fields.
          itemBrochureUrl: batch.itemBrochureUrls?.[index] ?? batch.brochureUrl ?? null,
          itemSourceUrl: batch.sourceUrl ?? null,
        })
      }
    }
    if (matchInput.length > 0) {
      runClock.start('match')
      if (shared.catalog === null) {
        shared.catalog = yield* loadCatalog(input.catalogFile)
        // Review #215 B2: loadCatalog has no log plumbing, so a DISCARDED
        // catalog (a file whose keyEpoch stamp differs, or whose body is
        // corrupt) returns an empty catalog indistinguishable from the
        // normal first-run fresh start. An existing file never loads empty
        // after a save (each sweep founds its solo entries), so "file
        // exists + loads empty" is exactly the discard — say so.
        if (Object.keys(shared.catalog.entries).length === 0 && existsSync(input.catalogFile)) {
          log(
            `[catalog] ${input.catalogFile} exists but loads empty — the on-disk catalog was ` +
              'discarded (key-epoch mismatch or corrupt body); the registry re-founds under ' +
              'the current key derivation'
          )
        }
      }
      if (shared.cache === null) {
        shared.cache = yield* loadEmbeddingCache(
          input.embeddingsFile,
          config.consolidation.embeddingCacheModel,
          { maxBytes: config.consolidation.embeddingCacheMaxBytes, log }
        ).pipe(Effect.mapError(toPipelineFailure))
      }
      // Issue #418 budgets are PER RUN, threaded as what is LEFT: each phase
      // inherits the call budget minus what earlier phases spent, and the
      // wall-clock budget minus the verifier's OWN spent ms (MatchStats.
      // verifierMs) — not the run's age, which mostly belongs to scraping. A
      // spent budget degrades this store's ambiguous pairs to flagged-for-
      // review — never a guessed match, never a stall.
      const matched = yield* runMatch(
        matchInput,
        shared.catalog,
        shared.cache,
        {
          cfg: config.consolidation,
          embeddingModel: config.consolidation.embeddingModel,
          verifierModel: config.ocr.verifierModel,
          verifierRetries: config.consolidation.verifierRetries,
          verifierMaxCalls: Math.max(
            0,
            config.consolidation.verifierMaxCalls - shared.verifierCallsUsed
          ),
          verifierMaxMs: Math.max(0, config.consolidation.verifierMaxMs - shared.verifierMsUsed),
          verifierBreakerThreshold: config.consolidation.verifierBreakerThreshold,
          storeNames: input.storeNames,
          indexLookup: input.indexLookup,
          apiKey: options.openRouterApiKey,
          embedClient: options.embedClient,
          verifyClient: options.verifyClient,
          onUsage: input.recordUsage,
          sleep: runSleep,
          now: () => now().getTime(),
          log,
        },
        scrapedAt
      ).pipe(
        // Hard dependency: embedding unavailability/quota aborts the RUN
        // here — before this store's payload and before the checkpoint. The
        // typed failure carries the code the report and status.json open with.
        Effect.mapError((error) =>
          matchFailure(
            error,
            shared.receipts.reduce((total, receipt) => total + receipt.accepted, 0)
          )
        )
      )
      shared.verifierCallsUsed += matched.stats.verifierCalls
      shared.verifierMsUsed += matched.stats.verifierMs ?? 0
      input.addMatchStats(matched.stats)
      status.reviewItems = [...(status.reviewItems ?? []), ...matched.reviewItems]
      log(
        `[match] ${slug}: ${matched.stats.exact} exact, ${matched.stats.embedding} embedding, ` +
          `${matched.stats.ai} ai-verified, ${matched.stats.solo} new — ` +
          `${matched.stats.indexMatches} index (${matched.stats.aliasMatches} alias), ` +
          `${matched.stats.provisionalMatches} provisional, ` +
          `${matched.stats.reviewItems} flagged for review`
      )
      // The match sweep finished WITH embeddings, so the checkpoints ride the
      // phase — per store instead of once at run end, so a killed run keeps
      // the matching work of the stores it already published. An embedding
      // abort above never reaches them; a checkpoint failure aborts the run
      // (the end-of-run save's semantics, moved per phase).
      yield* saveCatalog(shared.catalog, input.catalogFile)
      yield* saveEmbeddingCache(shared.cache, input.embeddingsFile).pipe(
        Effect.mapError(toPipelineFailure)
      )
      // §6.2 provisional visibility: this store's count for status.json AND
      // the report's additive `provisionalMatches` field (issue #463).
      const provisionalCount = matched.outcomes.reduce(
        (count, outcome) => count + (outcome.provisional === true ? 1 : 0),
        0
      )
      if (provisionalCount > 0) entry.provisionalMatches = provisionalCount
      for (const [index, item] of matchInput.entries()) {
        shared.outcomeByProduct.set(item.product, matched.outcomes[index]!)
      }
      runClock.stop('match')
    }

    // --- Classify (issue #373): the shared name-hash cache, this store's
    // metrics. Failures degrade to rules/null — never block publishing.
    const classifyInput: ClassifyItem[] = []
    for (const batch of batches) {
      for (const [index, product] of batch.products.entries()) {
        const outcome = shared.outcomeByProduct.get(product)
        classifyInput.push({
          product,
          storeSlug: batch.storeSlug,
          itemBrochureUrl: batch.itemBrochureUrls?.[index] ?? batch.brochureUrl ?? null,
          itemSourceUrl: batch.sourceUrl ?? null,
          // Issue #142 RC3: the sighting's observation date — the run's
          // scrapedAt day, the same value the payload's observedDate carries.
          observedAt: scrapedAt.slice(0, 10),
          productKey:
            outcome?.productKey ??
            deriveLiveProductKey({
              rawName: product.name,
              rawBrand: product.brand,
              rawUnit: product.unit,
            }),
        })
      }
    }
    if (classifyInput.length > 0) {
      runClock.start('taxonomy')
      if (shared.categoryCache === null) {
        // A cache IO failure degrades to a fresh in-run cache — a lost cache
        // costs decision calls, never the run.
        shared.categoryCache = yield* loadCategoryCache(input.catCacheFile, TAXO_VERSION).pipe(
          Effect.catch(() => Effect.succeed({ taxoVersion: TAXO_VERSION, entries: {} }))
        )
      }
      const taxonomy = yield* classifyItems(classifyInput, {
        decision: input.decision,
        research: input.research,
        cache: shared.categoryCache,
        cacheFile: input.catCacheFile,
        log,
        // Issue #537: the classifier's spend lands in the same per-stage
        // accumulator as every other AI stage.
        onUsage: (usage) => input.recordUsage('decision', usage),
        // Pipeline #177: the research pass meters into its own stage the same
        // way — every billable reply, usable or not.
        onResearchUsage: (usage) => input.recordUsage('research', usage),
      })
      entry.taxonomy = storeTaxonomy(classifyInput, taxonomy.byName)
      // Flags ride the existing review queue (reason 'taxonomy') — the
      // report's 200-pair cap bounds them with the matcher's pairs. A flag
      // whose product is provisional in the canonical index is marked too:
      // provisional is a property of the product, not of which stage
      // surfaced it.
      for (const flag of taxonomy.flags) {
        if (
          input.indexLookup.statusByProductKey.get(flag.record.itemProductKey) === 'provisional'
        ) {
          flag.record.provisional = true
        }
      }
      status.reviewItems = [...(status.reviewItems ?? []), ...taxonomy.flags.map((f) => f.record)]
      log(
        `[taxonomy] ${slug}: ${taxonomy.stats.classified} classified, ` +
          `${taxonomy.stats.cacheHits} cache hits, ${taxonomy.stats.fallbackRules} rules fallback — ` +
          `${taxonomy.stats.lowConfidence} low-confidence, ${taxonomy.stats.disagreements} disagreement(s) → review`
      )
      for (const item of classifyInput) {
        const c = taxonomy.byName.get(item.product.name)
        if (c?.category) {
          shared.categoryByProduct.set(item.product, {
            category: c.category,
            taxoVersion: TAXO_VERSION,
          })
        }
      }
      runClock.stop('taxonomy')
    }

    // --- Publish (§4–§5): this store's payload, its own chunks, its own
    // retire. Dry runs skip the whole step: the rehearsal writes ONE
    // end-of-run payload (the operator's artifact) and never consumes the
    // outbox.
    if (options.dryRun) return
    status.stage = 'publish'
    runClock.start('publish')
    const payload = buildPayload({
      stores: config.stores,
      images: batches,
      scrapedAt,
      outcomes: shared.outcomeByProduct,
      categories: shared.categoryByProduct,
    })
    // Producer-side contract check (belt-and-braces for buildPayload's own
    // clamps). Per store: a schema violation is a pipeline bug in THIS
    // store's items — it fails the store, never the whole run (issue #159);
    // the end-of-run dry rehearsal keeps the loud whole-run abort.
    let publishError: string | null = null
    try {
      assertPayloadValid(payload)
    } catch (cause) {
      publishError = String(cause)
    }
    if (publishError === null && payload.items.length > 0) {
      const attempt = yield* publishPayload(payload, input.publishOptions).pipe(Effect.result)
      if (attempt._tag === 'Failure') {
        const failure = attempt.failure
        if (failure instanceof PublishConfigError || failure instanceof PublishRejected) {
          // A missing config or a rejected credential fails EVERY store
          // identically: abort at the first occurrence, before more stores
          // scrape into an ingest that cannot accept them.
          return yield* new PipelineFailure({
            code: 'publish_failed',
            exitCode: 1,
            message:
              `${failure.message} — run aborted before further publishing: the ingest ` +
              'configuration/credential fails every store identically. Staged items stay ' +
              'in the outboxes and the next scheduled/manual run re-ingests them.',
          })
        }
        // Transient/per-store ingest trouble: typed per-store outcome, the
        // outbox stays pending, the run continues with the other stores.
        publishError = failure.message
        entry.publishOutcome = { mode: 'failed', error: failure.message }
        log(
          `[publish] ${slug}: publish failed — the store's outbox stays pending for the ` +
            `next run's replay; the other stores are not blocked: ${failure.message}`
        )
      } else {
        const result = attempt.success
        shared.receipts.push(result.response!)
        yield* input.rebuildPublishStatus()
        entry.publishOutcome = {
          mode: 'published',
          accepted: result.response?.accepted ?? 0,
          chunks: result.chunks ?? 0,
        }
        log(
          `[publish] ${slug}: accepted ${result.response?.accepted ?? 0} item(s) in ` +
            `${result.chunks ?? 0} chunk(s)`
        )
      }
    } else if (publishError === null) {
      // Zero items: nothing to POST (the run-level receipt still posts one
      // empty payload after the loop when NOTHING published anywhere), but
      // the outbox lines carried no publishable product — retire keeps the
      // store's staging clean exactly like the old end-of-run retire did.
      log(`[publish] ${slug}: nothing to publish — retire only`)
    } else {
      entry.publishOutcome = { mode: 'failed', error: publishError }
      log(
        `[publish] ${slug}: payload failed the producer-side contract check — the store's ` +
          `outbox stays pending; the other stores are not blocked: ${publishError}`
      )
    }
    if (publishError !== null) {
      entry.error = `publish failed: ${publishError}`
      entry.failure = storeFailure(slug, 'publish_failed', entry.error)
    } else {
      // The outbox is consumed only by a real successful phase; a dry run
      // never reaches here. A retire failure never fails an
      // already-published store (worst case: a harmless replay).
      yield* retireOutbox(options.stateDir, slug, log).pipe(
        Effect.catch((error) =>
          Effect.sync(() => {
            log(`[outbox] retire failed for ${slug}: ${String(error)}`)
          })
        )
      )
    }
    runClock.stop('publish')
  })
}

export function runPipeline(
  options: PipelineOptions
): Effect.Effect<PipelineStatus, PipelineFailure> {
  const log = options.log ?? createLog('pipeline')
  const config = loadConfig()
  const now = options.now ?? (() => new Date())
  const scrapedAt = now().toISOString()
  // QA-08 (OCR QA 2026-11-18): the slugs the Lotte source switch configured
  // out — dormant by design (issue #25). Read ONCE per run so the monitoring
  // block's dormant rows key off the same env state the store list did.
  const dormantSlugs = dormantStoreSlugs()
  // Issue #58: read the OpenRouter transport credential at run start, before
  // anything can fetch. Every stage resolves OPEN_ROUTER_KEY lazily, which is
  // how the 2026-11-09 02:14Z run spent a full fetch and two OCR calls before
  // the provider answered 401; a blank/whitespace key is a deploy
  // misconfiguration and must fail in the first second. The pure check is
  // hoisted here so `status.ai.credentials` is populated on every exit
  // (success and failure) from one read of the run-start clock.
  const preflight = preflightOpenRouter({ apiKey: options.openRouterApiKey })
  // Issue #409: the run-level clock + sleep accumulator. The per-store clocks
  // (store loop below) forward their sleeps here too, so run-level sleepMs is
  // every requested wait across all scopes while each store keeps its own
  // share; the match/taxonomy/publish spans and their components' sleeps
  // (verifier backoffs, decision waits, ingest retry backoffs) land only here.
  const runClock = new StageClock(() => now().getTime())
  const runSleep = timedSleep([runClock], options.sleep)
  // Build provenance (RumaQ-pipeline issue #8): the deploy bakes the source
  // commit into the artifact (scripts/deploy/groceries-vps.sh, bun --define),
  // and every run announces it. In production a MISSING commit means the
  // bundle predates the stamping — or is not this repo's build at all (the
  // 2026-11-03 nightly shipped RumaQ's pre-#2 scraper/ because a fix deploy
  // was run from the wrong repo; nothing in the run's own output said so).
  // In dev/tests the variable is simply unset.
  log(`[pipeline] commit ${process.env.RUMAQ_BUILD_COMMIT?.trim() || 'unknown'}`)
  log(`[model] ocr: ${config.ocr.model} (one id, no fallback chain — fail closed)`)
  log(`[model] verifier: ${config.ocr.verifierModel} (one id, no fallback chain — fail closed)`)
  // Shadow-audit gate (issue #367): off by default — with RUMAQ_OCR_AUDIT
  // unset every store makes zero shadow calls and the run report carries no
  // audit object. The shadow model defaults to the OCR model; a cross-model
  // diff (a different model is still the point) is named explicitly with
  // RUMAQ_OCR_AUDIT_MODEL — there is no second rung to borrow.
  const auditGate = parseAuditGate(process.env.RUMAQ_OCR_AUDIT)
  const auditEnv = process.env.RUMAQ_OCR_AUDIT
  if (auditEnv && auditGate.mode === 'off' && auditEnv.trim().toLowerCase() !== 'off') {
    log(
      `[audit] RUMAQ_OCR_AUDIT='${auditEnv}' not recognized (off | all | sample:N) — audit stays off`
    )
  }
  // Taxonomy (issue #373): unconditional since the 2026-11-07 owner directive
  // — every run classifies its items with the decision model and publishes
  // category + taxoVersion (the owner accepted the per-run decision cost).
  // There is no gate and no env read: a stray RUMAQ_CATEGORY in the
  // environment changes nothing. A missing key or a decision-model failure
  // degrades to the sealed rules head (or a null category), so classification
  // never blocks publishing.
  const decision: DecisionClient =
    options.decisionClient ?? createDecisionClient({ sleep: runSleep, log })
  // Pipeline #177: the search-grounded second pass for the names the decision
  // pass flagged or could not answer. Same injection posture as the decision
  // client — the capped, breaker-bounded pass degrades to today's answer on
  // any failure, so it can never block publishing.
  const research: ResearchClient =
    options.researchClient ?? createResearchClient({ sleep: runSleep, log })
  // scopedPlugins (→ activePlugins) is the single source of truth for which
  // stores run: both the work list and the status map come from it, so they
  // cannot drift. A scope that matches nothing fails before any IO.
  const runs: { plugin: StorePlugin; entry: PipelineStatus['stores'][string] }[] = scopedPlugins(
    config,
    options.stores
  ).map((plugin) => ({
    plugin,
    entry: {
      pagesFound: 0,
      newImages: 0,
      existingImages: 0,
      skipped: 0,
      itemsExtracted: 0,
      itemsRejected: 0,
    },
  }))
  // Issue #373 review item 3: the run's shadow-audit budget. One plan per run,
  // shared by every store (they run sequentially), so the cap is the run's and
  // the share is even — the #367 audit spent 36 of its 42 lifetime samples in
  // one Indomaret run and all 36 failed. Each store re-derives its share from
  // what is LEFT when it starts (openStoreShare), so the last store keeps its
  // slot instead of being starved. Off by default, unchanged.
  const audit: AuditPlan = createAuditPlan({
    gate: auditGate,
    shadowModel: resolveShadowModel(config.ocr.model, process.env.RUMAQ_OCR_AUDIT_MODEL),
    maxSamples: config.audit.maxSamples,
    storeCount: runs.length,
  })
  if (audit.gate.mode !== 'off') {
    log(
      `[audit] run budget: ${audit.maxSamples} sample(s) across ${runs.length} store(s) ` +
        `(≥${audit.share}/store, re-derived per store), shadow model ${audit.shadowModel}`
    )
  }
  // Issue #54: the two wall-clock budgets — issue #64 scopes the per-store one
  // to the FETCH leg. Programmatic overrides (tests / embedded runs) win;
  // production reads STORE_FETCH_TIMEOUT_MS and RUN_DEADLINE_MS through
  // config.ts. The run's deadline clock is anchored on the SAME scrapedAt the
  // run reports, so status.json/report/limits agree.
  const deadlines: RunDeadlines = {
    storeFetchTimeoutMs:
      options.deadlines?.storeFetchTimeoutMs ?? config.deadlines.storeFetchTimeoutMs,
    runDeadlineMs: options.deadlines?.runDeadlineMs ?? config.deadlines.runDeadlineMs,
  }
  const runStartedAtMs = Date.parse(scrapedAt)
  const runDeadlineAtMs = runStartedAtMs + deadlines.runDeadlineMs
  // Issue #104: the near-wire warning's threshold as the operator reads it —
  // one derivation from the exported ratio, never a second literal.
  const nearBudgetPercent = Math.round(FETCH_NEAR_BUDGET_RATIO * 100)
  log(
    `[deadline] store fetch budget ${deadlines.storeFetchTimeoutMs}ms of fetch work ` +
      `(fetch leg only — upload and OCR are outside it; warn at ` +
      `${nearBudgetPercent}% of that budget [issue #104]), run fetch deadline ` +
      `${deadlines.runDeadlineMs}ms ` +
      '(match/publish follow the deadline)'
  )
  const deadlineStatus: RunDeadlineStatus = {
    storeFetchTimeoutMs: deadlines.storeFetchTimeoutMs,
    runDeadlineMs: deadlines.runDeadlineMs,
    skippedStores: [],
    fetchTimedOutStores: [],
  }
  const markDeadlineHit = (at: string): void => {
    if (deadlineStatus.hitAt === undefined) deadlineStatus.hitAt = at
  }
  // The publish phases (match/taxonomy/publish) legitimately run past the
  // fetching budget — since issue #159 they interleave with the store loop,
  // so a phase can be in flight at or after the run deadline. Extend the
  // lock lease (monotonic — see extendRunLockLease) before EVERY phase and
  // after the loop when no phase ever ran (every store failed or was
  // deadline-skipped): the agent's stale-lock sweep must not kill a run that
  // is publishing, and a wedged publish is still reaped after the headroom.
  // The lease never drops below start+deadline (the max), so an early
  // extension cannot shorten it. No-op outside the lock (tests, direct
  // runs): the sidecar either does not exist or names another pid.
  let leaseExtendedForPhase = false
  const extendLeaseForPhase = Effect.suspend(() => {
    leaseExtendedForPhase = true
    return Effect.promise(() =>
      extendRunLockLease(
        path.join(options.stateDir, 'run.lock'),
        process.pid,
        POST_DEADLINE_HEADROOM_MS,
        // The run's own clock, so an embedded/faked run's lease arithmetic
        // matches the status it records (production `now` is Date.now).
        () => now().getTime()
      )
    ).pipe(Effect.ignore)
  })
  const status: PipelineStatus = {
    runStartedAt: scrapedAt,
    stage: 'scrape',
    // Issue #373 review item 1: recorded from the same builders the calls use.
    ai: buildAiConfig({
      ocrModel: config.ocr.model,
      verifierModel: config.ocr.verifierModel,
      ocrRetries: config.ocr.maxRetries,
      verifierRetries: config.consolidation.verifierRetries,
      credentials: { ok: preflight.ok, checkedAt: scrapedAt },
    }),
    // Issue #54: budgets + deadline effects are always in status.json, even
    // when nothing hit, so an operator can answer "what bounded this run".
    deadlines: deadlineStatus,
    stores: Object.fromEntries(runs.map(({ plugin, entry }) => [plugin.config.slug, entry])),
  }
  /**
   * Owner decision 2026-11-08: every billable AI reply folds into the run's
   * per-stage accumulator — the SAME object status.json serializes, so a
   * failure after these calls can never lose the counts (the file is written
   * on every exit). `options.onUsage` is a test observation hook only.
   */
  const recordUsage: AiUsageRecorder = (stage, usage) => {
    addAiUsage(status.ai.usage[stage], usage)
    options.onUsage?.(stage, usage)
  }
  /**
   * Issue #373 review item 4: the run's publishable batches, hoisted so the
   * monitoring block (built in reportRun on both the success and failure
   * paths) can derive per-store quality, publishable counts and the staged
   * total without a second walk over the items.
   */
  const allImageProducts: ImageProducts[] = []
  /**
   * Issue #159: the per-store publish phases' shared run-level state (see
   * StorePhaseShared). Declared beside allImageProducts because the
   * monitoring block and the dry-run rehearsal read them on every exit — a
   * failure mid-run must not lose what the already-published stores staged.
   */
  const shared: StorePhaseShared = {
    catalog: null,
    cache: null,
    categoryCache: null,
    receipts: [],
    allImageProducts,
    outcomeByProduct: new Map(),
    categoryByProduct: new Map(),
    verifierCallsUsed: 0,
    verifierMsUsed: 0,
  }
  /**
   * The run-level match accumulator (issue #409's one `match` block): every
   * phase folds its stats in, so status.json still carries ONE aggregate —
   * sums for the counters, OR for the verifier-degradation flags.
   */
  const matchAcc = {
    exact: 0,
    embedding: 0,
    ai: 0,
    solo: 0,
    indexMatches: 0,
    aliasMatches: 0,
    provisionalMatches: 0,
    identityGated: 0,
    determinismFlips: 0,
    verifierPairs: 0,
    verifierCalls: 0,
    verifierMs: 0,
    verifierSaturationErrors: 0,
    verifierQuotaExhausted: false,
    verifierBudgetExhausted: false,
    verifierBreakerTripped: false,
    reviewItems: 0,
  }
  /**
   * One PublishOptions for every phase, the dry-run rehearsal and the
   * empty-run receipt — the ingest endpoint, secret, retry ladder and sleep
   * wrapper are run-level constants (the phase POSTs' backoffs ride runSleep
   * so they land in run-level sleepMs, issue #409).
   */
  const publishOptions: PublishOptions = {
    stateDir: options.stateDir,
    dryRun: options.dryRun,
    fetch: options.publishFetch,
    ingestUrl: options.ingestUrl,
    ingestSecret: options.ingestSecret,
    sleep: runSleep,
    log,
  }
  /**
   * Re-merge the per-store receipts into the run-level `publish` block after
   * each phase (issue #159). The merge is the same arithmetic the old
   * per-chunk merge ran — counts sum, products union by key, the version is
   * the latest seen — and it throws on a backend inconsistency (a version
   * regression, two ids for one key), which stays a run-level publish
   * failure: that is corruption, never a value to guess at.
   */
  const rebuildPublishStatus = (): Effect.Effect<void, PipelineFailure> =>
    Effect.try({
      try: () => mergeIngestReceipts(shared.receipts, scrapedAt),
      catch: (cause) =>
        new PipelineFailure({
          code: 'publish_failed' as const,
          exitCode: 1,
          message: `merging per-store ingest receipts failed: ${String(cause)}`,
        }),
    }).pipe(
      Effect.map((receipt) => {
        status.publish = {
          mode: 'published',
          accepted: receipt.accepted,
          skipped: receipt.skipped,
          // Run result/state keeps the receipt's identity map and the
          // backend's canonical-index version (§5).
          products: receipt.products,
          indexVersion: receipt.indexVersion,
        }
      })
    )
  // Issue #63: the embedding cache path is needed by the run-start budget
  // check AND by the match phases' load/save — one definition, so the file the
  // guard inspects is exactly the file the matcher reads.
  const embeddingsFile = path.join(options.stateDir, 'embeddings.json')

  const program: Effect.Effect<PipelineStatus, StoreRunError | PublishFailure | PipelineFailure> =
    Effect.gen(function* () {
      // Issue #58: the preflight read at run start gates the first effect —
      // BEFORE any fetch, browser launch or store-state write. A missing key
      // fails with `missing_credential`; status.json already carries
      // `ai.credentials.ok: false`, so the freshness gate can tell a
      // credential outage from a model outage.
      if (!preflight.ok) {
        return yield* new PipelineFailure({
          code: preflight.code,
          exitCode: 1,
          message: preflight.message,
        })
      }
      log(`[preflight] OpenRouter transport ${preflight.transport.baseUrl}; credential present`)
      // An empty scope (all requested slugs unknown) must fail loudly, never
      // publish an empty snapshot "successfully".
      if (runs.length === 0) {
        return yield* new PipelineFailure({
          message: `No matching stores for the requested scope (${(options.stores ?? []).join(', ')})`,
          exitCode: 1,
        })
      }
      // Issue #219: surface the re-ingest flags ONCE at run start — this line
      // rides stdout, so the agent's tail turns it into an admin-feed event
      // and the operator sees what kind of run this is before any store
      // starts. wipeIngest is report-only here (the Worker wiped the rows
      // before queuing this command); resetNovelty's actual purge happens
      // per store, at the top of the store loop below.
      if (options.resetNovelty || options.wipeIngest) {
        const flags = [
          options.resetNovelty === true
            ? 'resetNovelty (novelty state purged per store before its scrape)'
            : null,
          options.wipeIngest === true
            ? 'wipeIngest (ingest rows were wiped by the Worker before queuing)'
            : null,
        ].filter((name): name is string => name !== null)
        log(`[command] re-ingest flags on this run: ${flags.join(' + ')}`)
      }
      // Issue #63: bound the embedding cache's working set at run start,
      // BEFORE any fetch. The check reads only the header (no matrix is
      // allocated) and fails with `embedding_cache_too_large` when
      // vectors × dims × 4 exceeds EMBEDDING_CACHE_MAX_MB, so an unbounded
      // cache is a first-second error instead of an OOM after a full scrape
      // and a cold re-embed. The match stage's loader enforces the same limit
      // again against the file it actually reads.
      const cacheBudget = yield* checkEmbeddingCacheBudget(
        embeddingsFile,
        config.consolidation.embeddingCacheModel,
        config.consolidation.embeddingCacheMaxBytes
      ).pipe(Effect.mapError(toPipelineFailure))
      if (cacheBudget.source === 'new') {
        log(
          `[embedding-cache] ${cacheBudget.count} vectors × ${cacheBudget.dims} dims = ` +
            `${formatBytes(cacheBudget.projectedBytes)} working set ` +
            `(limit ${formatBytes(config.consolidation.embeddingCacheMaxBytes)})`
        )
      } else if (cacheBudget.source === 'legacy') {
        log(
          '[embedding-cache] legacy decimal-JSON cache: migrating on first read ' +
            '(the working-set budget is enforced during the migration)'
        )
      } else if (cacheBudget.source === 'corrupt') {
        log('[embedding-cache] cache header unreadable — starting from an empty cache')
      }
      // §6.3 (moved to run start by issue #159): fetch/validate/cache the
      // canonical index BEFORE any store runs. Every store's publish phase
      // matches against this ONE frozen snapshot — the run-start invariant
      // the old end-of-run sweep already gave the whole run, now held from
      // the first store's phase to the last. A missing or stale snapshot
      // fails the run here — never a fallback to the local catalog; a fresh
      // cache is the only allowed fallback when the endpoint is unavailable.
      // (The fetch moved earlier with the phases: an index outage now fails
      // the run before it pays for any scraping, instead of after. The stage
      // advances with it — the index fetch is the match stage's first act,
      // so its failure still reports `match`, not the scrape it now precedes.)
      status.stage = 'match'
      const canonical = yield* loadCanonicalIndex({
        stateDir: options.stateDir,
        ingestUrl: options.ingestUrl,
        ingestSecret: options.ingestSecret,
        fetch: options.publishFetch,
        now,
        sleep: runSleep,
        log,
      })
      // §6.2: canonical/provisional products are matchable, and the lookup
      // always consults the index's approved aliases (no gate, no env read).
      const indexLookup = buildIndexLookup(canonical.index, { log })
      status.canonicalIndex = {
        indexVersion: canonical.indexVersion,
        generatedAt: canonical.generatedAt,
        fetchedAt: canonical.fetchedAt,
        source: canonical.source,
        // §6.4: coverage from the actual lookup build (status.json only).
        matchable: indexLookup.stats.matchable,
        exactSizeKeys: indexLookup.stats.exactSizeKeys,
        rangeNames: indexLookup.stats.rangeNames,
        uniqueNames: indexLookup.stats.uniqueNames,
        // Derived once inside buildIndexLookup so this block and the
        // `[index]` log line cannot drift apart.
        ambiguousKeys: indexLookup.stats.ambiguousKeys,
      }
      // Paths and prompt labels the per-store phases share.
      const catalogFile = path.join(options.stateDir, 'catalog.json')
      const catCacheFile = path.join(options.stateDir, 'category-cache.json')
      const storeNames = Object.fromEntries(config.stores.map((store) => [store.slug, store.name]))

      for (const { plugin, entry } of runs) {
        const slug = plugin.config.slug
        // Issue #54: the global deadline gate. Once fetching is over, every
        // remaining store is recorded as a `deadline` skip — the run then
        // proceeds to match/publish what is already staged (a partial publish
        // is better than a silent zero; trade-off documented in DEPLOY.md).
        if (deadlineStatus.hitAt !== undefined || now().getTime() >= runDeadlineAtMs) {
          const at = deadlineStatus.hitAt ?? now().toISOString()
          markDeadlineHit(at)
          entry.failureClass = 'deadline'
          entry.error =
            `deadline: the run fetch deadline (${deadlines.runDeadlineMs}ms) was reached ` +
            `before ${slug} started — store skipped; matching/publishing continued on the ` +
            'already-staged data (issue #54)'
          // Issue #537: the typed form of the same outcome (the report carries
          // it; the free-text error above stays for humans).
          entry.failure = storeFailure(slug, 'deadline', entry.error)
          deadlineStatus.skippedStores.push(slug)
          log(
            `[deadline] run fetch deadline reached — skipping ${slug} ` +
              `(${deadlineStatus.skippedStores.length} store(s) skipped so far); ` +
              'continuing to match/publish on staged data'
          )
          continue
        }

        // Issue #219: the re-ingest reset — bounded to this command's scoped
        // store, before its phase. Purging the store's whole novelty state
        // (state.json, x-state.json, the plugin's store-state.json checkpoint
        // and images/) re-opens the gate: every currently-live page then
        // re-classifies as new and re-OCRs. Typed per-store failure: a purge
        // that failed must not silently scrape against a half-purged gate —
        // the store reds like any other failure (report carries it) and the
        // run continues with the remaining stores. Without the flag nothing
        // here runs: no reset, no state write, byte-identical behavior.
        if (options.resetNovelty === true) {
          const purged = yield* resetNoveltyState(path.join(options.stateDir, slug)).pipe(
            Effect.catch((error) =>
              Effect.sync(() => {
                entry.error = `novelty reset failed: ${error.message} — store skipped`
                entry.failure = storeFailure(slug, 'other', entry.error)
                log(`[reset] ${slug}: novelty state purge FAILED — ${entry.error}`)
                return null
              })
            )
          )
          if (purged === null) continue
          log(
            `[reset] ${slug}: purged ${purged.removed.join(', ') || 'nothing (fresh store)'}` +
              ' — every currently-live page re-classifies as new'
          )
        }

        // Per-store isolation: one store's fatal failure (a persistent
        // Incapsula challenge, a dead listing route, a missing chromium, a
        // vision model that spent its retry ladder — VisionModelError) must
        // not block the other stores' nightly publish — the healthy store's
        // paid-for OCR rides the outbox and would otherwise replay (and fail
        // again) for as long as the broken store stays broken. The OCR
        // surface maps a spent retry ladder (quota included) to
        // VisionModelError, so the failure isolates per store (exit 1, run
        // continues, monitor red) instead of aborting the run.
        //
        // Issue #409: the store's clock rides a scoped options copy, so every
        // component sleep (fetch ladder, challenge polls, OCR backoffs, R2
        // upload retries) routes through the wrapper and lands on BOTH clocks
        // — the store's share and the run total — without touching the
        // component call sites. Spans of the same label are sequential, and
        // stores run sequentially, so the run-level sums stay exact.
        const storeClock = new StageClock(() => now().getTime())
        // Issue #54: the store's own abort channel. The budget race interrupts
        // the store fiber (running every Effect finalizer, including the
        // browser close); aborting the controller stops an in-flight plain
        // fetch/browser session immediately instead of waiting out the fetch
        // ladder's per-attempt timeout.
        const storeAbort = new AbortController()
        const storeStartedAtMs = now().getTime()
        // Issue #64, re-scoped by #104: the per-store budget bounds the
        // store's FETCH leg only, measured as accounted fetch work (the store
        // clock's `fetch` span — `timing.fetchMs`), never raw wall clock from
        // the store's start: evidence PUTs and OCR are charged to uploadMs/
        // ocrMs and must not spend this budget. `StoreFetchBudget` owns the
        // store's bookkeeping: which bound owns its cut (issue #104 review A1),
        // the leg's done/overrun record, and the once-per-store near-wire mark
        // (issue #104). The leg reports completion through onFetchLegDone
        // (listing scraped, candidate images downloaded) and the budget is
        // disarmed from there on. Overrun closes the polling gap: a fetch that
        // finishes past its budget is still recorded as a timeout, decided as
        // the store completes (below) so the outcome cannot depend on which
        // side of the 250 ms poll happens to win.
        const storeBudget = new StoreFetchBudget({
          slug,
          budgetMs: deadlines.storeFetchTimeoutMs,
          runDeadlineAtMs,
          storeStartedAtMs,
          nearRatio: FETCH_NEAR_BUDGET_RATIO,
          log,
        })
        const storeOptions: PipelineOptions = {
          ...options,
          sleep: timedSleep([storeClock, runClock], options.sleep),
          // OCR (and its shadow audit) report into the run's accumulator.
          onUsage: recordUsage,
          abortSignal: storeAbort.signal,
          onFetchLegDone: () => {
            // The accounted fetch work is what the budget measured — the span
            // pauses for in-leg evidence PUTs, so wall clock would overstate
            // the fetch leg (issue #104).
            storeBudget.markLegDone(storeClock.ms('fetch'))
          },
        }
        // What is left of the run deadline. The pre-store gate above already
        // guarantees it is positive; the floor keeps a clock that moved during
        // the gate from producing a 0 ms race.
        const remainingRunMs = Math.max(1, runDeadlineAtMs - storeStartedAtMs)
        const storeWork = (
          isHybridPlugin(plugin)
            ? processHybridStore(
                plugin,
                config,
                storeOptions,
                scrapedAt,
                entry,
                audit,
                log,
                storeClock
              )
            : isCatalogPlugin(plugin)
              ? processCatalogStore(plugin, storeOptions, scrapedAt, entry, log, storeClock)
              : processStore(plugin, config, storeOptions, scrapedAt, entry, audit, log, storeClock)
        ).pipe(
          Effect.catchIf(
            (error) => !(error instanceof QuotaExhausted),
            (error) =>
              Effect.sync(() => {
                // A challenged store (the browser tier cannot reach it, or
                // the plain tier's sniff raised AntiBotChallenge — issue
                // #417) is a Tier-3 (per-store proxy) decision (§2). With
                // the proxy env var unset that is a permanent, expected
                // state — not a nightly failure: mark it and keep the run
                // green until credentials are configured; the monitor shows
                // the gap on the store row.
                //
                // Issue #537 / pipeline #75: a challenge is `blocked` in BOTH
                // proxy configurations — the store refuses this egress, which
                // is an external outcome, not a pipeline bug. With the proxy
                // env var unset it is the by-design Tier-3 skip (green, marker
                // for the monitor); with the proxy configured it is a
                // reported per-store block (still green, because the other
                // stores' publish was already fine). Either way the typed
                // `failure` is what the report carries.
                const code = scrapeFailureCode(error)
                if (code === 'blocked') {
                  // The env var(s) the operator configures, by NAME only: the
                  // effective source when one is set (storeProxyEnvName reads
                  // the same precedence the fetch tiers compose from — issue
                  // #130), every candidate joined when none is.
                  const envVar =
                    storeProxyEnvName(plugin.config) ??
                    ([plugin.config.apifyKeyEnv, plugin.config.proxyEnv]
                      .filter((name) => name !== undefined)
                      .join(' or ') ||
                      'a per-store proxy env var')
                  if (!storeProxyUrl(plugin.config)) {
                    entry.needsProxy = true
                    entry.error =
                      `Tier-3 proxy required but ${envVar} is not configured — ` +
                      'skipped by design (docs/plan/haqita-integration.md §2)'
                    log(
                      `[pipeline] store ${slug} needs a Tier-3 proxy ` +
                        `(${envVar} unset) — skipping by design, run stays green`
                    )
                  } else {
                    entry.error =
                      `blocked: the store served a bot challenge the ${envVar} proxy ` +
                      `could not clear — reported per-store, run stays green (pipeline #75): ` +
                      String(error)
                    log(
                      `[pipeline] store ${slug} is blocked by a bot challenge — ` +
                        'reported per-store, run stays green (pipeline #75)'
                    )
                  }
                  entry.failure = storeFailure(slug, 'blocked', entry.error, { blocked: true })
                  return [] as ImageProducts[]
                }
                log(
                  `[pipeline] store ${slug} failed — continuing with the remaining stores: ${String(error)}`
                )
                entry.error = String(error)
                entry.failure = storeFailure(slug, code, entry.error)
                return [] as ImageProducts[]
              })
          ),
          // Frozen on every exit (failure included — a store that died mid-OCR
          // keeps its partial fetch/ocr/upload blocks), before the error
          // propagates: a later QuotaExhausted abort must not lose it. The
          // closed blocks fold back into the run clock so the run-level
          // fetchMs/ocrMs/uploadMs are exactly the per-store sums. Issue #104:
          // the near-budget warning rides the report from here too — the
          // plugin's warning channel owns entry.warnings until the store work
          // is over, so appending at exit cannot be clobbered by a later
          // capture/upload warning.
          Effect.ensuring(
            Effect.sync(() => {
              entry.timing = storeTimingSnapshot(storeClock, now().getTime() - storeStartedAtMs)
              runClock.add('fetch', entry.timing.fetchMs)
              runClock.add('ocr', entry.timing.ocrMs)
              runClock.add('upload', entry.timing.uploadMs)
              const nearWarning = storeBudget.nearWarning()
              if (nearWarning !== null) {
                entry.warnings = [...(entry.warnings ?? []), nearWarning]
              }
            })
          )
        )
        // Issue #54/#64/#104: two independent guards, each scoped to what it
        // was designed for.
        //  - The per-store budget races ONLY the fetch leg, and measures its
        //    accounted fetch work (the `fetch` span; issue #104): once that
        //    leg reports done the wait resolves 'disarmed' and the store loop
        //    turns it into `Effect.never`, so OCR/upload run unbounded by it
        //    (their own per-call timeouts apply, and the run deadline bounds
        //    them globally). In-leg evidence PUTs are uploadMs, so they cannot
        //    spend the fetch budget either.
        //  - The run deadline races the WHOLE store, OCR included: it is the
        //    global guard that bounds a run whose stores are simply long, and
        //    it is what stops fetching for the remaining stores.
        // The loser of either race is interrupted by Effect, so the browser
        // session is closed and the store's finalizers run; the run itself
        // keeps going.
        const fetchBudget = waitForStoreFetchBudget({
          budget: storeBudget,
          fetchMs: () => storeClock.ms('fetch'),
          now: () => now().getTime(),
        }).pipe(
          Effect.flatMap((outcome) => {
            if (outcome === 'disarmed') return Effect.never
            if (outcome === 'run-deadline') {
              return Effect.succeed({ kind: 'deadline' as const })
            }
            return Effect.succeed({
              kind:
                storeBudget.failureClass === 'deadline'
                  ? ('deadline' as const)
                  : ('fetch-timed-out' as const),
            })
          })
        )
        const budgeted = Effect.raceFirst(
          storeWork.pipe(Effect.map((batches) => ({ kind: 'done' as const, batches }))),
          fetchBudget
        )
        const raced = yield* Effect.raceFirst(
          budgeted,
          Effect.sleep(remainingRunMs).pipe(Effect.as({ kind: 'deadline' as const }))
        )
        // The store finished inside its fetch budget: run its publish phase.
        // A fetch leg that finished PAST the fetch budget is a fetch timeout
        // even when the rest of the store raced to the finish line before the
        // poll could notice — the flag decides, here, deterministically
        // (issue #64). The run deadline is deliberately NOT part of this: it
        // is a real-time bound, and a clock that steps past it must not
        // discard a store that already completed (its own race, above, is
        // authoritative).
        const fetchOverran = storeBudget.fetchOverran
        if (raced.kind === 'done' && !fetchOverran) {
          // Issue #159: the store's publish phase runs HERE, at its
          // completion boundary — its staged data lands while the remaining
          // stores still fetch, and a later publish failure strands only
          // this store. A store whose scrape failed (`storeFailed`) skips
          // the phase entirely: its staged items — the lines it appended
          // before failing included — stay pending for the next run's
          // replay, the same deliberate rule the old end-of-run retire
          // applied, now scoped per store. A blocked/needs-proxy skip rides
          // the phase with its replay only (it fetched nothing), exactly
          // like the old payload+retire handling of a store that fetched
          // nothing this run.
          if (!storeFailed(entry)) {
            yield* extendLeaseForPhase
            yield* runStorePhase({
              slug,
              entry,
              options,
              config,
              scrapedAt,
              log,
              status,
              runClock,
              runSleep,
              now,
              indexLookup,
              storeNames,
              catalogFile,
              embeddingsFile,
              catCacheFile,
              decision,
              research,
              shared,
              publishOptions,
              recordUsage,
              addMatchStats: (stats) => {
                matchAcc.exact += stats.exact
                matchAcc.embedding += stats.embedding
                matchAcc.ai += stats.ai
                matchAcc.solo += stats.solo
                matchAcc.indexMatches += stats.indexMatches
                matchAcc.aliasMatches += stats.aliasMatches
                matchAcc.provisionalMatches += stats.provisionalMatches
                // QA-06/QA-10 (#160): the gate/flip counters, status.json-only
                // like the provisional count.
                matchAcc.identityGated += stats.identityGated
                matchAcc.determinismFlips += stats.determinismFlips
                matchAcc.verifierPairs += stats.verifierPairs
                matchAcc.verifierCalls += stats.verifierCalls
                matchAcc.verifierMs = (matchAcc.verifierMs ?? 0) + (stats.verifierMs ?? 0)
                matchAcc.verifierSaturationErrors += stats.verifierSaturationErrors
                matchAcc.verifierQuotaExhausted ||= stats.verifierQuotaExhausted
                matchAcc.verifierBudgetExhausted ||= stats.verifierBudgetExhausted
                matchAcc.verifierBreakerTripped ||= stats.verifierBreakerTripped
                matchAcc.reviewItems += stats.reviewItems
                status.match = { ...matchAcc }
              },
              rebuildPublishStatus,
            })
          } else {
            log(
              `[phase] ${slug}: skipped — the store's run failed; its staged items replay ` +
                'on the next run'
            )
          }
          continue
        }

        // A budget won — or the store completed with an overrun fetch leg:
        // abort what is still in flight (a no-op when the store already ended)
        // and record the class on the store.
        storeAbort.abort()
        if (raced.kind === 'deadline') {
          markDeadlineHit(now().toISOString())
          deadlineStatus.interruptedStore = slug
          entry.failureClass = 'deadline'
          entry.error =
            `deadline: the run fetch deadline (${deadlines.runDeadlineMs}ms) was reached during ` +
            `${slug} — the store was interrupted and skipped; matching/publishing continued on ` +
            'the already-staged data (issue #54)'
          entry.failure = storeFailure(slug, 'deadline', entry.error)
          log(
            `[deadline] ${slug} hit the run deadline after ${deadlines.runDeadlineMs}ms — ` +
              'aborting the store and continuing to match/publish on staged data ' +
              '(no further store will be fetched)'
          )
          continue
        }
        // Issue #64: a FETCH timeout — the store's fetch leg outlived its
        // budget, so this is genuinely broken/stuck, not busy OCR-ing. It
        // keeps its own class (and is named in deadlines.fetchTimedOutStores)
        // so the monitor can tell it apart from a deadline skip.
        entry.failureClass = 'fetch timed out'
        deadlineStatus.fetchTimedOutStores.push(slug)
        // The accounted fetch work is the budget's own measurement (issue
        // #104); the number names why the store was cut even when its
        // wall-clock total (fetch + upload + OCR) is larger.
        const fetchSpentMs = storeBudget.fetchSpentMs(storeClock.ms('fetch'))
        entry.error =
          `fetch timed out: the store fetch budget (${deadlines.storeFetchTimeoutMs}ms) was ` +
          `exceeded for ${slug}'s fetch leg (${fetchSpentMs}ms of fetch work) — the store ` +
          'was aborted and skipped; OCR and upload/staging time are outside this budget ' +
          '(issues #64, #104). The run continued with the remaining stores.'
        entry.failure = storeFailure(slug, 'fetch_timed_out', entry.error)
        log(
          `[deadline] ${slug} fetch timed out after ${fetchSpentMs}ms of fetch work ` +
            `(budget ${deadlines.storeFetchTimeoutMs}ms) — aborting the store and continuing ` +
            '(the budget covers the fetch leg, not OCR or upload)'
        )
      }

      // Issue #54 review A1, moved per phase by issue #159: the lock lease is
      // extended before every publish phase (see extendLeaseForPhase). A run
      // whose stores all failed or were skipped without a single phase still
      // extends here, so the report POST below is never reaped mid-flight.
      if (!leaseExtendedForPhase) yield* extendLeaseForPhase

      // Dry-run rehearsal (issue #159): the phases matched and classified per
      // store; the rehearsal keeps ONE operator artifact — the end-of-run
      // payload over everything the phases staged, at the path the dry-run
      // checks have always read. Dry-runs never consume the outbox (the
      // per-store retires in the phases are live-only).
      if (options.dryRun) {
        status.stage = 'publish'
        runClock.start('publish')
        const payload = buildPayload({
          stores: config.stores,
          images: allImageProducts,
          scrapedAt,
          outcomes: shared.outcomeByProduct,
          categories: shared.categoryByProduct,
        })
        // Producer-side contract check: a schema violation is a pipeline bug
        // and exits 1 before the rehearsal artifact is written (the live
        // phases scope the same check to the offending store instead).
        yield* Effect.try({
          try: () => assertPayloadValid(payload),
          catch: (cause) =>
            new PipelineFailure({ code: 'publish_failed', message: String(cause), exitCode: 1 }),
        })
        const result = yield* publishPayload(payload, publishOptions)
        status.publish = { mode: result.mode }
        runClock.stop('publish')
        log(`[publish] Dry-run — payload written to ${result.payloadFile}`)
      } else if (shared.receipts.length === 0 && allImageProducts.length === 0) {
        // Issue #159: the per-store phases POST only when a store has items,
        // so the old end-of-run publish's empty-snapshot POST needs a home:
        // when NOTHING published anywhere AND nothing at all was staged, one
        // empty payload still goes out to keep the run's receipt identity
        // alive (the backend has always accepted the nightly's empty
        // snapshot). A run with staged items but no successful phase posts
        // nothing — its items replay on the next run (at-least-once), and the
        // night reds through the per-store failures below.
        status.stage = 'publish'
        runClock.start('publish')
        const payload = buildPayload({ stores: config.stores, images: [], scrapedAt })
        yield* Effect.try({
          try: () => assertPayloadValid(payload),
          catch: (cause) =>
            new PipelineFailure({ code: 'publish_failed', message: String(cause), exitCode: 1 }),
        })
        const result = yield* publishPayload(payload, publishOptions)
        status.publish = {
          mode: result.mode,
          accepted: result.response?.accepted,
          skipped: result.response?.skipped,
          products: result.response?.products,
          indexVersion: result.response?.indexVersion,
        }
        runClock.stop('publish')
        log(
          `[publish] Nothing was staged this run — the empty snapshot posted ` +
            `(${result.chunks ?? 0} chunk(s))`
        )
      }
      // Plan §6: image files are pruned 7 days after the run that published
      // them — the disk-scarce VPS must not accumulate dated image dirs. A
      // prune failure never fails an already-published run.
      for (const { plugin } of runs) {
        yield* pruneImages(path.join(options.stateDir, plugin.config.slug, 'images'), {
          now: now(),
          log,
        }).pipe(
          Effect.catchIf(
            () => true,
            (error) =>
              Effect.sync(() => {
                log(`[prune] ${plugin.config.slug}: ${String(error)}`)
              })
          )
        )
      }
      // A failed store must fail the run (red timer, non-zero exit) — but
      // only AFTER publish and outbox handling, so the healthy stores'
      // snapshot went out and the failed store's already-OCR'd items stay in
      // the outbox for the next run's replay. A needs-proxy skip is expected
      // and must not: the run stays green and the monitor shows the gap.
      //
      // Issue #54: a deadline is NOT a needs-proxy skip — the run was cut
      // short, so it is red even though a partial publish already went out.
      // Issue #64: a fetch timeout is not a deadline skip either — the store's
      // fetch leg was broken/stuck while the run still had time. The summary
      // names both classes so the free-text report `error` (the strict schema
      // has no typed failure field) carries them.
      // Issue #537 / pipeline #75: `runsThatRedTheNight` is the run verdict —
      // `storeFailed` alone is per store and treats a `blocked` outcome as
      // expected, which is only sound while some other store came through.
      // A night where every store was blocked published nothing and reds.
      const failed = runsThatRedTheNight(runs)
      if (failed.length > 0) {
        const fetchTimedOut = failed.filter(({ entry }) => entry.failureClass === 'fetch timed out')
        const deadlineSkipped = failed.filter(({ entry }) => entry.failureClass === 'deadline')
        // A blocked-only night has no `failureClass` (the class vocabulary is
        // status.json's older one) — say plainly that nothing got through, so
        // the free text explains the red without the reader parsing codes.
        const allBlocked =
          failed.every(({ entry }) => entry.failure?.blocked === true) &&
          !runs.some(({ entry }) => entry.error === undefined)
        const classSummary = [
          fetchTimedOut.length > 0 ? `${fetchTimedOut.length} store fetch(es) timed out` : '',
          deadlineSkipped.length > 0 ? `${deadlineSkipped.length} skipped at the run deadline` : '',
          allBlocked ? 'every store was blocked by a bot challenge — nothing published' : '',
        ]
          .filter(Boolean)
          .join('; ')
        // The report contract caps `error` at 2000 chars. Nine deadline
        // messages alone exceed that, and an over-long error would make the
        // whole report POST fail validation (the monitor then sees nothing).
        // status.json keeps the full per-store messages; this aggregate is for
        // the report/monitor and is truncated to the contract's ceiling.
        const message =
          `Store failure(s)${classSummary ? ` (${classSummary})` : ''}: ` +
          failed.map(({ plugin, entry }) => `${plugin.config.slug}: ${entry.error}`).join('; ')
        return yield* new PipelineFailure({
          // Issue #537: the run-level marker for "the red is the stores" —
          // the report's typed failures name each one, so runLevelFailure
          // adds no synthetic entry on top of the mirror.
          code: 'store_failed',
          message: message.length > 2000 ? `${message.slice(0, 1999)}…` : message,
          exitCode: 1,
        })
      }
      status.stage = 'done'
      return status
    })

  // Run report (§7.1): one POST per finished live run — success or failure —
  // feeding the admin scraping monitor. Dry-runs (local/manual) never report.
  // Strictly best-effort: postRunReport already degrades an unconfigured
  // endpoint to a no-op, and Effect.ignore keeps a monitor outage from
  // touching the run's own outcome.
  function reportRun(
    status: PipelineStatus,
    options: PipelineOptions,
    log: LogFn,
    exitCode: 0 | 1 | 2,
    error?: string
  ): Effect.Effect<void> {
    // Issue #409: finalize the run timing block here — both the success and
    // failure paths pass through reportRun, and writeStatus runs after — so
    // status.json always carries it and the report posts the SAME block.
    // totalMs is finishedAt − runStartedAt off ONE shared read (B2) — the
    // two claims describe the same instant; a stage span still open at a
    // mid-flight failure counts its elapsed time up to this read (the
    // StageClock open-span rule).
    const finished = now()
    const finishedAt = finished.toISOString()
    status.timing = runTimingSnapshot(
      runClock,
      finished.getTime() - Date.parse(status.runStartedAt)
    )
    // Issue #373 review items 3 + 4: the monitoring block is finalized on BOTH
    // paths (success and failure), from the same objects the status file will
    // record. `ai` is the SAME reference as the top-level block — one
    // assignment, so what status.json reports at the top level and inside the
    // monitoring block cannot drift.
    status.monitoring = buildMonitoring({
      ai: status.ai,
      exitCode,
      stores: status.stores,
      batches: allImageProducts,
      // QA-08: the slugs configured out by design become explicit `dormant`
      // rows in the monitoring block (status.json only — the report's perStore
      // is built from status.stores below and never sees them).
      dormantSlugs: dormantSlugs,
      ...(status.publish === undefined ? {} : { publish: status.publish }),
      ...(status.failure === undefined ? {} : { failure: status.failure }),
      // F7 (2026-11-18 OCR QA, #160): the provisional population's monitor
      // block — count from the match accumulator, the bounded sample from the
      // matcher's 'provisional' review records. Absent when the run had none.
      ...provisionalMonitoring(status),
    })
    // Owner decision 2026-11-08: the cost question must be answerable from
    // one run. status.json carries the numbers per stage; this line puts the
    // same numbers in the journal. Issue #537: the numbers also ride the
    // report's typed `ai.usage` block below (all four stages, `decision`
    // included) — see docs/OPENROUTER.md.
    if (aiUsageCalls(status.ai.usage) > 0) log(`[usage] ${formatAiUsage(status.ai.usage)}`)
    if (options.dryRun) return Effect.void
    const match = status.match
    // Issue #294: at most 200 review pairs ride the report — a degraded run
    // (verifier quota exhausted on a big batch) can flag in the hundreds,
    // and the cap bounds both the ingest payload and D1 growth per run.
    // reviewItems (the monitor count) stays the pre-slice total; the
    // truncation itself is visible data, never silent.
    // QA-06/QA-10/F7 (#160): the queue also carries pipeline-only reasons now
    // ('identity_gate'/'determinism'/'provisional') with the status-only
    // `provisional`/`gateRule` fields — reviewPairsForReport keeps the strict
    // schema's reasons, strips the status-only fields, and reports the truth
    // about what did not ride.
    const reviewReport = reviewPairsForReport(status.reviewItems ?? [])
    const reviewItemPairs = reviewReport.pairs
    // The store entries carry status.json-only fields (brochuresUploaded,
    // issue #293) that the strict run-report schema must never see — strip
    // them here so whichever side deploys second stays compatible.
    const perStore = Object.fromEntries(
      Object.entries(status.stores).map(
        ([
          slug,
          {
            brochuresUploaded: _brochuresUploaded,
            // Issue #159: status.json-only per-store publish outcome. The
            // strict report schema has no field for it (the typed `failure`
            // carries a publish failure; a per-store accepted count would
            // need a RumaQ-first contract change), so it is dropped here
            // while status.json and the monitoring block keep it.
            publishOutcome: _publishOutcome,
            provisionalMatches,
            // Issue #373 review items 3 + 4: status.json-only counters. The
            // strict report schema must never see them (the same reason
            // brochuresUploaded is stripped here), so they are dropped from
            // the report copy while the monitoring block keeps them.
            pagesFailed: _pagesFailed,
            pagesOcr: _pagesOcr,
            rejects: _rejects,
            auditHealth: _auditHealth,
            // QA-04 (2026-11-18 OCR QA, #160): the member-only flag counter.
            // status.json-only exactly like the counters above — the strict
            // report store schema is a strictObject without it, so leaving it
            // in would 400 the WHOLE report on the first flagged night (the
            // A1 finding on this PR: the field's own doc claimed the strip
            // the list did not do).
            memberOnlyFlagged: _memberOnlyFlagged,
            // OCR QA 2026-11-18 (QA-05, #188): status.json-only per-page
            // recall accounting. The strict report store schema has no field
            // for it (and must never grow one without a RumaQ contract PR);
            // the shortfall itself already reaches the report through the
            // additive itemsRejected/rejectedItems fields.
            recall: _recall,
            // Issue #54: status.json-only failure class. The strict report
            // store schema has no such field, so it is stripped here and the
            // class reaches the report as the `error` prefix (and the run-level
            // error summary) — never as an unknown field that would 400 the
            // whole report.
            failureClass: _failureClass,
            // Issue #114: status.json-only typed scrape signal. The run-report
            // contract has no field for it (carrying it to the monitor needs a
            // RumaQ contract PR), and the strict store schema is a
            // strictObject: leaving it in would 400 the whole report.
            scrapeSignal: _scrapeSignal,
            // OCR QA 2026-11-18 (QA-08): status.json-only hybrid skip marker.
            // The strict report store schema has no field for it; the
            // classification it feeds (`runState`) lives in the monitoring
            // block, which the report never carries.
            blockedDay: _blockedDay,
            ...store
          },
        ]): [string, RunReport['perStore'][string]] => {
          // §6.2 / issue #463: the count rides the report's own per-store field
          // (the contract carries it additively-nullish), next to the human
          // sentence naming WHY it matters — older monitors already render
          // that line, so dropping it would lose surface. A store with no
          // provisional hit has no count in status.json either, so the field
          // is OMITTED rather than fabricated as 0, and a legacy report keeps
          // validating. `store` is already a fresh rest-copy here, so the
          // warning array lands on the copy — never on status.json (§357's
          // rule, same reasoning).
          if (provisionalMatches === undefined) return [slug, store]
          const entry: RunReport['perStore'][string] = { ...store, provisionalMatches }
          if (provisionalMatches > 0) {
            entry.warnings = [
              ...(entry.warnings ?? []),
              `${provisionalMatches} provisional canonical-index match(es) — ` +
                'product(s) not yet canonical',
            ]
          }
          return [slug, entry]
        }
      )
    ) as RunReport['perStore']
    // Issue #537: the run-level typed failure summary — every per-store
    // failure mirrored here, plus the store-less entry a run-level abort owns
    // (`embedding_unavailable` / `publish_failed`). A `store_failed` run adds
    // no synthetic entry: the per-store objects ARE that failure. The slice is
    // the contract's own cap (RUN_FAILURES_LIMIT); the 9-store universe plus
    // one run-level entry cannot reach it today, so this is a checked boundary
    // rather than a lossy one.
    const runFailure = exitCode === 0 ? null : runLevelFailure(status.failure, status.stage)
    const failures: RunFailure[] = [
      ...Object.values(perStore).flatMap((entry) => (entry.failure ? [entry.failure] : [])),
      ...(runFailure ? [runFailure] : []),
    ].slice(0, RUN_FAILURES_LIMIT)
    const report: RunReport = {
      schemaVersion: 1,
      runStartedAt: status.runStartedAt,
      finishedAt,
      exitCode,
      status: exitCode === 0 ? 'success' : 'failed',
      stage: status.stage,
      perStore,
      match: match
        ? {
            exact: match.exact,
            embedding: match.embedding,
            ai: match.ai,
            solo: match.solo,
            reviewItems: match.reviewItems,
            // Contract-required field, frozen false: matching has no
            // exact-only fallback any more (owner directive 2026-11-07) — an
            // unavailable embedding stage aborts the run before publish, so
            // no report can ever describe a degraded sweep. Kept because the
            // strict vendored schema still requires it.
            embeddingsDegraded: false,
            // Issue #418: verifier resilience telemetry — pairs/calls/the
            // 503 count plus the degradation flags (quota / budget /
            // breaker), so the monitor sees a degraded verifier instead of
            // inferring it from a review-count spike. All additive fields
            // on the contract's match block (nullish there).
            verifierPairs: match.verifierPairs,
            verifierCalls: match.verifierCalls,
            verifierSaturationErrors: match.verifierSaturationErrors,
            verifierQuotaExhausted: match.verifierQuotaExhausted,
            verifierBreakerTripped: match.verifierBreakerTripped,
            verifierBudgetExhausted: match.verifierBudgetExhausted,
            reviewItemPairs,
            reviewItemsTotal: reviewReport.total,
            reviewItemsTruncated: reviewReport.truncated,
          }
        : null,
      // The strict run-report publish block carries only mode/accepted/
      // skipped/error; the receipt's identity map and index version ride the
      // additive top-level fields below (issue #463), not this block.
      publish: status.publish
        ? {
            mode: status.publish.mode,
            accepted: status.publish.accepted,
            skipped: status.publish.skipped,
          }
        : null,
      // Issue #463: the v2 receipt's bounded outcome — which canonical index
      // the run published at and the created/existing product split (counts
      // only; the productKey → productId map stays in status.json). A
      // v1/legacy run has no receipt, so the fields are omitted — never sent
      // as null/zero — and the report still validates.
      ...receiptReportFields(status.publish),
      timing: status.timing,
      // Issue #537: what this run's AI cost, per stage — the same accumulator
      // status.json serializes (all four stages, `decision` included). A
      // report with no AI call still carries the four zeroed stages: presence
      // is the "metering ran" signal, not the numbers.
      // Issue #83: `verifierPrompt` names the prompt that produced this run's
      // verifier decisions (version + bare-hex sha256), read from the module
      // that owns the template — so a report attributes v1 vs v2 verdicts
      // across a deploy without reading git history. The identity is a
      // property of the BUILD, not of the calls made: it is emitted even on a
      // night with zero verifier calls, because the next night's decisions
      // will be attributed to the same prompt.
      ai: { usage: status.ai.usage, verifierPrompt: VERIFIER_PROMPT_IDENTITY },
      // Issue #537: the run-level failure summary. Every per-store typed
      // failure is mirrored here (so "which stores failed, and how" is one
      // array walk) plus the store-less entry a run-level abort owns. A clean
      // run sends NO `failures` key, so its report stays byte-identical to the
      // pre-#537 shape (additive, like every block above).
      ...(failures.length > 0 ? { failures } : {}),
      error: error ?? null,
    }
    return postRunReport(report, {
      ingestUrl: options.ingestUrl,
      ingestSecret: options.ingestSecret,
      fetch: options.publishFetch,
      sleep: options.sleep,
      log,
    }).pipe(Effect.ignore)
  }

  return program.pipe(
    Effect.mapError(toPipelineFailure),
    Effect.tap((finalStatus) => reportRun(finalStatus, options, log, 0)),
    Effect.tapError((failure) =>
      Effect.sync(() => {
        // status.json carries the same reason the report's error opens with;
        // the journal gets one clear line for the operator.
        status.failure = { code: failure.code, message: failure.message }
        // Issue #106: `stage` answers "where did it fail", so it names the
        // stage that owns the failure — not the last one the run reached.
        // A scrape-loop store failure re-attributes to `scrape` (match/publish
        // then ran over the already-staged data, which the `match`/`publish`
        // blocks and `timing` still show) — but since issue #159 a store's
        // failure can BE its publish phase, so the red stores' typed codes
        // decide (failures.ts). status.json and the run report stay identical
        // because both read this one field.
        status.stage = failureStage(
          status.failure,
          status.stage,
          runsThatRedTheNight(runs).map(({ entry }) => entry.failure?.code)
        )
        log(
          `[pipeline] run failed at stage ${status.stage} (exit ${failure.exitCode}): ${failure.message}`
        )
      }).pipe(
        Effect.flatMap(() =>
          reportRun(status, options, log, failure.exitCode as 0 | 1 | 2, failure.message)
        )
      )
    ),
    Effect.onExit(() => writeStatus(options.stateDir, status))
  )
}
