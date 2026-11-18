// Research client tests (pipeline #177): one chat-completions POST per name
// with the web plugin attached, the sealed criteria in the prompt, and a
// strict JSON answer {choice, confidence}. The sealed transport contract is
// the chat wire's — exactly 1 retry on 429/5xx/transport, typed failures that
// never block publishing, and the #537 rule (a paid reply the pass cannot use
// still reports its usage). The client is always injected; OPEN_ROUTER_KEY is
// never read here.

import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test'
import { Effect } from 'effect'

import {
  buildResearchPrompt,
  CATEGORY_RESEARCH_MAX_CALLS_DEFAULT,
  CATEGORY_RESEARCH_MODEL,
  createResearchClient,
  DEFAULT_RESEARCH_TIMEOUT_MS,
  RESEARCH_FLAG_FLOOR,
  resolveResearchMaxCalls,
  resolveResearchModel,
  type ResearchState,
} from '../../src/categorize/research.js'
import { BUCKETS, CRITERIA } from '../../src/categorize/taxonomy.js'
import { DEFAULT_OPENROUTER_BASE_URL } from '../../src/util/openrouter.js'

const noSleep = async () => {}

// The default-model assertions must not depend on a developer's shell: an
// exported default would silently change what these tests expect (the
// decision tests' rule).
const ambientModel = process.env.CATEGORY_RESEARCH_MODEL
const ambientMaxCalls = process.env.CATEGORY_RESEARCH_MAX_CALLS
beforeAll(() => {
  delete process.env.CATEGORY_RESEARCH_MODEL
  delete process.env.CATEGORY_RESEARCH_MAX_CALLS
})
afterAll(() => {
  if (ambientModel === undefined) delete process.env.CATEGORY_RESEARCH_MODEL
  else process.env.CATEGORY_RESEARCH_MODEL = ambientModel
  if (ambientMaxCalls === undefined) delete process.env.CATEGORY_RESEARCH_MAX_CALLS
  else process.env.CATEGORY_RESEARCH_MAX_CALLS = ambientMaxCalls
})

