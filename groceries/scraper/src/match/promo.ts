// Port of haqita scripts/matching/promo_parser.py — Indonesian promo text
// parsing (effective unit price math) and OCR period parsing. Ported
// faithfully; deliberate divergences from the port:
//   - toIsoDate rejects impossible OCR dates ("45 Mei");
//   - parsePeriod optionally anchors on the run's observation date
//     (QA-02/QA-03 of the 2026-11-18 OCR QA, pipeline issue #160): a printed
//     year further than one year from the observation is a misread and snaps
//     to the observation year, year-less ranges ("16, 18,19 NOV") use the
//     observation year, a trailing Rupiah amount is stripped before matching,
//     and the page-level campaign period can be passed in as the fallback for
//     tiles whose own text yields no date.
//
// Trimmed vs haqita: the display-layer helpers (title-casing,
// normalization, categorization — promo_parser's `__main__` block) are NOT
// ported; nothing in src/ consumed them. They return with their future
// consumer (the /prices UI) and remain readable in haqita history.
//
// Effective unit price math:
// - bundle_buy / get_free / multi_price: division (per-piece price from total bundle)
// - discount_pct / discount_fixed: NO math. The OCR captures the post-discount
//   price in the `price` field per the OCR prompt rules, so applying the
//   discount again would double-discount and produce a too-low value.

export type PromoKind =
  | 'bundle_buy'
  | 'get_free'
  | 'discount_pct'
  | 'discount_fixed'
  | 'multi_price'
  | 'single'

export interface PromoResult {
  promoType: PromoKind
  effectiveUnitPrice: number
}

// Ordered patterns — first match wins.
const PATTERNS: [RegExp, PromoKind][] = [
  // "Beli 2 Gratis 1" / "Beli 3 Gratis 1" / "Buy 1 Get 1"
  [/(?:beli|buy)\s+(\d+)\s*(?:gratis|free|get)\s+(\d+)/i, 'get_free'],
  // "DAPAT 5 pcs" / "dapat 3 buah" / "2 Pack"
  [/(?:dapat|get)\s+(\d+)\s*(?:pcs|buah|pack)?/i, 'bundle_buy'],
  // "2/Rp 10.000" or "3 pcs / Rp15.000"
  [/(\d+)\s*(?:pcs|buah)?\s*\/\s*(?:Rp\.?\s*)?([\d.,]+)/i, 'multi_price'],
  // "Diskon 20%"
  [/diskon\s+(\d+)\s*%/i, 'discount_pct'],
  // "Hemat Rp 5.000"
  [/hemat\s+(?:Rp\.?\s*)?([\d.,]+)/i, 'discount_fixed'],
]

/** Convert '15.000' or '15,000' to 15000. */
function parsePrice(raw: string): number {
  return Number.parseInt(raw.replace(/\./g, '').replace(/,/g, ''), 10)
}

function parseSinglePromo(promoText: string, basePrice: number): PromoResult {
  for (const [pattern, kind] of PATTERNS) {
    const m = pattern.exec(promoText)
    if (!m) continue
    if (kind === 'get_free') {
      const total = Number.parseInt(m[1]!, 10) + Number.parseInt(m[2]!, 10)
      return {
        promoType: 'get_free',
        effectiveUnitPrice: Math.max(1, Math.floor(basePrice / total)),
      }
    }
    if (kind === 'bundle_buy') {
      const count = Number.parseInt(m[1]!, 10)
      return {
        promoType: 'bundle_buy',
        effectiveUnitPrice: Math.max(1, Math.floor(basePrice / count)),
      }
    }
    if (kind === 'multi_price') {
      const count = Number.parseInt(m[1]!, 10)
      const price = parsePrice(m[2]!)
      return {
        promoType: 'multi_price',
        effectiveUnitPrice: Math.max(1, Math.floor(price / count)),
      }
    }
    if (kind === 'discount_pct' || kind === 'discount_fixed') {
      // OCR already captured the post-discount price — no further math.
      return { promoType: kind, effectiveUnitPrice: basePrice }
    }
  }

  return { promoType: 'single', effectiveUnitPrice: basePrice }
}

const singleResult = (basePrice: number): PromoResult => ({
  promoType: 'single',
  effectiveUnitPrice: basePrice,
})

/**
 * Parse promo text against the base (OCR) price. Accepts a single string, a
 * list of strings, or null. When given a list, each entry is parsed
 * independently and the result with the lowest effective unit price (best
 * deal for the customer) wins.
 */
