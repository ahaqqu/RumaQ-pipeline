// OpenRouter client tests — fake fetch only, no network, no key.
//
// The client is the pipeline's single AI access point, so these tests pin the
// wire shape the stages rely on: the chat request (text + image data URL),
// the embeddings batch, the typed error vocabulary the retry engines classify
// on, the sealed retry-once contract, per-attempt timeouts, and usage capture.

import { createHash } from 'node:crypto'

import { describe, expect, it, vi } from 'vite-plus/test'
import { Effect } from 'effect'

import {
  createOpenRouterClient,
  DEFAULT_OPENROUTER_BASE_URL,
  isOpenRouterFatal,
  OpenRouterError,
  parseChatReasoning,
  resolveOpenRouterBaseUrl,
  resolveOpenRouterKey,
} from '../../src/util/openrouter.js'
import { classifyQuotaError, isModelFatalError, isSaturationError } from '../../src/util/retry.js'

interface Recorded {
  url: string
  /** The exact body bytes — reasoning is asserted on the wire, not on a re-stringify. */
  raw: string
  body: unknown
  headers: Record<string, string>
  signal: AbortSignal | undefined
}

/** Fake fetch: records every call, answers through `handler`. */
function fakeFetch(handler: (call: Recorded) => Response | Promise<Response>): {
  fetch: (url: string, init?: RequestInit) => Promise<Response>
  calls: Recorded[]
} {
  const calls: Recorded[] = []
  return {
    calls,
    fetch: async (url: string, init?: RequestInit) => {
      const raw = String(init?.body)
      const call: Recorded = {
        url,
        raw,
        body: init?.body ? JSON.parse(raw) : undefined,
        headers: (init?.headers ?? {}) as Record<string, string>,
        signal: init?.signal ?? undefined,
      }
      calls.push(call)
      return handler(call)
    },
  }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function chatBody(text: string, extra: Record<string, unknown> = {}): Response {
  return json({
    model: 'google/gemini-3.8-flash',
    choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1200, completion_tokens: 340, total_tokens: 1540, cost: 0.00239 },
    ...extra,
  })
}

const IMAGE = { mimeType: 'image/jpeg', base64: 'QUJD' }

function client(
  fetchFn: (url: string, init?: RequestInit) => Promise<Response>,
  over: Parameters<typeof createOpenRouterClient>[0] = {}
) {
  return createOpenRouterClient({
    apiKey: 'test-key',
    baseUrl: 'https://openrouter.test/api/v1',
    fetch: fetchFn,
    sleep: async () => {},
    ...over,
  })
}

describe('base URL and key resolution', () => {
  it('defaults to the documented base and trims trailing slashes', () => {
    expect(DEFAULT_OPENROUTER_BASE_URL).toBe('https://openrouter.ai/api/v1')
    expect(resolveOpenRouterBaseUrl('https://example.test/api/v1///')).toBe(
      'https://example.test/api/v1'
    )
  })

  it('reads OPENROUTER_BASE_URL and treats blank as unset', () => {
    const previous = process.env.OPENROUTER_BASE_URL
    try {
      process.env.OPENROUTER_BASE_URL = 'https://proxy.internal/api/v1/'
      expect(resolveOpenRouterBaseUrl()).toBe('https://proxy.internal/api/v1')
      process.env.OPENROUTER_BASE_URL = '   '
      expect(resolveOpenRouterBaseUrl()).toBe(DEFAULT_OPENROUTER_BASE_URL)
    } finally {
      if (previous === undefined) delete process.env.OPENROUTER_BASE_URL
      else process.env.OPENROUTER_BASE_URL = previous
    }
  })

  it('reads OPEN_ROUTER_KEY and treats blank as unset', () => {
    const previous = process.env.OPEN_ROUTER_KEY
    try {
      process.env.OPEN_ROUTER_KEY = '  sk-or-test  '
      expect(resolveOpenRouterKey()).toBe('sk-or-test')
      process.env.OPEN_ROUTER_KEY = ''
      expect(resolveOpenRouterKey()).toBeUndefined()
    } finally {
      if (previous === undefined) delete process.env.OPEN_ROUTER_KEY
      else process.env.OPEN_ROUTER_KEY = previous
    }
  })

  it('fails typed and makes no request when no key is available', async () => {
    const { fetch, calls } = fakeFetch(() => json({}))
    const api = createOpenRouterClient({ fetch, apiKey: '' })
    const exit = await Effect.runPromiseExit(api.chat({ model: 'm', text: 'p' }))
    expect(exit._tag).toBe('Failure')
    const error = await Effect.runPromise(Effect.flip(api.chat({ model: 'm', text: 'p' })))
    expect(error).toBeInstanceOf(OpenRouterError)
    expect(error.message).toContain('OPEN_ROUTER_KEY')
    expect(calls).toHaveLength(0)
  })
})

