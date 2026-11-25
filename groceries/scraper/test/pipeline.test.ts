// Pipeline orchestration test — full scrape → novelty → OCR → publish flow
// with every IO boundary injected (fixture HTML, fake JPEG bytes, stub
// Gemini client, mocked publish). runPipeline is an Effect. The per-store
// E2E stories (indomaret, alfamart) live in test/pipeline/*.e2e.test.ts
// (review B1); the stubs they share with this file live in
// test/pipeline/stubs.ts.

import { existsSync } from 'node:fs'
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vite-plus/test'
import { Effect } from 'effect'

import { tempStateDir } from './support/temp-dir.js'
import type { DecisionClient } from '../src/categorize/decision.js'
import {
  perceptualSkipWarning,
  runPipeline,
  type PipelineOptions,
  type PipelineStatus,
} from '../src/pipeline.js'
import {
  challengeHtml,
  exitError,
  f5BlockHtml,
  fakeBrowserLauncher,
  fakeChatClient,
  fakeEmbeddingClient,
} from './helpers.js'
import { FETCH_NEAR_BUDGET_RATIO, POST_DEADLINE_HEADROOM_MS } from '../src/deadlines.js'
import { readRunLockMetadata, writeRunLockMetadata } from '../src/run-lock.js'
import { OCR_PROMPT_HASH, OCR_PROMPT_ID } from '../src/ocr/vision.js'
import {
  VERIFIER_PROMPT_HASH,
  VERIFIER_PROMPT_ID,
  VERIFIER_PROMPT_VERSION,
} from '../src/ocr/verify.js'
import { md5Hash } from '../src/fetch/state.js'
import { RUN_FILE_RE } from '../src/publish/outbox.js'
import { PINNED_AES_KEY, PROMO_URL } from '../src/stores/lotte-grosir.js'
import { encryptCryptoJsAes } from '../src/util/cryptojs-aes.js'
import { BROCHURE_UPLOAD_MAX_BYTES } from '../src/util/pdf.js'
import { runReportSchema, type IngestPayloadV2, type RunReport } from '@rumaq/contract'
import { parse } from 'valibot'
import {
  canonicalIndexFixture,
  emptyLotte,
  makeReportCapture,
  receiptForPayload,
  noSleep,
  ocrItems,
  serveCanonicalIndex,
  serveIndomaret,
  silentIndomaretRender,
  stubEmbedClient,
  stubDecisionClient,
  stubResearchClient,
  stubVerifyClient,
  TEST_OPENROUTER_KEY,
} from './pipeline/stubs.js'
import { leafletJpeg } from './support/phash-images.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

// Issue #25: this file pins the pre-#25 mart browser flow, which now runs
// under LOTTE_SOURCE=site (the revert lever — the mart entry verbatim). The
// default order mode (grosir in, mart dormant) has its own tests below and
// in config.test.ts. Per-worker env: vitest isolates per file, so this
// cannot leak into other suites.
process.env.LOTTE_SOURCE = 'site'

/** Same fake JPEG shape as test/fetch/state.test.ts, padded past the size gate. */
function fakeJpegBytes(size = 64 + 60 * 1024): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(size)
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

function makeFetchMock(katalogHtml: string, koranHtml: string, jpeg: Uint8Array<ArrayBuffer>) {
  return async (url: string, init?: RequestInit & { proxy?: string }): Promise<Response> => {
    expect(init?.headers).toBeDefined()
    if (url.includes('katalog-super-hemat')) return new Response(katalogHtml, { status: 200 })
    if (url.includes('promo-koran')) return new Response(koranHtml, { status: 200 })
    // Astro category pages: empty page → the catalog store contributes no
    // items unless a scenario serves the astro fixture explicitly.
    if (url.includes('astronauts.id')) {
      return new Response('<html><body></body></html>', { status: 200 })
    }
    return serveIndomaret(
      url,
      () => new Response(jpeg, { status: 200, headers: { 'content-type': 'image/jpeg' } })
    )!
  }
}

/**
 * Base options for the scoped scenarios (review B2): one factory owning the
 * boilerplate the runPipeline call sites used to copy — the alfamart
 * sentinel makes an empty listing red, so every non-alfamart scenario
 * scopes `stores` and rides the silent indomaret chain through its fetch
 * mock. The scope stays an explicit argument (it is the scenario's own
 * semantic); everything else defaults here and is overridable via
 * `overrides`. Whichever fetch wins (the empty-page default or an override)
 * is wrapped with the serveIndomaret branches, so a scenario can no longer
 * forget the chain — wrapping an already-wrapped mock is harmless.
 */
