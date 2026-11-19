// Status-only run monitoring block (docs/AI-PROMPT-REVIEW.md §5.3/§5.4 —
// issue #373 review items 1 and 4). Most of this block is `status.json`-only
// and pipeline-private; the two halves the backend needed — the per-stage AI
// metering and the per-store failure — now also ride the run report as typed
// fields (issue #537, contract v0.3.0).
//
// It answers, from one file, the questions the #367/#42 evidence had to
// reconstruct from catalog.json + rejected-items.log + journald:
//   - what generation config and prompt actually ran (`ai`);
//   - per store: pages found/OCR'd/failed, items accepted/rejected with a FULL
//     reason histogram (banner_like included; the reason vocabulary lives in
//     ocr/parse.ts next to the validation that produces it), unit/brand/promo
//     gaps, normalized duplicates and the median price;
//   - audit health (sampled / failed / diffs) instead of silence;
//   - the failure code, and the items-published-per-successful-run scalar.

import { DECISION_URL, resolveDecisionModel } from '../categorize/decision.js'
import { normalizeName } from '../match/normalize.js'
import type { AuditHealth } from '../ocr/audit.js'
import { OCR_PROMPT_HASH, OCR_PROMPT_ID } from '../ocr/vision.js'
import { deterministicConfig, RESPONSE_SCHEMA_USED } from '../ocr/generation.js'
import { emptyRejectHistogram, type RejectHistogram, type ValidatedProduct } from '../ocr/parse.js'
import type { OpenRouterUsage } from '../util/openrouter.js'
import type { ImageProducts } from '../publish/payload.js'
import { unitTotalOf, type UnitTotalRule } from '../publish/unit-total.js'

// ---------------------------------------------------------------------------
// Per-store quality
// ---------------------------------------------------------------------------

export interface StoreQuality {
  /** Accepted items whose `unit` is null. */
  unitMissing: number
  /** Accepted items whose `brand` is null. */
  brandMissing: number
  /** Accepted items whose `promo` is null. */
  promoMissing: number
  /** Distinct normalized names carried by more than one accepted item. */
  duplicateGroups: number
  /** Accepted items sitting in one of those groups (the review's "22 entries"). */
  duplicateEntries: number
  /** Median of the accepted prices, integer IDR; null with no items. */
  medianPrice: number | null
  /**
   * C-3 (2026-11-18 OCR QA, #160): what the unit-qty totalization seam did
   * to this store's staged items — every X+Y bonus pack whose unit_qty was
   * rebased on the parsed total, and every bulk-carton-priced row whose
   * unit_qty was nulled because no total could be parsed confidently. The
   * split a run applied stays discoverable here (status-only, never the
   * publish payload) so a future QA can verify the totals without a re-run.
   * Derived from the same staged products with the SAME pure function the
   * payload builds from — one rule, two readers. Zeroed when the store
   * staged no such item (presence is the "the seam could see this store"
   * signal, like the reject histogram).
   */
  unitTotals: StoreUnitTotalAudit
}

/** One bounded seam decision sample row (≤5 per store). */
export interface UnitTotalAuditRow {
  /** Raw item name as staged. */
  name: string
  rule: UnitTotalRule
  /** The raw token (or promo label) the decision came from. */
  from: string
  /** The canonical parse the seam replaced — what the old code published. */
  canonicalQty: number | null
  /** The published total, null when the guard nulled the unit_qty. */
  totalQty: number | null
}

export interface StoreUnitTotalAudit {
  /** Items whose unit_qty was rebased on a parsed total (plus-split/isi-karton). */
  adjusted: number
  /** Items whose unit_qty was nulled by the bulk-basis guard. */
  guardNulls: number
  sample: UnitTotalAuditRow[]
}

/** Sample cap for the per-store seam audit — bounded like the reject samples. */
const UNIT_TOTAL_SAMPLE_CAP = 5

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  // An even count averages the two middles; prices are integer IDR, so round
  // to an integer rather than emit a half-rupiah the monitor would mis-format.
  return sorted.length % 2 === 1 ? sorted[mid]! : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2)
}

