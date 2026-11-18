// Issue #409: per-stage/per-store timing. One e2e story per acceptance row:
// the aggregation identity (run stage sums == per-store sums), the status.json
// shape (new fields present, old untouched), the run-report payload (same
// blocks, strict-schema round-trip, old-shape reports still validate), and a
// failed store freezing its partial block. Deterministic: the injected clock
// advances ONLY on injected sleeps, so every duration equals the waits the
// retry engines requested — the exact "hidden cost" the ticket wants visible
// (fetch ladder backoff 2000+4000+8000 = 14000ms; the OCR quota policy's
// 'retry in 3s' hint → (3+15)*1000 = 18000ms).

import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vite-plus/test'
import { Effect } from 'effect'
import { safeParse } from 'valibot'

import { tempStateDir } from '../support/temp-dir.js'

import { runReportSchema } from '@rumaq/contract'

import { runPipeline, type PipelineOptions } from '../../src/pipeline.js'
import { exitError, fakeChatClient } from '../helpers.js'
import {
  emptyLotte,
  makeReportCapture,
  ocrItems,
  serveIndomaret,
  silentIndomaretRender,
  stubEmbedClient,
  stubDecisionClient,
  stubResearchClient,
  stubVerifyClient,
} from './stubs.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

const BASE_MS = Date.parse('2026-11-01T23:00:05Z')

/**
 * The fake clock advances ONLY when the pipeline sleeps, so durations are
 * exactly the requested waits — no wall-clock noise, no sleeps actually
 * waited out. runStartedAt stays the run's first now() read.
 */
function fakeClock() {
  let ms = BASE_MS
  return {
    now: () => new Date(ms),
    sleep: async (n: number) => {
      ms += n
    },
  }
}

/** Same fake JPEG shape as pipeline.test.ts, padded past the size gate. */
function fakeJpegBytes(): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(64 + 60 * 1024)
  const view = new DataView(bytes.buffer)
  view.setUint16(0, 0xffd8)
  view.setUint8(2, 0xff)
  view.setUint8(3, 0xe0)
  view.setUint16(4, 16)
  view.setUint8(20, 0xff)
  view.setUint8(21, 0xc0)
  view.setUint16(22, 17)
  view.setUint8(24, 8)
  view.setUint16(25, 800)
  view.setUint16(27, 600)
  bytes.fill(0xee, 29)
  return bytes
}

function baseOptions(stateDir: string, overrides: Partial<PipelineOptions>): PipelineOptions {
  const clock = fakeClock()
  return {
    launcher: emptyLotte.launcher,
    embedClient: stubEmbedClient,
    verifyClient: stubVerifyClient,
    decisionClient: stubDecisionClient,
    researchClient: stubResearchClient,
    stateDir,
    stores: ['superindo', 'astro'],
    dryRun: false,
    renderPdf: silentIndomaretRender,
    sleep: clock.sleep,
    now: clock.now,
    log: () => {},
    ingestUrl: 'https://api.example.com/api/internal/ingest/prices',
    ingestSecret: 's3cret',
    ...overrides,
  }
}

async function superindoAstroFetch(overrides: {
  jpeg: Uint8Array<ArrayBuffer>
  superindoKatalog?: Response
  astroCategory?: Response
}) {
  const katalogHtml = await readFile(
    path.join(__dirname, '../fixtures/superindo/katalog-super-hemat.html'),
    'utf8'
  )
  const koranHtml = await readFile(
    path.join(__dirname, '../fixtures/superindo/promo-koran.html'),
    'utf8'
  )
  const astroHtml = await readFile(path.join(__dirname, '../fixtures/astro/category.html'), 'utf8')
  return async (url: string): Promise<Response> => {
    if (url.includes('katalog-super-hemat')) {
      return overrides.superindoKatalog ?? new Response(katalogHtml, { status: 200 })
    }
    if (url.includes('promo-koran')) return new Response(koranHtml, { status: 200 })
    if (url.includes('beras-lokal-5858')) {
      return overrides.astroCategory ?? new Response(astroHtml, { status: 200 })
    }
    if (url.includes('astronauts.id')) {
      return new Response('<html><body></body></html>', { status: 200 })
    }
    return serveIndomaret(
      url,
      () => new Response(overrides.jpeg, { status: 200, headers: { 'content-type': 'image/jpeg' } })
    )!
  }
}

