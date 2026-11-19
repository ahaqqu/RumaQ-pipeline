// OCR-QA 2026-11-18 fixtures (RumaQ-pipeline #160) — QA-06 + QA-10 + F7.
//
// Every wrong canonical link the QA report lists is a fixture here, with the
// EXACT raw name/brand/unit and the canonical product row it wrongly
// published under (docs/reports/ocr-qa-2026-11-18.md §QA-06, §QA-10 and the
// catalogue evidence appendix). Two layers are pinned per link:
//
//   1. the identity battery (identityGateVerdict) must refuse the pair and
//      label it with a gate class — the rule table doubles as the PR's
//      link→gate-class coverage map;
//   2. end to end, runMatch must NOT auto-accept: the sighting never attaches
//      to the wrong canonical entry. Where the pre-existing size gates refuse
//      first (gate 3/4 hard mismatches), the label is the existing mechanism
//      and no review record is emitted — the established solo-founding path.
//
// The no-regression floor rides the same file: real committed sample pairs
// (benchmarks/samples/embedding-{items,entries}.json, the calibration
// corpus the shipped cutoff was derived from) must STILL auto-match after
// the gates — the QA report's "embedding scores overlap correct links"
// complaint must not be answered by breaking the correct ones.

import { describe, expect, it } from 'vite-plus/test'
import { Effect } from 'effect'
import type { CanonicalIndex, CanonicalProduct } from '@rumaq/contract'

import { EMBEDDING_AMBIGUOUS_LOW, EMBEDDING_AUTO_MATCH } from '../../src/config.js'
import { emptyCache } from '../../src/match/embedding-cache.js'
import {
  allGates,
  buildBrandVocabulary,
  identityGateVerdict,
  type BrandVocabulary,
  type IdentityGateRule,
  type MatchGateConfig,
} from '../../src/match/gates.js'
import { buildIndexLookup } from '../../src/match/index-match.js'
import {
  emptyCatalog,
  runMatch,
  type CatalogEntry,
  type MatchDeps,
  type MatchInputItem,
} from '../../src/match/matcher.js'
import type { ValidatedProduct } from '../../src/ocr/parse.js'
import { makeProductKey } from '../../src/publish/payload.js'
import { fakeEmbeddingClient } from '../helpers.js'

const CFG: MatchGateConfig = {
  tokenJaccardMin: 0.3,
  embeddingAutoMatch: EMBEDDING_AUTO_MATCH,
  embeddingAmbiguousLow: EMBEDDING_AMBIGUOUS_LOW,
  unitTolerancePct: 15,
  priceRatioMax: 3.0,
  gates: allGates(),
}

const now = '2026-11-18T23:00:00Z'

// Store display names, as config.stores carries them (the brand vocabulary's
// store-name half).
const STORE_NAMES: Record<string, string> = {
  superindo: 'Superindo',
  hypermart: 'Hypermart',
  indomaret: 'Indomaret',
  yogya: 'Yogya',
  alfamart: 'Alfamart',
  astro: 'Astro',
  'lotte-grosir': 'Lotte Grosir',
  'tip-top': 'Tip Top',
}

/** One QA wrong link: the printed row and the canonical row it landed on. */
interface QaLink {
  /** The D1 observation id prefix from the QA report table. */
  id: string
  store: string
  raw: { name: string; brand: string | null; unit: string | null }
  canonical: { name: string; brand: string | null; unit: string | null }
  /** The battery rule this link must be labelled with. */
  rule: IdentityGateRule
  /** QA finding the link belongs to (for the PR coverage table). */
  finding: 'QA-06' | 'QA-10'
  /** Wrong-class note from the report. */
  note: string
}

