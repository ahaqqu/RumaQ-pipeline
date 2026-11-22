// The categorizer (issue #373): decision-model primary over a name-hash
// cache — each unique product name classifies ONCE per taxonomy version — with
// the sealed rules head as the offline fallback (decision model
// unavailable/failed) and the low-confidence / rules↔model-disagreement guard.
// Failures NEVER block publishing: a decision-model failure degrades to rules
// (or a null category), a cache write failure degrades to an in-run memo, and
// every flag routes to the existing match-review queue (reason 'taxonomy')
// instead of silently publishing a doubtful answer.

import { Effect } from 'effect'

import type { RunTaxonomy } from '@rumaq/contract'

import { nameHash, saveCategoryCache, type CategoryCache } from './cache.js'
import type { DecisionClient } from './decision.js'
import type { OpenRouterUsage } from '../util/openrouter.js'
import { RESEARCH_FLAG_FLOOR, resolveResearchMaxCalls, type ResearchClient } from './research.js'
import { classifyByRules } from './rules.js'
import { BUCKETS, TAXO_VERSION } from './taxonomy.js'
import { parsePromo } from '../match/promo.js'
import { capPairUrl } from '../publish/payload.js'
import { deriveLiveProductKey } from '../naming/live-key.js'
import type { ValidatedProduct } from '../ocr/parse.js'

/** Checklist item 2/6: below this decision-model confidence the answer goes to review. */
export const TAXONOMY_LOW_CONFIDENCE = 0.5

/**
 * After this many consecutive decision-model failures, stop calling it for
 * the rest of the run and answer from the sealed rules head (the #418 verifier-breaker
 * pattern). Every failed attempt can burn its full 10 s timeout plus the
 * sealed 1 s retry backoff — serialized once per distinct name, an endpoint
 * that hangs would otherwise stall the taxonomy stage for hours on a
 * cache-miss night. The breaker bounds that wait exactly like a missing key
 * does; it never skips the pass.
 *
 * Under concurrency the counter is SHARED by every worker and updated in
 * completion order, so it counts the run's consecutive failures — not one
 * worker's streak (a per-worker counter would need `threshold × concurrency`
 * failures before a fully dead endpoint stopped anything). In-flight calls
 * finish after it trips, so the bound is `threshold + concurrency - 1` calls.
 */
export const TAXONOMY_BREAKER_THRESHOLD = 5

/** Decision calls in flight at once when nothing overrides it. */
export const CLASSIFY_CONCURRENCY_DEFAULT = 4

/**
 * After this many consecutive research failures (pipeline #177), stop calling
 * the research pass for the rest of the run and leave the remaining flagged
 * names exactly as the first pass answered them — the #418 breaker pattern at
 * a lower threshold, because a research call is ~3x the wait (web search at a
 * 30 s timeout) and the pass has no rules-style fallback to degrade into: its
 * absence IS the first pass's answer. The research pass runs sequentially
 * (see the pass below), so the count is exact, not completion-ordered.
 */
export const RESEARCH_BREAKER_THRESHOLD = 3

/** The hard ceiling: more sockets than this buys nothing on one small endpoint. */
export const CLASSIFY_CONCURRENCY_MAX = 8

/**
 * The effective name-pass concurrency: `deps.concurrency` (tests) >
 * `CLASSIFY_CONCURRENCY` env > the default, clamped to 1..8. A blank, absent or
 * non-numeric value means "default" — never "zero" and never "unbounded"; a box
 * that exports a typo must not serialize the pass or open a socket per name.
 */
export function resolveClassifyConcurrency(override?: number): number {
  const raw = override ?? Number.parseInt(process.env.CLASSIFY_CONCURRENCY ?? '', 10)
  const value = Number.isFinite(raw) ? Math.trunc(raw) : CLASSIFY_CONCURRENCY_DEFAULT
  return Math.min(CLASSIFY_CONCURRENCY_MAX, Math.max(1, value))
}

/** Where one name's answer came from this run. */
export interface NameClassification {
  category: string | null
  /** Decision-model confidence; null for rules-head answers (they carry none). */
  confidence: number | null
  /** `research` is the search-grounded second pass (pipeline #177). */
  source: 'model' | 'rules' | 'research' | 'cache'
  flagged: 'low_confidence' | 'disagreement' | null
}

