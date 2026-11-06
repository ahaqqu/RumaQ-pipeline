// Canonical-index name lookup (contract v2 docs/plan/pipeline-contract.md
// §6.2): the pipeline's first identity resolution tier. The index is the
// backend's canonical registry — a raw name whose normalized form exactly
// matches a canonical product name resolves to that productKey before any
// local matcher work; an approved alias may resolve it only when the
// RUMAQ_ALIAS_MATCHING gate is on.
//
// Only `canonical` and `provisional` products are matchable: `needs_review`
// products are visible in the index but deliberately excluded from the lookup
// until an admin resolves them (§6.2). Provisional products ARE matchable,
// and the resolver carries that status so the match outcome, review queue and
// run report can mark the result visibly rather than silently.
//
// The index contains approved aliases only (candidate aliases never leave the
// backend), so a name in `aliases[]` is by definition safe to use. When a
// normalized key is ambiguous — two products claim it, or an alias collides
// with a different product's canonical name — the lookup drops it instead of
// guessing: canonical names always win over aliases, and an unresolved item
// falls through to the existing local matcher.
//
// The name key alone cannot carry the size: `normalizeName` strips unit
// tokens ("Beras Ramos 5 kg" and "10 kg" both normalize to "beras ramos"), so
// every target also carries the product's size as a unit string and a hit is
// accepted only when the item's own unit is compatible with it — the same
// `unitsValueCompatible` rule the local exact gate (gate 3) applies, read
// with the configured tolerance. Without that check a different size would be
// recorded on the wrong canonical product at confidence 1.0.
//
// The hit is checked by the local gate set rather than re-deriving it: gate 1
// (brand) runs over the canonical brand, because the name key only proves the
// names agree — an item whose brand field contradicts the canonical brand is
// exactly what the local tier refuses. No evidence on either side (null
// brand, unknown unit, size-less row) stays lenient, exactly like the gates'
// unknown-value rule.

import type { CanonicalIndex, CanonicalProduct } from '@rumaq/contract'

import { gate1Brand, type MatchableItem, type MatchGateConfig } from './gates.js'
import { normalizeName, parseUnitToBase, unitsValueCompatible } from './normalize.js'

export type IndexProductStatus = CanonicalProduct['status']
export type IndexMatchMethod = 'canonical-name' | 'alias'

/** A matchable index product plus how the item reached it. */
export interface IndexMatchTarget {
  productKey: string
  status: 'canonical' | 'provisional'
  matchedBy: IndexMatchMethod
  /**
   * The product's own identity fields (what the local catalogue entry would
   * carry), so `matchIndexProduct` can apply the gates instead of trusting
   * the name key alone.
   */
  canonicalName: string
  brand: string | null
  /**
   * The product's size as a unit string ("2000 ml", "5000 g"), or null when
   * the index has no size evidence. `matchIndexProduct` requires the item's
   * unit to be compatible with it before a hit is accepted.
   */
  sizeUnit: string | null
}

export interface IndexLookup {
  /** normalizeName(raw source name) → the index product it resolves to. */
  byNormalizedName: Map<string, IndexMatchTarget>
  /**
   * Every product's status by key, including `needs_review` (so a local match
   * that independently derives a provisional productKey is still flagged).
   */
  statusByProductKey: Map<string, IndexProductStatus>
}

export interface BuildIndexLookupOptions {
  /** RUMAQ_ALIAS_MATCHING=1 — off by default; approved aliases only. */
  aliasMatching: boolean
  log?: (message: string) => void
}

/**
 * A product's size as a unit string the item's own unit can be compared with.
 * The parsed `size` columns win; a row without them (provisional products
 * usually have none) falls back to the size tokens in its canonical name
 * ("Beras Ramos 5 kg"). Null means "no size evidence" — never a mismatch.
 */
function sizeUnitOf(product: CanonicalProduct): string | null {
  const size = product.size
  const total = size?.totalQuantity ?? size?.quantity
  // `nullish` fields may be absent as well as null, so test the value, not
  // `!== null`: an undefined unit must stay "no evidence" instead of
  // producing a "5000 undefined" string that parses to nothing.
  if (size?.unit != null && total != null) return `${total} ${size.unit}`
  const parsed = parseUnitToBase(product.canonicalName)
  if (!parsed) return null
  const unit = parsed.type === 'weight' ? 'g' : parsed.type === 'volume' ? 'ml' : 'pcs'
  return `${parsed.value} ${unit}`
}

