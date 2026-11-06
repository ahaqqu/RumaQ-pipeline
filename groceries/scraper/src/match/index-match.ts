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

import type { CanonicalIndex, CanonicalProduct } from '@rumaq/contract'

import { normalizeName } from './normalize.js'

export type IndexProductStatus = CanonicalProduct['status']
export type IndexMatchMethod = 'canonical-name' | 'alias'

/** A matchable index product plus how the item reached it. */
export interface IndexMatchTarget {
  productKey: string
  status: 'canonical' | 'provisional'
  matchedBy: IndexMatchMethod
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
