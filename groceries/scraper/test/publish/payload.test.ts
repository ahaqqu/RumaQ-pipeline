// Payload builder tests — product keys (haqita convention), period parsing,
// and schema round-trip through the shared Valibot schema from PR1.

import { createHash } from 'node:crypto'

import { describe, expect, it } from 'vite-plus/test'
import * as v from 'valibot'

import { loadConfig, storeBySlug } from '../../src/config.js'
import type { MatchOutcome } from '../../src/match/matcher.js'
import { validateProduct, type RawOcrItem, type ValidatedProduct } from '../../src/ocr/parse.js'
import {
  assertPayloadValid,
  buildPayload,
  clampProductKey,
  clampToCodePoint,
  ingestItemV2Schema,
  ingestPayloadV2Schema,
  INGEST_ITEM_CAPS,
  keyUnitReadings,
  keyedSizeMatches,
  makeProductKey,
  parsePeriod,
} from '../../src/publish/payload.js'

describe('makeProductKey', () => {
  it('slugs name, brand, and unit with the haqita -- convention', () => {
    expect(makeProductKey('Minyak Goreng Bimoli', 'Bimoli', '1 L')).toBe(
      'minyak-goreng-bimoli--bimoli--1-l'
    )
  })

  it('leaves empty segments for missing brand/unit', () => {
    expect(makeProductKey('Gula Pasir', null, null)).toBe('gula-pasir----')
  })

  it('collapses punctuation into single hyphens', () => {
    expect(makeProductKey('Chitato Sapi Panggang!', 'Chitato', '68 g')).toBe(
      'chitato-sapi-panggang--chitato--68-g'
    )
  })
})

describe('clampProductKey', () => {
  // Issue #207 item 3: the long-key clamp was pinned NOWHERE on the payload
  // side — naming.test.ts's D3 fixture re-derived the formula, so a
  // payload-side change failed nothing. These pins are the missing guard.
  it('passes a key at or under the contract cap through untouched', () => {
    const key = makeProductKey('Minyak Goreng Bimoli', 'Bimoli', '1 L')
    expect(key.length).toBeLessThanOrEqual(300)
    expect(clampProductKey(key)).toBe(key)
  })

  it('clamps a >300-char key to the cap with a deterministic sha1 suffix', () => {
    const long = makeProductKey(
      `Supersell ${'Extra Long Product Name Word '.repeat(15)} 500 g`,
      'supersell',
      '500-g'
    )
    expect(long.length).toBeGreaterThan(300)
    const clamped = clampProductKey(long)
    expect(clamped.length).toBeLessThanOrEqual(300)
    // Stable across runs: the same input clamps to the same value.
    expect(clampProductKey(long)).toBe(clamped)
    // The truncated head is a PREFIX of the original — the clamp truncates
    // the key, it does not re-derive it.
    expect(long.startsWith(clamped.slice(0, clamped.lastIndexOf('-')))).toBe(true)
    // The suffix FORMULA, pinned byte-exactly (#215 review B1): this hash
    // mirror is load-bearing — it is the only assertion here that fails if
    // the `sha1(full key), first 12 hex chars` suffix regresses (a plain
    // truncation with no suffix passes every other check below, and the
    // reviewer's mutation proved exactly that).
    const suffix = `-${createHash('sha1').update(long).digest('hex').slice(0, 12)}`
    expect(clamped).toBe(
      clampToCodePoint(long, INGEST_ITEM_CAPS.productKey - suffix.length) + suffix
    )
  })

  it('two distinct long keys never collapse onto one clamped key', () => {
    const a = clampProductKey(
      makeProductKey(`Alpha ${'Very Long Product Name '.repeat(15)} 500 g`, 'alpha', '500-g')
    )
    const b = clampProductKey(
      makeProductKey(`Beta ${'Very Long Product Name '.repeat(15)} 500 g`, 'beta', '500-g')
    )
    expect(a).not.toBe(b)
  })

  it('two long keys that differ only PAST the cut stay distinct (#215 review B1)', () => {
    // The anti-collapse proof the fixture above cannot give: those heads
    // differ, so a suffix-less plain truncation separates them too. THESE
    // keys agree through their first ~370 chars — well past the 287-char
    // cut (300 cap minus the 13-char `-` + 12-hex suffix) — so plain
    // truncation would collide them onto one identity. Only the hash
    // suffix keeps the pair apart; the clamped keys must stay distinct.
    const common = 'supersell extra long product name prefix '.repeat(9)
    const a = makeProductKey(`${common}variant aa`, 'supersell', '500-g')
    const b = makeProductKey(`${common}variant bb`, 'supersell', '500-g')
    expect(a).not.toBe(b)
    expect(a.length).toBeGreaterThan(INGEST_ITEM_CAPS.productKey)
    expect(b.length).toBeGreaterThan(INGEST_ITEM_CAPS.productKey)
    const suffixLength = '-'.length + 12 // `-` + the sha1 prefix the formula carries
    expect(a.slice(0, INGEST_ITEM_CAPS.productKey - suffixLength)).toBe(
      b.slice(0, INGEST_ITEM_CAPS.productKey - suffixLength)
    )
    const clampedA = clampProductKey(a)
    const clampedB = clampProductKey(b)
    expect(clampedA).not.toBe(clampedB)
    expect(clampedA.length).toBeLessThanOrEqual(INGEST_ITEM_CAPS.productKey)
    expect(clampedB.length).toBeLessThanOrEqual(INGEST_ITEM_CAPS.productKey)
  })

  it('a clamped key loses its keyed segments (the documented keyed-size edge)', () => {
    // The clamp truncates the HEAD to the cap minus the suffix, so a >300-key
    // loses its `--brand--unit` tail: no readings, and the keyed-size
    // authority treats it as NOT keyed-sized (index-match.ts documents this
    // rare pre-existing edge and defines its rule on the unclamped format).
    const clamped = clampProductKey(
      makeProductKey(
        `Supersell ${'Extra Long Product Name Word '.repeat(15)} 500 g`,
        'supersell',
        '500-g'
      )
    )
    expect(clamped.length).toBeLessThanOrEqual(300)
    expect(keyUnitReadings(clamped)).toEqual([])
    expect(keyedSizeMatches(clamped, { quantity: 500, unit: 'g', packCount: 1 })).toBe(false)
  })
})

describe('keyUnitReadings — the keyed-unit readers (issue #207: exported, single source)', () => {
  it('plain and decimal readings of a digit-hyphen-digit segment', () => {
    expect(keyUnitReadings('chiki-stick-chocolate--chiki--58-5-g-pack')).toEqual([
      '58 5 g pack',
      '58,5 g pack',
    ])
  })

  it('a single reading when plain and decimal agree', () => {
    expect(keyUnitReadings('bimoli-minyak-goreng--bimoli--2-l-pouch')).toEqual(['2 l pouch'])
    expect(keyUnitReadings('gula-pasir----')).toEqual([''])
  })

  it('no segments → no readings', () => {
    expect(keyUnitReadings('not-a-key')).toEqual([])
  })
})

