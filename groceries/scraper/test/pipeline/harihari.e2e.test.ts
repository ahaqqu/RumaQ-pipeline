// Hari-Hari's hybrid E2E stories (issue #375): the one-fetch-per-day gate
// (an attempt is a spend — the second same-day run never touches the
// network), the snowflake watermark + window-gap detector, the blocked-day
// skip (login wall = green run, watermark kept), and the two publish paths
// (text tweets → catalog flow, photo tweets → brochure OCR flow) landing in
// one payload.

import { readFileSync } from 'node:fs'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vite-plus/test'
import { Effect } from 'effect'

import { tempStateDir } from '../support/temp-dir.js'

import type { IngestPayloadV2 } from '@rumaq/contract'

import { runPipeline, type PipelineOptions } from '../../src/pipeline.js'
import { fakeChatClient } from '../helpers.js'
import { itemEvidenceFilename } from '../../src/publish/brochures.js'
import { parseStatusIds, PROFILE_URL } from '../../src/stores/harihari.js'
import type { BrowserLauncher, BrowserPage } from '../../src/fetch/browser.js'
import type { CardCapture } from '../../src/fetch/card-capture.js'
import {
  canonicalIndexFixture,
  emptyLotte,
  makeReportCapture,
  receiptForPayload,
  noSleep,
  serveIndomaret,
  silentIndomaretRender,
  stubEmbedClient,
  stubDecisionClient,
  stubResearchClient,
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
 * same-day skip can prove zero X traffic. `cardsFor` opts the page INTO the
 * card-capture capability (issue #29/#31); omitting it is a tier that cannot
 * screenshot.
 */
function hariHariBrowser(
  profileHtml: string,
  failEmbedId?: string,
  cardsFor?: (url: string) => CardCapture[]
) {
  const state = { pages: 0, closed: false, navigations: [] as string[] }
  const launcher: BrowserLauncher = {
    async launch() {
      return {
        async newPage(): Promise<BrowserPage> {
          state.pages++
          let url = ''
          const page: BrowserPage = {
            async goto(next: string) {
              url = next
              state.navigations.push(next)
              // Issue #133: the real tier returns what the navigation saw —
              // the blocked-day evidence block reads it. No redirects on the
              // fake; the wall test's assertions key on status + body.
              return { status: 200, contentType: 'text/html', redirects: null }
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
          if (cardsFor) {
            page.captureCards = async () => cardsFor(url).map((card) => ({ ...card }))
          }
          return page
        },
        async close() {
          state.closed = true
        },
      }
    },
  }
  return { state, launcher }
}

const ocrClient = fakeChatClient(() => JSON.stringify(ocrItems))

function baseOptions(
  stateDir: string,
  launcher: BrowserLauncher,
  overrides: Partial<PipelineOptions> = {}
): PipelineOptions {
  return {
    launcher,
    embedClient: stubEmbedClient,
    verifyClient: stubVerifyClient,
    decisionClient: stubDecisionClient,
    researchClient: stubResearchClient,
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
    const stateDir = await tempStateDir('rumaq-harihari')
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

  it("uploads each price tweet's card crop while the profile page is live (issue #29/#31)", async () => {
    // The hybrid wiring, end to end: the profile page's crops settle through
    // the same per-run uploader as the catalog flow, and each text item's
    // brochureUrl is its own object under the PROFILE page's capture key —
    // keyed by the tweet deep link, exactly as #29 hashed it.
    const stateDir = await tempStateDir('rumaq-harihari')
    const profile = loadFixture('profile.html')
    const ids = parseStatusIds(profile)
    expect(ids.length).toBeGreaterThan(0)
    const browser = hariHariBrowser(profile, undefined, (url) =>
      url === PROFILE_URL
        ? ids.map((id): CardCapture => ({
            key: `/hariharips/status/${id}`,
            bytes: new Uint8Array([0xff, 0xd8, 0xe0, Number(id.at(-1) ?? 0)]),
            contentType: 'image/jpeg',
          }))
        : []
    )
    const putFiles: string[] = []
    const posted: IngestPayloadV2[] = []
    const defaultFetch = baseOptions(stateDir, browser.launcher).publishFetch!
    const status = await Effect.runPromise(
      runPipeline(
        baseOptions(stateDir, browser.launcher, {
          dryRun: false,
          publishFetch: async (url: string, init?: RequestInit) => {
            if (url.includes('/api/internal/brochures/')) {
              putFiles.push(decodeURIComponent(url.split('/').at(-1)!))
            }
            // A live publish POSTs the payload instead of writing the
            // dry-run file, so capture it here.
            if (url.endsWith('/api/internal/ingest/prices')) {
              posted.push(JSON.parse(init!.body as string) as IngestPayloadV2)
            }
            return defaultFetch(url, init)
          },
        })
      )
    )
    const entry = status.stores['hari-hari']!
    expect(entry.error).toBeUndefined()

    const items = posted[0]!.items.filter((item) => item.storeSlug === 'hari-hari')
    // The three text-price tweets carry item crops; the two catalog tweets
    // ride the OCR page-image path (their page images are not `item-` files).
    const textItems = items.filter((item) => item.brochureUrl?.includes('/item-'))
    expect(textItems).toHaveLength(3)
    expect(textItems.map((item) => item.rawName).sort()).toEqual([
      'Ayam Broiler Utuh',
      'Kentang Granola',
      'Tomat Bandung',
    ])
    for (const item of textItems) {
      const id = /\/status\/(\d+)/.exec(item.sourceUrl!)![1]!
      // The key input is the ITEM's own page URL (the tweet deep link) and
      // the card's status-id capture key — #29's exact filename.
      const file = itemEvidenceFilename(item.sourceUrl!, `/hariharips/status/${id}`)
      expect(item.brochureUrl).toBe(`/api/brochures/hari-hari/20261101/${file}`)
      expect(item.sourceUrl).toBe(`https://x.com/hariharips/status/${id}`)
    }
    // One PUT per text item — the crop is uploaded once, while the profile
    // page's material is resident, and entry.brochuresUploaded counts them.
    expect(putFiles.filter((file) => file.startsWith('item-')).sort()).toEqual(
      textItems.map((item) => item.brochureUrl!.split('/').at(-1)!).sort()
    )
    expect(entry.brochuresUploaded).toBeGreaterThanOrEqual(3)
  })

  it('spends the day on the first run — the same-day rerun never touches the network', async () => {
    const stateDir = await tempStateDir('rumaq-harihari')
    const first = hariHariBrowser(loadFixture('profile.html'))
    await Effect.runPromise(runPipeline(baseOptions(stateDir, first.launcher)))
    const navigationsAfterFirst = first.state.navigations.length

    // The capture's own publishFetch drives the run: it answers the
    // canonical-index/brochure/ingest routes AND parses the runs POST with
    // the strict runReportSchema — so a report field that drifts from the
    // contract fails here instead of silently 400ing in production.
    const { reported, publishFetch } = makeReportCapture()
    const second = hariHariBrowser(loadFixture('profile.html'))
    const status = await Effect.runPromise(
      runPipeline(
        baseOptions(stateDir, second.launcher, {
          // A same-day rerun is a manual Scrape Now — a live run whose report
          // the capture below pins.
          dryRun: false,
          publishFetch,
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
    // B1 (thermos review on QA-08): `blockedDay` is status.json-ONLY — the
    // strict report store schema has no field for it, and reportRun strips
    // it. Effect.ignore swallows the capture's ParseError, so REMOVING the
    // strip line would pass CI silently unless this pins it: one report,
    // POSTed and schema-valid, and the reported store carries no blockedDay.
    expect(reported).toHaveLength(1)
    const reportedEntry = reported[0]!.perStore['hari-hari']!
    expect(reportedEntry).toBeDefined()
    expect('blockedDay' in reportedEntry).toBe(false)
    // The blocked-day CLASSIFICATION still lives where it belongs: the
    // monitoring block (status.json), not the report.
    expect(status.monitoring?.stores['hari-hari']?.runState).toBe('blocked_day')
  })

  it('raises the window-gap warning when the window cannot reach the watermark', async () => {
    const stateDir = await tempStateDir('rumaq-harihari')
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
    const stateDir = await tempStateDir('rumaq-harihari')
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
    // The proxy flag's label is asserted below, so pin the env: unset for
    // the run, restored after — the fake launcher makes the value otherwise
    // moot. Issue #130: the Apify key is the label's first candidate, so it
    // is pinned unset alongside the legacy var.
    const proxyBackup = process.env.HARIHARI_PROXY_URL
    const apifyBackup = process.env.HARIHARI_APIFY_KEY
    delete process.env.HARIHARI_PROXY_URL
    delete process.env.HARIHARI_APIFY_KEY
    try {
      const status = await Effect.runPromise(runPipeline(baseOptions(stateDir, browser.launcher)))
      const entry = status.stores['hari-hari']!
      expect(entry.error).toBeUndefined() // green
      expect(entry.itemsExtracted).toBe(0)
      expect(entry.warnings![0]).toContain('blocked day')
      // Issue #133: the warning now carries the wall's evidence — status,
      // body markers, branch, and the unset-proxy flag (labelled by env-var
      // name, never a URL).
      expect(entry.warnings![0]).toContain('status=200')
      expect(entry.warnings![0]).toContain('branch=login-wall')
      expect(entry.warnings![0]).toContain(
        'proxy=none (HARIHARI_APIFY_KEY or HARIHARI_PROXY_URL unset)'
      )
      expect(entry.warnings![0]).toContain('body="Log in Sign in to X')
      // QA-08: the silent skip carries the blocked-day marker, so the
      // monitoring block classifies the run as `blocked_day` — the 403/login
      // wall is no longer indistinguishable from a quiet day.
      expect(entry.blockedDay).toBe(true)
      expect(status.monitoring?.stores['hari-hari']?.runState).toBe('blocked_day')
      // The day is spent and the watermark untouched.
      const xState = await readXState(stateDir)
      expect(xState.lastFetchDate).toBe('2026-11-02')
      expect(xState.watermark).toBe('2116681631390208100')
      // Only the profile navigation happened; no embeds on a blocked day.
      expect(browser.state.navigations).toHaveLength(1)
    } finally {
      if (proxyBackup === undefined) delete process.env.HARIHARI_PROXY_URL
      else process.env.HARIHARI_PROXY_URL = proxyBackup
      if (apifyBackup === undefined) delete process.env.HARIHARI_APIFY_KEY
      else process.env.HARIHARI_APIFY_KEY = apifyBackup
    }
    void emptyLotte
  })

  it('warns when an embed failure leaves the window unprocessed (review A1)', async () => {
    const stateDir = await tempStateDir('rumaq-harihari')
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

  // Issue #130 evidence gap (2026-11-19 night): last night's status.json line
  // — `X source fetch failed — blocked day skipped (next run retries):
  // FetchTransport: Navigation failed for https://x.com/hariharips:
  // TimeoutError…` — carried NO proxy attribution, so the artifact could not
  // answer whether the new Apify egress was actually engaged. The
  // transport-failure blocked day now rides the SAME env-name-only label the
  // rendered-page evidence block carries.
  it('carries the egress label on the transport-failure blocked day (issue #130)', async () => {
    // The real tier wraps a navigation timeout exactly like this
    // (browser.ts): `Navigation failed for ${url}: ${String(cause)}` where
    // the Playwright cause stringifies with its `TimeoutError` name — the
    // 2026-11-19 night's shape, verbatim-ish.
    class TimeoutNavigationError extends Error {
      get name(): string {
        return 'TimeoutError'
      }
    }
    const stateDir = await tempStateDir('rumaq-harihari-timeout')
    const launcher: BrowserLauncher = {
      async launch() {
        return {
          async newPage(): Promise<BrowserPage> {
            return {
              async goto() {
                throw new TimeoutNavigationError('Navigation timed out after 30000 ms')
              },
              async waitFor() {},
              async content() {
                throw new Error('unreachable: the navigation already failed')
              },
              async close() {},
            }
          },
          async close() {},
        }
      },
    }
    // The Apify key is the egress in effect — pinned to a fake whose value
    // (and the composed proxy URL built from it) must never reach a line.
    const apifyBackup = process.env.HARIHARI_APIFY_KEY
    const proxyBackup = process.env.HARIHARI_PROXY_URL
    process.env.HARIHARI_APIFY_KEY = 'fake-apify-key-harihari'
    delete process.env.HARIHARI_PROXY_URL
    try {
      const status = await Effect.runPromise(runPipeline(baseOptions(stateDir, launcher)))
      const entry = status.stores['hari-hari']!
      const warning = entry.warnings![0]!
      // Last night's line, verbatim-ish, now WITH the label appended.
      expect(
        warning.startsWith('X source fetch failed — blocked day skipped (next run retries): ')
      ).toBe(true)
      expect(
        warning.startsWith(
          'X source fetch failed — blocked day skipped (next run retries): ' +
            'FetchTransport: Navigation failed for https://x.com/hariharips: ' +
            'TimeoutError: Navigation timed out after 30000 ms'
        )
      ).toBe(true)
      expect(warning.endsWith(' [proxy=per-store (HARIHARI_APIFY_KEY)]')).toBe(true)
      expect(warning.length).toBeLessThanOrEqual(500)
      // Thermos C1 on #202: the escalated failure carries its OWN fragment —
      // the warning strips it and appends the canonical label once.
      expect((warning.match(/\[proxy=/g) ?? []).length).toBe(1)
      // Env-name-only discipline: neither the key value nor any composed
      // proxy URL material reaches a warning.
      const logged = entry.warnings!.join('\n')
      expect(logged).not.toContain('fake-apify-key-harihari')
      expect(logged).not.toContain('proxy.apify.com')
      expect(logged).not.toContain('groups-RESIDENTIAL')
      // Blocked-day semantics unchanged (issue #375): green run, day spent,
      // the QA-08 marker still classifies it.
      expect(entry.error).toBeUndefined()
      expect(entry.blockedDay).toBe(true)
      expect(status.monitoring?.stores['hari-hari']?.runState).toBe('blocked_day')
      const xState = await readXState(stateDir)
      expect(xState.lastFetchDate).toBe('2026-11-02')
    } finally {
      if (apifyBackup === undefined) delete process.env.HARIHARI_APIFY_KEY
      else process.env.HARIHARI_APIFY_KEY = apifyBackup
      if (proxyBackup === undefined) delete process.env.HARIHARI_PROXY_URL
      else process.env.HARIHARI_PROXY_URL = proxyBackup
    }
  })

  it('keeps the egress label intact when the transport error is pathologically long', async () => {
    class HugeTimeoutError extends Error {
      get name(): string {
        return 'TimeoutError'
      }
      constructor() {
        super(`Navigation timed out after 30000 ms ${'x'.repeat(2000)}`)
      }
    }
    const stateDir = await tempStateDir('rumaq-harihari-huge-timeout')
    const launcher: BrowserLauncher = {
      async launch() {
        return {
          async newPage(): Promise<BrowserPage> {
            return {
              async goto() {
                throw new HugeTimeoutError()
              },
              async waitFor() {},
              async content() {
                throw new Error('unreachable: the navigation already failed')
              },
              async close() {},
            }
          },
          async close() {},
        }
      },
    }
    const apifyBackup = process.env.HARIHARI_APIFY_KEY
    const proxyBackup = process.env.HARIHARI_PROXY_URL
    process.env.HARIHARI_APIFY_KEY = 'fake-apify-key-harihari'
    delete process.env.HARIHARI_PROXY_URL
    try {
      const status = await Effect.runPromise(runPipeline(baseOptions(stateDir, launcher)))
      const warning = status.stores['hari-hari']!.warnings![0]!
      // The #192 clamp pattern (boundedWarningLine): the unbounded error
      // absorbs the budget — the head stays readable and the attribution
      // tail SURVIVES (a whole-line clamp would cut the label off exactly on
      // the nights it matters).
      expect(warning.length).toBeLessThanOrEqual(500)
      expect(
        warning.startsWith('X source fetch failed — blocked day skipped (next run retries): ')
      ).toBe(true)
      expect(warning.endsWith(' [proxy=per-store (HARIHARI_APIFY_KEY)]')).toBe(true)
      // Thermos C1 on #202: single attribution even on the pathological night.
      expect((warning.match(/\[proxy=/g) ?? []).length).toBe(1)
    } finally {
      if (apifyBackup === undefined) delete process.env.HARIHARI_APIFY_KEY
      else process.env.HARIHARI_APIFY_KEY = apifyBackup
      if (proxyBackup === undefined) delete process.env.HARIHARI_PROXY_URL
      else process.env.HARIHARI_PROXY_URL = proxyBackup
    }
  })
})
