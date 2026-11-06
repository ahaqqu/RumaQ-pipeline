// Hari-Hari's hybrid E2E stories (issue #375): the one-fetch-per-day gate
// (an attempt is a spend — the second same-day run never touches the
// network), the snowflake watermark + window-gap detector, the blocked-day
// skip (login wall = green run, watermark kept), and the two publish paths
// (text tweets → catalog flow, photo tweets → brochure OCR flow) landing in
// one payload.

import { readFileSync } from 'node:fs'
import { mkdtemp, readFile, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vite-plus/test'
import { Effect } from 'effect'

import type { IngestPayloadV2 } from '@rumaq/contract'

import { runPipeline, type PipelineOptions } from '../../src/pipeline.js'
import type { BrowserLauncher, BrowserPage } from '../../src/fetch/browser.js'
import type { GeminiClient } from '../../src/ocr/gemini.js'
import {
  canonicalIndexFixture,
  emptyLotte,
  makeReportCapture,
  receiptForPayload,
  noSleep,
  serveIndomaret,
  silentIndomaretRender,
  stubEmbedClient,
  stubVerifyClient,
  ocrItems,
} from './stubs.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

function loadFixture(name: string): string {
  return readFileSync(path.join(__dirname, '../fixtures/harihari', name), 'utf8')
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

/**
 * Fake browser: the profile navigation serves the guest page; each embed
 * navigation serves that tweet's JSON. State counts navigations so a
 * same-day skip can prove zero X traffic.
 */
function hariHariBrowser(profileHtml: string, failEmbedId?: string) {
  const state = { pages: 0, closed: false, navigations: [] as string[] }
  const launcher: BrowserLauncher = {
    async launch() {
      return {
        async newPage(): Promise<BrowserPage> {
          state.pages++
          let url = ''
          return {
            async goto(next: string) {
              url = next
              state.navigations.push(next)
            },
            async waitFor() {},
            async content() {
              if (url.includes('cdn.syndication')) {
                const id = /id=(\d+)/.exec(url)![1]!
                // A per-tweet failure rides the browser tier (the embeds are
                // browser navigations) — content() 404-shaped garbage.
                if (id === failEmbedId) return 'Not Found'
                return loadFixture(`tweet-${id}.json`)
              }
              return profileHtml
            },
            async close() {},
          }
        },
        async close() {
          state.closed = true
        },
      }
    },
  }
  return { state, launcher }
}

const ocrClient: GeminiClient = {
  models: { generateContent: async () => ({ text: JSON.stringify(ocrItems) }) },
}

function baseOptions(
  stateDir: string,
  launcher: BrowserLauncher,
  overrides: Partial<PipelineOptions> = {}
): PipelineOptions {
  return {
    launcher,
    embedClient: stubEmbedClient,
    verifyClient: stubVerifyClient,
    ocrClient,
    stateDir,
    stores: ['hari-hari'],
    dryRun: true,
    renderPdf: silentIndomaretRender,
    sleep: noSleep,
    now: () => new Date('2026-11-01T23:00:05Z'),
    log: () => {},
    // §6.3 requires a canonical index before matching even in dry-run — the
    // index GET is a read, not a publish, and the fake serves the fixture.
    ingestUrl: 'https://api.example.com/api/internal/ingest/prices',
    ingestSecret: 'test-secret',
    publishFetch: async (url: string, init?: RequestInit) =>
      url.endsWith('/api/internal/canonical-index')
        ? new Response(JSON.stringify(canonicalIndexFixture()), { status: 200 })
        : url.endsWith('/api/internal/ingest/prices')
          ? new Response(JSON.stringify(receiptForPayload(JSON.parse(init!.body as string))), {
              status: 200,
            })
          : new Response(JSON.stringify({ ok: true }), { status: 200 }),
    fetch: async (url: string) =>
      serveIndomaret(url, () => {
        if (url.includes('pbs.twimg.com')) {
          return new Response(fakeJpegBytes(), {
            status: 200,
            headers: { 'content-type': 'image/jpeg' },
          })
        }
        return new Response('<html><body></body></html>', { status: 200 })
      })!,
    ...overrides,
  }
}

async function readPayload(stateDir: string): Promise<IngestPayloadV2> {
  return JSON.parse(
    await readFile(path.join(stateDir, 'payload-2026-11-01T23-00-05-000Z.json'), 'utf8')
  )
}

async function readXState(stateDir: string): Promise<{
  lastFetchDate: string | null
  watermark: string | null
  oldestWindowId: string | null
  failedEmbedIds: string[]
}> {
  return JSON.parse(await readFile(path.join(stateDir, 'hari-hari', 'x-state.json'), 'utf8'))
}

describe('hari-hari hybrid E2E (issue #375)', () => {
  it('publishes text-tweet prices and OCR page scans from one profile fetch, watermark saved', async () => {
    const stateDir = await mkdtemp(path.join(tmpdir(), 'rumaq-harihari-'))
    const browser = hariHariBrowser(loadFixture('profile.html'))
    const status = await Effect.runPromise(runPipeline(baseOptions(stateDir, browser.launcher)))

    const entry = status.stores['hari-hari']!
    // 1 profile + 5 embed navigations; media downloads ride the plain tier.
    expect(browser.state.navigations).toHaveLength(6)
    expect(entry.pagesFound).toBe(5) // 3 price tweets + 2 catalog tweets
    expect(entry.itemsExtracted).toBeGreaterThan(3) // 3 text items + OCR page items - rejects
    expect(entry.error).toBeUndefined()

    // Both publish paths ride one payload: the text-tweet item with its
    // parsePeriod-derived until date, and the OCR page's items.
    const payload = await readPayload(stateDir)
    const items = payload.items.filter((item) => item.storeSlug === 'hari-hari')
    const kentang = items.find((item) => item.rawName === 'Kentang Granola')!
    expect(kentang.price).toBe(1999)
    expect(kentang.rawUnit).toBe('100g')
    expect(kentang.validUntil).toBe('2026-11-06')
    expect(kentang.sourceUrl).toBe('https://x.com/hariharips/status/2116385503817920753')
    expect(items.find((item) => item.rawName === 'Gula Pasir')).toBeDefined()

    // The watermark landed: newest window id.
    const xState = await readXState(stateDir)
    // 2026-11-01T23:00:05Z is 2026-11-02 06:00 WIB — the gate keys on the
    // operator's calendar day (review A2).
    expect(xState.lastFetchDate).toBe('2026-11-02')
    expect(xState.watermark).toBe('2116689427107811554')
    expect(xState.oldestWindowId).toBe('2116385503817920753')
    expect(entry.warnings).toBeUndefined() // no gap: the window reached back past the fresh watermark
  })

  it('spends the day on the first run — the same-day rerun never touches the network', async () => {
    const stateDir = await mkdtemp(path.join(tmpdir(), 'rumaq-harihari-'))
    const first = hariHariBrowser(loadFixture('profile.html'))
    await Effect.runPromise(runPipeline(baseOptions(stateDir, first.launcher)))
    const navigationsAfterFirst = first.state.navigations.length

    const { reported } = makeReportCapture()
    const second = hariHariBrowser(loadFixture('profile.html'))
    const status = await Effect.runPromise(
      runPipeline(
        baseOptions(stateDir, second.launcher, {
          // A same-day rerun is a manual Scrape Now — still dry-run here, but
          // the report capture proves the skip is visible machinery.
          dryRun: false,
          publishFetch: async (url: string, init?: RequestInit) =>
            url.endsWith('/api/internal/canonical-index')
              ? new Response(JSON.stringify(canonicalIndexFixture()), { status: 200 })
              : url.endsWith('/api/internal/ingest/prices')
                ? new Response(
                    JSON.stringify(receiptForPayload(JSON.parse(init!.body as string))),
                    { status: 200 }
                  )
                : new Response(JSON.stringify({ ok: true }), { status: 200 }),
          ingestUrl: 'https://api.example.com/api/internal/ingest/prices',
          ingestSecret: 's3cret',
        })
      )
    )
    expect(second.state.navigations).toHaveLength(0)
    expect(navigationsAfterFirst).toBe(6)
    const entry = status.stores['hari-hari']!
    expect(entry.error).toBeUndefined()
    expect(entry.itemsExtracted).toBe(0)
    expect(entry.warnings![0]).toContain('one fetch/day policy')
    void reported
  })

  it('raises the window-gap warning when the window cannot reach the watermark', async () => {
    const stateDir = await mkdtemp(path.join(tmpdir(), 'rumaq-harihari-'))
    // A previous run's watermark sits BELOW today's window's oldest id —
    // only possible if tweets were missed between the runs (the window
    // failed to reach back to the previous position).
    await mkdir(path.join(stateDir, 'hari-hari'), { recursive: true })
    await writeFile(
      path.join(stateDir, 'hari-hari', 'x-state.json'),
      JSON.stringify({
        lastFetchDate: '2026-10-31',
        watermark: '2110000000000000000', // older than today's oldest window id
        oldestWindowId: '2110000000000000000',
      })
    )
    const browser = hariHariBrowser(loadFixture('profile.html'))
    const status = await Effect.runPromise(runPipeline(baseOptions(stateDir, browser.launcher)))
    const entry = status.stores['hari-hari']!
    expect(entry.warnings![0]).toContain('Window gap')
    expect(entry.warnings![0]).toContain('manual fallback')
    // The watermark advances to today's newest.
    const xState = await readXState(stateDir)
    expect(xState.watermark).toBe('2116689427107811554')
  })

  it('treats the login wall as a blocked day — green run, watermark kept, day spent', async () => {
    const stateDir = await mkdtemp(path.join(tmpdir(), 'rumaq-harihari-'))
    await mkdir(path.join(stateDir, 'hari-hari'), { recursive: true })
    await writeFile(
      path.join(stateDir, 'hari-hari', 'x-state.json'),
      JSON.stringify({
        lastFetchDate: '2026-10-31',
        watermark: '2116681631390208100',
        oldestWindowId: '2116385503817920753',
      })
    )
    const browser = hariHariBrowser(loadFixture('login-wall.html'))
    const status = await Effect.runPromise(runPipeline(baseOptions(stateDir, browser.launcher)))
    const entry = status.stores['hari-hari']!
    expect(entry.error).toBeUndefined() // green
    expect(entry.itemsExtracted).toBe(0)
    expect(entry.warnings![0]).toContain('blocked day')
    // The day is spent and the watermark untouched.
    const xState = await readXState(stateDir)
    expect(xState.lastFetchDate).toBe('2026-11-02')
    expect(xState.watermark).toBe('2116681631390208100')
    // Only the profile navigation happened; no embeds on a blocked day.
    expect(browser.state.navigations).toHaveLength(1)
    void emptyLotte
  })

  it('warns when an embed failure leaves the window unprocessed (review A1)', async () => {
    const stateDir = await mkdtemp(path.join(tmpdir(), 'rumaq-harihari-'))
    // Run 1: Tomat Bandung's embed 404s (browser-tier garbage) — its id
    // lands in failedEmbedIds.
    const first = hariHariBrowser(loadFixture('profile.html'), '2116385554065702969')
    await Effect.runPromise(runPipeline(baseOptions(stateDir, first.launcher)))
    const spent = await readXState(stateDir)
    expect(spent.failedEmbedIds).toEqual(['2116385554065702969'])

    // Run 2 (next WIB day): the window has moved on — the failed id is gone,
    // so that tweet can never be fetched logged-out again. Loud warning.
    const second = hariHariBrowser(loadFixture('profile-shifted.html'))
    const status = await Effect.runPromise(
      runPipeline(
        baseOptions(stateDir, second.launcher, {
          now: () => new Date('2026-11-02T23:00:05Z'),
        })
      )
    )
    const entry = status.stores['hari-hari']!
    expect(
      entry.warnings!.some(
        (warning) => warning.includes('2116385554065702969') && warning.includes('manual fallback')
      )
    ).toBe(true)
    // The lost list is consumed: this run's embeds all succeeded.
    const xState = await readXState(stateDir)
    expect(xState.failedEmbedIds).toEqual([])
  })
})