/**
 * Quality counters over one store's publishable items, computed from the
 * already-parsed products (zero extra calls — the review's "free at
 * validation time"). Duplicates are keyed on `normalizeName`, so casing,
 * whitespace, and punctuation cannot hide a repeat.
 */
export function storeQuality(products: readonly ValidatedProduct[]): StoreQuality {
  let unitMissing = 0
  let brandMissing = 0
  let promoMissing = 0
  const nameGroups = new Map<string, number>()
  const prices: number[] = []
  const unitTotals: StoreUnitTotalAudit = { adjusted: 0, guardNulls: 0, sample: [] }
  for (const product of products) {
    if (product.unit === null) unitMissing += 1
    if (product.brand === null) brandMissing += 1
    if (product.promo === null) promoMissing += 1
    const key = normalizeName(product.name)
    nameGroups.set(key, (nameGroups.get(key) ?? 0) + 1)
    prices.push(product.price)
    // C-3: the seam audit rides the same walk — zero extra parsing passes
    // beyond the pure function, and the sample keeps the split answerable
    // from status.json without re-running anything.
    const { audit } = unitTotalOf(product.unit, product.name, product.promo)
    if (audit !== null) {
      if (audit.rule === 'bulk-basis-null') unitTotals.guardNulls += 1
      else unitTotals.adjusted += 1
      if (unitTotals.sample.length < UNIT_TOTAL_SAMPLE_CAP) {
        unitTotals.sample.push({
          name: product.name,
          rule: audit.rule,
          from: audit.from,
          canonicalQty: audit.canonicalQty,
          totalQty: audit.qty,
        })
      }
    }
  }
  let duplicateGroups = 0
  let duplicateEntries = 0
  for (const count of nameGroups.values()) {
    if (count > 1) {
      duplicateGroups += 1
      duplicateEntries += count
    }
  }
  return {
    unitMissing,
    brandMissing,
    promoMissing,
    duplicateGroups,
    duplicateEntries,
    medianPrice: median(prices),
    unitTotals,
  }
}

// ---------------------------------------------------------------------------
// Generation / prompt identity (item 1)
// ---------------------------------------------------------------------------

/** One AI stage's effective generation config, as sent AND as recorded. */
export interface AiStageConfig {
  /** The one configured model id (per-store `modelsUsed` records what ran). */
  model: string
  temperature: number
  seed: number
  /** Whether a structured-output schema was sent (false today). */
  responseSchema: boolean
  /** Extra attempts after the first (the quota-aware policy's `retries`). */
  retries: number
}

/**
 * The decision wire that classified this run (issue #373): OpenRouter's typed
 * choice endpoint and the alias model the client sent. Recorded so a status
 * file answers "which classifier answered" without reading code — the model is
 * the alias the pipeline pins, not the concrete build the provider resolved.
 */
export interface AiClassifierConfig {
  kind: 'questions'
  url: string
  model: string
}

/**
 * One AI stage's metered spend for this run (owner decision 2026-11-08). The
 * numbers are the provider's own: `tokensIn`/`tokensOut` from the reply's usage
 * block (the chat/embeddings wire's `prompt_tokens`/`completion_tokens`, the
 * decisions wire's `input_tokens`/`output_tokens` — the stage's own client
 * normalises the names away) and `cost` from `usage.cost` (USD), summed over
 * every BILLABLE reply — retries that never got a 2xx cost nothing and are
 * counted only in the stage's own telemetry (verifier `calls`), never here.
 * `costMissing` counts replies whose response carried no `cost`, so a reported
 * total is never silently incomplete. The counters live on the run's status
 * object, so a failure later in the run keeps every count already recorded.
 *
 * Issue #537: the same per-stage entries ride the run report's `ai.usage`
 * block, so the run's cost is typed data on the backend, not just a private
 * file on the box.
 */