describe('parsePeriod', () => {
  it.each([
    ['7 - 20 Mei 2026', ['2026-05-07', '2026-05-20']],
    ['14-17 Mei 2026', ['2026-05-14', '2026-05-17']],
    ['Berlaku 1-15 Mei 2026', ['2026-05-01', '2026-05-15']],
  ])('parses ranges: %s', (period, expected) => {
    expect(parsePeriod(period)).toEqual(expected)
  })

  it('parses end-only dates', () => {
    expect(parsePeriod('s/d 20 Mei 2026')).toEqual([null, '2026-05-20'])
    expect(parsePeriod('Valid until 15 May 2026')).toEqual([null, '2026-05-15'])
    expect(parsePeriod('20 Mei 2026')).toEqual([null, '2026-05-20'])
  })

  it('returns [null, null] for unparseable input', () => {
    expect(parsePeriod(null)).toEqual([null, null])
    expect(parsePeriod('Promo minggu ini')).toEqual([null, null])
    expect(parsePeriod('13 Xenos 2026')).toEqual([null, null])
  })

  it('returns null for impossible days', () => {
    expect(parsePeriod('45 Mei 2026')).toEqual([null, null])
    expect(parsePeriod('0 Mei 2026')).toEqual([null, null])
  })

  it('returns null for dates that do not exist in the month', () => {
    expect(parsePeriod('31 Apr 2026')).toEqual([null, null])
    expect(parsePeriod('30 Feb 2026')).toEqual([null, null]) // 2026 is not a leap year
    expect(parsePeriod('29 Feb 2028')).toEqual([null, '2028-02-29']) // 2028 is
  })

  it('fails closed when an end of a range is an impossible day (#187 review A5)', () => {
    // The impossible end used to half-publish (["2026-05-30", null] — an
    // open-ended window); A5 decided fail-closed: a range publishes both
    // bounds or nothing.
    expect(parsePeriod('30 - 45 Mei 2026')).toEqual([null, null])
  })
})

describe('buildPayload', () => {
  const config = loadConfig()
  const superindo = storeBySlug(config, 'superindo')!

  const [product] = validateProduct(
    {
      name: 'Minyak Goreng Bimoli',
      brand: 'Bimoli',
      unit: '1 L',
      price: 21500,
      promo: ['Diskon 15%', 'MAX 2'],
      period: '22 - 28 Okt 2026',
    },
    'promo_abc.jpg'
  )

  it('builds a payload that validates against the shared ingest schema', () => {
    const payload = buildPayload({
      stores: [superindo],
      images: [
        {
          storeSlug: 'superindo',
          brochureUrl: 'https://www.superindo.co.id/promosi/katalog-super-hemat/',
          products: [product!],
        },
      ],
      scrapedAt: '2026-10-24T23:00:05Z',
    })
    expect(v.safeParse(ingestPayloadV2Schema, payload).success).toBe(true)
    expect(payload.items).toHaveLength(1)
    const item = payload.items[0]!
    // The item-derived key is the naming normalizer's v2 key (the naming key
    // switch): the mined/field brand leads the name segment, the keyed unit
    // carries the normalized size (`1 L`), packaging tail empty.
    expect(item.productKey).toBe('bimoli-minyak-goreng--bimoli--1-l')
    // v2 raw fields: the source strings ride verbatim; the v1 name/brand/unit
    // keys are gone (clean break — strictObject would reject them).
    expect(item.rawName).toBe('Minyak Goreng Bimoli')
    expect(item.rawBrand).toBe('Bimoli')
    expect(item.rawUnit).toBe('1 L')
    expect(item).not.toHaveProperty('name')
    expect(item).not.toHaveProperty('brand')
    expect(item).not.toHaveProperty('unit')
    expect(item.price).toBe(21500)
    expect(item.promoLabel).toBe('Diskon 15%; MAX 2')
    expect(item.validFrom).toBe('2026-10-22')
    expect(item.validUntil).toBe('2026-10-28')
    expect(item.observedDate).toBe('2026-10-24')
    expect(item.matchMethod).toBe('solo')
    expect(item.matchConfidence).toBe(1.0)
    expect(item.brochureUrl).toBe('https://www.superindo.co.id/promosi/katalog-super-hemat/')
    expect(payload.stores[0]).toEqual({
      slug: 'superindo',
      name: 'Superindo',
      region: 'jakarta',
      website: 'https://www.superindo.co.id/',
      // Issue #25: stores outside a family emit explicit null (the payload
      // convention) — the field is additive in the contract.
      family: null,
    })
  })

  it('emits the declared family on the wire for a family store (issue #25)', () => {
    // lotte-grosir declares family 'lotte' (owner X4); the contract's
    // ingestStoreSchema carries the field nullish, so this payload validates.
    const grosir = { ...config.stores.find((s) => s.slug === 'lotte-grosir')! }
    const payload = buildPayload({
      stores: [grosir],
      images: [
        {
          storeSlug: 'lotte-grosir',
          brochureUrl: 'https://order.lottemart.co.id/promo-detail/harga-spesial?page=1',
          sourceUrl: 'https://order.lottemart.co.id/promo-detail/harga-spesial?page=1',
          products: [product!],
        },
      ],
      scrapedAt: '2026-11-16T23:00:05Z',
    })
    expect(v.safeParse(ingestPayloadV2Schema, payload).success).toBe(true)
    expect(payload.stores[0]).toMatchObject({ slug: 'lotte-grosir', family: 'lotte' })
  })

  it('omits stores with no items', () => {
    const payload = buildPayload({
      stores: config.stores,
      images: [{ storeSlug: 'superindo', brochureUrl: null, products: [product!] }],
      scrapedAt: '2026-10-24T23:00:05Z',
    })
    expect(payload.stores.map((s) => s.slug)).toEqual(['superindo'])
  })

  it('derives observedDate per batch so a cross-day replay keeps the extraction date', () => {
    // An outbox line written on day 1, replayed by a day-3 run: the upsert
    // conflict key includes observed_date, so the replay must keep day 1.
    const payload = buildPayload({
      stores: [superindo],
      images: [
        {
          storeSlug: 'superindo',
          brochureUrl: null,
          products: [product!],
          scrapedAt: '2026-10-24T23:00:05Z',
        },
        // Legacy/current-run batch without a per-batch timestamp → run date.
        { storeSlug: 'superindo', brochureUrl: null, products: [product!] },
      ],
      scrapedAt: '2026-10-26T23:00:05Z',
    })
    expect(payload.items).toHaveLength(2)
    expect(payload.items[0]!.observedDate).toBe('2026-10-24') // extraction day
    expect(payload.items[1]!.observedDate).toBe('2026-10-26') // this run's day
  })

  it('produces an empty-but-valid payload with no images', () => {
    const payload = buildPayload({
      stores: [superindo],
      images: [],
      scrapedAt: '2026-10-24T23:00:05Z',
    })
    expect(payload.items).toEqual([])
    expect(payload.stores).toEqual([])
    expect(v.safeParse(ingestPayloadV2Schema, payload).success).toBe(true)
  })

  it('assertPayloadValid passes what buildPayload produced', () => {
    const payload = buildPayload({
      stores: [superindo],
      images: [{ storeSlug: 'superindo', brochureUrl: null, products: [product!] }],
      scrapedAt: '2026-10-24T23:00:05Z',
    })
    expect(() => assertPayloadValid(payload)).not.toThrow()
  })

  it('assertPayloadValid rejects violations the type system cannot catch', () => {
    const payload = buildPayload({
      stores: [superindo],
      images: [{ storeSlug: 'superindo', brochureUrl: null, products: [product!] }],
      scrapedAt: '2026-10-24T23:00:05Z',
    })
    expect(() =>
      assertPayloadValid({ ...payload, items: [{ ...payload.items[0]!, price: -1 }] })
    ).toThrow(/failed validation/)
    // Out-of-range confidence — still a number, so the type system is silent.
    expect(() =>
      assertPayloadValid({
        ...payload,
        items: [{ ...payload.items[0]!, matchConfidence: 1.5 }],
      })
    ).toThrow(/failed validation/)
  })
})

