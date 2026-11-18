// Pipeline-level provisional visibility (§6.2): a match resolving to a
// provisional canonical-index product must be visible — on the match outcome
// counters, status.json, and the run report — not silently published as if
// canonical. Also pins the issue #463 split: the report carries the bounded
// receipt outcome (per-store provisional count, canonical indexVersion,
// {created, existing} summary) while the identity map stays in status.json.

import { readFile } from 'node:fs/promises'
import path from 'node:path'

import { describe, expect, it } from 'vite-plus/test'
import { Effect } from 'effect'
import { tempStateDir } from '../support/temp-dir.js'

import type { CanonicalIndex, CanonicalProduct } from '@rumaq/contract'

import { runPipeline } from '../../src/pipeline.js'
import { makeProductKey } from '../../src/publish/payload.js'
import { fakeBrowserLauncher, fakeChatClient } from '../helpers.js'
import {
  canonicalIndexFixture,
  makeReportCapture,
  noSleep,
  stubEmbedClient,
  stubDecisionClient,
  stubResearchClient,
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

interface OcrItemFixture {
  name: string
  brand: string | null
  unit: string | null
  price: number
  promo: null
  period: null
}

const OCR_ITEMS: OcrItemFixture[] = [
  // Hits the provisional canonical product below (normalizes to "gula pasir").
  { name: 'Gula Pasir 1kg', brand: null, unit: null, price: 17000, promo: null, period: null },
  // Not in the index — must still resolve through the local matcher.
  { name: 'Zing Zang Anyer', brand: null, unit: null, price: 12000, promo: null, period: null },
]

// §6.4 size family: one stripped name, two sizes. The exact name+size key
// resolves each size; the stripped tier must stay ambiguous, and status.json
// must show that honest split.
const RICE_ITEMS: OcrItemFixture[] = [
  {
    name: 'Beras Ramos 5 kg',
    brand: 'Ramos',
    unit: '5 kg',
    price: 70000,
    promo: null,
    period: null,
  },
  {
    name: 'Beras Ramos 10 kg',
    brand: 'Ramos',
    unit: '10 kg',
    price: 130000,
    promo: null,
    period: null,
  },
]
const RICE_5_KEY = 'beras-ramos--ramos--5-kg'
const RICE_10_KEY = 'beras-ramos--ramos--10-kg'

// A realistic pipeline key for a sighting with no unit: three segments, the
// unit segment empty — sizeless by identity (the keyed-size authority, #116).
const PROVISIONAL_KEY = makeProductKey('Gula Pasir 1kg', null, null)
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

function riceFamilyIndex(): CanonicalIndex {
  const fixture = canonicalIndexFixture() as CanonicalIndex
  const base = structuredClone(fixture.products[0]!) as CanonicalProduct
  const rice = (grams: number, productKey: string, id: string): CanonicalProduct => ({
    ...base,
    id,
    productKey,
    canonicalName: `Beras Ramos ${grams / 1000} kg`,
    brand: 'Ramos',
    aliases: [],
    size: {
      quantity: grams,
      unit: 'g',
      packCount: 1,
      totalQuantity: grams,
      packaging: null,
      quantityMin: null,
      quantityMax: null,
    },
  })
  return {
    ...fixture,
    products: [
      rice(5000, RICE_5_KEY, '0b6f6f0e-6e0e-4f0e-9a0e-0000000000c1'),
      rice(10000, RICE_10_KEY, '0b6f6f0e-6e0e-4f0e-9a0e-0000000000c2'),
    ],
  }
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

async function runWithIndex(
  index: CanonicalIndex,
  options: { items?: typeof OCR_ITEMS; dryRun?: boolean } = {}
) {
  const items = options.items ?? OCR_ITEMS
  const stateDir = await tempStateDir('rumaq-provisional')
  const capture = makeReportCapture({
    canonicalIndex: index,
    receipt: {
      // Issue #463 (thermos A1): deliberately NOT the snapshot's 42. The
      // backend bumps the index version when ingest creates product keys, so
      // the receipt's version is the published-at one — the report must carry
      // THIS number, never the read-side canonicalIndex it matched against.
      indexVersion: 43,
      products: [
        { productKey: PROVISIONAL_KEY, productId: PROVISIONAL_ID, status: 'created' },
        { productKey: ZING_KEY, productId: ZING_ID, status: 'created' },
      ],
      productsCreated: 2,
    },
  })
  const ocrClient = fakeChatClient(() => JSON.stringify(items))
  // Issue #463 (thermos A3): a SECOND store in the same run pins the per-store
  // provenance of the report's provisional count — only the store that really
  // hit a provisional product may carry a count, never the run total. Lotte
  // rides the needs-proxy skip (an Incapsula interstitial with no proxy
  // configured), so it stays green and contributes no items.
  const challengedLotte = fakeBrowserLauncher(
    '<html><script src="/_Incapsula_Resource?SWHDLEDF"></script></html>'
  )
  const previousLotteProxy = process.env.LOTTE_PROXY_URL
  delete process.env.LOTTE_PROXY_URL
  try {
    const status = await Effect.runPromise(
      runPipeline({
        embedClient: stubEmbedClient,
        verifyClient: stubVerifyClient,
        decisionClient: stubDecisionClient,
        researchClient: stubResearchClient,
        stateDir,
        launcher: challengedLotte.launcher,
        stores: ['indomaret', 'lotte-mart'],
        dryRun: options.dryRun ?? false,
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
  } finally {
    if (previousLotteProxy !== undefined) process.env.LOTTE_PROXY_URL = previousLotteProxy
    else delete process.env.LOTTE_PROXY_URL
  }
}

// Issue #25: these scenarios run the pre-#25 mart flows (the scope names
// lotte-mart), which live under LOTTE_SOURCE=site now — the revert lever,
// the mart entry verbatim. Per-worker env: vitest isolates per file.
process.env.LOTTE_SOURCE = 'site'
describe('provisional canonical-index matches are visible (§6.2)', () => {
  it('marks the outcome, the store status, and the run report warning', async () => {
    const { status, capture, stateDir } = await runWithIndex(provisionalIndex())

    // The snapshot actually used is recorded, together with the §6.4 coverage
    // derived from building the lookup (never a constant). The vendored
    // canonical product's approved alias always joins the lookup: it adds the
    // third name and a second exact-size key. The provisional product's key
    // has no unit segment (it was created from a sizeless sighting), so the
    // keyed-size authority (#116) keeps it out of the exact tier — it still
    // resolves through the unique stripped name.
    expect(status.canonicalIndex).toMatchObject({
      indexVersion: 42,
      source: 'fetch',
      matchable: 2,
      exactSizeKeys: 2,
      rangeNames: 0,
      uniqueNames: 3,
      ambiguousKeys: 0,
    })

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

    // The v2 receipt's identity map + indexVersion live in the run state, and
    // the receipt's version is the published-at one (43) — the read side
    // matched against snapshot 42, so the two are distinguishable.
    expect(status.publish).toMatchObject({ mode: 'published', indexVersion: 43 })
    expect(status.publish!.products).toHaveLength(2)
    expect(status.publish!.products).toContainEqual({
      productKey: PROVISIONAL_KEY,
      productId: PROVISIONAL_ID,
      status: 'created',
    })

    // Issue #463: the admin report carries the provisional count as its own
    // per-store field, plus the human sentence naming why it matters …
    const report = capture.reported[0]!
    expect(report.perStore['indomaret']!.provisionalMatches).toBe(1)
    // … only for the store that really hit one: lotte-mart rode the same run
    // without a provisional product, so its entry omits the field entirely
    // (per-store provenance, never the run total and never a fabricated 0).
    expect(report.perStore['lotte-mart']).not.toHaveProperty('provisionalMatches')
    expect(report.perStore['indomaret']!.warnings).toEqual(
      expect.arrayContaining([expect.stringContaining('1 provisional canonical-index match(es)')])
    )
    // … and the receipt's bounded outcome rides the report's top-level fields:
    // the published-at canonical index version, and the created/existing split
    // of the SAME receipt products (counts only — created + existing IS the
    // map's size).
    expect(report.indexVersion).toBe(43)
    expect(report.indexVersion).not.toBe(status.canonicalIndex!.indexVersion)
    expect(report.products).toEqual({ created: 2, existing: 0 })
    expect(report.products!.created + report.products!.existing).toBe(
      status.publish!.products!.length
    )
    // The identity map and the publish block's shape stay where they were.
    expect(report.publish).not.toHaveProperty('products')
    expect(report.publish).not.toHaveProperty('indexVersion')
    expect(report.publish).toMatchObject({ mode: 'published', accepted: 2, skipped: 0 })
    for (const pair of report.match?.reviewItemPairs ?? []) {
      expect(pair).not.toHaveProperty('provisional')
    }

    // status.json keeps the same evidence after the run — including the full
    // identity map, which never rides the report.
    const statusFile = JSON.parse(await readFile(path.join(stateDir, 'status.json'), 'utf8'))
    expect(statusFile.stores['indomaret'].provisionalMatches).toBe(1)
    expect(statusFile.publish.products).toHaveLength(2)
  })

  it('reports size-family coverage in status.json and resolves both sizes', async () => {
    const { status } = await runWithIndex(riceFamilyIndex(), { items: RICE_ITEMS, dryRun: true })

    // §6.4: the coverage block shows the family split honestly — two exact
    // name+size keys (one per size), no unique stripped name because the
    // family's name is ambiguous. These values come from the lookup build.
    expect(status.canonicalIndex).toMatchObject({
      matchable: 2,
      exactSizeKeys: 2,
      rangeNames: 0,
      uniqueNames: 0,
      ambiguousKeys: 1,
    })
    // Both sizes resolve through the index, so the family no longer falls
    // through to the local matcher and index coverage reflects it.
    expect(status.match!.indexMatches).toBe(2)
    expect(status.match!.solo).toBe(0)
  })
})
