// Port of haqita tests/matching/test_promo_parser.py — cases verbatim. The
// display-layer helpers (normalize/categorize/standardize) are not ported
// (see src/match/promo.ts header) — their haqita-parity tests went with
// them and return with the future consumer.

import { describe, expect, it } from 'vite-plus/test'

import { parsePeriod, parsePromo, selectDatedPrice } from '../../src/match/promo.js'

// ---------------------------------------------------------------------------
// parsePromo
// ---------------------------------------------------------------------------

describe('parsePromo', () => {
  it('parses "DAPAT 5 pcs" as bundle_buy with divided price', () => {
    const result = parsePromo('DAPAT 5 pcs', 15500)
    expect(result.promoType).toBe('bundle_buy')
    expect(result.effectiveUnitPrice).toBe(3100)
  })

  it('parses "dapat 3 buah"', () => {
    const result = parsePromo('dapat 3 buah', 30000)
    expect(result.promoType).toBe('bundle_buy')
    expect(result.effectiveUnitPrice).toBe(10000)
  })

  it('parses "Beli 2 Gratis 1" as get_free', () => {
    const result = parsePromo('Beli 2 Gratis 1', 30000)
    expect(result.promoType).toBe('get_free')
    expect(result.effectiveUnitPrice).toBe(10000)
  })

  it('discount_pct applies no further math — OCR price is post-discount', () => {
    const result = parsePromo('Diskon 20%', 100000)
    expect(result.promoType).toBe('discount_pct')
    expect(result.effectiveUnitPrice).toBe(100000)
  })

  it('discount_pct with a different base', () => {
    const result = parsePromo('Diskon 25%', 24900)
    expect(result.promoType).toBe('discount_pct')
    expect(result.effectiveUnitPrice).toBe(24900)
  })

  it('hemat fixed applies no math either', () => {
    const result = parsePromo('Hemat Rp 5.000', 20000)
    expect(result.promoType).toBe('discount_fixed')
    expect(result.effectiveUnitPrice).toBe(20000)
  })

  it('parses "3 pcs / Rp15.000" as multi_price', () => {
    const result = parsePromo('3 pcs / Rp15.000', 15000)
    expect(result.promoType).toBe('multi_price')
    expect(result.effectiveUnitPrice).toBe(5000)
  })

  it('null promo is single at base price', () => {
    const result = parsePromo(null, 15000)
    expect(result.promoType).toBe('single')
    expect(result.effectiveUnitPrice).toBe(15000)
  })

  it('empty promo is single', () => {
    expect(parsePromo('', 15000).promoType).toBe('single')
  })

  it('unrecognized promo text is single at base price', () => {
    const result = parsePromo('Harga Spesial', 15000)
    expect(result.promoType).toBe('single')
    expect(result.effectiveUnitPrice).toBe(15000)
  })

  it('accepts a single-item array', () => {
    const result = parsePromo(['DAPAT 5 pcs'], 15500)
    expect(result.promoType).toBe('bundle_buy')
    expect(result.effectiveUnitPrice).toBe(3100)
  })

  it('picks the best deal across multiple entries', () => {
    const result = parsePromo(['DISKON 20%', 'Beli 2 Gratis 1'], 100000)
    // DISKON 20%: 100000 (no math), Beli 2 Gratis 1: 33333
    expect(result.promoType).toBe('get_free')
    expect(result.effectiveUnitPrice).toBe(33333)
  })

  it('empty array is single', () => {
    const result = parsePromo([], 15000)
    expect(result.promoType).toBe('single')
    expect(result.effectiveUnitPrice).toBe(15000)
  })

  it('mixed match/no-match entries fall back to the recognized best', () => {
    const result = parsePromo(['DISKON 20%', 'Harga Spesial'], 100000)
    // DISKON 20% no longer applies math → effective = 100000;
    // "Harga Spesial" (unrecognized) → 100000. Best (lowest) = 100000.
    expect(result.promoType).toBe('discount_pct')
    expect(result.effectiveUnitPrice).toBe(100000)
  })
})

// ---------------------------------------------------------------------------
// parsePeriod
// ---------------------------------------------------------------------------