describe('buildPayload — unit normalization (issue #368 phase A)', () => {
  const config = loadConfig()
  const superindo = storeBySlug(config, 'superindo')!

  const build = (products: RawOcrItem[]) =>
    buildPayload({
      stores: [superindo],
      images: [
        {
          storeSlug: 'superindo',
          brochureUrl: null,
          products: products
            .map((raw) => validateProduct(raw, 'promo.jpg')[0])
            .filter((p) => p != null),
        },
      ],
      scrapedAt: '2026-11-01T23:00:05Z',
    })

  it('carries unitQty/unitQtyUnit/unitPrice when the unit normalizes (owner example)', () => {
    const payload = build([
      { name: 'Beras Pandan Wangi 5kg', brand: null, unit: null, price: 550000 },
    ])
    const item = payload.items[0]!
    expect(item.unitQty).toBe(5000)
    expect(item.unitQtyUnit).toBe('g')
    expect(item.unitPrice).toBe(110000)
    // same-category comparison is the point: 1kg vs 5kg beras share a scale
    const ramos = build([{ name: 'Beras Ramos 1kg', brand: null, unit: null, price: 100000 }])
    expect(ramos.items[0]!.unitPrice).toBe(100000)
  })

  it('derives both the field-parsed and name-fallback paths plus the per-gram math', () => {
    const payload = build([
      { name: 'IKAN SHISAMO PCK 150GR', brand: null, unit: '150 g', price: 36900 },
      { name: 'BIG SOFT DRINK LEMON LIME BTL 1L', brand: null, unit: '1 L', price: 21500 },
      { name: 'AYAM PEJANTAN', brand: null, unit: 'pcs', price: 60000 },
    ])
    expect(payload.items[0]!.unitQty).toBe(150)
    expect(payload.items[0]!.unitPrice).toBe(246000)
    expect(payload.items[1]!.unitQtyUnit).toBe('ml')
    expect(payload.items[1]!.unitPrice).toBe(21500)
    expect(payload.items[2]!.unitQty).toBe(1)
    expect(payload.items[2]!.unitPrice).toBe(60000)
  })

  it('carries explicit nulls when nothing normalizes — never blocks the payload', () => {
    const payload = build([
      { name: "APEL ROCKIT 2'S PCK", brand: null, unit: "2'S", price: 25000 },
      { name: 'CABE PAPRIKA HIJAU PCK', brand: null, unit: null, price: 30000 },
    ])
    for (const item of payload.items) {
      expect(item.unitQty).toBeNull()
      expect(item.unitQtyUnit).toBeNull()
      expect(item.unitPrice).toBeNull()
    }
    expect(() => assertPayloadValid(payload)).not.toThrow()
  })

  it('the derived fields validate against the shared schema', () => {
    const payload = build([
      { name: 'Beras Pandan Wangi 5kg', brand: null, unit: null, price: 550000 },
    ])
    expect(v.safeParse(ingestPayloadV2Schema, payload).success).toBe(true)
  })

  it('v2 optional fields may be absent — the schema is nullish, not required', () => {
    const payload = build([
      { name: 'Minyak Goreng Bimoli', brand: null, unit: '1 L', price: 21500 },
    ])
    const sparse = { ...payload.items[0]! }
    delete (sparse as Record<string, unknown>).unitQty
    delete (sparse as Record<string, unknown>).unitQtyUnit
    delete (sparse as Record<string, unknown>).unitPrice
    expect(v.parse(ingestItemV2Schema, sparse)).toMatchObject({
      productKey: sparse.productKey,
      price: 21500,
    })
  })

  it('rejects out-of-domain derived values (strictObject contract drift)', () => {
    const payload = build([
      { name: 'Beras Pandan Wangi 5kg', brand: null, unit: null, price: 550000 },
    ])
    for (const override of [
      { unitQty: 0 },
      { unitQty: -5 },
      { unitQtyUnit: 'kg' },
      { unitPrice: -1 },
    ]) {
      expect(v.safeParse(ingestItemV2Schema, { ...payload.items[0]!, ...override }).success).toBe(
        false
      )
    }
  })
})

describe('buildPayload — bonus-pack unit totals (C-3, 2026-11-18 OCR QA)', () => {
  const config = loadConfig()

  const build = (storeSlug: string, products: RawOcrItem[]) =>
    buildPayload({
      stores: [storeBySlug(config, storeSlug)!],
      images: [
        {
          storeSlug,
          brochureUrl: null,
          products: products
            .map((raw) => validateProduct(raw, 'promo.jpg')[0])
            .filter((p) => p != null),
        },
      ],
      scrapedAt: '2026-11-12T13:00:07Z',
    })

  it.each([
    [
      'GLADE 70+5g bag — the total is 75 g, unit_price 133.333/kg',
      'indomaret',
      {
        name: 'GLADE Air Freshener One For All 70+5g bag semua varian',
        brand: 'GLADE',
        unit: '70+5g bag',
        price: 10000,
      },
      { unitQty: 75, unitQtyUnit: 'g', unitPrice: 133333 },
    ],
    [
      'HIT 600/600+50ml — the X+Y form inside the slash-variant prefix totals 650 ml',
      'indomaret',
      {
        name: 'HIT Insektisida Spray 600/600+50ml klg semua varian',
        brand: 'HIT',
        unit: '600/600+50ml klg',
        price: 37900,
      },
      { unitQty: 650, unitQtyUnit: 'ml', unitPrice: 58308 },
    ],
    [
      'STELLA 350+50ml — the total is 400 ml, unit_price 67.250/l',
      'indomaret',
      {
        name: 'STELLA Air Freshener Raja Ampat Lagoon 350+50ml klg',
        brand: 'STELLA',
        unit: '350+50ml klg',
        price: 26900,
      },
      { unitQty: 400, unitQtyUnit: 'ml', unitPrice: 67250 },
    ],
  ])('%s', (_label, store, raw, expected) => {
    const payload = build(store, [raw])
    expect(payload.items[0]).toMatchObject(expected)
    expect(() => assertPayloadValid(payload)).not.toThrow()
  })

  it('the QA INDOMIE karton: per-pack size on a karton price publishes NO unit_price', () => {
    // Price 111.900 is the karton price (the promo ladder is "maks. 4 krt");
    // no field says how much one karton holds, so a wrong 1.621.739/kg
    // (price / 69 g) is replaced by nothing — missing beats corrupt.
    const payload = build('superindo', [
      {
        name: 'INDOMIE MI INSTANT SOTO MIE, AYAM BAWANG PCK 69GR',
        brand: 'Indomie',
        unit: '69 GR',
        price: 111900,
        promo: ['SUPER PROMO!', 'HARGA SPESIAL', 'BELI 5 Rp 14.500', 'maks. 4 krt'],
      },
    ])
    const item = payload.items[0]!
    expect(item.unitQty).toBeNull()
    expect(item.unitQtyUnit).toBeNull()
    expect(item.unitPrice).toBeNull()
    // The size identity is NOT the price basis — the key stays the per-pack
    // tuple, so ingest's size write is untouched by the guard.
    expect(item.size).toMatchObject({ quantity: 69, unit: 'g' })
    expect(() => assertPayloadValid(payload)).not.toThrow()
  })

  it('a karton whose fields carry the isi count publishes the multiplied total', () => {
    const payload = build('indomaret', [
      {
        name: 'MINYAK GORENG KARTON ISI : 24 BTL',
        brand: null,
        unit: '330ML',
        price: 190000,
      },
    ])
    expect(payload.items[0]).toMatchObject({ unitQty: 7920, unitQtyUnit: 'ml', unitPrice: 23990 })
  })

  it('the correct single-quantity path is byte-identical', () => {
    const payload = build('indomaret', [
      { name: 'ANCHOR Whip cream 200ml', brand: 'ANCHOR', unit: '200ml', price: 45500 },
      { name: 'HIT Insektisida Spray 600/650ml klg', brand: 'HIT', unit: null, price: 37900 },
      { name: 'Pampers 6 x 200 ml', brand: null, unit: '6 x 200 ml', price: 60000 },
    ])
    expect(payload.items[0]).toMatchObject({ unitQty: 200, unitQtyUnit: 'ml', unitPrice: 227500 })
    // A slash-size range already totals via the canonical scan — no seam.
    expect(payload.items[1]).toMatchObject({ unitQty: 650, unitQtyUnit: 'ml', unitPrice: 58308 })
    // The multipack total stays the canonical listed total.
    expect(payload.items[2]).toMatchObject({ unitQty: 1200, unitQtyUnit: 'ml', unitPrice: 50000 })
  })
})

