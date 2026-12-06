// Deterministic HTML validity date-span parser for Superindo v2 discovery.
// - katalog-super-hemat: HTML omits validity dates -> status: 'missing'
// - promo-koran: parses captions such as "SSRK 11-14 mei", "28 Nov - 01 Des",
//   "11-14 Mei 2026", "28 Des 2026 - 02 Jan 2027" with Indonesian/English month
//   names and Dec/Jan cross-year rollover anchored to capturedDateWib (±30 d).

import type { ValidDuring } from '@rumaq/contract-v2'

export interface HubValidity {
  status: 'missing' | 'parsed' | 'ambiguous'
  rawText: string | null
  validFrom: string | null
  validUntilInclusive: string | null
  validDuring: ValidDuring | null
  reason: string | null
}

const MONTH_MAP: Record<string, number> = {
  jan: 1,
  januari: 1,
  january: 1,
  feb: 2,
  februari: 2,
  february: 2,
  mar: 3,
  maret: 3,
  march: 3,
  apr: 4,
  april: 4,
  mei: 5,
  may: 5,
  jun: 6,
  juni: 6,
  june: 6,
  jul: 7,
  juli: 7,
  july: 7,
  agu: 8,
  ags: 8,
  agustus: 8,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  okt: 10,
  oktober: 10,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  nop: 11,
  nopember: 11,
  des: 12,
  desember: 12,
  dec: 12,
  december: 12,
}

const MAX_VALIDITY_DISTANCE_DAYS = 30
const MS_PER_DAY = 86_400_000
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/

function parseIsoUtcMs(isoDate: string): number | null {
  const m = ISO_DATE_RE.exec(isoDate)
  if (!m) return null
  const year = Number(m[1])
  const month = Number(m[2])
  const day = Number(m[3])
  const utc = Date.UTC(year, month - 1, day)
  const check = new Date(utc)
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null
  }
  return utc
}

function toIsoDate(year: number, month: number, day: number): string | null {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null
  if (month < 1 || month > 12 || day < 1 || day > 31) return null
  const utc = Date.UTC(year, month - 1, day)
  const d = new Date(utc)
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) {
    return null
  }
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

export function addIsoDays(isoDate: string, days: number): string {
  const ms = parseIsoUtcMs(isoDate)
  if (ms === null) {
    throw new Error(`Invalid ISO date: ${isoDate}`)
  }
  const d = new Date(ms + days * MS_PER_DAY)
  return `${String(d.getUTCFullYear()).padStart(4, '0')}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`
}

function parseMonthToken(token: string): number | null {
  const normalized = token.trim().toLowerCase().replace(/\.+$/, '')
  return MONTH_MAP[normalized] ?? null
}

function rangeDistanceDays(capturedDateWib: string, from: string, untilInclusive: string): number {
  const capMs = parseIsoUtcMs(capturedDateWib)
  const fromMs = parseIsoUtcMs(from)
  const untilMs = parseIsoUtcMs(untilInclusive)
  if (capMs === null || fromMs === null || untilMs === null) return Number.POSITIVE_INFINITY
  if (capMs < fromMs) return Math.round((fromMs - capMs) / MS_PER_DAY)
  if (capMs > untilMs) return Math.round((capMs - untilMs) / MS_PER_DAY)
  return 0
}

/** Return the explicit missing-validity descriptor for Katalog Super Hemat. */
export function katalogMissingValidity(): HubValidity {
  return {
    status: 'missing',
    rawText: null,
    validFrom: null,
    validUntilInclusive: null,
    validDuring: null,
    reason: 'katalog HTML omits validity dates; printed on brochure pages',
  }
}

interface ParsedSpanTokens {
  startDay: number
  startMonth: number
  startYear: number | null
  endDay: number
  endMonth: number
  endYear: number | null
}

// Pattern A: "DD Month [YYYY] <sep> DD Month [YYYY]"
const TWO_MONTH_SPAN_RE =
  /\b(\d{1,2})\s+([A-Za-z]{3,10}\.?)(?:\s+(\d{4}))?\s*(?:-|–|—|s\.?d\.?|sd|to|hingga|sampai)\s*(\d{1,2})\s+([A-Za-z]{3,10}\.?)(?:\s+(\d{4}))?\b/i