describe('chat completions', () => {
  it('POSTs the documented request shape with an image data URL', async () => {
    const { fetch, calls } = fakeFetch(() => chatBody('[]'))
    const api = client(fetch)
    const result = await Effect.runPromise(
      api.chat({
        model: 'google/gemini-3.8-flash',
        text: 'prompt text',
        image: IMAGE,
        temperature: 0,
        seed: 42,
      })
    )
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe('https://openrouter.test/api/v1/chat/completions')
    expect(calls[0]!.headers.Authorization).toBe('Bearer test-key')
    expect(calls[0]!.headers['Content-Type']).toBe('application/json')
    expect(calls[0]!.body).toEqual({
      model: 'google/gemini-3.8-flash',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'prompt text' },
            { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,QUJD' } },
          ],
        },
      ],
      temperature: 0,
      seed: 42,
    })
    expect(result.text).toBe('[]')
    expect(result.model).toBe('google/gemini-3.8-flash')
    expect(result.finishReason).toBe('stop')
  })

  it('omits the image part for a text-only call (the verifier)', async () => {
    const { fetch, calls } = fakeFetch(() => chatBody('YES'))
    const api = client(fetch)
    await Effect.runPromise(api.chat({ model: 'm', text: 'same product?' }))
    const content = (calls[0]!.body as { messages: { content: unknown[] }[] }).messages[0]!.content
    expect(content).toEqual([{ type: 'text', text: 'same product?' }])
    const body = calls[0]!.body as Record<string, unknown>
    expect(body.temperature).toBeUndefined()
    expect(body.seed).toBeUndefined()
    expect(body.messages).toHaveLength(1)
  })

  it('sends max_tokens only when the caller caps generation', async () => {
    // The docs probe is the only caller that caps today, but the request
    // shape documented in docs/OPENROUTER.md names the field — pin it so a
    // dropped spread cannot ride a green suite.
    const { fetch, calls } = fakeFetch(() => chatBody('[]'))
    await Effect.runPromise(client(fetch).chat({ model: 'm', text: 'p', maxTokens: 8 }))
    expect((calls[0]!.body as Record<string, unknown>).max_tokens).toBe(8)

    const uncapped = fakeFetch(() => chatBody('[]'))
    await Effect.runPromise(client(uncapped.fetch).chat({ model: 'm', text: 'p' }))
    expect((uncapped.calls[0]!.body as Record<string, unknown>).max_tokens).toBeUndefined()
  })

  it('sends `reasoning` only when the caller sets a budget, byte-exactly', async () => {
    const off = fakeFetch(() => chatBody('[]'))
    await Effect.runPromise(
      client(off.fetch).chat({ model: 'm', text: 'p', reasoning: { max_tokens: 0 } })
    )
    expect((off.calls[0]!.body as Record<string, unknown>).reasoning).toEqual({ max_tokens: 0 })
    expect(off.calls[0]!.raw).toContain('"reasoning":{"max_tokens":0}')

    const low = fakeFetch(() => chatBody('[]'))
    await Effect.runPromise(
      client(low.fetch).chat({ model: 'm', text: 'p', reasoning: { effort: 'low' } })
    )
    expect((low.calls[0]!.body as Record<string, unknown>).reasoning).toEqual({ effort: 'low' })
    expect(low.calls[0]!.raw).toContain('"reasoning":{"effort":"low"}')

    // Unset sends NO key at all (not `reasoning: null`, not `{}`).
    const unset = fakeFetch(() => chatBody('[]'))
    await Effect.runPromise(client(unset.fetch).chat({ model: 'm', text: 'p' }))
    expect(unset.calls[0]!.raw).not.toContain('reasoning')
    expect(Object.keys(unset.calls[0]!.body as Record<string, unknown>)).toEqual([
      'model',
      'messages',
    ])
  })

  it('leaves the pre-reasoning request bodies byte-identical (pinned hashes)', async () => {
    // These digests were taken from the transport BEFORE the reasoning field
    // existed. A body that changes bytes for a caller that never asks for a
    // reasoning budget would silently move every existing caller — including
    // the production OCR path — even though nothing was meant to change.
    const digest = (raw: string) => createHash('sha256').update(raw).digest('hex')
    const send = async (request: Parameters<ReturnType<typeof client>['chat']>[0]) => {
      const { fetch, calls } = fakeFetch(() => chatBody('[]'))
      await Effect.runPromise(client(fetch).chat(request))
      return digest(calls[0]!.raw)
    }

    // A vision page: text part, data URL, temperature 0, seed 42.
    expect(
      await send({
        model: 'google/gemini-3.8-flash',
        text: 'Extract all product promotions from this Hypermart supermarket brochure image.\n\n{}',
        image: { mimeType: 'image/jpeg', base64: 'QUJD' },
        temperature: 0,
        seed: 42,
      })
    ).toBe('5e7b57b8c3c5077d09497397054e79c95f5c619fdbdf5fa94803f6bffc4e99a2')

    // A text-only verifier call: no image, no generation config.
    expect(await send({ model: 'google/gemini-3.8-flash', text: 'same product?' })).toBe(
      'f6ba2e12b72bd60007d0b97c0412c8c4630479057e31dd2a7852ded74c87e684'
    )

    // The docs probe: capped generation.
    expect(
      await send({
        model: 'google/gemini-3.8-flash',
        text: 'Reply with the single word: ok',
        maxTokens: 8,
      })
    ).toBe('7db6cb3224e04552afa099778849b3d695b68cd38c93ed7274e301ee4f5de0d1')

    // And a reasoning budget is exactly one extra key at the end.
    expect(
      await send({
        model: 'google/gemini-3.8-flash',
        text: 'same product?',
        reasoning: { max_tokens: 0 },
      })
    ).not.toBe('f6ba2e12b72bd60007d0b97c0412c8c4630479057e31dd2a7852ded74c87e684')
  })

  it('captures usage tokens and the provider-reported cost', async () => {
    const { fetch } = fakeFetch(() => chatBody('[]'))
    const result = await Effect.runPromise(client(fetch).chat({ model: 'm', text: 'p' }))
    expect(result.usage).toEqual({ promptTokens: 1200, completionTokens: 340, cost: 0.00239 })
  })

  it('reports a null cost when the provider omits usage.cost', async () => {
    const { fetch } = fakeFetch(() => chatBody('[]', { usage: { prompt_tokens: 5 } }))
    const result = await Effect.runPromise(client(fetch).chat({ model: 'm', text: 'p' }))
    expect(result.usage).toEqual({ promptTokens: 5, completionTokens: 0, cost: null })
  })

  it('joins array-shaped content parts instead of dropping the reply', async () => {
    const { fetch } = fakeFetch(() =>
      json({
        choices: [
          {
            message: {
              content: [
                { type: 'text', text: 'a' },
                { type: 'text', text: 'b' },
              ],
            },
          },
        ],
      })
    )
    const result = await Effect.runPromise(client(fetch).chat({ model: 'm', text: 'p' }))
    expect(result.text).toBe('ab')
  })

  it('fails non-retryably when the body has no choices', async () => {
    const { fetch, calls } = fakeFetch(() => json({}))
    const error = await Effect.runPromise(
      Effect.flip(client(fetch).chat({ model: 'm', text: 'p' }))
    )
    expect(error).toBeInstanceOf(OpenRouterError)
    expect(error.retryable).toBe(false)
    expect(error.message).toContain('parse failed')
    expect(calls).toHaveLength(1)
  })
})