describe('buildPayload — size tuple (pipeline #116)', () => {
  const config = loadConfig()
  const superindo = storeBySlug(config, 'superindo')!

  const build = (products: RawOcrItem[]) =>
    buildPayload({
      stores: [superindo],
      images: [
        {
          storeSlug: 'superindo',
          brochureUrl: null,
          products: products
            .map((raw) => validateProduct(raw, 'promo.jpg')[0])
            .filter((p) => p != null),
        },
      ],
      scrapedAt: '2026-11-11T23:00:05Z',
    })

  // Design §8.2: the tuple is per-pack, base unit, packCount explicit. The
  // parser pair is shared with the index item evidence, so `pcs` and
  // `400 s` pin the actual shared behaviour (see the correction note below).
  it.each([
    ['280gram', { quantity: 280, unit: 'g', packCount: 1 }],
    ['1kg', { quantity: 1000, unit: 'g', packCount: 1 }],
    ['1 kg', { quantity: 1000, unit: 'g', packCount: 1 }],
    ['6 x 200 ml', { quantity: 200, unit: 'ml', packCount: 6 }],
    ['2 L', { quantity: 2000, unit: 'ml', packCount: 1 }],
    ['2000 ml', { quantity: 2000, unit: 'ml', packCount: 1 }],
    // §8.2's table correction: `400 s` reads as the count family in the
    // shared tuple parser ('s' is a count token), so it carries 400 pcs.
    ['400 s', { quantity: 400, unit: 'pcs', packCount: 1 }],
  ])('carries the per-pack identity tuple for %s', (unit, size) => {
    const payload = build([{ name: 'Fitmee Beras Porang', brand: null, unit, price: 62700 }])
    expect(payload.items[0]!.size).toEqual(size)
  })

  it('keeps the tuple per-pack while unitQty stays the listed total', () => {
    const payload = build([
      { name: 'Minyak Goreng', brand: null, unit: '6 x 200 ml', price: 60000 },
    ])
    expect(payload.items[0]!.unitQty).toBe(1200) // unit-price math uses the total
    expect(payload.items[0]!.size).toEqual({ quantity: 200, unit: 'ml', packCount: 6 })
  })

  it('omits the field when the structured unit proves no size', () => {
    const payload = build([
      { name: 'Beras Ramos', brand: null, unit: null, price: 89000 },
      // Fraction notation is unprovable, not a size: without the shared
      // guard the parser would scan the trailing "2 kg" and invent 2000 g.
      { name: 'Gula Pasir', brand: null, unit: '1/2 kg', price: 15000 },
      { name: 'Tepung Terigu', brand: null, unit: '½ kg', price: 14000 },
      // The tuple parser has no grammar for "butir"; #119 stays out of P3.
      { name: 'Telur Ayam', brand: null, unit: '10 butir', price: 30000 },
      // §8.2's table correction: a bare count token carries no number, so the
      // shared tuple parser has no quantity for it. Sending a tuple here that
      // the index item evidence cannot reproduce would break the symmetry
      // between the wire and the exact-size tier (that needs a matcher change).
      { name: 'Ayam Pejantan', brand: null, unit: 'pcs', price: 60000 },
    ])
    for (const item of payload.items) expect(item).not.toHaveProperty('size')
    // Absent is not a validation failure: the field is additive-nullish.
    expect(() => assertPayloadValid(payload)).not.toThrow()
  })

  // Review A2: the parser is best-effort, but a value the strict
  // `ingestSizeSchema` rejects would fail the WHOLE payload at
  // assertPayloadValid — and a replayed outbox line would replay that failure
  // every night. These tuples are refused before they reach the item.
  it.each([
    ['2.5 x 200 ml'], // fractional packCount from "N x M unit"
    ['2,5 x 200 ml'], // the same with the comma decimal separator
    ['0 x 200 ml'], // zero packs
    ['2.5 s'], // fractional count: half a piece is not an identity
    [`${'9'.repeat(400)} g`], // non-finite quantity (JSON would turn it into null)
  ])('refuses a tuple the strict contract cannot carry (%s)', (unit) => {
    const payload = build([{ name: 'Minyak Goreng', brand: null, unit, price: 20000 }])
    expect(payload.items[0]).not.toHaveProperty('size')
    expect(() => assertPayloadValid(payload)).not.toThrow()
  })

  // Review A1: a MATCHED key is the identity the backend writes the tuple
  // under. The sighting's unit may differ from the key inside the gates'
  // tolerance ("900 ml" vs the 1 L key) or be unreadable (#119), and ingest's
  // first fill must not persist that disagreement as the product's identity.
  describe('matched keys constrain the tuple', () => {
    function buildMatched(
      raw: RawOcrItem,
      productKey: string,
      matchMethod: MatchOutcome['matchMethod'] = 'exact'
    ) {
      const [product] = validateProduct(raw, 'promo.jpg')
      if (!product) throw new Error('matched product failed validation')
      const outcomes = new Map<ValidatedProduct, MatchOutcome>([
        [product, { productKey, matchMethod, matchConfidence: 1, isNew: false }],
      ])
      return buildPayload({
        stores: [superindo],
        images: [{ storeSlug: 'superindo', brochureUrl: null, products: [product] }],
        scrapedAt: '2026-11-11T23:00:05Z',
        outcomes,
      })
    }

    it('omits a size that disagrees with the matched key (tolerance-tier pair)', () => {
      // The 15% tier pairs 900 ml with the 1 L product; filling 900 ml under
      // the "1-l" key would strip the 1 L product of its exact-size tier.
      const payload = buildMatched(
        { name: 'Minyak Goreng Bimoli', brand: 'Bimoli', unit: '900 ml', price: 20000 },
        'minyak-goreng-bimoli--bimoli--1-l'
      )
      expect(payload.items[0]!.productKey).toBe('minyak-goreng-bimoli--bimoli--1-l')
      expect(payload.items[0]).not.toHaveProperty('size')
    })

    it('omits a size that disagrees with the matched key (unreadable-size pair)', () => {
      // #119: the pair is matched by name; the item reads 400 sheets, the
      // keyed unit 220 sheets. The item tuple must not become the key's.
      const payload = buildMatched(
        { name: 'Tisu Wajah Paseo', brand: 'Paseo', unit: '400 s', price: 15000 },
        'tisu-wajah-paseo--paseo--220-s'
      )
      expect(payload.items[0]).not.toHaveProperty('size')
    })

    it('emits the size when the matched key encodes the same tuple', () => {
      // Cross-spelling: the key's "2-l" and the item's "2000 ml" are one id.
      const payload = buildMatched(
        { name: 'Minyak Goreng Bimoli', brand: 'Bimoli', unit: '2000 ml', price: 21500 },
        'minyak-goreng-bimoli--bimoli--2-l'
      )
      expect(payload.items[0]!.size).toEqual({ quantity: 2000, unit: 'ml', packCount: 1 })
    })

    it('reads the decimal separator the key slug flattened', () => {
      // The slug turns "1,5 L" into "1-5-l"; the decimal reading must recover
      // the same tuple instead of parsing it as "5 l" (5000 ml).
      const payload = buildMatched(
        { name: 'Minyak Goreng Bimoli', brand: 'Bimoli', unit: '1,5 L', price: 30000 },
        'minyak-goreng-bimoli--bimoli--1-5-l'
      )
      expect(payload.items[0]!.size).toEqual({ quantity: 1500, unit: 'ml', packCount: 1 })
    })

    it('always emits for an item-derived key (solo/new entry)', () => {
      // Only a matched key constrains the tuple; a solo key is the item's own.
      const payload = buildMatched(
        { name: 'Minyak Goreng Bimoli', brand: 'Bimoli', unit: '900 ml', price: 20000 },
        'minyak-goreng-bimoli--bimoli--900-ml',
        'solo'
      )
      expect(payload.items[0]!.size).toEqual({ quantity: 900, unit: 'ml', packCount: 1 })
    })
  })

  it('never derives the tuple from the name (a name-borne size keys, but sends no size)', () => {
    // Alfamart shape: the size lives only in the name, the structured unit is
    // null. The unit price still normalizes from the name, but the payload
    // size must not be SENT — the structured-unit-only rule (design §2.4)
    // keeps the wire tuple off. The naming key switch moves the size INTO the
    // derived key's unit segment (`2-l-pouch`): B1 reads the name-borne size
    // for identity, while the payload `size` field still requires the
    // structured unit — key identity and wire size are different authorities.
    const payload = build([
      { name: 'FILMA Minyak Goreng Pouch 2 L', brand: 'Filma', unit: null, price: 34500 },
    ])
    expect(payload.items[0]!.unitQty).toBe(2000)
    expect(payload.items[0]!.productKey).toBe('filma-minyak-goreng--filma--2-l-pouch')
    expect(payload.items[0]).not.toHaveProperty('size')
  })

  it('gives the two Fitmee items distinct keys and distinct tuples', () => {
    const payload = build([
      { name: 'Fitmee Beras Porang', brand: null, unit: '280gram', price: 62700 },
      { name: 'Fitmee Beras Porang', brand: null, unit: '1kg', price: 206100 },
    ])
    // The v2 keyed units normalize the size spellings (C2: 280 gram → `280 g`,
    // 1 kg → `1 kg`) — the two sizes key apart exactly as the tuples do.
    expect(payload.items.map((item) => item.productKey)).toEqual([
      'fitmee-beras-porang----280-g',
      'fitmee-beras-porang----1-kg',
    ])
    expect(payload.items.map((item) => item.size)).toEqual([
      { quantity: 280, unit: 'g', packCount: 1 },
      { quantity: 1000, unit: 'g', packCount: 1 },
    ])
  })

  it('the built payload with sizes validates against the synced contract', () => {
    const payload = build([
      { name: 'Fitmee Beras Porang', brand: null, unit: '280gram', price: 62700 },
      { name: 'Minyak Goreng', brand: null, unit: '6 x 200 ml', price: 60000 },
      { name: 'Beras Ramos', brand: null, unit: null, price: 89000 },
    ])
    expect(() => assertPayloadValid(payload)).not.toThrow()
    expect(v.safeParse(ingestPayloadV2Schema, payload).success).toBe(true)
  })

  it('rejects an invalid size shape (the contract stays the boundary)', () => {
    const payload = build([
      { name: 'Fitmee Beras Porang', brand: null, unit: '280gram', price: 62700 },
    ])
    for (const override of [
      { size: { quantity: 280, packCount: 1 } }, // missing unit
      { size: { quantity: 0, unit: 'g', packCount: 1 } }, // non-positive
      { size: { quantity: 280, unit: 'kg', packCount: 1 } }, // not a base unit
      { size: { quantity: 280, unit: 'g', packCount: 0 } }, // packCount < 1
      { size: { quantity: 280, unit: 'g', packCount: 1.5 } }, // non-integer
      { size: { quantity: 280, unit: 'g', packCount: 1, extra: true } }, // strict
    ]) {
      expect(v.safeParse(ingestItemV2Schema, { ...payload.items[0]!, ...override }).success).toBe(
        false
      )
    }
  })
})

