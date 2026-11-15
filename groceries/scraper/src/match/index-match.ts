// Canonical-index lookup (contract v2 docs/plan/pipeline-contract.md §6.2 and
// the size-aware key in RumaQ pipeline-contract §6.4): the pipeline's first
// identity resolution tier. The index is the backend's canonical registry, so
// an observation whose normalized name AND normalized size match a canonical
// product resolves to that productKey before any local matcher work.
//
// Only `canonical` and `provisional` products are matchable: `needs_review`
// products are visible in the index but deliberately excluded from the lookup
// until an admin resolves them (§6.2). Provisional products ARE matchable,
// and the resolver carries that status so the match outcome, review queue and
// run report can mark the result visibly rather than silently.
//
// The lookup key is the normalized name plus the normalized size tuple (§6.4).
// `normalizeName` strips size tokens, so the name alone cannot tell "Beras
// Ramos 5 kg" from "Beras Ramos 10 kg"; the size tuple is what keeps them
// apart. The tuple is built from the index's existing fields (`quantity`,
// `unit`, `packCount`, `quantityMin`/`quantityMax`) and from the item's own
// unit string, with one parser for both sides (`parseUnitToBase`). Sizes are
// unit-normalized (2 L == 2000 ml), ranges compare against min/max (never a
// midpoint), and `packCount` is part of the identity when present (6 × 200 ml
// is not a 200 ml product).
//
// Resolution order (§6.4):
//   1. the exact size-inclusive key — including range entries whose bounds
//      contain the item's size;
//   2. the size-stripped name key, but only when that name is unique across
//      the index, the item's size does not contradict the candidate, a sized
//      item never lands on a candidate with no size evidence, and a
//      both-sided raw size the canonical parser drops does not disagree
//      (issue #119);
//   3. anything still ambiguous is dropped. The pipeline never guesses; the
//      local matcher handles whatever the index drops.
//
// A size-mismatched candidate never resolves through the index: the pre-fix
// pre-pass matched a 10 kg item to the 5 kg canonical product at confidence
// 1.0 (pipeline PR #28, finding A2). An item with no size evidence cannot
// confirm a size family, so a non-unique stripped name stays ambiguous; it may
// resolve only when the stripped name points at exactly one product.
//
// Two identity rules make "a sized listing publishes under a sized key" true
// (issue #116, RumaQ pipeline-contract §6.4):
//
//   - One-sided evidence does not resolve on the stripped tier. A sized item
//     never resolves a candidate with NO size evidence: a sizeless target is
//     not a wildcard for every size, it is a different identity. The rule is
//     deliberately ASYMMETRIC — a sizeless item may still resolve a unique
//     SIZED target (Alfamart's cards carry `unit: null` and the size in the
//     name, and one target is not a size family). A refusal falls through to
//     the local matcher, which founds or matches the sized key; it emits no
//     review record because the review enum has no size reason (#119).
//   - The raw third-state guard (issue #119): a size the canonical structured
//     checks cannot see — `unit: null` with `400 s` in the name, or a
//     `Pack 24 x 330 ml` name the tuple builder flattens — is still identity
//     evidence on the stripped tier. When both the item and the unique
//     target's canonical name carry such a size and they disagree, the item
//     falls through instead of resolving the wrong target's key. A raw-less
//     sizeless item still resolves a unique target.
//   - The keyed-size authority: `productKey` ends with the keyed unit
//     (`name--brand--unit`), so an empty unit segment means the product is
//     sizeless BY IDENTITY. `sizeTupleOf` returns null for it regardless of
//     its `size_*` columns or a size token in its canonical name, which also
//     keeps it out of the exact tier. Without the rule, a rename, a legacy
//     backfill or a stray write could give the row size evidence and let it
//     capture the sized item under its sizeless key (design #116 §2.3/§3.2).
//     `clampProductKey`'s hash suffix can hide the empty segment on a
//     >300-char key — a rare, pre-existing edge documented as such.
//
// The index contains approved aliases only (candidate aliases never leave the
// backend), so a name in `aliases[]` is by definition safe to use: every run
// consults them. An alias name is keyed exactly like a canonical name but
// never overrides one: canonical names always win over aliases, and an alias
// collision across products is ambiguous and dropped.
//
// The hit is checked by the local brand gate rather than re-deriving it: the
// name+size key proves the identity fields agree, and an item whose brand
// field contradicts the canonical brand is exactly what the local tier
// refuses. No evidence on either side (null brand, size-less row) stays
// lenient, exactly like the gates' unknown-value rule.