export interface AiStageUsage {
  /** Billable replies (a successful call, whatever its content). */
  calls: number
  tokensIn: number
  tokensOut: number
  /** Sum of provider-reported `usage.cost`, USD. */
  cost: number
  /** Billable replies whose response reported no cost. */
  costMissing: number
}

export interface AiUsage {
  ocr: AiStageUsage
  verifier: AiStageUsage
  embedding: AiStageUsage
  /**
   * Issue #537: the taxonomy classifier (one decisions call per distinct
   * product name per taxonomy version). Unmetered until now — a nightly made
   * ~1,412 calls (~$0.06) that no surface recorded.
   */
  decision: AiStageUsage
  /**
   * Pipeline #177: the search-grounded research second pass for the names the
   * classifier flagged — metered as its own stage (per-stage cost attribution
   * is the whole point of #537), and it rides the run report's `ai.usage`
   * alongside the four base stages (additive-nullish on the Worker).
   */
  research: AiStageUsage
}

export type AiUsageStage = keyof AiUsage

export function emptyAiUsage(): AiUsage {
  const zero = (): AiStageUsage => ({
    calls: 0,
    tokensIn: 0,
    tokensOut: 0,
    cost: 0,
    costMissing: 0,
  })
  return { ocr: zero(), verifier: zero(), embedding: zero(), decision: zero(), research: zero() }
}

/**
 * Fold one billable reply into a stage's counters. Mutating on purpose: the
 * accumulator IS the status object's field, so nothing has to be threaded
 * back through the effect tree and a mid-run failure cannot lose counts.
 * Cost is rounded to 6 decimals (OpenRouter prices are per-token fractions of
 * a cent; the rounding keeps status.json readable without hiding a sub-cent
 * night).
 */
export function addAiUsage(target: AiStageUsage, usage: OpenRouterUsage): void {
  target.calls += 1
  target.tokensIn += usage.promptTokens
  target.tokensOut += usage.completionTokens
  if (usage.cost === null) target.costMissing += 1
  else target.cost = Math.round((target.cost + usage.cost) * 1_000_000) / 1_000_000
}

/** The sink the pipeline threads into every stage (`PipelineOptions.onUsage`). */
export type AiUsageRecorder = (stage: AiUsageStage, usage: OpenRouterUsage) => void

/** Billable AI replies this run made — the journal line's "was there any" gate. */
export function aiUsageCalls(usage: AiUsage): number {
  return (
    usage.ocr.calls +
    usage.verifier.calls +
    usage.embedding.calls +
    usage.decision.calls +
    usage.research.calls
  )
}

/** One human line for the journal: the run's AI spend per stage. */
export function formatAiUsage(usage: AiUsage): string {
  const stage = (name: string, s: AiStageUsage): string =>
    `${name} ${s.calls} call(s), ${s.tokensIn} in / ${s.tokensOut} out, ` +
    `$${s.cost.toFixed(6)}${s.costMissing > 0 ? ` (+${s.costMissing} unreported)` : ''}`
  return [
    stage('ocr', usage.ocr),
    stage('verifier', usage.verifier),
    stage('embedding', usage.embedding),
    stage('decision', usage.decision),
    stage('research', usage.research),
  ].join('; ')
}

/**
 * The run-start credential preflight (issue #58), surfaced on status.json so a
 * **missing** credential is distinguishable from a model outage: `ok: false`
 * means the run never reached a store because `OPEN_ROUTER_KEY` was
 * empty/whitespace, while a model/catalog failure leaves this `ok: true`.
 * Presence is all a run can prove without spending a request, so a
 * present-but-rejected/revoked key ALSO leaves this `ok: true` and fails at its
 * first paid call after the fetch; only the deploy self-check's
 * `openrouter-auth` probe proves the key is accepted. The field is
 * pipeline-private (status.json only — the strict run report has no AI block),
 * so no gate or monitor consumes it today.
 */