describe('buildPayload — sourceUrl (issue #380)', () => {
  const config = loadConfig()
  const superindo = storeBySlug(config, 'superindo')!

  const [product] = validateProduct(
    { name: 'Beras Ramos 5 kg', brand: null, unit: '5 kg', price: 89000 },
    'promo_abc.jpg'
  )

  it('carries the batch sourceUrl onto every item', () => {
    const payload = buildPayload({
      stores: [superindo],
      images: [
        {
          storeSlug: 'superindo',
          // The evidence URL the batch's observations publish — the R2 object
          // URL a live brochure run uploaded (issue #293).
          brochureUrl: '/api/brochures/superindo/20261024/page-1.jpg',
          // The retailer campaign page — distinct from the R2 object URL
          // the observation's brochureUrl stores.
          sourceUrl: 'https://www.superindo.co.id/promosi/katalog-super-hemat/',
          products: [product!],
        },
      ],
      scrapedAt: '2026-10-24T23:00:05Z',
    })
    const item = payload.items[0]!
    expect(item.sourceUrl).toBe('https://www.superindo.co.id/promosi/katalog-super-hemat/')
    expect(item.brochureUrl).toBe('/api/brochures/superindo/20261024/page-1.jpg')
  })

  it('emits explicit null (never undefined) when the batch has no source page', () => {
    // Legacy outbox lines predate the field — the replay must still build a
    // valid payload, and the absent value serializes as null per the
    // payload convention.
    const payload = buildPayload({
      stores: [superindo],
      images: [{ storeSlug: 'superindo', brochureUrl: null, products: [product!] }],
      scrapedAt: '2026-10-24T23:00:05Z',
    })
    expect(payload.items[0]!.sourceUrl).toBeNull()
    expect(() => assertPayloadValid(payload)).not.toThrow()
  })
})