function scopedOptions(
  stateDir: string,
  stores: string[],
  overrides: Partial<PipelineOptions> = {}
): PipelineOptions {
  const base: PipelineOptions = {
    launcher: emptyLotte.launcher,
    embedClient: stubEmbedClient,
    verifyClient: stubVerifyClient,
    decisionClient: stubDecisionClient,
    researchClient: stubResearchClient,
    stateDir,
    stores,
    dryRun: true,
    renderPdf: silentIndomaretRender,
    sleep: noSleep,
    now: () => new Date('2026-10-24T23:00:05Z'),
    log: () => {},
    // The canonical index is required before matching (§6.3), so every
    // scenario gets a valid index + ingest config by default; a scenario
    // that wants the fetch path can still override publishFetch.
    ingestUrl: 'https://api.example.com/api/internal/ingest/prices',
    ingestSecret: 'test-secret',
    ...overrides,
  }
  // Whichever fetch wins (the empty-page default or an override) is wrapped
  // with the serveIndomaret branches, so a scenario can no longer forget
  // the chain — wrapping an already-wrapped mock is harmless.
  const inner =
    base.fetch ?? (async () => new Response('<html><body></body></html>', { status: 200 }))
  base.fetch = (url, init) => Promise.resolve(serveIndomaret(url, () => inner(url, init)))
  // A prices POST is answered with a receipt echoing the payload's keys (§5,
  // thermos A4); the runs POST and brochure PUTs get a plain ok.
  const innerPublish =
    base.publishFetch ??
    (async (url: string, init?: RequestInit) => {
      if (!url.endsWith('/api/internal/ingest/prices')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      const payload = JSON.parse(init!.body as string) as IngestPayloadV2
      return new Response(JSON.stringify(receiptForPayload(payload)), { status: 200 })
    })
  base.publishFetch = (url, init) =>
    Promise.resolve(serveCanonicalIndex(url, () => innerPublish(url, init)))
  return base
}

/**
 * Scrub the vision-model env vars so a scenario always rides the shipped
 * single id regardless of the ambient shell (the config is read per
 * runPipeline call). Returns the restore function — call it in `finally`.
 */
function scrubModelEnv(): () => void {
  const names = ['OCR_MODEL', 'OCR_MODEL_CHAIN', 'OCR_VERIFIER_MODEL', 'OCR_VERIFIER_MODEL_CHAIN']
  const previous = names.map((name) => process.env[name])
  for (const name of names) delete process.env[name]
  return () => {
    names.forEach((name, i) => {
      if (previous[i] !== undefined) process.env[name] = previous[i]!
      else delete process.env[name]
    })
  }
}

// Shared arrange for the by-design needs-proxy scenarios: Lotte's browser
// tier is served a persistent Incapsula challenge, and LOTTE_PROXY_URL is
// guarded so every scenario restores the environment it started with.
async function setupChallengedLotte() {
  const katalogHtml = await readFile(
    path.join(__dirname, 'fixtures/superindo/katalog-super-hemat.html'),
    'utf8'
  )
  const koranHtml = await readFile(
    path.join(__dirname, 'fixtures/superindo/promo-koran.html'),
    'utf8'
  )
  const challengedLotte = fakeBrowserLauncher(
    '<html><script src="/_Incapsula_Resource?SWHDLEDF"></script></html>'
  )
  const ocrClient = fakeChatClient(() => JSON.stringify(ocrItems))
  const previousProxy = process.env.LOTTE_PROXY_URL
  return {
    setProxy(value: string | undefined) {
      if (value === undefined) delete process.env.LOTTE_PROXY_URL
      else process.env.LOTTE_PROXY_URL = value
    },
    restoreProxy() {
      if (previousProxy !== undefined) process.env.LOTTE_PROXY_URL = previousProxy
      else delete process.env.LOTTE_PROXY_URL
    },
    options(
      stateDir: string,
      overrides: Partial<PipelineOptions> & Pick<PipelineOptions, 'dryRun'>
    ): PipelineOptions {
      return scopedOptions(stateDir, ['lotte-mart', 'superindo'], {
        launcher: challengedLotte.launcher,
        fetch: makeFetchMock(katalogHtml, koranHtml, fakeJpegBytes()),
        ocrClient,
        ...overrides,
      })
    },
    browserClosed: () => challengedLotte.state.closed,
  }
}

describe('runPipeline', () => {
  it('runs the superindo flow end to end in dry-run mode', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const katalogHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/katalog-super-hemat.html'),
      'utf8'
    )
    const koranHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/promo-koran.html'),
      'utf8'
    )
    const jpeg = fakeJpegBytes()
    const fetchMock = makeFetchMock(katalogHtml, koranHtml, jpeg)

    const inlineMimes: string[] = []
    const ocrClient = fakeChatClient((request) => {
      if (request.image) inlineMimes.push(request.image.mimeType)
      return JSON.stringify(ocrItems)
    })

    const status = await Effect.runPromise(
      runPipeline(
        scopedOptions(stateDir, ['superindo'], {
          dryRun: true,
          fetch: fetchMock,
          ocrClient,
        })
      )
    )

    expect(status.stage).toBe('done')
    // Issue #58: every status records the run-start credential preflight so
    // the freshness gate can tell a credential outage from a model outage.
    expect(status.ai.credentials).toEqual({
      ok: true,
      checkedAt: '2026-10-24T23:00:05.000Z',
    })
    const entry = status.stores['superindo']!
    expect(entry.pagesFound).toBeGreaterThanOrEqual(1)
    expect(entry.newImages).toBeGreaterThanOrEqual(1)
    expect(entry.itemsExtracted).toBeGreaterThanOrEqual(1)
    expect(entry.itemsRejected).toBeGreaterThanOrEqual(1)

    // Dry-run payload written, valid, and dated by scrapedAt.
    const payloadFile = path.join(stateDir, 'payload-2026-10-24T23-00-05-000Z.json')
    const payload = JSON.parse(await readFile(payloadFile, 'utf8'))
    expect(payload.schemaVersion).toBe(2)
    expect(payload.items.length).toBe(entry.itemsExtracted)
    expect(payload.items[0]!.productKey).toBe('gula-pasir----1-kg')
    // v2 raw fields + provenance (contract §4.2): source strings, page
    // position, and the OCR model that actually read the page.
    expect(payload.items[0]!.rawName).toBe('Gula Pasir')
    expect(payload.items[0]!.rawUnit).toBe('1 kg')
    expect(payload.items[0]!.page).toBe(1)
    expect(payload.items[0]!.ocrModel).toBe('google/gemini-3.8-flash')
    expect(payload.items[0]!.validFrom).toBe('2026-10-22')
    // Issue #380: items carry the retailer campaign page alongside the R2
    // object URL in brochureUrl. Issue #32: this run was a DRY run, so it
    // uploaded no page image — brochureUrl is the campaign page too, never
    // an object URL for an object that does not exist.
    expect(payload.items[0]!.brochureUrl).toMatch(
      /^https:\/\/www\.superindo\.co\.id\/promosi\/(katalog-super-hemat|promo-koran)\/$/
    )
    expect(payload.items[0]!.sourceUrl).toMatch(
      /^https:\/\/www\.superindo\.co\.id\/promosi\/(katalog-super-hemat|promo-koran)\/$/
    )

    // Rejected item logged for VPS inspection.
    const rejected = await readFile(path.join(stateDir, 'rejected-items.log'), 'utf8')
    expect(rejected).toContain('name_too_short')

    // Status file reflects the run.
    const statusFile = JSON.parse(await readFile(path.join(stateDir, 'status.json'), 'utf8'))
    expect(statusFile.stage).toBe('done')

    // Second run: novelty state marks the same bytes as existing → no new OCR…
    const status2 = await Effect.runPromise(
      runPipeline(
        scopedOptions(stateDir, ['superindo'], {
          dryRun: true,
          fetch: fetchMock,
          ocrClient,
          now: () => new Date('2026-11-05T23:00:05Z'),
        })
      )
    )
    const entry2 = status2.stores['superindo']!
    expect(entry2.newImages).toBe(0)
    expect(entry2.existingImages).toBeGreaterThanOrEqual(1)
    expect(entry2.itemsExtracted).toBe(0)

    // …but the dry-run never consumed the outbox, so run 2's payload still
    // replays run 1's extracted items (nothing stranded, nothing re-OCR'd).
    const payload2: IngestPayloadV2 = JSON.parse(
      await readFile(path.join(stateDir, 'payload-2026-11-05T23-00-05-000Z.json'), 'utf8')
    )
    expect(payload2.items.map((item) => item.productKey)).toContain('gula-pasir----1-kg')
    // The replayed item keeps the retailer page its outbox line carried.
    const replayed = payload2.items.find((item) => item.productKey === 'gula-pasir----1-kg')!
    expect(replayed.sourceUrl).toMatch(
      /^https:\/\/www\.superindo\.co\.id\/promosi\/(katalog-super-hemat|promo-koran)\/$/
    )

    // Post-publish prune: the first run's image dir is 12 days old → removed
    // (plan §6 keeps images 7 days after the run that published them).
    expect(existsSync(path.join(stateDir, 'superindo', 'images', '20261024'))).toBe(false)

    // State file persisted the processed hashes (compacted to bare md5s).
    const stateJson = JSON.parse(
      await readFile(path.join(stateDir, 'superindo', 'state.json'), 'utf8')
    )
    expect(stateJson.processed.length).toBeGreaterThanOrEqual(1)
    expect(stateJson.processed[0]).toBe(md5Hash(jpeg))

    // Run items file: one JSON line per OCR'd image, stamped with the
    // extracting run's scrapedAt so a later replay keeps the observed date.
    const runItems = await readFile(
      path.join(stateDir, 'superindo', 'run-2026-10-24T23-00-05-000Z.jsonl'),
      'utf8'
    )
    const lines = runItems
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    expect(lines).toHaveLength(entry.itemsExtracted > 0 ? stateJson.processed.length : 0)
    expect(lines[0]!.storeSlug).toBe('superindo')
    expect(lines[0]!.products[0]!.name).toBe('Gula Pasir')
    expect(lines[0]!.scrapedAt).toBe('2026-10-24T23:00:05.000Z')
    // Issue #380: the line carries the campaign page next to the object URL
    // so a replayed batch keeps the retailer-page evidence. Issue #32: this
    // was a DRY run — no PUT happened — so the line's brochureUrl is the
    // campaign page too, and a live replay of it can never point at a
    // missing object. sourceUrl is the same page either way.
    expect(lines[0]!.brochureUrl).toMatch(
      /^https:\/\/www\.superindo\.co\.id\/promosi\/(katalog-super-hemat|promo-koran)\/$/
    )
    expect(lines[0]!.sourceUrl).toMatch(
      /^https:\/\/www\.superindo\.co\.id\/promosi\/(katalog-super-hemat|promo-koran)\/$/
    )

    // The mock serves image/jpeg — the inlineData declaration must match.
    expect(inlineMimes.length).toBeGreaterThanOrEqual(1)
    expect(inlineMimes.every((mime) => mime === 'image/jpeg')).toBe(true)
  })

  it('replays and retires the outbox across a failed then successful publish', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const katalogHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/katalog-super-hemat.html'),
      'utf8'
    )
    const koranHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/promo-koran.html'),
      'utf8'
    )
    const jpeg = fakeJpegBytes()
    const fetchMock = makeFetchMock(katalogHtml, koranHtml, jpeg)
    const ocrClient = fakeChatClient(() => JSON.stringify(ocrItems))

    // Run 1: OCR succeeds, the ingest POST always 500s → run fails, but the
    // extracted items are checkpointed in the outbox (and novelty state).
    // Brochure PUTs succeed (issue #293) so the failure is the ingest POST's.
    const failingPublish = async (url: string, _init?: RequestInit) => {
      if (url.endsWith('/api/internal/canonical-index')) {
        return new Response(JSON.stringify(canonicalIndexFixture()), { status: 200 })
      }
      if (url.includes('/api/internal/brochures/')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      return new Response('boom', { status: 500 })
    }
    const failure = await Effect.runPromiseExit(
      runPipeline(
        scopedOptions(stateDir, ['superindo'], {
          dryRun: false,
          fetch: fetchMock,
          ocrClient,
          publishFetch: failingPublish,
          ingestUrl: 'https://api.example.com/api/internal/ingest/prices',
          ingestSecret: 's3cret',
        })
      )
    )
    expect(failure._tag).toBe('Failure')
    const error = exitError(failure) as Error & { exitCode?: number }
    expect(error.message).toContain('HTTP 500')
    expect(error.exitCode).toBe(1)

    const runFiles = (await readdir(path.join(stateDir, 'superindo'))).filter((name) =>
      name.startsWith('run-')
    )
    expect(runFiles).toHaveLength(1)

    // Run 2: pages unchanged (zero new OCR), ingest succeeds — the POST body
    // replays run 1's stranded items, then the outbox is retired. The fake
    // also serves the run-report endpoint the live pipeline now posts to.
    const posted: IngestPayloadV2[] = []
    const okPublish = async (url: string, init?: RequestInit) => {
      if (url.endsWith('/api/internal/canonical-index')) {
        return new Response(JSON.stringify(canonicalIndexFixture()), { status: 200 })
      }
      if (url.endsWith('/api/internal/ingest/prices')) {
        const payload = JSON.parse(init!.body as string) as IngestPayloadV2
        posted.push(payload)
        return new Response(JSON.stringify(receiptForPayload(payload)), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }
    const status2 = await Effect.runPromise(
      runPipeline(
        scopedOptions(stateDir, ['superindo'], {
          dryRun: false,
          fetch: fetchMock,
          ocrClient: ocrClient,
          publishFetch: okPublish,
          ingestUrl: 'https://api.example.com/api/internal/ingest/prices',
          ingestSecret: 's3cret',
          now: () => new Date('2026-10-25T23:00:05Z'),
        })
      )
    )
    expect(status2.stage).toBe('done')
    expect(status2.stores['superindo']!.itemsExtracted).toBe(0) // no re-OCR
    expect(posted).toHaveLength(1)
    expect(posted[0]!.items.map((item) => item.productKey)).toContain('gula-pasir----1-kg')
    // Replay keeps the EXTRACTION day's observed date, not the replay day's —
    // the upsert conflict key includes observed_date, so day-2 dating would
    // insert duplicate observation rows.
    const replayed = posted[0]!.items.find((item) => item.productKey === 'gula-pasir----1-kg')!
    expect(replayed.observedDate).toBe('2026-10-24')

    // Outbox consumed only now.
    expect(
      (await readdir(path.join(stateDir, 'superindo'))).filter((name) => name.startsWith('run-'))
    ).toEqual([])
  })

  it('a vision page that spends its ladder fails the store and the run — no fallback (fail closed)', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const katalogHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/katalog-super-hemat.html'),
      'utf8'
    )
    const koranHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/promo-koran.html'),
      'utf8'
    )
    // Two distinct brochure pages so the run has two NEW images.
    const jpegA = fakeJpegBytes()
    const jpegB = (() => {
      const bytes = fakeJpegBytes()
      bytes.fill(0xdd, 29)
      return bytes
    })()
    const seenUrls = new Map<string, Uint8Array<ArrayBuffer>>()
    const fetchMock = async (
      url: string,
      init?: RequestInit & { proxy?: string }
    ): Promise<Response> => {
      expect(init?.headers).toBeDefined()
      if (url.includes('katalog-super-hemat')) return new Response(katalogHtml, { status: 200 })
      if (url.includes('promo-koran')) return new Response(koranHtml, { status: 200 })
      // First distinct image URL → page A, second → page B, rest repeat.
      if (!seenUrls.has(url)) {
        seenUrls.set(url, seenUrls.size === 0 ? jpegA : jpegB)
      }
      // scopedOptions wraps the indomaret branches around this mock.
      return new Response(seenUrls.get(url)!, {
        status: 200,
        headers: { 'content-type': 'image/jpeg' },
      })
    }

    const items = [
      { name: 'Gula Pasir', brand: null, unit: '1 kg', price: 17000, promo: null, period: null },
    ]
    let ocrCalls = 0
    // Page A succeeds on the one model; page B's daily quota is fatal (a spent
    // cap never retries), so the typed VisionModelError fails the page → the
    // store → the run. No second model is ever tried.
    const ocrClient = fakeChatClient(() => {
      ocrCalls++
      if (ocrCalls > 1) {
        throw new Error('429 Quota exceeded for quota metric GenerateRequests per day')
      }
      return JSON.stringify(items)
    })

    const now = () => new Date('2026-10-24T23:00:05Z')
    const logs: string[] = []
    const restoreEnv = scrubModelEnv()
    try {
      const failure = await Effect.runPromiseExit(
        runPipeline(
          scopedOptions(stateDir, ['superindo'], {
            dryRun: true,
            fetch: fetchMock,
            ocrClient,
            now,
            log: (message) => logs.push(message),
          })
        )
      )

      // A spent vision ladder is a PER-STORE failure (exit 1) with the typed
      // error naming the id — not a silent degrade and not a quiet success.
      expect(failure._tag).toBe('Failure')
      const error = exitError(failure) as Error & { exitCode?: number }
      expect(error.message).toContain('superindo')
      expect(error.message).toMatch(/VisionModelError|vision model google\/gemini-3\.8-flash/)
      expect(error.message).toMatch(/no fallback, fail closed/)
      expect(error.exitCode).toBe(1)
      // Page A: one success. Page B: exactly ONE failed call — there is no
      // chain to walk, so no detection calls are spent on other models.
      expect(ocrCalls).toBe(2)
      expect(logs.filter((line) => line.includes('rung advanced'))).toHaveLength(0)

      // The run CONTINUED past the dead store: the first image's progress
      // survived (its hash is in state.json, its items on disk)…
      const stateJson = JSON.parse(
        await readFile(path.join(stateDir, 'superindo', 'state.json'), 'utf8')
      )
      expect(stateJson.processed).toHaveLength(1)
      expect(stateJson.processed[0]).toBe(md5Hash(jpegA))

      const runItems = await readFile(
        path.join(stateDir, 'superindo', 'run-2026-10-24T23-00-05-000Z.jsonl'),
        'utf8'
      )
      const lines = runItems
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
      expect(lines).toHaveLength(1)
      expect(lines[0]!.products[0]!.name).toBe('Gula Pasir')
      expect(lines[0]!.ocrModel).toBe('google/gemini-3.8-flash')

      // …the run CONTINUED to publish: the dry-run payload went out after
      // the dead store — without its items (they ride its outbox file for
      // the next run's replay, as with any failed store).
      const payload = JSON.parse(
        await readFile(path.join(stateDir, 'payload-2026-10-24T23-00-05-000Z.json'), 'utf8')
      )
      expect(payload.items).toEqual([])
      // …and the audit trail names the ONE model that was used.
      const statusFile = JSON.parse(await readFile(path.join(stateDir, 'status.json'), 'utf8'))
      expect(statusFile.stores['superindo'].modelsUsed).toEqual(['google/gemini-3.8-flash'])
      expect(statusFile.ai.ocr.model).toBe('google/gemini-3.8-flash')
    } finally {
      restoreEnv()
    }
  })

  it("keeps a failed store's mid-run OCR in the outbox despite the successful publish", async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const katalogHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/katalog-super-hemat.html'),
      'utf8'
    )
    const koranHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/promo-koran.html'),
      'utf8'
    )
    // Two distinct brochure pages so the run has two NEW images (identical
    // bytes would collapse into one through md5 novelty).
    const jpegA = fakeJpegBytes()
    const jpegB = (() => {
      const bytes = fakeJpegBytes()
      bytes.fill(0xdd, 29)
      return bytes
    })()
    const seenUrls = new Map<string, Uint8Array<ArrayBuffer>>()
    const fetchMock = async (
      url: string,
      init?: RequestInit & { proxy?: string }
    ): Promise<Response> => {
      expect(init?.headers).toBeDefined()
      if (url.includes('katalog-super-hemat')) return new Response(katalogHtml, { status: 200 })
      if (url.includes('promo-koran')) return new Response(koranHtml, { status: 200 })
      if (!seenUrls.has(url)) {
        seenUrls.set(url, seenUrls.size === 0 ? jpegA : jpegB)
      }
      return serveIndomaret(
        url,
        () =>
          new Response(seenUrls.get(url)!, {
            status: 200,
            headers: { 'content-type': 'image/jpeg' },
          })
      )!
    }

    const items = [
      { name: 'Gula Pasir', brand: null, unit: '1 kg', price: 17000, promo: null, period: null },
    ]
    // First image OCRs, every later attempt dies — the store fails mid-run
    // with its first image already checkpointed in the outbox.
    let ocrCalls = 0
    const flakyOcr = fakeChatClient(() => {
      ocrCalls++
      if (ocrCalls > 1) throw new Error('ocr exploded')
      return JSON.stringify(items)
    })

    const posted: IngestPayloadV2[] = []
    // The live pipeline also POSTs a run report through the same injectable
    // fetch — capture only price publishes so the outbox assertions below
    // count what they mean to count.
    const okPublish = async (url: string, init?: RequestInit) => {
      if (url.endsWith('/api/internal/canonical-index')) {
        return new Response(JSON.stringify(canonicalIndexFixture()), { status: 200 })
      }
      if (url.endsWith('/api/internal/ingest/prices')) {
        const payload = JSON.parse(init!.body as string) as IngestPayloadV2
        posted.push(payload)
        return new Response(JSON.stringify(receiptForPayload(payload)), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }

    const failure = await Effect.runPromiseExit(
      runPipeline(
        scopedOptions(stateDir, ['superindo'], {
          dryRun: false,
          fetch: fetchMock,
          ocrClient: flakyOcr,
          publishFetch: okPublish,
          ingestUrl: 'https://api.example.com/api/internal/ingest/prices',
          ingestSecret: 's3cret',
        })
      )
    )

    expect(failure._tag).toBe('Failure')
    const error = exitError(failure) as Error & { exitCode?: number }
    expect(error.message).toContain('superindo')
    expect(error.exitCode).toBe(1)

    // The publish still went out — without the failed store's items…
    expect(posted).toHaveLength(1)
    expect(posted[0]!.items.map((item) => item.productKey)).not.toContain('gula-pasir----1-kg')

    // …but its outbox was NOT retired: the image OCR'd before the failure
    // must replay next run (the ingest upsert makes the replay idempotent).
    const runFiles = (await readdir(path.join(stateDir, 'superindo'))).filter((name) =>
      name.startsWith('run-')
    )
    expect(runFiles).toHaveLength(1)
    const survivors = (await readFile(path.join(stateDir, 'superindo', runFiles[0]!), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    expect(survivors).toHaveLength(1)
    expect(survivors[0]!.products[0]!.name).toBe('Gula Pasir')

    // Issue #373 review item 4: the page-health counter counts ATTEMPTS, not
    // discovered pages — the store OCR'd page 1, page 2 raised, and the run
    // stopped there despite 12 discovered URLs. `ocr` must say 2, not 12, so a
    // failed night cannot chart as a full bar.
    const failedStatus = JSON.parse(await readFile(path.join(stateDir, 'status.json'), 'utf8'))
    expect(failedStatus.stores['superindo'].newImages).toBe(2)
    expect(failedStatus.stores['superindo'].pagesOcr).toBe(2)
    expect(failedStatus.stores['superindo'].pagesFailed).toBe(1)
    // Issue #537: the OCR leg's failure is its own typed code, so a monitor
    // tells "the vision call died" from "the listing 500'd" without reading
    // the error sentence.
    expect(failedStatus.stores['superindo'].failure).toMatchObject({
      store: 'superindo',
      code: 'ocr_failed',
    })
    expect(failedStatus.monitoring.stores['superindo'].pages).toEqual({
      found: 12,
      ocr: 2,
      failed: 1,
    })

    // Next run (same pages, healthy OCR): the stranded image replays without
    // re-OCR, the publish covers it, and only then does its file retire.
    const healthyOcr = fakeChatClient(() => JSON.stringify(items))
    await Effect.runPromise(
      runPipeline(
        scopedOptions(stateDir, ['superindo'], {
          dryRun: false,
          fetch: fetchMock,
          ocrClient: healthyOcr,
          publishFetch: okPublish,
          ingestUrl: 'https://api.example.com/api/internal/ingest/prices',
          ingestSecret: 's3cret',
          now: () => new Date('2026-10-25T23:00:05Z'),
        })
      )
    )
    expect(posted).toHaveLength(2)
    expect(posted[1]!.items.map((item) => item.productKey)).toContain('gula-pasir----1-kg')
    expect(
      (await readdir(path.join(stateDir, 'superindo'))).filter((name) => name.startsWith('run-'))
    ).toEqual([])
  })

  it('re-OCRs an image whose outbox append failed — items are never stranded', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const katalogHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/katalog-super-hemat.html'),
      'utf8'
    )
    const koranHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/promo-koran.html'),
      'utf8'
    )
    const jpeg = fakeJpegBytes()
    const fetchMock = makeFetchMock(katalogHtml, koranHtml, jpeg)
    const now = () => new Date('2026-10-24T23:00:05Z')
    // The outbox append target already exists as a READ-ONLY file: the
    // replay's readFile of it succeeds (empty), but appendFile after the OCR
    // fails with EACCES — the exact post-OCR crash window the
    // append-before-checkpoint ordering guards.
    const runItemsFile = path.join(stateDir, 'superindo', 'run-2026-10-24T23-00-05-000Z.jsonl')
    await mkdir(path.dirname(runItemsFile), { recursive: true })
    await writeFile(runItemsFile, '', { mode: 0o444 })

    let ocrCalls = 0
    const ocrClient = fakeChatClient(() => {
      ocrCalls++
      return {
        text: JSON.stringify([
          {
            name: 'Gula Pasir',
            brand: null,
            unit: '1 kg',
            price: 17000,
            promo: null,
            period: null,
          },
        ]),
      }
    })

    const failure = await Effect.runPromiseExit(
      runPipeline(
        scopedOptions(stateDir, ['superindo'], { dryRun: true, fetch: fetchMock, ocrClient, now })
      )
    )
    expect(failure._tag).toBe('Failure')
    const error = exitError(failure) as Error & { exitCode?: number }
    expect(error.message).toContain('append')
    expect(error.exitCode).toBe(1)

    // The novelty checkpoint comes AFTER the outbox append, so the image's
    // md5 never entered state.json — nothing was marked processed.
    expect(existsSync(path.join(stateDir, 'superindo', 'state.json'))).toBe(false)

    // Next run, with the append working again: the image is re-OCR'd
    // (at-least-once — a duplicate outbox line dedupes in the upsert), not
    // skipped as already-processed with its items stranded.
    await rm(runItemsFile, { force: true })
    const status2 = await Effect.runPromise(
      runPipeline(
        scopedOptions(stateDir, ['superindo'], { dryRun: true, fetch: fetchMock, ocrClient, now })
      )
    )
    expect(status2.stores['superindo']!.newImages).toBeGreaterThanOrEqual(1)
    expect(ocrCalls).toBe(2) // paid for twice, stranded never
    const runItems = await readFile(runItemsFile, 'utf8')
    expect(runItems).toContain('Gula Pasir')
  })

  it('fails at preflight with zero fetches when OPEN_ROUTER_KEY is unset', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    let fetchCalls = 0
    const fetchMock = async (
      url: string,
      init?: RequestInit & { proxy?: string }
    ): Promise<Response> => {
      fetchCalls++
      expect(init?.headers).toBeDefined()
      // Neither listing page has a matching gallery → zero pages, zero OCR.
      // (scopedOptions wraps the indomaret branches around this mock.)
      return new Response('<html><body>No promos here</body></html>', { status: 200 })
    }
    const previous = process.env.OPEN_ROUTER_KEY
    delete process.env.OPEN_ROUTER_KEY
    try {
      // Issue #58 replaces the pre-migration contract here. The old test
      // proved "zero new images needs no key"; the 2026-11-09 02:14Z run
      // proved the opposite is the safe rule — a keyless box must fail BEFORE
      // the fetch that night spent 36 pages on.
      const exit = await Effect.runPromiseExit(
        runPipeline(scopedOptions(stateDir, ['superindo'], { dryRun: true, fetch: fetchMock }))
      )
      const error = exitError(exit) as Error & { exitCode?: number; code?: string }
      expect(error.message).toBe('missing credential: OPEN_ROUTER_KEY')
      expect(error.code).toBe('missing_credential')
      expect(error.exitCode).toBe(1)
      expect(fetchCalls).toBe(0)
      expect(existsSync(path.join(stateDir, 'superindo'))).toBe(false)
    } finally {
      if (previous !== undefined) process.env.OPEN_ROUTER_KEY = previous
    }
  })

  it('refuses an over-budget embedding cache before any fetch (issue #63)', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    // A header for 20,000 × 4,096 vectors: 327,680,000 bytes of working set,
    // over the shipped 256 MiB (268,435,456 byte) limit. Header only — the
    // guard must fail before any payload is decoded or matrix allocated.
    const count = 20_000
    const header =
      JSON.stringify({
        schema: 'rumaq.scraper.embedding-cache',
        version: 2,
        model: 'qwen/qwen3-embedding-8b',
        dims: 4096,
        count,
        encoding: 'base64/float32le',
        // Well-formed digest: the guard must fail on the projected working
        // set, not on a header the parser rejects first.
        sha256: 'a'.repeat(64),
        writtenAt: '2026-10-24T23:00:00Z',
        ids: Array.from({ length: count }, (_, index) => `product-${index}`),
      }) + '\n'
    const cacheFile = path.join(stateDir, 'embeddings.json')
    await writeFile(cacheFile, header)
    let fetchCalls = 0
    const fetchMock = async (): Promise<Response> => {
      fetchCalls++
      return new Response('<html><body>No promos here</body></html>', { status: 200 })
    }
    const exit = await Effect.runPromiseExit(
      runPipeline(
        scopedOptions(stateDir, ['superindo'], {
          dryRun: true,
          openRouterApiKey: TEST_OPENROUTER_KEY,
          fetch: fetchMock,
        })
      )
    )
    const error = exitError(exit) as Error & { exitCode?: number; code?: string }
    expect(error.code).toBe('embedding_cache_too_large')
    expect(error.exitCode).toBe(1)
    expect(error.message).toContain('20000 vectors × 4096 dims')
    expect(error.message).toContain('256.0 MiB limit')
    // Zero fetches: the guard runs at run start, before the first store.
    expect(fetchCalls).toBe(0)
    expect(existsSync(path.join(stateDir, 'superindo'))).toBe(false)
    // The oversized file is left untouched for the operator to inspect.
    expect(await readFile(cacheFile, 'utf8')).toBe(header)
    // status.json carries the same machine-readable reason.
    const statusFile = JSON.parse(await readFile(path.join(stateDir, 'status.json'), 'utf8'))
    expect(statusFile.failure.code).toBe('embedding_cache_too_large')
    expect(statusFile.failure.message).toContain('embedding_cache_too_large:')
  })

  it('writes status.json even when the run fails', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const failingFetch = async () => new Response('nope', { status: 500 })
    await Effect.runPromiseExit(
      runPipeline({
        launcher: emptyLotte.launcher,
        embedClient: stubEmbedClient,
        verifyClient: stubVerifyClient,
        decisionClient: stubDecisionClient,
        researchClient: stubResearchClient,
        stateDir,
        dryRun: true,
        fetch: failingFetch,
        // Dry run: the only non-index POST is the run report.
        publishFetch: async (url: string) =>
          url.endsWith('/api/internal/canonical-index')
            ? new Response(JSON.stringify(canonicalIndexFixture()), { status: 200 })
            : new Response(JSON.stringify({ ok: true }), { status: 200 }),
        ingestUrl: 'https://api.example.com/api/internal/ingest/prices',
        ingestSecret: 'test-secret',
        sleep: noSleep,
        now: () => new Date('2026-10-24T23:00:05Z'),
        log: () => {},
      })
    )
    const statusFile = JSON.parse(await readFile(path.join(stateDir, 'status.json'), 'utf8'))
    // Superindo's listing fetch 500s — the store is recorded failed (per-store
    // isolation), the run still walked match/publish before failing at the
    // end. Issue #106: `stage` names the stage that owns the failure, so it is
    // `scrape` even though publish was reached; the `publish` block and the
    // timing spans still record what ran.
    expect(statusFile.stage).toBe('scrape')
    expect(statusFile.stores['superindo'].pagesFound).toBe(0)
    expect(statusFile.stores['superindo'].error).toContain('HTTP 500')
    expect(statusFile.stores['lotte-mart'].error).toBeUndefined()
  })

  it('reports a failed live run to the backend (§7.1)', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const reported: RunReport[] = []
    const failingFetch = async (url: string, init?: RequestInit) => {
      if (url.endsWith('/api/internal/canonical-index')) {
        return new Response(JSON.stringify(canonicalIndexFixture()), { status: 200 })
      }
      if (url.endsWith('/api/internal/ingest/runs')) {
        reported.push(JSON.parse(init!.body as string))
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      return new Response('nope', { status: 500 })
    }
    await Effect.runPromiseExit(
      runPipeline({
        launcher: emptyLotte.launcher,
        embedClient: stubEmbedClient,
        verifyClient: stubVerifyClient,
        decisionClient: stubDecisionClient,
        researchClient: stubResearchClient,
        stateDir,
        dryRun: false,
        fetch: failingFetch,
        publishFetch: failingFetch,
        ingestUrl: 'https://api.example.com/api/internal/ingest/prices',
        ingestSecret: 's3cret',
        sleep: noSleep,
        now: () => new Date('2026-10-24T23:00:05Z'),
        log: () => {},
      })
    )
    expect(reported).toHaveLength(1)
    expect(reported[0]!.status).toBe('failed')
    expect(reported[0]!.exitCode).toBe(1)
    // The ingest POST 500'd, so the run died IN publish — the stage that owns
    // this failure is `publish` (issue #106 only moves store failures back to
    // `scrape`).
    expect(reported[0]!.stage).toBe('publish')
    expect(reported[0]!.error).toContain('HTTP 500')
    expect(reported[0]!.perStore['superindo']!.error).toContain('HTTP 500')
    // Issue #463 backward compatibility: the publish never produced a receipt
    // (the ingest POST 500'd), so the report OMITS the receipt fields — never
    // null/zero placeholders — and the per-store provisional count is absent
    // too (this store matched nothing).
    const rawReport = reported[0]!
    expect(rawReport.publish).toBeNull()
    expect(rawReport).not.toHaveProperty('indexVersion')
    expect(rawReport).not.toHaveProperty('products')
    expect(rawReport.perStore['superindo']).not.toHaveProperty('provisionalMatches')
    // The legacy-shaped report is still valid for the strict schema the
    // Worker enforces, and parsing does not manufacture the fields.
    const parsed = parse(runReportSchema, rawReport)
    expect(parsed).not.toHaveProperty('indexVersion')
    expect(parsed).not.toHaveProperty('products')
    // Issue #537: the typed failures cover both kinds this night had — every
    // store whose scrape raised (`other`) and the store-less entry for the
    // publish abort itself.
    const storeFailures = (rawReport.failures ?? []).filter((failure) => failure.store !== null)
    expect(storeFailures.length).toBeGreaterThanOrEqual(1)
    expect(storeFailures.every((failure) => failure.code === 'other')).toBe(true)
    expect(rawReport.failures).toContainEqual(
      expect.objectContaining({ store: null, code: 'publish_failed' })
    )
  })

  it('embedding quota exhaustion aborts before publish and leaves clean state', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const katalogHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/katalog-super-hemat.html'),
      'utf8'
    )
    const koranHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/promo-koran.html'),
      'utf8'
    )
    const jpeg = fakeJpegBytes()
    const fetchMock = makeFetchMock(katalogHtml, koranHtml, jpeg)
    const ocrClient = fakeChatClient(() => JSON.stringify(ocrItems))
    let embedCalls = 0
    // The provider's hard quota response: retrying cannot help, so the run
    // must abort rather than match without embeddings.
    const quotaExhausted = fakeEmbeddingClient(() => {
      embedCalls++
      throw new Error(
        '429 RESOURCE_EXHAUSTED: You exceeded your current quota, please check your plan and billing details.'
      )
    })
    const { reported, posted, publishFetch } = makeReportCapture()
    const runOnce = async (when: string) => {
      const exit = await Effect.runPromiseExit(
        runPipeline(
          scopedOptions(stateDir, ['superindo'], {
            dryRun: false,
            fetch: fetchMock,
            ocrClient,
            embedClient: quotaExhausted,
            publishFetch,
            ingestUrl: 'https://api.example.com/api/internal/ingest/prices',
            ingestSecret: 's3cret',
            now: () => new Date(when),
          })
        )
      )
      const failure = exitError(exit)
      if (!failure) throw new Error('expected the run to fail on embedding quota')
      return failure as Error & { exitCode?: number; code?: string }
    }

    const first = await runOnce('2026-10-24T23:00:05Z')
    expect(first.exitCode).toBe(2)
    expect(first.message).toContain('embedding_quota')
    expect(first.message).toMatch(/nothing was published/i)
    expect(embedCalls).toBe(1) // hard quota fails on the first call, no retry
    // ZERO publishes: no ingest/prices POST. (The canonical-index GET and the
    // run-report POST are not publishes.)
    expect(posted).toHaveLength(0)
    // The run report carries the schema's equivalent of failure{code}:
    // exitCode 2 + failed + stage match + an error opening with the code.
    expect(reported).toHaveLength(1)
    expect(reported[0]).toMatchObject({ status: 'failed', exitCode: 2, stage: 'match' })
    expect(reported[0]!.error).toContain('embedding_quota')
    expect(reported[0]!.match).toBeNull()
    expect(reported[0]!.publish).toBeNull()
    expect(reported[0]!.perStore['superindo']!.itemsExtracted).toBeGreaterThan(0)
    // status.json names the stage and the machine-readable code.
    const statusFile = JSON.parse(await readFile(path.join(stateDir, 'status.json'), 'utf8'))
    expect(statusFile.stage).toBe('match')
    expect(statusFile.failure).toMatchObject({ code: 'embedding_quota' })
    // No match state was written: the catalog/cache checkpoints sit AFTER a
    // successful sweep, so the failed run leaves neither file behind.
    expect(existsSync(path.join(stateDir, 'catalog.json'))).toBe(false)
    expect(existsSync(path.join(stateDir, 'embeddings.json'))).toBe(false)
    // The paid-for OCR is staged for replay — the repair path is re-ingest,
    // never a manual merge of degraded rows.
    expect(
      (await readdir(path.join(stateDir, 'superindo'))).filter((name) => name.startsWith('run-'))
    ).toHaveLength(1)

    // Recovery: the next run behaves like the first — same staged input,
    // same quota failure, still zero publishes (state was not poisoned).
    const second = await runOnce('2026-10-25T23:00:05Z')
    expect(second.exitCode).toBe(2)
    expect(second.message).toContain('embedding_quota')
    expect(embedCalls).toBe(2)
    expect(posted).toHaveLength(0)
    expect(reported).toHaveLength(2)
    expect(reported[1]).toMatchObject({ status: 'failed', exitCode: 2, stage: 'match' })
    expect(reported[1]!.error).toContain('embedding_quota')
    // Replayed from the outbox, not re-OCR'd: novelty state already marked
    // the page processed, and the staged batch supplied the same items.
    expect(reported[1]!.perStore['superindo']!.itemsExtracted).toBe(0)
    expect(existsSync(path.join(stateDir, 'catalog.json'))).toBe(false)
    expect(existsSync(path.join(stateDir, 'embeddings.json'))).toBe(false)
  })

  it('a non-quota embedding failure aborts as embedding_unavailable (exit 1)', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const katalogHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/katalog-super-hemat.html'),
      'utf8'
    )
    const koranHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/promo-koran.html'),
      'utf8'
    )
    const fetchMock = makeFetchMock(katalogHtml, koranHtml, fakeJpegBytes())
    const ocrClient = fakeChatClient(() => JSON.stringify(ocrItems))
    let embedCalls = 0
    // A network failure is not a quota: it keeps the exit-1/unavailable path
    // (the same fail-closed abort, a different reason) after the bounded
    // retry — never a degraded publish.
    const unavailable = fakeEmbeddingClient(() => {
      embedCalls++
      throw new TypeError('socket hang up')
    })
    const { reported, posted, publishFetch } = makeReportCapture()
    const exit = await Effect.runPromiseExit(
      runPipeline(
        scopedOptions(stateDir, ['superindo'], {
          dryRun: false,
          fetch: fetchMock,
          ocrClient,
          embedClient: unavailable,
          publishFetch,
          ingestUrl: 'https://api.example.com/api/internal/ingest/prices',
          ingestSecret: 's3cret',
          now: () => new Date('2026-10-24T23:00:05Z'),
        })
      )
    )
    const failure = exitError(exit) as (Error & { exitCode?: number; code?: string }) | null
    if (!failure) throw new Error('expected the run to fail on embedding unavailability')
    expect(failure.exitCode).toBe(1)
    expect(failure.code).toBe('embedding_unavailable')
    expect(failure.message).toContain('embedding_unavailable')
    expect(failure.message).toMatch(/nothing was published/i)
    // The generic transient ladder: first attempt + the two default retries.
    expect(embedCalls).toBe(3)
    expect(posted).toHaveLength(0)
    expect(reported).toHaveLength(1)
    expect(reported[0]).toMatchObject({ status: 'failed', exitCode: 1, stage: 'match' })
    expect(reported[0]!.error).toContain('embedding_unavailable')
    expect(reported[0]!.match).toBeNull()
    expect(reported[0]!.publish).toBeNull()
    // Issue #537: the abort is a run-level typed failure with NO owning store
    // (one global match sweep), so the entry is store-less and the per-store
    // map stays clean.
    expect(reported[0]!.failures).toMatchObject([{ store: null, code: 'embedding_unavailable' }])
    expect(reported[0]!.perStore['superindo']!.failure).toBeUndefined()
    const statusFile = JSON.parse(await readFile(path.join(stateDir, 'status.json'), 'utf8'))
    expect(statusFile.stage).toBe('match')
    expect(statusFile.failure).toMatchObject({ code: 'embedding_unavailable' })
    // Nothing was checkpointed: the previous matching state stays authoritative.
    expect(existsSync(path.join(stateDir, 'catalog.json'))).toBe(false)
    expect(existsSync(path.join(stateDir, 'embeddings.json'))).toBe(false)
  })

  it('a single 429 that succeeds on retry is transient — the run completes and publishes', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const katalogHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/katalog-super-hemat.html'),
      'utf8'
    )
    const koranHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/promo-koran.html'),
      'utf8'
    )
    const jpeg = fakeJpegBytes()
    const fetchMock = makeFetchMock(katalogHtml, koranHtml, jpeg)
    const ocrClient = fakeChatClient(() => JSON.stringify(ocrItems))
    let embedCalls = 0
    const flaky = fakeEmbeddingClient((request) => {
      embedCalls++
      // One throttled attempt, then success: a retryable rate limit, NOT
      // exhaustion. The embedding policy must absorb it and continue.
      if (embedCalls === 1) {
        throw new Error('429 RESOURCE_EXHAUSTED: retry in 30s')
      }
      return request.input.map(() => [1, 0])
    })
    const { reported, posted, publishFetch } = makeReportCapture()
    const status = await Effect.runPromise(
      runPipeline(
        scopedOptions(stateDir, ['superindo'], {
          dryRun: false,
          fetch: fetchMock,
          ocrClient,
          embedClient: flaky,
          publishFetch,
          ingestUrl: 'https://api.example.com/api/internal/ingest/prices',
          ingestSecret: 's3cret',
        })
      )
    )
    expect(status.stage).toBe('done')
    expect(embedCalls).toBe(2)
    expect(posted).toHaveLength(1)
    expect(reported).toHaveLength(1)
    expect(reported[0]!.status).toBe('success')
    expect(reported[0]!.exitCode).toBe(0)
    // The legacy degradation flag can never flip: matching completed WITH
    // embeddings.
    expect(reported[0]!.match?.embeddingsDegraded).toBe(false)
    expect(existsSync(path.join(stateDir, 'catalog.json'))).toBe(true)
    expect(existsSync(path.join(stateDir, 'embeddings.json'))).toBe(true)
  })

  it('reports a needs-proxy skip as a successful run with the store marker (§7.1)', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const harness = await setupChallengedLotte()
    const { reported, publishFetch } = makeReportCapture()
    harness.setProxy(undefined)
    try {
      const status = await Effect.runPromise(
        runPipeline(
          harness.options(stateDir, {
            dryRun: false,
            publishFetch,
            ingestUrl: 'https://api.example.com/api/internal/ingest/prices',
            ingestSecret: 's3cret',
          })
        )
      )
      expect(status.stage).toBe('done')

      // The monitor feed sees a green run whose Lotte row carries the marker.
      expect(reported).toHaveLength(1)
      expect(reported[0]!.status).toBe('success')
      expect(reported[0]!.exitCode).toBe(0)
      expect(reported[0]!.error).toBeNull()
      expect(reported[0]!.perStore['lotte-mart']!.needsProxy).toBe(true)
      expect(reported[0]!.perStore['lotte-mart']!.error).toContain('LOTTE_PROXY_URL')
      expect(reported[0]!.perStore['superindo']!.error).toBeUndefined()
      // Issue #537: the by-design skip is a typed `blocked` outcome too, so a
      // consumer renders it from the field instead of the `needsProxy` marker
      // or a grep of the error text. `blocked: true` = expected, non-failing.
      expect(reported[0]!.perStore['lotte-mart']!.failure).toMatchObject({
        store: 'lotte-mart',
        code: 'blocked',
        blocked: true,
      })
      expect(reported[0]!.failures).toMatchObject([
        { store: 'lotte-mart', code: 'blocked', blocked: true },
      ])
    } finally {
      harness.restoreProxy()
    }
  })

  it('reds a night where EVERY store was blocked — nothing came through (pipeline #75)', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const harness = await setupChallengedLotte()
    const { reported, posted, publishFetch } = makeReportCapture()
    // Both proxies are configured and BOTH tiers keep answering a challenge:
    // Lotte's Incapsula interstitial (the harness's browser) and Superindo's
    // F5 policy block (served as its listing body). This is the night
    // pipeline #75's "blocked is not a failure" must NOT call green: no store
    // came through, so nothing was published, and exiting 0 here would reset
    // the monitor's last-success age on the worst run of the month.
    const f5BlockPage =
      '<html><head><title>Request Rejected</title></head><body>The requested URL was ' +
      'rejected. Your support ID is: 1234567890</body></html>'
    const previousSuperindoProxy = process.env.SUPERINDO_PROXY_URL
    harness.setProxy('http://residential-proxy.example:8080')
    process.env.SUPERINDO_PROXY_URL = 'http://residential-proxy.example:8080'
    try {
      const failure = await Effect.runPromiseExit(
        runPipeline(
          harness.options(stateDir, {
            dryRun: false,
            publishFetch,
            ingestUrl: 'https://api.example.com/api/internal/ingest/prices',
            ingestSecret: 's3cret',
            fetch: makeFetchMock(f5BlockPage, f5BlockPage, fakeJpegBytes()),
          })
        )
      )

      // The night is red, and the free text says why in words.
      expect(failure._tag).toBe('Failure')
      const error = exitError(failure) as Error & { exitCode?: number }
      expect(error.exitCode).toBe(1)
      expect(error.message).toContain('every store was blocked')
      expect(error.message).toContain('lotte-mart')
      expect(error.message).toContain('superindo')
      // Nothing reached the catalog.
      expect(posted.flatMap((payload) => payload.items)).toHaveLength(0)
      // The report is a FAILED night that still names both blocks — the typed
      // fields, not the exit code, are where a monitor reads "what happened".
      expect(reported).toHaveLength(1)
      expect(reported[0]!.status).toBe('failed')
      expect(reported[0]!.exitCode).toBe(1)
      expect(reported[0]!.error).toContain('every store was blocked')
      // Order follows the scope, so assert membership rather than position.
      expect(reported[0]!.failures).toHaveLength(2)
      expect(reported[0]!.failures).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ store: 'lotte-mart', code: 'blocked', blocked: true }),
          expect.objectContaining({ store: 'superindo', code: 'blocked', blocked: true }),
        ])
      )
      // A blocked run adds no synthetic run-level entry: the per-store mirror
      // IS the failure (runLevelFailure returns null for `store_failed`).
      expect((reported[0]!.failures ?? []).filter((entry) => entry.store === null)).toHaveLength(0)
      expect(harness.browserClosed()).toBe(true)
    } finally {
      harness.restoreProxy()
      if (previousSuperindoProxy === undefined) delete process.env.SUPERINDO_PROXY_URL
      else process.env.SUPERINDO_PROXY_URL = previousSuperindoProxy
    }
  })

  it('maps a plain-tier challenge sniff to the needs-proxy skip too (issue #417)', async () => {
    // The Yogya regression's dispatcher surface: a plain store whose 200
    // body carries the TSP markers raises AntiBotChallenge — the run stays
    // green with the store row marked, exactly like a challenged browser
    // store, until the per-store proxy env var is configured.
    const stateDir = await tempStateDir('rumaq-pipeline')
    const { reported, publishFetch } = makeReportCapture()
    const challengeBody = challengeHtml()
    const previousProxy = process.env.SUPERINDO_PROXY_URL
    delete process.env.SUPERINDO_PROXY_URL
    try {
      const status = await Effect.runPromise(
        runPipeline(
          scopedOptions(stateDir, ['superindo'], {
            dryRun: false,
            publishFetch,
            ingestUrl: 'https://api.example.com/api/internal/ingest/prices',
            ingestSecret: 's3cret',
            fetch: async () => new Response(challengeBody, { status: 200 }),
          })
        )
      )
      expect(status.stage).toBe('done')
      expect(reported).toHaveLength(1)
      expect(reported[0]!.status).toBe('success')
      expect(reported[0]!.exitCode).toBe(0)
      expect(reported[0]!.perStore['superindo']!.needsProxy).toBe(true)
      expect(reported[0]!.perStore['superindo']!.error).toContain('SUPERINDO_PROXY_URL')
      // Issue #537: one code for both tiers' bot challenges — a plain store's
      // sniff and the browser tier's interstitial are the same outcome.
      expect(reported[0]!.perStore['superindo']!.failure).toMatchObject({
        store: 'superindo',
        code: 'blocked',
        blocked: true,
      })
    } finally {
      if (previousProxy !== undefined) process.env.SUPERINDO_PROXY_URL = previousProxy
      else delete process.env.SUPERINDO_PROXY_URL
    }
  })

  it('maps an F5 policy-block sniff to the needs-proxy skip too (issue #13)', async () => {
    // The 2026-11-05 Yogya drift's plain-tier surface: an F5 "Request
    // Rejected" policy block served over HTTP 200 (the edge's escalation
    // from the TSP challenge) raises AntiBotChallenge from the sniff and
    // rides the SAME dispatcher mapping — the run stays green with the
    // store row marked until the per-store proxy env var is configured.
    const stateDir = await tempStateDir('rumaq-pipeline')
    const { reported, publishFetch } = makeReportCapture()
    const f5BlockBody = f5BlockHtml()
    const previousProxy = process.env.SUPERINDO_PROXY_URL
    delete process.env.SUPERINDO_PROXY_URL
    try {
      const status = await Effect.runPromise(
        runPipeline(
          scopedOptions(stateDir, ['superindo'], {
            dryRun: false,
            publishFetch,
            ingestUrl: 'https://api.example.com/api/internal/ingest/prices',
            ingestSecret: 's3cret',
            fetch: async () => new Response(f5BlockBody, { status: 200 }),
          })
        )
      )
      expect(status.stage).toBe('done')
      expect(reported).toHaveLength(1)
      expect(reported[0]!.status).toBe('success')
      expect(reported[0]!.exitCode).toBe(0)
      expect(reported[0]!.perStore['superindo']!.needsProxy).toBe(true)
      expect(reported[0]!.perStore['superindo']!.error).toContain('SUPERINDO_PROXY_URL')
    } finally {
      if (previousProxy !== undefined) process.env.SUPERINDO_PROXY_URL = previousProxy
      else delete process.env.SUPERINDO_PROXY_URL
    }
  })

  it('caps the review pairs on the run report at 200 with the truncation visible (issue #294)', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const { reported, posted, publishFetch } = makeReportCapture()
    // Enough unique ambiguous names that a single image's sweep holds more
    // than 200 pairs: the first item founds the entry, the rest hold against
    // it (its name carries the same tokens, so gate 2 passes).
    const manyItems = [
      { name: 'Indomie Goreng', brand: null, unit: '1 kg', price: 3500, promo: null, period: null },
      ...Array.from({ length: 210 }, (_, i) => ({
        name: `Indomie Goreng Kuah ${i + 1}`,
        brand: null,
        unit: '1 kg',
        price: 3500,
        promo: null,
        period: null,
      })),
    ]
    const ocrClient = fakeChatClient(() => JSON.stringify(manyItems))
    // [1,1] for the held names vs [1,0] for the founded entry: cos ≈ 0.707 —
    // the ambiguous band, so every pair rides the verifier.
    const bandEmbedClient = fakeEmbeddingClient((request) =>
      request.input.map((name) => (name.startsWith('Indomie Goreng Kuah') ? [1, 1] : [1, 0]))
    )
    // An unparseable verdict resolves every held pair to null — each stays
    // matched and emits one verifier_unresolved record.
    const maybeVerifier = fakeChatClient(() => 'MAYBE')
    const katalogHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/katalog-super-hemat.html'),
      'utf8'
    )
    const koranHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/promo-koran.html'),
      'utf8'
    )
    const status = await Effect.runPromise(
      runPipeline(
        scopedOptions(stateDir, ['superindo'], {
          dryRun: false,
          embedClient: bandEmbedClient,
          verifyClient: maybeVerifier,
          fetch: makeFetchMock(katalogHtml, koranHtml, fakeJpegBytes()),
          ocrClient,
          publishFetch,
          ingestUrl: 'https://api.example.com/api/internal/ingest/prices',
          ingestSecret: 's3cret',
        })
      )
    )
    expect(status.stage).toBe('done')
    expect(status.reviewItems!.length).toBe(status.match!.reviewItems)
    expect(status.match!.reviewItems).toBeGreaterThan(200)

    const report = reported[0]!
    // The monitor count is the pre-slice total; the payload carries the cap
    // and says so.
    expect(report.match!.reviewItems).toBe(status.match!.reviewItems)
    expect(report.match!.reviewItemPairs).toHaveLength(200)
    expect(report.match!.reviewItemsTotal).toBe(report.match!.reviewItems)
    expect(report.match!.reviewItemsTruncated).toBe(true)
    // Issue #418: the verifier telemetry rides the report — every held pair
    // made exactly one (unparseable) call, and a healthy-if-useless sweep
    // carries no degradation flags.
    expect(report.match!.verifierPairs).toBe(status.match!.verifierPairs)
    expect(report.match!.verifierPairs).toBeGreaterThan(200)
    expect(report.match!.verifierCalls).toBe(report.match!.verifierPairs)
    expect(report.match!.verifierSaturationErrors).toBe(0)
    expect(report.match!.verifierQuotaExhausted).toBe(false)
    expect(report.match!.verifierBreakerTripped).toBe(false)
    expect(report.match!.verifierBudgetExhausted).toBe(false)
    for (const pair of report.match!.reviewItemPairs!) {
      expect(pair.reason).toBe('verifier_unresolved')
      expect(pair.matchMethod).toBe('ai')
      // Issue #380: every pair freezes its batch's evidence — the R2 object
      // URL as the page image and the superindo campaign page (katalog or
      // koran — the OCR client returns the same items for both) as the
      // retailer page.
      expect(pair.itemBrochureUrl).toMatch(/^\/api\/brochures\/superindo\/20261024\//)
      expect(pair.itemSourceUrl).toMatch(
        /^https:\/\/www\.superindo\.co\.id\/promosi\/(katalog-super-hemat|promo-koran)\/$/
      )
    }
    // The payload items carry the same evidence split: brochureUrl stays the
    // object URL, sourceUrl the retailer campaign page.
    for (const item of posted[0]!.items) {
      expect(item.sourceUrl).toMatch(
        /^https:\/\/www\.superindo\.co\.id\/promosi\/(katalog-super-hemat|promo-koran)\/$/
      )
    }
  })

  it('skips a challenged browser store by design when no proxy is configured', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const harness = await setupChallengedLotte()
    harness.setProxy(undefined)
    try {
      const status = await Effect.runPromise(
        runPipeline(harness.options(stateDir, { dryRun: true }))
      )

      // The run completes — Lotte's expected skip must not redden it.
      expect(status.stage).toBe('done')
      const lotte = status.stores['lotte-mart']!
      expect(lotte.needsProxy).toBe(true)
      expect(lotte.error).toContain('LOTTE_PROXY_URL')

      // Superindo's snapshot still published (dry-run payload with its items).
      const payload: IngestPayloadV2 = JSON.parse(
        await readFile(path.join(stateDir, 'payload-2026-10-24T23-00-05-000Z.json'), 'utf8')
      )
      expect(payload.items.map((item) => item.productKey)).toContain('gula-pasir----1-kg')

      // status.json carries the marker for box-side inspection.
      const statusFile = JSON.parse(await readFile(path.join(stateDir, 'status.json'), 'utf8'))
      expect(statusFile.stores['lotte-mart'].needsProxy).toBe(true)
      expect(harness.browserClosed()).toBe(true)
    } finally {
      harness.restoreProxy()
    }
  })

  it('reports a proxy-configured challenge as a blocked store and keeps the night green (pipeline #75)', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const harness = await setupChallengedLotte()
    // The Tier-3 proxy IS configured and the store still serves Incapsula:
    // an external block of this egress, not a pipeline bug. Issue #537/#75:
    // it is a typed per-store outcome — the run does not exit 1 over it when
    // the other stores published (that failure was the old behaviour).
    harness.setProxy('http://residential-proxy.example:8080')
    const { reported, posted, publishFetch } = makeReportCapture()
    try {
      const status = await Effect.runPromise(
        runPipeline(
          harness.options(stateDir, {
            dryRun: false,
            publishFetch,
            ingestUrl: 'https://api.example.com/api/internal/ingest/prices',
            ingestSecret: 's3cret',
          })
        )
      )

      // The other store's items published…
      expect(status.stage).toBe('done')
      expect(posted[0]!.items.map((item) => item.productKey)).toContain('gula-pasir----1-kg')
      // …the blocked store is reported, with the free text kept for humans…
      expect(status.stores['lotte-mart']!.failure).toMatchObject({
        store: 'lotte-mart',
        code: 'blocked',
        blocked: true,
      })
      expect(status.stores['lotte-mart']!.error).toMatch(/^blocked:/)
      // It is not the by-design needs-proxy skip: the proxy is configured, so
      // this is a real (reported) block and not a missing credential.
      expect(status.stores['lotte-mart']!.needsProxy).toBeUndefined()
      expect(harness.browserClosed()).toBe(true)
      // …and the report is a SUCCESS carrying the typed outcome (exit 0).
      expect(reported).toHaveLength(1)
      expect(reported[0]!.status).toBe('success')
      expect(reported[0]!.exitCode).toBe(0)
      expect(reported[0]!.error).toBeNull()
      expect(reported[0]!.perStore['lotte-mart']!.failure).toMatchObject({
        store: 'lotte-mart',
        code: 'blocked',
        blocked: true,
      })
      expect(reported[0]!.failures).toMatchObject([
        { store: 'lotte-mart', code: 'blocked', blocked: true },
      ])
    } finally {
      harness.restoreProxy()
    }
  })

  it("retires a needs-proxy skipped store's pre-run outbox with the publish", async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const harness = await setupChallengedLotte()
    const { reported, posted, publishFetch } = makeReportCapture()
    // A previous run OCR'd one Lotte image but never published — its batch
    // waits in the outbox for this run's replay.
    const lotteDir = path.join(stateDir, 'lotte-mart')
    await mkdir(lotteDir, { recursive: true })
    await writeFile(
      path.join(lotteDir, 'run-2026-10-23T23-00-05-000Z.jsonl'),
      JSON.stringify({
        storeSlug: 'lotte-mart',
        brochureUrl: 'https://www.lottemart.co.id/promosi/2026-10-23',
        products: [
          {
            name: 'Susu UHT Cokelat',
            brand: null,
            unit: '1 L',
            price: 19000,
            promo: null,
            period: null,
            ocrRawPrice: '19000',
            imageSource: 'promo-2026-10-23-1.jpg',
          },
        ],
        scrapedAt: '2026-10-23T23:00:05Z',
      }) + '\n',
      'utf8'
    )
    harness.setProxy(undefined)
    try {
      const status = await Effect.runPromise(
        runPipeline(
          harness.options(stateDir, {
            dryRun: false,
            publishFetch,
            ingestUrl: 'https://api.example.com/api/internal/ingest/prices',
            ingestSecret: 's3cret',
          })
        )
      )
      // The skip is marked and the run stays green…
      expect(status.stage).toBe('done')
      expect(status.stores['lotte-mart']!.needsProxy).toBe(true)
      expect(reported[0]!.status).toBe('success')
      // …the pre-run batch rode the store's OWN publish phase (issue #159):
      // one POST per store, each declaring only the stores its items use.
      // Lotte's phase replays the seeded line; superindo's publishes its own
      // fresh items.
      expect(posted).toHaveLength(2)
      const lottePayloads = posted.filter((payload) =>
        payload.items.some((item) => item.storeSlug === 'lotte-mart')
      )
      expect(lottePayloads).toHaveLength(1)
      expect(lottePayloads[0]!.items.map((item) => item.storeSlug)).toEqual(['lotte-mart'])
      expect(
        posted
          .filter((payload) => payload !== lottePayloads[0])
          .every((payload) => payload.items.every((item) => item.storeSlug === 'superindo'))
      ).toBe(true)
      expect(status.stores['lotte-mart']!.publishOutcome).toMatchObject({
        mode: 'published',
        accepted: 1,
      })
      // …and the outbox retired like a healthy store's.
      expect((await readdir(lotteDir)).filter((name) => name.startsWith('run-'))).toEqual([])
    } finally {
      harness.restoreProxy()
    }
  })

  it('carries the one modelsUsed id on the run report and leaves it absent where no OCR ran', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const katalogHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/katalog-super-hemat.html'),
      'utf8'
    )
    const koranHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/promo-koran.html'),
      'utf8'
    )
    // Two distinct brochure pages: both ride the ONE configured model.
    const jpegA = fakeJpegBytes()
    const jpegB = (() => {
      const bytes = fakeJpegBytes()
      bytes.fill(0xdd, 29)
      return bytes
    })()
    const seenUrls = new Map<string, Uint8Array<ArrayBuffer>>()
    const fetchMock = async (url: string): Promise<Response> => {
      if (url.includes('katalog-super-hemat')) return new Response(katalogHtml, { status: 200 })
      if (url.includes('promo-koran')) return new Response(koranHtml, { status: 200 })
      // Astro (in scope) serves empty category pages — a no-OCR store.
      if (url.includes('astronauts.id')) {
        return new Response('<html><body></body></html>', { status: 200 })
      }
      if (!seenUrls.has(url)) seenUrls.set(url, seenUrls.size === 0 ? jpegA : jpegB)
      return new Response(seenUrls.get(url)!, {
        status: 200,
        headers: { 'content-type': 'image/jpeg' },
      })
    }
    const ocrModels: string[] = []
    const ocrClient = fakeChatClient((request) => {
      ocrModels.push(request.model)
      return JSON.stringify(ocrItems)
    })
    const { reported, publishFetch } = makeReportCapture()
    const restoreEnv = scrubModelEnv()
    try {
      await Effect.runPromise(
        runPipeline(
          scopedOptions(stateDir, ['superindo', 'astro'], {
            dryRun: false,
            fetch: fetchMock,
            ocrClient,
            publishFetch,
            ingestUrl: 'https://api.example.com/api/internal/ingest/prices',
            ingestSecret: 's3cret',
          })
        )
      )
      // Every page rode the same one id — there is no second model to name.
      expect(ocrModels).toEqual(['google/gemini-3.8-flash', 'google/gemini-3.8-flash'])
      // The strict report schema accepted the additive per-store field…
      expect(reported).toHaveLength(1)
      expect(reported[0]!.status).toBe('success')
      expect(reported[0]!.perStore['superindo']!.modelsUsed).toEqual(['google/gemini-3.8-flash'])
      // …and a catalog store (no OCR) carries no modelsUsed at all.
      expect(reported[0]!.perStore['astro']!.modelsUsed).toBeUndefined()
    } finally {
      restoreEnv()
    }
  })

  it('caps the per-item reject reasons on the report at 10 with the count honest (issue #362)', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const katalogHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/katalog-super-hemat.html'),
      'utf8'
    )
    const koranHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/promo-koran.html'),
      'utf8'
    )
    // Every OCR batch rejects: twelve 1-char names (name_too_short) per
    // image — the report list caps at 10, the count keeps the truth.
    const allBad = Array.from({ length: 12 }, () => ({
      name: 'B',
      brand: null,
      unit: null,
      price: 5000,
      promo: null,
      period: null,
    }))
    const ocrClient = fakeChatClient(() => JSON.stringify(allBad))
    const { reported, publishFetch } = makeReportCapture()
    const status = await Effect.runPromise(
      runPipeline(
        scopedOptions(stateDir, ['superindo', 'astro'], {
          dryRun: false,
          fetch: makeFetchMock(katalogHtml, koranHtml, fakeJpegBytes()),
          ocrClient,
          publishFetch,
          ingestUrl: 'https://api.example.com/api/internal/ingest/prices',
          ingestSecret: 's3cret',
        })
      )
    )
    const entry = status.stores['superindo']!
    expect(entry.itemsRejected).toBeGreaterThanOrEqual(12)
    expect(entry.rejectedItems).toHaveLength(10)
    for (const reject of entry.rejectedItems!) {
      expect(reject.reason).toBe('name_too_short')
      // The source is the OCR page filename (the log's 3rd column).
      expect(reject.source).toMatch(/HEMAT_E_20_\(\d\)_DKI_[0-9a-f]{8}\.jpg$/)
      expect(reject.name).toBe('B')
    }
    // The report POST passed the strict schema (the capture parses it) and
    // carries the same capped list; itemsRejected stays the true count…
    expect(reported).toHaveLength(1)
    expect(reported[0]!.perStore['superindo']!.itemsRejected).toBe(entry.itemsRejected)
    expect(reported[0]!.perStore['superindo']!.rejectedItems).toEqual(entry.rejectedItems)
    // …and a store with zero rejects carries no field at all (additive).
    expect(reported[0]!.perStore['astro']!.rejectedItems).toBeUndefined()
  })

  it('publishes catalog prices above the OCR misread cap (issue #363)', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const pageUrl = 'https://www.astronauts.id/c/kebutuhan-pokok-2721/beras-lokal-5858'
    // Twelve genuine premium prices above MAX_PRICE (1M): the OCR misread cap
    // used to reject every one at validation. A catalog price comes from the
    // rendered DOM card text (priceFromDom), where the misread failure mode
    // does not exist — real premium SKUs must publish.
    const flight = Array.from({ length: 12 }, (_, i) =>
      JSON.stringify({
        variantRelativeProductIds: [],
        product_id: 9000 + i,
        product_name: `Beras Premium Kampung ${i + 1}`,
        product_price: '2000000',
      })
    ).join('')
    const astroHtml =
      '<html><body><script>self.__next_f.push([1,' +
      JSON.stringify(flight) +
      '])</script></body></html>'
    const fetchMock = async (url: string): Promise<Response> => {
      if (url === pageUrl) return new Response(astroHtml, { status: 200 })
      return new Response('<html><body></body></html>', { status: 200 })
    }
    const status = await Effect.runPromise(
      runPipeline(scopedOptions(stateDir, ['astro'], { dryRun: true, fetch: fetchMock }))
    )
    const entry = status.stores['astro']!
    expect(entry.itemsExtracted).toBe(12)
    expect(entry.itemsRejected).toBe(0)
    expect(entry.rejectedItems).toBeUndefined()
    // The publishable payload carries every item at its full DOM price.
    const payload: IngestPayloadV2 = JSON.parse(
      await readFile(path.join(stateDir, 'payload-2026-10-24T23-00-05-000Z.json'), 'utf8')
    )
    const astroItems = payload.items.filter((item) => item.storeSlug === 'astro')
    expect(astroItems).toHaveLength(12)
    for (const item of astroItems) expect(item.price).toBe(2000000)
  })

  it('turns the Tip Top period header into validFrom/validUntil on the payload (issue #375)', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    // The katalog fixture's "Periode 01-15 November 2026" header rides every
    // item as CatalogItem.period; the payload's parsePeriod turns it into the
    // ISO pair. The dormant jsm page warns and contributes nothing — a
    // Tuesday fetch of the weekly Fri-Sun page is the expected shape.
    const katalogHtml = await readFile(path.join(__dirname, 'fixtures/tiptop/katalog.html'), 'utf8')
    const jsmActiveHtml = await readFile(
      path.join(__dirname, 'fixtures/tiptop/jsm-active.html'),
      'utf8'
    )
    const fetchMock = async (url: string): Promise<Response> => {
      if (url === 'https://www.tiptop.co.id/promo-products/katalog') {
        return new Response(katalogHtml, { status: 200 })
      }
      if (url === 'https://www.tiptop.co.id/promo-products/jsm') {
        return new Response(jsmActiveHtml, { status: 200 })
      }
      return new Response('<html><body></body></html>', { status: 200 })
    }
    const status = await Effect.runPromise(
      runPipeline(scopedOptions(stateDir, ['tip-top'], { dryRun: true, fetch: fetchMock }))
    )
    const entry = status.stores['tip-top']!
    expect(entry.itemsExtracted).toBe(4)
    expect(entry.warnings).toBeUndefined()
    const payload: IngestPayloadV2 = JSON.parse(
      await readFile(path.join(stateDir, 'payload-2026-10-24T23-00-05-000Z.json'), 'utf8')
    )
    const tipTopItems = payload.items.filter((item) => item.storeSlug === 'tip-top')
    expect(tipTopItems).toHaveLength(4)
    // Same-month range: the full ISO pair through parsePeriod's range regex.
    for (const item of tipTopItems.filter((item) => item.sourceUrl!.endsWith('/katalog'))) {
      expect(item.validFrom).toBe('2026-11-01')
      expect(item.validUntil).toBe('2026-11-15')
      expect(item.brochureUrl).toBe('https://www.tiptop.co.id/promo-products/katalog')
      expect(item.sourceUrl).toBe('https://www.tiptop.co.id/promo-products/katalog')
    }
    // Cross-month range ("Periode 30 Okt - 01 Nov 2026"): falls through to
    // parsePeriod's bare-single-date fallback — an until-only pair, whose
    // until date is the true end of the JSM window. Pinned, not incidental.
    const jsmItems = tipTopItems.filter((item) => item.sourceUrl!.endsWith('/jsm'))
    expect(jsmItems).toHaveLength(1)
    expect(jsmItems[0]!.validFrom).toBeNull()
    expect(jsmItems[0]!.validUntil).toBe('2026-11-01')
  })

  it('carries catalog-path rejects with the campaign URL as source (issue #362)', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const pageUrl = 'https://www.astronauts.id/c/kebutuhan-pokok-2721/beras-lokal-5858'
    // Twelve too-short names: the plugin's own gate (toCatalogItem) accepts
    // them, the shared validator rejects — proving the catalog path rides the
    // same reject branch, with the page URL (not a filename) as the source.
    // (name_too_short is the reachable shared-gate reject here: since #363
    // the DOM price skips the 1M cap, and toCatalogItem already drops an
    // unusable price before validation, so price_missing cannot surface
    // through this plugin.)
    const flight = Array.from({ length: 12 }, (_, i) =>
      JSON.stringify({
        variantRelativeProductIds: [],
        product_id: 9000 + i,
        product_name: `B`,
        product_price: '2000000',
      })
    ).join('')
    const astroHtml =
      '<html><body><script>self.__next_f.push([1,' +
      JSON.stringify(flight) +
      '])</script></body></html>'
    const fetchMock = async (url: string): Promise<Response> => {
      if (url === pageUrl) return new Response(astroHtml, { status: 200 })
      return new Response('<html><body></body></html>', { status: 200 })
    }
    const { reported, publishFetch } = makeReportCapture()
    const status = await Effect.runPromise(
      runPipeline(
        scopedOptions(stateDir, ['astro'], {
          dryRun: false,
          fetch: fetchMock,
          publishFetch,
          ingestUrl: 'https://api.example.com/api/internal/ingest/prices',
          ingestSecret: 's3cret',
        })
      )
    )
    const entry = status.stores['astro']!
    expect(entry.itemsExtracted).toBe(0)
    expect(entry.itemsRejected).toBe(12)
    // The report list caps at 10; every line mirrors the log's shape with the
    // campaign/category URL as the source.
    const rejects = reported[0]!.perStore['astro']!.rejectedItems!
    expect(rejects).toHaveLength(10)
    for (const reject of rejects) {
      expect(reject.source).toBe(pageUrl)
      expect(reject.reason).toBe('name_too_short')
      expect(reject.name).toBe('B')
    }
  })

  it('truncates over-long reject strings to the contract caps (review A1, issue #362)', async () => {
    // price_invalid rejects carry the raw name AND the raw price string —
    // both unbounded upstream, and the ingest validates the whole report
    // strictly (one over-cap field would 400 every store's run data off the
    // monitor). The report copy truncates to the schema's 300/300/200; the
    // rejected-items.log line below keeps the full strings.
    const stateDir = await tempStateDir('rumaq-pipeline')
    const longName = 'B'.repeat(400)
    const longPrice = '9'.repeat(250)
    const allBad = Array.from({ length: 12 }, () => ({
      name: longName,
      brand: null,
      unit: null,
      // A raw OCR price string: the OCR bounds null it (parseIdrValue parses
      // it, the > MAX_PRICE cap rejects) and the reason embeds it verbatim —
      // 15 + 250 chars, over the reason cap of 200.
      price: longPrice,
      promo: null,
      period: null,
    }))
    const ocrClient = fakeChatClient(() => JSON.stringify(allBad))
    const katalogHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/katalog-super-hemat.html'),
      'utf8'
    )
    const koranHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/promo-koran.html'),
      'utf8'
    )
    // The catalog path proves the source cap: a category URL longer than
    // the schema's 300 rides as the reject's source (via the env override,
    // restored after the run). The price is sub-MIN ('50' survives the
    // plugin's toRupiah >0 gate): since #363 a DOM price skips the 1M cap,
    // so the sub-MIN floor is the branch that still rejects here while the
    // long name stays the field under truncation test.
    const longUrl = 'https://www.astronauts.id/c/' + 'x'.repeat(350)
    const flight = Array.from({ length: 12 }, (_, i) =>
      JSON.stringify({
        variantRelativeProductIds: [],
        product_id: 9500 + i,
        product_name: longName,
        product_price: '50',
      })
    ).join('')
    const astroHtml =
      '<html><body><script>self.__next_f.push([1,' +
      JSON.stringify(flight) +
      '])</script></body></html>'
    const fetchMock = async (url: string): Promise<Response> => {
      if (url === longUrl) return new Response(astroHtml, { status: 200 })
      if (url.includes('katalog-super-hemat')) return new Response(katalogHtml, { status: 200 })
      if (url.includes('promo-koran')) return new Response(koranHtml, { status: 200 })
      return serveIndomaret(
        url,
        () =>
          new Response(fakeJpegBytes(), {
            status: 200,
            headers: { 'content-type': 'image/jpeg' },
          })
      )!
    }
    const { reported, publishFetch } = makeReportCapture()
    const previousPages = process.env.ASTRO_CATEGORY_PAGES
    process.env.ASTRO_CATEGORY_PAGES = longUrl
    let status: PipelineStatus
    try {
      status = await Effect.runPromise(
        runPipeline(
          scopedOptions(stateDir, ['superindo', 'astro'], {
            dryRun: false,
            fetch: fetchMock,
            ocrClient,
            publishFetch,
            ingestUrl: 'https://api.example.com/api/internal/ingest/prices',
            ingestSecret: 's3cret',
          })
        )
      )
    } finally {
      if (previousPages === undefined) delete process.env.ASTRO_CATEGORY_PAGES
      else process.env.ASTRO_CATEGORY_PAGES = previousPages
    }
    // The capture parses every report with the strict schema — these
    // assertions only run because nothing over-cap left the scraper.
    expect(reported).toHaveLength(1)
    // OCR path: name 400 → 300, reason 265 → 200; the short source filename
    // rides untouched.
    const ocrRejects = status.stores['superindo']!.rejectedItems!
    expect(ocrRejects).toHaveLength(10)
    for (const reject of ocrRejects) {
      expect(reject.name).toHaveLength(300)
      expect(reject.reason).toHaveLength(200)
      expect(reject.reason.startsWith('price_invalid: ')).toBe(true)
      expect(reject.source).toMatch(/HEMAT_E_20_\(\d\)_DKI_[0-9a-f]{8}\.jpg$/)
    }
    // Catalog path: the 378-char page URL truncates to 300, the name to
    // 300; a short reason rides verbatim.
    const catalogRejects = status.stores['astro']!.rejectedItems!
    expect(catalogRejects).toHaveLength(10)
    for (const reject of catalogRejects) {
      expect(reject.source).toHaveLength(300)
      expect(reject.source.startsWith('https://www.astronauts.id/c/')).toBe(true)
      expect(reject.name).toHaveLength(300)
      expect(reject.reason).toBe('price_invalid: 50')
    }
    // The log is the full audit trail — its lines keep the untruncated
    // strings the report copy elided.
    const log = await readFile(path.join(stateDir, 'rejected-items.log'), 'utf8')
    expect(log).toContain(longName)
    expect(log).toContain(longPrice)
    expect(log).toContain(longUrl)
  })
})

