// Per-page recall accounting (OCR QA 2026-11-18, findings QA-05 + F6).
//
// QA-05: under-extraction on dense pages was invisible — 13 confirmed priced
// tiles produced no row, no reject and no counter (`itemsRejected = 0` for
// every affected store), so a run that extracted 21 of 26 tiles looked as
// healthy as one that extracted all 26. The accounting here measures each
// page's recall from the OCR output itself: `tilesVisible` counts the DISTINCT
// printed Rupiah amounts the extraction reports (the report's fix direction:
// "the OCR can count price strings"), `tilesExtracted` is what validation
// actually emitted, and every tile that left neither a product nor a reject is
// a `tile_unextracted` reject (parse.ts REJECT_REASONS) so the shortfall
// surfaces in `itemsRejected` and the monitor instead of vanishing.
//
// When the shortfall reaches RECALL_SHORTFALL_TRIGGER the page gets ONE
// enumeration second pass (vision.ts's `enumerate` prompt variant — "list
// EVERY priced tile") and the two passes are reconciled by normalized
// name+price, so the second pass can only ADD tiles the first pass never
// reported. Bounded spend by construction: at most one extra OCR call per
// shortfall page, and only when the first pass already shows a gap.
//
// Pipeline-internal state only (status.json via the store entry's `recall`
// block, which reportRun strips): the RumaQ publish contract is untouched.

import { normalizePromo, parseIdrValue, validateProduct, type RawOcrItem } from './parse.js'

/**
 * The shortfall (visible − extracted − rejected) at or above which a page's
 * ONE enumeration second pass fires. QA-05's confirmed misses on a page run
 * 1–3 tiles, and single-tile noise (a promo chip quoting a neighbor's price)
 * must not buy an extra call — 2 is the smallest gap that says "a tile class
 * went missing" rather than "one chip mismatched".
 */
export const RECALL_SHORTFALL_TRIGGER = 2

/**
 * Rp-style printed price strings: an explicit "Rp 6.550" (any spacing) or a
 * bare Indonesian dotted amount ("55.900"). Matched only where a tile prints
 * one — comma-grouped and undotted numbers ("16, 18,19 NOV") are deliberately
 * not prices.
 */
const PRINTED_PRICE = /\brp\.?\s*\d[\d.,]*|\b\d{1,3}(?:\.\d{3})+\b/gi

function collectPrintedPrices(text: string, values: Set<number>): void {
  for (const match of text.matchAll(PRINTED_PRICE)) {
    const value = parseIdrValue(match[0])
    if (value !== null && value > 0) values.add(value)
  }
}

/**
 * Distinct printed Rupiah amounts in one page's OCR output — the page's
 * `tilesVisible`. Each raw item contributes its printed shelf price (the
 * `priceText` quote when it parses, the `price` field otherwise), plus every
 * Rp-style string its own name/promo/period text carries: a Yomart BELI-N
 * dual-price tile prints TWO amounts, and a tier chip ("HARGA PROMO …
 * 44.900") prints one — amounts the item's shelf quote alone would hide.
 * Distinct BY VALUE, so the same amount quoted twice (quote + chip) is one
 * tile, and two tiles that happen to print the same price count one — an
 * undercount, deliberately: the shortfall may only ever UNDER-claim missing
 * tiles, never fabricate them.
 *
 * memberPrice/originalPrice are the same tile's other tiers, not other tiles —
 * they add no tile.
 */
export function countPrintedPriceValues(items: readonly RawOcrItem[]): number {
  const values = new Set<number>()
  for (const item of items) {
    const quoted =
      item.priceText !== null &&
      item.priceText !== undefined &&
      String(item.priceText).trim() !== ''
        ? parseIdrValue(item.priceText)
        : null
    const shelf = quoted !== null && quoted > 0 ? quoted : parseIdrValue(item.price)
    if (shelf !== null && shelf > 0) values.add(shelf)
    collectPrintedPrices(String(item.name ?? ''), values)
    const promo = normalizePromo(item.promo)
    if (promo) for (const line of promo) collectPrintedPrices(line, values)
    if (item.period) collectPrintedPrices(String(item.period), values)
  }
  return values.size
}