describe('parsePeriod', () => {
  it('parses a same-month range', () => {
    expect(parsePeriod('7 - 20 Mei 2026')).toEqual(['2026-05-07', '2026-05-20'])
  })

  it('parses a compact range', () => {
    expect(parsePeriod('14-17 Mei 2026')).toEqual(['2026-05-14', '2026-05-17'])
  })

  it('parses October (Okt)', () => {
    expect(parsePeriod('1 - 15 Okt 2026')).toEqual(['2026-10-01', '2026-10-15'])
  })

  it('parses August (Agu)', () => {
    expect(parsePeriod('1 - 10 Agu 2026')).toEqual(['2026-08-01', '2026-08-10'])
  })

  it('null and empty parse to nothing', () => {
    expect(parsePeriod(null)).toEqual([null, null])
    expect(parsePeriod('')).toEqual([null, null])
  })

  it('unparseable text yields nothing', () => {
    expect(parsePeriod('some random text')).toEqual([null, null])
  })

  it('parses "s/d" end dates', () => {
    expect(parsePeriod('s/d 20 Mei 2026')).toEqual([null, '2026-05-20'])
  })

  it('parses a bare single date as end date', () => {
    expect(parsePeriod('20 Mei 2026')).toEqual([null, '2026-05-20'])
  })

  it('parses a cross-year Dec→Jan two-date range', () => {
    expect(parsePeriod('28 Des 2026 - 3 Jan 2027')).toEqual(['2026-12-28', '2027-01-03'])
  })
})

// ---------------------------------------------------------------------------
// parsePeriod — observation anchoring (QA-02/QA-03, 2026-11-18 OCR QA, #160)
// ---------------------------------------------------------------------------

describe('parsePeriod — observation anchoring', () => {
  const OBS = '2026-11-12'

  it('corrects a printed year far from the observation year to the observation year (QA-02)', () => {
    // The Hypermart JAWA-7 shape: the header prints "Promo periode 13-19
    // November 2026"; the OCR emitted 2020 and it used to publish as-is.
    expect(parsePeriod('Promo periode 13-19 November 2020', { observedDate: OBS })).toEqual([
      '2026-11-13',
      '2026-11-19',
    ])
  })

  it('keeps an explicit year within ±1 of the observation year', () => {
    expect(parsePeriod('27-31 Des 2026', { observedDate: '2027-01-03' })).toEqual([
      '2026-12-27',
      '2026-12-31',
    ])
    expect(parsePeriod('13-19 November 2026', { observedDate: OBS })).toEqual([
      '2026-11-13',
      '2026-11-19',
    ])
  })

  it('keeps a Dec→Jan cross-year range correct under the bound', () => {
    expect(parsePeriod('28 Des 2026 - 3 Jan 2027', { observedDate: '2027-01-02' })).toEqual([
      '2026-12-28',
      '2027-01-03',
    ])
  })

  it('already-correct periods pass through unmodified', () => {
    expect(parsePeriod('22 - 28 Okt 2026', { observedDate: '2026-10-24' })).toEqual([
      '2026-10-22',
      '2026-10-28',
    ])
    // A legacy replay keeps its own era: observed in 2020, the 2020 period
    // is correct and must not be "corrected" to today's year.
    expect(parsePeriod('13-19 November 2020', { observedDate: '2020-11-12' })).toEqual([
      '2020-11-13',
      '2020-11-19',
    ])
  })

  it('parses the year-less promo-sentence shape with the observation year (QA-03)', () => {
    expect(parsePeriod('HARGA PROMO 16, 18,19 NOV 44.900', { observedDate: OBS })).toEqual([
      '2026-11-16',
      '2026-11-19',
    ])
    expect(parsePeriod('HARGA PROMO 13 & 15 NOV 3.990', { observedDate: OBS })).toEqual([
      '2026-11-13',
      '2026-11-15',
    ])
    expect(parsePeriod('HARGA PROMO 16, 18 & 19 NOV 15.990', { observedDate: OBS })).toEqual([
      '2026-11-16',
      '2026-11-19',
    ])
  })

  it('strips the trailing Rupiah amount but never a printed year', () => {
    expect(parsePeriod('Berlaku 13-19 NOV Rp 44.900', { observedDate: OBS })).toEqual([
      '2026-11-13',
      '2026-11-19',
    ])
    // "2026" is a year: the range with the year must survive the strip.
    expect(parsePeriod('13-19 November 2026', { observedDate: OBS })).toEqual([
      '2026-11-13',
      '2026-11-19',
    ])
  })

  it('parses a year-less range and single date with the observation year', () => {
    expect(parsePeriod('Berlaku 16-19 NOV', { observedDate: OBS })).toEqual([
      '2026-11-16',
      '2026-11-19',
    ])
    expect(parsePeriod('PROMO 1 HARI! 14 NOVEMBER', { observedDate: OBS })).toEqual([
      null,
      '2026-11-14',
    ])
  })

  it('a year-less December range observed in January is the December just passed', () => {
    expect(parsePeriod('27-31 DES', { observedDate: '2027-01-03' })).toEqual([
      '2026-12-27',
      '2026-12-31',
    ])
  })

  it('a year-less January range observed in December wraps to the next year', () => {
    expect(parsePeriod('2-5 JAN', { observedDate: '2026-12-28' })).toEqual([
      '2027-01-02',
      '2027-01-05',
    ])
  })

  it('a year-less cross-month Dec→Jan range anchors each end independently', () => {
    expect(parsePeriod('28 DES - 3 JAN', { observedDate: '2026-12-28' })).toEqual([
      '2026-12-28',
      '2027-01-03',
    ])
  })

  it('without an observation context the year-less shapes still yield nothing', () => {
    expect(parsePeriod('HARGA PROMO 16, 18,19 NOV 44.900')).toEqual([null, null])
    expect(parsePeriod('Berlaku 16-19 NOV')).toEqual([null, null])
  })

  it('a tile with no period of its own inherits the campaign period', () => {
    expect(
      parsePeriod(null, { observedDate: OBS, campaignPeriod: 'Berlaku 16-19 NOV 2026' })
    ).toEqual(['2026-11-16', '2026-11-19'])
    expect(
      parsePeriod('Promo minggu ini', {
        observedDate: OBS,
        campaignPeriod: 'Berlaku 16-19 NOV 2026',
      })
    ).toEqual(['2026-11-16', '2026-11-19'])
  })

  it('the campaign period faces the same plausibility bound as tile text', () => {
    expect(
      parsePeriod(null, {
        observedDate: OBS,
        campaignPeriod: 'Promo periode 13-19 November 2020',
      })
    ).toEqual(['2026-11-13', '2026-11-19'])
  })

  it('a tile with its own date never inherits the campaign period', () => {
    expect(
      parsePeriod('20 NOV 2026', { observedDate: OBS, campaignPeriod: 'Berlaku 16-19 NOV 2026' })
    ).toEqual([null, '2026-11-20'])
    // Even a partial own parse (end only) wins over the fallback.
    expect(
      parsePeriod('s/d 19 NOV', { observedDate: OBS, campaignPeriod: 'Berlaku 16-19 NOV 2026' })
    ).toEqual([null, '2026-11-19'])
  })
})