it('runs the lotte flow through the Tier-2 browser ladder and cross-matches with superindo', async () => {
  const stateDir = await tempStateDir('rumaq-pipeline')
  const katalogHtml = await readFile(
    path.join(__dirname, 'fixtures/superindo/katalog-super-hemat.html'),
    'utf8'
  )
  const koranHtml = await readFile(
    path.join(__dirname, 'fixtures/superindo/promo-koran.html'),
    'utf8'
  )
  // The page was saved from a browser, so asset srcs point at the local
  // save folder — rewrite them to the site-absolute form the live page
  // serves before parsing.
  const lotteHtml = (
    await readFile(path.join(__dirname, 'fixtures/lotte/all-promo-mart.html'), 'utf8')
  ).replaceAll('./All Promo Mart_files/', 'https://www.lottemart.co.id/assets/')
  const jpeg = fakeJpegBytes()
  // The listing pages come from their own tiers (superindo plain, lotte
  // browser); every image URL — either store's — serves the same fake
  // JPEG, so both stores OCR the same item and the catalog matcher joins
  // them onto one canonical product.
  const fetchMock = async (
    url: string,
    init?: RequestInit & { proxy?: string }
  ): Promise<Response> => {
    expect(init?.headers).toBeDefined()
    if (url.includes('katalog-super-hemat')) return new Response(katalogHtml, { status: 200 })
    if (url.includes('promo-koran')) return new Response(koranHtml, { status: 200 })
    // (scopedOptions wraps the indomaret branches around this mock.)
    return new Response(jpeg, { status: 200, headers: { 'content-type': 'image/jpeg' } })
  }
  const lotteBrowser = fakeBrowserLauncher(lotteHtml)
  const ocrClient = fakeChatClient(() => JSON.stringify(ocrItems))

  const status = await Effect.runPromise(
    runPipeline(
      scopedOptions(stateDir, ['superindo', 'lotte-mart'], {
        dryRun: true,
        launcher: lotteBrowser.launcher,
        fetch: fetchMock,
        ocrClient,
      })
    )
  )

  expect(status.stage).toBe('done')
  const lotte = status.stores['lotte-mart']!
  expect(lotte.pagesFound).toBeGreaterThan(0)
  expect(lotte.itemsExtracted).toBeGreaterThanOrEqual(1)
  expect(lotteBrowser.state.pages).toBe(1) // one listing page per run
  expect(lotteBrowser.state.closed).toBe(true) // session released at store end

  // The catalog matcher joined both stores' "Gula Pasir 1 kg" onto one
  // canonical product: one catalog entry, two stores, second sighting
  // matched exact (the ★ PR3 redesign — plan §6).
  const catalog = JSON.parse(await readFile(path.join(stateDir, 'catalog.json'), 'utf8'))
  const entries = Object.values(catalog.entries) as {
    storesFound: string[]
    appearanceCount: number
  }[]
  const gula = entries.find((e) => e.storesFound.length === 2)
  expect(gula).toBeDefined()
  expect(gula!.storesFound).toEqual(['superindo', 'lotte-mart'])
  expect(gula!.appearanceCount).toBe(2)
  expect(status.match).toMatchObject({ exact: 1, solo: 1 })

  const payload: IngestPayloadV2 = JSON.parse(
    await readFile(path.join(stateDir, 'payload-2026-10-24T23-00-05-000Z.json'), 'utf8')
  )
  const gulaItems = payload.items.filter((item) => item.rawName === 'Gula Pasir')
  expect(gulaItems).toHaveLength(2)
  expect(new Set(gulaItems.map((item) => item.productKey)).size).toBe(1)
  expect(gulaItems.map((item) => item.matchMethod).sort()).toEqual(['exact', 'solo'])
})

