// Decision client tests (issue #373; wire moved to OpenRouter's decisions API):
// POST {state:[name], model, questions:{kategori:{type,instructions,criteria}}}
// to the alpha decisions endpoint; the answer rides
// answers.kategori.{choice,confidence}. The sealed transport contract is
// unchanged — timeout, exactly 1 retry on 429/5xx, typed failures that never
// block publishing. The client is always injected; OPEN_ROUTER_KEY is never
// read here.

import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test'
import { Effect, Exit } from 'effect'

import {
  createDecisionClient,
  DECISION_MODEL,
  DECISION_URL,
  DecisionError,
  type FetchLike,
} from '../../src/categorize/decision.js'
import { BUCKETS, CRITERIA } from '../../src/categorize/taxonomy.js'

const noSleep = async () => {}

// The default-model assertions must not depend on a developer's shell: an
// exported DECISION_MODEL would silently change what these tests expect.
const ambientDecisionModel = process.env.DECISION_MODEL
beforeAll(() => {
  delete process.env.DECISION_MODEL
})
afterAll(() => {
  if (ambientDecisionModel === undefined) delete process.env.DECISION_MODEL
  else process.env.DECISION_MODEL = ambientDecisionModel
})

/**
 * A real OpenRouter decisions envelope: `usage`, `model`, `provider`, `id`
 * and `probabilities` are superset keys the client must ignore; the answer is
 * `answers.kategori.{choice,confidence}`.
 */
function okBody(choice: string, confidence: number): string {
  return JSON.stringify({
    model: 'perplexity/pplx-decider-v1.2',
    provider: 'TypeSafe',
    id: 'gen-dec-test',
    answers: {
      kategori: {
        type: 'choice',
        choice,
        confidence,
        probabilities: { [choice]: confidence },
      },
    },
    usage: { input_tokens: 348, output_tokens: 40, cost: 0.000014616 },
  })
}

function run(name: string, client: ReturnType<typeof createDecisionClient>) {
  return Effect.runPromise(client.classify(name))
}

