// The decision task itself: the request is byte-identical to production, the
// response parser keeps what the report needs, failures are typed (never
// thrown), and a run stores one record per planned call in task order. All
// transport is a fake `fetch`; the production client is driven with the same
// fake to prove the payload equality.

import { describe, expect, it } from 'vite-plus/test'
import { Effect } from 'effect'

import { createDecisionClient } from '../../src/categorize/decision.js'
import { BUCKETS, kategoriQuestion } from '../../src/categorize/taxonomy.js'
import {
  callDecision,
  decisionBody,
  decisionPayload,
  decisionTotals,
  parseDecisionBody,
  planDecisionTasks,
  runDecision,
  sanitizeError,
  type DecisionRecord,
} from './decision.js'
import { makeDecisionRepo } from './decision-test-helpers.js'

const MODEL = 'perplexity/pplx-decider-v1.2'

function answerBody(choice: string, confidence: number, cost: number | null = 0.00000348): string {
  return JSON.stringify({
    model: 'perplexity/pplx-decider-v1.2-20261016',
    provider: 'Perplexity',
    answers: {
      kategori: {
        type: 'choice',
        choice,
        confidence,
        probabilities: { [choice]: confidence, lainnya: 1 - confidence },
      },
    },
    usage: { input_tokens: 1874, output_tokens: 1, cost },
    id: 'gen-dec-fixture',
  })
}

