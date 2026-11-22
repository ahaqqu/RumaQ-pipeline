// Live-path key derivation tests — the naming key switch (the multivariant
// naming spec's migration step, docs/plan/multivariant-naming.md, issue #21).
// The normalizer phase (PR #206) proved the stages as pure functions; these
// pins prove the LIVE derive path: new products' keys come from the naming
// normalizer's stages A–D through `deriveLiveProductKey` — the matcher's solo
// founding (runMatch) and every item-derived fallback — while matched items
// keep the registry's own key. Every fixture is a real string from the spec
// (§4 worked examples) run through the full path, not re-derived by hand.
//
// Before/after demonstration: the §4 families' v1 keys (makeProductKey over
// the raw sighting strings — the pre-switch derivation) are asserted beside
// the v2 keys the live path now founds, so the switch's effect is visible
// fixture by fixture.

import { describe, expect, it } from 'vite-plus/test'
import { Effect } from 'effect'

import { deriveLiveProductKey } from '../../src/naming/live-key.js'
import { buildBrandVocabulary, allGates, type MatchGateConfig } from '../../src/match/gates.js'
import { keyedAsSized } from '../../src/match/index-match.js'
import { sizeForPayload } from '../../src/match/normalize.js'
import { emptyCache } from '../../src/match/embedding-cache.js'
import {
  emptyCatalog,
  runMatch,
  type MatchDeps,
  type MatchInputItem,
} from '../../src/match/matcher.js'
import { EMBEDDING_AMBIGUOUS_LOW, EMBEDDING_AUTO_MATCH } from '../../src/config.js'
import type { ValidatedProduct } from '../../src/ocr/parse.js'
import { validateProduct } from '../../src/ocr/parse.js'
import { keyedSizeMatches, makeProductKey } from '../../src/publish/payload.js'
import { fakeEmbeddingClient } from '../helpers.js'

const CFG: MatchGateConfig = {
  tokenJaccardMin: 0.3,
  embeddingAutoMatch: EMBEDDING_AUTO_MATCH,
  embeddingAmbiguousLow: EMBEDDING_AMBIGUOUS_LOW,
  unitTolerancePct: 15,
  priceRatioMax: 3.0,
  gates: allGates(),
}

const now = '2026-11-22T23:00:00Z'

function deps(): MatchDeps {
  return {
    cfg: CFG,
    embeddingModel: 'test-embedding',
    verifierModel: 'test-verifier',
    verifierRetries: 2,
    storeNames: {},
    embedClient: fakeEmbeddingClient((request) => request.input.map(() => [0, 1])),
    log: () => {},
  }
}

function ocr(over: Partial<ValidatedProduct>): ValidatedProduct {
  const [product] = validateProduct(
    {
      name: 'Indomie Goreng',
      brand: 'Indomie',
      unit: '85 g',
      price: 3500,
      memberPrice: null,
      originalPrice: null,
      promo: null,
      period: null,
      ocrRawPrice: '3500',
      imageSource: 'page-001.jpg',
      ...over,
    },
    'page-001.jpg'
  )
  if (!product) throw new Error('fixture failed validation')
  return product
}

function item(product: ValidatedProduct, storeSlug = 'astro'): MatchInputItem {
  return { storeSlug, product }
}

/** Solo-found one sighting through the live matcher and return its key. */
async function foundedKey(product: ValidatedProduct): Promise<string> {
  const catalog = emptyCatalog()
  const { outcomes } = await Effect.runPromise(
    runMatch([item(product)], catalog, emptyCache('test-embedding'), deps(), now)
  )
  expect(outcomes[0]!.matchMethod).toBe('solo')
  expect(outcomes[0]!.isNew).toBe(true)
  return outcomes[0]!.productKey
}

/** The pre-switch derivation over the raw strings — the "before" column. */
function v1Key(name: string, brand: string | null, unit: string | null): string {
  return makeProductKey(name, brand, unit)
}

