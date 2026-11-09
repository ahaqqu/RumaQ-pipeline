// Port of haqita tests/matching/test_matcher.py TestGeminiVerify — prompt
// formatting, answer parsing, retry/quota semantics — adapted to the typed
// verifyPairs (quota is handled internally, exposing quotaExhausted).
// Issue #418 adds the budget (calls / wall-clock) and the breaker; the
// expected metrics below ride a helper so the shapes stay in one place.

import { describe, expect, it } from 'vite-plus/test'
import { Effect } from 'effect'

import {
  buildVerifyPrompt,
  verifyPairs,
  type VerifierMetrics,
  type VerifyPair,
} from '../../src/ocr/verify.js'
import type { ChatClient } from '../../src/util/openrouter.js'
import { createModelChain } from '../../src/util/model-chain.js'
import { fakeChatClient } from '../helpers.js'

const PAIR: VerifyPair = {
  storeA: 'Lotte',
  nameA: 'Indomie Goreng',
  unitA: '85 g',
  priceA: 3500,
  storeB: 'Superindo',
  nameB: 'Indomie Goreng',
  unitB: '85 g',
  priceB: 3200,
}

function client(script: (string | Error)[]): { chat: ChatClient['chat']; calls: number } {
  const fake = fakeChatClient((_request, call) => {
    const step = script[Math.min(call - 1, script.length - 1)]
    if (step instanceof Error) throw step
    return step ?? ''
  })
  return {
    chat: fake.chat,
    get calls() {
      return fake.calls.length
    },
  }
}

// Deterministic waits: identity jitter (production's ±25% is injectable).
const IDENTITY = (ms: number) => ms

/** Expected zeroed-with-calls metrics, saturation/flags overridable. */
const metrics = (calls: number, extra: Partial<VerifierMetrics> = {}): VerifierMetrics => ({
  calls,
  saturationErrors: 0,
  callBudgetExhausted: false,
  timeBudgetExhausted: false,
  breakerTripped: false,
  ...extra,
})

const OPTS = (c: ChatClient) => ({
  model: 'v',
  retries: 2,
  client: c,
  sleep: async () => {},
  jitter: IDENTITY,
  log: () => {},
})

describe('buildVerifyPrompt', () => {
  it('formats the verbatim template with stores, names, units and comma prices', () => {
    const prompt = buildVerifyPrompt(PAIR)
    expect(prompt).toContain('Product A (Lotte): "Indomie Goreng" — 85 g — Rp 3,500')
    expect(prompt).toContain('Product B (Superindo): "Indomie Goreng" — 85 g — Rp 3,200')
    expect(prompt).toContain('Reply with exactly one word: YES or NO')
  })
})

