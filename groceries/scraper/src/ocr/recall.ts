// Per-page recall accounting (OCR QA 2026-11-18, findings QA-05 + F6).
//
// QA-05: under-extraction on dense pages was invisible — 13 confirmed priced
// tiles produced no row, no reject and no counter (`itemsRejected = 0` for
// every affected store), so a run that extracted 21 of 26 tiles looked as
// healthy as one that extracted all 26. The accounting here measures each
// page's recall from the OCR output itself: `tilesVisible` counts the DISTINCT
// printed Rupiah amounts the extraction reports (the report's fix direction:
// "the OCR can count price strings") and `tilesExtracted` is what validation
// actually emitted; the RAW gap between them is the page's `tilesUnextracted`
// in the recall record, so the shortfall surfaces in status.json instead of
// vanishing.
//
// The PUBLISHED reject side is deliberately stricter (thermos A1, PR #188
// review): a tile printing TWO amounts — the F6b BELI-N dual-price tile,
// QA-01's one-day-price chip — counts two `tilesVisible` values while emitting
// one item, so an arithmetic residual would fabricate phantom
// `tile_unextracted` rejects into `itemsRejected`. The residual that reaches
// the published counters (the tile_unextracted bucket, parse.ts
// REJECT_REASONS) therefore counts only values NO emitted item CLAIMED: each
// emitted product/reject claims the price-string values it consumed — its
// shelf price plus every Rp-style string its own name/promo/period carries —
// so a multi-amount tile claims all of its printed amounts and never leaves a
// phantom residual. What remains (a value the count saw but nothing in the
// emitted batch consumed) is the guard's count; the raw gap stays visible in
// the per-page recall record.
//
// When the RAW shortfall reaches RECALL_SHORTFALL_TRIGGER the page gets ONE
// enumeration second pass (vision.ts's `enumerate` prompt variant — "list
// EVERY priced tile") and the two passes are reconciled by normalized
// name+price — with a price-equality + name-containment duplicate rule, so a
// tile the second pass re-reads under a more specific name collapses too —
// and the second pass can only ADD tiles the first pass never reported. The
// trigger stays on the RAW counts deliberately: a claimed-based trigger would
// never fire, because a merged tile's sibling prices ride the merged item's
// own promo and are claimed. Bounded spend by construction: at most one extra
// OCR call per shortfall page, and only when the first pass already shows a
// gap.
//
// Pipeline-internal state only (status.json via the store entry's `recall`
// block, which reportRun strips): the RumaQ publish contract is untouched.

import { normalizePromo, parseIdrValue, validateProduct, type RawOcrItem } from './parse.js'

/**
 * The raw shortfall (visible − extracted − rejected) at or above which a
 * page's ONE enumeration second pass fires. QA-05's confirmed misses on a page
 * run 1–3 tiles, and single-tile noise (a promo chip quoting a neighbor's
 * price) must not buy an extra call — 2 is the smallest gap that says "a tile
 * class went missing" rather than "one chip mismatched".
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
 * The printed-price values ONE raw item contributes: its printed shelf price
 * (the `priceText` quote when it parses, the `price` field otherwise) plus
 * every Rp-style string its own name/promo/period text carries.
 */
function collectItemPriceValues(item: RawOcrItem, values: Set<number>): void {
  const quoted =
    item.priceText !== null && item.priceText !== undefined && String(item.priceText).trim() !== ''
      ? parseIdrValue(item.priceText)
      : null
  const shelf = quoted !== null && quoted > 0 ? quoted : parseIdrValue(item.price)
  if (shelf !== null && shelf > 0) values.add(shelf)
  collectPrintedPrices(String(item.name ?? ''), values)
  const promo = normalizePromo(item.promo)
  if (promo) for (const line of promo) collectPrintedPrices(line, values)
  if (item.period) collectPrintedPrices(String(item.period), values)
}

/**
 * The DISTINCT printed Rupiah amounts a set of raw items reports — the
 * `tilesVisible` set when the items are a page's OCR output. Each item
 * contributes its printed shelf price (the `priceText` quote when it parses,
 * the `price` field otherwise), plus every Rp-style string its own
 * name/promo/period text carries: a Yomart BELI-N dual-price tile prints TWO
 * amounts, and a tier chip ("HARGA PROMO … 44.900") prints one — amounts the
 * item's shelf quote alone would hide. Distinct BY VALUE, so the same amount
 * quoted twice (quote + chip) is one value, and two tiles that happen to
 * print the same price count one.
 *
 * The raw count can exceed the emitted items for a multi-amount tile — one
 * tile printing two amounts, or a merged tile quoting its siblings. That
 * inflation is real and OWNED: it is what the second-pass trigger reads (a
 * claimed-based trigger would never fire — the merged item's promo quotes the
 * sibling prices it swallowed), and the extra call is bounded (one per page).
 * It must never reach the PUBLISHED reject: the residual that bumps
 * `tile_unextracted` counts only values NO emitted item claimed
 * (`unclaimedTiles`).
 *
 * memberPrice/originalPrice are the same tile's other tiers, not other tiles —
 * they add no value.
 */
