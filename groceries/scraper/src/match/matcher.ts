// Canonical-catalog matcher — the ★ key change vs haqita
// (docs/plan/haqita-integration.md §6): every incoming item is matched
// against the GROWING canonical catalog instead of a fixed lotte×superindo
// pairwise pass, so the pipeline scales to N stores. Gates 0–5 and the AI
// verifier (gate 6) are the ported haqita logic; the orchestration around
// them is new:
//
//   1. scan each item's gates over all catalog entries; exact/embedding
//      matches attach immediately (and new items found entries immediately,
//      so later items in the SAME run cross-store match against them);
//   2. ambiguous bests are held back and verified as a batch;
//   3. verifier YES/unparseable attaches (haqita kept unverifiable pairs
//      matched too), NO founds a new entry.
//
// Failure posture: embeddings are a HARD dependency of matching. An
// embedding failure or exhausted quota aborts the run here — before the gate
// sweep, before any catalog/cache write, and therefore before publish. There
// is no exact-only fallback (owner directive 2026-11-07: a failed night is
// retried by the next run, while wrong published rows are hard to repair).
// Verifier trouble is different: it degrades ambiguous pairs to
// flagged-for-review, never to a guessed match, so it does not fail the run.

import { Effect } from 'effect'

import { capPairUrl } from '../publish/payload.js'
import { deriveLiveProductKey } from '../naming/live-key.js'
import type { ValidatedProduct } from '../ocr/parse.js'
import { type ChatClient, type OpenRouterUsage } from '../util/openrouter.js'
import type { QuotaExhausted } from '../util/retry.js'
import {
  emptyVerifierMetrics,
  verifyPairs,
  type VerifyOutcome,
  type VerifyPair,
} from '../ocr/verify.js'
import { cacheGet, type EmbeddingCache, type EmbeddingCacheTooLarge } from './embedding-cache.js'
import {
  cosineSimilarity,
  embedNames,
  type EmbeddingClient,
  type EmbeddingError,
} from './embedding.js'
import { keyedAsSized, matchIndexProduct, type IndexLookup } from './index-match.js'
import {
  buildBrandVocabulary,
  gate0UnitType,
  gate1Brand,
  gate2TokenJaccard,
  gate3ExactMatch,
  gate4Embedding,
  gate5PricePlausibility,
  identityGateVerdict,
  type BrandVocabulary,
  type GateResult,
  type IdentityGateRule,
  type MatchGateConfig,
} from './gates.js'
import { parsePromo } from './promo.js'
import { sizeEvidenceCompatible } from './normalize.js'

const MAX_NAME_VARIANTS = 10

/** One canonical product. Keys are haqita-convention product keys. */
export interface CatalogEntry {
  productKey: string
  name: string
  brand: string | null
  unit: string | null
  firstSeenAt: string
  lastSeenAt: string
  appearanceCount: number
  storesFound: string[]
  nameVariants: string[]
  /** Slug of the store that last sighted the entry — gate 5's price anchor. */
  lastStoreSlug: string
  lastPrice: number
  lastEffectiveUnitPrice: number
  /**
   * Issue #142's RC3 rider (RumaQ #697): the flag-time ENTRY evidence — the
   * sighting the frozen `lastPrice`/`lastStoreSlug` came from, frozen beside
   * them so a review pair can carry the observation the entry price was read
   * from (the R2 page-image / crop URL, the retailer campaign/listing page,
   * the observation date = the attach's run date, `scrapedAt`'s day). Every
   * `attach()` rewrites all of them together, so the blob's price, store and
   * evidence always describe ONE sighting — the exact invariant RumaQ's
   * frozen-first read needs; the read-time live lookup (#380, ordered like
   * the prices read path's LATEST_OBSERVATION_SUBQUERY: observed_date DESC,
   * scraped_at DESC, id DESC) stays the fallback for fields a pre-rider pair
   * does not carry. Ordering parity: the catalog's last attach IS the latest
   * sighting for that (entry, store) — later runs attach over earlier ones
   * (observed_date DESC across runs), and within a run the sweep order
   * matches the payload's observation insert order (id DESC). One known
   * corner: a replayed outbox batch carrying an OLD observed_date attaches
   * after today's fresh sighting and would donate older evidence — RumaQ's
   * live lookup still resolves that row by its own ordering. Optional in the
   * type because pre-rider catalogs on disk lack the fields; foundEntry and
   * attach always set them, and the record builders normalize absence to
   * null.
   */
  lastSightingBrochureUrl?: string | null
  lastSightingSourceUrl?: string | null
  lastSightingObservedAt?: string | null
  /**
   * F9 (OCR QA 2026-11-18): the LAST SIGHTING PER STORE — one entry per slug
   * in `storesFound`, each carrying that store's own price and evidence. The
   * scalar `lastPrice` above stays the latest sighting OVERALL (the matcher's
   * gate-5 anchor and the verifier prompt read it, and cross-store is their
   * existing semantics); its overwrite is what blurred a yogya leaflet's
   * 18.600 into another store's later 18.900 and misled catalog-vs-image QA.
   * The map never blurs: `attach()` writes only the sighting's own store, so
   * every store's last price survives beside the others. The review record's
   * entry side reads the SAME-STORE sighting when present (`entryEvidenceFor`)
   * — a review pair compares the item against its own store's price, not
   * whichever store attached last. Optional because pre-F9 catalogs on disk
   * lack the field; foundEntry and attach always maintain it from then on,
   * and the readers fall back to the latest-overall fields for entries the
   * map does not cover yet.
   */
  lastPriceByStore?: Record<string, StoreSighting>
}

/** One store's last sighting of a catalog entry (the per-store price record). */
export interface StoreSighting {
  /** The shelf price the store printed for this entry. */
  price: number
  /** The effective (promo-resolved) unit price at that sighting. */
  effectiveUnitPrice: number
  /** ISO time of the attach that recorded the sighting (the run clock). */
  seenAt: string
  /** The sighting's evidence, the RC3 triple scoped to THIS store. */
  brochureUrl: string | null
  sourceUrl: string | null
  observedAt: string | null
}

