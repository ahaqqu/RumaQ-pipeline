import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, describe, expect, it } from 'vite-plus/test'
import { Effect } from 'effect'
import * as v from 'valibot'

import {
  advanceRunRequestSchema,
  appendRunEventRequestSchema,
  capturePageHeadersSchema,
  ingestRunRequestSchema,
  registerCampaignRevisionRequestSchema,
  revisionCoverageRequestSchema,
  runTransitions,
  type CampaignRevisionState,
  type InternalSourceResponse,
  type RunState,
} from '@rumaq/contract-v2'
import type { PlainFetcher } from '../../src/fetch/plain.js'
import { writeFreezeBundle } from '../../src/discovery/freeze.js'
import { createInternalDiscoveryClient } from '../../src/discovery/internal-client.js'
import {
  buildDiscoveryManifest,
  formatWibDate,
  hubRevisionManifestPayload,
} from '../../src/discovery/manifest.js'
import { runDiscover } from '../../src/discovery/run-discover.js'
import { DiscoverySentinelError } from '../../src/discovery/sentinels.js'
import { discoveryStatePath } from '../../src/discovery/state-v2.js'
import {
  fetchAndCaptureSuperindoHubs,
  SUPERINDO_KATALOG_URL,
  SUPERINDO_KORAN_URL,
  SUPERINDO_STORE_CODE,
} from '../../src/discovery/superindo-v2.js'
import { loadSuperindoHtmlFixture, makeSyntheticJpeg } from './fixtures.js'

const SCRAPER_ROOT = fileURLToPath(new URL('../..', import.meta.url))
const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const activeServers: Server[] = []

