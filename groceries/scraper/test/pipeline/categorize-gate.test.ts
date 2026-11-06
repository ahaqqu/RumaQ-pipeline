// The RUMAQ_CATEGORY gate matrix over the real pipeline (issue #373,
// checklist item 7): one minimal indomaret-shaped store (hub → 1 brochure →
// 1 rendered page → OCR stub → 2 items) run three times — off / shadow / on.
// off is the byte-identical pin (zero Jev calls, no taxonomy anywhere),
// shadow classifies + reports but never publishes, on publishes.

import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vite-plus/test'
import { Effect } from 'effect'

import { runPipeline } from '../../src/pipeline.js'
import type { GeminiClient } from '../../src/ocr/gemini.js'
import type { JevClient } from '../../src/categorize/jev.js'
import { makeReportCapture, stubEmbedClient, stubVerifyClient } from './stubs.js'

const HUB_URL = 'https://www.indomaret.co.id/promosi/'
const PDF_URL = 'https://www.indomaret.co.id/wp-content/uploads/Fixture-29Okt.pdf'
const hubHtml =
  '<html><body><script>window.open("/paling-murah/", "_blank");</script></body></html>'
const detailHtml =
  '<html><body><script>var flipbookOptions_0_x = ' +
  '{"pdfUrl":"https:\\/\\/www.indomaret.co.id\\/wp-content\\/uploads\\/Fixture-29Okt.pdf"};' +
  '</script></body></html>'
const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34])

// Two classifiable names: a confident high-confidence answer and a
// low-confidence one (the review-queue flag), each solo (no embedding match
// between them — token jaccard gate blocks the all-same-vector stub).
const OCR_ITEMS = [
  { name: 'Gula Pasir 1kg', brand: null, unit: null, price: 17000, promo: null, period: null },
  { name: 'Zing Zang Anyer', brand: null, unit: null, price: 12000, promo: null, period: null },
]

const JEV_ANSWERS: Record<string, { choice: string; confidence: number }> = {
  'Gula Pasir 1kg': { choice: 'teh-kopi', confidence: 0.97 },
  'Zing Zang Anyer': { choice: 'lainnya', confidence: 0.3 },
}

function jevStub() {
  const calls: string[] = []
  const client: JevClient = {
    classify(name) {
      calls.push(name)
      const answer = JEV_ANSWERS[name]!
      return Effect.succeed({ choice: answer.choice, confidence: answer.confidence })
    },
  }
  return { client, calls }
}

// 64 KB PNG-shaped page past the novelty gates (size + dimensions). The
// salt byte makes consecutive runs' images distinct so the novelty gate
// re-processes them (the md5-keyed cache-across-runs test needs a fresh
// image each run).
function fakeRender(salt = 1) {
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
        bytes.fill(salt, 24)
        return bytes
      })(),
      format: 'png' as const,
    },
  ])
}

async function runOnce(mode: 'off' | 'shadow' | 'on') {
  const stateDir = await mkdtemp(path.join(tmpdir(), 'rumaq-cat-gate-'))
  const jev = jevStub()
  const capture = makeReportCapture()
  const ocrClient: GeminiClient = {
    models: { generateContent: async () => ({ text: JSON.stringify(OCR_ITEMS) }) },
  }
  const previous = process.env.RUMAQ_CATEGORY
  process.env.RUMAQ_CATEGORY = mode
  try {
    const status = await Effect.runPromise(
      runPipeline({
        embedClient: stubEmbedClient,
        verifyClient: stubVerifyClient,
        jevClient: jev.client,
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
        renderPdf: () => fakeRender(1),
        ocrClient,
        publishFetch: capture.publishFetch,
        ingestUrl: 'https://api.example.com/api/internal/ingest/prices',
        ingestSecret: 's3cret',
        sleep: async () => {},
        now: () => new Date('2026-11-01T23:00:05Z'),
        log: () => {},
      })
    )
    return { status, jev, capture }
  } finally {
    if (previous === undefined) delete process.env.RUMAQ_CATEGORY
    else process.env.RUMAQ_CATEGORY = previous
  }
}

afterEach(() => {
  delete process.env.RUMAQ_CATEGORY
})

