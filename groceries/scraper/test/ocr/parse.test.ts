// Port of haqita tests/ocr/test_price_parser.py + test_ocr_validation.py.

import { describe, expect, it } from 'vite-plus/test'

import {
  bumpReject,
  cleanUnit,
  emptyRejectHistogram,
  membershipPairState,
  normalizePromo,
  parseIdrValue,
  parseOcrJson,
  REJECT_REASONS,
  reasonBucket,
  validateProduct,
} from '../../src/ocr/parse.js'
import { memberPriceTiles } from '../helpers.js'

describe('parseIdrValue', () => {
  // Review B2 (PR #366): the bounds wrapper cleanPrice had no production
  // callers left and was removed — its parsing cases merged here, its bounds
  // cases live on in the validateProduct tests below.
  it.each([
    ['Rp 8.500', 8500],
    ['Rp8.500', 8500],
    ['8500', 8500],
    ['8,500', 8500],
    ['8 500', 8500],
    ['Rp 150.000', 150000],
    ['rp 5.000', 5000],
    ['Rp. 15.500', 15500],
    ['1000', 1000],
    ['Rp 1.275.000', 1275000],
    ['2000000', 2000000],
    ['50', 50],
    [15500, 15500],
  ])('parses %s → %i with no bounds', (input, expected) => {
    expect(parseIdrValue(input as string | number)).toBe(expected)
  })

  it.each([
    ['???', null],
    [null, null],
    [undefined, null],
  ])('rejects %s', (input, expected) => {
    expect(parseIdrValue(input as string | null)).toBe(expected)
  })
})

describe('cleanUnit', () => {
  it('fixes common OCR corruptions', () => {
    expect(cleanUnit('Sg')).toBe('5g')
    expect(cleanUnit('Bg')).toBe('8g')
    expect(cleanUnit('IOO')).toBe('100')
    expect(cleanUnit('l g')).toBe('1 g')
  })

  it('keeps genuine liters after a number (refined vs haqita)', () => {
    expect(cleanUnit('1 L')).toBe('1 L')
    expect(cleanUnit('1.5 l')).toBe('1.5 l')
  })

  it('passes through valid units', () => {
    expect(cleanUnit('85 g')).toBe('85 g')
  })

  it('handles null and empty', () => {
    expect(cleanUnit(null)).toBeNull()
    expect(cleanUnit('')).toBeNull()
  })
})

describe('normalizePromo', () => {
  it('returns null for empty inputs', () => {
    expect(normalizePromo(null)).toBeNull()
    expect(normalizePromo(undefined)).toBeNull()
    expect(normalizePromo('')).toBeNull()
    expect(normalizePromo([])).toBeNull()
    expect(normalizePromo([null])).toBeNull()
  })

  it('wraps a single string', () => {
    expect(normalizePromo('DISKON 20%')).toEqual(['DISKON 20%'])
  })

  it('keeps lists and filters nulls/blanks', () => {
    expect(normalizePromo(['DISKON 20%', null, 'Beli 2 Gratis 1'])).toEqual([
      'DISKON 20%',
      'Beli 2 Gratis 1',
    ])
    expect(normalizePromo(['DISKON 20%', '', '  ', 'Beli 2 Gratis 1'])).toEqual([
      'DISKON 20%',
      'Beli 2 Gratis 1',
    ])
  })

  it('trims whitespace', () => {
    expect(normalizePromo(['  DISKON 20%  '])).toEqual(['DISKON 20%'])
  })

  it('stringifies non-string entries', () => {
    expect(normalizePromo([123, 456])).toEqual(['123', '456'])
  })
})

describe('parseOcrJson', () => {
  it('parses a plain JSON array', () => {
    expect(parseOcrJson('[{"name": "A", "price": 5000}]')).toEqual([{ name: 'A', price: 5000 }])
  })

  it('parses markdown-fenced output', () => {
    expect(parseOcrJson('```json\n[{"name": "B", "price": 10000}]\n```')).toEqual([
      { name: 'B', price: 10000 },
    ])
    expect(parseOcrJson('```\n[{"name": "C", "price": 15000}]\n```')).toEqual([
      { name: 'C', price: 15000 },
    ])
  })

  it('parses an array surrounded by prose', () => {
    expect(parseOcrJson('Here are the products:\n[{"name": "D", "price": 20000}]\nDone.')).toEqual([
      { name: 'D', price: 20000 },
    ])
  })

  it('throws when no array is present', () => {
    expect(() => parseOcrJson('Just text without any array')).toThrow('No JSON array found')
    expect(() => parseOcrJson('')).toThrow('No JSON array found')
  })

  it('throws on invalid JSON inside the array', () => {
    expect(() => parseOcrJson('[invalid json]')).toThrow()
  })

  it('strips a model-emitted priceFromDom (review A1, PR #366)', () => {
    // priceFromDom is the catalog path's cap exemption (issue #363) — it is
    // set by pipeline.ts catalogItemToRaw ONLY. The OCR path parses model
    // output, so a hallucinated flag must never survive: it would let the
    // OCR path waive its own MAX_PRICE misread guard.
    expect(parseOcrJson('[{"name": "E", "price": 2000000, "priceFromDom": true}]')).toEqual([
      { name: 'E', price: 2000000 },
    ])
  })
})

