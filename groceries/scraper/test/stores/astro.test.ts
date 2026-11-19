// Astro catalog plugin tests — extraction of the inventory JSON embedded in
// the Next.js flight stream of an SSR category page (fixture built to mirror
// the real page structure: push literals, duplicate product, truncated object).

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, describe, expect, it } from 'vite-plus/test'
import { Effect } from 'effect'

import {
  createAstroPlugin,
  extractFlightChunks,
  isAllowedCategoryUrl,
  parseProductObjects,
  resolveCategoryPages,
  toCatalogItem,
  type AstroProduct,
} from '../../src/stores/astro.js'
import { loadConfig, storeBySlug } from '../../src/config.js'
import { MaxPagesExceeded } from '../../src/fetch/errors.js'
import { exitError, fullFetchContext } from '../helpers.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

function loadFixture(name: string): string {
  return readFileSync(path.join(__dirname, '../fixtures/astro', name), 'utf8')
}

function fixtureProducts(): AstroProduct[] {
  return parseProductObjects(extractFlightChunks(loadFixture('category.html')))
}

// Live-shaped variant payloads (issue #108): the p330 SKU, the variants[0]
// trap from 28092, the plain 1 kg SKU, and malformed/ambiguous cases.
function variantProducts(): AstroProduct[] {
  return parseProductObjects(extractFlightChunks(loadFixture('variants.html')))
}

function variantProduct(id: number): AstroProduct {
  const product = variantProducts().find((candidate) => candidate.product_id === id)
  if (product === undefined) throw new Error(`fixture product ${id} missing`)
  return product
}

function unitOf(product: AstroProduct): string | null | undefined {
  const item = toCatalogItem(product, 'u')
  if (item === null) throw new Error(`fixture product ${product.product_id} did not map`)
  return item.unit
}

describe('extractFlightChunks', () => {
  it('joins push literals with their escaping undone', () => {
    const html =
      '<script>self.__next_f.push([1,"2:[\\"$\\",\\"div\\",null,{}]"])</script>' +
      '<script>self.__next_f.push([1,"{\\"a\\":1}"])</script>'
    expect(extractFlightChunks(html)).toBe('2:["$","div",null,{}]{"a":1}')
  })

  it('returns "" for pages without a flight stream and skips broken literals', () => {
    expect(extractFlightChunks('<html><body>static</body></html>')).toBe('')
    const broken = '<script>self.__next_f.push([1,"unterminated</script>)])</script>'
    expect(extractFlightChunks(broken)).toBe('')
  })
})

describe('parseProductObjects', () => {
  it('extracts each product object, deduplicating nothing at this layer', () => {
    // The fixture carries 3 distinct products, one duplicate, and one
    // truncated object — parseProductObjects sees all parseable objects.
    expect(fixtureProducts()).toHaveLength(4)
  })

  it('returns [] for flight text without product objects', () => {
    expect(parseProductObjects('2:["$","div",null,{"children":"hi"}]')).toEqual([])
  })

  it('ignores key occurrences inside string values', () => {
    // A prose mention of the key inside a product field is not a JSON key —
    // it must not resolve to a second parse of the enclosing object.
    const flight =
      '{"variantRelativeProductIds":[],"product_id":1,' +
      '"product_name":"variantRelativeProductIds in prose","product_price":"50000"}'
    expect(parseProductObjects(flight)).toHaveLength(1)
  })
})

