// Pipeline lab safety guards (issue #161): the guarded publish fetch and the
// shared AI call budget. No network: the guard is the network boundary, and
// the clients here are the pipeline suite's structural fakes.

import { Effect } from 'effect'
import { describe, expect, it } from 'vite-plus/test'

import {
  CallBudget,
  CANONICAL_INDEX_PATH,
  createPublishGuard,
  LabIsolationError,
  wrapChatClient,
  wrapDecisionClient,
  wrapEmbeddingClient,
} from '../../scripts/pipeline-lab/guards.js'
import type { DecisionClient } from '../../src/categorize/decision.js'
import { DecisionError } from '../../src/categorize/decision.js'
import { OpenRouterError, type ChatRequest } from '../../src/util/openrouter.js'
import { fakeChatClient, fakeEmbeddingClient, TEST_USAGE } from '../helpers.js'

const CANONICAL_INDEX_URL = `https://api.example.com${CANONICAL_INDEX_PATH}`
const CHAT_REQUEST: ChatRequest = { model: 'model-a', text: 'hello' }

describe('createPublishGuard — the canonical-index GET', () => {
  it('answers with a synthetic 503 so the pipeline takes its cache-fallback path', async () => {
    const guard = createPublishGuard()
    const response = await guard.fetch(CANONICAL_INDEX_URL, { method: 'GET' })
    expect(response.status).toBe(503)
    expect(guard.calls).toEqual([{ method: 'GET', url: CANONICAL_INDEX_URL }])
    expect(guard.mutatingCalls).toBe(0)
    // A query string is the same route; the guard matches the path.
    await guard.fetch(`${CANONICAL_INDEX_URL}?v=42`, { method: 'GET' })
    expect(guard.calls).toHaveLength(2)
    expect(() => guard.assertClean()).not.toThrow()
  })

  it('treats an absent init as a GET', async () => {
    const guard = createPublishGuard()
    const response = await guard.fetch(CANONICAL_INDEX_URL)
    expect(response.status).toBe(503)
    expect(guard.calls[0]).toEqual({ method: 'GET', url: CANONICAL_INDEX_URL })
  })

  it('records only method and url — never headers, so a bearer secret cannot leak', async () => {
    const guard = createPublishGuard()
    await guard.fetch(CANONICAL_INDEX_URL, {
      method: 'GET',
      headers: { Authorization: 'Bearer super-secret' },
    })
    // Recorded calls go into run.json; the header must not be anywhere in it.
    expect(JSON.stringify(guard.calls)).not.toContain('super-secret')
    expect(JSON.stringify(guard.calls)).not.toContain('Authorization')
  })
})

describe('createPublishGuard — refusals', () => {
  it('refuses an ingest POST loudly and counts it as mutating', async () => {
    const guard = createPublishGuard()
    await expect(
      guard.fetch('https://api.example.com/api/internal/ingest/prices', {
        method: 'POST',
        body: '{}',
      })
    ).rejects.toThrow(LabIsolationError)
    expect(guard.mutatingCalls).toBe(1)
    expect(() => guard.assertClean()).toThrow(LabIsolationError)
    expect(() => guard.assertClean()).toThrow('refused publish call(s) reached the guard')
  })

  it('refuses a brochure/R2 PUT and the run-report POST', async () => {
    const guard = createPublishGuard()
    await expect(
      guard.fetch('https://api.example.com/api/internal/brochures/superindo/x.jpg', {
        method: 'PUT',
      })
    ).rejects.toThrow('refused PUT')
    await expect(
      guard.fetch('https://api.example.com/api/internal/ingest/runs', { method: 'POST' })
    ).rejects.toThrow('refused POST')
    expect(guard.mutatingCalls).toBe(2)
  })

  it('refuses even a GET to another route — a lab run contacts no ingest host', async () => {
    const guard = createPublishGuard()
    await expect(
      guard.fetch('https://api.example.com/api/internal/other', { method: 'GET' })
    ).rejects.toThrow('refused GET')
    // A read is not "mutating", but assertClean still refuses it.
    expect(guard.mutatingCalls).toBe(0)
    expect(() => guard.assertClean()).toThrow('refused publish call(s) reached the guard')
  })

  it('assertClean names every refused call', async () => {
    const guard = createPublishGuard()
    await guard.fetch(CANONICAL_INDEX_URL)
    await expect(guard.fetch('https://example.test/a', { method: 'PATCH' })).rejects.toThrow()
    expect(() => guard.assertClean()).toThrow('PATCH https://example.test/a')
  })
})