import type { CanonicalIndex, CanonicalProduct } from '@rumaq/contract'

import { gate1Brand, type MatchableItem, type MatchGateConfig } from './gates.js'
import {
  hasFractionalSize,
  normalizeName,
  parseSizeTuple,
  rawSizeEvidenceCompatible,
  sizeCompatible,
  unitType,
  type SizeTuple,
} from './normalize.js'

export type IndexProductStatus = CanonicalProduct['status']
export type IndexMatchMethod = 'canonical-name' | 'alias'

/** A matchable index product plus how the item reached it. */
export interface IndexMatchTarget {
  productKey: string
  status: 'canonical' | 'provisional'
  matchedBy: IndexMatchMethod
  /**
   * The product's own identity fields (what the local catalogue entry would
   * carry), so `matchIndexProduct` can apply the brand gate instead of
   * trusting the name+size key alone.
   */
  canonicalName: string
  brand: string | null
  /**
   * Unit-normalized size identity, or null when the index has no size
   * evidence (a size-less row with no size token in its canonical name) or
   * when the product key's unit segment is empty (the keyed-size authority:
   * the product is sizeless by identity, whatever its columns say). Range
   * entries carry their bounds here; the midpoint is never used.
   */
  size: SizeTuple | null
}

/** Honest build-time counters — the `[index]` log line and status coverage. */
export interface IndexLookupStats {
  /** Products in the snapshot, matchable or not. */
  products: number
  /** canonical + provisional products (the lookup's candidate set). */
  matchable: number
  /** Distinct normalized names the lookup covers (canonical + approved aliases). */
  names: number
  /** Fixed name+size keys in the exact tier. */
  exactSizeKeys: number
  /** Distinct names with at least one range-sized target. */
  rangeNames: number
  /** Size-stripped names unique across the index (the second tier). */
  uniqueNames: number
  /** Canonical names kept out of the stripped tier (several products claim them). */
  ambiguousNames: number
  /** Name+size keys dropped because several products claim the same key. */
  ambiguousSizeKeys: number
  /** Approved-alias names kept out of the lookup (collision across products). */
  ambiguousAliasNames: number
  /**
   * Total ambiguous keys dropped by this build (name families + exact-key
   * collisions + alias collisions) — the `[index]` log figure and the
   * `status.json` `ambiguousKeys` coverage. Derived here once so the two
   * surfaces cannot drift.
   */
  ambiguousKeys: number
  /** Approved-alias names added to the lookup. */
  aliasNames: number
}

export interface IndexLookup {
  /**
   * `${normalized name}\0${type}:${perPack}:${packCount}` → its fixed-size
   * product. `canonicalNumber` rounds both numbers to six decimals, so a
   * float-computed base quantity (`1.1 L` → 1100.0000000000002) keys the same
   * as a product row's literal 1100.
   */
  byExactSizeKey: Map<string, IndexMatchTarget>
  /** normalizeName → range-sized targets; scanned per lookup (usually 0–2). */
  byRangeName: Map<string, IndexMatchTarget[]>
  /**
   * normalizeName → the single product that claims it once size tokens are
   * stripped. Only unique names enter this map; a size family is ambiguous
   * unless the exact key resolves it first.
   */
  byStrippedName: Map<string, IndexMatchTarget>
  /**
   * Every product's status by key, including `needs_review` (so a local match
   * that independently derives a provisional productKey is still flagged).
   */
  statusByProductKey: Map<string, IndexProductStatus>
  /** Build-time coverage counters (log + status.json), never hardcoded. */
  stats: IndexLookupStats
}

export interface BuildIndexLookupOptions {
  log?: (message: string) => void
}

/**
 * The keyed-size authority (issue #116, RumaQ pipeline-contract §6.4). The
 * pipeline's `makeProductKey` ends the key with the keyed unit
 * (`slug(name)--slug(brand)--slug(unit)`); every slug segment collapses
 * non-alphanumeric runs to a single `-`, so a segment never contains `--` and
 * the third `--`-separated part is exactly the keyed unit. An empty segment
 * means the product is sizeless BY IDENTITY: it must never be a sized target,
 * even when its `size_*` columns or its canonical name carry a size (a rename,
 * a legacy backfill, a stray write). This predicate is deliberately separate
 * from the size tuple so that later evidence cannot re-classify the identity.
 *
 * Keys have no other shape in production (the backend treats `productKey` as
 * opaque and freezes it across renames). A key that does not parse as three
 * segments is treated as sizeless — the safe direction: a malformed key never
 * captures a sized item. `clampProductKey` appends a hash suffix to >300-char
 * keys, which can hide an empty unit segment; that is the documented rare
 * pre-existing edge, and this rule is defined on the unclamped format.
 */
