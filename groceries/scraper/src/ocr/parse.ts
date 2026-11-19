// Pure OCR-output processing — port of haqita scripts/ocr/ocr_processor.py.
// No transport imports here so parsing/validation is testable without network
// (the one import is match/promo.js, equally pure: QA-01's date-qualified
// price selection reuses the period parsing seam instead of re-parsing dates).

import { selectDatedPrice } from '../match/promo.js'

export interface RawOcrItem {
  name?: string | null
  brand?: string | null
  unit?: string | null
  price?: number | string | null
  /**
   * Issue #367: the strikethrough/original price the model emits when the
   * source shows one. Model-controlled output (unlike priceFromDom below) —
   * it flows through parseOcrJson untouched and sanitize in validateProduct.
   */
  originalPrice?: number | string | null
  /**
   * The printed Rupiah string exactly as it appears on the tile ("Rp 6.550"),
   * as the model reports it (OCR prompt lab verdict, docs/OCR-LAB-VERDICT.md
   * §5.2). REVIEW TRAIL, NOT TRUTH: validateProduct only proves the row agrees
   * with its OWN quote — a consistently misread tile passes that check. It is
   * the string that makes a published price auditable against the page and a
   * cheap reject path for digit/parse slips, never a correctness proof. The
   * prompt asks for this field since the OCR prompt lab verdict; rows from the
   * older prompt simply omit it, which is "not measured", not a mismatch.
   */
  priceText?: string | number | null
  /**
   * Issue #627 (part 2): the member/app/loyalty price the model emits when a
   * tile prints one beside the shelf price. Model-controlled output: it flows
   * through parseOcrJson untouched and is sanitized in validateProduct (null
   * when absent or unusable). The contract carries it additively and the
   * backend compares on the lower of member and shelf — the pipeline never
   * substitutes it for `price` at the source.
   */
  memberPrice?: number | string | null
  /**
   * Set by the catalog stores (issue #363): the price comes from the site's
   * rendered card text, not OCR, so the OCR digit-misread bounds (MAX_PRICE)
   * do not apply — a genuine premium SKU above 1M IDR validates.
   */
  priceFromDom?: boolean
  promo?: unknown
  period?: string | null
}

export interface OcrItem {
  name: string
  brand: string | null
  unit: string | null
  price: number
  /** Issue #627 (part 2): the printed member/app price, null when absent. */
  memberPrice: number | null
  originalPrice: number | null
  promo: string[] | null
  period: string | null
  ocrRawPrice: string
}

/** Strip markdown fences and extract the JSON array from a model response. */
export function parseOcrJson(rawText: string): RawOcrItem[] {
  const clean = rawText
    .trim()
    .replace(/^```[a-z]*\s*/gm, '')
    .replace(/\s*```$/gm, '')
  const match = /\[[\s\S]*\]/.exec(clean)
  if (!match) {
    throw new Error(`No JSON array found in OCR response: ${clean.slice(0, 200)}`)
  }
  const items = JSON.parse(match[0]) as RawOcrItem[]
  // Review A1 (PR #366): priceFromDom is set by the catalog adaptation only
  // (pipeline.ts catalogItemToRaw). The OCR path parses MODEL output here, so
  // a hallucinated flag must not survive — it would let the OCR path waive
  // its own MAX_PRICE misread guard. originalPrice (issue #367) and
  // memberPrice (issue #627 part 2) are model-controlled too but must FLOW
  // THROUGH — they are the measured fields, sanitized downstream in
  // validateProduct.
  for (const item of items) delete item.priceFromDom
  return items
}

const MIN_PRICE = 100
const MAX_PRICE = 1_000_000

/**
 * Normalize a price string to integer IDR (haqita clean_price) with NO range
 * bounds — pure parsing, shared by the OCR path and the DOM-priced catalog
 * path (issue #363). Bounds are applied by the callers that own them.
 */