describe('reasoning schema', () => {
  it('accepts exactly the two documented shapes', () => {
    expect(parseChatReasoning({ max_tokens: 0 })).toEqual({ max_tokens: 0 })
    expect(parseChatReasoning({ effort: 'low' })).toEqual({ effort: 'low' })
    expect(parseChatReasoning({ effort: 'medium' })).toEqual({ effort: 'medium' })
    expect(parseChatReasoning({ effort: 'high' })).toEqual({ effort: 'high' })
  })

  it('refuses everything else — an unknown effort is not a paid 400', () => {
    for (const value of [
      undefined,
      null,
      {},
      { effort: 'none' },
      { effort: 'HIGH' },
      { maxTokens: 0 },
      { max_tokens: 1 },
      { max_tokens: '0' },
      // Two budgets at once is ambiguous: the provider gets one shape.
      { max_tokens: 0, effort: 'low' },
      'off',
    ]) {
      expect(parseChatReasoning(value)).toBeNull()
    }
  })

  it('normalises a parsed value to the schema output, not the input object', () => {
    const parsed = parseChatReasoning({ max_tokens: 0 })
    expect(parsed).toEqual({ max_tokens: 0 })
    expect(parsed && 'effort' in parsed).toBe(false)
  })
})

describe('embeddings', () => {
  it('POSTs an array input and returns one ordered vector per text', async () => {
    const { fetch, calls } = fakeFetch(() =>
      json({
        model: 'google/gemini-embedding-001',
        data: [
          { index: 1, embedding: [0.4, 0.5] },
          { index: 0, embedding: [0.1, 0.2] },
        ],
        usage: { prompt_tokens: 12, cost: 0.00001 },
      })
    )
    const result = await Effect.runPromise(
      client(fetch).embed({ model: 'google/gemini-embedding-001', input: ['A', 'B'] })
    )
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe('https://openrouter.test/api/v1/embeddings')
    expect(calls[0]!.body).toEqual({ model: 'google/gemini-embedding-001', input: ['A', 'B'] })
    // Input order is restored from `index`, not response order.
    expect(result.vectors).toEqual([
      [0.1, 0.2],
      [0.4, 0.5],
    ])
    expect(result.usage).toEqual({ promptTokens: 12, completionTokens: 0, cost: 0.00001 })
  })

  it('keeps response order when the provider sends no index', async () => {
    const { fetch } = fakeFetch(() => json({ data: [{ embedding: [1] }, { embedding: [2] }] }))
    const result = await Effect.runPromise(client(fetch).embed({ model: 'm', input: ['a', 'b'] }))
    expect(result.vectors).toEqual([[1], [2]])
  })

  it('fails non-retryably on an empty data array or empty vector', async () => {
    for (const body of [{ data: [] }, { data: [{ embedding: [] }] }]) {
      const { fetch, calls } = fakeFetch(() => json(body))
      const error = await Effect.runPromise(
        Effect.flip(client(fetch).embed({ model: 'm', input: ['a'] }))
      )
      expect(error).toBeInstanceOf(OpenRouterError)
      expect(error.retryable).toBe(false)
      expect(calls).toHaveLength(1)
    }
  })
})

