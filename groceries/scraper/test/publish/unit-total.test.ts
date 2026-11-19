// Unit-qty totalization seam (C-3 of the 2026-11-18 OCR QA, issue #160):
// X+Y bonus packs must publish the TOTAL quantity, carton-priced rows must
// publish no unit_qty when no total can be parsed confidently, and the
// single-quantity path must stay byte-identical to the bare canonical parse.

import { describe, expect, it } from 'vite-plus/test'

import { parseUnit } from '../../src/units/parse.js'
import { unitTotalOf } from '../../src/publish/unit-total.js'

describe('unitTotalOf — plus-split (C-3 report shapes)', () => {
  it.each([
    [
      'GLADE 70+5g bag: unit field carries the split',
      '70+5g bag',
      'GLADE Air Freshener One For All 70+5g bag semua varian',
      75,
      'g',
    ],
    [
      'HIT 600/600+50ml: the X+Y form inside the slash-variant prefix',
      '600/600+50ml klg',
      'HIT Insektisida Spray 600/600+50ml klg semua varian',
      650,
      'ml',
    ],
    [
      'STELLA 350+50ml klg',
      '350+50ml klg',
      'STELLA Air Freshener Raja Ampat Lagoon 350+50ml klg',
      400,
      'ml',
    ],
    [
      'split only in the NAME, unit field blind',
      'pcs',
      'GLADE Air Freshener One For All 70+5g bag',
      75,
      'g',
    ],
    ['decimal parts sum ("1,5+0,5 L")', '1,5+0,5 L', null, 2000, 'ml'],
    ['spaced plus form', '70 + 5 gr', null, 75, 'g'],
  ])('%s', (_label, unit, name, expectedQty, expectedUnit) => {
    const { parsed, audit } = unitTotalOf(unit, name, null)
    expect(parsed).toMatchObject({ qty: expectedQty, unit: expectedUnit })
    expect(audit?.rule).toBe('plus-split')
    expect(audit?.qty).toBe(expectedQty)
    expect(audit?.unit).toBe(expectedUnit)
    // The audit carries what the canonical parse would have published — the
    // bonus slice, for GLADE/STELLA/HIT (QA evidence: unit_qty 5/50/50).
    if (unit !== '1,5+0,5 L' && unit !== '70 + 5 gr') {
      expect(audit?.canonicalQty).toBe(parseUnit(unit, name ?? '')?.qty ?? null)
    }
  })

  it('a clean unit-field parse is NEVER replaced by a name-borne split (A1)', () => {
    // Field-first, name-fallback — the canonical parser's own precedence:
    // the unit field says 500 ml, so the name's "70+5g" is another variant's
    // business and the canonical parse passes through byte-identical.
    const { parsed, audit } = unitTotalOf(
      '500 ml',
      'GLADE Air Freshener One For All 70+5g bag semua varian',
      null
    )
    expect(audit).toBeNull()
    expect(parsed).toMatchObject({ qty: 500, unit: 'ml' })
    expect(parsed).toEqual(
      parseUnit('500 ml', 'GLADE Air Freshener One For All 70+5g bag semua varian')
    )
  })

  it('the name fallback fires when the unit field proves no mass/volume size', () => {
    // Count-only field ("2 PCS" — the grammation-label shape): the field
    // says nothing about grams, so the name's split is the only size source.
    const pcs = unitTotalOf('2 PCS', 'GLADE Air Freshener One For All 70+5g bag', null)
    expect(pcs.audit?.rule).toBe('plus-split')
    expect(pcs.parsed).toMatchObject({ qty: 75, unit: 'g' })
    // No field at all: the name is the only size source, as before.
    const blind = unitTotalOf(null, 'GLADE Air Freshener One For All 70+5g bag', null)
    expect(blind.audit?.rule).toBe('plus-split')
    expect(blind.parsed).toMatchObject({ qty: 75, unit: 'g' })
  })

  it('records the raw token the total came from', () => {
    const { audit } = unitTotalOf('70+5g bag', null, null)
    expect(audit?.from).toBe('70+5g')
  })

  it('never sums a plus-shaped COUNT ("3+1 pcs" is a buy-N-get-N mechanic)', () => {
    const { parsed, audit } = unitTotalOf('3+1 pcs', null, null)
    expect(audit).toBeNull()
    expect(parsed).toEqual(parseUnit('3+1 pcs', ''))
  })

  it('an unusable plus form changes nothing ("70+g" has no second part)', () => {
    const { parsed, audit } = unitTotalOf('70+g', null, null)
    expect(audit).toBeNull()
    // The canonical bare-token reading of a curated unit field — unchanged.
    expect(parsed).toEqual(parseUnit('70+g', ''))
  })

  it('a fraction-shaped split is never summed ("1/2+1/4 kg")', () => {
    const { parsed, audit } = unitTotalOf('1/2+1/4 kg', null, null)
    expect(audit).toBeNull()
    expect(parsed).toEqual(parseUnit('1/2+1/4 kg', ''))
  })
})