describe('buildPayload — period correctness (QA-02/QA-03, 2026-11-18 OCR QA)', () => {
  const config = loadConfig()
  const superindo = storeBySlug(config, 'superindo')!

  const build = (images: { products: RawOcrItem[]; scrapedAt?: string }[]) =>
    buildPayload({
      stores: [superindo],
      images: images.map((image) => ({
        storeSlug: 'superindo',
        brochureUrl: null,
        ...image,
        products: image.products
          .map((raw) => validateProduct(raw, 'promo.jpg')[0])
          .filter((p) => p != null),
      })),
      scrapedAt: '2026-11-12T23:00:05Z',
    })

  it('corrects a misread OCR year to the observation year (the 28 JAWA-7 rows)', () => {
    // QA-02: every tile on the page carried "Promo periode 13-19 November
    // 2020" while the header printed 2026; the 2020 dates used to publish.
    const payload = build([
      {
        products: [
          { name: 'Susu UHT Ultra 1 L', price: 19900, period: 'Promo periode 13-19 November 2020' },
          { name: 'Beras Ramos 5 kg', price: 89000, period: 'Promo periode 13-19 November 2020' },
        ],
      },
    ])
    for (const item of payload.items) {
      expect(item.validFrom).toBe('2026-11-13')
      expect(item.validUntil).toBe('2026-11-19')
      expect(item.observedDate).toBe('2026-11-12')
    }
  })

  it('parses the validity window printed only inside the promo text (QA-03)', () => {
    // The Superindo shape: the promo sentence carries the dates and a
    // trailing price; the tile's period field carries the same sentence.
    const payload = build([
      {
        products: [
          {
            name: '365 Spicy Wings 450 g',
            price: 44900,
            promo: ['HARGA PROMO 16, 18,19 NOV 44.900'],
            period: 'HARGA PROMO 16, 18,19 NOV 44.900',
          },
        ],
      },
    ])
    expect(payload.items[0]!.validFrom).toBe('2026-11-16')
    expect(payload.items[0]!.validUntil).toBe('2026-11-19')
    // The promo label itself is untouched — measurement data.
    expect(payload.items[0]!.promoLabel).toBe('HARGA PROMO 16, 18,19 NOV 44.900')
  })

  it('QA-11(a): an Alfamart campaign window parses into the validity pair', () => {
    // The campaign page's own h1 window rides the catalog items verbatim
    // (stores/alfamart.ts); the payload turns it into validFrom/validUntil
    // through the same parsePeriod seam the OCR tile periods take. Before
    // this, every Alfamart observation published NULL/NULL although the page
    // states its window.
    const payload = build([
      {
        products: [
          {
            name: 'FILMA Minyak Goreng Pouch 2 L',
            price: 43700,
            period: 'JSM 20-23 November 2026',
          },
          {
            name: 'OATSIDE Susu Oat Cair Barista 1 L',
            price: 26900,
            period: 'JSM 20-23 November 2026',
          },
        ],
      },
    ])
    for (const item of payload.items) {
      expect(item.validFrom).toBe('2026-11-20')
      expect(item.validUntil).toBe('2026-11-23')
    }
  })

  it('QA-11(a): the live cross-year campaign window keeps its two years (C1)', () => {
    // The Frestea h1 (live-verified 2026-11-20): range2 in match/promo.ts
    // parses each dated half independently and boundYear keeps 2027 (|2027 −
    // 2026| = 1 is inside the plausibility window), so the cross-year pair
    // publishes. A regression in the range2/boundYear ordering is caught
    // here, not only by a live probe.
    const payload = build([
      {
        products: [
          {
            name: 'Frestea Starfestival 350 ml',
            price: 7500,
            period: 'Frestea Starfestival 16 November 2026 - 15 Februari 2027',
          },
        ],
      },
    ])
    expect(payload.items[0]!.validFrom).toBe('2026-11-16')
    expect(payload.items[0]!.validUntil).toBe('2027-02-15')
  })

  it('QA-11(a): a campaign page without a window keeps the period null', () => {
    // "no window → null period, never a wrong one": a heading that states no
    // window yields no CatalogItem.period, so nothing is inferred.
    const payload = build([
      { products: [{ name: 'FILMA Minyak Goreng Pouch 2 L', price: 43700, period: null }] },
    ])
    expect(payload.items[0]!.validFrom).toBeNull()
    expect(payload.items[0]!.validUntil).toBeNull()
  })

  it('a tile with no period inherits the page campaign period (sibling majority)', () => {
    // Three tiles carry the header, one carries nothing: the fourth inherits.
    const payload = build([
      {
        products: [
          { name: 'Teh Gelas 350 ml', price: 5000, period: 'Berlaku 16-19 NOV 2026' },
          { name: 'Rinso Detergent 700 g', price: 19900, period: 'Berlaku 16-19 NOV 2026' },
          { name: 'Minyak Goreng 2 L', price: 39900, period: 'Berlaku 16-19 NOV 2026' },
          { name: 'Kopi Sachet', price: 1500, period: null },
        ],
      },
    ])
    expect(payload.items[3]!.validFrom).toBe('2026-11-16')
    expect(payload.items[3]!.validUntil).toBe('2026-11-19')
    // The tiles that parsed their own header keep exactly the same window.
    for (const item of payload.items.slice(0, 3)) {
      expect(item.validFrom).toBe('2026-11-16')
      expect(item.validUntil).toBe('2026-11-19')
    }
  })

  it('a window printed once is one tile’s own — no campaign fallback from it', () => {
    const payload = build([
      {
        products: [
          { name: 'Teh Gelas 350 ml', price: 5000, period: 'Berlaku 16-19 NOV 2026' },
          { name: 'Kopi Sachet', price: 1500, period: null },
        ],
      },
    ])
    expect(payload.items[1]!.validFrom).toBeNull()
    expect(payload.items[1]!.validUntil).toBeNull()
  })

  it('the campaign fallback is per page, never across batches', () => {
    const payload = build([
      {
        products: [
          { name: 'Teh Gelas 350 ml', price: 5000, period: 'Berlaku 16-19 NOV 2026' },
          { name: 'Rinso Detergent 700 g', price: 19900, period: 'Berlaku 16-19 NOV 2026' },
        ],
      },
      { products: [{ name: 'Kopi Sachet', price: 1500, period: null }] },
    ])
    // The second batch has no parseable sibling — its tile stays null even
    // though the first batch on the same run derived a campaign period.
    expect(payload.items[2]!.validFrom).toBeNull()
    expect(payload.items[2]!.validUntil).toBeNull()
  })

  it('already-correct periods are not modified', () => {
    const payload = build([
      {
        products: [
          { name: 'Minyak Goreng 2 L', price: 39900, period: '22 - 28 Okt 2026' },
          { name: 'Beras Ramos 5 kg', price: 89000, period: '13-19 November 2026' },
        ],
      },
    ])
    expect(payload.items[0]!.validFrom).toBe('2026-10-22')
    expect(payload.items[0]!.validUntil).toBe('2026-10-28')
    expect(payload.items[1]!.validFrom).toBe('2026-11-13')
    expect(payload.items[1]!.validUntil).toBe('2026-11-19')
  })

  it('a replayed legacy batch is bounded against ITS OWN observation date', () => {
    // A 2020-era outbox line replayed today keeps the 2020 observed date and
    // its 2020 period — the bound anchors on the batch's scrapedAt, not on
    // the replaying run's clock.
    const payload = build([
      {
        scrapedAt: '2020-11-12T23:00:05Z',
        products: [{ name: 'Beras Ramos 5 kg', price: 89000, period: '13-19 November 2020' }],
      },
    ])
    expect(payload.items[0]!.observedDate).toBe('2020-11-12')
    expect(payload.items[0]!.validFrom).toBe('2020-11-13')
    expect(payload.items[0]!.validUntil).toBe('2020-11-19')
  })

  it('the raw period text rides the outbox product untouched for debugging', () => {
    // The outbox line serializes the validated products verbatim
    // (run-<scrapedAt>.jsonl), so the raw OCR period — corrected or not —
    // stays readable in the run artifact while the payload carries the
    // corrected dates.
    const raw: RawOcrItem = {
      name: 'Susu UHT Ultra 1 L',
      price: 19900,
      period: 'Promo periode 13-19 November 2020',
    }
    const [product] = validateProduct(raw, 'promo.jpg')
    const payload = build([{ products: [raw] }])
    expect(product!.period).toBe('Promo periode 13-19 November 2020')
    expect(JSON.stringify(payload.items[0])).not.toContain('13-19 November 2020')
    expect(payload.items[0]!.validFrom).toBe('2026-11-13')
  })

  it('the corrected items still validate against the shared contract', () => {
    const payload = build([
      {
        products: [
          { name: 'Susu UHT Ultra 1 L', price: 19900, period: 'Promo periode 13-19 November 2020' },
          {
            name: '365 Spicy Wings 450 g',
            price: 44900,
            period: 'HARGA PROMO 16, 18,19 NOV 44.900',
          },
        ],
      },
    ])
    expect(() => assertPayloadValid(payload)).not.toThrow()
    expect(v.safeParse(ingestPayloadV2Schema, payload).success).toBe(true)
  })
})

