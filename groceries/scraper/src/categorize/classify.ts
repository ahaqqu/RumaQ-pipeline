// The categorizer (issue #373): Jev primary over a name-hash cache — each
// unique product name classifies ONCE per taxonomy version — with the sealed
// rules head as the offline fallback (Jev unavailable/failed) and the
// low-confidence / rules↔Jev-disagreement guard. Failures NEVER block
// publishing: a Jev failure degrades to rules (or a null category), a cache
// write failure degrades to an in-run memo, and every flag routes to the
// existing match-review queue (reason 'taxonomy') instead of silently
// publishing a doubtful answer.

import { Effect } from 'effect'

import type { RunTaxonomy } from '@rumaq/contract'

import { nameHash, saveCategoryCache, type CategoryCache } from './cache.js'
import type { JevClient } from './jev.js'
import { classifyByRules } from './rules.js'
import { BUCKETS, TAXO_VERSION } from './taxonomy.js'
import { parsePromo } from '../match/promo.js'
import { makeProductKey } from '../publish/payload.js'
import type { ValidatedProduct } from '../ocr/parse.js'

/** Checklist item 2/6: below this Jev confidence the answer goes to review. */
export const TAXONOMY_LOW_CONFIDENCE = 0.5

/**
 * After this many consecutive Jev failures, stop calling Jev for the rest of
 * the run and answer from the sealed rules head (the #418 verifier-breaker
 * pattern). Every failed attempt can burn its full 10 s timeout plus the
 * sealed 1 s retry backoff — serialized once per distinct name, an endpoint
 * that hangs would otherwise stall the taxonomy stage for hours on a
 * cache-miss night. The breaker bounds that wait exactly like a missing key
 * does; it never skips the pass.
 */
export const TAXONOMY_BREAKER_THRESHOLD = 5

/** Where one name's answer came from this run. */
export interface NameClassification {
  category: string | null
  /** Jev confidence; null for rules-head answers (they carry none). */
  confidence: number | null
  source: 'jev' | 'rules' | 'cache'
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
    matchMethod: 'ai'
    confidence: number
    reason: 'taxonomy'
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
   * The Jev client. Always present: "Jev unavailable" is a failed call (a
   * missing key fails as a JevError too), handled by the rules fallback — not
   * an absent dependency.
   */
  jev: JevClient
  cache: CategoryCache
  cacheFile: string | null
  log?: (message: string) => void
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
  /** The canonical catalog key the payload item will publish. */
  productKey: string
}

function entryProductKey(item: ClassifyItem): string {
  return item.productKey || makeProductKey(item.product.name, item.product.brand, item.product.unit)
}

/**
 * Classify every distinct product name across the run's items. Names are
 * answered once (cache → Jev → rules); per-store stats and flags are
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

    // Name-level pass: one answer per distinct name, in first-seen order.
    const seen = new Map<string, ClassifyItem>()
    for (const item of items) {
      const name = item.product.name
      if (!seen.has(name)) seen.set(name, item)
    }

    // Run-level breaker: consecutive Jev failures trip it, and the rest of
    // the run answers from rules instead of paying a serial timeout per name.
    let jevFailures = 0
    let jevBreakerTripped = false

    for (const [name, firstItem] of seen) {
      const key = nameHash(name)
      const cached = cache.entries[key]
      let classification: NameClassification = {
        category: null,
        confidence: null,
        source: 'rules',
        flagged: null,
      }

      // A rules-sourced cache entry is an upgrade candidate: when Jev is
      // reachable the name re-classifies once properly (the canon's "each
      // unique product name classified once [by Jev]"). A jev-sourced entry
      // is final.
      if (cached && cached.source === 'jev') {
        // The cache stores the answer, not the review flag: recompute it so a
        // doubtful category keeps riding the queue on every run, not just the
        // run that first asked Jev. Same precedence as the Jev path above —
        // a rules disagreement outranks low confidence.
        const rulesCategory = classifyByRules(name)
        let flagged: NameClassification['flagged'] = null
        if (rulesCategory !== null && rulesCategory !== cached.category) {
          flagged = 'disagreement'
        } else if (cached.confidence !== null && cached.confidence < TAXONOMY_LOW_CONFIDENCE) {
          flagged = 'low_confidence'
        }
        classification = {
          category: cached.category,
          confidence: cached.confidence,
          source: 'cache',
          flagged,
        }
        stats.cacheHits++
      } else {
        const rulesCategory = classifyByRules(name)
        let jevFailed = true
        if (!jevBreakerTripped) {
          const answered = yield* deps.jev.classify(name).pipe(
            Effect.map((answer) => ({ ok: true as const, answer })),
            Effect.catch(() => Effect.succeed({ ok: false as const }))
          )
          if (!answered.ok) {
            jevFailures++
            if (jevFailures >= TAXONOMY_BREAKER_THRESHOLD) {
              jevBreakerTripped = true
              log(
                `[taxonomy] Jev failed ${jevFailures} times in a row — the rules head answers the rest of this run`
              )
            }
          } else {
            // Any answer proves the endpoint is reachable: reset the counter.
            jevFailures = 0
          }
          // Domain guard (issue #373): a choice outside the sealed 48
          // buckets is not an answer — it must never ride the payload, the
          // cache, or the explorer's filter domain (the Worker contract
          // accepts any producer string, so the producer is the gate).
          // Treat it like a failed call: the rules head decides below (a
          // guessed bucket is worse than none).
          const inDomain = answered.ok && BUCKETS.includes(answered.answer.choice)
          if (answered.ok && !inDomain) {
            log(
              `[taxonomy] Jev answered '${answered.answer.choice}' for "${name}" — ` +
                'not a sealed bucket; falling back to rules'
            )
          }
          if (answered.ok && inDomain) {
            jevFailed = false
            const { choice, confidence } = answered.answer
            // The disagreement guard (sealed rules head vs Jev): a rules
            // hit that disagrees routes to review, never silently wins —
            // the Jev answer still publishes.
            let flagged: NameClassification['flagged'] = null
            if (rulesCategory !== null && rulesCategory !== choice) {
              flagged = 'disagreement'
            } else if (confidence < TAXONOMY_LOW_CONFIDENCE) {
              flagged = 'low_confidence'
            }
            classification = { category: choice, confidence, source: 'jev', flagged }
            cache.entries[key] = {
              category: choice,
              taxoVersion: TAXO_VERSION,
              confidence,
              source: 'jev',
            }
          }
        }
        if (jevFailed) {
          // Offline fallback (checklist item 7): the rules head answers; a
          // no-hit name stays null — a guessed bucket is worse than none.
          stats.fallbackRules++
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
        }
      }

      byName.set(name, classification)
      if (classification.category !== null) stats.classified++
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
        flags.push({
          name,
          confidence: classification.confidence,
          kind: classification.flagged,
          rulesCategory: classifyByRules(name),
          record: {
            itemProductKey: productKey,
            itemName: item.product.name,
            itemBrand: item.product.brand,
            itemUnit: item.product.unit,
            itemPrice: item.product.price,
            itemEffectiveUnitPrice: effective,
            itemStore: item.storeSlug,
            itemBrochureUrl: item.itemBrochureUrl,
            itemSourceUrl: item.itemSourceUrl,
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
            matchMethod: 'ai',
            confidence: classification.confidence,
            reason: 'taxonomy',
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