export interface Catalog {
  entries: Record<string, CatalogEntry>
}

export function emptyCatalog(): Catalog {
  return { entries: {} }
}

export interface MatchInputItem {
  storeSlug: string
  product: ValidatedProduct
  /**
   * Issue #380: the batch's LEFT-side evidence, frozen into review pairs —
   * the page image URL (the R2 object URL the observation's brochure_url
   * stores; null/absent when the batch has no page image) and the retailer
   * campaign/listing page. Optional so existing callers (and tests) stay
   * valid; reviewRecord normalizes absent to null.
   */
  itemBrochureUrl?: string | null
  itemSourceUrl?: string | null
}

export type MatchMethod = 'exact' | 'embedding' | 'ai' | 'solo'

/** How one input item resolved against the catalog. */
export interface MatchOutcome {
  /** Catalog key when matched; the item's own key when it founded an entry. */
  productKey: string
  matchMethod: MatchMethod
  matchConfidence: number
  /** True when this sighting founded a new catalog entry. */
  isNew: boolean
  /**
   * Set when the canonical index resolved the item before the local matcher:
   * the normalized name + size key ('canonical-name') or an approved alias
   * ('alias' — aliases are consulted on every run).
   */
  indexMatch?: 'canonical-name' | 'alias'
  /**
   * The resolved product is provisional in the canonical index (§6.2):
   * matchable, but the result must stay visibly uncanonical in the match
   * output, the review queue and the run report.
   */
  provisional?: boolean
}

export interface MatchStats {
  /** Exact tier — INCLUDES index hits (their matchMethod is 'exact'). The
   * run report carries only this split, so indexMatches is a status.json
   * figure until a RumaQ-first contract change adds it to runReportSchema. */
  exact: number
  embedding: number
  ai: number
  /**
   * Every self-key resolution: a no-candidate founding, a verifier-NO split,
   * AND an identity-gate/determinism refusal (review B4 — the count's
   * meaning widened with QA-06/QA-10). The refusal slice is reconstructible
   * from the status-only `identityGated` + `determinismFlips` counters, so
   * the report-level arithmetic stays checkable.
   */
  solo: number
  reviewItems: number
  /**
   * Items resolved by the canonical index (§6.4 name+size key, or the unique
   * size-stripped fallback). This is status.json's index-coverage figure.
   */
  indexMatches: number
  /** Of indexMatches, the subset resolved through an approved alias. */
  aliasMatches: number
  /** Items whose resolved product is provisional in the canonical index. */
  provisionalMatches: number
  /**
   * QA-06 (2026-11-18 OCR QA, #160): pairs the identity-gate battery refused
   * before attach — the item resolved onto its own key and the pair went to
   * review (reason 'identity_gate'). status.json-only: the strict run-report
   * match block has no field for it, so reportRun never copies it.
   */
  identityGated: number
  /**
   * QA-10 (same QA): same-raw-name resolutions that differ from the raw
   * name's recent prior owner in the catalog (the flip check). Each flip
   * emits a review record (reason 'determinism'); a sweep-path flip also
   * re-resolves onto the historical entry, an index-path flip keeps the
   * index resolution and flags only. status.json-only, like identityGated.
   */
  determinismFlips: number
  verifierPairs: number
  /** Issue #418: generateContent calls the verifier actually made. */
  verifierCalls: number
  /**
   * Issue #418: wall-clock the verifier sweep actually spent (its own
   * elapsedMs, not the stage's span). status.json only — the run report has
   * no field for it; since issue #159 the pipeline accumulates it across
   * phases and threads each phase's allowance as what is LEFT.
   */
  verifierMs?: number
  /** Issue #418: 503 UNAVAILABLE responses seen across all verifier attempts. */
  verifierSaturationErrors: number
  // There is deliberately no embedding-degradation flag: matching has no
  // exact-only fallback. An unavailable embedding model aborts the run
  // before publish (see runMatch's failure posture); the legacy run-report
  // field stays a contract-required literal `false`.
  verifierQuotaExhausted: boolean
  /** Issue #418: the per-run call or wall-clock budget stopped the sweep. */
  verifierBudgetExhausted: boolean
  /** Issue #418: N consecutive failed pairs skipped the remaining sweep. */
  verifierBreakerTripped: boolean
}

/**
 * One flagged candidate pair for the admin review queue (issue #294): A = the
 * incoming item being matched, B = the catalog entry's last sighting. Values
 * are frozen at flag time — entries mutate mid-sweep (attach() rewrites the
 * last* fields per sighting), so the record is what the gate actually judged,
 * not a stable fact. The report envelope owns runStartedAt; pairs carry none.
 */