describe('validateProduct', () => {
  it('accepts a full valid product', () => {
    const [product, reason] = validateProduct(
      {
        name: 'Indomie Goreng Ayam Geprek',
        brand: 'Indomie',
        unit: '85 g',
        price: 15500,
        promo: ['DAPAT 5 pcs'],
        period: '7 - 20 Mei 2026',
      },
      'test.jpg'
    )
    expect(reason).toBeNull()
    expect(product!.name).toBe('Indomie Goreng Ayam Geprek')
    expect(product!.price).toBe(15500)
    expect(product!.imageSource).toBe('test.jpg')
    expect(product!.ocrRawPrice).toBe('15500')
  })

  it('rejects short and empty names', () => {
    expect(validateProduct({ name: 'X', price: 5000 }, 'test.jpg')).toEqual([
      null,
      'name_too_short',
    ])
    expect(validateProduct({ name: '', price: 5000 }, 'test.jpg')).toEqual([null, 'name_too_short'])
  })

  it('classifies an absent price as price_missing (issue #365)', () => {
    // The no-price lineup entries (hypermart) — expected and benign, not a
    // misread. The item is still dropped, only the reason differs.
    expect(validateProduct({ name: 'Product A' }, 'test.jpg')).toEqual([null, 'price_missing'])
    expect(validateProduct({ name: 'Product A', price: null }, 'test.jpg')).toEqual([
      null,
      'price_missing',
    ])
    expect(validateProduct({ name: 'Product A', price: '' }, 'test.jpg')).toEqual([
      null,
      'price_missing',
    ])
    expect(validateProduct({ name: 'Product A', price: '   ' }, 'test.jpg')).toEqual([
      null,
      'price_missing',
    ])
  })

  it('rejects garbage, zero, and sub-MIN prices as price_invalid', () => {
    expect(validateProduct({ name: 'Product A', price: '???' }, 'test.jpg')[1]).toBe(
      'price_invalid: ???'
    )
    expect(validateProduct({ name: 'Product A', price: 0 }, 'test.jpg')[1]).toBe('price_invalid: 0')
    expect(validateProduct({ name: 'Product A', price: '50' }, 'test.jpg')[1]).toBe(
      'price_invalid: 50'
    )
  })

  it('keeps the OCR misread cap on the OCR path (issue #363)', () => {
    expect(validateProduct({ name: 'Product A', price: 2000000 }, 'test.jpg')).toEqual([
      null,
      'price_invalid: 2000000',
    ])
  })

  it('accepts a DOM price above the OCR cap, still below MIN (issue #363)', () => {
    const [product, reason] = validateProduct(
      { name: 'Enfagrow A+ Neurapro 3 3.6 kg', price: 1685900, priceFromDom: true },
      't.jpg'
    )
    expect(reason).toBeNull()
    expect(product!.price).toBe(1685900)
    expect(
      validateProduct({ name: 'Product A', price: 'Rp 2.000.000', priceFromDom: true }, 't.jpg')[1]
    ).toBeNull()
    // Only the 1M ceiling is waived — the parse-level floor still rejects.
    expect(
      validateProduct({ name: 'Product A', price: '50', priceFromDom: true }, 't.jpg')[1]
    ).toBe('price_invalid: 50')
  })

  it('keeps exact-bound prices valid on both paths (review B1, PR #366)', () => {
    // The bounds are strict comparisons (value < MIN_PRICE, value >
    // MAX_PRICE): exactly 100 and exactly 1_000_000 were valid before #363
    // and must stay valid on BOTH paths — a future </<= or >/>= slip would
    // otherwise pass every strictly-inside-or-outside case.
    expect(validateProduct({ name: 'Product A', price: 100 }, 't.jpg')[0]!.price).toBe(100)
    expect(validateProduct({ name: 'Product A', price: 1_000_000 }, 't.jpg')[0]!.price).toBe(
      1_000_000
    )
    expect(
      validateProduct({ name: 'Product A', price: 100, priceFromDom: true }, 't.jpg')[0]!.price
    ).toBe(100)
    expect(
      validateProduct({ name: 'Product A', price: 1_000_000, priceFromDom: true }, 't.jpg')[0]!
        .price
    ).toBe(1_000_000)
    // One step outside either bound rejects on the OCR path…
    expect(validateProduct({ name: 'Product A', price: 99 }, 't.jpg')[1]).toBe('price_invalid: 99')
    expect(validateProduct({ name: 'Product A', price: 1_000_001 }, 't.jpg')[1]).toBe(
      'price_invalid: 1000001'
    )
    // …and on the DOM path only the floor still rejects.
    expect(
      validateProduct({ name: 'Product A', price: 1_000_001, priceFromDom: true }, 't.jpg')[1]
    ).toBeNull()
    expect(validateProduct({ name: 'Product A', price: 99, priceFromDom: true }, 't.jpg')[1]).toBe(
      'price_invalid: 99'
    )
  })

  it('preserves brand and defaults missing brand to null', () => {
    expect(
      validateProduct({ name: 'ABC Kecap', brand: 'ABC', price: 5000 }, 't.jpg')[0]!.brand
    ).toBe('ABC')
    expect(validateProduct({ name: 'Gula Pasir', price: 15000 }, 't.jpg')[0]!.brand).toBeNull()
  })

  it('keeps the raw OCR price string for debugging', () => {
    const [product] = validateProduct({ name: 'Item', price: 'Rp 5.000' }, 'test.jpg')
    expect(product!.price).toBe(5000)
    expect(product!.ocrRawPrice).toBe('Rp 5.000')
  })
})

