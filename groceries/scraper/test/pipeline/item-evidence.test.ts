// Issue #29: cropped item-card screenshots as review evidence for catalogue
// stores. These stories drive the whole pipeline over the Alfamart fixtures
// with a fake browser page that yields crops, and pin the three guarantees
// the design promises:
//   - each item's crop is uploaded ONCE through the private brochures
//     endpoint, under a deterministic per-item key;
//   - the payload's brochureUrl is that object for the item that captured it,
//     and the campaign URL (today's behaviour) for one that did not, while
//     sourceUrl stays the campaign link for both;
//   - a replayed outbox line reuses its stored per-item URLs with NO second
//     upload, and a legacy line without them replays exactly as before.

import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vite-plus/test'
import { Effect, Exit } from 'effect'

import { tempStateDir } from '../support/temp-dir.js'

import type { IngestPayloadV2 } from '@rumaq/contract'

import {
  createItemEvidenceUploader,
  EVIDENCE_UPLOAD_BREAKER,
  EVIDENCE_UPLOAD_CONCURRENCY,
  runPipeline,
  unsettledEvidenceWarning,
  type PipelineStatus,
} from '../../src/pipeline.js'
import type { CardCapture } from '../../src/fetch/card-capture.js'
import { itemEvidenceFilename } from '../../src/publish/brochures.js'
import {
  createAlfamartPlugin,
  parsePromoCampaigns,
  PROMO_LISTING_URL,
} from '../../src/stores/alfamart.js'
import type { CatalogItem, ItemEvidence } from '../../src/stores/types.js'
import { loadConfig, storeBySlug } from '../../src/config.js'
import { StageClock } from '../../src/util/timing.js'
import { fakeBrowserLauncher, exitError, fakeChatClient, fullFetchContext } from '../helpers.js'
import {
  canonicalIndexFixture,
  noSleep,
  receiptForPayload,
  serveIndomaret,
  silentIndomaretRender,
  stubEmbedClient,
  stubDecisionClient,
  stubResearchClient,
  stubVerifyClient,
} from './stubs.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

const FILMA = 'FILMA Minyak Goreng Pouch 2 L'
const TROPICAL = 'Tropical Minyak Goreng Kelapa Sawit Botol 2 L'
const OATSIDE = 'OATSIDE Susu Oat Cair Barista Blend Kotak 1 L'
const FILMA_HREF = '/p/filma-minyak-goreng-pouch-2-l-15798'
const TROPICAL_HREF = '/p/tropical-minyak-goreng-kelapa-sawit-botol-2-l-712925'
const OATSIDE_HREF = '/p/oatside-susu-oat-cair-barista-blend-kotak-1-l-773793'

/** The crops the fake page yields: two cards, the third one oversize. */
const FILMA_JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02])
const TROPICAL_JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x03, 0x04])
const CARD_CROPS: CardCapture[] = [
  { key: FILMA_HREF, bytes: FILMA_JPEG, contentType: 'image/jpeg' },
  { key: TROPICAL_HREF, bytes: TROPICAL_JPEG, contentType: 'image/jpeg' },
  { key: OATSIDE_HREF, skipped: 'oversize' },
]

const noOcr = fakeChatClient(() => {
  throw new Error('OCR must not run for catalog stores')
})

function fixtures() {
  return Promise.all([
    readFile(path.join(__dirname, '../fixtures/alfamart/promo.html'), 'utf8'),
    readFile(path.join(__dirname, '../fixtures/alfamart/promo-detail.html'), 'utf8'),
  ]).then(([listing, detail]) => ({ listing, detail }))
}

/** A run capture: brochure PUTs, published payloads, and an ingest-failure switch. */
function makeCapture() {
  const puts: Array<{ url: string; contentType: string | null; bytes: Uint8Array }> = []
  const posted: IngestPayloadV2[] = []
  let failIngest = false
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
    if (failIngest) return new Response('ingest down', { status: 500 })
    const payload = JSON.parse(init!.body as string) as IngestPayloadV2
    posted.push(payload)
    return new Response(JSON.stringify(receiptForPayload(payload)), { status: 200 })
  }
  return {
    puts,
    posted,
    publishFetch,
    failIngest: (value: boolean) => {
      failIngest = value
    },
  }
}

/** One alfamart-only live run over the fixtures with card crops available. */
async function runAlfamart(
  stateDir: string,
  scrapeDate: string,
  publishFetch: (url: string, init?: RequestInit) => Promise<Response>
) {
  const { listing, detail } = await fixtures()
  const browser = fakeBrowserLauncher(
    { '/promo/': detail, 'alfagift.id/promo': listing },
    { cards: (url) => (url === 'https://alfagift.id/promo' ? [] : CARD_CROPS) }
  )
  const exit = await Effect.runPromiseExit(
    runPipeline({
      launcher: browser.launcher,
      embedClient: stubEmbedClient,
      verifyClient: stubVerifyClient,
      decisionClient: stubDecisionClient,
      researchClient: stubResearchClient,
      stateDir,
      stores: ['alfamart'],
      dryRun: false,
      fetch: async () => new Response('<html><body></body></html>', { status: 200 }),
      renderPdf: silentIndomaretRender,
      ocrClient: noOcr,
      publishFetch,
      ingestUrl: 'https://api.example.com/api/internal/ingest/prices',
      ingestSecret: 's3cret',
      sleep: noSleep,
      now: () => new Date(scrapeDate),
      log: () => {},
    })
  )
  return {
    exit,
    browser,
    status: Exit.match(exit, { onSuccess: (value) => value, onFailure: () => null }),
  }
}

function outboxLines(stateDir: string, stamp: string) {
  return readFile(
    path.join(stateDir, 'alfamart', `run-${stamp.replace(/[:.]/g, '-')}.jsonl`),
    'utf8'
  ).then((raw) =>
    raw
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
  )
}

