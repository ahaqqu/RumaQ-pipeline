// Port of haqita scripts/matching/normalizer.py — name, unit, and brand
// normalization for product matching. All functions are pure; hot ones are
// memoized where beneficial. Ported faithfully (including the UNIT_TYPE_MAP
// suffix-scan order) so diff-tests against the Python original hold.

import type { IngestSize } from '@rumaq/contract'

import { parseUnit as parseCanonicalUnit } from '../units/parse.js'
import { hasFractionalSize } from './fraction.js'
import { rawSizeEvidenceOf } from './raw-size.js'

// Re-exported: the matcher and the canonical index share this guard, and every
// existing import goes through normalize.
export { hasFractionalSize } from './fraction.js'

// ---------------------------------------------------------------------------
// Brand normalization
// ---------------------------------------------------------------------------

export const BRAND_ALIASES: Record<string, string> = {
  lndomie: 'indomie',
  lndomi: 'indomie',
  s0sro: 'sosro',
  s0s0: 'sosro',
  'ult rajaya': 'ultrajaya',
  'ultra jaya': 'ultrajaya',
  ultrqjaya: 'ultrajaya',
}

/** Lowercase, space-stripped brand; known OCR-typos map to canonical names. */
export function normalizeBrand(brand: string | null | undefined): string {
  if (!brand) return ''
  return BRAND_ALIASES[brand.toLowerCase().trim()] ?? brand.toLowerCase().trim()
}

// ---------------------------------------------------------------------------
// Unit type detection
// ---------------------------------------------------------------------------

export type UnitType = 'weight' | 'volume' | 'count'

// A Map (not a plain object) so the suffix scan in unitType() iterates in
// insertion order exactly like Python's dict — 'bag' must hit 'bag' only
// after 'g' has had its chance, matching the original's (subtle) behavior.
export const UNIT_TYPE_MAP = new Map<string, UnitType>([
  ['g', 'weight'],
  ['gram', 'weight'],
  ['gr', 'weight'],
  ['kg', 'weight'],
  ['ml', 'volume'],
  ['l', 'volume'],
  ['liter', 'volume'],
  ['lt', 'volume'],
  ['pcs', 'count'],
  ['pack', 'count'],
  ['sachet', 'count'],
  ['bks', 'count'],
  ['bungkus', 'count'],
  ['botol', 'count'],
  ['kaleng', 'count'],
  ['pck', 'count'],
  ['pch', 'count'],
  ['tub', 'count'],
  ['box', 'count'],
  ['bag', 'count'],
  ['set', 'count'],
  ['s', 'count'],
])

export function unitType(unit: string | null | undefined): UnitType | null {
  if (!unit) return null
  const u = unit
    .toLowerCase()
    .trim()
    .replace(/[.,]+$/, '')
  const exact = UNIT_TYPE_MAP.get(u)
  if (exact) return exact
  for (const [suffix, type] of UNIT_TYPE_MAP) {
    if (u.endsWith(suffix)) return type
  }
  return null
}

// ---------------------------------------------------------------------------
// Unit value normalization
// ---------------------------------------------------------------------------