// Pattern B: "DD <sep> DD Month [YYYY]"
const SAME_MONTH_SPAN_RE =
  /\b(\d{1,2})\s*(?:-|–|—|s\.?d\.?|sd|to|hingga|sampai)\s*(\d{1,2})\s+([A-Za-z]{3,10}\.?)(?:\s+(\d{4}))?\b/i

function extractSpanTokens(rawCaption: string): ParsedSpanTokens | null {
  const twoMonth = TWO_MONTH_SPAN_RE.exec(rawCaption)
  if (twoMonth) {
    const startMonth = parseMonthToken(twoMonth[2]!)
    const endMonth = parseMonthToken(twoMonth[5]!)
    if (startMonth === null || endMonth === null) return null
    return {
      startDay: Number(twoMonth[1]),
      startMonth,
      startYear: twoMonth[3] ? Number(twoMonth[3]) : null,
      endDay: Number(twoMonth[4]),
      endMonth,
      endYear: twoMonth[6] ? Number(twoMonth[6]) : null,
    }
  }

  const sameMonth = SAME_MONTH_SPAN_RE.exec(rawCaption)
  if (sameMonth) {
    const month = parseMonthToken(sameMonth[3]!)
    if (month === null) return null
    const year = sameMonth[4] ? Number(sameMonth[4]) : null
    return {
      startDay: Number(sameMonth[1]),
      startMonth: month,
      startYear: year,
      endDay: Number(sameMonth[2]),
      endMonth: month,
      endYear: year,
    }
  }

  return null
}

function resolveCandidateYears(
  tokens: ParsedSpanTokens,
  capturedDateWib: string
): { validFrom: string; validUntilInclusive: string } | null {
  const capMs = parseIsoUtcMs(capturedDateWib)
  if (capMs === null) return null
  const capYear = Number(capturedDateWib.slice(0, 4))

  if (tokens.startYear !== null && tokens.endYear !== null) {
    const from = toIsoDate(tokens.startYear, tokens.startMonth, tokens.startDay)
    const until = toIsoDate(tokens.endYear, tokens.endMonth, tokens.endDay)
    if (!from || !until || from > until) return null
    return { validFrom: from, validUntilInclusive: until }
  }

  if (tokens.endYear !== null) {
    const endYear = tokens.endYear
    const startYear = tokens.startMonth > tokens.endMonth ? endYear - 1 : endYear
    const from = toIsoDate(startYear, tokens.startMonth, tokens.startDay)
    const until = toIsoDate(endYear, tokens.endMonth, tokens.endDay)
    if (!from || !until || from > until) return null
    return { validFrom: from, validUntilInclusive: until }
  }

  if (tokens.startYear !== null) {
    const startYear = tokens.startYear
    const endYear = tokens.endMonth < tokens.startMonth ? startYear + 1 : startYear
    const from = toIsoDate(startYear, tokens.startMonth, tokens.startDay)
    const until = toIsoDate(endYear, tokens.endMonth, tokens.endDay)
    if (!from || !until || from > until) return null
    return { validFrom: from, validUntilInclusive: until }
  }

  // Yearless span: evaluate capYear - 1, capYear, capYear + 1 and pick the
  // candidate with minimum distance to capturedDateWib (handles Dec/Jan rollover).
  let best: { validFrom: string; validUntilInclusive: string; distance: number } | null = null
  for (const candidateStartYear of [capYear - 1, capYear, capYear + 1]) {
    const candidateEndYear =
      tokens.endMonth < tokens.startMonth ? candidateStartYear + 1 : candidateStartYear
    const from = toIsoDate(candidateStartYear, tokens.startMonth, tokens.startDay)
    const until = toIsoDate(candidateEndYear, tokens.endMonth, tokens.endDay)
    if (!from || !until || from > until) continue
    const distance = rangeDistanceDays(capturedDateWib, from, until)
    if (!best || distance < best.distance) {
      best = { validFrom: from, validUntilInclusive: until, distance }
    }
  }
  return best ? { validFrom: best.validFrom, validUntilInclusive: best.validUntilInclusive } : null
}