export function parseIdrValue(raw: number | string | null | undefined): number | null {
  if (raw === null || raw === undefined) return null
  let s = String(raw)
    .replace(/[Rr][Pp]\.?\s*/g, '')
    .trim()
  s = s.replace(/(\d)\.(\d{3})(?!\d)/g, '$1$2')
  s = s.replace(/,/g, '').replace(/ /g, '').replace(/\./g, '')
  const value = Number.parseFloat(s)
  if (!Number.isFinite(value)) return null
  return Math.trunc(value)
}

// Common OCR corruptions of unit strings (haqita _UNIT_CORRECTIONS). The
// standalone-l rule is refined vs haqita: "l g" (misread 1) becomes "1 g",
// but a genuine liter after a number — "1 L" — is left alone, per the
// ingest contract example in docs/plan/haqita-integration.md §5.2.
const UNIT_CORRECTIONS: [RegExp, string][] = [
  [/\bSg\b/gi, '5g'],
  [/\bBg\b/gi, '8g'],
  [/\bIOO\b/gi, '100'],
  [/\bI00\b/gi, '100'],
  [/\bS00\b/gi, '500'],
  [/\bSOO\b/gi, '500'],
  [/(?<!\d\s?)\bl\b/gi, '1'],
]

export function cleanUnit(raw: string | null | undefined): string | null {
  if (!raw) return null
  let s = raw.trim()
  for (const [pattern, replacement] of UNIT_CORRECTIONS) {
    s = s.replace(pattern, replacement)
  }
  return s.length > 0 ? s : null
}

/** Normalize the model's promo field to a list of strings or null. */
export function normalizePromo(promo: unknown): string[] | null {
  if (!promo) return null
  if (Array.isArray(promo)) {
    const result = promo
      .filter((p) => p !== null && p !== undefined)
      .map((p) => String(p).trim())
      .filter((p) => p.length > 0)
    return result.length > 0 ? result : null
  }
  const single = String(promo).trim()
  return single.length > 0 ? [single] : null
}

export type ValidatedProduct = OcrItem & { imageSource: string }

// ---------------------------------------------------------------------------
// Reject reasons (issue #373 review item 4)
// ---------------------------------------------------------------------------

/**
 * The known `validateProduct` reject reasons. `banner_like` is its own bucket
 * (issue #373 review item 3): it is an identity defect and must never hide
 * inside `price_missing` again. `price_text_mismatch` (OCR prompt lab verdict
 * §5.2) is its own bucket for the same reason: a price that disagrees with the
 * string it quotes is a grounding defect, not a parse slip. The monitoring
 * block, the run report's histogram and the OCR lab all read this ONE list, so
 * a new reason cannot be counted in one place and forgotten in another.
 *
 * `bblm_tier_pricing` (issue #25, §11.3) is the first PLUGIN-level entry: it
 * never flows through validateProduct — a Beli-Banyak-Lebih-Murah record has a
 * name and a number, so validation would pass it — it arrives via
 * FetchContext.recordReject from the plugin instead (status.json-only
 * vocabulary; the run report's rejectedItems is a capped free-text array and
 * the warning channel carries the human sentence).
 *
 * `member_pair_missing` and `price_date_mismatch` (QA-04/C-1 and QA-01 of the
 * 2026-11-18 OCR QA, pipeline issue #160) are price-semantics rejects: a tile
 * whose membership badge went unpaired (the shelf price replaced by the
 * member price, no way to tell) and a tile whose only price is a one-day
 * price for a different observation date both fail closed here instead of
 * publishing a wrong number.
 *
 * `tile_unextracted` (OCR QA 2026-11-18, QA-05) is the second such entry: the
 * per-page recall accounting counts printed price strings in a page's OCR
 * output, and every tile that leaves neither a validated product nor a reject
 * is the under-extraction the QA run proved invisible (13 confirmed misses
 * with `itemsRejected = 0`). The pipeline's recall reconciliation bumps it —
 * validateProduct never does.
 */
export const REJECT_REASONS = [
  'name_too_short',
  'price_missing',
  'price_invalid',
  'banner_like',
  'price_text_mismatch',
  'bblm_tier_pricing',
  'member_pair_missing',
  'price_date_mismatch',
  'tile_unextracted',
] as const

export type RejectReason = (typeof REJECT_REASONS)[number] | 'other'

