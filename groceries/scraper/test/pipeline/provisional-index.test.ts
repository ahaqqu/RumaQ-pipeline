// Pipeline-level provisional visibility (§6.2): a match resolving to a
// provisional canonical-index product must be visible — on the match outcome
// counters, status.json, and the run report — not silently published as if
// canonical. Also pins where the v2 receipt's identity map / indexVersion land
// (status.json) and why the strict run-report schema cannot carry them yet.

import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { describe, expect, it } from 'vite-plus/test'
import { Effect } from 'effect'
import type { CanonicalIndex, CanonicalProduct } from '@rumaq/contract'

import { runPipeline } from '../../src/pipeline.js'
import { makeProductKey } from '../../src/publish/payload.js'
import type { GeminiClient } from '../../src/ocr/gemini.js'
import {
  canonicalIndexFixture,
  makeReportCapture,
  noSleep,
  stubEmbedClient,
  stubVerifyClient,
} from './stubs.js'

const HUB_URL = 'https://www.indomaret.co.id/promosi/'
const PDF_URL = 'https://www.indomaret.co.id/wp-content/uploads/Fixture-29Okt.pdf'
const hubHtml =
  '<html><body><script>window.open("/paling-murah/", "_blank");</script></body></html>'
const detailHtml =
  '<html><body><script>var flipbookOptions_0_x = ' +
  '{"pdfUrl":"https:\\/\\/www.indomaret.co.id\\/wp-content\\/uploads\\/Fixture-29Okt.pdf"};' +
  '</script></body></html>'
const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34])

const OCR_ITEMS = [
  // Hits the provisional canonical product below (normalizes to "gula pasir").
  { name: 'Gula Pasir 1kg', brand: null, unit: null, price: 17000, promo: null, period: null },
  // Not in the index — must still resolve through the local matcher.
  { name: 'Zing Zang Anyer', brand: null, unit: null, price: 12000, promo: null, period: null },
]

const PROVISIONAL_KEY = 'gula-pasir-1kg--provisional'
const PROVISIONAL_ID = '0b6f6f0e-6e0e-4f0e-9a0e-0000000000aa'
// The second item is local-only; its derived key still needs a receipt entry
// (§5 coverage — thermos A4).
const ZING_KEY = makeProductKey('Zing Zang Anyer', null, null)
const ZING_ID = '0b6f6f0e-6e0e-4f0e-9a0e-0000000000bb'

function provisionalIndex(): CanonicalIndex {
  const fixture = canonicalIndexFixture() as CanonicalIndex
  const base = structuredClone(fixture.products[0]!) as CanonicalProduct
  const provisional: CanonicalProduct = {
    ...base,
    id: PROVISIONAL_ID,
    productKey: PROVISIONAL_KEY,
    canonicalName: 'Gula Pasir 1kg',
    status: 'provisional',
    aliases: [],
  }
  return { ...fixture, products: [...fixture.products, provisional] }
}

function fakeRender() {
  return Effect.succeed([
    {
      pageNo: 1,
      bytes: (() => {
        const bytes = new Uint8Array(64 * 1024)
        const view = new DataView(bytes.buffer)
        bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
        view.setUint32(8, 13)
        bytes.set([0x49, 0x48, 0x44, 0x52], 12)
        view.setUint32(16, 1240)
        view.setUint32(20, 1754)
        bytes.fill(1, 24)
        return bytes
      })(),
      format: 'png' as const,
    },
  ])
}

async function runWithIndex(index: CanonicalIndex) {
  const stateDir = await mkdtemp(path.join(tmpdir(), 'rumaq-provisional-'))
  const capture = makeReportCapture({
    canonicalIndex: index,
    receipt: {
      products: [
        { productKey: PROVISIONAL_KEY, productId: PROVISIONAL_ID, status: 'created' },
        { productKey: ZING_KEY, productId: ZING_ID, status: 'created' },
      ],
      productsCreated: 2,
    },
  })
  const ocrClient: GeminiClient = {
    models: { generateContent: async () => ({ text: JSON.stringify(OCR_ITEMS) }) },
  }
  const status = await Effect.runPromise(
    runPipeline({
      embedClient: stubEmbedClient,
      verifyClient: stubVerifyClient,
      stateDir,
      stores: ['indomaret'],
      dryRun: false,
      fetch: async (url) => {
        if (url === HUB_URL) return new Response(hubHtml, { status: 200 })
        if (url === PDF_URL) {
          return new Response(pdfBytes, {
            status: 200,
            headers: { 'content-type': 'application/pdf' },
          })
        }
        if (url.includes('indomaret.co.id')) return new Response(detailHtml, { status: 200 })
        return new Response('<html><body></body></html>', { status: 200 })
      },
      renderPdf: () => fakeRender(),
      ocrClient,
      publishFetch: capture.publishFetch,
      ingestUrl: 'https://api.example.com/api/internal/ingest/prices',
      ingestSecret: 's3cret',
      sleep: noSleep,
      now: () => new Date('2026-11-01T23:00:05Z'),
      log: () => {},
    })
  )
  return { status, capture, stateDir }
}

describe('provisional canonical-index matches are visible (§6.2)', () => {
  it('marks the outcome, the store status, and the run report warning', async () => {
    const { status, capture, stateDir } = await runWithIndex(provisionalIndex())

    // The snapshot actually used is recorded.
    expect(status.canonicalIndex).toMatchObject({ indexVersion: 42, source: 'fetch' })

    // Match counters: one index hit, flagged provisional; the other item is
    // local and unflagged.
    expect(status.match!.indexMatches).toBe(1)
    expect(status.match!.provisionalMatches).toBe(1)
    expect(status.match!.solo).toBe(1)
    expect(status.stores['indomaret']!.provisionalMatches).toBe(1)

    // The published item uses the canonical productKey, not a local one.
    const payload = capture.posted[0]!
    const gula = payload.items.find((entry) => entry.rawName === 'Gula Pasir 1kg')!
    expect(gula.productKey).toBe(PROVISIONAL_KEY)
    const zing = payload.items.find((entry) => entry.rawName === 'Zing Zang Anyer')!
    expect(zing.productKey).not.toBe(PROVISIONAL_KEY)

    // The v2 receipt's identity map + indexVersion live in the run state.
    expect(status.publish).toMatchObject({ mode: 'published', indexVersion: 42 })
    expect(status.publish!.products).toHaveLength(2)
    expect(status.publish!.products).toContainEqual({
      productKey: PROVISIONAL_KEY,
      productId: PROVISIONAL_ID,
      status: 'created',
    })

    // The admin report carries the provisional count as a per-store warning
    // (its strict schema has no per-match provisional field yet) …
    const report = capture.reported[0]!
    expect(report.perStore['indomaret']!.warnings).toEqual(
      expect.arrayContaining([expect.stringContaining('1 provisional canonical-index match(es)')])
    )
    // … while the status-only fields never leak into the strict report.
    expect(report.perStore['indomaret']).not.toHaveProperty('provisionalMatches')
    expect(report.publish).not.toHaveProperty('products')
    expect(report.publish).not.toHaveProperty('indexVersion')
    for (const pair of report.match?.reviewItemPairs ?? []) {
      expect(pair).not.toHaveProperty('provisional')
    }

    // status.json keeps the same evidence after the run.
    const statusFile = JSON.parse(await readFile(path.join(stateDir, 'status.json'), 'utf8'))
    expect(statusFile.stores['indomaret'].provisionalMatches).toBe(1)
    expect(statusFile.publish.products).toHaveLength(2)
  })
})
