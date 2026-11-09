// Pure-function tests for the vision agreement text helpers: the normaliser
// that makes `AUTAN Botol/spray` and `AUTAN Borol spray` comparable, and the
// difflib-compatible ratio the pairing threshold is applied to. No IO.

import { describe, expect, it } from 'vite-plus/test'

import { normalizeAgreementName, stringSimilarity } from './text.js'

describe('normalizeAgreementName', () => {
  it('lower-cases, folds accents through NFKD and turns punctuation into spaces', () => {
    expect(normalizeAgreementName('AUTAN Botol/spray 50ml/100ml')).toBe(
      'autan botol spray 50ml 100ml'
    )
    expect(normalizeAgreementName('Crème Brûlée 2×250g')).toBe('creme brulee 2 250g')
    expect(normalizeAgreementName("Sari' Roti - Coklat")).toBe('sari roti coklat')
  })

  it('collapses every whitespace run and trims the edges', () => {
    expect(normalizeAgreementName('  Susu \t UHT \n Coklat  ')).toBe('susu uht coklat')
  })

  it('is idempotent and treats null/undefined as the empty string', () => {
    expect(normalizeAgreementName('')).toBe('')
    expect(normalizeAgreementName(null)).toBe('')
    expect(normalizeAgreementName(undefined)).toBe('')
    expect(normalizeAgreementName(normalizeAgreementName('Sabun/ Mandi'))).toBe('sabun mandi')
  })

  it('keeps letters of non-Latin scripts instead of erasing the whole name', () => {
    expect(normalizeAgreementName('Teh Hijau 绿茶')).toBe('teh hijau 绿茶')
  })
})

describe('stringSimilarity', () => {
  it('is 1 for identical text and 0 for disjoint text', () => {
    expect(stringSimilarity('sabun lifebuoy', 'sabun lifebuoy')).toBe(1)
    expect(stringSimilarity('sabun', 'xyz')).toBe(0)
    expect(stringSimilarity('', '')).toBe(1)
    expect(stringSimilarity('', 'sabun')).toBe(0)
  })

  it('matches Python difflib.SequenceMatcher.ratio() arithmetic', () => {
    // a="abcd", b="abxd" → blocks "ab" (2) and "d" (1): 2*3/8.
    expect(stringSimilarity('abcd', 'abxd')).toBeCloseTo(0.75, 12)
    // The real OCR pair from the benchmark's first vision set.
    expect(
      stringSimilarity('autan botol spray 50ml 100ml', 'autan borol spray 50ml 100ml')
    ).toBeCloseTo(0.9642857142857143, 12)
    expect(stringSimilarity('sabun lifebuoy', 'sabun lifebuoy 2')).toBeCloseTo(
      0.9333333333333333,
      12
    )
  })

  it('is symmetric and treats punctuation-only differences as identical after normalisation', () => {
    expect(stringSimilarity(normalizeAgreementName('a/b'), normalizeAgreementName('a b'))).toBe(1)
    expect(stringSimilarity('beras pandan', 'beras')).toBe(
      stringSimilarity('beras', 'beras pandan')
    )
  })
})