describe('item-card evidence (issue #29)', () => {
  it('uploads each crop once and points the payload at its object URL, campaign link intact', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const { listing } = await fixtures()
    const campaign = parsePromoCampaigns(listing)[0]!
    const { puts, posted, publishFetch } = makeCapture()
    const { exit, status } = await runAlfamart(stateDir, '2026-11-01T23:00:05Z', publishFetch)
    expect(exit._tag).toBe('Success')
    expect(status!.stores['alfamart']!.brochuresUploaded).toBe(2)

    // Two PUTs — the third card's crop was skipped, so nothing was uploaded
    // for it. The per-item key is page+name hashed, under the compact scrape
    // date, JPEG (screenshots are encoded as jpeg/q80).
    const filmaFile = itemEvidenceFilename(campaign, FILMA_HREF)
    const tropicalFile = itemEvidenceFilename(campaign, TROPICAL_HREF)
    expect(puts).toHaveLength(2)
    expect(puts.map((put) => put.url.split('/').at(-1)).sort()).toEqual(
      [filmaFile, tropicalFile].sort()
    )
    for (const put of puts) {
      expect(put.url).toMatch(
        /^https:\/\/api\.example\.com\/api\/internal\/brochures\/alfamart\/20261101\/item-[0-9a-f]{16}\.jpg$/
      )
      expect(put.contentType).toBe('image/jpeg')
      // The backend's filename charset (parseBrochureKey) must accept it.
      expect(decodeURIComponent(put.url.split('/').at(-1)!)).toMatch(/^[A-Za-z0-9._()-]{1,200}$/)
    }
    expect(puts.find((put) => put.url.endsWith(filmaFile))!.bytes).toEqual(FILMA_JPEG)
    expect(puts.find((put) => put.url.endsWith(tropicalFile))!.bytes).toEqual(TROPICAL_JPEG)

    // Payload: brochureUrl is the item's own crop, sourceUrl the campaign
    // page (unchanged); the skipped item keeps the campaign URL as evidence —
    // exactly today's behaviour.
    const items = posted[0]!.items.filter((item) => item.storeSlug === 'alfamart')
    expect(items).toHaveLength(3)
    const filma = items.find((item) => item.rawName === FILMA)!
    expect(filma.brochureUrl).toBe(`/api/brochures/alfamart/20261101/${filmaFile}`)
    expect(filma.sourceUrl).toBe(campaign)
    const oatside = items.find((item) => item.rawName === OATSIDE)!
    expect(oatside.brochureUrl).toBe(campaign)
    expect(oatside.sourceUrl).toBe(campaign)
  })

  it('keys each crop on its own card, not on the product name (thermos A1, post-#142 same-key)', async () => {
    // Two cards (different /p/ hrefs, different prices) that render the same
    // display name on one campaign page. Pre-#142 both published and a
    // name-keyed object made the second card's crop overwrite the first —
    // the capture key became the identity (thermos A1). Since #142 the two
    // cards are ALSO one product key (alfamart items carry no brand/unit, so
    // the payload key is the name), and the same-key-per-scrape resolution
    // emits ONE sighting — the lowest price, deterministically — with the
    // conflict typed-warned. The invariant survives on the survivor: its
    // crop is keyed on its OWN capture key (never the name, never the other
    // card's), and the bytes are its own card's.
    const stateDir = await tempStateDir('rumaq-pipeline')
    const campaign = 'https://alfagift.id/promo/Same-Name-Campaign'
    const listing = `<html><body><a href="${campaign}">campaign</a></body></html>`
    const detail =
      '<html><body>' +
      '<a href="/p/indomie-goreng-85g-111"><p>Indomie Mi Goreng</p><p>Rp 3.500</p></a>' +
      '<a href="/p/indomie-goreng-129g-222"><p>Indomie Mi Goreng</p><p>Rp 4.900</p></a>' +
      '</body></html>'
    const crops: CardCapture[] = [
      { key: '/p/indomie-goreng-85g-111', bytes: new Uint8Array([1, 1, 1]) },
      { key: '/p/indomie-goreng-129g-222', bytes: new Uint8Array([2, 2, 2]) },
    ]
    const { puts, posted, publishFetch } = makeCapture()
    const browser = fakeBrowserLauncher(
      { '/promo/': detail, 'alfagift.id/promo': listing },
      { cards: (url) => (url === campaign ? crops : []) }
    )
    const status = await Effect.runPromise(
      runPipeline({
        launcher: browser.launcher,
        embedClient: stubEmbedClient,
        verifyClient: stubVerifyClient,
        decisionClient: stubDecisionClient,
        researchClient: stubResearchClient,
        stateDir,
        stores: ['alfamart'],
        dryRun: false,
        fetch: async () => new Response('<html><body></body></html>', { status: 200 }),
        renderPdf: silentIndomaretRender,
        ocrClient: noOcr,
        publishFetch,
        ingestUrl: 'https://api.example.com/api/internal/ingest/prices',
        ingestSecret: 's3cret',
        sleep: noSleep,
        now: () => new Date('2026-11-01T23:00:05Z'),
        log: () => {},
      })
    )

    const items = posted[0]!.items.filter((item) => item.storeSlug === 'alfamart')
    // One sighting per product key per scrape (issue #142): the lower price
    // is the deterministic survivor — the same collapse RumaQ's observation
    // upsert already made, now decided at the source instead of by payload
    // order.
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ rawName: 'Indomie Mi Goreng', price: 3500 })
    // The conflict never rides silently: the typed same-key warning names
    // both prices (and lands in the store's warnings — the run-report
    // channel).
    const warnings = status!.stores['alfamart']!.warnings ?? []
    expect(
      warnings.some(
        (warning) =>
          warning.includes('same-key resolution') &&
          warning.includes('3500') &&
          warning.includes('4900')
      )
    ).toBe(true)
    // The survivor's crop is keyed on its OWN capture key — the thermos A1
    // invariant — and carries its own card's bytes (the dropped sighting's
    // crop never rides the survivor).
    expect(items[0]!.brochureUrl).toBe(
      `/api/brochures/alfamart/20261101/${itemEvidenceFilename(campaign, '/p/indomie-goreng-85g-111')}`
    )
    expect(puts).toHaveLength(1)
    expect([...puts[0]!.bytes]).toEqual([1, 1, 1])
  })

  it('keeps per-item URLs aligned when a captured item is rejected (thermos C1)', async () => {
    // The index alignment is the PR's highest-risk invariant: a raw item that
    // carries evidence but fails validation must DROP its URL too, or every
    // later item in the batch inherits its neighbour's crop.
    const stateDir = await tempStateDir('rumaq-pipeline')
    const campaign = 'https://alfagift.id/promo/Alignment-Campaign'
    const listing = `<html><body><a href="${campaign}">campaign</a></body></html>`
    const detail =
      '<html><body>' +
      '<a href="/p/align-a-111"><p>Align Product A</p><p>Rp 10.000</p></a>' +
      // Rp 5 is below MIN_PRICE: rejected as price_invalid, never published.
      '<a href="/p/align-b-222"><p>Align Product B</p><p>Rp 5</p></a>' +
      '<a href="/p/align-c-333"><p>Align Product C</p><p>Rp 20.000</p></a>' +
      '</body></html>'
    const crops: CardCapture[] = [
      { key: '/p/align-a-111', bytes: new Uint8Array([0xa1]) },
      { key: '/p/align-b-222', bytes: new Uint8Array([0xb2]) },
      { key: '/p/align-c-333', bytes: new Uint8Array([0xc3]) },
    ]
    const { puts, posted, publishFetch } = makeCapture()
    const browser = fakeBrowserLauncher(
      { '/promo/': detail, 'alfagift.id/promo': listing },
      { cards: (url) => (url === campaign ? crops : []) }
    )
    const status = await Effect.runPromise(
      runPipeline({
        launcher: browser.launcher,
        embedClient: stubEmbedClient,
        verifyClient: stubVerifyClient,
        decisionClient: stubDecisionClient,
        researchClient: stubResearchClient,
        stateDir,
        stores: ['alfamart'],
        dryRun: false,
        fetch: async () => new Response('<html><body></body></html>', { status: 200 }),
        renderPdf: silentIndomaretRender,
        ocrClient: noOcr,
        publishFetch,
        ingestUrl: 'https://api.example.com/api/internal/ingest/prices',
        ingestSecret: 's3cret',
        sleep: noSleep,
        now: () => new Date('2026-11-01T23:00:05Z'),
        log: () => {},
      })
    )
    expect(status.stores['alfamart']!.itemsRejected).toBe(1)
    // Three PUTs: the rejected item's crop was uploaded before validation
    // filtered it out — the object exists, it is simply not referenced.
    expect(puts).toHaveLength(3)

    const items = posted[0]!.items.filter((item) => item.storeSlug === 'alfamart')
    expect(items.map((item) => item.rawName)).toEqual(['Align Product A', 'Align Product C'])
    // The surviving C item points at ITS crop, not at the rejected B's.
    const c = items.find((item) => item.rawName === 'Align Product C')!
    expect(c.brochureUrl).toBe(
      `/api/brochures/alfamart/20261101/${itemEvidenceFilename(campaign, '/p/align-c-333')}`
    )
    // And A keeps its own, so the pair is (A→A, C→C), not shifted by B.
    const a = items.find((item) => item.rawName === 'Align Product A')!
    expect(a.brochureUrl).toBe(
      `/api/brochures/alfamart/20261101/${itemEvidenceFilename(campaign, '/p/align-a-111')}`
    )
  })

  it('replays the stored evidence URLs without a second upload (crash before publish)', async () => {
    const stateDir = await tempStateDir('rumaq-pipeline')
    const { listing } = await fixtures()
    const campaign = parsePromoCampaigns(listing)[0]!
    const filmaFile = itemEvidenceFilename(campaign, FILMA_HREF)
    const tropicalFile = itemEvidenceFilename(campaign, TROPICAL_HREF)

    // Run 1: the scrape (and its evidence uploads) succeeds, the ingest POST
    // fails — the outbox line is retained for replay.
    const first = makeCapture()
    first.failIngest(true)
    const firstRun = await runAlfamart(stateDir, '2026-11-01T23:00:05Z', first.publishFetch)
    expect(firstRun.exit._tag).toBe('Failure')
    expect(exitError(firstRun.exit)).toMatchObject({ _tag: 'PipelineFailure' })
    expect(first.puts).toHaveLength(2)
    expect(first.posted).toHaveLength(0)

    // The retained outbox line carries the per-item URLs, aligned with the
    // products — the replay needs no bytes and no second upload.
    const lines = await outboxLines(stateDir, '2026-11-01T23:00:05.000Z')
    expect(lines).toHaveLength(1)
    expect(lines[0]!.brochureUrl).toBe(campaign)
    expect(lines[0]!.sourceUrl).toBe(campaign)
    expect(lines[0]!.products.map((product: { name: string }) => product.name)).toEqual([
      FILMA,
      TROPICAL,
      OATSIDE,
    ])
    expect(lines[0]!.itemBrochureUrls).toEqual([
      `/api/brochures/alfamart/20261101/${filmaFile}`,
      `/api/brochures/alfamart/20261101/${tropicalFile}`,
      null,
    ])

    // Run 2 (next day): fresh items upload under the NEW date, and the
    // replayed batch emits its stored 2026-11-01 URLs — 2 PUTs total, never
    // 4.
    const second = makeCapture()
    const secondRun = await runAlfamart(stateDir, '2026-11-02T23:00:05Z', second.publishFetch)
    expect(secondRun.exit._tag).toBe('Success')
    expect(second.puts).toHaveLength(2)
    expect(second.puts.every((put) => put.url.includes('/alfamart/20261102/'))).toBe(true)

    const payload = second.posted[0]!
    // The replayed observation keeps the original date (the outbox's
    // scrapedAt) and the URL recorded by run 1 — no re-upload.
    const replayed = payload.items.filter((item) => item.observedDate === '2026-11-01')
    expect(replayed).toHaveLength(3)
    expect(replayed.find((item) => item.rawName === FILMA)!.brochureUrl).toBe(
      `/api/brochures/alfamart/20261101/${filmaFile}`
    )
    expect(replayed.find((item) => item.rawName === OATSIDE)!.brochureUrl).toBe(campaign)
    expect(replayed.every((item) => item.sourceUrl === campaign)).toBe(true)
    // The current observation carries the fresh upload's URL.
    const current = payload.items.filter((item) => item.observedDate === '2026-11-02')
    expect(current).toHaveLength(3)
    expect(current.find((item) => item.rawName === FILMA)!.brochureUrl).toBe(
      `/api/brochures/alfamart/20261102/${filmaFile}`
    )
    expect(current.find((item) => item.rawName === TROPICAL)!.brochureUrl).toBe(
      `/api/brochures/alfamart/20261102/${tropicalFile}`
    )
  })

  it('stops uploading after repeated failures, keeps every item on the page URL, and bounds the cost', async () => {
    // A systematic upload failure (401: wrong/expired credentials) must not
    // cost a request per item on every page. Issue #33's pool makes the
    // breaker's bound EXPLICIT: the circuit is checked when an upload starts,
    // so at most EVIDENCE_UPLOAD_BREAKER + EVIDENCE_UPLOAD_CONCURRENCY - 1
    // PUTs can ever be attempted, and the NEXT page attempts nothing at all
    // (its items are nulled without a request).
    const stateDir = await tempStateDir('rumaq-pipeline')
    const pageA = 'https://alfagift.id/promo/Breaker-Page-A'
    const pageB = 'https://alfagift.id/promo/Breaker-Page-B'
    const listing = `<html><body><a href="${pageA}">a</a><a href="${pageB}">b</a></body></html>`
    const cards = (count: number) => Array.from({ length: count }, (_, n) => n + 1)
    const anchorsFor = (prefix: string, count: number) =>
      cards(count)
        .map(
          (n) =>
            `<a href="/p/${prefix}-${n}-100${n}"><p>${prefix} ${n}</p>` + `<p>Rp 10.000</p></a>`
        )
        .join('')
    const cropsFor = (prefix: string, count: number): CardCapture[] =>
      cards(count).map((n) => ({
        key: `/p/${prefix}-${n}-100${n}`,
        bytes: new Uint8Array([0xff, 0xd8, n]),
        contentType: 'image/jpeg',
      }))
    const putAttempts: string[] = []
    const posted: IngestPayloadV2[] = []
    const publishFetch = async (url: string, init?: RequestInit) => {
      if (url.endsWith('/api/internal/canonical-index')) {
        return new Response(JSON.stringify(canonicalIndexFixture()), { status: 200 })
      }
      if (url.includes('/api/internal/brochures/')) {
        putAttempts.push(url)
        return new Response('unauthorized', { status: 401 })
      }
      if (url.endsWith('/api/internal/ingest/runs')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      const payload = JSON.parse(init!.body as string) as IngestPayloadV2
      posted.push(payload)
      return new Response(JSON.stringify(receiptForPayload(payload)), { status: 200 })
    }
    const browser = fakeBrowserLauncher(
      {
        'promo/Breaker-Page-A': `<html><body>${anchorsFor('breaker-a', 12)}</body></html>`,
        'promo/Breaker-Page-B': `<html><body>${anchorsFor('breaker-b', 3)}</body></html>`,
        'alfagift.id/promo': listing,
      },
      {
        cards: (url) =>
          url === pageA ? cropsFor('breaker-a', 12) : url === pageB ? cropsFor('breaker-b', 3) : [],
      }
    )
    const status = await Effect.runPromise(
      runPipeline({
        launcher: browser.launcher,
        embedClient: stubEmbedClient,
        verifyClient: stubVerifyClient,
        decisionClient: stubDecisionClient,
        researchClient: stubResearchClient,
        stateDir,
        stores: ['alfamart'],
        dryRun: false,
        fetch: async () => new Response('<html><body></body></html>', { status: 200 }),
        renderPdf: silentIndomaretRender,
        ocrClient: noOcr,
        publishFetch,
        ingestUrl: 'https://api.example.com/api/internal/ingest/prices',
        ingestSecret: 's3cret',
        sleep: noSleep,
        now: () => new Date('2026-11-01T23:00:05Z'),
        log: () => {},
      })
    )
    expect(status.stage).toBe('done')
    // 401 is fatal (no retries), so each attempt is one request. The bound is
    // the breaker plus what the pool already had in flight when it tripped.
    expect(putAttempts.length).toBeGreaterThanOrEqual(EVIDENCE_UPLOAD_BREAKER)
    expect(putAttempts.length).toBeLessThanOrEqual(
      EVIDENCE_UPLOAD_BREAKER + EVIDENCE_UPLOAD_CONCURRENCY - 1
    )
    const warnings = status.stores['alfamart']!.warnings ?? []
    expect(
      warnings.some((warning) =>
        warning.includes('disabling card-crop uploads for the rest of this run')
      )
    ).toBe(true)
    // Every item, on both pages, still publishes with its campaign page as
    // its evidence — 12 items on page A and 3 on page B (the second page made
    // no request at all, which the attempt bound above already proves).
    const items = posted[0]!.items.filter((item) => item.storeSlug === 'alfamart')
    expect(items).toHaveLength(15)
    for (const item of items) {
      expect(item.brochureUrl).toBe(item.sourceUrl)
    }
    expect(new Set(items.map((item) => item.sourceUrl))).toEqual(new Set([pageA, pageB]))
  })

  it("uploads the page's crops through a bounded pool, keeping every URL aligned (issue #33)", async () => {
    // 999 sequential PUTs cost 686 s on the first live run. The pool runs
    // EVIDENCE_UPLOAD_CONCURRENCY at a time — never more — and the URL list
    // stays positional: each item keeps ITS crop even when the PUTs complete
    // in the opposite order to the one they were scheduled in.
    const stateDir = await tempStateDir('rumaq-pipeline')
    const campaign = 'https://alfagift.id/promo/Pool-Campaign'
    const listing = `<html><body><a href="${campaign}">campaign</a></body></html>`
    const cardCount = EVIDENCE_UPLOAD_CONCURRENCY + 4
    const keys = Array.from({ length: cardCount }, (_, n) => `/p/pool-product-${n + 1}-900${n + 1}`)
    const anchors = keys
      .map((key, n) => `<a href="${key}"><p>Pool Product ${n + 1}</p><p>Rp 10.000</p></a>`)
      .join('')
    const detail = `<html><body>${anchors}</body></html>`
    const crops: CardCapture[] = keys.map((key, n) => ({
      key,
      bytes: new Uint8Array([0xff, 0xd8, n + 1]),
      contentType: 'image/jpeg',
    }))
    let inFlight = 0
    let maxInFlight = 0
    const putKeys: string[] = []
    const posted: IngestPayloadV2[] = []
    const publishFetch = async (url: string, init?: RequestInit) => {
      if (url.endsWith('/api/internal/canonical-index')) {
        return new Response(JSON.stringify(canonicalIndexFixture()), { status: 200 })
      }
      if (url.includes('/api/internal/brochures/')) {
        inFlight++
        maxInFlight = Math.max(maxInFlight, inFlight)
        const bytes = new Uint8Array(await (init!.body as ArrayBuffer))
        const n = bytes[2]!
        putKeys.push(String(n))
        // The FIRST scheduled crop is the slowest, so completion order is the
        // reverse of scheduling order.
        await new Promise((resolve) => setTimeout(resolve, (cardCount - n + 1) * 5))
        inFlight--
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      if (url.endsWith('/api/internal/ingest/runs')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      const payload = JSON.parse(init!.body as string) as IngestPayloadV2
      posted.push(payload)
      return new Response(JSON.stringify(receiptForPayload(payload)), { status: 200 })
    }
    const browser = fakeBrowserLauncher(
      { '/promo/': detail, 'alfagift.id/promo': listing },
      { cards: (url) => (url === campaign ? crops : []) }
    )
    const status = await Effect.runPromise(
      runPipeline({
        launcher: browser.launcher,
        embedClient: stubEmbedClient,
        verifyClient: stubVerifyClient,
        decisionClient: stubDecisionClient,
        researchClient: stubResearchClient,
        stateDir,
        stores: ['alfamart'],
        dryRun: false,
        fetch: async () => new Response('<html><body></body></html>', { status: 200 }),
        renderPdf: silentIndomaretRender,
        ocrClient: noOcr,
        publishFetch,
        ingestUrl: 'https://api.example.com/api/internal/ingest/prices',
        ingestSecret: 's3cret',
        sleep: noSleep,
        now: () => new Date('2026-11-01T23:00:05Z'),
        log: () => {},
      })
    )
    expect(status.stage).toBe('done')
    // Every crop uploaded exactly once, through no more than the pool bound.
    expect(putKeys).toHaveLength(cardCount)
    // The measured design point (issue #33: 0.69 s/PUT → ~2 min at 6) is a
    // contract, not a free knob: comparing maxInFlight against the exported
    // constant alone certifies itself, and a "6 → 1" edit — which reverts the
    // whole point of the PR — would keep this suite green (thermos B1, PR
    // #34). Changing the pool size must change this line deliberately.
    expect(EVIDENCE_UPLOAD_CONCURRENCY).toBe(6)
    expect(maxInFlight).toBe(EVIDENCE_UPLOAD_CONCURRENCY)
    expect(status.stores['alfamart']!.brochuresUploaded).toBe(cardCount)

    // Alignment: each product points at the object named for ITS card key,
    // even though the last-scheduled crop finished first.
    const items = posted[0]!.items.filter((item) => item.storeSlug === 'alfamart')
    expect(items).toHaveLength(cardCount)
    for (const [n, key] of keys.entries()) {
      const item = items.find((candidate) => candidate.rawName === `Pool Product ${n + 1}`)!
      expect(item.brochureUrl).toBe(
        `/api/brochures/alfamart/20261101/${itemEvidenceFilename(campaign, key)}`
      )
    }
  })

  it('never stages an object URL a dry run did not upload (thermos A3)', async () => {
    // A dry run makes no PUT, and its outbox lines are never retired — so a
    // staged /api/brochures/ URL would ride the next LIVE run's replay and
    // publish evidence that 404s. The item keeps the campaign URL instead.
    const stateDir = await tempStateDir('rumaq-pipeline')
    const { listing, detail } = await fixtures()
    const campaign = parsePromoCampaigns(listing)[0]!
    const { puts, posted, publishFetch } = makeCapture()
    const exit = await Effect.runPromiseExit(
      runPipeline({
        launcher: fakeBrowserLauncher(
          { '/promo/': detail, 'alfagift.id/promo': listing },
          { cards: (url) => (url === 'https://alfagift.id/promo' ? [] : CARD_CROPS) }
        ).launcher,
        embedClient: stubEmbedClient,
        verifyClient: stubVerifyClient,
        decisionClient: stubDecisionClient,
        researchClient: stubResearchClient,
        stateDir,
        stores: ['alfamart'],
        dryRun: true,
        fetch: async () => new Response('<html><body></body></html>', { status: 200 }),
        renderPdf: silentIndomaretRender,
        ocrClient: noOcr,
        publishFetch,
        ingestUrl: 'https://api.example.com/api/internal/ingest/prices',
        ingestSecret: 's3cret',
        sleep: noSleep,
        now: () => new Date('2026-11-01T23:00:05Z'),
        log: () => {},
      })
    )
    expect(exit._tag).toBe('Success')
    // Nothing was uploaded and nothing was posted…
    expect(puts).toHaveLength(0)
    expect(posted).toHaveLength(0)
    // …and the staged line carries no object URL at all, so a replay has
    // nothing to point at and falls back to the campaign page.
    const lines = await outboxLines(stateDir, '2026-11-01T23:00:05.000Z')
    expect(lines).toHaveLength(1)
    expect(lines[0]!.itemBrochureUrls).toBeUndefined()
    expect(lines[0]!.brochureUrl).toBe(campaign)
  })

  it('replays a legacy outbox line without per-item evidence exactly as before', async () => {
    // A line written before issue #29: no itemBrochureUrls key at all. Since
    // issue #159 it replays through the store's OWN publish phase — so the
    // scenario runs a store whose scrape stays green on nothing fresh (the
    // indomaret chain's PDF page is under the novelty gate); a store whose
    // scrape FAILS keeps its replay pending for the next run, by design.
    const stateDir = await tempStateDir('rumaq-pipeline')
    const storeDir = path.join(stateDir, 'indomaret')
    const stamp = '2026-10-31T23:00:05.000Z'
    await mkdir(storeDir, { recursive: true })
    await writeFile(
      path.join(storeDir, `run-${stamp.replace(/[:.]/g, '-')}.jsonl`),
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
        scrapedAt: stamp,
      }) + '\n',
      'utf8'
    )

    const { publishFetch, posted } = makeCapture()
    const exit = await Effect.runPromiseExit(
      runPipeline({
        embedClient: stubEmbedClient,
        verifyClient: stubVerifyClient,
        decisionClient: stubDecisionClient,
        researchClient: stubResearchClient,
        stateDir,
        stores: ['indomaret'],
        dryRun: false,
        fetch: async (url) =>
          serveIndomaret(
            url,
            async () => new Response('<html><body></body></html>', { status: 200 })
          )!,
        renderPdf: silentIndomaretRender,
        ocrClient: noOcr,
        publishFetch,
        ingestUrl: 'https://api.example.com/api/internal/ingest/prices',
        ingestSecret: 's3cret',
        sleep: noSleep,
        now: () => new Date('2026-11-02T23:00:05Z'),
        log: () => {},
      })
    )
    expect(exit._tag).toBe('Success')
    const replayed = posted[0]!.items.find((item) => item.rawName === 'Legacy Product')!
    expect(replayed.brochureUrl).toBe('https://www.indomaret.co.id/promosi/Legacy-Campaign')
    expect(replayed.sourceUrl).toBe('https://www.indomaret.co.id/promosi/Legacy-Campaign')
    expect(replayed.observedDate).toBe('2026-10-31')
    // The phase consumed the store's only outbox file.
    expect((await readdir(storeDir)).filter((name) => name.startsWith('run-'))).toEqual([])
  })
})

