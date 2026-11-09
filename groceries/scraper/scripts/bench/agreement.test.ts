// Pure-function tests for the vision agreement pairing: exact matches, a
// one-character OCR difference that must still pair, a below-threshold pair
// that must not, the deterministic best-first tie-break, an empty page, and the
// price-agreement denominator. No network, no clock, no model call.

import { describe, expect, it } from 'vite-plus/test'

import { VISION_MATCH_THRESHOLD, pairVisionRows, visionAgreement } from './report.js'
import { visionPage, visionRunFixture } from './test-helpers.js'

function rows(...names: string[]): { name: string; price: number }[] {
  return names.map((name, index) => ({ name, price: (index + 1) * 1000 }))
}

function run(model: string, pageRows: { name: string; price: number }[]) {
  return visionRunFixture({ model, pages: [visionPage({ id: 'p01', validItems: pageRows })] })
}

describe('pairVisionRows', () => {
  it('pairs exact names on one page', () => {
    const pairs = pairVisionRows(rows('Sabun Lifebuoy'), rows('Sabun Lifebuoy'))
    expect(pairs).toEqual([{ baselineIndex: 0, candidateIndex: 0, similarity: 1 }])
  })

  it('still pairs a one-character OCR difference above the threshold', () => {
    // The proven artefact from the first vision runs: raw equality calls these
    // different products; normalised similarity pairs them at 0.964.
    const baseline = rows('AUTAN Botol/spray 50ml/100ml')
    const candidate = rows('AUTAN Borol spray 50ml/100ml')
    const pairs = pairVisionRows(baseline, candidate)
    expect(pairs).toHaveLength(1)
    expect(pairs[0]!.baselineIndex).toBe(0)
    expect(pairs[0]!.candidateIndex).toBe(0)
    expect(pairs[0]!.similarity).toBeGreaterThanOrEqual(VISION_MATCH_THRESHOLD)
    expect(pairs[0]!.similarity).toBeCloseTo(0.9642857142857143, 12)
  })

  it('does not pair different products below the threshold', () => {
    // `beras` vs `beras pandan` is 0.588 — related, but not the same row.
    expect(pairVisionRows(rows('Beras'), rows('Beras Pandan'))).toEqual([])
    expect(pairVisionRows(rows('Sabun Lifebuoy'), rows('Beras Pandan Wangi'))).toEqual([])
  })

  it('pins the threshold either side of a real 0.880 and 0.836 pair', () => {
    // Both come from the committed v1 vision runs: the same row with the brand
    // dropped (0.880, above 0.85) and a different product with the same brand
    // and size (0.83636, below). Moving VISION_MATCH_THRESHOLD past either one
    // fails here instead of drifting silently over the report.
    const above = pairVisionRows(
      rows('SIMBA Choco chips bag 950 gr'),
      rows('Choco chips bag 950 gr')
    )
    expect(above).toHaveLength(1)
    expect(above[0]!.similarity).toBeCloseTo(0.88, 12)
    expect(
      pairVisionRows(rows('BAGUS Serap air refill 450 ml'), rows('BAGUS Sampoo refill 450 ml'))
    ).toEqual([])
  })

  it('is one-to-one and keeps the strongest pairs first', () => {
    // `Sabun Lifebuoy` is an exact match; `Sabun Lifebuoy 2` is 0.933. Both pass
    // the threshold and compete for the single candidate. The weaker row comes
    // first on purpose: a first-match scan would take row 0 (0.933), best-first
    // takes row 1 (1.0), so only this order proves the rule.
    const pairs = pairVisionRows(rows('Sabun Lifebuoy 2', 'Sabun Lifebuoy'), rows('Sabun Lifebuoy'))
    expect(pairs).toEqual([{ baselineIndex: 1, candidateIndex: 0, similarity: 1 }])
  })

  it('breaks exact ties by row order on both sides', () => {
    // Equal similarity: the earlier baseline row takes the earlier candidate.
    const pairs = pairVisionRows(
      rows('Susu UHT Coklat', 'Susu UHT Coklat'),
      rows('Susu UHT Coklat', 'Susu UHT Coklat')
    )
    expect(pairs).toHaveLength(2)
    expect(pairs[0]!.candidateIndex).toBe(0)
    expect(pairs[1]!.candidateIndex).toBe(1)
    expect(pairs[0]!.baselineIndex).toBeLessThan(pairs[1]!.baselineIndex)
  })

  it('returns no pairs for an empty page and never pairs empty names', () => {
    expect(pairVisionRows([], [])).toEqual([])
    expect(pairVisionRows(rows('Sabun'), [])).toEqual([])
    expect(pairVisionRows([], rows('Sabun'))).toEqual([])
    expect(pairVisionRows(rows(''), rows(''))).toEqual([])
  })
})

describe('visionAgreement', () => {
  it('counts one matched row when only one character differs, with an equal price', () => {
    const baseline = run('alpha/vision-model', [
      { name: 'AUTAN Botol/spray 50ml/100ml', price: 9900 },
      { name: 'ROYALE Pouch 600ml', price: 13900 },
    ])
    const model = run('beta/vision-model', [
      { name: 'AUTAN Borol spray 50ml/100ml', price: 9900 },
      { name: 'ROYALE Pouch 600ml', price: 13900 },
    ])
    const agreement = visionAgreement(baseline, model)
    expect(agreement.matchedRows).toBe(2)
    expect(agreement.baselineRows).toBe(2)
    expect(agreement.coverage).toBe(1)
    expect(agreement.priceMatches).toBe(2)
    expect(agreement.priceAgreement).toBe(1)
    expect(agreement.extraRows).toBe(0)
  })

  it('uses matched pairs as the price-agreement denominator, not all rows', () => {
    // 3 baseline rows, 2 matched (one price differs), 1 model extra.
    const baseline = run('alpha/vision-model', [
      { name: 'Sabun Lifebuoy', price: 1000 },
      { name: 'Beras Pandan Wangi', price: 2000 },
      { name: 'Susu UHT Coklat', price: 3000 },
    ])
    const model = run('beta/vision-model', [
      { name: 'Sabun Lifebuoy', price: 1000 },
      { name: 'Beras Pandan Wangi', price: 9999 },
      { name: 'Teh Hijau', price: 4000 },
    ])
    const agreement = visionAgreement(baseline, model)
    expect(agreement.matchedRows).toBe(2)
    expect(agreement.priceMatches).toBe(1)
    // 1/2, not 1/3 (baseline rows) and not 1/5 (union) — unmatched rows never
    // move the price denominator.
    expect(agreement.priceAgreement).toBe(0.5)
    expect(agreement.baselineRows).toBe(3)
    expect(agreement.coverage).toBeCloseTo(2 / 3, 12)
    expect(agreement.modelRows).toBe(3)
    expect(agreement.extraRows).toBe(1)
  })

  it('reports null ratios for an empty page instead of inventing a score', () => {
    const agreement = visionAgreement(run('alpha/vision-model', []), run('beta/vision-model', []))
    expect(agreement.pagesCompared).toBe(1)
    expect(agreement.baselineRows).toBe(0)
    expect(agreement.matchedRows).toBe(0)
    expect(agreement.coverage).toBeNull()
    expect(agreement.priceAgreement).toBeNull()
    expect(agreement.extraRows).toBe(0)
  })
})