describe('originalPrice sanitize (issue #367)', () => {
  it('flows through parseOcrJson untouched (model-controlled, unlike priceFromDom)', () => {
    expect(parseOcrJson('[{"name": "Teh Kotak", "price": 5000, "originalPrice": 6500}]')).toEqual([
      { name: 'Teh Kotak', price: 5000, originalPrice: 6500 },
    ])
  })

  it('keeps a valid original price on the validated product', () => {
    const [product] = validateProduct(
      { name: 'Teh Kotak 250ml', price: 5000, originalPrice: 'Rp 6.500' },
      'test.jpg'
    )
    expect(product!.originalPrice).toBe(6500)
  })

  it('defaults to null when the source shows no original price', () => {
    const [product] = validateProduct({ name: 'Teh Kotak 250ml', price: 5000 }, 'test.jpg')
    expect(product!.originalPrice).toBeNull()
  })

  it('maps garbage to null without rejecting the item', () => {
    const [product, reason] = validateProduct(
      { name: 'Teh Kotak 250ml', price: 5000, originalPrice: 'N/A' },
      'test.jpg'
    )
    expect(reason).toBeNull()
    expect(product!.originalPrice).toBeNull()
  })

  it('maps a negative value to null (domain guard, not a bounds check)', () => {
    const [product] = validateProduct(
      { name: 'Teh Kotak 250ml', price: 5000, originalPrice: -6500 },
      'test.jpg'
    )
    expect(product!.originalPrice).toBeNull()
  })

  it('is never bounds-checked — an absurd original price still rides', () => {
    // The MIN/MAX misread guards exist to protect the PAID price; a weird
    // strikethrough must never reject an otherwise valid item (issue #367).
    const [product] = validateProduct(
      { name: 'Teh Kotak 250ml', price: 5000, originalPrice: 99_999_999 },
      'test.jpg'
    )
    expect(product!.originalPrice).toBe(99_999_999)
  })
})

// ---------------------------------------------------------------------------
// memberPrice (issue #627 part 2)
// ---------------------------------------------------------------------------
//
// The member/app price is a SECOND printed price, not a discount: when a tile
// prints both, `price` is the shelf price and the member number rides
// `memberPrice`. The backend compares on the lower of the two, so the pipeline
// carries the printed value as-is (a member premium must not raise the price).
// A member-only tile keeps today's representation — `price` is the member price
// and `memberPrice` stays null, because the contract still requires `price`.
describe('memberPrice (issue #627 part 2)', () => {
  const tiles = memberPriceTiles()

  it('both prices: price is the shelf price, memberPrice is the member price', () => {
    const [product, reason] = validateProduct(tiles['bothPrices']![0]!, 'page.jpg')
    expect(reason).toBeNull()
    expect(product!.price).toBe(34900)
    expect(product!.memberPrice).toBe(32900)
    // The member price never leaks into the published promo/original fields.
    expect(product!.promo).toBeNull()
    expect(product!.originalPrice).toBeNull()
  })

  it('member-only: price is that price and memberPrice stays null', () => {
    const [product, reason] = validateProduct(tiles['memberOnly']![0]!, 'page.jpg')
    expect(reason).toBeNull()
    expect(product!.price).toBe(18900)
    expect(product!.memberPrice).toBeNull()
    // The badge text may be promo text; the member NUMBER is not.
    expect(product!.promo).toEqual(['Harga Member'])
  })

  it('shelf-only: memberPrice is null', () => {
    const [product, reason] = validateProduct(tiles['shelfOnly']![0]!, 'page.jpg')
    expect(reason).toBeNull()
    expect(product!.price).toBe(69900)
    expect(product!.memberPrice).toBeNull()
  })

  it('member > shelf (premium): the printed member price rides as-is', () => {
    // The backend compares on the LOWER of member and shelf, so a member
    // premium can never raise the payable price. The pipeline does not
    // silently drop the printed number: it is the honest observation.
    const [product, reason] = validateProduct(tiles['memberPremium']![0]!, 'page.jpg')
    expect(reason).toBeNull()
    expect(product!.price).toBe(39900)
    expect(product!.memberPrice).toBe(42900)
  })

  it('discount + member: shelf, strikethrough and member prices coexist', () => {
    const [product, reason] = validateProduct(tiles['discountAndMember']![0]!, 'page.jpg')
    expect(reason).toBeNull()
    expect(product!.price).toBe(42000)
    expect(product!.originalPrice).toBe(52000)
    expect(product!.memberPrice).toBe(39900)
  })

  it('parses a printed member string with Indonesian separators', () => {
    const [product] = validateProduct(
      { name: 'A 1 L', price: 34900, priceText: 'Rp 34.900', memberPrice: 'Rp 32.900' },
      'p.jpg'
    )
    expect(product!.memberPrice).toBe(32900)
  })

  it('nulls absent, blank, unparsable, negative and sub-floor member prices', () => {
    for (const memberPrice of [undefined, null, '', '   ', 'N/A', -5000, 0, 50]) {
      const [product, reason] = validateProduct(
        { name: 'A 1 L', price: 34900, memberPrice },
        'p.jpg'
      )
      expect(reason).toBeNull()
      expect(product!.memberPrice).toBeNull()
    }
  })

  it('never rejects a row over a bad member price — the shelf price still publishes', () => {
    const [product, reason] = validateProduct(
      { name: 'A 1 L', price: 34900, priceText: 'Rp 34.900', memberPrice: '???' },
      'p.jpg'
    )
    expect(reason).toBeNull()
    expect(product!.price).toBe(34900)
    expect(product!.memberPrice).toBeNull()
  })

  it('flows through parseOcrJson untouched (model-controlled, like originalPrice)', () => {
    expect(parseOcrJson('[{"name": "A 1 L", "price": 34900, "memberPrice": 32900}]')).toEqual([
      { name: 'A 1 L', price: 34900, memberPrice: 32900 },
    ])
  })

  it('rejects a row whose priceText quotes the member price instead of the shelf price', () => {
    // The prompt makes priceText the SHELF string when both are printed; a
    // model that quotes the member badge is self-inconsistent about `price`.
    const [product, reason] = validateProduct(
      { name: 'Minyak Goreng 2 L', price: 34900, priceText: 'Rp 32.900', memberPrice: 32900 },
      'p.jpg'
    )
    expect(product).toBeNull()
    expect(reason).toBe('price_text_mismatch: Rp 32.900')
  })
})

