// The producer-side contract proof (plan §8.3): the payload builder's output
// validates against the vendored v2 schema and the shared valid fixture, every
// invalid ingest fixture is rejected by exactly the validation the producer
// uses, and a v2 outbox line replays into a valid v2 payload with its
// provenance intact.

import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { describe, expect, it } from 'vite-plus/test'
import { Effect } from 'effect'
import { safeParse } from 'valibot'
import { canonicalIndexSchema, ingestReceiptSchema } from '@rumaq/contract'

import {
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

describe('outbox replay — a v2 batch replays into a valid v2 payload', () => {
  async function outboxStateDir(line: unknown): Promise<string> {
    const stateDir = await mkdtemp(path.join(tmpdir(), 'rumaq-outbox-v2-'))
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