describe('per-stage/per-store timing (issue #409)', () => {
  it('aggregates stage sums == per-store sums, on status.json and the report', async () => {
    const stateDir = await tempStateDir('rumaq-timing')
    const jpeg = fakeJpegBytes()
    const fetchMock = await superindoAstroFetch({ jpeg })
    const capture = makeReportCapture()

    // One per-minute 429 on the FIRST OCR call: the quota policy sleeps
    // (3+15)s = 18000ms requested, then the retry succeeds — the deterministic
    // hidden cost this ticket exists to surface.
    let ocrCalls = 0
    const ocrClient = fakeChatClient(() => {
      ocrCalls += 1
      if (ocrCalls === 1) throw new Error('429 rate limit, please retry in 3s')
      return JSON.stringify(ocrItems)
    })

    const status = await Effect.runPromise(
      runPipeline(
        baseOptions(stateDir, { fetch: fetchMock, ocrClient, publishFetch: capture.publishFetch })
      )
    )

    expect(status.stage).toBe('done')
    const superindo = status.stores['superindo']!
    const astro = status.stores['astro']!
    expect(superindo.newImages).toBeGreaterThanOrEqual(1)
    expect(astro.itemsExtracted).toBe(3)

    // Exact contract key sets — new fields present, nothing else.
    expect(Object.keys(superindo.timing!).sort()).toEqual([
      'fetchMs',
      'ocrMs',
      'sleepMs',
      'totalMs',
      'uploadMs',
    ])
    expect(Object.keys(status.timing!).sort()).toEqual([
      'fetchMs',
      'matchMs',
      'ocrMs',
      'publishMs',
      'sleepMs',
      'taxonomyMs',
      'totalMs',
      'uploadMs',
    ])

    // Deterministic durations: the 429's requested wait is the whole story.
    expect(superindo.timing!.ocrMs).toBe(18_000)
    expect(superindo.timing!.sleepMs).toBe(18_000)
    expect(superindo.timing!.totalMs).toBe(18_000)
    // The catalog store never OCRs and never uploads.
    expect(astro.timing!.ocrMs).toBe(0)
    expect(astro.timing!.uploadMs).toBe(0)
    expect(astro.timing!.sleepMs).toBe(0)

    // The aggregation identity: stores run sequentially, so the run-level
    // stage fields are exactly the per-store sums. This is the row the
    // monitor sorts by to answer "which process took long".
    expect(status.timing!.fetchMs).toBe(superindo.timing!.fetchMs + astro.timing!.fetchMs)
    expect(status.timing!.ocrMs).toBe(superindo.timing!.ocrMs + astro.timing!.ocrMs)
    expect(status.timing!.uploadMs).toBe(superindo.timing!.uploadMs + astro.timing!.uploadMs)
    expect(status.timing!.sleepMs).toBe(superindo.timing!.sleepMs + astro.timing!.sleepMs)
    expect(status.timing!.totalMs).toBeGreaterThanOrEqual(
      superindo.timing!.totalMs + astro.timing!.totalMs
    )

    // status.json round-trip: the timing blocks persist and the pre-existing
    // store fields are untouched.
    const persisted = JSON.parse(await readFile(path.join(stateDir, 'status.json'), 'utf8'))
    expect(persisted.timing).toEqual(status.timing)
    expect(persisted.stores['superindo']!.timing).toEqual(superindo.timing)
    expect(persisted.stores['superindo']!.pagesFound).toBe(superindo.pagesFound)
    expect(persisted.stores['superindo']!.itemsExtracted).toBe(superindo.itemsExtracted)
    expect(persisted.stores['astro']!.itemsExtracted).toBe(3)

    // The run report carries the SAME blocks and passes the strict ingest
    // schema (makeReportCapture already parses every capture with it).
    expect(capture.reported).toHaveLength(1)
    const report = capture.reported[0]!
    expect(report.exitCode).toBe(0)
    expect(report.timing).toEqual(status.timing)
    expect(report.perStore['superindo']!.timing).toEqual(superindo.timing)
    expect(report.perStore['astro']!.timing).toEqual(astro.timing)

    // Old scrapers' reports (fields absent) still validate — the additive
    // guarantee that lets the Worker deploy first.
    const legacy = {
      ...report,
      timing: undefined,
      perStore: Object.fromEntries(
        Object.entries(report.perStore).map(([slug, { timing: _timing, ...entry }]) => [
          slug,
          entry,
        ])
      ),
    }
    expect(safeParse(runReportSchema, legacy).success).toBe(true)
  })

  it('a failed store freezes its partial timing; the run report still validates', async () => {
    const stateDir = await tempStateDir('rumaq-timing')
    const jpeg = fakeJpegBytes()
    // Astro's category page 500s forever: the fetch ladder sleeps
    // 2000+4000+8000 = 14000ms before failing the store; the run continues.
    const fetchMock = await superindoAstroFetch({
      jpeg,
      astroCategory: new Response('nope', { status: 500 }),
    })
    const capture = makeReportCapture()

    const exit = await Effect.runPromiseExit(
      runPipeline(
        baseOptions(stateDir, {
          fetch: fetchMock,
          ocrClient: fakeChatClient(() => JSON.stringify(ocrItems)),
          publishFetch: capture.publishFetch,
        })
      )
    )
    const failure = exitError(exit)
    expect(failure).not.toBeNull() // the run failed after publish
    expect(String(failure)).toContain('astro')
    expect(capture.reported[0]!.exitCode).toBe(1)
    expect(capture.reported[0]!.status).toBe('failed')

    const report = capture.reported[0]!
    const astro = report.perStore['astro']!
    expect(astro.error).toBeDefined()
    expect(astro.timing).toBeDefined()
    expect(astro.timing!.sleepMs).toBe(14_000)
    expect(astro.timing!.fetchMs).toBe(14_000)
    expect(astro.timing!.totalMs).toBe(14_000)

    // The healthy store keeps its complete block; the run-level sums include
    // the failed store's partial work.
    const superindo = report.perStore['superindo']!
    expect(superindo.timing).toBeDefined()
    expect(superindo.timing!.totalMs).toBe(0)
    expect(report.timing!.fetchMs).toBe(superindo.timing!.fetchMs + astro.timing!.fetchMs)

    // status.json (written on the failure path too) freezes the same blocks,
    // and the run-level timing is finalized even though the run failed.
    const persisted = JSON.parse(await readFile(path.join(stateDir, 'status.json'), 'utf8'))
    // Issue #106: astro failed in its fetch leg, so the failing stage is
    // `scrape` even though match/publish ran for superindo (whose timing block
    // below is the record of that work).
    expect(persisted.stage).toBe('scrape')
    expect(persisted.stores['astro']!.timing).toEqual(astro.timing)
    expect(persisted.stores['astro']!.error).toBe(astro.error)
    expect(persisted.timing).toEqual(report.timing)
  })
})