/**
 * The reconciliation key: the name lower-cased to its alphanumerics plus the
 * parsed price — "dedupe by normalized name+price" (QA-05 fix direction). Two
 * passes reporting the same tile under slightly different spacing or casing
 * collapse to one; two DIFFERENT tiles that print the same price stay apart.
 */
export function tileKey(item: RawOcrItem): string {
  const name = String(item.name ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '')
  const price = parseIdrValue(item.price) ?? parseIdrValue(item.priceText) ?? 0
  return `${name}@${price}`
}

/**
 * Merge the first pass with the enumeration second pass, deduping by
 * `tileKey`. First-pass items are kept verbatim (order and multiplicity — the
 * primary pass is the paid-for extraction, and its rejects are already its
 * own); a second-pass item joins only when NO first-pass item reports the same
 * tile, and duplicates within the second pass collapse too. The merged batch
 * is what validation sees, so a tile can never be counted twice.
 */
export function reconcilePasses(
  first: readonly RawOcrItem[],
  second: readonly RawOcrItem[]
): RawOcrItem[] {
  const seen = new Set<string>()
  for (const item of first) seen.add(tileKey(item))
  const merged = [...first]
  for (const item of second) {
    const key = tileKey(item)
    if (seen.has(key)) continue
    seen.add(key)
    merged.push(item)
  }
  return merged
}

/** Pure pass-1 accounting: how many raw items validate, how many reject. */
export interface ValidationCounts {
  extracted: number
  rejected: number
}

/** How many of the raw items would validate vs reject (no counters touched). */
export function countValidated(
  rawItems: readonly RawOcrItem[],
  imageSource: string
): ValidationCounts {
  let extracted = 0
  let rejected = 0
  for (const raw of rawItems) {
    // validateProduct is pure — the discard here counts without logging or
    // bumping anything; the REAL batch rejection happens once, in
    // appendValidatedBatch, on the (possibly reconciled) item set.
    const [product] = validateProduct(raw, imageSource)
    if (product) extracted += 1
    else rejected += 1
  }
  return { extracted, rejected }
}

/**
 * The shortfall: printed-price tiles that left NEITHER a validated product NOR
 * a reject. Subtraction is deliberate — an extracted-then-rejected tile
 * (banner_like, price_missing, …) already surfaced under its own reason, and
 * counting it here too would double-report one tile; the class owns exactly
 * the silent misses QA-05 found (never emitted, never rejected).
 */
export function shortfallTiles(visible: number, extracted: number, rejected: number): number {
  return Math.max(0, visible - extracted - rejected)
}

/** Whether this page's shortfall buys its ONE enumeration second pass. */
export function needsSecondPass(visible: number, extracted: number, rejected: number): boolean {
  return shortfallTiles(visible, extracted, rejected) >= RECALL_SHORTFALL_TRIGGER
}

/** One page's recall record (status.json-only, via the store entry). */
export interface PageRecall {
  /** The OCR'd image filename the record describes. */
  image: string
  /** Distinct printed Rupiah amounts in the page's OCR output. */
  tilesVisible: number
  /** Validated products actually emitted for the page. */
  tilesExtracted: number
  /** Shortfall after the (possibly second-passed) batch validated. */
  tilesUnextracted: number
  /** Whether the enumeration second pass ran for this page. */
  secondPass: boolean
}

/** A store's accumulated per-page recall accounting. */
export interface StoreRecall {
  pages: PageRecall[]
  tilesVisible: number
  tilesExtracted: number
  tilesUnextracted: number
  /** Pages that spent their one enumeration second pass. */
  secondPasses: number
}

/** Fold one page's record into the store's accumulator (mutates `acc`). */
export function recordPageRecall(acc: StoreRecall | undefined, page: PageRecall): StoreRecall {
  const next: StoreRecall = acc ?? {
    pages: [],
    tilesVisible: 0,
    tilesExtracted: 0,
    tilesUnextracted: 0,
    secondPasses: 0,
  }
  next.pages.push(page)
  next.tilesVisible += page.tilesVisible
  next.tilesExtracted += page.tilesExtracted
  next.tilesUnextracted += page.tilesUnextracted
  if (page.secondPass) next.secondPasses += 1
  return next
}