export interface AiCredentialCheck {
  ok: boolean
  /** ISO time the preflight read the transport config (run start). */
  checkedAt: string
}

export interface AiConfig {
  ocr: AiStageConfig & { promptId: string; promptHash: string }
  verifier: AiStageConfig
  classifier: AiClassifierConfig
  /** Per-stage spend, accumulated live during the run (see AiStageUsage). */
  usage: AiUsage
  /** Issue #58: the run-start credential preflight (always present). */
  credentials: AiCredentialCheck
}

/**
 * The run's AI config block. Built from the SAME `deterministicConfig()` the
 * call sites pass to generateContent, so "what was sent" and "what was
 * recorded" cannot drift; the prompt id/hash come from the text the OCR
 * client actually sends.
 */
export function buildAiConfig(input: {
  ocrModel: string
  verifierModel: string
  ocrRetries: number
  verifierRetries: number
  /** Issue #58: the run's transport preflight, read before any fetch. */
  credentials: AiCredentialCheck
}): AiConfig {
  const generation = deterministicConfig()
  return {
    ocr: {
      promptId: OCR_PROMPT_ID,
      promptHash: OCR_PROMPT_HASH,
      model: input.ocrModel,
      temperature: generation.temperature,
      seed: generation.seed,
      responseSchema: RESPONSE_SCHEMA_USED,
      retries: input.ocrRetries,
    },
    verifier: {
      model: input.verifierModel,
      temperature: generation.temperature,
      seed: generation.seed,
      responseSchema: RESPONSE_SCHEMA_USED,
      retries: input.verifierRetries,
    },
    classifier: { kind: 'questions', url: DECISION_URL, model: resolveDecisionModel() },
    usage: emptyAiUsage(),
    credentials: input.credentials,
  }
}

// ---------------------------------------------------------------------------
// The monitoring block
// ---------------------------------------------------------------------------

/**
 * QA-08 (OCR QA 2026-11-18, recommendation 7): what a store's run THIS cycle
 * actually was. The finding: a store failing to discover looks identical to a
 * quiet day — hari-hari's blocked day surfaced as pagesFound 0 / no error,
 * lotte-mart's dormancy was only absence, and a typed store failure was the
 * sole broken signal. The vocabulary:
 *
 * - `healthy` — the store contributed data (extracted items, or items staged
 *   for publish this run, fresh or replayed).
 * - `no_new_pages` — discovery ran green and produced nothing: no pages, or
 *   only pages whose bytes were already processed. The quiet day.
 * - `discovery_failed` — the store's run FAILED (error present): a typed
 *   fetch status/transport error, a bot challenge with the proxy configured,
 *   an OCR page failure, and the two budget classes (deadline skip, fetch
 *   timeout). Presence of an error dominates the classification on purpose —
 *   a store that extracted 30 items and then died mid-OCR must be visible as
 *   failed, not green (its staged batches went to the outbox, not this run's
 *   payload).
 * - `dormant` — the store is configured out by design (issue #25's Lotte
 *   source switch; `dormantStoreSlugs()`), synthesized as its own zeroed row.
 * - `blocked_day` — the hybrid store's silent skip: the one-fetch/day policy
 *   or the X-side failure path (the `blockedDay` marker).
 * - `needs_proxy` — the by-design Tier-3 skip (proxy env var unset). Not in
 *   the finding's list, but lumping it into `discovery_failed` would flip a
 *   documented green-by-design skip into a failure count — it keeps its own
 *   state instead of overloading a class with a different remedy.
 *
 * status.json only — the run-report contract is untouched (reportRun strips
 * the marker input; the classification lives in this block alone).
 */
export type StoreRunState =
  | 'healthy'
  | 'no_new_pages'
  | 'discovery_failed'
  | 'dormant'
  | 'blocked_day'
  | 'needs_proxy'