// ---------------------------------------------------------------------------
// priceText consistency (OCR prompt lab verdict §5.2)
// ---------------------------------------------------------------------------
//
// The prompt now asks the model to quote the printed Rupiah string. The check
// is deliberately self-consistency only: parse(quote) === price. It is a cheap
// reject path for digit/parse slips and the review trail that makes a stored
// price auditable — NOT a correctness proof (a consistently misread tile
// passes it, which is why the member/app-price prompt rule exists too).
describe('priceText consistency (verdict §5.2)', () => {
  it('accepts a row whose quote parses to the stored price', () => {
    const [product, reason] = validateProduct(
      { name: 'Indomie Mi Goreng 85 g', price: 3500, priceText: 'Rp 3.500' },
      'page.jpg'
    )
    expect(reason).toBeNull()
    expect(product!.price).toBe(3500)
    // The quote is a review trail, never a published field.
    expect(product).not.toHaveProperty('priceText')
  })

  it('accepts a bare quote with the Indonesian separator or a plain integer', () => {
    expect(
      validateProduct({ name: 'A 1 L', price: 8500, priceText: '8.500' }, 'p.jpg')[1]
    ).toBeNull()
    expect(
      validateProduct({ name: 'A 1 L', price: 8500, priceText: '8500' }, 'p.jpg')[1]
    ).toBeNull()
    expect(
      // A stray space inside the printed string is formatting, not a claim.
      validateProduct({ name: 'A 1 L', price: 8500, priceText: 'Rp 8 500' }, 'p.jpg')[1]
    ).toBeNull()
  })

  it('rejects a row whose quote disagrees with its price', () => {
    const [product, reason] = validateProduct(
      { name: 'Frisian Flag 1+ 900 g', price: 15000, priceText: 'Rp 16.000' },
      'page.jpg'
    )
    expect(product).toBeNull()
    expect(reason).toBe('price_text_mismatch: Rp 16.000')
    // The offending quote is useful in the log, useless as a histogram key.
    expect(reasonBucket(reason!)).toBe('price_text_mismatch')
  })

  it('rejects a digit-misread pair even when both numbers are plausible', () => {
    // 42.000 typed as 420.000 on a 900 g milk powder tile: a parse-valid
    // price, a quote that disagrees — exactly the silent digit slip the
    // check exists to catch.
    expect(
      validateProduct(
        { name: 'Frisian Flag 1+ 900 g', price: 420_000, priceText: 'Rp 42.000' },
        'page.jpg'
      )[1]
    ).toBe('price_text_mismatch: Rp 42.000')
  })

  it('parses a multi-amount quote as its FIRST amount — documented risk (thermos A1, PR #47)', () => {
    // A tile that prints a struck price beside the red one stores
    // price 34900 / originalPrice 44900 (the JAWA-6 broiler shape). If the model
    // quotes the struck string — or quotes both — parseIdrValue takes the first
    // amount, the quote "disagrees" with a price that is actually right, and
    // the row is rejected. The prompt asks for ONE string, so this is
    // off-instruction input; pinned here so a future prompt or parser decision
    // (e.g. accepting any amount that matches) is deliberate. Measured on the
    // verdict run: 0 of 136 candidate quotes carried more than one amount.
    expect(parseIdrValue('Rp 34.900 / 32.900')).toBe(34900)
    expect(
      validateProduct(
        { name: 'Ayam broiler uk 0,8-0,9kg', price: 34900, priceText: 'Rp 44.900' },
        'page.jpg'
      )[1]
    ).toBe('price_text_mismatch: Rp 44.900')
    expect(
      validateProduct(
        {
          name: 'Ayam broiler uk 0,8-0,9kg',
          price: 34900,
          priceText: 'Rp 44.900 / Rp 34.900',
        },
        'page.jpg'
      )[1]
    ).toBe('price_text_mismatch: Rp 44.900 / Rp 34.900')
  })

  it('ignores an absent, null or blank quote (not measured, not a mismatch)', () => {
    // Rows extracted before the field existed carry no quote at all.
    expect(validateProduct({ name: 'A 1 L', price: 15000 }, 'p.jpg')[1]).toBeNull()
    expect(validateProduct({ name: 'A 1 L', price: 15000, priceText: null }, 'p.jpg')[1]).toBeNull()
    expect(
      validateProduct({ name: 'A 1 L', price: 15000, priceText: '   ' }, 'p.jpg')[1]
    ).toBeNull()
  })

  it('does not mask an earlier reason: the order of the checks is fixed', () => {
    // A banner tile with a disagreeing quote is still an identity defect.
    expect(
      validateProduct(
        { name: 'All Variant 380g', price: 169900, priceText: 'Rp 16.900' },
        'p.jpg'
      )[1]
    ).toBe('banner_like')
    // A missing price is price_missing even if a quote is present.
    expect(
      validateProduct({ name: 'A 1 L', price: null, priceText: 'Rp 15.000' }, 'p.jpg')[1]
    ).toBe('price_missing')
  })

  it('is a first-class histogram bucket, not a silent `other`', () => {
    // The one list feeds status.json, the run report and the lab.
    expect(REJECT_REASONS).toContain('price_text_mismatch')
    expect(emptyRejectHistogram().price_text_mismatch).toBe(0)
    const histogram = emptyRejectHistogram()
    bumpReject(histogram, 'price_text_mismatch: Rp 16.000')
    expect(histogram.price_text_mismatch).toBe(1)
    expect(histogram.other).toBe(0)
  })
})

