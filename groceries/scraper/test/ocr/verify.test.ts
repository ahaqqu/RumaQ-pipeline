// Port of haqita tests/matching/test_matcher.py TestGeminiVerify — prompt
// formatting, answer parsing, retry/quota semantics — adapted to the typed
// verifyPairs (quota is handled internally, exposing quotaExhausted).
// Issue #418 adds the budget (calls / wall-clock) and the breaker; the
// expected metrics below ride a helper so the shapes stay in one place.

import { createHash } from 'node:crypto'

import { describe, expect, it } from 'vite-plus/test'
import { Effect } from 'effect'

import {
  AI_PRICE_INSTRUCTION,
  AI_PROMPT_TEMPLATE,
  buildVerifyPrompt,
  VERIFIER_PROMPT_HASH,
  VERIFIER_PROMPT_ID,
  VERIFIER_PROMPT_IDENTITY,
  VERIFIER_PROMPT_VERSION,
  verifyPairs,
  type VerifierMetrics,
  type VerifyPair,
} from '../../src/ocr/verify.js'
import type { ChatClient, ChatRequest } from '../../src/util/openrouter.js'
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

/**
 * The measured failure mode as a fixture: NO when the two Rp amounts differ and
 * the prompt does not carry the price instruction. It exists so a prompt that
 * loses the instruction fails a test instead of waiting for a live probe.
 */
function anchoredClient(): { chat: ChatClient['chat']; calls: number; requests: ChatRequest[] } {
  const fake = fakeChatClient((request) => {
    const prices = [...request.text.matchAll(/Rp ([\d,]+)/g)].map((match) => match[1])
    const differs = prices.length === 2 && prices[0] !== prices[1]
    const instructed = request.text.includes(AI_PRICE_INSTRUCTION)
    return differs && !instructed ? 'NO' : 'YES'
  })
  return {
    chat: fake.chat,
    get calls() {
      return fake.calls.length
    },
    get requests() {
      return fake.calls
    },
  }
}

// Deterministic waits: identity jitter (production's ±25% is injectable).
const IDENTITY = (ms: number) => ms

/** Expected zeroed-with-calls metrics, saturation/flags overridable. */
const metrics = (calls: number, extra: Partial<VerifierMetrics> = {}): VerifierMetrics => ({
  calls,
  saturationErrors: 0,
  elapsedMs: 0,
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
  // A frozen clock: the metrics deep-equals below pin elapsedMs, so the sweep
  // must not read the real wall clock (tests that need advancing time inject
  // their own `now`).
  now: () => 0,
})

describe('buildVerifyPrompt', () => {
  it('formats the verbatim template with stores, names, units and comma prices', () => {
    const prompt = buildVerifyPrompt(PAIR)
    expect(prompt).toContain('Product A (Lotte): "Indomie Goreng" — 85 g — Rp 3,500')
    expect(prompt).toContain('Product B (Superindo): "Indomie Goreng" — 85 g — Rp 3,200')
    expect(prompt).toContain('Reply with exactly one word: YES or NO')
  })

  it('tells the model that a price difference must not change the identity verdict', () => {
    // Issue #80: measured with benchmarks/verifier/probes/2026-11-09-price-anchoring.
    expect(AI_PRICE_INSTRUCTION).toBe(
      'Note: a price difference between stores is expected and must not affect the identity verdict.'
    )
    expect(buildVerifyPrompt(PAIR)).toContain(AI_PRICE_INSTRUCTION)
    // It sits between the rules and the reply, not inside the product lines.
    expect(buildVerifyPrompt(PAIR).indexOf(AI_PRICE_INSTRUCTION)).toBeGreaterThan(
      buildVerifyPrompt(PAIR).indexOf('Different pack sizes are DIFFERENT')
    )
  })
})

