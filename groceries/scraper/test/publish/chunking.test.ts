// Chunking + receipt contract (§4–§5): the backend refuses a payload above
// its per-invocation query budget (measured 649 items cold / 900 warm), so a
// run splits into ≤400-item POSTs that each declare only the stores they use,
// and the per-chunk receipts merge into one run-level receipt. Any chunk
// failure fails the run — the outbox is only retired after every chunk.

import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'

import { describe, expect, it } from 'vite-plus/test'
import { Effect } from 'effect'
import { tempStateDir } from '../support/temp-dir.js'

import type { IngestPayloadV2, IngestReceipt } from '@rumaq/contract'

import { exitError } from '../helpers.js'
import {
  INGEST_CHUNK_SIZE,
  PublishError,
  PublishHttpStatus,
  chunkIngestPayload,
  mergeIngestReceipts,
  publishPayload,
} from '../../src/publish/client.js'

const FIXTURES = new URL('../../../../contract/fixtures/', import.meta.url)

function payloadWithItems(
  count: number,
  storeSlugs: string[] = ['superindo', 'lotte-mart']
): IngestPayloadV2 {
  return {
    schemaVersion: 2,
    scrapedAt: '2026-11-05T23:00:05Z',
    stores: storeSlugs.map((slug) => ({
      slug,
      name: slug === 'superindo' ? 'Superindo' : 'Lotte Mart',
      region: 'jakarta',
      website: null,
    })),
    items: Array.from({ length: count }, (_, index) => ({
      productKey: `item-${index}--brand--1-kg`,
      rawName: `Item ${index}`,
      rawBrand: 'Brand',
      rawUnit: '1 kg',
      category: null,
      taxoVersion: null,
      storeSlug: storeSlugs[index % storeSlugs.length]!,
      price: 1000 + index,
      originalPrice: null,
      effectiveUnitPrice: null,
      unitQty: 1000,
      unitQtyUnit: 'g' as const,
      unitPrice: 1000 + index,
      promoType: null,
      promoLabel: null,
      validFrom: null,
      validUntil: null,
      observedDate: '2026-11-05',
      matchMethod: 'solo' as const,
      matchConfidence: 1,
      brochureUrl: null,
      sourceUrl: null,
      page: null,
      ocrModel: null,
    })),
  }
}

function receiptFor(
  chunk: IngestPayloadV2,
  indexVersion: number,
  over: Partial<IngestReceipt> = {}
): IngestReceipt {
  return {
    schemaVersion: 2,
    scrapedAt: chunk.scrapedAt,
    indexVersion,
    accepted: chunk.items.length,
    skipped: 0,
    productsCreated: chunk.items.length,
    observationsUpserted: chunk.items.length,
    products: chunk.items.map((item) => ({
      productKey: item.productKey,
      productId: crypto.randomUUID(),
      status: 'created' as const,
    })),
    ...over,
  }
}

function decodeBody(init: RequestInit | undefined): IngestPayloadV2 {
  return JSON.parse(init!.body as string)
}

