// Label-free scoring for the OCR prompt lab. Every number here is derived
// from the model's own output plus the pipeline's existing validation — no
// human judgement required. The human spot-check sheet is additive evidence,
// not a dependency.
//
// Two families of measurement:
//   1. intrinsic  — JSON validity, item counts, rejection reasons, unit/brand
//      coverage, banner-like names, duplicates, internal price outliers.
//   2. agreement  — the same page under two prompts/configs/repeats, paired by
//      name, then compared field by field (the #367 audit's diff, generalised).

import { tokenOverlap } from '../../src/match/normalize.js'
import {
  emptyRejectHistogram,
  parseIdrValue,
  parseOcrJson,
  reasonBucket,
  validateProduct,
  type RawOcrItem,
  type ValidatedProduct,
} from '../../src/ocr/parse.js'
import { parseUnit } from '../../src/units/parse.js'
import type { Agreement, PageScore, RejectCounts, ScoredItem } from './types.js'

/**
 * Section-header vocabulary the prompt currently lets through as products:
 * "All Variant(s)", "selected item", discount-only banners, multi-buy tiles.
 * This is a smell detector, not a verdict — a real product can legitimately
 * carry "All Variant" in its printed name.
 */
const BANNER_LIKE_RE = /\ball variants?\b|\bselected items?\b|\bdiskon\b|\bgratis\b|\bbeli \d+\b/i

/** A page-internal price more than this many times its own median is suspect. */
const PAGE_PRICE_OUTLIER_FACTOR = 20

const MIN_PAGE_ITEMS_FOR_OUTLIER = 4

function rawPriceOf(raw: RawOcrItem): string {
  return raw.price === null || raw.price === undefined ? '' : String(raw.price).trim()
}

/**
 * `parseIdrValue(quote) !== parseIdrValue(price)` for a row that carries both.
 * `validateProduct` now REJECTS such a row (price_text_mismatch), so counting
 * only valid items would pin this metric at zero forever; the lab counts the
 * inconsistency wherever it appears — rejected row included — because it is a
 * measurement of grounding, not of publishability.
 */
function quoteDisagrees(rawPrice: number | string | null | undefined, priceText: string): boolean {
  if (priceText.length === 0) return false
  const parsed = parseIdrValue(rawPrice)
  return parsed !== null && parseIdrValue(priceText) !== parsed
}

/**
 * The grounding field is part of `RawOcrItem` now (verdict §5.2), so the lab
 * reads it directly. Model output is untrusted: only a string or number is a
 * quote, anything else is "absent".
 */
function rawPriceTextOf(raw: RawOcrItem): string {
  const value: unknown = raw.priceText
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number') return String(value)
  return ''
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]!
}

function canonicalUnit(unit: string | null, name: string): string | null {
  const parsed = parseUnit(unit, name)
  return parsed ? `${parsed.qty}${parsed.unit}` : null
}

function toItemFlags(item: ValidatedProduct): string[] {
  const flags: string[] = []
  if (BANNER_LIKE_RE.test(item.name)) flags.push('banner_like')
  if (item.unit === null) flags.push('unit_missing')
  if (parseUnit(item.unit, item.name) === null) flags.push('unit_unparsable')
  if (item.brand === null) flags.push('brand_missing')
  if (item.promo === null) flags.push('promo_missing')
  return flags
}

/**
 * Score one model response. `variantId` only labels the result; scoring itself
 * is a pure function of the text, so a saved response re-scores identically.
 */