afterEach(async () => {
  while (activeServers.length > 0) {
    const server = activeServers.pop()!
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeUuid(n: number): string {
  return `01930000-0000-7000-8000-${String(n).padStart(12, '0')}`
}

interface FakeServerState {
  source: InternalSourceResponse | null
  forceHashMismatchOnPageNo?: number
  failConfirmOnSecondRevision?: boolean
  runs: Map<
    string,
    {
      status: RunState
      quarantined: boolean
      events: Array<{ seq: number; eventType: string; payload: unknown }>
    }
  >
  campaigns: Map<string, string>
  revisions: Map<
    string,
    {
      campaignId: string
      revisionNo: number
      coverageState: CampaignRevisionState
      discoveredPages: number
      version: number
      validDuring: { lower: string; upper: string } | null
      pages: Map<
        number,
        {
          pageId: string
          sha256Hex: string
          sizeBytes: number
          mimeType: string
          headers: Record<string, string>
        }
      >
      blockReason?: string
    }
  >
  idempotency: Map<string, { status: number; body: unknown }>
}

async function readRawBody(req: IncomingMessage): Promise<Uint8Array> {
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return new Uint8Array(Buffer.concat(chunks))
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const json = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(json)
}

async function startFakeInternalServer(
  token: string,
  opts: {
    source?: InternalSourceResponse | null
    forceHashMismatchOnPageNo?: number
    failConfirmOnSecondRevision?: boolean
  } = {}
): Promise<{ baseUrl: string; state: FakeServerState }> {
  let uuidSeq = 100
  let confirmCalls = 0
  const state: FakeServerState = {
    source:
      opts.source === undefined
        ? {
            storeSourceId: '01930000-0000-7000-8000-000000000201',
            storeCode: SUPERINDO_STORE_CODE,
            name: 'Superindo (Jabodetabek-Palembang)',
            pluginSlug: 'superindo',
            retailerId: '01930000-0000-7000-8000-000000000001',
            retailerSlug: 'superindo',
            retailerName: 'Superindo',
            regionId: '01930000-0000-7000-8000-000000000101',
            regionCode: 'jabodetabek-palembang',
            regionName: 'Jabodetabek-Palembang',
            runMode: 'manual_only',
            publicVisibility: 'hidden',
            certificationState: 'uncertified',
            runnable: true,
            version: 1,
          }
        : opts.source,
    forceHashMismatchOnPageNo: opts.forceHashMismatchOnPageNo,
    failConfirmOnSecondRevision: opts.failConfirmOnSecondRevision,
    runs: new Map(),
    campaigns: new Map(),
    revisions: new Map(),
    idempotency: new Map(),
  }

  const server = createServer(async (req, res) => {
    const auth = req.headers.authorization
    if (auth !== `Bearer ${token}`) {
      return sendJson(res, 401, { error: 'unauthorized' })
    }
    const urlPath = (req.url ?? '').split('?')[0]!
    const method = req.method ?? 'GET'

    if (method === 'GET' && urlPath.startsWith('/internal/v1/sources/')) {
      const code = urlPath.slice('/internal/v1/sources/'.length)
      if (!state.source || state.source.storeCode !== code) {
        return sendJson(res, 404, { error: 'source_not_found' })
      }
      return sendJson(res, 200, state.source)
    }

    if (method === 'POST' && urlPath === '/internal/v1/runs') {
      const key = String(req.headers['idempotency-key'] ?? '')
      if (!key) return sendJson(res, 400, { error: 'bad_request' })
      if (state.idempotency.has(`runs:${key}`)) {
        const stored = state.idempotency.get(`runs:${key}`)!
        return sendJson(res, stored.status, stored.body)
      }
      const raw = Buffer.from(await readRawBody(req)).toString('utf8')
      const parsed = v.safeParse(ingestRunRequestSchema, JSON.parse(raw))
      if (!parsed.success) return sendJson(res, 400, { error: 'bad_request' })
      const runId = makeUuid(++uuidSeq)
      state.runs.set(runId, { status: 'queued', quarantined: false, events: [] })
      const body = { runId, status: 'queued' as const }
      state.idempotency.set(`runs:${key}`, { status: 201, body })
      return sendJson(res, 201, body)
    }

    const stateMatch = /^\/internal\/v1\/runs\/([^/]+)\/state$/.exec(urlPath)
    if (method === 'POST' && stateMatch) {
      const runId = stateMatch[1]!
      const run = state.runs.get(runId)
      if (!run) return sendJson(res, 404, { error: 'not_found' })
      if (run.quarantined) return sendJson(res, 409, { error: 'run_quarantined' })
      const parsed = v.safeParse(
        advanceRunRequestSchema,
        JSON.parse(Buffer.from(await readRawBody(req)).toString('utf8'))
      )
      if (!parsed.success) return sendJson(res, 400, { error: 'bad_request' })
      if (run.status !== parsed.output.to) {
        const allowed = runTransitions[run.status] as readonly RunState[]
        if (!allowed.includes(parsed.output.to)) {
          return sendJson(res, 422, { error: 'illegal_transition' })
        }
        run.status = parsed.output.to
      }
      return sendJson(res, 200, { runId, status: run.status })
    }

    const eventsMatch = /^\/internal\/v1\/runs\/([^/]+)\/events$/.exec(urlPath)
    if (method === 'POST' && eventsMatch) {
      const runId = eventsMatch[1]!
      const run = state.runs.get(runId)
      if (!run) return sendJson(res, 404, { error: 'not_found' })
      if (run.quarantined) return sendJson(res, 409, { error: 'run_quarantined' })
      const parsed = v.safeParse(
        appendRunEventRequestSchema,
        JSON.parse(Buffer.from(await readRawBody(req)).toString('utf8'))
      )
      if (!parsed.success) return sendJson(res, 400, { error: 'bad_request' })
      const seq = run.events.length + 1
      run.events.push({ seq, eventType: parsed.output.eventType, payload: parsed.output.payload })
      return sendJson(res, 201, {
        runId,
        seq,
        eventType: parsed.output.eventType,
        recordedAt: '2026-05-12T03:00:00.000Z',
      })
    }

    if (method === 'POST' && urlPath === '/internal/v1/campaigns/revisions') {
      const key = String(req.headers['idempotency-key'] ?? '')
      if (!key) return sendJson(res, 400, { error: 'bad_request' })
      if (state.idempotency.has(`rev:${key}`)) {
        const stored = state.idempotency.get(`rev:${key}`)!
        return sendJson(res, stored.status, stored.body)
      }
      const parsed = v.safeParse(
        registerCampaignRevisionRequestSchema,
        JSON.parse(Buffer.from(await readRawBody(req)).toString('utf8'))
      )
      if (!parsed.success) return sendJson(res, 400, { error: 'bad_request' })
      if (!state.source?.runnable) return sendJson(res, 403, { error: 'source_not_runnable' })
      const campKey = `${parsed.output.storeSourceId}:${parsed.output.sourceCampaignRef}`
      const campaignId = state.campaigns.get(campKey) ?? makeUuid(++uuidSeq)
      state.campaigns.set(campKey, campaignId)
      const revisionNo =
        [...state.revisions.values()].filter((r) => r.campaignId === campaignId).length + 1
      const revisionId = makeUuid(++uuidSeq)
      state.revisions.set(revisionId, {
        campaignId,
        revisionNo,
        coverageState: 'capturing',
        discoveredPages: parsed.output.discoveredPages,
        version: 2,
        validDuring: parsed.output.validDuring ?? null,
        pages: new Map(),
      })
      const body = {
        campaignId,
        revisionId,
        revisionNo,
        coverageState: 'capturing' as const,
        version: 2,
      }
      state.idempotency.set(`rev:${key}`, { status: 201, body })
      return sendJson(res, 201, body)
    }

    const pageMatch = /^\/internal\/v1\/campaigns\/revisions\/([^/]+)\/pages\/(\d+)$/.exec(urlPath)
    if (method === 'PUT' && pageMatch) {
      const revisionId = pageMatch[1]!
      const pageNo = Number(pageMatch[2]!)
      const rev = state.revisions.get(revisionId)
      if (!rev) return sendJson(res, 404, { error: 'not_found' })
      if (rev.coverageState !== 'capturing') {
        return sendJson(res, 409, { error: 'illegal_revision_state' })
      }
      const headersParsed = v.safeParse(capturePageHeadersSchema, {
        'content-type': req.headers['content-type'],
        'x-evidence-sha256': req.headers['x-evidence-sha256'],
        'x-evidence-source-url': req.headers['x-evidence-source-url'],
        'x-evidence-attribution': req.headers['x-evidence-attribution'],
        'x-run-id': req.headers['x-run-id'],
      })
      if (!headersParsed.success) return sendJson(res, 400, { error: 'bad_request' })
      const run = state.runs.get(headersParsed.output['x-run-id'])
      if (!run) return sendJson(res, 404, { error: 'not_found' })
      if (run.quarantined) return sendJson(res, 409, { error: 'run_quarantined' })

      const bytes = await readRawBody(req)
      const sha = createHash('sha256').update(bytes).digest('hex')
      if (
        sha !== headersParsed.output['x-evidence-sha256'] ||
        state.forceHashMismatchOnPageNo === pageNo
      ) {
        run.quarantined = true
        return sendJson(res, 422, { error: 'hash_mismatch' })
      }

      const existing = rev.pages.get(pageNo)
      if (existing) {
        if (existing.sha256Hex !== sha) return sendJson(res, 409, { error: 'page_conflict' })
        return sendJson(res, 200, {
          pageId: existing.pageId,
          revisionId,
          pageNo,
          sha256Hex: existing.sha256Hex,
          sizeBytes: existing.sizeBytes,
          mimeType: existing.mimeType,
          outcome: 'replayed',
        })
      }

      const pageId = makeUuid(++uuidSeq)
      rev.pages.set(pageNo, {
        pageId,
        sha256Hex: sha,
        sizeBytes: bytes.byteLength,
        mimeType: headersParsed.output['content-type'],
        headers: {
          sourceUrl: headersParsed.output['x-evidence-source-url'],
          attribution: headersParsed.output['x-evidence-attribution'],
          runId: headersParsed.output['x-run-id'],
        },
      })
      return sendJson(res, 201, {
        pageId,
        revisionId,
        pageNo,
        sha256Hex: sha,
        sizeBytes: bytes.byteLength,
        mimeType: headersParsed.output['content-type'],
        outcome: 'captured',
      })
    }

    const covMatch = /^\/internal\/v1\/campaigns\/revisions\/([^/]+)\/coverage$/.exec(urlPath)
    if (method === 'POST' && covMatch) {
      const revisionId = covMatch[1]!
      const rev = state.revisions.get(revisionId)
      if (!rev) return sendJson(res, 404, { error: 'not_found' })
      const parsed = v.safeParse(
        revisionCoverageRequestSchema,
        JSON.parse(Buffer.from(await readRawBody(req)).toString('utf8'))
      )
      if (!parsed.success) return sendJson(res, 400, { error: 'bad_request' })
      const run = state.runs.get(parsed.output.runId)
      if (!run) return sendJson(res, 404, { error: 'not_found' })
      if (
        parsed.output.expectedVersion !== undefined &&
        parsed.output.expectedVersion !== rev.version
      ) {
        return sendJson(res, 409, { error: 'revision_conflict' })
      }
      if (parsed.output.action === 'confirm_captured') {
        confirmCalls += 1
        if (state.failConfirmOnSecondRevision && confirmCalls === 2) {
          return sendJson(res, 422, { error: 'coverage_incomplete' })
        }
        if (run.quarantined) return sendJson(res, 409, { error: 'run_quarantined' })
        if (rev.pages.size !== rev.discoveredPages) {
          return sendJson(res, 422, { error: 'coverage_incomplete' })
        }
        run.events.push({
          seq: run.events.length + 1,
          eventType: 'discovery.completed',
          payload: { revisionId },
        })
        return sendJson(res, 200, {
          revisionId,
          coverageState: rev.coverageState,
          discoveredPages: rev.discoveredPages,
          capturedPages: rev.pages.size,
          version: rev.version,
        })
      }
      rev.coverageState = parsed.output.to
      rev.version += 1
      rev.blockReason = parsed.output.reasonCode
      run.events.push({
        seq: run.events.length + 1,
        eventType: 'discovery.blocked',
        payload: { revisionId, to: parsed.output.to, reasonCode: parsed.output.reasonCode },
      })
      return sendJson(res, 200, {
        revisionId,
        coverageState: rev.coverageState,
        discoveredPages: rev.discoveredPages,
        capturedPages: rev.pages.size,
        version: rev.version,
      })
    }

    return sendJson(res, 404, { error: 'not_found' })
  })

  activeServers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as { port: number }
  return { baseUrl: `http://127.0.0.1:${address.port}`, state }
}

async function createFrozenBundleForDate(dateIso: string): Promise<string> {
  const freezeDir = makeTempDir('p4-e2e-freeze-')
  let seq = 0
  const fetcher: PlainFetcher = {
    fetchHtml(url) {
      if (url === SUPERINDO_KATALOG_URL) {
        return Effect.succeed(loadSuperindoHtmlFixture('katalog-super-hemat.html'))
      }
      if (url === SUPERINDO_KORAN_URL) {
        return Effect.succeed(loadSuperindoHtmlFixture('promo-koran.html'))
      }
      return Effect.die(new Error(`Unexpected url ${url}`))
    },
    fetchRendered(url) {
      return this.fetchHtml(url)
    },
    fetchBytes() {
      seq += 1
      return Effect.succeed({ bytes: makeSyntheticJpeg(seq), contentType: 'image/jpeg' })
    },
    fetchDocument(url) {
      return Effect.die(new Error(`Unexpected doc ${url}`))
    },
    async close() {},
  }
  const { katalog, koran } = await fetchAndCaptureSuperindoHubs({ fetcher })
  const d = new Date(dateIso)
  const { manifest } = buildDiscoveryManifest({
    katalog,
    koran,
    capturedAtUtc: d.toISOString(),
    capturedDateWib: formatWibDate(d),
    pipelineReleaseRef: 'rumaq-pipeline@e2etest',
    replayMode: false,
  })
  await writeFreezeBundle({ freezeDir, manifest, katalog, koran })
  return freezeDir
}

describe('end-to-end replay against local fake /internal/v1 server', () => {
  it('replays both hubs under D2/D3 Option A, verifies headers/bytes, and advances novelty strictly after ack', async () => {
    const token = 'test-ingest-token'
    const { baseUrl, state } = await startFakeInternalServer(token)
    const freezeDir = await createFrozenBundleForDate('2026-05-12T03:00:00.000Z')
    const stateDir = makeTempDir('p4-e2e-state-')

    const res1 = await runDiscover({
      replayDir: freezeDir,
      stateDir,
      offline: false,
      ingestUrl: baseUrl,
      ingestToken: token,
      now: () => new Date('2026-05-12T03:00:00.000Z'),
    })

    expect(res1.runId).toBeTruthy()
    expect(res1.stateUpdated).toBe(true)
    expect(res1.hubs).toHaveLength(2)

    const run = state.runs.get(res1.runId!)!
    // D3 Option A: discover ends cleanly in capturing with discovery.completed event
    expect(run.status).toBe('capturing')
    expect(run.events.filter((e) => e.eventType === 'discovery.completed')).toHaveLength(2)
    expect(run.events.filter((e) => e.eventType === 'discovery.page_captured')).toHaveLength(12)

    // D2 Option A: 2 distinct campaigns/revisions (11 katalog + 1 promo-koran)
    expect(state.revisions.size).toBe(2)
    const revs = [...state.revisions.values()]
    expect(revs.map((r) => r.discoveredPages)).toEqual([11, 1])
    expect(revs[0]!.validDuring).toBeNull()
    expect(revs[1]!.validDuring).toEqual({ lower: '2026-05-11', upper: '2026-05-15' })
    expect(revs[0]!.pages.get(1)!.headers).toEqual({
      sourceUrl: SUPERINDO_KATALOG_URL,
      attribution: 'Superindo Indonesia',
      runId: res1.runId!,
    })

    const v2StatePath = discoveryStatePath(stateDir, SUPERINDO_STORE_CODE)
    expect(existsSync(v2StatePath)).toBe(true)
    const persisted = JSON.parse(readFileSync(v2StatePath, 'utf8')) as {
      processedSha256: string[]
      lastRunId: string
    }
    expect(persisted.processedSha256).toHaveLength(12)
    expect(persisted.lastRunId).toBe(res1.runId)

    // Direct idempotent revision & page replay check (same Idempotency-Key -> same revisionId,
    // same page -> HTTP 200 outcome: 'replayed')
    const client = createInternalDiscoveryClient({ baseUrl, token })
    const koranRevId = res1.hubs[1]!.revisionId!
    const koranSlice = hubRevisionManifestPayload(res1.manifest, res1.manifest.hubs[1]!)
    const replayedRev = await client.registerCampaignRevision(
      `${res1.runId!}:promo-koran:register`,
      {
        runId: res1.runId!,
        storeSourceId: state.source!.storeSourceId,
        sourceCampaignRef: res1.hubs[1]!.sourceCampaignRef,
        title: res1.manifest.hubs[1]!.title,
        validDuring: { lower: '2026-05-11', upper: '2026-05-15' },
        discoveredPages: 1,
        manifestSha256Hex: koranSlice.manifestSha256Hex,
        manifest: koranSlice.manifest,
      }
    )
    expect(replayedRev.revisionId).toBe(koranRevId)

    const koranPageMeta = res1.manifest.hubs[1]!.pages[0]!
    const koranPageBytes = readFileSync(
      path.join(freezeDir, 'pages', `${koranPageMeta.sha256Hex}.jpg`)
    )
    const replayedPage = await client.putCampaignRevisionPage({
      revisionId: koranRevId,
      pageNo: 1,
      bytes: koranPageBytes,
      mimeType: koranPageMeta.mimeType,
      sha256Hex: koranPageMeta.sha256Hex,
      sourceUrl: koranPageMeta.sourceUrl,
      attribution: koranPageMeta.attribution,
      runId: res1.runId!,
    })
    expect(replayedPage.outcome).toBe('replayed')

    // A second full replay run allocates revisionNo = 2 on the same campaigns cleanly
    const res2 = await runDiscover({
      replayDir: freezeDir,
      stateDir,
      offline: false,
      ingestUrl: baseUrl,
      ingestToken: token,
      now: () => new Date('2026-05-12T03:00:00.000Z'),
    })
    expect(res2.runId).not.toBe(res1.runId)
    expect(res2.hubs[0]!.revisionNo).toBe(2)
    expect(res2.hubs[1]!.revisionNo).toBe(2)
  })

  it('novelty-after-ack invariant: leaves state.json untouched when page upload fails or confirm fails', async () => {
    const token = 'test-ingest-token'
    const freezeDir = await createFrozenBundleForDate('2026-05-12T03:00:00.000Z')

    const { baseUrl: hashUrl, state: hashState } = await startFakeInternalServer(token, {
      forceHashMismatchOnPageNo: 1,
    })
    const stateDir1 = makeTempDir('p4-e2e-fail1-')
    await expect(
      runDiscover({
        replayDir: freezeDir,
        stateDir: stateDir1,
        offline: false,
        ingestUrl: hashUrl,
        ingestToken: token,
      })
    ).rejects.toThrow(/422|hash_mismatch/)
    expect(existsSync(discoveryStatePath(stateDir1, SUPERINDO_STORE_CODE))).toBe(false)
    expect([...hashState.revisions.values()][0]!.coverageState).toBe('coverage_failed')

    const { baseUrl: confirmUrl, state: confirmState } = await startFakeInternalServer(token, {
      failConfirmOnSecondRevision: true,
    })
    const stateDir2 = makeTempDir('p4-e2e-fail2-')
    await expect(
      runDiscover({
        replayDir: freezeDir,
        stateDir: stateDir2,
        offline: false,
        ingestUrl: confirmUrl,
        ingestToken: token,
      })
    ).rejects.toThrow(/coverage_incomplete/)
    expect(existsSync(discoveryStatePath(stateDir2, SUPERINDO_STORE_CODE))).toBe(false)
    expect([...confirmState.runs.values()][0]!.status).toBe('failed')
    // Partial confirm_captured cleanup: BOTH hub revisions must be coverage_failed
    // (hub 0 must NOT stay orphaned in capturing when hub 1 fails confirm_captured)
    const confirmRevs = [...confirmState.revisions.values()]
    expect(confirmRevs).toHaveLength(2)
    expect(confirmRevs.map((r) => r.coverageState)).toEqual(['coverage_failed', 'coverage_failed'])
  })

  it('marks promo-koran review_required on validity_ambiguous while preserving bytes and keeping state untouched', async () => {
    const token = 'test-ingest-token'
    const { baseUrl, state } = await startFakeInternalServer(token)
    // Caption is 11-14 Mei, captured in December -> > 30 d -> validity_ambiguous
    const freezeDir = await createFrozenBundleForDate('2026-12-06T03:00:00.000Z')
    const stateDir = makeTempDir('p4-e2e-ambig-')

    let caught: unknown
    try {
      await runDiscover({
        replayDir: freezeDir,
        stateDir,
        offline: false,
        ingestUrl: baseUrl,
        ingestToken: token,
      })
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(DiscoverySentinelError)
    expect((caught as DiscoverySentinelError).code).toBe('validity_ambiguous')
    expect(existsSync(discoveryStatePath(stateDir, SUPERINDO_STORE_CODE))).toBe(false)

    const revs = [...state.revisions.values()]
    expect(revs).toHaveLength(2)
    expect(revs[0]!.coverageState).toBe('coverage_failed')
    expect(revs[1]!.coverageState).toBe('review_required')
    expect(revs[1]!.blockReason).toBe('validity_ambiguous')
    expect(revs[1]!.pages.size).toBe(1)
    expect([...state.runs.values()][0]!.status).toBe('failed')
  })

  it('aborts with source_not_runnable when preflight returns disabled source', async () => {
    const token = 'test-ingest-token'
    const { baseUrl, state } = await startFakeInternalServer(token, {
      source: {
        storeSourceId: '01930000-0000-7000-8000-000000000201',
        storeCode: SUPERINDO_STORE_CODE,
        name: 'Superindo (Jabodetabek-Palembang)',
        pluginSlug: 'superindo',
        retailerId: '01930000-0000-7000-8000-000000000001',
        retailerSlug: 'superindo',
        retailerName: 'Superindo',
        regionId: '01930000-0000-7000-8000-000000000101',
        regionCode: 'jabodetabek-palembang',
        regionName: 'Jabodetabek-Palembang',
        runMode: 'disabled',
        publicVisibility: 'hidden',
        certificationState: 'uncertified',
        runnable: false,
        version: 1,
      },
    })
    const freezeDir = await createFrozenBundleForDate('2026-05-12T03:00:00.000Z')
    let caught: unknown
    try {
      await runDiscover({
        replayDir: freezeDir,
        offline: false,
        ingestUrl: baseUrl,
        ingestToken: token,
      })
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(DiscoverySentinelError)
    expect((caught as DiscoverySentinelError).code).toBe('source_not_runnable')
    expect(state.runs.size).toBe(0)
  })

  it('CLI proof: runs discover --replay --offline cleanly with OPEN_ROUTER_KEY unset and RUMAQ_PUBLISH=true, and rejects --publish', async () => {
    const freezeDir = await createFrozenBundleForDate('2026-05-12T03:00:00.000Z')
    const stateDir = makeTempDir('p4-cli-state-')
    const cleanEnv: NodeJS.ProcessEnv = { ...process.env, RUMAQ_PUBLISH: 'true' }
    delete cleanEnv.OPEN_ROUTER_KEY

    const stdout = execFileSync(
      'bun',
      ['src/main.ts', 'discover', `--replay=${freezeDir}`, `--state-dir=${stateDir}`, '--offline'],
      { cwd: SCRAPER_ROOT, env: cleanEnv, encoding: 'utf8' }
    )
    expect(stdout).toContain('[discover] ok')
    expect(stdout).toContain('totalPages=12')

    let failedExit = 0
    let stderr = ''
    try {
      execFileSync(
        'bun',
        ['src/main.ts', 'discover', `--replay=${freezeDir}`, '--offline', '--publish'],
        { cwd: SCRAPER_ROOT, env: cleanEnv, encoding: 'utf8', stdio: 'pipe' }
      )
    } catch (err) {
      const execErr = err as { status?: number; stderr?: string }
      failedExit = execErr.status ?? 0
      stderr = execErr.stderr ?? ''
    }
    expect(failedExit).toBe(1)
    expect(stderr).toContain('--publish is forbidden')
  })
})
