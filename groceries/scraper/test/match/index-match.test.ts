// Canonical-index lookup + matcher integration (§6.2/§6.4): canonical and
// provisional products are matchable, needs_review is visible but not
// matchable, approved aliases always join the lookup (no env gate), a
// provisional result is flagged on the outcome and the review queue, and the
// lookup key is the normalized name PLUS the normalized size tuple (unit
// conversion, ranges, pack counts) so size families resolve without ever
// guessing a size.

import { readFileSync } from 'node:fs'

import { describe, expect, it } from 'vite-plus/test'
import { Effect } from 'effect'
import type { CanonicalIndex, CanonicalProduct, ProductSize } from '@rumaq/contract'

import { EMBEDDING_AMBIGUOUS_LOW, EMBEDDING_AUTO_MATCH } from '../../src/config.js'
import { emptyCache } from '../../src/match/embedding-cache.js'
import { allGates, gate1Brand, type MatchGateConfig } from '../../src/match/gates.js'
import { buildIndexLookup, matchIndexProduct } from '../../src/match/index-match.js'
import { parseUnitToBase } from '../../src/match/normalize.js'
import {
  emptyCatalog,
  runMatch,
  type Catalog,
  type MatchDeps,
  type MatchInputItem,
} from '../../src/match/matcher.js'
import type { ValidatedProduct } from '../../src/ocr/parse.js'
import { fakeEmbeddingClient } from '../helpers.js'

const FIXTURES = new URL('../../../../contract/fixtures/', import.meta.url)

function fixtureIndex(): CanonicalIndex {
  return JSON.parse(readFileSync(new URL('valid/canonical-index.json', FIXTURES), 'utf8'))
}

function baseProduct(): CanonicalProduct {
  return structuredClone(fixtureIndex().products[0]!)
}

// The vendored fixture's product already carries one approved alias; these
// tests are about the canonical tiers, so the helper drops it unless a test
// passes its own `aliases` (aliasProduct below does exactly that).
function product(over: Partial<CanonicalProduct>): CanonicalProduct {
  return { ...baseProduct(), aliases: [], ...over }
}

function sizeOf(over: Partial<ProductSize> = {}): ProductSize {
  return {
    quantity: null,
    unit: null,
    packCount: null,
    totalQuantity: null,
    packaging: null,
    quantityMin: null,
    quantityMax: null,
    ...over,
  }
}

function indexOf(products: CanonicalProduct[]): CanonicalIndex {
  return { schemaVersion: 2, indexVersion: 42, generatedAt: '2026-11-05T22:55:00Z', products }
}

/** One fixed-size rice product, e.g. "Beras Ramos 5 kg". */
function berasProduct(productKey: string, grams: number): CanonicalProduct {
  return product({
    productKey,
    canonicalName: `Beras Ramos ${grams / 1000} kg`,
    brand: 'Ramos',
    size: sizeOf({ quantity: grams, unit: 'g', packCount: 1, totalQuantity: grams }),
    aliases: [],
  })
}

function berasIndex(...grams: number[]): CanonicalIndex {
  return indexOf(
    grams.map((value) => berasProduct(`beras-ramos--ramos--${value / 1000}-kg`, value))
  )
}