describe('toCatalogItem', () => {
  it('maps a discounted product to its post-discount price and promo label', () => {
    const item = toCatalogItem(fixtureProducts()[0]!, 'https://www.astronauts.id/c/x')
    expect(item).toMatchObject({
      name: 'Beras Setra Ramos Astro Goods',
      brand: null,
      unit: '5kg',
      price: 70840,
      promoLabels: ['Diskon 8%'],
      pageUrl: 'https://www.astronauts.id/c/x',
    })
  })

  it('maps a tier-discount product to its listed price and the tier label text', () => {
    const item = toCatalogItem(fixtureProducts()[1]!, 'https://www.astronauts.id/c/x')
    expect(item).toMatchObject({
      name: 'Dada Ayam Boneless Astro Farm',
      price: 30800,
      unit: '450-550gram',
      promoLabels: ['Beli 2 Disc.4%'],
    })
  })

  it('maps a plain product without any promo text', () => {
    const item = toCatalogItem(fixtureProducts()[2]!, 'https://www.astronauts.id/c/x')
    expect(item).toMatchObject({ name: 'Minyak Goreng Astro Goods 2L', price: 40000 })
    expect(item!.promoLabels).toBeNull()
  })

  it('keeps the base price when the discount field is unusable', () => {
    const item = toCatalogItem(
      { ...fixtureProducts()[0]!, product_discount_price: '', product_discount_percentage: '' },
      'u'
    )
    expect(item!.price).toBe(77000)
    expect(item!.promoLabels).toBeNull()
  })

  it('returns null for products without a usable name or price', () => {
    expect(toCatalogItem({ product_id: 1, product_name: '  ' }, 'u')).toBeNull()
    expect(toCatalogItem({ product_id: 1, product_name: 'Beras' }, 'u')).toBeNull()
    expect(
      toCatalogItem({ product_id: 1, product_name: 'Beras', product_price: 'abc' }, 'u')
    ).toBeNull()
  })

  it('skips products with non-string free-form fields instead of throwing', () => {
    // parseProductObjects casts any object with a numeric product_id, so a
    // malformed field type reaches here — it must skip the item, never throw
    // (a throw would defect the whole pipeline run: the per-store isolation
    // only catches typed errors).
    expect(
      toCatalogItem(
        { product_id: 1, product_name: 123 as unknown as string, product_price: '50000' },
        'u'
      )
    ).toBeNull()
    const item = toCatalogItem(
      {
        product_id: 1,
        product_name: 'Beras',
        product_price: '50000',
        product_discount_price: '45000',
        product_discount_percentage: 8 as unknown as string,
        product_grammation_label: 5 as unknown as string,
      },
      'u'
    )
    expect(item).toMatchObject({ price: 45000, unit: null, promoLabels: null })
  })
})

// Issue #108: a variant SKU's `product_grammation_label` is blank by upstream
// design; the display size is the selected variant's name. The join is
// variantIds ∩ masterVariantVariants[].variants[].id, never variants[0].
describe('toCatalogItem — variant size resolution', () => {
  it('resolves a blank label from the selected variant id', () => {
    const item = toCatalogItem(variantProduct(42889), 'u')
    expect(item).toMatchObject({
      name: 'Fitmee Beras Porang',
      unit: '280gram',
      price: 62700,
    })
  })

  it('picks the variantIds match, not the first variant in the group', () => {
    // 28092's group lists 100 gram first but variantIds selects 200 gram.
    expect(unitOf(variantProduct(28092))).toBe('200gram')
  })

  it('keeps a non-blank label as the size source', () => {
    expect(unitOf(variantProduct(42890))).toBe('1kg')
  })

  it('keeps the label verbatim (rawUnit) and normalises only a variant name', () => {
    // The label is the upstream string published as rawUnit: trim, no recase.
    expect(
      unitOf({
        product_id: 1,
        product_name: 'Beras',
        product_price: '1000',
        product_grammation_label: ' 1 Kg ',
      })
    ).toBe('1 Kg')
    // The variant name has no upstream label; it is normalised to label style.
    expect(
      unitOf({
        product_id: 2,
        product_name: 'Telur',
        product_price: '1000',
        product_grammation_label: '',
        variantIds: [7],
        masterVariantVariants: [
          {
            masterVariantId: 4,
            variants: [{ id: 7, name: ' 6 PCS ', master_variant_name: 'ISI' }],
          },
        ],
      })
    ).toBe('6pcs')
  })

  it('rejects a lone non-size variant (Rasa: Original) instead of making it the unit', () => {
    expect(
      unitOf({
        product_id: 3,
        product_name: 'Fitmee Beras Porang',
        product_price: '1000',
        product_grammation_label: '',
        variantIds: [9],
        masterVariantVariants: [
          {
            masterVariantId: 9,
            variants: [{ id: 9, name: 'Original', master_variant_name: 'Rasa' }],
          },
        ],
      })
    ).toBeNull()
  })

  it('accepts a single variant whose name parses as a size even without a dimension', () => {
    expect(
      unitOf({
        product_id: 4,
        product_name: 'Fitmee Beras Porang',
        product_price: '1000',
        product_grammation_label: '',
        variantIds: [202],
        masterVariantVariants: [{ variants: [{ id: 202, name: '280 gram' }] }],
      })
    ).toBe('280gram')
  })

  it('returns null when a selected variant id is missing (partial selection)', () => {
    expect(
      unitOf({
        product_id: 5,
        product_name: 'Fitmee Beras Porang',
        product_price: '1000',
        product_grammation_label: '',
        variantIds: [202, 203],
        masterVariantVariants: [
          {
            masterVariantId: 4,
            variants: [{ id: 202, name: '280 gram', master_variant_name: 'Gramasi' }],
          },
        ],
      })
    ).toBeNull()
  })

  it('prefers the size dimension when several variant ids are selected', () => {
    // Gramasi "280 gram" + Rasa "Original": the non-size attribute is ignored.
    expect(unitOf(variantProduct(90001))).toBe('280gram')
  })

  it('returns null when several size ids disagree — never guesses', () => {
    expect(unitOf(variantProduct(90002))).toBeNull()
  })

  it('returns null for a blank label with no variant selection', () => {
    expect(unitOf(variantProduct(90003))).toBeNull()
  })

  it('returns null, never throws, on malformed variant metadata', () => {
    // Fixture 90004 has a string id and a numeric name; 90005 repeats one id
    // with two different names.
    expect(unitOf(variantProduct(90004))).toBeNull()
    expect(unitOf(variantProduct(90005))).toBeNull()

    const base = { product_id: 1, product_name: 'Beras', product_price: '50000' }
    expect(
      unitOf({ ...base, product_grammation_label: '', variantIds: '202' as unknown as number[] })
    ).toBeNull()
    expect(
      unitOf({
        ...base,
        product_grammation_label: '',
        variantIds: [202],
        masterVariantVariants: 'nope' as unknown as never[],
      })
    ).toBeNull()
    expect(
      unitOf({
        ...base,
        product_grammation_label: '',
        variantIds: [202],
        masterVariantVariants: [{ variants: null as unknown as never[] }],
      })
    ).toBeNull()
    expect(
      unitOf({
        ...base,
        product_grammation_label: '',
        variantIds: [202],
        masterVariantVariants: [{ variants: [{ id: 202, name: null as unknown as string }] }],
      })
    ).toBeNull()
    expect(
      unitOf({
        ...base,
        product_grammation_label: '',
        variantIds: [202],
        masterVariantVariants: [{ variants: [{ id: 203, name: '280 gram' }] }],
      })
    ).toBeNull()
  })
})

