// The offline replay-backfill job (issue #373, checklist item 5): queue →
// classify (decision-model primary, rules fallback) → write-back, idempotent by the
// Worker's IS NULL guards. The Worker side here is a scripted fake fetch; the
// job never touches OCR, the outbox, or any store.

import { describe, expect, it } from 'vite-plus/test'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { runBackfill } from '../../src/categorize/backfill.js'
import type { DecisionClient } from '../../src/categorize/decision.js'
import { Effect } from 'effect'

const BASE = 'https://api.example.com'

function decisionAllConfident() {
  const calls: string[] = []
  const client: DecisionClient = {
    classify(name) {
      calls.push(name)
      return Effect.succeed({ choice: 'beras', confidence: 1 })
    },
  }
  return { client, calls }
}

describe('runBackfill (#373)', () => {
  it('drains the queue: classify each name, post bounded answers, stop when empty', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'rumaq-backfill-'))
    const pages = [
      {
        products: [
          { productKey: 'beras--ramos--5-kg', name: 'Beras Ramos 5kg' },
          { productKey: 'teh--sariwangi--25s', name: 'Teh Sariwangi 25s' },
        ],
        hasMore: true,
      },
      {
        products: [{ productKey: 'gula--gulaku--1-kg', name: 'Gula Gulaku 1kg' }],
        hasMore: false,
      },
      { products: [], hasMore: false },
    ]
    let pageIndex = 0
    const bodies: unknown[] = []
    const decision = decisionAllConfident()
    const summary = await Effect.runPromise(
      runBackfill({
        stateDir: dir,
        ingestUrl: `${BASE}/api/internal/ingest/prices`,
        ingestSecret: 's3cret',
        decisionClient: decision.client,
        fetch: async (url, init) => {
          if (url.includes('/api/internal/prices/backfill/queue')) {
            return new Response(
              JSON.stringify(pages[pageIndex++] ?? { products: [], hasMore: false }),
              {
                status: 200,
              }
            )
          }
          if (url.includes('/api/internal/prices/backfill/categories')) {
            bodies.push(JSON.parse(init!.body as string))
            return new Response(
              JSON.stringify({ productsUpdated: 1, observationsStamped: 1, unknownProducts: 0 }),
              { status: 200 }
            )
          }
          return new Response('{}', { status: 404 })
        },
        log: () => {},
      })
    )
    expect(decision.calls.length).toBe(3)
    expect(bodies).toHaveLength(2)
    type WriteBack = {
      schemaVersion: 1
      taxoVersion: string
      items: Array<{ productKey: string; category: string }>
    }
    for (const body of bodies as WriteBack[]) {
      expect(body.schemaVersion).toBe(1)
      expect(body.taxoVersion).toBe('v0.4')
      for (const item of body.items) {
        expect(item.category).toBe('beras')
      }
    }
    expect(summary).toMatchObject({ classified: 3, batchesPosted: 2, unclassified: 0 })
  })

  it('a rules-only answer posts too (the decision model failing); a no-hit name stays unposted', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'rumaq-backfill-'))
    const decisionFailing: DecisionClient = {
      classify: () => Effect.fail({ _tag: 'DecisionError', message: 'down' } as never),
    }
    const bodies: unknown[] = []
    const summary = await Effect.runPromise(
      runBackfill({
        stateDir: dir,
        ingestUrl: `${BASE}/api/internal/ingest/prices`,
        ingestSecret: 's3cret',
        decisionClient: decisionFailing,
        fetch: async (url, init) => {
          if (url.includes('/api/internal/prices/backfill/queue')) {
            return new Response(
              JSON.stringify({
                products: [
                  { productKey: 'indomie--goreng--85g', name: 'Indomie Goreng 85g' },
                  { productKey: 'zzzx--gadget--pro', name: 'ZZZX Gadget Pro' },
                ],
                hasMore: false,
              }),
              { status: 200 }
            )
          }
          if (url.includes('/api/internal/prices/backfill/categories')) {
            bodies.push(JSON.parse(init!.body as string))
            return new Response(
              JSON.stringify({ productsUpdated: 1, observationsStamped: 1, unknownProducts: 0 }),
              { status: 200 }
            )
          }
          return new Response('{}', { status: 404 })
        },
        log: () => {},
      })
    )
    // Only the rules hit posts; the no-hit name stays null (never guessed).
    expect(bodies).toHaveLength(1)
    expect(bodies[0]).toMatchObject({
      items: [{ productKey: 'indomie--goreng--85g', category: 'mi-instan-pasta' }],
    })
    expect(summary.unclassified).toBe(1)
  })

  it('a failing write-back ends the job with a typed error (never spins)', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'rumaq-backfill-'))
    const decision = decisionAllConfident()
    const result = await Effect.runPromiseExit(
      runBackfill({
        stateDir: dir,
        ingestUrl: `${BASE}/api/internal/ingest/prices`,
        ingestSecret: 's3cret',
        decisionClient: decision.client,
        maxPasses: 50,
        fetch: async (url) => {
          if (url.includes('/backfill/queue')) {
            return new Response(
              JSON.stringify({
                products: [{ productKey: 'k', name: 'Beras Ramos 5kg' }],
                hasMore: true,
              }),
              { status: 200 }
            )
          }
          return new Response('nope', { status: 500 })
        },
        log: () => {},
      })
    )
    expect(result._tag === 'Failure' || result._tag === 'Success').toBe(true)
    expect(result._tag).toBe('Failure')
  })

  it('missing credentials fail typed before any IO', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'rumaq-backfill-'))
    const previousUrl = process.env.RUMAQ_INGEST_URL
    const previousSecret = process.env.RUMAQ_INGEST_SECRET
    delete process.env.RUMAQ_INGEST_URL
    delete process.env.RUMAQ_INGEST_SECRET
    try {
      const result = await Effect.runPromiseExit(runBackfill({ stateDir: dir, log: () => {} }))
      expect(result._tag).toBe('Failure')
    } finally {
      if (previousUrl !== undefined) process.env.RUMAQ_INGEST_URL = previousUrl
      if (previousSecret !== undefined) process.env.RUMAQ_INGEST_SECRET = previousSecret
    }
  })
})