describe('live solo founding derives the spec keys (runMatch → naming/live-key.ts)', () => {
  it('§4 example 1: both Bimoli sightings land on THE SAME v2 key (v1 keyed them apart)', async () => {
    // The two founding sightings of the Bimoli 2 L pouch family, verbatim
    // from the spec's worked example, in ONE sweep: the matcher's vocabulary
    // is built from this sweep's brand fields, so sighting (b) — field null —
    // mines `bimoli` from its name through the vocabulary sighting (a) seeds.
    const a = ocr({ name: 'BIMOLI MINYAK GORENG PCH 2L', brand: 'bimoli', unit: null })
    const b = ocr({ name: 'Bimoli Minyak Goreng Pouch', brand: null, unit: '2liter' })
    // BEFORE (v1): the raw-string keys — two entries, the `pch`/`pouch` and
    // null-brand/unit noise frozen into the identity.
    expect(v1Key(a.name, a.brand, a.unit)).toBe('bimoli-minyak-goreng-pch-2l--bimoli--')
    expect(v1Key(b.name, b.brand, b.unit)).toBe('bimoli-minyak-goreng-pouch----2liter')
    // AFTER (v2): both sightings resolve onto the ONE derived key — the mined
    // brand repairs the brand segment, the packaging class keys as the D2
    // word, and the size normalizes (2liter ≡ 2 L).
    const catalog = emptyCatalog()
    const { outcomes, catalog: swept } = await Effect.runPromise(
      runMatch([item(a), item(b)], catalog, emptyCache('test-embedding'), deps(), now)
    )
    expect(outcomes[0]!.productKey).toBe('bimoli-minyak-goreng--bimoli--2-l-pouch')
    expect(outcomes[1]!.productKey).toBe('bimoli-minyak-goreng--bimoli--2-l-pouch')
    // One entry owns the family — the two raw names ride its nameVariants
    // (the alias-candidate evidence the review flow approves post-rebuild).
    const entry = Object.values(swept.entries)[0]!
    expect(entry.productKey).toBe('bimoli-minyak-goreng--bimoli--2-l-pouch')
    expect(entry.nameVariants).toEqual(expect.arrayContaining([a.name, b.name]))
  })

  it('§4 example 2: the Aquviva sizes stay distinct keys (size identity preserved)', async () => {
    const a = ocr({ name: 'Aquviva Air Mineral Btl 700ml', brand: 'aquviva', unit: null })
    const b = ocr({ name: 'Aquviva Air Mineral Btl 1600ml', brand: 'aquviva', unit: null })
    expect(v1Key(a.name, a.brand, a.unit)).toBe('aquviva-air-mineral-btl-700ml--aquviva--')
    expect(await foundedKey(a)).toBe('aquviva-air-mineral--aquviva--700-ml-botol')
    // The C2 family switch: 1600 ml keys as `1-6-l-botol` — the spec's key.
    expect(await foundedKey(b)).toBe('aquviva-air-mineral--aquviva--1-6-l-botol')
  })

  it('§4 example 3: the Vanish putih variant stays its own key (B4 identity)', async () => {
    const plain = ocr({ name: 'VANISH CAIR POUCH 750 ML', brand: 'vanish', unit: null })
    const putih = ocr({ name: 'VANISH CAIR PUTIH POUCH 750ml', brand: 'vanish', unit: null })
    expect(await foundedKey(plain)).toBe('vanish-cair--vanish--750-ml-pouch')
    expect(await foundedKey(putih)).toBe('vanish-cair-putih--vanish--750-ml-pouch')
  })

  it('§4 example 4: the Trendy PCK strip — packaging keys as the D2 word', async () => {
    const pck = ocr({
      name: 'Trendy Facial Tissue Non Perfume PCK 800GR',
      brand: 'trendy',
      unit: null,
    })
    expect(v1Key(pck.name, pck.brand, pck.unit)).toBe(
      'trendy-facial-tissue-non-perfume-pck-800gr--trendy--'
    )
    expect(await foundedKey(pck)).toBe('trendy-facial-tissue-non-perfume--trendy--800-g-pack')
  })

  it('§4 example 5: the CHIKI decimal size keys decimal-safe', async () => {
    const chiki = ocr({ name: 'CHIKI STICK CHOCOLATE PCK 58.5GR', brand: 'chiki', unit: null })
    expect(v1Key(chiki.name, chiki.brand, chiki.unit)).toBe(
      'chiki-stick-chocolate-pck-58-5gr--chiki--'
    )
    expect(await foundedKey(chiki)).toBe('chiki-stick-chocolate--chiki--58-5-g-pack')
  })
})