// ---------------------------------------------------------------------------
// Banner guard (issue #373 review item 3)
// ---------------------------------------------------------------------------
//
// Every rule must bite on the evidence shapes (41 of 1,004 published OCR rows
// were banner rows: "All Variant", "selected item", discount/multi-buy tiles)
// while a REAL product name that merely contains a promo word still publishes.
describe('banner_like guard (issue #373 review item 3)', () => {
  it.each([
    ['All Variant 380g', 169900],
    ['PediSure All Variant', 169900],
    ['Thai Body wash all variants', 49900],
    ['EVANGELINE EDP All Variant', 36500],
    ['Lifebuoy Shampoo *selected item', 18900],
  ])('rejects the variant/selection banner %s even with a real price', (name, price) => {
    const [product, reason] = validateProduct({ name, price }, 'page.jpg')
    expect(product).toBeNull()
    expect(reason).toBe('banner_like')
  })

  it.each([
    ['BELI 2 GRATIS 1', null],
    ['beli 3', null],
    ['diskon 20%', null],
    ['Diskon 50%', 0],
    ['GRATIS 1 PCS', null],
    ['20% off', null],
  ])('rejects the bare promo tile %s (no Rupiah price) as banner_like', (name, price) => {
    const [, reason] = validateProduct({ name, price }, 'page.jpg')
    expect(reason).toBe('banner_like')
  })

  it('rejects a repeated variant list as one banner, not three products', () => {
    const [, reason] = validateProduct(
      { name: 'PediaSure Coklat, Madu, Vanilla 380gr', price: 169900 },
      'page.jpg'
    )
    expect(reason).toBe('banner_like')
  })

  it.each([
    // A real product that merely CONTAINS a promo word still publishes: the
    // tile patterns are anchored to the WHOLE name, so these never match.
    ['Sabun Lifebuoy Diskon 20% 85g', '85 g', 4500],
    ['Beli 2 Gratis 1 Minyak Goreng 2L', '2 L', 34000],
    ['Gratis Sikat Gigi 1 Pcs', '1 pcs', 9000],
    ['Promo Diskon Hemat Kopi Kapal Api 165g', '165 g', 12500],
    // Two comma parts are a product name with a pack note, not a variant list.
    ['Bango Kecap Manis Pouch 520ml, 2 pcs', '520 ml', 22000],
    // Three parts, but the last is a size/pack note with no identity word —
    // ambiguity resolved in the product's favour, as the conservative rule
    // demands.
    ['Beras Pandan Wangi, Premium, 5 kg', '5 kg', 78000],
    ['Beng Beng, 20 g, 10 pcs', '200 g', 12000],
    // …and the same pack note welded to its number. `380gr` in the banner below
    // still carries "Vanilla", so treating a bare size token as a pack note in
    // either spelling keeps the banner bite AND stops a real product being
    // dropped for printing "68g" instead of "68 g".
    ['Chitato, Sapi Panggang, 68g', '68 g', 11000],
    ['Pepsodent, Herbal, 190g', '190 g', 12000],
    ['Beras Pandan Wangi, Premium, 5kg', '5 kg', 78000],
  ])('keeps the real product %s', (name, unit, price) => {
    const [product, reason] = validateProduct({ name, unit, price }, 'page.jpg')
    expect(reason).toBeNull()
    expect(product!.name).toBe(name)
  })

  it('runs BEFORE the price gates — a banner with no price reads banner_like, not price_missing', () => {
    // The 34 rejected banner names were split between price_missing and
    // price_invalid, hiding the real cause; the guard owns the reason now.
    const [, reason] = validateProduct({ name: 'BIOKUL All variants', price: null }, 'page.jpg')
    expect(reason).toBe('banner_like')
  })

  it('keeps name_too_short as the first gate', () => {
    const [, reason] = validateProduct({ name: 'Al', price: null }, 'page.jpg')
    expect(reason).toBe('name_too_short')
  })

  it('does not reject a promo word inside a normal product name on a priced tile', () => {
    const [product, reason] = validateProduct(
      { name: 'MIZONE Beli 2 Gratis 1 500ml', unit: '500 ml', price: 8000 },
      'page.jpg'
    )
    expect(reason).toBeNull()
    expect(product!.price).toBe(8000)
  })
})

