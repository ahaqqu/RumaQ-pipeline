// Canonical-index lookup + matcher integration (§6.2): canonical/provisional
// products are matchable, needs_review is visible-but-not-matchable, the
// approved-alias gate is off by default and only aliases join when on, and a
// provisional result is flagged on the outcome and on the review queue.

import { readFileSync } from 'node:fs'

import { describe, expect, it } from 'vite-plus/test'
import { Effect } from 'effect'
import type { CanonicalIndex, CanonicalProduct } from '@rumaq/contract'

import { aliasMatchingEnabled } from '../../src/config.js'
import { emptyCache } from '../../src/match/embedding.js'
import { buildIndexLookup, matchIndexProduct } from '../../src/match/index-match.js'
import { allGates, gate1Brand, type MatchGateConfig } from '../../src/match/gates.js'
import {
  emptyCatalog,
  runMatch,
  type Catalog,
  type MatchDeps,
  type MatchInputItem,
} from '../../src/match/matcher.js'
import type { ValidatedProduct } from '../../src/ocr/parse.js'
import { createModelChain } from '../../src/util/model-chain.js'

const FIXTURES = new URL('../../../../contract/fixtures/', import.meta.url)

function fixtureIndex(): CanonicalIndex {
  return JSON.parse(readFileSync(new URL('valid/canonical-index.json', FIXTURES), 'utf8'))
}

function baseProduct(): CanonicalProduct {
  return structuredClone(fixtureIndex().products[0]!)
}

function product(over: Partial<CanonicalProduct>): CanonicalProduct {
  return { ...baseProduct(), ...over }
}

function indexOf(products: CanonicalProduct[]): CanonicalIndex {
  return { schemaVersion: 2, indexVersion: 42, generatedAt: '2026-11-05T22:55:00Z', products }
}

describe('buildIndexLookup — matchable set', () => {
  it('indexes canonical and provisional products by normalized canonical name', () => {
    const lookup = buildIndexLookup(
      indexOf([
        product({ productKey: 'canonical-key', canonicalName: 'Filma Minyak Goreng Pouch 2 L' }),
        product({
          productKey: 'provisional-key',
          canonicalName: 'Indomie Goreng Special',
          status: 'provisional',
        }),
      ]),
      { aliasMatching: false }
    )
    // normalizeName strips unit-like tokens, so the size does not split names.
    expect(lookup.byNormalizedName.get('filma minyak goreng pouch')).toMatchObject({
      productKey: 'canonical-key',
      status: 'canonical',
      matchedBy: 'canonical-name',
    })
    expect(lookup.byNormalizedName.get('indomie goreng special')).toMatchObject({
      productKey: 'provisional-key',
      status: 'provisional',
      matchedBy: 'canonical-name',
    })
  })

  it('never matches a needs_review product, but still exposes its status', () => {
    const lookup = buildIndexLookup(
      indexOf([product({ productKey: 'review-key', status: 'needs_review' })]),
      { aliasMatching: true }
    )
    expect(lookup.byNormalizedName.size).toBe(0)
    expect(lookup.statusByProductKey.get('review-key')).toBe('needs_review')
  })

  it('drops an ambiguous normalized canonical name instead of guessing', () => {
    const lookup = buildIndexLookup(
      indexOf([
        product({ productKey: 'a-key', canonicalName: 'Same Name 1 L' }),
        product({
          productKey: 'b-key',
          canonicalName: 'Same Name 2 L',
          id: '0b6f6f0e-6e0e-4f0e-9a0e-000000000002',
        }),
      ]),
      { aliasMatching: false }
    )
    // Both normalize to "same name" — no lookup entry, and never a coin flip.
    expect(lookup.byNormalizedName.has('same name')).toBe(false)
  })
})

