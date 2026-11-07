// Runner tests: the retry policy, the call cap, record shape and fail-soft
// behaviour, driven by a fake fetch. Nothing here touches the network.

import { describe, expect, it } from 'vite-plus/test'

import {
  callDecision,
  classifyStatus,
  createBudget,
  isRetryable,
  retryDelayMs,
  runBench,
  sanitizeError,
  type FetchLike,
} from './runner.js'
import type { Arm, CallRecord } from './types.js'

const ARM: Arm = { id: 'jev', label: 'Jev', model: '~typesafe/jev-latest' }
const OTHER: Arm = {
  id: 'pplx',
  label: 'Perplexity decider',
  model: 'perplexity/pplx-decider-v1.2',
}

const noSleep = async () => {}
const fixedRandom = () => 0.5
const fixedClock = () => {
  let clock = 0
  return () => {
    clock += 100
    return clock
  }
}

function answer(choice: string, confidence: number, cost = 0.00001): string {
  return JSON.stringify({
    model: 'typesafe/jev-1.14-20261014',
    provider: 'TypeSafe',
    answers: {
      kategori: { type: 'choice', choice, confidence, probabilities: { [choice]: confidence } },
    },
    usage: { input_tokens: 1042, output_tokens: 12, cost },
  })
}

function fakeFetch(
  handler: (url: string, init: RequestInit | undefined, call: number) => Promise<Response>
): { fetch: FetchLike; calls: Array<{ url: string; init?: RequestInit }> } {
  const calls: Array<{ url: string; init?: RequestInit }> = []
  return {
    calls,
    fetch: async (url, init) => {
      calls.push({ url, init })
      return handler(url, init, calls.length)
    },
  }
}

describe('callDecision', () => {
  it('POSTs the decisions envelope with the key and records the measured answer', async () => {
    const fake = fakeFetch(async () => new Response(answer('minyak-goreng', 0.99), { status: 200 }))
    const record = await callDecision({
      arm: ARM,
      name: 'Filma Minyak Goreng 2 L',
      apiKey: 'test-key',
      fetch: fake.fetch,
      sleep: noSleep,
      now: fixedClock(),
      startedAt: '2026-01-01T00:00:00.000Z',
    })

    expect(fake.calls).toHaveLength(1)
    expect(fake.calls[0]!.url).toBe('https://openrouter.ai/api/alpha/decisions')
    expect(fake.calls[0]!.init?.method).toBe('POST')
    const headers = new Headers(fake.calls[0]!.init?.headers)
    expect(headers.get('Authorization')).toBe('Bearer test-key')
    const body = JSON.parse(String(fake.calls[0]!.init?.body)) as {
      state: string[]
      model: string
      questions: { kategori: { criteria: Record<string, string> } }
    }
    expect(body.state).toEqual(['Filma Minyak Goreng 2 L'])
    expect(body.model).toBe(ARM.model)
    expect(Object.keys(body.questions.kategori.criteria)).toHaveLength(48)

    expect(record).toMatchObject({
      ok: true,
      arm: 'jev',
      label: 'Jev',
      model: ARM.model,
      name: 'Filma Minyak Goreng 2 L',
      choice: 'minyak-goreng',
      confidence: 0.99,
      cost_usd: 0.00001,
      input_tokens: 1042,
      output_tokens: 12,
      latency_ms: 100,
      attempts: 1,
      http_status: 200,
      resolved_model: 'typesafe/jev-1.14-20261014',
      provider: 'TypeSafe',
      failure: null,
      error: null,
    })
  })

  it('retries a 429 once and keeps the successful attempt', async () => {
    const fake = fakeFetch(async (_url, _init, call) =>
      call === 1
        ? new Response('slow down', { status: 429 })
        : new Response(answer('snack', 0.91), { status: 200 })
    )
    let sleeps = 0
    const record = await callDecision({
      arm: ARM,
      name: 'Chitato',
      apiKey: 'k',
      fetch: fake.fetch,
      sleep: async () => {
        sleeps += 1
      },
      random: fixedRandom,
      now: fixedClock(),
    })
    expect(fake.calls).toHaveLength(2)
    expect(sleeps).toBe(1)
    expect(record.ok).toBe(true)
    expect(record.attempts).toBe(2)
    expect(record.choice).toBe('snack')
  })

  it('gives up after the retry budget and reports the transient failure', async () => {
    const fake = fakeFetch(async () => new Response('upstream down', { status: 503 }))
    const record = await callDecision({
      arm: ARM,
      name: 'Chitato',
      apiKey: 'k',
      fetch: fake.fetch,
      sleep: noSleep,
      retries: 1,
      now: fixedClock(),
    })
    expect(fake.calls).toHaveLength(2)
    expect(record.ok).toBe(false)
    expect(record.failure).toBe('unavailable')
    expect(record.attempts).toBe(2)
    expect(record.error).toContain('HTTP 503')
  })

  it('never retries a deterministic 400', async () => {
    const fake = fakeFetch(async () => new Response('{"error":"bad"}', { status: 400 }))
    const record = await callDecision({
      arm: ARM,
      name: 'Chitato',
      apiKey: 'k',
      fetch: fake.fetch,
      sleep: noSleep,
      now: fixedClock(),
    })
    expect(fake.calls).toHaveLength(1)
    expect(record.failure).toBe('bad_request')
    expect(record.attempts).toBe(1)
  })

  it('classifies a transport timeout and retries it', async () => {
    const timeout = Object.assign(new Error('timed out'), { name: 'TimeoutError' })
    const fake = fakeFetch(async () => {
      throw timeout
    })
    const record = await callDecision({
      arm: ARM,
      name: 'Chitato',
      apiKey: 'k',
      fetch: fake.fetch,
      sleep: noSleep,
      retries: 1,
      now: fixedClock(),
    })
    expect(fake.calls).toHaveLength(2)
    expect(record.failure).toBe('timeout')
  })

  it('records a 200 without a kategori answer as bad_response, not a crash', async () => {
    const fake = fakeFetch(async () => new Response('{"answers":{}}', { status: 200 }))
    const record = await callDecision({
      arm: ARM,
      name: 'Chitato',
      apiKey: 'k',
      fetch: fake.fetch,
      sleep: noSleep,
      now: fixedClock(),
    })
    expect(record.ok).toBe(false)
    expect(record.failure).toBe('bad_response')
    expect(fake.calls).toHaveLength(1)
  })

  it('stops at the call cap and reports a budget failure without calling', async () => {
    const fake = fakeFetch(async () => new Response('slow down', { status: 429 }))
    const budget = createBudget(1)
    const record = await callDecision({
      arm: ARM,
      name: 'Chitato',
      apiKey: 'k',
      fetch: fake.fetch,
      sleep: noSleep,
      retries: 3,
      budget,
      now: fixedClock(),
    })
    expect(fake.calls).toHaveLength(1)
    expect(budget.used).toBe(1)
    expect(record.failure).toBe('budget')
  })
})