/**
 * Resolve one item against the lookup. A normalized-name hit is accepted only
 * when the item survives the same gate set the local sweep applies to an exact
 * candidate: gate 1 (brand) over the canonical brand and gate 3's unit rule
 * over the product's size, at the configured tolerance. `normalizeName`
 * strips size tokens, so the name key alone cannot tell two sizes apart, and
 * the brand column is the only brand evidence when the name carries none. An
 * unresolved item falls through to the local matcher, which founds a new
 * provisional product for a genuinely different product (§4.3).
 */
export function matchIndexProduct(
  lookup: IndexLookup,
  item: MatchableItem,
  cfg: MatchGateConfig
): IndexMatchTarget | null {
  const target = lookup.byNormalizedName.get(normalizeName(item.name ?? ''))
  if (!target) return null
  const candidate: MatchableItem = {
    name: target.canonicalName,
    brand: target.brand,
    unit: target.sizeUnit,
  }
  if (gate1Brand(item, candidate, cfg) === 'skip') return null
  if (!unitsValueCompatible(item.unit, candidate.unit, cfg.unitTolerancePct / 100)) return null
  return target
}

/**
 * Build the normalized-name → productKey lookup over `canonical` +
 * `provisional` products. Pure; exported for the matching tests.
 */
export function buildIndexLookup(
  index: CanonicalIndex,
  options: BuildIndexLookupOptions
): IndexLookup {
  const log = options.log ?? (() => {})
  const byNormalizedName = new Map<string, IndexMatchTarget>()
  const statusByProductKey = new Map<string, IndexProductStatus>()
  const ambiguousCanonical = new Set<string>()
  const ambiguousAlias = new Set<string>()

  for (const product of index.products) {
    statusByProductKey.set(product.productKey, product.status)
  }

  const matchable = index.products.filter(
    (product): product is CanonicalProduct & { status: 'canonical' | 'provisional' } =>
      product.status !== 'needs_review'
  )

  // Canonical names first: they own their normalized key. A collision across
  // products is backend data we cannot resolve — drop the key, never guess.
  for (const product of matchable) {
    const key = normalizeName(product.canonicalName)
    if (key.length === 0) continue
    const existing = byNormalizedName.get(key)
    if (!existing) {
      byNormalizedName.set(key, {
        productKey: product.productKey,
        status: product.status,
        matchedBy: 'canonical-name',
        canonicalName: product.canonicalName,
        brand: product.brand ?? null,
        sizeUnit: sizeUnitOf(product),
      })
      continue
    }
    if (existing.productKey !== product.productKey) {
      byNormalizedName.delete(key)
      ambiguousCanonical.add(key)
    }
  }

  // Approved aliases fill only unclaimed keys; an alias can never override a
  // canonical name (a different product's canonical identity is stronger).
  let aliasKeys = 0
  if (options.aliasMatching) {
    for (const product of matchable) {
      for (const alias of product.aliases) {
        const key = normalizeName(alias.name)
        if (key.length === 0) continue
        if (ambiguousCanonical.has(key) || ambiguousAlias.has(key)) continue
        const existing = byNormalizedName.get(key)
        if (existing) {
          if (existing.productKey !== product.productKey && existing.matchedBy === 'alias') {
            // Two products claim the same approved alias — ambiguous, drop.
            byNormalizedName.delete(key)
            ambiguousAlias.add(key)
            aliasKeys--
          }
          // Same product, or a canonical name already owns the key: keep it.
          continue
        }
        byNormalizedName.set(key, {
          productKey: product.productKey,
          status: product.status,
          matchedBy: 'alias',
          canonicalName: product.canonicalName,
          brand: product.brand ?? null,
          sizeUnit: sizeUnitOf(product),
        })
        aliasKeys++
      }
    }
  }

  const ambiguous = ambiguousCanonical.size + ambiguousAlias.size
  log(
    `[index] v${index.indexVersion}: ${index.products.length} product(s), ` +
      `${matchable.length} matchable, ${byNormalizedName.size} lookup name(s)` +
      (options.aliasMatching ? `, ${aliasKeys} approved alias key(s)` : ', aliases off') +
      (ambiguous > 0 ? `, ${ambiguous} ambiguous key(s) dropped` : '')
  )
  return { byNormalizedName, statusByProductKey }
}