it('runs the astro catalog store end to end — no OCR, outbox like the brochure stores', async () => {
  const stateDir = await tempStateDir('rumaq-pipeline')
  const astroHtml = await readFile(path.join(__dirname, 'fixtures/astro/category.html'), 'utf8')
  const fetchMock = async (
    url: string,
    init?: RequestInit & { proxy?: string }
  ): Promise<Response> => {
    expect(init?.headers).toBeDefined()
    // One astro category page serves the fixture; the others serve empty
    // pages. (scopedOptions wraps the indomaret branches around this mock.)
    if (url.includes('beras-lokal-5858')) return new Response(astroHtml, { status: 200 })
    return new Response('<html><body></body></html>', { status: 200 })
  }

  const status = await Effect.runPromise(
    runPipeline(
      scopedOptions(stateDir, ['astro'], {
        dryRun: true,
        fetch: fetchMock,
        // The OCR client must never fire for a catalog-only run.
        ocrClient: fakeChatClient(() => {
          throw new Error('OCR must not run for catalog stores')
        }),
      })
    )
  )

  expect(status.stage).toBe('done')
  const astro = status.stores['astro']!
  expect(astro.pagesFound).toBe(1)
  expect(astro.itemsExtracted).toBe(3) // duplicate + truncated object excluded
  expect(astro.itemsRejected).toBe(0)

  const payload: IngestPayloadV2 = JSON.parse(
    await readFile(path.join(stateDir, 'payload-2026-10-24T23-00-05-000Z.json'), 'utf8')
  )
  const astroItems = payload.items.filter((item) => item.storeSlug === 'astro')
  expect(astroItems).toHaveLength(3)

  // Post-discount price + parsed promo ("Diskon 8%" → discount_pct with the
  // effective unit price equal to the discounted listing price). The key is
  // the naming normalizer's v2 derivation (the naming key switch): the A2
  // noise strip removes the `astro goods` retailer jargon the v1 key carried,
  // and the keyed unit normalizes the size (`5kg` → `5-kg`).
  const beras = astroItems.find((item) => item.rawName === 'Beras Setra Ramos Astro Goods')!
  expect(beras.productKey).toBe('beras-setra-ramos----5-kg')
  expect(beras.price).toBe(70840)
  expect(beras.promoType).toBe('discount_pct')
  expect(beras.effectiveUnitPrice).toBe(70840)
  expect(beras.promoLabel).toBe('Diskon 8%')
  expect(beras.brochureUrl).toBe(
    'https://www.astronauts.id/c/kebutuhan-pokok-2721/beras-lokal-5858'
  )
  expect(beras.observedDate).toBe('2026-10-24')
  expect(beras.matchMethod).toBe('solo')

  // A tier promo stays label-only: conditional on buying N units, so it must
  // not claim an effective unit price.
  const ayam = astroItems.find((item) => item.rawName === 'Dada Ayam Boneless Astro Farm')!
  expect(ayam.price).toBe(30800)
  expect(ayam.promoType).toBeNull()
  expect(ayam.effectiveUnitPrice).toBeNull()
  expect(ayam.promoLabel).toBe('Beli 2 Disc.4%')

  // Outbox file: one JSON line per source page, stamped with the run's
  // scrapedAt — the same at-least-once guarantee the brochure stores have.
  const runItems = await readFile(
    path.join(stateDir, 'astro', 'run-2026-10-24T23-00-05-000Z.jsonl'),
    'utf8'
  )
  const lines = runItems
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { products: unknown[]; scrapedAt: string })
  expect(lines).toHaveLength(1)
  expect(lines[0]!.products).toHaveLength(3)
  expect(lines[0]!.scrapedAt).toBe('2026-10-24T23:00:05.000Z')
})

describe('OCR prompt override (issue #161 seam)', () => {
  it('threads PipelineOptions.ocrPrompt into the real createOcr call', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const katalogHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/katalog-super-hemat.html'),
      'utf8'
    )
    const koranHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/promo-koran.html'),
      'utf8'
    )
    const texts: string[] = []
    const ocrClient = fakeChatClient((request) => {
      texts.push(request.text)
      return JSON.stringify(ocrItems)
    })

    const status = await Effect.runPromise(
      runPipeline(
        scopedOptions(stateDir, ['superindo'], {
          dryRun: true,
          fetch: makeFetchMock(katalogHtml, koranHtml, fakeJpegBytes()),
          ocrClient,
          // The candidate prompt the lab passes; the store intro and the
          // template are deliberately absent, so a leaked default is visible.
          ocrPrompt: (slug) => `LAB-CANDIDATE-MARKER for ${slug}`,
        })
      )
    )

    expect(status.stage).toBe('done')
    expect(texts.length).toBeGreaterThanOrEqual(1)
    for (const text of texts) expect(text).toBe('LAB-CANDIDATE-MARKER for superindo')
    // The seam changes no status semantics: status.ai keeps recording the
    // shipped prompt identity (the same builder as before), which is why the
    // lab records its own candidate identity in run.json.
    expect(status.ai.ocr.promptId).toBe(OCR_PROMPT_ID)
    expect(status.ai.ocr.promptHash).toBe(OCR_PROMPT_HASH)
  })
})

describe('runPipeline --stores scoping (docs/plan/scrape-now.md §2)', () => {
  it('runs only the requested stores — the status map covers nothing else', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const katalogHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/katalog-super-hemat.html'),
      'utf8'
    )
    const koranHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/promo-koran.html'),
      'utf8'
    )
    const status = await Effect.runPromise(
      runPipeline(
        scopedOptions(stateDir, ['superindo'], {
          dryRun: true,
          fetch: makeFetchMock(katalogHtml, koranHtml, fakeJpegBytes()),
          ocrClient: fakeChatClient(() => JSON.stringify(ocrItems)),
        })
      )
    )
    expect(Object.keys(status.stores)).toEqual(['superindo'])
    expect(status.stores['superindo']!.itemsExtracted).toBeGreaterThanOrEqual(1)
    // The unscoped stores are absent, not zeroed — the admin sees the truth.
    expect(status.stores['lotte-mart']).toBeUndefined()
    expect(status.stores['astro']).toBeUndefined()
  })

  it('fails a scope that matches nothing — never a "successful" empty run', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const exit = await Effect.runPromiseExit(
      runPipeline(
        scopedOptions(stateDir, ['unknown-store'], {
          dryRun: true,
          fetch: makeFetchMock('<html></html>', '<html></html>', fakeJpegBytes()),
          ocrClient: fakeChatClient(() => '[]'),
        })
      )
    )
    const failure = exitError(exit)
    expect(failure).not.toBeNull()
    expect(failure!.exitCode).toBe(1)
    expect(failure!.message).toContain('unknown-store')
  })

  // Issue #25 dormancy, at the pipeline level: in the default order mode the
  // mart slug is absent from config.stores, so a scope naming it runs only
  // the stores that exist — the dormant slug has no status entry, no
  // monitoring row, zero fetch attempts. The file-level LOTTE_SOURCE=site
  // above does not apply here: the env is cleared/restored around the run.
  it('a dormant mart slug in the scope runs nothing for it and leaves no trace (issue #25)', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const katalogHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/katalog-super-hemat.html'),
      'utf8'
    )
    const koranHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/promo-koran.html'),
      'utf8'
    )
    delete process.env.LOTTE_SOURCE
    try {
      const status = await Effect.runPromise(
        runPipeline(
          scopedOptions(stateDir, ['lotte-mart', 'superindo'], {
            dryRun: true,
            fetch: makeFetchMock(katalogHtml, koranHtml, fakeJpegBytes()),
            ocrClient: fakeChatClient(() => JSON.stringify(ocrItems)),
          })
        )
      )
      expect(Object.keys(status.stores)).toEqual(['superindo'])
      expect(status.stores['lotte-mart']).toBeUndefined()
      expect(status.stores['lotte-grosir']).toBeUndefined()
      // QA-08: the monitoring block DOES name the configured-out store — an
      // explicit zeroed `dormant` row instead of an ambiguous absence. The
      // run itself still ran nothing for it (the store entry above stays
      // absent; the report's perStore is built from status.stores).
      const dormantRow = status.monitoring?.stores['lotte-mart']
      expect(dormantRow?.runState).toBe('dormant')
      expect(dormantRow?.pages).toEqual({ found: 0, ocr: 0, failed: 0 })
      expect(dormantRow?.publishable).toBe(0)
      expect(status.monitoring?.runStates.dormant).toBe(1)
    } finally {
      process.env.LOTTE_SOURCE = 'site'
    }
  })

  it('a scope of ONLY dormant slugs fails fast and typed (issue #25)', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    delete process.env.LOTTE_SOURCE
    try {
      const exit = await Effect.runPromiseExit(
        runPipeline(
          scopedOptions(stateDir, ['lotte-mart'], {
            dryRun: true,
            fetch: makeFetchMock('<html></html>', '<html></html>', fakeJpegBytes()),
            ocrClient: fakeChatClient(() => '[]'),
          })
        )
      )
      const failure = exitError(exit)
      expect(failure).not.toBeNull()
      expect(failure!.exitCode).toBe(1)
    } finally {
      process.env.LOTTE_SOURCE = 'site'
    }
  })

  // Issue #176, at the pipeline level: the overflow verdict rides the SAME
  // per-store isolation as any other typed failure — the store reddens with
  // status + report entries, the run exits 1 after the remaining stores
  // publish, and NOT A SINGLE truncated item reaches the payload.
  it('lotte-grosir over maxPages fails the store typed and publishes nothing for it', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    // The captured resolution fixtures + a fully-served fake action whose
    // page 1 discloses 1300 items (65 pages) against the shipped maxPages
    // 60: the overflow verdict fires before page 2 is ever POSTed, so the
    // fake sees exactly one action call.
    const promoPage = await readFile(
      path.join(__dirname, 'fixtures/lotte-grosir/promo-page.html'),
      'utf8'
    )
    const pageChunk = await readFile(
      path.join(__dirname, 'fixtures/lotte-grosir/page-chunk.js'),
      'utf8'
    )
    const keyChunk = await readFile(
      path.join(__dirname, 'fixtures/lotte-grosir/key-chunk.js'),
      'utf8'
    )
    const envelope = {
      status: true,
      data: {
        product: {
          totalItems: 1300,
          data: [
            {
              prod_nm: 'OVERFLOW PROBE 100 GR',
              sale_prc: '1700',
              normal_prc: '2100',
              bblm_flag: false,
            },
          ],
        },
      },
    }
    const blob = encryptCryptoJsAes(PINNED_AES_KEY, JSON.stringify(envelope))
    const flight = `0:["$@1",["build",null]]\n2:T${blob.length.toString(16)},${blob}\n`
    let actionPosts = 0
    const fetchMock = async (
      url: string,
      init?: RequestInit & { proxy?: string }
    ): Promise<Response> => {
      expect(init?.headers).toBeDefined()
      if (url === PROMO_URL && init?.method === 'POST') {
        actionPosts++
        return new Response(flight, { status: 200 })
      }
      if (url === PROMO_URL) return new Response(promoPage, { status: 200 })
      if (url.includes('page-')) return new Response(pageChunk, { status: 200 })
      if (url.includes('9853-')) return new Response(keyChunk, { status: 200 })
      return new Response(`unexpected fetch ${url}`, { status: 404 })
    }
    delete process.env.LOTTE_SOURCE
    try {
      const exit = await Effect.runPromiseExit(
        runPipeline(
          scopedOptions(stateDir, ['lotte-grosir'], {
            dryRun: true,
            fetch: fetchMock,
            ocrClient: fakeChatClient(() => '[]'),
          })
        )
      )
      // The overflow verdict fails the run (exit 1) with the typed error in
      // the store_failed aggregate.
      const failure = exitError(exit) as Error & { exitCode?: number }
      expect(failure).not.toBeNull()
      expect(failure.exitCode).toBe(1)
      expect(failure.message).toContain('lotte-grosir')
      expect(failure.message).toContain('MaxPagesExceeded')
      expect(failure.message).toContain('holds 1300 items across 65 pages')
      // status.json carries the typed per-store failure — same shape as any
      // other store failure (code 'other': the site is healthy, the cap is
      // behind the source).
      const statusFile = JSON.parse(await readFile(path.join(stateDir, 'status.json'), 'utf8'))
      expect(statusFile.stores['lotte-grosir'].error).toContain('holds 1300 items across 65 pages')
      expect(statusFile.stores['lotte-grosir'].failure).toMatchObject({
        store: 'lotte-grosir',
        code: 'other',
      })
      // Exactly one action POST — page 1 only; no doomed pages 2..65.
      expect(actionPosts).toBe(1)
      // The publish still went out, with ZERO lotte-grosir items — a failed
      // night, never a truncated snapshot.
      const payload = JSON.parse(
        await readFile(path.join(stateDir, 'payload-2026-10-24T23-00-05-000Z.json'), 'utf8')
      )
      expect(payload.items).toEqual([])
    } finally {
      process.env.LOTTE_SOURCE = 'site'
    }
  })

  it('announces the build commit in the run-start banner (issue #8)', async () => {
    // The deploy bakes the source commit into the artifact (bun --define on
    // RUMAQ_BUILD_COMMIT); every run's first log line carries it, so a stale
    // or wrong-repo artifact — the 2026-11-03 nightly's actual root cause —
    // is visible in the run's own output instead of as an unexplained 413.
    const stateDir = await tempStateDir('rumaq-pipeline')
    const logs: string[] = []
    process.env.RUMAQ_BUILD_COMMIT = 'f4c49c744a3a'
    try {
      await Effect.runPromiseExit(
        runPipeline(
          scopedOptions(stateDir, ['unknown-store'], {
            dryRun: true,
            log: (message) => logs.push(message),
          })
        )
      )
    } finally {
      delete process.env.RUMAQ_BUILD_COMMIT
    }
    expect(logs).toContain('[pipeline] commit f4c49c744a3a')
  })

  it('logs the commit as unknown when the build carried no stamp (dev/test)', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const logs: string[] = []
    delete process.env.RUMAQ_BUILD_COMMIT
    await Effect.runPromiseExit(
      runPipeline(
        scopedOptions(stateDir, ['unknown-store'], {
          dryRun: true,
          log: (message) => logs.push(message),
        })
      )
    )
    expect(logs).toContain('[pipeline] commit unknown')
  })
})

describe('brochure uploads (issue #293)', () => {
  /** Live-publish fetch capturing brochure PUTs, price payloads, and reports. */
  function makeUploadCapture() {
    const puts: Array<{ url: string; contentType: string | null; bytes: Uint8Array }> = []
    const posted: IngestPayloadV2[] = []
    const publishFetch = async (url: string, init?: RequestInit) => {
      if (url.endsWith('/api/internal/canonical-index')) {
        return new Response(JSON.stringify(canonicalIndexFixture()), { status: 200 })
      }
      if (url.includes('/api/internal/brochures/')) {
        puts.push({
          url,
          contentType: new Headers(init?.headers).get('Content-Type'),
          bytes: new Uint8Array(await (init!.body as ArrayBuffer)),
        })
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      if (url.endsWith('/api/internal/ingest/runs')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      const payload = JSON.parse(init!.body as string) as IngestPayloadV2
      posted.push(payload)
      return new Response(JSON.stringify(receiptForPayload(payload)), { status: 200 })
    }
    return { puts, posted, publishFetch }
  }

  async function liveScenario(jpeg: Uint8Array<ArrayBuffer> = fakeJpegBytes()) {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const katalogHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/katalog-super-hemat.html'),
      'utf8'
    )
    const koranHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/promo-koran.html'),
      'utf8'
    )
    const ocrClient = fakeChatClient(() => JSON.stringify(ocrItems))
    const base = scopedOptions(stateDir, ['superindo'], {
      dryRun: false,
      fetch: makeFetchMock(katalogHtml, koranHtml, jpeg),
      ocrClient,
      ingestUrl: 'https://api.example.com/api/internal/ingest/prices',
      ingestSecret: 's3cret',
    })
    return { stateDir, jpeg, base }
  }

  it('uploads each new image at {store}/{YYYYMMDD}/{file}, emits the object URL, then remembers', async () => {
    const { stateDir, jpeg, base } = await liveScenario()
    const { puts, posted, publishFetch } = makeUploadCapture()
    const status = await Effect.runPromise(runPipeline({ ...base, publishFetch }))

    // One PUT per new image, riding the ingest base URL with the store, the
    // compact scrape date, and the md5-suffixed filename. The fixture's real
    // filename carries parentheses — the accepted charset must cover it.
    expect(puts.length).toBeGreaterThanOrEqual(1)
    const md5 = md5Hash(jpeg)
    for (const put of puts) {
      expect(put.url).toMatch(
        /^https:\/\/api\.example\.com\/api\/internal\/brochures\/superindo\/20261024\/[A-Za-z0-9._()-]+$/
      )
      expect(decodeURIComponent(put.url)).toContain(`_${md5.slice(0, 8)}`)
      expect(put.contentType).toBe('image/jpeg')
      expect(Buffer.from(put.bytes).equals(Buffer.from(jpeg))).toBe(true)
    }

    // The payload's brochureUrl is the relative same-origin object URL.
    expect(posted).toHaveLength(1)
    const keys = puts.map((put) => put.url.split('/api/internal/brochures/')[1])
    const expectedUrls = keys.map((key) => `/api/brochures/${key}`)
    for (const item of posted[0]!.items) {
      expect(expectedUrls).toContain(item.brochureUrl)
    }

    // Upload happened BEFORE rememberProcessed: the image is in novelty state.
    const stateFile = path.join(stateDir, 'superindo', 'state.json')
    const stateJson = JSON.parse(await readFile(stateFile, 'utf8'))
    expect(stateJson.processed).toContain(md5)

    // Per-store status counter (status.json only — reports stay strict).
    expect(status.stores['superindo']!.brochuresUploaded).toBe(puts.length)

    // Second run: novelty-skipped images issue NO further uploads.
    const { puts: puts2, publishFetch: publishFetch2 } = makeUploadCapture()
    await Effect.runPromise(
      runPipeline({
        ...base,
        now: () => new Date('2026-10-25T23:00:05Z'),
        publishFetch: publishFetch2,
      })
    )
    expect(puts2).toHaveLength(0)
  })

  it('dry-run writes the payload but never uploads', async () => {
    const { stateDir, base } = await liveScenario()
    const { puts, publishFetch } = makeUploadCapture()
    const status = await Effect.runPromise(runPipeline({ ...base, dryRun: true, publishFetch }))

    expect(puts).toHaveLength(0)
    expect(status.stores['superindo']!.brochuresUploaded).toBeUndefined()
    // The dry-run payload names no object (issue #32): nothing was uploaded,
    // so every item keeps the retailer's campaign page as its evidence.
    const payload: IngestPayloadV2 = JSON.parse(
      await readFile(path.join(stateDir, 'payload-2026-10-24T23-00-05-000Z.json'), 'utf8')
    )
    for (const item of payload.items) {
      expect(item.brochureUrl ?? '').not.toMatch(/^\/api\/brochures\//)
    }
    expect(payload.items[0]!.brochureUrl).toMatch(
      /^https:\/\/www\.superindo\.co\.id\/promosi\/(katalog-super-hemat|promo-koran)\/$/
    )
  })

  it('a live replay of a dry-run line publishes the source page, never an un-uploaded object (issue #32)', async () => {
    // The rehearsal: OCR + staging run, zero PUTs — and the line stays
    // pending, because a dry run never retires the outbox.
    const { stateDir, base } = await liveScenario()
    const rehearsal = makeUploadCapture()
    const status = await Effect.runPromise(
      runPipeline({ ...base, dryRun: true, publishFetch: rehearsal.publishFetch })
    )
    expect(status.stage).toBe('done')
    expect(rehearsal.puts).toHaveLength(0)
    expect(rehearsal.posted).toHaveLength(0)
    const stagedLines = await readdir(path.join(stateDir, 'superindo'))
    expect(stagedLines.filter((name) => name.startsWith('run-'))).toHaveLength(1)

    // The live run replays that line with uploads ENABLED. The image is
    // novelty-skipped (the dry run remembered it), so nothing re-uploads —
    // the replay publishes exactly what the dry run staged. Before the fix
    // that was an object URL for an object no run ever PUT.
    const live = makeUploadCapture()
    const status2 = await Effect.runPromise(
      runPipeline({
        ...base,
        now: () => new Date('2026-10-25T23:00:05Z'),
        publishFetch: live.publishFetch,
      })
    )
    expect(status2.stage).toBe('done')
    expect(status2.stores['superindo']!.itemsExtracted).toBe(0) // replay only
    expect(live.puts).toHaveLength(0)
    const replayed = live.posted[0]!.items
    expect(replayed.length).toBeGreaterThanOrEqual(1)
    for (const item of replayed) {
      // The acceptance property: no URL from the dry run may be published,
      // because none of them names an object that exists.
      expect(item.brochureUrl ?? '').not.toMatch(/^\/api\/brochures\//)
      expect(item.observedDate).toBe('2026-10-24')
    }
    expect(replayed[0]!.brochureUrl).toMatch(
      /^https:\/\/www\.superindo\.co\.id\/promosi\/(katalog-super-hemat|promo-koran)\/$/
    )
    // A real publish consumed the rehearsal's line.
    expect(
      (await readdir(path.join(stateDir, 'superindo'))).filter((name) => name.startsWith('run-'))
    ).toEqual([])
  })

  // Thermos A2 (PR #9): a rehearsal must observe the oversize failure class
  // this PR defends against — before the fix, the cap guard sat behind both
  // the dry-run short-circuit and the call-site skip, so a stale artifact
  // rehearsed green and failed only in production.
  it('dry-run rehearsal WARNs the coming cap refusal — still zero HTTP, still green', async () => {
    // fakeJpegBytes shape, padded one byte past the ingest cap: only the byte
    // count differs, so the novelty gates pass and the page reaches the
    // upload boundary oversize (the 2026-11-03 artifact's shape).
    const { base } = await liveScenario(fakeJpegBytes(BROCHURE_UPLOAD_MAX_BYTES + 1))
    const { puts, publishFetch } = makeUploadCapture()
    const logs: string[] = []
    const status = await Effect.runPromise(
      runPipeline({ ...base, dryRun: true, publishFetch, log: (message) => logs.push(message) })
    )

    expect(puts).toHaveLength(0)
    expect(status.stores['superindo']!.brochuresUploaded).toBeUndefined()
    const warns = logs.filter((message) => message.includes('[brochure-upload] WARN'))
    expect(warns.length).toBeGreaterThanOrEqual(1)
    expect(warns[0]).toContain(String(BROCHURE_UPLOAD_MAX_BYTES + 1))
    expect(warns[0]).toContain(String(BROCHURE_UPLOAD_MAX_BYTES))
    // The rehearsal itself stays green — it reports the coming refusal, it
    // does not fail the run the way the production refusal does.
    expect(status.stage).toBe('done')
  })

  it('replays an upload failure: outbox retained, image not remembered, run exits 1 after publish', async () => {
    const { stateDir, base } = await liveScenario()
    const { publishFetch } = makeUploadCapture()
    const failingUpload = async (url: string, init?: RequestInit) => {
      if (url.includes('/api/internal/brochures/')) {
        return new Response('r2 down', { status: 500 })
      }
      return publishFetch(url, init)
    }

    const failure = await Effect.runPromiseExit(
      runPipeline({ ...base, publishFetch: failingUpload })
    )
    expect(failure._tag).toBe('Failure')
    const error = exitError(failure) as Error & { exitCode?: number }
    expect(error.message).toContain('HTTP 500')
    expect(error.exitCode).toBe(1)

    // The payload POST still went out (no items this run), but the image was
    // NOT remembered — the next run re-downloads, re-OCRs, re-uploads. The
    // upload abort precedes the loop's saveState, so a first-image failure
    // leaves no state file at all.
    const stateFile = path.join(stateDir, 'superindo', 'state.json')
    const stateJson = existsSync(stateFile)
      ? JSON.parse(await readFile(stateFile, 'utf8'))
      : { processed: [] }
    expect(stateJson.processed).toHaveLength(0)

    // The outbox line was appended before the upload and survives for replay.
    const runFiles = (await readdir(path.join(stateDir, 'superindo'))).filter((name) =>
      name.startsWith('run-')
    )
    expect(runFiles).toHaveLength(1)

    // Run 2 with a healthy upload: the replayed batch AND the re-OCR'd batch
    // emit the same object URL; the upload happens exactly once more.
    const { puts, posted: posted2, publishFetch: publishFetch2 } = makeUploadCapture()
    const status2 = await Effect.runPromise(
      runPipeline({
        ...base,
        now: () => new Date('2026-10-25T23:00:05Z'),
        publishFetch: publishFetch2,
      })
    )
    expect(status2.stage).toBe('done')
    expect(puts).toHaveLength(1)
    // Run 2 re-uploads under ITS OWN scrape date — a fresh immutable key.
    expect(puts[0]!.url).toMatch(/\/api\/internal\/brochures\/superindo\/20261025\//)
    const uploadedUrl = `/api/brochures/${puts[0]!.url.split('/api/internal/brochures/')[1]}`
    // The current-run batch (observed 2026-10-25) references the uploaded
    // object — the URL the view will serve for the now-current observation.
    const current = posted2[0]!.items.find(
      (item) => item.productKey === 'gula-pasir----1-kg' && item.observedDate === '2026-10-25'
    )!
    expect(current.brochureUrl).toBe(uploadedUrl)
    // The replayed outbox batch keeps the URL recorded in run 1 (its own
    // date key) — its observation is immediately superseded by the 2026-10-25
    // row, so the never-uploaded run-1 URL stays out of the view's base.
    const replayed = posted2[0]!.items.find((item) => item.observedDate === '2026-10-24')!
    expect(replayed.brochureUrl).toMatch(/^\/api\/brochures\/superindo\/20261024\//)
  })
})

// Issue #367 shadow-audit scenarios, in their own describe (thermos B1,
// PR #369) — the gate-off proof and the gate-on flows are not
// brochure-upload concerns.
describe('shadow-OCR audit (issue #367)', () => {
  // Two distinct fresh pages riding the shipped default model
  // (google/gemini-3.8-flash). The vision fallback chain is retired, so a
  // cross-model audit names its shadow with RUMAQ_OCR_AUDIT_MODEL — the
  // client stub then tells the primary and shadow calls apart by args.model.
  function scrubAuditEnv(): () => void {
    const names = ['RUMAQ_OCR_AUDIT', 'RUMAQ_OCR_AUDIT_MODEL']
    const previous = names.map((name) => process.env[name])
    for (const name of names) delete process.env[name]
    return () => {
      names.forEach((name, i) => {
        if (previous[i] !== undefined) process.env[name] = previous[i]!
        else delete process.env[name]
      })
    }
  }

  async function twoFreshPagesFetch(): Promise<(url: string) => Promise<Response>> {
    const katalogHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/katalog-super-hemat.html'),
      'utf8'
    )
    const koranHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/promo-koran.html'),
      'utf8'
    )
    const jpegA = fakeJpegBytes()
    const jpegB = (() => {
      const bytes = fakeJpegBytes()
      bytes.fill(0xdd, 29)
      return bytes
    })()
    const seenUrls = new Map<string, Uint8Array<ArrayBuffer>>()
    return async (url: string): Promise<Response> => {
      if (url.includes('katalog-super-hemat')) return new Response(katalogHtml, { status: 200 })
      if (url.includes('promo-koran')) return new Response(koranHtml, { status: 200 })
      // Astro (in scope) serves empty category pages — a no-OCR store.
      if (url.includes('astronauts.id')) {
        return new Response('<html><body></body></html>', { status: 200 })
      }
      if (!seenUrls.has(url)) seenUrls.set(url, seenUrls.size === 0 ? jpegA : jpegB)
      return new Response(seenUrls.get(url)!, {
        status: 200,
        headers: { 'content-type': 'image/jpeg' },
      })
    }
  }

  const primaryOcrItems = [
    {
      name: 'Gula Pasir',
      brand: null,
      unit: '1 kg',
      price: 17000,
      memberPrice: 16500,
      originalPrice: 25000,
      promo: null,
      period: '22 - 28 Okt 2026',
    },
  ]

  it('makes ZERO shadow calls and reports no audit when the gate is unset (issue #367)', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const fetchMock = await twoFreshPagesFetch()
    let ocrCalls = 0
    const ocrClient = fakeChatClient((request) => {
      ocrCalls++
      expect(request.model).toBe('google/gemini-3.8-flash')
      return JSON.stringify(primaryOcrItems)
    })
    const { reported, publishFetch } = makeReportCapture()
    const restoreAudit = scrubAuditEnv()
    try {
      const status = await Effect.runPromise(
        runPipeline(
          scopedOptions(stateDir, ['superindo', 'astro'], {
            dryRun: false,
            fetch: fetchMock,
            ocrClient,
            publishFetch,
            ingestUrl: 'https://api.example.com/api/internal/ingest/prices',
            ingestSecret: 's3cret',
          })
        )
      )
      // Exactly one call per fresh page — the default run is byte-for-byte
      // the pre-audit behavior (hard requirement, issue #367).
      expect(ocrCalls).toBe(2)
      expect(status.stores['superindo']!.audit).toBeUndefined()
      expect(reported).toHaveLength(1)
      expect(reported[0]!.perStore['superindo']!.audit).toBeUndefined()
    } finally {
      restoreAudit()
    }
  })

  it('runs the shadow diff on every fresh page when RUMAQ_OCR_AUDIT=all and rides the report (issue #367)', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const fetchMock = await twoFreshPagesFetch()
    let ocrCalls = 0
    const ocrClient = fakeChatClient((request) => {
      ocrCalls++
      if (request.model === 'google/gemini-3.7-flash') {
        // The shadow model: same name (matches), misread price, identical
        // original — one disagreement per sampled page.
        return {
          text: JSON.stringify([{ ...primaryOcrItems[0], price: 17500 }]),
        }
      }
      return JSON.stringify(primaryOcrItems)
    })
    const { reported, posted, publishFetch } = makeReportCapture()
    const restoreAudit = scrubAuditEnv()
    process.env.RUMAQ_OCR_AUDIT = 'all'
    process.env.RUMAQ_OCR_AUDIT_MODEL = 'google/gemini-3.7-flash'
    try {
      const status = await Effect.runPromise(
        runPipeline(
          scopedOptions(stateDir, ['superindo', 'astro'], {
            dryRun: false,
            fetch: fetchMock,
            ocrClient,
            publishFetch,
            ingestUrl: 'https://api.example.com/api/internal/ingest/prices',
            ingestSecret: 's3cret',
          })
        )
      )
      // Two primary + two shadow calls — the shadow rides the SAME injected
      // client but the DIFFERENT model named by RUMAQ_OCR_AUDIT_MODEL.
      expect(ocrCalls).toBe(4)
      const audit = status.stores['superindo']!.audit!
      expect(audit.sampledPages).toBe(2)
      expect(audit.nameAgreePct).toBe(100)
      expect(audit.priceAgreePct).toBe(0)
      expect(audit.originalAgreePct).toBe(100)
      expect(audit.promoAgreePct).toBe(100)
      expect(audit.disagreements).toHaveLength(2)
      expect(audit.disagreements[0]).toMatchObject({
        field: 'price',
        primary: '17000',
        shadow: '17500',
      })
      // The report copy carries the same object (strict schema in the
      // capture accepted it — the no-drift proof).
      expect(reported[0]!.perStore['superindo']!.audit).toEqual(audit)
      // The payload carries the PRIMARY extraction only — the sanitized
      // originalPrice rides, the shadow's misread price never does.
      const item = posted[0]!.items.find((entry) => entry.rawName === 'Gula Pasir')!
      expect(item.price).toBe(17000)
      expect(item.memberPrice).toBe(16500)
      expect(item.originalPrice).toBe(25000)
    } finally {
      restoreAudit()
    }
  })

  it('keeps the store green when the shadow model fails and reports no audit (issue #367)', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const fetchMock = await twoFreshPagesFetch()
    let ocrCalls = 0
    const ocrClient = fakeChatClient((request) => {
      ocrCalls++
      if (request.model === 'google/gemini-3.7-flash') {
        throw new Error('503 UNAVAILABLE')
      }
      return JSON.stringify(primaryOcrItems)
    })
    const { reported, publishFetch } = makeReportCapture()
    const restoreAudit = scrubAuditEnv()
    process.env.RUMAQ_OCR_AUDIT = 'all'
    process.env.RUMAQ_OCR_AUDIT_MODEL = 'google/gemini-3.7-flash'
    try {
      const status = await Effect.runPromise(
        runPipeline(
          scopedOptions(stateDir, ['superindo', 'astro'], {
            dryRun: false,
            fetch: fetchMock,
            ocrClient,
            publishFetch,
            ingestUrl: 'https://api.example.com/api/internal/ingest/prices',
            ingestSecret: 's3cret',
          })
        )
      )
      // Two primary + two shadow samples, each retried ONCE on the 503
      // (issue #373 review item 3: a transient failure must not silently lose
      // the sample) = 6 calls. The primary model never saw the 503, and the
      // store's outcome is untouched.
      expect(ocrCalls).toBe(6)
      expect(status.stage).toBe('done')
      expect(reported[0]!.status).toBe('success')
      expect(reported[0]!.perStore['superindo']!.audit).toBeUndefined()
      expect(reported[0]!.perStore['superindo']!.error).toBeUndefined()
    } finally {
      restoreAudit()
    }
  })

  it('samples 1-in-N fresh pages when RUMAQ_OCR_AUDIT=sample:N (issue #367)', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const fetchMock = await twoFreshPagesFetch()
    let ocrCalls = 0
    const ocrClient = fakeChatClient(() => {
      ocrCalls++
      return JSON.stringify(primaryOcrItems)
    })
    const restoreAudit = scrubAuditEnv()
    process.env.RUMAQ_OCR_AUDIT = 'sample:2'
    try {
      const status = await Effect.runPromise(
        runPipeline(
          scopedOptions(stateDir, ['superindo'], {
            dryRun: true,
            fetch: fetchMock,
            ocrClient,
          })
        )
      )
      // Two fresh pages, page 0 sampled only (positional 1-in-2): 2 primary
      // + 1 shadow call.
      expect(ocrCalls).toBe(3)
      expect(status.stores['superindo']!.audit!.sampledPages).toBe(1)
    } finally {
      restoreAudit()
    }
  })
})