describe('runBench', () => {
  it('covers every name × arm cell and calls onRecord per record', async () => {
    const fake = fakeFetch(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { state: string[]; model: string }
      const choice = body.model === ARM.model ? 'snack' : 'minyak-goreng'
      return new Response(answer(choice, 0.95), { status: 200 })
    })
    const seen: CallRecord[] = []
    const records = await runBench({
      arms: [ARM, OTHER],
      names: ['A', 'B'],
      apiKey: 'k',
      fetch: fake.fetch,
      sleep: noSleep,
      concurrency: 4,
      now: fixedClock(),
      onRecord: (record) => seen.push(record),
    })
    expect(records).toHaveLength(4)
    expect(seen).toHaveLength(4)
    expect(new Set(records.map((record) => `${record.name}/${record.arm}`)).size).toBe(4)
  })

  it('orders tasks name-major so an interrupted run keeps arm coverage', async () => {
    const order: string[] = []
    const fake = fakeFetch(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { state: string[] }
      order.push(body.state[0]!)
      return new Response(answer('snack', 0.9), { status: 200 })
    })
    await runBench({
      arms: [ARM, OTHER],
      names: ['A', 'B'],
      apiKey: 'k',
      fetch: fake.fetch,
      sleep: noSleep,
      concurrency: 1,
      now: fixedClock(),
    })
    expect(order).toEqual(['A', 'A', 'B', 'B'])
  })
})

describe('helpers', () => {
  it('maps statuses onto the failure vocabulary', () => {
    expect(classifyStatus(401)).toBe('auth')
    expect(classifyStatus(403)).toBe('auth')
    expect(classifyStatus(400)).toBe('bad_request')
    expect(classifyStatus(429)).toBe('rate_limited')
    expect(classifyStatus(500)).toBe('unavailable')
    expect(classifyStatus(503)).toBe('unavailable')
    expect(classifyStatus(302)).toBe('fatal')
  })

  it('only retries the transient failures', () => {
    expect(isRetryable('rate_limited')).toBe(true)
    expect(isRetryable('unavailable')).toBe(true)
    expect(isRetryable('network')).toBe(true)
    expect(isRetryable('timeout')).toBe(true)
    expect(isRetryable('auth')).toBe(false)
    expect(isRetryable('bad_request')).toBe(false)
    expect(isRetryable('bad_response')).toBe(false)
  })

  it('backs off exponentially with jitter and a cap', () => {
    expect(retryDelayMs(1, 500, 250, () => 0.5)).toBe(625)
    expect(retryDelayMs(2, 500, 250, () => 0.5)).toBe(1125)
    expect(retryDelayMs(8, 500, 250, () => 0.5)).toBe(8125)
  })

  it('redacts credential-shaped text from errors', () => {
    expect(sanitizeError('nope sk-or-v1-abcdef0123456789abcdef0123456789')).toBe('nope [redacted]')
    expect(sanitizeError('Authorization: Bearer abc.def')).toContain('Bearer [redacted]')
  })
})