describe('unitTotalOf — isi-karton multiply', () => {
  it('the carton total is isi N × per-pack size across the unit/name fields', () => {
    const { parsed, audit } = unitTotalOf('330ML', 'MINYAK GORENG KARTON ISI : 24 BTL', null)
    expect(parsed).toMatchObject({ qty: 7920, unit: 'ml' })
    expect(audit).toMatchObject({
      rule: 'isi-karton',
      canonicalQty: 330,
      canonicalUnit: 'ml',
      qty: 7920,
      unit: 'ml',
    })
    expect(audit?.from).toContain('ISI : 24')
    expect(audit?.from).toContain('330ML')
  })

  it('grams multiply the same way', () => {
    const { parsed } = unitTotalOf(null, 'INDOMIE GORENG KARTON ISI 24 BTL 69GR', null)
    expect(parsed).toMatchObject({ qty: 1656, unit: 'g' })
  })

  it('never multiplies inside the canonical N x M shape (it already totals)', () => {
    // The alfagift live card shape: "32 X 200 ml - Karton" — canonical NX_M.
    const { parsed, audit } = unitTotalOf(
      null,
      'Greenfields Susu UHT Stroberi Kotak 32 X 200 ml - Karton',
      null
    )
    expect(audit).toBeNull()
    expect(parsed).toEqual(
      parseUnit(null, 'Greenfields Susu UHT Stroberi Kotak 32 X 200 ml - Karton')
    )
    expect(parsed?.qty).toBe(6400)
  })

  it('with both a total and a per-pack size printed, the SMALLEST token is the per-pack (A2)', () => {
    // "1656 GR" is the printed karton total (24 × 69), "69GR per botol" the
    // per-pack size: first-match position would multiply the total again
    // (12 × 1656), the smallest token is provably the per-pack (a total is
    // never smaller than one pack when the count is ≥ 1).
    const { parsed, audit } = unitTotalOf(null, 'KARTON ISI 12 BTL 1656 GR 69GR per botol', null)
    expect(parsed).toMatchObject({ qty: 828, unit: 'g' })
    expect(audit).toMatchObject({
      rule: 'isi-karton',
      qty: 828,
      unit: 'g',
    })
    expect(audit?.from).toContain('69GR')
    expect(audit?.from).not.toContain('1656')
  })

  it('an isi count without a karton marker stays canonical ("isi 24" → 24 pcs)', () => {
    const { parsed, audit } = unitTotalOf(null, 'SACHET ISI 24', null)
    expect(audit).toBeNull()
    expect(parsed).toEqual(parseUnit(null, 'SACHET ISI 24'))
    expect(parsed?.qty).toBe(24)
  })

  it('a SINGLE mass/volume token stays ambiguous and is multiplied as-is (A2, documented limitation)', () => {
    // "1656 GR" may be the printed karton TOTAL (then 1656 g is already the
    // correct unit_qty and the multiply corrupts it) or the per-pack size
    // (then the multiply is what C-3 wants). The seam never divides, so it
    // cannot tell: it multiplies the one token and the monitoring sample
    // surfaces the decision. No QA-evidenced listing carries this shape
    // today — the pin documents the behavior, it does not bless it.
    const { parsed, audit } = unitTotalOf(null, 'MINYAK GORENG KARTON ISI 24 BTL 1656 GR', null)
    expect(audit?.rule).toBe('isi-karton')
    expect(parsed).toMatchObject({ qty: 39744, unit: 'g' })
  })

  it('an isi WITH its own unit is a direct size the canonical parser owns', () => {
    const { parsed, audit } = unitTotalOf(null, 'KARTON ISI 400GR', null)
    expect(audit).toBeNull()
    expect(parsed).toEqual(parseUnit(null, 'KARTON ISI 400GR'))
    expect(parsed?.qty).toBe(400)
  })
})