export interface ReviewItemRecord {
  itemProductKey: string
  itemName: string
  itemBrand: string | null
  itemUnit: string | null
  itemPrice: number
  itemEffectiveUnitPrice: number
  itemStore: string
  // Issue #380: the LEFT side's evidence a verdict needs — the page image
  // (the R2 object URL per OCR'd image; null for catalog items, which have
  // none) and the retailer campaign/listing page. Frozen with the rest of
  // the record at flag time; pairs frozen before #380 carry null (the
  // contract fields are additive-nullish, no backfill).
  itemBrochureUrl: string | null
  itemSourceUrl: string | null
  entryProductKey: string
  entryName: string
  entryBrand: string | null
  entryUnit: string | null
  entryPrice: number
  entryEffectiveUnitPrice: number
  entryStore: string
  // Issue #142's RC3 rider (RumaQ #697): the RIGHT side's evidence frozen at
  // flag time — the sighting the frozen entryPrice/entryStore came from (the
  // catalog entry's last attach carries exactly that sighting's evidence;
  // held pairs freeze the snapshot at HOLD time, issue #294). Reads prefer
  // these per field and fall back to the read-time live lookup (#380) for
  // what a pair does not carry. The URL fields are clamped to the contract's
  // 500 at emission (capPairUrl) — a longer value would 400 the WHOLE run
  // report; entryObservedAt is the observation date (unbounded ISO date).
  // Additive-nullish (#294 pattern): a pair frozen before the rider carries
  // no fields, absence parses as null on the Worker.
  entryBrochureUrl: string | null
  entrySourceUrl: string | null
  entryObservedAt: string | null
  matchMethod: 'exact' | 'embedding' | 'ai'
  /** best.score (exact = 1.0). */
  confidence: number
  /**
   * The matched product is provisional in the canonical index (§6.2). It
   * rides status.json's review queue; the strict run-report pair schema has
   * no such field yet, so reportRun strips it and surfaces the count as a
   * per-store warning instead.
   */
  provisional?: boolean
  /**
   * QA-06 (2026-11-18 OCR QA, #160): which identity rule refused the pair —
   * present only on reason 'identity_gate' records. status.json-only triage;
   * stripped from the run report like `provisional`.
   */
  gateRule?: IdentityGateRule
  // Issue #373: 'taxonomy' rides the same record/queue — a classification
  // flag (low confidence / rules↔model disagreement) frozen as a self-pair.
  // QA-06/QA-10/F7 (2026-11-18 OCR QA, #160) add the pipeline-only reasons:
  // 'identity_gate' (the identity battery refused the pair — the item
  // resolved onto its own key), 'determinism' (same raw name, different
  // resolution than the catalog's recent history) and 'provisional' (the
  // resolved product is provisional in the canonical index — visibility only,
  // the match stands). The strict run-report pair schema pins the original
  // three (contract picklist), so reportRun filters the new reasons out and
  // they stay status.json/review-side only.
  reason:
    | 'price_ratio'
    | 'verifier_unresolved'
    | 'taxonomy'
    | 'identity_gate'
    | 'determinism'
    | 'provisional'
}

/** The B-side evidence fields a review record needs — CatalogEntry and the
 * held-pair snapshot both satisfy it structurally. */
interface ReviewEntryEvidence {
  productKey: string
  name: string
  brand: string | null
  unit: string | null
  lastPrice: number
  lastEffectiveUnitPrice: number
  lastStoreSlug: string
  /** RC3: the sighting evidence frozen with the price (see CatalogEntry). */
  lastSightingBrochureUrl?: string | null
  lastSightingSourceUrl?: string | null
  lastSightingObservedAt?: string | null
}

function reviewRecord(
  item: MatchInputItem,
  itemProductKey: string,
  itemEffective: number,
  entry: ReviewEntryEvidence,
  matchMethod: ReviewItemRecord['matchMethod'],
  confidence: number,
  reason: ReviewItemRecord['reason'],
  provisional: boolean,
  gateRule?: IdentityGateRule
): ReviewItemRecord {
  const { product } = item
  return {
    // The A-side key is the item's own LIVE derivation (the naming key switch:
    // stages A–D over the raw sighting — naming/live-key.ts), the key this
    // item would found under solo, not the pre-switch raw-string slug.
    itemProductKey,
    itemName: product.name,
    itemBrand: product.brand,
    itemUnit: product.unit,
    itemPrice: product.price,
    itemEffectiveUnitPrice: itemEffective,
    itemStore: item.storeSlug,
    // Both URL twins clamp at the contract's 500 (capPairUrl): the item side
    // has carried the cap since #380, the entry side since the #142 RC3
    // rider — same producer, same value class, one clamp.
    itemBrochureUrl: capPairUrl(item.itemBrochureUrl),
    itemSourceUrl: capPairUrl(item.itemSourceUrl),
    entryProductKey: entry.productKey,
    entryName: entry.name,
    entryBrand: entry.brand,
    entryUnit: entry.unit,
    entryPrice: entry.lastPrice,
    entryEffectiveUnitPrice: entry.lastEffectiveUnitPrice,
    entryStore: entry.lastStoreSlug,
    entryBrochureUrl: capPairUrl(entry.lastSightingBrochureUrl),
    entrySourceUrl: capPairUrl(entry.lastSightingSourceUrl),
    entryObservedAt: entry.lastSightingObservedAt ?? null,
    matchMethod,
    confidence: round4(confidence),
    reason,
    ...(provisional ? { provisional: true } : {}),
    // QA-06: which identity rule refused the pair ('identity_gate' records
    // only). status.json-only triage — the strict report pair schema has no
    // such field, so the report helper strips it like `provisional`.
    ...(gateRule ? { gateRule } : {}),
  }
}

export interface MatchDeps {
  cfg: MatchGateConfig
  embeddingModel: string
  /** The single verifier model id (no fallback chain — fail closed). */
  verifierModel: string
  verifierRetries: number
  /** Issue #418: per-run verifier budget — max calls / max wall-clock ms. */
  verifierMaxCalls?: number
  verifierMaxMs?: number
  /** Issue #418: consecutive failed pairs that trip the verifier breaker. */
  verifierBreakerThreshold?: number
  /** slug → display name (for the verifier prompt's store labels). */
  storeNames: Record<string, string>
  /**
   * Canonical-index lookup (§6.2), loaded before the sweep. Absent in tests
   * that exercise the local matcher alone — the sweep then behaves exactly as
   * before the index existed.
   */
  indexLookup?: IndexLookup
  apiKey?: string
  embedClient?: EmbeddingClient
  verifyClient?: ChatClient
  /**
   * Usage accounting (owner decision 2026-11-08): every billable verifier and
   * embedding reply is reported to the run's per-stage accumulator. The
   * matcher never aggregates itself — it does not own status.json.
   */
  onUsage?: (stage: 'verifier' | 'embedding', usage: OpenRouterUsage) => void
  sleep?: (ms: number) => Promise<void>
  /** Injectable clock for the verifier's wall-clock budget (issue #418). */
  now?: () => number
  log?: (message: string) => void
}

interface Candidate {
  entry: CatalogEntry
  method: 'exact' | 'embedding' | 'ai'
  score: number
}

