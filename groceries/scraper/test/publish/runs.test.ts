// Run-report client tests — derived runs URL, bearer auth, no-op when
// unconfigured, and one retry before giving up. postRunReport is an Effect —
// driven through Effect.runPromise.

import { describe, expect, it, vi } from 'vite-plus/test'
import { Effect } from 'effect'
import { parse } from 'valibot'

import { deriveRunsUrl, postRunReport, receiptReportFields } from '../../src/publish/runs.js'
import { runReportSchema, type RunReport } from '@rumaq/contract'

const report: RunReport = {
  schemaVersion: 1,
  runStartedAt: '2026-10-26T23:00:05Z',
  finishedAt: '2026-10-26T23:04:11Z',
  exitCode: 0,
  status: 'success',
  stage: 'done',
  perStore: {
    superindo: {
      pagesFound: 2,
      newImages: 1,
      existingImages: 1,
      skipped: 0,
      itemsExtracted: 7,
      itemsRejected: 0,
    },
  },
  match: null,
  publish: { mode: 'published', accepted: 7, skipped: 0 },
  error: null,
}

describe('deriveRunsUrl', () => {
  it('swaps the prices path segment for runs', () => {
    expect(deriveRunsUrl('https://api.example.com/api/internal/ingest/prices')).toBe(
      'https://api.example.com/api/internal/ingest/runs'
    )
  })

  it('leaves unrelated URLs untouched', () => {
    expect(deriveRunsUrl('https://api.example.com/other')).toBe('https://api.example.com/other')
  })
})

describe('postRunReport', () => {
  it('posts the report with the bearer secret to the derived runs URL', async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response(JSON.stringify({ ok: true }), { status: 200 })
    )
    await Effect.runPromise(
      postRunReport(report, {
        ingestUrl: 'https://api.example.com/api/internal/ingest/prices',
        ingestSecret: 's3cret',
        fetch: fetchMock,
        sleep: () => Promise.resolve(),
      })
    )
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe('https://api.example.com/api/internal/ingest/runs')
    expect((init!.headers as Record<string, string>).Authorization).toBe('Bearer s3cret')
    expect(JSON.parse(init!.body as string)).toEqual(report)
  })

  it('honors an explicit runsUrl override', async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response(JSON.stringify({ ok: true }), { status: 200 })
    )
    await Effect.runPromise(
      postRunReport(report, {
        ingestUrl: 'https://api.example.com/api/internal/ingest/prices',
        ingestSecret: 's3cret',
        runsUrl: 'https://api.example.com/custom/runs',
        fetch: fetchMock,
        sleep: () => Promise.resolve(),
      })
    )
    expect(fetchMock.mock.calls[0]![0]).toBe('https://api.example.com/custom/runs')
  })

  it('is a no-op when no ingest config is available', async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) => new Response('{}', { status: 200 })
    )
    await Effect.runPromise(postRunReport(report, { fetch: fetchMock }))
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('retries once on a server error, then surfaces the failure', async () => {
    const fetchMock = vi.fn(async () => new Response('boom', { status: 500 }))
    const sleeps: number[] = []
    const exit = await Effect.runPromiseExit(
      postRunReport(report, {
        ingestUrl: 'https://api.example.com/api/internal/ingest/prices',
        ingestSecret: 's3cret',
        fetch: fetchMock,
        sleep: (ms) => {
          sleeps.push(ms)
          return Promise.resolve()
        },
      })
    )
    expect(exit._tag).toBe('Failure')
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(sleeps).toHaveLength(1)
  })
})

// Issue #463: the run report's receipt fields — the canonical indexVersion
// and the bounded {created, existing} product summary — derived from the v2
// receipt, and OMITTED (not nulled/zeroed) for a v1/legacy publish.
describe('receiptReportFields (issue #463)', () => {
  const receiptProducts = [
    {
      productKey: 'gula-pasir-1kg--0001',
      productId: '0b6f6f0e-6e0e-4f0e-9a0e-0000000000aa',
      status: 'created' as const,
    },
    {
      productKey: 'beras-ramos--0002',
      productId: '0b6f6f0e-6e0e-4f0e-9a0e-0000000000bb',
      status: 'existing' as const,
    },
    {
      productKey: 'indomie-goreng--0003',
      productId: '0b6f6f0e-6e0e-4f0e-9a0e-0000000000cc',
      status: 'existing' as const,
    },
  ]

  it('sends the index version and the created/existing split of the receipt', () => {
    expect(receiptReportFields({ indexVersion: 42, products: receiptProducts })).toEqual({
      indexVersion: 42,
      products: { created: 1, existing: 2 },
    })
  })

  it('counts exactly the receipt products: created + existing is the map size', () => {
    const fields = receiptReportFields({ indexVersion: 7, products: receiptProducts })
    expect(fields.products!.created + fields.products!.existing).toBe(receiptProducts.length)
    // Counts only — the productKey → productId map never rides the report.
    expect(fields).toEqual({ indexVersion: 7, products: { created: 1, existing: 2 } })
  })

  it('keeps an empty receipt an honest zero summary, not an absence', () => {
    // A published empty snapshot still has a receipt: 0/0 is the true outcome.
    expect(receiptReportFields({ indexVersion: 0, products: [] })).toEqual({
      indexVersion: 0,
      products: { created: 0, existing: 0 },
    })
  })

  it('carries a partial receipt field alone — the two guards are independent', () => {
    // A receipt (or a status.json written by a version that knew one field)
    // may carry only one of the two: the present one must ride, the absent
    // one must stay absent. Coupling the guards would silently drop it.
    expect(receiptReportFields({ indexVersion: 42 })).toEqual({ indexVersion: 42 })
    expect(receiptReportFields({ products: receiptProducts })).toEqual({
      products: { created: 1, existing: 2 },
    })
  })

  it('omits both fields for a v1/legacy publish with no receipt — never null/zero', () => {
    expect(receiptReportFields(undefined)).toEqual({})
    expect(receiptReportFields(null)).toEqual({})
    // A dry-run publish (or a status.json from before the receipt existed)
    // has a mode but no products/indexVersion.
    expect(receiptReportFields({})).toEqual({})
    const fields = receiptReportFields({})
    expect(fields).not.toHaveProperty('indexVersion')
    expect(fields).not.toHaveProperty('products')
  })

  it('produces a report the strict schema accepts, with and without a receipt', () => {
    const withReceipt = parse(runReportSchema, {
      ...report,
      ...receiptReportFields({ indexVersion: 42, products: receiptProducts }),
    })
    expect(withReceipt.indexVersion).toBe(42)
    expect(withReceipt.products).toEqual({ created: 1, existing: 2 })

    // The legacy shape: the keys are absent, not null, and it still validates.
    const legacy = { ...report, ...receiptReportFields(undefined) }
    expect(parse(runReportSchema, legacy)).toEqual(report)
    expect(legacy).not.toHaveProperty('indexVersion')
    expect(legacy).not.toHaveProperty('products')
  })
})