export function scoreResponse(
  meta: { store: string; period: string; filename: string; variantId: string },
  text: string
): PageScore {
  let raw: RawOcrItem[] = []
  let jsonOk = true
  let jsonError: string | undefined
  try {
    raw = parseOcrJson(text)
  } catch (cause) {
    jsonOk = false
    jsonError = cause instanceof Error ? cause.message : String(cause)
  }

  const rejects = emptyRejectHistogram()
  const items: ScoredItem[] = []
  const valid: ValidatedProduct[] = []

  for (const rawEntry of raw as unknown[]) {
    // JSON arrays can contain scalars even though the SDK type says
    // RawOcrItem[]. Score a non-object element as a reject instead of
    // dereferencing it. (`[null]` is already caught earlier by parseOcrJson's
    // priceFromDom cleanup and recorded as invalid JSON, which is also safe.)
    if (rawEntry === null || typeof rawEntry !== 'object') {
      rejects.other += 1
      items.push({
        name: '',
        brand: null,
        unit: null,
        price: null,
        originalPrice: null,
        promo: null,
        rawPrice: '',
        priceText: '',
        valid: false,
        reason: 'invalid_item',
        flags: [],
      })
      continue
    }
    const entry = rawEntry as RawOcrItem
    const [product, reason] = validateProduct(entry, meta.filename)
    const name = String(entry.name ?? '').trim()
    const priceText = rawPriceTextOf(entry)
    if (product) {
      valid.push(product)
      const flags = toItemFlags(product)
      // Recommendation 6 (grounding): the printed Rupiah string must agree
      // with the parsed price. The shipped prompt now asks for it, so a
      // missing quote on a valid row is a real coverage gap (0 for the
      // pre-verdict prompt, which had no such field). A DISAGREEING quote
      // cannot reach this branch — validateProduct rejects the row
      // (price_text_mismatch) before it can be valid — so the mismatch flag is
      // set in ONE place, the rejected branch below.
      if (priceText.length === 0) flags.push('price_text_missing')
      items.push({
        name: product.name,
        brand: product.brand,
        unit: product.unit,
        price: product.price,
        originalPrice: product.originalPrice,
        promo: product.promo,
        rawPrice: product.ocrRawPrice,
        priceText,
        valid: true,
        flags,
      })
      continue
    }
    const why = reason ?? 'other'
    rejects[reasonBucket(why)] += 1
    const flags: string[] = []
    if (BANNER_LIKE_RE.test(name)) flags.push('banner_like')
    if (why.startsWith('price_invalid') && parseIdrValue(entry.price) === 0) {
      flags.push('price_zero')
    }
    if (quoteDisagrees(entry.price, priceText)) flags.push('price_text_mismatch')
    items.push({
      name,
      brand: entry.brand ? String(entry.brand).trim() : null,
      unit: entry.unit ? String(entry.unit).trim() : null,
      price: null,
      originalPrice: null,
      promo: null,
      rawPrice: rawPriceOf(entry),
      priceText,
      valid: false,
      reason,
      flags,
    })
  }

  const prices = valid.map((item) => item.price)
  const pageMedian = median(prices)
  if (pageMedian !== null && valid.length >= MIN_PAGE_ITEMS_FOR_OUTLIER) {
    for (const item of items) {
      if (!item.valid || item.price === null) continue
      if (item.price > pageMedian * PAGE_PRICE_OUTLIER_FACTOR) {
        item.flags.push('price_outlier')
      }
    }
  }

  const nameSeen = new Map<string, number>()
  for (const item of items) {
    if (!item.valid) continue
    const key = item.name.toLowerCase()
    nameSeen.set(key, (nameSeen.get(key) ?? 0) + 1)
  }
  let duplicateNames = 0
  for (const item of items) {
    if (!item.valid) continue
    if ((nameSeen.get(item.name.toLowerCase()) ?? 0) > 1) {
      item.flags.push('duplicate_name')
      duplicateNames += 1
    }
  }

  return {
    store: meta.store,
    period: meta.period,
    filename: meta.filename,
    variantId: meta.variantId,
    jsonOk,
    jsonError,
    rawCount: raw.length,
    validCount: valid.length,
    rejects,
    unitMissing: items.filter((i) => i.valid && i.flags.includes('unit_missing')).length,
    brandMissing: items.filter((i) => i.valid && i.flags.includes('brand_missing')).length,
    promoMissing: items.filter((i) => i.valid && i.flags.includes('promo_missing')).length,
    bannerLike: items.filter((i) => i.valid && i.flags.includes('banner_like')).length,
    bannerLikeRejected: items.filter((i) => !i.valid && i.flags.includes('banner_like')).length,
    priceTextMissing: items.filter((i) => i.valid && i.flags.includes('price_text_missing')).length,
    // Every REJECTED row whose price disagrees with its own quote (a valid row
    // cannot carry this flag — the validator drops it first; see
    // quoteDisagrees). Counting only valid rows would pin the metric at 0.
    priceTextMismatch: items.filter((i) => i.flags.includes('price_text_mismatch')).length,
    duplicateNames,
    unitUnparsable: items.filter((i) => i.valid && i.flags.includes('unit_unparsable')).length,
    priceOutliers: items.filter((i) => i.flags.includes('price_outlier')).length,
    medianPrice: pageMedian,
    items,
  }
}

export interface VariantAggregate {
  variantId: string
  pages: number
  jsonOk: number
  rawItems: number
  validItems: number
  rejects: RejectCounts
  rejectRate: number
  unitMissing: number
  brandMissing: number
  promoMissing: number
  bannerLike: number
  bannerLikeRejected: number
  priceTextMissing: number
  priceTextMismatch: number
  duplicateNames: number
  unitUnparsable: number
  priceOutliers: number
  medianPrice: number | null
}

const sum = (values: readonly number[]): number => values.reduce((a, b) => a + b, 0)

