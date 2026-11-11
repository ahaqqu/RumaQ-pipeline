// The verifier-shadow arms: the production prompt built by the real builder and
// sent through the real OpenRouter client (fake fetch), and the decisions arm
// built from the verifier's rules (fake transport). The spend gate and the call
// cap are tested here too, since they decide whether a run ever starts.

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vite-plus/test'

import { deterministicConfig } from '../../src/ocr/generation.js'
import {
  AI_PROMPT_TEMPLATE,
  buildVerifyPrompt,
  parseVerifyAnswer,
  VERIFIER_PROMPT_ID,
  VERIFIER_PROMPT_VERSION,
} from '../../src/ocr/verify.js'
import { createOpenRouterClient } from '../../src/util/openrouter.js'
import { sha256 } from './store.js'
import {
  assertVerifierPromptHistory,
  callDecider,
  deciderState,
  parseVerifierDecisionBody,
  runVerifier,
  VERIFIER_DECIDER_PROMPT_VERSION,
  VERIFIER_PROMPT_HISTORY,
  verifierDecisionBody,
  verifierPairPrompt,
  verifierPromptIdentity,
  verifierPromptProblems,
  verifierPromptVersion,
  verifierQuestion,
  type VerifierPromptHistoryEntry,
  type VerifierRecord,
} from './verifier.js'
import type { FetchLike } from './decision.js'
import {
  makeVerifierRepo,
  verifierRunFixture,
  DEFAULT_VERIFIER_PAIRS,
  type VerifierRepoFixture,
} from './verifier-test-helpers.js'