describe('createDecisionClient (OpenRouter decisions wire)', () => {
  it('POSTs the decisions envelope with array state and a criteria record', async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = []
    const client = createDecisionClient({
      apiKey: 'test-key',
      fetch: async (url, init) => {
        requests.push({ url, init })
        return new Response(okBody('teh-kopi', 0.97), { status: 200 })
      },
      sleep: noSleep,
    })
    const answer = await run('Kopi Kapal Api Special Mix', client)
    // Issue #537: the answer carries the billable usage too — the decisions
    // wire names the token counts input_tokens/output_tokens (not the chat
    // wire's prompt_tokens/completion_tokens), which this normalises.
    expect(answer).toEqual({
      choice: 'teh-kopi',
      confidence: 0.97,
      usage: { promptTokens: 348, completionTokens: 40, cost: 0.000014616 },
    })

    expect(requests).toHaveLength(1)
    expect(requests[0]!.url).toBe(DECISION_URL)
    expect(DECISION_URL).toBe('https://openrouter.ai/api/alpha/decisions')
    expect(requests[0]!.init?.method).toBe('POST')
    expect(new Headers(requests[0]!.init?.headers).get('Authorization')).toBe('Bearer test-key')

    const body = JSON.parse(requests[0]!.init?.body as string)
    // OpenRouter's contract (a live probe pinned it): `state` is an ARRAY and
    // `criteria` is a RECORD keyed by the allowed choice — the sealed
    // taxonomy IS the answer vocabulary.
    expect(body.state).toEqual(['Kopi Kapal Api Special Mix'])
    expect(body.model).toBe(DECISION_MODEL)
    expect(body.model).toBe('perplexity/pplx-decider-v1.2')
    expect(body.questions.kategori.type).toBe('choice')
    expect(body.questions.kategori.instructions).toMatch(/slug kategori/)
    expect(Object.keys(body.questions.kategori.criteria)).toEqual([...BUCKETS])
    expect(body.questions.kategori.criteria['teh-kopi']).toBe(CRITERIA['teh-kopi'])
    expect(body.questions.kategori.criteria['teh-kopi']).not.toMatch(/^- teh-kopi:/)
    expect(BUCKETS).toHaveLength(49)
  })

  it('DECISION_MODEL switches the model, and an explicit override wins over it', async () => {
    const previous = process.env.DECISION_MODEL
    process.env.DECISION_MODEL = '~typesafe/jev-latest'
    try {
      const models: string[] = []
      const client = createDecisionClient({
        apiKey: 'k',
        fetch: (async (_url: string, init?: RequestInit) => {
          models.push((JSON.parse(String(init?.body)) as { model: string }).model)
          return new Response(okBody('teh-kopi', 0.9), { status: 200 })
        }) as FetchLike,
        sleep: noSleep,
      })
      await run('Kopi Kapal Api', client)
      expect(models).toEqual(['~typesafe/jev-latest'])

      const overridden = createDecisionClient({
        apiKey: 'k',
        model: 'perplexity/pplx-decider-v1.2',
        fetch: (async (_url: string, init?: RequestInit) => {
          models.push((JSON.parse(String(init?.body)) as { model: string }).model)
          return new Response(okBody('teh-kopi', 0.9), { status: 200 })
        }) as FetchLike,
        sleep: noSleep,
      })
      await run('Kopi Kapal Api', overridden)
      expect(models).toEqual(['~typesafe/jev-latest', 'perplexity/pplx-decider-v1.2'])
    } finally {
      if (previous === undefined) delete process.env.DECISION_MODEL
      else process.env.DECISION_MODEL = previous
    }
  })

  it('a blank DECISION_MODEL (or blank override) falls back to the default, never ""', async () => {
    // An uncommented `DECISION_MODEL=` in the box's env file sets an empty
    // string; sending model:"" would get a 400 on every call.
    const previous = process.env.DECISION_MODEL
    const models: string[] = []
    const record = async (_url: string, init?: RequestInit) => {
      models.push((JSON.parse(String(init?.body)) as { model: string }).model)
      return new Response(okBody('beras', 1), { status: 200 })
    }
    try {
      for (const blank of ['', '   ']) {
        process.env.DECISION_MODEL = blank
        await run(
          'Beras Ramos 5kg',
          createDecisionClient({ apiKey: 'k', fetch: record as FetchLike, sleep: noSleep })
        )
      }
      delete process.env.DECISION_MODEL
      await run(
        'Beras Ramos 5kg',
        createDecisionClient({
          apiKey: 'k',
          model: '  ',
          fetch: record as FetchLike,
          sleep: noSleep,
        })
      )
    } finally {
      if (previous === undefined) delete process.env.DECISION_MODEL
      else process.env.DECISION_MODEL = previous
    }
    expect(models).toEqual([DECISION_MODEL, DECISION_MODEL, DECISION_MODEL])
  })

  it('retries a 429 exactly once and succeeds on the second attempt', async () => {
    let seen = 0
    const client = createDecisionClient({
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
    expect(answer).toMatchObject({ choice: 'susu-uht', confidence: 0.93 })
    expect(seen).toBe(2)
  })

  it('a 5xx retry that fails again resolves to a typed DecisionError (never throws)', async () => {
    let calls = 0
    const client = createDecisionClient({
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
    const client = createDecisionClient({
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

  it('a 400 (bad envelope) is fatal — zero retries, typed failure', async () => {
    let calls = 0
    const client = createDecisionClient({
      apiKey: 'k',
      fetch: async () => {
        calls++
        return new Response('{"error":{"message":"invalid criteria"}}', { status: 400 })
      },
      sleep: noSleep,
    })
    const result = await Effect.runPromiseExit(client.classify('Teh Sariwangi'))
    expect(Exit.isFailure(result)).toBe(true)
    expect(calls).toBe(1)
  })

  it('a transport/timeout failure is typed, not thrown', async () => {
    const client = createDecisionClient({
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
    const previous = process.env.OPEN_ROUTER_KEY
    delete process.env.OPEN_ROUTER_KEY
    try {
      let calls = 0
      const client = createDecisionClient({
        fetch: (async () => {
          calls++
          return new Response(okBody('beras', 1), { status: 200 })
        }) as FetchLike,
        sleep: noSleep,
      })
      const result = await Effect.runPromiseExit(client.classify('Beras Ramos'))
      expect(Exit.isFailure(result)).toBe(true)
      if (Exit.isFailure(result)) {
        expect(String(result.cause)).toMatch(/OPEN_ROUTER_KEY/)
      }
      expect(calls).toBe(0)
    } finally {
      if (previous !== undefined) process.env.OPEN_ROUTER_KEY = previous
    }
  })

  it('a malformed answer body (missing choice/confidence) fails typed', async () => {
    const client = createDecisionClient({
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

  it('a response with no answers at all fails typed', async () => {
    const client = createDecisionClient({
      apiKey: 'k',
      fetch: (async () =>
        new Response(JSON.stringify({ usage: { input_tokens: 1, output_tokens: 1 } }), {
          status: 200,
        })) as FetchLike,
      sleep: noSleep,
    })
    const result = await Effect.runPromiseExit(client.classify('Beras Ramos'))
    expect(Exit.isFailure(result)).toBe(true)
  })

  // Issue #537: the run's cost accounting depends on this client reporting the
  // provider's `usage` block for EVERY billable reply — including a reply the
  // classifier cannot use, which is exactly the spend a run must not lose.
  it('reports the billable usage even when the answer is unusable', async () => {
    const client = createDecisionClient({
      apiKey: 'k',
      fetch: (async () =>
        new Response(
          // A billed reply whose answer carries no choice: the call cost money,
          // the answer is useless — the usage must survive on the failure.
          JSON.stringify({
            usage: { input_tokens: 512, output_tokens: 9, cost: 0.00002 },
            answers: { kategori: { confidence: 0.4 } },
          }),
          { status: 200 }
        )) as FetchLike,
      sleep: noSleep,
    })
    // `Effect.flip` reads the typed error straight off the failure channel —
    // the point is the object the categorizer receives, usage included.
    const error = await Effect.runPromise(Effect.flip(client.classify('Beras Ramos 5kg')))
    expect(error).toBeInstanceOf(DecisionError)
    expect(error.usage).toEqual({ promptTokens: 512, completionTokens: 9, cost: 0.00002 })
  })

  it('counts a billable reply with no usage block as a call with an unreported cost', async () => {
    const client = createDecisionClient({
      apiKey: 'k',
      fetch: (async () =>
        new Response(okBody('beras', 0.9).replace(/,"usage":\{[^}]*\}/, ''), {
          status: 200,
        })) as FetchLike,
      sleep: noSleep,
    })
    // The body no longer carries `usage`: the reply is still billable (the
    // stage counts a call), and `cost: null` is what makes the aggregate's
    // costMissing counter honest rather than a fabricated 0.
    const answer = await run('Beras Ramos', client)
    expect(answer.usage).toEqual({ promptTokens: 0, completionTokens: 0, cost: null })
  })

  it('reports no usage for a failure that never reached a billable reply', async () => {
    let calls = 0
    const client = createDecisionClient({
      apiKey: 'k',
      fetch: async () => {
        calls++
        return new Response('{"error":"rate limited"}', { status: 429 })
      },
      sleep: noSleep,
    })
    const error = await Effect.runPromise(Effect.flip(client.classify('Susu UHT')))
    expect(error).toBeInstanceOf(DecisionError)
    expect(error.usage).toBeUndefined()
    expect(calls).toBe(2) // first attempt + the one sealed retry
  })

  it('an unknown-bucket choice still resolves (the taxonomy gate is the caller\u2019s)', async () => {
    const client = createDecisionClient({
      apiKey: 'k',
      fetch: (async () => new Response(okBody('bukan-bucket', 0.8), { status: 200 })) as FetchLike,
      sleep: noSleep,
    })
    const answer = await run('Barang Aneh XYZ', client)
    expect(answer.choice).toBe('bukan-bucket')
  })
})
