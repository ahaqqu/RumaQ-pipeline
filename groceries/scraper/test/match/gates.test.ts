// Port of haqita tests/matching/test_matcher.py — gate 0–5 cases verbatim,
// adapted to the typed gate signatures (cfg object instead of dict).

import { describe, expect, it } from 'vite-plus/test'

import { EMBEDDING_AMBIGUOUS_LOW, EMBEDDING_AUTO_MATCH } from '../../src/config.js'
import {
  allGates,
  buildBrandVocabulary,
  identityGateVerdict,
  gate0UnitType,
  gate1Brand,
  gate2TokenJaccard,
  gate3ExactMatch,
  gate4Embedding,
  gate5PricePlausibility,
  type MatchGateConfig,
} from '../../src/match/gates.js'
import { sizeEvidenceCompatible } from '../../src/match/normalize.js'

function cfg(overrides: Partial<MatchGateConfig> = {}): MatchGateConfig {
  return {
    tokenJaccardMin: 0.3,
    // The shipped pair, not a copy of it: gate 4's boundary cases below must
    // land on either side of the value production actually runs.
    embeddingAutoMatch: EMBEDDING_AUTO_MATCH,
    embeddingAmbiguousLow: EMBEDDING_AMBIGUOUS_LOW,
    unitTolerancePct: 15,
    priceRatioMax: 3.0,
    gates: allGates(),
    ...overrides,
  }
}

function gatesOff(key: keyof MatchGateConfig['gates']): MatchGateConfig {
  return cfg({ gates: allGates({ [key]: false }) })
}

// ---------------------------------------------------------------------------
// Gate 0 — Unit type pre-filter
// ---------------------------------------------------------------------------

describe('gate0UnitType', () => {
  it('passes compatible units', () => {
    expect(gate0UnitType({ unit: '100 g' }, { unit: '500 g' }, cfg())).toBe('pass')
  })

  it('skips incompatible units', () => {
    expect(gate0UnitType({ unit: '100 g' }, { unit: '500 ml' }, cfg())).toBe('skip')
  })

  it('passes unknown units', () => {
    expect(gate0UnitType({ unit: '100 g' }, { unit: 'unknown_unit' }, cfg())).toBe('pass')
  })

  it('reads name-borne size evidence through the same canonical primitive', () => {
    // Alfamart's unit is null; the name carries "2 L". That is a volume, so a
    // weight candidate must skip even before the name gates run.
    const alfamart = { name: 'FILMA Minyak Goreng Pouch 2 L', unit: null }
    expect(gate0UnitType(alfamart, { unit: '500 ml' }, cfg())).toBe('pass')
    expect(gate0UnitType(alfamart, { unit: '500 g' }, cfg())).toBe('skip')
  })

  it('passes everything when disabled', () => {
    const c = gatesOff('gate0UnitType')
    expect(gate0UnitType({ unit: '100 g' }, { unit: '500 ml' }, c)).toBe('pass')
  })
})

// ---------------------------------------------------------------------------
// Gate 1 — Brand pre-filter
// ---------------------------------------------------------------------------

describe('gate1Brand', () => {
  it('passes same brand', () => {
    expect(gate1Brand({ brand: 'Indomie' }, { brand: 'Indomie' }, cfg())).toBe('pass')
  })

  it('skips different brands', () => {
    expect(gate1Brand({ brand: 'Indomie' }, { brand: 'Supermi' }, cfg())).toBe('skip')
  })

  it('resolves OCR aliases', () => {
    expect(gate1Brand({ brand: 'lndomie' }, { brand: 'Indomie' }, cfg())).toBe('pass')
  })

  it('passes when one side has no brand', () => {
    expect(gate1Brand({ brand: null }, { brand: 'Indomie' }, cfg())).toBe('pass')
  })

  it('passes everything when disabled', () => {
    const c = gatesOff('gate1Brand')
    expect(gate1Brand({ brand: 'Indomie' }, { brand: 'Supermi' }, c)).toBe('pass')
  })
})