export function keyedAsSized(productKey: string): boolean {
  const parts = productKey.split('--')
  return parts.length >= 3 && (parts[parts.length - 1]?.length ?? 0) > 0
}

/**
 * A product's normalized size tuple. The keyed-size authority gates the whole
 * tuple: a sizeless-key product has no size identity, whatever its row says.
 * Otherwise the parsed `size` columns win; a row without usable columns
 * (provisional products usually have none) falls back to the size tokens in
 * its canonical name ("Beras Ramos 5 kg"). The contract defines `quantity` as
 * the per-pack base-unit amount and `totalQuantity` as `quantity × packCount`;
 * `quantity` is the identity, `packCount` stays explicit, and a row that only
 * has `totalQuantity` derives the per-pack amount from it. Null means "no size
 * evidence" — never a mismatch.
 */
function sizeTupleOf(product: CanonicalProduct): SizeTuple | null {
  if (!keyedAsSized(product.productKey)) return null
  const size = product.size
  const type = size?.unit != null ? unitType(size.unit) : null
  if (size != null && type !== null) {
    const packCount = size.packCount ?? 1
    const perPack =
      size.quantity ??
      (size.totalQuantity != null && packCount > 0 ? size.totalQuantity / packCount : null)
    const min = size.quantityMin ?? null
    const max = size.quantityMax ?? null
    if (min !== null || max !== null) {
      // Range entries never collapse to a midpoint: keep both bounds and use
      // any declared quantity only as a nominal per-pack value.
      const nominal = perPack ?? min ?? max
      if (nominal !== null) return { type, perPack: nominal, packCount, min, max }
    } else if (perPack !== null) {
      return { type, perPack, packCount, min: null, max: null }
    }
  }
  return parseSizeTuple(product.canonicalName)
}

function targetOf(
  product: CanonicalProduct & { status: 'canonical' | 'provisional' },
  matchedBy: IndexMatchMethod
): IndexMatchTarget {
  return {
    productKey: product.productKey,
    status: product.status,
    matchedBy,
    canonicalName: product.canonicalName,
    brand: product.brand ?? null,
    size: sizeTupleOf(product),
  }
}

/**
 * Round base-unit quantities before hashing: `1.1 L` is computed as
 * 1100.0000000000002 in binary floating point, which must key the same as a
 * product row's literal 1100. Six decimals is far finer than any real
 * package size, so this only absorbs representation noise.
 */
function canonicalNumber(value: number): string {
  const rounded = Math.round(value * 1e6) / 1e6
  return String(rounded === 0 ? 0 : rounded)
}

function exactSizeKey(name: string, size: SizeTuple): string {
  return `${name}\u0000${size.type}:${canonicalNumber(size.perPack)}:${canonicalNumber(size.packCount)}`
}

/** Gate 1 over the canonical brand — the only gate a name+size key cannot prove. */
function brandAccepts(
  item: MatchableItem,
  target: IndexMatchTarget,
  cfg: MatchGateConfig
): boolean {
  return gate1Brand(item, { name: target.canonicalName, brand: target.brand }, cfg) !== 'skip'
}

/**
 * Item size evidence: the structured `unit` field only, never the raw name
 * (RumaQ contract §6.4). Fraction notation ("1/2 kg", "½ kg") is rejected
 * outright via the shared `hasFractionalSize` guard — the parser has no
 * fraction support and would scan the trailing "2 kg" — so an unprovable size
 * is no size at all rather than a guessed one.
 *
 * This tier deliberately keeps its own tuple builder (`parseSizeTuple`):
 * unlike the gates' evidence — which since #135 carries the canonical parse's
 * `(perPack, packCount)` — the index identity is built straight from the
 * structured unit and also carries range bounds, which the canonical
 * `parseUnit` shape does not expose. The shared primitive is the
 * fraction/no-evidence rule and the canonical parser wherever the shape
 * allows (gate 0/3/4).
 */
function itemSizeEvidence(unit: string | null | undefined): SizeTuple | null {
  if (hasFractionalSize(unit)) return null
  return parseSizeTuple(unit)
}

