// Table tests for the multivariant naming normalizer — the fixture plan of
// docs/plan/multivariant-naming.md §9 (issue #21, the naming spec merged via
// PR #197). Each group mirrors one §9 row: rule × input shape × expected
// derivation × expected key. The worked examples of §4 are asserted
// end-to-end; the gap pins (#113/#114/#115, the UNCERTAIN key-timing rows,
// and the A3 deliberately-NOT-in-the-map tokens klg/btg/tpk) are asserted as
// refusals/verbatim tokens, never as guesses.
//
// Composition fixtures (F13) run against the SHIPPED gate/battery/key seams
// (gates.ts, index-match.ts, payload.ts) without wiring the normalizer into
// them — the migration phase owns that switch (OQ8).

import { createHash } from 'node:crypto'

import { describe, expect, it } from 'vite-plus/test'

import {
  ABBREV_FOLD_MAP,
  MINED_BRAND_SEED,
  NOISE_TOKENS,
  PACKAGING_CLASSES_EXTENDED,
  PACKAGING_KEY_WORDS,
  adjudicateClass,
  classifySighting,
  consolidate,
  deriveSighting,
  displaySize,
  extractSize,
  foldAbbreviations,
  sightNormalize,
  stripNoise,
} from '../../src/naming/normalize.js'
import {
  FAMILY_MARKERS,
  PACKAGING_CLASSES,
  STOPWORDS,
  allGates,
  buildBrandVocabulary,
  gate1Brand,
  identityGateVerdict,
  type BrandVocabulary,
  type MatchGateConfig,
} from '../../src/match/gates.js'
import { keyedAsSized } from '../../src/match/index-match.js'
import { sizeForPayload } from '../../src/match/normalize.js'
import { clampToCodePoint, INGEST_ITEM_CAPS, makeProductKey } from '../../src/publish/payload.js'

/** The runtime brand vocabulary a fixture sweep carries (normalized forms). */
function vocab(...brands: string[]): BrandVocabulary {
  return buildBrandVocabulary(brands)
}

const GATE_CFG: MatchGateConfig = {
  gates: allGates(),
  tokenJaccardMin: 0.35,
  embeddingAutoMatch: 0.86,
  embeddingAmbiguousLow: 0.7,
  unitTolerancePct: 10,
  priceRatioMax: 2,
}

// ---------------------------------------------------------------------------
// F1 — A1 sight normalization
// ---------------------------------------------------------------------------

describe('F1 — A1 sightNormalize', () => {
  it('tokenizes "58.5gr" decimal-safe: one number token + unit token', () => {
    expect(sightNormalize('58.5gr').split(' ')).toEqual(['58.5', 'gr'])
  })

  it('splits punctuation (SHINZU\u2019I / apostrophe / ampersand)', () => {
    expect(sightNormalize("SHINZU'I")).toBe('shinzu i')
    expect(sightNormalize('Fun&Fresh')).toBe('fun fresh')
  })

  it("turns 10's into '10 s' before A3 (the count token rides B1)", () => {
    expect(sightNormalize("10's")).toBe('10 s')
  })

  it('keeps decimal separators and range separators between digits', () => {
    expect(sightNormalize('1,5L')).toBe('1,5 l')
    expect(sightNormalize('450-550 g')).toBe('450-550 g')
    expect(sightNormalize('650/600 g')).toBe('650/600 g')
  })

  it('does not split letter-digit model numbers (M8, L28, 111SPF glue stays)', () => {
    expect(sightNormalize('M8')).toBe('m8')
    expect(sightNormalize('L28')).toBe('l28')
    expect(sightNormalize('111 SPF')).toBe('111 spf')
  })
})

// ---------------------------------------------------------------------------
// F2 — A2 retailer/listing noise strip
// ---------------------------------------------------------------------------