describe('buildPayload — memberPrice (issue #627 part 2)', () => {
  const config = loadConfig()
  const superindo = storeBySlug(config, 'superindo')!

  const build = (raw: RawOcrItem) => {
    const [product] = validateProduct(raw, 'page.jpg')
    if (!product) throw new Error('fixture product failed validation')
    const payload = buildPayload({
      stores: [superindo],
      images: [
        {
          storeSlug: 'superindo',
          brochureUrl: '/api/brochures/superindo/20261114/page-1.jpg',
          products: [product],
        },
      ],
      scrapedAt: '2026-11-14T23:00:05Z',
    })
    return { payload, product }
  }

  it('carries the member price into the v2 item and validates against the contract', () => {
    const { payload } = build({
      name: 'Minyak Goreng Sania 2 L',
      brand: 'Sania',
      unit: '2 L',
      price: 34900,
      priceText: 'Rp 34.900',
      memberPrice: 32900,
    })
    const item = payload.items[0]!
    expect(item.price).toBe(34900)
    expect(item.memberPrice).toBe(32900)
    // The producer's own gate and the shared schema both accept the item.
    expect(() => assertPayloadValid(payload)).not.toThrow()
    expect(v.safeParse(ingestItemV2Schema, item).success).toBe(true)
  })

  it('emits explicit null when the tile printed no member price (legacy rows too)', () => {
    const { payload } = build({ name: 'Beras Pandan Wangi 5 kg', price: 69900 })
    expect(payload.items[0]!.memberPrice).toBeNull()
    // Null, not a dropped key: the payload convention is explicit nulls.
    expect(JSON.stringify(payload.items[0])).toContain('"memberPrice":null')
    expect(() => assertPayloadValid(payload)).not.toThrow()
  })

  it('accepts a member price above the shelf price (the backend compares lower)', () => {
    const { payload } = build({
      name: 'Bimoli Minyak Goreng 2 L',
      brand: 'Bimoli',
      unit: '2 L',
      price: 39900,
      priceText: 'Rp 39.900',
      memberPrice: 42900,
    })
    expect(payload.items[0]!.price).toBe(39900)
    expect(payload.items[0]!.memberPrice).toBe(42900)
    expect(() => assertPayloadValid(payload)).not.toThrow()
  })

  it('the contract rejects out-of-domain member prices (schema proof)', () => {
    const { payload } = build({ name: 'Beras Pandan Wangi 5 kg', price: 69900 })
    for (const memberPrice of [-1, 1.5, '32900']) {
      expect(v.safeParse(ingestItemV2Schema, { ...payload.items[0]!, memberPrice }).success).toBe(
        false
      )
    }
  })
})

// ---------------------------------------------------------------------------
// QA-01 (2026-11-18 OCR QA, #160): date-qualified price selection by the
// observation date. The two defect rows verbatim: a "PROMO 1 HARI" flash
// price published under an observation date whose printed price was the
// dated "HARGA PROMO" branch instead.
// ---------------------------------------------------------------------------

describe('buildPayload — date-qualified price selection (QA-01, 2026-11-18 OCR QA)', () => {
  const config = loadConfig()
  const superindo = storeBySlug(config, 'superindo')!

  const build = (raw: RawOcrItem, scrapedAt = '2026-11-13T23:00:05Z') => {
    const [product] = validateProduct(raw, 'promo.jpg', { observedDate: scrapedAt.slice(0, 10) })
    if (!product) throw new Error('fixture product failed validation')
    return buildPayload({
      stores: [superindo],
      images: [
        {
          storeSlug: 'superindo',
          brochureUrl: null,
          products: [product],
        },
      ],
      scrapedAt,
    })
  }

  it('Jeruk Shantang: the 13-Nov observation publishes 3.990 (the 13 & 15 NOV branch)', () => {
    // The QA-01 defect row cb829fc3 published 3.490 — the one-day 14-Nov
    // flash price — under observed_date 2026-11-13, where the tile's own
    // text prices 3.990.
    const payload = build({
      name: 'Jeruk Shantang',
      price: 3490,
      priceText: 'Rp 3.490',
      promo: [
        'PROMO 1 HARI! 14 NOVEMBER',
        'DISKON 45%',
        'FRESH DEALS!',
        'SUMATERA Rp 4.790',
        'JATENG: JERUK SHANTANG PCK 24.500/pck',
        'HARGA PROMO 13 & 15 NOV 3.990',
        'SUMATERA Rp 4.990',
        'JATENG: JERUK SHANTANG PCK 27.500/pck',
      ],
    })
    const item = payload.items[0]!
    expect(item.price).toBe(3990)
    // The branch's own window rides the substituted price.
    expect(item.validFrom).toBe('2026-11-13')
    expect(item.validUntil).toBe('2026-11-15')
    expect(item.observedDate).toBe('2026-11-13')
    // The promo label stays the measurement trail (the flash chip included).
    expect(item.promoLabel).toContain('PROMO 1 HARI! 14 NOVEMBER')
    // The unit math recomputes on the published price: the DISKON 45% chip
    // classifies as discount_pct against 3.990 now, not 3.490.
    expect(item.promoType).toBe('discount_pct')
    expect(item.effectiveUnitPrice).toBe(3990)
    expect(() => assertPayloadValid(payload)).not.toThrow()
  })

  it('Daging Rendang: the 16-Nov observation publishes 15.990 (the 16/18/19 branch)', () => {
    // The QA-01 defect row aa357cc1 published 15.590 — the 17-Nov flash price
    // — under observed_date 2026-11-16, where 15.990 applied.
    const payload = build(
      {
        name: 'Daging Rendang Spesial',
        price: 15590,
        priceText: 'Rp 15.590',
        promo: [
          'HARGA SPESIAL',
          'PROMO 1 HARI! 17 NOVEMBER',
          'HARGA PROMO 16, 18 & 19 NOV 15.990',
          'SEGAR TIDAK BEKU',
        ],
      },
      '2026-11-16T23:00:05Z'
    )
    const item = payload.items[0]!
    expect(item.price).toBe(15990)
    expect(item.validFrom).toBe('2026-11-16')
    expect(item.validUntil).toBe('2026-11-19')
    expect(item.observedDate).toBe('2026-11-16')
    expect(() => assertPayloadValid(payload)).not.toThrow()
  })

  it('the flash day itself keeps the flash price and its own period parsing', () => {
    const payload = build(
      {
        name: 'Daging Rendang Spesial',
        price: 15590,
        promo: ['HARGA SPESIAL', 'PROMO 1 HARI! 17 NOVEMBER', 'HARGA PROMO 16, 18 & 19 NOV 15.990'],
      },
      '2026-11-17T23:00:05Z'
    )
    expect(payload.items[0]!.price).toBe(15590)
  })

  it('no branch covers the observation: the campaign price publishes with its period', () => {
    // Observed after the campaign: the flash price must not publish as
    // today's price; the campaign branch price does, with the window it
    // applies to attached, so the row discloses its own validity.
    const payload = build(
      {
        name: 'Daging Rendang Spesial',
        price: 15590,
        promo: ['HARGA SPESIAL', 'PROMO 1 HARI! 17 NOVEMBER', 'HARGA PROMO 16, 18 & 19 NOV 15.990'],
      },
      '2026-11-20T23:00:05Z'
    )
    const item = payload.items[0]!
    expect(item.price).toBe(15990)
    expect(item.validFrom).toBe('2026-11-16')
    expect(item.validUntil).toBe('2026-11-19')
    expect(item.observedDate).toBe('2026-11-20')
    expect(() => assertPayloadValid(payload)).not.toThrow()
  })

  it('a legacy replayed line with only an off-day flash price is excluded, not published', () => {
    // Outbox lines staged by older runs replay without re-validation, so the
    // payload carries the same off-day guard the validation reject enforces
    // on fresh rows: a past/future one-day price never publishes under
    // today's observation. Hand-built product = the replay shape.
    const product: ValidatedProduct = {
      name: 'Jeruk Shantang',
      brand: null,
      unit: null,
      price: 3490,
      memberPrice: null,
      originalPrice: null,
      promo: ['PROMO 1 HARI! 14 NOVEMBER'],
      period: null,
      ocrRawPrice: '3490',
      imageSource: 'promo.jpg',
    }
    const payload = buildPayload({
      stores: [superindo],
      images: [{ storeSlug: 'superindo', brochureUrl: null, products: [product] }],
      scrapedAt: '2026-11-13T23:00:05Z',
    })
    expect(payload.items).toHaveLength(0)
  })

  it('tiles without date-qualified branches publish exactly as before', () => {
    const payload = build({
      name: 'Rinso Detergent 700 g',
      price: 19900,
      promo: ['DISKON 25%'],
      period: 'Berlaku 16-19 NOV 2026',
    })
    const item = payload.items[0]!
    expect(item.price).toBe(19900)
    // The period comes from the QA-02/QA-03 pipeline, not from a price branch.
    expect(item.validFrom).toBe('2026-11-16')
    expect(item.validUntil).toBe('2026-11-19')
  })
})