describe('price does not decide identity (issue #80)', () => {
  // Same key, name, brand, unit and store; only the price differs — 36.2x.
  const IDENTICAL: VerifyPair = {
    storeA: 'Lotte',
    nameA: 'Indomie Goreng',
    unitA: '85 g',
    priceA: 1380,
    storeB: 'Lotte',
    nameB: 'Indomie Goreng',
    unitB: '85 g',
    priceB: 50000,
  }
  const EQUAL: VerifyPair = { ...IDENTICAL, priceA: 50000 }

  /** Prices are the ONLY prompt difference between the two pairs. */
  const maskAmounts = (prompt: string): string => prompt.replace(/Rp [\d,]+/g, 'Rp <amount>')

  it('sends prompts that differ only in the price amounts', () => {
    const gapped = buildVerifyPrompt(IDENTICAL)
    const equal = buildVerifyPrompt(EQUAL)
    expect(gapped).not.toBe(equal)
    expect(maskAmounts(gapped)).toBe(maskAmounts(equal))
    expect(gapped).toContain('Rp 1,380')
    expect(gapped).toContain('Rp 50,000')
  })

  it('does not let a price-anchored model split identical products', async () => {
    // The fixture model reproduces the measured failure mode exactly: it answers
    // NO when two different Rp amounts appear in the prompt, UNLESS the price
    // instruction is present. That is the contract the shipped prompt must
    // carry; the live probe is what says the real model obeys it.
    const c = anchoredClient()
    const outcome = await Effect.runPromise(verifyPairs([EQUAL, IDENTICAL], OPTS(c)))
    expect(outcome.answers).toEqual(['YES', 'YES'])
    expect(c.calls).toBe(2)
    for (const call of c.requests) expect(call.text).toContain(AI_PRICE_INSTRUCTION)
  })

  it('would split them without the instruction (the regression this guards)', async () => {
    const c = anchoredClient()
    const v1Prompt = buildVerifyPrompt(IDENTICAL).replace(`\n${AI_PRICE_INSTRUCTION}\n`, '\n')
    const result = await Effect.runPromise(
      c.chat({ model: 'fixture', text: v1Prompt, temperature: 0, seed: 42 })
    )
    expect(result.text).toBe('NO')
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

// Issue #418 — the sweep is bounded: a per-run budget (max calls + max
// wall-clock) and a circuit breaker (N consecutive hard-failed pairs) stop
// the sweep early; everything skipped degrades to null (flagged for
// review), never a guess. The budget error is fatal to the ladder — it is
// never retried. The client stub's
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
    // The sweep's own elapsed ms: 600 (start read) → 2400 (outcome read) —
    // the number the pipeline's per-phase budget accumulation now carries.
    expect(outcome.metrics).toEqual(metrics(1, { elapsedMs: 2400, timeBudgetExhausted: true }))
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

// Pipeline #83: the prompt identity the run report attributes a night's
// verifier decisions to. The identity is a committed literal, so the ONE thing
// that keeps it honest is this comparison against the text actually sent: a
// prompt edit that does not bump the identity fails HERE, before a report can
// claim an old identity for new verdicts (and before the bench's v1-vs-v2
// registry can silently re-label committed runs).
describe('verifier prompt identity (pipeline #83)', () => {
  /** What the report boundary must carry: the contract's `sha256` is bare hex. */
  const SHA256_HEX = /^[0-9a-f]{64}$/u

  it('pins VERIFIER_PROMPT_HASH to the exact sha256 of AI_PROMPT_TEMPLATE', () => {
    const actual = createHash('sha256').update(AI_PROMPT_TEMPLATE).digest('hex')
    // The message is the instructions: the diff is the prompt edit, and the
    // fix is a version bump + a new hash, never a quiet re-label.
    expect(
      actual,
      `AI_PROMPT_TEMPLATE changed without bumping its identity. Set ` +
        `VERIFIER_PROMPT_HASH to "${actual}" and VERIFIER_PROMPT_VERSION to ` +
        `${VERIFIER_PROMPT_VERSION + 1} in src/ocr/verify.ts (then append the new identity to ` +
        'the bench registry) so runs measured with the old prompt stay attributable.'
    ).toBe(VERIFIER_PROMPT_HASH)
  })

  it('carries the hash as bare lowercase hex, the shape the report contract accepts', () => {
    // The bench's stored form is `sha256:<hex>`; the contract's
    // `ai.verifierPrompt.sha256` is /^[0-9a-f]{64}$/ and rejects the prefix, so
    // the strip has to happen before the field is assembled — not at the wire.
    expect(VERIFIER_PROMPT_HASH).toMatch(SHA256_HEX)
    expect(VERIFIER_PROMPT_HASH.startsWith('sha256:')).toBe(false)
    expect(VERIFIER_PROMPT_HASH).toBe(VERIFIER_PROMPT_HASH.toLowerCase())
  })

  it('exposes one report-shaped identity next to the prompt it describes', () => {
    // The report site must not assemble the object field by field: one shared
    // value means the report, the bench and the tests cannot disagree.
    expect(VERIFIER_PROMPT_IDENTITY).toEqual({
      version: VERIFIER_PROMPT_VERSION,
      id: VERIFIER_PROMPT_ID,
      sha256: VERIFIER_PROMPT_HASH,
    })
    // Contract bounds: an integer version >= 1 (0 could be mistaken for
    // "absent") and a bounded id.
    expect(Number.isInteger(VERIFIER_PROMPT_VERSION)).toBe(true)
    expect(VERIFIER_PROMPT_VERSION).toBeGreaterThanOrEqual(1)
    expect(VERIFIER_PROMPT_ID).toBe('ocr.verifier.ai_prompt_template')
    expect(VERIFIER_PROMPT_ID.length).toBeLessThanOrEqual(200)
    // The version this build ships is v2 (issue #80's price instruction). This
    // pin is deliberate: a prompt edit already fails the hash test above, and
    // this one additionally refuses a version-only change — the report sends
    // version and hash as a pair, so they move together or not at all.
    expect(
      VERIFIER_PROMPT_VERSION,
      `This build ships verifier prompt v2. A prompt edit must move ` +
        `VERIFIER_PROMPT_VERSION and VERIFIER_PROMPT_HASH together; update this pin to the new ` +
        'version and append the new (version, hash) pair to the bench registry.'
    ).toBe(2)
  })
})