interface HeldForVerify {
  item: MatchInputItem
  candidate: Candidate
  /** Index into the outcomes array this held pair resolves into. */
  outcomeIndex: number
  /** The item's effective unit price at sweep time (gate 5's A-side input). */
  itemEffective: number
  /** B-side evidence frozen at hold time — the entry may be mutated by other
   * sightings before this pair resolves (issue #294 honesty rule). */
  entrySnapshot: ReviewEntryEvidence
  /** Gate 5 flagged this pair at hold time: it emits price_ratio when the
   * match stands (verifier YES or disabled gate 6); a null verdict emits
   * verifier_unresolved instead. A NO verdict emits nothing — the pair was
   * split, so there is nothing left to review. */
  gate5Flagged: boolean
}

/**
 * RC3: the entry-side evidence of ONE sighting — everything the review
 * record's entryBrochureUrl/entrySourceUrl/entryObservedAt freeze. The
 * observation date is the attach's run date (`scrapedAt`'s day), the same
 * value the payload's observedDate carries for these sightings, so the
 * frozen triple is the observation the frozen entryPrice came from (see
 * CatalogEntry for the ordering-parity notes).
 */
function sightingEvidence(
  item: MatchInputItem,
  now: string
): Pick<
  CatalogEntry,
  'lastSightingBrochureUrl' | 'lastSightingSourceUrl' | 'lastSightingObservedAt'
> {
  return {
    lastSightingBrochureUrl: item.itemBrochureUrl ?? null,
    lastSightingSourceUrl: item.itemSourceUrl ?? null,
    lastSightingObservedAt: now.slice(0, 10),
  }
}

/** The per-store record one attach writes into `lastPriceByStore` (F9). */
function storeSighting(item: MatchInputItem, now: string): StoreSighting {
  return {
    price: item.product.price,
    effectiveUnitPrice: parsePromo(item.product.promo, item.product.price).effectiveUnitPrice,
    seenAt: now,
    brochureUrl: item.itemBrochureUrl ?? null,
    sourceUrl: item.itemSourceUrl ?? null,
    observedAt: now.slice(0, 10),
  }
}

/**
 * F9: the review record's B-side evidence for an item against an entry — the
 * entry's LAST SIGHTING FOR THE ITEM'S OWN STORE when the per-store map has
 * one, otherwise the latest sighting overall (a pre-F9 entry the map does not
 * cover yet). The store-scoped read is the whole point: a review pair must
 * compare the item against its own store's price — the latest-overall scalar
 * is whichever store attached last, which is exactly the cross-store blur the
 * QA finding named (a yogya leaflet's 18.600 read as another store's 18.900).
 * Identity fields (key/name/brand/unit) are the entry's own — only the price
 * and its sighting evidence are store-scoped.
 */
export function entryEvidenceFor(entry: CatalogEntry, storeSlug: string): ReviewEntryEvidence {
  const sameStore = entry.lastPriceByStore?.[storeSlug]
  if (sameStore === undefined) {
    return {
      productKey: entry.productKey,
      name: entry.name,
      brand: entry.brand,
      unit: entry.unit,
      lastPrice: entry.lastPrice,
      lastEffectiveUnitPrice: entry.lastEffectiveUnitPrice,
      lastStoreSlug: entry.lastStoreSlug,
      lastSightingBrochureUrl: entry.lastSightingBrochureUrl,
      lastSightingSourceUrl: entry.lastSightingSourceUrl,
      lastSightingObservedAt: entry.lastSightingObservedAt,
    }
  }
  return {
    productKey: entry.productKey,
    name: entry.name,
    brand: entry.brand,
    unit: entry.unit,
    lastPrice: sameStore.price,
    lastEffectiveUnitPrice: sameStore.effectiveUnitPrice,
    lastStoreSlug: storeSlug,
    lastSightingBrochureUrl: sameStore.brochureUrl,
    lastSightingSourceUrl: sameStore.sourceUrl,
    lastSightingObservedAt: sameStore.observedAt,
  }
}

function foundEntry(item: MatchInputItem, now: string, productKey: string): CatalogEntry {
  const { product } = item
  return {
    productKey,
    name: product.name,
    brand: product.brand,
    // The local entry's unit is matching evidence, so it must agree with its
    // key (the #116 keyed-size authority): an entry founded under a sizeless
    // productKey stores no unit, even when the item's raw unit string is
    // non-empty (an index hit whose item carries no readable size, e.g. a
    // fractional unit). Otherwise a catalog rebuild or a pre-P1 index hit
    // could leave `{key: '…--', unit: '280gram'}`, which the local sweep could
    // later match against a sized item and publish under the sizeless key.
    unit: keyedAsSized(productKey) ? product.unit : null,
    firstSeenAt: now,
    lastSeenAt: now,
    appearanceCount: 1,
    storesFound: [item.storeSlug],
    nameVariants: [product.name],
    lastStoreSlug: item.storeSlug,
    lastPrice: product.price,
    lastEffectiveUnitPrice: parsePromo(product.promo, product.price).effectiveUnitPrice,
    ...sightingEvidence(item, now),
    // F9: the founding sighting is the entry's first per-store record.
    lastPriceByStore: { [item.storeSlug]: storeSighting(item, now) },
  }
}

function attach(entry: CatalogEntry, item: MatchInputItem, now: string): void {
  const { product } = item
  entry.lastSeenAt = now
  entry.appearanceCount += 1
  if (!entry.storesFound.includes(item.storeSlug)) entry.storesFound.push(item.storeSlug)
  if (!entry.nameVariants.includes(product.name)) {
    entry.nameVariants.push(product.name)
    if (entry.nameVariants.length > MAX_NAME_VARIANTS) entry.nameVariants.shift()
  }
  entry.lastStoreSlug = item.storeSlug
  entry.lastPrice = product.price
  entry.lastEffectiveUnitPrice = parsePromo(product.promo, product.price).effectiveUnitPrice
  // The evidence moves WITH the price: the three fields always describe the
  // same sighting as lastPrice/lastStoreSlug, never a stale one.
  Object.assign(entry, sightingEvidence(item, now))
  // F9: the per-store record writes ONLY the sighting's own store — the
  // latest-overall scalars above may cross stores (their readers' existing
  // semantics), but one store's price never overwrites another's here.
  ;(entry.lastPriceByStore ??= {})[item.storeSlug] = storeSighting(item, now)
}