export function parsePromo(
  promoText: string | string[] | null | undefined,
  basePrice: number
): PromoResult {
  if (!promoText) return singleResult(basePrice)

  const promoList = (
    typeof promoText === 'string' ? [promoText] : promoText.filter((p) => p && p.trim().length > 0)
  ).map((p) => String(p))

  if (promoList.length === 0) return singleResult(basePrice)

  const results = promoList.map((p) => parseSinglePromo(p, basePrice))

  const matched = results.filter((r) => r.promoType !== 'single')
  const best =
    matched.length > 0
      ? matched.reduce((a, b) => (b.effectiveUnitPrice < a.effectiveUnitPrice ? b : a))
      : results[0]!

  return { promoType: best.promoType, effectiveUnitPrice: best.effectiveUnitPrice }
}

// ---------------------------------------------------------------------------
// Date parsing
// ---------------------------------------------------------------------------

const MONTHS: Record<string, string> = {
  jan: '01',
  feb: '02',
  mar: '03',
  apr: '04',
  mei: '05',
  jun: '06',
  jul: '07',
  agu: '08',
  sep: '09',
  okt: '10',
  nov: '11',
  des: '12',
  may: '05',
  aug: '08',
  oct: '10',
  dec: '12',
}

function toIsoDate(day: number, monthStr: string, year: string): string | null {
  const month = MONTHS[monthStr.toLowerCase().slice(0, 3)]
  if (!month) return null
  // OCR digits can be impossible ("45 Mei", "30 Feb"): round-trip through
  // Date UTC so only dates that actually exist are emitted.
  const date = new Date(Date.UTC(Number(year), Number(month) - 1, day))
  const exists =
    date.getUTCFullYear() === Number(year) &&
    date.getUTCMonth() === Number(month) - 1 &&
    date.getUTCDate() === day
  return exists ? `${year}-${month}-${String(day).padStart(2, '0')}` : null
}

/**
 * QA-02/QA-03 observation anchor (2026-11-18 OCR QA, pipeline issue #160):
 * the run's observation date, parsed to the (year, month) pair the year bound
 * and the year-less anchoring need. Unparseable/absent → null, which turns
 * BOTH guards off (the legacy parse — no bound, no year-less matching).
 */
interface ObsAnchor {
  year: number
  /** 1-12. */
  month: number
}

function obsAnchor(observedDate: string | null | undefined): ObsAnchor | null {
  const m = /^(\d{4})-(\d{2})/.exec(observedDate ?? '')
  if (!m) return null
  return { year: Number(m[1]), month: Number(m[2]) }
}

export interface ParsePeriodOptions {
  /**
   * The run's observation date ("2026-11-12"). Anchors the two guards that
   * need a "today" (QA-02/QA-03): the printed-year plausibility bound and the
   * year a year-less date range uses. Absent → the legacy behaviour: an
   * unbounded parse of the printed text, no year-less matching.
   */
  observedDate?: string | null
  /**
   * The page-level campaign period text (the brochure header, e.g.
   * "Berlaku 16-19 NOV 2026" — buildPayload derives it per page from the
   * tiles that carry it). Used ONLY when the tile's own text yields no date
   * at all: a tile that parsed a (partial) period keeps it, and the campaign
   * text faces the same plausibility bound as tile text.
   */
  campaignPeriod?: string | null
}

/**
 * A printed year further than one year from the observation year is a misread
 * (the 28 JAWA-7 rows that said 2020 under a "… November 2026" header). The
 * ±1 window keeps the legitimate Dec→Jan cross-year ranges; beyond it the
 * observation year wins, keeping the printed month/day.
 */
function boundYear(year: number, obs: ObsAnchor): number {
  return Math.abs(year - obs.year) <= 1 ? year : obs.year
}

/**
 * A year-less date uses the observation year — unless the calendar distance
 * says otherwise: a candidate more than half a year after the observation is
 * LAST year's repeat (a "27-31 DES" tile observed in early January), one more
 * than half a year before is NEXT year's pre-print ("2-5 JAN" observed in
 * December). Both shifts move the date closer to the observation, so the rule
 * is deterministic and can never loop. Month-index distance only — a day or
 * two on either side of the boundary is inside the promo-period noise.
 */
const ROLL_MONTHS = 6

