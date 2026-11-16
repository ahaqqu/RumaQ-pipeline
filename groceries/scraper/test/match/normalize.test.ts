// Port of haqita tests/matching/test_normalizer.py — cases verbatim.

import { describe, expect, it } from 'vite-plus/test'

import {
  BRAND_ALIASES,
  canonicalTokens,
  normalizeBrand,
  normalizeName,
  parseSizeTuple,
  parseUnitToBase,
  perPackInRange,
  sizeCompatible,
  sizeEvidenceCompatible,
  sizeEvidenceOf,
  sizeForPayload,
  sizeValuesCompatible,
  tokenOverlap,
  unitType,
} from '../../src/match/normalize.js'

// ---------------------------------------------------------------------------
// normalizeBrand
// ---------------------------------------------------------------------------

describe('normalizeBrand', () => {
  it('lowercases', () => {
    expect(normalizeBrand('INDOMIE')).toBe('indomie')
  })

  it('strips whitespace', () => {
    expect(normalizeBrand('  Sosro  ')).toBe('sosro')
  })

  it('maps known aliases', () => {
    expect(normalizeBrand('lndomie')).toBe('indomie')
    expect(normalizeBrand('S0sro')).toBe('sosro')
    expect(normalizeBrand('Ult rajaya')).toBe('ultrajaya')
  })

  it('returns empty for null', () => {
    expect(normalizeBrand(null)).toBe('')
  })

  it('returns empty for empty string', () => {
    expect(normalizeBrand('')).toBe('')
  })

  it('passes unknown brands through', () => {
    expect(normalizeBrand('Golden Farm')).toBe('golden farm')
  })

  it('ships the haqita alias table verbatim', () => {
    expect(BRAND_ALIASES['ultrqjaya']).toBe('ultrajaya')
  })
})

// ---------------------------------------------------------------------------
// unitType
// ---------------------------------------------------------------------------

describe('unitType', () => {
  it('detects weight units', () => {
    expect(unitType('100 g')).toBe('weight')
    expect(unitType('1 kg')).toBe('weight')
  })

  it('detects volume units', () => {
    expect(unitType('500 ml')).toBe('volume')
    expect(unitType('1.5 L')).toBe('volume')
  })

  it('detects count units', () => {
    expect(unitType('6 pcs')).toBe('count')
    expect(unitType('1 pack')).toBe('count')
    expect(unitType('1 tub')).toBe('count')
  })

  it('returns null for null', () => {
    expect(unitType(null)).toBeNull()
  })

  it("maps 'set' to count — it is in UNIT_TYPE_MAP", () => {
    expect(unitType('set')).toBe('count')
  })

  it("suffix-matches \"1100's\" to count via 's'", () => {
    expect(unitType("1100's")).toBe('count')
  })

  it('suffix-scan order matches Python: "1 bag" hits g → weight', () => {
    // haqita's suffix loop checks 'g' before 'bag', so "bag" types as weight.
    // Ported faithfully — this pins the (subtle) original behavior.
    expect(unitType('1 bag')).toBe('weight')
  })
})

// ---------------------------------------------------------------------------
// parseUnitToBase
// ---------------------------------------------------------------------------

