// The unit-qty totalization seam (C-3 of the 2026-11-18 OCR QA, pipeline
// issue #160). `parseUnit` is the canonical publisher and stays untouched:
// its leftmost scan reads ONE quantity, and on an X+Y bonus pack that one
// quantity is the BONUS SLICE — "GLADE … 70+5g bag" publishes unit_qty = 5 g
// on the full-pack price, so unit_price is 2.000.000/kg instead of
// ≈133.333/kg. The same corruption hit STELLA 350+50ml (50 ml), HIT
// 600/600+50ml (50 ml) and the carton-priced rows (the guard below).
// `price` was never wrong; only unit-price sorting is garbage for every
// X+Y pack.
//
// This seam is what buildPayload reads instead of the bare `parseUnit`
// result. It returns the canonical parse unless the item's own text proves a
// TOTAL quantity the canonical scan missed:
//
//  1. plus-split — a mass/volume `A+B unit` token ("70+5g", "350+50ml klg",
//     "600/600+50ml"): the two parts of ONE pack share the trailing unit, so
//     the total is A+B. Field-first, name-fallback (the canonical
//     precedence): the split is read from the structured unit field when it
//     carries one, and from the name only when the field proves no
//     mass/volume size (no parse, or a count) — a clean field parse is never
//     replaced by a name-borne token. Bonus grams printed after the base
//     size are part of what the customer buys; count units ("3+1 pcs") are
//     deliberately excluded — a plus-shaped COUNT is a buy-N-get-N mechanic,
//     not a size.
//  2. isi-karton — a karton marker plus a unit-less "isi N" plus a separate
//     per-pack mass/volume size ("330ML, KARTON ISI : 24 BTL"): the price
//     basis is the carton, so the total is N × per-pack. With both a total
//     and a per-pack size printed, the SMALLEST token is the per-pack (a
//     total is never smaller than one pack); a single token stays ambiguous
//     (total or per-pack — see the rule body) and is multiplied as-is, with
//     the monitoring sample surfacing the decision. The `N x M unit`
//     multipack shape is left entirely to the canonical parser (it already
//     publishes the listed total there) and is never multiplied again.
//  3. bulk-basis-null — the guard. A promo label marking the price basis as
//     bulk carton ("maks. 4 krt") on an item whose only size is a per-pack
//     mass/volume: the tile sells a carton but no field says how much one
//     holds (the QA's INDOMIE karton: price 111.900, unit 69 GR, no isi count
//     anywhere). No total can be parsed confidently, so unit_qty is nulled —
//     a missing unit price beats a corrupt one.
//
// Everything else passes through unchanged, so the correct single-quantity
// path is byte-identical. The audit record (null on the pass-through path)
// is the QA trail: the monitoring block derives it from the same staged
// products (status-only, never the publish payload), so the split a run
// rebased stays discoverable without a re-run.
//
// Matcher evidence deliberately does NOT go through this module: the gates'
// size identity (normalize.ts / units/parse.ts) stays the canonical per-pack
// read, and a matched key's unit segment must keep meaning what it meant
// when the pair was gated.

import {
  MASS_VOLUME_UNIT_TABLE,
  parseUnit,
  type CanonicalUnit,
  type ParsedUnit,
} from '../units/parse.js'

export type UnitTotalRule = 'plus-split' | 'isi-karton' | 'bulk-basis-null'

/** One seam decision that REPLACED (or nulled) the canonical unit_qty. */
export interface UnitTotalAudit {
  rule: UnitTotalRule
  /** The raw token (or promo label) the decision came from. */
  from: string
  /** The canonical parse the seam replaced — what would have published. */
  canonicalQty: number | null
  canonicalUnit: CanonicalUnit | null
  /** The published total, null when the guard nulled the unit_qty. */
  qty: number | null
  unit: CanonicalUnit | null
}

// Number literal: integers and one decimal separator, as everywhere else.
const NUM = String.raw`\d+(?:[.,]\d+)?`

// Mass/volume unit tokens — the canonical parser's own table (units/parse.ts
// exports it; one source for the grammar, two readers). Count units are
// deliberately absent from the seam's patterns: a plus-shaped count is a
// promo mechanic, and an isi count without a size is already the canonical
// "isi N → N pcs".
const MASS_VOLUME_TABLE = MASS_VOLUME_UNIT_TABLE
const MASS_VOLUME_ALT = Object.keys(MASS_VOLUME_TABLE).join('|')
const MASS_VOLUME_UNITS: ReadonlySet<CanonicalUnit> = new Set(['g', 'ml'])

// `A+B unit` — one pack whose printed size is base + bonus. The lookbehind
// keeps a decimal's tail ("1.5") from starting a match; `+` never appears
// inside the canonical `N x M` shape, so the two grammars cannot collide.
const PLUS_RE = new RegExp(
  `(?<![\\d.,])(${NUM})\\s*\\+\\s*(${NUM})\\s*(${MASS_VOLUME_ALT})\\b`,
  'gi'
)