// OCR QA 2026-11-18 (QA-05, issue #160): per-page recall accounting + the ONE
// enumeration second pass. The pass-1 reply is the QA-05 failure shape — the
// model merged three size tiles into one item whose promo text still carries
// the two other printed prices, so the page's OCR output shows 4 distinct
// printed prices while only 2 items were emitted (shortfall 2 = the trigger).
describe('per-page recall accounting + density-triggered second pass (QA-05, issue #160)', () => {
  function scrubAuditEnv(): () => void {
    const names = ['RUMAQ_OCR_AUDIT', 'RUMAQ_OCR_AUDIT_MODEL']
    const previous = names.map((name) => process.env[name])
    for (const name of names) delete process.env[name]
    return () => {
      names.forEach((name, index) => {
        if (previous[index] === undefined) delete process.env[name]
        else process.env[name] = previous[index]!
      })
    }
  }

  async function twoFreshPagesFetch(): Promise<(url: string) => Promise<Response>> {
    const katalogHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/katalog-super-hemat.html'),
      'utf8'
    )
    const koranHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/promo-koran.html'),
      'utf8'
    )
    const jpegA = fakeJpegBytes()
    const jpegB = (() => {
      const bytes = fakeJpegBytes()
      bytes.fill(0xdd, 29)
      return bytes
    })()
    const seenUrls = new Map<string, Uint8Array<ArrayBuffer>>()
    return async (url: string): Promise<Response> => {
      if (url.includes('katalog-super-hemat')) return new Response(katalogHtml, { status: 200 })
      if (url.includes('promo-koran')) return new Response(koranHtml, { status: 200 })
      if (!seenUrls.has(url)) seenUrls.set(url, seenUrls.size === 0 ? jpegA : jpegB)
      return new Response(seenUrls.get(url)!, {
        status: 200,
        headers: { 'content-type': 'image/jpeg' },
      })
    }
  }

  // The merged shape: ONE item for what the page printed as three priced
  // tiles — the promo text still quotes the two sibling prices, which is what
  // makes tilesVisible (4) exceed emitted items (2).
  const pass1Reply = JSON.stringify([
    {
      name: 'Mamy Poko Pants',
      brand: 'MamyPoko',
      unit: 'S38/M32/XL24',
      price: 56900,
      priceText: 'Rp 56.900',
      memberPrice: null,
      originalPrice: null,
      promo: ['M32 46.900', 'XL24 61.900'],
      period: null,
    },
    {
      name: 'Gula Pasir',
      brand: null,
      unit: '1 kg',
      price: 17000,
      priceText: 'Rp 17.000',
      memberPrice: null,
      originalPrice: null,
      promo: null,
      period: null,
    },
  ])

  // The recovered tiles: the same page read again with the enumerate variant
  // splits the merged tile. The first entry is the pass-1 merged item AGAIN
  // (same normalized name+price) — the reconciliation must drop it.
  const enumerateReply = JSON.stringify([
    {
      name: 'Mamy Poko Pants',
      brand: 'MamyPoko',
      unit: 'S38/M32/XL24',
      price: 56900,
      priceText: 'Rp 56.900',
      memberPrice: null,
      originalPrice: null,
      promo: ['M32 46.900', 'XL24 61.900'],
      period: null,
    },
    { name: 'Mamy Poko Pants M32', brand: null, unit: 'M32', price: 46900, priceText: 'Rp 46.900' },
    {
      name: 'Mamy Poko Pants XL24',
      brand: null,
      unit: 'XL24',
      price: 61900,
      priceText: 'Rp 61.900',
    },
  ])

  it('runs ONE enumerate second pass per shortfall page, reconciles it, and records the accounting', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const fetchMock = await twoFreshPagesFetch()
    const ocrClient = fakeChatClient((request) => {
      if (request.text.includes('DENSE-PAGE ENUMERATION PASS')) return enumerateReply
      return pass1Reply
    })
    const { reported, posted, publishFetch } = makeReportCapture()
    const restoreAudit = scrubAuditEnv()
    try {
      const status = await Effect.runPromise(
        runPipeline(
          scopedOptions(stateDir, ['superindo'], {
            dryRun: false,
            fetch: fetchMock,
            ocrClient,
            publishFetch,
          })
        )
      )
      const calls = ocrClient.calls
      // Two pages, each spent its ONE second pass: 2 standard + 2 enumerate.
      expect(calls).toHaveLength(4)
      expect(calls.filter(({ text }) => text.includes('DENSE-PAGE ENUMERATION PASS'))).toHaveLength(
        2
      )
      // Every enumerate call still carries the shipped prompt body.
      for (const call of calls) expect(call.text).toContain('Return ONLY a valid JSON array')

      const recall = status.stores['superindo']!.recall!
      expect(recall.secondPasses).toBe(2)
      expect(recall.pages).toHaveLength(2)
      expect(recall.tilesVisible).toBe(8)
      // The merged tile dedupes (same name+price), the two split tiles join:
      // 4 products per page, 8 total — one tile never counted twice.
      expect(recall.tilesExtracted).toBe(8)
      expect(recall.tilesUnextracted).toBe(0)
      expect(status.stores['superindo']!.itemsRejected).toBe(0)
      // No rejects at all: the histogram block stays absent and the monitor
      // renders its all-zero default.
      expect(status.stores['superindo']!.rejects).toBeUndefined()

      // The payload carries the recovered tiles, once per page — the
      // reconciled batch was written to the outbox once per page and (a
      // successful publish retires it) then consumed as exactly these rows.
      const m32 = posted[0]!.items.filter((entry) => entry.rawName === 'Mamy Poko Pants M32')
      expect(m32).toHaveLength(2)
      expect(m32[0]!.price).toBe(46900)

      // status.json-only: the recall block never reaches the strict report.
      expect(reported[0]!.perStore['superindo']).not.toHaveProperty('recall')
    } finally {
      restoreAudit()
    }
  })

  it('the claimed residual keeps a merged-tile gap out of itemsRejected; the record keeps the raw gap', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const fetchMock = await twoFreshPagesFetch()
    // The enumerate pass recovers nothing new (both replies are duplicates of
    // the pass-1 items): per page the RAW gap is visible 4, extracted 2,
    // rejected 0 → 2 shortfall tiles. The PUBLISHED residual is claimed-based
    // (thermos A1): the merged item's promo quotes the sibling prices it
    // swallowed, so nothing is unclaimed — no phantom tile_unextracted is
    // fabricated into the contract-surface itemsRejected; the raw gap stays
    // in the recall record, and the second pass stays raw-triggered.
    const ocrClient = fakeChatClient((request) => {
      if (request.text.includes('DENSE-PAGE ENUMERATION PASS')) return pass1Reply
      return pass1Reply
    })
    const { reported, publishFetch } = makeReportCapture()
    const restoreAudit = scrubAuditEnv()
    try {
      const status = await Effect.runPromise(
        runPipeline(
          scopedOptions(stateDir, ['superindo'], {
            dryRun: false,
            fetch: fetchMock,
            ocrClient,
            publishFetch,
          })
        )
      )
      const store = status.stores['superindo']!
      expect(store.recall!.secondPasses).toBe(2)
      // The record's RAW gap: 2 per page (visible 4 vs extracted 2).
      expect(store.recall!.tilesUnextracted).toBe(4)
      expect(store.recall!.pages[0]).toMatchObject({ tilesVisible: 4, tilesExtracted: 2 })
      // The published residual is claimed-based: NO phantom reject anywhere.
      expect(store.itemsRejected).toBe(0)
      expect(store.rejects).toBeUndefined()
      expect(store.rejectedItems).toBeUndefined()
      // The report still validates: itemsRejected is additive contract
      // surface, the histogram block stays status.json-only.
      expect(reported[0]!.perStore['superindo']!.itemsRejected).toBe(0)
      expect(reported[0]!.perStore['superindo']).not.toHaveProperty('recall')
      expect(reported[0]!.perStore['superindo']).not.toHaveProperty('rejects')
    } finally {
      restoreAudit()
    }
  })

  it('a healthy page spends no second pass — one OCR call per fresh page', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const fetchMock = await twoFreshPagesFetch()
    const ocrClient = fakeChatClient((request) => {
      expect(request.text.includes('DENSE-PAGE ENUMERATION PASS')).toBe(false)
      return JSON.stringify([
        {
          name: 'Gula Pasir',
          brand: null,
          unit: '1 kg',
          price: 17000,
          priceText: 'Rp 17.000',
          memberPrice: null,
          originalPrice: null,
          promo: null,
          period: null,
        },
      ])
    })
    const { publishFetch } = makeReportCapture()
    const restoreAudit = scrubAuditEnv()
    try {
      const status = await Effect.runPromise(
        runPipeline(
          scopedOptions(stateDir, ['superindo'], {
            dryRun: true,
            fetch: fetchMock,
            ocrClient,
            publishFetch,
          })
        )
      )
      // Two fresh pages, one call each — no shortfall, no paid second pass.
      expect(ocrClient.calls).toHaveLength(2)
      const recall = status.stores['superindo']!.recall!
      expect(recall.secondPasses).toBe(0)
      expect(recall.tilesVisible).toBe(2)
      expect(recall.tilesExtracted).toBe(2)
      expect(recall.tilesUnextracted).toBe(0)
    } finally {
      restoreAudit()
    }
  })
})

// Issue #373 review items 1, 3 and 4, end to end: the run's status.json now
// records the effective AI config, the per-store monitoring block (full reject
// histogram + quality + audit health) and banner rows are rejected instead of
// publishing. One run, one file, every claim checked against disk and payload.

// F8 (OCR QA 2026-11-18): the same leaflet re-served re-encoded — the bytes
// (and the MD5 novelty key) change, the picture does not — must be skipped
// with a recorded `perceptual_duplication` reason instead of re-OCR'd (the
// JAWA-1 double-OCR night). The pipeline-level wiring this pins: the hash is
// computed at download/persist time, recorded into state.json ONLY at the
// successful OCR checkpoint, and the classify clock is the run's own `now`.
describe('perceptual novelty fallback (F8)', () => {
  it('skips a re-encoded same-picture page and records the hash at the OCR checkpoint', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const katalogHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/katalog-super-hemat.html'),
      'utf8'
    )
    const koranHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/promo-koran.html'),
      'utf8'
    )
    // Two distinct pages, each downloaded once per run in a stable
    // first-seen order (the fixtures' discovery order is deterministic); run
    // 2 re-serves each one re-encoded — new bytes, same picture.
    const originalA = leafletJpeg({ seed: 42, quality: 90 })
    const originalB = leafletJpeg({ seed: 7, quality: 90 })
    const reencodedA = leafletJpeg({ seed: 42, quality: 60 })
    const reencodedB = leafletJpeg({ seed: 7, quality: 60 })
    expect(md5Hash(originalA)).not.toBe(md5Hash(reencodedA))
    const makeFetch = (reencoded: boolean) => {
      const seen = new Map<string, Uint8Array<ArrayBuffer>>()
      return async (url: string): Promise<Response> => {
        if (url.includes('katalog-super-hemat')) return new Response(katalogHtml, { status: 200 })
        if (url.includes('promo-koran')) return new Response(koranHtml, { status: 200 })
        if (!seen.has(url)) {
          const first = seen.size === 0
          seen.set(
            url,
            reencoded ? (first ? reencodedA : reencodedB) : first ? originalA : originalB
          )
        }
        return new Response(seen.get(url)!, {
          status: 200,
          headers: { 'content-type': 'image/jpeg' },
        })
      }
    }

    // Run 1: both pages are new and OCR'd; the perceptual hashes land in
    // state.json at the same checkpoint as the md5s.
    const ocrRun1 = fakeChatClient(() => JSON.stringify(ocrItems))
    await Effect.runPromise(
      runPipeline(
        scopedOptions(stateDir, ['superindo'], {
          dryRun: true,
          fetch: makeFetch(false),
          ocrClient: ocrRun1,
        })
      )
    )
    expect(ocrRun1.calls.length).toBe(2) // two distinct pages, one OCR each
    const state1 = JSON.parse(
      await readFile(path.join(stateDir, 'superindo', 'state.json'), 'utf8')
    ) as {
      processed: string[]
      perceptual?: { md5: string; phash: string; width: number; height: number }[]
    }
    expect(state1.processed).toHaveLength(2)
    expect(state1.perceptual).toHaveLength(2)
    // Recorded beside the file hash, for the same md5s, with dimensions.
    expect(state1.perceptual!.map((entry) => entry.md5).sort()).toEqual(
      [...state1.processed].sort()
    )
    expect(state1.perceptual![0]!.phash).toHaveLength(64)
    expect(state1.perceptual![0]!.width).toBe(1080)
    expect(state1.perceptual![0]!.height).toBe(1527)

    // Run 2: same URLs, re-encoded bytes — the file-hash gate sees all-new
    // content, the perceptual fallback sees the same pictures.
    const ocrRun2 = fakeChatClient(() => JSON.stringify(ocrItems))
    const status2 = await Effect.runPromise(
      runPipeline(
        scopedOptions(stateDir, ['superindo'], {
          dryRun: true,
          fetch: makeFetch(true),
          ocrClient: ocrRun2,
        })
      )
    )
    const entry = status2.stores['superindo']!
    expect(entry.newImages).toBe(0)
    expect(entry.existingImages).toBe(0) // NOT an md5 match — the F8 premise
    expect(entry.skipped).toBeGreaterThan(0)
    expect(ocrRun2.calls.length).toBe(0) // zero re-OCR spend
    // The run outcome is the classified quiet day, not a healthy-looking zero:
    // nothing extracted, nothing newly staged.
    expect(entry.itemsExtracted).toBe(0)
    // B2 (thermos review): the skip is NEVER silent — the store's warnings
    // (status.json AND the run report's additive field) carry the
    // perceptual-duplication summary, so a price-text-only refresh riding
    // the skip is detectable instead of reading as a quiet zero. Both skips
    // (one per distinct re-encoded page) fold into ONE bounded line.
    const phashWarning = entry.warnings?.find((w) => w.startsWith('perceptual_duplication'))
    expect(phashWarning).toContain('2 page(s) skipped')
    expect(phashWarning).toContain('7-day window')
    expect(phashWarning!.length).toBeLessThanOrEqual(500) // contract warning cap
  })
})

// #192 review residual: the warning line embeds up to three URL basenames —
// the line's only unbounded part. An over-cap warning would 400 the run
// report at the strict ingest (the POST failure disappears into
// Effect.ignore — a silently lost report), so every basename is clamped to
// the line's measured name budget and the composed line can never exceed the
// contract's 500-char warning cap regardless of name length.
describe('perceptual skip warning line — basename clamp (#192 review residual)', () => {
  const matchedReason =
    'perceptual_duplication: same picture as processed deadbeefdeadbeefdeadbeefdeadbeef ' +
    '(hamming 2/8, new phash aa…, stored bb…)'

  it('keeps normal basenames byte-identical to the pre-clamp line', () => {
    expect(
      perceptualSkipWarning(
        [
          {
            imageUrl: 'https://www.superindo.co.id/images/katalog/HEMAT_E_20_DKI.jpg',
            reason: matchedReason,
          },
        ],
        7
      )
    ).toBe(
      'perceptual_duplication: 1 page(s) skipped — same picture as an image processed within ' +
        'the 7-day window (first match: processed md5 deadbeef…; files: HEMAT_E_20_DKI.jpg). ' +
        'A price-text-only refresh is perceptually identical and is NOT re-OCR’d during the ' +
        'window (owner-accepted trade-off).'
    )
  })

  it('clamps pathologically long basenames so the composed line never exceeds the cap', () => {
    const long = 'x'.repeat(2000)
    const skips = [0, 1, 2].map((i) => ({
      imageUrl: `https://www.superindo.co.id/images/katalog/${long}-${i}.jpg`,
      reason: matchedReason,
    }))
    const line = perceptualSkipWarning(skips, 7)
    // The contract caps each warning at 500 chars — an over-cap line 400s
    // the whole report.
    expect(line.length).toBeLessThanOrEqual(500)
    expect(line).toContain('3 page(s) skipped')
    expect(line).toContain('7-day window')
    expect(line).toContain('processed md5 deadbeef…')
    // Each name rides as its clamped prefix — recognizable, never the full
    // 2000-char basename.
    expect(line).toContain('x'.repeat(50))
    expect(line).not.toContain('x'.repeat(76))
    expect(line).not.toContain(long)
  })

  it('a reason without a matched md5 renders no names at all', () => {
    const line = perceptualSkipWarning(
      [{ imageUrl: `https://host/${'y'.repeat(2000)}.jpg`, reason: 'perceptual_duplication' }],
      7
    )
    expect(line.length).toBeLessThanOrEqual(500)
    expect(line).toContain('1 page(s) skipped')
    // No matched md5 → no "files:" part and no basename anywhere.
    expect(line).not.toContain('files:')
    expect(line).not.toContain('y'.repeat(50))
    expect(line).toContain('7-day window. A price-text-only refresh')
  })
})