/** Every known reason at 0, plus `other` — a monitor graphs the full set. */
export type RejectHistogram = Record<RejectReason, number>

export function emptyRejectHistogram(): RejectHistogram {
  return {
    name_too_short: 0,
    price_missing: 0,
    price_invalid: 0,
    banner_like: 0,
    price_text_mismatch: 0,
    bblm_tier_pricing: 0,
    member_pair_missing: 0,
    price_date_mismatch: 0,
    tile_unextracted: 0,
    other: 0,
  }
}

/**
 * The stable bucket of a reject reason. Validation returns
 * `price_invalid: <raw value>` for some reasons (the offending value is useful
 * in the log, useless as a histogram key), so the bucket is the text before
 * the first colon; anything unrecognised lands in `other` rather than
 * vanishing — the histogram must always sum to the reject count.
 */
export function reasonBucket(reason: string): RejectReason {
  const bucket = (reason.split(':', 1)[0] ?? '').trim()
  return (REJECT_REASONS as readonly string[]).includes(bucket) ? (bucket as RejectReason) : 'other'
}

export function bumpReject(histogram: RejectHistogram, reason: string): void {
  histogram[reasonBucket(reason)] += 1
}

// ---------------------------------------------------------------------------
// Banner guard (issue #373 review, item 3)
// ---------------------------------------------------------------------------
//
// The extraction prompt has no rule that a section header / multi-variant
// banner / multi-buy tile is NOT a product, so the model emits them as items:
// 41 of 1,004 published OCR rows (4.1%) matched a banner-name smell and one
// PediaSure banner became three catalog products at one price. Prompt text is
// frozen until the manual live lab (I2) clears a change, so the guard lives in
// validation: a banner row is REJECTED (`banner_like`, counted) instead of
// publishing a fake identity.
//
// Conservative by construction — each rule needs an unambiguous marker, and a
// real product name that merely CONTAINS a promo word still passes:
//   - a variant/selection marker ("All Variant", "selected item") — a banner
//     UNLESS the row keeps the priced-product shape underneath (OCR QA
//     2026-11-18 F6a: price + identity word outside the marker + a printed
//     unit token — "ZINC Shampoo 170ml all variants" is a product with a
//     selection footnote, not a banner);
//   - a tile whose ENTIRE text is a promo instruction ("beli 2 gratis 1",
//     "diskon 20%", "gratis 1 pcs") AND that shows no Rupiah price — the
//     no-price qualifier is what keeps a genuine product whose name happens to
//     carry a promo word out of the rule (and what keeps a Yomart BELI-N
//     dual-price block, which prints a price, a product — F6b);
//   - a repeated variant list: ≥3 comma-separated alternates of ≤2 words each
//     ("PediSure Coklat, Madu, Vanilla 380gr"). Two-part names (a grade or a
//     pack count plus the product) stay eligible.

/**
 * A variant/selection BANNER marker. Present on its own says nothing about
 * identity — `isBannerLike` pairs it with the priced-product shape check.
 */
const ALL_VARIANTS = /\ball\s+variants?\b/i
const SELECTED_ITEM = /\bselected\s+items?\b/i

/**
 * A whole name that is nothing but a promo instruction. Anchored at both ends
 * and matched against the punctuation-stripped, lower-cased name, so
 * "Diskon 20% Sabun Lifebuoy" (a product name carrying a promo word) can
 * never match — only the bare tile does.
 */
const PURE_PROMO_TILES: readonly RegExp[] = [
  // "beli 2", "beli 2 gratis 1", "buy 1 get 1"
  /^(beli|buy)\s*\d+\s*(gratis|get|free)?\s*\d*$/i,
  // "diskon 20%", "potongan 50%"
  /^(diskon|discount|potongan)\s*\d{1,2}\s*%$/i,
  // "20%", "20% off"
  /^\d{1,2}\s*%\s*(off|discount|diskon)?$/i,
  // "gratis", "gratis 1", "gratis 1 pcs"
  /^(gratis|free)\s*\d*\s*(pcs?|pc|items?|unit|buah)?$/i,
]