describe('error classification and retry metering', () => {
  it('retries a 429 exactly once by default, then succeeds', async () => {
    let calls = 0
    const sleep = vi.fn(async () => {})
    const { fetch } = fakeFetch(() => {
      calls++
      return calls === 1 ? json({ error: { message: 'rate limited' } }, 429) : chatBody('[]')
    })
    const result = await Effect.runPromise(client(fetch, { sleep }).chat({ model: 'm', text: 'p' }))
    expect(calls).toBe(2)
    expect(sleep).toHaveBeenCalledTimes(1)
    expect(result.text).toBe('[]')
  })

  it('retries a 5xx exactly once by default, then re-fails the last error', async () => {
    const { fetch, calls } = fakeFetch(() => json({ error: { message: 'upstream boom' } }, 502))
    const error = await Effect.runPromise(
      Effect.flip(client(fetch).chat({ model: 'm', text: 'p' }))
    )
    expect(calls).toHaveLength(2)
    expect(error.status).toBe(502)
    expect(error.retryable).toBe(true)
    expect(error.message).toContain('HTTP 502')
    expect(error.message).toContain('upstream boom')
  })

  it.each([400, 401, 402, 403, 404, 422])(
    'treats HTTP %i as fatal — one request, no retry',
    async (status) => {
      const sleep = vi.fn(async () => {})
      const { fetch, calls } = fakeFetch(() => json({ error: { message: 'nope' } }, status))
      const error = await Effect.runPromise(
        Effect.flip(client(fetch, { sleep }).chat({ model: 'm', text: 'p' }))
      )
      expect(calls).toHaveLength(1)
      expect(sleep).not.toHaveBeenCalled()
      expect(error.status).toBe(status)
      expect(error.retryable).toBe(false)
      expect(isOpenRouterFatal(error)).toBe(true)
    }
  )

  it('honours retries: 0 — one attempt, no sleep (the stage-ladder contract)', async () => {
    const sleep = vi.fn(async () => {})
    const { fetch, calls } = fakeFetch(() => json({ error: { message: 'boom' } }, 503))
    const error = await Effect.runPromise(
      Effect.flip(client(fetch, { retries: 0, sleep }).chat({ model: 'm', text: 'p' }))
    )
    expect(calls).toHaveLength(1)
    expect(sleep).not.toHaveBeenCalled()
    expect(error.retryable).toBe(true)
  })

  it('maps a 402 to quota exhaustion (the topup condition) and a 404 to model-fatal', async () => {
    const { fetch } = fakeFetch((call) =>
      call.url.endsWith('/chat/completions')
        ? json({ error: { message: 'Insufficient credits' } }, 402)
        : json({})
    )
    const api = client(fetch)
    const quota = await Effect.runPromise(Effect.flip(api.chat({ model: 'm', text: 'p' })))
    expect(classifyQuotaError(quota)).not.toBeNull()

    const notFound = await Effect.runPromise(
      Effect.flip(
        client(
          fakeFetch(() => json({ error: { message: 'No endpoints found for x' } }, 404)).fetch
        ).chat({ model: 'm', text: 'p' })
      )
    )
    expect(isModelFatalError(notFound)).toBe(true)
    expect(isSaturationError(notFound)).toBe(false)
  })

  it('classifies a relayed 503 as saturation for the model chain', async () => {
    const { fetch } = fakeFetch(() => json({ error: { message: 'provider overloaded' } }, 503))
    const error = await Effect.runPromise(
      Effect.flip(client(fetch, { retries: 0 }).chat({ model: 'm', text: 'p' }))
    )
    expect(isSaturationError(error)).toBe(true)
    expect(classifyQuotaError(error)).toBeNull()
  })

  it('retries a transport failure once and re-fails it typed', async () => {
    const { fetch, calls } = fakeFetch(() => {
      throw new Error('ECONNRESET: socket hang up')
    })
    const error = await Effect.runPromise(
      Effect.flip(client(fetch).chat({ model: 'm', text: 'p' }))
    )
    expect(calls).toHaveLength(2)
    expect(error).toBeInstanceOf(OpenRouterError)
    expect(error.retryable).toBe(true)
    expect(error.status).toBeUndefined()
    expect(error.message).toContain('request failed')
  })

  it('aborts each attempt on its own timeout and retries it', async () => {
    const seen: AbortSignal[] = []
    const { fetch, calls } = fakeFetch(
      (call) =>
        new Promise<Response>((_resolve, reject) => {
          seen.push(call.signal!)
          call.signal!.addEventListener('abort', () =>
            reject(new DOMException('The operation was aborted.', 'AbortError'))
          )
        })
    )
    const error = await Effect.runPromise(
      Effect.flip(client(fetch, { timeoutMs: 10 }).chat({ model: 'm', text: 'p' }))
    )
    expect(calls).toHaveLength(2)
    // A FRESH signal per attempt — a retry never inherits the dead abort.
    expect(seen).toHaveLength(2)
    expect(seen[0]).not.toBe(seen[1])
    expect(seen.every((signal) => signal.aborted)).toBe(true)
    expect(error.retryable).toBe(true)
    expect(error.message).toContain('timed out after 10ms')
  })

  it('does not retry a 200 whose body is not JSON', async () => {
    const { fetch, calls } = fakeFetch(() => new Response('not json', { status: 200 }))
    const error = await Effect.runPromise(
      Effect.flip(client(fetch).chat({ model: 'm', text: 'p' }))
    )
    expect(calls).toHaveLength(1)
    expect(error.retryable).toBe(false)
    expect(error.message).toContain('not valid JSON')
  })

  // Issue #190 (nightly 2026-11-19): a page whose body read hit the per-attempt
  // abort was wrapped as "response was not valid JSON: The operation timed out."
  // — retryable: false — so the OCR ladder gave it zero attempts and the store
  // failed closed. The abort governs the body read too, so a timeout there is
  // a transport failure (retryable), while a COMPLETE body that is not JSON
  // stays a payload problem (fatal, pinned above).
  function timeoutBody(): Response {
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.error(new DOMException('The operation timed out.', 'TimeoutError'))
        },
      }),
      { status: 200 }
    )
  }

  it('retries a body-read timeout — a transport failure, not a payload problem (issue #190)', async () => {
    let attempts = 0
    const { fetch, calls } = fakeFetch(() => {
      attempts++
      return attempts === 1 ? timeoutBody() : chatBody('ok')
    })
    const result = await Effect.runPromise(client(fetch).chat({ model: 'm', text: 'p' }))
    expect(result.text).toBe('ok')
    expect(calls).toHaveLength(2)
  })

  it('a persistent body-read timeout fails typed retryable — the stage ladder bounds it, not the client', async () => {
    const { fetch, calls } = fakeFetch(() => timeoutBody())
    const error = await Effect.runPromise(
      Effect.flip(client(fetch, { retries: 0 }).chat({ model: 'm', text: 'p' }))
    )
    expect(calls).toHaveLength(1)
    expect(error).toBeInstanceOf(OpenRouterError)
    expect(error.retryable).toBe(true)
    expect(error.message).toContain('response body read timed out')
    // The property the OCR ladder's isFatal reads: a body-read timeout is NOT
    // fatal, so a stage ladder retries it instead of failing the page at one
    // attempt (the issue #190 store-day loss).
    expect(isOpenRouterFatal(error)).toBe(false)
  })
})