describe('runBackfill — no-progress guard (thermos A1, #373)', () => {
  it('a full page of unclassifiable names stops after ONE pass — never spins into maxPasses', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'rumaq-backfill-'))
    let queueReads = 0
    let writeBacks = 0
    // the decision model down for every name; the rules head has no hit for either — the
    // terminal no-progress state (~28% of a 932 catalog is rules-null, so a
    // full 200-page of these is reachable with the decision model down).
    const decisionFailing: DecisionClient = {
      classify: () => Effect.fail({ _tag: 'DecisionError', message: 'down' } as never),
    }
    const summary = await Effect.runPromise(
      runBackfill({
        stateDir: dir,
        ingestUrl: `${BASE}/api/internal/ingest/prices`,
        ingestSecret: 's3cret',
        pageSize: 2,
        decisionClient: decisionFailing,
        fetch: async (url) => {
          if (url.includes('/api/internal/prices/backfill/queue')) {
            queueReads++
            // The same full page every read — nothing ever leaves the queue.
            return new Response(
              JSON.stringify({
                products: [
                  { productKey: 'zzzx--gadget--pro', name: 'ZZZX Gadget Pro' },
                  { productKey: 'qqqw--thing--x', name: 'QQQ Thing X' },
                ],
                hasMore: false,
              }),
              { status: 200 }
            )
          }
          if (url.includes('/api/internal/prices/backfill/categories')) {
            writeBacks++
            return new Response('{}', { status: 200 })
          }
          return new Response('{}', { status: 404 })
        },
        log: () => {},
      })
    )
    expect(queueReads).toBe(1)
    expect(writeBacks).toBe(0)
    expect(summary.unclassified).toBe(2)
    expect(summary.classified).toBe(0)
  })
})