// Matches: "85 g", "1.5 L", "2 x 800 ml", "6 x 45 ml", "1100's"
const UNIT_VALUE_RE = /(\d+(?:[.,]\d+)?)\s*(?:[×xX]\s*(\d+(?:[.,]\d+)?))?\s*([a-z]+(?:'[a-z]*)?)/i

/** Parsed unit: normalized value in base units (g / ml / pieces) + its type. */
export interface ParsedUnit {
  /** Total quantity in base units: `perPack × packCount`. */
  value: number
  type: UnitType
  /**
   * Quantity of ONE pack in base units. "6 x 200 ml" → 200; a single "2 L"
   * → 2000. Kept apart from the total so a multipack can never collapse into
   * the total of a different product (RumaQ contract §6.4: `packCount` is part
   * of the identity when present).
   */
  perPack: number
  /** Packs the unit token declares: "6 x 200 ml" → 6, otherwise 1. */
  packCount: number
}

export function parseUnitToBase(unit: string | null | undefined): ParsedUnit | null {
  if (!unit) return null

  const m = UNIT_VALUE_RE.exec(unit)
  if (!m) return null

  // The regex reads "6 x 200 ml" as packCount 6 × per-pack 200; "2 L" as a
  // single 2 L pack.
  const first = Number.parseFloat(m[1]!.replace(',', '.'))
  const second = m[2] ? Number.parseFloat(m[2].replace(',', '.')) : null
  const rawUnit = m[3]!.toLowerCase()

  const type = unitType(rawUnit)
  if (type === null) return null

  // Convert to base: kg→g, L→ml. The index's own unit column is already
  // restricted to the base units, so this conversion only applies to raw
  // name/unit strings.
  const factor =
    (type === 'weight' && rawUnit === 'kg') ||
    (type === 'volume' && ['l', 'lt', 'liter'].includes(rawUnit))
      ? 1000
      : 1

  const packCount = second === null ? 1 : first
  const perPack = (second === null ? first : second) * factor
  return { value: perPack * packCount, perPack, packCount, type }
}

/**
 * Unit-normalized size identity of one entry or item (RumaQ contract §6.4).
 * All quantities are base units (g / ml / pcs); `packCount` stays explicit so
 * a 6 × 200 ml pack is not a 200 ml product. Range entries carry their
 * inclusive per-pack bounds; the midpoint is never guessed.
 */
export interface SizeTuple {
  type: UnitType
  /** Quantity of one pack in base units. */
  perPack: number
  /** Packs the size declares (1 for a single pack). */
  packCount: number
  /** Inclusive per-pack lower bound when the source declares a range. */
  min: number | null
  /** Inclusive per-pack upper bound when the source declares a range. */
  max: number | null
}

/** Build a size tuple from a raw unit/name string; null = no size evidence. */
export function parseSizeTuple(unit: string | null | undefined): SizeTuple | null {
  const parsed = parseUnitToBase(unit)
  if (parsed === null) return null
  return {
    type: parsed.type,
    perPack: parsed.perPack,
    packCount: parsed.packCount,
    min: null,
    max: null,
  }
}

/**
 * Numeric closeness with the gates' tolerance rule. Zero (or an unknown
 * value) stays lenient, exactly like the pre-existing unit-value check.
 */
export function sizeValuesCompatible(a: number, b: number, tolerance: number): boolean {
  if (a === 0 || b === 0) return true
  const ratio = Math.min(a, b) / Math.max(a, b)
  return ratio >= 1.0 - tolerance
}

/** The size-bearing slice of an item or catalogue entry. */
export interface SizeCarrier {
  name?: string | null
  unit?: string | null
}

// `hasFractionalSize` lives in ./fraction.ts so the canonical-index item guard
// and the raw detector can share it without a cycle through this module.

/**
 * The payload's canonical base unit per size type. A `Record` (not a ternary)
 * so a future `UnitType` fails to compile here instead of silently falling
 * through to `pcs`.
 */
const PAYLOAD_SIZE_UNIT: Record<UnitType, IngestSize['unit']> = {
  weight: 'g',
  volume: 'ml',
  count: 'pcs',
}

/**
 * The identity slice of a product's size as the ingest payload carries it
 * (RumaQ contract §4.2, pipeline #116). Built with the exact same
 * `parseSizeTuple` + `hasFractionalSize` pair the canonical index's item
 * evidence uses (`index-match.ts`'s `itemSizeEvidence`), so the tuple the
 * wire writes can never drift from the tuple the index tier compares.
 *
 * Source discipline: the structured `unit` field only. A size token in the
 * name is deliberately not parsed here — a name-borne size (Alfamart) keeps a
 * sizeless key, and deriving a payload size from it would contradict the key
 * exactly as design §2.4 forbids.
 *
 * Shape: `quantity` is ONE pack in the base unit, never `parseUnit`'s listed
 * total ("6 x 200 ml" is 200 ml × 6, not 1200 ml); `packCount` stays explicit
 * because it is part of the identity. `type` maps weight→`g`, volume→`ml`,
 * count→`pcs`. No range bounds: the item parser returns none (§2.4), so a
 * range-only product stays a backfill concern. `undefined` means no provable
 * size — absent unit, fraction notation ("1/2 kg") or a unit the parser cannot
 * read ("10 butir") — and the payload then omits the field entirely.
 *
 * Values the strict `ingestSizeSchema` would reject are also `undefined`
 * (review A2): one bad item fails the WHOLE payload at `assertPayloadValid`
 * and a replayed outbox line would replay that failure every night. The
 * parser is best-effort, so refuse anything that is not a provable identity —
 * non-positive or non-finite `quantity` (JSON turns Infinity into null, which
 * the schema then 400s), non-integer or `< 1` `packCount` ("2.5 x 200 ml",
 * "0 x 200 ml"), and a fractional count size ("2.5 s": half a piece is not an
 * identity).
 */
export function sizeForPayload(unit: string | null | undefined): IngestSize | undefined {
  if (hasFractionalSize(unit)) return undefined
  const tuple = parseSizeTuple(unit)
  if (tuple === null) return undefined
  if (!Number.isFinite(tuple.perPack) || tuple.perPack <= 0) return undefined
  if (!Number.isInteger(tuple.packCount) || tuple.packCount < 1) return undefined
  if (tuple.type === 'count' && !Number.isInteger(tuple.perPack)) return undefined
  return {
    quantity: tuple.perPack,
    unit: PAYLOAD_SIZE_UNIT[tuple.type],
    packCount: tuple.packCount,
  }
}

// Size evidence is pure per (unit, name) and gate 0 asks for both sides of every
// candidate pair. Memoize like normalizeName: catalogue values repeat across
// items and entries, so the canonical parse is paid once per distinct field
// pair instead of once per pair comparison.
const SIZE_EVIDENCE_CACHE_LIMIT = 4096
const sizeEvidenceCache = new Map<string, ParsedUnit | null>()

/**
 * Map the canonical parser's `{ qty, unit }` onto the gates' size shape. The
 * pack decomposition rides through when the canonical parse found an
 * `N x M unit` shape (#135): a multipack's gate evidence is
 * `(perPack, packCount)`, the same tuple the payload and the index tier
 * carry, never its flattened total.
 */
function toMatchSize(parsed: {
  qty: number
  unit: 'g' | 'ml' | 'pcs'
  perPack?: number
  packCount?: number
}): ParsedUnit {
  return {
    value: parsed.qty,
    type: parsed.unit === 'g' ? 'weight' : parsed.unit === 'ml' ? 'volume' : 'count',
    perPack: parsed.perPack ?? parsed.qty,
    packCount: parsed.packCount ?? 1,
  }
}

function sizeEvidenceKey(item: SizeCarrier): string {
  const unit = typeof item.unit === 'string' ? item.unit : ''
  const name = typeof item.name === 'string' ? item.name : ''
  return `${unit}\u0000${name}`
}

/**
 * A matchable item's size evidence: the structured `unit` when it parses,
 * otherwise a size token in its name — both read by the canonical
 * `parseUnit(unit, name)`, the same parser the publisher uses for unit prices.
 * That is deliberate: a bespoke name regex invents sizes in numeric brands
 * ("01 Gunting Stainless" → 1 g), packaging words ("10 Kapsul" → 10 L) and promo
 * text ("Beli 2 Gratis 1" → 2 pcs), and misses real ones ("PCH 2L"). The name
 * fallback keeps stores whose size lives only in the name (Alfamart:
 * `unit: null`, "FILMA Minyak Goreng Pouch 2 L") comparable.
 *
 * A fractional string is no evidence: the source is dropped before parsing, so
 * a clean unit can still be used when the name carries the fraction (and vice
 * versa).
 *
 * Null means no **readable** size evidence, which is not the same as no size:
 * a size the canonical grammar cannot read (`400 s`, `butir`, `dus`, `sachet`)
 * also yields null; pack notation can instead be read as the pack count
 * (`Pack 24 x 330 ml` → 24 pcs), hiding the per-pack volume. The matcher reads
 * that third state with `rawSizeEvidenceOf` (./raw-size.ts) and refuses a
 * both-sided disagreement in `sizeEvidenceCompatible` (issue #119); the
 * canonical parse here — and the `unitQty`/`unitPrice` published from it — is
 * deliberately unchanged. The returned object is shared with the cache: treat
 * it as read-only.
 */
export function sizeEvidenceOf(item: SizeCarrier): ParsedUnit | null {
  const key = sizeEvidenceKey(item)
  const cached = sizeEvidenceCache.get(key)
  if (cached !== undefined) return cached

  const unit = typeof item.unit === 'string' && !hasFractionalSize(item.unit) ? item.unit : ''
  const name = typeof item.name === 'string' && !hasFractionalSize(item.name) ? item.name : ''
  const parsed = parseCanonicalUnit(unit, name)
  const evidence = parsed === null ? null : toMatchSize(parsed)

  if (sizeEvidenceCache.size >= SIZE_EVIDENCE_CACHE_LIMIT) sizeEvidenceCache.clear()
  sizeEvidenceCache.set(key, evidence)
  return evidence
}

/**
 * Both-sided raw size evidence must agree (issue #119). The third state is a
 * size that is present but the canonical parser drops or flattens: `400 s` vs
 * `220 s` are both "no evidence", and `Pack 24 x 330 ml` vs `Pack 24 x 600 ml`
 * are both `24 pcs`. Two different real sizes would otherwise normalize to the
 * same tokens and auto-match at gate 3.
 *
 * Only BOTH-sided raw evidence can refuse here. One-sided raw evidence is
 * neither a wildcard nor a contradiction: #117's one-sided rule belongs to the
 * canonical evidence, and a token only one side spells (`10s` vs `10 Kapsul`)
 * must not split a pair with nothing to contradict. Two sides without any raw
 * size token stay compatible. The pack count is part of the identity, like the
 * canonical-index tuple, and the per-pack quantity uses the gates' tolerance.
 */
export function rawSizeEvidenceCompatible(
  a: SizeCarrier,
  b: SizeCarrier,
  tolerance = 0.15
): boolean {
  const r1 = rawSizeEvidenceOf(a)
  const r2 = rawSizeEvidenceOf(b)
  if (r1 === null || r2 === null) return true
  if (r1.unit !== r2.unit) return false
  if (r1.packCount !== r2.packCount) return false
  return sizeValuesCompatible(r1.perPack, r2.perPack, tolerance)
}

/**
 * True when two items can share a size identity.
 *
 * One-sided canonical evidence is INCOMPATIBLE, not a wildcard (issue #108): a
 * sizeless or stale entry cannot auto-match a sized item, and — since #135's
 * RC2 scope — the embedding-ambiguous band refuses such a pair too, so no
 * verifier verdict can attach it either. A guard rejection emits no review
 * record — the split appears as a solo/new entry in the run report and the
 * catalogue diff. A pair with NO readable size evidence on either side stays
 * compatible — there is nothing to contradict, and the gates must not break
 * legitimate sizeless listings. Both names and structured units count as
 * evidence, so Alfamart's name-borne sizes still match a sized unit from
 * another store.
 *
 * The comparison is the §6.4 tuple: same unit type, same pack count, and
 * per-pack values within tolerance (#135, audit S1 — the gate evidence used to
 * flatten "6 x 200 ml" to its 1200 ml total, so a multipack could match a
 * plain 1200 ml listing while the payload carried `{quantity: 200,
 * packCount: 6}`). One identity for gates, index and payload.
 *
 * The raw third state (issue #119) is checked on top of that: when BOTH sides
 * carry a raw size `parseUnit` drops or flattens and the two disagree, the pair
 * is incompatible even though the canonical parse says "no evidence" or "same
 * pcs". A pair refused here never auto-matches; gate 3 passes and gate 4's
 * 0.8+ branch returns `no_match`, so the item founds its own key.
 */
export function sizeEvidenceCompatible(a: SizeCarrier, b: SizeCarrier, tolerance = 0.15): boolean {
  const p1 = sizeEvidenceOf(a)
  const p2 = sizeEvidenceOf(b)
  const canonical =
    p1 === null || p2 === null
      ? p1 === null && p2 === null
      : p1.type === p2.type &&
        p1.packCount === p2.packCount &&
        sizeValuesCompatible(p1.perPack, p2.perPack, tolerance)
  if (!canonical) return false
  return rawSizeEvidenceCompatible(a, b, tolerance)
}

/**
 * True if `perPack` falls inside the target's declared inclusive range. A
 * missing bound is open-ended. `tolerance` widens the bounds by that fraction
 * (the gate's OCR-noise allowance); the exact-size tier uses 0.
 */
export function perPackInRange(
  perPack: number,
  min: number | null,
  max: number | null,
  tolerance = 0
): boolean {
  // Relative epsilon only absorbs float representation noise (e.g. a value
  // computed as 1.1 × 1000), never a real out-of-range size.
  const lower = min === null ? Number.NEGATIVE_INFINITY : min * (1 - tolerance)
  const upper = max === null ? Number.POSITIVE_INFINITY : max * (1 + tolerance)
  const lowerEps = Number.isFinite(lower) ? Math.abs(lower) * 1e-9 : 0
  const upperEps = Number.isFinite(upper) ? Math.abs(upper) * 1e-9 : 0
  return perPack + lowerEps >= lower && perPack - upperEps <= upper
}

/**
 * True when the item's size can be the same identity as the target's size:
 * same unit type, same pack count (packCount is part of the identity), and a
 * compatible quantity — inside the target's range when it declares one,
 * otherwise within the configured tolerance. A range is never collapsed to a
 * midpoint. Target sizes without a range never match via a different
 * pack count or unit type.
 */
export function sizeCompatible(item: SizeTuple, target: SizeTuple, tolerance: number): boolean {
  if (item.type !== target.type) return false
  if (item.packCount !== target.packCount) return false
  if (target.min !== null || target.max !== null) {
    return perPackInRange(item.perPack, target.min, target.max, tolerance)
  }
  return sizeValuesCompatible(item.perPack, target.perPack, tolerance)
}

// ---------------------------------------------------------------------------
// Name normalization
// ---------------------------------------------------------------------------

// Strips unit-like tokens from product names so they don't interfere with
// matching. \p{L}\p{N} mirrors Python's unicode-aware \w for Indonesian names.
const UNIT_TOKEN_RE =
  /\b\d+(?:[.,]\d+)?\s*(?:[×xX]\s*\d+(?:[.,]\d+)?\s*)?(?:kg|g|gram|ml|l|liter|lt|pcs|pack|sachet|bks|bungkus|botol|kaleng|pck|pch|tub|box|bag|set|s)\b/gi

const normalizeNameCache = new Map<string, string>()

export function normalizeName(name: string): string {
  const cached = normalizeNameCache.get(name)
  if (cached !== undefined) return cached
  let n = name.toLowerCase()
  n = n.replace(UNIT_TOKEN_RE, '')
  n = n.replace(/[^\p{L}\p{N}_\s]/gu, ' ')
  n = n.replace(/\s+/g, ' ').trim()
  if (normalizeNameCache.size >= 2048) normalizeNameCache.clear()
  normalizeNameCache.set(name, n)
  return n
}

/** Order-independent token set for exact matching. */
export function canonicalTokens(name: string): Set<string> {
  return new Set(
    normalizeName(name)
      .split(' ')
      .filter((t) => t.length > 0)
  )
}

/** Jaccard similarity on token sets. Returns 0.0–1.0. */
export function tokenOverlap(nameA: string, nameB: string): number {
  const a = canonicalTokens(nameA)
  const b = canonicalTokens(nameB)
  if (a.size === 0 && b.size === 0) return 1.0
  if (a.size === 0 || b.size === 0) return 0.0
  let intersection = 0
  for (const token of a) if (b.has(token)) intersection++
  return intersection / (a.size + b.size - intersection)
}