function yearlessAnchorYear(month: number, obs: ObsAnchor): number {
  const monthDiff = month - obs.month
  if (monthDiff > ROLL_MONTHS) return obs.year - 1
  if (monthDiff < -ROLL_MONTHS) return obs.year + 1
  return obs.year
}

/**
 * One printed date with an explicit year: the year is bounded against the
 * observation (QA-02), the month/day survive as printed.
 */
function datedDay(
  day: number,
  monthStr: string,
  year: string,
  obs: ObsAnchor | null
): string | null {
  const printed = Number(year)
  return toIsoDate(day, monthStr, String(obs ? boundYear(printed, obs) : printed))
}

/**
 * One year-less printed date: the observation year (possibly rolled per
 * `yearlessAnchorYear`) supplies the year. Requires an anchor — without one
 * there is no year to use and the date yields nothing.
 */
function yearlessDay(day: number, monthStr: string, obs: ObsAnchor): string | null {
  const month = MONTHS[monthStr.toLowerCase().slice(0, 3)]
  if (!month) return null
  return toIsoDate(day, monthStr, String(yearlessAnchorYear(Number(month), obs)))
}

/**
 * Two date bounds from one printed day list ("16, 18,19 NOV"): the list is a
 * SET of printed dates, so the range covers it from the smallest to the
 * largest day regardless of print order.
 */
function dayListBounds(list: string): [number, number] | null {
  const days = list
    .split(/[,;&]/)
    .map((day) => Number(day.trim()))
    .filter((day) => Number.isInteger(day) && day > 0)
  if (days.length === 0) return null
  return [Math.min(...days), Math.max(...days)]
}

/**
 * A multi-bound range publishes BOTH bounds or nothing (the #187-review A4
 * fail-closed rule, extended by A5 to nonexistent bounds): an inverted pair
 * ("20 - 3 Mei 2026") is a misread, and a bound that died on the
 * existence round-trip (a "29 Februari" whose ±1-year snap landed on a
 * non-leap year) would otherwise degrade to a half-window that reads as an
 * open-ended period. A complete, ordered pair passes through. (The
 * flash-suppression signal reads the raw multi-day shape separately —
 * `printsMultipleDays` — so this collapse never silences it.)
 */
function closedPair(pair: [string | null, string | null]): [string | null, string | null] {
  if (!pair[0] || !pair[1]) return [null, null]
  return pair[0] > pair[1] ? [null, null] : pair
}

/**
 * QA-03: a Rupiah amount trailing the dates ("… NOV 44.900") is the promo
 * price, not part of the period — strip it before matching. Two printed
 * forms: an explicit Rp-prefixed number and a thousands-separated number
 * ("44.900", "3.990", "1.299.000"). A bare digit run is NEVER stripped — that
 * is how years print ("13-19 November 2026"), and the year-bearing patterns
 * below need it.
 */
function stripTrailingPrice(text: string): string {
  return text
    .replace(/\s+rp\.?\s*[\d.,]+\s*$/i, '')
    .replace(/\s+\d{1,3}(?:[.,]\d{3})+\s*$/, '')
    .trim()
}

/**
 * Parse an OCR'd period string into (validFrom, validUntil) ISO dates.
 * Port of haqita promo_parser.parse_period (canonical home; the pipeline
 * re-exports this), extended with the observation-anchored guards of
 * QA-02/QA-03 (see ParsePeriodOptions).
 *
 * Year-bearing patterns run BEFORE the year-less ones so an explicit year is
 * never ignored (a year-less match would silently re-anchor the date to the
 * observation year even where the text says otherwise). Inside each half the
 * more specific shape wins: a two-date range before a single-month range
 * (otherwise "… 2026 - 3 Jan 2027" would parse as "26 - 3 Jan 2027"), a day
 * list before a bare single date (otherwise "16, 18,19 NOV" would parse as
 * "19 NOV").
 */
