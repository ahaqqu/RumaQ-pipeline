// Shared stubs for the pipeline-level test files (pipeline.test.ts and the
// per-store E2E stories in test/pipeline/*.test.ts — review B1): the minimal
// working indomaret chain every scenario rides, the deterministic Gemini
// stubs, and the live-publish capture. Lives outside any test module so the
// stories import it without importing a test file.

import { readFileSync } from 'node:fs'

import { Effect } from 'effect'
import { parse } from 'valibot'

import {
  runReportSchema,
  type IngestPayloadV2,
  type IngestReceipt,
  type RunReport,
} from '@rumaq/contract'

import type { DecisionClient } from '../../src/categorize/decision.js'
import { DecisionError } from '../../src/categorize/decision.js'
import type { ResearchClient } from '../../src/categorize/research.js'
import { ResearchError } from '../../src/categorize/research.js'
import type { EmbeddingClient } from '../../src/match/embedding.js'
import { fakeBrowserLauncher, fakeChatClient, fakeEmbeddingClient } from '../helpers.js'

export const noSleep = async () => {}

/**
 * The fake credential the offline pipeline scenarios run under (issue #58).
 * `runPipeline` now preflights OPEN_ROUTER_KEY before any fetch; every test
 * here injects fake model clients, so a non-blank fake key is all the gate
 * needs. It is never sent anywhere: the scenarios' clients are stubs.
 *
 * Tests that exercise the missing-key path pass a blank `openRouterApiKey`
 * override (which beats the environment) or delete the variable themselves —
 * see test/preflight.test.ts and the pipeline regression.
 */
export const TEST_OPENROUTER_KEY = 'sk-or-v1-test'
if (!process.env.OPEN_ROUTER_KEY?.trim()) process.env.OPEN_ROUTER_KEY = TEST_OPENROUTER_KEY

// Lotte rides the Tier-2 ladder in every pipeline run now; by default its
// listing page yields no promo images so the scoped scenarios stay focused.
export const emptyLotte = fakeBrowserLauncher('<html><body></body></html>')

// Indomaret rides every unscoped run now (issue #322). Its zero-brochure
// sentinel means an empty hub would redden any scenario that doesn't care
// about it, so scenarios get this minimal working chain — one brochure →
// detail with a pdfUrl → a tiny PDF — rendered by a stub into a page that
// the novelty gates SKIP (under 50 KB): the store runs, stays green, and
// contributes nothing, without a poppler dependency in CI.
export const INDOMARET_HUB_URL = 'https://www.indomaret.co.id/promosi/'
export const INDOMARET_PDF_URL = 'https://www.indomaret.co.id/wp-content/uploads/Fixture-29Okt.pdf'
const indomaretHubHtml =
  '<html><body><script>window.open("/paling-murah/", "_blank");</script></body></html>'
const indomaretDetailHtml =
  '<html><body><script>var flipbookOptions_0_x = ' +
  '{"pdfUrl":"https:\\/\\/www.indomaret.co.id\\/wp-content\\/uploads\\/Fixture-29Okt.pdf"};' +
  '</script></body></html>'
const indomaretPdf = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34])
export const silentIndomaretRender = () =>
  Effect.succeed([{ pageNo: 1, bytes: new Uint8Array(1024), format: 'png' as const }])

/**
 * The three indomaret branches every scenario fetch mock needs, in order.
 * The fallback mock may be sync or async (scopedOptions wraps async
 * pipeline fetch mocks with this), so the result mirrors its return.
 */
export function serveIndomaret(
  url: string,
  mock: () => Response | Promise<Response>
): Response | Promise<Response> {
  if (url === INDOMARET_HUB_URL) return new Response(indomaretHubHtml, { status: 200 })
  if (url === INDOMARET_PDF_URL) {
    return new Response(indomaretPdf, {
      status: 200,
      headers: { 'content-type': 'application/pdf' },
    })
  }
  if (url.includes('indomaret.co.id')) return new Response(indomaretDetailHtml, { status: 200 })
  return mock()
}

// Deterministic model stubs — a dev machine with OPEN_ROUTER_KEY (or the
// OCR-lab's GEMINI_API_KEY) in the environment must never make the test suite
// call a real API.
//
// Embedding vectors are one-hot per distinct text: two different names are
// orthogonal (cosine 0, so the embedding gate never merges them by accident)
// and an identical name maps to the same axis (it already resolves at gate 3).
// Matching is a hard dependency now, so the stub MUST return one vector per
// input — a short response is a real EmbeddingError and fails the run.
// Scenarios that need a specific similarity inject their own client.
//
// Issue #63: every vector shares ONE width — the cache is a single Float32
// matrix, so a growing-width one-hot (the pre-#63 stub) now trips the
// "refusing to mix vector spaces" guard. The width is production's 4,096
// dims, which keeps up to 4,096 distinct texts exactly orthogonal (this
// process-local map holds far fewer; the hard throw makes exhaustion a test
// bug, never a silent collision).
const STUB_EMBEDDING_DIMS = 4096
const stubVectorAxes = new Map<string, number[]>()
function stubEmbedding(text: string): number[] {
  let vector = stubVectorAxes.get(text)
  if (!vector) {
    const axis = stubVectorAxes.size
    if (axis >= STUB_EMBEDDING_DIMS) {
      throw new Error(
        `stubEmbedding: ${STUB_EMBEDDING_DIMS} distinct texts in one test process — ` +
          'orthogonal one-hot vectors need a bigger fixed width'
      )
    }
    vector = new Array(STUB_EMBEDDING_DIMS).fill(0)
    vector[axis] = 1
    stubVectorAxes.set(text, vector)
  }
  return vector
}