describe('status ai + monitoring block (issue #373 review items 1, 3 and 4)', () => {
  function scrubMonitoringEnv(): () => void {
    const names = ['RUMAQ_OCR_AUDIT', 'RUMAQ_OCR_AUDIT_MODEL', 'RUMAQ_OCR_AUDIT_MAX_SAMPLES']
    const previous = names.map((name) => process.env[name])
    for (const name of names) delete process.env[name]
    return () => {
      names.forEach((name, i) => {
        if (previous[i] !== undefined) process.env[name] = previous[i]!
        else delete process.env[name]
      })
    }
  }

  it('records ai + monitoring, counts banner_like, and never publishes a banner row', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const katalogHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/katalog-super-hemat.html'),
      'utf8'
    )
    const koranHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/promo-koran.html'),
      'utf8'
    )
    // The fixtures discover 12 page URLs; two DISTINCT image hashes keep the
    // novelty gate from collapsing them all into one (the rest are in-run
    // duplicates) — the same two-fresh-page shape the audit scenarios ride.
    const jpegA = fakeJpegBytes()
    const jpegB = (() => {
      const bytes = fakeJpegBytes()
      bytes.fill(0xdd, 29)
      return bytes
    })()
    const seen = new Map<string, Uint8Array<ArrayBuffer>>()
    const fetchMock = async (url: string): Promise<Response> => {
      if (url.includes('katalog-super-hemat')) return new Response(katalogHtml, { status: 200 })
      if (url.includes('promo-koran')) return new Response(koranHtml, { status: 200 })
      if (!seen.has(url)) seen.set(url, seen.size === 0 ? jpegA : jpegB)
      return new Response(seen.get(url)!, {
        status: 200,
        headers: { 'content-type': 'image/jpeg' },
      })
    }
    const pageItems = [
      // One real product…
      {
        name: 'Gula Pasir',
        brand: 'Gulaku',
        unit: '1 kg',
        price: 17000,
        promo: ['MAX 1'],
        period: '22 - 28 Okt 2026',
      },
      // …and the banner shapes the prompt still emits as items.
      { name: 'All Variant 380g', unit: '380 g', price: 169900 },
      { name: 'PediaSure Coklat, Madu, Vanilla 380gr', price: 169900 },
      { name: 'Tanpa Harga 1 kg', unit: '1 kg', price: null },
    ]
    const ocrClient = fakeChatClient((request) => {
      if (request.model === 'google/gemini-3.7-flash') {
        // The shadow sample: same name, misread price → one diff.
        return {
          text: JSON.stringify([{ name: 'Gula Pasir', price: 17500, promo: ['MAX 1'] }]),
        }
      }
      return JSON.stringify(pageItems)
    })
    const { posted, publishFetch } = makeReportCapture()
    const restoreEnv = scrubMonitoringEnv()
    process.env.RUMAQ_OCR_AUDIT = 'all'
    // A cross-model audit names its shadow explicitly now that the fallback
    // chain (whose second rung used to be the default) is retired.
    process.env.RUMAQ_OCR_AUDIT_MODEL = 'google/gemini-3.7-flash'
    try {
      const status = await Effect.runPromise(
        runPipeline(
          scopedOptions(stateDir, ['superindo'], {
            dryRun: false,
            fetch: fetchMock,
            ocrClient,
            publishFetch,
            ingestUrl: 'https://api.example.com/api/internal/ingest/prices',
            ingestSecret: 's3cret',
          })
        )
      )

      // --- item 1: the effective AI config -----------------------------------
      expect(status.ai.ocr).toMatchObject({
        promptId: OCR_PROMPT_ID,
        promptHash: OCR_PROMPT_HASH,
        model: 'google/gemini-3.8-flash',
        temperature: 0,
        seed: 42,
        responseSchema: false,
        retries: 2,
      })
      expect(status.ai.ocr.model).toBe('google/gemini-3.8-flash')
      expect(status.ai.verifier.temperature).toBe(0)
      expect(status.ai.verifier.seed).toBe(42)

      // --- item 4: the monitoring block -------------------------------------
      const monitoring = status.monitoring!
      // QA-08: the scoped run's store plus the dormant grosir row (this
      // file pins site mode, so grosir is the configured-out store).
      expect(Object.keys(monitoring.stores)).toEqual(['superindo', 'lotte-grosir'])
      expect(monitoring.stores['lotte-grosir']!.runState).toBe('dormant')
      const store = monitoring.stores['superindo']!
      // 12 page URLs discovered across the two fixtures; two DISTINCT images
      // survive novelty and are each OCR'd once.
      expect(store.pages).toEqual({ found: 12, ocr: 2, failed: 0 })
      // 4 raw items per page × 2 pages: 2 accepted (the real product, one per
      // page), 6 rejected.
      expect(store.items).toEqual({ extracted: 8, accepted: 2, rejected: 6, rejectRate: 0.75 })
      expect(store.rejects).toEqual({
        name_too_short: 0,
        price_missing: 2,
        price_invalid: 0,
        banner_like: 4,
        price_text_mismatch: 0,
        bblm_tier_pricing: 0,
        member_pair_missing: 0,
        price_date_mismatch: 0,
        tile_unextracted: 0,
        other: 0,
      })
      // Both accepted rows are the same product → one normalized duplicate group.
      // unitTotals is the C-3 seam audit — present (zeroed) on every store.
      expect(store.quality).toEqual({
        unitMissing: 0,
        brandMissing: 0,
        promoMissing: 0,
        duplicateGroups: 1,
        duplicateEntries: 2,
        medianPrice: 17000,
        unitTotals: { adjusted: 0, guardNulls: 0, sample: [] },
      })
      // --- item 3: audit health is counted, not swallowed -------------------
      // One diff per sampled page (the shadow's misread price) — 2 samples,
      // 2 diffs, 0 failures: the honest counter the #367 report never had.
      expect(store.audit).toEqual({ sampled: 2, failed: 0, diffs: 2 })
      expect(monitoring.audit).toEqual({ sampled: 2, failed: 0, diffs: 2 })

      // --- item 4: failure code + published-per-success ---------------------
      expect(monitoring.failure).toBeNull()
      expect(monitoring.publish.staged).toBe(2)
      expect(monitoring.publish.accepted).toBe(2)
      expect(monitoring.publish.perSuccess).toBe(2)

      // --- the same block is on disk, and no banner row published -----------
      const onDisk = JSON.parse(
        await readFile(path.join(stateDir, 'status.json'), 'utf8')
      ) as PipelineStatus
      expect(onDisk.ai).toEqual(status.ai)
      expect(onDisk.monitoring).toEqual(monitoring)
      expect(posted).toHaveLength(1)
      expect(posted[0]!.items.map((item) => item.rawName)).toEqual(['Gula Pasir', 'Gula Pasir'])
    } finally {
      restoreEnv()
    }
  })
})

// QA-01/QA-04 (2026-11-18 OCR QA, #160): the price-semantics gates wired into
// the run — the validation-time rejects (price_date_mismatch,
// member_pair_missing), the member-only flag counter, and the payload-side
// branch substitution, over the same injected flow as the banner test above.
describe('price semantics gates (QA-01/QA-04, 2026-11-18 OCR QA)', () => {
  it('rejects the off-day flash tile and the unpaired badge tile, flags the member-only one, substitutes the covering branch', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const katalogHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/katalog-super-hemat.html'),
      'utf8'
    )
    const koranHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/promo-koran.html'),
      'utf8'
    )
    const jpegA = fakeJpegBytes()
    const jpegB = (() => {
      const bytes = fakeJpegBytes()
      bytes.fill(0xdd, 29) // Distinct bytes: two fresh pages, not one in-run duplicate.
      return bytes
    })()
    const seen = new Map<string, Uint8Array<ArrayBuffer>>()
    const fetchMock = async (url: string): Promise<Response> => {
      if (url.includes('katalog-super-hemat')) return new Response(katalogHtml, { status: 200 })
      if (url.includes('promo-koran')) return new Response(koranHtml, { status: 200 })
      if (!seen.has(url)) seen.set(url, seen.size === 0 ? jpegA : jpegB)
      return new Response(seen.get(url)!, {
        status: 200,
        headers: { 'content-type': 'image/jpeg' },
      })
    }
    // The run's observation date is 2026-10-24 (scopedOptions' clock): the
    // flash tile prices 25 OKT only — an off day for this run; the Rendang
    // tile's dated branch covers 24 OKT and takes over in the payload.
    const pageItems = [
      // QA-01 reject: the only price is a one-day price for another day.
      { name: 'Jeruk Shantang', price: 3490, promo: ['PROMO 1 HARI! 25 OKTOBER'] },
      // QA-04 reject: two printed prices, badge unbound, memberPrice null.
      {
        name: 'FRENZY Kotak makan 12 set',
        price: 71900,
        originalPrice: 127990,
        memberPrice: null,
        promo: ['HiCard Special Price'],
      },
      // QA-04 flag: a lone member price under the badge — publishes as the
      // contract's member-only representation and is counted.
      {
        name: 'KAPAL API Coffee special bubuk',
        price: 20490,
        memberPrice: null,
        promo: ['HiCard Special Price'],
      },
      // QA-04 pair: the correct shelf/member pair rides untouched.
      { name: 'AJINOMOTO Chicken gyoza 600gr', price: 99900, memberPrice: 97900 },
      // QA-01 substitution: the flash chip misses the observation day, the
      // dated branch covers it → the payload publishes 15.990.
      {
        name: 'Daging Rendang Spesial',
        price: 15590,
        promo: ['PROMO 1 HARI! 25 OKTOBER', 'HARGA PROMO 24, 26 & 27 OKT 15.990'],
      },
    ]
    const ocrClient = fakeChatClient(() => JSON.stringify(pageItems))
    const { posted, reported, publishFetch } = makeReportCapture()
    const status = await Effect.runPromise(
      runPipeline(
        scopedOptions(stateDir, ['superindo'], {
          dryRun: false,
          fetch: fetchMock,
          ocrClient,
          publishFetch,
          ingestUrl: 'https://api.example.com/api/internal/ingest/prices',
          ingestSecret: 's3cret',
        })
      )
    )
    const store = status.stores['superindo']!
    // Two fresh pages × the five items: 6 accepted, 4 rejected.
    expect(store.itemsExtracted).toBe(6)
    expect(store.itemsRejected).toBe(4)
    expect(store.rejects).toMatchObject({
      price_date_mismatch: 2,
      member_pair_missing: 2,
    })
    // The member-only rows published under the explicit representation AND
    // were flagged (one per page) — the substitution is not silent.
    expect(store.memberOnlyFlagged).toBe(2)
    // A1 (thermos review on this PR): the flag counter is status.json-only.
    // The strict run-report store schema is a strictObject without it, so the
    // report copy MUST have it stripped — otherwise the ingest 400s the
    // ENTIRE run report on the first flagged night and Effect.ignore swallows
    // the loss. The capture parses the report with the shared strict schema,
    // so a posted report here is itself the no-drift proof, and the per-store
    // entry must not carry the field.
    expect(reported).toHaveLength(1)
    const reportedStore = reported[0]!.perStore['superindo']!
    expect(reportedStore).not.toHaveProperty('memberOnlyFlagged')
    // The reject sample names the new reasons.
    const reasons = store.rejectedItems!.map((reject) => reject.reason)
    expect(reasons).toContain('price_date_mismatch')
    expect(reasons).toContain('member_pair_missing')
    // The payload carries only the healthy rows, with the covering branch's
    // price substituted in.
    expect(posted).toHaveLength(1)
    const items = posted[0]!.items
    expect(items.map((item) => item.rawName).sort()).toEqual([
      'AJINOMOTO Chicken gyoza 600gr',
      'AJINOMOTO Chicken gyoza 600gr',
      'Daging Rendang Spesial',
      'Daging Rendang Spesial',
      'KAPAL API Coffee special bubuk',
      'KAPAL API Coffee special bubuk',
    ])
    for (const item of items) {
      if (item.rawName === 'Daging Rendang Spesial') {
        expect(item.price).toBe(15990)
        expect(item.validFrom).toBe('2026-10-24')
        expect(item.validUntil).toBe('2026-10-27')
        expect(item.observedDate).toBe('2026-10-24')
      }
      if (item.rawName === 'KAPAL API Coffee special bubuk') {
        expect(item.price).toBe(20490)
        expect(item.memberPrice).toBeNull()
      }
      if (item.rawName === 'AJINOMOTO Chicken gyoza 600gr') {
        expect(item.price).toBe(99900)
        expect(item.memberPrice).toBe(97900)
      }
    }
  })
})

// Owner decision 2026-11-08: the run's AI spend is metered from OpenRouter's
// own usage block into status.json (the strict run-report schema has no usage
// block; a contract change is a separate PR). The accumulator is the status
// object's own field, so a failure after the calls must keep every count.
describe('AI usage accounting in status.json (owner decision 2026-11-08)', () => {
  it('records per-stage calls, tokens and cost for a successful run', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const katalogHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/katalog-super-hemat.html'),
      'utf8'
    )
    const koranHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/promo-koran.html'),
      'utf8'
    )
    const ocrUsage = { promptTokens: 1200, completionTokens: 300, cost: 0.00042 }
    const embedUsage = { promptTokens: 90, completionTokens: 0, cost: 0.000002 }
    const ocrClient = fakeChatClient(() => ({
      text: JSON.stringify(ocrItems),
      usage: ocrUsage,
    }))
    const embedClient = fakeEmbeddingClient((request) => ({
      vectors: request.input.map(() => [1, 0]),
      usage: embedUsage,
    }))
    const logs: string[] = []
    const status = await Effect.runPromise(
      runPipeline(
        scopedOptions(stateDir, ['superindo'], {
          dryRun: true,
          fetch: makeFetchMock(katalogHtml, koranHtml, fakeJpegBytes()),
          ocrClient,
          embedClient,
          log: (message) => logs.push(message),
        })
      )
    )
    const written = JSON.parse(await readFile(path.join(stateDir, 'status.json'), 'utf8')) as {
      ai: { usage: Record<string, { calls: number; tokensIn: number; cost: number }> }
    }
    expect(written.ai.usage['ocr']!.calls).toBe(ocrClient.calls.length)
    expect(written.ai.usage['ocr']!.calls).toBeGreaterThanOrEqual(1)
    expect(written.ai.usage['ocr']!.tokensIn).toBe(1200 * ocrClient.calls.length)
    expect(written.ai.usage['ocr']!.cost).toBeCloseTo(0.00042 * ocrClient.calls.length, 9)
    expect(written.ai.usage['embedding']!.calls).toBeGreaterThanOrEqual(1)
    expect(written.ai.usage['embedding']!.tokensIn).toBe(90 * written.ai.usage['embedding']!.calls)
    // The journal line is the operator's one-glance spend summary.
    expect(logs.some((line) => line.startsWith('[usage] ocr '))).toBe(true)
    // Issue #58 review (B3): a successful run's journal must never echo the
    // credential. The blocked-run test only covers the preflight path, so
    // without this a success-path `log(OPEN_ROUTER_KEY)` mutation survived.
    expect(logs.join('\n')).not.toContain(TEST_OPENROUTER_KEY)
    expect(logs.join('\n')).not.toContain('sk-or-')
    // The live object and the persisted file are the same numbers.
    expect(status.ai.usage.ocr.calls).toBe(written.ai.usage['ocr']!.calls)
  })

  // Issue #537: the decision classifier's spend used to be invisible — it ran
  // unconditionally and recorded nothing. It now lands in `ai.usage.decision`
  // on status.json AND on the run report, so a ~1,412-call night is a number
  // the backend can show.
  it("records the decision stage's spend on status.json and the run report (issue #537)", async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const katalogHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/katalog-super-hemat.html'),
      'utf8'
    )
    const koranHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/promo-koran.html'),
      'utf8'
    )
    const decisionUsage = { promptTokens: 348, completionTokens: 40, cost: 0.000014616 }
    let decisionCalls = 0
    const decisionClient: DecisionClient = {
      classify() {
        decisionCalls++
        return Effect.succeed({ choice: 'beras', confidence: 0.97, usage: decisionUsage })
      },
    }
    const { reported, publishFetch } = makeReportCapture()
    const status = await Effect.runPromise(
      runPipeline(
        scopedOptions(stateDir, ['superindo'], {
          dryRun: false,
          fetch: makeFetchMock(katalogHtml, koranHtml, fakeJpegBytes()),
          ocrClient: fakeChatClient(() => JSON.stringify(ocrItems)),
          decisionClient,
          researchClient: stubResearchClient,
          publishFetch,
          ingestUrl: 'https://api.example.com/api/internal/ingest/prices',
          ingestSecret: 's3cret',
        })
      )
    )
    // One billable call per distinct name, metered per stage.
    expect(decisionCalls).toBeGreaterThanOrEqual(1)
    expect(status.ai.usage.decision).toMatchObject({
      calls: decisionCalls,
      tokensIn: 348 * decisionCalls,
      tokensOut: 40 * decisionCalls,
      costMissing: 0,
    })
    expect(status.ai.usage.decision.cost).toBeCloseTo(0.000014616 * decisionCalls, 5)
    // The journal line names the stage too.
    expect(status.monitoring!.ai.usage.decision.calls).toBe(decisionCalls)

    // The report carries the SAME numbers, typed — this is the spend the
    // backend can now show. makeReportCapture already parsed it with
    // runReportSchema, so presence here also proves the contract accepts it.
    expect(reported).toHaveLength(1)
    const reportedUsage = reported[0]!.ai!.usage.decision
    expect(reportedUsage).toEqual(status.ai.usage.decision)
    expect(reported[0]!.ai!.usage.ocr.calls).toBeGreaterThanOrEqual(1)
    expect(reported[0]!.failures).toBeUndefined()
  })

  // Issue #83: a run report names the verifier prompt that produced its
  // decisions. makeReportCapture parses the posted body with the strict
  // vendored runReportSchema, so this is also the no-drift proof for the new
  // field — a shape the contract rejects fails here instead of 400ing on the
  // box. The identity is a BUILD fact (the module owns the template), so it is
  // sent on every live run, not only on nights that called the verifier.
  it('names the verifier prompt identity on the run report (issue #83)', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const katalogHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/katalog-super-hemat.html'),
      'utf8'
    )
    const koranHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/promo-koran.html'),
      'utf8'
    )
    const { reported, publishFetch } = makeReportCapture()
    await Effect.runPromise(
      runPipeline(
        scopedOptions(stateDir, ['superindo'], {
          dryRun: false,
          fetch: makeFetchMock(katalogHtml, koranHtml, fakeJpegBytes()),
          ocrClient: fakeChatClient(() => JSON.stringify(ocrItems)),
          publishFetch,
          ingestUrl: 'https://api.example.com/api/internal/ingest/prices',
          ingestSecret: 's3cret',
        })
      )
    )
    expect(reported).toHaveLength(1)
    expect(reported[0]!.ai!.verifierPrompt).toEqual({
      version: VERIFIER_PROMPT_VERSION,
      id: VERIFIER_PROMPT_ID,
      sha256: VERIFIER_PROMPT_HASH,
    })
    // Bare lowercase hex on the wire: the bench's `sha256:` display prefix is
    // stripped at the boundary, and the contract rejects it.
    expect(reported[0]!.ai!.verifierPrompt!.sha256).toMatch(/^[0-9a-f]{64}$/u)
  })

  it('keeps the counts already spent when the run fails mid-way', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const katalogHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/katalog-super-hemat.html'),
      'utf8'
    )
    const koranHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/promo-koran.html'),
      'utf8'
    )
    // OCR is billed, then the embedding sweep fails (a hard dependency of
    // matching): the run aborts after the paid reply — status.json must still
    // show that spend.
    const ocrClient = fakeChatClient(() => ({
      text: JSON.stringify(ocrItems),
      usage: { promptTokens: 700, completionTokens: 100, cost: 0.0002 },
    }))
    const embedClient = fakeEmbeddingClient(() => {
      throw new Error('socket hang up')
    })
    const exit = await Effect.runPromiseExit(
      runPipeline(
        scopedOptions(stateDir, ['superindo'], {
          dryRun: true,
          fetch: makeFetchMock(katalogHtml, koranHtml, fakeJpegBytes()),
          ocrClient,
          embedClient,
        })
      )
    )
    expect(exit._tag).toBe('Failure')
    const written = JSON.parse(await readFile(path.join(stateDir, 'status.json'), 'utf8')) as {
      ai: { usage: Record<string, { calls: number; tokensIn: number; cost: number }> }
      failure?: { message: string }
    }
    expect(written.failure).toBeDefined()
    expect(written.ai.usage['ocr']!.calls).toBe(1)
    expect(written.ai.usage['ocr']!.tokensIn).toBe(700)
    expect(written.ai.usage['ocr']!.cost).toBe(0.0002)
  })

  // Issue #159 red-proof: one store's ingest POST failing must not block the
  // other store's publish, must not retire the failing store's outbox, and
  // must land as a typed per-store outcome instead of a global abort.
  it("a store's publish failure strands only that store — the other store publishes and retires", async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const katalogHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/katalog-super-hemat.html'),
      'utf8'
    )
    const koranHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/promo-koran.html'),
      'utf8'
    )
    const jpeg = fakeJpegBytes()
    const fetchMock = makeFetchMock(katalogHtml, koranHtml, jpeg)
    // superindo scrapes fresh items; indomaret has a seeded pending line from
    // a previous run, so its phase has something to POST — and the ingest
    // refuses exactly that POST (anything not purely superindo's).
    const indomaretDir = path.join(stateDir, 'indomaret')
    await mkdir(indomaretDir, { recursive: true })
    await writeFile(
      path.join(indomaretDir, 'run-2026-10-23T23-00-05-000Z.jsonl'),
      JSON.stringify({
        storeSlug: 'indomaret',
        brochureUrl: 'https://www.indomaret.co.id/promosi/Legacy-Campaign',
        sourceUrl: 'https://www.indomaret.co.id/promosi/Legacy-Campaign',
        page: null,
        ocrModel: null,
        products: [
          {
            name: 'Legacy Product',
            brand: null,
            unit: null,
            price: 12000,
            memberPrice: null,
            originalPrice: null,
            promo: null,
            period: null,
            ocrRawPrice: '12000',
            imageSource: 'https://www.indomaret.co.id/promosi/Legacy-Campaign',
          },
        ],
        scrapedAt: '2026-10-23T23:00:05.000Z',
      }) + '\n',
      'utf8'
    )
    const posted: IngestPayloadV2[] = []
    const reported: RunReport[] = []
    const failingIndomaret = async (url: string, init?: RequestInit) => {
      if (url.includes('/api/internal/brochures/')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      if (url.endsWith('/api/internal/ingest/runs')) {
        reported.push(parse(runReportSchema, JSON.parse(init!.body as string)))
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      const payload = JSON.parse(init!.body as string) as IngestPayloadV2
      if (payload.items.every((item) => item.storeSlug === 'superindo')) {
        posted.push(payload)
        return new Response(JSON.stringify(receiptForPayload(payload)), { status: 200 })
      }
      return new Response('boom', { status: 500 })
    }

    const failure = await Effect.runPromiseExit(
      runPipeline(
        scopedOptions(stateDir, ['superindo', 'indomaret'], {
          dryRun: false,
          fetch: fetchMock,
          ocrClient: fakeChatClient(() => JSON.stringify(ocrItems)),
          publishFetch: failingIndomaret,
          ingestUrl: 'https://api.example.com/api/internal/ingest/prices',
          ingestSecret: 's3cret',
        })
      )
    )
    expect(failure._tag).toBe('Failure')
    const error = exitError(failure) as Error & { exitCode?: number }
    expect(error.exitCode).toBe(1)
    expect(error.message).toContain('indomaret')
    expect(error.message).toContain('publish failed')

    // superindo's phase went out (config order puts it first) and its outbox
    // retired; the failing store's POST never succeeded and its outbox stays.
    expect(posted).toHaveLength(1)
    expect(posted[0]!.items.length).toBeGreaterThan(0)
    expect(posted[0]!.items.every((item) => item.storeSlug === 'superindo')).toBe(true)
    expect(
      (await readdir(path.join(stateDir, 'superindo'))).filter((name) => name.startsWith('run-'))
    ).toEqual([])
    expect((await readdir(indomaretDir)).filter((name) => name.startsWith('run-'))).toHaveLength(1)

    // The typed per-store outcome, in status.json AND the report; the
    // run-level publish block carries only what actually landed.
    const statusFile = JSON.parse(await readFile(path.join(stateDir, 'status.json'), 'utf8'))
    expect(statusFile.stores['superindo'].publishOutcome).toMatchObject({
      mode: 'published',
      chunks: 1,
    })
    expect(statusFile.stores['indomaret'].publishOutcome).toMatchObject({ mode: 'failed' })
    expect(statusFile.stores['indomaret'].failure).toMatchObject({
      store: 'indomaret',
      code: 'publish_failed',
    })
    expect(statusFile.publish).toMatchObject({ mode: 'published' })
    expect(statusFile.publish.accepted).toBe(statusFile.stores['superindo'].publishOutcome.accepted)
    // The failing store's failure IS its publish phase (issue #159: the phase
    // runs at the completion boundary, not in the scrape loop), so the stage
    // says publish — the #106 scrape re-attribution is for failures recorded
    // while fetching.
    expect(statusFile.stage).toBe('publish')
    expect(reported[0]!.stage).toBe('publish')
    expect(reported[0]!.status).toBe('failed')
    expect(reported[0]!.failures).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ store: 'indomaret', code: 'publish_failed' }),
      ])
    )
    expect(reported[0]!.publish!.accepted).toBe(statusFile.publish.accepted)
  })

  it('publishes each store at its own completion boundary — one POST per store, one frozen index fetch', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const katalogHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/katalog-super-hemat.html'),
      'utf8'
    )
    const koranHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/promo-koran.html'),
      'utf8'
    )
    const astroHtml = await readFile(path.join(__dirname, 'fixtures/astro/category.html'), 'utf8')
    const jpeg = fakeJpegBytes()
    let astroFetched = false
    const fetchMock = async (url: string, init?: RequestInit): Promise<Response> => {
      if (url.includes('beras-lokal-5858')) {
        astroFetched = true
        return new Response(astroHtml, { status: 200 })
      }
      if (url.includes('astronauts.id')) {
        return new Response('<html><body></body></html>', { status: 200 })
      }
      return makeFetchMock(katalogHtml, koranHtml, jpeg)(url, init)
    }
    const posted: IngestPayloadV2[] = []
    const perStorePublish = async (url: string, init?: RequestInit) => {
      if (url.includes('/api/internal/brochures/') || url.endsWith('/api/internal/ingest/runs')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      const payload = JSON.parse(init!.body as string) as IngestPayloadV2
      posted.push(payload)
      return new Response(JSON.stringify(receiptForPayload(payload)), { status: 200 })
    }

    const status = await Effect.runPromise(
      runPipeline(
        scopedOptions(stateDir, ['superindo', 'astro'], {
          dryRun: false,
          fetch: fetchMock,
          ocrClient: fakeChatClient(() => JSON.stringify(ocrItems)),
          publishFetch: perStorePublish,
          ingestUrl: 'https://api.example.com/api/internal/ingest/prices',
          ingestSecret: 's3cret',
        })
      )
    )
    expect(status.stage).toBe('done')
    expect(astroFetched).toBe(true)

    // ONE frozen index snapshot for the whole run — fetched at run start and
    // recorded on status.json — then one POST per store, in completion order,
    // each declaring only its own store.
    expect(status.canonicalIndex).toMatchObject({ source: 'fetch' })
    expect(posted).toHaveLength(2)
    expect(posted[0]!.items.length).toBeGreaterThan(0)
    expect(posted[0]!.items.every((item) => item.storeSlug === 'superindo')).toBe(true)
    expect(posted[0]!.stores.map((store) => store.slug)).toEqual(['superindo'])
    expect(posted[1]!.items).toHaveLength(3)
    expect(posted[1]!.items.every((item) => item.storeSlug === 'astro')).toBe(true)
    expect(posted[1]!.stores.map((store) => store.slug)).toEqual(['astro'])

    // The run-level publish block is the merge of the per-store receipts;
    // both stores record their own outcome and both outboxes retired.
    const expectedAccepted = posted.reduce((total, payload) => total + payload.items.length, 0)
    expect(status.publish).toMatchObject({ mode: 'published', accepted: expectedAccepted })
    expect(status.publish!.products?.length).toBeGreaterThan(0)
    expect(status.stores['superindo']!.publishOutcome).toMatchObject({
      mode: 'published',
      chunks: 1,
    })
    expect(status.stores['astro']!.publishOutcome).toMatchObject({
      mode: 'published',
      accepted: 3,
      chunks: 1,
    })
    expect(
      (await readdir(path.join(stateDir, 'superindo'))).filter((name) => name.startsWith('run-'))
    ).toEqual([])
    expect(
      (await readdir(path.join(stateDir, 'astro'))).filter((name) => name.startsWith('run-'))
    ).toEqual([])
    // The match aggregate folds both phases' sweeps (astro's three items are
    // all new: solo; superindo's Gula Pasir founds its entry: solo too).
    expect(status.match).toMatchObject({ solo: 4, exact: 0 })
  })

  it('threads the verifier wall-clock budget as the verifier’s own spent ms, never the run age (issue #418, #159)', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const reportCapture = makeReportCapture()
    const { reported } = reportCapture
    // A two-store night whose FIRST store's phase publish burns 35 min of
    // fake wall clock strictly between the two phases' match stages (the
    // ingest POST is the one hook between them that no fetch budget owns);
    // the verifier itself spends none of it (its answers are instantaneous).
    // The run-level #418 wall-clock budget (30 m default) must therefore
    // still be intact for the second phase: threading it as the run's AGE
    // would compute 30 m − 35 m → 0 and silently flag the late store's pairs
    // instead of verifying them — the exact "flagged-for-review trending up"
    // regression #418's acceptance criteria forbid. The allowance is what is
    // LEFT of what the verifier itself spent across phases.
    let clockMs = Date.parse('2026-10-24T23:00:05Z')
    const BETWEEN_PHASES_MS = 35 * 60 * 1000
    let pricesPosts = 0
    const publishFetch = async (url: string, init?: RequestInit): Promise<Response> => {
      if (url.endsWith('/api/internal/ingest/prices')) {
        pricesPosts += 1
        // Superindo's phase POST: advance the clock before astro's phase runs.
        if (pricesPosts === 1) clockMs += BETWEEN_PHASES_MS
      }
      return reportCapture.publishFetch(url, init)
    }
    // Superindo's OCR item founds the run's first catalog entry ("Beras Setra
    // Ramos" — enough shared tokens with astro's item to pass the Jaccard
    // gate); astro's "Beras Setra Ramos Astro Goods" (same 5kg size, same
    // price) sits at cosine 0.7 from its [1, 0] vector — inside the
    // [0.55, 0.8) verifier band — so astro's pair rides the AI verifier at
    // the second phase.
    const superindoItems = [
      {
        name: 'Beras Setra Ramos',
        brand: null,
        unit: '5kg',
        price: 70840,
        promo: null,
        period: null,
      },
    ]
    const ocrClient = fakeChatClient(() => JSON.stringify(superindoItems))
    const embedClient = fakeEmbeddingClient((request) =>
      request.input.map((name) =>
        name === 'Beras Setra Ramos Astro Goods' ? [0.7, 0.714142842854285] : [1, 0]
      )
    )
    let verifierCalls = 0
    const verifyClient = fakeChatClient(() => {
      verifierCalls += 1
      return 'YES'
    })
    const katalogHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/katalog-super-hemat.html'),
      'utf8'
    )
    const koranHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/promo-koran.html'),
      'utf8'
    )
    const astroHtml = await readFile(path.join(__dirname, 'fixtures/astro/category.html'), 'utf8')
    const status = await Effect.runPromise(
      runPipeline(
        scopedOptions(stateDir, ['superindo', 'astro'], {
          dryRun: false,
          fetch: async (url, init) => {
            if (url.includes('beras-lokal-5858')) return new Response(astroHtml, { status: 200 })
            if (url.includes('astronauts.id')) {
              return new Response('<html><body></body></html>', { status: 200 })
            }
            return makeFetchMock(katalogHtml, koranHtml, fakeJpegBytes())(url, init)
          },
          ocrClient,
          embedClient,
          verifyClient,
          publishFetch,
          ingestUrl: 'https://api.example.com/api/internal/ingest/prices',
          ingestSecret: 's3cret',
          now: () => new Date(clockMs),
        })
      )
    )
    expect(status.stage).toBe('done')
    // The second store's held pair was verified, not degraded: the sweep's
    // own spent ms (≈0 here) is what the budget carries across phases.
    expect(status.match!.verifierPairs).toBeGreaterThan(0)
    expect(status.match!.verifierCalls).toBe(status.match!.verifierPairs)
    expect(status.match!.verifierBudgetExhausted).toBe(false)
    expect(verifierCalls).toBe(status.match!.verifierPairs)
    expect(reported[0]!.match!.verifierCalls).toBe(reported[0]!.match!.verifierPairs)
  })
})