function parsePeriodText(period: string, obs: ObsAnchor | null): [string | null, string | null] {
  const text = stripTrailingPrice(period)

  // Two-date range with years: "28 Des 2026 - 3 Jan 2027" — the Dec→Jan
  // cross-year range prints each date with its own month and year.
  const range2 = /(\d{1,2})\s+(\w+)\s+(\d{4})\s*[-–—]\s*(\d{1,2})\s+(\w+)\s+(\d{4})/.exec(text)
  if (range2) {
    return closedPair([
      datedDay(Number(range2[1]), range2[2]!, range2[3]!, obs),
      datedDay(Number(range2[4]), range2[5]!, range2[6]!, obs),
    ])
  }

  // Same-month range with a year: "7 - 20 Mei 2026", "14-17 Mei 2026",
  // "Berlaku 1-15 Mei 2026" — and QA-02's shape, "Promo periode 13-19
  // November 2020", whose misread year must face the plausibility bound.
  const range = /(\d{1,2})\s*[-–—]\s*(\d{1,2})\s+(\w+)\s+(\d{4})/.exec(text)
  if (range) {
    // The #187-review A4 shape: a printed-backwards day pair ("20 - 3 Mei")
    // must fail closed like the two-date path above, never publish the
    // inverted window.
    return closedPair([
      datedDay(Number(range[1]), range[3]!, range[4]!, obs),
      datedDay(Number(range[2]), range[3]!, range[4]!, obs),
    ])
  }

  // Day list with a year: "16, 18,19 NOV 2026", "13 & 15 Mei 2026"
  const dayListY = /(\d{1,2}(?:\s*[,;&]\s*\d{1,2})+)\s+(\w+)\s+(\d{4})/.exec(text)
  if (dayListY) {
    const bounds = dayListBounds(dayListY[1]!)
    if (bounds) {
      return closedPair([
        datedDay(bounds[0], dayListY[2]!, dayListY[3]!, obs),
        datedDay(bounds[1], dayListY[2]!, dayListY[3]!, obs),
      ])
    }
  }

  // Single end date with a year: "s/d 20 Mei 2026", "sd. 20 Mei 2026",
  // "sampai/until ..."
  const until = /(?:s[/.]?d|sampai|until)\s+(\d{1,2})\s+(\w+)\s+(\d{4})/i.exec(text)
  if (until) {
    return [null, datedDay(Number(until[1]), until[2]!, until[3]!, obs)]
  }

  // Bare single date with a year: "20 Mei 2026"
  const single = /(\d{1,2})\s+(\w+)\s+(\d{4})/.exec(text)
  if (single) {
    return [null, datedDay(Number(single[1]), single[2]!, single[3]!, obs)]
  }

  // ---- Year-less forms: only with an observation anchor to take the year
  // from (QA-03). Without one there is nothing to parse a date out of.
  if (!obs) return [null, null]

  // Year-less single end date: "s/d 19 NOV". The match scans past numbers
  // followed by non-month words ("s/d 2 UNIT") — the month word is the gate,
  // and the first month word wins.
  const untilL = firstMonthMatch(text, /(?:s[/.]?d|sampai|until)\s+(\d{1,2})\s+(\w+)/i)
  if (untilL) {
    return [null, yearlessDay(Number(untilL[1]), untilL[2]!, obs)]
  }

  // Year-less two-date range across months: "28 DES - 3 JAN" — each end
  // anchors independently, so the December end stays in the observation
  // year while the January end rolls to the next.
  const range2L = /(\d{1,2})\s+(\w+)\s*[-–—]\s*(\d{1,2})\s+(\w+)/.exec(text)
  if (range2L) {
    return closedPair([
      yearlessDay(Number(range2L[1]), range2L[2]!, obs),
      yearlessDay(Number(range2L[3]), range2L[4]!, obs),
    ])
  }

  // Year-less same-month range: "16-19 NOV", "13 - 19 November"
  const rangeL = /(\d{1,2})\s*[-–—]\s*(\d{1,2})\s+(\w+)/.exec(text)
  if (rangeL) {
    return closedPair([
      yearlessDay(Number(rangeL[1]), rangeL[3]!, obs),
      yearlessDay(Number(rangeL[2]), rangeL[3]!, obs),
    ])
  }

  // Year-less day list: "16, 18,19 NOV", "13 & 15 NOV", "16, 18 & 19 NOV" —
  // the Superindo promo-sentence shape ("HARGA PROMO 16, 18,19 NOV 44.900"
  // after the trailing price is stripped).
  const dayListL = /(\d{1,2}(?:\s*[,;&]\s*\d{1,2})+)\s+(\w+)/.exec(text)
  if (dayListL) {
    const bounds = dayListBounds(dayListL[1]!)
    if (bounds) {
      return closedPair([
        yearlessDay(bounds[0], dayListL[2]!, obs),
        yearlessDay(bounds[1], dayListL[2]!, obs),
      ])
    }
  }

  // Year-less bare single date: "14 NOVEMBER" (the one-day price shape). The
  // match scans past numbers followed by non-month words — "PROMO 1 HARI!
  // 14 NOVEMBER" must reach its real date, not die on the "1 HARI" prefix.
  const singleL = firstMonthMatch(text, /(\d{1,2})\s+(\w+)/)
  if (singleL) {
    return [null, yearlessDay(Number(singleL[1]), singleL[2]!, obs)]
  }

  return [null, null]
}