describe('isAllowedCategoryUrl', () => {
  it('allows astronauts.id and its subdomains', () => {
    expect(isAllowedCategoryUrl('https://www.astronauts.id/c/kebutuhan-pokok-2721')).toBe(true)
    expect(isAllowedCategoryUrl('https://astronauts.id/c/x-1')).toBe(true)
  })

  it('rejects other hosts, lookalike suffixes, and non-URLs', () => {
    expect(isAllowedCategoryUrl('https://evil.com/c/x-1')).toBe(false)
    expect(isAllowedCategoryUrl('https://astronauts.id.evil.com/c/x-1')).toBe(false)
    expect(isAllowedCategoryUrl('/c/x-1')).toBe(false)
  })
})

describe('resolveCategoryPages', () => {
  const ENV = 'ASTRO_CATEGORY_PAGES'
  const original = process.env[ENV]
  afterEach(() => {
    if (original === undefined) delete process.env[ENV]
    else process.env[ENV] = original
  })

  it('falls back to the default staple pages when the env var is unset', () => {
    delete process.env[ENV]
    const pages = resolveCategoryPages()
    expect(pages).toHaveLength(5)
    expect(pages[0]).toContain('beras-lokal-5858')
  })

  it('uses the env var URLs in order when valid', () => {
    process.env[ENV] =
      'https://www.astronauts.id/c/ayam-unggas-7179/ayam-utuh-7182, https://www.astronauts.id/c/kebutuhan-pokok-2721/minyak-goreng-25060'
    expect(resolveCategoryPages()).toEqual([
      'https://www.astronauts.id/c/ayam-unggas-7179/ayam-utuh-7182',
      'https://www.astronauts.id/c/kebutuhan-pokok-2721/minyak-goreng-25060',
    ])
  })

  it('drops off-host and malformed entries, dedupes, and trims', () => {
    process.env[ENV] =
      ' https://www.astronauts.id/c/kebutuhan-pokok-2721/beras-lokal-5858 , https://evil.com/c/x-1, not-a-url, ,https://astronauts.id.evil.com/c/y-2, https://www.astronauts.id/c/kebutuhan-pokok-2721/beras-lokal-5858'
    expect(resolveCategoryPages()).toEqual([
      'https://www.astronauts.id/c/kebutuhan-pokok-2721/beras-lokal-5858',
    ])
  })

  it('falls back to defaults when no entry survives validation', () => {
    process.env[ENV] = 'https://evil.com/c/x-1, not-a-url'
    expect(resolveCategoryPages()).toHaveLength(5)
  })

  it('plugin fetches exactly the overridden pages', async () => {
    process.env[ENV] = 'https://www.astronauts.id/c/kebutuhan-pokok-2721/minyak-goreng-25060'
    const plugin = createAstroPlugin(storeBySlug(loadConfig(), 'astro')!)
    const fetched: string[] = []
    await Effect.runPromise(
      plugin.listItems(
        fullFetchContext({
          fetchHtml: (url) =>
            Effect.sync(() => {
              fetched.push(url)
              return loadFixture('category.html')
            }),
          runStartedAt: '2026-10-28T00:00:00Z',
        })
      )
    )
    expect(fetched).toEqual([
      'https://www.astronauts.id/c/kebutuhan-pokok-2721/minyak-goreng-25060',
    ])
  })
})