// Issue #54: per-store and per-run fetch deadlines. The incident these cover
// is a store fetch looping past its budget (the 2026-11-08 alfamart
// ERR_PROXY_CONNECTION_FAILED night) while the run lock stayed held for 12 h.
// The assertions are on status.json + the payload file because those are the
// durable surfaces the monitor and the freshness gate read. Issue #104
// re-scoped the per-store budget to the fetch leg's accounted fetch work and
// added the 80 % warning; the upload/OCR separation is pinned here too.
describe('run deadlines (issues #54, #64, #104)', () => {
  async function readStatus(stateDir: string): Promise<PipelineStatus> {
    return JSON.parse(await readFile(path.join(stateDir, 'status.json'), 'utf8')) as PipelineStatus
  }

  async function readPayload(stateDir: string): Promise<IngestPayloadV2> {
    return JSON.parse(
      await readFile(path.join(stateDir, 'payload-2026-10-24T23-00-05-000Z.json'), 'utf8')
    ) as IngestPayloadV2
  }

  async function astroFixture(): Promise<string> {
    return readFile(path.join(__dirname, 'fixtures/astro/category.html'), 'utf8')
  }

  it('times out a hung browser store, closes it, and publishes the next store — the run continues', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const astroHtml = await astroFixture()
    const previousProxy = process.env.LOTTE_PROXY_URL
    delete process.env.LOTTE_PROXY_URL
    let browserClosed = false
    // Issue #64/#104: the per-store budget is measured on the store's
    // accounted fetch work, so a fake clock stepping past the 40 ms budget
    // while the navigation hangs is what a real hung fetch looks like to the
    // store loop.
    let atNow = Date.parse('2026-10-24T23:00:05Z')
    // A navigation that never settles: the pre-#54 shape of the incident.
    const hangingLauncher = {
      async launch() {
        return {
          async newPage() {
            return {
              goto: () => {
                atNow += 1_000
                return new Promise<void>(() => {})
              },
              waitFor: () => new Promise<void>(() => {}),
              content: async () => '',
              close: async () => {},
            }
          },
          async close() {
            browserClosed = true
          },
        }
      },
    }
    const fetchMock = async (url: string): Promise<Response> => {
      if (url.includes('beras-lokal-5858')) return new Response(astroHtml, { status: 200 })
      return new Response('<html><body></body></html>', { status: 200 })
    }
    const capture = makeReportCapture()
    try {
      const exit = await Effect.runPromiseExit(
        runPipeline(
          scopedOptions(stateDir, ['lotte-mart', 'astro'], {
            dryRun: false,
            launcher: hangingLauncher,
            fetch: fetchMock,
            publishFetch: capture.publishFetch,
            now: () => new Date(atNow),
            deadlines: { storeFetchTimeoutMs: 40, runDeadlineMs: 60_000 },
          })
        )
      )
      // The run is red because one store's fetch timed out, but the healthy
      // store's snapshot was published first (the per-store isolation rule).
      const failure = exitError(exit)
      expect(String(failure)).toContain('fetch timed out')
      const status = await readStatus(stateDir)
      // Issue #106: the red is the store's fetch leg, so the failing stage is
      // `scrape` — publish was reached (astro's snapshot went out) but it did
      // not fail there. status.json and the report agree.
      expect(status.stage).toBe('scrape')
      expect(status.deadlines!.hitAt).toBeUndefined()
      // Issue #64: a fetch timeout is its own outcome, not a deadline skip.
      expect(status.deadlines!.skippedStores).toEqual([])
      expect(status.deadlines!.fetchTimedOutStores).toEqual(['lotte-mart'])
      expect(status.stores['lotte-mart']!.failureClass).toBe('fetch timed out')
      expect(status.stores['lotte-mart']!.error).toMatch(/^fetch timed out:/)
      // Issue #537: the typed form of the same outcome.
      expect(status.stores['lotte-mart']!.failure).toMatchObject({
        store: 'lotte-mart',
        code: 'fetch_timed_out',
      })
      expect(status.stores['astro']!.failure).toBeUndefined()
      // The store died in its fetch leg: NO OCR page was attempted before the
      // budget aborted it. Assert the counter rather than ocrMs alone — an
      // in-flight OCR call also records ocrMs 0 while the fake clock is frozen.
      expect(status.stores['lotte-mart']!.timing).toBeDefined()
      expect(status.stores['lotte-mart']!.timing!.ocrMs).toBe(0)
      expect(status.stores['lotte-mart']!.pagesOcr).toBeUndefined()
      expect(browserClosed).toBe(true)
      // The next store ran after the timeout.
      expect(status.stores['astro']!.failureClass).toBeUndefined()
      expect(status.stores['astro']!.itemsExtracted).toBe(3)
      expect(status.monitoring!.stores['lotte-mart']!.failureClass).toBe('fetch timed out')
      // Issue #537: the report carries the class as a typed field now, next to
      // the free-text error — and must still validate (makeReportCapture
      // parses runReportSchema on every POST).
      expect(capture.reported).toHaveLength(1)
      expect(capture.reported[0]!.status).toBe('failed')
      // Issue #106: the monitor's "where did it fail" names the fetch leg, not
      // the publish stage the healthy store's snapshot was published in.
      expect(capture.reported[0]!.stage).toBe('scrape')
      expect(capture.reported[0]!.error).toContain('store fetch(es) timed out')
      expect(capture.reported[0]!.perStore['lotte-mart']!.error).toMatch(/^fetch timed out:/)
      expect(capture.reported[0]!.perStore['lotte-mart']!.failure).toMatchObject({
        store: 'lotte-mart',
        code: 'fetch_timed_out',
      })
      // The run-level summary mirrors it: a store failure owns no separate
      // store-less entry (the per-store object IS the failure).
      expect(capture.reported[0]!.failures).toMatchObject([
        { store: 'lotte-mart', code: 'fetch_timed_out' },
      ])
      expect(capture.posted[0]!.items.filter((item) => item.storeSlug === 'astro')).toHaveLength(3)
    } finally {
      if (previousProxy === undefined) delete process.env.LOTTE_PROXY_URL
      else process.env.LOTTE_PROXY_URL = previousProxy
      await rm(stateDir, { recursive: true, force: true })
    }
  })

  // The QA #103 shape (issue #106): ONE store, its fetch times out, ZERO items
  // are staged, so match/publish run over an empty payload — and the run is red
  // for the fetch leg. The monitor's "where did it fail" must say scrape: the
  // report used to say publish (the last stage reached), which blamed the
  // subsystem that did not fail.
  it('attributes a fetch-only, zero-item failure to the scrape stage (issue #106)', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const previousProxy = process.env.LOTTE_PROXY_URL
    delete process.env.LOTTE_PROXY_URL
    let atNow = Date.parse('2026-10-24T23:00:05Z')
    // lotte-mart is the browser store; a navigation that never settles is a
    // hung fetch, and the fake clock steps past the 40 ms budget while it hangs.
    const hangingLauncher = {
      async launch() {
        return {
          async newPage() {
            return {
              goto: () => {
                atNow += 1_000
                return new Promise<void>(() => {})
              },
              waitFor: () => new Promise<void>(() => {}),
              content: async () => '',
              close: async () => {},
            }
          },
          async close() {},
        }
      },
    }
    const capture = makeReportCapture()
    try {
      const exit = await Effect.runPromiseExit(
        runPipeline(
          scopedOptions(stateDir, ['lotte-mart'], {
            dryRun: false,
            launcher: hangingLauncher,
            fetch: async () => new Response('<html><body></body></html>', { status: 200 }),
            publishFetch: capture.publishFetch,
            now: () => new Date(atNow),
            deadlines: { storeFetchTimeoutMs: 40, runDeadlineMs: 60_000 },
          })
        )
      )
      expect(String(exitError(exit))).toContain('fetch timed out')
      const status = await readStatus(stateDir)
      // status.json and the report carry the SAME failing stage — scrape — so
      // the box's file cannot disagree with the monitor.
      expect(status.stage).toBe('scrape')
      expect(status.failure!.code).toBe('store_failed')
      expect(status.stores['lotte-mart']!.failure!.code).toBe('fetch_timed_out')
      // Nothing was staged, yet publish still ran (the empty payload) — the
      // evidence that `scrape` is the failing stage, not "publish never ran".
      expect(status.publish!.mode).toBe('published')
      expect(capture.reported).toHaveLength(1)
      const report = capture.reported[0]!
      expect(report.stage).toBe('scrape')
      expect(report.publish!.mode).toBe('published')
      expect(report.perStore['lotte-mart']!.failure).toMatchObject({
        store: 'lotte-mart',
        code: 'fetch_timed_out',
      })
      expect(report.failures).toMatchObject([{ store: 'lotte-mart', code: 'fetch_timed_out' }])
    } finally {
      if (previousProxy === undefined) delete process.env.LOTTE_PROXY_URL
      else process.env.LOTTE_PROXY_URL = previousProxy
      await rm(stateDir, { recursive: true, force: true })
    }
  })

  it('does not trip the fetch budget on a slow OCR leg — a busy store finishes (issue #64)', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const katalogHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/katalog-super-hemat.html'),
      'utf8'
    )
    const koranHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/promo-koran.html'),
      'utf8'
    )
    const baseFetch = makeFetchMock(katalogHtml, koranHtml, fakeJpegBytes())
    const startedAt = Date.parse('2026-10-24T23:00:05Z')
    let atNow = startedAt
    let fetchAdvanced = false
    // The fetch leg spends 60 s of run clock (inside the 5-minute budget); the
    // OCR leg then spends 20 minutes — the yogya shape from #64: 21 fresh
    // pages at ~45-50 s/page, i.e. a healthy store that used to be aborted as
    // "hung" by a budget that raced the whole scrape leg.
    const fetchMock = async (url: string, init?: RequestInit): Promise<Response> => {
      if (!fetchAdvanced) {
        fetchAdvanced = true
        atNow += 60_000
      }
      return baseFetch(url, init)
    }
    const slowOcr = fakeChatClient(async () => {
      atNow += 20 * 60 * 1000
      // Hold the OCR call open past the budget poll interval: if the store loop
      // still raced the whole store, the budget (which reads the run clock)
      // would abort the store here instead of letting it finish.
      await new Promise<void>((resolve) => setTimeout(resolve, 500))
      return JSON.stringify(ocrItems)
    })
    try {
      const status = await Effect.runPromise(
        runPipeline(
          scopedOptions(stateDir, ['superindo'], {
            dryRun: true,
            fetch: fetchMock,
            ocrClient: slowOcr,
            now: () => new Date(atNow),
            deadlines: { storeFetchTimeoutMs: 5 * 60 * 1000, runDeadlineMs: 90 * 60 * 1000 },
          })
        )
      )
      expect(status.stage).toBe('done')
      const entry = status.stores['superindo']!
      // Busy, not broken: the store completed, kept its items, and recorded the
      // OCR time that the per-store budget must no longer mistake for a hang.
      expect(entry.failureClass).toBeUndefined()
      expect(entry.itemsExtracted).toBeGreaterThanOrEqual(1)
      expect(entry.timing!.ocrMs).toBeGreaterThanOrEqual(20 * 60 * 1000)
      expect(entry.timing!.fetchMs).toBeGreaterThanOrEqual(60_000)
      // Nothing was treated as a fetch timeout or a deadline skip.
      expect(status.deadlines!.fetchTimedOutStores).toEqual([])
      expect(status.deadlines!.skippedStores).toEqual([])
    } finally {
      await rm(stateDir, { recursive: true, force: true })
    }
  })

  it('records a fetch leg that outlives its budget even when the store finishes first (issue #64)', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const katalogHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/katalog-super-hemat.html'),
      'utf8'
    )
    const koranHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/promo-koran.html'),
      'utf8'
    )
    const baseFetch = makeFetchMock(katalogHtml, koranHtml, fakeJpegBytes())
    const startedAt = Date.parse('2026-10-24T23:00:05Z')
    let atNow = startedAt
    // Every fetch call burns 6 min of run clock, so the 5-min FETCH budget is
    // already past when the fetch leg reports done. OCR is instant, so the
    // store can complete inside the 250 ms poll window: the outcome must not
    // depend on which side of that poll wins (the overrun flag decides).
    const overrunningFetch = async (url: string, init?: RequestInit): Promise<Response> => {
      atNow += 6 * 60 * 1000
      return baseFetch(url, init)
    }
    const instantOcr = fakeChatClient(() => JSON.stringify(ocrItems))
    try {
      const exit = await Effect.runPromiseExit(
        runPipeline(
          scopedOptions(stateDir, ['superindo'], {
            dryRun: true,
            fetch: overrunningFetch,
            ocrClient: instantOcr,
            now: () => new Date(atNow),
            deadlines: { storeFetchTimeoutMs: 5 * 60 * 1000, runDeadlineMs: 90 * 60 * 1000 },
          })
        )
      )
      expect(exitError(exit)).not.toBeNull()
      const status = await readStatus(stateDir)
      const entry = status.stores['superindo']!
      // The fetch leg blew its own budget: a fetch timeout — not a green run,
      // not a deadline skip.
      expect(entry.failureClass).toBe('fetch timed out')
      expect(entry.error).toMatch(/^fetch timed out:/)
      expect(entry.failure).toMatchObject({ store: 'superindo', code: 'fetch_timed_out' })
      expect(status.deadlines!.fetchTimedOutStores).toEqual(['superindo'])
      expect(status.deadlines!.hitAt).toBeUndefined()
      expect(status.deadlines!.skippedStores).toEqual([])
      // The store did get PAST the fetch leg — at least one page reached OCR —
      // so the class comes from the fetch budget, not from a store that never
      // started.
      expect(entry.pagesOcr).toBeGreaterThanOrEqual(1)
    } finally {
      await rm(stateDir, { recursive: true, force: true })
    }
  })

  it('bounds the novelty image-download leg with the fetch budget (issue #64)', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const katalogHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/katalog-super-hemat.html'),
      'utf8'
    )
    const koranHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/promo-koran.html'),
      'utf8'
    )
    const baseFetch = makeFetchMock(katalogHtml, koranHtml, fakeJpegBytes())
    const startedAt = Date.parse('2026-10-24T23:00:05Z')
    let atNow = startedAt
    // The listing pages are served normally; the candidate-image download
    // (the novelty pass's leg) never settles. The budget must still cut it: the
    // disarm belongs AFTER classifyImages, and a disarm placed before it would
    // leave this download bounded only by the run deadline.
    const fetchMock = async (url: string, init?: RequestInit): Promise<Response> => {
      if (url.includes('katalog-super-hemat') || url.includes('promo-koran')) {
        return baseFetch(url, init)
      }
      atNow += 1_000
      return new Promise<Response>(() => {})
    }
    try {
      await Effect.runPromiseExit(
        runPipeline(
          scopedOptions(stateDir, ['superindo'], {
            dryRun: true,
            fetch: fetchMock,
            now: () => new Date(atNow),
            deadlines: { storeFetchTimeoutMs: 40, runDeadlineMs: 5_000 },
          })
        )
      )
      const status = await readStatus(stateDir)
      const entry = status.stores['superindo']!
      expect(entry.failureClass).toBe('fetch timed out')
      expect(entry.error).toMatch(/^fetch timed out:/)
      expect(entry.failure).toMatchObject({ code: 'fetch_timed_out' })
      expect(status.deadlines!.fetchTimedOutStores).toEqual(['superindo'])
      expect(status.deadlines!.hitAt).toBeUndefined()
    } finally {
      await rm(stateDir, { recursive: true, force: true })
    }
  })

  it('stops fetching at RUN_DEADLINE_MS, records the rest as deadline skips, and still publishes', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const katalogHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/katalog-super-hemat.html'),
      'utf8'
    )
    const koranHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/promo-koran.html'),
      'utf8'
    )
    const baseFetch = makeFetchMock(katalogHtml, koranHtml, fakeJpegBytes())
    const startedAt = Date.parse('2026-10-24T23:00:05Z')
    // Seed the holder sidecar this process would have written under the
    // flock (main.ts does this in production): the run deadline must refresh
    // its lease before match/publish so the stale-lock sweep does not kill a
    // legitimately publishing run.
    const lockPath = path.join(stateDir, 'run.lock')
    await writeFile(lockPath, '')
    await writeRunLockMetadata(lockPath, {
      pid: process.pid,
      startedAt: new Date(startedAt).toISOString(),
      startedAtMs: startedAt,
      runDeadlineMs: 5 * 60 * 1000,
      leaseUntilMs: startedAt + 5 * 60 * 1000,
      mode: 'nightly',
      host: 'test-box',
    })
    // The clock advances past the 5-minute deadline while the FIRST store
    // (superindo, config order) runs, so astro is skipped by the pre-store
    // gate — yet superindo's staged items still match and publish.
    let pastDeadline = false
    let astroFetched = false
    const fetchMock = async (url: string, init?: RequestInit): Promise<Response> => {
      if (url.includes('astronauts.id')) {
        astroFetched = true
        throw new Error('astro must not be fetched after the run deadline')
      }
      pastDeadline = true
      return baseFetch(url, init)
    }
    try {
      const exit = await Effect.runPromiseExit(
        runPipeline(
          scopedOptions(stateDir, ['superindo', 'astro'], {
            dryRun: true,
            fetch: fetchMock,
            ocrClient: fakeChatClient(() => JSON.stringify(ocrItems)),
            now: () => new Date(pastDeadline ? startedAt + 6 * 60 * 1000 : startedAt),
            deadlines: { storeFetchTimeoutMs: 10 * 60 * 1000, runDeadlineMs: 5 * 60 * 1000 },
          })
        )
      )
      expect(String(exitError(exit))).toContain('skipped at the run deadline')
      expect(astroFetched).toBe(false)
      const status = await readStatus(stateDir)
      // Match/publish still ran over the store that WAS staged; issue #106
      // keeps that in the `publish` block/timing while `stage` names the run
      // deadline cut-off that reddened the night.
      expect(status.stage).toBe('scrape')
      expect(status.stores['superindo']!.failureClass).toBeUndefined()
      expect(status.stores['superindo']!.itemsExtracted).toBeGreaterThanOrEqual(1)
      expect(status.stores['astro']!.failureClass).toBe('deadline')
      expect(status.stores['astro']!.error).toMatch(/^deadline:/)
      // Issue #537: `deadline` is its own typed code, distinguishable from a
      // fetch timeout without parsing the error prefix.
      expect(status.stores['astro']!.failure).toMatchObject({ store: 'astro', code: 'deadline' })
      expect(status.stores['superindo']!.failure).toBeUndefined()
      expect(status.deadlines!.hitAt).toBeDefined()
      expect(status.deadlines!.skippedStores).toEqual(['astro'])
      expect(status.deadlines!.interruptedStore).toBeUndefined()
      // Issue #64: a deadline skip is not a fetch timeout — the two stay
      // distinguishable in status.json.
      expect(status.deadlines!.fetchTimedOutStores).toEqual([])
      // The post-deadline phase extended the lease for the matching/publishing
      // window (see the sidecar's leaseUntilMs doc).
      const lock = await readRunLockMetadata(lockPath)
      expect(lock!.leaseUntilMs).toBeGreaterThan(startedAt + 5 * 60 * 1000)
      const payload = await readPayload(stateDir)
      expect(payload.items.filter((item) => item.storeSlug === 'superindo').length).toBeGreaterThan(
        0
      )
      expect(payload.items.filter((item) => item.storeSlug === 'astro')).toHaveLength(0)
    } finally {
      await rm(stateDir, { recursive: true, force: true })
    }
  })

  it("keeps the run deadline as OCR's global bound — an in-flight OCR leg is interrupted (issue #64)", async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const katalogHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/katalog-super-hemat.html'),
      'utf8'
    )
    const koranHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/promo-koran.html'),
      'utf8'
    )
    const fetchMock = makeFetchMock(katalogHtml, koranHtml, fakeJpegBytes())
    const startedAt = Date.parse('2026-10-24T23:00:05Z')
    let atNow = startedAt
    // The fetch leg finishes inside its (disarmed) budget, then OCR spends an
    // hour and never returns. Only the run deadline can end this store — which
    // is exactly the remaining bound OCR owns after issue #64.
    const hangingOcr = fakeChatClient(async () => {
      atNow += 60 * 60 * 1000
      await new Promise<void>(() => {})
      return JSON.stringify(ocrItems)
    })
    try {
      const exit = await Effect.runPromiseExit(
        runPipeline(
          scopedOptions(stateDir, ['superindo'], {
            dryRun: true,
            fetch: fetchMock,
            ocrClient: hangingOcr,
            now: () => new Date(atNow),
            // 100 ms of REAL run clock: the store loop's global race is the
            // real-time backstop, so a short one exercises it without waiting.
            deadlines: { storeFetchTimeoutMs: 5 * 60 * 1000, runDeadlineMs: 100 },
          })
        )
      )
      expect(exitError(exit)).not.toBeNull()
      const status = await readStatus(stateDir)
      // The run still reached publish on what was staged (empty here) and
      // recorded the global cut-off, not a fetch timeout. Issue #106: `stage`
      // names the interrupted scrape leg that reddened the night, not publish.
      expect(status.stage).toBe('scrape')
      expect(status.deadlines!.hitAt).toBeDefined()
      expect(status.deadlines!.interruptedStore).toBe('superindo')
      expect(status.deadlines!.fetchTimedOutStores).toEqual([])
      expect(status.deadlines!.skippedStores).toEqual([])
      expect(status.stores['superindo']!.failureClass).toBe('deadline')
      expect(status.stores['superindo']!.error).toMatch(/^deadline:/)
      expect(status.stores['superindo']!.failure).toMatchObject({
        store: 'superindo',
        code: 'deadline',
      })
    } finally {
      await rm(stateDir, { recursive: true, force: true })
    }
  })

  it('lets the EARLIER deadline own the class when the run clock steps past both (issue #64)', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const katalogHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/katalog-super-hemat.html'),
      'utf8'
    )
    const koranHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/promo-koran.html'),
      'utf8'
    )
    const baseFetch = makeFetchMock(katalogHtml, koranHtml, fakeJpegBytes())
    const startedAt = Date.parse('2026-10-24T23:00:05Z')
    let atNow = startedAt
    // A clock step forward (a fake clock here; NTP on the box in production):
    // the run deadline (1 s) is the EARLIER deadline, but one fetch call burns
    // 6 min of run clock, so the fetch budget's 250 ms poll sees BOTH deadlines
    // in the past. The class must follow the earlier deadline — the run
    // deadline — instead of whichever poll fires first.
    const steppingFetch = async (url: string, init?: RequestInit): Promise<Response> => {
      if (url.includes('katalog-super-hemat')) {
        atNow += 6 * 60 * 1000
        return new Promise<Response>(() => {})
      }
      return baseFetch(url, init)
    }
    try {
      const exit = await Effect.runPromiseExit(
        runPipeline(
          scopedOptions(stateDir, ['superindo'], {
            dryRun: true,
            fetch: steppingFetch,
            now: () => new Date(atNow),
            deadlines: { storeFetchTimeoutMs: 5 * 60 * 1000, runDeadlineMs: 1_000 },
          })
        )
      )
      expect(exitError(exit)).not.toBeNull()
      const status = await readStatus(stateDir)
      const entry = status.stores['superindo']!
      // The run deadline owns it: one hit, one interrupted store, no fetch
      // timeout and no "store never started" skip.
      expect(status.deadlines!.hitAt).toBeDefined()
      expect(status.deadlines!.interruptedStore).toBe('superindo')
      expect(status.deadlines!.fetchTimedOutStores).toEqual([])
      expect(status.deadlines!.skippedStores).toEqual([])
      expect(entry.failureClass).toBe('deadline')
      expect(entry.error).toMatch(/^deadline:/)
      // The typed code follows the same precedence as the class.
      expect(entry.failure).toMatchObject({ code: 'deadline' })
    } finally {
      await rm(stateDir, { recursive: true, force: true })
    }
  })

  it('lets the earlier STORE budget own the class when the run clock steps past both (issue #104 review A1)', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const katalogHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/katalog-super-hemat.html'),
      'utf8'
    )
    const koranHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/promo-koran.html'),
      'utf8'
    )
    const baseFetch = makeFetchMock(katalogHtml, koranHtml, fakeJpegBytes())
    const startedAt = Date.parse('2026-10-24T23:00:05Z')
    let atNow = startedAt
    // The store budget (5 min) is the EARLIER bound; the run deadline is
    // 10 min. A clock step of 20 min crosses both, and the class must follow
    // the earlier bound — `fetch_timed_out` — not whichever poll check runs
    // first. Base behaviour (pre-#104) was `fetch timed out` here.
    const steppingFetch = async (url: string, init?: RequestInit): Promise<Response> => {
      if (url.includes('katalog-super-hemat')) {
        atNow += 20 * 60 * 1000
        return new Promise<Response>(() => {})
      }
      return baseFetch(url, init)
    }
    try {
      const exit = await Effect.runPromiseExit(
        runPipeline(
          scopedOptions(stateDir, ['superindo'], {
            dryRun: true,
            fetch: steppingFetch,
            now: () => new Date(atNow),
            deadlines: { storeFetchTimeoutMs: 5 * 60 * 1000, runDeadlineMs: 10 * 60 * 1000 },
          })
        )
      )
      expect(exitError(exit)).not.toBeNull()
      const status = await readStatus(stateDir)
      const entry = status.stores['superindo']!
      expect(entry.failureClass).toBe('fetch timed out')
      expect(entry.failure).toMatchObject({ store: 'superindo', code: 'fetch_timed_out' })
      expect(status.deadlines!.fetchTimedOutStores).toEqual(['superindo'])
      // The run deadline did not own this store: no global hit was recorded.
      expect(status.deadlines!.hitAt).toBeUndefined()
      expect(status.deadlines!.interruptedStore).toBeUndefined()
      expect(status.deadlines!.skippedStores).toEqual([])
    } finally {
      await rm(stateDir, { recursive: true, force: true })
    }
  })

  it('extends the lock lease when fetching ends EARLY, so a publishing run is never reaped (issue #54)', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const astroHtml = await astroFixture()
    const startedAt = Date.parse('2026-10-24T23:00:05Z')
    const runDeadlineMs = 5 * 60 * 1000
    // The holder sidecar main.ts writes at startup: lease = start + deadline.
    const lockPath = path.join(stateDir, 'run.lock')
    await writeFile(lockPath, '')
    await writeRunLockMetadata(lockPath, {
      pid: process.pid,
      startedAt: new Date(startedAt).toISOString(),
      startedAtMs: startedAt,
      runDeadlineMs,
      leaseUntilMs: startedAt + runDeadlineMs,
      mode: 'nightly',
      host: 'test-box',
    })
    // The scrape leg finishes at start+4min, INSIDE the 5min deadline; the
    // clock then crosses the deadline while match/publish runs — legitimate
    // work the agent's sweep must not read as stale.
    const fetchEndMs = startedAt + 4 * 60 * 1000
    const publishStartMs = startedAt + 6 * 60 * 1000
    let atMs = startedAt
    const capture = makeReportCapture()
    const publishFetch = async (url: string, init?: RequestInit) => {
      atMs = publishStartMs
      return capture.publishFetch(url, init)
    }
    const fetchMock = async (url: string): Promise<Response> => {
      if (url.includes('beras-lokal-5858')) {
        atMs = fetchEndMs
        return new Response(astroHtml, { status: 200 })
      }
      return new Response('<html><body></body></html>', { status: 200 })
    }
    try {
      const exit = await Effect.runPromiseExit(
        runPipeline(
          scopedOptions(stateDir, ['astro'], {
            dryRun: false,
            fetch: fetchMock,
            publishFetch,
            now: () => new Date(atMs),
            // The store's own fetch budget must not be the deadline under test
            // here: the fake fetch ends at start+4min, inside the 5min RUN
            // deadline this scenario is about (a fetch budget under 4min would
            // make it a fetch timeout by design).
            deadlines: { storeFetchTimeoutMs: 10 * 60 * 1000, runDeadlineMs },
          })
        )
      )
      // The run is green — nothing timed out, nothing was skipped.
      expect(exitError(exit)).toBeNull()
      expect(capture.posted).toHaveLength(1)
      const lock = await readRunLockMetadata(lockPath)
      // The fetch deadline alone (start+5min) would be in the past while this
      // run is still publishing at start+6min; the lease must therefore cover
      // the post-fetch headroom from when fetching ENDED, and never shrink.
      expect(lock!.leaseUntilMs).toBe(
        Math.max(startedAt + runDeadlineMs, fetchEndMs + POST_DEADLINE_HEADROOM_MS)
      )
      expect(lock!.leaseUntilMs).toBeGreaterThan(publishStartMs)
    } finally {
      await rm(stateDir, { recursive: true, force: true })
    }
  })

  it('leaves the normal path unchanged with generous budgets', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const astroHtml = await astroFixture()
    const fetchMock = async (url: string): Promise<Response> => {
      if (url.includes('beras-lokal-5858')) return new Response(astroHtml, { status: 200 })
      return new Response('<html><body></body></html>', { status: 200 })
    }
    try {
      const status = await Effect.runPromise(
        runPipeline(
          scopedOptions(stateDir, ['astro'], {
            dryRun: true,
            fetch: fetchMock,
            deadlines: { storeFetchTimeoutMs: 5_000, runDeadlineMs: 60_000 },
          })
        )
      )
      expect(status.stage).toBe('done')
      expect(status.stores['astro']!.failureClass).toBeUndefined()
      expect(status.deadlines).toMatchObject({
        storeFetchTimeoutMs: 5_000,
        runDeadlineMs: 60_000,
        skippedStores: [],
        fetchTimedOutStores: [],
      })
      expect(status.deadlines!.hitAt).toBeUndefined()
    } finally {
      await rm(stateDir, { recursive: true, force: true })
    }
  })

  it('warns once when the fetch leg crosses 80% of its budget and carries it on the report (issue #104)', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const katalogHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/katalog-super-hemat.html'),
      'utf8'
    )
    const koranHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/promo-koran.html'),
      'utf8'
    )
    const baseFetch = makeFetchMock(katalogHtml, koranHtml, fakeJpegBytes())
    const startedAt = Date.parse('2026-10-24T23:00:05Z')
    const storeBudgetMs = 15 * 60 * 1000
    const nearBudgetMs = Math.ceil(storeBudgetMs * FETCH_NEAR_BUDGET_RATIO)
    const nearBudgetPercent = Math.round(FETCH_NEAR_BUDGET_RATIO * 100)
    let atNow = startedAt
    let calls = 0
    // The first fetch burns the near-budget threshold; the second holds the
    // fetch span open for a few real poll intervals, so the running poll AND
    // the leg's completion both see the crossing. The warning must still fire
    // exactly once (issue #104).
    const fetchMock = async (url: string, init?: RequestInit): Promise<Response> => {
      calls += 1
      if (calls === 1) atNow += nearBudgetMs
      if (calls === 2) await new Promise<void>((resolve) => setTimeout(resolve, 600))
      return baseFetch(url, init)
    }
    const logs: string[] = []
    const capture = makeReportCapture()
    try {
      const status = await Effect.runPromise(
        runPipeline(
          scopedOptions(stateDir, ['superindo'], {
            dryRun: false,
            fetch: fetchMock,
            ocrClient: fakeChatClient(() => JSON.stringify(ocrItems)),
            publishFetch: capture.publishFetch,
            now: () => new Date(atNow),
            log: (line) => logs.push(line),
            deadlines: { storeFetchTimeoutMs: storeBudgetMs, runDeadlineMs: 90 * 60 * 1000 },
          })
        )
      )
      const entry = status.stores['superindo']!
      // Crossing 80 % is a warning, never a failure: the store is healthy.
      expect(entry.failureClass).toBeUndefined()
      expect(entry.failure).toBeUndefined()
      expect(status.deadlines!.storeFetchTimeoutMs).toBe(storeBudgetMs)
      expect(status.deadlines!.fetchTimedOutStores).toEqual([])
      expect(entry.timing!.fetchMs).toBeGreaterThanOrEqual(nearBudgetMs)
      expect(entry.timing!.fetchMs).toBeLessThan(storeBudgetMs)

      const nearBudget = (entry.warnings ?? []).filter((warning) =>
        warning.includes(`crossed ${nearBudgetPercent}%`)
      )
      expect(nearBudget).toHaveLength(1)
      expect(nearBudget[0]).toContain(`${storeBudgetMs}ms budget`)
      // One log line, at the crossing — not one per poll.
      expect(
        logs.filter((line) =>
          line.includes(`[deadline] superindo fetch crossed ${nearBudgetPercent}% of its budget`)
        )
      ).toHaveLength(1)

      // The report the admin reads carries the same warning, and the strict
      // ingest schema still accepts it (makeReportCapture parses every POST).
      expect(capture.reported).toHaveLength(1)
      expect(
        (capture.reported[0]!.perStore['superindo']!.warnings ?? []).filter((warning) =>
          warning.includes(`crossed ${nearBudgetPercent}%`)
        )
      ).toHaveLength(1)
    } finally {
      await rm(stateDir, { recursive: true, force: true })
    }
  })

  it('does not charge in-leg item-evidence PUTs to the fetch budget (issue #104)', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const listing = await readFile(path.join(__dirname, 'fixtures/alfamart/promo.html'), 'utf8')
    const detail = await readFile(
      path.join(__dirname, 'fixtures/alfamart/promo-detail.html'),
      'utf8'
    )
    // A catalogue store settles each page's crops through the uploader WHILE
    // the page is live (issue #31), so the PUTs ride inside the fetch leg —
    // but they are uploadMs, not fetch work.
    const browser = fakeBrowserLauncher(
      { '/promo/': detail, 'alfagift.id/promo': listing },
      {
        cards: () => [
          {
            key: '/p/filma-minyak-goreng-pouch-2-l-15798',
            bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02]),
            contentType: 'image/jpeg',
          },
          {
            key: '/p/tropical-minyak-goreng-kelapa-sawit-botol-2-l-712925',
            bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x03, 0x04]),
            contentType: 'image/jpeg',
          },
        ],
      }
    )
    const startedAt = Date.parse('2026-10-24T23:00:05Z')
    const storeBudgetMs = 5 * 60 * 1000
    let atNow = startedAt
    const capture = makeReportCapture()
    // The fetch work is instant; the two evidence PUTs burn 4 min of wall
    // clock each — 8 min of upload against a 5-min fetch budget. Before
    // issue #104 the wall clock spent that budget and killed the store.
    const publishFetch = async (url: string, init?: RequestInit) => {
      if (url.includes('/api/internal/brochures/')) atNow += 4 * 60 * 1000
      return capture.publishFetch(url, init)
    }
    try {
      const status = await Effect.runPromise(
        runPipeline(
          scopedOptions(stateDir, ['alfamart'], {
            dryRun: false,
            launcher: browser.launcher,
            fetch: async () => new Response('<html><body></body></html>', { status: 200 }),
            publishFetch,
            now: () => new Date(atNow),
            deadlines: { storeFetchTimeoutMs: storeBudgetMs, runDeadlineMs: 90 * 60 * 1000 },
          })
        )
      )
      const entry = status.stores['alfamart']!
      expect(entry.failureClass).toBeUndefined()
      expect(entry.failure).toBeUndefined()
      expect(status.deadlines!.fetchTimedOutStores).toEqual([])
      expect(status.deadlines!.hitAt).toBeUndefined()
      // The store finished its work: items staged, crops uploaded.
      expect(entry.itemsExtracted).toBeGreaterThanOrEqual(2)
      expect(entry.brochuresUploaded).toBe(2)
      expect(entry.timing!.uploadMs).toBeGreaterThanOrEqual(8 * 60 * 1000)
      expect(entry.timing!.fetchMs).toBeLessThan(storeBudgetMs)
      expect(entry.timing!.totalMs).toBeGreaterThan(storeBudgetMs)
      // Zero fetch work can never be near the fetch wire.
      expect(
        (entry.warnings ?? []).some((warning) =>
          warning.includes(`crossed ${Math.round(FETCH_NEAR_BUDGET_RATIO * 100)}%`)
        )
      ).toBe(false)
      expect(capture.reported).toHaveLength(1)
      expect(capture.reported[0]!.perStore['alfamart']!.failure).toBeUndefined()
    } finally {
      await rm(stateDir, { recursive: true, force: true })
    }
  })

  it('does not charge post-fetch brochure uploads to the fetch budget (issue #104)', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const katalogHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/katalog-super-hemat.html'),
      'utf8'
    )
    const koranHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/promo-koran.html'),
      'utf8'
    )
    const baseFetch = makeFetchMock(katalogHtml, koranHtml, fakeJpegBytes())
    const startedAt = Date.parse('2026-10-24T23:00:05Z')
    // The budget is disarmed when the fetch leg reports done (issue #64), so a
    // brochure PUT after it may take longer than the whole budget and still
    // must not produce fetch_timed_out.
    const storeBudgetMs = 15 * 60 * 1000
    let atNow = startedAt
    let brochurePuts = 0
    const capture = makeReportCapture()
    const publishFetch = async (url: string, init?: RequestInit) => {
      if (url.includes('/api/internal/brochures/')) {
        brochurePuts += 1
        atNow += storeBudgetMs + 60_000
      }
      return capture.publishFetch(url, init)
    }
    try {
      const status = await Effect.runPromise(
        runPipeline(
          scopedOptions(stateDir, ['superindo'], {
            dryRun: false,
            fetch: baseFetch,
            ocrClient: fakeChatClient(() => JSON.stringify(ocrItems)),
            publishFetch,
            now: () => new Date(atNow),
            deadlines: { storeFetchTimeoutMs: storeBudgetMs, runDeadlineMs: 90 * 60 * 1000 },
          })
        )
      )
      const entry = status.stores['superindo']!
      expect(brochurePuts).toBeGreaterThan(0)
      expect(entry.failureClass).toBeUndefined()
      expect(entry.failure).toBeUndefined()
      expect(status.deadlines!.fetchTimedOutStores).toEqual([])
      expect(entry.timing!.uploadMs).toBeGreaterThanOrEqual(storeBudgetMs)
      expect(entry.timing!.fetchMs).toBeLessThan(storeBudgetMs)
      expect(entry.itemsExtracted).toBeGreaterThanOrEqual(1)
    } finally {
      await rm(stateDir, { recursive: true, force: true })
    }
  })

  it('keeps the run deadline as the outer bound for a 15-minute store budget (issue #104 review A2)', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const katalogHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/katalog-super-hemat.html'),
      'utf8'
    )
    const koranHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/promo-koran.html'),
      'utf8'
    )
    const baseFetch = makeFetchMock(katalogHtml, koranHtml, fakeJpegBytes())
    const startedAt = Date.parse('2026-10-24T23:00:05Z')
    const storeBudgetMs = 15 * 60 * 1000
    const nearBudgetPercent = Math.round(FETCH_NEAR_BUDGET_RATIO * 100)
    let atNow = startedAt
    // The run deadline (13 min) is the earlier bound, so the store budget can
    // never fire and the near-budget line must NOT appear — even though the
    // clock steps to 12.5 min (above 80 % of the 15-min store budget) and the
    // poll observes it during the hold. Mutating the warning to arm
    // unconditionally makes this test fail; the old clamped test only stepped
    // to 6 min, below the threshold, so it could never catch that.
    const steppingFetch = async (url: string, init?: RequestInit): Promise<Response> => {
      if (url.includes('katalog-super-hemat')) {
        atNow += 12.5 * 60 * 1000
        await new Promise<void>((resolve) => setTimeout(resolve, 600))
        atNow += 60 * 1000
        return new Promise<Response>(() => {})
      }
      return baseFetch(url, init)
    }
    try {
      const exit = await Effect.runPromiseExit(
        runPipeline(
          scopedOptions(stateDir, ['superindo'], {
            dryRun: true,
            fetch: steppingFetch,
            now: () => new Date(atNow),
            deadlines: { storeFetchTimeoutMs: storeBudgetMs, runDeadlineMs: 13 * 60 * 1000 },
          })
        )
      )
      expect(exitError(exit)).not.toBeNull()
      const status = await readStatus(stateDir)
      const entry = status.stores['superindo']!
      expect(status.deadlines!.hitAt).toBeDefined()
      expect(status.deadlines!.interruptedStore).toBe('superindo')
      expect(status.deadlines!.fetchTimedOutStores).toEqual([])
      expect(status.deadlines!.skippedStores).toEqual([])
      expect(entry.failureClass).toBe('deadline')
      expect(entry.failure).toMatchObject({ store: 'superindo', code: 'deadline' })
      // The near-budget line names the per-store wire, which cannot fire under
      // a clamped run deadline — it must not appear.
      expect(
        (entry.warnings ?? []).some((warning) => warning.includes(`crossed ${nearBudgetPercent}%`))
      ).toBe(false)
    } finally {
      await rm(stateDir, { recursive: true, force: true })
    }
  })

  it('keeps the near-budget warning on a store that then times out (issue #104)', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const katalogHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/katalog-super-hemat.html'),
      'utf8'
    )
    const koranHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/promo-koran.html'),
      'utf8'
    )
    const baseFetch = makeFetchMock(katalogHtml, koranHtml, fakeJpegBytes())
    const startedAt = Date.parse('2026-10-24T23:00:05Z')
    const storeBudgetMs = 5 * 60 * 1000
    const nearBudgetMs = Math.ceil(storeBudgetMs * FETCH_NEAR_BUDGET_RATIO)
    const nearBudgetPercent = Math.round(FETCH_NEAR_BUDGET_RATIO * 100)
    let atNow = startedAt
    const logs: string[] = []
    // The operator story: the store crosses the mark (warning + report line),
    // then keeps fetching and eventually hits the wire. The near-budget signal
    // must survive as the timeout's explanation, not be replaced by it.
    const steppingFetch = async (url: string, init?: RequestInit): Promise<Response> => {
      if (url.includes('katalog-super-hemat')) {
        atNow += nearBudgetMs + 30_000 // above the mark, still inside the budget
        // Let the 250 ms poll observe the crossing before the timeout.
        await new Promise<void>((resolve) => setTimeout(resolve, 600))
        atNow += 2 * 60 * 1000 // now past the 5-min budget
        return new Promise<Response>(() => {})
      }
      return baseFetch(url, init)
    }
    try {
      const exit = await Effect.runPromiseExit(
        runPipeline(
          scopedOptions(stateDir, ['superindo'], {
            dryRun: true,
            fetch: steppingFetch,
            now: () => new Date(atNow),
            log: (line) => logs.push(line),
            deadlines: { storeFetchTimeoutMs: storeBudgetMs, runDeadlineMs: 90 * 60 * 1000 },
          })
        )
      )
      expect(exitError(exit)).not.toBeNull()
      const status = await readStatus(stateDir)
      const entry = status.stores['superindo']!
      expect(entry.failureClass).toBe('fetch timed out')
      expect(entry.failure).toMatchObject({ store: 'superindo', code: 'fetch_timed_out' })
      expect(status.deadlines!.fetchTimedOutStores).toEqual(['superindo'])
      expect(status.deadlines!.hitAt).toBeUndefined()
      const nearBudget = (entry.warnings ?? []).filter((warning) =>
        warning.includes(`crossed ${nearBudgetPercent}%`)
      )
      expect(nearBudget).toHaveLength(1)
      expect(
        logs.filter((line) =>
          line.includes(`[deadline] superindo fetch crossed ${nearBudgetPercent}% of its budget`)
        )
      ).toHaveLength(1)
    } finally {
      await rm(stateDir, { recursive: true, force: true })
    }
  })
})