// ---------------------------------------------------------------------------
// QA-04 / C-1 (2026-11-18 OCR QA, #160): membership price pairs. The three
// Hypermart HiCard rows published the member price AS the shelf price with
// memberPrice null; the prompt vocabulary now binds the pair at the source
// and the payload asserts it.
// ---------------------------------------------------------------------------

describe('buildPayload — membership price pairs (QA-04/C-1, 2026-11-18 OCR QA)', () => {
  const config = loadConfig()
  const hypermart = storeBySlug(config, 'hypermart')!

  it('the three QA-04 tiles publish the shelf/member pair when the model emits it', () => {
    // The corrected emission the HiCard prompt vocabulary buys: the shelf
    // price in `price`, the HiCard price in `memberPrice`, the struck shelf
    // price in `originalPrice`.
    const tiles: { name: string; price: number; memberPrice: number }[] = [
      { name: 'FRENZY Kotak makan 12 set MT-7603', price: 127990, memberPrice: 71900 },
      { name: 'KAPAL API Coffee special bubuk 160gr', price: 22290, memberPrice: 20490 },
      { name: 'KANZLER SINGLES Sosis 60/65gr, bakso 48/55gr', price: 8790, memberPrice: 6750 },
    ]
    for (const tile of tiles) {
      const [product, reason] = validateProduct(
        {
          name: tile.name,
          price: tile.price,
          memberPrice: tile.memberPrice,
          originalPrice: tile.price,
          promo: ['HiCard Special Price'],
        },
        'JAWA-1.jpg'
      )
      expect(reason).toBeNull()
      const payload = buildPayload({
        stores: [hypermart],
        images: [{ storeSlug: 'hypermart', brochureUrl: null, products: [product!] }],
        scrapedAt: '2026-11-13T23:00:05Z',
      })
      const item = payload.items[0]!
      expect(item.price).toBe(tile.price)
      expect(item.memberPrice).toBe(tile.memberPrice)
      expect(() => assertPayloadValid(payload)).not.toThrow()
    }
  })

  it('two printed prices + a membership badge + memberPrice null fails the assertion', () => {
    // The QA-04 defect emission: the HiCard price as `price`, the struck
    // shelf price in originalPrice, no pair. Fresh rows reject at validation
    // (member_pair_missing); the payload-level assertion drops the row from
    // a replayed legacy line instead of publishing the substitution.
    const [, reason] = validateProduct(
      {
        name: 'FRENZY Kotak makan 12 set MT-7603',
        price: 71900,
        memberPrice: null,
        originalPrice: 127990,
        promo: ['HiCard Special Price'],
      },
      'JAWA-1.jpg'
    )
    expect(reason).toBe('member_pair_missing')
    // The replay guard: the same shape, staged as a legacy line.
    const legacy: ValidatedProduct = {
      name: 'FRENZY Kotak makan 12 set MT-7603',
      brand: null,
      unit: null,
      price: 71900,
      memberPrice: null,
      originalPrice: 127990,
      promo: ['HiCard Special Price'],
      period: null,
      ocrRawPrice: '71900',
      imageSource: 'JAWA-1.jpg',
    }
    const payload = buildPayload({
      stores: [hypermart],
      images: [{ storeSlug: 'hypermart', brochureUrl: null, products: [legacy] }],
      scrapedAt: '2026-11-13T23:00:05Z',
    })
    expect(payload.items).toHaveLength(0)
  })

  it('a lone member price under a badge publishes the member-only representation', () => {
    // The contract's explicit member-only rule: price = the member price,
    // memberPrice null. The row publishes; the pipeline flags it (the
    // memberOnlyFlagged counter, tested in the pipeline suite).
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
    const payload = buildPayload({
      stores: [hypermart],
      images: [{ storeSlug: 'hypermart', brochureUrl: null, products: [product!] }],
      scrapedAt: '2026-11-13T23:00:05Z',
    })
    const item = payload.items[0]!
    expect(item.price).toBe(20490)
    expect(item.memberPrice).toBeNull()
    expect(() => assertPayloadValid(payload)).not.toThrow()
  })

  it('the correct member pairs on the same page are untouched', () => {
    // Ajinomoto 99.900/97.900, Mama Lemon 18.200/15.200, Rinso 15.490/13.490
    // — every OVO-badged tile already bound the pair (Pass C) and must not
    // change.
    const pairs: { name: string; price: number; memberPrice: number; promo: string[] | null }[] = [
      { name: 'AJINOMOTO Chicken gyoza 600gr', price: 99900, memberPrice: 97900, promo: null },
      {
        name: 'MAMA LEMON Jeruk nipis & lime pch 1500gr',
        price: 18200,
        memberPrice: 15200,
        promo: ['OVO Special Price'],
      },
      { name: 'RINSO Liq pouch 700gr', price: 15490, memberPrice: 13490, promo: ['OVO'] },
    ]
    for (const tile of pairs) {
      const [product, reason] = validateProduct(
        {
          name: tile.name,
          price: tile.price,
          memberPrice: tile.memberPrice,
          promo: tile.promo,
        },
        'JAWA-1.jpg'
      )
      expect(reason).toBeNull()
      const payload = buildPayload({
        stores: [hypermart],
        images: [{ storeSlug: 'hypermart', brochureUrl: null, products: [product!] }],
        scrapedAt: '2026-11-13T23:00:05Z',
      })
      const item = payload.items[0]!
      expect(item.price).toBe(tile.price)
      expect(item.memberPrice).toBe(tile.memberPrice)
    }
  })

  it('a struck original beside the promo price without a badge is untouched', () => {
    // The ordinary DISKON shape: struck original + promo price, no badge —
    // never a pair violation.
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
    expect(product!.memberPrice).toBeNull()
  })
})

describe('buildPayload — taxonomy (issue #373)', () => {
  const config = loadConfig()
  const superindo = storeBySlug(config, 'superindo')!

  const product = validateProduct(
    {
      name: 'Minyak Goreng Bimoli',
      brand: 'Bimoli',
      unit: '1 L',
      price: 21500,
      promo: null,
      period: null,
    },
    'promo_abc.jpg'
  )[0]!

  const build = (categories?: Map<ValidatedProduct, { category: string; taxoVersion: string }>) =>
    buildPayload({
      stores: [superindo],
      images: [{ storeSlug: 'superindo', brochureUrl: 'https://x/', products: [product] }],
      scrapedAt: '2026-10-24T23:00:05Z',
      categories,
    })

  it('gate off/shadow (no categories map): proposals stay null, never invented', () => {
    // v2 carries the proposal pair explicitly (nullish in the contract), so
    // a consumer sees "no proposal" rather than a missing key that could be
    // confused with an older producer.
    const item = build().items[0]!
    expect(item.category).toBeNull()
    expect(item.taxoVersion).toBeNull()
    expect(JSON.stringify(item)).toContain('"category":null')
    expect(JSON.stringify(item)).toContain('"taxoVersion":null')
  })

  it('gate on: the classified category + taxoVersion ride the item and still validate', () => {
    const payload = build(new Map([[product, { category: 'minyak-goreng', taxoVersion: 'v0.2' }]]))
    const item = payload.items[0]!
    expect(item.category).toBe('minyak-goreng')
    expect(item.taxoVersion).toBe('v0.2')
    expect(() => assertPayloadValid(payload)).not.toThrow()
  })

  it('gate on with an unclassified product: the proposal pair stays null', () => {
    const payload = build(new Map())
    const item = payload.items[0]!
    expect(item.category).toBeNull()
    expect(item.taxoVersion).toBeNull()
    expect(() => assertPayloadValid(payload)).not.toThrow()
  })
})
