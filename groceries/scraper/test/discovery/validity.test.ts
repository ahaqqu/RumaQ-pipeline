import { describe, expect, it } from 'vite-plus/test'

import {
  aggregatePromoKoranValidity,
  katalogMissingValidity,
  parsePromoKoranCaptionValidity,
} from '../../src/discovery/validity.js'

describe('validity parser — katalog-super-hemat', () => {
  it('returns missing status transparently without inventing dates', () => {
    expect(katalogMissingValidity()).toEqual({
      status: 'missing',
      rawText: null,
      validFrom: null,
      validUntilInclusive: null,
      validDuring: null,
      reason: 'katalog HTML omits validity dates; printed on brochure pages',
    })
  })
})

describe('validity parser — promo-koran', () => {
  it('parses the real SSRK 11-14 mei fixture caption against May 2026', () => {
    const res = parsePromoKoranCaptionValidity('SSRK 11-14 mei', '2026-05-12')
    expect(res).toEqual({
      status: 'parsed',
      rawText: 'SSRK 11-14 mei',
      validFrom: '2026-05-11',
      validUntilInclusive: '2026-05-14',
      validDuring: { lower: '2026-05-11', upper: '2026-05-15' },
      reason: null,
    })
  })

  it('parses cross-month Indonesian spans (28 Nov - 01 Des)', () => {
    const res = parsePromoKoranCaptionValidity('28 Nov - 01 Des', '2026-11-28')
    expect(res.status).toBe('parsed')
    expect(res.validFrom).toBe('2026-11-28')
    expect(res.validUntilInclusive).toBe('2026-12-01')
    expect(res.validDuring).toEqual({ lower: '2026-11-28', upper: '2026-12-02' })
  })

  it('handles Dec/Jan rollover both in late December and early January', () => {
    const inDec = parsePromoKoranCaptionValidity('SSRK 28 Des - 02 Jan', '2026-12-28')
    expect(inDec.status).toBe('parsed')
    expect(inDec.validFrom).toBe('2026-12-28')
    expect(inDec.validUntilInclusive).toBe('2027-01-02')
    expect(inDec.validDuring).toEqual({ lower: '2026-12-28', upper: '2027-01-03' })

    const inJan = parsePromoKoranCaptionValidity('SSRK 28 Des - 02 Jan', '2027-01-01')
    expect(inJan.status).toBe('parsed')
    expect(inJan.validFrom).toBe('2026-12-28')
    expect(inJan.validUntilInclusive).toBe('2027-01-02')
  })

  it('supports explicit years and English month names', () => {
    const explicit = parsePromoKoranCaptionValidity(
      '28 December 2026 - 02 January 2027',
      '2026-12-29'
    )
    expect(explicit.status).toBe('parsed')
    expect(explicit.validFrom).toBe('2026-12-28')
    expect(explicit.validUntilInclusive).toBe('2027-01-02')

    const endYearOnly = parsePromoKoranCaptionValidity('28 Des - 02 Jan 2027', '2026-12-28')
    expect(endYearOnly.status).toBe('parsed')
    expect(endYearOnly.validFrom).toBe('2026-12-28')
    expect(endYearOnly.validUntilInclusive).toBe('2027-01-02')

    const sameMonth = parsePromoKoranCaptionValidity('11-14 May 2026', '2026-05-11')
    expect(sameMonth.status).toBe('parsed')
    expect(sameMonth.validFrom).toBe('2026-05-11')
    expect(sameMonth.validUntilInclusive).toBe('2026-05-14')
  })

  it('flags ambiguous when resolved range is > 30 days away from capturedDateWib', () => {
    const exactly30 = parsePromoKoranCaptionValidity('11-14 Mei', '2026-06-13')
    expect(exactly30.status).toBe('parsed')

    const over30 = parsePromoKoranCaptionValidity('11-14 Mei', '2026-06-14')
    expect(over30.status).toBe('ambiguous')
    expect(over30.validDuring).toBeNull()
    expect(over30.reason).toContain('31 days')

    const farMonth = parsePromoKoranCaptionValidity('SSRK 11-14 mei', '2026-12-06')
    expect(farMonth.status).toBe('ambiguous')
  })

  it('flags ambiguous for unparseable, impossible calendar dates, or inverted spans', () => {
    expect(parsePromoKoranCaptionValidity('Promo Akhir Pekan', '2026-12-06').status).toBe(
      'ambiguous'
    )
    expect(parsePromoKoranCaptionValidity('30 Feb - 02 Mar', '2026-03-01').status).toBe('ambiguous')
    expect(parsePromoKoranCaptionValidity('15-10 Mei', '2026-05-12').status).toBe('ambiguous')
  })

  it('returns missing when caption is null or empty', () => {
    expect(parsePromoKoranCaptionValidity(null, '2026-12-06').status).toBe('missing')
    expect(parsePromoKoranCaptionValidity('   ', '2026-12-06').status).toBe('missing')
  })

  it('aggregates multiple slides and flags conflicting spans as ambiguous', () => {
    expect(
      aggregatePromoKoranValidity(['SSRK 11-14 mei', 'SSRK 11-14 mei'], '2026-05-12').status
    ).toBe('parsed')
    expect(
      aggregatePromoKoranValidity(['SSRK 11-14 mei', 'SSRK 15-18 mei'], '2026-05-12').status
    ).toBe('ambiguous')
  })
})