describe('item-card evidence memory bound (issue #31)', () => {
  // #29 uploaded after the whole catalogue run was scraped, so every page's
  // crops stayed resident until the store finished (maxPages × 250 × 256 KB
  // worst case ≈ 2.5 GB). #31 settles each page's crops while that page is
  // the only material resident: these stories drive the real plugin against
  // the real per-run uploader and measure what the run still holds.
  const CROP_BYTES = 4_096

  /** A page of two product cards, each with its own crop. */
  function memoryPage(n: number) {
    const pageUrl = `https://alfagift.id/promo/Memory-Page-${n}`
    const keys = [`/p/memory-${n}-a-10${n}`, `/p/memory-${n}-b-20${n}`]
    const html =
      '<html><body>' +
      keys
        .map((key, i) => `<a href="${key}"><p>Memory ${n} ${i}</p><p>Rp 10.000</p></a>`)
        .join('') +
      '</body></html>'
    return { pageUrl, keys, html }
  }

  it("settles each page while it is live, so the run's peak retained crops are one page", async () => {
    const pages = [memoryPage(1), memoryPage(2), memoryPage(3)]
    const listing = `<html><body>${pages
      .map((page) => `<a href="${page.pageUrl}">promo</a>`)
      .join('')}</body></html>`
    const store = storeBySlug(loadConfig(), 'alfamart')!
    const plugin = createAlfamartPlugin({ ...store, maxPages: pages.length })

    // A fake object store: every PUT is accepted and advances a hand-driven
    // clock by 100 ms, so the upload span can be told apart from fetch.
    const puts: string[] = []
    let nowMs = 0
    const publishFetch = async (url: string) => {
      if (url.includes('/api/internal/brochures/')) {
        puts.push(url)
        nowMs += 100
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      return new Response('unexpected', { status: 500 })
    }
    const clock = new StageClock(() => nowMs)
    const warnings: string[] = []
    const entry: PipelineStatus['stores'][string] = {
      pagesFound: 0,
      newImages: 0,
      existingImages: 0,
      skipped: 0,
      itemsExtracted: 0,
      itemsRejected: 0,
    }
    const uploader = createItemEvidenceUploader({
      store,
      compactDate: '20261101',
      options: {
        stateDir: await tempStateDir('rumaq-memory'),
        dryRun: false,
        publishFetch,
        ingestUrl: 'https://api.example.com/api/internal/ingest/prices',
        ingestSecret: 's3cret',
        sleep: noSleep,
        log: () => {},
      },
      entry,
      log: () => {},
      warn: (message) => void warnings.push(message),
      clock,
    })

    // The retention point, instrumented: every item the plugin has settled so
    // far (it still holds these) plus the page it is settling now. That sum is
    // exactly the crop bytes the run has resident.
    const retainedBytes = (items: readonly CatalogItem[]) =>
      items.reduce((total, item) => total + (item.evidence?.bytes.byteLength ?? 0), 0)
    const settledSoFar: CatalogItem[] = []
    const ledger: Array<{ pageUrl: string; heldBefore: number; pageBytes: number }> = []
    const events: string[] = []

    const ctx = {
      ...fullFetchContext({
        runStartedAt: '2026-11-01T00:00:00Z',
        fetchRendered: (url) =>
          Effect.succeed(
            url === PROMO_LISTING_URL ? listing : pages.find((p) => p.pageUrl === url)!.html
          ),
        captureCards: (url) =>
          Effect.sync(() => {
            events.push(`fetch:${url}`)
            const page = pages.find((candidate) => candidate.pageUrl === url)!
            return {
              html: page.html,
              captureAttempted: true,
              cards: page.keys.map((key): CardCapture => ({
                key,
                bytes: new Uint8Array(CROP_BYTES).fill(7),
                contentType: 'image/jpeg',
              })),
            }
          }),
      }),
      uploadEvidence: (pageUrl: string, items: readonly CatalogItem[]) => {
        ledger.push({
          pageUrl,
          heldBefore: retainedBytes(settledSoFar),
          pageBytes: retainedBytes(items),
        })
        return uploader(pageUrl, items).pipe(
          Effect.tap((settled) =>
            Effect.sync(() => {
              settledSoFar.push(...settled)
              events.push(`settle:${pageUrl}`)
            })
          )
        )
      },
    }

    clock.start('fetch')
    const items = await Effect.runPromise(plugin.listItems(ctx))
    clock.stop('fetch')

    // All six crops PUT once, on the SAME navigation per page (three pages,
    // no extra visit) — and each page settled BEFORE the next was fetched.
    expect(puts).toHaveLength(pages.length * 2)
    expect(events).toEqual([
      `fetch:${pages[0]!.pageUrl}`,
      `settle:${pages[0]!.pageUrl}`,
      `fetch:${pages[1]!.pageUrl}`,
      `settle:${pages[1]!.pageUrl}`,
      `fetch:${pages[2]!.pageUrl}`,
      `settle:${pages[2]!.pageUrl}`,
    ])

    // THE BOUND (issue #31): every page was settled holding exactly its own
    // crops, and nothing from an earlier page was still resident. The peak
    // the instrumented retention point ever saw is one page's bytes —
    // against three pages' worth captured.
    expect(ledger.map((row) => row.pageBytes)).toEqual([
      CROP_BYTES * 2,
      CROP_BYTES * 2,
      CROP_BYTES * 2,
    ])
    expect(ledger.every((row) => row.heldBefore === 0)).toBe(true)
    const peakRetained = Math.max(...ledger.map((row) => row.heldBefore + row.pageBytes))
    expect(peakRetained).toBe(CROP_BYTES * 2)
    expect(peakRetained).toBeLessThan(pages.length * CROP_BYTES * 2)

    // Nothing that survives the page carries bytes; each item carries only
    // its own object URL. The run-level item list is what the pipeline sees.
    expect(retainedBytes(items)).toBe(0)
    expect(retainedBytes(settledSoFar)).toBe(0)
    expect(items).toHaveLength(pages.length * 2)
    for (const item of items) {
      expect(item.evidence).toBeNull()
      const page = pages.find((candidate) => candidate.pageUrl === item.pageUrl)!
      const expectedUrls = page.keys.map(
        (key) => `/api/brochures/alfamart/20261101/${itemEvidenceFilename(page.pageUrl, key)}`
      )
      expect(expectedUrls).toContain(item.evidenceUrl)
    }
    // The shortfall never fires: every parsed item got its crop, every PUT
    // succeeded, and the run recorded all six objects uploaded.
    expect(ctx.warnings.some((warning) => warning.includes('card crops'))).toBe(false)
    expect(warnings).toEqual([])
    expect(entry.brochuresUploaded).toBe(pages.length * 2)
    // Timing stays attributed: the PUT time is uploadMs, and the fetch span
    // the uploads interrupted is not charged for it (issue #409).
    expect(clock.ms('upload')).toBe(pages.length * 2 * 100)
    expect(clock.ms('fetch')).toBe(0)
  })

  it('degrades a failed page to the campaign URL and still settles the next page', async () => {
    // A page-level upload failure (here a permanent 4xx on page A) must stay
    // a warning: the fetch continues, page B still uploads, and every item
    // publishes — page A on its campaign URL, page B on its crop.
    const stateDir = await tempStateDir('rumaq-pipeline')
    const pageA = 'https://alfagift.id/promo/Failure-Page-A'
    const pageB = 'https://alfagift.id/promo/Failure-Page-B'
    const keysA = ['/p/failure-a-1-111', '/p/failure-a-2-222']
    const keysB = ['/p/failure-b-1-333', '/p/failure-b-2-444']
    const cards = (keys: string[]): CardCapture[] =>
      keys.map((key) => ({
        key,
        bytes: new Uint8Array([0xff, 0xd8, key.length]),
        contentType: 'image/jpeg',
      }))
    const anchors = (keys: string[], label: string) =>
      keys.map((key, i) => `<a href="${key}"><p>${label} ${i}</p><p>Rp 10.000</p></a>`).join('')
    const listing = `<html><body><a href="${pageA}">a</a><a href="${pageB}">b</a></body></html>`
    const browser = fakeBrowserLauncher(
      {
        'promo/Failure-Page-A': `<html><body>${anchors(keysA, 'Failure A')}</body></html>`,
        'promo/Failure-Page-B': `<html><body>${anchors(keysB, 'Failure B')}</body></html>`,
        'alfagift.id/promo': listing,
      },
      {
        cards: (url) => (url === pageA ? cards(keysA) : url === pageB ? cards(keysB) : []),
      }
    )
    const failedKeys = new Set(keysA.map((key) => itemEvidenceFilename(pageA, key)))
    const putUrls: string[] = []
    const posted: IngestPayloadV2[] = []
    const publishFetch = async (url: string, init?: RequestInit) => {
      if (url.endsWith('/api/internal/canonical-index')) {
        return new Response(JSON.stringify(canonicalIndexFixture()), { status: 200 })
      }
      if (url.includes('/api/internal/brochures/')) {
        putUrls.push(url)
        const file = decodeURIComponent(url.split('/').at(-1)!)
        // Page A is refused as a permanent 4xx (no retry ladder), page B
        // succeeds — the failure must stay page-local.
        return failedKeys.has(file)
          ? new Response('bad request', { status: 400 })
          : new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      if (url.endsWith('/api/internal/ingest/runs')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      const payload = JSON.parse(init!.body as string) as IngestPayloadV2
      posted.push(payload)
      return new Response(JSON.stringify(receiptForPayload(payload)), { status: 200 })
    }
    const status = await Effect.runPromise(
      runPipeline({
        launcher: browser.launcher,
        embedClient: stubEmbedClient,
        verifyClient: stubVerifyClient,
        decisionClient: stubDecisionClient,
        researchClient: stubResearchClient,
        stateDir,
        stores: ['alfamart'],
        dryRun: false,
        fetch: async () => new Response('<html><body></body></html>', { status: 200 }),
        renderPdf: silentIndomaretRender,
        ocrClient: noOcr,
        publishFetch,
        ingestUrl: 'https://api.example.com/api/internal/ingest/prices',
        ingestSecret: 's3cret',
        sleep: noSleep,
        now: () => new Date('2026-11-01T23:00:05Z'),
        log: () => {},
      })
    )
    expect(status.stage).toBe('done')
    // Two refused PUTs on page A (400 is fatal: one request each) and two
    // accepted on page B — the run kept going instead of failing the store.
    expect(putUrls).toHaveLength(4)
    const warnings = status.stores['alfamart']!.warnings ?? []
    expect(
      warnings.some(
        (warning) => warning.includes('2/2 card crop upload(s) failed') && warning.includes(pageA)
      )
    ).toBe(true)
    expect(status.stores['alfamart']!.error).toBeUndefined()
    // The shortfall measure reads the page's BYTES, before the settle releases
    // them (issue #31, thermos A1): page A's two crops were captured and only
    // their PUTs were refused, so no capture-gap line may blame the capture
    // leg. This is the ordering's only observable consequence — measuring
    // after the settle sees items with neither bytes nor URL and warns
    // "captured 0/2", re-attributing an object-store failure to the browser.
    expect(warnings.some((warning) => warning.includes('Alfamart: captured '))).toBe(false)

    const items = posted[0]!.items.filter((item) => item.storeSlug === 'alfamart')
    expect(items).toHaveLength(4)
    for (const item of items) {
      if (item.sourceUrl === pageA) {
        // No crop means the warning path: today's campaign-URL evidence.
        expect(item.brochureUrl).toBe(pageA)
      } else {
        const expected = keysB.map(
          (key) => `/api/brochures/alfamart/20261101/${itemEvidenceFilename(pageB, key)}`
        )
        expect(expected).toContain(item.brochureUrl)
        expect(item.sourceUrl).toBe(pageB)
      }
    }
  })

  it('names the crops a plugin captured but never settled (issue #31, thermos B1)', () => {
    // The pipeline can no longer make the handoff happen — only notice that it
    // did not. Without this line a plugin that captures and forgets to call
    // `FetchContext.uploadEvidence` loses its crops in silence: the shortfall
    // measure already saw them captured, and the payload reads only the URL.
    const pageUrl = 'https://alfagift.id/promo/Unsettled'
    const crop: ItemEvidence = {
      bytes: new Uint8Array([0xff, 0xd8, 1]),
      contentType: 'image/jpeg',
      key: '/p/unsettled-1',
    }
    const item = (name: string, withCrop: boolean): CatalogItem => ({
      name,
      price: 1000,
      pageUrl,
      ...(withCrop ? { evidence: crop } : {}),
    })

    // A settled (or capture-less) run says nothing.
    expect(unsettledEvidenceWarning('alfamart', [item('a', false), item('b', false)])).toBeNull()
    expect(unsettledEvidenceWarning('alfamart', [])).toBeNull()
    const warning = unsettledEvidenceWarning('alfamart', [item('a', true), item('b', false)])
    expect(warning).toContain('alfamart: 1 of 2 captured item crop(s) reached the stage unsettled')
    expect(warning).toContain('FetchContext.uploadEvidence')
    expect(warning).toContain(pageUrl)
  })
})