describe('buildIndexLookup — matchable set', () => {
  it('indexes canonical and provisional products by normalized name and size', () => {
    const lookup = buildIndexLookup(
      indexOf([
        product({ productKey: 'canonical-key', canonicalName: 'Filma Minyak Goreng Pouch 2 L' }),
        product({
          productKey: 'provisional-key',
          canonicalName: 'Indomie Goreng Special',
          status: 'provisional',
          size: sizeOf({ quantity: 85, unit: 'g', packCount: 1, totalQuantity: 85 }),
        }),
      ])
    )
    // The name is size-stripped, so it keys the stripped tier…
    expect(lookup.byStrippedName.get('filma minyak goreng pouch')).toMatchObject({
      productKey: 'canonical-key',
      status: 'canonical',
      matchedBy: 'canonical-name',
    })
    // …and the exact tier carries the normalized size tuple.
    expect(
      matchIndexProduct(lookup, { name: 'Filma Minyak Goreng Pouch 2 L', unit: '2000 ml' }, CFG)
    ).toMatchObject({ productKey: 'canonical-key' })
    expect(lookup.byStrippedName.get('indomie goreng special')).toMatchObject({
      productKey: 'provisional-key',
      status: 'provisional',
      matchedBy: 'canonical-name',
      size: { type: 'weight', perPack: 85, packCount: 1, min: null, max: null },
    })
    expect(lookup.stats).toMatchObject({
      products: 2,
      matchable: 2,
      names: 2,
      exactSizeKeys: 2,
      uniqueNames: 2,
      ambiguousNames: 0,
    })
  })

  it('never matches a needs_review product, but still exposes its status', () => {
    const lookup = buildIndexLookup(
      indexOf([product({ productKey: 'review-key', status: 'needs_review' })])
    )
    expect(lookup.byStrippedName.size).toBe(0)
    expect(lookup.byExactSizeKey.size).toBe(0)
    expect(lookup.byRangeName.size).toBe(0)
    expect(lookup.statusByProductKey.get('review-key')).toBe('needs_review')
  })

  it('keeps a size family out of the stripped tier but resolves each exact size', () => {
    const lookup = buildIndexLookup(berasIndex(5000, 10000))
    // Both products normalize to "beras ramos": the stripped tier is
    // ambiguous, while the exact size keys keep the family resolvable.
    expect(lookup.byStrippedName.has('beras ramos')).toBe(false)
    expect(lookup.byExactSizeKey.size).toBe(2)
    expect(lookup.stats).toMatchObject({ ambiguousNames: 1, uniqueNames: 0, ambiguousKeys: 1 })
    expect(
      matchIndexProduct(lookup, { name: 'Beras Ramos 5 kg', unit: '5 kg' }, CFG)
    ).toMatchObject({ productKey: 'beras-ramos--ramos--5-kg' })
    expect(
      matchIndexProduct(lookup, { name: 'Beras Ramos 10 kg', unit: '10 kg' }, CFG)
    ).toMatchObject({ productKey: 'beras-ramos--ramos--10-kg' })
  })

  it('drops an exact key claimed by two products instead of guessing', () => {
    const lookup = buildIndexLookup(
      indexOf([
        berasProduct('a-key', 5000),
        { ...berasProduct('b-key', 5000), canonicalName: 'Beras Ramos 5 kg' },
      ])
    )
    expect(lookup.byExactSizeKey.size).toBe(0)
    expect(lookup.stats.ambiguousSizeKeys).toBe(1)
    // The shared stripped name is a family too, so the derived total counts
    // both drops.
    expect(lookup.stats.ambiguousKeys).toBe(2)
    expect(matchIndexProduct(lookup, { name: 'Beras Ramos 5 kg', unit: '5 kg' }, CFG)).toBeNull()
  })

  it('logs honest coverage counters in the existing line shape', () => {
    const lines: string[] = []
    buildIndexLookup(berasIndex(5000, 10000), { log: (message) => lines.push(message) })
    expect(lines[0]).toMatch(
      /^\[index\] v42: 2 product\(s\), 2 matchable, 1 lookup name\(s\), 2 exact-size key\(s\), 0 range name\(s\), 0 unique name\(s\), 0 approved alias key\(s\), 1 ambiguous key\(s\) dropped$/
    )
  })
})