export function printedPriceValues(items: readonly RawOcrItem[]): Set<number> {
  const values = new Set<number>()
  for (const item of items) collectItemPriceValues(item, values)
  return values
}

/** The item's reconciliation name: lower-cased to its alphanumerics. */
function tileName(item: RawOcrItem): string {
  return String(item.name ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '')
}

/** The shelf-price value the reconciliation matches on (0 when unpriced). */
function tilePrice(item: RawOcrItem): number {
  return parseIdrValue(item.price) ?? parseIdrValue(item.priceText) ?? 0
}

/**
 * The reconciliation key: the name lower-cased to its alphanumerics plus the
 * parsed price — "dedupe by normalized name+price" (QA-05 fix direction). Two
 * passes reporting the same tile under slightly different spacing or casing
 * collapse to one; two DIFFERENT tiles that print the same price stay apart.
 */
export function tileKey(item: RawOcrItem): string {
  return `${tileName(item)}@${tilePrice(item)}`
}

/**
 * Merge the first pass with the enumeration second pass, deduping by
 * `tileKey` and by the price-equality + name-containment rule (thermos A2):
 * the enumerate pass may re-read the SAME physical tile under a more specific
 * name ("Mamy Poko Pants" → "Mamy Poko Pants S38", same price) — the
 * name+price key misses that rename and the tile would double-publish (the
 * ingest only collapses same-canonical rows). Same shelf price and one
 * normalized name containing the other — the shorter inside the longer, one
 * deterministic direction; equal names are already the `tileKey` case — is
 * the same tile. Sibling recovery stays intact: siblings carry DIFFERENT
 * prices than the tile they were split from. First-pass items are kept
 * verbatim (order and multiplicity — the primary pass is the paid-for
 * extraction, and its rejects are already its own); a second-pass item joins
 * only when NO kept item reports the same tile, and duplicates within the
 * second pass collapse too. The merged batch is what validation sees, so a
 * tile can never be counted twice.
 */
export function reconcilePasses(
  first: readonly RawOcrItem[],
  second: readonly RawOcrItem[]
): RawOcrItem[] {
  const seen = new Set<string>()
  // The names already kept, by shelf price — the containment rule's haystack.
  const namesByPrice = new Map<number, string[]>()
  const keep = (item: RawOcrItem): void => {
    seen.add(tileKey(item))
    const price = tilePrice(item)
    const names = namesByPrice.get(price)
    if (names) names.push(tileName(item))
    else namesByPrice.set(price, [tileName(item)])
  }
  for (const item of first) keep(item)
  const merged = [...first]
  for (const item of second) {
    if (seen.has(tileKey(item))) continue
    const name = tileName(item)
    const price = tilePrice(item)
    const renamed = (namesByPrice.get(price) ?? []).some(
      (other) => other.includes(name) || name.includes(other)
    )
    if (renamed) continue
    keep(item)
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
 * The RAW shortfall: printed-price tiles that left NEITHER a validated product
 * NOR a reject. Subtraction is deliberate — an extracted-then-rejected tile
 * (banner_like, price_missing, …) already surfaced under its own reason, and
 * counting it here too would double-report one tile. The raw gap feeds the
 * second-pass trigger and the recall record's per-page `tilesUnextracted`; the
 * PUBLISHED reject is the stricter claimed-based residual (`unclaimedTiles`) —
 * a multi-amount tile's arithmetic gap must never fabricate a phantom reject
 * (thermos A1).
 */
export function shortfallTiles(visible: number, extracted: number, rejected: number): number {
  return Math.max(0, visible - extracted - rejected)
}

/**
 * The PUBLISHED residual (thermos A1, PR #188 review): how many of the counted
 * `visible` printed-price values NO emitted item claimed. Every batch item —
 * product or reject — claims the price-string values it consumed (its shelf
 * price plus every Rp-style string its own name/promo/period carries, the same
 * rule `printedPriceValues` measures with), so a dual-price tile or a
 * one-day-price chip claims both its printed amounts and never fabricates a
 * `tile_unextracted`; the raw visibility gap such tiles leave is owned by the
 * recall record and the raw-triggered second pass. A value claimed by nothing
 * — items lost between the visible count and the emitted batch — is what this
 * guard counts.
 */
export function unclaimedTiles(visible: ReadonlySet<number>, claimed: ReadonlySet<number>): number {
  let unclaimed = 0
  for (const value of visible) if (!claimed.has(value)) unclaimed += 1
  return unclaimed
}

/** Whether this page's RAW shortfall buys its ONE enumeration second pass. */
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
  /**
   * The page's RAW shortfall (visible − extracted − rejected) — the quality
   * signal the QA run asked for. The PUBLISHED `tile_unextracted` reject is
   * the stricter claimed-based residual (`unclaimedTiles`) and can be lower:
   * a multi-amount tile's raw gap is owned here, never fabricated into
   * `itemsRejected` (thermos A1).
   */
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
