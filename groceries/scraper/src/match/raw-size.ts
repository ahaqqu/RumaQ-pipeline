// Raw size evidence — the matcher's third size state (issue #119).
//
// `parseUnit` stays the canonical publisher: `unitQty` / `unitPrice` are
// derived from its `{ qty, unit }`, so this module never feeds them and no
// published number moves. The matcher, however, needs a stricter read of
// *identity* than "the canonical grammar found nothing": a real size can be
// present in the listing and still be dropped by the parser's unit table
// (`400 s`, `30 butir`, `1 dus`, `10 sachet`) or flattened by its leftmost
// scan (`Pack 24 x 330 ml` → `24 pcs`, the per-pack volume lost). Two such
// listings then normalize to the same tokens — `normalizeName` strips the
// token — and gate 3 can auto-attach different real sizes at confidence 1.0,
// or the canonical index's unique stripped-name tier can resolve the wrong
// target before the gates ever run.
//
// This detector only ever REFUSES a pair the canonical evidence already
// allows (see `rawSizeEvidenceCompatible` in normalize.ts, applied by gates 3
// and 4 and by the canonical index's stripped tier): one side alone is
// not evidence enough to refuse (the #117 one-sided rule stays canonical-only,
// and a token only one side spells must not split a sizeless pair), and
// nothing here can turn a refused pair into a match. It is deliberately
// narrow:
//
//   - count tokens the canonical UNIT_TABLE does not carry: `N s` (the tissue
//     sheet count), `N sheets` / `N sheet` / `N lembar`, and the packaging
//     counts `butir`, `dus`, `sachet`, `renceng`, `karton`, `pack`;
//   - the `N x M unit` pack shape, whose per-pack quantity the canonical scan
//     flattens when a `Pack N` prefix wins the leftmost match.
//
// Mass/volume tokens (`100 g`, `2 L`) are already read by `parseUnit`; leaving
// them out keeps this a third-state detector rather than a second parser. A
// bare `pack N` prefix is likewise already canonical (`PACK_RE`), so only the
// `N pack` suffix is repeated here. A fractional source (`1/2 dus`, `3/4 s`,
// `1/2 x 200 g`) is NO evidence, the same rule as `sizeEvidenceOf` and the
// canonical-index item guard: the parser would read the trailing "2" as a
// count, so a fraction must not create a refusal the pre-#119 rule did not
// have.
//
// Like the canonical size evidence, the result is memoized by `(unit, name)`:
// gates 3 and 4 ask for the same catalogue values across items and entries.

import { hasFractionalSize } from './fraction.js'

export type RawSizeUnit = 'g' | 'ml' | 'pcs'

/** The size-bearing slice of an item or catalogue entry. */
export interface RawSizeCarrier {
  name?: string | null
  unit?: string | null
}

export interface RawSizeEvidence {
  /** Base unit of `perPack`: grams, milliliters, or pieces. */
  unit: RawSizeUnit
  /** Quantity of ONE pack in base units. */
  perPack: number
  /** Packs the raw notation declares: `N` for `N x M unit`, else 1. */
  packCount: number
}

// Number literal shared by both patterns: integers and one decimal separator.
const NUM = String.raw`\d+(?:[.,]\d+)?`

// `N x M unit` pack notation. The unit alternation mirrors the canonical
// parser's table (longest tokens first) but the shape is read as a pack
// identity — per-pack M, pack count N — not as the canonical total. The
// lookbehind keeps a decimal's tail ("1.5") from starting a match.
const PACK_UNIT_TABLE: Record<string, { unit: RawSizeUnit; scale: number }> = {
  kg: { unit: 'g', scale: 1000 },
  klg: { unit: 'g', scale: 1000 },
  grms: { unit: 'g', scale: 1 },
  gram: { unit: 'g', scale: 1 },
  gr: { unit: 'g', scale: 1 },
  g: { unit: 'g', scale: 1 },
  ml: { unit: 'ml', scale: 1 },
  ltr: { unit: 'ml', scale: 1000 },
  liter: { unit: 'ml', scale: 1000 },
  l: { unit: 'ml', scale: 1000 },
  pcs: { unit: 'pcs', scale: 1 },
  pc: { unit: 'pcs', scale: 1 },
  buah: { unit: 'pcs', scale: 1 },
  btg: { unit: 'pcs', scale: 1 },
  batang: { unit: 'pcs', scale: 1 },
}
const PACK_UNIT_ALT = Object.keys(PACK_UNIT_TABLE).join('|')
const PACK_RE = new RegExp(
  `(?<![\\d.,])(${NUM})\\s*[x×]\\s*(${NUM})\\s*(${PACK_UNIT_ALT})\\b`,
  'gi'
)