// ---------------------------------------------------------------------------
// parsePeriod — range fail-closed (#187 review A4/A5): a multi-bound range
// publishes BOTH bounds or nothing — an inverted pair is a misread, and a
// bound whose ±1-year snap landed on a nonexistent calendar day must not
// degrade to a half-window.
// ---------------------------------------------------------------------------

describe('parsePeriod — range fail-closed (#187 review A4/A5)', () => {
  const OBS = '2026-11-12'

  it('an inverted year-bearing range fails closed instead of publishing the backwards window (A4)', () => {
    // Pre-#187 byte-identical: "20 - 3 Mei 2026" published
    // ["2026-05-20", "2026-05-03"] — #187 guarded only the NEW two-date
    // path; the pre-existing year-bearing range path publishes the same
    // inverted window without this rule.
    expect(parsePeriod('20 - 3 Mei 2026')).toEqual([null, null])
    expect(parsePeriod('Promo periode 20 - 3 Mei 2026', { observedDate: OBS })).toEqual([
      null,
      null,
    ])
  })

  it('a normal year-bearing range still parses under the fail-closed rule (A4)', () => {
    expect(parsePeriod('7 - 20 Mei 2026')).toEqual(['2026-05-07', '2026-05-20'])
    expect(parsePeriod('14-17 Mei 2026', { observedDate: OBS })).toEqual([
      '2026-05-14',
      '2026-05-17',
    ])
  })

  it('a year snap onto a nonexistent day fails closed instead of a half-window (A5: fail-closed)', () => {
    // "29 Februari 2024" observed in 2026: the printed year sits outside the
    // ±1 window, so the date snaps to 2026 — where Feb 29 does not exist.
    // FAIL-CLOSED was chosen over clamp-to-Feb-28: a clamped window would
    // publish an approximated period for text the parser did not actually
    // understand (a failed night is retried; wrong rows are harder to
    // repair).
    expect(parsePeriod('27 - 29 Februari 2024', { observedDate: OBS })).toEqual([null, null])
    // The two-date shape: the snapped bound dies, the other end survives —
    // still nothing, never the half-window [null, until].
    expect(parsePeriod('29 Februari 2024 - 2 Maret 2024', { observedDate: OBS })).toEqual([
      null,
      null,
    ])
    // The day-list shape: the bounds span the nonexistent day.
    expect(parsePeriod('16, 29 Februari 2024', { observedDate: OBS })).toEqual([null, null])
    // A lone snapped date already yielded nothing — pinned so the rule stays
    // total.
    expect(parsePeriod('29 Februari 2024', { observedDate: OBS })).toEqual([null, null])
    // Without an anchor (the legacy path) the same nonexistent day fails
    // closed.
    expect(parsePeriod('27 - 29 Februari 2026')).toEqual([null, null])
  })

  it('a year-less roll onto a nonexistent day fails closed under the same rule', () => {
    // "27-29 FEB" observed in November rolls forward to 2027 — not a leap
    // year — so the 29 dies; the range closes instead of half-publishing.
    expect(parsePeriod('27-29 FEB', { observedDate: OBS })).toEqual([null, null])
    expect(parsePeriod('29 FEB - 2 MAR', { observedDate: OBS })).toEqual([null, null])
    expect(parsePeriod('16 & 29 FEB', { observedDate: OBS })).toEqual([null, null])
  })

  it('leap-year Februari keeps parsing — closedPair only closes dead bounds (#194 review B1)', () => {
    // 2028 is a leap year: Feb 29 exists, so a range ending on it publishes
    // both bounds. Guard against over-tightening closedPair into dropping
    // live bounds too.
    expect(parsePeriod('27 - 29 Februari 2028', { observedDate: '2027-11-12' })).toEqual([
      '2028-02-27',
      '2028-02-29',
    ])
    // The year-less roll onto a leap February ("… FEB" observed late 2027
    // rolls forward to 2028).
    expect(parsePeriod('27-29 FEB', { observedDate: '2027-11-12' })).toEqual([
      '2028-02-27',
      '2028-02-29',
    ])
    expect(parsePeriod('29 FEB - 2 MAR', { observedDate: '2027-11-12' })).toEqual([
      '2028-02-29',
      '2028-03-02',
    ])
    expect(parsePeriod('16 & 29 FEB', { observedDate: '2027-11-12' })).toEqual([
      '2028-02-16',
      '2028-02-29',
    ])
  })
})