/** A repeated variant list: at least this many comma-separated alternates. */
const VARIANT_LIST_MIN_PARTS = 3
/** …and each alternate is at most this many words ("Coklat", "Vanilla 380gr"). */
const VARIANT_PART_MAX_WORDS = 2

/**
 * Size and pack words: a part made only of these ("20 g", "3 pcs") is a
 * size/pack note, not a variant alternate — which is what keeps "Beras Pandan
 * Wangi, Premium, 5 kg" and "Beng Beng, 20 g, 10 pcs" out of the banner rule.
 */
const SIZE_UNITS = [
  'gram',
  'liter',
  'bungkus',
  'sachet',
  'kaleng',
  'botol',
  'pack',
  'pcs',
  'gr',
  'kg',
  'ml',
  'lt',
  'pc',
  'pck',
  'pch',
  'bks',
  'box',
  'tub',
  'bag',
  'set',
  'unit',
  'buah',
  'g',
  'l',
].sort((a, b) => b.length - a.length)

/** Tokens that carry no product identity: the size units above plus filler. */
const NON_IDENTITY_TOKENS = new Set([...SIZE_UNITS, 'dan', 'the'])

/**
 * A size/pack token welded to its number ("380gr", "1kg", "250ml", "10x20g") —
 * the no-space twin of a SIZE_UNITS token. It carries no identity the way
 * "Vanilla 380gr" still carries "vanilla", so a part whose ONLY word is a size
 * is a pack note in either spelling — without this, a real product named
 * `Chitato, Sapi Panggang, 68g` read as three "variant alternates" and was
 * dropped, while the same product with `68 g` published.
 */
const WELDED_SIZE = new RegExp(
  `^\\d+(?:[.,]\\d+)?(?:x\\d+(?:[.,]\\d+)?)?(?:${SIZE_UNITS.join('|')})$`
)

/**
 * The name with banner typography (asterisks, bullets, leading dashes) and
 * repeated whitespace removed — what the anchored tile patterns match against.
 */
function tileText(name: string): string {
  return name
    .replace(/[*•·]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s\-–—:]+/, '')
    .replace(/[\s\-–—:]+$/, '')
    .toLowerCase()
}

/**
 * True when the tile shows an actual Rupiah price. A missing/blank price and
 * the model's literal `0` (its only way to fill a field the prompt says is an
 * integer on a tile that has no price) both count as "no price" — which is
 * what makes a bare promo tile a banner rather than a price defect.
 */
function hasRupiahPrice(price: number | string | null | undefined): boolean {
  if (price === null || price === undefined || String(price).trim() === '') return false
  const value = parseIdrValue(price)
  return value !== null && value > 0
}

/** True when the part carries at least one word that names something. */
function hasIdentityWord(part: string): boolean {
  return part
    .toLowerCase()
    .split(/[^a-z0-9%+]+/)
    .some(
      (token) =>
        token.length >= 3 &&
        /[a-z]/.test(token) &&
        !NON_IDENTITY_TOKENS.has(token) &&
        !WELDED_SIZE.test(token)
    )
}

/**
 * A printed unit token in free text: a number (optionally multiplied) welded
 * to or spaced from a size unit — "300ml", "botol 680ml", "170 g", "6 x 45
 * ml". A banner block has no size to print; a priced product tile always
 * names what it sells by. (OCR QA 2026-11-18 F6a: the banner signal is
 * tightened to require this shape instead of whitelisting product names.)
 */
const UNIT_TOKEN = new RegExp(
  `\\d+(?:[.,]\\d+)?(?:\\s*x\\s*\\d+(?:[.,]\\d+)?)?\\s*(?:${SIZE_UNITS.join('|')})\\b`,
  'i'
)

/**
 * A repeated variant list: ≥3 comma/semicolon-separated alternates, each at
 * most two words and each carrying an identity word. "PediSure Coklat, Madu,
 * Vanilla 380gr" is one banner listing three variants, not three products;
 * "Bango Kecap Manis Pouch 520ml, 2 pcs" (two parts) and "Beras Pandan Wangi,
 * Premium, 5 kg" (a pack note, no identity word in the last part) stay
 * eligible — the rule rejects only a list that is unambiguously alternate
 * variants. The variant/selection markers ("all variants", "*selected item")
 * are stripped before the split: they are a tile footnote, not an alternate,
 * and their words would push the last part over the word cap — without the
 * strip, the marker compound ("PediSure Coklat, Madu, Vanilla 380gr all
 * variants", priced + unit token) escapes both this rule and the marker rule's
 * priced-product rescue (OCR QA 2026-11-18 A3, PR #188 review).
 */