export interface TaxonomyStats {
  classified: number
  cacheHits: number
  fallbackRules: number
  lowConfidence: number
  disagreements: number
}

/** One flagged answer for the review queue, with the observation it rode in on. */
export interface TaxonomyFlag {
  name: string
  confidence: number
  kind: 'low_confidence' | 'disagreement'
  rulesCategory: string | null
  record: {
    itemProductKey: string
    itemName: string
    itemBrand: string | null
    itemUnit: string | null
    itemPrice: number
    itemEffectiveUnitPrice: number
    itemStore: string
    itemBrochureUrl: string | null
    itemSourceUrl: string | null
    entryProductKey: string
    entryName: string
    entryBrand: string | null
    entryUnit: string | null
    entryPrice: number
    entryEffectiveUnitPrice: number
    entryStore: string
    // Issue #142's RC3 rider (RumaQ #697): a taxonomy flag is a SELF-pair —
    // the entry price IS this item's sighting — so the flag-time entry
    // evidence is the item's own observation (its crop/page URL, the
    // campaign/listing page, the run's observation date). Same fields, same
    // clamp (capPairUrl, 500) and additive-nullish semantics as the
    // matcher's pairs; a pair without the fields parses as null on the
    // Worker, which then falls back to the read-time live lookup (#380).
    entryBrochureUrl: string | null
    entrySourceUrl: string | null
    entryObservedAt: string | null
    matchMethod: 'ai'
    confidence: number
    reason: 'taxonomy'
    /** Which way the flag tripped — the pair-level twin of the flag's `kind`. */
    kind: 'low_confidence' | 'disagreement'
    /** The rules classifier's answer at flag time (null when it had none). */
    rulesCategory: string | null
    /**
     * The product is provisional in the canonical index (v2 §6.2). Set by
     * the pipeline once the index is loaded; status.json's queue keeps it,
     * the strict run-report pair schema does not carry it yet.
     */
    provisional?: boolean
  }
}

export interface ClassifyDeps {
  /**
   * The decision client. Always present: "the decision model unavailable" is a
   * failed call (a missing key fails as a DecisionError too), handled by the
   * rules fallback — not an absent dependency.
   */
  decision: DecisionClient
  cache: CategoryCache
  cacheFile: string | null
  log?: (message: string) => void
  /**
   * Issue #537: every BILLABLE decision reply's usage — the classifier's spend,
   * the stage that used to be metered nowhere. Reported for a successful
   * answer AND for a billable reply the run could not use (an unparseable
   * body, an out-of-domain choice): the money was spent either way, and the
   * run's accumulator is the one place that cannot be lost on a later failure.
   * A cache hit makes no call and reports nothing.
   */
  onUsage?: (usage: OpenRouterUsage) => void
  /**
   * Pipeline #177: the search-grounded second pass for the names the first
   * pass flagged or could not answer. Optional on purpose — the offline
   * backfill replays classifications without it (a research call needs the
   * web and has no report surface there), while the nightly always passes a
   * client. Absent means the pass never runs and every outcome is today's
   * byte-for-byte.
   */
  research?: ResearchClient
  /**
   * Pipeline #177: every BILLABLE research reply's usage, the same contract
   * `onUsage` holds for the decision wire — a usable answer, a reply whose
   * body could not be used, both were paid for and both count.
   */
  onResearchUsage?: (usage: OpenRouterUsage) => void
  /** In-flight decision calls; defaults to CLASSIFY_CONCURRENCY (1..8). */
  concurrency?: number
}

export interface ClassificationOutcome {
  byName: Map<string, NameClassification>
  stats: TaxonomyStats
  flags: TaxonomyFlag[]
  cache: CategoryCache
  /** True when the cache could not be persisted (observability only). */
  cacheSaveFailed: boolean
}

/**
 * The per-item record the classifier needs to answer and, when flagged,
 * freeze into a review pair — exactly what the matcher's input carries plus
 * the catalog identity the payload will publish (outcome.productKey).
 */
