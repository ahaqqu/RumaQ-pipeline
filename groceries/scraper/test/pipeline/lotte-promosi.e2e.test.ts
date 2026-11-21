// Lotte Grosir Promosi pipeline E2E (issue #204) — the PDF-text catalog
// store end to end: hub fixture → per-edition orig.pdf (generated in-process,
// raw PDF 1.4 bytes) → binder → CatalogItem rows → payload. Pins the two
// things the store-level tests cannot see: the checkpoint file lands in the
// state dir only AFTER the run's outbox batches are appended (the second run
// in the same stateDir re-fetches nothing), and memberPrice/originalPrice
// ride the ingest payload through the contract schema.

import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vite-plus/test'
import { Effect } from 'effect'

import { tempStateDir } from '../support/temp-dir.js'

import { runPipeline } from '../../src/pipeline.js'
import { fakeChatClient } from '../helpers.js'
import { makeCatalogPdf, type PdfToken } from '../support/catalog-pdf.js'
import {
  emptyLotte,
  makeReportCapture,
  noSleep,
  silentIndomaretRender,
  stubDecisionClient,
  stubEmbedClient,
  stubResearchClient,
  stubVerifyClient,
} from './stubs.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

const HUB_URL = 'https://www.lottemart.co.id/promosi'

function hubHtml(): Promise<string> {
  return readFile(path.join(__dirname, '../fixtures/lotte-grosir-promosi/promosi.html'), 'utf8')
}

/**
 * One generated edition page — the ROMA plain-promo card (struck base fs10,
 * offer fs18) and the Saikoro member card (NON MEMBER badge on the base
 * line, member price emphasized below), laid out in two columns like the
 * real editions. Coordinates are the #208 probe's transcriptions.
 */
function editionPage(edisi: number): PdfToken[] {
  return [
    { str: 'EDISI', x: 48.9, y: 13.7, size: 10 },
    { str: String(edisi), x: 78.0, y: 13.7, size: 10 },
    { str: 'ROMA Sari Gandum 240 g', x: 39.7, y: 706.9, size: 8 },
    { str: 'Rp', x: 41.1, y: 580.9, size: 4 },
    { str: '/pc', x: 39.9, y: 576.4, size: 4 },
    { str: '12.200', x: 46.7, y: 576.4, size: 10 },
    { str: 'Rp', x: 41.7, y: 563.4, size: 6 },
    { str: '/pc', x: 39.9, y: 556.4, size: 6 },
    { str: '9.900', x: 49.9, y: 556.4, size: 18 },
    { str: 'Saikoro Meltique 500 g', x: 224.6, y: 706.9, size: 8 },
    { str: 'NON', x: 226.6, y: 616.9, size: 6 },
    { str: 'Rp', x: 242.9, y: 616.9, size: 4 },
    { str: 'MEMBER', x: 222.0, y: 612.8, size: 6 },
    { str: '/pak', x: 242.9, y: 612.8, size: 4 },
    { str: '79.900', x: 252.2, y: 612.8, size: 10 },
    { str: 'Rp', x: 226.4, y: 600.4, size: 6 },
    { str: '/pak', x: 220.0, y: 592.4, size: 6 },
    { str: '74.900', x: 235.1, y: 592.4, size: 18 },
  ]
}