function isRepeatedVariantList(rawName: string): boolean {
  const name = rawName.replace(ALL_VARIANTS, ' ').replace(SELECTED_ITEM, ' ')
  const parts = name
    .split(/[,;]/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
  if (parts.length < VARIANT_LIST_MIN_PARTS) return false
  return parts.every(
    (part) => part.split(/\s+/).length <= VARIANT_PART_MAX_WORDS && hasIdentityWord(part)
  )
}

/**
 * True when a marker-bearing row ("*selected item", "all variants") still has
 * the shape of ONE priced product tile: a Rupiah price, a product identity
 * word OUTSIDE the marker, and a printed unit token (in the name, or the
 * model's `unit` field). OCR QA 2026-11-18 F6a: "HEAD & SHOULDERS Shampoo
 * 300ml *selected item" is a product whose tile carries a selection footnote —
 * the marker alone pushed it over the banner threshold and 3 priced tiles/week
 * were rejected. The banner rule keeps its bite where the shape is banner: no
 * price ("BIOKUL All variants"), no unit token ("Lifebuoy Shampoo *selected
 * item", "PediSure All Variant") or no identity outside the marker ("All
 * Variant 380g" — a size is not an identity).
 */
function isPricedProductShape(name: string, raw: RawOcrItem): boolean {
  if (!hasRupiahPrice(raw.price)) return false
  const outsideMarker = name.replace(ALL_VARIANTS, ' ').replace(SELECTED_ITEM, ' ')
  const unit =
    raw.unit !== null && raw.unit !== undefined && String(raw.unit).trim() !== ''
      ? String(raw.unit)
      : outsideMarker
  return hasIdentityWord(outsideMarker) && UNIT_TOKEN.test(unit)
}

/**
 * The `banner_like` guard (issue #373 review item 3). Rejects only the
 * unambiguous banner/multi-buy/tile shapes above; a real product name that
 * merely contains a promo word ("Sabun Lifebuoy Diskon 20% 85g") does not
 * match any rule and still validates. A Yomart BELI-N dual-price block (OCR QA
 * 2026-11-18 F6b — "Tango 110 g BELI 2") carries the product name and a
 * printed price, so no anchored tile pattern can match it and it validates.
 */
export function isBannerLike(raw: RawOcrItem): boolean {
  const name = String(raw.name ?? '').trim()
  if (name.length === 0) return false
  if (ALL_VARIANTS.test(name) || SELECTED_ITEM.test(name)) {
    // F6a: the variant/selection markers are a banner signal, not a verdict —
    // a row with the priced-product shape underneath is a product. A rescued
    // row still falls through to the repeated-variant-list rule below (which
    // strips the marker words before splitting): "PediSure Coklat, Madu,
    // Vanilla 380gr all variants" has the priced-product shape AND is a
    // variant list — the list wins (OCR QA 2026-11-18 A3, PR #188 review).
    if (!isPricedProductShape(name, raw)) return true
  }
  if (!hasRupiahPrice(raw.price) && PURE_PROMO_TILES.some((re) => re.test(tileText(name)))) {
    return true
  }
  return isRepeatedVariantList(name)
}

// ---------------------------------------------------------------------------
// Membership badge pair rule (QA-04 / C-1 of the 2026-11-18 OCR QA, #160)
// ---------------------------------------------------------------------------
//
// The extraction prompt names the loyalty/app/membership badges whose price is
// NOT the shelf price (OVO, HiCard, "harga member", "harga khusus", app-only).
// The QA run found the failure badge-specific (C-1): every OVO tile got the
// shelf/member pair right, every HiCard tile had its shelf price REPLACED by
// the member price with memberPrice left null — the shelf price a non-member
// pays was published as the member number, undetectably. `hicard` joins the
// prompt vocabulary so the model binds the pair at the source; this side
// reads the badge text the model transcribes into `promo` and requires the
// pair to survive validation.

/**
 * The membership-badge vocabulary, mirroring the OCR prompt's badge examples
 * (member/HiCard/OVO/app families). Word-bounded and case-insensitive: a
 * product name or promo chip merely CONTAINING the letters never matches
 * ("Apple" is not "app"). This is the same list the payload assertion and the
 * member-only flag read — one vocabulary, three consumers.
 */
export const MEMBERSHIP_BADGE_RE = /\bmember\b|\bhicard\b|\bhi[\s-]?card\b|\bovo\b|\bapp\b/i

/**
 * The membership-price state of one tile:
 *   - `pair` — the badge printed AND the shelf/member pair arrived
 *     (memberPrice beside the shelf price): the correct representation.
 *   - `pair_missing` — the badge printed, TWO distinct prices arrived (the
 *     shelf price as the struck `originalPrice` beside the active one) and
 *     neither was classified as the member price: the QA-04 substitution
 *     shape (71.900 HiCard published as the shelf price, memberPrice null,
 *     127.990 nowhere). The row rejects — publishing it would substitute
 *     silently, exactly what the QA report forbids.
 *   - `member_only` — the badge printed and a LONE price arrived: the
 *     contract's explicit member-only representation (price = the member
 *     price, memberPrice null — the contract maps it deliberately). The row
 *     publishes, and the pipeline flags it (status-only counter) so the
 *     substitution is never silent.
 *   - `none` — no badge in the tile's text.
 */
export type MembershipPairState = 'pair' | 'pair_missing' | 'member_only' | 'none'

/**
 * Classify one validated item's membership-price state. Reads the tile's
 * PROMO text (where the model transcribes badges) and the two-price evidence:
 * a distinct struck `originalPrice` beside the active price is the second
 * printed price. The three Hypermart QA-04 rows are `pair_missing`-shaped;
 * the correct pairs on the same page (Ajinomoto 99.900/97.900, Mama Lemon
 * 18.200/15.200, Rinso 15.490/13.490, …) are `pair` and pass untouched.
 */
export function membershipPairState(item: {
  promo: readonly string[] | null
  price: number
  memberPrice: number | null
  originalPrice: number | null
}): MembershipPairState {
  const text = (item.promo ?? []).join('; ')
  if (!MEMBERSHIP_BADGE_RE.test(text)) return 'none'
  if (item.memberPrice !== null) return 'pair'
  if (item.originalPrice !== null && item.originalPrice !== item.price) return 'pair_missing'
  return 'member_only'
}

/**
 * Validate one raw OCR item. Returns [null, reason] when the item must be
 * rejected (short name, banner row, missing price, unusable price, unpaired
 * membership badge, one-day price for another observation date).
 */
export function validateProduct(
  raw: RawOcrItem,
  imageSource: string,
  options: { observedDate?: string | null } = {}
): [ValidatedProduct, null] | [null, string] {
  const name = String(raw.name ?? '').trim()
  if (name.length < 3) return [null, 'name_too_short']

  // Issue #373 review item 3: the banner guard runs BEFORE the price checks.
  // A banner row is an IDENTITY defect, not a price defect — reporting the 34
  // banner names that happened to carry no price as `price_missing` (and the
  // 7 with `diskon 20%` tiles as `price_invalid`) hid the real cause and let
  // the 41 price-bearing banner rows publish.
  if (isBannerLike(raw)) return [null, 'banner_like']

  // Issue #365: an absent price (null/undefined/blank — the no-price lineup
  // entries some sources carry) is expected and benign, not a misread, so it
  // classifies as price_missing and leaves price_invalid for actual bad
  // values. The item is still dropped: a product without a price cannot
  // publish.
  if (raw.price === null || raw.price === undefined || String(raw.price).trim() === '') {
    return [null, 'price_missing']
  }

  const value = parseIdrValue(raw.price)
  // Issue #363: the bounds are an OCR digit-misread guard. The sub-MIN floor
  // applies to every path; the 1M ceiling only guards the OCR path — a
  // DOM-priced catalog item (priceFromDom) has no misread failure mode, so a
  // genuine premium SKU above 1M IDR validates.
  if (value === null || value < MIN_PRICE) {
    return [null, `price_invalid: ${String(raw.price)}`]
  }
  if (value > MAX_PRICE && !raw.priceFromDom) {
    return [null, `price_invalid: ${String(raw.price)}`]
  }
  const price = value

  // OCR prompt lab verdict §5.2: a row whose price disagrees with its own
  // printed quote is exactly the row not to publish. `priceText` is a review
  // trail, not truth — this only proves self-consistency. An absent or blank
  // quote is "not measured", never a mismatch: every row extracted before the
  // field existed omits it, and a blank field makes no claim to check.
  const quoted = raw.priceText
  if (quoted !== null && quoted !== undefined && String(quoted).trim() !== '') {
    if (parseIdrValue(quoted) !== price) {
      return [null, `price_text_mismatch: ${String(quoted)}`]
    }
  }

  // Issue #367: sanitize the strikethrough/original price — pure parse, NO
  // bounds (the misread guards above exist to protect the paid price that
  // publishes; a junk originalPrice must never reject an otherwise valid
  // item), garbage/unparseable/negative → null. Rides the product onto the
  // payload as measurement data only (the shadow diff's validation vehicle).
  const originalValue = parseIdrValue(raw.originalPrice ?? null)
  const originalPrice = originalValue !== null && originalValue >= 0 ? originalValue : null

  // Issue #627 (part 2): the member/app price printed beside the shelf price.
  // Sanitized like originalPrice — a junk value becomes null and NEVER rejects
  // the row: the shelf price still publishes, and the backend's lower-of rule
  // means a bogus HIGH value cannot raise the payable price. The printed-price
  // floor (MIN_PRICE) does apply: a 0/50 "member price" is a misread, and a 0
  // would otherwise win the lower-of comparison and become the headline. No
  // MAX cap is needed — a member price above the 1M OCR ceiling is above the
  // shelf price, so the backend never uses it as the payable price.
  const memberValue = parseIdrValue(raw.memberPrice ?? null)
  const memberPrice = memberValue !== null && memberValue >= MIN_PRICE ? memberValue : null

  const promo = normalizePromo(raw.promo)
  const period = raw.period ? String(raw.period).trim() : null

  // QA-04/C-1 (2026-11-18 OCR QA): a membership badge on the tile makes the
  // shelf/member pair the required representation. The QA-04 failure shape —
  // two distinct prices printed, the badge unbound, memberPrice null — rejects
  // here instead of publishing the member number as the shelf price. The
  // member-only shape (a lone price under a badge) passes: the contract maps
  // it deliberately (price = member price, memberPrice null), and the pipeline
  // flags it (the memberOnlyFlagged counter) rather than substituting silently.
  const pairState = membershipPairState({ promo, price, memberPrice, originalPrice })
  if (pairState === 'pair_missing') return [null, 'member_pair_missing']

  // QA-01 (2026-11-18 OCR QA): a tile whose only price is a one-day
  // ("PROMO 1 HARI") price for a different day has no price for this
  // observation — it rejects instead of publishing the past/future flash
  // amount under today's date. Branch selection reuses the period parsing
  // seam (match/promo.ts); tiles with a covering branch or a campaign price
  // pass here and are re-selected at payload time (the substitution needs the
  // published row's period, which is assembled there).
  if (options.observedDate) {
    const { offDay } = selectDatedPrice({
      promo,
      period,
      price,
      observedDate: options.observedDate,
    })
    if (offDay) return [null, 'price_date_mismatch']
  }

  const brand = raw.brand ? String(raw.brand).trim() : null
  return [
    {
      name,
      brand: brand && brand.length > 0 ? brand : null,
      unit: cleanUnit(raw.unit),
      price,
      memberPrice,
      originalPrice,
      promo,
      period,
      ocrRawPrice: String(raw.price ?? ''),
      imageSource,
    },
    null,
  ]
}