export interface ClassifyItem {
  product: ValidatedProduct
  storeSlug: string
  itemBrochureUrl: string | null
  itemSourceUrl: string | null
  /**
   * RC3: the sighting's observation date (the run's `scrapedAt` day,
   * YYYY-MM-DD) — what the flag's entryObservedAt freezes for the self-pair.
   * Optional so existing callers stay valid; the record normalizes absence
   * to null (the additive-nullish contract field).
   */
  observedAt?: string
  /** The canonical catalog key the payload item will publish. */
  productKey: string
}

function entryProductKey(item: ClassifyItem): string {
  // The naming key switch: the fallback derivation matches the matcher's solo
  // founding (naming/live-key.ts) — never the pre-switch raw-string slug.
  return (
    item.productKey ||
    deriveLiveProductKey({
      rawName: item.product.name,
      rawBrand: item.product.brand,
      rawUnit: item.product.unit,
    })
  )
}

/**
 * Classify every distinct product name across the run's items. Names are
 * answered once (cache → decision → rules); per-store stats and flags are
 * computed per observation so the run report's per-store taxonomy object
 * describes that store's items honestly.
 */
export function classifyItems(
  items: ClassifyItem[],
  deps: ClassifyDeps
): Effect.Effect<ClassificationOutcome, never> {
  return Effect.gen(function* () {
    const log = deps.log ?? (() => {})
    const cache = deps.cache
    const byName = new Map<string, NameClassification>()
    const flags: TaxonomyFlag[] = []
    const stats: TaxonomyStats = {
      classified: 0,
      cacheHits: 0,
      fallbackRules: 0,
      lowConfidence: 0,
      disagreements: 0,
    }

    // Name-level pass: one answer per distinct name, in first-seen order. That
    // array is the ONLY ordering the pass relies on — the answers are then
    // zipped back by position.
    const seen = new Map<string, ClassifyItem>()
    for (const item of items) {
      const name = item.product.name
      if (!seen.has(name)) seen.set(name, item)
    }
    const order = [...seen.keys()]

    // Run-level breaker: consecutive decision-model failures trip it, and the
    // rest of the run answers from rules instead of paying a timeout per name.
    // The counter is shared by every worker and updated in completion order, so
    // it counts the RUN's consecutive failures, not one worker's streak.
    let decisionFailures = 0
    let decisionBreakerTripped = false

    /**
     * Answer ONE distinct name: a model-sourced cache hit, or the rules head
     * plus at most one decision call. `Effect.forEach` below runs a bounded
     * number of these in flight; every write is keyed by the name (the cache
     * by its hash), so overlap changes only how long the pass takes.
     */
    const answerName = (name: string): Effect.Effect<NameClassification, never> =>
      Effect.gen(function* () {
        const key = nameHash(name)
        const cached = cache.entries[key]
        let classification: NameClassification = {
          category: null,
          confidence: null,
          source: 'rules',
          flagged: null,
        }

        // A rules-sourced cache entry is an upgrade candidate: when the decision
        // model is reachable the name re-classifies once properly (the canon's
        // "each unique product name classified once"). A model-sourced entry is
        // final — and so is a research-sourced one (pipeline #177): the second
        // pass is that name's last word for the taxonomy version, and it
        // re-flags under the SAME policy, with the research pass's own floor
        // (0.95) in place of the decision wire's — a sub-floor research answer
        // keeps riding the queue every run, exactly like a sub-floor model one.
        if (cached && (cached.source === 'model' || cached.source === 'research')) {
          // The cache stores the answer, not the review flag: recompute it so a
          // doubtful category keeps riding the queue on every run, not just the
          // run that first asked the decision model. Same precedence as the
          // path below — a rules disagreement outranks low confidence.
          const rulesCategory = classifyByRules(name)
          const floor = cached.source === 'research' ? RESEARCH_FLAG_FLOOR : TAXONOMY_LOW_CONFIDENCE
          let flagged: NameClassification['flagged'] = null
          if (rulesCategory !== null && rulesCategory !== cached.category) {
            flagged = 'disagreement'
          } else if (cached.confidence !== null && cached.confidence < floor) {
            flagged = 'low_confidence'
          }
          return {
            category: cached.category,
            confidence: cached.confidence,
            source: 'cache',
            flagged,
          }
        }

        const rulesCategory = classifyByRules(name)
        if (!decisionBreakerTripped) {
          const answered = yield* deps.decision.classify(name).pipe(
            Effect.map((answer) => ({ ok: true as const, answer })),
            Effect.catch((error) => Effect.succeed({ ok: false as const, usage: error.usage }))
          )
          // Issue #537: billable replies are counted before the answer is
          // judged — an out-of-domain choice or a rules fallback still cost a
          // call, and a failure the provider charged for carries its usage on
          // the error channel for exactly this line.
          const answeredUsage = answered.ok ? answered.answer.usage : answered.usage
          if (answeredUsage) deps.onUsage?.(answeredUsage)
          if (!answered.ok) {
            decisionFailures++
            // Trip once, on the crossing: other workers' in-flight calls may
            // still fail after this and must not repeat the log line.
            if (!decisionBreakerTripped && decisionFailures >= TAXONOMY_BREAKER_THRESHOLD) {
              decisionBreakerTripped = true
              log(
                `[taxonomy] decision calls failed ${decisionFailures} times in a row — the rules head answers the rest of this run`
              )
            }
          } else {
            // Any answer proves the endpoint is reachable: reset the counter.
            decisionFailures = 0
          }
          // Domain guard (issue #373): a choice outside the sealed 49
          // buckets is not an answer — it must never ride the payload, the
          // cache, or the explorer's filter domain (the Worker contract
          // accepts any producer string, so the producer is the gate).
          // Treat it like a failed call: the rules head decides below (a
          // guessed bucket is worse than none).
          const inDomain = answered.ok && BUCKETS.includes(answered.answer.choice)
          if (answered.ok && !inDomain) {
            log(
              `[taxonomy] decision model answered '${answered.answer.choice}' for "${name}" — ` +
                'not a sealed bucket; falling back to rules'
            )
          }
          if (answered.ok && inDomain) {
            const { choice, confidence } = answered.answer
            // The disagreement guard (sealed rules head vs the decision
            // model): a rules hit that disagrees routes to review, never
            // silently wins — the model's answer still publishes.
            let flagged: NameClassification['flagged'] = null
            if (rulesCategory !== null && rulesCategory !== choice) {
              flagged = 'disagreement'
            } else if (confidence < TAXONOMY_LOW_CONFIDENCE) {
              flagged = 'low_confidence'
            }
            classification = { category: choice, confidence, source: 'model', flagged }
            cache.entries[key] = {
              category: choice,
              taxoVersion: TAXO_VERSION,
              confidence,
              source: 'model',
            }
            return classification
          }
        }
        // Offline fallback (checklist item 7): the rules head answers; a
        // no-hit name stays null — a guessed bucket is worse than none.
        classification = {
          category: rulesCategory,
          confidence: null,
          source: 'rules',
          flagged: null,
        }
        if (rulesCategory !== null) {
          cache.entries[key] = {
            category: rulesCategory,
            taxoVersion: TAXO_VERSION,
            confidence: null,
            source: 'rules',
          }
        }
        return classification
      })

    // The bounded name pass: answers come back in FIRST-SEEN order whatever
    // the completion order was (issue #373's "each unique product name
    // classified once" is unchanged — one task per distinct name).
    const answers = yield* Effect.forEach(order, answerName, {
      concurrency: resolveClassifyConcurrency(deps.concurrency),
    })

    // Pipeline #177: the search-grounded second pass. The research set is the
    // names the first pass flagged (low confidence, a rules↔model
    // disagreement) or could not answer at all (category null happens only
    // when the rules head had no hit either) — exactly the queue-bound names
    // the issue exists to shrink. First `cap` distinct names in first-seen
    // order get a call; the over-cap names keep today's outcome. The pass is
    // SEQUENTIAL on purpose: the cap is "first N in first-seen order" and the
    // breaker counts CONSECUTIVE failures, so a concurrent pool would make
    // both completion-order-dependent — two runs of the same input could
    // write different report bytes, and determinism is the requirement the
    // run report's replay trust rests on. The wall time is bounded by the cap
    // (default 40) and this breaker, not by a pool.
    if (deps.research) {
      const cap = resolveResearchMaxCalls()
      const researchIndexes: number[] = []
      for (let index = 0; index < order.length && researchIndexes.length < cap; index++) {
        const classification = answers[index]!
        // A research-sourced cache entry is that name's FINAL answer: its flag
        // was already recomputed on the cache hit above, so researching it
        // again would spend one call per RUN on a name whose answer cannot
        // change — the "one research per unique name per taxonomy version"
        // bound the cache exists for (pipeline #177).
        if (
          (classification.flagged !== null || classification.category === null) &&
          cache.entries[nameHash(order[index]!)]?.source !== 'research'
        ) {
          researchIndexes.push(index)
        }
      }
      let researchFailures = 0
      let researchBreakerTripped = false
      for (const index of researchIndexes) {
        if (researchBreakerTripped) break
        const name = order[index]!
        const firstItem = seen.get(name)!
        const researched = yield* deps.research
          .research({ name, brand: firstItem.product.brand, store: firstItem.storeSlug })
          .pipe(
            Effect.map((answer) => ({ ok: true as const, answer })),
            Effect.catch((error) => Effect.succeed({ ok: false as const, usage: error.usage }))
          )
        // The #537 rule on the research wire: billable replies are counted
        // before the answer is judged — a reply the pass cannot use was still
        // paid for and lands in `ai.usage.research` either way.
        const researchUsage = researched.ok ? researched.answer.usage : researched.usage
        if (researchUsage) deps.onResearchUsage?.(researchUsage)
        if (!researched.ok) {
          researchFailures++
          // Trip once, on the crossing (the decision breaker's rule): the
          // remaining flagged names keep the first pass's answer unchanged.
          if (!researchBreakerTripped && researchFailures >= RESEARCH_BREAKER_THRESHOLD) {
            researchBreakerTripped = true
            log(
              `[taxonomy] research calls failed ${researchFailures} times in a row — ` +
                'the remaining flagged names keep their first-pass answer'
            )
          }
          continue
        }
        researchFailures = 0
        const { choice, confidence } = researched.answer
        // #177 owner policy: at or above the floor the researched answer
        // publishes UNFLAGGED (no pair); below it the researched
        // category/confidence publish with the flag riding — the kind that
        // tripped originally, or low_confidence for a name the first pass
        // could not answer at all. A failure above left `answers[index]`
        // untouched, so the degraded path is byte-for-byte today's.
        const previous = answers[index]!
        answers[index] = {
          category: choice,
          confidence,
          source: 'research',
          flagged:
            confidence >= RESEARCH_FLAG_FLOOR ? null : (previous.flagged ?? 'low_confidence'),
        }
        // The researched answer is final for the taxonomy version (a
        // research-sourced entry behaves like a model one: no upgrade, the
        // flag recomputed per run on cache hits).
        cache.entries[nameHash(name)] = {
          category: choice,
          taxoVersion: TAXO_VERSION,
          confidence,
          source: 'research',
        }
      }
    }

    // Second, single-threaded pass: key the answers, count the stats and build
    // the flags in first-seen order. Nothing here — and nothing in the cache
    // save below — depends on which call finished first, so two runs of the
    // same input write the same report and the same cache bytes.
    for (let index = 0; index < order.length; index++) {
      const name = order[index]!
      const classification = answers[index]!
      const firstItem = seen.get(name)!
      byName.set(name, classification)
      if (classification.category !== null) stats.classified++
      if (classification.source === 'cache') stats.cacheHits++
      if (classification.source === 'rules') stats.fallbackRules++
      if (classification.flagged === 'low_confidence') stats.lowConfidence++
      if (classification.flagged === 'disagreement') stats.disagreements++

      if (classification.flagged && classification.confidence !== null) {
        const item = firstItem
        const productKey = entryProductKey(item)
        // Promo-aware like the matcher's records (matcher.ts): the shared
        // review card renders this field next to match-pair records, so the
        // effective-unit-price semantics must agree (raw price only when no
        // promo parses).
        const effective = parsePromo(item.product.promo, item.product.price).effectiveUnitPrice
        // Issue #626 part 2: the flag context rides on the pair too (not just
        // this status.json wrapper) — the strict review-pair schema carries
        // both nullish now, so the stored review blob keeps which way the
        // flag tripped beside the live join's assigned category (the join
        // stays authoritative; the model's chosen category is NOT emitted).
        const rulesCategory = classifyByRules(name)
        flags.push({
          name,
          confidence: classification.confidence,
          kind: classification.flagged,
          rulesCategory,
          record: {
            itemProductKey: productKey,
            itemName: item.product.name,
            itemBrand: item.product.brand,
            itemUnit: item.product.unit,
            itemPrice: item.product.price,
            itemEffectiveUnitPrice: effective,
            itemStore: item.storeSlug,
            itemBrochureUrl: capPairUrl(item.itemBrochureUrl),
            itemSourceUrl: capPairUrl(item.itemSourceUrl),
            // Self-pair (reason 'taxonomy' marks it a classification flag,
            // not a match): the queue's (item, entry) natural key keeps
            // re-flags deduped, and the card shows the product itself.
            entryProductKey: productKey,
            entryName: item.product.name,
            entryBrand: item.product.brand,
            entryUnit: item.product.unit,
            entryPrice: item.product.price,
            entryEffectiveUnitPrice: effective,
            entryStore: item.storeSlug,
            // RC3: the entry evidence is this item's own sighting (the
            // entry price IS the item price on a self-pair), frozen at flag
            // time; the URL twins clamp at the contract's 500 like the
            // matcher's pairs.
            entryBrochureUrl: capPairUrl(item.itemBrochureUrl),
            entrySourceUrl: capPairUrl(item.itemSourceUrl),
            entryObservedAt: item.observedAt ?? null,
            matchMethod: 'ai',
            confidence: classification.confidence,
            reason: 'taxonomy',
            // Why the flag fired, on the pair itself: `kind` is the UI's
            // authority (a rules-agreed answer can still be low-confidence),
            // `rulesCategory` is the rules layer's answer at flag time (null
            // when the rules had none). Matcher pairs carry neither — the
            // contract fields are nullish, absence parses as null there.
            kind: classification.flagged,
            rulesCategory,
          },
        })
      }
    }

    let cacheSaveFailed = false
    if (deps.cacheFile) {
      const saved = yield* saveCategoryCache(cache, deps.cacheFile).pipe(
        Effect.map(() => ({ ok: true as const })),
        Effect.catch((error) => Effect.succeed({ ok: false as const, error }))
      )
      if (!saved.ok) {
        cacheSaveFailed = true
        log(`[taxonomy] cache save failed (in-run memo still holds): ${String(saved.error)}`)
      }
    }

    return { byName, stats, flags, cache, cacheSaveFailed }
  })
}

/**
 * Per-store taxonomy metrics for the run report: distinct names classified
 * per store (the cacheHits/fallback shares among them) plus that store's
 * flag counts. Absent (undefined) when the store had no classified items —
 * the report omits it, exactly like #367's audit object.
 */
export function storeTaxonomy(
  items: ClassifyItem[],
  byName: Map<string, NameClassification>
): RunTaxonomy | undefined {
  const names = new Set(items.map((item) => item.product.name))
  if (names.size === 0) return undefined
  let classified = 0
  let cacheHits = 0
  let fallbackRules = 0
  let lowConfidence = 0
  let disagreements = 0
  for (const name of names) {
    const c = byName.get(name)
    if (!c) continue
    if (c.category !== null) classified++
    if (c.source === 'cache') cacheHits++
    if (c.source === 'rules') fallbackRules++
    if (c.flagged === 'low_confidence') lowConfidence++
    if (c.flagged === 'disagreement') disagreements++
  }
  if (classified === 0 && cacheHits === 0 && fallbackRules === 0) return undefined
  return {
    taxoVersion: TAXO_VERSION,
    classified,
    cacheHits,
    fallbackRules,
    lowConfidence,
    disagreements,
  }
}