function addRejects(a: RejectCounts, b: RejectCounts): RejectCounts {
  const total = emptyRejectHistogram()
  for (const reason of Object.keys(total) as (keyof RejectCounts)[]) {
    total[reason] = a[reason] + b[reason]
  }
  return total
}

export function aggregateVariant(scores: readonly PageScore[]): VariantAggregate {
  const rejects = scores.reduce(
    (acc, score) => addRejects(acc, score.rejects),
    emptyRejectHistogram()
  )
  const validItems = sum(scores.map((s) => s.validCount))
  const rejected = sum(Object.values(rejects))
  // Item-level median, matching the report's per-store median — NOT the median
  // of page medians (those are different statistics and made the summary
  // incomparable to §3.1).
  const itemPrices = scores.flatMap((s) =>
    s.items.filter((i) => i.valid && i.price !== null).map((i) => i.price as number)
  )
  return {
    variantId: scores[0]?.variantId ?? 'n/a',
    pages: scores.length,
    jsonOk: scores.filter((s) => s.jsonOk).length,
    rawItems: sum(scores.map((s) => s.rawCount)),
    validItems,
    rejects,
    rejectRate: validItems + rejected === 0 ? 0 : rejected / (validItems + rejected),
    unitMissing: sum(scores.map((s) => s.unitMissing)),
    brandMissing: sum(scores.map((s) => s.brandMissing)),
    promoMissing: sum(scores.map((s) => s.promoMissing)),
    bannerLike: sum(scores.map((s) => s.bannerLike)),
    bannerLikeRejected: sum(scores.map((s) => s.bannerLikeRejected)),
    priceTextMissing: sum(scores.map((s) => s.priceTextMissing)),
    priceTextMismatch: sum(scores.map((s) => s.priceTextMismatch)),
    duplicateNames: sum(scores.map((s) => s.duplicateNames)),
    unitUnparsable: sum(scores.map((s) => s.unitUnparsable)),
    priceOutliers: sum(scores.map((s) => s.priceOutliers)),
    medianPrice: median(itemPrices),
  }
}

interface MatchedPair {
  left: ScoredItem
  right: ScoredItem
}

/**
 * Pair two extractions of the same page: exact lower-cased name first, then
 * globally-best token-Jaccard ≥ 0.6 among the leftovers (the #367 audit's
 * assignment rule — an early weak claim cannot steal a stronger pair).
 */
export function matchPageItems(
  left: readonly ScoredItem[],
  right: readonly ScoredItem[]
): MatchedPair[] {
  const taken = new Set<number>()
  const partner = new Map<number, number>()
  for (let i = 0; i < left.length; i++) {
    const name = left[i]!.name.toLowerCase()
    for (let j = 0; j < right.length; j++) {
      if (taken.has(j)) continue
      if (right[j]!.name.toLowerCase() === name) {
        partner.set(i, j)
        taken.add(j)
        break
      }
    }
  }
  const candidates: { i: number; j: number; score: number }[] = []
  for (let i = 0; i < left.length; i++) {
    if (partner.has(i)) continue
    for (let j = 0; j < right.length; j++) {
      if (taken.has(j)) continue
      if (left[i]!.name.length === 0 || right[j]!.name.length === 0) continue
      const score = tokenOverlap(left[i]!.name, right[j]!.name)
      if (score >= NAME_MATCH_JACCARD_MIN) candidates.push({ i, j, score })
    }
  }
  candidates.sort((a, b) => b.score - a.score)
  for (const { i, j } of candidates) {
    if (partner.has(i) || taken.has(j)) continue
    partner.set(i, j)
    taken.add(j)
  }
  const pairs: MatchedPair[] = []
  for (const [i, j] of partner) pairs.push({ left: left[i]!, right: right[j]! })
  return pairs
}

/** Same floor as the shadow-OCR audit (#367), so the two measurements compare. */
export const NAME_MATCH_JACCARD_MIN = 0.6

function nameSetJaccard(left: readonly ScoredItem[], right: readonly ScoredItem[]): number {
  const a = new Set(left.map((i) => i.name.toLowerCase()).filter((n) => n.length > 0))
  const b = new Set(right.map((i) => i.name.toLowerCase()).filter((n) => n.length > 0))
  if (a.size === 0 && b.size === 0) return 1
  if (a.size === 0 || b.size === 0) return 0
  let intersection = 0
  for (const name of a) if (b.has(name)) intersection++
  return intersection / (a.size + b.size - intersection)
}

function priceAgrees(left: ScoredItem, right: ScoredItem): boolean {
  return left.price === right.price
}

function unitAgrees(left: ScoredItem, right: ScoredItem): boolean {
  const a = canonicalUnit(left.unit, left.name) ?? left.unit?.toLowerCase() ?? null
  const b = canonicalUnit(right.unit, right.name) ?? right.unit?.toLowerCase() ?? null
  return a === b
}