// ---------------------------------------------------------------------------
// Gate 2 — Token Jaccard pre-filter
// ---------------------------------------------------------------------------

describe('gate2TokenJaccard', () => {
  it('passes high overlap', () => {
    const a = { name: 'Indomie Goreng Ayam Geprek' }
    const b = { name: 'Indomie Goreng' }
    expect(gate2TokenJaccard(a, b, cfg())).toBe('pass')
  })

  it('skips low overlap', () => {
    const a = { name: 'Indomie Goreng' }
    const b = { name: 'Ultra Milk Chocolate' }
    expect(gate2TokenJaccard(a, b, cfg())).toBe('skip')
  })

  it('passes everything when disabled', () => {
    const c = gatesOff('gate2TokenJaccard')
    const a = { name: 'Indomie Goreng' }
    const b = { name: 'Ultra Milk Chocolate' }
    expect(gate2TokenJaccard(a, b, c)).toBe('pass')
  })
})

// ---------------------------------------------------------------------------
// Gate 3 — Exact token-set match
// ---------------------------------------------------------------------------

describe('gate3ExactMatch', () => {
  it('matches identical names with compatible units', () => {
    const a = { name: 'Indomie Goreng', unit: '85 g' }
    const b = { name: 'Indomie Goreng', unit: '85 g' }
    expect(gate3ExactMatch(a, b, cfg())).toBe('match')
  })

  it('matches across word order', () => {
    const a = { name: 'Indomie Goreng', unit: '85 g' }
    const b = { name: 'Goreng Indomie', unit: '85 g' }
    expect(gate3ExactMatch(a, b, cfg())).toBe('match')
  })

  it('passes (no match) for different names', () => {
    const a = { name: 'Indomie Goreng', unit: '85 g' }
    const b = { name: 'Indomie Kuah', unit: '85 g' }
    expect(gate3ExactMatch(a, b, cfg())).toBe('pass')
  })

  it('passes when unit values are incompatible', () => {
    const a = { name: 'Indomie Goreng', unit: '85 g' }
    const b = { name: 'Indomie Goreng', unit: '100 ml' }
    expect(gate3ExactMatch(a, b, cfg())).toBe('pass')
  })

  // Issue #108: the p330 shape — same name, 280 gram item vs 1 kg entry.
  it('passes when the sizes disagree (280 gram vs 1 kg)', () => {
    const a = { name: 'Fitmee Beras Porang', unit: '280gram' }
    const b = { name: 'Fitmee Beras Porang', unit: '1kg' }
    expect(gate3ExactMatch(a, b, cfg())).toBe('pass')
  })

  it('passes on one-sided size evidence instead of matching', () => {
    const a = { name: 'Fitmee Beras Porang', unit: '280gram' }
    const b = { name: 'Fitmee Beras Porang', unit: null }
    expect(gate3ExactMatch(a, b, cfg())).toBe('pass')
    expect(gate3ExactMatch(b, a, cfg())).toBe('pass')
  })

  it('matches a name-borne size against the same structured size', () => {
    // Alfamart-style: unit null, size in the card name.
    const a = { name: 'FILMA Minyak Goreng Pouch 2 L', unit: null }
    const b = { name: 'FILMA Minyak Goreng Pouch', unit: '2L' }
    expect(gate3ExactMatch(a, b, cfg())).toBe('match')
  })

  // A1 live trace: the numeric brand prefix is not the size; the packaging
  // word is stripped and "2L" is the evidence. The old regex stopped at
  // "365 MINYAK" and made the pair one-sided (gate3 pass / gate4 no_match).
  it('matches the live PCH 2L Alfamart shape', () => {
    const a = { name: '365 MINYAK GORENG PCH 2L', unit: null }
    const b = { name: '365 MINYAK GORENG PCH', unit: '2l' }
    expect(gate3ExactMatch(a, b, cfg())).toBe('match')
  })

  // A1 live trace: "10 Kapsul" is packaging text, not 10 liters, and "10s"
  // is not a canonical size either. Both sides have no evidence, so the
  // high-similarity pair stays compatible (the old parser saw 10 volume vs
  // 10 count and rejected it).
  it('does not reject a Kapsul/10s pair as a fake unit mismatch', () => {
    expect(
      gate4Embedding(
        { name: 'Vitamin C 10 Kapsul', unit: null },
        { name: 'Vitamin C', unit: '10s' },
        cfg(),
        0.958
      )
    ).toBe('match')
  })

  it('matches two sizeless listings with the same tokens', () => {
    const a = { name: 'Bawang Merah', unit: null }
    const b = { name: 'Bawang Merah', unit: '' }
    expect(gate3ExactMatch(a, b, cfg())).toBe('match')
  })

  // Issue #119: both sides carry a size parseUnit cannot read, so the canonical
  // evidence is null on both sides and the names normalize to the same tokens.
  // Only the raw detector sees the 400 vs 220 difference.
  it('passes the live Alfamart sheet pair (400 s vs 220 s)', () => {
    expect(
      gate3ExactMatch(
        { name: 'Alfamart Tisu Wajah 400 s', unit: null },
        { name: 'Alfamart Tisu Wajah 220 s', unit: null },
        cfg()
      )
    ).toBe('pass')
  })

  // Issue #119: the canonical parse reads both as "24 pcs"; the per-pack 330
  // vs 600 ml is what differs.
  it('passes the live Crystalin pack pair (24 x 330 ml vs 24 x 600 ml)', () => {
    expect(
      gate3ExactMatch(
        { name: 'Crystalin Air Mineral Botol Pack 24 x 330 ml', unit: null },
        { name: 'Crystalin Air Mineral Botol Pack 24 x 600 ml', unit: null },
        cfg()
      )
    ).toBe('pass')
  })

  it('still matches two unreadable sizes that agree', () => {
    expect(
      gate3ExactMatch(
        { name: 'Alfamart Tisu Wajah 400 s', unit: null },
        { name: 'Alfamart Tisu Wajah 400 s', unit: null },
        cfg()
      )
    ).toBe('match')
  })

  // Issue #135 (audit S1): equal token sets used to make this a 'match' at
  // confidence 1.0 because the gate evidence flattened 6 x 200 ml to 1200 ml
  // (packCount 1) — a 6-pack price under the 1200 ml product's key.
  it('passes the multipack-vs-total pair (6 x 200 ml vs 1200 ml)', () => {
    expect(
      gate3ExactMatch(
        { name: 'Indomie Goreng', unit: '6 x 200 ml' },
        { name: 'Indomie Goreng', unit: '1200 ml' },
        cfg()
      )
    ).toBe('pass')
  })

  it('matches two listings with the same multipack identity', () => {
    expect(
      gate3ExactMatch(
        { name: 'Indomie Goreng', unit: '6 x 200 ml' },
        { name: 'Indomie Goreng', unit: '6X200ML' },
        cfg()
      )
    ).toBe('match')
  })

  // Issue #145 (PR #144 review A4): the gates' parser used to treat the
  // zero-padded "06" as a model number and fall through to the plain
  // quantity — evidence {200 ml, packCount 1} — while the payload and the
  // index tier read a 6-pack ({quantity: 200, packCount: 6}). A 6-pack price
  // could attach to a plain 200 ml product key: the audit-S1 wrong-price
  // shape via one spelling the grammars ranked differently.
  it('refuses a zero-padded multipack against a plain listing of its per-pack size (#145)', () => {
    expect(sizeEvidenceCompatible({ unit: '06 x 200 ml' }, { unit: '200 ml' })).toBe(false)
    expect(sizeEvidenceCompatible({ unit: '200 ml' }, { unit: '06 x 200 ml' })).toBe(false)
    expect(
      gate3ExactMatch(
        { name: 'Indomie Goreng', unit: '06 x 200 ml' },
        { name: 'Indomie Goreng', unit: '200 ml' },
        cfg()
      )
    ).toBe('pass')
  })

  it('reads a zero-padded multipack with the same identity as its unpadded twin (#145)', () => {
    expect(sizeEvidenceCompatible({ unit: '06 x 200 ml' }, { unit: '6 x 200 ml' })).toBe(true)
    expect(sizeEvidenceCompatible({ unit: '06 x 200 ml' }, { unit: '06X200ML' })).toBe(true)
    expect(
      gate3ExactMatch(
        { name: 'Indomie Goreng', unit: '06 x 200 ml' },
        { name: 'Indomie Goreng', unit: '6X200ML' },
        cfg()
      )
    ).toBe('match')
  })

  it('passes everything when disabled', () => {
    const c = gatesOff('gate3ExactMatch')
    const a = { name: 'Indomie Goreng', unit: '85 g' }
    const b = { name: 'Indomie Goreng', unit: '85 g' }
    expect(gate3ExactMatch(a, b, c)).toBe('pass')
  })
})