/** All run states, in the order the summary's counts object carries them. */
export const STORE_RUN_STATES: readonly StoreRunState[] = [
  'healthy',
  'no_new_pages',
  'discovery_failed',
  'dormant',
  'blocked_day',
  'needs_proxy',
]

export function emptyRunStateCounts(): Record<StoreRunState, number> {
  return Object.fromEntries(STORE_RUN_STATES.map((state) => [state, 0])) as Record<
    StoreRunState,
    number
  >
}

/**
 * Classify one store's monitoring input. `published` is the store's staged
 * (publishable) item count for this run — fresh or replayed outbox items; a
 * store whose pending lines published while it discovered nothing new still
 * contributed, which is the "published" half of the healthy rule.
 */
export function classifyRunState(entry: MonitoringStoreInput, published: number): StoreRunState {
  // Expected skips first: both carry an error-shaped surface (needs-proxy
  // writes `error`; a blocked day does not) but neither is a failure.
  if (entry.needsProxy === true) return 'needs_proxy'
  if (entry.blockedDay === true) return 'blocked_day'
  // Any real store failure: visible as failed, never as green — the task's
  // own rule, and the reason this check precedes the healthy check (a store
  // that extracted before dying is not a healthy store this run).
  if (entry.error !== undefined) return 'discovery_failed'
  // Healthy: contributed data — extracted anything (accepted OR rejected:
  // 21 rejected tiles were still 21 extracted tiles), or had items staged for
  // publish (a quiet discovery night whose pending outbox published).
  if (entry.itemsExtracted > 0 || entry.itemsRejected > 0 || published > 0) return 'healthy'
  // Green, ran, and produced nothing: discovery succeeded with no pages (or
  // none the novelty gate had not already seen). The quiet day.
  return 'no_new_pages'
}

export interface StoreMonitoring {
  pages: { found: number; ocr: number; failed: number }
  items: { extracted: number; accepted: number; rejected: number; rejectRate: number }
  rejects: RejectHistogram
  quality: StoreQuality
  /** Items this run staged for publish from this store (fresh + replayed). */
  publishable: number
  audit: AuditHealth
  /**
   * QA-08: what this store's run was (see StoreRunState). Always present, so
   * a monitor can distinguish dormant / quiet / failed without inference.
   */
  runState: StoreRunState
  /** The store's failure, when it had one (mirrors status.stores[slug].error). */
  error?: string
  /**
   * Issue #54: `fetch timed out` / `deadline` when a budget (not a scrape
   * error) decided this store's outcome. `fetch timed out` is the per-store
   * FETCH budget (issue #64: OCR is not inside it, so a busy store finishes);
   * `deadline` is the run's global cut-off. Mirrors the top-level store entry;
   * status.json only (the run-report contract has no field for it).
   */
  failureClass?: string
}

export interface RunMonitoring {
  ai: AiConfig
  failure: { code: string | null; message: string } | null
  audit: AuditHealth
  publish: {
    /** Items the ingest receipt accepted; null on a dry run / no receipt. */
    accepted: number | null
    /** Items the run staged for publish (fresh + replayed). */
    staged: number
    /**
     * Items published per successful run — the health scalar that replaces
     * provisional counts once fail-closed embedding lands: null when the run
     * was not green (a failed night is not a successful run, and a fabricated
     * 0 would read as a quiet-zero night in the trend).
     */
    perSuccess: number | null
  }
  stores: Record<string, StoreMonitoring>
  /**
   * QA-08: the run-level per-state summary — how many stores ended each run
   * state, every key present (a zeroed key means "did not happen", not
   * "not tracked"). A `discovery_failed` count above zero is the red flag
   * that a quiet-zero rendering must never hide.
   */
  runStates: Record<StoreRunState, number>
  /**
   * F7 (2026-11-18 OCR QA, #160): the run's provisional population — items
   * that resolved onto a canonical-index product the backend still holds
   * provisionally. Counting alone (the per-store provisionalMatches of
   * issue #463) proved invisible: correct items stuck `provisional`
   * surfaced NOWHERE. This block makes the population monitorable — the
   * count for the trend, plus a bounded per-item sample (status-only rows,
   * never the publish payload) so a stalled population is answerable from
   * one status.json: WHICH items, on WHICH store, resolving to WHAT.
   * Absent on a run with no provisional sightings.
   */
  provisional?: {
    /** Provisional sightings this run (the per-store counts summed). */
    count: number
    /** Bounded sample (≤5) of the sightings, in queue order. */
    sample: ProvisionalSampleRow[]
  }
}