// The canonical multipack shape: present → the canonical parse already
// carries the listed total and this seam stands down (rule 2 must not
// multiply it, rule 3 must not null it). Any unit family counts — "38 x 200
// ml - Karton" and "isi 12 x 390 G" are the same stand-down.
const NX_M_RE = new RegExp(
  `(${NUM})\\s*[x×]\\s*(${NUM})\\s*(${MASS_VOLUME_ALT}|pcs|pc|buah|btg|batang)\\b`,
  'i'
)

// Unit-less "isi N" — the count form. The canonical parser's own ISI shape
// (`\bisi\b[\s:.]*N(?:\s*unit)?`): an isi WITH its unit ("isi 400gr") is a
// direct size the canonical parser reads, so the code checks which half
// matched instead of guessing with a lookahead a digit can backtrack around.
const ISI_SHAPE_RE = new RegExp(
  `\\bisi\\b[\\s:.]*(${NUM})(?:\\s*(${MASS_VOLUME_ALT}|pcs|pc|buah|btg|batang))?\\b`,
  'i'
)

// A per-pack mass/volume quantity — the multiplier's other operand
// ("330ML, KARTON ISI : 24 BTL" → 24 × 330 ml). The extra lookbehind keeps a
// fraction's trailing number from becoming the operand ("1/2 kg" is never
// "2 kg"): the canonical parser does not guard fractions, so the seam must.
const PLAIN_MV_RE = new RegExp(`(?<![\\d.,/])(${NUM})\\s*(${MASS_VOLUME_ALT})\\b`, 'gi')

// Bulk-carton markers on the item's own fields. `ktn` is the abbreviated
// karton on grosir listings; "dus" is deliberately absent (not in the QA
// evidence, and box-shaped ambiguity is exactly what the guard must not
// guess at).
const BULK_MARKER_RE = /\b(?:karton|ktn)\b/i

// The promo label that marks the PRICE BASIS as bulk carton — a purchase
// limit denominated in kartons ("maks. 4 krt") implies the printed price is
// per karton. The NAME is never scanned for this: "karton" in a name is
// usually the drink carton the product IS ("Ultra Milk … Karton 250 ml"),
// and nulling those would discard correct unit prices.
const BULK_PROMO_RE = /\b(?:krt|karton)\b/i

function parseQty(raw: string): number {
  return Number.parseFloat(raw.replace(',', '.'))
}

/**
 * The item's scannable fields, verbatim — the same text the canonical
 * parser scans (unit first, then name). Fraction notation is NOT dropped
 * here even though it is no evidence elsewhere (sizeEvidenceOf, the
 * canonical-index item guard): this seam exists to fix what the canonical
 * parser PUBLISHES, and the canonical parser scans fractional fields as-is
 * — the "600/600+50ml" slash-variant lists are exactly such sources. The
 * fraction-shaped misreads the guard exists for are kept out at the operand
 * level instead (the extra lookbehind in PLAIN_MV_RE).
 */
function scannableFields(
  unit: string | null | undefined,
  name: string | null | undefined
): string[] {
  return [
    typeof unit === 'string' && unit.trim().length > 0 ? unit : '',
    typeof name === 'string' && name.trim().length > 0 ? name : '',
  ]
}

/**
 * The unit-qty the payload publishes for one item: the canonical parse,
 * rebased on the TOTAL quantity when the item's own text proves one, or
 * null when the price basis provably outruns the size and no total can be
 * parsed confidently. Pure; `audit` is null exactly when the canonical
 * parse passed through untouched.
 */