describe('CallBudget', () => {
  it('stops spending at the cap and records per-stage use', () => {
    const budget = new CallBudget(2)
    expect(budget.take('ocr')).toBe(true)
    expect(budget.take('decision')).toBe(true)
    expect(budget.take('embedding')).toBe(false)
    expect(budget.take('verifier')).toBe(false)
    expect(budget.used()).toBe(2)
    expect(budget.snapshot()).toEqual({
      maxCalls: 2,
      used: 2,
      byStage: { ocr: 1, decision: 1 },
    })
  })

  it('starts empty and refuses a nonsense cap', () => {
    expect(new CallBudget(500).snapshot()).toEqual({ maxCalls: 500, used: 0, byStage: {} })
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      expect(() => new CallBudget(bad)).toThrow('positive integer')
    }
  })

  it('names the flag the operator must raise', () => {
    const budget = new CallBudget(1)
    budget.take('ocr')
    expect(budget.deniedMessage('ocr')).toContain('1 of 1 call(s)')
    expect(budget.deniedMessage('ocr')).toContain('raise --max-calls')
  })
})

describe('client wrappers — typed refusal past the cap', () => {
  it('wrapChatClient passes requests through and fails non-retryably past the cap', async () => {
    const fake = fakeChatClient(() => '[]')
    const budget = new CallBudget(1)
    const wrapped = wrapChatClient(fake, budget, 'ocr')
    // One effect, run twice: the budget decision happens at RUN time, which is
    // what makes a retried ladder attempt count too.
    const effect = wrapped.chat(CHAT_REQUEST)

    await Effect.runPromise(effect)
    expect(fake.calls).toHaveLength(1)
    expect(fake.calls[0]).toMatchObject({ model: 'model-a', text: 'hello' })

    const error = await Effect.runPromise(Effect.flip(effect))
    expect(error).toBeInstanceOf(OpenRouterError)
    expect(error.retryable).toBe(false)
    expect(error.message).toContain('call budget exhausted')
    // The refused call never reached the client.
    expect(fake.calls).toHaveLength(1)
    expect(budget.snapshot()).toEqual({ maxCalls: 1, used: 1, byStage: { ocr: 1 } })
  })

  it('attributes chat calls to the verifier stage separately', async () => {
    const fake = fakeChatClient(() => 'YES')
    const budget = new CallBudget(5)
    await Effect.runPromise(wrapChatClient(fake, budget, 'ocr').chat(CHAT_REQUEST))
    await Effect.runPromise(wrapChatClient(fake, budget, 'verifier').chat(CHAT_REQUEST))
    expect(budget.snapshot().byStage).toEqual({ ocr: 1, verifier: 1 })
  })

  it('wrapEmbeddingClient shares the same counter', async () => {
    const fake = fakeEmbeddingClient((request) => request.input.map(() => [1, 0]))
    const budget = new CallBudget(1)
    const wrapped = wrapEmbeddingClient(fake, budget)
    await Effect.runPromise(wrapped.embed({ model: 'embed', input: ['a'] }))
    const error = await Effect.runPromise(
      Effect.flip(wrapped.embed({ model: 'embed', input: ['b'] }))
    )
    expect(error).toBeInstanceOf(OpenRouterError)
    expect(error.retryable).toBe(false)
    expect(fake.calls).toHaveLength(1)
    expect(budget.snapshot().byStage).toEqual({ embedding: 1 })
  })

  it('wrapDecisionClient fails with the decision client’s own typed error', async () => {
    const fake: DecisionClient = {
      classify: () => Effect.succeed({ choice: 'makanan', confidence: 0.9, usage: TEST_USAGE }),
    }
    const budget = new CallBudget(1)
    const wrapped = wrapDecisionClient(fake, budget)
    await expect(Effect.runPromise(wrapped.classify('Indomie Goreng'))).resolves.toMatchObject({
      choice: 'makanan',
    })
    const error = await Effect.runPromise(Effect.flip(wrapped.classify('Beras')))
    expect(error).toBeInstanceOf(DecisionError)
    expect(error.message).toContain('call budget exhausted')
    expect(budget.snapshot()).toEqual({ maxCalls: 1, used: 1, byStage: { decision: 1 } })
  })
})