export const stubEmbedClient: EmbeddingClient = fakeEmbeddingClient((request) =>
  request.input.map((text) => stubEmbedding(text))
)
export const stubVerifyClient = fakeChatClient(() => 'YES')

/**
 * A decision client that always fails, so classification degrades to the sealed
 * rules head exactly like a missing key in production. Every pipeline
 * scenario injects it: categorization is unconditional now, and an ambient
 * OPEN_ROUTER_KEY on a dev machine must never make the suite call the real API
 * (the same rule the Gemini stubs follow).
 */
export const stubDecisionClient: DecisionClient = {
  classify: () =>
    Effect.fail(
      new DecisionError({ message: 'test stub: decision model unavailable (rules fallback)' })
    ),
}

/**
 * A research client that never answers (pipeline #177): the second pass for
 * flagged names stays OFFLINE in every scenario — a null-category name under
 * the always-failing decision stub would otherwise fire a real web-search
 * call, and the stub keeps the first pass's answer as the whole outcome (the
 * same degradation a production failure produces). Scenarios that exercise
 * the research pass inject their own scripted client.
 */
export const stubResearchClient: ResearchClient = {
  research: () =>
    Effect.fail(new ResearchError({ message: 'test stub: research pass unavailable' })),
}

export const ocrItems = [
  {
    name: 'Gula Pasir',
    brand: null,
    unit: '1 kg',
    price: 17000,
    promo: null,
    period: '22 - 28 Okt 2026',
  },
  { name: 'B', brand: null, unit: null, price: 5000, promo: null, period: null }, // name_too_short
]

/** The vendored valid canonical-index fixture (contract v2 §6.1). */
export function canonicalIndexFixture(): unknown {
  return JSON.parse(
    readFileSync(
      new URL('../../../../contract/fixtures/valid/canonical-index.json', import.meta.url),
      'utf8'
    )
  )
}

/**
 * Serve the canonical-index GET. Every live pipeline scenario now needs a
 * valid index before matching (§6.3), so fetch mocks wrap their fallback
 * with this instead of each one inventing an index body.
 */
export function serveCanonicalIndex(
  url: string,
  inner: () => Response | Promise<Response>
): Response | Promise<Response> {
  if (url.endsWith('/api/internal/canonical-index')) {
    return new Response(JSON.stringify(canonicalIndexFixture()), { status: 200 })
  }
  return inner()
}

/** One deterministic productId for every synthesized receipt product. */
const STUB_PRODUCT_ID = '0b6f6f0e-6e0e-4f0e-9a0e-0000000000ff'

/**
 * A schema-valid v2 ingest receipt with no products. Only for responses that
 * do not answer a prices POST (or a dry run, which never posts); a prices
 * response must echo the request's keys — see `receiptForPayload`.
 */
export function fakeIngestReceipt(over: Partial<IngestReceipt> = {}): IngestReceipt {
  return {
    schemaVersion: 2,
    scrapedAt: '2026-10-24T23:00:05Z',
    indexVersion: 42,
    accepted: 0,
    skipped: 0,
    productsCreated: 0,
    observationsUpserted: 0,
    products: [],
    ...over,
  }
}

/**
 * The receipt a real backend returns for `payload`: one product entry per
 * distinct productKey (§5), which the producer now checks before trusting the
 * run (thermos A4). Fakes that answer a prices POST must use this, or the
 * run fails with "receipt does not map the payload's productKeys".
 */
export function receiptForPayload(
  payload: IngestPayloadV2,
  over: Partial<IngestReceipt> = {}
): IngestReceipt {
  const productKeys = [...new Set(payload.items.map((item) => item.productKey))]
  return fakeIngestReceipt({
    scrapedAt: payload.scrapedAt,
    accepted: payload.items.length,
    productsCreated: productKeys.length,
    observationsUpserted: payload.items.length,
    products: productKeys.map((productKey) => ({
      productKey,
      productId: STUB_PRODUCT_ID,
      status: 'created' as const,
    })),
    ...over,
  })
}

/** Live-publish fetch capturing run reports and price payloads; all accepted. */
export function makeReportCapture(
  overrides: { canonicalIndex?: unknown; receipt?: Partial<IngestReceipt> } = {}
) {
  const reported: RunReport[] = []
  const posted: IngestPayloadV2[] = []
  const canonicalIndex = overrides.canonicalIndex ?? canonicalIndexFixture()
  return {
    reported,
    posted,
    publishFetch: async (url: string, init?: RequestInit) => {
      if (url.endsWith('/api/internal/canonical-index')) {
        return new Response(JSON.stringify(canonicalIndex), { status: 200 })
      }
      if (url.endsWith('/api/internal/ingest/runs')) {
        // Thermos B1 (issue #347): the real ingest route validates the body
        // with this strict schema (backend/src/apps/api.ts) — parsing here
        // makes the capture the no-drift proof, so a report field that drifts
        // from the contract fails these tests instead of silently 400ing the
        // report POST in production.
        reported.push(parse(runReportSchema, JSON.parse(init!.body as string)))
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      // Brochure image PUTs (issue #293) are accepted, never captured — the
      // body is bytes, not JSON.
      if (url.includes('/api/internal/brochures/')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      const payload = JSON.parse(init!.body as string) as IngestPayloadV2
      posted.push(payload)
      return new Response(JSON.stringify(receiptForPayload(payload, overrides.receipt)), {
        status: 200,
      })
    },
  }
}