describe('buildIndexLookup — approved aliases', () => {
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

  it('an approved alias resolves to its product with the same size rules', () => {
    const lookup = buildIndexLookup(indexOf([aliasProduct()]))
    expect(lookup.byStrippedName.get('filma minyak goreng pch')).toEqual({
      productKey: 'filma-key',
      status: 'canonical',
      matchedBy: 'alias',
      // The product's identity rides the target so the hit is gate-checked.
      canonicalName: 'Filma Minyak Goreng Pouch 2 Liter',
      brand: 'Filma',
      size: { type: 'volume', perPack: 2000, packCount: 1, min: null, max: null },
    })
    // Same size (2 L / 2000 ml) resolves; a different size never does.
    expect(matchIndexProduct(lookup, { name: aliasName, unit: '2 L' }, CFG)).toMatchObject({
      productKey: 'filma-key',
      matchedBy: 'alias',
    })
    expect(matchIndexProduct(lookup, { name: aliasName, unit: '5 L' }, CFG)).toBeNull()
    expect(lookup.stats).toMatchObject({ aliasNames: 1, exactSizeKeys: 2, names: 2 })
  })

  it('a canonical name always wins over another product’s alias', () => {
    // The canonical product carries no aliases of its own, so only the other
    // product claims this name as an alias: this is precedence, not a
    // cross-product alias collision.
    const canonical = product({
      productKey: 'canonical-key',
      canonicalName: aliasName,
      aliases: [],
    })
    const aliased = aliasProduct()
    const lookup = buildIndexLookup(indexOf([canonical, aliased]))
    expect(lookup.stats).toMatchObject({ aliasNames: 0, ambiguousAliasNames: 0 })
    expect(lookup.byStrippedName.get('filma minyak goreng pch')).toMatchObject({
      productKey: 'canonical-key',
      matchedBy: 'canonical-name',
    })
    expect(matchIndexProduct(lookup, { name: aliasName, unit: '2 L' }, CFG)).toMatchObject({
      productKey: 'canonical-key',
    })
  })

  it('drops a cross-product alias collision instead of picking a winner', () => {
    const approved = (name: string) => ({
      name,
      storeSlug: 'superindo',
      firstSeenAt: '2026-10-26T00:00:00Z',
      lastSeenAt: '2026-11-05T00:00:00Z',
      source: 'ocr' as const,
    })
    const lookup = buildIndexLookup(
      indexOf([
        product({
          productKey: 'a-key',
          canonicalName: 'A Product 1 L',
          aliases: [approved('SHARED ALIAS 1L')],
        }),
        product({
          id: '0b6f6f0e-6e0e-4f0e-9a0e-000000000002',
          productKey: 'b-key',
          canonicalName: 'B Product 1 L',
          aliases: [approved('SHARED ALIAS 1L')],
        }),
      ])
    )
    expect(lookup.stats).toMatchObject({
      aliasNames: 0,
      ambiguousAliasNames: 1,
      ambiguousKeys: 1,
    })
    expect(lookup.byStrippedName.has('shared alias')).toBe(false)
    expect(matchIndexProduct(lookup, { name: 'SHARED ALIAS 1L', unit: '1 L' }, CFG)).toBeNull()
  })

  it('an alias on a needs_review product is not matchable', () => {
    const lookup = buildIndexLookup(indexOf([{ ...aliasProduct(), status: 'needs_review' }]))
    expect(lookup.byStrippedName.size).toBe(0)
    expect(lookup.byExactSizeKey.size).toBe(0)
  })
})

// ---------------------------------------------------------------------------
// Matcher integration
// ---------------------------------------------------------------------------

const CFG: MatchGateConfig = {
  tokenJaccardMin: 0.3,
  // The shipped pair (config.ts), so no matcher fixture runs a stale cutoff.
  embeddingAutoMatch: EMBEDDING_AUTO_MATCH,
  embeddingAmbiguousLow: EMBEDDING_AMBIGUOUS_LOW,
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
    verifierModel: 'test-verifier',
    verifierRetries: 1,
    storeNames: { superindo: 'Superindo' },
    // Matching requires embeddings for any item the index does not resolve
    // (there is no exact-only fallback). These scenarios either resolve via
    // the index or found new entries against an empty catalog, so a stable
    // parallel vector is enough.
    embedClient: fakeEmbeddingClient((request) => request.input.map(() => [1, 0])),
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

function aliasOnlyIndex() {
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
    ])
  )
  return lookup
}