describe('chunkIngestPayload — the 400 ceiling', () => {
  it('splits 1,700 items into 5 chunks of at most 400, each with only its stores', () => {
    const payload = payloadWithItems(1700, ['superindo', 'lotte-mart', 'alfamart'])
    const chunks = chunkIngestPayload(payload)

    expect(INGEST_CHUNK_SIZE).toBe(400)
    expect(chunks).toHaveLength(5)
    expect(chunks.map((chunk) => chunk.items.length)).toEqual([400, 400, 400, 400, 100])
    for (const chunk of chunks) {
      expect(chunk.items.length).toBeLessThanOrEqual(400)
      const used = new Set(chunk.items.map((item) => item.storeSlug))
      expect(chunk.stores.map((store) => store.slug).sort()).toEqual([...used].sort())
    }
    // Every item appears exactly once, in order; the envelope is preserved.
    expect(chunks.flatMap((chunk) => chunk.items)).toEqual(payload.items)
    for (const chunk of chunks) {
      expect(chunk.schemaVersion).toBe(2)
      expect(chunk.scrapedAt).toBe(payload.scrapedAt)
    }
  })

  it('keeps an empty run as one empty chunk (stores none)', () => {
    const chunks = chunkIngestPayload(payloadWithItems(0, ['superindo']))
    expect(chunks).toEqual([
      { schemaVersion: 2, scrapedAt: '2026-11-05T23:00:05Z', stores: [], items: [] },
    ])
  })

  it('honours a custom chunk size and rejects a nonsense one', () => {
    expect(chunkIngestPayload(payloadWithItems(1700), 500)).toHaveLength(4)
    expect(() => chunkIngestPayload(payloadWithItems(1), 0)).toThrow('positive integer')
    expect(() => chunkIngestPayload(payloadWithItems(1), 1.5)).toThrow('positive integer')
  })
})

describe('publishPayload — chunked POSTs and the merged receipt', () => {
  it('posts 850 items as 3 chunks and merges the receipts', async () => {
    const payload = payloadWithItems(850)
    const bodies: IngestPayloadV2[] = []
    const fetchMock = async (_url: string, init?: RequestInit) => {
      const body = decodeBody(init)
      bodies.push(body)
      return new Response(JSON.stringify(receiptFor(body, 41 + bodies.length)), { status: 200 })
    }
    const result = await Effect.runPromise(
      publishPayload(payload, {
        stateDir: await tempStateDir('rumaq-chunking'),
        dryRun: false,
        ingestUrl: 'https://api.example.com/api/internal/ingest/prices',
        ingestSecret: 's3cret',
        fetch: fetchMock,
        retries: 0,
        sleep: async () => {},
      })
    )

    expect(result.mode).toBe('published')
    expect(result.chunks).toBe(3)
    expect(bodies.map((body) => body.items.length)).toEqual([400, 400, 50])
    for (const body of bodies) expect(body.items.length).toBeLessThanOrEqual(400)

    const receipt = result.response!
    expect(receipt.accepted).toBe(850)
    expect(receipt.observationsUpserted).toBe(850)
    expect(receipt.productsCreated).toBe(850)
    expect(receipt.skipped).toBe(0)
    expect(receipt.products).toHaveLength(850)
    expect(new Set(receipt.products.map((product) => product.productKey)).size).toBe(850)
    // Sequential chunks: the run-level version is the latest one seen.
    expect(receipt.indexVersion).toBe(44)
  })

  it('fails the run on any chunk failure and sends no further chunk', async () => {
    const payload = payloadWithItems(850)
    const calls: number[] = []
    const fetchMock = async (_url: string, init?: RequestInit) => {
      const body = decodeBody(init)
      calls.push(body.items.length)
      if (calls.length === 1) {
        return new Response(JSON.stringify(receiptFor(body, 42)), { status: 200 })
      }
      return new Response('boom', { status: 500 })
    }
    const exit = await Effect.runPromiseExit(
      publishPayload(payload, {
        stateDir: await tempStateDir('rumaq-chunking'),
        dryRun: false,
        ingestUrl: 'https://api.example.com/api/internal/ingest/prices',
        ingestSecret: 's3cret',
        fetch: fetchMock,
        retries: 0,
        sleep: async () => {},
      })
    )
    expect(exit._tag).toBe('Failure')
    expect(exitError(exit)).toBeInstanceOf(PublishHttpStatus)
    // The first chunk succeeded; the failed second chunk stops the run, so
    // the caller can never retire the outbox for a partially accepted run.
    expect(calls).toEqual([400, 400])
  })

  it('writes one full payload file on a dry-run and posts nothing', async () => {
    const stateDir = await tempStateDir('rumaq-chunking')
    let calls = 0
    const result = await Effect.runPromise(
      publishPayload(payloadWithItems(850), {
        stateDir,
        dryRun: true,
        fetch: async () => {
          calls++
          return new Response('{}', { status: 200 })
        },
      })
    )
    expect(result.mode).toBe('dry-run')
    expect(result.chunks).toBe(0)
    expect(calls).toBe(0)
    const written = JSON.parse(await readFile(result.payloadFile!, 'utf8'))
    expect(written.items).toHaveLength(850)
  })
})