describe('deriveLiveProductKey — stage behavior through the live seam', () => {
  const vocab = (...brands: string[]) => buildBrandVocabulary(brands)

  it('A1: decimal-safe sizes and punctuation survive into the key segments', () => {
    const key = deriveLiveProductKey(
      { rawName: 'SHINZU’I Hair Dryer 58.5gr', rawBrand: null },
      vocab('shinzu i')
    )
    // The 58.5 number stays ONE size (`58-5-g`), the apostrophe split keeps
    // the name-borne brand two-token, and B3 mines it from the vocabulary.
    expect(key).toBe('shinzu-i-hair-dryer--shinzu-i--58-5-g')
  })

  it('A2: retailer/listing noise never enters the key (the astro goods strip)', () => {
    expect(deriveLiveProductKey({ rawName: 'Beras Setra Ramos Astro Goods 5kg' })).toBe(
      'beras-setra-ramos----5-kg'
    )
  })

  it('A3: the attested fold map fires before keying (krp → kerupuk)', () => {
    expect(
      deriveLiveProductKey({ rawName: 'FINNA NASIONAL KRP UDANG 380 G' }, vocab('finna'))
    ).toBe('finna-nasional-kerupuk-udang--finna--380-g')
  })

  it('B1: the pack notation keys as the multipack identity', () => {
    // `Pack` is BOTH the residual's only survivor (B2's empty-stream fallback
    // keeps the token in the name) and the packaging class D2 keys — one
    // identity, both slots.
    expect(deriveLiveProductKey({ rawName: 'Pack 24 x 330 ml', rawBrand: null })).toBe(
      'pack----24-x-330-ml-pack'
    )
  })

  it('B2/D2: every class keys through the closed class→key-word map', () => {
    expect(deriveLiveProductKey({ rawName: 'Meg Keju Serbaguna Box 160gr' })).toBe(
      'meg-keju-serbaguna----160-g-kotak'
    )
    expect(deriveLiveProductKey({ rawName: 'Quick Fresh Madu Asli Toples 500 g' })).toBe(
      'quick-fresh-madu-asli----500-g-toples'
    )
    expect(deriveLiveProductKey({ rawName: 'BANGO KECAP MANIS PCH 540GR' }, vocab('bango'))).toBe(
      'bango-kecap-manis--bango--540-g-pouch'
    )
    // Sizeless with packaging → the key word only; a bare `2liter` has NO
    // residual at all, so it refuses to derive (D3) and falls back to the
    // raw-string key — the live-path edge documented in naming/live-key.ts.
    expect(deriveLiveProductKey({ rawName: 'Bimoli Minyak Goreng Pouch', rawBrand: null })).toBe(
      'bimoli-minyak-goreng----pouch'
    )
    expect(deriveLiveProductKey({ rawName: '2liter' })).toBe('2liter----')
  })

  it('B3: the mined seed brand repairs the brand segment; alias forms mine the value', () => {
    // The yogya houseware prefix lives only in the name — mined per OQ2.
    expect(deriveLiveProductKey({ rawName: 'ATS Gembok 40mm Panjang', rawBrand: null })).toBe(
      'ats-gembok-40mm-panjang--ats--'
    )
    // The order-insensitive window: `Sun Kara` mines `kara sun`.
    expect(deriveLiveProductKey({ rawName: 'Sun Kara Santan 65 ml', rawBrand: null })).toBe(
      'kara-sun-santan--kara-sun--65-ml'
    )
  })

  it('C2: the family switch is the identity normalization (2liter ≡ 2000 ml ≡ 2 L)', () => {
    expect(deriveLiveProductKey({ rawName: 'Minyak Goreng 2 liter' })).toBe('minyak-goreng----2-l')
    expect(deriveLiveProductKey({ rawName: 'Minyak Goreng 2000 ml' })).toBe('minyak-goreng----2-l')
  })

  it('unbranded canonicals keep the empty brand segment (OQ2) and stay sizeless-by-identity', () => {
    const key = deriveLiveProductKey({ rawName: 'Ayam Broiler', rawBrand: null, rawUnit: null })
    expect(key).toBe('ayam-broiler----')
    expect(keyedAsSized(key)).toBe(false)
  })

  it('D3: an all-noise sighting refuses to derive and falls back to the raw-string key', () => {
    // The live path has no review queue to route a refusal to — a sighting
    // must still publish somewhere — so the fallback is the pre-switch
    // derivation (documented in naming/live-key.ts; flagged in the PR).
    const raw = 'Promo Semua Varian'
    expect(deriveLiveProductKey({ rawName: raw })).toBe(v1Key(raw, null, null))
    expect(deriveLiveProductKey({ rawName: raw })).toBe('promo-semua-varian----')
    expect(deriveLiveProductKey({ rawName: '10 Sachet' })).toBe('10-sachet----')
  })

  it('the same sighting derives the same key with and without a vocabulary', () => {
    // Determinism: the vocabulary widens the mined set; a name whose brand the
    // vocab already knows (the field brand) keys identically either way.
    const input = { rawName: 'BANGO KECAP MANIS PCH 540GR', rawBrand: 'bango' }
    expect(deriveLiveProductKey(input)).toBe(deriveLiveProductKey(input, vocab('bango')))
  })
})

describe('live keyed-size authority on v2 keys', () => {
  it('a v2 key parses back to the sighting tuple (keyedSizeMatches)', () => {
    // The keyed unit `2-l-pouch` reads back through the payload-side readers
    // as 2000 ml — the same tuple the sighting's structured unit gives, so a
    // matched item under this key still emits its size (the #116 authority,
    // preserved byte-for-byte by D1's three-segment shape).
    const key = deriveLiveProductKey(
      { rawName: 'Bimoli Minyak Goreng Pouch 2liter', rawBrand: null },
      buildBrandVocabulary(['bimoli'])
    )
    expect(key).toBe('bimoli-minyak-goreng--bimoli--2-l-pouch')
    expect(keyedAsSized(key)).toBe(true)
    const itemSize = sizeForPayload('2000 ml')
    expect(itemSize).toMatchObject({ quantity: 2000, unit: 'ml', packCount: 1 })
    expect(keyedSizeMatches(key, itemSize!)).toBe(true)
    // A disagreeing tuple never matches the key (ingest omits the size).
    expect(keyedSizeMatches(key, sizeForPayload('900 ml')!)).toBe(false)
  })
})