describe('buildIndexLookup — approved-alias gate', () => {
  const aliasName = 'FILMA MINYAK GORENG PCH 2L'
  const aliasProduct = () =>
    product({
      productKey: 'filma-key',
      canonicalName: 'Filma Minyak Goreng Pouch 2 Liter',
      aliases: [
        {
          name: aliasName,
          storeSlug: 'superindo',
          firstSeenAt: '2026-10-26T00:00:00Z',
          lastSeenAt: '2026-11-05T00:00:00Z',
          source: 'ocr',
        },
      ],
    })

  it('off: aliases never enter the lookup', () => {
    const lookup = buildIndexLookup(indexOf([aliasProduct()]), { aliasMatching: false })
    expect(lookup.byNormalizedName.has('filma minyak goreng pch')).toBe(false)
    expect(lookup.byNormalizedName.get('filma minyak goreng pouch')).toBeDefined()
  })

  it('on: an approved alias resolves to its product', () => {
    const lookup = buildIndexLookup(indexOf([aliasProduct()]), { aliasMatching: true })
    expect(lookup.byNormalizedName.get('filma minyak goreng pch')).toEqual({
      productKey: 'filma-key',
      status: 'canonical',
      matchedBy: 'alias',
      // The product's identity rides the target so the hit is gate-checked.
      canonicalName: 'Filma Minyak Goreng Pouch 2 Liter',
      brand: 'Filma',
      sizeUnit: '2000 ml',
    })
  })

  it('a canonical name always wins over another product’s alias', () => {
    const canonical = product({ productKey: 'canonical-key', canonicalName: aliasName })
    const aliased = aliasProduct()
    const lookup = buildIndexLookup(indexOf([canonical, aliased]), { aliasMatching: true })
    expect(lookup.byNormalizedName.get('filma minyak goreng pch')).toMatchObject({
      productKey: 'canonical-key',
      matchedBy: 'canonical-name',
    })
  })

  it('an alias on a needs_review product is not matchable', () => {
    const lookup = buildIndexLookup(indexOf([{ ...aliasProduct(), status: 'needs_review' }]), {
      aliasMatching: true,
    })
    expect(lookup.byNormalizedName.size).toBe(0)
  })

  it('parses the env gate strictly: only the exact value 1 enables it', () => {
    expect(aliasMatchingEnabled('1')).toBe(true)
    for (const off of ['0', 'true', 'yes', 'on', '', undefined]) {
      expect(aliasMatchingEnabled(off)).toBe(false)
    }
  })
})

// ---------------------------------------------------------------------------
// Matcher integration
// ---------------------------------------------------------------------------

const CFG: MatchGateConfig = {
  tokenJaccardMin: 0.3,
  embeddingAutoMatch: 0.85,
  embeddingAmbiguousLow: 0.55,
  unitTolerancePct: 15,
  priceRatioMax: 3.0,
  gates: allGates(),
}

function ocrProduct(over: Partial<ValidatedProduct> = {}): ValidatedProduct {
  return {
    name: 'Filma Minyak Goreng Pouch 2 L',
    brand: null,
    unit: '2 L',
    price: 34500,
    originalPrice: null,
    promo: null,
    period: null,
    ocrRawPrice: '34500',
    imageSource: 'page-1.jpg',
    ...over,
  }
}

function deps(indexLookup?: MatchDeps['indexLookup']): MatchDeps {
  return {
    cfg: CFG,
    embeddingModel: 'test-embedding',
    verifierChain: createModelChain(['test-verifier']),
    verifierRetries: 1,
    storeNames: { superindo: 'Superindo' },
    indexLookup,
    log: () => {},
  }
}

function item(productValue: ValidatedProduct, storeSlug = 'superindo'): MatchInputItem {
  return { storeSlug, product: productValue }
}

function run(items: MatchInputItem[], d: MatchDeps, catalog: Catalog = emptyCatalog()) {
  return Effect.runPromise(
    runMatch(items, catalog, emptyCache('test-embedding'), d, '2026-11-05T23:00:00Z')
  )
}

function aliasOnlyIndex(aliasMatching: boolean) {
  const lookup = buildIndexLookup(
    indexOf([
      product({
        productKey: 'filma-key',
        canonicalName: 'Filma Minyak Goreng Pouch 2 Liter',
        aliases: [
          {
            name: 'FILMA MINYAK GORENG PCH 2L',
            storeSlug: 'superindo',
            firstSeenAt: '2026-10-26T00:00:00Z',
            lastSeenAt: '2026-11-05T00:00:00Z',
            source: 'ocr',
          },
        ],
      }),
    ]),
    { aliasMatching }
  )
  return lookup
}