describe('unitTotalOf — bulk-basis guard (missing beats corrupt)', () => {
  const PROMO = ['SUPER PROMO!', 'HARGA SPESIAL', 'BELI 5 Rp 14.500', 'maks. 4 krt']

  it('the QA INDOMIE karton: per-pack size on a karton price → no unit_qty', () => {
    const { parsed, audit } = unitTotalOf(
      '69 GR',
      'INDOMIE MI INSTANT SOTO MIE, AYAM BAWANG PCK 69GR',
      PROMO
    )
    expect(parsed).toBeNull()
    expect(audit).toMatchObject({
      rule: 'bulk-basis-null',
      from: 'maks. 4 krt',
      canonicalQty: 69,
      canonicalUnit: 'g',
      qty: null,
      unit: null,
    })
  })

  it('the same item without a karton promo keeps its canonical unit_qty', () => {
    const { parsed, audit } = unitTotalOf(
      '69 GR',
      'INDOMIE MI INSTANT SOTO MIE, AYAM BAWANG PCK 69GR',
      ['HARGA SPESIAL']
    )
    expect(audit).toBeNull()
    expect(parsed).toMatchObject({ qty: 69, unit: 'g' })
  })

  it('a multipack canonical parse is exempt (its total is already known)', () => {
    const { parsed, audit } = unitTotalOf('24 x 69 GR', 'INDOMIE GORENG KARTON', PROMO)
    expect(audit).toBeNull()
    expect(parsed).toMatchObject({ qty: 1656, unit: 'g', packCount: 24 })
  })

  it('a promo-free item whose NAME says karton is NOT nulled (drink cartons)', () => {
    // "karton" in a name is usually the carton the product IS — only a
    // karton-denominated PROMO marks the price basis as bulk.
    const { parsed, audit } = unitTotalOf('250 ml', 'ULTRA MILK SUSU UHT KARTON 250 ML', null)
    expect(audit).toBeNull()
    expect(parsed).toMatchObject({ qty: 250, unit: 'ml' })
  })

  it('a count-basis canonical parse is exempt (pcs needs no totalization)', () => {
    const { parsed, audit } = unitTotalOf('pcs', 'AYAM PEJANTAN', ['maks. 2 krt'])
    expect(audit).toBeNull()
    expect(parsed).toMatchObject({ qty: 1, unit: 'pcs' })
  })
})

describe('unitTotalOf — pass-through (byte-identical single-quantity path)', () => {
  it.each([
    ['Beras Pandan Wangi 5kg', null],
    [null, 'ANCHOR Whip cream 200ml'],
    ['6 x 200 ml', null],
    [null, 'HIT Insektisida Spray 600/650ml klg semua varian'],
    ['150 g', 'IKAN SHISAMO PCK 150GR'],
    ['1/2 dus', null],
    [null, "APEL ROCKIT 2'S PCK"],
    ['pcs', 'AYAM PEJANTAN'],
  ])('unit=%j name=%j returns the bare canonical parse with no audit', (unit, name) => {
    const { parsed, audit } = unitTotalOf(unit, name, null)
    expect(audit).toBeNull()
    expect(parsed).toEqual(parseUnit(unit ?? null, name ?? ''))
  })

  it('the multipack decomposition rides through untouched', () => {
    const { parsed } = unitTotalOf('6 x 200 ml', null, null)
    expect(parsed).toMatchObject({ qty: 1200, unit: 'ml', perPack: 200, packCount: 6 })
  })

  it('a slash-size range that already totals stays untouched ("600/650ml")', () => {
    const { parsed } = unitTotalOf(null, 'HIT Insektisida Spray 600/650ml klg semua varian', null)
    expect(parsed?.qty).toBe(650)
    expect(parsed?.unit).toBe('ml')
  })

  it('garbage in, canonical garbage out — never a validation failure', () => {
    expect(unitTotalOf(null, null, null).parsed).toBeNull()
    expect(unitTotalOf(null, '', null).audit).toBeNull()
  })
})