/** One bounded F7 sample row: the item, its store, the provisional target. */
export interface ProvisionalSampleRow {
  /** Store the sighting came from. */
  store: string
  /** Raw item name as extracted. */
  name: string
  brand: string | null
  unit: string | null
  /** The provisional canonical product the item resolved to. */
  productKey: string
  /** The target product's canonical name (the catalog entry's own). */
  canonicalName: string
}

/** The status-only counters a store entry carries into the monitoring block. */
export interface MonitoringStoreInput {
  pagesFound: number
  newImages: number
  /** Fresh pages whose OCR call raised (the store then failed). */
  pagesFailed?: number
  /** Fresh pages that actually reached an OCR call (absent on a legacy run). */
  pagesOcr?: number
  itemsExtracted: number
  itemsRejected: number
  /** The full reason histogram accumulated during validation. */
  rejects?: RejectHistogram
  /** Shadow-audit health accumulated during the store run. */
  auditHealth?: AuditHealth
  error?: string
  /** Issue #54: the deadline failure class, when one applies. */
  failureClass?: string
  /**
   * QA-08: the hybrid store's silent skip marker (one-fetch/day policy skip
   * or blocked-day fetch failure) — see PipelineStatus's `blockedDay`.
   */
  blockedDay?: boolean
  /**
   * QA-08: the by-design Tier-3 skip (proxy env var unset). Mirrors the
   * top-level store entry; the classifier needs it to keep the skip out of
   * `discovery_failed`.
   */
  needsProxy?: boolean
}

export interface MonitoringInput {
  ai: AiConfig
  /** The run's exit code: 0 is the only "successful run" for perSuccess. */
  exitCode: 0 | 1 | 2
  stores: Record<string, MonitoringStoreInput>
  /** The run's publishable batches — the source of the per-store quality. */
  batches: readonly Pick<ImageProducts, 'storeSlug' | 'products'>[]
  publish?: { accepted?: number }
  failure?: { code?: string; message: string }
  /**
   * QA-08: slugs configured out of the run by design (`dormantStoreSlugs()`,
   * the issue #25 Lotte source switch). Each becomes an explicit zeroed
   * `dormant` row — absent from the run itself (no fetch attempts, no status
   * store entry), present in the monitoring block so the monitor can tell a
   * configured-out store from one that quietly did nothing. Skipped for a
   * slug that ran (site mode runs the mart while grosir is dormant, and vice
   * versa).
   */
  dormantSlugs?: readonly string[]
  /** F7: the run's provisional population (count + bounded sample). */
  provisional?: { count: number; sample: ProvisionalSampleRow[] }
}

const ZERO_AUDIT: AuditHealth = { sampled: 0, failed: 0, diffs: 0 }

function rejectRate(rejected: number, extracted: number): number {
  if (extracted === 0) return 0
  // 4 dp: enough to compare nights, short enough to diff in a JSON file.
  return Math.round((rejected / extracted) * 10_000) / 10_000
}

/**
 * Build the run's monitoring block. Pure from the status entries, the staged
 * batches and the publish outcome — every store in scope appears, with zeroed
 * counters when it did nothing, so a missing store is a bug and not an
 * ambiguous "no data" (the #42 review could not tell the two apart). QA-08
 * extends the same rule to stores configured out by design: each dormant slug
 * becomes an explicit zeroed `dormant` row instead of an ambiguous absence.
 */