describe('payload is the production request', () => {
  it('matches the production client byte for byte', async () => {
    const name = 'INDOMIE Mi Goreng'
    let captured = ''
    const client = createDecisionClient({
      apiKey: 'fixture-key',
      model: MODEL,
      retries: 0,
      fetch: async (_url, init) => {
        captured = String(init?.body ?? '')
        return new Response(answerBody('mi-instan-pasta', 0.98), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      },
    })
    await Effect.runPromise(client.classify(name))
    expect(captured).toBe(decisionBody(name, MODEL))
  })

  it('carries the sealed question: one choice, 49 criteria keys, record shape', () => {
    const payload = decisionPayload('X', MODEL) as {
      state: string[]
      model: string
      questions: {
        kategori: { type: string; instructions: string; criteria: Record<string, string> }
      }
    }
    expect(payload.state).toEqual(['X'])
    expect(payload.model).toBe(MODEL)
    expect(payload.questions.kategori.type).toBe('choice')
    expect(payload.questions.kategori.instructions).toBe(kategoriQuestion().kategori.instructions)
    expect(Object.keys(payload.questions.kategori.criteria)).toEqual([...BUCKETS])
    expect(BUCKETS).toHaveLength(49)
  })
})

describe('response parsing', () => {
  it('keeps choice, confidence, probabilities, usage and the resolved id', () => {
    const parsed = parseDecisionBody(JSON.parse(answerBody('snack', 0.75, 0.000002)))
    expect(parsed.choice).toBe('snack')
    expect(parsed.confidence).toBe(0.75)
    expect(parsed.probabilities).toEqual({ snack: 0.75, lainnya: 0.25 })
    expect(parsed.resolvedModel).toBe('perplexity/pplx-decider-v1.2-20261016')
    expect(parsed.provider).toBe('Perplexity')
    expect(parsed.cost).toBe(0.000002)
    expect(parsed.promptTokens).toBe(1874)
    expect(parsed.completionTokens).toBe(1)
  })

  it('tolerates a missing usage block instead of estimating it', () => {
    const body = JSON.parse(answerBody('snack', 0.5)) as Record<string, unknown>
    delete body.usage
    const parsed = parseDecisionBody(body)
    expect(parsed.cost).toBeNull()
    expect(parsed.promptTokens).toBeNull()
    expect(parsed.completionTokens).toBeNull()
  })

  it('rejects a 200 body without an answer', () => {
    expect(() => parseDecisionBody({ answers: { kategori: { choice: '' } } })).toThrow(
      /no kategori choice\/confidence/
    )
  })
})

describe('one call, typed failures', () => {
  const task = {
    id: 'n001',
    goldId: null,
    name: 'Beras',
    sourceEntryId: 'e1',
    sets: ['sample' as const],
  }

  it('records a paid answer with its raw body and measured usage', async () => {
    const raw = answerBody('beras', 0.91)
    const record = await callDecision({
      task,
      model: MODEL,
      apiKey: 'k',
      fetch: async () => new Response(raw, { status: 200 }),
      clock: (() => {
        let now = 1_000
        return () => (now += 12)
      })(),
    })
    expect(record.ok).toBe(true)
    expect(record.choice).toBe('beras')
    expect(record.confidence).toBe(0.91)
    expect(record.rawResponse).toBe(raw)
    expect(record.usage).toEqual({ promptTokens: 1874, completionTokens: 1, cost: 0.00000348 })
    expect(record.latencyMs).toBe(12)
    expect(record.httpStatus).toBe(200)
    expect(record.failure).toBeNull()
  })

  it('keeps a 400 as a typed failure with the provider message', async () => {
    const record = await callDecision({
      task,
      model: MODEL,
      apiKey: 'k',
      fetch: async () =>
        new Response('{"error":{"message":"Model x does not exist"}}', { status: 400 }),
    })
    expect(record.ok).toBe(false)
    expect(record.failure).toBe('bad_request')
    expect(record.httpStatus).toBe(400)
    expect(record.error).toContain('does not exist')
    expect(record.rawResponse).toContain('does not exist')
  })

  it('classifies 401, 429 and 500 and never throws', async () => {
    for (const [status, failure] of [
      [401, 'auth'],
      [429, 'rate_limited'],
      [500, 'unavailable'],
    ] as const) {
      const record = await callDecision({
        task,
        model: MODEL,
        apiKey: 'k',
        fetch: async () => new Response('boom', { status }),
      })
      expect(record.ok).toBe(false)
      expect(record.failure).toBe(failure)
    }
  })

  it('classifies a transport throw and a timeout', async () => {
    const network = await callDecision({
      task,
      model: MODEL,
      apiKey: 'k',
      fetch: async () => {
        throw new Error('socket closed')
      },
    })
    expect(network.failure).toBe('network')
    const timeout = await callDecision({
      task,
      model: MODEL,
      apiKey: 'k',
      fetch: async () => {
        const error = new Error('timed out')
        error.name = 'TimeoutError'
        throw error
      },
    })
    expect(timeout.failure).toBe('timeout')
  })

  it('rejects a 200 that is not a decisions answer', async () => {
    const record = await callDecision({
      task,
      model: MODEL,
      apiKey: 'k',
      fetch: async () => new Response('not json', { status: 200 }),
    })
    expect(record.ok).toBe(false)
    expect(record.failure).toBe('bad_response')
    expect(record.rawResponse).toBe('not json')
  })

  it('redacts credential-shaped text in an error', () => {
    expect(sanitizeError('Bearer sk-or-v1-abcdefghijklmnopqrstuvwxyz0123456789')).toBe(
      'Bearer [redacted]'
    )
  })
})

describe('run planning and execution', () => {
  it('deduplicates a gold item that is also in the 500-name draw', () => {
    const repo = makeDecisionRepo()
    try {
      const names = repo.decision.names
      const gold = repo.decision.gold.items
      const tasks = planDecisionTasks(names, gold)
      expect(tasks).toHaveLength(names.length)
      const goldTask = tasks.find((task) => task.sourceEntryId === gold[0]!.sourceEntryId)!
      expect(goldTask.sets).toEqual(['gold', 'sample'])
      expect(goldTask.goldId).toBe(gold[0]!.id)
    } finally {
      repo.cleanup()
    }
  })

  it('stores one record per planned call, in task order, with totals from the records', async () => {
    const repo = makeDecisionRepo()
    try {
      const samples = repo.decision
      const requested: string[] = []
      const run = await runDecision({
        samples,
        model: MODEL,
        apiKey: 'k',
        concurrency: 3,
        now: () => new Date('2026-01-01T00:00:00.000Z'),
        fetch: async (_url, init) => {
          const body = JSON.parse(String(init?.body)) as { state: string[] }
          requested.push(body.state[0]!)
          return new Response(answerBody('lainnya', 0.4), { status: 200 })
        },
      })
      const tasks = planDecisionTasks(samples.names, samples.gold.items)
      expect(run.records.map((record) => record.name)).toEqual(tasks.map((task) => task.name))
      expect(new Set(requested)).toEqual(new Set(tasks.map((task) => task.name)))
      expect(run.totals.calls).toBe(tasks.length)
      expect(run.totals.answered).toBe(tasks.length)
      expect(run.totals.goldItems).toBe(2)
      expect(run.totals.goldAnswered).toBe(2)
      expect(run.resolvedModel).toBe('perplexity/pplx-decider-v1.2-20261016')
      expect(run.budget).toEqual({
        plannedCalls: tasks.length,
        cap: tasks.length,
        calls: tasks.length,
      })
    } finally {
      repo.cleanup()
    }
  })

  it('counts failed calls in coverage but not in gold answers', async () => {
    const repo = makeDecisionRepo()
    try {
      const samples = repo.decision
      let call = 0
      const run = await runDecision({
        samples,
        model: MODEL,
        apiKey: 'k',
        concurrency: 1,
        fetch: async () => {
          call += 1
          return call === 1
            ? new Response('{"error":"nope"}', { status: 500 })
            : new Response(answerBody('beras', 0.9), { status: 200 })
        },
      })
      expect(run.totals.calls).toBe(3)
      expect(run.totals.answered).toBe(2)
      expect(run.totals.coverage).toBeCloseTo(2 / 3, 6)
      expect(run.totals.goldAnswered).toBeLessThanOrEqual(2)
      const failed: DecisionRecord = run.records[0]!
      expect(failed.ok).toBe(false)
      expect(failed.failure).toBe('unavailable')
    } finally {
      repo.cleanup()
    }
  })

  it('computes totals deterministically from records', () => {
    const totals = decisionTotals([], { sampleNames: 0, goldItems: 0 })
    expect(totals.calls).toBe(0)
    expect(totals.answered).toBe(0)
    expect(totals.usage.cost).toBe(0)
    expect(totals.latencyMs.p50).toBeNull()
  })
})