/**
 * Resolve one item against the lookup in the §6.4 order: the exact
 * size-inclusive key first, then the size-stripped name only when it is unique
 * and the item's size does not contradict the candidate. Every surviving
 * candidate still passes the local brand gate (an item whose brand field
 * contradicts the canonical brand is what the local tier refuses). Ambiguity
 * — several index products claiming the same exact key, or a non-unique
 * stripped name — drops the item instead of guessing; it then falls through to
 * the local matcher, which can found a new provisional product (§4.3).
 */
export function matchIndexProduct(
  lookup: IndexLookup,
  item: MatchableItem,
  cfg: MatchGateConfig
): IndexMatchTarget | null {
  const name = normalizeName(item.name ?? '')
  if (name.length === 0) return null
  // Only the structured unit field is item size evidence (the same field the
  // local gates compare); a size token in the raw name is deliberately not
  // re-parsed, and a fractional unit is no evidence at all — see
  // `itemSizeEvidence`. An unprovable size falls through to the local matcher.
  const size = itemSizeEvidence(item.unit)
  const tolerance = cfg.unitTolerancePct / 100

  // Tier 1 — exact size-inclusive key (+ range entries whose bounds contain
  // the item's size). A fixed-size lookup is O(1); range lists are tiny.
  if (size !== null) {
    const hits = new Map<string, IndexMatchTarget>()
    const exact = lookup.byExactSizeKey.get(exactSizeKey(name, size))
    if (exact !== undefined) hits.set(exact.productKey, exact)
    for (const target of lookup.byRangeName.get(name) ?? []) {
      // Range comparison is exact (tolerance 0): "in range" is the identity
      // claim, and a midpoint must never be invented.
      if (target.size !== null && sizeCompatible(size, target.size, 0)) {
        hits.set(target.productKey, target)
      }
    }
    // More than one product can survive the size checks when an exact key
    // and an overlapping range (or two ranges) both hit. The brand gate may
    // rule one out; if it cannot, the item is dropped, never guessed. (An
    // exact-key collision across products was already dropped at build time.)
    const compatible = [...hits.values()].filter((target) => brandAccepts(item, target, cfg))
    if (compatible.length > 1) return null
    const hit = compatible[0]
    if (hit !== undefined) return hit
    // No size-compatible exact hit: a unique stripped name may still resolve
    // the item below (its own size check decides whether it contradicts).
  }

  // Tier 2 — size-stripped name, only when it is unique across the index.
  // The size family case (several products share the stripped name) never
  // reaches this map; an item with no size cannot confirm such a family.
  const target = lookup.byStrippedName.get(name)
  if (target === undefined) return null
  // One-sided evidence cannot confirm the item (#116 §3.1): a candidate with
  // NO size evidence is not a wildcard for a sized item. This is the live
  // Fitmee mechanism — a unique sizeless canonical row resolved every size at
  // 1.0 before the local matcher could found the sized key. The rule stays
  // asymmetric on purpose: the reverse (sizeless item → unique SIZED target)
  // still resolves below, preserving Alfamart's name-only sizes. Returning
  // null hands the item to the local matcher; no review record is emitted
  // (the review enum has no size reason — #119 is the follow-up).
  if (size !== null && target.size === null) return null
  // Both sides sized: keep the existing contradiction check.
  if (size !== null && target.size !== null && !sizeCompatible(size, target.size, tolerance)) {
    return null
  }
  // Raw third-state guard (#119 review F1): a unique target can be a
  // SIZELESS-key product whose canonical NAME still carries the real size
  // (`…-220-s----`), and the item's only size can also live in its name
  // (Alfamart's `unit: null` cards). The structured-size checks above cannot
  // see either, so a sizeless item would resolve the wrong target at
  // confidence 1.0 before the local gates ever run. When both sides carry raw
  // evidence, it must agree; a raw-less sizeless item still resolves the
  // unique target, preserving the asymmetric name-only coverage rule. Null
  // falls through to the local matcher, which founds or matches its own key.
  if (!rawSizeEvidenceCompatible(item, { name: target.canonicalName }, tolerance)) return null
  return brandAccepts(item, target, cfg) ? target : null
}

/**
 * Build the size-aware lookup over `canonical` + `provisional` products. Pure;
 * exported for the matching tests. Three maps are built in one pass per
 * product: exact name+size keys, range name lists, and the unique stripped
 * names the second tier is allowed to use. Ambiguous keys are counted and
 * dropped, never guessed.
 */