// ---------------------------------------------------------------------------
// Gate 4 — Embedding similarity (score injected, no model)
// ---------------------------------------------------------------------------

describe('gate4Embedding', () => {
  const a = { name: 'Indomie Goreng', unit: '85 g' }
  const b = { name: 'Indomie Goreng', unit: '85 g' }

  it('passes when disabled', () => {
    const c = gatesOff('gate4Embedding')
    expect(gate4Embedding(a, b, c, 0.99)).toBe('pass')
  })

  it('passes when no score is available (model=None in haqita)', () => {
    expect(gate4Embedding(a, b, cfg(), null)).toBe('pass')
  })

  it('matches high similarity with compatible units', () => {
    expect(gate4Embedding(a, b, cfg(), 1.0)).toBe('match')
  })

  it('high similarity with incompatible units is no_match', () => {
    const c = cfg()
    expect(gate4Embedding({ name: 'A', unit: '100 g' }, { name: 'B', unit: '1 L' }, c, 0.99)).toBe(
      'no_match'
    )
  })

  // The gate's VALUE check, not its type check: gate 0 already skips a
  // weight-vs-volume pair, so a type-only assertion here would stay green even
  // if gate 4 lost the tolerance comparison. This is the case the qwen
  // calibration leans on — the benchmark's one wrong pick is a 210 ml item
  // scoring 0.958 against a 30 ml entry.
  it('high similarity with same-type but incompatible values is no_match', () => {
    expect(
      gate4Embedding({ name: 'A', unit: '210 ml' }, { name: 'B', unit: '30 ml' }, cfg(), 0.958)
    ).toBe('no_match')
  })

  it('high similarity within the unit tolerance is a match', () => {
    // 85 g vs 90 g: a 5.6% ratio, inside the 15% OCR-noise allowance.
    expect(
      gate4Embedding({ name: 'A', unit: '85 g' }, { name: 'B', unit: '90 g' }, cfg(), 0.958)
    ).toBe('match')
  })

  // Issue #108: one-sided size evidence is NOT a wildcard. The high score
  // cannot attach a sized item to a sizeless/stale entry; the item founds a
  // new entry instead. Both sides sizeless stays compatible (nothing to
  // contradict), and a name-borne size counts as evidence.
  it('high similarity with one-sided size evidence is no_match', () => {
    expect(
      gate4Embedding({ name: 'A', unit: null }, { name: 'B', unit: '30 ml' }, cfg(), 0.958)
    ).toBe('no_match')
    expect(
      gate4Embedding({ name: 'A', unit: '210 ml' }, { name: 'B', unit: null }, cfg(), 0.958)
    ).toBe('no_match')
    expect(
      gate4Embedding(
        { name: 'Fitmee Beras Porang', unit: '280gram' },
        { name: 'Fitmee Beras Porang', unit: null },
        cfg(),
        1.0
      )
    ).toBe('no_match')
  })

  it('high similarity with a name-borne size still matches (Alfamart)', () => {
    expect(
      gate4Embedding(
        { name: 'FILMA Minyak Goreng Pouch 2 L', unit: null },
        { name: 'FILMA Minyak Goreng Pouch', unit: '2L' },
        cfg(),
        0.958
      )
    ).toBe('match')
  })

  it('high similarity between two sizeless listings matches', () => {
    expect(
      gate4Embedding(
        { name: 'Bawang Merah', unit: null },
        { name: 'Bawang Merah', unit: null },
        cfg(),
        0.958
      )
    ).toBe('match')
  })

  // Issue #119: a both-sided size the canonical parser drops is a
  // contradiction even though the embedding score is in the auto band.
  it('high similarity with both-sided unreadable sizes is no_match', () => {
    const cases = [
      ['Alfamart Tisu Wajah 400 s', 'Alfamart Tisu Wajah 220 s'],
      [
        'Hansaplast Junior Fun Plester Luka Anak Elastis Motif Karakter 100 s',
        'Hansaplast Junior Fun Plester Luka Anak Elastis Motif Karakter 10 s',
      ],
      ['Telur Ayam Negeri 30 butir', 'Telur Ayam Negeri 10 butir'],
      ['Sabun Mandi 1 dus', 'Sabun Mandi 2 dus'],
      ['Kopi Kapal Api 10 sachet', 'Kopi Kapal Api 6 sachet'],
    ] as const
    for (const [a, b] of cases) {
      expect(gate4Embedding({ name: a, unit: null }, { name: b, unit: null }, cfg(), 0.99)).toBe(
        'no_match'
      )
    }
  })

  it('high similarity with a flattened pack volume is no_match', () => {
    expect(
      gate4Embedding(
        { name: 'Crystalin Air Mineral Botol Pack 24 x 330 ml', unit: null },
        { name: 'Crystalin Air Mineral Botol Pack 24 x 600 ml', unit: null },
        cfg(),
        0.99
      )
    ).toBe('no_match')
  })

  // One-sided raw evidence is #117's safe-duplicate direction, not a refusal:
  // only the canonical one-sided rule refuses.
  it('high similarity with one-sided raw evidence still matches', () => {
    expect(
      gate4Embedding(
        { name: 'Alfamart Tisu Wajah 400 s', unit: null },
        { name: 'Alfamart Tisu Wajah', unit: null },
        cfg(),
        0.958
      )
    ).toBe('match')
  })

  it('no_match below the ambiguous floor', () => {
    const low = { name: 'Indomie Goreng', unit: '85 g' }
    const other = { name: 'Ultra Milk', unit: '1 L' }
    expect(gate4Embedding(low, other, cfg(), 0.3)).toBe('no_match')
  })

  it('ambiguous between floor and auto-match', () => {
    expect(gate4Embedding(a, b, cfg(), 0.7)).toBe('ambiguous')
  })

  // Issue #135 (audit S1): the flattened evidence made the multipack pair
  // compatible, so gate 4 matched it at any score >= 0.8.
  it('high similarity between a multipack and a plain total is no_match', () => {
    expect(
      gate4Embedding({ name: 'A', unit: '6 x 200 ml' }, { name: 'B', unit: '1200 ml' }, cfg(), 0.95)
    ).toBe('no_match')
  })

  // Issue #135 RC2 scope (ahaqqu/RumaQ#691 Phase B): the ambiguous band feeds
  // the AI verifier, and the verifier's YES attaches the pair. A pair the size
  // evidence already refuses (320 ml kaleng vs 500 ml bottle, two Giv
  // variants) must be split HERE — the verifier never sees it, so no verifier
  // verdict can create the wrong pair.
  it('ambiguous-band pair with contradicting sizes is no_match (RC2)', () => {
    expect(
      gate4Embedding(
        { name: 'Aqua Kaleng 320 ml', unit: '320 ml' },
        { name: 'Aqua Botol 500 ml', unit: '500 ml' },
        cfg(),
        0.7
      )
    ).toBe('no_match')
    expect(
      gate4Embedding({ name: 'A', unit: '6 x 200 ml' }, { name: 'B', unit: '1200 ml' }, cfg(), 0.7)
    ).toBe('no_match')
  })

  it('ambiguous-band pair with compatible sizes stays ambiguous', () => {
    expect(
      gate4Embedding({ name: 'A', unit: '320 ml' }, { name: 'B', unit: '330 ml' }, cfg(), 0.7)
    ).toBe('ambiguous')
  })

  // Issue #108 in the RC2 band (#135): the removed "verifier may still attach"
  // exception. One-sided size evidence refuses in the verifier band too, in
  // BOTH directions — a TRUE match against a sizeless/stale entry costs a
  // solo/new entry (a guard rejection emits no review record and never
  // reaches the verifier), never a wrong attachment.
  it('ambiguous band with one-sided size evidence is no_match', () => {
    expect(
      gate4Embedding({ name: 'A', unit: null }, { name: 'B', unit: '30 ml' }, cfg(), 0.7)
    ).toBe('no_match')
    expect(
      gate4Embedding({ name: 'A', unit: '210 ml' }, { name: 'B', unit: null }, cfg(), 0.7)
    ).toBe('no_match')
  })

  it('ambiguous band between two sizeless listings stays ambiguous', () => {
    expect(gate4Embedding({ name: 'A', unit: null }, { name: 'B', unit: null }, cfg(), 0.7)).toBe(
      'ambiguous'
    )
  })

  it('sub-floor scores abstain regardless of size evidence', () => {
    // Below the floor the outcome is the plain no_match abstention — never an
    // attach, never a verifier hand-off — whatever the size evidence says.
    expect(
      gate4Embedding({ name: 'A', unit: '6 x 200 ml' }, { name: 'B', unit: '1200 ml' }, cfg(), 0.3)
    ).toBe('no_match')
    expect(
      gate4Embedding({ name: 'A', unit: null }, { name: 'B', unit: '30 ml' }, cfg(), 0.3)
    ).toBe('no_match')
  })
})