describe('receipt handling — invalid, skipped, product map', () => {
  it('rejects the shared invalid receipt fixture', async () => {
    const invalid = JSON.parse(
      readFileSync(new URL('invalid/receipt-missing-product-id.json', FIXTURES), 'utf8')
    )
    const exit = await Effect.runPromiseExit(
      publishPayload(payloadWithItems(1), {
        stateDir: await tempStateDir('rumaq-chunking'),
        dryRun: false,
        ingestUrl: 'https://api.example.com/api/internal/ingest/prices',
        ingestSecret: 's3cret',
        fetch: async () => new Response(JSON.stringify(invalid), { status: 200 }),
        retries: 0,
        sleep: async () => {},
      })
    )
    expect(exit._tag).toBe('Failure')
    expect(exitError(exit)).toBeInstanceOf(PublishError)
    expect(String(exitError(exit))).toContain('invalid ingest receipt')
  })

  it('accepts the shared valid receipt fixture', async () => {
    const valid = JSON.parse(readFileSync(new URL('valid/ingest-receipt.json', FIXTURES), 'utf8'))
    // The fixture's receipt maps one productKey (§5), so the payload must
    // carry exactly that key — the producer now checks the coverage.
    const payload = payloadWithItems(1)
    payload.items[0]!.productKey = 'filma-minyak-goreng-pch-2l--filma--2-l'
    const result = await Effect.runPromise(
      publishPayload(payload, {
        stateDir: await tempStateDir('rumaq-chunking'),
        dryRun: false,
        ingestUrl: 'https://api.example.com/api/internal/ingest/prices',
        ingestSecret: 's3cret',
        fetch: async () => new Response(JSON.stringify(valid), { status: 200 }),
        retries: 0,
        sleep: async () => {},
      })
    )
    expect(result.response!.products[0]).toMatchObject({
      productKey: 'filma-minyak-goreng-pch-2l--filma--2-l',
      productId: '0b6f6f0e-6e0e-4f0e-9a0e-000000000001',
    })
  })

  it('fails the run when the receipt does not map every payload productKey (§5)', async () => {
    const payload = payloadWithItems(2, ['superindo'])
    const partial = receiptFor(payload, 42, { products: [receiptFor(payload, 42).products[0]!] })
    const exit = await Effect.runPromiseExit(
      publishPayload(payload, {
        stateDir: await tempStateDir('rumaq-chunking'),
        dryRun: false,
        ingestUrl: 'https://api.example.com/api/internal/ingest/prices',
        ingestSecret: 's3cret',
        fetch: async () => new Response(JSON.stringify(partial), { status: 200 }),
        retries: 0,
        sleep: async () => {},
      })
    )
    const error = exitError(exit)
    expect(error).toBeInstanceOf(PublishError)
    // A schema-valid but incomplete receipt is still a contract violation:
    // the outbox must not retire on it.
    expect(String(error)).toContain("does not map the payload's productKeys")
    expect(String(error)).toContain('missing 1 key(s)')
  })

  it('fails the run when the receipt maps a key the payload never sent', async () => {
    const payload = payloadWithItems(1, ['superindo'])
    const extra = receiptFor(payload, 42)
    extra.products.push({
      productKey: 'not-in-the-payload',
      productId: crypto.randomUUID(),
      status: 'created',
    })
    const exit = await Effect.runPromiseExit(
      publishPayload(payload, {
        stateDir: await tempStateDir('rumaq-chunking'),
        dryRun: false,
        ingestUrl: 'https://api.example.com/api/internal/ingest/prices',
        ingestSecret: 's3cret',
        fetch: async () => new Response(JSON.stringify(extra), { status: 200 }),
        retries: 0,
        sleep: async () => {},
      })
    )
    const error = exitError(exit)
    expect(error).toBeInstanceOf(PublishError)
    expect(String(error)).toContain('unexpected 1 key(s)')
  })

  it('fails loudly on skipped !== 0 (backend bug), never partially trusting IDs', async () => {
    const payload = payloadWithItems(2)
    const exit = await Effect.runPromiseExit(
      publishPayload(payload, {
        stateDir: await tempStateDir('rumaq-chunking'),
        dryRun: false,
        ingestUrl: 'https://api.example.com/api/internal/ingest/prices',
        ingestSecret: 's3cret',
        fetch: async () =>
          new Response(
            // A v2 receipt must carry skipped=0; this backend bug is a
            // deliberate contract violation, not a shape the types allow.
            JSON.stringify({ ...receiptFor(payload, 42), skipped: 1, accepted: 1 }),
            { status: 200 }
          ),
        retries: 0,
        sleep: async () => {},
      })
    )
    expect(exit._tag).toBe('Failure')
    const error = exitError(exit)
    expect(error).toBeInstanceOf(PublishError)
    expect(String(error)).toContain('skipped=1')
  })

  it('unions the product map across chunks and keeps the created status', () => {
    const chunkA = payloadWithItems(1)
    const chunkB = payloadWithItems(1)
    chunkB.items[0]!.productKey = chunkA.items[0]!.productKey
    const merged = mergeIngestReceipts(
      [
        receiptFor(chunkA, 41, {
          accepted: 1,
          productsCreated: 1,
          products: [
            {
              productKey: 'same-key',
              productId: '0b6f6f0e-6e0e-4f0e-9a0e-000000000001',
              status: 'created',
            },
          ],
        }),
        receiptFor(chunkB, 43, {
          accepted: 1,
          productsCreated: 0,
          observationsUpserted: 1,
          products: [
            {
              productKey: 'same-key',
              productId: '0b6f6f0e-6e0e-4f0e-9a0e-000000000001',
              status: 'existing',
            },
          ],
        }),
      ],
      '2026-11-05T23:00:05Z'
    )
    expect(merged.products).toEqual([
      {
        productKey: 'same-key',
        productId: '0b6f6f0e-6e0e-4f0e-9a0e-000000000001',
        status: 'created',
      },
    ])
    expect(merged.indexVersion).toBe(43)
    expect(merged.productsCreated).toBe(1)
    expect(merged.observationsUpserted).toBe(2)
  })

  it('refuses an indexVersion regression between chunks (§6.3 posture)', () => {
    const chunk = payloadWithItems(1, ['superindo'])
    // Sequential chunks against one backend can only move forward; a lower
    // value means a rollback mid-run, which max() must not mask.
    expect(() =>
      mergeIngestReceipts([receiptFor(chunk, 43), receiptFor(chunk, 42)], '2026-11-05T23:00:05Z')
    ).toThrow('indexVersion regressed')
  })

  it('refuses a backend inconsistency (same key, different ids)', () => {
    const receipt = (productId: string): IngestReceipt => ({
      schemaVersion: 2,
      scrapedAt: '2026-11-05T23:00:05Z',
      indexVersion: 42,
      accepted: 1,
      skipped: 0,
      productsCreated: 1,
      observationsUpserted: 1,
      products: [{ productKey: 'same-key', productId, status: 'created' }],
    })
    expect(() =>
      mergeIngestReceipts(
        [
          receipt('0b6f6f0e-6e0e-4f0e-9a0e-000000000001'),
          receipt('0b6f6f0e-6e0e-4f0e-9a0e-000000000002'),
        ],
        '2026-11-05T23:00:05Z'
      )
    ).toThrow('conflicting productId')
  })
})