// Count tokens `parseUnit` drops. `sheets?` must precede `s` so the alternation
// does not try the single-letter token first; `s` itself needs a word boundary
// after it, which is what keeps "1100's" and a decimal tail out.
const COUNT_RE =
  /(?<![\d.,])(\d+(?:[.,]\d+)?)\s*(sheets?|lembar|butir|dus|sachet|renceng|karton|pack|s)\b/gi

// The canonical parser's scan window (units/parse.ts MAX_SCAN): the quantity
// patterns backtrack digit runs, and product names are untrusted OCR text, so a
// pathological all-digit name must not degrade quadratically here either. A raw
// token past the window is ignored exactly like a canonical one.
const MAX_SCAN = 1024

// A quantity is usable when it is finite, positive and not a leading-zero
// model number ("0562"): the same rule the canonical parser applies OUTSIDE
// the `N x M unit` shape. Inside the shape both operands are quantities by
// construction, so a zero-padded count is padding noise, not a model number —
// packQty strips it before usableQty, exactly like units/parse.ts (#145).
function usableQty(raw: string): number | null {
  if (/^0\d/.test(raw)) return null
  const qty = Number.parseFloat(raw.replace(',', '.'))
  return Number.isFinite(qty) && qty > 0 ? qty : null
}

function packQty(raw: string): number | null {
  return usableQty(raw.replace(/^0+(?=\d)/, ''))
}

/** First usable `N x M unit` pack identity in one field. */
function packEvidence(text: string): RawSizeEvidence | null {
  for (const m of text.matchAll(PACK_RE)) {
    const packs = packQty(m[1]!)
    const perPack = packQty(m[2]!)
    if (packs === null || perPack === null) continue
    const entry = PACK_UNIT_TABLE[m[3]!.toLowerCase()]!
    return { unit: entry.unit, perPack: perPack * entry.scale, packCount: packs }
  }
  return null
}

/** First usable `N <count token>` in one field. */
function countEvidence(text: string): RawSizeEvidence | null {
  for (const m of text.matchAll(COUNT_RE)) {
    const qty = usableQty(m[1]!)
    if (qty === null) continue
    return { unit: 'pcs', perPack: qty, packCount: 1 }
  }
  return null
}

function field(value: string | null | undefined): string {
  // A fractional source carries no provable size: `parseUnit` would scan the
  // trailing "2" in "1/2 dus", and so would the patterns below. Dropping only
  // the fractional field still lets a clean other field carry evidence, like
  // `sizeEvidenceOf`.
  if (typeof value !== 'string' || hasFractionalSize(value)) return ''
  return value.slice(0, MAX_SCAN)
}

// Raw evidence is pure per (unit, name) and gates 3/4 ask for the same
// catalogue values across items and entries; memoize it like the canonical
// `sizeEvidenceOf` (bounded, cleared on overflow). The result is shared: treat
// it as read-only.
const RAW_SIZE_CACHE_LIMIT = 4096
const rawSizeCache = new Map<string, RawSizeEvidence | null>()

/**
 * Read the raw size evidence `parseUnit` drops or flattens. An explicit
 * `N x M unit` pack identity wins over a bare count token in either field,
 * because it is the only shape that carries a per-pack quantity; otherwise
 * the structured `unit` field is authoritative (like `parseUnit`) and the name
 * is the fallback. A fractional field is skipped entirely.
 *
 * One evidence token per side is returned, chosen by that precedence — the
 * tokens a side carries are not intersected. A listing with two different raw
 * counts (`unit: "10 pack"`, name `400 s`) is therefore read as the unit token;
 * the second count is not compared (pinned as a documented limitation in the
 * tests). Ambiguous multi-token listings are rare and refusing on a partial
 * read would be the wrong direction.
 *
 * Null means no raw evidence; it never means "this pair is compatible". The
 * caller in normalize.ts only refuses when BOTH sides carry raw evidence.
 */
export function rawSizeEvidenceOf(item: RawSizeCarrier): RawSizeEvidence | null {
  const unitField = field(item.unit)
  const nameField = field(item.name)
  const key = `${unitField}\u0000${nameField}`
  const cached = rawSizeCache.get(key)
  if (cached !== undefined) return cached

  const pack = packEvidence(unitField) ?? packEvidence(nameField)
  const evidence = pack ?? countEvidence(unitField) ?? countEvidence(nameField)

  if (rawSizeCache.size >= RAW_SIZE_CACHE_LIMIT) rawSizeCache.clear()
  rawSizeCache.set(key, evidence)
  return evidence
}