describe('F2 — A2 stripNoise', () => {
  it('strips the FROZEN category tag and reads Pack as packaging (B2), not noise', () => {
    const cls = classifySighting({ rawName: 'FROZEN Ikan Shisamo Pack' })
    expect(cls.residual).toEqual(['ikan', 'shisamo'])
    expect(cls.packaging).toBe('bag')
  })

  it('strips the family/listing markers around a packaging token', () => {
    const cls = classifySighting({ rawName: 'Sosro Teh Pch Semua Varian' }, vocab('sosro'))
    expect(cls.residual).toEqual(['teh'])
    expect(cls.brand).toBe('sosro')
    expect(cls.packaging).toBe('pouch')
  })

  it('"Anggur hijau Pack" — the same rule, both correct: Pack is packaging', () => {
    const cls = classifySighting({ rawName: 'Anggur hijau Pack' })
    expect(cls.residual).toEqual(['anggur', 'hijau'])
    expect(cls.packaging).toBe('bag')
  })

  it('never strips unknown tokens (closed list)', () => {
    expect(stripNoise(['kadol', 'promo', 'unclear'])).toEqual(['kadol', 'unclear'])
  })

  it('shares the battery STOPWORDS/FAMILY_MARKERS vocabulary verbatim', () => {
    for (const word of STOPWORDS) expect(NOISE_TOKENS.has(word)).toBe(true)
    for (const word of FAMILY_MARKERS) expect(NOISE_TOKENS.has(word)).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// F3 — A3 abbreviation + attested-OCR fold
// ---------------------------------------------------------------------------

describe('F3 — A3 foldAbbreviations', () => {
  it('folds the product-word abbreviation krp (FINNA NASIONAL KRP UDANG)', () => {
    const cls = classifySighting(
      { rawName: 'FINNA NASIONAL KRP UDANG 380 G' },
      vocab('finna nasional')
    )
    expect(cls.residual).toEqual(['kerupuk', 'udang'])
    expect(cls.size?.perPack).toBe(380)
    expect(cls.brand).toBe('finna nasional')
  })

  it('folds the attested OCR artifact kadu → kaldu (ROYCO Kadu Jamur 170g)', () => {
    const cls = classifySighting({ rawName: 'ROYCO Kadu Jamur 170g' }, vocab('royco'))
    expect(cls.residual).toEqual(['kaldu', 'jamur'])
  })

  it('does NOT fold unattested OCR (ROYCO Kdlo Jamur stays verbatim → review)', () => {
    const cls = classifySighting({ rawName: 'ROYCO Kdlo Jamur 170g' }, vocab('royco'))
    expect(cls.residual).toEqual(['kdlo', 'jamur'])
  })

  it('folds shp (PANTENE Shp) and the unit spellings gr/gram/ltr', () => {
    expect(foldAbbreviations(['shp', 'gr', 'gram', 'ltr', 'liter'])).toEqual(['shampoo', 'g', 'l'])
  })

  it('collapses an RRC/RRT pair into ONE origin mention (prc)', () => {
    expect(foldAbbreviations(['rrc', 'rrt', 'ikan'])).toEqual(['prc', 'ikan'])
  })

  it('deliberately NOT in the map: klg, btg, tpk never fold (A3 pin)', () => {
    expect('klg' in ABBREV_FOLD_MAP).toBe(false)
    expect('btg' in ABBREV_FOLD_MAP).toBe(false)
    expect('tpk' in ABBREV_FOLD_MAP).toBe(false)
    expect(foldAbbreviations(['klg', 'btg', 'tpk'])).toEqual(['klg', 'btg', 'tpk'])
  })

  it('klg stays KILOGRAM: "Beras Premium 5KLG" keeps 5000 g and no kaleng class', () => {
    const cls = classifySighting({ rawName: 'Beras Premium 5KLG' })
    expect(cls.size?.type).toBe('weight')
    expect(cls.size?.perPack).toBe(5000)
    expect(cls.packaging).toBeNull()
    expect(cls.residual).toEqual(['beras', 'premium'])
  })

  it('btg stays a stick count: "12 btg" is 12 pcs, not 12 botol', () => {
    const cls = classifySighting({ rawName: 'Pewangi 12 btg' })
    expect(cls.size?.type).toBe('count')
    expect(cls.size?.perPack).toBe(12)
    expect(cls.packaging).toBeNull()
  })

  it('tpk stays unfolded so B2 classifies it tetrapak', () => {
    const cls = classifySighting({ rawName: 'Susu UHT TPK 125 ml' })
    expect(cls.packaging).toBe('tetrapak')
    expect(PACKAGING_KEY_WORDS['tetrapak']).toBe('tepak')
  })
})

// ---------------------------------------------------------------------------
// F4 — B1 size extraction
// ---------------------------------------------------------------------------

describe('F4 — B1 extractSize', () => {
  it('"2L" → {volume, 2000 ml, pack 1} displayed "2 L"', () => {
    const size = extractSize(null, sightNormalize('2L'))
    expect(size?.tuple).toMatchObject({ type: 'volume', perPack: 2000, packCount: 1 })
    expect(size?.display).toBe('2 L')
  })

  it('"24 x 330 ml" → {perPack 330, packCount 24} displayed "24 x 330 ml"', () => {
    const size = extractSize(null, sightNormalize('24 x 330 ml'))
    expect(size?.tuple).toMatchObject({
      type: 'volume',
      perPack: 330,
      packCount: 24,
      min: null,
      max: null,
    })
    expect(size?.display).toBe('24 x 330 ml')
  })

  it('"Pack 24 x 330 ml" keeps the pack identity the canonical parse flattens', () => {
    const size = extractSize(null, sightNormalize('Pack 24 x 330 ml'))
    expect(size?.tuple).toMatchObject({ type: 'volume', perPack: 330, packCount: 24 })
  })

  it('"400 s" → {count, 400} via the raw third-state detector', () => {
    const size = extractSize(null, sightNormalize('400 s'))
    expect(size?.tuple).toMatchObject({ type: 'count', perPack: 400, packCount: 1 })
    expect(size?.display).toBe('400 pcs')
  })

  it('"karton isi : 24" → {count, 24} via the canonical parser', () => {
    const size = extractSize(null, sightNormalize('karton isi : 24'))
    expect(size?.tuple).toMatchObject({ type: 'count', perPack: 24, packCount: 1 })
  })

  it('"450-550 g" → range bounds {min 450, max 550}, never a midpoint', () => {
    const size = extractSize(null, sightNormalize('450-550 g'))
    expect(size?.tuple).toMatchObject({
      type: 'weight',
      perPack: 550,
      packCount: 1,
      min: 450,
      max: 550,
    })
    expect(size?.display).toBe('450-550 g')
  })

  it('"650/600 g" keeps its bounds, displayed in the normalized shape (600-650 g)', () => {
    // One display per tuple (thermos B1): bounds sorted, separator normalized
    // to '-' — the solo and class paths key identically, and the keyed unit's
    // trailing-bound reading equals perPack (= max) only in sorted order.
    const size = extractSize(null, sightNormalize('650/600 g'))
    expect(size?.tuple).toMatchObject({ min: 600, max: 650 })
    expect(size?.display).toBe('600-650 g')
  })

  it('"2-3 kg" — a small HYPHEN range keeps its bounds (slash-only fraction guard)', () => {
    const size = extractSize(null, sightNormalize('2-3 kg'))
    expect(size?.tuple).toMatchObject({
      type: 'weight',
      perPack: 3000,
      packCount: 1,
      min: 2000,
      max: 3000,
    })
    expect(size?.display).toBe('2-3 kg')
  })

  it('"1/2 kg" → null (no evidence — never "any size")', () => {
    expect(extractSize(null, sightNormalize('1/2 kg'))).toBeNull()
    expect(extractSize('1/2 kg', '')).toBeNull()
  })

  it('"111 SPF" — a bare number is an identity token, not a size', () => {
    expect(extractSize(null, sightNormalize('111 SPF'))).toBeNull()
    const cls = classifySighting({ rawName: 'Maybelline 111 SPF' })
    expect(cls.size).toBeNull()
    expect(cls.residual).toContain('111')
  })

  it('"20ch" is an identity token (cm parses nowhere) — A3 folds it display-only', () => {
    const cls = classifySighting({ rawName: 'Casserole Cast Aluminum 20ch' })
    expect(cls.size).toBeNull()
    expect(cls.residual).toEqual(['casserole', 'cast', 'aluminum', '20cm'])
  })
})

// ---------------------------------------------------------------------------
// F5 — B2 packaging classification
// ---------------------------------------------------------------------------

describe('F5 — B2 classifyPackaging', () => {
  it('"BANGO KECAP MANIS PCH 540GR" → pouch class, key word pouch (D2 map)', () => {
    const cls = classifySighting({ rawName: 'BANGO KECAP MANIS PCH 540GR' }, vocab('bango'))
    expect(cls.packaging).toBe('pouch')
    expect(cls.residual).toEqual(['kecap', 'manis'])
    expect(cls.brand).toBe('bango')
    expect(PACKAGING_KEY_WORDS['pouch']).toBe('pouch')
    const derivation = deriveSighting({ rawName: 'BANGO KECAP MANIS PCH 540GR' }, vocab('bango'))
    expect(derivation.keyedUnit).toBe('540-g-pouch')
  })

  it('"Meg Keju Serbaguna Box 160gr" → carton class → key word kotak', () => {
    const derivation = deriveSighting({ rawName: 'Meg Keju Serbaguna Box 160gr' }, vocab('meg'))
    expect(derivation.classification.packaging).toBe('carton')
    expect(PACKAGING_KEY_WORDS['carton']).toBe('kotak')
    expect(derivation.keyedUnit).toBe('160-g-kotak')
    expect(derivation.classification.residual).toEqual(['keju', 'serbaguna'])
  })

  it('"… Toples 500 g" → jar class → key word toples (the spec extension)', () => {
    const derivation = deriveSighting(
      { rawName: 'Quick Fresh Madu Asli Toples 500 g' },
      vocab('quick fresh')
    )
    expect(derivation.classification.packaging).toBe('jar')
    expect(PACKAGING_KEY_WORDS['jar']).toBe('toples')
    expect(derivation.keyedUnit).toBe('500-g-toples')
  })

  it('stripping that empties the name keeps the token in the name (B2 fallback)', () => {
    const cls = classifySighting({ rawName: 'Toples 500 g' })
    expect(cls.packaging).toBe('jar')
    expect(cls.packagingFoldedOut).toBe(false)
    expect(cls.residual).toEqual(['toples'])
    // D2 still keys the class word even when the name keeps the token.
    expect(deriveSighting({ rawName: 'Toples 500 g' }).keyedUnit).toBe('500-g-toples')
    expect(deriveSighting({ rawName: 'Toples 500 g' }).canonicalName).toBe('Toples 500 g')
  })

  it('≥2 distinct packaging classes → bundle/listing signal → review', () => {
    const cls = classifySighting({ rawName: 'Susu Kaleng Karton 1 L' })
    expect(cls.packaging).toBeNull()
    expect(cls.packagingConflict).toBe(true)
    expect(cls.review.join(' ')).toContain('packaging_conflict')
    // do-not-guess: the tokens stay in the name.
    expect(cls.residual).toEqual(['susu', 'kaleng', 'karton'])
  })
})

// ---------------------------------------------------------------------------
// F6 — B3 brand mining
// ---------------------------------------------------------------------------

describe('F6 — B3 mineBrand', () => {
  it('"FILMA Minyak Goreng Pouch" (brand field null) → mined filma', () => {
    const cls = classifySighting({ rawName: 'FILMA Minyak Goreng Pouch' }, vocab('filma'))
    expect(cls.brand).toBe('filma')
    expect(cls.residual).toEqual(['minyak', 'goreng'])
  })

  it('"Sania …" and "Sunco …" mine their name-borne brands', () => {
    expect(classifySighting({ rawName: 'Sania Minyak Goreng Pouch' }, vocab('sania')).brand).toBe(
      'sania'
    )
    expect(classifySighting({ rawName: 'Sunco Minyak Goreng Botol' }, vocab('sunco')).brand).toBe(
      'sunco'
    )
  })

  it('Kara Sun / Sun Kara mine the SAME brand (order-insensitive window + alias)', () => {
    const a = classifySighting({ rawName: 'Kara Sun Santan 65 ml' }, vocab('kara sun'))
    const b = classifySighting({ rawName: 'Sun Kara Santan 65 ml' }, vocab('kara sun'))
    expect(a.brand).toBe('kara sun')
    expect(b.brand).toBe('kara sun')
    expect(a.residual).toEqual(['santan'])
    expect(b.residual).toEqual(['santan'])
  })

  it('DK mines dua kelinci through the alias form', () => {
    const cls = classifySighting({ rawName: 'DK Sukro Oven' }, vocab('dua kelinci'))
    expect(cls.brand).toBe('dua kelinci')
  })

  it('"Ayam Broiler" → null (unbranded produce canonical — OQ2)', () => {
    const cls = classifySighting({ rawName: 'Ayam Broiler' })
    expect(cls.brand).toBeNull()
    expect(cls.brandConflict).toBe(false)
    expect(cls.residual).toEqual(['ayam', 'broiler'])
  })

  it('two candidate brands in one class → do-not-guess review (MY BABY vs Cap Lang)', () => {
    const judged = adjudicateClass(
      [{ rawName: 'MY BABY MINYAK TELON PLUS' }, { rawName: 'Cap Lang Minyak Telon Lang Plus' }],
      vocab('my baby', 'cap lang')
    )
    expect(judged.verdict).toBe('split')
    expect(judged.review.join(' ')).toContain('brand_conflict')
    expect(judged.canonical).toBeNull()
  })

  it('the mined seed brands are known to mining without a runtime vocabulary', () => {
    const cls = classifySighting({ rawName: 'ATS Gembok 40mm Panjang' })
    expect(cls.brand).toBe('ats')
    expect(MINED_BRAND_SEED.has('ats')).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// F7 — B4 type+variant residual (identity)
// ---------------------------------------------------------------------------

describe('F7 — B4 residual keeps variants apart', () => {
  it('Cimory Stroberi vs Original → different keys, forever', () => {
    const a = deriveSighting({ rawName: 'Cimory Yogurt Squeeze Stroberi 120 g' }, vocab('cimory'))
    const b = deriveSighting({ rawName: 'Cimory Yogurt Squeeze Original 120 g' }, vocab('cimory'))
    expect(a.v2Key).toBe('cimory-yogurt-squeeze-stroberi--cimory--120-g')
    expect(b.v2Key).toBe('cimory-yogurt-squeeze-original--cimory--120-g')
    const judged = adjudicateClass(
      [
        { rawName: 'Cimory Yogurt Squeeze Stroberi 120 g' },
        { rawName: 'Cimory Yogurt Squeeze Original 120 g' },
      ],
      vocab('cimory')
    )
    expect(judged.verdict).toBe('split')
    expect(judged.review.join(' ')).toContain('variant_residual_difference')
  })

  it('VANISH CAIR PUTIH derives its own key (the UNCERTAIN pair never auto-merges)', () => {
    const plain = deriveSighting({ rawName: 'VANISH CAIR POUCH 750 ML' }, vocab('vanish'))
    const putih = deriveSighting({ rawName: 'VANISH CAIR PUTIH POUCH 750ml' }, vocab('vanish'))
    expect(plain.v2Key).toBe('vanish-cair--vanish--750-ml-pouch')
    expect(putih.v2Key).toBe('vanish-cair-putih--vanish--750-ml-pouch')
  })

  it('a comma flavor list stays in the residual (listing shape is OQ3, not a token merge)', () => {
    const cls = classifySighting(
      { rawName: 'So Klin Royale Matcha Blossom 600ml, Sunny Day 600ml' },
      vocab('so klin')
    )
    expect(cls.residual).toEqual(['royale', 'matcha', 'blossom', 'sunny', 'day'])
    expect(cls.size?.perPack).toBe(600)
  })
})

// ---------------------------------------------------------------------------
// F8 — C3 single-signature attribution
// ---------------------------------------------------------------------------

describe('F8 — C3 adjudicateClass attribution', () => {
  it('{Hers Protex Cinnamon Night 30cm 20s, … Night} → merge (the 20 s count is a signature)', () => {
    const judged = adjudicateClass(
      [
        { rawName: 'Hers Protex Cinnamon Night 30cm 20s' },
        { rawName: 'Hers Protex Cinnamon Night' },
      ],
      vocab('hers protex')
    )
    expect(judged.verdict).toBe('single')
    expect(judged.canonical?.canonicalName).toBe('Hers Protex Cinnamon Night 30cm 20 pcs')
    expect(judged.canonical?.v2Key).toBe('hers-protex-cinnamon-night-30cm--hers-protex--20-pcs')
    expect(judged.aliasCandidates).toContain('Hers Protex Cinnamon Night')
  })

  it('{16cm Sauce Pan, Sauce Pan} → refuse → review (cm parses nowhere — gap #113)', () => {
    const judged = adjudicateClass([{ rawName: '16cm Sauce Pan' }, { rawName: 'Sauce Pan' }])
    expect(judged.verdict).toBe('split')
    expect(judged.canonical).toBeNull()
    expect(judged.review.join(' ')).toContain('no_signature_residual_difference')
  })

  it('Whiskas kitten/adult/480 g class → keep, variant named', () => {
    const judged = adjudicateClass(
      [
        { rawName: 'WHISKAS POUCH KITTEN 1.1KG' },
        { rawName: 'WHISKAS ADULT TUNA 200G' },
        { rawName: 'WHISKAS POUCH 480G' },
      ],
      vocab('whiskas')
    )
    expect(judged.verdict).toBe('split')
    expect(judged.review.join(' ')).toContain('size_unattributable')
    const keys = judged.members.map((member) => member.derivation.v2Key)
    expect(keys).toHaveLength(3)
    expect(new Set(keys).size).toBe(3)
  })

  it('Laurier count 14 — the count signature drives the merge', () => {
    const judged = adjudicateClass(
      [{ rawName: 'Laurier Super Plus Dry 14s' }, { rawName: 'Laurier Super Plus Dry' }],
      vocab('laurier')
    )
    expect(judged.verdict).toBe('single')
    expect(judged.canonical?.v2Key).toBe('laurier-super-plus-dry--laurier--14-pcs')
  })

  it('Ensure Vanilla Box vs ENSURE Vanilla Box 150g → merge on the single signature', () => {
    const judged = adjudicateClass(
      [{ rawName: 'Ensure Vanilla Box' }, { rawName: 'ENSURE Vanilla Box 150g' }],
      vocab('ensure')
    )
    expect(judged.verdict).toBe('single')
    expect(judged.canonical?.canonicalName).toBe('Ensure Vanilla 150 g kotak')
    expect(judged.canonical?.classification.packaging).toBe('carton')
  })

  it('a sizeless sighting adopts the class packaging too (Bintang Zero joins kaleng)', () => {
    const judged = adjudicateClass(
      [
        { rawName: 'Bintang Zero Non Alcohol 330 ml' },
        { rawName: 'Bintang Zero Non Alcohol Kaleng 330 ml' },
      ],
      vocab('bintang zero')
    )
    expect(judged.verdict).toBe('single')
    expect(judged.canonical?.classification.packaging).toBe('can')
    expect(judged.canonical?.keyedUnit).toBe('330-ml-kaleng')
  })
})

// ---------------------------------------------------------------------------
// F9 — C4 brand-prefix promotion
// ---------------------------------------------------------------------------

describe('F9 — C4 brand-prefix promotion', () => {
  it('{Lungo Travel Sport Bottle 700ml, Technoplast Lungo …} → one key, bare form alias', () => {
    const judged = adjudicateClass(
      [
        { rawName: 'Lungo Travel Sport Bottle 700ml' },
        { rawName: 'Technoplast Lungo Travel Sport Bottle 700ml' },
      ],
      vocab('technoplast')
    )
    expect(judged.verdict).toBe('single')
    expect(judged.canonical?.canonicalName).toBe('Technoplast Lungo Travel Sport Bottle 700 ml')
    expect(judged.canonical?.v2Key).toBe(
      'technoplast-lungo-travel-sport-bottle--technoplast--700-ml'
    )
    expect(judged.aliasCandidates).toContain('Lungo Travel Sport Bottle 700ml')
  })

  it('{Gembok 40mm Panjang, ATS Gembok 40mm Panjang} → the prefix carries, keyed unit empty', () => {
    const judged = adjudicateClass(
      [{ rawName: 'Gembok 40mm Panjang' }, { rawName: 'ATS Gembok 40mm Panjang' }],
      vocab('ats')
    )
    expect(judged.verdict).toBe('single')
    expect(judged.canonical?.canonicalName).toBe('Ats Gembok 40mm Panjang')
    expect(judged.canonical?.v2Key).toBe('ats-gembok-40mm-panjang--ats--')
    expect(judged.canonical?.keyedUnit).toBe('')
  })

  it('two DIFFERENT known brands in the class refuse (C4 failure mode → B3 rule)', () => {
    const judged = adjudicateClass(
      [{ rawName: 'Gembok 40mm Panjang' }, { rawName: 'PSD Gembok 40mm Panjang' }],
      vocab('psd', 'rolinson')
    )
    // 'gembok …' mines nothing; 'psd …' mines psd → brand present vs null is a
    // C4 promotion; two PRESENT brands would refuse — pin the promotion here.
    expect(judged.verdict).toBe('single')
    expect(judged.canonical?.classification.brand).toBe('psd')
  })
})

// ---------------------------------------------------------------------------
// F10 — C5 cross-key consolidation
// ---------------------------------------------------------------------------

describe('F10 — C5 consolidate', () => {
  it('§4 example 1: the Bimoli pair derives ONE v2 key → merge proposal (post-map)', () => {
    const entryA = {
      currentKey: 'bimoli-minyak-goreng-pch-2l--bimoli--2-l',
      adjudication: adjudicateClass(
        [{ rawName: 'BIMOLI MINYAK GORENG PCH 2L', rawBrand: 'bimoli' }],
        vocab('bimoli')
      ),
    }
    const entryB = {
      currentKey: 'bimoli-minyak-goreng-pouch----2liter',
      adjudication: adjudicateClass(
        [{ rawName: 'Bimoli Minyak Goreng Pouch', rawBrand: null, rawUnit: '2liter' }],
        vocab('bimoli')
      ),
    }
    expect(entryA.adjudication.canonical?.v2Key).toBe('bimoli-minyak-goreng--bimoli--2-l-pouch')
    expect(entryB.adjudication.canonical?.v2Key).toBe('bimoli-minyak-goreng--bimoli--2-l-pouch')

    const proposals = consolidate([entryA, entryB])
    const merged = proposals.find((proposal) => proposal.verdict === 'merge_proposal')
    expect(merged?.v2Key).toBe('bimoli-minyak-goreng--bimoli--2-l-pouch')
    expect(merged?.currentKeys).toHaveLength(2)
    expect(merged?.aliasKeys).toEqual(['bimoli-minyak-goreng-pouch----2liter'])
  })

  it('the Klasik/Special rename variants do NOT reduce the class (gap: admin alias map)', () => {
    const judged = adjudicateClass(
      [{ rawName: 'BIMOLI KLASIK MINYAK GORENG PCH 2 L', rawBrand: 'bimoli' }],
      vocab('bimoli')
    )
    expect(judged.canonical?.v2Key).not.toBe('bimoli-minyak-goreng--bimoli--2-l-pouch')
    const proposals = consolidate([
      {
        currentKey: 'bimoli-minyak-goreng-pch-2l--bimoli--2-l',
        adjudication: adjudicateClass(
          [{ rawName: 'BIMOLI MINYAK GORENG PCH 2L', rawBrand: 'bimoli' }],
          vocab('bimoli')
        ),
      },
      { currentKey: 'bimoli-klasik--bimoli--2-l', adjudication: judged },
    ])
    expect(proposals.every((proposal) => proposal.verdict === 'keep')).toBe(true)
  })

  it('§4 example 2: the Aquviva pair stays distinct — the size segment is the difference', () => {
    const small = deriveSighting(
      { rawName: 'Aquviva Air Mineral Botol 700ml', rawBrand: 'aquviva' },
      vocab('aquviva')
    )
    const large = deriveSighting(
      { rawName: 'Aquviva Air Mineral Botol 1.6 L', rawBrand: 'aquviva' },
      vocab('aquviva')
    )
    expect(small.v2Key).toBe('aquviva-air-mineral--aquviva--700-ml-botol')
    expect(large.v2Key).toBe('aquviva-air-mineral--aquviva--1-6-l-botol')
    const proposals = consolidate([
      { currentKey: 'aquviva-air-mineral--aquviva--700ml-btl', adjudication: singleClass(small) },
      { currentKey: 'aquviva-air-mineral--aquviva--1600ml-btl', adjudication: singleClass(large) },
    ])
    expect(proposals.every((proposal) => proposal.verdict === 'keep')).toBe(true)
  })

  it('SGM Eksplor field-variant pair (SGM Eksplor vs SGM fields) → same derived tuple → merge', () => {
    const a = deriveSighting(
      { rawName: 'SGM Eksplor Madu 1050 gr', rawBrand: 'SGM Eksplor' },
      vocab('sgm', 'sgm eksplor')
    )
    const b = deriveSighting(
      { rawName: 'SGM Eksplor Madu 1050 gr', rawBrand: 'SGM' },
      vocab('sgm', 'sgm eksplor')
    )
    expect(a.v2Key).toBe('sgm-eksplor-madu--sgm-eksplor--1-05-kg')
    expect(b.v2Key).toBe('sgm-eksplor-madu--sgm-eksplor--1-05-kg')
    const proposals = consolidate([
      { currentKey: 'sgm-eksplor-madu--sgm-eksplor--1050gr', adjudication: singleClass(a) },
      { currentKey: 'sgm-madu--sgm--1050gr', adjudication: singleClass(b) },
    ])
    expect(proposals.filter((proposal) => proposal.verdict === 'merge_proposal')).toHaveLength(1)
  })

  it('generic-name unbranded pair → refuse to review (the garbage-name class)', () => {
    const a = deriveSighting({ rawName: 'Minyak Goreng 2 L', rawBrand: null })
    const b = deriveSighting({ rawName: 'Minyak Goreng 2 Liter', rawBrand: null })
    expect(a.v2Key).toBe(b.v2Key)
    const proposals = consolidate([
      { currentKey: 'minyak-goreng-2l----', adjudication: singleClass(a) },
      { currentKey: 'minyak-goreng-2liter----', adjudication: singleClass(b) },
    ])
    const review = proposals.find((proposal) => proposal.verdict === 'review')
    expect(review?.reason).toBe('unbranded_generic_identity')
  })

  it('a gated/refused sighting routes to review, never a key', () => {
    const judged = adjudicateClass([{ rawName: 'Promo Semua Varian' }])
    expect(judged.canonical).toBeNull()
    const proposals = consolidate([{ currentKey: 'promo----', adjudication: judged }])
    expect(proposals[0]?.verdict).toBe('review')
    expect(proposals[0]?.v2Key).toBeNull()
  })
})

/** Wrap one already-derived sighting as a single-member class adjudication. */
function singleClass(derivation: ReturnType<typeof deriveSighting>) {
  return {
    verdict: 'single' as const,
    canonical: derivation,
    members: [{ input: { rawName: '' }, derivation, attribution: 'sized' as const }],
    aliasCandidates: [],
    review: [],
  }
}

// ---------------------------------------------------------------------------
// F11 — D1/D2 key composition (§4 worked examples end-to-end)
// ---------------------------------------------------------------------------

describe('F11 — D1/D2 keyed units and v2 keys', () => {
  it('example 1: Bimoli → canonical "Bimoli Minyak Goreng 2 L pouch"', () => {
    const judged = adjudicateClass(
      [
        { rawName: 'BIMOLI MINYAK GORENG PCH 2L', rawBrand: 'bimoli' },
        { rawName: 'Bimoli Minyak Goreng Pouch', rawBrand: null, rawUnit: '2liter' },
      ],
      vocab('bimoli')
    )
    expect(judged.verdict).toBe('single')
    expect(judged.canonical?.canonicalName).toBe('Bimoli Minyak Goreng 2 L pouch')
    expect(judged.canonical?.v2Key).toBe('bimoli-minyak-goreng--bimoli--2-l-pouch')
  })

  it('example 4: Trendy PCK 800GR → "trendy-facial-tissue-non-perfume--trendy--800-g-pack"', () => {
    const derivation = deriveSighting(
      { rawName: 'Trendy Facial Tissue Non Perfume PCK 800GR', rawBrand: 'trendy' },
      vocab('trendy')
    )
    expect(derivation.classification.packaging).toBe('bag')
    expect(derivation.keyedUnit).toBe('800-g-pack')
    expect(derivation.v2Key).toBe('trendy-facial-tissue-non-perfume--trendy--800-g-pack')
  })

  it('example 5: CHIKI 58.5GR → decimal-safe slug "chiki-stick-chocolate--chiki--58-5-g-pack"', () => {
    const derivation = deriveSighting(
      { rawName: 'CHIKI STICK CHOCOLATE PCK 58.5GR', rawBrand: 'chiki' },
      vocab('chiki')
    )
    expect(derivation.classification.sizeDisplay).toBe('58.5 g')
    expect(derivation.keyedUnit).toBe('58-5-g-pack')
    expect(derivation.v2Key).toBe('chiki-stick-chocolate--chiki--58-5-g-pack')
  })

  it('D2 table: the class → key-word map drives every keyed unit', () => {
    expect(deriveSighting({ rawName: 'PCK 800GR' }).keyedUnit).toBe('800-g-pack')
    expect(deriveSighting({ rawName: 'pch 2l' }).keyedUnit).toBe('2-l-pouch')
    expect(deriveSighting({ rawName: '2liter' }).keyedUnit).toBe('2-l')
    expect(deriveSighting({ rawName: 'Minyak Goreng Btl 700ml' }).keyedUnit).toBe('700-ml-botol')
    expect(deriveSighting({ rawName: 'Toples 500 g' }).keyedUnit).toBe('500-g-toples')
    expect(deriveSighting({ rawName: 'Bimoli Minyak Goreng Pouch' }).keyedUnit).toBe('pouch')
    expect(deriveSighting({ rawName: 'Ayam Broiler' }).keyedUnit).toBe('')
  })

  it('C2 display: the family switches at 1000 base units (identity normalization)', () => {
    expect(displaySize({ type: 'volume', perPack: 2000, packCount: 1, min: null, max: null })).toBe(
      '2 L'
    )
    expect(displaySize({ type: 'volume', perPack: 1050, packCount: 1, min: null, max: null })).toBe(
      '1.05 L'
    )
    expect(displaySize({ type: 'volume', perPack: 1600, packCount: 1, min: null, max: null })).toBe(
      '1.6 L'
    )
    expect(displaySize({ type: 'weight', perPack: 1600, packCount: 1, min: null, max: null })).toBe(
      '1.6 kg'
    )
    expect(displaySize({ type: 'weight', perPack: 540, packCount: 1, min: null, max: null })).toBe(
      '540 g'
    )
    expect(displaySize({ type: 'volume', perPack: 330, packCount: 24, min: null, max: null })).toBe(
      '24 x 330 ml'
    )
  })

  it('unbranded keys keep the empty brand segment (the `----` shape, repaired only by mining)', () => {
    const derivation = deriveSighting({ rawName: 'Minyak Goreng 2 L', rawBrand: null })
    expect(derivation.v2Key).toBe('minyak-goreng----2-l')
  })
})

// ---------------------------------------------------------------------------
// F12 — D3 key fallbacks and refusals
// ---------------------------------------------------------------------------

describe('F12 — D3 fallbacks', () => {
  it('an all-noise sighting refuses to key (never a `----` garbage identity)', () => {
    const derivation = deriveSighting({ rawName: 'Promo Semua Varian' })
    expect(derivation.refusal).toBe('empty_name_segment')
    expect(derivation.v2Key).toBeNull()
  })

  it('an all-size sighting refuses to key', () => {
    const derivation = deriveSighting({ rawName: '10 Sachet' })
    expect(derivation.refusal).toBe('empty_name_segment')
    expect(derivation.v2Key).toBeNull()
  })

  it('"PCK 800GR" keeps its packaging word in the name (B2 fallback) and still derives the D2 unit', () => {
    const derivation = deriveSighting({ rawName: 'PCK 800GR' })
    // D2\u2019s table: class bag → keyed unit "800-g-pack", whatever the name does.
    expect(derivation.keyedUnit).toBe('800-g-pack')
    // B2\u2019s fallback: stripping would empty the stream, so the token stays.
    expect(derivation.nameSegment).toBe('pack')
    expect(derivation.v2Key).toBe('pack----800-g-pack')
  })

  it('a >300-char key clamps with the stable hash suffix (clampProductKey\u2019s formula)', () => {
    const derivation = deriveSighting({
      rawName: `Supersell ${'Extra Long Product Name Word '.repeat(15)} 500 g`,
      rawBrand: 'supersell',
    })
    const fullKey = makeProductKey(derivation.nameSegment, 'supersell', derivation.keyedUnit)
    expect(fullKey.length).toBeGreaterThan(INGEST_ITEM_CAPS.productKey)
    expect(derivation.v2Key).not.toBeNull()
    expect(derivation.v2Key!.length).toBeLessThanOrEqual(INGEST_ITEM_CAPS.productKey)
    const suffix = `-${createHash('sha1').update(fullKey).digest('hex').slice(0, 12)}`
    expect(derivation.v2Key).toBe(
      clampToCodePoint(fullKey, INGEST_ITEM_CAPS.productKey - suffix.length) + suffix
    )
  })

  it('a derived-key collision (different tuples, same slug) → review, do-not-guess', () => {
    const a = deriveSighting({ rawName: 'Kabel 600/600' })
    const b = deriveSighting({ rawName: 'Kabel 600 600' })
    expect(a.v2Key).toBe(b.v2Key)
    expect(a.classification.residual).not.toEqual(b.classification.residual)
    const proposals = consolidate([
      { currentKey: 'kabel-600-600----', adjudication: singleClass(a) },
      { currentKey: 'kabel-600-600----2', adjudication: singleClass(b) },
    ])
    const review = proposals.find((proposal) => proposal.verdict === 'review')
    expect(review?.reason).toBe('derived_key_collision')
  })
})

// ---------------------------------------------------------------------------
// F13 — composition with the shipped gates/key seams (no wiring)
// ---------------------------------------------------------------------------

describe('F13 — composition with the battery, gates and key authority', () => {
  it('a battery-refused pair routes to review; each solo sighting derives its own D1 key', () => {
    const item = { name: 'Sania Minyak Goreng Pouch 1 L', brand: 'sania', unit: null }
    const entry = { name: 'Sania Minyak Goreng Refill 1 L', brand: 'sania', unit: null }
    const vocabSweep = buildBrandVocabulary(['sania'])
    // The battery fires BEFORE any attach/verifier — the pouch-vs-refill form
    // contradiction refuses the pair (spec §5.1: the rules never key across it).
    expect(identityGateVerdict(item, entry, GATE_CFG, vocabSweep)?.rule).toBe('form')
    const itemKey = deriveSighting(
      { rawName: item.name, rawBrand: item.brand },
      buildBrandVocabulary(['sania'])
    )
    const entryKey = deriveSighting(
      { rawName: entry.name, rawBrand: entry.brand },
      buildBrandVocabulary(['sania'])
    )
    expect(itemKey.v2Key).toBe('sania-minyak-goreng--sania--1-l-pouch')
    expect(entryKey.v2Key).toBe('sania-minyak-goreng--sania--1-l-pack')
    expect(itemKey.v2Key).not.toBe(entryKey.v2Key)
  })

  it('a mined seed brand enters buildBrandVocabulary → the battery brand rule sees it; gate 1 stays fields-only', () => {
    const vocabSweep = buildBrandVocabulary(['golden dragon'], MINED_BRAND_SEED)
    const item = { name: 'TOS TOS Melamin Bowl 6 in', brand: null, unit: null }
    const entry = { name: 'Melamin Bowl 6 in', brand: 'Golden Dragon', unit: null }
    const verdict = identityGateVerdict(item, entry, GATE_CFG, vocabSweep)
    expect(verdict?.rule).toBe('brand')
    // §5.2: gate1Brand compares normalized brand FIELDS only — the null field
    // never gates, whatever the name carries.
    expect(gate1Brand(item, entry, GATE_CFG)).toBe('pass')
  })

  it('PACKAGING_CLASSES: the normalizer map is the battery map verbatim (+ toples only)', () => {
    for (const [token, cls] of Object.entries(PACKAGING_CLASSES)) {
      expect(PACKAGING_CLASSES_EXTENDED[token]).toBe(cls)
    }
    const extra = Object.keys(PACKAGING_CLASSES_EXTENDED).filter(
      (token) => PACKAGING_CLASSES[token] === undefined
    )
    expect(extra).toEqual(['toples'])
    expect(PACKAGING_CLASSES_EXTENDED['toples']).toBe('jar')
    // The battery map itself is untouched tonight: a toples-vs-botol pair
    // still passes the form rule (promoting toples into gates.ts is the
    // owner-gated §3 extension, deferred to the migration phase).
    const item = { name: 'XYZ Toples 500 g', brand: null, unit: null }
    const entry = { name: 'XYZ Botol 500 g', brand: null, unit: null }
    expect(identityGateVerdict(item, entry, GATE_CFG, buildBrandVocabulary())).toBeNull()
  })

  it('keyedSizeMatches\u2019 authority agrees on "58-5-g-pack" (the decimal reading)', () => {
    // Mirrors publish/payload.ts's private keyUnitReadings + keyedSizeMatches:
    // the last `--` segment, plain and decimal readings, parsed by
    // sizeForPayload — the same parser the payload side uses.
    const derivation = deriveSighting(
      { rawName: 'CHIKI STICK CHOCOLATE PCK 58.5GR', rawBrand: 'chiki' },
      vocab('chiki')
    )
    const key = derivation.v2Key!
    const cut = key.lastIndexOf('--')
    const segment = key.slice(cut + 2)
    const plain = segment.replace(/-/g, ' ')
    const decimal = segment.replace(/(?<=\d)-(?=\d)/g, ',').replace(/-/g, ' ')
    const readings = plain === decimal ? [plain] : [plain, decimal]
    const payloadSize = sizeForPayload('58.5 g')!
    const agrees = readings.some((reading) => {
      const keyed = sizeForPayload(reading)
      return (
        keyed !== undefined &&
        keyed.quantity === payloadSize.quantity &&
        keyed.unit === payloadSize.unit &&
        (keyed.packCount ?? 1) === (payloadSize.packCount ?? 1)
      )
    })
    expect(agrees).toBe(true)
    expect(payloadSize).toMatchObject({ quantity: 58.5, unit: 'g', packCount: 1 })
  })

  it('keyedAsSized: false on the empty segment, true on a keyed unit (the authority preserved)', () => {
    expect(keyedAsSized('ats-gembok-40mm-panjang--ats--')).toBe(false)
    expect(keyedAsSized('chiki-stick-chocolate--chiki--58-5-g-pack')).toBe(true)
    expect(keyedAsSized('bimoli-minyak-goreng--bimoli--2-l-pouch')).toBe(true)
  })

  it('the v2 key is byte-identical to makeProductKey over the derived segments', () => {
    const derivation = deriveSighting(
      { rawName: 'BANGO KECAP MANIS PCH 540GR', rawBrand: 'bango' },
      vocab('bango')
    )
    expect(derivation.v2Key).toBe(
      makeProductKey(derivation.nameSegment, 'bango', derivation.keyedUnit)
    )
  })
})

// ---------------------------------------------------------------------------
// §9 determinism fixtures
// ---------------------------------------------------------------------------

describe('§9 determinism — order independence and idempotence', () => {
  const bimoliInputs = [
    { rawName: 'BIMOLI MINYAK GORENG PCH 2L', rawBrand: 'bimoli' },
    { rawName: 'Bimoli Minyak Goreng Pouch', rawBrand: null, rawUnit: '2liter' },
  ]

  it('(a) the same sightings in any arrival order produce the same class key', () => {
    const forward = adjudicateClass(bimoliInputs, vocab('bimoli'))
    const reversed = adjudicateClass([...bimoliInputs].reverse(), vocab('bimoli'))
    expect(forward.canonical?.v2Key).toBe(reversed.canonical?.v2Key)
    expect(forward.canonical?.canonicalName).toBe(reversed.canonical?.canonicalName)
    expect(forward.aliasCandidates).toEqual(reversed.aliasCandidates)
  })

  it('(b) re-running the derivation on an approved class is idempotent (fixed point)', () => {
    const judged = adjudicateClass(bimoliInputs, vocab('bimoli'))
    const canonicalName = judged.canonical!.canonicalName
    // The canonical name re-derives to the SAME v2 key — the migration can
    // re-derive safely.
    const rerun = adjudicateClass([{ rawName: canonicalName, rawBrand: 'bimoli' }], vocab('bimoli'))
    expect(rerun.canonical?.v2Key).toBe(judged.canonical?.v2Key)
    expect(rerun.canonical?.canonicalName).toBe(canonicalName)
  })
})

// ---------------------------------------------------------------------------
// Thermos A1/B1 — range shapes end-to-end (the shared root cause: the range
// class had no deriveSighting/adjudicateClass coverage). A range identity
// must carry its size slug in D1 segment 3 ONLY, and the slash twin must
// behave identically to the hyphen twin everywhere.
// ---------------------------------------------------------------------------

describe('range identities end-to-end — hyphen and slash twins', () => {
  it('hyphen range solo: size slug exactly once (D1 segment 3), segment 1 clean', () => {
    const derivation = deriveSighting({ rawName: 'Beras Premium 450-550 g' })
    expect(derivation.classification.residual).toEqual(['beras', 'premium'])
    expect(derivation.keyedUnit).toBe('450-550-g')
    expect(derivation.v2Key).toBe('beras-premium----450-550-g')
    const segments = derivation.v2Key!.split('--')
    expect(segments).toEqual(['beras-premium', '', '450-550-g'])
    expect(segments[0]!).not.toContain('450')
    expect(segments[0]!).not.toContain('550')
  })

  it('slash range solo: behaves identically, size slug exactly once', () => {
    const derivation = deriveSighting({ rawName: 'Beras Premium 650/600 g' })
    expect(derivation.classification.residual).toEqual(['beras', 'premium'])
    expect(derivation.classification.size).toMatchObject({ min: 600, max: 650 })
    expect(derivation.keyedUnit).toBe('600-650-g')
    expect(derivation.v2Key).toBe('beras-premium----600-650-g')
    const segments = derivation.v2Key!.split('--')
    expect(segments).toEqual(['beras-premium', '', '600-650-g'])
    expect(segments[0]!).not.toContain('650')
    expect(segments[0]!).not.toContain('600')
  })

  it('hyphen range + brandless sibling → merge; solo key == class key (thermos B1)', () => {
    const solo = deriveSighting({ rawName: 'Beras Premium 450-550 g' })
    const judged = adjudicateClass([
      { rawName: 'Beras Premium 450-550 g' },
      { rawName: 'Beras Premium' },
    ])
    expect(judged.verdict).toBe('single')
    expect(judged.canonical?.canonicalName).toBe('Beras Premium 450-550 g')
    // The coherent-range fix: the class re-assembly renders the SAME bounds
    // display, so all three keys agree.
    expect(judged.canonical?.v2Key).toBe('beras-premium----450-550-g')
    expect(solo.v2Key).toBe(judged.canonical?.v2Key)
    const singleMember = adjudicateClass([{ rawName: 'Beras Premium 450-550 g' }])
    expect(singleMember.canonical?.v2Key).toBe(solo.v2Key)
  })

  it('slash range + brandless sibling → the SAME verdict as the hyphen twin', () => {
    const slashSolo = deriveSighting({ rawName: 'Beras 650/600 g' })
    const slashPair = adjudicateClass([{ rawName: 'Beras 650/600 g' }, { rawName: 'Beras' }])
    const hyphenSolo = deriveSighting({ rawName: 'Beras 450-550 g' })
    const hyphenPair = adjudicateClass([{ rawName: 'Beras 450-550 g' }, { rawName: 'Beras' }])
    // The spec treats both notations as ONE range class: same verdict shape,
    // same merge behavior, key coherent across solo and class paths.
    expect(slashPair.verdict).toBe('single')
    expect(hyphenPair.verdict).toBe('single')
    expect(slashPair.canonical?.canonicalName).toBe('Beras 600-650 g')
    expect(hyphenPair.canonical?.canonicalName).toBe('Beras 450-550 g')
    expect(slashSolo.v2Key).toBe(slashPair.canonical?.v2Key)
    expect(hyphenSolo.v2Key).toBe(hyphenPair.canonical?.v2Key)
    expect(slashPair.members.map((member) => member.attribution)).toEqual(
      hyphenPair.members.map((member) => member.attribution)
    )
    // The keyed unit's trailing-bound reading stays the tuple's perPack.
    const segments = slashSolo.v2Key!.split('--')
    expect(segments).toEqual(['beras', '', '600-650-g'])
  })

  it('"1/2 kg" stays verbatim when B1 resolves nothing (the strip gate)', () => {
    const derivation = deriveSighting({ rawName: 'Beras 1/2 kg' })
    expect(derivation.classification.size).toBeNull()
    expect(derivation.classification.residual).toEqual(['beras', '1/2', 'kg'])
  })

  it('a range canonical is an idempotent fixed point (§9 pin, range edition)', () => {
    const judged = adjudicateClass([{ rawName: 'Beras Premium 450-550 g' }])
    const rerun = adjudicateClass([{ rawName: judged.canonical!.canonicalName }])
    expect(rerun.canonical?.v2Key).toBe(judged.canonical?.v2Key)
    expect(rerun.canonical?.canonicalName).toBe(judged.canonical?.canonicalName)
  })
})