describe('runMatch — canonical-index resolution', () => {
  it('resolves an exact normalized canonical name before the local matcher', async () => {
    const lookup = buildIndexLookup(
      indexOf([
        product({ productKey: 'filma-key', canonicalName: 'Filma Minyak Goreng Pouch 2 L' }),
      ]),
      { aliasMatching: false }
    )
    const { outcomes, stats, catalog } = await run([item(ocrProduct())], deps(lookup))
    expect(outcomes[0]).toMatchObject({
      productKey: 'filma-key',
      matchMethod: 'exact',
      matchConfidence: 1,
      isNew: false,
      indexMatch: 'canonical-name',
    })
    expect(outcomes[0]!.provisional).toBeUndefined()
    expect(stats.indexMatches).toBe(1)
    expect(stats.exact).toBe(1)
    // The hit still feeds the local catalog so later local-only items can
    // cross-match the product in the same run.
    expect(catalog.entries['filma-key']).toBeDefined()
  })

  it('ignores aliases when the gate is off and matches them when on', async () => {
    const off = await run(
      [item(ocrProduct({ name: 'FILMA MINYAK GORENG PCH 2L' }))],
      deps(aliasOnlyIndex(false))
    )
    expect(off.outcomes[0]!.indexMatch).toBeUndefined()
    expect(off.outcomes[0]!.matchMethod).toBe('solo')
    expect(off.outcomes[0]!.productKey).not.toBe('filma-key')

    const on = await run(
      [item(ocrProduct({ name: 'FILMA MINYAK GORENG PCH 2L' }))],
      deps(aliasOnlyIndex(true))
    )
    expect(on.outcomes[0]).toMatchObject({
      productKey: 'filma-key',
      matchMethod: 'exact',
      indexMatch: 'alias',
    })
    expect(on.stats.aliasMatches).toBe(1)
    expect(on.stats.indexMatches).toBe(1)
  })

  it('never resolves a needs_review product, even with an exact name', async () => {
    const lookup = buildIndexLookup(
      indexOf([
        product({
          productKey: 'review-key',
          canonicalName: 'Filma Minyak Goreng Pouch 2 L',
          status: 'needs_review',
        }),
      ]),
      { aliasMatching: true }
    )
    const { outcomes, stats } = await run([item(ocrProduct())], deps(lookup))
    expect(outcomes[0]!.indexMatch).toBeUndefined()
    expect(outcomes[0]!.matchMethod).toBe('solo')
    expect(stats.indexMatches).toBe(0)
  })
})

describe('runMatch — provisional visibility', () => {
  it('flags an index-resolved provisional product on the outcome and stats', async () => {
    const lookup = buildIndexLookup(
      indexOf([
        product({
          productKey: 'filma-key',
          canonicalName: 'Filma Minyak Goreng Pouch 2 L',
          status: 'provisional',
        }),
      ]),
      { aliasMatching: false }
    )
    const { outcomes, stats } = await run([item(ocrProduct())], deps(lookup))
    expect(outcomes[0]!.provisional).toBe(true)
    expect(stats.provisionalMatches).toBe(1)
  })

  it('flags a local match whose derived productKey is provisional in the index', async () => {
    // The local matcher founds its own key (name/brand/unit), while the index
    // knows that same key as provisional — the backend product is the same.
    const lookup = buildIndexLookup(
      indexOf([
        product({
          productKey: 'indomie-goreng--indomie--85-g',
          canonicalName: 'Indomie Mi Goreng',
          status: 'provisional',
        }),
      ]),
      { aliasMatching: false }
    )
    const { outcomes, stats } = await run(
      [item(ocrProduct({ name: 'Indomie Goreng', brand: 'Indomie', unit: '85 g', price: 3500 }))],
      deps(lookup)
    )
    expect(outcomes[0]!.indexMatch).toBeUndefined()
    expect(outcomes[0]!.productKey).toBe('indomie-goreng--indomie--85-g')
    expect(outcomes[0]!.provisional).toBe(true)
    expect(stats.provisionalMatches).toBe(1)
  })

  it('marks the review-queue entry provisional when the flagged product is provisional', async () => {
    const key = 'indomie-goreng--indomie--85-g'
    const seededCatalog: Catalog = {
      entries: {
        [key]: {
          productKey: key,
          name: 'Indomie Goreng',
          brand: 'Indomie',
          unit: '85 g',
          firstSeenAt: '2026-10-25T23:00:00Z',
          lastSeenAt: '2026-10-25T23:00:00Z',
          appearanceCount: 1,
          storesFound: ['superindo'],
          nameVariants: ['Indomie Goreng'],
          lastStoreSlug: 'superindo',
          lastPrice: 3500,
          lastEffectiveUnitPrice: 3500,
        },
      },
    }
    const lookup = buildIndexLookup(
      indexOf([
        product({ productKey: key, canonicalName: 'Indomie Mi Goreng', status: 'provisional' }),
      ]),
      { aliasMatching: false }
    )
    const { reviewItems, outcomes } = await run(
      [item(ocrProduct({ name: 'Indomie Goreng', brand: 'Indomie', unit: '85 g', price: 30000 }))],
      deps(lookup),
      seededCatalog
    )
    expect(outcomes[0]!.provisional).toBe(true)
    expect(reviewItems).toHaveLength(1)
    expect(reviewItems[0]).toMatchObject({
      entryProductKey: key,
      reason: 'price_ratio',
      provisional: true,
    })
  })
})

