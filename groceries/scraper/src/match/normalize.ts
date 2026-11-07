// Port of haqita scripts/matching/normalizer.py — name, unit, and brand
// normalization for product matching. All functions are pure; hot ones are
// memoized where beneficial. Ported faithfully (including the UNIT_TYPE_MAP
// suffix-scan order) so diff-tests against the Python original hold.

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

/** True if types match OR either unit is unknown (lenient for OCR noise). */
export function unitsTypeCompatible(
  u1: string | null | undefined,
  u2: string | null | undefined
): boolean {
  const t1 = unitType(u1)
  const t2 = unitType(u2)
  if (t1 === null || t2 === null) return true
  return t1 === t2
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

/** True if unit values are within tolerance (default ±15% for OCR noise). */
export function unitsValueCompatible(
  u1: string | null | undefined,
  u2: string | null | undefined,
  tolerance = 0.15
): boolean {
  const p1 = parseUnitToBase(u1)
  const p2 = parseUnitToBase(u2)
  if (p1 === null || p2 === null) return true
  if (p1.type !== p2.type) return false
  return sizeValuesCompatible(p1.value, p2.value, tolerance)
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
