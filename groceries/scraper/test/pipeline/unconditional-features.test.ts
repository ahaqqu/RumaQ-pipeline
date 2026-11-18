// The 2026-11-07 owner directive: approved-alias matching and taxonomy
// classification are unconditional. These pins run the real pipeline (one
// minimal indomaret-shaped store: hub → 1 brochure → 1 rendered page → OCR
// stub → 2 items) and prove:
//   - with no feature env set, the canonical-index lookup consults approved
//     aliases and the run state reports the alias hit (aliasMatches);
//   - with no feature env set, every run classifies with the decision model
//     and publishes category + taxoVersion (the owner accepted the per-run
//     decision cost);
//   - a stale RUMAQ_CATEGORY=off / RUMAQ_ALIAS_MATCHING=false in the
//     environment changes nothing — the run is byte-identical to no env;
//   - the name-hash cache still holds across runs (the second run makes zero
//     decision calls).

import { readFile } from 'node:fs/promises'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vite-plus/test'
import { Effect } from 'effect'

import { tempStateDir } from '../support/temp-dir.js'

import type { CanonicalIndex } from '@rumaq/contract'

import { runPipeline } from '../../src/pipeline.js'
import { fakeChatClient } from '../helpers.js'
import type { DecisionClient } from '../../src/categorize/decision.js'
import { NO_USAGE } from '../../src/util/openrouter.js'
import {
  canonicalIndexFixture,
  makeReportCapture,
  stubEmbedClient,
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

// Two classifiable names: a confident high-confidence answer and a
// low-confidence one (the review-queue flag), each solo (no embedding match
// between them — token jaccard gate blocks the all-same-vector stub). The
// structured 1 kg unit is the item size evidence the alias pin needs.
const OCR_ITEMS = [
  { name: 'Gula Pasir 1kg', brand: null, unit: '1 kg', price: 17000, promo: null, period: null },
  { name: 'Zing Zang Anyer', brand: null, unit: null, price: 12000, promo: null, period: null },
]

const DECISION_ANSWERS: Record<string, { choice: string; confidence: number }> = {
  'Gula Pasir 1kg': { choice: 'teh-kopi', confidence: 0.97 },
  'Zing Zang Anyer': { choice: 'lainnya', confidence: 0.3 },
}

function decisionStub() {
  const calls: string[] = []
  const client: DecisionClient = {
    classify(name) {
      calls.push(name)
      const answer = DECISION_ANSWERS[name]!
      return Effect.succeed({
        choice: answer.choice,
        confidence: answer.confidence,
        usage: NO_USAGE,
      })
    },
  }
  return { client, calls }
}

/**
 * A canonical index whose single product claims the OCR item's name as an
 * APPROVED ALIAS (the canonical name differs, so only the alias can resolve
 * it) — the alias pin's fixture.
 */
function aliasIndex(): CanonicalIndex {
  const base = canonicalIndexFixture() as CanonicalIndex
  const first = base.products[0]!
  return {
    ...base,
    products: [
      {
        ...first,
        id: '0b6f6f0e-6e0e-4f0e-9a0e-00000000000a',
        productKey: 'gula-pasir-kristal-premium--gulaku--1-kg',
        canonicalName: 'Gula Pasir Kristal Premium 1 Kg',
        brand: 'Gulaku',
        size: {
          quantity: 1000,
          unit: 'g',
          packCount: 1,
          totalQuantity: 1000,
          packaging: null,
          quantityMin: null,
          quantityMax: null,
        },
        aliases: [
          {
            name: 'GULA PASIR 1KG',
            storeSlug: 'indomaret',
            firstSeenAt: '2026-10-26T00:00:00Z',
            lastSeenAt: '2026-11-05T00:00:00Z',
            source: 'ocr',
          },
        ],
      },
    ],
  }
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

/** Set/scrub exactly the named env vars; returns the restore function. */
function withEnv(vars: Record<string, string | undefined>): () => void {
  const names = Object.keys(vars)
  const previous = names.map((name) => process.env[name])
  for (const name of names) {
    const value = vars[name]
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  return () => {
    names.forEach((name, i) => {
      if (previous[i] === undefined) delete process.env[name]
      else process.env[name] = previous[i]!
    })
  }
}

interface RunOptions {
  /**
   * Extra env for the run. The two retired feature flags are always scrubbed
   * first, so the no-env pin cannot be satisfied by an ambient shell value.
   */
  env?: Record<string, string | undefined>
  stateDir?: string
  salt?: number
  canonicalIndex?: unknown
}

async function runOnce(options: RunOptions = {}) {
  const stateDir = options.stateDir ?? (await tempStateDir('rumaq-uncond'))
  const decision = decisionStub()
  const capture = makeReportCapture({ canonicalIndex: options.canonicalIndex })
  const logs: string[] = []
  const ocrClient = fakeChatClient(() => JSON.stringify(OCR_ITEMS))
  const restore = withEnv({
    RUMAQ_CATEGORY: undefined,
    RUMAQ_ALIAS_MATCHING: undefined,
    ...options.env,
  })
  try {
    const status = await Effect.runPromise(
      runPipeline({
        embedClient: stubEmbedClient,
        verifyClient: stubVerifyClient,
        decisionClient: decision.client,
        researchClient: stubResearchClient,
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
        renderPdf: () => fakeRender(options.salt ?? 1),
        ocrClient,
        publishFetch: capture.publishFetch,
        ingestUrl: 'https://api.example.com/api/internal/ingest/prices',
        ingestSecret: 's3cret',
        sleep: async () => {},
        now: () => new Date('2026-11-01T23:00:05Z'),
        log: (message) => logs.push(message),
      })
    )
    return { status, decision, capture, stateDir, logs }
  } finally {
    restore()
  }
}

afterEach(() => {
  delete process.env.RUMAQ_CATEGORY
  delete process.env.RUMAQ_ALIAS_MATCHING
})

describe('unconditional features over the real pipeline (#373, #489)', () => {
  it('no env: approved aliases resolve and aliasMatches is reported', async () => {
    const { status, capture, stateDir, logs } = await runOnce({
      canonicalIndex: aliasIndex(),
    })
    expect(status.stage).toBe('done')

    // The index lookup consulted the approved alias and the matcher counted
    // the hit as an alias match — no gate, no env var. The backend run-report
    // schema has no alias field yet (a RumaQ-first contract change owns that),
    // so status.json's match block is the report surface that carries it.
    expect(status.match).toMatchObject({ indexMatches: 1, aliasMatches: 1 })
    const persisted = JSON.parse(await readFile(path.join(stateDir, 'status.json'), 'utf8'))
    expect(persisted.match).toMatchObject({ indexMatches: 1, aliasMatches: 1 })

    // The hit published the canonical product key (resolved through the
    // alias, not the item's own key).
    const payload = capture.posted[0]!
    const gula = payload.items.find((item) => item.rawName === 'Gula Pasir 1kg')!
    expect(gula.productKey).toBe('gula-pasir-kristal-premium--gulaku--1-kg')
    expect(gula.matchMethod).toBe('exact')

    // The `[index]` journal line always carries the alias coverage.
    expect(logs.some((line) => line.startsWith('[index]'))).toBe(true)
    expect(logs.find((line) => line.startsWith('[index]'))).toContain('1 approved alias key(s)')
  })

  it('no env: classification runs and category + taxoVersion are published', async () => {
    const { status, decision, capture } = await runOnce()
    expect(status.stage).toBe('done')
    expect(decision.calls.sort()).toEqual(['Gula Pasir 1kg', 'Zing Zang Anyer'])

    const payload = capture.posted[0]!
    const byName = Object.fromEntries(payload.items.map((item) => [item.rawName, item]))
    expect(byName['Gula Pasir 1kg']).toMatchObject({ category: 'teh-kopi', taxoVersion: 'v0.4' })
    expect(byName['Zing Zang Anyer']).toMatchObject({ category: 'lainnya', taxoVersion: 'v0.4' })

    // The run report carries the per-store metrics…
    const report = capture.reported[0]!
    const taxonomy = report.perStore['indomaret']!.taxonomy!
    expect(taxonomy).toEqual({
      taxoVersion: 'v0.4',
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

  it('a stale RUMAQ_CATEGORY / RUMAQ_ALIAS_MATCHING changes nothing — byte-identical run', async () => {
    const baseline = await runOnce({ canonicalIndex: aliasIndex() })
    const stale = await runOnce({
      canonicalIndex: aliasIndex(),
      env: { RUMAQ_CATEGORY: 'off', RUMAQ_ALIAS_MATCHING: 'false' },
    })

    expect(stale.decision.calls.sort()).toEqual(['Gula Pasir 1kg', 'Zing Zang Anyer'])
    expect(stale.status.match).toMatchObject({ indexMatches: 1, aliasMatches: 1 })
    expect(JSON.stringify(stale.capture.posted)).toBe(JSON.stringify(baseline.capture.posted))
    expect(JSON.stringify(stale.capture.reported)).toBe(JSON.stringify(baseline.capture.reported))

    // A shadow value is just as inert as off.
    const shadow = await runOnce({
      canonicalIndex: aliasIndex(),
      env: { RUMAQ_CATEGORY: 'shadow' },
    })
    expect(JSON.stringify(shadow.capture.posted)).toBe(JSON.stringify(baseline.capture.posted))
    expect(JSON.stringify(shadow.capture.reported)).toBe(JSON.stringify(baseline.capture.reported))
  })

  it('the name-hash cache holds across runs — the second run makes zero decision calls', async () => {
    // Run twice over THE SAME state dir: the second run's fresh image
    // re-scrapes (a new render each run), so the names reclassify — from the
    // cache, not from the decision model.
    const stateDir = await tempStateDir('rumaq-uncond-cache')
    const first = await runOnce({ stateDir, salt: 1 })
    expect(first.decision.calls.length).toBe(2)
    const second = await runOnce({ stateDir, salt: 2 })
    expect(second.decision.calls).toEqual([])
    const taxonomy = second.capture.reported[0]!.perStore['indomaret']!.taxonomy!
    // A cache hit keeps the review flag: a doubtful answer must not go quiet
    // just because the nightly stopped asking the decision model for it.
    expect(taxonomy).toMatchObject({ classified: 2, cacheHits: 2, lowConfidence: 1 })
    const taxonomyPairs = (second.capture.reported[0]!.match?.reviewItemPairs ?? []).filter(
      (pair) => pair.reason === 'taxonomy'
    )
    expect(taxonomyPairs).toHaveLength(1)
    expect(taxonomyPairs[0]!.itemName).toBe('Zing Zang Anyer')
  })
})