export function buildMonitoring(input: MonitoringInput): RunMonitoring {
  const productsByStore = new Map<string, ValidatedProduct[]>()
  for (const batch of input.batches) {
    const products = productsByStore.get(batch.storeSlug)
    if (products) products.push(...batch.products)
    else productsByStore.set(batch.storeSlug, [...batch.products])
  }
  const stores: Record<string, StoreMonitoring> = {}
  const auditTotals: AuditHealth = { ...ZERO_AUDIT }
  for (const [slug, entry] of Object.entries(input.stores)) {
    const products = productsByStore.get(slug) ?? []
    const audit = entry.auditHealth ?? ZERO_AUDIT
    auditTotals.sampled += audit.sampled
    auditTotals.failed += audit.failed
    auditTotals.diffs += audit.diffs
    const extracted = entry.itemsExtracted + entry.itemsRejected
    stores[slug] = {
      pages: {
        found: entry.pagesFound,
        // Fresh pages that actually reached an OCR call (the counted
        // attempts) — catalog stores have no pages to OCR, so this is 0 for
        // them by construction. Falls back to the discovered count only for a
        // status entry that predates the counter.
        ocr: entry.pagesOcr ?? entry.newImages,
        failed: entry.pagesFailed ?? 0,
      },
      items: {
        extracted,
        accepted: entry.itemsExtracted,
        rejected: entry.itemsRejected,
        rejectRate: rejectRate(entry.itemsRejected, extracted),
      },
      // A store that rejected nothing still carries the full zeroed histogram:
      // presence is the "audit could see this store" signal, not the numbers.
      rejects: entry.rejects ?? emptyRejectHistogram(),
      quality: storeQuality(products),
      publishable: products.length,
      audit,
      // QA-08: what the store's run WAS — quiet day, dormant, blocked, failed
      // or contributing (see StoreRunState).
      runState: classifyRunState(entry, products.length),
      ...(entry.error === undefined ? {} : { error: entry.error }),
      ...(entry.failureClass === undefined ? {} : { failureClass: entry.failureClass }),
    }
  }
  // QA-08: the dormant rows. Zeroed counters plus the `dormant` state — the
  // store genuinely did nothing this run BY CONFIGURATION, and the monitor
  // must see that as its own outcome, not infer it from an absence.
  for (const slug of input.dormantSlugs ?? []) {
    if (stores[slug] !== undefined) continue
    stores[slug] = {
      pages: { found: 0, ocr: 0, failed: 0 },
      items: { extracted: 0, accepted: 0, rejected: 0, rejectRate: 0 },
      rejects: emptyRejectHistogram(),
      quality: storeQuality([]),
      publishable: 0,
      audit: { ...ZERO_AUDIT },
      runState: 'dormant',
    }
  }
  const accepted = input.publish?.accepted ?? null
  return {
    ai: input.ai,
    failure: input.failure
      ? { code: input.failure.code ?? null, message: input.failure.message }
      : null,
    audit: auditTotals,
    publish: {
      accepted,
      // ONE definition of "staged": the per-store publishable counts summed,
      // not a second accumulator walking the same batches — two counters over
      // one fact can disagree, and a batch for a store outside `stores` would
      // then be counted in the total but invisible in every row.
      staged: Object.values(stores).reduce((total, store) => total + store.publishable, 0),
      perSuccess: input.exitCode === 0 && accepted !== null ? accepted : null,
    },
    stores,
    // QA-08: the run-level per-state summary, computed from the FINAL rows so
    // the counts and the rows cannot disagree.
    runStates: Object.values(stores).reduce((counts, store) => {
      counts[store.runState] += 1
      return counts
    }, emptyRunStateCounts()),
    // F7: pass through the caller's provisional block — absent when the run
    // had no provisional sightings, never fabricated as an empty zero.
    ...(input.provisional ? { provisional: input.provisional } : {}),
  }
}