describe('runMatch — canonical-index resolution', () => {
  it('resolves an exact normalized canonical name before the local matcher', async () => {
    const lookup = buildIndexLookup(
      indexOf([
        product({ productKey: 'filma-key', canonicalName: 'Filma Minyak Goreng Pouch 2 L' }),
      ])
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

  it('makes no embedding call when every item resolves through the index', async () => {
    // The only legitimate no-embedding path: nothing is unresolved, so the
    // sweep needs no vectors. A regression here would abort an index-only run
    // on an exhausted embedding quota it never needed.
    let embedCalls = 0
    const lookup = buildIndexLookup(
      indexOf([
        product({ productKey: 'filma-key', canonicalName: 'Filma Minyak Goreng Pouch 2 L' }),
      ])
    )
    const { outcomes, stats } = await run([item(ocrProduct())], {
      ...deps(lookup),
      embedClient: fakeEmbeddingClient(() => {
        embedCalls++
        throw new Error('embedding called for an index-resolved sweep')
      }),
    })
    expect(outcomes[0]).toMatchObject({ productKey: 'filma-key', indexMatch: 'canonical-name' })
    expect(stats.indexMatches).toBe(1)
    expect(embedCalls).toBe(0)
  })

  it('resolves an approved alias on every run — no env gate', async () => {
    const { outcomes, stats } = await run(
      [item(ocrProduct({ name: 'FILMA MINYAK GORENG PCH 2L' }))],
      deps(aliasOnlyIndex())
    )
    expect(outcomes[0]).toMatchObject({
      productKey: 'filma-key',
      matchMethod: 'exact',
      indexMatch: 'alias',
    })
    expect(stats.aliasMatches).toBe(1)
    expect(stats.indexMatches).toBe(1)
  })

  it('never resolves a needs_review product, even with an exact name', async () => {
    const lookup = buildIndexLookup(
      indexOf([
        product({
          productKey: 'review-key',
          canonicalName: 'Filma Minyak Goreng Pouch 2 L',
          status: 'needs_review',
        }),
      ])
    )
    const { outcomes, stats } = await run([item(ocrProduct())], deps(lookup))
    expect(outcomes[0]!.indexMatch).toBeUndefined()
    expect(outcomes[0]!.matchMethod).toBe('solo')
    expect(stats.indexMatches).toBe(0)
  })
})

describe('runMatch — size families resolve through the index', () => {
  it('resolves the 10 kg item to the 10 kg product, not the 5 kg one', async () => {
    const lookup = buildIndexLookup(berasIndex(5000, 10000))
    const { outcomes, stats } = await run(
      [
        item(
          ocrProduct({ name: 'Beras Ramos 10 kg', brand: 'Ramos', unit: '10 kg', price: 150000 })
        ),
      ],
      deps(lookup)
    )
    expect(outcomes[0]).toMatchObject({
      productKey: 'beras-ramos--ramos--10-kg',
      indexMatch: 'canonical-name',
      matchMethod: 'exact',
    })
    expect(stats.indexMatches).toBe(1)
  })

  it('leaves a size-mismatched item to the local matcher (never the wrong size)', async () => {
    const lookup = buildIndexLookup(berasIndex(5000))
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
    expect(stats.indexMatches).toBe(0)
  })

  it('does not use a non-unique stripped name for an item with no size', async () => {
    const lookup = buildIndexLookup(berasIndex(5000, 10000))
    const { outcomes } = await run(
      [item(ocrProduct({ name: 'Beras Ramos', brand: 'Ramos', unit: null, price: 70000 }))],
      deps(lookup)
    )
    expect(outcomes[0]!.indexMatch).toBeUndefined()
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
      ])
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
      ])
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
      ])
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

describe('matchIndexProduct — the size-inclusive lookup key (§6.4)', () => {
  it('resolves 2 L and 2000 ml to the same product', () => {
    const lookup = buildIndexLookup(
      indexOf([
        product({ productKey: 'filma-key', canonicalName: 'Filma Minyak Goreng Pouch 2 L' }),
      ])
    )
    expect(
      matchIndexProduct(lookup, { name: 'Filma Minyak Goreng Pouch 2 L', unit: '2 L' }, CFG)
    ).toMatchObject({ productKey: 'filma-key' })
    expect(
      matchIndexProduct(lookup, { name: 'Filma Minyak Goreng Pouch 2 L', unit: '2000 ml' }, CFG)
    ).toMatchObject({ productKey: 'filma-key' })
    // The item's own name spelling does not matter; the normalized name does.
    expect(
      matchIndexProduct(lookup, { name: 'filma minyak goreng pouch', unit: '2000 ML' }, CFG)
    ).toMatchObject({ productKey: 'filma-key' })
  })

  it('does not resolve 5 kg against a 10 kg item (exact-size mismatch)', () => {
    const lookup = buildIndexLookup(berasIndex(5000))
    expect(
      matchIndexProduct(lookup, { name: 'Beras Ramos 5 kg', unit: '5 kg' }, CFG)
    ).toMatchObject({ productKey: 'beras-ramos--ramos--5-kg' })
    // normalizeName strips the size, so the stripped name is unique — only
    // the size check stands between this item and the wrong product.
    expect(matchIndexProduct(lookup, { name: 'Beras Ramos 10 kg', unit: '10 kg' }, CFG)).toBeNull()
    // Weight and volume never cross-match even with a similar number.
    expect(matchIndexProduct(lookup, { name: 'Beras Ramos 5 L', unit: '5 L' }, CFG)).toBeNull()
  })

  it('matches an in-range item against quantityMin/quantityMax and refuses out-of-range ones', () => {
    const lookup = buildIndexLookup(
      indexOf([
        product({
          productKey: 'beras-range',
          canonicalName: 'Beras Ramos',
          brand: 'Ramos',
          size: sizeOf({
            unit: 'g',
            packCount: 1,
            quantityMin: 5000,
            quantityMax: 10000,
          }),
          aliases: [],
        }),
      ])
    )
    expect(lookup.stats.rangeNames).toBe(1)
    expect(matchIndexProduct(lookup, { name: 'Beras Ramos', unit: '7 kg' }, CFG)).toMatchObject({
      productKey: 'beras-range',
    })
    // The bounds are inclusive.
    expect(matchIndexProduct(lookup, { name: 'Beras Ramos', unit: '5 kg' }, CFG)).toMatchObject({
      productKey: 'beras-range',
    })
    expect(matchIndexProduct(lookup, { name: 'Beras Ramos', unit: '10 kg' }, CFG)).toMatchObject({
      productKey: 'beras-range',
    })
    expect(matchIndexProduct(lookup, { name: 'Beras Ramos', unit: '4 kg' }, CFG)).toBeNull()
    expect(matchIndexProduct(lookup, { name: 'Beras Ramos', unit: '12 kg' }, CFG)).toBeNull()
    // A midpoint is never guessed: 30 kg is not "close to 7.5 kg".
    expect(matchIndexProduct(lookup, { name: 'Beras Ramos', unit: '30 kg' }, CFG)).toBeNull()
  })

  it('resolves an in-range family through the exact tier (bounds inclusive)', () => {
    // The stripped name is ambiguous (a range product plus a fixed 20 kg
    // product), so the stripped tier cannot rescue the item: only the
    // exact-size tier's range scan can resolve it, and its bounds are exact.
    const lookup = buildIndexLookup(
      indexOf([
        product({
          productKey: 'beras-range',
          canonicalName: 'Beras Ramos',
          brand: 'Ramos',
          size: sizeOf({ unit: 'g', packCount: 1, quantityMin: 5000, quantityMax: 10000 }),
          aliases: [],
        }),
        berasProduct('beras-20', 20000),
      ])
    )
    expect(lookup.byStrippedName.has('beras ramos')).toBe(false)
    for (const unit of ['5 kg', '7 kg', '10 kg']) {
      expect(matchIndexProduct(lookup, { name: 'Beras Ramos', unit }, CFG)).toMatchObject({
        productKey: 'beras-range',
      })
    }
    // Out of range: the exact tier is exact, and the stripped tier has no
    // unique name to fall back to.
    expect(matchIndexProduct(lookup, { name: 'Beras Ramos', unit: '4.3 kg' }, CFG)).toBeNull()
    expect(matchIndexProduct(lookup, { name: 'Beras Ramos', unit: '11.5 kg' }, CFG)).toBeNull()
    // The fixed family member still resolves by its own size.
    expect(matchIndexProduct(lookup, { name: 'Beras Ramos', unit: '20 kg' }, CFG)).toMatchObject({
      productKey: 'beras-20',
    })
  })

  it('drops an item claimed by both an exact key and an in-range entry', () => {
    const lookup = buildIndexLookup(
      indexOf([
        product({
          productKey: 'beras-range',
          canonicalName: 'Beras Ramos',
          brand: 'Ramos',
          size: sizeOf({ unit: 'g', packCount: 1, quantityMin: 5000, quantityMax: 10000 }),
          aliases: [],
        }),
        berasProduct('beras-5', 5000),
      ])
    )
    // Two different products claim this observation — 5 kg exactly and the
    // 5–10 kg range — so the pipeline drops it instead of picking one.
    expect(matchIndexProduct(lookup, { name: 'Beras Ramos', unit: '5 kg' }, CFG)).toBeNull()
    // Only the range claims a 7 kg item.
    expect(matchIndexProduct(lookup, { name: 'Beras Ramos', unit: '7 kg' }, CFG)).toMatchObject({
      productKey: 'beras-range',
    })
  })

  it('treats packCount as part of the identity', () => {
    const multipack = buildIndexLookup(
      indexOf([
        product({
          productKey: 'susu-multipack',
          canonicalName: 'Susu UHT 6 x 200 ml',
          brand: 'Ultra',
          size: sizeOf({
            quantity: 200,
            unit: 'ml',
            packCount: 6,
            totalQuantity: 1200,
          }),
          aliases: [],
        }),
      ])
    )
    // 6 × 200 ml == 6 × 200 ml…
    expect(
      matchIndexProduct(multipack, { name: 'Susu UHT 6 x 200 ml', unit: '6 x 200 ml' }, CFG)
    ).toMatchObject({ productKey: 'susu-multipack' })
    // …but not a single 200 ml pack, and not the 1200 ml total as "one pack".
    expect(
      matchIndexProduct(multipack, { name: 'Susu UHT 200 ml', unit: '200 ml' }, CFG)
    ).toBeNull()
    expect(
      matchIndexProduct(multipack, { name: 'Susu UHT 1200 ml', unit: '1200 ml' }, CFG)
    ).toBeNull()
    // The reverse direction: a single-pack product never matches a multipack item.
    const single = buildIndexLookup(
      indexOf([
        product({
          productKey: 'susu-single',
          canonicalName: 'Susu UHT 200 ml',
          brand: 'Ultra',
          size: sizeOf({ quantity: 200, unit: 'ml', packCount: 1, totalQuantity: 200 }),
          aliases: [],
        }),
      ])
    )
    expect(
      matchIndexProduct(single, { name: 'Susu UHT 6 x 200 ml', unit: '6 x 200 ml' }, CFG)
    ).toBeNull()
  })

  it('resolves a unique stripped name when the item has no size', () => {
    const lookup = buildIndexLookup(berasIndex(5000))
    expect(matchIndexProduct(lookup, { name: 'Beras Ramos', unit: null }, CFG)).toMatchObject({
      productKey: 'beras-ramos--ramos--5-kg',
    })
  })

  it('keeps a non-unique stripped name ambiguous for a size-less item', () => {
    const lookup = buildIndexLookup(berasIndex(5000, 10000))
    expect(matchIndexProduct(lookup, { name: 'Beras Ramos', unit: null }, CFG)).toBeNull()
    // The name alone cannot confirm a size family, even when the item's
    // (stripped) name carried a size token: only the unit field is size
    // evidence, so this stays ambiguous rather than guessing a size.
    expect(matchIndexProduct(lookup, { name: 'Beras Ramos 5 kg', unit: null }, CFG)).toBeNull()
  })

  it('treats a fractional unit as no size instead of reading "1/2 kg" as 2 kg', () => {
    // The unit grammar has no fraction support: it scans the trailing "2 kg".
    expect(parseUnitToBase('1/2 kg')).toMatchObject({ perPack: 2000, packCount: 1 })
    const lookup = buildIndexLookup(berasIndex(2000, 5000))
    // Without the guard this would hash onto the 2 kg product's exact key and
    // record a half-kilo observation on the wrong canonical product.
    expect(matchIndexProduct(lookup, { name: 'Beras Ramos', unit: '1/2 kg' }, CFG)).toBeNull()
    expect(matchIndexProduct(lookup, { name: 'Beras Ramos', unit: '½ kg' }, CFG)).toBeNull()
    // A real 2 kg observation still resolves.
    expect(matchIndexProduct(lookup, { name: 'Beras Ramos', unit: '2 kg' }, CFG)).toMatchObject({
      productKey: 'beras-ramos--ramos--2-kg',
    })
  })

  it('never falls back to a stripped key whose size contradicts the item', () => {
    const lookup = buildIndexLookup(berasIndex(5000))
    expect(matchIndexProduct(lookup, { name: 'Beras Ramos', unit: '10 kg' }, CFG)).toBeNull()
    // Inside the gate's tolerance the size does not contradict (5.2 kg vs
    // 5 kg is 4% off) — the same tolerance rule the local gates apply.
    expect(matchIndexProduct(lookup, { name: 'Beras Ramos', unit: '5.2 kg' }, CFG)).toMatchObject({
      productKey: 'beras-ramos--ramos--5-kg',
    })
    expect(
      matchIndexProduct(
        lookup,
        { name: 'Beras Ramos', unit: '5.2 kg' },
        { ...CFG, unitTolerancePct: 0 }
      )
    ).toBeNull()
  })

  it('a range target also refuses a contradicting size on the stripped tier', () => {
    const lookup = buildIndexLookup(
      indexOf([
        product({
          productKey: 'beras-range',
          canonicalName: 'Beras Ramos',
          brand: 'Ramos',
          size: sizeOf({ unit: 'g', packCount: 1, quantityMin: 5000, quantityMax: 10000 }),
          aliases: [],
        }),
      ])
    )
    expect(matchIndexProduct(lookup, { name: 'Beras Ramos', unit: '15 kg' }, CFG)).toBeNull()
  })

  it('treats a size within the gate tolerance as non-contradictory on the stripped tier', () => {
    // The stripped tier compares the item's size with the range bounds through
    // the same tolerance the local gates use (the A2 comparator, not a second
    // one); the exact tier keeps the bounds exact.
    const lookup = buildIndexLookup(
      indexOf([
        product({
          productKey: 'beras-range',
          canonicalName: 'Beras Ramos',
          brand: 'Ramos',
          size: sizeOf({ unit: 'g', packCount: 1, quantityMin: 5000, quantityMax: 10000 }),
          aliases: [],
        }),
      ])
    )
    // 4.3 kg is 14% below the lower bound; 11.5 kg is 15% above the upper one.
    expect(matchIndexProduct(lookup, { name: 'Beras Ramos', unit: '4.3 kg' }, CFG)).toMatchObject({
      productKey: 'beras-range',
    })
    expect(matchIndexProduct(lookup, { name: 'Beras Ramos', unit: '11.5 kg' }, CFG)).toMatchObject({
      productKey: 'beras-range',
    })
    // With no tolerance both are outside the declared range, so they contradict.
    for (const unit of ['4.3 kg', '11.5 kg']) {
      expect(
        matchIndexProduct(lookup, { name: 'Beras Ramos', unit }, { ...CFG, unitTolerancePct: 0 })
      ).toBeNull()
    }
    // Beyond the tolerance is a contradiction even on the stripped tier.
    expect(matchIndexProduct(lookup, { name: 'Beras Ramos', unit: '4.2 kg' }, CFG)).toBeNull()
  })

  it('falls back to the size in the canonical name when the row has none', () => {
    const lookup = buildIndexLookup(indexOf([{ ...berasProduct('beras-key', 5000), size: null }]))
    expect(lookup.byStrippedName.get('beras ramos')!.size).toEqual({
      type: 'weight',
      perPack: 5000,
      packCount: 1,
      min: null,
      max: null,
    })
    expect(matchIndexProduct(lookup, { name: 'Beras Ramos 10 kg', unit: '10 kg' }, CFG)).toBeNull()
    expect(
      matchIndexProduct(lookup, { name: 'Beras Ramos 5 kg', unit: '5 kg' }, CFG)
    ).not.toBeNull()
  })

  // Issue #108 / A3: the v22 index has one size-less canonical
  // "Fitmee Beras Porang" with a unique stripped name. The local mapping fix
  // turns the item's unit into "280gram", but tier 2 still resolves it to that
  // size-less row because a target without size cannot contradict. The sized
  // key is only guaranteed after #116 repairs/merges the canonical row; a sized
  // row in the index wins on the exact tier.
  it('documents the live size-less Fitmee index row resolving the 280 g item', () => {
    const sizeless = product({
      productKey: 'fitmee-beras-porang----',
      canonicalName: 'Fitmee Beras Porang',
      brand: null,
      size: null,
      aliases: [],
    })
    const onlySizeless = buildIndexLookup(indexOf([sizeless]))
    expect(
      matchIndexProduct(onlySizeless, { name: 'Fitmee Beras Porang', unit: '280gram' }, CFG)
    ).toMatchObject({ productKey: 'fitmee-beras-porang----' })

    const sized = product({
      productKey: 'fitmee-beras-porang----280gram',
      canonicalName: 'Fitmee Beras Porang',
      brand: null,
      size: sizeOf({ quantity: 280, unit: 'g', packCount: 1, totalQuantity: 280 }),
      aliases: [],
    })
    const repaired = buildIndexLookup(indexOf([sizeless, sized]))
    expect(
      matchIndexProduct(repaired, { name: 'Fitmee Beras Porang', unit: '280gram' }, CFG)
    ).toMatchObject({ productKey: 'fitmee-beras-porang----280gram' })
  })

  it('stays lenient with no size evidence on either side', () => {
    // The row has no size columns and the canonical name carries no size
    // token: nothing to check, exactly like an unknown unit in the gates.
    const noSize = buildIndexLookup(
      indexOf([
        product({
          productKey: 'mi-key',
          canonicalName: 'Indomie Mi Goreng',
          size: null,
          aliases: [],
        }),
      ])
    )
    expect(
      matchIndexProduct(noSize, { name: 'Indomie Mi Goreng', unit: '85 g' }, CFG)
    ).toMatchObject({ productKey: 'mi-key', size: null })
    // …and the item carrying no unit never fails the check.
    const sized = buildIndexLookup(berasIndex(5000))
    expect(matchIndexProduct(sized, { name: 'Beras Ramos 5 kg', unit: null }, CFG)).toMatchObject({
      productKey: 'beras-ramos--ramos--5-kg',
    })
  })

  it('a size row without a unit is no evidence, never a made-up unit', () => {
    // `unit` is nullish in the schema, so it can be absent as well as null.
    const lookup = buildIndexLookup(
      indexOf([
        product({
          productKey: 'beras-no-unit',
          canonicalName: 'Beras Ramos',
          brand: 'Ramos',
          size: sizeOf({ quantity: 5000 }),
          aliases: [],
        }),
      ])
    )
    expect(lookup.byStrippedName.get('beras ramos')!.size).toBeNull()
    // …and a name that does carry the size still provides it.
    const named = buildIndexLookup(
      indexOf([
        product({
          productKey: 'beras-no-unit',
          canonicalName: 'Beras Ramos 5 kg',
          brand: 'Ramos',
          size: sizeOf({ quantity: 5000 }),
          aliases: [],
        }),
      ])
    )
    expect(named.byStrippedName.get('beras ramos')!.size).toMatchObject({
      type: 'weight',
      perPack: 5000,
      packCount: 1,
    })
  })

  it('applies gate 1 to the hit: a known brand that contradicts the canonical one refuses', () => {
    const lookup = buildIndexLookup(berasIndex(5000))
    const item = { name: 'Beras Ramos 5 kg', brand: 'Sania', unit: '5 kg' }
    // The local tier refuses this pair (gate 1), so the index tier must too.
    expect(gate1Brand(item, { brand: 'Ramos' }, CFG)).toBe('skip')
    expect(matchIndexProduct(lookup, item, CFG)).toBeNull()
    // Same brand, or no brand evidence on either side: the hit stands.
    expect(matchIndexProduct(lookup, { ...item, brand: 'Ramos' }, CFG)).not.toBeNull()
    expect(matchIndexProduct(lookup, { ...item, brand: null }, CFG)).not.toBeNull()
  })

  it('an unknown brand on the canonical row stays lenient', () => {
    const lookup = buildIndexLookup(indexOf([berasProduct('beras-key', 5000)]))
    // The row brand is Ramos; without item brand evidence the hit stands.
    expect(
      matchIndexProduct(lookup, { name: 'Beras Ramos 5 kg', brand: null, unit: '5 kg' }, CFG)
    ).not.toBeNull()
    const noBrand = buildIndexLookup(
      indexOf([
        {
          ...berasProduct('beras-key', 5000),
          brand: null,
        },
      ])
    )
    expect(
      matchIndexProduct(noBrand, { name: 'Beras Ramos 5 kg', brand: 'Sania', unit: '5 kg' }, CFG)
    ).not.toBeNull()
  })

  it('reads the unit tolerance from the gate config, not a copied default', () => {
    const lookup = buildIndexLookup(berasIndex(5000))
    // 5.2 kg vs 5000 g is 4% off: inside 15%, outside a 0% tolerance.
    const item = { name: 'Beras Ramos 5 kg', unit: '5.2 kg' }
    expect(matchIndexProduct(lookup, item, CFG)).not.toBeNull()
    expect(matchIndexProduct(lookup, item, { ...CFG, unitTolerancePct: 0 })).toBeNull()
  })

  it('a brand mismatch founds a new product instead of a wrong match', async () => {
    const lookup = buildIndexLookup(berasIndex(5000))
    const { outcomes, stats } = await run(
      [item(ocrProduct({ name: 'Beras Ramos 5 kg', brand: 'Sania', unit: '5 kg', price: 80000 }))],
      deps(lookup)
    )
    expect(outcomes[0]!.indexMatch).toBeUndefined()
    expect(outcomes[0]!.productKey).toBe('beras-ramos-5-kg--sania--5-kg')
    expect(stats.indexMatches).toBe(0)
  })
})