describe('runMatch — behavior is unchanged without an index', () => {
  it('sweeps locally exactly as before when no lookup is supplied', async () => {
    const { outcomes, stats } = await run(
      [item(ocrProduct({ name: 'Gula Pasir', unit: '1 kg' }))],
      deps()
    )
    expect(outcomes[0]!.matchMethod).toBe('solo')
    expect(outcomes[0]!.productKey).toBe('gula-pasir----1-kg')
    expect(stats.indexMatches).toBe(0)
    expect(stats.provisionalMatches).toBe(0)
  })
})

describe('matchIndexProduct — the name key strips size, so the size is checked', () => {
  function berasIndex(over: Partial<CanonicalProduct> = {}): CanonicalIndex {
    return indexOf([
      product({
        productKey: 'beras-ramos--ramos--5-kg',
        canonicalName: 'Beras Ramos 5 kg',
        brand: 'Ramos',
        size: {
          quantity: 5000,
          unit: 'g',
          packCount: 1,
          totalQuantity: 5000,
          packaging: null,
          quantityMin: null,
          quantityMax: null,
        },
        ...over,
      }),
    ])
  }

  it('resolves a compatible size and refuses a different one', () => {
    const lookup = buildIndexLookup(berasIndex(), { aliasMatching: false })
    expect(
      matchIndexProduct(lookup, { name: 'Beras Ramos 5 kg', unit: '5 kg' }, CFG)
    ).toMatchObject({
      productKey: 'beras-ramos--ramos--5-kg',
      sizeUnit: '5000 g',
    })
    // normalizeName('Beras Ramos 10 kg') === 'beras ramos' — the key alone
    // cannot tell the sizes apart; the unit check must.
    expect(matchIndexProduct(lookup, { name: 'Beras Ramos 10 kg', unit: '10 kg' }, CFG)).toBeNull()
  })

  it('stays lenient with no size evidence on either side', () => {
    // The row has no size columns and the canonical name carries no size
    // token: nothing to check, exactly like an unknown unit in the gates.
    const noSize = buildIndexLookup(
      indexOf([product({ productKey: 'mi-key', canonicalName: 'Indomie Mi Goreng', size: null })]),
      { aliasMatching: false }
    )
    expect(
      matchIndexProduct(noSize, { name: 'Indomie Mi Goreng', unit: '85 g' }, CFG)
    ).toMatchObject({
      productKey: 'mi-key',
      sizeUnit: null,
    })
    // …and the item carrying no unit never fails the check.
    const sized = buildIndexLookup(berasIndex(), { aliasMatching: false })
    expect(matchIndexProduct(sized, { name: 'Beras Ramos 5 kg', unit: null }, CFG)).toMatchObject({
      productKey: 'beras-ramos--ramos--5-kg',
    })
  })

  it('falls back to the size in the canonical name when the row has none', () => {
    const lookup = buildIndexLookup(berasIndex({ size: null }), { aliasMatching: false })
    expect(lookup.byNormalizedName.get('beras ramos')!.sizeUnit).toBe('5000 g')
    expect(matchIndexProduct(lookup, { name: 'Beras Ramos 10 kg', unit: '10 kg' }, CFG)).toBeNull()
    expect(
      matchIndexProduct(lookup, { name: 'Beras Ramos 5 kg', unit: '5 kg' }, CFG)
    ).not.toBeNull()
  })

  it('an incompatible size founds a new product instead of a wrong match', async () => {
    const lookup = buildIndexLookup(berasIndex(), { aliasMatching: false })
    const { outcomes, stats } = await run(
      [
        item(
          ocrProduct({ name: 'Beras Ramos 10 kg', brand: 'Ramos', unit: '10 kg', price: 150000 })
        ),
      ],
      deps(lookup)
    )
    expect(outcomes[0]!.indexMatch).toBeUndefined()
    expect(outcomes[0]!.productKey).toBe('beras-ramos-10-kg--ramos--10-kg')
    expect(outcomes[0]!.matchMethod).toBe('solo')
    expect(stats.indexMatches).toBe(0)
  })

  it('applies gate 1 to the hit: a known brand that contradicts the canonical one refuses', () => {
    const lookup = buildIndexLookup(berasIndex(), { aliasMatching: false })
    const item = { name: 'Beras Ramos 5 kg', brand: 'Sania', unit: '5 kg' }
    // The local tier refuses this pair (gate 1), so the index tier must too.
    expect(gate1Brand(item, { brand: 'Ramos' }, CFG)).toBe('skip')
    expect(matchIndexProduct(lookup, item, CFG)).toBeNull()
    // Same brand, or no brand evidence on either side: the hit stands.
    expect(matchIndexProduct(lookup, { ...item, brand: 'Ramos' }, CFG)).not.toBeNull()
    expect(matchIndexProduct(lookup, { ...item, brand: null }, CFG)).not.toBeNull()
  })

  it('an unknown brand on the canonical row stays lenient', () => {
    const lookup = buildIndexLookup(berasIndex({ brand: null }), { aliasMatching: false })
    expect(
      matchIndexProduct(lookup, { name: 'Beras Ramos 5 kg', brand: 'Sania', unit: '5 kg' }, CFG)
    ).not.toBeNull()
  })

  it('a brand mismatch founds a new product instead of a wrong match', async () => {
    const lookup = buildIndexLookup(berasIndex(), { aliasMatching: false })
    const { outcomes, stats } = await run(
      [item(ocrProduct({ name: 'Beras Ramos 5 kg', brand: 'Sania', unit: '5 kg', price: 80000 }))],
      deps(lookup)
    )
    expect(outcomes[0]!.indexMatch).toBeUndefined()
    expect(outcomes[0]!.productKey).toBe('beras-ramos-5-kg--sania--5-kg')
    expect(stats.indexMatches).toBe(0)
  })

  it('reads the unit tolerance from the gate config, not a copied default', () => {
    const lookup = buildIndexLookup(berasIndex(), { aliasMatching: false })
    // 5.2 kg vs 5000 g is 4% off: inside 15%, outside a 0% tolerance.
    const item = { name: 'Beras Ramos 5 kg', unit: '5.2 kg' }
    expect(matchIndexProduct(lookup, item, CFG)).not.toBeNull()
    expect(matchIndexProduct(lookup, item, { ...CFG, unitTolerancePct: 0 })).toBeNull()
  })

  it('a size row without a unit is no evidence, never a made-up unit', () => {
    // `unit` is nullish in the schema, so it can be absent as well as null.
    const absent = { quantity: 5000 } as unknown as CanonicalProduct['size']
    const lookup = buildIndexLookup(berasIndex({ size: absent, canonicalName: 'Beras Ramos' }), {
      aliasMatching: false,
    })
    expect(lookup.byNormalizedName.get('beras ramos')!.sizeUnit).toBeNull()
    // …and a name that does carry the size still provides it.
    const named = buildIndexLookup(berasIndex({ size: absent }), { aliasMatching: false })
    expect(named.byNormalizedName.get('beras ramos')!.sizeUnit).toBe('5000 g')
  })
})