// ---------------------------------------------------------------------------
// Membership badge pair rule (QA-04/C-1, 2026-11-18 OCR QA, #160)
// ---------------------------------------------------------------------------
//
// C-1: the member-price substitution is badge-specific — every OVO tile got
// the shelf/member pair, every HiCard tile (FRENZY 71.900/127.990, KAPAL API
// 20.490/22.290, KANZLER SINGLES 6.750/8.790) replaced the shelf price with
// the member price and left memberPrice null. The pipeline requires the pair
// when a badge prints and flags the member-only representation explicitly.

describe('membershipPairState (QA-04/C-1)', () => {
  it.each([
    [
      'pair: the badge printed and both prices arrived',
      { promo: ['HiCard Special Price'], price: 127990, memberPrice: 71900, originalPrice: 127990 },
      'pair',
    ],
    [
      'pair: OVO badge with the pair',
      { promo: ['OVO Special Price'], price: 18200, memberPrice: 15200, originalPrice: null },
      'pair',
    ],
    [
      'pair_missing: two printed prices, no member price classified',
      { promo: ['HiCard Special Price'], price: 71900, memberPrice: null, originalPrice: 127990 },
      'pair_missing',
    ],
    [
      'pair_missing: harga member chip, struck shelf beside the active price',
      { promo: ['Harga Member'], price: 20490, memberPrice: null, originalPrice: 22290 },
      'pair_missing',
    ],
    [
      'member_only: a lone price under a badge',
      { promo: ['HiCard Special Price'], price: 20490, memberPrice: null, originalPrice: null },
      'member_only',
    ],
    [
      'member_only: the struck price equals the active one (one distinct price)',
      { promo: ['OVO'], price: 20490, memberPrice: null, originalPrice: 20490 },
      'member_only',
    ],
    [
      'none: struck original + promo price without any badge (the DISKON shape)',
      { promo: ['Diskon 17%'], price: 5000, memberPrice: null, originalPrice: 6000 },
      'none',
    ],
    [
      'none: no promo text at all',
      { promo: null, price: 5000, memberPrice: null, originalPrice: 6000 },
      'none',
    ],
  ])('%s', (_label, item, expected) => {
    expect(membershipPairState(item)).toBe(expected)
  })

  it.each([
    ['HiCard', ['hicard special price']],
    ['HiCard spaced', ['hi card special price']],
    ['HiCard hyphenated', ['hi-card price']],
    ['member', ['Harga Member']],
    ['OVO', ['OVO Special Price']],
    ['app-only', ['app only price']],
  ])('binds the badge text %s (the prompt vocabulary)', (_label, promo) => {
    expect(
      membershipPairState({ promo, price: 71900, memberPrice: null, originalPrice: 127990 })
    ).toBe('pair_missing')
  })

  it.each([
    ['apple inside a word', ['Fresh Apple Juice']],
    ['apply inside a word', ['Diskon via aplikasi']],
    ['approval inside a word', ['Approved Quality']],
    ['november containing no marker', ['PROMO 1 HARI! 14 NOVEMBER']],
    ['a struck price with no badge', ['Diskon 45%']],
  ])('never matches marker fragments: %s', (_label, promo) => {
    expect(
      membershipPairState({ promo, price: 71900, memberPrice: null, originalPrice: 127990 })
    ).toBe('none')
  })
})

describe('validateProduct — membership pair rule (QA-04/C-1)', () => {
  it('rejects the QA-04 substitution shape as member_pair_missing', () => {
    // The Frenzy tile: two distinct prices printed, the badge unbound,
    // memberPrice null — publishing it would replace the shelf price with
    // the member number, undetectably.
    const [product, reason] = validateProduct(
      {
        name: 'FRENZY Kotak makan 12 set MT-7603',
        price: 71900,
        memberPrice: null,
        originalPrice: 127990,
        promo: ['HiCard Special Price'],
      },
      'JAWA-1.jpg'
    )
    expect(product).toBeNull()
    expect(reason).toBe('member_pair_missing')
  })

  it('keeps the correct pairs — the same-page tiles that already bound them', () => {
    const [product, reason] = validateProduct(
      {
        name: 'AJINOMOTO Chicken gyoza 600gr',
        price: 99900,
        memberPrice: 97900,
        promo: ['HiCard Special Price'],
      },
      'JAWA-1.jpg'
    )
    expect(reason).toBeNull()
    expect(product!.price).toBe(99900)
    expect(product!.memberPrice).toBe(97900)
  })

  it('publishes the explicit member-only representation (a lone price under a badge)', () => {
    const [product, reason] = validateProduct(
      {
        name: 'KAPAL API Coffee special bubuk 160gr',
        price: 20490,
        memberPrice: null,
        promo: ['HiCard Special Price'],
      },
      'JAWA-1.jpg'
    )
    expect(reason).toBeNull()
    expect(product!.price).toBe(20490)
    expect(product!.memberPrice).toBeNull()
  })

  it('the ordinary struck-original DISKON tile without a badge still validates', () => {
    const [product, reason] = validateProduct(
      {
        name: 'Teh Botol Sosro 450 ml',
        price: 5000,
        originalPrice: 6000,
        promo: ['Diskon 17%'],
      },
      'page.jpg'
    )
    expect(reason).toBeNull()
    expect(product!.price).toBe(5000)
  })

  it('the pair check runs after the member sanitize — a junk member price cannot reject', () => {
    // A badge with a two-price print AND an unusable memberPrice: the
    // sanitize nulls it, and the row then reads as pair_missing (the model
    // demonstrably dropped one of two printed prices), not as a junk-value
    // reject.
    const [, reason] = validateProduct(
      {
        name: 'FRENZY Kotak makan 12 set MT-7603',
        price: 71900,
        memberPrice: '???',
        originalPrice: 127990,
        promo: ['HiCard Special Price'],
      },
      'JAWA-1.jpg'
    )
    expect(reason).toBe('member_pair_missing')
  })
})