describe('RUMAQ_CATEGORY gate over the real pipeline (#373)', () => {
  it('off: zero Jev calls, byte-identical payload, no taxonomy on the report', async () => {
    const { status, jev, capture } = await runOnce('off')
    expect(status.stage).toBe('done')
    expect(jev.calls).toEqual([])

    // v2 carries the proposal pair explicitly: null means "no proposal" for
    // both the off and shadow gates (the contract's nullish fields).
    const payload = capture.posted[0]!
    for (const item of payload.items) {
      expect(item.category).toBeNull()
      expect(item.taxoVersion).toBeNull()
    }

    const report = capture.reported[0]!
    for (const store of Object.values(report.perStore)) {
      expect(store.taxonomy).toBeUndefined()
    }
    // No taxonomy flags rode the report either.
    expect(report.match?.reviewItemPairs ?? []).toHaveLength(0)
  })

  it('shadow: classifies + reports (metrics and the review flag) but publishes nothing', async () => {
    const { status, jev, capture } = await runOnce('shadow')
    expect(status.stage).toBe('done')
    expect(jev.calls.sort()).toEqual(['Gula Pasir 1kg', 'Zing Zang Anyer'])

    // The published payload carries NO category: shadow is measurement only.
    // v2 carries the proposal pair explicitly: null means "no proposal" for
    // both the off and shadow gates (the contract's nullish fields).
    const payload = capture.posted[0]!
    for (const item of payload.items) {
      expect(item.category).toBeNull()
      expect(item.taxoVersion).toBeNull()
    }

    // The run report carries the per-store metrics…
    const report = capture.reported[0]!
    const taxonomy = report.perStore['indomaret']!.taxonomy!
    expect(taxonomy).toEqual({
      taxoVersion: 'v0.2',
      classified: 2,
      cacheHits: 0,
      fallbackRules: 0,
      lowConfidence: 1,
      disagreements: 0,
    })
    // …and the low-confidence answer flagged into the review queue.
    const taxonomyPairs = (report.match?.reviewItemPairs ?? []).filter(
      (pair) => pair.reason === 'taxonomy'
    )
    expect(taxonomyPairs).toHaveLength(1)
    expect(taxonomyPairs[0]!.itemName).toBe('Zing Zang Anyer')
    expect(taxonomyPairs[0]!.confidence).toBe(0.3)
    expect(taxonomyPairs[0]!.entryProductKey).toBe(taxonomyPairs[0]!.itemProductKey)
  })

  it('on: category + taxoVersion ride the published items', async () => {
    const { status, capture } = await runOnce('on')
    expect(status.stage).toBe('done')

    const payload = capture.posted[0]!
    const byName = Object.fromEntries(payload.items.map((item) => [item.rawName, item]))
    expect(byName['Gula Pasir 1kg']).toMatchObject({ category: 'teh-kopi', taxoVersion: 'v0.2' })
    expect(byName['Zing Zang Anyer']).toMatchObject({ category: 'lainnya', taxoVersion: 'v0.2' })

    // The flag still rides the report in on mode (the guard is always on).
    const report = capture.reported[0]!
    const taxonomy = report.perStore['indomaret']!.taxonomy!
    expect(taxonomy.lowConfidence).toBe(1)
  })

  it('the name-hash cache holds across runs — the second run makes zero Jev calls', async () => {
    // Run shadow twice over THE SAME state dir: the second run's fresh image
    // re-scrapes (a new render each run), so the names reclassify — from the
    // cache, not from Jev.
    const stateDir = await mkdtemp(path.join(tmpdir(), 'rumaq-cat-cache-'))
    const run = async (salt: number) => {
      const jev = jevStub()
      const capture = makeReportCapture()
      const ocrClient: GeminiClient = {
        models: { generateContent: async () => ({ text: JSON.stringify(OCR_ITEMS) }) },
      }
      process.env.RUMAQ_CATEGORY = 'shadow'
      try {
        await Effect.runPromise(
          runPipeline({
            embedClient: stubEmbedClient,
            verifyClient: stubVerifyClient,
            jevClient: jev.client,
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
            renderPdf: () => fakeRender(salt),
            ocrClient,
            publishFetch: capture.publishFetch,
            ingestUrl: 'https://api.example.com/api/internal/ingest/prices',
            ingestSecret: 's3cret',
            sleep: async () => {},
            now: () => new Date('2026-11-01T23:00:05Z'),
            log: () => {},
          })
        )
      } finally {
        delete process.env.RUMAQ_CATEGORY
      }
      return { jev, capture }
    }

    const first = await run(1)
    expect(first.jev.calls.length).toBe(2)
    const second = await run(2)
    expect(second.jev.calls).toEqual([])
    const taxonomy = second.capture.reported[0]!.perStore['indomaret']!.taxonomy!
    expect(taxonomy).toMatchObject({ classified: 2, cacheHits: 2, lowConfidence: 0 })
  })
})