// ---------------------------------------------------------------------------
// selectDatedPrice — QA-01 (2026-11-18 OCR QA, #160): a tile's text can carry
// date-qualified price branches; the branch covering the run's observation
// date is the price that publishes, never a wrong-day one-day price.
// ---------------------------------------------------------------------------

describe('selectDatedPrice — QA-01 date-qualified price selection', () => {
  // The two QA-01 tiles verbatim (the model's promo entries from the run):
  // the flash chip rides the promo array, the dated promo price is its own
  // entry, and the emitted `price` is the visually dominant flash amount.
  const SHANTANG = {
    promo: [
      'PROMO 1 HARI! 14 NOVEMBER',
      'DISKON 45%',
      'FRESH DEALS!',
      'SUMATERA Rp 4.790',
      'JATENG: JERUK SHANTANG PCK 24.500/pck',
      'HARGA PROMO 13 & 15 NOV 3.990',
      'SUMATERA Rp 4.990',
      'JATENG: JERUK SHANTANG PCK 27.500/pck',
    ],
    period: null,
    price: 3490,
  }
  const RENDANG = {
    promo: [
      'HARGA SPESIAL',
      'PROMO 1 HARI! 17 NOVEMBER',
      'HARGA PROMO 16, 18 & 19 NOV 15.990',
      'SEGAR TIDAK BEKU',
    ],
    period: null,
    price: 15590,
  }

  it('Shantang: the 13-Nov observation takes the 13 & 15 NOV branch price 3.990', () => {
    const result = selectDatedPrice({ ...SHANTANG, observedDate: '2026-11-13' })
    expect(result).toEqual({
      price: 3990,
      period: ['2026-11-13', '2026-11-15'],
      offDay: false,
    })
  })

  it('Rendang: the 16-Nov observation takes the 16/18/19 NOV branch price 15.990', () => {
    const result = selectDatedPrice({ ...RENDANG, observedDate: '2026-11-16' })
    expect(result).toEqual({
      price: 15990,
      period: ['2026-11-16', '2026-11-19'],
      offDay: false,
    })
  })

  it('the other branch days are covered too (15 and 18 Nov)', () => {
    expect(selectDatedPrice({ ...SHANTANG, observedDate: '2026-11-15' }).price).toBe(3990)
    expect(selectDatedPrice({ ...RENDANG, observedDate: '2026-11-18' }).price).toBe(15990)
    expect(selectDatedPrice({ ...RENDANG, observedDate: '2026-11-19' }).price).toBe(15990)
  })

  it('keeps the flash price on the flash day itself', () => {
    expect(selectDatedPrice({ ...SHANTANG, observedDate: '2026-11-14' })).toEqual({
      price: 3490,
      period: null,
      offDay: false,
    })
    expect(selectDatedPrice({ ...RENDANG, observedDate: '2026-11-17' })).toEqual({
      price: 15590,
      period: null,
      offDay: false,
    })
  })

  it('no branch covers the observation: falls back to the campaign price with its period', () => {
    // Observed after both branches: the flash price must not publish under a
    // 20-Nov observation; the campaign branch price does, with its own window
    // attached so the row discloses that it does not cover today.
    expect(selectDatedPrice({ ...RENDANG, observedDate: '2026-11-20' })).toEqual({
      price: 15990,
      period: ['2026-11-16', '2026-11-19'],
      offDay: false,
    })
    expect(selectDatedPrice({ ...SHANTANG, observedDate: '2026-11-13' }).offDay).toBe(false)
  })

  it('a covering branch whose price equals the emitted one changes nothing', () => {
    // The QA-03 shape: the promo price IS the emitted price (no flash chip);
    // the covering branch agrees, so the row keeps its own period parsing.
    expect(
      selectDatedPrice({
        promo: ['HARGA PROMO 16, 18,19 NOV 44.900'],
        period: null,
        price: 44900,
        observedDate: '2026-11-18',
      })
    ).toEqual({ price: 44900, period: null, offDay: false })
  })

  it('offDay: only a one-day price for a different day publishes nothing', () => {
    // A flash chip with no campaign branch: the emitted price belongs to the
    // flash day, so a 13-Nov observation has no price to publish.
    expect(
      selectDatedPrice({
        promo: ['PROMO 1 HARI! 14 NOVEMBER'],
        period: null,
        price: 3490,
        observedDate: '2026-11-13',
      })
    ).toEqual({ price: 3490, period: null, offDay: true })
  })

  it('a price printed inside the flash sentence is never a campaign fallback', () => {
    expect(
      selectDatedPrice({
        promo: ['PROMO 1 HARI! 14 NOVEMBER Rp 3.490'],
        period: null,
        price: 3490,
        observedDate: '2026-11-13',
      })
    ).toEqual({ price: 3490, period: null, offDay: true })
  })

  it('a one-day marker inside a multi-day sentence is ambiguous — fail closed', () => {
    // "PROMO 1 HARI" spanning several printed days: the flash price applies
    // to ONE unknowable day, so the marker can never cover the observation —
    // the row suppresses (offDay) instead of publishing the flash amount on
    // any of the listed days (the B3 negative case, thermos review on this
    // PR), on the listed days and off them alike.
    for (const observedDate of ['2026-10-25', '2026-10-26', '2026-10-27', '2026-10-30']) {
      expect(
        selectDatedPrice({
          promo: ['PROMO 1 HARI! 25, 26 & 27 OKTOBER'],
          period: null,
          price: 3490,
          observedDate,
        })
      ).toEqual({ price: 3490, period: null, offDay: true })
    }
    expect(
      selectDatedPrice({
        promo: ['PROMO 1 HARI! 25-27 OKT'],
        period: null,
        price: 3490,
        observedDate: '2026-10-26',
      })
    ).toEqual({ price: 3490, period: null, offDay: true })
    // The ambiguity is fail-closed, not deaf: a dated branch still takes
    // over on an ambiguous-flash tile.
    expect(
      selectDatedPrice({
        promo: ['PROMO 1 HARI! 25, 26 & 27 OKTOBER', 'HARGA PROMO 25, 26 & 27 OKT 3.990'],
        period: null,
        price: 3490,
        observedDate: '2026-10-26',
      })
    ).toEqual({ price: 3990, period: ['2026-10-25', '2026-10-27'], offDay: false })
  })

  it('a flash tile whose malformed range fails closed still suppresses (#194 review A1)', () => {
    // closedPair collapses these ranges to [null, null] BEFORE the flash
    // branch sees them — but the raw text still printed SEVERAL days, so the
    // marker's contradiction stands and rule 4 keeps suppressing: the flash
    // amount must never publish under today's date (the QA-01 defect shape;
    // pre-#194 the half-window/inverted pair kept flashSeen lit).
    for (const promo of [
      'PROMO 1 HARI! 20 - 3 Mei 2026',
      'PROMO 1 HARI! 27 - 29 Februari 2024',
      'PROMO 1 HARI! 27-29 FEB',
    ]) {
      expect(
        selectDatedPrice({ promo: [promo], period: null, price: 3490, observedDate: '2026-11-12' })
      ).toEqual({ price: 3490, period: null, offDay: true })
    }
  })

  it('tiles without date-qualified branches are untouched', () => {
    // The Superindo DISKON-chip shape: no dates anywhere, the emitted price
    // stands, no period override.
    expect(
      selectDatedPrice({
        promo: ['SEMUA JENIS', 'DISKON 25%', 'UKURAN BESAR', 'maks. 6 pck'],
        period: 'Berlaku 16-19 NOV 2026',
        price: 25900,
        observedDate: '2026-11-16',
      })
    ).toEqual({ price: 25900, period: null, offDay: false })
    expect(
      selectDatedPrice({ promo: null, period: null, price: 25900, observedDate: '2026-11-16' })
    ).toEqual({
      price: 25900,
      period: null,
      offDay: false,
    })
  })

  it('the branch date rides the observation anchor (QA-02/QA-03 seam, not ad-hoc parsing)', () => {
    // A printed year in the branch text is bounded against the observation
    // year exactly like a period: the misread-2020 shape takes the
    // observation year and still selects.
    expect(
      selectDatedPrice({
        promo: ['PROMO 1 HARI! 14 NOVEMBER', 'HARGA PROMO 13 & 15 NOV 3.990'],
        period: null,
        price: 3490,
        observedDate: '2026-11-13',
      }).price
    ).toBe(3990)
    expect(
      selectDatedPrice({
        promo: ['HARGA PROMO 13 & 15 NOVEMBER 2026 3.990'],
        period: null,
        price: 3490,
        observedDate: '2026-11-13',
      })
    ).toEqual({ price: 3990, period: ['2026-11-13', '2026-11-15'], offDay: false })
  })

  it('the period text can carry the branch too (the QA-03 inconsistent-field shape)', () => {
    expect(
      selectDatedPrice({
        promo: ['PROMO 1 HARI! 17 NOVEMBER'],
        period: 'HARGA PROMO 16, 18 & 19 NOV 15.990',
        price: 15590,
        observedDate: '2026-11-16',
      })
    ).toEqual({ price: 15990, period: ['2026-11-16', '2026-11-19'], offDay: false })
  })

  it('regional price chips without dates are never branches', () => {
    // The Shantang tile's real chips: "SUMATERA Rp 4.790" has a price but no
    // dates, "… PCK 24.500/pck" hides its number behind a unit suffix.
    const result = selectDatedPrice({
      promo: ['SUMATERA Rp 4.790', 'JATENG: JERUK SHANTANG PCK 24.500/pck'],
      period: null,
      price: 3490,
      observedDate: '2026-11-13',
    })
    expect(result).toEqual({ price: 3490, period: null, offDay: false })
  })

  it('without an observation anchor the year-less branches yield nothing', () => {
    // A malformed observedDate disables the anchoring (the parsePeriod rule):
    // no branches parse, the emitted price stands.
    expect(
      selectDatedPrice({
        promo: ['PROMO 1 HARI! 14 NOVEMBER', 'HARGA PROMO 13 & 15 NOV 3.990'],
        period: null,
        price: 3490,
        observedDate: 'not-a-date',
      })
    ).toEqual({ price: 3490, period: null, offDay: false })
  })
})