function originalAgrees(left: ScoredItem, right: ScoredItem): boolean {
  return left.originalPrice === right.originalPrice
}

function promoAgrees(left: ScoredItem, right: ScoredItem): boolean {
  return (left.promo !== null) === (right.promo !== null)
}

/**
 * Compare two sets of scored pages. Pages are aligned by store/period/filename;
 * a page present on one side only counts as a total mismatch (0 Jaccard, both
 * item counts still counted) so a missing call is visible, never silently
 * dropped.
 */
export function compareScores(
  left: readonly PageScore[],
  right: readonly PageScore[],
  labels: { left: string; right: string }
): Agreement {
  const key = (s: PageScore): string => `${s.store}/${s.period}/${s.filename}`
  const rightByKey = new Map(right.map((s) => [key(s), s]))
  const pairs: MatchedPair[] = []
  let pages = 0
  let countDelta = 0
  let nameJaccard = 0
  let leftItems = 0
  let rightItems = 0
  const seen = new Set<string>()
  for (const leftScore of left) {
    const k = key(leftScore)
    seen.add(k)
    const rightScore = rightByKey.get(k)
    pages += 1
    leftItems += leftScore.items.length
    if (!rightScore) {
      countDelta += 1
      continue
    }
    rightItems += rightScore.items.length
    const denom = Math.max(leftScore.items.length, rightScore.items.length)
    countDelta +=
      denom === 0 ? 0 : Math.abs(leftScore.items.length - rightScore.items.length) / denom
    nameJaccard += nameSetJaccard(leftScore.items, rightScore.items)
    pairs.push(...matchPageItems(leftScore.items, rightScore.items))
  }
  for (const rightScore of right) {
    if (!seen.has(key(rightScore))) {
      pages += 1
      rightItems += rightScore.items.length
      countDelta += 1
    }
  }
  // Field agreement only over pairs the validator accepted on BOTH sides.
  // Comparing two rejected items (null price, null originalPrice, null promo)
  // would agree on every field and inflate the percentages; the #367 audit
  // never has a rejected primary, so this is also the comparable denominator.
  const usable = pairs.filter((pair) => pair.left.valid && pair.right.valid)
  const agreement = (fn: (a: ScoredItem, b: ScoredItem) => boolean): number =>
    usable.length === 0
      ? 0
      : usable.filter((pair) => fn(pair.left, pair.right)).length / usable.length
  return {
    left: labels.left,
    right: labels.right,
    pages,
    matchedPairs: usable.length,
    namePairs: pairs.length,
    leftItems,
    rightItems,
    countDelta: pages === 0 ? 0 : countDelta / pages,
    nameJaccard: pages === 0 ? 0 : nameJaccard / pages,
    priceAgree: agreement(priceAgrees),
    unitAgree: agreement(unitAgrees),
    originalAgree: agreement(originalAgrees),
    promoAgree: agreement(promoAgrees),
  }
}

export interface ScopedAgreement extends Agreement {
  /** Pages only the left arm ran — coverage, deliberately not scored. */
  leftOnlyPages: number
  /** Pages only the right arm ran — coverage, deliberately not scored. */
  rightOnlyPages: number
}

/**
 * Agreement over the pages BOTH arms actually ran (OCR prompt lab verdict §1).
 *
 * `compareScores` must keep its missing-call semantics: a page present on one
 * side only is charged 100 % count delta and 0 Jaccard, so a dropped call
 * stays visible. But when the two arms were never scheduled to run the same
 * page count (20 vs 10), that penalty is a DENOMINATOR ARTIFACT, not a
 * disagreement — it reported a fake 50 % "prompt difference". This second
 * function intersects the page sets and reports the unshared pages as
 * coverage; `compareScores` is not rewritten.
 */
export function compareScoresScoped(
  left: readonly PageScore[],
  right: readonly PageScore[],
  labels: { left: string; right: string }
): ScopedAgreement {
  const key = (s: PageScore): string => `${s.store}/${s.period}/${s.filename}`
  const leftKeys = new Set(left.map(key))
  const rightKeys = new Set(right.map(key))
  const sharedLeft = left.filter((score) => rightKeys.has(key(score)))
  const sharedRight = right.filter((score) => leftKeys.has(key(score)))
  const agreement = compareScores(sharedLeft, sharedRight, labels)
  return {
    ...agreement,
    leftOnlyPages: left.filter((score) => !rightKeys.has(key(score))).length,
    rightOnlyPages: right.filter((score) => !leftKeys.has(key(score))).length,
  }
}

export function variantOf(scores: readonly PageScore[], variantId: string): PageScore[] {
  return scores.filter((s) => s.variantId === variantId)
}