// Issue #219 (fill-phase toolkit): the re-ingest novelty reset. The reset is
// bounded to the command's scoped stores, happens before the store's phase,
// and a run without the flag is byte-identical to every pre-#219 run.
describe('re-ingest novelty reset (issue #219)', () => {
  /** The superindo fixture triple, scoped to one store, on a pinned clock. */
  async function superindoOptions(stateDir: string, overrides: Partial<PipelineOptions> = {}) {
    const katalogHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/katalog-super-hemat.html'),
      'utf8'
    )
    const koranHtml = await readFile(
      path.join(__dirname, 'fixtures/superindo/promo-koran.html'),
      'utf8'
    )
    return scopedOptions(stateDir, ['superindo'], {
      dryRun: true,
      fetch: makeFetchMock(katalogHtml, koranHtml, fakeJpegBytes()),
      ocrClient: fakeChatClient(() => JSON.stringify(ocrItems)),
      ...overrides,
    })
  }

  it('re-opens the gate: a seen page re-classifies as new only under resetNovelty', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const stateFile = path.join(stateDir, 'superindo', 'state.json')

    // Run 1 — the ordinary fill: pages OCR, their md5s enter the gate.
    const first = await Effect.runPromise(runPipeline(await superindoOptions(stateDir)))
    expect(first.stores['superindo']!.newImages).toBeGreaterThanOrEqual(1)
    const afterFirst = await readFile(stateFile, 'utf8')

    // Run 2 — NO flag: the gate stands, the same bytes classify as existing
    // and the state file is byte-identical (the pinned clock makes every
    // recorded field stable, so saveState rewrites the same bytes).
    const second = await Effect.runPromise(runPipeline(await superindoOptions(stateDir)))
    expect(second.stores['superindo']!.newImages).toBe(0)
    expect(second.stores['superindo']!.existingImages).toBeGreaterThanOrEqual(1)
    expect(await readFile(stateFile, 'utf8')).toBe(afterFirst)

    // Run 3 — resetNovelty: the purged gate re-classifies the same live page
    // as new and pays the OCR again (the known cost of the fill loop).
    const logs: string[] = []
    const third = await Effect.runPromise(
      runPipeline(
        await superindoOptions(stateDir, { resetNovelty: true, log: (m) => logs.push(m) })
      )
    )
    expect(third.stores['superindo']!.newImages).toBeGreaterThanOrEqual(1)
    // The purge is logged (the line is what the admin feed's event carries),
    // and the run-start flags line surfaces the re-ingest once per run.
    expect(logs.some((line) => line.includes('[reset] superindo: purged '))).toBe(true)
    expect(
      logs.some(
        (line) =>
          line.includes('[command] re-ingest flags on this run:') && line.includes('resetNovelty')
      )
    ).toBe(true)
    expect(logs.some((line) => line.includes('wipeIngest'))).toBe(false)
  })

  it('purges only the scoped store — a sibling store in the same state dir is untouched', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    // A second store's state, seeded but NOT in the scope: the reset is
    // bounded to the command's stores, never a state-dir sweep.
    await mkdir(path.join(stateDir, 'astro'), { recursive: true })
    await writeFile(path.join(stateDir, 'astro', 'state.json'), '{"store":"astro"}\n')

    const logs: string[] = []
    await Effect.runPromise(
      runPipeline(
        await superindoOptions(stateDir, { resetNovelty: true, log: (m) => logs.push(m) })
      )
    )
    expect(await readFile(path.join(stateDir, 'astro', 'state.json'), 'utf8')).toBe(
      '{"store":"astro"}\n'
    )
    expect(logs.some((line) => line.includes('[reset] astro'))).toBe(false)
  })

  it('a purge failure fails the store typed — no scrape, no silent half-reset', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    // The store's state-dir path is occupied by a regular file: the reset's
    // readdir is ENOTDIR, a typed StateIo — exactly the failure the store
    // loop must surface instead of scraping against a half-purged gate.
    await writeFile(path.join(stateDir, 'superindo'), 'occupied')
    const logs: string[] = []
    const exit = await Effect.runPromiseExit(
      runPipeline(
        await superindoOptions(stateDir, { resetNovelty: true, log: (m) => logs.push(m) })
      )
    )
    // A scoped run reports the failure as its exit (the agent finishes the
    // command failed with it).
    expect(exitError(exit)).not.toBeNull()
    // The typed per-store failure rides status.json (written on every exit).
    const statusFile = JSON.parse(
      await readFile(path.join(stateDir, 'status.json'), 'utf8')
    ) as PipelineStatus
    expect(statusFile.stores['superindo']!.error).toContain('novelty reset failed')
    expect(statusFile.stores['superindo']!.failure).toMatchObject({
      store: 'superindo',
      code: 'other',
    })
    // The store never scraped: nothing extracted, and the failure log line
    // is the reset's, not a fetch's.
    expect(statusFile.stores['superindo']!.itemsExtracted).toBe(0)
    expect(
      logs.some((line) => line.includes('[reset] superindo: novelty state purge FAILED'))
    ).toBe(true)
  })

  it('wipeIngest alone only surfaces the request — one flags line, no reset, gate intact', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const logs: string[] = []
    const status = await Effect.runPromise(
      runPipeline(await superindoOptions(stateDir, { wipeIngest: true, log: (m) => logs.push(m) }))
    )
    expect(status.stores['superindo']!.newImages).toBeGreaterThanOrEqual(1)
    expect(
      logs.some(
        (line) =>
          line.includes('[command] re-ingest flags on this run:') && line.includes('wipeIngest')
      )
    ).toBe(true)
    expect(logs.some((line) => line.includes('[reset]'))).toBe(false)
  })

  // The seam pin (state.test.ts) proves the purge itself spares the outbox;
  // this variant proves the WHOLE store phase does — reset, scrape, outbox
  // replay and the dry-run publish leave a pending outbox file from a
  // previous run in place (the at-least-once state that survives into the
  // next real publish). The seeded line is malformed on purpose: the replay
  // skips it with a log, so the run's own outcome is unaffected.
  it('the outbox survives the whole reset run — purge, scrape and phase never touch it', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const scrapedAt = '2026-11-24T23:00:00.000Z'
    const outboxName = `run-${scrapedAt.replace(/[:.]/g, '-')}.jsonl`
    expect(RUN_FILE_RE.test(outboxName)).toBe(true)
    // Deliberately NOT JSON: the replay skips a malformed line with a log
    // instead of turning it into a publishable batch — the file's presence
    // and bytes are what this pin cares about, not its payload.
    const outboxBody = 'previous-run pending line (not json)\n'
    await mkdir(path.join(stateDir, 'superindo'), { recursive: true })
    await writeFile(path.join(stateDir, 'superindo', outboxName), outboxBody)

    const logs: string[] = []
    const status = await Effect.runPromise(
      runPipeline(
        await superindoOptions(stateDir, { resetNovelty: true, log: (m) => logs.push(m) })
      )
    )
    // The reset ran for this store, and the phase still completed (its fresh
    // items were extracted), yet the previous run's outbox file is intact.
    expect(status.stores['superindo']!.newImages).toBeGreaterThanOrEqual(1)
    expect(logs.some((line) => line.includes('[reset] superindo: purged '))).toBe(true)
    expect(await readFile(path.join(stateDir, 'superindo', outboxName), 'utf8')).toBe(outboxBody)
  })
})