const GEMINI = 'google/gemini-3.8-flash'
const DECIDER = 'perplexity/pplx-decider-v1.2'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function chatBody(content: string, cost: number | null = 0.000123): unknown {
  return {
    model: GEMINI,
    choices: [{ message: { content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 320, completion_tokens: 8, ...(cost === null ? {} : { cost }) },
  }
}

function captureChat(answer: (body: Record<string, unknown>) => Response): {
  fetch: FetchLike
  bodies: Array<Record<string, unknown>>
} {
  const bodies: Array<Record<string, unknown>> = []
  return {
    bodies,
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      bodies.push(body)
      return answer(body)
    },
  }
}

function fixedClock(): () => number {
  let now = 1_000
  return () => {
    now += 25
    return now
  }
}

function geminiClient(fetch: FetchLike) {
  return createOpenRouterClient({ apiKey: 'test-key', fetch, retries: 0 })
}

function withRepo(run: (repo: VerifierRepoFixture) => Promise<void> | void): Promise<void> {
  const repo = makeVerifierRepo()
  return Promise.resolve()
    .then(() => run(repo))
    .finally(() => repo.cleanup())
}

describe('the production arm uses the production path', () => {
  it('builds the prompt with buildVerifyPrompt, not a copy', () => {
    const pair = {
      itemStore: 'yogya',
      itemName: 'SEDAAP Kecap Manis Pouch 250g',
      itemUnit: '250g',
      itemPrice: 6700,
      entryStore: 'alfamart',
      entryName: 'Sedaap Kecap Manis Pouch 1 kg',
      entryUnit: null,
      entryPrice: 21900,
    }
    const expected = buildVerifyPrompt({
      storeA: pair.itemStore,
      nameA: pair.itemName,
      unitA: pair.itemUnit,
      priceA: pair.itemPrice,
      storeB: pair.entryStore,
      nameB: pair.entryName,
      unitB: pair.entryUnit,
      priceB: pair.entryPrice,
    })
    const pairData = {
      ...pair,
      itemProductKey: 'a',
      entryProductKey: 'b',
      itemBrand: null,
      entryBrand: null,
      itemEffectiveUnitPrice: pair.itemPrice,
      entryEffectiveUnitPrice: pair.entryPrice,
      itemBrochureUrl: null,
      itemSourceUrl: null,
      matchMethod: 'embedding',
      confidence: 0.9,
      reason: 'price_ratio',
    }
    expect(verifierPairPrompt(pairData)).toBe(expected)
    expect(expected).toContain(
      'Product A (yogya): "SEDAAP Kecap Manis Pouch 250g" — 250g — Rp 6,700'
    )
    expect(expected).toContain(
      'Product B (alfamart): "Sedaap Kecap Manis Pouch 1 kg" —  — Rp 21,900'
    )
    expect(expected).toContain('Reply with exactly one word: YES or NO')
  })

  it('records the prompt identity as the production template hash and version', () => {
    // Pipeline #83: the arm reads the production id/hash constants and only
    // re-adds the bench's store prefix, so the shadow and the run report name
    // the same prompt. The digest is taken from the text the arm SENDS (a
    // prompt edit must move the identity, and this makes the bench suite say
    // so too); the bare-hex == text equality the report needs is asserted once,
    // in src/ocr/verify.test.ts. Issue #93: the version rides with them into
    // the run header, so it must be the production constant, not a label the
    // store has to infer.
    expect(verifierPromptIdentity('production-gemini')).toEqual({
      id: VERIFIER_PROMPT_ID,
      hash: `sha256:${sha256(AI_PROMPT_TEMPLATE)}`,
      version: VERIFIER_PROMPT_VERSION,
    })
  })

  it('derives the verdict with the production parser', () => {
    expect(parseVerifyAnswer('YES')).toBe('YES')
    expect(parseVerifyAnswer(' no ')).toBe('NO')
    expect(parseVerifyAnswer('maybe')).toBeNull()
    expect(parseVerifyAnswer('')).toBeNull()
  })

  it('sends the production prompt with temperature 0, seed 42 and no reasoning field', async () => {
    await withRepo(async (repo) => {
      const capture = captureChat(() => jsonResponse(chatBody('YES')))
      const run = await runVerifier({
        arm: 'production-gemini',
        model: GEMINI,
        samples: repo.samples,
        client: geminiClient(capture.fetch),
        clock: fixedClock(),
        now: () => new Date('2026-01-01T02:00:00.000Z'),
      })
      expect(capture.bodies).toHaveLength(repo.samples.pairs.length)
      const first = capture.bodies[0]!
      expect(first.model).toBe(GEMINI)
      expect(first.temperature).toBe(0)
      expect(first.seed).toBe(42)
      expect('reasoning' in first).toBe(false)
      const content = (first.messages as Array<{ content: Array<{ text: string }> }>)[0]!
        .content[0]!.text
      expect(content).toBe(verifierPairPrompt(repo.samples.pairs[0]!.pair))
      expect(run.generation).toEqual(deterministicConfig())
      expect(run.transport).toBe('chat')
      expect(run.attemptsPerCall).toBe(1)
      expect(run.endpoint).toBe('https://openrouter.ai/api/v1/chat/completions')
      expect(run.timeoutMs).toBeNull()
      // Issue #93: the resolving version is written INTO the header, so the
      // artifact does not depend on re-resolving a hash later.
      expect(run.prompt).toEqual(verifierPromptIdentity('production-gemini'))
      expect(run.prompt.version).toBe(VERIFIER_PROMPT_VERSION)
      expect(run.totals.answered).toBe(repo.samples.pairs.length)
      expect(run.totals.verdicts).toEqual({ yes: 4, no: 0, unresolved: 0 })
      expect(run.totals.usage.cost).toBeCloseTo(0.000123 * 4, 10)
      expect(run.records[0]).toMatchObject({
        id: 'p001',
        ok: true,
        verdict: 'yes',
        rawResponse: 'YES',
        selfPair: false,
      })
      expect(run.records[2]).toMatchObject({ id: 'p003', selfPair: true })
      expect(run.pairs).toEqual({ total: 4, identity: 2, self: 2 })
      expect(run.budget).toMatchObject({
        plannedCalls: 4,
        cap: 4,
        calls: 4,
        probeCalls: 0,
        priorSpendUsd: 0,
        limitUsd: 0.6,
      })
    })
  })

  it('maps an unparseable reply to unresolved (a paid reply, not a failed call)', async () => {
    await withRepo(async (repo) => {
      const capture = captureChat(() => jsonResponse(chatBody('tidak yakin')))
      const run = await runVerifier({
        arm: 'production-gemini',
        model: GEMINI,
        samples: repo.samples,
        client: geminiClient(capture.fetch),
        clock: fixedClock(),
      })
      expect(run.totals.failed).toBe(0)
      expect(run.totals.verdicts).toEqual({ yes: 0, no: 0, unresolved: 4 })
      expect(run.records[0]!.rawResponse).toBe('tidak yakin')
    })
  })

  it('records a client failure as a failed row and keeps the run', async () => {
    await withRepo(async (repo) => {
      let calls = 0
      const flaky = createOpenRouterClient({
        apiKey: 'test-key',
        retries: 0,
        fetch: async () => {
          calls += 1
          if (calls === 1) throw new Error('connection reset')
          return jsonResponse(chatBody('YES'))
        },
      })
      const run = await runVerifier({
        arm: 'production-gemini',
        model: GEMINI,
        samples: repo.samples,
        client: flaky,
        clock: fixedClock(),
        concurrency: 1,
      })
      expect(run.totals.failed).toBe(1)
      expect(run.totals.answered).toBe(3)
      expect(run.totals.coverage).toBe(0.75)
      const failed = run.records[0]!
      expect(failed.ok).toBe(false)
      expect(failed.verdict).toBeNull()
      expect(failed.failure).toBe('fatal')
      expect(failed.error).toContain('connection reset')
      // One attempt, no retry: the failure did not become a second call.
      expect(calls).toBe(4)
    })
  })
})

describe('the decider arm', () => {
  it('asks one choice question with the verifier rules as criteria', () => {
    const question = verifierQuestion().verdict
    expect(question.type).toBe('choice')
    expect(Object.keys(question.criteria)).toEqual(['sama', 'beda'])
    expect(question.criteria.sama).toContain('Same brand, same variant')
    expect(question.criteria.sama).toContain('OCR spelling typos')
    expect(question.criteria.beda).toContain('Different pack sizes are different')
    expect(verifierPromptIdentity('decider')).toMatchObject({
      id: 'bench.verifier.sama_question',
      version: VERIFIER_DECIDER_PROMPT_VERSION,
    })
  })

  it('folds brand and unit into the state without duplicating them', () => {
    expect(deciderState('MAITOS Tortilla All Variant', 'MAITOS', '120g')).toBe(
      'MAITOS Tortilla All Variant (120g)'
    )
    expect(deciderState('Sedaap Kecap Manis Pouch 1 kg', 'Sedaap', '1kg')).toBe(
      'Sedaap Kecap Manis Pouch 1 kg'
    )
    expect(deciderState('Indomie Mi Instan', 'Indomie', null)).toBe('Indomie Mi Instan')
    expect(deciderState('Teh Botol', null, '350 ml')).toBe('Teh Botol (350 ml)')
    expect(deciderState('Barang Tanpa', null, null)).toBe('Barang Tanpa')
  })

  it('builds a two-state request with the frozen product names', () => {
    const pair = {
      itemProductKey: 'a',
      itemName: 'MAITOS Tortilla All Variant',
      itemBrand: 'MAITOS',
      itemUnit: '120g',
      itemPrice: 9950,
      itemEffectiveUnitPrice: 9950,
      itemStore: 'yogya',
      entryProductKey: 'b',
      entryName: 'Sedaap Kecap Manis Pouch 1 kg',
      entryBrand: 'Sedaap',
      entryUnit: '1kg',
      entryPrice: 21900,
      entryEffectiveUnitPrice: 21900,
      entryStore: 'alfamart',
      matchMethod: 'ai',
      confidence: 0.9,
      reason: 'taxonomy',
    }
    const body = JSON.parse(verifierDecisionBody(pair, DECIDER)) as {
      state: string[]
      model: string
      questions: Record<string, unknown>
    }
    expect(body.state).toEqual([
      'MAITOS Tortilla All Variant (120g)',
      'Sedaap Kecap Manis Pouch 1 kg',
    ])
    expect(body.model).toBe(DECIDER)
    expect(Object.keys(body.questions)).toEqual(['verdict'])
    expect(body).not.toHaveProperty('temperature')
    expect(body).not.toHaveProperty('seed')
  })

  it('parses choice/confidence/probabilities/usage and refuses an out-of-criteria choice', () => {
    const parsed = parseVerifierDecisionBody({
      model: 'perplexity/pplx-decider-v1.2-20261016',
      provider: 'Perplexity',
      answers: {
        verdict: {
          type: 'choice',
          choice: 'beda',
          confidence: 0.99,
          probabilities: { sama: 0.01, beda: 0.99 },
        },
      },
      usage: { input_tokens: 131, output_tokens: 1, cost: 0.0000026 },
    })
    expect(parsed).toEqual({
      choice: 'beda',
      confidence: 0.99,
      probabilities: { sama: 0.01, beda: 0.99 },
      resolvedModel: 'perplexity/pplx-decider-v1.2-20261016',
      provider: 'Perplexity',
      cost: 0.0000026,
      promptTokens: 131,
      completionTokens: 1,
    })
    expect(() => parseVerifierDecisionBody({ answers: {} })).toThrow(/no verdict choice/)
    expect(() =>
      parseVerifierDecisionBody({
        answers: { verdict: { choice: 'mungkin', confidence: 0.5 } },
      })
    ).toThrow(/outside the question's criteria/)
  })

  it('records sama as yes and beda as no, with the probability map', async () => {
    await withRepo(async (repo) => {
      const bodies: unknown[] = []
      const fetch: FetchLike = async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as { state: string[] }
        bodies.push(body)
        const same = body.state[0] === body.state[1]
        return jsonResponse({
          model: 'perplexity/pplx-decider-v1.2-20261016',
          provider: 'Perplexity',
          answers: {
            verdict: {
              type: 'choice',
              choice: same ? 'sama' : 'beda',
              confidence: 0.99,
              probabilities: same ? { sama: 0.99, beda: 0.01 } : { sama: 0.01, beda: 0.99 },
            },
          },
          usage: { input_tokens: 131, output_tokens: 1, cost: 0.0000026 },
        })
      }
      const run = await runVerifier({
        arm: 'decider',
        model: DECIDER,
        samples: repo.samples,
        apiKey: 'test-key',
        fetch,
        clock: fixedClock(),
        now: () => new Date('2026-01-01T02:00:00.000Z'),
      })
      expect(bodies).toHaveLength(4)
      expect(run.generation).toBeNull()
      expect(run.transport).toBe('decisions')
      expect(run.prompt).toEqual(verifierPromptIdentity('decider'))
      expect(run.prompt.version).toBe(VERIFIER_DECIDER_PROMPT_VERSION)
      expect(run.timeoutMs).toBe(30_000)
      expect(run.records[0]).toMatchObject({
        id: 'p001',
        verdict: 'no',
        confidence: 0.99,
        probabilities: { sama: 0.01, beda: 0.99 },
      })
      // The two self-pair controls fold to identical state strings → sama.
      expect(run.records[2]).toMatchObject({ id: 'p003', verdict: 'yes', selfPair: true })
      expect(run.totals.verdicts).toEqual({ yes: 2, no: 2, unresolved: 0 })
      expect(run.resolvedModel).toBe('perplexity/pplx-decider-v1.2-20261016')
      expect(run.provider).toBe('Perplexity')
      expect(run.totals.usage.cost).toBeCloseTo(0.0000026 * 4, 12)
    })
  })

  it('records an HTTP failure and a malformed body as failed rows', async () => {
    const repo = makeVerifierRepo()
    try {
      const row = repo.samples.pairs[0]!
      const options = {
        row,
        model: DECIDER,
        apiKey: 'test-key',
        clock: fixedClock(),
        timeoutMs: 30_000,
        url: 'https://openrouter.ai/api/alpha/decisions',
      }
      const limited = await callDecider({
        ...options,
        fetch: async () => jsonResponse({ error: 'slow down' }, 429),
      })
      expect(limited).toMatchObject({
        id: 'p001',
        ok: false,
        verdict: null,
        failure: 'rate_limited',
        httpStatus: 429,
      })
      const garbage = await callDecider({
        ...options,
        fetch: async () => jsonResponse({ answers: {} }),
      })
      expect(garbage).toMatchObject({ ok: false, failure: 'bad_response' })
      expect(garbage.error).toContain('no verdict choice')
      const network = await callDecider({
        ...options,
        fetch: async () => {
          throw new Error('socket closed')
        },
      })
      expect(network).toMatchObject({ ok: false, failure: 'network' })
      expect(network.error).toContain('socket closed')
    } finally {
      repo.cleanup()
    }
  })
})

describe('spend gate and call cap', () => {
  function manyPairs(count: number): typeof DEFAULT_VERIFIER_PAIRS {
    return Array.from({ length: count }, (_, index) => ({
      itemName: `Produk A ${index}`,
      entryName: `Produk B ${index}`,
      itemStore: 'yogya',
      entryStore: 'alfamart',
      reason: 'price_ratio',
      matchMethod: 'embedding',
      confidence: 0.9,
    }))
  }

  it('trips the gate before spending the whole arm when the projection is over budget', async () => {
    const repo = makeVerifierRepo({ pairs: manyPairs(12) })
    try {
      let calls = 0
      const capture = captureChat(() => {
        calls += 1
        return jsonResponse(chatBody('YES', 0.07))
      })
      await expect(
        runVerifier({
          arm: 'production-gemini',
          model: GEMINI,
          samples: repo.samples,
          client: geminiClient(capture.fetch),
          clock: fixedClock(),
          concurrency: 1,
          costLimitUsd: 0.6,
        })
      ).rejects.toThrow(/spend gate tripped.*projecting \$0\.8400/)
      expect(calls).toBe(10)
    } finally {
      repo.cleanup()
    }
  })

  it('includes the spend already committed by the other arm', async () => {
    const repo = makeVerifierRepo({ pairs: manyPairs(12) })
    try {
      let calls = 0
      const fetch: FetchLike = async () => {
        calls += 1
        return jsonResponse({
          model: 'perplexity/pplx-decider-v1.2-20261016',
          answers: { verdict: { choice: 'sama', confidence: 0.9 } },
          usage: { input_tokens: 100, output_tokens: 1, cost: 0.03 },
        })
      }
      await expect(
        runVerifier({
          arm: 'decider',
          model: DECIDER,
          samples: repo.samples,
          apiKey: 'test-key',
          fetch,
          clock: fixedClock(),
          concurrency: 1,
          costLimitUsd: 0.6,
          priorSpendUsd: 0.3,
        })
      ).rejects.toThrow(/with \$0\.3000 already committed/)
      expect(calls).toBe(10)
    } finally {
      repo.cleanup()
    }
  })

  it('does not trip when the projection stays under budget', async () => {
    const repo = makeVerifierRepo({ pairs: manyPairs(12) })
    try {
      const capture = captureChat(() => jsonResponse(chatBody('YES', 0.0001)))
      const run = await runVerifier({
        arm: 'production-gemini',
        model: GEMINI,
        samples: repo.samples,
        client: geminiClient(capture.fetch),
        clock: fixedClock(),
        concurrency: 1,
        costLimitUsd: 0.6,
      })
      expect(capture.bodies).toHaveLength(12)
      expect(run.budget.probeCalls).toBe(10)
      expect(run.budget.projectedCostUsd).toBeCloseTo(0.0012, 10)
      expect(run.totals.calls).toBe(12)
    } finally {
      repo.cleanup()
    }
  })

  it('refuses a cap below the frozen plan before making any call', async () => {
    const repo = makeVerifierRepo()
    try {
      let calls = 0
      const capture = captureChat(() => {
        calls += 1
        return jsonResponse(chatBody('YES'))
      })
      await expect(
        runVerifier({
          arm: 'production-gemini',
          model: GEMINI,
          samples: repo.samples,
          client: geminiClient(capture.fetch),
          clock: fixedClock(),
          maxCalls: 2,
        })
      ).rejects.toThrow(/plans 4 calls but --max-calls is 2/)
      expect(calls).toBe(0)
    } finally {
      repo.cleanup()
    }
  })

  it('writes nothing when every call fails', async () => {
    const repo = makeVerifierRepo()
    try {
      const failing = createOpenRouterClient({
        apiKey: 'test-key',
        retries: 0,
        fetch: async () => {
          throw new Error('dead')
        },
      })
      await expect(
        runVerifier({
          arm: 'production-gemini',
          model: GEMINI,
          samples: repo.samples,
          client: failing,
          clock: fixedClock(),
        })
      ).rejects.toThrow(/every call failed/)
    } finally {
      repo.cleanup()
    }
  })

  it('requires the arm transport it was configured with', async () => {
    const repo = makeVerifierRepo()
    try {
      await expect(
        runVerifier({ arm: 'production-gemini', model: GEMINI, samples: repo.samples })
      ).rejects.toThrow(/chat arm needs a client/)
      await expect(
        runVerifier({ arm: 'decider', model: DECIDER, samples: repo.samples })
      ).rejects.toThrow(/decider arm needs OPEN_ROUTER_KEY/)
    } finally {
      repo.cleanup()
    }
  })
})

describe('one attempt per pair', () => {
  it('calls each frozen pair exactly once, in sample order', async () => {
    await withRepo(async (repo) => {
      const capture = captureChat(() => jsonResponse(chatBody('YES')))
      const run = await runVerifier({
        arm: 'production-gemini',
        model: GEMINI,
        samples: repo.samples,
        client: geminiClient(capture.fetch),
        clock: fixedClock(),
        concurrency: 4,
      })
      expect(run.records.map((record) => record.id)).toEqual(
        repo.samples.pairs.map((pair) => pair.id)
      )
      expect(capture.bodies).toHaveLength(4)
      expect(new Set(run.records.map((record: VerifierRecord) => record.id)).size).toBe(4)
      expect(run.totals.calls).toBe(4)
      expect(run.budget.calls).toBe(4)
    })
  })

  it('keeps a fixture run consistent with the real totals aggregator', () => {
    const repo = makeVerifierRepo()
    try {
      const run = verifierRunFixture({ samples: repo.samples })
      expect(run.totals.calls).toBe(4)
      expect(run.totals.verdicts).toEqual({ yes: 4, no: 0, unresolved: 0 })
    } finally {
      repo.cleanup()
    }
  })
})

describe('prompt identity registry', () => {
  it('pins every historical identity as a literal and registers the current prompts', () => {
    // The guard runs at module load; this asserts it passes today, i.e. the
    // template this code sends has an entry that will still be readable after
    // the next prompt change.
    expect(() => assertVerifierPromptHistory()).not.toThrow()
    const v1 = {
      id: 'ocr.verifier.ai_prompt_template',
      hash: 'sha256:9ce5ddc4242fc941185c2e4dbe262d5d0ee69d7b5e94f19bd52b7f711b17f235',
    }
    // v1 is still recognised (the committed shadow run's evidence) while the
    // current template records v2.
    expect(verifierPromptVersion('production-gemini', v1)).toBe(1)
    expect(
      verifierPromptVersion('production-gemini', verifierPromptIdentity('production-gemini'))
    ).toBe(2)
    // An unknown hash for a known id is still refused.
    expect(
      verifierPromptVersion('production-gemini', { ...v1, hash: 'sha256:deadbeef' })
    ).toBeNull()
    // Append-only: every hash is a literal pinned at the version that measured it.
    for (const entry of VERIFIER_PROMPT_HISTORY) {
      expect(entry.hash).toMatch(/^sha256:[0-9a-f]{64}$/u)
    }
  })

  it('freezes the registry so append-only is true at runtime (issue #93)', () => {
    // Append-only was convention + review: nothing stopped a module (or a test)
    // from rewriting the entry a committed run resolves through. The registry
    // and every entry are frozen now, so the rule holds at runtime too.
    expect(Object.isFrozen(VERIFIER_PROMPT_HISTORY)).toBe(true)
    for (const entry of VERIFIER_PROMPT_HISTORY) expect(Object.isFrozen(entry)).toBe(true)
    const first = VERIFIER_PROMPT_HISTORY[0]!
    expect(Reflect.set(first, 'version', 99)).toBe(false)
    expect(first.version).toBe(1)
    expect(() =>
      (VERIFIER_PROMPT_HISTORY as VerifierPromptHistoryEntry[]).push({
        ...first,
        version: 99,
        hash: `sha256:${'0'.repeat(64)}`,
      })
    ).toThrow(TypeError)
    expect(VERIFIER_PROMPT_HISTORY).toHaveLength(3)
  })

  // Pipeline #83's pair guard, exercised instead of only observed passing: the
  // module-load call above can never show a failure, so without these a refactor
  // could drop a rule with the whole suite green.
  it('refuses a version bumped without a new prompt', () => {
    const problems = verifierPromptProblems(VERIFIER_PROMPT_HISTORY, [
      {
        arm: 'production-gemini',
        ...verifierPromptIdentity('production-gemini'),
        // After the spread: the identity now carries the version too (#93), so
        // a bumped version must be the LAST word or the case would not test.
        version: VERIFIER_PROMPT_VERSION + 1,
      },
    ])
    // The old hole: the hash was registered, so only the version was wrong and
    // every run report would name a version nothing was measured at.
    expect(problems.join('\n')).toMatch(/records that hash as v2/)
  })

  it('refuses a stale pair: a historical hash under the current version', () => {
    // A pair this bench never measured cannot satisfy the guard just because
    // both of its halves are known separately.
    const problems = verifierPromptProblems(VERIFIER_PROMPT_HISTORY, [
      {
        arm: 'production-gemini',
        version: VERIFIER_PROMPT_VERSION,
        id: 'ocr.verifier.ai_prompt_template',
        hash: 'sha256:9ce5ddc4242fc941185c2e4dbe262d5d0ee69d7b5e94f19bd52b7f711b17f235',
      },
    ])
    expect(problems.join('\n')).toMatch(/records that hash as v1/)
  })

  it('refuses two prompt texts under one version — the hash-only bump', () => {
    // The mirror hole: changing the text and its hash but appending the entry
    // under the SAME version passes every other rule, and two different prompts
    // would then report as v2. An empty `current` isolates the registry rules.
    const problems = verifierPromptProblems(
      [
        ...VERIFIER_PROMPT_HISTORY,
        {
          version: VERIFIER_PROMPT_VERSION,
          arm: 'production-gemini',
          id: 'ocr.verifier.ai_prompt_template',
          hash: `sha256:${'a'.repeat(64)}`,
          note: 'a second prompt text under the same version',
        },
      ],
      []
    )
    expect(problems.join('\n')).toMatch(/registers production-gemini v2 with two prompts/)
  })

  it('refuses one prompt text under two versions', () => {
    const v2 = VERIFIER_PROMPT_HISTORY[VERIFIER_PROMPT_HISTORY.length - 1]!
    const problems = verifierPromptProblems([...VERIFIER_PROMPT_HISTORY, { ...v2, version: 3 }], [])
    expect(problems.join('\n')).toMatch(/as v2 and v3.*reads two ways/s)
  })
})

describe('production prompt import guard', () => {
  it('never retypes the verifier prompt text', () => {
    // The template lives in src/ocr/verify.ts. This module imports it; a copy
    // would let a production prompt change silently diverge from the shadow.
    expect(AI_PROMPT_TEMPLATE).toContain('Decide if these two listings refer to the SAME')
  })

  it('carries no copy of the prompt body in the bench module', () => {
    // The identity hash above would still be the production template's even if
    // `verifierPairPrompt` sent a RETYPED copy (the wire and the header would
    // disagree). A source read is the only check that sees a verbatim copy: a
    // drifted copy is caught by the builder-equality test, but a faithful one
    // changes nothing until it drifts later. The text must live in exactly one
    // place, so a production prompt edit moves this arm with it.
    const source = readFileSync(fileURLToPath(new URL('./verifier.ts', import.meta.url)), 'utf8')
    expect(source).not.toContain('You are comparing grocery products')
    expect(source).not.toContain('Reply with exactly one word: YES or NO')
    expect(source).not.toContain('OCR spelling typos do NOT make products different')
    expect(source).toContain("from '../../src/ocr/verify.js'")
  })
})