export function buildIndexLookup(
  index: CanonicalIndex,
  options: BuildIndexLookupOptions = {}
): IndexLookup {
  const log = options.log ?? (() => {})
  const statusByProductKey = new Map<string, IndexProductStatus>()
  const byExactSizeKey = new Map<string, IndexMatchTarget>()
  const byRangeName = new Map<string, IndexMatchTarget[]>()
  const byStrippedName = new Map<string, IndexMatchTarget>()
  const ambiguousSizeKeys = new Set<string>()

  for (const product of index.products) {
    statusByProductKey.set(product.productKey, product.status)
  }

  const matchable = index.products.filter(
    (product): product is CanonicalProduct & { status: 'canonical' | 'provisional' } =>
      product.status !== 'needs_review'
  )

  // Every matchable product's canonical name, grouped by its stripped name.
  // A group with more than one product is a size family: its exact keys can
  // still resolve each size, but the stripped tier must stay ambiguous.
  const canonicalGroups = new Map<string, IndexMatchTarget[]>()
  for (const product of matchable) {
    const name = normalizeName(product.canonicalName)
    if (name.length === 0) continue
    const target = targetOf(product, 'canonical-name')
    const group = canonicalGroups.get(name)
    if (group) group.push(target)
    else canonicalGroups.set(name, [target])
  }

  const addSizeTarget = (name: string, target: IndexMatchTarget): void => {
    const size = target.size
    if (size === null) return
    if (size.min !== null || size.max !== null) {
      const list = byRangeName.get(name)
      if (list) list.push(target)
      else byRangeName.set(name, [target])
      return
    }
    const key = exactSizeKey(name, size)
    if (ambiguousSizeKeys.has(key)) return
    const existing = byExactSizeKey.get(key)
    if (existing === undefined) {
      byExactSizeKey.set(key, target)
    } else if (existing.productKey !== target.productKey) {
      byExactSizeKey.delete(key)
      ambiguousSizeKeys.add(key)
    }
  }

  let ambiguousNames = 0
  for (const [name, targets] of canonicalGroups) {
    const productKeys = new Set(targets.map((target) => target.productKey))
    if (productKeys.size > 1) ambiguousNames++
    else byStrippedName.set(name, targets[0]!)
    for (const target of targets) addSizeTarget(name, target)
  }

  // Approved aliases fill only unclaimed names: a canonical name (even an
  // ambiguous one) always wins over another product's alias. Aliases key
  // exactly like canonical names once claimed, so the same size rules apply.
  let aliasNames = 0
  let ambiguousAliasNames = 0
  const aliasGroups = new Map<string, IndexMatchTarget[]>()
  for (const product of matchable) {
    const target = targetOf(product, 'alias')
    for (const alias of product.aliases) {
      const name = normalizeName(alias.name)
      if (name.length === 0) continue
      if (canonicalGroups.has(name)) continue
      const group = aliasGroups.get(name)
      if (group) group.push(target)
      else aliasGroups.set(name, [target])
    }
  }
  for (const [name, targets] of aliasGroups) {
    const productKeys = new Set(targets.map((target) => target.productKey))
    if (productKeys.size > 1) {
      ambiguousAliasNames++
      continue
    }
    const target = targets[0]!
    byStrippedName.set(name, target)
    aliasNames++
    addSizeTarget(name, target)
  }

  const ambiguousKeys = ambiguousNames + ambiguousSizeKeys.size + ambiguousAliasNames
  const stats: IndexLookupStats = {
    products: index.products.length,
    matchable: matchable.length,
    names: canonicalGroups.size + aliasNames,
    exactSizeKeys: byExactSizeKey.size,
    rangeNames: byRangeName.size,
    uniqueNames: byStrippedName.size,
    ambiguousNames,
    ambiguousSizeKeys: ambiguousSizeKeys.size,
    ambiguousAliasNames,
    ambiguousKeys,
    aliasNames,
  }
  log(
    `[index] v${index.indexVersion}: ${stats.products} product(s), ` +
      `${stats.matchable} matchable, ${stats.names} lookup name(s), ` +
      `${stats.exactSizeKeys} exact-size key(s), ${stats.rangeNames} range name(s), ` +
      `${stats.uniqueNames} unique name(s), ${stats.aliasNames} approved alias key(s)` +
      (stats.ambiguousKeys > 0 ? `, ${stats.ambiguousKeys} ambiguous key(s) dropped` : '')
  )
  return { byExactSizeKey, byRangeName, byStrippedName, statusByProductKey, stats }
}