// The 26 OCR wrong links — exact rows.json fields (docs/reports/
// ocr-qa-2026-11-18/rows.json), the QA report §QA-06 table.
const QA_OCR_LINKS: QaLink[] = [
  {
    id: 'b6279eca',
    store: 'indomaret',
    raw: { name: 'INDOMARET Air Mineral 600ml btl', brand: 'INDOMARET', unit: '600ml btl' },
    canonical: { name: 'Alfamart Air Mineral Botol 600 ml', brand: null, unit: null },
    rule: 'brand',
    finding: 'QA-06',
    note: 'cross-store brand',
  },
  {
    id: '09a93914',
    store: 'yogya',
    raw: { name: 'DIAMOND UHT Full Cream 1L', brand: 'DIAMOND', unit: '1L' },
    canonical: { name: 'Indomilk Susu UHT Full Cream Kotak 950 ml', brand: null, unit: null },
    rule: 'pack',
    finding: 'QA-06',
    note: 'cross-brand + kotak size',
  },
  {
    id: '0fbeeb29',
    store: 'yogya',
    raw: { name: 'SO GOOD Spicy Chicken Wings 400g', brand: 'SO GOOD', unit: '400g' },
    canonical: { name: 'SO GOOD Crispy Chicken Nugget 400g', brand: 'SO GOOD', unit: '400g' },
    rule: 'variant',
    finding: 'QA-06',
    note: 'different product',
  },
  {
    id: '9e756814',
    store: 'indomaret',
    raw: {
      name: 'RINSO Detergent Liquid 700/665g pch semua varian',
      brand: 'RINSO',
      unit: '700/665g pch',
    },
    canonical: {
      name: 'RINSO Detergent Powder + Molto 1.44/1.295Kg bag semua varian',
      brand: 'RINSO',
      unit: '1.44/1.295Kg bag',
    },
    rule: 'form',
    finding: 'QA-06',
    note: 'liquid→powder + size',
  },
  {
    id: 'b5d555a6',
    store: 'indomaret',
    raw: { name: 'CRYSTALIN Air Mineral 600ml btl', brand: 'CRYSTALIN', unit: '600ml btl' },
    canonical: {
      name: 'CRYSTALIN AIR MINERAL BTL 600ML, KARTON ISI : 24 BTL',
      brand: 'CRYSTALIN',
      unit: '600 ML',
    },
    rule: 'pack',
    finding: 'QA-06',
    note: 'unit basis (btl vs karton isi 24)',
  },
  {
    id: 'c49cc4ef',
    store: 'hypermart',
    raw: { name: 'INDOMILK KIDS 115ml KTN', brand: 'INDOMILK', unit: '115ml' },
    canonical: { name: 'INDOMILK KIDS TP 115ml', brand: 'INDOMILK', unit: '115ml' },
    rule: 'pack',
    finding: 'QA-06',
    note: 'carton price on single pack',
  },
  {
    id: 'e3a5cc0f',
    store: 'superindo',
    raw: { name: '365 SPICY WINGS, CHICKEN HOT PCK 450GR', brand: '365', unit: '450 GR' },
    canonical: {
      name: '365 CHICKEN NUGGET, CHICKEN NUGGET CRUNCHY & 365 CHICKEN STICK CRUNCHY PCK 450GR',
      brand: '365',
      unit: 'PCK 450GR',
    },
    rule: 'variant',
    finding: 'QA-06',
    note: 'variant',
  },
  {
    id: '1fd6a4a9',
    store: 'superindo',
    raw: {
      name: '365 CHICKEN EGG ROLL 350GR, NUGGET ANIMAL 400GR, KARAAGE 450GR PCK',
      brand: '365',
      unit: null,
    },
    canonical: { name: '365 CHICKEN EGG ROLL PCK 350GR', brand: '365', unit: '350 g' },
    rule: 'bundle',
    finding: 'QA-06',
    note: 'bundle→single',
  },
  {
    id: '91c74daf',
    store: 'superindo',
    raw: {
      name: 'BELFOODS CHICKEN NUGGET CRUNCHY, STICK CRUNCHY PCK 450GR',
      brand: 'Belfoods',
      unit: '450 GR',
    },
    canonical: {
      name: 'BELFOOD FAVORITE CHICKEN STICK, NUGGET PCK 500GR',
      brand: 'Belfoods',
      unit: '500 g',
    },
    rule: 'variant',
    finding: 'QA-06',
    note: 'size (450 vs 500) + line',
  },
  {
    id: 'fced2e4c',
    store: 'superindo',
    raw: {
      name: 'ENZIM PASTA GIGI ANAK-ANAK MERAH, PUTIH TUB 63GR',
      brand: 'Enzim',
      unit: '63 GR',
    },
    canonical: {
      name: 'ENZIM PASTA GIGI FRESH MINT TUB 63GR, CLASSIC MILD TUB 124GR',
      brand: 'Enzim',
      unit: '63 g, 124 g',
    },
    rule: 'variant',
    finding: 'QA-06',
    note: 'variant',
  },
  {
    id: '89c1f9b1',
    store: 'superindo',
    raw: { name: '365 BAWANG BOMBAY PCK 500GR', brand: '365', unit: '500gr' },
    canonical: { name: '365 BAWANG PUTIH PCK 500GR', brand: '365', unit: '500 g' },
    rule: 'variant',
    finding: 'QA-06',
    note: 'wrong item (Bombay→Putih)',
  },
  {
    id: '508e0db7',
    store: 'superindo',
    raw: { name: 'JERUK NAVEL', brand: null, unit: '100gr' },
    canonical: { name: 'Jeruk Lemon', brand: null, unit: '100g' },
    rule: 'variant',
    finding: 'QA-06',
    note: 'wrong item (Navel→Lemon)',
  },
  {
    id: 'ecaa063f',
    store: 'superindo',
    raw: { name: 'PEAR GOLDEN', brand: null, unit: '100gr' },
    canonical: { name: 'PEAR SWEET', brand: null, unit: '100gr' },
    rule: 'variant',
    finding: 'QA-06',
    note: 'variant',
  },
  {
    id: '201e86ce',
    store: 'hypermart',
    raw: { name: 'ROTI TAWAR JUMBO', brand: null, unit: null },
    canonical: { name: 'ROTI TAWAR PANDAN', brand: 'HAILAI', unit: null },
    rule: 'variant',
    finding: 'QA-06',
    note: 'variant',
  },
  {
    id: 'b1d24356',
    store: 'hypermart',
    raw: { name: 'BELFOODS Chi nugget BTS 450gr', brand: 'BELFOODS', unit: '450gr' },
    canonical: { name: 'Belfoods Chicken Nugget Ceria 450gr', brand: null, unit: 'bks' },
    rule: 'variant',
    finding: 'QA-06',
    note: 'variant',
  },
  {
    id: '0cce4e25',
    store: 'hypermart',
    raw: { name: 'FIESTA Crispy bubble nugget 400gr', brand: 'FIESTA', unit: '400gr' },
    canonical: {
      name: 'FIESTA CHICKEN NUGGET CHEESY BOMBS PCK 400GR',
      brand: 'Fiesta',
      unit: '400 g',
    },
    rule: 'variant',
    finding: 'QA-06',
    note: 'variant',
  },
  {
    id: 'b36fd89c',
    store: 'hypermart',
    raw: { name: 'KAPAL API Coffee special bubuk 160gr', brand: 'KAPAL API', unit: '160gr' },
    canonical: {
      name: 'KAPAL API KOPI BUBUK SPECIAL PCK 150GR',
      brand: 'Kapal Api',
      unit: '150 gr',
    },
    rule: 'variant',
    finding: 'QA-06',
    note: 'size (160 vs 150)',
  },
  {
    id: '0ceba6dc',
    store: 'hypermart',
    raw: { name: 'INDOMIE Rasa soto mie 70gr, ayam bawang 69gr', brand: 'INDOMIE', unit: null },
    canonical: { name: 'Indomie Mi Instan Soto Mie 70 g', brand: null, unit: null },
    rule: 'bundle',
    finding: 'QA-06',
    note: 'multi→single',
  },
  {
    id: '552c32e2',
    store: 'indomaret',
    raw: {
      name: 'HIT Insektisida Spray 600/600+50ml klg semua varian',
      brand: 'HIT',
      unit: '600/600+50ml klg',
    },
    canonical: {
      name: 'HIT Insektisida Spray Lily/Orange/Pink Blossom 400/400+40ml klg',
      brand: 'HIT',
      unit: '400/400+40ml klg',
    },
    rule: 'family',
    finding: 'QA-06',
    note: 'size (600 vs 400) + family name',
  },
  {
    id: 'cf8e402b',
    store: 'indomaret',
    raw: {
      name: 'PROCLIN Penghilang Noda Baju Putih Dan Berwarna 400ml pch',
      brand: 'PROCLIN',
      unit: '400ml pch',
    },
    canonical: { name: 'Proclin Penghilang Noda Pakaian Refill 800 ml', brand: null, unit: null },
    rule: 'form',
    finding: 'QA-06',
    note: 'size/form (pouch vs refill)',
  },
  {
    id: '276cb468',
    store: 'indomaret',
    raw: { name: 'MAMY POKO Pants Standar M48/L42 bag', brand: 'MAMY POKO', unit: 'M48/L42' },
    canonical: { name: 'Mamy Poko Xtra Kering SJ M48, L42', brand: 'Mamy Poko', unit: 'M48, L42' },
    rule: 'variant',
    finding: 'QA-06',
    note: 'product line (Standar vs Xtra Kering)',
  },
  {
    id: '77efe4b5',
    store: 'indomaret',
    raw: { name: 'ULTRA Teh Kotak 300ml tpk semua varian', brand: 'ULTRA', unit: '300ml tpk' },
    canonical: { name: 'Ultra Teh Kotak, Lemon 300ml', brand: 'Ultra', unit: '300ml' },
    rule: 'family',
    finding: 'QA-06',
    note: 'multi-variant→single',
  },
  {
    id: 'ff9e12fe',
    store: 'yogya',
    raw: { name: 'MAKUKU Comfort Fit Pants Sj XL44', brand: 'MAKUKU', unit: null },
    canonical: { name: 'MAKUKU Comfort Fit Pants Sj M60, L54', brand: 'MAKUKU', unit: null },
    rule: 'variant',
    finding: 'QA-06',
    note: 'size code (XL44 vs M60/L54)',
  },
  {
    id: '7eb59b60',
    store: 'yogya',
    raw: { name: "SOSRO Teh celup 30's", brand: 'SOSRO', unit: "30's" },
    canonical: { name: 'SOSRO Teh Celup Hitam 50 Kantung Celup', brand: null, unit: null },
    rule: 'lexicon',
    finding: 'QA-06',
    note: 'variant (unqualified vs Hitam)',
  },
  {
    id: '8dddc551',
    store: 'yogya',
    raw: { name: 'ANGGUR Red Globe RRT', brand: null, unit: '100 g' },
    canonical: { name: 'ANGGUR RED GLOBE RRC', brand: null, unit: '100gr' },
    rule: 'origin',
    finding: 'QA-06',
    note: 'origin (RRT vs RRC)',
  },
  {
    id: '78c6d868',
    store: 'yogya',
    raw: { name: 'APEL Fuji RRT', brand: null, unit: '100 g' },
    canonical: { name: 'Apel Fuji RRC', brand: null, unit: '100gr' },
    rule: 'origin',
    finding: 'QA-06',
    note: 'origin (RRT vs RRC)',
  },
]

