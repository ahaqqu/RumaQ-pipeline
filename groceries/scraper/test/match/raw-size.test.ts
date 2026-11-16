// Raw size evidence — the third size state (issue #119). These cases pin the
// tokens `parseUnit` drops (`400 s`, `butir`, `dus`, `sachet`, …) and the
// `N x M unit` pack shape whose per-pack quantity the canonical scan flattens.
// The detector is matcher-only: the canonical publisher's tests live in
// test/units/parse.test.ts and are unchanged.

import { describe, expect, it } from 'vite-plus/test'

import { rawSizeEvidenceOf } from '../../src/match/raw-size.js'

describe('rawSizeEvidenceOf', () => {
  it.each([
    ['Alfamart Tisu Wajah 400 s', 400],
    ['Tisu Wajah Paseo 250s', 250],
    ['Kertas HVS A4 500 sheets', 500],
    ['Tisu Wajah 250 sheet', 250],
    ['Tisu Wajah 100 lembar', 100],
  ])('reads the sheet count in %s', (name, qty) => {
    expect(rawSizeEvidenceOf({ name })).toEqual({ unit: 'pcs', perPack: qty, packCount: 1 })
  })

  it.each([
    ['Telur Ayam Negeri 30 butir', 30],
    ['Sabun Mandi 1 dus', 1],
    ['Kopi Kapal Api 10 sachet', 10],
    ['Air Mineral 1 renceng', 1],
    ['Indomie Goreng 1 karton', 1],
    ['Tisu Wajah 24 pack', 24],
  ])('reads the count token in %s', (name, qty) => {
    expect(rawSizeEvidenceOf({ name })).toEqual({ unit: 'pcs', perPack: qty, packCount: 1 })
  })

  it('reads a structured unit field before the name (parseUnit order)', () => {
    expect(rawSizeEvidenceOf({ unit: '400 s' })).toEqual({
      unit: 'pcs',
      perPack: 400,
      packCount: 1,
    })
    expect(rawSizeEvidenceOf({ unit: 'pcs', name: 'Tisu Wajah 400 s' })).toEqual({
      unit: 'pcs',
      perPack: 400,
      packCount: 1,
    })
  })

  it('reads N x M unit as a pack identity, not the canonical total', () => {
    expect(rawSizeEvidenceOf({ name: 'Crystalin Air Mineral Botol Pack 24 x 330 ml' })).toEqual({
      unit: 'ml',
      perPack: 330,
      packCount: 24,
    })
    expect(
      rawSizeEvidenceOf({ name: 'Whiskas Makanan Kucing Basah Adult Makerel 6 x 80 g' })
    ).toEqual({ unit: 'g', perPack: 80, packCount: 6 })
    expect(rawSizeEvidenceOf({ name: 'Sania Minyak Goreng Pouch 2 x 1 L' })).toEqual({
      unit: 'ml',
      perPack: 1000,
      packCount: 2,
    })
    expect(rawSizeEvidenceOf({ name: 'Baterai 2 x 200 pcs' })).toEqual({
      unit: 'pcs',
      perPack: 200,
      packCount: 2,
    })
  })

  it('prefers the explicit pack identity over a count token in the other field', () => {
    // The pack shape is the only one carrying a per-pack quantity; a bare
    // count token in the unit field must not hide it.
    expect(rawSizeEvidenceOf({ unit: '400 s', name: 'Pack 24 x 330 ml' })).toEqual({
      unit: 'ml',
      perPack: 330,
      packCount: 24,
    })
  })

  it('does not invent a size from packaging, promo or model text', () => {
    expect(rawSizeEvidenceOf({ name: '10 Kapsul' })).toBeNull()
    expect(rawSizeEvidenceOf({ name: '01 Gunting Stainless' })).toBeNull()
    expect(rawSizeEvidenceOf({ name: 'Beli 2 Gratis 1' })).toBeNull()
    expect(
      rawSizeEvidenceOf({ name: 'Paseo Elegant Tisu Wajah Floral Edition 510 ply x 4 pcs' })
    ).toBeNull()
    // Mass/volume tokens are already canonical; this detector is the third
    // state, not a second parser.
    expect(rawSizeEvidenceOf({ name: 'Minyak Goreng 2L' })).toBeNull()
    expect(rawSizeEvidenceOf({ name: 'Beras Ramos 5 kg' })).toBeNull()
    expect(rawSizeEvidenceOf({ name: "1100's" })).toBeNull()
    expect(rawSizeEvidenceOf({ name: "2 x 200'S" })).toBeNull()
    expect(rawSizeEvidenceOf({ name: '' })).toBeNull()
    expect(rawSizeEvidenceOf({ name: null, unit: null })).toBeNull()
  })

  it('rejects a leading-zero model number, like the canonical parser', () => {
    expect(rawSizeEvidenceOf({ name: '0562 s' })).toBeNull()
  })

  // Issue #145: inside the `N x M unit` shape a zero-padded integer is the
  // count's source noise, not a model number — the raw detector reads the
  // same pack identity the canonical parser (and payload/index) carry, so a
  // zero-padded listing and its unpadded twin stay one identity end to end.
  it('reads a zero-padded pack shape like the canonical parser', () => {
    expect(rawSizeEvidenceOf({ unit: '06 x 200 ml' })).toEqual({
      unit: 'ml',
      perPack: 200,
      packCount: 6,
    })
    expect(rawSizeEvidenceOf({ name: 'Crystalin Air Mineral 06 x 330 ml' })).toEqual({
      unit: 'ml',
      perPack: 330,
      packCount: 6,
    })
  })

  it('treats fractional notation as no evidence (canonical/index parity)', () => {
    // The parser would scan the trailing "2" in "1/2 dus" as a count; a
    // fraction is unprovable, exactly like sizeEvidenceOf and the index guard.
    expect(rawSizeEvidenceOf({ name: 'Sabun 1/2 dus' })).toBeNull()
    expect(rawSizeEvidenceOf({ name: 'Sabun ½ dus' })).toBeNull()
    expect(rawSizeEvidenceOf({ name: 'Tisu 3/4 s' })).toBeNull()
    expect(rawSizeEvidenceOf({ name: '1/2 x 200 g' })).toBeNull()
    // A clean field still carries evidence, like sizeEvidenceOf.
    expect(rawSizeEvidenceOf({ unit: '10 pack', name: 'Tisu 1/2 s' })).toEqual({
      unit: 'pcs',
      perPack: 10,
      packCount: 1,
    })
  })

  it('reads one token per side: the unit field wins over a second name count', () => {
    // Documented limitation (#119 review F3): a listing can carry two raw
    // counts; the unit field is authoritative like parseUnit, so the name's
    // second count is not compared. Pinned so a multi-token detector is a
    // deliberate change, not silent drift.
    expect(rawSizeEvidenceOf({ unit: '10 pack', name: 'Alfamart Tisu Wajah 400 s' })).toEqual({
      unit: 'pcs',
      perPack: 10,
      packCount: 1,
    })
  })

  // Same scan window as units/parse.ts (thermos A1 / PR #372): product names
  // are untrusted OCR text and the quantity patterns backtrack digit runs.
  // These complete in milliseconds only while the 1,024-char cap holds.
  it('bounds the scan window on oversized input', () => {
    expect(rawSizeEvidenceOf({ name: '9'.repeat(50_000) })).toBeNull()
    expect(rawSizeEvidenceOf({ name: '9'.repeat(50_000) + ' s' })).toBeNull()
    expect(rawSizeEvidenceOf({ unit: '9'.repeat(50_000) })).toBeNull()
    // within the window the detector still works; past it the tail is dropped
    expect(rawSizeEvidenceOf({ name: `${'x'.repeat(900)} 400 s` })).toEqual({
      unit: 'pcs',
      perPack: 400,
      packCount: 1,
    })
    expect(rawSizeEvidenceOf({ name: `${'x'.repeat(2000)} 400 s` })).toBeNull()
  })

  it('memoizes by (unit, name) without mixing the two fields', () => {
    const first = rawSizeEvidenceOf({ unit: null, name: 'Alfamart Tisu Wajah 400 s' })
    expect(rawSizeEvidenceOf({ unit: null, name: 'Alfamart Tisu Wajah 400 s' })).toBe(first)
    // A cache keyed only by `name` would return the 400 result for both.
    expect(rawSizeEvidenceOf({ unit: '220 s', name: 'Alfamart Tisu Wajah 400 s' })).toEqual({
      unit: 'pcs',
      perPack: 220,
      packCount: 1,
    })
  })
})