/** A chat-completions envelope whose content is the given reply text. */
function chatBody(content: string, cost = 0.000052): string {
  return JSON.stringify({
    model: 'deepseek/deepseek-v4.1-flash',
    choices: [{ message: { content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 5200, completion_tokens: 210, cost },
  })
}

const state: ResearchState = {
  name: 'Sari Roti Tawar Jumbo',
  brand: 'Sari Roti',
  store: 'alfamart',
}

function run(client: ReturnType<typeof createResearchClient>) {
  return Effect.runPromise(client.research(state))
}

describe('createResearchClient (OpenRouter chat wire, web plugin)', () => {
  it('POSTs the chat wire with the web plugin, the sealed criteria and the answer shape', async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = []
    const client = createResearchClient({
      apiKey: 'test-key',
      fetch: async (url, init) => {
        requests.push({ url, init })
        return new Response(chatBody('{"choice":"roti-bakery-cake","confidence":0.96}'), {
          status: 200,
        })
      },
      sleep: noSleep,
    })
    const answer = await run(client)
    expect(answer).toEqual({
      choice: 'roti-bakery-cake',
      confidence: 0.96,
      usage: { promptTokens: 5200, completionTokens: 210, cost: 0.000052 },
    })

    expect(requests).toHaveLength(1)
    expect(requests[0]!.url).toBe(`${DEFAULT_OPENROUTER_BASE_URL}/chat/completions`)
    expect(requests[0]!.init?.method).toBe('POST')
    expect(new Headers(requests[0]!.init?.headers).get('Authorization')).toBe('Bearer test-key')

    const body = JSON.parse(requests[0]!.init?.body as string)
    // The web plugin rides explicitly (`plugins: [{id:'web'}]` — the explicit
    // form of the `:online` suffix), next to the pinned deterministic config.
    expect(body.plugins).toEqual([{ id: 'web' }])
    expect(body.model).toBe(CATEGORY_RESEARCH_MODEL)
    expect(body.model).toBe('deepseek/deepseek-v4.1-flash')
    expect(body.temperature).toBe(0)
    expect(body.seed).toBe(42)
    // The sealed criteria ride the PROMPT verbatim (imported, never copied):
    // every bucket slug with its exact sealed text, plus the state and the
    // answer shape the caller depends on.
    const prompt = body.messages[0].content[0].text as string
    for (const slug of BUCKETS) {
      expect(prompt).toContain(`- ${slug}: ${CRITERIA[slug]}`)
    }
    expect(prompt).toContain('Product name: Sari Roti Tawar Jumbo')
    expect(prompt).toContain('Brand: Sari Roti')
    expect(prompt).toContain('Store: alfamart')
    expect(prompt).toMatch(/Reply ONLY JSON/)
  })

  it('recovers a fenced reply (the model answered despite the JSON-only instruction)', async () => {
    const client = createResearchClient({
      apiKey: 'test-key',
      fetch: async () =>
        new Response(chatBody('```json\n{"choice":"beras","confidence":0.93}\n```'), {
          status: 200,
        }),
      sleep: noSleep,
    })
    const answer = await run(client)
    expect(answer.choice).toBe('beras')
    expect(answer.confidence).toBe(0.93)
    // The fence cost nothing to read but the usage is the reply's own.
    expect(answer.usage.cost).toBe(0.000052)
  })

  it('clamps a confidence outside [0,1] into the flag-policy range', async () => {
    const client = createResearchClient({
      apiKey: 'test-key',
      fetch: async () =>
        new Response(chatBody('{"choice":"beras","confidence":1.7}'), { status: 200 }),
      sleep: noSleep,
    })
    const answer = await run(client)
    expect(answer.confidence).toBe(1)
  })

  it('rejects an out-of-domain choice WITH its usage — paid but unusable (#537)', async () => {
    let calls = 0
    const client = createResearchClient({
      apiKey: 'test-key',
      fetch: async () => {
        calls++
        return new Response(chatBody('{"choice":"groceries","confidence":0.9}'), { status: 200 })
      },
      sleep: noSleep,
    })
    const error = await Effect.runPromise(client.research(state).pipe(Effect.flip))
    // A 2xx answer is final (the body cannot parse better on a retry): one
    // attempt, then the typed failure.
    expect(calls).toBe(1)
    expect(error._tag).toBe('ResearchError')
    expect(error.message).toMatch(/not a sealed bucket/)
    // The money was spent — the usage rides the failure for the accumulator.
    expect(error.usage).toEqual({ promptTokens: 5200, completionTokens: 210, cost: 0.000052 })
  })

  it('rejects a non-JSON body and a missing confidence WITH their usage (#537)', async () => {
    for (const reply of ['I could not find this product.', '{"choice":"beras"}']) {
      const client = createResearchClient({
        apiKey: 'test-key',
        fetch: async () => new Response(chatBody(reply), { status: 200 }),
        sleep: noSleep,
      })
      const error = await Effect.runPromise(client.research(state).pipe(Effect.flip))
      expect(error._tag).toBe('ResearchError')
      expect(error.usage).toBeDefined()
      expect(error.usage!.cost).toBe(0.000052)
    }
  })

  it('retries a 5xx once, then answers (the sealed 1-retry set)', async () => {
    const statuses: number[] = []
    const client = createResearchClient({
      apiKey: 'test-key',
      fetch: async () => {
        statuses.push(1)
        if (statuses.length === 1) return new Response('upstream exploded', { status: 503 })
        return new Response(chatBody('{"choice":"beras","confidence":0.97}'), { status: 200 })
      },
      sleep: noSleep,
    })
    const answer = await run(client)
    expect(statuses).toHaveLength(2)
    expect(answer.choice).toBe('beras')
  })

  it('fails after the sealed retry when both attempts are 429 — nothing billable, no usage', async () => {
    let calls = 0
    const client = createResearchClient({
      apiKey: 'test-key',
      fetch: async () => {
        calls++
        return new Response('rate limited', { status: 429 })
      },
      sleep: noSleep,
    })
    const error = await Effect.runPromise(client.research(state).pipe(Effect.flip))
    expect(calls).toBe(2)
    expect(error._tag).toBe('ResearchError')
    expect(error.message).toMatch(/HTTP 429/)
    expect(error.usage).toBeUndefined()
  })

  it('fails a permanent 4xx fast — one attempt, no retry', async () => {
    let calls = 0
    const client = createResearchClient({
      apiKey: 'test-key',
      fetch: async () => {
        calls++
        return new Response('bad key', { status: 401 })
      },
      sleep: noSleep,
    })
    const error = await Effect.runPromise(client.research(state).pipe(Effect.flip))
    expect(calls).toBe(1)
    expect(error.message).toMatch(/HTTP 401/)
  })

  it('fails without a key before any fetch', async () => {
    let calls = 0
    const client = createResearchClient({
      apiKey: undefined,
      fetch: async () => {
        calls++
        return new Response(chatBody('{"choice":"beras","confidence":1}'), { status: 200 })
      },
      sleep: noSleep,
    })
    const error = await Effect.runPromise(client.research(state).pipe(Effect.flip))
    expect(calls).toBe(0)
    expect(error.message).toMatch(/OPEN_ROUTER_KEY/)
  })
})

describe('research configuration (#177)', () => {
  it('pins the flag floor and the timeout the pass depends on', () => {
    // 0.95 is the owner decision: at or above it a researched answer publishes
    // unflagged; below it the flag keeps riding.
    expect(RESEARCH_FLAG_FLOOR).toBe(0.95)
    // Web search is slower than the 10 s decisions call.
    expect(DEFAULT_RESEARCH_TIMEOUT_MS).toBe(30_000)
    expect(CATEGORY_RESEARCH_MAX_CALLS_DEFAULT).toBe(40)
  })

  it('resolves the model: override > CATEGORY_RESEARCH_MODEL env > default', () => {
    expect(resolveResearchModel()).toBe('deepseek/deepseek-v4.1-flash')
    process.env.CATEGORY_RESEARCH_MODEL = 'openai/gpt-5-mini'
    expect(resolveResearchModel()).toBe('openai/gpt-5-mini')
    // An empty line (systemd EnvironmentFile sets it to "") means unset, not
    // "send the empty model".
    process.env.CATEGORY_RESEARCH_MODEL = ''
    expect(resolveResearchModel()).toBe('deepseek/deepseek-v4.1-flash')
    process.env.CATEGORY_RESEARCH_MODEL = 'openai/gpt-5-mini'
    expect(resolveResearchModel('deepseek/deepseek-v4.1-flash')).toBe(
      'deepseek/deepseek-v4.1-flash'
    )
    delete process.env.CATEGORY_RESEARCH_MODEL
  })

  it('resolves the per-run cap: override > env > default, floored at 0', () => {
    expect(resolveResearchMaxCalls()).toBe(40)
    process.env.CATEGORY_RESEARCH_MAX_CALLS = '12'
    expect(resolveResearchMaxCalls()).toBe(12)
    // Blank/garbage means the default — never zero, never unbounded.
    process.env.CATEGORY_RESEARCH_MAX_CALLS = ''
    expect(resolveResearchMaxCalls()).toBe(40)
    process.env.CATEGORY_RESEARCH_MAX_CALLS = 'many'
    expect(resolveResearchMaxCalls()).toBe(40)
    // 0 is the operator's off lever; negatives floor there too.
    process.env.CATEGORY_RESEARCH_MAX_CALLS = '0'
    expect(resolveResearchMaxCalls()).toBe(0)
    process.env.CATEGORY_RESEARCH_MAX_CALLS = '-3'
    expect(resolveResearchMaxCalls()).toBe(0)
    delete process.env.CATEGORY_RESEARCH_MAX_CALLS
    expect(resolveResearchMaxCalls(7)).toBe(7)
  })
})

describe('buildResearchPrompt', () => {
  it('carries the state, the sealed criteria and the answer shape', () => {
    const prompt = buildResearchPrompt({ name: 'Kopi Kapal Api', brand: null, store: 'superindo' })
    expect(prompt).toContain('Product name: Kopi Kapal Api')
    expect(prompt).not.toContain('Brand:')
    expect(prompt).toContain('Store: superindo')
    expect(prompt).toContain('- teh-kopi: ' + CRITERIA['teh-kopi'])
    expect(prompt).toMatch(/\{"choice":"<bucket-slug>","confidence":<0..1>\}/)
  })
})