export function unitTotalOf(
  unit: string | null | undefined,
  name: string | null | undefined,
  promo: readonly (string | null | undefined)[] | null | undefined
): { parsed: ParsedUnit | null; audit: UnitTotalAudit | null } {
  // parseUnit's own signature (unit: string | null, name: string) — the
  // seam accepts undefined on both and normalizes, so callers cannot feed a
  // default that drifts from the canonical parser's.
  const canonical = parseUnit(
    typeof unit === 'string' ? unit : null,
    typeof name === 'string' ? name : ''
  )
  const canonicalAudit = {
    canonicalQty: canonical?.qty ?? null,
    canonicalUnit: canonical?.unit ?? null,
  }

  // Rule 1 — plus-split. The canonical precedence (units/parse.ts): the
  // split is read from the structured UNIT FIELD when it carries one, and
  // the NAME is consulted only when the field proves no mass/volume size of
  // its own — no parse at all, or a count (a "pcs"/"2 PCS" field says
  // nothing about grams, so a name-borne "70+5g" is then the only size
  // source). A clean field parse ("500 ml") is therefore never replaced by
  // a name-borne token: without a split in the field, the canonical parse
  // passes through byte-identical. Within one field the first USABLE token
  // wins, like the canonical scan's `consider` walking past matches that
  // carry no quantity.
  const [unitField, nameField] = scannableFields(unit, name)
  const scanPlus = (text: string): { parsed: ParsedUnit; audit: UnitTotalAudit } | null => {
    for (const detail of text.matchAll(PLUS_RE)) {
      const a = parseQty(detail[1]!)
      const b = parseQty(detail[2]!)
      const entry = MASS_VOLUME_TABLE[detail[3]!.toLowerCase()]!
      const total = Number.isFinite(a) && Number.isFinite(b) ? (a + b) * entry.scale : NaN
      if (!Number.isFinite(total) || total <= 0) continue
      return {
        parsed: { qty: total, unit: entry.unit },
        audit: {
          rule: 'plus-split',
          from: detail[0].trim(),
          ...canonicalAudit,
          qty: total,
          unit: entry.unit,
        },
      }
    }
    return null
  }
  const plusInField = scanPlus(unitField)
  if (plusInField !== null) return plusInField
  // The field-only parse decides the name fallback — the same read the
  // canonical parser makes before it ever looks at the name.
  const fieldOnly = parseUnit(unitField.length > 0 ? unitField : null, '')
  if (fieldOnly === null || fieldOnly.unit === 'pcs') {
    const plusInName = scanPlus(nameField)
    if (plusInName !== null) return plusInName
  }

  // Rule 2 — isi-karton. Needs all three facts on the item's own fields: a
  // karton marker, a unit-less isi count, and a per-pack mass/volume size.
  // The combined text is the domain because the carton description routinely
  // splits across the unit field and the name ("330ML" + "KARTON ISI : 24 BTL").
  const combined = `${unitField}\n${nameField}`
  if (BULK_MARKER_RE.test(combined) && !NX_M_RE.test(combined)) {
    const isi = combined.match(ISI_SHAPE_RE)
    const isiQty = isi !== null ? parseQty(isi[1]!) : NaN
    // An isi with its OWN unit ("isi 400gr") is a direct size — the
    // canonical parser already publishes it; the count form multiplies.
    const isiIsCount = isi !== null && isi[2] === undefined
    if (isiIsCount && Number.isFinite(isiQty) && isiQty > 0) {
      // Per-pack operand selection: with BOTH a net-weight total and a
      // per-pack size printed ("KARTON ISI 12 BTL 1656 GR 69GR per botol"),
      // the SMALLEST token is provably the per-pack — a total can never be
      // smaller than one pack when the pack count is ≥ 1 — so match POSITION
      // never decides between them. A SINGLE mass/volume token stays
      // ambiguous: it may be the printed karton total ("ISI 24 BTL 1656 GR"
      // is 1656 g total, not 24 × 1656) or the per-pack size ("ISI 24 BTL
      // 69GR" is 69 g per pack), and this seam never divides — it multiplies
      // the one token it has and lets the monitoring sample surface the
      // decision rather than guess. No QA-evidenced listing carries the
      // single-total form today.
      let best: { base: number; unit: CanonicalUnit; token: string } | null = null
      for (const m of combined.matchAll(PLAIN_MV_RE)) {
        const perPack = parseQty(m[1]!)
        if (!Number.isFinite(perPack) || perPack <= 0) continue
        const entry = MASS_VOLUME_TABLE[m[2]!.toLowerCase()]!
        const base = perPack * entry.scale
        if (!Number.isFinite(base) || base <= 0) continue
        if (best === null || base < best.base) best = { base, unit: entry.unit, token: m[0].trim() }
      }
      if (best !== null) {
        const total = isiQty * best.base
        if (Number.isFinite(total) && total > 0) {
          return {
            parsed: { qty: total, unit: best.unit },
            audit: {
              rule: 'isi-karton',
              from: `${isi[0].trim()} × ${best.token}`,
              ...canonicalAudit,
              qty: total,
              unit: best.unit,
            },
          }
        }
      }
    }
  }

  // Rule 3 — the guard. A promo label says the price basis is a bulk carton,
  // the canonical parse stayed a per-pack mass/volume, and no rule above
  // proved a total: publish no unit_qty rather than the per-pack basis on a
  // karton price.
  const bulkLabel = (promo ?? []).find(
    (label) => typeof label === 'string' && BULK_PROMO_RE.test(label)
  )
  if (
    typeof bulkLabel === 'string' &&
    canonical !== null &&
    MASS_VOLUME_UNITS.has(canonical.unit) &&
    (canonical.packCount === undefined || canonical.packCount === 1)
  ) {
    return {
      parsed: null,
      audit: {
        rule: 'bulk-basis-null',
        from: bulkLabel,
        ...canonicalAudit,
        qty: null,
        unit: null,
      },
    }
  }

  return { parsed: canonical, audit: null }
}