describe('parseUnitToBase', () => {
  // `value` stays the total (the gates compare totals), while `perPack` +
  // `packCount` keep a multipack's identity apart for the §6.4 lookup key.
  it.each([
    ['85 g', { value: 85, type: 'weight', perPack: 85, packCount: 1 }],
    ['1 kg', { value: 1000, type: 'weight', perPack: 1000, packCount: 1 }],
    ['1.5 L', { value: 1500, type: 'volume', perPack: 1500, packCount: 1 }],
    ['2 x 800 ml', { value: 1600, type: 'volume', perPack: 800, packCount: 2 }],
    ['6 x 45 ml', { value: 270, type: 'volume', perPack: 45, packCount: 6 }],
    ['3 pcs', { value: 3, type: 'count', perPack: 3, packCount: 1 }],
  ])('parses %s', (input, expected) => {
    expect(parseUnitToBase(input)).toEqual(expected)
  })

  it('returns null for null', () => {
    expect(parseUnitToBase(null)).toBeNull()
  })

  it('returns null when only a bare word remains ("set")', () => {
    expect(parseUnitToBase('set')).toBeNull()
  })

  // haqita's docstring claims "1100's" → (1100, 'count'), but the real
  // Python returns None (the regex needs [a-z]+ before the apostrophe) —
  // verified against the original before porting. unit_type("1100's") is
  // what actually reads it as count (suffix scan).
  it('matches the real Python for "1100\'s" (docstring there is wrong)', () => {
    expect(parseUnitToBase("1100's")).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// sizeEvidenceOf — the canonical parser is the single size notion
// ---------------------------------------------------------------------------

describe('sizeEvidenceOf', () => {
  it('memoizes by (unit, name) without mixing the two fields', () => {
    const first = sizeEvidenceOf({ unit: '85 g', name: 'Indomie Goreng' })
    expect(sizeEvidenceOf({ unit: '85 g', name: 'Indomie Goreng' })).toBe(first)
    // A cache keyed only by `unit` would return the 85 g result for both.
    expect(sizeEvidenceOf({ unit: '85 g', name: 'Indomie Goreng 100 g' })).toMatchObject({
      value: 85,
    })
    expect(sizeEvidenceOf({ unit: null, name: 'Indomie Goreng 100 g' })).toMatchObject({
      value: 100,
    })
  })

  it('reads a structured unit through parseUnit', () => {
    expect(sizeEvidenceOf({ unit: '85 g' })).toMatchObject({ value: 85, type: 'weight' })
    expect(sizeEvidenceOf({ unit: '2L' })).toMatchObject({ value: 2000, type: 'volume' })
    expect(sizeEvidenceOf({ unit: null, name: 'Beras Ramos 5 kg' })).toMatchObject({
      value: 5000,
      type: 'weight',
    })
  })

  it('keeps the live Alfamart shape: PCH 2L is 2 L, not no evidence', () => {
    // The old bespoke regex stopped at "365 MINYAK" and lost the size.
    expect(sizeEvidenceOf({ name: '365 MINYAK GORENG PCH 2L' })).toMatchObject({
      value: 2000,
      type: 'volume',
    })
    expect(
      sizeEvidenceCompatible(
        { name: '365 MINYAK GORENG PCH 2L', unit: null },
        { name: '365 MINYAK GORENG PCH', unit: '2l' }
      )
    ).toBe(true)
  })

  it('does not invent a size from packaging or promo words', () => {
    // Each of these was evidence under the old suffix-scan regex.
    expect(sizeEvidenceOf({ name: '10 Kapsul' })).toBeNull()
    expect(sizeEvidenceOf({ name: '01 Gunting Stainless' })).toBeNull()
    expect(sizeEvidenceOf({ name: 'Beli 2 Gratis 1' })).toBeNull()
    expect(sizeEvidenceOf({ name: '1 dus' })).toBeNull()
    expect(sizeEvidenceCompatible({ name: '10 Kapsul' }, { unit: '10s' })).toBe(true)
    expect(sizeEvidenceCompatible({ name: 'Beli 2 Gratis 1' }, { name: 'Paket Hemat' })).toBe(true)
  })

  it('does not read a numeric brand as the size', () => {
    expect(sizeEvidenceOf({ name: '365 Beras Merah Sak 2kg' })).toMatchObject({
      value: 2000,
      type: 'weight',
    })
    expect(sizeEvidenceOf({ name: '5 DAYS MINI CROISSANT PCK 128GR' })).toMatchObject({
      value: 128,
      type: 'weight',
    })
  })

  it('treats a fractional size as no evidence (index guard parity)', () => {
    expect(sizeEvidenceOf({ unit: '1/2 kg' })).toBeNull()
    expect(sizeEvidenceOf({ name: 'Beras Ramos 1/2 kg' })).toBeNull()
    expect(sizeEvidenceOf({ unit: '½ kg' })).toBeNull()
    // A clean source still wins when the other one carries the fraction.
    expect(sizeEvidenceOf({ unit: '1/2 kg', name: 'Beras Ramos 500 g' })).toMatchObject({
      value: 500,
      type: 'weight',
    })
  })

  it('passes identical values, tolerance and type checks', () => {
    expect(sizeEvidenceCompatible({ unit: '100 g' }, { unit: '100 g' })).toBe(true)
    expect(sizeEvidenceCompatible({ unit: '100 g' }, { unit: '110 g' })).toBe(true)
    expect(sizeEvidenceCompatible({ unit: '85 g' }, { unit: '250 g' })).toBe(false)
    expect(sizeEvidenceCompatible({ unit: '100 g' }, { unit: '100 ml' })).toBe(false)
  })

  it('keeps both-sizeless pairs compatible and rejects one-sided evidence', () => {
    expect(sizeEvidenceCompatible({ unit: null }, { unit: '' })).toBe(true)
    // Issue #108: a missing unit is not a wildcard. 280 gram vs 1 kg is the
    // p330 pair; one-sided evidence is incompatible.
    expect(sizeEvidenceCompatible({ unit: '280 gram' }, { unit: '1 kg' })).toBe(false)
    expect(sizeEvidenceCompatible({ unit: '280gram' }, { unit: null })).toBe(false)
    expect(sizeEvidenceCompatible({ unit: null }, { unit: '1kg' })).toBe(false)
    expect(sizeEvidenceCompatible({ unit: '100 g' }, { unit: 'unknown' })).toBe(false)
  })
})

describe('sizeEvidenceCompatible', () => {
  it('matches when both sides carry the same size', () => {
    expect(sizeEvidenceCompatible({ unit: '85 g' }, { unit: '85 g' })).toBe(true)
  })

  it('matches a name-borne size against a structured unit (Alfamart)', () => {
    // Alfamart publishes unit: null and keeps the size in the card name.
    expect(
      sizeEvidenceCompatible(
        { name: 'FILMA Minyak Goreng Pouch 2 L', unit: null },
        { name: 'FILMA Minyak Goreng Pouch', unit: '2L' }
      )
    ).toBe(true)
    expect(
      sizeEvidenceCompatible(
        { name: 'Indomie Goreng 85 g', unit: null },
        { name: 'Indomie Goreng', unit: '85g' }
      )
    ).toBe(true)
  })

  it('rejects one-sided size evidence even when it comes from the name', () => {
    expect(
      sizeEvidenceCompatible(
        { name: 'FILMA Minyak Goreng Pouch 2 L', unit: null },
        { name: 'FILMA Minyak Goreng Pouch' }
      )
    ).toBe(false)
    expect(sizeEvidenceCompatible({ name: 'Sania Minyak Goreng Pouch' }, { unit: '1L' })).toBe(
      false
    )
  })

  it('keeps both-sizeless pairs compatible', () => {
    expect(
      sizeEvidenceCompatible({ name: 'Bawang Merah', unit: null }, { name: 'Bawang Merah' })
    ).toBe(true)
  })

  it('rejects the p330 pair (280 gram vs 1 kg)', () => {
    expect(sizeEvidenceCompatible({ unit: '280gram' }, { unit: '1kg' })).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// Multipack size identity (#135, audit S1) — the gate evidence carries the
// canonical parse's pack decomposition, never its flattened total
// ---------------------------------------------------------------------------

describe('sizeEvidenceOf — multipack identity (#135)', () => {
  it('keeps the pack decomposition of a structured multipack unit', () => {
    // "6 x 200 ml" is 6 packs of 200 ml. The pre-#135 evidence flattened it to
    // {value: 1200, perPack: 1200, packCount: 1} — indistinguishable from a
    // plain 1200 ml listing, which is exactly the wrong-price shape.
    expect(sizeEvidenceOf({ unit: '6 x 200 ml' })).toMatchObject({
      value: 1200,
      type: 'volume',
      perPack: 200,
      packCount: 6,
    })
  })

  it('keeps the pack decomposition of a name-borne multipack (Alfamart)', () => {
    expect(sizeEvidenceOf({ unit: null, name: 'SCT 6X38GR' })).toMatchObject({
      value: 228,
      type: 'weight',
      perPack: 38,
      packCount: 6,
    })
  })

  it('reads a single pack as packCount 1', () => {
    expect(sizeEvidenceOf({ unit: '1200 ml' })).toMatchObject({
      value: 1200,
      type: 'volume',
      perPack: 1200,
      packCount: 1,
    })
  })
})

describe('sizeEvidenceCompatible — multipack identity (#135)', () => {
  // The audit's probe: both sides used to carry {1200, volume, packCount 1},
  // so gate 3 matched at Jaccard 1 and gate 4 at any score >= 0.8 while the
  // payload carried {quantity: 200, packCount: 6} — a 6-pack price under the
  // 1200 ml product's key.
  it('refuses a multipack against a plain total of the same volume', () => {
    expect(sizeEvidenceCompatible({ unit: '6 x 200 ml' }, { unit: '1200 ml' })).toBe(false)
    expect(sizeEvidenceCompatible({ unit: '1200 ml' }, { unit: '6 x 200 ml' })).toBe(false)
  })

  it('refuses a multipack against a single pack of its per-pack size', () => {
    expect(sizeEvidenceCompatible({ unit: '6 x 200 ml' }, { unit: '200 ml' })).toBe(false)
  })

  // Issue #145 (PR #144 review A4): a zero-padded count used to split the
  // identity — the gates read `{200 ml, packCount 1}` (model-number rule)
  // while payload/index read a 6-pack. One grammar now reads packs everywhere.
  it('refuses a zero-padded multipack against a plain listing of its per-pack size', () => {
    expect(sizeEvidenceCompatible({ unit: '06 x 200 ml' }, { unit: '200 ml' })).toBe(false)
  })

  it('keeps a zero-padded multipack and its unpadded twin compatible', () => {
    expect(sizeEvidenceCompatible({ unit: '06 x 200 ml' }, { unit: '6 x 200 ml' })).toBe(true)
    expect(sizeEvidenceCompatible({ unit: '06 x 200 ml' }, { unit: '06X200ML' })).toBe(true)
  })

  it('keeps identical multipacks compatible', () => {
    expect(sizeEvidenceCompatible({ unit: '6 x 200 ml' }, { unit: '6 x 200 ml' })).toBe(true)
    expect(sizeEvidenceCompatible({ unit: '6 x 200 ml' }, { unit: '6X200ML' })).toBe(true)
  })

  it('keeps the tolerance rule on per-pack values of equal pack counts', () => {
    // 6 x 190 ml vs 6 x 200 ml: a 5% per-pack spread, inside the 15% allowance.
    expect(sizeEvidenceCompatible({ unit: '6 x 190 ml' }, { unit: '6 x 200 ml' })).toBe(true)
    expect(sizeEvidenceCompatible({ unit: '6 x 100 ml' }, { unit: '6 x 200 ml' })).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// Zero-padded pack counts (#145, PR #144 review A4) — payload/index are the
// reference reading; the canonical gates parser was aligned to it
// ---------------------------------------------------------------------------

describe('payload/index reference reading of zero-padded pack counts (#145)', () => {
  it('parseUnitToBase reads "06 x 200 ml" as 6 packs of 200 ml', () => {
    expect(parseUnitToBase('06 x 200 ml')).toEqual({
      value: 1200,
      type: 'volume',
      perPack: 200,
      packCount: 6,
    })
  })

  it('sizeForPayload emits {quantity: 200, packCount: 6} for "06 x 200 ml"', () => {
    expect(sizeForPayload('06 x 200 ml')).toEqual({ quantity: 200, unit: 'ml', packCount: 6 })
  })

  it('parseSizeTuple carries packCount 6 for "06 x 200 ml"', () => {
    expect(parseSizeTuple('06 x 200 ml')).toEqual({
      type: 'volume',
      perPack: 200,
      packCount: 6,
      min: null,
      max: null,
    })
  })
})

// ---------------------------------------------------------------------------
// Raw third state — sizes present but dropped/flattened by parseUnit (#119)
// ---------------------------------------------------------------------------

describe('sizeEvidenceCompatible — raw third state', () => {
  // The canonical parse says "no evidence" on both sides (the `s` count is not
  // in parseUnit's table), and normalizeName strips the token, so gate 3 used
  // to match different real sizes at 1.0.
  it('rejects the live Alfamart sheet pair (400 s vs 220 s)', () => {
    expect(
      sizeEvidenceCompatible(
        { name: 'Alfamart Tisu Wajah 400 s', unit: null },
        { name: 'Alfamart Tisu Wajah 220 s', unit: null }
      )
    ).toBe(false)
  })

  it('rejects visibly different butir/dus/sachet/renceng/karton counts', () => {
    const pairs = [
      ['Telur Ayam Negeri 30 butir', 'Telur Ayam Negeri 10 butir'],
      ['Sabun Mandi 1 dus', 'Sabun Mandi 2 dus'],
      ['Kopi Kapal Api 10 sachet', 'Kopi Kapal Api 6 sachet'],
      ['Air Mineral 1 renceng', 'Air Mineral 2 renceng'],
      ['Indomie Goreng 1 karton', 'Indomie Goreng 2 karton'],
    ] as const
    for (const [a, b] of pairs) {
      expect(sizeEvidenceCompatible({ name: a }, { name: b })).toBe(false)
      expect(sizeEvidenceCompatible({ name: b }, { name: a })).toBe(false)
    }
  })

  // The canonical parse says "same pcs" (24) on both sides because PACK_RE wins
  // over the N x M volume; the per-pack 330 ml vs 600 ml difference is lost.
  it('rejects the live flattened pack pair (24 x 330 ml vs 24 x 600 ml)', () => {
    expect(
      sizeEvidenceCompatible(
        { name: 'Crystalin Air Mineral Botol Pack 24 x 330 ml', unit: null },
        { name: 'Crystalin Air Mineral Botol Pack 24 x 600 ml', unit: null }
      )
    ).toBe(false)
  })

  it('keeps identical raw sizes compatible', () => {
    expect(
      sizeEvidenceCompatible(
        { name: 'Alfamart Tisu Wajah 400 s' },
        { name: 'Alfamart Tisu Wajah 400 s' }
      )
    ).toBe(true)
    expect(
      sizeEvidenceCompatible(
        { name: 'Crystalin Air Mineral Botol Pack 24 x 330 ml' },
        { name: 'Crystalin Air Mineral Botol Pack 24 x 330 ml' }
      )
    ).toBe(true)
  })

  // #117's one-sided rule belongs to the canonical evidence: a raw token only
  // one side spells is the safe-duplicate direction, not a refusal. This is the
  // Kapsul/10s shape pinned above, now with a real unreadable count.
  it('keeps one-sided raw evidence compatible (the #117 safe-duplicate direction)', () => {
    expect(
      sizeEvidenceCompatible(
        { name: 'Alfamart Tisu Wajah 400 s', unit: null },
        { name: 'Alfamart Tisu Wajah', unit: null }
      )
    ).toBe(true)
  })

  it('still refuses canonical one-sided evidence', () => {
    // Raw evidence cannot overrule the canonical one-sided rule.
    expect(
      sizeEvidenceCompatible(
        { name: 'Fitmee Beras Porang', unit: '280gram' },
        { name: 'Fitmee Beras Porang', unit: null }
      )
    ).toBe(false)
  })

  it('treats a fractional raw size as unprovable, not as a count', () => {
    // A fraction is no evidence (the canonical and index rule), so it must not
    // manufacture a refusal the pre-#119 rule did not have: the trailing "2"
    // in "1/2 dus" is not a 2-dus size.
    for (const [a, b] of [
      ['Sabun 1/2 dus', 'Sabun 1 dus'],
      ['Sabun 1/2 dus', 'Sabun 2 dus'],
      ['Sabun 1/2 dus', 'Sabun 3 dus'],
      ['Sabun ½ dus', 'Sabun 3 dus'],
      ['Tisu 3/4 s', 'Tisu 4 s'],
    ] as const) {
      expect(sizeEvidenceCompatible({ name: a }, { name: b })).toBe(true)
      expect(sizeEvidenceCompatible({ name: b }, { name: a })).toBe(true)
    }
  })

  it('compares one raw token per side (a second name count is not intersected)', () => {
    // Documented limitation (#119 review F3): the unit field wins, so this pair
    // reads 10 pack vs 10 pack and stays compatible; a multi-token detector
    // would also compare the 400 s / 220 s names.
    expect(
      sizeEvidenceCompatible(
        { unit: '10 pack', name: 'Alfamart Tisu Wajah 400 s' },
        { unit: '10 pack', name: 'Alfamart Tisu Wajah 220 s' }
      )
    ).toBe(true)
  })

  it('keeps genuinely sizeless pairs compatible', () => {
    expect(
      sizeEvidenceCompatible(
        { name: 'Bawang Merah', unit: null },
        { name: 'Bawang Merah', unit: '' }
      )
    ).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// Size tuples (§6.4)
// ---------------------------------------------------------------------------

describe('parseSizeTuple', () => {
  it('normalizes mass and volume to base units', () => {
    expect(parseSizeTuple('5 kg')).toMatchObject({ type: 'weight', perPack: 5000, packCount: 1 })
    expect(parseSizeTuple('2 L')).toEqual({
      type: 'volume',
      perPack: 2000,
      packCount: 1,
      min: null,
      max: null,
    })
    expect(parseSizeTuple('2000 ml')).toEqual(parseSizeTuple('2 L'))
  })

  it('keeps the pack count apart from the total', () => {
    expect(parseSizeTuple('6 x 200 ml')).toEqual({
      type: 'volume',
      perPack: 200,
      packCount: 6,
      min: null,
      max: null,
    })
    expect(parseSizeTuple('6 x 200 ml')).not.toEqual(parseSizeTuple('1200 ml'))
  })

  it('returns null when the unit carries no parsable size', () => {
    expect(parseSizeTuple(null)).toBeNull()
    expect(parseSizeTuple('pcs')).toBeNull()
  })
})

describe('sizeCompatible', () => {
  const single = (type: 'weight' | 'volume', perPack: number) => ({
    type,
    perPack,
    packCount: 1,
    min: null,
    max: null,
  })

  it('converts units: 2 L == 2000 ml', () => {
    expect(sizeCompatible(single('volume', 2000), single('volume', 2000), 0)).toBe(true)
  })

  it('never crosses unit types', () => {
    expect(sizeCompatible(single('weight', 2000), single('volume', 2000), 0)).toBe(false)
  })

  it('never crosses pack counts, even when the totals agree', () => {
    const sixPack = { ...single('volume', 200), packCount: 6 }
    expect(sizeCompatible(single('volume', 1200), sixPack, 0.15)).toBe(false)
  })

  it('uses the gate tolerance for fixed sizes', () => {
    expect(sizeCompatible(single('weight', 5200), single('weight', 5000), 0.15)).toBe(true)
    expect(sizeCompatible(single('weight', 5200), single('weight', 5000), 0)).toBe(false)
    expect(sizeCompatible(single('weight', 10000), single('weight', 5000), 0.15)).toBe(false)
  })

  it('compares ranges against min/max, never a midpoint', () => {
    const range = { ...single('weight', 5000), min: 5000, max: 10000 }
    expect(sizeCompatible(single('weight', 7000), range, 0)).toBe(true)
    expect(sizeCompatible(single('weight', 5000), range, 0)).toBe(true)
    expect(sizeCompatible(single('weight', 10000), range, 0)).toBe(true)
    expect(sizeCompatible(single('weight', 4999), range, 0)).toBe(false)
    expect(sizeCompatible(single('weight', 15000), range, 0)).toBe(false)
  })
})

describe('sizeValuesCompatible / perPackInRange', () => {
  it('stays lenient on zero and unknown values', () => {
    expect(sizeValuesCompatible(0, 500, 0)).toBe(true)
    expect(sizeValuesCompatible(500, 500, 0)).toBe(true)
    expect(sizeValuesCompatible(500, 560, 0.15)).toBe(true)
    expect(sizeValuesCompatible(500, 600, 0.15)).toBe(false)
  })

  it('handles open-ended ranges', () => {
    expect(perPackInRange(1, 5000, null)).toBe(false)
    expect(perPackInRange(5000, 5000, null)).toBe(true)
    expect(perPackInRange(1, null, 5000)).toBe(true)
    expect(perPackInRange(5001, null, 5000)).toBe(false)
  })

  it('widens bounds by the requested tolerance', () => {
    expect(perPackInRange(4200, 5000, 10000, 0)).toBe(false)
    expect(perPackInRange(4300, 5000, 10000, 0)).toBe(false)
    expect(perPackInRange(4300, 5000, 10000, 0.15)).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// normalizeName
// ---------------------------------------------------------------------------

describe('normalizeName', () => {
  it('lowercases', () => {
    expect(normalizeName('Indomie Goreng')).toBe('indomie goreng')
  })

  it('strips unit-like tokens', () => {
    expect(normalizeName('Indomie Goreng 85 g')).not.toContain('85')
  })

  it('collapses whitespace', () => {
    expect(normalizeName('Hello   World')).toBe('hello world')
  })

  it('is memoized (same result object)', () => {
    const r1 = normalizeName('Test Product')
    const r2 = normalizeName('Test Product')
    expect(r1).toBe(r2)
  })
})

// ---------------------------------------------------------------------------
// canonicalTokens
// ---------------------------------------------------------------------------

describe('canonicalTokens', () => {
  it('is order-independent', () => {
    expect(canonicalTokens('Indomie Goreng')).toEqual(canonicalTokens('Goreng Indomie'))
  })

  it('tokenizes the empty string to an empty set', () => {
    expect(canonicalTokens('')).toEqual(new Set())
  })

  it('removes special characters', () => {
    const tokens = canonicalTokens('Hello, World!')
    expect(tokens.has('hello')).toBe(true)
    expect(tokens.has('world')).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// tokenOverlap (Jaccard)
// ---------------------------------------------------------------------------

describe('tokenOverlap', () => {
  it('identical names score 1.0', () => {
    expect(tokenOverlap('Indomie Goreng', 'Indomie Goreng')).toBe(1.0)
  })

  it('disjoint names score 0.0', () => {
    expect(tokenOverlap('Indomie Goreng', 'Ultra Milk')).toBe(0.0)
  })

  it('partial overlap lands strictly between 0 and 1', () => {
    const score = tokenOverlap('Indomie Goreng', 'Indomie Kuah')
    expect(score).toBeGreaterThan(0.0)
    expect(score).toBeLessThan(1.0)
  })

  it('word-order swap scores 1.0', () => {
    expect(tokenOverlap('Indomie Goreng', 'Goreng Indomie')).toBe(1.0)
  })

  it('both empty score 1.0', () => {
    expect(tokenOverlap('', '')).toBe(1.0)
  })

  it('one empty scores 0.0', () => {
    expect(tokenOverlap('Indomie', '')).toBe(0.0)
  })
})