describe('verifyPairs', () => {
  it('returns empty for no pairs without touching the client', async () => {
    const c = client([])
    const outcome = await Effect.runPromise(verifyPairs([], OPTS(c)))
    expect(outcome).toEqual({ answers: [], quotaExhausted: false, metrics: metrics(0) })
    expect(c.calls).toBe(0)
  })

  it('parses YES and NO answers per pair', async () => {
    const c = client(['YES', 'NO'])
    const outcome = await Effect.runPromise(
      verifyPairs([PAIR, { ...PAIR, nameB: 'Ultra Milk' }], OPTS(c))
    )
    expect(outcome.answers).toEqual(['YES', 'NO'])
    expect(outcome.quotaExhausted).toBe(false)
  })

  it('retries transient 503s then succeeds (per pair)', async () => {
    const c = client([new Error('503 UNAVAILABLE'), new Error('503 UNAVAILABLE'), 'YES'])
    const outcome = await Effect.runPromise(verifyPairs([PAIR], OPTS(c)))
    expect(outcome.answers).toEqual(['YES'])
    expect(outcome.metrics).toEqual(metrics(3, { saturationErrors: 2 }))
    expect(c.calls).toBe(3)
  })

  it('yields null when retries run out', async () => {
    const c = client([new Error('503 UNAVAILABLE')])
    const outcome = await Effect.runPromise(verifyPairs([PAIR], { ...OPTS(c), retries: 2 }))
    expect(outcome.answers).toEqual([null])
    expect(c.calls).toBe(3) // 1 initial + 2 retries
  })

  it('fails a fatal model-gone 404 fast: one call per pair, no retry burn', async () => {
    // Verbatim issue #306 live-log failure — a deprecated model id never
    // recovers, so the pair degrades to null immediately and the sweep moves
    // on instead of burning 3 retries per pair.
    const c = client([
      new Error(
        '{"error":{"code":404,"message":"This model models/gemini-2.5-flash is no longer available to new users. Please update your code to use models/gemini-3.8-flash …","status":"NOT_FOUND"}}'
      ),
    ])
    const outcome = await Effect.runPromise(
      verifyPairs([PAIR, { ...PAIR, nameA: 'Other' }], OPTS(c))
    )
    expect(outcome.answers).toEqual([null, null])
    expect(outcome.quotaExhausted).toBe(false)
    expect(c.calls).toBe(2) // exactly 1 per pair
  })

  it('sleeps the parsed delay for per-minute rate limits, capped by #418', async () => {
    const sleeps: number[] = []
    const c = client([new Error('429 RESOURCE_EXHAUSTED: Please retry in 30s'), 'YES'])
    const outcome = await Effect.runPromise(
      verifyPairs([PAIR], {
        model: 'v',
        retries: 2,
        client: c,
        sleep: async (ms) => {
          sleeps.push(ms)
        },
        jitter: IDENTITY,
        log: () => {},
      })
    )
    expect(outcome.answers).toEqual(['YES'])
    // (30s hint + 15s grace) capped to the verifier's 30s wait ceiling.
    expect(sleeps).toEqual([30000])
  })

  it('daily quota stops the sweep: one call, remaining pairs null', async () => {
    const c = client([
      new Error('429 RESOURCE_EXHAUSTED: Quota exceeded for quota metric GenerateRequests per day'),
    ])
    const outcome = await Effect.runPromise(
      verifyPairs([PAIR, { ...PAIR, nameA: 'Other' }], OPTS(c))
    )
    expect(outcome.quotaExhausted).toBe(true)
    expect(outcome.answers).toEqual([null, null])
    expect(outcome.metrics).toEqual(metrics(1))
    expect(c.calls).toBe(1)
  })

  it('per-pair retries are independent', async () => {
    const c = client([new Error('503 UNAVAILABLE'), 'YES', 'NO', 'YES'])
    const outcome = await Effect.runPromise(
      verifyPairs([PAIR, { ...PAIR, nameA: 'B' }, { ...PAIR, nameA: 'C' }], OPTS(c))
    )
    expect(outcome.answers).toEqual(['YES', 'NO', 'YES'])
    expect(c.calls).toBe(4)
  })
})

// Verifier model chain (issue #347) — the sweep wraps each pair in the
// fallback loop: a trigger error advances the verifier's own chain and the
// pair is retried on the next rung instead of nulled; whole-chain quota
// death keeps the existing stop-early degrade shape.

describe('verifyPairs — model chain', () => {
  const DAILY_429 = () =>
    new Error('429 RESOURCE_EXHAUSTED: Quota exceeded for quota metric GenerateRequests per day')

  function modelAwareClient(respond: (call: { model: string }) => { text: string } | Error): {
    chat: ChatClient['chat']
    calls: { model: string }[]
  } {
    const fake = fakeChatClient((request) => {
      const result = respond({ model: request.model })
      if (result instanceof Error) throw result
      return result.text
    })
    return { chat: fake.chat, calls: fake.calls as unknown as { model: string }[] }
  }

  it('advances mid-sweep and retries the pair on the next rung instead of nulling it', async () => {
    const c = modelAwareClient(({ model }) => (model === 'v0' ? DAILY_429() : { text: 'YES' }))
    const outcome = await Effect.runPromise(
      verifyPairs([PAIR, { ...PAIR, nameA: 'Other' }], {
        model: createModelChain(['v0', 'v1']),
        retries: 2,
        client: c,
        sleep: async () => {},
        log: () => {},
      })
    )
    // Pair 1: rung 0 dies on the daily 429, retried on rung 1 → YES (not
    // null); pair 2 rides rung 1 directly — the sweep never goes back.
    expect(outcome).toEqual({
      answers: ['YES', 'YES'],
      quotaExhausted: false,
      metrics: metrics(3),
    })
    expect(c.calls.map((call) => call.model)).toEqual(['v0', 'v1', 'v1'])
  })

  it('retries a model-fatal-404 pair on the next rung (not nulled)', async () => {
    const MODEL_GONE_404 =
      '{"error":{"code":404,"message":"This model models/gemini-2.5-flash is no longer available to new users. Please update your code to use models/gemini-3.8-flash …","status":"NOT_FOUND"}}'
    const c = modelAwareClient(({ model }) =>
      model === 'v0' ? new Error(MODEL_GONE_404) : { text: 'NO' }
    )
    const outcome = await Effect.runPromise(
      verifyPairs([PAIR], {
        model: createModelChain(['v0', 'v1']),
        retries: 2,
        client: c,
        sleep: async () => {},
        log: () => {},
      })
    )
    expect(outcome.answers).toEqual(['NO'])
    expect(c.calls.map((call) => call.model)).toEqual(['v0', 'v1'])
  })

  it('all rungs quota-dead: sweep stops, remaining pairs null, quotaExhausted true', async () => {
    const c = modelAwareClient(() => DAILY_429())
    const outcome = await Effect.runPromise(
      verifyPairs([PAIR, { ...PAIR, nameA: 'Other' }], {
        model: createModelChain(['v0', 'v1']),
        retries: 2,
        client: c,
        sleep: async () => {},
        log: () => {},
      })
    )
    expect(outcome).toEqual({
      answers: [null, null],
      quotaExhausted: true,
      metrics: metrics(2),
    })
    // One call per rung for pair 1 (quota never retries); pair 2 never calls.
    expect(c.calls.map((call) => call.model)).toEqual(['v0', 'v1'])
  })

  it('a non-trigger VerifierError still degrades the pair to null without advancing', async () => {
    const c = modelAwareClient(({ model }) =>
      model === 'v0' ? new Error('500 INTERNAL') : { text: 'YES' }
    )
    const outcome = await Effect.runPromise(
      verifyPairs([PAIR], {
        model: createModelChain(['v0', 'v1']),
        retries: 2,
        client: c,
        sleep: async () => {},
        log: () => {},
      })
    )
    expect(outcome.answers).toEqual([null])
    // Ladder exhausted on rung 0 only (1 + 2 retries); rung 1 never called.
    expect(c.calls.map((call) => call.model)).toEqual(['v0', 'v0', 'v0'])
  })
})