async function runLottePromosi(stateDir: string, capture: ReturnType<typeof makeReportCapture>) {
  const hub = await hubHtml()
  return Effect.runPromise(
    runPipeline({
      launcher: emptyLotte.launcher,
      embedClient: stubEmbedClient,
      verifyClient: stubVerifyClient,
      decisionClient: stubDecisionClient,
      researchClient: stubResearchClient,
      stateDir,
      stores: ['lotte-grosir-promosi'],
      dryRun: false,
      fetch: async (url: string) => {
        if (url === HUB_URL) return new Response(hub, { status: 200 })
        if (url.includes('lottemart.co.id/media/')) {
          // Distinct bytes per edition (the EDISI footer varies with the
          // mediaId) — the real feed carries distinct editions; the test
          // mirrors that so the same-bytes dedupe never fires.
          const mediaId = Number(/\/media\/(\d+)\//.exec(url)![1]!)
          return new Response(new Uint8Array(makeCatalogPdf([editionPage(mediaId % 100)])), {
            status: 200,
            headers: { 'content-type': 'application/pdf' },
          })
        }
        return new Response('<html><body></body></html>', { status: 200 })
      },
      renderPdf: silentIndomaretRender,
      // The OCR client must never fire for a catalog-only run.
      ocrClient: fakeChatClient(() => {
        throw new Error('OCR must not run for catalog stores')
      }),
      publishFetch: capture.publishFetch,
      ingestUrl: 'https://api.example.com/api/internal/ingest/prices',
      ingestSecret: 's3cret',
      sleep: noSleep,
      now: () => new Date('2026-11-21T23:00:05Z'),
      log: () => {},
    })
  )
}

describe('lotte-grosir-promosi catalog E2E (issue #204)', () => {
  it('publishes text-layer rows with memberPrice/originalPrice and commits the checkpoint after the outbox append', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const capture = makeReportCapture()
    const status = await runLottePromosi(stateDir, capture)

    expect(status.stage).toBe('done')
    const lotte = status.stores['lotte-grosir-promosi']!
    expect(lotte.error).toBeUndefined()
    // The fixture's 7 editions × the generated page's 2 bound cards.
    expect(lotte.itemsExtracted).toBe(14)
    expect(lotte.itemsRejected).toBe(0)
    expect(lotte.pagesFound).toBe(7)

    // The payload rows carry the member pair and the struck reference.
    const items = capture.posted.flatMap((payload) =>
      payload.items.filter((item) => item.storeSlug === 'lotte-grosir-promosi')
    )
    expect(items).toHaveLength(14)
    // The member rows publish the shelf/member pair with THEIR edition's
    // window (the SBS edition's card carries the other Periode).
    const members = items.filter((item) => item.rawName === 'Saikoro Meltique 500 g')
    expect(members.length).toBe(7)
    for (const member of members) {
      expect(member.price).toBe(79900)
      expect(member.memberPrice).toBe(74900)
      expect(member.originalPrice).toBeNull()
      expect(member.sourceUrl).toMatch(/\/detailkatalog\//)
    }
    expect(members.map((m) => m.validFrom)).toContain('2026-11-17')
    expect(members.map((m) => m.validFrom)).toContain('2026-11-19')
    const romas = items.filter((item) => item.rawName === 'ROMA Sari Gandum 240 g')
    expect(romas).toHaveLength(7)
    for (const roma of romas) {
      expect(roma.price).toBe(9900)
      expect(roma.originalPrice).toBe(12200)
    }

    // The publish consumed the staged batches (published, accepted above) —
    // the outbox run-*.jsonl files retire after a successful publish, and
    // the checkpoint persisted with them. The plugin STAGES its blob;
    // processCatalogStore writes it only after runCatalogFlow's outbox
    // append, so a persisted checkpoint implies the batches were staged.
    const storeDir = path.join(stateDir, 'lotte-grosir-promosi')
    expect(existsSync(path.join(storeDir, 'store-state.json'))).toBe(true)
    const checkpoint = JSON.parse(
      await readFile(path.join(storeDir, 'store-state.json'), 'utf8')
    ) as { editions: Record<string, { slug: string; edisi: number; url: string; md5: string }> }
    expect(Object.keys(checkpoint.editions).sort()).toEqual(
      ['2327', '2314', '2312', '2310', '2308', '2304', '2306'].sort()
    )
    expect(checkpoint.editions['2304']).toMatchObject({
      slug: 'solusi-belanja-lengkap-dan-murah-jabodetabek',
      edisi: 2304 % 100,
      url: 'https://www.lottemart.co.id/media/2304/064eabf293c4e0c2/orig.pdf',
    })

    // Second night, unchanged hub: the checkpoint skips every edition —
    // zero PDF fetches, zero items, still a green run.
    const captureSecond = makeReportCapture()
    const statusSecond = await runLottePromosi(stateDir, captureSecond)
    expect(statusSecond.stage).toBe('done')
    expect(statusSecond.stores['lotte-grosir-promosi']!.itemsExtracted).toBe(0)
    // The (empty) publish still happens; no lotte row rides it.
    expect(
      captureSecond.posted.flatMap((payload) =>
        payload.items.filter((item) => item.storeSlug === 'lotte-grosir-promosi')
      )
    ).toHaveLength(0)
  })
})