/**
 * Match all items against the catalog, mutating it as the sweep proceeds.
 * FAILS on embedding unavailability or quota exhaustion: the run must not
 * publish a sweep computed without vectors (owner directive 2026-11-07).
 * Also fails with `EmbeddingCacheTooLarge` when the embed pass would push the
 * cache past its working-set budget (issue #63) — a cold rebuild that cannot
 * fit is a clean error, never an OOM. Nothing here writes state; the caller
 * persists the catalog/cache only on success, so an abort leaves the previous
 * run's state authoritative and the staged items replay next run.
 */
export function runMatch(
  items: MatchInputItem[],
  catalog: Catalog,
  cache: EmbeddingCache,
  deps: MatchDeps,
  now: string
): Effect.Effect<
  {
    outcomes: MatchOutcome[]
    catalog: Catalog
    cache: EmbeddingCache
    reviewItems: ReviewItemRecord[]
    stats: MatchStats
  },
  EmbeddingError | QuotaExhausted | EmbeddingCacheTooLarge
> {
  const log = deps.log ?? (() => {})
  // Running counters; reviewItems is deliberately absent — it is derived
  // from the emitted records at return time, so counter and records can
  // never diverge (issue #294 double-count fix).
  const counters: Omit<MatchStats, 'reviewItems'> = {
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
    verifierSaturationErrors: 0,
    verifierQuotaExhausted: false,
    verifierBudgetExhausted: false,
    verifierBreakerTripped: false,
  }
  const reviewItems: ReviewItemRecord[] = []

  return Effect.gen(function* () {
    // QA-06/QA-10 identity work happens against ONE brand vocabulary built
    // once per sweep: the brand fields the catalog entries and this run's
    // items actually carry, plus the configured store display names (the
    // cross-store brand class — "Indomaret Air Mineral …" resolving onto an
    // "Alfamart …" product — is a store-name family). A brand gates only
    // when it is KNOWN here; unknown tokens never act as brands.
    const brandVocab: BrandVocabulary = buildBrandVocabulary(
      Object.values(catalog.entries).map((entry) => entry.brand),
      items.map(({ product }) => product.brand),
      Object.values(deps.storeNames)
    )
    // The naming key switch: an item's OWN key derives through the naming
    // normalizer (stages A–D — naming/live-key.ts), with this sweep's brand
    // vocabulary so the mined-brand attribute matches what the battery sees.
    // Solo founding keys here; matched items keep the entry's key.
    const itemLiveKey = (product: ValidatedProduct): string =>
      deriveLiveProductKey(
        { rawName: product.name, rawBrand: product.brand, rawUnit: product.unit },
        brandVocab
      )
    // QA-10 determinism check: the catalog's own nameVariants ARE the
    // recent-resolution history the pipeline keeps (attach() records every
    // raw name on the entry that absorbed it, bounded at the last
    // MAX_NAME_VARIANTS per entry). A raw name whose EXACT string already
    // lives on another entry's history is a prior resolution — resolving it
    // onto a different entry today is the Karaboga→MILA flip shape from the
    // QA report, and a flip is a review item, not an auto-match.
    //
    // The raw NAME alone is not the identity (Astro's "Fitmee Beras Porang"
    // is both the 1 kg and the 280 g item): an entry owns a sighting's name
    // for determinism purposes only when the size evidence does not
    // contradict — the gates' own one-sided rule, so a sizeless owner cannot
    // claim a sized item's name either. Both-sizeless pairs (Tip Top's
    // unit-less cards) stay name-identity, which is exactly the QA-10 case.
    const nameHistoryOwners = (
      itemProduct: ValidatedProduct,
      excludeProductKey: string | null
    ): CatalogEntry[] => {
      const owners: CatalogEntry[] = []
      for (const entry of Object.values(catalog.entries)) {
        if (entry.productKey === excludeProductKey) continue
        if (!entry.nameVariants.includes(itemProduct.name)) continue
        if (!sizeEvidenceCompatible(itemProduct, entry, deps.cfg.unitTolerancePct / 100)) continue
        owners.push(entry)
      }
      return owners
    }
    // One F7 visibility row per provisional sighting. The B side is the
    // resolved catalog entry (real last-sighting evidence — the pre-pass and
    // the sweep have both attached by the time this runs). The record's
    // matchMethod has no 'solo' (the strict report pair enum), and these
    // records never ride the report anyway: a solo outcome's flag maps to
    // 'exact', which is what a self-key resolution is.
    const emitProvisionalRecord = (outcome: MatchOutcome, item: MatchInputItem): void => {
      const entry = catalog.entries[outcome.productKey]
      if (!entry) return
      reviewItems.push(
        reviewRecord(
          item,
          itemLiveKey(item.product),
          parsePromo(item.product.promo, item.product.price).effectiveUnitPrice,
          // F9 semantics like every record: the item's OWN store's last
          // sighting when the per-store map has one.
          entryEvidenceFor(entry, item.storeSlug),
          outcome.matchMethod === 'solo' ? 'exact' : outcome.matchMethod,
          outcome.matchConfidence,
          'provisional',
          true
        )
      )
    }

    // --- Canonical-index pre-pass ------------------------------------------
    // §6.2/§6.4 resolution order: the exact normalized name + size key on the
    // canonical registry wins before any local matcher work, then a unique
    // size-stripped name whose size does not contradict the item. Only
    // canonical + provisional products are in the lookup (needs_review is
    // excluded by buildIndexLookup). An index hit still feeds the local
    // catalog under the canonical productKey, so later local-only items in
    // this same run can cross-match the product through the gates as usual.
    //
    // Outcomes are pre-allocated by item index: the caller maps outcome[i]
    // back to input[i], so the unresolved sweep must not compact the array.
    const outcomes: MatchOutcome[] = new Array(items.length)
    const unresolved: { item: MatchInputItem; index: number }[] = []
    const provisionalKeys = deps.indexLookup?.statusByProductKey
    const isProvisionalKey = (productKey: string | null | undefined): boolean =>
      productKey !== null &&
      productKey !== undefined &&
      provisionalKeys?.get(productKey) === 'provisional'

    items.forEach((item, index) => {
      // matchIndexProduct resolves name+size itself (RumaQ §6.4) and still
      // runs the brand gate over the hit: the item's brand column is
      // independent evidence, so a contradicting brand must not land on the
      // wrong canonical product at confidence 1.0.
      const target = deps.indexLookup
        ? matchIndexProduct(deps.indexLookup, item.product, deps.cfg)
        : null
      if (!target) {
        unresolved.push({ item, index })
        return
      }
      // QA-10 determinism on the index tier: the index is §6.2-authoritative,
      // so a flip does NOT revoke its resolution (refusing it would override
      // the backend registry with local history) — but the flip must not be
      // silent. The record's B side is the PRIOR owner (what this exact raw
      // name last resolved to), so the reviewer sees both ends of the flip.
      // Ownership rule (review A1): once the canonical key's own local entry
      // carries the raw name, the resolution is CONSISTENT with history —
      // without this, the first attach re-flags the same name every night
      // against the pre-gate era's twin entries.
      const resolvedEntry = catalog.entries[target.productKey]
      const resolvedEntryOwnsName =
        resolvedEntry !== undefined && resolvedEntry.nameVariants.includes(item.product.name)
      if (!resolvedEntryOwnsName) {
        const priorOwners = nameHistoryOwners(item.product, target.productKey)
        const priorOwner = priorOwners[0]
        if (priorOwner) {
          counters.determinismFlips++
          reviewItems.push(
            reviewRecord(
              item,
              itemLiveKey(item.product),
              parsePromo(item.product.promo, item.product.price).effectiveUnitPrice,
              entryEvidenceFor(priorOwner, item.storeSlug),
              'exact',
              1.0,
              'determinism',
              isProvisionalKey(priorOwner.productKey)
            )
          )
          log(
            `[match] determinism: "${item.product.name}" resolves to ${target.productKey} but ` +
              `recently resolved to ${priorOwner.productKey}`
          )
        }
      }
      outcomes[index] = {
        productKey: target.productKey,
        matchMethod: 'exact',
        matchConfidence: 1.0,
        isNew: false,
        indexMatch: target.matchedBy,
        ...(target.status === 'provisional' ? { provisional: true } : {}),
      }
      counters.exact++
      counters.indexMatches++
      if (target.matchedBy === 'alias') counters.aliasMatches++
      if (target.status === 'provisional') counters.provisionalMatches++
      const existing = catalog.entries[target.productKey]
      if (existing) attach(existing, item, now)
      else catalog.entries[target.productKey] = foundEntry(item, now, target.productKey)
    })

    // --- Embedding pass (gate 4 fuel) --------------------------------------
    // Raw names, like haqita's model.encode(names). This is a hard dependency
    // of matching, NOT a best-effort fuel: an EmbeddingError or a
    // QuotaExhausted aborts the run here — before the gate sweep and before
    // the caller writes the catalog or cache — so nothing is published and
    // the next run replays the staged items. There is no exact-only fallback.
    //
    // Only unresolved items need vectors, so a run whose items the canonical
    // index resolved entirely makes no embedding calls at all. (The gate-4
    // config flag is an explicit "this deployment's gates do not include
    // embeddings" capability; production's allGates() always enables it, and
    // no env var can turn it off — it is not a runtime failure fallback.)
    //
    // Index-resolved items need no vector; their canonical entries do (the
    // unresolved items may cross-match them).
    //
    // Issue #63: the pass returns the SAME cache it filled, whose rows live in
    // one Float32 matrix. The sweep reads vectors through `cacheGet` (a view,
    // no copy) — the old path kept a `Record<string, number[]>` of boxed
    // doubles, which is what inflated to ~1 GB on the qwen cold rebuild.
    let vectors: EmbeddingCache | undefined
    if (deps.cfg.gates.gate4Embedding && unresolved.length > 0) {
      const names = [
        ...unresolved.map(({ item }) => item.product.name),
        ...Object.values(catalog.entries).map((e) => e.name),
      ]
      vectors = yield* embedNames(names, cache, {
        apiKey: deps.apiKey,
        model: deps.embeddingModel,
        client: deps.embedClient,
        sleep: deps.sleep,
        log,
        onUsage: (usage) => deps.onUsage?.('embedding', usage),
      })
    }

    // --- Gate sweep ---------------------------------------------------------
    const held: HeldForVerify[] = []

    // Found a new canonical entry — unless an entry with the same product
    // key already exists (two items with identical derived identity in one
    // sweep, e.g. the same product on both stores, or two spellings the
    // normalizer folds onto one v2 key): replacing it would reset its
    // accumulated history (appearanceCount/storesFound/firstSeenAt), so the
    // sighting attaches to the existing entry instead.
    //
    // The founding key is the naming normalizer's v2 key (naming/live-key.ts —
    // the naming key switch). NOTE (the #744 ordering rule): the new key lands
    // in the registry as a provisional product; a later admin merge re-points
    // observations at alias-approval time — alias-candidate approvals must
    // precede/accompany key merges post-rebuild. The pipeline only derives.
    const foundOrAttach = (item: MatchInputItem): { productKey: string; isNew: boolean } => {
      const entry = foundEntry(item, now, itemLiveKey(item.product))
      const existing = catalog.entries[entry.productKey]
      if (existing) {
        attach(existing, item, now)
        return { productKey: existing.productKey, isNew: false }
      }
      catalog.entries[entry.productKey] = entry
      return { productKey: entry.productKey, isNew: true }
    }

    const sweep = (item: MatchInputItem, outcomeIndex: number): MatchOutcome => {
      const { product } = item
      const itemEffective = parsePromo(product.promo, product.price).effectiveUnitPrice
      // The item's row is fetched once outside the candidate loop; views are
      // cheap but the sweep runs it against every catalog entry (~2,000).
      const itemVector = vectors ? cacheGet(vectors, product.name) : undefined
      let best: Candidate | null = null

      for (const entry of Object.values(catalog.entries)) {
        const r0: GateResult = gate0UnitType(product, entry, deps.cfg)
        if (r0 === 'skip') continue

        const r1: GateResult = gate1Brand(product, entry, deps.cfg)
        if (r1 === 'skip') continue

        const r2: GateResult = gate2TokenJaccard(product, entry, deps.cfg)
        if (r2 === 'skip') continue

        const r3: GateResult = gate3ExactMatch(product, entry, deps.cfg)
        if (r3 === 'match') {
          best = { entry, method: 'exact', score: 1.0 }
          break
        }

        const entryVector = vectors ? cacheGet(vectors, entry.name) : undefined
        const score = itemVector && entryVector ? cosineSimilarity(itemVector, entryVector) : null
        const r4: GateResult = gate4Embedding(product, entry, deps.cfg, score)
        if (r4 === 'match' && score !== null) {
          if (!best || score > best.score) best = { entry, method: 'embedding', score }
          continue
        }
        if (r4 === 'ambiguous' && score !== null) {
          if (!best || score > best.score) best = { entry, method: 'ai', score }
          continue
        }
      }

      if (!best) {
        // No candidate: this sighting founds a new canonical entry, visible
        // to later items in the same run (that is how first-day cross-store
        // matching happens — mirrors haqita's single pairwise pass).
        const founded = foundOrAttach(item)
        counters.solo++
        return {
          productKey: founded.productKey,
          matchMethod: 'solo',
          matchConfidence: 1.0,
          isNew: founded.isNew,
        }
      }

      // QA-10 determinism, then the QA-06 identity gates — both refuse the
      // candidate BEFORE any attach or verifier hold: a refused pair never
      // auto-accepts (the gates run before gate 5 and gate 6, so a CLEAR
      // mismatch costs no verifier call). The item re-resolves onto its own
      // key — which lands back on the historical entry when the flip's prior
      // owner was founded by the same raw name — and the refused pair goes
      // to review. Reason: the flip ('determinism') wins when both fire, it
      // is the more specific signal; the identity rule rides `gateRule` for
      // triage either way.
      //
      // Ownership rule (review A1): a resolution onto an entry that ITSELF
      // carries the raw name in its nameVariants is consistent with history,
      // never a flip. Multi-owner names are the pre-gate matcher's normal
      // state (terse raw names accumulated on several fuller entries), so
      // keying the flip on productKey exclusion alone would refuse a CORRECT
      // match and re-found a third entry nightly. The Karaboga→MILA fixture
      // still fires: MILA never owned the Karaboga name.
      const flipOwners = best.entry.nameVariants.includes(product.name)
        ? []
        : nameHistoryOwners(product, best.entry.productKey)
      const identityGate = identityGateVerdict(product, best.entry, deps.cfg, brandVocab)
      if (flipOwners.length > 0 || identityGate !== null) {
        const flip = flipOwners.length > 0
        if (flip) counters.determinismFlips++
        else counters.identityGated++
        reviewItems.push(
          reviewRecord(
            item,
            itemLiveKey(product),
            itemEffective,
            entryEvidenceFor(best.entry, item.storeSlug),
            best.method,
            best.score,
            flip ? 'determinism' : 'identity_gate',
            isProvisionalKey(best.entry.productKey),
            identityGate?.rule
          )
        )
        log(
          `[match] ${flip ? 'determinism flip' : `identity gate (${identityGate!.rule}: ${identityGate!.detail})`}: ` +
            `"${product.name}" refused against "${best.entry.name}" (score ${best.score.toFixed(4)})`
        )
        const founded = foundOrAttach(item)
        counters.solo++
        return {
          productKey: founded.productKey,
          matchMethod: 'solo',
          matchConfidence: 1.0,
          isNew: founded.isNew,
        }
      }

      // Gate 5 — price plausibility on the best candidate. REVIEW never
      // revokes a match (haqita behavior): it flags for review. The flag
      // emits a review record immediately for exact/embedding pairs (the
      // entry evidence below is still pre-attach); an AI-method pair defers
      // to its gate-6 resolution so every pair is emitted at most once, and
      // only when it actually stayed matched (issue #294).
      const gate5Flagged =
        gate5PricePlausibility(deps.cfg, itemEffective, best.entry.lastEffectiveUnitPrice) ===
        'review'
      if (gate5Flagged) {
        log(
          `[match] price_ratio flag: "${product.name}" (${itemEffective}) vs ` +
            `"${best.entry.name}" (${best.entry.lastEffectiveUnitPrice})`
        )
      }

      if (best.method === 'ai') {
        // Held: the verifier decides. No attach yet — a NO must find a new
        // entry cleanly (see the gate-6 block below).
        held.push({
          item,
          candidate: { entry: best.entry, method: 'ai', score: best.score },
          outcomeIndex,
          itemEffective,
          // RC3: the entry evidence freezes at HOLD time with the rest of the
          // snapshot — other sightings may attach before the verifier answers,
          // and the pair must judge (and later render) what the flag actually
          // saw (issue #294 honesty rule). F9: the snapshot is the item's own
          // store's sighting when the per-store map has one, so a held pair's
          // entryPrice is store-scoped like the exact/embedding records.
          entrySnapshot: entryEvidenceFor(best.entry, item.storeSlug),
          gate5Flagged,
        })
        return {
          productKey: best.entry.productKey,
          matchMethod: 'ai',
          matchConfidence: round4(best.score),
          isNew: false,
        }
      }

      if (gate5Flagged) {
        reviewItems.push(
          reviewRecord(
            item,
            itemLiveKey(product),
            itemEffective,
            // F9: same-store sighting when the map has one — the record's
            // entryPrice/entryStore/evidence describe THIS store's last price,
            // never another store's later attach.
            entryEvidenceFor(best.entry, item.storeSlug),
            best.method,
            best.score,
            'price_ratio',
            isProvisionalKey(best.entry.productKey)
          )
        )
      }

      attach(best.entry, item, now)
      counters[best.method]++
      return {
        productKey: best.entry.productKey,
        matchMethod: best.method,
        matchConfidence: best.method === 'exact' ? 1.0 : round4(best.score),
        isNew: false,
      }
    }

    for (const { item, index } of unresolved) {
      outcomes[index] = sweep(item, index)
    }

    // --- Gate 6 — AI verifier for held pairs --------------------------------
    if (held.length > 0 && deps.cfg.gates.gate6AiVerifier) {
      counters.verifierPairs = held.length
      const pairs: VerifyPair[] = held.map(({ item, candidate }) => ({
        storeA: deps.storeNames[item.storeSlug] ?? item.storeSlug,
        nameA: item.product.name,
        unitA: item.product.unit,
        priceA: item.product.price,
        storeB: deps.storeNames[candidate.entry.lastStoreSlug] ?? candidate.entry.lastStoreSlug,
        nameB: candidate.entry.name,
        unitB: candidate.entry.unit,
        priceB: candidate.entry.lastPrice,
      }))
      const verdict = yield* verifyPairs(pairs, {
        apiKey: deps.apiKey,
        model: deps.verifierModel,
        retries: deps.verifierRetries,
        maxCalls: deps.verifierMaxCalls,
        maxMs: deps.verifierMaxMs,
        breakerThreshold: deps.verifierBreakerThreshold,
        now: deps.now,
        client: deps.verifyClient,
        sleep: deps.sleep,
        log,
        onUsage: (usage) => deps.onUsage?.('verifier', usage),
      }).pipe(
        // No API key / client bootstrap failure: every pair stays matched
        // unverified and flagged, like haqita's no-key path.
        Effect.catchTag('VerifierError', (error) => {
          log(`[match] verifier unavailable: ${error.message}`)
          return Effect.succeed({
            answers: Array<'YES' | 'NO' | null>(pairs.length).fill(null),
            quotaExhausted: false,
            metrics: emptyVerifierMetrics(),
          } satisfies VerifyOutcome)
        })
      )
      counters.verifierQuotaExhausted = verdict.quotaExhausted
      counters.verifierCalls = verdict.metrics.calls
      counters.verifierMs = verdict.metrics.elapsedMs
      counters.verifierSaturationErrors = verdict.metrics.saturationErrors
      counters.verifierBudgetExhausted =
        verdict.metrics.callBudgetExhausted || verdict.metrics.timeBudgetExhausted
      counters.verifierBreakerTripped = verdict.metrics.breakerTripped
      held.forEach(
        ({ item, candidate, outcomeIndex, itemEffective, entrySnapshot, gate5Flagged }, i) => {
          const answer = verdict.answers[i]
          const outcome = outcomes[outcomeIndex]!
          if (answer === 'NO') {
            // Not the same product: this sighting founds its own entry (or, if
            // a same-key entry was already founded in this sweep, attaches to
            // it — never resets an existing entry's history). Nothing stays
            // matched, so no review record is emitted (issue #294: the old
            // counter kept verifier-rejected pairs; that inflates the queue
            // with pairs nobody can act on).
            const founded = foundOrAttach(item)
            counters.solo++
            outcome.productKey = founded.productKey
            outcome.matchMethod = 'solo'
            outcome.matchConfidence = 1.0
            outcome.isNew = founded.isNew
            return
          }
          // YES, or unparseable/quota null: keep the match (haqita kept
          // unverifiable pairs and listed them for review). Exactly one record
          // per pair: a null verdict is the more specific reason
          // (verifier_unresolved) and wins over a gate-5 price_ratio flag.
          if (answer === null) {
            reviewItems.push(
              reviewRecord(
                item,
                itemLiveKey(item.product),
                itemEffective,
                entrySnapshot,
                'ai',
                candidate.score,
                'verifier_unresolved',
                isProvisionalKey(entrySnapshot.productKey)
              )
            )
            log(`[match] verifier unresolved: "${item.product.name}" vs "${candidate.entry.name}"`)
          } else if (gate5Flagged) {
            reviewItems.push(
              reviewRecord(
                item,
                itemLiveKey(item.product),
                itemEffective,
                entrySnapshot,
                'ai',
                candidate.score,
                'price_ratio',
                isProvisionalKey(entrySnapshot.productKey)
              )
            )
          }
          attach(candidate.entry, item, now)
          counters.ai++
          outcome.matchMethod = 'ai'
          outcome.matchConfidence = round4(candidate.score)
        }
      )
    } else if (held.length > 0) {
      // Gate 6 disabled: ambiguous candidates keep their embedding-scored
      // match without verification. A gate-5-flagged pair stands unverified —
      // the flag is exactly what the review queue is for.
      for (const { item, candidate, itemEffective, entrySnapshot, gate5Flagged } of held) {
        if (gate5Flagged) {
          reviewItems.push(
            reviewRecord(
              item,
              itemLiveKey(item.product),
              itemEffective,
              entrySnapshot,
              'ai',
              candidate.score,
              'price_ratio',
              isProvisionalKey(entrySnapshot.productKey)
            )
          )
        }
        attach(candidate.entry, item, now)
        counters.ai++
      }
    }

    // Provisional flag for local matches: a productKey the index knows as
    // provisional is the same backend product — visible, never silent.
    // Index-resolved items were already counted in the pre-pass.
    //
    // F7 (2026-11-18 OCR QA, #160): counting was not enough — correct items
    // stuck `provisional` surfaced NOWHERE (not published as canonical, not
    // rejected, invisible to monitor/catalog/review). Every provisional
    // sighting therefore emits a review-queue record (reason 'provisional',
    // status.json-only): the population gets a per-item surface, and the
    // monitor's provisional block (pipeline reportRun → buildMonitoring)
    // derives its count + bounded sample from the same records.
    for (let index = 0; index < outcomes.length; index++) {
      const outcome = outcomes[index]
      if (!outcome) continue
      if (outcome.indexMatch !== undefined) {
        // The pre-pass flagged index-resolved provisional targets already.
        if (outcome.provisional === true) emitProvisionalRecord(outcome, items[index]!)
        continue
      }
      if (!isProvisionalKey(outcome.productKey)) continue
      outcome.provisional = true
      counters.provisionalMatches++
      emitProvisionalRecord(outcome, items[index]!)
    }

    return {
      outcomes,
      catalog,
      cache,
      reviewItems,
      stats: { ...counters, reviewItems: reviewItems.length },
    }
  })
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000
}