// Issue #418 — the sweep is bounded: a per-run budget (max calls + max
// wall-clock) and a circuit breaker (N consecutive hard-failed pairs) stop
// the sweep early; everything skipped degrades to null (flagged for
// review), never a guess. The budget error is fatal to the ladder — it is
// never retried and never a model-chain rung trigger. The client stub's
// script is indexed by TOTAL call count (the tail entry repeats), so every
// expectation below is hand-counted on that basis (retries: 2 → 3 attempts
// per pair).

describe('verifyPairs — budget (issue #418)', () => {
  it('call budget stops the sweep: the next gated pair leaves, no further calls', async () => {
    const c = client(['YES'])
    const outcome = await Effect.runPromise(
      verifyPairs([PAIR, { ...PAIR, nameA: 'B' }, { ...PAIR, nameA: 'C' }], {
        ...OPTS(c),
        maxCalls: 2,
      })
    )
    // Pairs 1-2 spend the 2-call budget (one attempt each); pair 3's first
    // attempt is gated before any call and the sweep stops.
    expect(outcome.answers).toEqual(['YES', 'YES', null])
    expect(outcome.quotaExhausted).toBe(false)
    expect(outcome.metrics).toEqual(metrics(2, { callBudgetExhausted: true }))
    expect(c.calls).toBe(2)
  })

  it('counts every retry against the call budget — no attempt sneaks past', async () => {
    // Pair 1 burns its whole ladder (3 calls: script[0] then the tail 503
    // repeated); the budget (3) is spent, so pair 2 is gated call-free.
    const c = client([new Error('503 UNAVAILABLE')])
    const outcome = await Effect.runPromise(
      verifyPairs([PAIR, { ...PAIR, nameA: 'B' }], {
        ...OPTS(c),
        maxCalls: 3,
      })
    )
    expect(outcome.answers).toEqual([null, null])
    expect(outcome.metrics).toEqual(metrics(3, { saturationErrors: 3, callBudgetExhausted: true }))
    expect(c.calls).toBe(3)
  })

  it('wall-clock budget stops the sweep (injectable clock)', async () => {
    const c = client(['YES', 'YES'])
    let nowMs = 0
    const outcome = await Effect.runPromise(
      verifyPairs([PAIR, { ...PAIR, nameA: 'B' }], {
        ...OPTS(c),
        maxMs: 1000,
        // 600ms per clock read: startedAt=600 → deadline=1600; pair 1's
        // gate reads 1200 (inside), pair 2's reads 1800 (past it).
        now: () => (nowMs += 600),
      })
    )
    expect(outcome.answers).toEqual(['YES', null])
    expect(outcome.metrics).toEqual(metrics(1, { timeBudgetExhausted: true }))
    expect(c.calls).toBe(1)
  })

  it('a healthy sweep under budget reports no exhaustion', async () => {
    const c = client(['YES', 'NO'])
    const outcome = await Effect.runPromise(
      verifyPairs([PAIR, { ...PAIR, nameA: 'B' }], { ...OPTS(c), maxCalls: 10, maxMs: 60_000 })
    )
    expect(outcome.answers).toEqual(['YES', 'NO'])
    expect(outcome.metrics).toEqual(metrics(2))
  })
})