// The 6 catalogue wrong links — the QA report §Catalogue rows (catalog-evidence
// appendix); canonical names quoted from the appendix where the report spells
// them out, reconstructed from its wording otherwise (marked in the note).
const QA_CATALOG_LINKS: QaLink[] = [
  {
    id: 'astro-bimoli',
    store: 'astro',
    raw: { name: 'Bimoli Special Minyak Goreng Pouch', brand: null, unit: '2liter' },
    canonical: { name: 'Bimoli Minyak Goreng Pouch', brand: null, unit: '2liter' },
    rule: 'qualifier',
    finding: 'QA-10',
    note: 'Special→non-Special',
  },
  {
    id: 'alfamart-lux',
    store: 'alfamart',
    raw: {
      name: 'Lux Botanicals Sabun Mandi Cair Bright Bluebell 580 ml',
      brand: null,
      unit: null,
    },
    canonical: {
      name: 'Lux Botanicals Sabun Mandi Cair Soft Rose 580 ml',
      brand: null,
      unit: null,
    },
    rule: 'variant',
    finding: 'QA-10',
    note: 'flavour swap (0.9036)',
  },
  {
    id: 'lotte-okky',
    store: 'lotte-grosir',
    raw: { name: 'OKKY JELLY DRINK JAMBU 24X150 ML', brand: null, unit: null },
    canonical: { name: 'OKKY JELLY DRINK BLACKCRN 24X150ML', brand: null, unit: null },
    rule: 'variant',
    finding: 'QA-10',
    note: 'flavour swap (canonical name reconstructed from the appendix)',
  },
  {
    id: 'lotte-mybaby',
    store: 'lotte-grosir',
    raw: { name: 'MY BABY MINYAK TELON PLUS 60 ML/57ML', brand: null, unit: null },
    canonical: { name: 'Cap Lang Minyak Telon Lang Plus 60 ml', brand: null, unit: null },
    rule: 'variant',
    finding: 'QA-10',
    note: 'cross-brand (canonical per appendix)',
  },
  {
    id: 'tiptop-karaboga',
    store: 'tip-top',
    raw: { name: 'Karaboga Tepung Terigu Serbaguna 1kg', brand: null, unit: 'bks' },
    canonical: { name: 'MILA TEPUNG TERIGU 1 KG', brand: null, unit: null },
    rule: 'variant',
    finding: 'QA-10',
    note: 'cross-brand + the 11-16/11-17 determinism flip',
  },
  {
    id: 'tiptop-vaname',
    store: 'tip-top',
    raw: { name: 'Udang Vaname AK 70', brand: null, unit: null },
    canonical: { name: 'UDANG VANAME AK 60-70 PROMO BOX', brand: null, unit: null },
    rule: 'pack',
    finding: 'QA-10',
    note: 'price basis (per-100g vs per-box)',
  },
]

const QA_LINKS: QaLink[] = [...QA_OCR_LINKS, ...QA_CATALOG_LINKS]

function qaProduct(side: QaLink['raw'], store: string): ValidatedProduct {
  return {
    name: side.name,
    brand: side.brand,
    unit: side.unit,
    price: 20000,
    memberPrice: null,
    originalPrice: null,
    promo: null,
    period: null,
    ocrRawPrice: '20000',
    imageSource: `${store}-page-01.jpg`,
  }
}

/** The brand vocabulary runMatch would build for ONE seeded entry + item. */
function fixtureVocab(link: QaLink): BrandVocabulary {
  return buildBrandVocabulary([link.raw.brand, link.canonical.brand], Object.values(STORE_NAMES))
}

