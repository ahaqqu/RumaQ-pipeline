// Jev client tests (issue #373): the #368 probe contract (POST /v1/systemone,
// model jev-latest, choice question, answers.kategori.{choice,confidence})
// with the sealed transport contract — timeout, exactly 1 retry on 429/5xx,
// typed failures that never block publishing. The client is always injected;
// JEV_API_KEY is never read here.

import { describe, expect, it } from 'vite-plus/test'
import { Effect, Exit } from 'effect'

import { createJevClient, JEV_MODEL, JEV_URL, type FetchLike } from '../../src/categorize/jev.js'

const noSleep = async () => {}

function okBody(choice: string, confidence: number): string {
  return JSON.stringify({ answers: { kategori: { choice, confidence } } })
}

function run(name: string, client: ReturnType<typeof createJevClient>) {
  return Effect.runPromise(client.classify(name))
}

describe('createJevClient (#373, #368 probe shape)', () => {
  it('POSTs the systemone envelope with the sealed question and parses the answer', async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = []
    const client = createJevClient({
      apiKey: 'test-key',
      fetch: async (url, init) => {
        requests.push({ url, init })
        return new Response(okBody('teh-kopi', 0.97), { status: 200 })
      },
      sleep: noSleep,
    })
    const answer = await run('Kopi Kapal Api Special Mix', client)
    expect(answer).toEqual({ choice: 'teh-kopi', confidence: 0.97 })

    expect(requests).toHaveLength(1)
    expect(requests[0]!.url).toBe(JEV_URL)
    expect(requests[0]!.init?.method).toBe('POST')
    expect(new Headers(requests[0]!.init?.headers).get('Authorization')).toBe('Bearer test-key')
    const body = JSON.parse(requests[0]!.init?.body as string)
    expect(body.state).toBe('Kopi Kapal Api Special Mix')
    expect(body.model).toBe(JEV_MODEL)
    expect(body.questions.kategori.type).toBe('choice')
    expect(body.questions.kategori.criteria).toMatch(/- teh-kopi: /)
  })

  it('retries a 429 exactly once and succeeds on the second attempt', async () => {
    let seen = 0
    const client = createJevClient({
      apiKey: 'k',
      fetch: async () => {
        seen++
        return seen === 1
          ? new Response('{"error":"rate limited"}', { status: 429 })
          : new Response(okBody('susu-uht', 0.93), { status: 200 })
      },
      sleep: noSleep,
    })
    const answer = await run('Susu UHT Ultra 1L', client)
    expect(answer).toEqual({ choice: 'susu-uht', confidence: 0.93 })
    expect(seen).toBe(2)
  })

  it('a 5xx retry that fails again resolves to a typed JevError (never throws)', async () => {
    let calls = 0
    const client = createJevClient({
      apiKey: 'k',
      fetch: async () => {
        calls++
        return new Response('{"error":"boom"}', { status: 503 })
      },
      sleep: noSleep,
    })
    const result = await Effect.runPromiseExit(client.classify('Beras Ramos 5kg'))
    expect(Exit.isFailure(result)).toBe(true)
    if (Exit.isFailure(result)) {
      expect(String(result.cause)).toMatch(/HTTP 503/)
    }
    expect(calls).toBe(2) // first attempt + the one sealed retry
  })

  it('a 4xx (401) is fatal — zero retries, typed failure', async () => {
    let calls = 0
    const client = createJevClient({
      apiKey: 'k',
      fetch: async () => {
        calls++
        return new Response('{"error":"unauthorized"}', { status: 401 })
      },
      sleep: noSleep,
    })
    const result = await Effect.runPromiseExit(client.classify('Teh Sariwangi'))
    expect(Exit.isFailure(result)).toBe(true)
    expect(calls).toBe(1)
  })

  it('a transport/timeout failure is typed, not thrown', async () => {
    const client = createJevClient({
      apiKey: 'k',
      fetch: (async () => {
        throw new DOMException('The operation timed out.', 'TimeoutError')
      }) as FetchLike,
      sleep: noSleep,
    })
    const result = await Effect.runPromiseExit(client.classify('Gula Gulaku 1kg'))
    expect(Exit.isFailure(result)).toBe(true)
  })

  it('a missing API key fails typed with zero network calls', async () => {
    const previous = process.env.JEV_API_KEY
    delete process.env.JEV_API_KEY
    try {
      let calls = 0
      const client = createJevClient({
        fetch: (async () => {
          calls++
          return new Response(okBody('beras', 1), { status: 200 })
        }) as FetchLike,
        sleep: noSleep,
      })
      const result = await Effect.runPromiseExit(client.classify('Beras Ramos'))
      expect(Exit.isFailure(result)).toBe(true)
      expect(calls).toBe(0)
    } finally {
      if (previous !== undefined) process.env.JEV_API_KEY = previous
    }
  })

  it('a malformed answer body (missing choice/confidence) fails typed', async () => {
    const client = createJevClient({
      apiKey: 'k',
      fetch: (async () =>
        new Response(JSON.stringify({ answers: { kategori: { choice: 'beras' } } }), {
          status: 200,
        })) as FetchLike,
      sleep: noSleep,
    })
    const result = await Effect.runPromiseExit(client.classify('Beras Ramos'))
    expect(Exit.isFailure(result)).toBe(true)
  })

  it('an unknown-bucket choice still resolves (the taxonomy gate is the caller\u2019s)', async () => {
    const client = createJevClient({
      apiKey: 'k',
      fetch: (async () => new Response(okBody('bukan-bucket', 0.8), { status: 200 })) as FetchLike,
      sleep: noSleep,
    })
    const answer = await run('Barang Aneh XYZ', client)
    expect(answer.choice).toBe('bukan-bucket')
  })
})