describe('validateProduct — date-qualified price reject (QA-01, 2026-11-18 OCR QA)', () => {
  it('rejects a tile whose only price is a one-day price for another day', () => {
    // Observed 2026-11-13; the tile only prices the 14-Nov flash.
    const [product, reason] = validateProduct(
      {
        name: 'Jeruk Shantang',
        price: 3490,
        promo: ['PROMO 1 HARI! 14 NOVEMBER'],
      },
      'promo.jpg',
      { observedDate: '2026-11-13' }
    )
    expect(product).toBeNull()
    expect(reason).toBe('price_date_mismatch')
  })

  it('rejects a one-day marker inside a multi-day sentence as price_date_mismatch', () => {
    // The B3 negative row (thermos review on this PR): "PROMO 1 HARI" over a
    // multi-day list is a contradiction — the flash price applies to one
    // unknowable day, so fail closed even when the observation sits INSIDE
    // the printed range. The row never stages, hence never publishes.
    const [product, reason] = validateProduct(
      {
        name: 'Jeruk Shantang',
        price: 3490,
        promo: ['PROMO 1 HARI! 25, 26 & 27 OKTOBER'],
      },
      'promo.jpg',
      { observedDate: '2026-10-26' }
    )
    expect(product).toBeNull()
    expect(reason).toBe('price_date_mismatch')
  })

  it('keeps the flash tile on the flash day itself', () => {
    const [product, reason] = validateProduct(
      {
        name: 'Jeruk Shantang',
        price: 3490,
        promo: ['PROMO 1 HARI! 14 NOVEMBER'],
      },
      'promo.jpg',
      { observedDate: '2026-11-14' }
    )
    expect(reason).toBeNull()
    expect(product!.price).toBe(3490)
  })

  it('keeps a tile with a covering branch (the QA-01 rows validate; selection is payload-side)', () => {
    const [product, reason] = validateProduct(
      {
        name: 'Jeruk Shantang',
        price: 3490,
        promo: ['PROMO 1 HARI! 14 NOVEMBER', 'HARGA PROMO 13 & 15 NOV 3.990'],
      },
      'promo.jpg',
      { observedDate: '2026-11-13' }
    )
    expect(reason).toBeNull()
    // Validation passes the OCR emission through untouched — the payload
    // substitutes the covering branch's price.
    expect(product!.price).toBe(3490)
  })

  it('the date gate is inert without an observedDate (legacy call sites, catalog items)', () => {
    const [product, reason] = validateProduct(
      { name: 'Jeruk Shantang', price: 3490, promo: ['PROMO 1 HARI! 14 NOVEMBER'] },
      'promo.jpg'
    )
    expect(reason).toBeNull()
    expect(product!.price).toBe(3490)
  })
})

describe('reject vocabulary (QA-01/QA-04 additions)', () => {
  it('buckets the new reasons into the shared histogram list', () => {
    expect(REJECT_REASONS).toContain('member_pair_missing')
    expect(REJECT_REASONS).toContain('price_date_mismatch')
    expect(reasonBucket('member_pair_missing')).toBe('member_pair_missing')
    expect(reasonBucket('price_date_mismatch')).toBe('price_date_mismatch')
  })

  it('starts a full histogram at zero with the new buckets present', () => {
    expect(emptyRejectHistogram().member_pair_missing).toBe(0)
    expect(emptyRejectHistogram().price_date_mismatch).toBe(0)
  })

  it('bumpReject counts the new buckets', () => {
    const histogram = emptyRejectHistogram()
    bumpReject(histogram, 'member_pair_missing')
    bumpReject(histogram, 'price_date_mismatch')
    bumpReject(histogram, 'price_date_mismatch')
    expect(histogram.member_pair_missing).toBe(1)
    expect(histogram.price_date_mismatch).toBe(2)
  })
})