/**
 * Deterministically parse a Promo Koran caption date span against capturedDateWib.
 * Flags `ambiguous` when unparseable, invalid calendar date, or > 30 days away.
 */
export function parsePromoKoranCaptionValidity(
  rawCaption: string | null | undefined,
  capturedDateWib: string
): HubValidity {
  const trimmed = rawCaption?.trim() ?? ''
  if (trimmed.length === 0) {
    return {
      status: 'missing',
      rawText: null,
      validFrom: null,
      validUntilInclusive: null,
      validDuring: null,
      reason: 'promo-koran caption is absent',
    }
  }

  const tokens = extractSpanTokens(trimmed)
  if (!tokens) {
    return {
      status: 'ambiguous',
      rawText: trimmed,
      validFrom: null,
      validUntilInclusive: null,
      validDuring: null,
      reason: `unable to deterministically parse date span from caption: ${JSON.stringify(trimmed)}`,
    }
  }

  const resolved = resolveCandidateYears(tokens, capturedDateWib)
  if (!resolved) {
    return {
      status: 'ambiguous',
      rawText: trimmed,
      validFrom: null,
      validUntilInclusive: null,
      validDuring: null,
      reason: `invalid calendar date or inverted range in caption: ${JSON.stringify(trimmed)}`,
    }
  }

  const distance = rangeDistanceDays(
    capturedDateWib,
    resolved.validFrom,
    resolved.validUntilInclusive
  )
  if (distance > MAX_VALIDITY_DISTANCE_DAYS) {
    return {
      status: 'ambiguous',
      rawText: trimmed,
      validFrom: resolved.validFrom,
      validUntilInclusive: resolved.validUntilInclusive,
      validDuring: null,
      reason: `resolved validity ${resolved.validFrom}..${resolved.validUntilInclusive} is ${distance} days from capturedDateWib (${capturedDateWib}), exceeding ±${MAX_VALIDITY_DISTANCE_DAYS}d`,
    }
  }

  return {
    status: 'parsed',
    rawText: trimmed,
    validFrom: resolved.validFrom,
    validUntilInclusive: resolved.validUntilInclusive,
    validDuring: {
      lower: resolved.validFrom,
      upper: addIsoDays(resolved.validUntilInclusive, 1),
    },
    reason: null,
  }
}

/** Aggregate per-slide captions across a promo-koran hub into a single HubValidity. */
export function aggregatePromoKoranValidity(
  captions: readonly (string | null | undefined)[],
  capturedDateWib: string
): HubValidity {
  const nonEmpty = captions.map((c) => c?.trim() ?? '').filter((c) => c.length > 0)
  if (nonEmpty.length === 0) {
    return parsePromoKoranCaptionValidity(null, capturedDateWib)
  }
  const results = nonEmpty.map((caption) =>
    parsePromoKoranCaptionValidity(caption, capturedDateWib)
  )
  const ambiguous = results.find((r) => r.status === 'ambiguous')
  if (ambiguous) return ambiguous

  const parsed = results.filter((r) => r.status === 'parsed')
  if (parsed.length === 0) {
    return parsePromoKoranCaptionValidity(null, capturedDateWib)
  }
  const first = parsed[0]!
  const conflict = parsed.find(
    (r) => r.validFrom !== first.validFrom || r.validUntilInclusive !== first.validUntilInclusive
  )
  if (conflict) {
    return {
      status: 'ambiguous',
      rawText: nonEmpty.join(' | '),
      validFrom: null,
      validUntilInclusive: null,
      validDuring: null,
      reason: `conflicting slide validity windows: ${first.validFrom}..${first.validUntilInclusive} vs ${conflict.validFrom}..${conflict.validUntilInclusive}`,
    }
  }
  return first
}