describe('astro plugin', () => {
  it('collects items from every category page through the injected fetcher', async () => {
    const config = storeBySlug(loadConfig(), 'astro')!
    const plugin = createAstroPlugin(config)
    const fetched: string[] = []
    const items = await Effect.runPromise(
      plugin.listItems(
        fullFetchContext({
          fetchHtml: (url) =>
            Effect.sync(() => {
              fetched.push(url)
              return loadFixture('category.html')
            }),
          runStartedAt: '2026-10-28T00:00:00Z',
        })
      )
    )
    // Every category page is fetched; the fixture's duplicate and truncated
    // object never surface, and the same product seen on several pages (the
    // fixture repeats across URLs) is deduped to one item per product_id —
    // the first sighting's pageUrl wins.
    expect(fetched).toHaveLength(5)
    expect(new Set(items.map((item) => item.pageUrl)).size).toBe(1)
    expect(items).toHaveLength(3)
  })

  it('a category list larger than maxPages fails typed before any fetch (issue #176)', async () => {
    // 5 default categories against maxPages 2: the overflow verdict fires
    // before the loop — the old rule silently scraped a prefix while the
    // tail categories vanished from the snapshot.
    const config = { ...storeBySlug(loadConfig(), 'astro')!, maxPages: 2 }
    const plugin = createAstroPlugin(config)
    const fetched: string[] = []
    const exit = await Effect.runPromiseExit(
      plugin.listItems(
        fullFetchContext({
          fetchHtml: (url) =>
            Effect.sync(() => {
              fetched.push(url)
              return loadFixture('category.html')
            }),
          runStartedAt: '2026-10-28T00:00:00Z',
        })
      )
    )
    const error = exitError(exit) as MaxPagesExceeded
    expect(error._tag).toBe('MaxPagesExceeded')
    expect(error.message).toContain('the category list holds 5 pages')
    expect(error.message).toContain('maxPages 2')
    expect(fetched).toEqual([])
  })

  it('yields [] when a page has no embedded inventory', async () => {
    const plugin = createAstroPlugin(storeBySlug(loadConfig(), 'astro')!)
    const items = await Effect.runPromise(
      plugin.listItems(
        fullFetchContext({
          fetchHtml: () => Effect.succeed('<html><body>challenge page</body></html>'),
          runStartedAt: '2026-10-28T00:00:00Z',
        })
      )
    )
    expect(items).toEqual([])
  })
})

describe('toCatalogItem — brand/unit provenance (QA-11b)', () => {
  it('brand stays null even when the flight carries a brandId — an id is not a name', () => {
    // Live flight 2026-11-20: 30/30 products carry brandId (numeric) and NO
    // brand-name key anywhere. Publishing the id as rawBrand would feed the
    // matcher's brand gate a value the source never asserted as a name, and
    // mining the name string is forbidden by the QA discipline.
    const item = toCatalogItem(
      { ...fixtureProducts()[0]!, brandId: 1345 },
      'https://www.astronauts.id/c/x'
    )
    expect(item).not.toBeNull()
    expect(item!.brand).toBeNull()
    expect(item!.unit).toBe('5kg')
  })

  it('unit rides exactly when the source provides one (grammation label verbatim)', () => {
    const blankLabel = variantProduct(42889) // blank grammation, variant-sized
    expect(blankLabel.product_grammation_label ?? '').toBe('')
    const item = toCatalogItem(blankLabel, 'u')
    expect(item).not.toBeNull()
    expect(item!.unit).not.toBeNull()
    expect(item!.unit).not.toContain(' ')
  })
})