// The priced-product shape under a selection marker (OCR QA 2026-11-18
// findings F6a/F6b, issue #160)
// ---------------------------------------------------------------------------
//
// F6a: three priced tiles per week were extracted then rejected
// `banner_like` because the tile's `*selected item` / `all variants`
// footnote pushed the marker rule over the threshold ("HEAD & SHOULDERS
// Shampoo 300ml *selected item" JAWA-1, "LIFEBUOY Shampoo botol 680ml
// *selected item" JAWA-5, "ZINC Shampoo 170ml all variants" JAWA-5 — the
// same shape recurs on LUX and GIV). F6b: Yomart Leaflet_46 p1 lost the
// "Tango 110 g BELI 2" dual-price block and "INDOFOOD Bumbu Racik" the same
// way. The fix tightens the banner signal — a marker row with a Rupiah
// price, an identity word outside the marker and a printed unit token is a
// priced product — instead of whitelisting names.
describe('banner_like guard — priced-product shape under a marker (F6a/F6b)', () => {
  it.each([
    // The five named QA examples. The first three are the F6a recoverable
    // misses; the last two are the F6b Yomart blocks, pinned so a BELI-N
    // dual-price shape and a plain family block can never drift into the
    // banner rules.
    ['HEAD & SHOULDERS Shampoo 300ml *selected item', '300 ml', 49900],
    ['LIFEBUOY Shampoo botol 680ml *selected item', '680 ml', 55900],
    ['ZINC Shampoo 170ml all variants', '170 ml', 17900],
    ['Tango 110 g BELI 2', '110 g', 23000],
    ['INDOFOOD Bumbu Racik', '20 g', 2500],
  ])('extracts the named QA tile %s as a product', (name, unit, price) => {
    const [product, reason] = validateProduct({ name, unit, price }, 'page.jpg')
    expect(reason).toBeNull()
    expect(product!.name).toBe(name)
    expect(product!.price).toBe(price)
  })

  it('keeps a BELI-N dual-price block a product when the second price rides promo', () => {
    // The Yomart dual-price shape: the shelf price in price/priceText, the
    // BELI-2 amount printed on the tile and reported in promo. One tile, one
    // product.
    const [product, reason] = validateProduct(
      { name: 'Tango 110 g BELI 2', unit: '110 g', price: 23000, promo: ['BELI 2 27.500'] },
      'page.jpg'
    )
    expect(reason).toBeNull()
    expect(product!.price).toBe(23000)
  })

  it('extracts a variant family with a printed size and price (the QA-05 Pediasure tile)', () => {
    // "Pediasure All Variant 800 g" 329.000 is one of QA-05's 13 confirmed
    // misses — a priced tile with a unit token and a brand identity must
    // publish even though it carries the marker.
    const [product, reason] = validateProduct(
      { name: 'Pediasure All Variant 800 g', unit: '800 g', price: 329000 },
      'page.jpg'
    )
    expect(reason).toBeNull()
    expect(product!.price).toBe(329000)
  })

  it('the model unit field carries the unit signal when the name omits the size', () => {
    const [product, reason] = validateProduct(
      { name: 'Sunsilk Shampoo *selected item', unit: '320 ml', price: 23000 },
      'page.jpg'
    )
    expect(reason).toBeNull()
    expect(product!.name).toBe('Sunsilk Shampoo *selected item')
  })

  it('still rejects the marker when no unit token exists anywhere', () => {
    // The historical banner shapes survive: a price and a brand are not
    // enough — a banner block has no size to print.
    const [, reason] = validateProduct(
      { name: 'Lifebuoy Shampoo *selected item', price: 18900 },
      'page.jpg'
    )
    expect(reason).toBe('banner_like')
    expect(validateProduct({ name: 'PediSure All Variant', price: 169900 }, 'page.jpg')[1]).toBe(
      'banner_like'
    )
  })

  it('still rejects a marker row whose only noun is the size ("All Variant 380g")', () => {
    // A size is not an identity: outside the marker nothing names a product.
    const [, reason] = validateProduct(
      { name: 'All Variant 380g', unit: '380 g', price: 169900 },
      'page.jpg'
    )
    expect(reason).toBe('banner_like')
  })

  it('still rejects the marker on an unpriced row (F3: the no-price BELI tiles)', () => {
    const [, reason] = validateProduct(
      { name: 'ZINC Shampoo 170ml all variants', price: null },
      'page.jpg'
    )
    expect(reason).toBe('banner_like')
  })

  it('still rejects the marker compound whose variant list the shape rescue would publish (A3)', () => {
    // "PediSure Coklat, Madu, Vanilla 380gr all variants" — priced + unit
    // token, so the priced-product shape rescues the marker; the variant-list
    // rule must still catch it. The marker words are a footnote, not an
    // alternate: stripped before the split, the last part is "Vanilla 380gr"
    // (two words, an identity) and the list is unambiguous.
    const [, withUnit] = validateProduct(
      { name: 'PediSure Coklat, Madu, Vanilla 380gr all variants', unit: '380 g', price: 169900 },
      'page.jpg'
    )
    expect(withUnit).toBe('banner_like')
    const [, nameOnlyUnit] = validateProduct(
      { name: 'PediSure Coklat, Madu, Vanilla 380gr all variants', price: 169900 },
      'page.jpg'
    )
    expect(nameOnlyUnit).toBe('banner_like')
  })

  it('marker stripping does not turn a pack-note part into a variant list (A3)', () => {
    // The strip only removes the marker words: a part with no identity word
    // ("68g") still keeps the row eligible, marker or not.
    const [product, reason] = validateProduct(
      { name: 'Chitato, Sapi Panggang, 68g all variants', unit: '68 g', price: 11000 },
      'page.jpg'
    )
    expect(reason).toBeNull()
    expect(product!.name).toBe('Chitato, Sapi Panggang, 68g all variants')
  })

  it('tile_unextracted is a first-class bucket the recall accounting can bump', () => {
    expect(REJECT_REASONS).toContain('tile_unextracted')
    expect(emptyRejectHistogram().tile_unextracted).toBe(0)
    const histogram = emptyRejectHistogram()
    bumpReject(histogram, 'tile_unextracted')
    expect(histogram.tile_unextracted).toBe(1)
    expect(histogram.other).toBe(0)
  })
})