// ---------------------------------------------------------------------------
// Gate 5 — Price plausibility
// ---------------------------------------------------------------------------

describe('gate5PricePlausibility', () => {
  it('passes similar prices', () => {
    expect(gate5PricePlausibility(cfg(), 10000, 12000)).toBe('pass')
  })

  it('reviews a 5x ratio', () => {
    expect(gate5PricePlausibility(cfg(), 10000, 50000)).toBe('review')
  })

  it('passes zero prices', () => {
    expect(gate5PricePlausibility(cfg(), 0, 50000)).toBe('pass')
  })

  it('passes everything when disabled', () => {
    const c = gatesOff('gate5PricePlausibility')
    expect(gate5PricePlausibility(c, 10000, 50000)).toBe('pass')
  })
})

// ---------------------------------------------------------------------------
// Identity gates (QA-06/QA-10, 2026-11-18 OCR QA, #160) — rule-level edges.
// The 32 reported wrong links and the conservatism floor live in
// test/match/ocrqa-fixtures.test.ts; these pin each rule's boundary behavior.
// ---------------------------------------------------------------------------

const QA_VOCAB = buildBrandVocabulary(['Indomaret', 'Alfamart', 'Mamy Poko', '365'])

describe('identityGateVerdict', () => {
  it('gates a KNOWN cross-store brand both from the field and from the name', () => {
    expect(
      identityGateVerdict(
        { name: 'INDOMARET Air Mineral 600ml btl', brand: 'INDOMARET', unit: '600ml btl' },
        { name: 'Alfamart Air Mineral Botol 600 ml', brand: null, unit: null },
        cfg(),
        QA_VOCAB
      )
    ).toMatchObject({ rule: 'brand' })
  })

  it('never gates on an UNKNOWN brand (no vocab membership, no signal)', () => {
    // Neither side's brand is in the vocabulary, so the brand rule stays out
    // — the identical rest of the name passes (a wholly different pair is
    // the two-sided variant rule's business, not the brand rule's).
    expect(
      identityGateVerdict(
        { name: 'Zebra Susu UHT 1L', brand: null, unit: '1L' },
        { name: 'ZEBRA SUSU UHT 1 L', brand: null, unit: null },
        cfg(),
        QA_VOCAB
      )
    ).toBeNull()
    // Two unknown leading tokens that DIFFER are the variant rule's catch,
    // not the brand rule's.
    expect(
      identityGateVerdict(
        { name: 'Zebra Susu UHT 1L', brand: null, unit: '1L' },
        { name: 'Yakata Susu UHT 1L', brand: null, unit: null },
        cfg(),
        QA_VOCAB
      )
    ).toMatchObject({ rule: 'variant' })
  })

  it('passes same origin codes, gates differing ones', () => {
    expect(
      identityGateVerdict(
        { name: 'Anggur Red Globe RRT', brand: null, unit: null },
        { name: 'ANGGUR RED GLOBE RRT', brand: null, unit: null },
        cfg(),
        QA_VOCAB
      )
    ).toBeNull()
    expect(
      identityGateVerdict(
        { name: 'Anggur Red Globe RRT', brand: null, unit: null },
        { name: 'ANGGUR RED GLOBE RRC', brand: null, unit: null },
        cfg(),
        QA_VOCAB
      )
    ).toMatchObject({ rule: 'origin' })
  })

  it('gates carton asymmetry only, not a symmetric kotak product name', () => {
    expect(
      identityGateVerdict(
        { name: 'Ultra Teh Kotak 300ml', brand: null, unit: '300ml' },
        { name: 'Ultra Teh Kotak 300ml', brand: null, unit: '300ml' },
        cfg(),
        QA_VOCAB
      )
    ).toBeNull()
    expect(
      identityGateVerdict(
        { name: 'Crystalin 600ml btl', brand: null, unit: '600ml' },
        { name: 'CRYSTALIN 600ML KARTON ISI 24 BTL', brand: null, unit: '600 ML' },
        cfg(),
        QA_VOCAB
      )
    ).toMatchObject({ rule: 'pack' })
  })

  it('gates liquid vs powder (form)', () => {
    expect(
      identityGateVerdict(
        { name: 'Rinso Detergent Liquid 700g', brand: 'Rinso', unit: '700 g' },
        { name: 'Rinso Detergent Powder 700g', brand: 'Rinso', unit: '700 g' },
        cfg(),
        QA_VOCAB
      )
    ).toMatchObject({ rule: 'form' })
  })

  it('gates a sized multi-product list vs a single canonical (bundle)', () => {
    expect(
      identityGateVerdict(
        {
          name: '365 Egg Roll 350GR, Animal Nugget 400GR, Karaage 450GR',
          brand: '365',
          unit: null,
        },
        { name: '365 CHICKEN EGG ROLL 350GR', brand: '365', unit: '350 g' },
        cfg(),
        QA_VOCAB
      )
    ).toMatchObject({ rule: 'bundle' })
  })

  it('does not gate a single item vs a comma-list canonical (the reverse direction)', () => {
    expect(
      identityGateVerdict(
        { name: '365 CHICKEN EGG ROLL 350GR', brand: '365', unit: '350 g' },
        { name: '365 CHICKEN EGG ROLL 350GR, ANIMAL NUGGET 400GR', brand: '365', unit: null },
        cfg(),
        QA_VOCAB
      )
    ).toBeNull()
  })

  it('gates a variant family name onto a specific variant (multi-variant→single)', () => {
    expect(
      identityGateVerdict(
        { name: 'ULTRA Teh Kotak 300ml semua varian', brand: 'Ultra', unit: '300ml' },
        { name: 'Ultra Teh Kotak, Lemon 300ml', brand: 'Ultra', unit: '300ml' },
        cfg(),
        QA_VOCAB
      )
    ).toMatchObject({ rule: 'family' })
  })

  it('gates a two-sided variant disagreement, not a one-sided one', () => {
    expect(
      identityGateVerdict(
        { name: '365 Bawang Bombay 500g', brand: '365', unit: '500 g' },
        { name: '365 Bawang Putih 500g', brand: '365', unit: '500 g' },
        cfg(),
        QA_VOCAB
      )
    ).toMatchObject({ rule: 'variant' })
    expect(
      identityGateVerdict(
        { name: '365 Bawang Bombay Merah 500g', brand: '365', unit: '500 g' },
        { name: '365 Bawang Bombay 500g', brand: '365', unit: '500 g' },
        cfg(),
        QA_VOCAB
      )
    ).toBeNull()
  })

  it('gates a one-sided canonical variant word only from the bounded lexicon', () => {
    expect(
      identityGateVerdict(
        { name: "SOSRO Teh celup 30's", brand: 'SOSRO', unit: null },
        { name: 'SOSRO Teh Celup Hitam 50 Kantung', brand: null, unit: null },
        cfg(),
        QA_VOCAB
      )
    ).toMatchObject({ rule: 'lexicon' })
    // 'jugnu' is not a variant word — a one-sided unknown token never gates.
    expect(
      identityGateVerdict(
        { name: 'SOSRO Teh celup', brand: 'SOSRO', unit: null },
        { name: 'SOSRO Teh Celup Jugnu 50 Kantung', brand: null, unit: null },
        cfg(),
        QA_VOCAB
      )
    ).toBeNull()
  })

  it('gates an item-side qualifier only (Bimoli Special vs non-Special)', () => {
    expect(
      identityGateVerdict(
        { name: 'Bimoli Special Minyak Goreng Pouch', brand: null, unit: '2liter' },
        { name: 'Bimoli Minyak Goreng Pouch', brand: null, unit: '2liter' },
        cfg(),
        QA_VOCAB
      )
    ).toMatchObject({ rule: 'qualifier' })
    // The reverse direction is deliberately open: the entry name is the
    // fuller founding name ("Indomie Goreng" → "Indomie Goreng Spesial").
    expect(
      identityGateVerdict(
        { name: 'Bimoli Minyak Goreng Pouch', brand: null, unit: '2liter' },
        { name: 'Bimoli Special Minyak Goreng Pouch', brand: null, unit: '2liter' },
        cfg(),
        QA_VOCAB
      )
    ).toBeNull()
  })

  it('gates the size near-miss band, not sub-3% noise', () => {
    // 3.3% apart: inside the 15% tolerance, above the near-miss floor.
    expect(
      identityGateVerdict(
        { name: 'Kapal Api Kopi Bubuk', brand: 'Kapal Api', unit: '160 g' },
        { name: 'KAPAL API KOPI BUBUK', brand: 'Kapal Api', unit: '155 g' },
        cfg(),
        QA_VOCAB
      )
    ).toMatchObject({ rule: 'size' })
    // 1.6% apart: OCR rounding noise, stays accepted.
    expect(
      identityGateVerdict(
        { name: 'Kapal Api Kopi Bubuk', brand: 'Kapal Api', unit: '160 g' },
        { name: 'KAPAL API KOPI BUBUK', brand: 'Kapal Api', unit: '158 g' },
        cfg(),
        QA_VOCAB
      )
    ).toBeNull()
  })

  it('orders the rules: brand wins over variant when both would fire', () => {
    expect(
      identityGateVerdict(
        { name: 'INDOMARET Jeruk Navel', brand: 'INDOMARET', unit: null },
        { name: 'Alfamart Jeruk Lemon', brand: null, unit: null },
        cfg(),
        QA_VOCAB
      )
    ).toMatchObject({ rule: 'brand' })
  })
})
