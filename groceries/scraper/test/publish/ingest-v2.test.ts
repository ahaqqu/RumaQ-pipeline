// The producer-side contract proof (plan §8.3): the payload builder's output
// validates against the vendored v2 schema and the shared valid fixture, every
// invalid ingest fixture is rejected by exactly the validation the producer
// uses, and a v2 outbox line replays into a valid v2 payload with its
// provenance intact.

import { mkdir, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import path from 'node:path'

import { describe, expect, it } from 'vite-plus/test'
import { Effect } from 'effect'
import { safeParse } from 'valibot'
import { tempStateDir } from '../support/temp-dir.js'

import {
  canonicalIndexSchema,
  ingestItemV2Schema,
  ingestPayloadV2Schema,
  ingestReceiptSchema,
} from '@rumaq/contract'

import {
  INGEST_ITEM_CAPS,
  assertPayloadValid,
  buildPayload,
  type IngestPayloadV2,
} from '../../src/publish/payload.js'
import { loadOutbox } from '../../src/publish/outbox.js'
import { loadConfig, storeBySlug } from '../../src/config.js'
import { validateProduct } from '../../src/ocr/parse.js'

const FIXTURES = new URL('../../../../contract/fixtures/', import.meta.url)

function fixture(name: string): unknown {
  return JSON.parse(readFileSync(new URL(name, FIXTURES), 'utf8'))
}

function product() {
  const [validated] = validateProduct(
    {
      name: 'FILMA MINYAK GORENG PCH 2L',
      brand: 'Filma',
      unit: '2 L',
      price: 34500,
      originalPrice: 39900,
      promo: ['Diskon 14%'],
      period: '01 - 07 Nov 2026',
    },
    'page-2.jpg'
  )
  if (!validated) throw new Error('fixture product failed validation')
  return validated
}

function built(): IngestPayloadV2 {
  const config = loadConfig()
  const store = storeBySlug(config, 'superindo')!
  return buildPayload({
    stores: [store],
    images: [
      {
        storeSlug: 'superindo',
        brochureUrl: 'https://example.test/brochure',
        sourceUrl: 'https://example.test/campaign',
        page: 2,
        ocrModel: 'gemini-3.8-flash',
        products: [product()],
      },
    ],
    scrapedAt: '2026-11-05T23:00:05Z',
  })
}

describe('shared fixtures — the producer uses the same validation', () => {
  it('accepts the shared valid ingest-v2 fixture with assertPayloadValid', () => {
    expect(() => assertPayloadValid(fixture('valid/ingest-v2.json'))).not.toThrow()
    // pipeline #116: the synced fixture pins the size tuple the producer sends.
    const parsed = safeParse(ingestPayloadV2Schema, fixture('valid/ingest-v2.json'))
    expect(parsed.success).toBe(true)
    if (!parsed.success) throw new Error('the valid ingest-v2 fixture must parse')
    expect(parsed.output.items[0]!.size).toEqual({ quantity: 2000, unit: 'ml', packCount: 1 })
  })

  it('accepts the builder output with the same validation and schema', () => {
    const payload = built()
    expect(() => assertPayloadValid(payload)).not.toThrow()
    expect(payload.items[0]).toMatchObject({
      rawName: 'FILMA MINYAK GORENG PCH 2L',
      rawBrand: 'Filma',
      rawUnit: '2 L',
      page: 2,
      ocrModel: 'gemini-3.8-flash',
      sourceUrl: 'https://example.test/campaign',
    })
    expect(payload.items[0]).not.toHaveProperty('name')
    expect(payload.items[0]).not.toHaveProperty('brand')
    expect(payload.items[0]).not.toHaveProperty('unit')
  })

  it('rejects every invalid ingest fixture with the producer validator', () => {
    for (const name of [
      'invalid/ingest-v1.json',
      'invalid/ingest-unknown-field.json',
      'invalid/ingest-missing-raw-name.json',
      'invalid/ingest-undeclared-store.json',
      // pipeline #116: a size without its required `unit` is a 400.
      'invalid/ingest-size-invalid.json',
    ]) {
      expect(() => assertPayloadValid(fixture(name)), name).toThrow(/failed validation/)
    }
  })

  it('accepts the valid canonical index and receipt, rejects their invalid fixtures', () => {
    expect(safeParse(canonicalIndexSchema, fixture('valid/canonical-index.json')).success).toBe(
      true
    )
    expect(safeParse(canonicalIndexSchema, fixture('invalid/index-bad-status.json')).success).toBe(
      false
    )
    expect(safeParse(ingestReceiptSchema, fixture('valid/ingest-receipt.json')).success).toBe(true)
    expect(
      safeParse(ingestReceiptSchema, fixture('invalid/receipt-missing-product-id.json')).success
    ).toBe(false)
  })
})

// pipeline #116 (design §6.4): the tuple the producer builds must be what the
// ingest item actually receives — through the JSON body the POST carries, not
// just in the producer's memory — and it must re-validate on the far side of
// that boundary.
describe('payload round-trip — the size tuple reaches the ingest item', () => {
  function ingestItem(wire: unknown): unknown {
    return (wire as { items: unknown[] }).items[0]
  }

  it('survives the JSON wire round trip with the tuple intact', () => {
    // The exact body `postChunk` sends: JSON.stringify of the built payload.
    const wire: unknown = JSON.parse(JSON.stringify(built()))
    expect(() => assertPayloadValid(wire)).not.toThrow()
    const parsed = safeParse(ingestItemV2Schema, ingestItem(wire))
    expect(parsed.success).toBe(true)
    if (!parsed.success) throw new Error('the round-tripped item must validate')
    expect(parsed.output.size).toEqual({ quantity: 2000, unit: 'ml', packCount: 1 })
  })

  it('keeps an absent size absent — no null-filled key on the wire', () => {
    const [validated] = validateProduct(
      { name: 'Beras Ramos', brand: null, unit: null, price: 89000 },
      'page-1.jpg'
    )
    if (!validated) throw new Error('sizeless product failed validation')
    const payload = buildPayload({
      stores: [storeBySlug(loadConfig(), 'superindo')!],
      images: [{ storeSlug: 'superindo', brochureUrl: null, products: [validated] }],
      scrapedAt: '2026-11-05T23:00:05Z',
    })
    const wire: unknown = JSON.parse(JSON.stringify(payload))
    const item = ingestItem(wire)
    expect(Object.hasOwn(item as object, 'size')).toBe(false)
    expect(safeParse(ingestItemV2Schema, item).success).toBe(true)
  })
})

describe('outbox replay — a v2 batch replays into a valid v2 payload', () => {
  async function outboxStateDir(line: unknown): Promise<string> {
    const stateDir = await tempStateDir('rumaq-outbox-v2')
    const storeDir = path.join(stateDir, 'superindo')
    await mkdir(storeDir, { recursive: true })
    await writeFile(
      path.join(storeDir, 'run-2026-11-05T23-00-05-000Z.jsonl'),
      JSON.stringify(line) + '\n',
      'utf8'
    )
    return stateDir
  }

  function stores() {
    return [storeBySlug(loadConfig(), 'superindo')!]
  }

  it('keeps the extraction date and provenance across a cross-day replay', async () => {
    const stateDir = await outboxStateDir({
      storeSlug: 'superindo',
      brochureUrl: 'https://example.test/brochure',
      sourceUrl: 'https://example.test/campaign',
      page: 2,
      ocrModel: 'gemini-3.8-flash',
      products: [product()],
      scrapedAt: '2026-11-05T23:00:05Z',
    })
    const batches = await Effect.runPromise(loadOutbox(stateDir, 'superindo'))
    expect(batches).toHaveLength(1)
    const payload = buildPayload({
      stores: stores(),
      images: batches,
      scrapedAt: '2026-11-09T23:00:05Z',
    })
    expect(() => assertPayloadValid(payload)).not.toThrow()
    expect(payload.items[0]).toMatchObject({
      observedDate: '2026-11-05', // extraction day, not the replay day
      page: 2,
      ocrModel: 'gemini-3.8-flash',
      sourceUrl: 'https://example.test/campaign',
      rawName: 'FILMA MINYAK GORENG PCH 2L',
    })
  })

  it('replays a legacy line without the v2 provenance fields as explicit nulls', async () => {
    const stateDir = await outboxStateDir({
      storeSlug: 'superindo',
      brochureUrl: null,
      products: [product()],
      scrapedAt: '2026-11-04T23:00:05Z',
    })
    const batches = await Effect.runPromise(loadOutbox(stateDir, 'superindo'))
    const payload = buildPayload({
      stores: stores(),
      images: batches,
      scrapedAt: '2026-11-09T23:00:05Z',
    })
    expect(() => assertPayloadValid(payload)).not.toThrow()
    expect(payload.items[0]).toMatchObject({
      observedDate: '2026-11-04',
      page: null,
      ocrModel: null,
      sourceUrl: null,
    })
  })
})

// Thermos A1 (PR #28): the contract caps are new in v2 (v1 bounded none of
// these strings), and an over-cap value would fail the WHOLE payload at
// assertPayloadValid — then replay the same failure every run, because the
// staging line is only retired after a successful publish. The producer
// therefore truncates to exactly what the schema enforces (the
// REJECTED_ITEM_LIMITS precedent).
describe('contract caps — one over-cap source string cannot fail the run', () => {
  function longProduct(over: {
    name: string
    brand?: string | null
    unit?: string | null
    promo?: string[] | null
  }) {
    const [validated] = validateProduct(
      {
        name: over.name,
        brand: over.brand ?? null,
        unit: over.unit ?? null,
        price: 17000,
        promo: over.promo ?? null,
        period: null,
      },
      'page-1.jpg'
    )
    if (!validated) throw new Error('long product failed validation')
    return validated
  }

  function built(products: ReturnType<typeof longProduct>[]): IngestPayloadV2 {
    return buildPayload({
      stores: [storeBySlug(loadConfig(), 'superindo')!],
      images: [{ storeSlug: 'superindo', brochureUrl: null, products }],
      scrapedAt: '2026-11-05T23:00:05Z',
    })
  }

  it('clamps every raw field and the derived key to the schema caps', () => {
    const long = 'A'.repeat(600)
    const source = {
      name: `Long ${long}`,
      brand: long,
      unit: long,
      promo: ['D'.repeat(120), 'E'.repeat(120)],
    }
    const payload = built([longProduct(source)])
    expect(() => assertPayloadValid(payload)).not.toThrow()

    const item = payload.items[0]!
    expect(item.rawName).toHaveLength(INGEST_ITEM_CAPS.rawName)
    expect(item.rawBrand).toHaveLength(INGEST_ITEM_CAPS.rawBrand)
    expect(item.promoLabel!.length).toBe(INGEST_ITEM_CAPS.promoLabel)
    expect(item.productKey.length).toBe(INGEST_ITEM_CAPS.productKey)
    // The unit is clamped to the cap (cleanUnit trims it first either way).
    expect(item.rawUnit!.length).toBeLessThanOrEqual(INGEST_ITEM_CAPS.rawUnit)

    // Deterministic identity: the same source yields the same key next run.
    expect(built([longProduct(source)]).items[0]!.productKey).toBe(item.productKey)
  })

  it('keeps two distinct long names on distinct keys (no truncation collision)', () => {
    // Same first 400 chars, different tail: a plain slice would collide.
    const prefix = 'X'.repeat(400)
    const keyA = built([longProduct({ name: `${prefix}A` })]).items[0]!.productKey
    const keyB = built([longProduct({ name: `${prefix}B` })]).items[0]!.productKey
    expect(keyA).not.toBe(keyB)
    expect(keyA.length).toBeLessThanOrEqual(INGEST_ITEM_CAPS.productKey)
    expect(keyB.length).toBeLessThanOrEqual(INGEST_ITEM_CAPS.productKey)
  })

  it('never splits a surrogate pair at the cut (the wire must stay well-formed)', () => {
    // The cap is measured in UTF-16 code units (Valibot's maxLength), so the
    // 500th unit can land inside an astral character. A lone surrogate passes
    // the schema but every UTF-8 encoder replaces it with U+FFFD.
    const emoji = '😀' // 2 code units
    const cases = [
      { name: 'A'.repeat(499) + emoji + 'tail', expected: 499 }, // cut lands mid-pair
      { name: 'A'.repeat(498) + emoji + 'tail', expected: 500 }, // pair ends at the cap
      { name: 'A'.repeat(500) + emoji, expected: 500 }, // pair starts after the cut
      { name: 'A' + emoji.repeat(300), expected: 499 }, // every cut lands mid-pair
    ]
    for (const { name, expected } of cases) {
      const item = built([longProduct({ name })]).items[0]!
      expect(item.rawName).toHaveLength(expected)
      // A lone surrogate survives JSON but not a UTF-8 round trip; this is
      // the same encoding the POST body and the D1 write apply.
      const bytes = new TextEncoder().encode(item.rawName)
      expect(new TextDecoder('utf-8', { fatal: true }).decode(bytes)).toBe(item.rawName)
      expect(JSON.parse(JSON.stringify(item.rawName))).toBe(item.rawName)
    }
    // …and the clamped payload still validates.
    expect(() =>
      assertPayloadValid(built([longProduct({ name: 'A'.repeat(499) + emoji + 'tail' })]))
    ).not.toThrow()
  })
})