// ---------------------------------------------------------------------------
// Layer 1 — the battery labels every wrong link (the PR coverage table).
// ---------------------------------------------------------------------------

describe('QA-06/QA-10 identity battery — every reported wrong link is refused and labelled', () => {
  for (const link of QA_LINKS) {
    it(`${link.id} (${link.finding}, ${link.note}) → ${link.rule}`, () => {
      const verdict = identityGateVerdict(link.raw, link.canonical, CFG, fixtureVocab(link))
      expect(verdict).not.toBeNull()
      expect(verdict!.rule).toBe(link.rule)
    })
  }

  it('gates nothing when the battery is disabled', () => {
    const cfg: MatchGateConfig = { ...CFG, gates: allGates({ gate7Identity: false }) }
    const link = QA_LINKS[0]!
    expect(identityGateVerdict(link.raw, link.canonical, cfg, fixtureVocab(link))).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// Layer 1b — the battery stays silent on near-miss/correct shapes (the
// conservatism floor; several shapes are live matches from the existing
// matcher tests and the committed calibration corpus).
// ---------------------------------------------------------------------------

describe('QA-06 identity battery — conservatism (no fire on near-miss families)', () => {
  type Side = { name: string; brand: string | null; unit: string | null }
  const noFire: Array<[string, Side, Side]> = [
    // The committed matcher floor: "Indomie Goreng" auto-matches
    // "Indomie Goreng Spesial" (entry = the fuller founding name).
    [
      'unqualified item onto qualified entry',
      { name: 'Indomie Goreng', brand: 'Indomie', unit: '85 g' },
      { name: 'Indomie Goreng Spesial', brand: 'Indomie', unit: '85 g' },
    ],
    // One-sided raw variant words are the common longer-OCR-name shape.
    [
      'raw-only variant tokens',
      { name: 'Indomie Goreng Kuah', brand: 'Indomie', unit: '85 g' },
      { name: 'Indomie Goreng', brand: 'Indomie', unit: '85 g' },
    ],
    // Alfamart name-borne size vs the same structured size (#108 pair).
    [
      'name-borne size vs structured size',
      { name: 'FILMA Minyak Goreng Pouch 2 L', brand: null, unit: null },
      { name: 'FILMA Minyak Goreng Pouch', brand: null, unit: '2L' },
    ],
    // "Teh Kotak" carries kotak on BOTH sides — product name, not a carton.
    [
      'kotak symmetric product name',
      { name: 'Ultra Teh Kotak Lemon 300ml', brand: 'Ultra', unit: '300ml' },
      { name: 'ULTRA Teh Kotak 300ml tpk', brand: 'Ultra', unit: '300ml' },
    ],
    // PCK/pack symmetric on both sides (365/Fiesta listings).
    [
      'pck symmetric',
      { name: '365 CHICKEN NUGGET PCK 450GR', brand: '365', unit: '450 g' },
      { name: '365 CHICKEN NUGGET PCK 450GR', brand: '365', unit: 'PCK 450GR' },
    ],
    // Same qualifier on both sides (Special spelled the same way).
    [
      'qualifier symmetric',
      { name: 'KAPAL API KOPI BUBUK SPECIAL 160gr', brand: 'Kapal Api', unit: '160 g' },
      { name: 'Kapal Api Kopi Bubuk Special PCK 160GR', brand: 'Kapal Api', unit: '160 g' },
    ],
    // "&" in a product name is not a bundle (Downy, Pantene listings).
    [
      'ampersand product name',
      {
        name: 'Pantene Sampo Anti Ketombe & Rambut Rontok Botol 145 ml',
        brand: 'Pantene',
        unit: '145 ml',
      },
      { name: 'PANTENE SAMPO ANTI KETOMBE & RAMBUT RONTOK BOTOL', brand: 'Pantene', unit: '145ml' },
    ],
    // Bonus-pack size notation (HIT 600/600+50) is not a bundle list.
    [
      'bonus pack plus notation',
      { name: 'HIT Spray 600/600+50ml klg', brand: 'HIT', unit: '600/600+50ml klg' },
      { name: 'HIT Spray Fresh 600/600+50ml klg', brand: 'HIT', unit: '600/600+50ml klg' },
    ],
    // Identical listings stay clean end to end.
    [
      'identical listing',
      { name: 'ANGGUR Red Globe RRT', brand: null, unit: '100 g' },
      { name: 'ANGGUR RED GLOBE RRT', brand: null, unit: '100gr' },
    ],
    // The canonical entry is itself a comma list naming the same variant the
    // item carries — a one-sided subset stays with the verifier band, the
    // two-sided variant rule needs BOTH sides to differ.
    [
      'canonical comma list, item subset',
      { name: 'ENZIM PASTA GIGI FRESH MINT TUB 63GR', brand: 'Enzim', unit: '63 g' },
      {
        name: 'ENZIM PASTA GIGI FRESH MINT TUB 63GR, CLASSIC MILD TUB 124GR',
        brand: 'Enzim',
        unit: '63 g',
      },
    ],
    // Review A2: the same flexible pack spelled `bks`/`PCK` vs `Refill` — a
    // same-product packaging-word variance, not a pack contradiction (the
    // refill class IS the bag class; pouch-vs-bag keeps gating, Proclin).
    [
      'refill spelled bks vs Refill',
      { name: 'Sunlight Sabun Cuci Piring Jeruk Nipis 750ml bks', brand: null, unit: '750 ml' },
      { name: 'Sunlight Sabun Cuci Piring Jeruk Nipis Refill 750 ml', brand: null, unit: '750 ml' },
    ],
    [
      'refill spelled Refill vs PCK',
      { name: 'Rinso Detergent Bubuk Refill 770g', brand: 'Rinso', unit: '770 g' },
      { name: 'RINSO DETERGENT BUBUK PCK 770GR', brand: 'Rinso', unit: '770 g' },
    ],
    // Review A3a: a family raw name onto a canonical that is ITSELF a sized
    // variant list is the CORRECT resolution for an all-variants row — the
    // family rule is scoped to single-variant canonicals.
    [
      'family raw onto multi-variant-list canonical',
      { name: 'ULTRA Teh Kotak 300ml semua varian', brand: 'Ultra', unit: '300ml' },
      {
        name: 'Ultra Teh Kotak Lemon 300ml, Ultra Teh Kotak Original 300ml',
        brand: 'Ultra',
        unit: null,
      },
    ],
    // Review A3b: generic product words ("Mix", "all variant") are not family
    // declarations — a one-sided fuller-name difference is the variant/lexicon
    // rules' business, and `tanah` is not a variant word.
    [
      'generic mix marker, fuller canonical',
      { name: 'Kacang Mix 250g', brand: null, unit: '250 g' },
      { name: 'KACANG MIX KACANG TANAH 250g', brand: null, unit: '250 g' },
    ],
    [
      'selected-item marker, fuller canonical',
      { name: 'Zinc Shampoo 170ml', brand: 'Zinc', unit: '170 ml' },
      { name: 'ZINC SHAMPOO 170ML ALL VARIANT', brand: 'Zinc', unit: '170 ml' },
    ],
    // Review A5: 'per' is a unit-pricing word, not an origin code — a name
    // carrying it must not misfire the origin rule when the other side
    // carries a real code; otherwise the pair is the plain no-fire shape.
    [
      'standalone per is not an origin code',
      { name: 'ANGGUR Red Globe per kg', brand: null, unit: null },
      { name: 'ANGGUR RED GLOBE USA', brand: null, unit: null },
    ],
  ]
  for (const [label, raw, canonical] of noFire) {
    it(`does not fire: ${label}`, () => {
      const vocab = buildBrandVocabulary([raw.brand, canonical.brand], Object.values(STORE_NAMES))
      expect(identityGateVerdict(raw, canonical, CFG, vocab)).toBeNull()
    })
  }
})

// ---------------------------------------------------------------------------
// Layer 2 — end to end: runMatch never auto-accepts a wrong link.
// ---------------------------------------------------------------------------

function embedClient(vectors: Record<string, number[]>) {
  return fakeEmbeddingClient((request) => request.input.map((text) => vectors[text] ?? [1, 0]))
}

/** runMatch, awaited — the existing tests' idiom (Effect.runPromise). */
function run(
  items: MatchInputItem[],
  catalog: ReturnType<typeof emptyCatalog>,
  deps: MatchDeps,
  at = now
) {
  return Effect.runPromise(runMatch(items, catalog, emptyCache('test-embedding'), deps, at))
}

function depsFor(link: QaLink, vectors?: Record<string, number[]>): MatchDeps {
  return {
    cfg: CFG,
    embeddingModel: 'test-embedding',
    verifierModel: 'test-verifier',
    verifierRetries: 2,
    storeNames: STORE_NAMES,
    // Parallel vectors: pre-gates, the pair scores 1.0 (>= the 0.8 auto-match
    // cutoff) exactly like the QA sample's high-similarity wrong links.
    embedClient: embedClient(vectors ?? { [link.raw.name]: [1, 0], [link.canonical.name]: [1, 0] }),
    log: () => {},
  }
}

function seedCatalogFor(link: QaLink) {
  const catalog = emptyCatalog()
  const key = makeProductKey(link.canonical.name, link.canonical.brand, link.canonical.unit)
  catalog.entries[key] = {
    productKey: key,
    name: link.canonical.name,
    brand: link.canonical.brand,
    unit: link.canonical.unit,
    firstSeenAt: '2026-11-16T23:00:00Z',
    lastSeenAt: '2026-11-16T23:00:00Z',
    appearanceCount: 1,
    storesFound: [link.store],
    nameVariants: [link.canonical.name],
    lastStoreSlug: link.store,
    lastPrice: 21000,
    lastEffectiveUnitPrice: 21000,
  }
  return { catalog, key }
}

describe('QA-06/QA-10 — runMatch refuses every reported wrong link', () => {
  // Pairs whose SIZE evidence already hard-contradicts (gate 3/4 refuse with
  // no candidate): the pre-existing solo-founding path, no review record.
  // (Rinso/HIT's slash-form units read as fractional notation — no size
  // evidence at all — which is exactly why they published: the identity
  // gates are what refuse them now.)
  const PRE_EXISTING_SIZE_REFUSALS = new Set(['cf8e402b'])

  for (const link of QA_LINKS) {
    const preExisting = PRE_EXISTING_SIZE_REFUSALS.has(link.id)
    it(`${link.id} (${link.finding}, ${link.note}) never attaches to "${link.canonical.name}"`, async () => {
      const { catalog, key } = seedCatalogFor(link)
      const item: MatchInputItem = {
        storeSlug: link.store,
        product: qaProduct(link.raw, link.store),
      }
      const { outcomes, stats, reviewItems } = await run([item], catalog, depsFor(link))
      // Not auto-accepted: the wrong canonical keeps its own sighting only.
      expect(catalog.entries[key]!.appearanceCount).toBe(1)
      expect(catalog.entries[key]!.lastPrice).toBe(21000)
      expect(outcomes[0]!.productKey).not.toBe(key)
      expect(outcomes[0]!.matchMethod).toBe('solo')

      if (preExisting) {
        // Refused by the pre-existing size gates before any candidate: no
        // record, the gate counters stay at zero.
        expect(stats.identityGated).toBe(0)
        expect(reviewItems).toHaveLength(0)
      } else {
        // The identity battery refused the best candidate: one labelled
        // review record, the counter moves.
        expect(stats.identityGated).toBe(1)
        expect(reviewItems).toHaveLength(1)
        expect(reviewItems[0]).toMatchObject({
          reason: 'identity_gate',
          gateRule: link.rule,
          itemName: link.raw.name,
          entryProductKey: key,
          entryName: link.canonical.name,
          itemStore: link.store,
        })
      }
    })
  }
})

// ---------------------------------------------------------------------------
// QA-10 determinism — the Karaboga flip, at match time.
// ---------------------------------------------------------------------------

describe('QA-10 determinism — same raw name, different resolution than recent history', () => {
  const karabogaRaw = { name: 'Karaboga Tepung Terigu Serbaguna 1kg', brand: null, unit: 'bks' }
  const milaName = 'MILA TEPUNG TERIGU 1 KG'
  // The incident's 11-16 solo: the raw name's prior owner. The entry's own
  // name carries a founding-sighting misspelling (nameVariants accumulate
  // every raw spelling that attached), so gate 3's exact tier does NOT
  // short-circuit the sweep back onto it — the embedding tier decides, and
  // MILA wins it (the production flip).
  const karabogaEntryName = 'Karaboka Tepung Terigu Serbaguna 1kg'

  function incidentCatalog() {
    const catalog = emptyCatalog()
    const milaKey = makeProductKey(milaName, null, null)
    catalog.entries[milaKey] = {
      productKey: milaKey,
      name: milaName,
      brand: null,
      unit: null,
      firstSeenAt: '2026-11-10T23:00:00Z',
      lastSeenAt: '2026-11-10T23:00:00Z',
      appearanceCount: 2,
      storesFound: ['tip-top'],
      nameVariants: [milaName],
      lastStoreSlug: 'tip-top',
      lastPrice: 9475,
      lastEffectiveUnitPrice: 9475,
    }
    return { catalog, milaKey }
  }

  it('day 1 solos onto its own key; day 2 matching the other entry is a determinism flip', async () => {
    // Day 1: Tip Top's Karaboga row has no candidate — it founds its own key
    // (the 11-16 correct solo in the QA report).
    const day1Catalog = emptyCatalog()
    const day1Item: MatchInputItem = {
      storeSlug: 'tip-top',
      product: qaProduct(karabogaRaw, 'tip-top'),
    }
    const day1 = await run(
      [day1Item],
      day1Catalog,
      depsFor(QA_CATALOG_LINKS[4]!, { [karabogaRaw.name]: [1, 0] }),
      '2026-11-16T23:00:00Z'
    )
    const karabogaKey = day1.outcomes[0]!.productKey
    expect(day1.outcomes[0]).toMatchObject({ matchMethod: 'solo', isNew: true })
    // Day 1 founded the Karaboga entry holding the raw name.
    expect(day1Catalog.entries[karabogaKey]!.nameVariants).toContain(karabogaRaw.name)

    // Day 2 (11-17): the same raw name now sweeps against BOTH entries, and
    // MILA wins the sweep (the production embedding's 0.958-vs-own-label
    // shape — modelled by scoring MILA at 1.0 and the Karaboga entry lower).
    const { catalog, milaKey } = incidentCatalog()
    catalog.entries[karabogaKey] = {
      productKey: karabogaKey,
      name: karabogaEntryName,
      brand: null,
      unit: 'bks',
      firstSeenAt: '2026-11-16T23:00:00Z',
      lastSeenAt: '2026-11-16T23:00:00Z',
      appearanceCount: 1,
      storesFound: ['tip-top'],
      nameVariants: [karabogaRaw.name],
      lastStoreSlug: 'tip-top',
      lastPrice: 9475,
      lastEffectiveUnitPrice: 9475,
    }
    const day2 = await run(
      [{ storeSlug: 'tip-top', product: qaProduct(karabogaRaw, 'tip-top') }],
      catalog,
      depsFor(QA_CATALOG_LINKS[4]!, {
        // The item and its own prior entry share the lookup key (the entry
        // name IS the raw name), scoring 1.0; MILA scores the same 1.0 and
        // was inserted first, so it wins the tie — the production shape
        // where the semantic embedding pulled the row onto MILA.
        [karabogaRaw.name]: [1, 0],
        [milaName]: [1, 0],
      }),
      '2026-11-17T23:00:00Z'
    )
    // The flip is refused and the pair goes to review; the sighting
    // re-resolves deterministically onto the raw name's own key (the same
    // key day 1 founded).
    expect(day2.stats.determinismFlips).toBe(1)
    expect(day2.outcomes[0]!.productKey).toBe(karabogaKey)
    expect(day2.outcomes[0]!.matchMethod).toBe('solo')
    expect(day2.reviewItems).toHaveLength(1)
    expect(day2.reviewItems[0]).toMatchObject({
      reason: 'determinism',
      itemName: karabogaRaw.name,
      entryProductKey: milaKey,
      entryName: milaName,
    })
    // The wrong target keeps its own history untouched.
    expect(catalog.entries[milaKey]!.nameVariants).toEqual([milaName])
  })

  it('flags (without revoking) a flip that resolves through the canonical index', async () => {
    // §6.2: the index is the authoritative registry, so an index-resolved
    // flip keeps its resolution — but it must not be silent. The realistic
    // twin-key shape (the report's Anlene Gold 570/560g under two slugs):
    // the local entry holds the raw name under a DIFFERENT productKey than
    // the index's canonical product.
    const indexKey = makeProductKey('Indomie Goreng', 'Indomie', '85 g')
    const localKey = makeProductKey('Indomie Goreng', 'Indomie', '85g')
    const seeded = emptyCatalog()
    seeded.entries[localKey] = {
      productKey: localKey,
      name: 'Indomie Goreng',
      brand: 'Indomie',
      unit: '85g',
      firstSeenAt: '2026-11-16T23:00:00Z',
      lastSeenAt: '2026-11-16T23:00:00Z',
      appearanceCount: 1,
      storesFound: ['indomaret'],
      nameVariants: ['Indomie Goreng'],
      lastStoreSlug: 'indomaret',
      lastPrice: 3500,
      lastEffectiveUnitPrice: 3500,
    }
    const indexProduct = (): CanonicalProduct =>
      ({
        schemaVersion: 2,
        productKey: indexKey,
        canonicalName: 'Indomie Goreng',
        brand: 'Indomie',
        status: 'canonical',
        aliases: [],
        size: {
          quantity: 85,
          unit: 'g',
          packCount: 1,
          totalQuantity: 85,
          packaging: null,
          quantityMin: null,
          quantityMax: null,
        },
        createdAt: '2026-11-01T00:00:00Z',
        updatedAt: '2026-11-01T00:00:00Z',
      }) as unknown as CanonicalProduct
    const index: CanonicalIndex = {
      schemaVersion: 2,
      indexVersion: 42,
      generatedAt: '2026-11-05T22:55:00Z',
      products: [indexProduct()],
    }
    const { outcomes, stats, reviewItems } = await run(
      [
        {
          storeSlug: 'indomaret',
          product: qaProduct(
            { name: 'Indomie Goreng', brand: 'Indomie', unit: '85 g' },
            'indomaret'
          ),
        },
      ],
      seeded,
      {
        cfg: CFG,
        embeddingModel: 'test-embedding',
        verifierModel: 'test-verifier',
        verifierRetries: 2,
        storeNames: STORE_NAMES,
        indexLookup: buildIndexLookup(index),
        embedClient: embedClient({}),
        log: () => {},
      },
      now
    )
    // The index resolution STANDS (§6.2 authority) and the flip is flagged.
    expect(outcomes[0]!.indexMatch).toBe('canonical-name')
    expect(outcomes[0]!.productKey).toBe(indexKey)
    expect(stats.determinismFlips).toBe(1)
    expect(reviewItems).toHaveLength(1)
    expect(reviewItems[0]).toMatchObject({
      reason: 'determinism',
      itemName: 'Indomie Goreng',
      entryProductKey: localKey,
    })
  })

  it('review A1: a multi-owner raw name resolving onto an owner entry is NOT a flip', async () => {
    // The pre-gate matcher routinely left the same terse raw name on several
    // fuller entries ("Indomie Goreng" in both Spesial's and Kuah's
    // nameVariants). Resolving it onto whichever entry wins the sweep is
    // consistent with that history: keying the flip on productKey exclusion
    // alone refused the CORRECT match nightly, re-founded a third entry and
    // re-flagged determinism every run.
    const spesialKey = makeProductKey('Indomie Goreng Spesial', 'Indomie', '85 g')
    const kuahKey = makeProductKey('Indomie Goreng Kuah', 'Indomie', '85 g')
    const catalog = emptyCatalog()
    const ownerEntry = (key: string, name: string): CatalogEntry => ({
      productKey: key,
      name,
      brand: 'Indomie',
      unit: '85 g',
      firstSeenAt: '2026-11-10T23:00:00Z',
      lastSeenAt: '2026-11-10T23:00:00Z',
      appearanceCount: 3,
      storesFound: ['superindo'],
      nameVariants: [name, 'Indomie Goreng'],
      lastStoreSlug: 'superindo',
      // Same price as the incoming item (qaProduct's 20000) so gate 5 stays
      // out of the assertion — this test targets the determinism path only.
      lastPrice: 20000,
      lastEffectiveUnitPrice: 20000,
    })
    catalog.entries[spesialKey] = ownerEntry(spesialKey, 'Indomie Goreng Spesial')
    catalog.entries[kuahKey] = ownerEntry(kuahKey, 'Indomie Goreng Kuah')
    // Gate 4's best candidate IS the correct owner entry; the other owner is
    // sub-floor, so nothing is held for the verifier.
    const {
      outcomes,
      stats,
      reviewItems,
      catalog: after,
    } = await run(
      [
        {
          storeSlug: 'superindo',
          product: qaProduct(
            { name: 'Indomie Goreng', brand: 'Indomie', unit: '85 g' },
            'superindo'
          ),
        },
      ],
      catalog,
      {
        cfg: CFG,
        embeddingModel: 'test-embedding',
        verifierModel: 'test-verifier',
        verifierRetries: 2,
        storeNames: STORE_NAMES,
        embedClient: embedClient({
          'Indomie Goreng': [1, 0],
          'Indomie Goreng Spesial': [1, 0],
          'Indomie Goreng Kuah': [0.4, 0.9165],
        }),
        log: () => {},
      }
    )
    // The correct match stands: attached, no flip, no record, no third entry.
    expect(outcomes[0]!.productKey).toBe(spesialKey)
    expect(outcomes[0]!.matchMethod).toBe('embedding')
    expect(outcomes[0]!.isNew).toBe(false)
    expect(stats.determinismFlips).toBe(0)
    expect(stats.identityGated).toBe(0)
    expect(reviewItems).toHaveLength(0)
    expect(Object.keys(after.entries)).toHaveLength(2)
    expect(after.entries[spesialKey]!.appearanceCount).toBe(4)
  })

  it('review A1: the index path stops re-flagging once the canonical key owns the name', async () => {
    // Day 2 of the twin-key flip: both keys now hold the raw name locally.
    // The §6.2 resolution onto the canonical key is consistent with history —
    // the old twin must not re-flag it nightly.
    const indexKey = makeProductKey('Indomie Goreng', 'Indomie', '85 g')
    const localKey = makeProductKey('Indomie Goreng', 'Indomie', '85g')
    const seeded = emptyCatalog()
    for (const [key, unit] of [
      [indexKey, '85 g'],
      [localKey, '85g'],
    ] as const) {
      seeded.entries[key] = {
        productKey: key,
        name: 'Indomie Goreng',
        brand: 'Indomie',
        unit,
        firstSeenAt: '2026-11-16T23:00:00Z',
        lastSeenAt: '2026-11-16T23:00:00Z',
        appearanceCount: 1,
        storesFound: ['indomaret'],
        nameVariants: ['Indomie Goreng'],
        lastStoreSlug: 'indomaret',
        lastPrice: 3500,
        lastEffectiveUnitPrice: 3500,
      }
    }
    const index: CanonicalIndex = {
      schemaVersion: 2,
      indexVersion: 42,
      generatedAt: '2026-11-05T22:55:00Z',
      products: [
        {
          schemaVersion: 2,
          productKey: indexKey,
          canonicalName: 'Indomie Goreng',
          brand: 'Indomie',
          status: 'canonical',
          aliases: [],
          size: {
            quantity: 85,
            unit: 'g',
            packCount: 1,
            totalQuantity: 85,
            packaging: null,
            quantityMin: null,
            quantityMax: null,
          },
        } as unknown as CanonicalProduct,
      ],
    }
    const { outcomes, stats, reviewItems } = await run(
      [
        {
          storeSlug: 'indomaret',
          product: qaProduct(
            { name: 'Indomie Goreng', brand: 'Indomie', unit: '85 g' },
            'indomaret'
          ),
        },
      ],
      seeded,
      {
        cfg: CFG,
        embeddingModel: 'test-embedding',
        verifierModel: 'test-verifier',
        verifierRetries: 2,
        storeNames: STORE_NAMES,
        indexLookup: buildIndexLookup(index),
        embedClient: embedClient({}),
        log: () => {},
      }
    )
    expect(outcomes[0]!.indexMatch).toBe('canonical-name')
    expect(outcomes[0]!.productKey).toBe(indexKey)
    expect(stats.determinismFlips).toBe(0)
    expect(reviewItems).toHaveLength(0)
  })
})

// ---------------------------------------------------------------------------
// F7 — provisional sightings must surface.
// ---------------------------------------------------------------------------

function fakeIndexProduct(
  productKey: string,
  canonicalName: string,
  status: 'canonical' | 'provisional',
  brand: string | null = null
): CanonicalProduct {
  return {
    schemaVersion: 2,
    productKey,
    canonicalName,
    brand,
    status,
    aliases: [],
    size: {
      quantity: null,
      unit: null,
      packCount: null,
      totalQuantity: null,
      packaging: null,
      quantityMin: null,
      quantityMax: null,
    },
  } as unknown as CanonicalProduct
}

describe('F7 — provisional index matches surface in the review queue', () => {
  it('emits one provisional visibility record per sighting (the MERAH PUTIH/Promina class)', async () => {
    const key = makeProductKey('MERAH PUTIH Pouch 1.8Lt', null, '1.8 L')
    const index: CanonicalIndex = {
      schemaVersion: 2,
      indexVersion: 42,
      generatedAt: '2026-11-05T22:55:00Z',
      products: [fakeIndexProduct(key, 'MERAH PUTIH Pouch 1.8Lt', 'provisional')],
    }
    const { outcomes, stats, reviewItems } = await run(
      [
        {
          storeSlug: 'yogya',
          product: qaProduct(
            { name: 'MERAH PUTIH Pouch 1.8Lt', brand: null, unit: '1.8 L' },
            'yogya'
          ),
        },
      ],
      emptyCatalog(),
      {
        cfg: CFG,
        embeddingModel: 'test-embedding',
        verifierModel: 'test-verifier',
        verifierRetries: 2,
        storeNames: STORE_NAMES,
        indexLookup: buildIndexLookup(index),
        embedClient: embedClient({}),
        log: () => {},
      },
      now
    )
    expect(outcomes[0]!.provisional).toBe(true)
    expect(stats.provisionalMatches).toBe(1)
    expect(reviewItems).toHaveLength(1)
    expect(reviewItems[0]).toMatchObject({
      reason: 'provisional',
      provisional: true,
      itemName: 'MERAH PUTIH Pouch 1.8Lt',
      itemStore: 'yogya',
      entryName: 'MERAH PUTIH Pouch 1.8Lt',
    })
  })
})

// ---------------------------------------------------------------------------
// No-regression floor — the committed calibration pairs still auto-match.
// ---------------------------------------------------------------------------

describe('no-regression floor — committed sample pairs still auto-match after the gates', () => {
  // Real pairs from benchmarks/samples/embedding-{items,entries}.json (the
  // corpus behind the shipped 0.8 cutoff). The item's structured unit carries
  // the size its name prints; the entry is the founding row whose unit field
  // holds the same size — the shape the matcher actually sees.
  const FLOOR: Array<[string, string | null, string | null, string]> = [
    ['SunCo Minyak Goreng Pouch 2 L', null, '2 L', 'Sunco Minyak Goreng Pouch'],
    [
      'Rinso SensiFresh Detergen Bubuk Japanese Peach 1.2 kg',
      null,
      '1.2 kg',
      'Rinso SensiFresh Detergen Bubuk Japanese Peach',
    ],
    ['Mangga harum manis super', null, null, 'Mangga Harum Manis Super'],
    [
      'Garnier Men Acno Fight Pembersih Wajah Foam Scrub Anti Jerawat 100 ml',
      null,
      '100 ml',
      'Garnier Men Acno Fight Pembersih Wajah Foam Scrub Anti Jerawat',
    ],
    ['FILMA Minyak Goreng Pouch 2 L', null, '2 L', 'Filma Minyak Goreng Pouch'],
    [
      'SGM Eksplor 1+ IronC Susu Bubuk Pertumbuhan Anak Madu 150 g',
      null,
      '150 g',
      'SGM Eksplor 1+ IronC Susu Bubuk Pertumbuhan Anak Madu',
    ],
    [
      'Sunlight Sabun Cuci Piring Jeruk Nipis Refill 1500 g',
      null,
      '1500 g',
      'Sunlight Sabun Cuci Piring Jeruk Nipis Refill',
    ],
    [
      'Pantene Sampo Anti Ketombe & Rambut Rontok Botol 145 ml',
      null,
      '145 ml',
      'Pantene Sampo Anti Ketombe & Rambut Rontok Botol',
    ],
    [
      'Downy Pelembut & Pewangi Pakaian Sunrise Fresh 1.35 L',
      null,
      '1.35 L',
      'Downy Pelembut & Pewangi Pakaian Sunrise Fresh',
    ],
    ['Bimoli Minyak Goreng 2L pch', null, '2L', 'BIMOLI MINYAK GORENG PCH 2L'],
    // The QA report's own floor citation: Lifebuoy at 0.9868.
    [
      'LIFEBUOY BODY WASH PCH 800ML (JENIS TERTENTU)',
      null,
      '800 ml',
      'LIFEBUOY BODY WASH PCH 800ML (JENIS TERTENTU)',
    ],
  ]

  for (const [rawName, brand, unit, entryName] of FLOOR) {
    it(`"${rawName}" still resolves onto "${entryName}"`, async () => {
      const { catalog, key } = seedCatalogFor({
        id: 'floor',
        store: 'superindo',
        raw: { name: rawName, brand, unit },
        canonical: { name: entryName, brand: null, unit },
        rule: 'variant',
        finding: 'QA-06',
        note: 'floor',
      })
      const { outcomes, catalog: after } = await run(
        [
          {
            storeSlug: 'superindo',
            product: qaProduct({ name: rawName, brand, unit }, 'superindo'),
          },
        ],
        catalog,
        {
          cfg: CFG,
          embeddingModel: 'test-embedding',
          verifierModel: 'test-verifier',
          verifierRetries: 2,
          storeNames: STORE_NAMES,
          embedClient: embedClient({ [rawName]: [1, 0], [entryName]: [1, 0] }),
          log: () => {},
        },
        now
      )
      expect(outcomes[0]!.productKey).toBe(key)
      expect(outcomes[0]!.matchMethod).toBe('exact')
      expect(after.entries[key]!.appearanceCount).toBe(2)
    })
  }
})