/**
 * First regex match whose trailing word is a month — the year-less patterns
 * use the month word as their gate, so a candidate that names no month ("1
 * HARI", "MAX 2 UNIT") is skipped and the scan continues. No candidate names
 * a month → null.
 */
function firstMonthMatch(text: string, pattern: RegExp): RegExpExecArray | null {
  const re = new RegExp(
    pattern.source,
    pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`
  )
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    if (MONTHS[m[2]!.toLowerCase().slice(0, 3)]) return m
  }
  return null
}

/**
 * Parse an OCR'd period string into (validFrom, validUntil) ISO dates,
 * optionally anchored on the run's observation date and backed by the
 * page-level campaign period (QA-02/QA-03 — see ParsePeriodOptions).
 */
export function parsePeriod(
  period: string | null | undefined,
  options: ParsePeriodOptions = {}
): [string | null, string | null] {
  if (!period) {
    // No text of its own: the campaign period is the whole story (QA-03).
    if (options.campaignPeriod) {
      return parsePeriodText(options.campaignPeriod, obsAnchor(options.observedDate))
    }
    return [null, null]
  }

  const own = parsePeriodText(period, obsAnchor(options.observedDate))
  // A tile that parsed ANY date keeps it — the campaign fallback exists only
  // for the tiles whose own promo text yields nothing.
  if (own[0] || own[1]) return own
  if (options.campaignPeriod) {
    return parsePeriodText(options.campaignPeriod, obsAnchor(options.observedDate))
  }
  return [null, null]
}

// ---------------------------------------------------------------------------
// Date-qualified price selection (QA-01 of the 2026-11-18 OCR QA, issue #160)
// ---------------------------------------------------------------------------

/**
 * The one-day promo marker ("PROMO 1 HARI! 14 NOVEMBER"): the tile's flash
 * price is valid on its printed day ONLY. The marker is deliberately the full
 * phrase — a bare "1 hari" could ride unrelated chips ("beli 2 dalam 1 hari").
 */
const ONE_DAY_PROMO = /promo\s*1\s*hari/i

/**
 * One date-qualified price branch printed on the tile: the dates the branch
 * covers (parsed through the same seam `parsePeriod` uses — year bound,
 * year-less anchoring, trailing-price strip) and the Rupiah amount printed
 * with it ("HARGA PROMO 13 & 15 NOV 3.990").
 */
export interface DatedPriceBranch {
  from: string | null
  until: string | null
  price: number
}

/**
 * The date-qualified price decision for one tile under one observation date.
 */
export interface DatedPriceSelection {
  /**
   * The price that publishes for this observation date: the emitted price
   * when the tile's dominant price stands, or the covering branch's price
   * when a date-qualified branch takes over.
   */
  price: number
  /**
   * The branch's own period, set ONLY when a branch price replaces the
   * emitted one (the published price must carry the window it applies to).
   * Null keeps the caller's own period parsing untouched.
   */
  period: [string | null, string | null] | null
  /**
   * True when the tile's only price is a one-day ("PROMO 1 HARI") price for a
   * DIFFERENT day: there is no price to publish under this observation date —
   * the caller rejects/excludes the row instead of publishing a past/future
   * flash price as today's price (the QA-01 defect: 3.490 published under a
   * 13-Nov observation whose price was 3.990).
   */
  offDay: boolean
}

/**
 * Take a trailing Rupiah amount off a promo sentence — the same two printed
 * shapes `stripTrailingPrice` removes (an explicit Rp-prefixed number, a
 * thousands-separated number), kept here as a PARSER (the value matters for a
 * price branch, not just its removal). A bare digit run is never taken (that
 * is how years print). Null when the text does not end in a price.
 */
function takeTrailingPrice(text: string): { rest: string; price: number } | null {
  const rp = /\s+rp\.?\s*([\d.,]+)\s*$/i.exec(text)
  if (rp) {
    const price = Number.parseInt(rp[1]!.replace(/\./g, '').replace(/,/g, ''), 10)
    return Number.isFinite(price) ? { rest: text.slice(0, rp.index).trim(), price } : null
  }
  const separated = /\s+(\d{1,3}(?:[.,]\d{3})+)\s*$/.exec(text)
  if (separated) {
    const price = Number.parseInt(separated[1]!.replace(/\./g, '').replace(/,/g, ''), 10)
    return Number.isFinite(price) ? { rest: text.slice(0, separated.index).trim(), price } : null
  }
  return null
}

function isoDay(from: string | null, until: string | null): [string, string] | null {
  const lo = from ?? until
  const hi = until ?? from
  if (!lo || !hi) return null
  return lo <= hi ? [lo, hi] : [hi, lo]
}

/**
 * Does the (trailing-price-stripped) text print MORE THAN ONE day — a range
 * or a day list, month-gated like the parser (a shape whose bound words name
 * no month yields no dates and never set the signal either) — regardless of
 * whether those days survive parsing? The #194-review A1 backstop:
 * `closedPair` collapses a malformed range to [null, null], and without this
 * raw-text check a "PROMO 1 HARI" tile whose dates fail closed ("20 - 3 Mei
 * 2026", a "29 Februari" snapped onto a non-leap year) would read as
 * dateless — silently disabling rule 4's off-day suppression so the flash
 * amount publishes under today's date (the QA-01 defect shape). The marker
 * says ONE day; several printed days stay a contradiction the pipeline
 * cannot resolve.
 */
const MULTI_DAY_SHAPES: RegExp[] = [
  // Same-month range: "20 - 3 Mei 2026", "25-27 OKT" — the month word trails
  // the second bound.
  /(\d{1,2})\s*[-–—]\s*(\d{1,2})\s+(\w+)/,
  // Cross-month range: "28 DES - 3 JAN" — a month word may sit on either
  // side of the dash.
  /(\d{1,2})\s+(\w+)\s*[-–—]\s*(\d{1,2})\s+(\w+)/,
  // Day list: "25, 26 & 27 OKTOBER", "16, 18,19 NOV".
  /(\d{1,2}(?:\s*[,;&]\s*\d{1,2})+)\s+(\w+)/,
]

function printsMultipleDays(text: string): boolean {
  const stripped = stripTrailingPrice(text)
  return MULTI_DAY_SHAPES.some((shape) => {
    const re = new RegExp(shape.source, shape.flags.includes('g') ? shape.flags : `${shape.flags}g`)
    let m: RegExpExecArray | null
    while ((m = re.exec(stripped)) !== null) {
      // Any month word inside the matched span lights the signal — digits
      // cannot be months, so scanning the whole capture list is safe.
      if (m.slice(1).some((word) => word !== undefined && MONTHS[word.toLowerCase().slice(0, 3)])) {
        return true
      }
    }
    return false
  })
}

/**
 * Select the price a tile publishes for the run's observation date (QA-01).
 *
 * The tile's text can carry date-qualified price branches: the one-day flash
 * price ("PROMO 1 HARI! 14 NOVEMBER" — the visually dominant price the model
 * emits as `price`) and dated promo prices ("HARGA PROMO 13 & 15 NOV 3.990" —
 * the amount printed inside the sentence). Branch dates are parsed through
 * the SAME seam as periods (see ParsePeriodOptions — the observation-anchored
 * year bound and year-less rules), never re-parsed ad hoc.
 *
 * Selection:
 *   1. the flash day itself → the emitted price stands (it IS the flash
 *      price — both QA-01 tiles emitted their flash amount);
 *   2. a dated branch covering the observation → that branch's price, with
 *      the branch's own period attached;
 *   3. no covering branch but dated branches printed → the first branch's
 *      price (the campaign price) with its period attached — an honest row
 *      whose period discloses the window, never a wrong-day flash price;
 *   4. only a flash price the observation cannot be proven to hit — a
 *      single-day flash for another day, or the ambiguous multi-day range a
 *      "1 HARI" marker can carry → `offDay` (nothing to publish);
 *   5. no date-qualified branches at all → the emitted price stands.
 *
 * A branch derived from a flash-marked text ("PROMO 1 HARI! … Rp 3.490")
 * never serves as the campaign fallback: a one-day price stays a one-day
 * price regardless of where its amount was printed. The emitted price is
 * assumed to be the flash price whenever a flash chip is present and the
 * observation misses its day — that is the model behaviour the QA run
 * measured (both defect tiles emitted the flash amount), and the fallback in
 * rule 3 covers the tiles that also print a campaign price.
 *
 * One printed clause per promo entry is assumed (the model's array shape:
 * "HARGA PROMO 13 & 15 NOV 3.990" is its own entry, as on every QA-01/QA-03
 * tile); a branch is a trailing price whose remainder parses to dates, so a
 * clause without dates (a regional chip "SUMATERA Rp 4.790") is never one.
 * When several dated branches print, the first in text order wins the
 * fallback — deterministic.
 */
export function selectDatedPrice(input: {
  promo: readonly string[] | null
  period: string | null
  price: number
  observedDate: string
}): DatedPriceSelection {
  const { promo, period, price, observedDate } = input
  const texts = [...(promo ?? []), ...(period ? [period] : [])]
  if (texts.length === 0) return { price, period: null, offDay: false }
  const obs = obsAnchor(observedDate)

  // One-day flash branches: marker + the date(s) printed with it. A malformed
  // observation date disables the whole selection (the parsePeriod rule: no
  // anchor, no year-less parsing, no coverage comparison against garbage).
  let flash: [string, string] | null = null
  // A flash-marked text that parsed ANY date — including an ambiguous
  // multi-day range (see below). Rule 4's off-day suppression keys on it.
  let flashSeen = false
  const branches: DatedPriceBranch[] = []
  if (obs) {
    for (const text of texts) {
      const [from, until] = parsePeriodText(text, obs)
      if (ONE_DAY_PROMO.test(text)) {
        const range = isoDay(from, until)
        if (range && range[0] === range[1]) flash = range
        // A multi-day range inside a "PROMO 1 HARI" sentence is a
        // contradiction the pipeline cannot resolve — the marker says the
        // price is valid on ONE day, the dates list several, and nothing on
        // the tile says which. Fail closed (the B3 note on this PR): the
        // flash never covers, so the row suppresses (rule 4) unless a dated
        // branch takes over — never publishes the flash amount on ANY of the
        // listed days. The signal reads the RAW text too (#194-review A1):
        // closedPair fails a malformed range closed to [null, null], but the
        // tile still printed several days, so the ambiguity survives the
        // collapse and the row must still suppress.
        if (range || printsMultipleDays(text)) flashSeen = true
        // A price printed inside the flash sentence is the flash price —
        // never a campaign fallback branch (the rule-4 guard).
        continue
      }
      const taken = takeTrailingPrice(text)
      if (!taken) continue
      const [branchFrom, branchUntil] = parsePeriodText(taken.rest, obs)
      if (!branchFrom && !branchUntil) continue
      branches.push({ from: branchFrom, until: branchUntil, price: taken.price })
    }
  }

  if (flash && observedDate >= flash[0] && observedDate <= flash[1]) {
    // Rule 1: the flash day — the emitted price is today's price.
    return { price, period: null, offDay: false }
  }

  const covering = branches.find((branch) => {
    const range = isoDay(branch.from, branch.until)
    return range !== null && observedDate >= range[0] && observedDate <= range[1]
  })
  if (covering) {
    // Rule 2: the covering branch. An equal price changes nothing (the
    // QA-03 tiles already publish exactly this way); a different one
    // substitutes with the branch's own period attached.
    if (covering.price === price) return { price, period: null, offDay: false }
    return { price: covering.price, period: [covering.from, covering.until], offDay: false }
  }

  if (branches.length > 0) {
    // Rule 3: no branch covers the observation — the campaign price with its
    // period attached, so the row discloses the window it belongs to (an
    // observation outside every branch must never read as "today's price").
    // The branch period overrides the caller's parse on purpose: it is the
    // window the published price actually applies to.
    const fallback = branches[0]!
    return { price: fallback.price, period: [fallback.from, fallback.until], offDay: false }
  }

  if (flash || flashSeen) {
    // Rule 4: the only date-qualified price is a flash price the observation
    // cannot be proven to hit — a single-day flash for another day, or the
    // ambiguous multi-day "1 HARI" sentence above.
    return { price, period: null, offDay: true }
  }

  // Rule 5: no date-qualified branches — the emitted price stands.
  return { price, period: null, offDay: false }
}