describe('verifyPairs — circuit breaker (issue #418)', () => {
  const SAT = () => new Error('503 UNAVAILABLE')

  function saturatingClient(): { chat: ChatClient['chat']; calls: number } {
    const fake = fakeChatClient(() => {
      throw SAT()
    })
    return {
      chat: fake.chat,
      get calls() {
        return fake.calls.length
      },
    }
  }

  it('N consecutive failed pairs skip the rest — no calls, all null', async () => {
    const c = saturatingClient()
    const outcome = await Effect.runPromise(
      verifyPairs([PAIR, PAIR, PAIR, PAIR, PAIR, PAIR], {
        ...OPTS(c),
        breakerThreshold: 2,
      })
    )
    // Pairs 1-2 fail (3 saturated attempts each = 6 calls, 6 saturation
    // hits), the breaker trips, pairs 3-6 are skipped without any call.
    expect(outcome.answers).toEqual([null, null, null, null, null, null])
    expect(outcome.metrics).toEqual(metrics(6, { saturationErrors: 6, breakerTripped: true }))
    expect(c.calls).toBe(6)
  })

  it('a live reply resets the consecutive count', async () => {
    // script: SAT,SAT,SAT (pair 1 exhausts its ladder → fail), 'YES' (pair
    // 2 succeeds → reset), SAT,SAT,SAT (pair 3 fails), 'YES' tail (pairs
    // 4-6 succeed) — never 2 consecutive failures.
    const c = client([SAT(), SAT(), SAT(), 'YES', SAT(), SAT(), SAT(), 'YES'])
    const outcome = await Effect.runPromise(
      verifyPairs([PAIR, PAIR, PAIR, PAIR, PAIR, PAIR], {
        ...OPTS(c),
        breakerThreshold: 2,
      })
    )
    // calls: 3 (fail) + 1 (YES) + 3 (fail) + 1+1+1 (tail YES) = 10. A
    // broken reset would trip after pair 3 (7 calls, rest skipped).
    expect(c.calls).toBe(10)
    expect(outcome.answers).toEqual([null, 'YES', null, 'YES', 'YES', 'YES'])
    expect(outcome.metrics.breakerTripped).toBe(false)
  })

  it('an unparseable-but-alive reply neither advances nor resets the breaker', async () => {
    // script: SAT,SAT,SAT (pair 1 exhausts its ladder → fail), 'banana'
    // (pair 2 gets a live but unparseable reply), SAT,SAT,SAT (pair 3
    // fails)…
    const c = client([SAT(), SAT(), SAT(), 'banana', SAT(), SAT(), SAT()])
    const outcome = await Effect.runPromise(
      verifyPairs([PAIR, PAIR, PAIR, PAIR], {
        ...OPTS(c),
        breakerThreshold: 2,
      })
    )
    // Unparseable must NOT advance the count: consecutive stays 1 through
    // pair 2, pair 3's failure reaches 2 and trips — pair 4 skipped with
    // zero calls (3+1+3 = 7). If unparseable counted, the trip would land
    // after pair 2 (4 calls) instead.
    expect(c.calls).toBe(7)
    expect(outcome.answers.every((a) => a === null)).toBe(true)
    expect(outcome.metrics.breakerTripped).toBe(true)
  })
})

// Issue #373 review item 1: the verifier is a binary decision, so it gets the
// same explicit temperature/seed as the OCR stage — recorded on the wire.
describe('verifyPairs — deterministic generation config (issue #373 review item 1)', () => {
  it('sends temperature 0 and the fixed seed with every verifier call', async () => {
    const fake = fakeChatClient(() => 'YES')
    const outcome = await Effect.runPromise(
      verifyPairs([PAIR, PAIR], { model: 'v', client: fake, sleep: async () => {} })
    )
    expect(outcome.answers).toEqual(['YES', 'YES'])
    expect(fake.calls.map(({ temperature, seed }) => ({ temperature, seed }))).toEqual([
      { temperature: 0, seed: 42 },
      { temperature: 0, seed: 42 },
    ])
  })

  it('reports usage for every billable verifier reply (owner usage accounting)', async () => {
    const usage = { promptTokens: 300, completionTokens: 1, cost: 0.00004 }
    const fake = fakeChatClient(() => ({ text: 'YES', usage }))
    const reported: number[] = []
    await Effect.runPromise(
      verifyPairs([PAIR], {
        model: 'v',
        client: fake,
        sleep: async () => {},
        onUsage: (u) => reported.push(u.cost ?? -1),
      })
    )
    expect(reported).toEqual([0.00004])
  })
})
