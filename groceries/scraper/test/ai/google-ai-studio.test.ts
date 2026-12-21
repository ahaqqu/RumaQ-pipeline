import type {
  Decisions,
  GoogleGenAIInteraction,
  GoogleGenAIRequestOptions,
  Interactions,
} from '@google/genai'
import { describe, expect, it } from 'vite-plus/test'

import {
  CANONICALIZATION_JSON_SCHEMA,
  CANONICALIZATION_PROMPT_VERSION,
} from '../../src/ai/canonicalization-schema.js'
import {
  SUPERINDO_EXTRACTION_JSON_SCHEMA,
  SUPERINDO_EXTRACTION_PROMPT_VERSION,
} from '../../src/ai/extraction-schema.js'
import {
  createGoogleCanonicalizationProvider,
  createGoogleDecisionProvider,
  createGoogleExtractionProvider,
  DEFAULT_CANONICALIZATION_MAX_RETRIES,
  DEFAULT_CANONICALIZATION_TIMEOUT_MS,
  DEFAULT_EXTRACTION_MAX_RETRIES,
  DEFAULT_EXTRACTION_TIMEOUT_MS,
  DEFAULT_FLEX_CANONICALIZATION_TIMEOUT_MS,
  DEFAULT_FLEX_EXTRACTION_TIMEOUT_MS,
  DEFAULT_FLEX_MAX_RETRIES,
  DEFAULT_FLEX_MAX_RETRY_BACKOFF_MS,
  DEFAULT_FLEX_RETRY_BACKOFF_MS,
  DEFAULT_GOOGLE_DECISION_MODEL,
  GoogleAiProviderError,
  MIN_EXTRACTION_TIMEOUT_FLOOR_MS,
  type GoogleDecisionSdkClient,
  type GoogleExtractionSdkClient,
} from '../../src/ai/google-ai-studio.js'
import { BudgetExceededError, createBudgetGuard } from '../../src/ai/ports.js'
import {
  CANONICALIZATION_MODEL_REGISTRY,
  createCanonicalizationProvider,
  createDecisionProvider,
  createExtractionProvider,
  DECISION_MODEL_REGISTRY,
  DEFAULT_CANONICALIZATION_MODEL,
  DEFAULT_DECISION_MODEL,
  DEFAULT_EXTRACTION_MODEL,
  EXTRACTION_MODEL_REGISTRY,
} from '../../src/ai/registry.js'
import { CRITERIA, kategoriQuestion } from '../../src/categorize/taxonomy.js'

const VALID_EXTRACTION_JSON = JSON.stringify({
  printedPageValidity: {
    rawText: '7 - 13 Des 2026',
    validFrom: '2026-12-07',
    validUntilInclusive: '2026-12-13',
  },
  pageType: 'product_grid',
  regions: {
    pricedTiles: [
      {
        name: 'Bango Kecap Manis Refill PCH 950gr',
        brand: 'Bango',
        size: { raw: '950gr', value: 950, unit: 'g' },
        pack: 'pch',
        form: 'refill',
        variant: null,
        priceRoles: [
          {
            basis: 'shelf',
            amountIdr: 24900,
            literalPriceText: 'Rp 24.900',
            perUnitBasis: null,
          },
        ],
        memberPrice: null,
        originalPrice: null,
        promoConditions: {
          promoLabels: ['Harga Spesial'],
          multiBuy: null,
          paymentOrChannelCondition: null,
          regionalNote: null,
        },
        quantityLimit: null,
        validDates: null,
        expectedDisposition: 'accepted',
        expectedReasonCode: null,
        notes: null,
      },
    ],
    noPriceRegions: [],
    deliberateOmissions: [],
  },
})

function makeFakeInteraction(
  overrides?: Partial<
    Pick<GoogleGenAIInteraction, 'id' | 'status' | 'output_text' | 'steps' | 'usage' | 'errors'>
  >
): Pick<GoogleGenAIInteraction, 'id' | 'status' | 'output_text' | 'steps' | 'usage' | 'errors'> {
  return {
    id: 'int-test-001',
    status: 'completed',
    output_text: VALID_EXTRACTION_JSON,
    steps: [],
    usage: {
      total_input_tokens: 10_000,
      total_output_tokens: 1_000,
      total_thought_tokens: 500,
      total_cached_tokens: 2_000,
      total_tokens: 11_500,
    },
    ...overrides,
  }
}

describe('Google AI Studio extraction provider (mocked @google/genai interactions.create)', () => {
  it('sends exact interactions.create shape and computes usage/cost', async () => {
    const captured: Array<{
      params: Interactions.InteractionCreateParams.CreateModelInteractionParamsNonStreaming
      options?: GoogleGenAIRequestOptions
    }> = []

    const fakeClient: GoogleExtractionSdkClient = {
      interactions: {
        async create(params, options) {
          captured.push({ params, options })
          return makeFakeInteraction()
        },
      },
    }

    const provider = createExtractionProvider({
      provider: 'google-ai-studio',
      model: 'gemini-helium',
      client: fakeClient,
    })

    const imageBytes = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0])
    const controller = new AbortController()
    const result = await provider.extractPage({
      imageBytes,
      mimeType: 'image/jpeg',
      prompt: 'Extract Superindo tiles',
      promptVersion: SUPERINDO_EXTRACTION_PROMPT_VERSION,
      thinkingLevel: 'high',
      signal: controller.signal,
    })

    expect(captured).toHaveLength(1)
    expect(captured[0]!.params).toEqual({
      model: 'gemini-helium',
      service_tier: 'flex',
      store: false,
      input: [
        {
          type: 'image',
          mime_type: 'image/jpeg',
          data: Buffer.from(imageBytes).toString('base64'),
        },
        {
          type: 'text',
          text: 'Extract Superindo tiles',
        },
      ],
      generation_config: {
        thinking_level: 'high',
        temperature: 0,
      },
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: SUPERINDO_EXTRACTION_JSON_SCHEMA,
      },
    })
    expect(captured[0]!.options?.signal).toBeInstanceOf(AbortSignal)
    expect(captured[0]!.options?.signal?.aborted).toBe(false)

    expect(result.provider).toBe('google-ai-studio')
    expect(result.model).toBe('gemini-helium')
    expect(result.thinkingLevel).toBe('high')
    expect(result.interactionId).toBe('int-test-001')
    expect(result.payload.regions.pricedTiles).toHaveLength(1)
    expect(result.usage.inputTokens).toBe(10_000)
    expect(result.usage.outputTokens).toBe(1_000)
    expect(result.usage.thinkingTokens).toBe(500)
    expect(result.usage.cachedInputTokens).toBe(2_000)
    expect(result.usage.totalTokens).toBe(11_500)
    // standard: 8000*1.5/1M + 2000*0.075/1M + 1500*7.5/1M = 0.0234; flex (default, 0.5x) = 0.0117
    expect(result.usage.estimatedCostUsd).toBeCloseTo(0.0117, 10)
  })

  it('forwards explicit serviceTier=standard with full 1.0x pricing and standard retry count', async () => {
    const captured: Array<{
      params: Interactions.InteractionCreateParams.CreateModelInteractionParamsNonStreaming
    }> = []
    const stdProvider = createExtractionProvider({
      provider: 'google-ai-studio',
      model: 'gemini-helium',
      serviceTier: 'standard',
      client: {
        interactions: {
          async create(params) {
            captured.push({ params })
            return makeFakeInteraction()
          },
        },
      },
    })
    const stdRes = await stdProvider.extractPage({
      imageBytes: Uint8Array.from([1, 2, 3]),
      mimeType: 'image/jpeg',
      prompt: 'Extract standard',
      promptVersion: SUPERINDO_EXTRACTION_PROMPT_VERSION,
    })
    expect(captured[0]!.params.service_tier).toBe('standard')
    expect(stdRes.usage.estimatedCostUsd).toBeCloseTo(0.0234, 10)

    let stdExhaustedCalls = 0
    const stdRetryProvider = createGoogleExtractionProvider({
      serviceTier: 'standard',
      retryBackoffMs: 10,
      sleep: async () => {},
      client: {
        interactions: {
          async create() {
            stdExhaustedCalls += 1
            throw Object.assign(new Error('gateway error'), { status: 502 })
          },
        },
      },
    })
    await expect(
      stdRetryProvider.extractPage({
        imageBytes: Uint8Array.from([1]),
        mimeType: 'image/jpeg',
        prompt: 'Extract',
        promptVersion: SUPERINDO_EXTRACTION_PROMPT_VERSION,
      })
    ).rejects.toMatchObject({ code: 'INTERACTION_FAILED', status: 502 })
    expect(stdExhaustedCalls).toBe(3) // 1 initial + 2 standard retries
  })

  it('falls back to model_output steps when output_text is omitted', async () => {
    const fakeClient: GoogleExtractionSdkClient = {
      interactions: {
        async create() {
          return makeFakeInteraction({
            output_text: undefined,
            steps: [
              {
                type: 'model_output',
                content: [{ type: 'text', text: VALID_EXTRACTION_JSON }],
              },
            ],
          })
        },
      },
    }

    const provider = createGoogleExtractionProvider({ client: fakeClient })
    const result = await provider.extractPage({
      imageBytes: Uint8Array.from([1, 2, 3]),
      mimeType: 'image/png',
      prompt: 'Extract',
      promptVersion: SUPERINDO_EXTRACTION_PROMPT_VERSION,
    })

    expect(result.payload.pageType).toBe('product_grid')
    expect(result.thinkingLevel).toBe('high')
  })

  it('fails closed on invalid JSON, schema mismatch, empty output, and failed interaction status while preserving rawText, interactionId, and usage without retrying', async () => {
    let invalidJsonCalls = 0
    const rawInvalidJson = '{not-valid-json'
    const invalidJsonProvider = createGoogleExtractionProvider({
      sleep: async () => {},
      client: {
        interactions: {
          async create() {
            invalidJsonCalls += 1
            return makeFakeInteraction({ id: 'int-bad-json', output_text: rawInvalidJson })
          },
        },
      },
    })

    let invalidJsonErr: unknown
    try {
      await invalidJsonProvider.extractPage({
        imageBytes: Uint8Array.from([1]),
        mimeType: 'image/jpeg',
        prompt: 'Extract',
        promptVersion: SUPERINDO_EXTRACTION_PROMPT_VERSION,
      })
    } catch (err) {
      invalidJsonErr = err
    }
    expect(invalidJsonCalls).toBe(1)
    expect(invalidJsonErr).toBeInstanceOf(GoogleAiProviderError)
    expect(invalidJsonErr).toMatchObject({
      name: 'GoogleAiProviderError',
      code: 'INVALID_JSON',
      rawText: rawInvalidJson,
      interactionId: 'int-bad-json',
    })
    expect((invalidJsonErr as GoogleAiProviderError).usage?.totalTokens).toBe(11_500)
    expect((invalidJsonErr as GoogleAiProviderError).usage?.estimatedCostUsd).toBeCloseTo(
      0.0117,
      10
    )

    let badSchemaCalls = 0
    const rawBadSchema = JSON.stringify({
      printedPageValidity: null,
      pageType: 'banner_only',
      regions: { pricedTiles: [], noPriceRegions: [], deliberateOmissions: [] },
    })
    const badSchemaProvider = createGoogleExtractionProvider({
      sleep: async () => {},
      client: {
        interactions: {
          async create() {
            badSchemaCalls += 1
            return makeFakeInteraction({
              id: 'int-bad-schema',
              output_text: rawBadSchema,
            })
          },
        },
      },
    })

    let badSchemaErr: unknown
    try {
      await badSchemaProvider.extractPage({
        imageBytes: Uint8Array.from([1]),
        mimeType: 'image/jpeg',
        prompt: 'Extract',
        promptVersion: SUPERINDO_EXTRACTION_PROMPT_VERSION,
      })
    } catch (err) {
      badSchemaErr = err
    }
    expect(badSchemaCalls).toBe(1)
    expect(badSchemaErr).toBeInstanceOf(GoogleAiProviderError)
    expect(badSchemaErr).toMatchObject({
      name: 'GoogleAiProviderError',
      code: 'SCHEMA_VALIDATION_FAILED',
      rawText: rawBadSchema,
      interactionId: 'int-bad-schema',
    })
    expect((badSchemaErr as GoogleAiProviderError).usage?.inputTokens).toBe(10_000)
    expect((badSchemaErr as GoogleAiProviderError).usage?.estimatedCostUsd).toBeCloseTo(0.0117, 10)

    const emptyOutputProvider = createGoogleExtractionProvider({
      client: {
        interactions: {
          async create() {
            return makeFakeInteraction({ output_text: '   ', steps: [] })
          },
        },
      },
    })

    await expect(
      emptyOutputProvider.extractPage({
        imageBytes: Uint8Array.from([1]),
        mimeType: 'image/jpeg',
        prompt: 'Extract',
        promptVersion: SUPERINDO_EXTRACTION_PROMPT_VERSION,
      })
    ).rejects.toMatchObject({
      name: 'GoogleAiProviderError',
      code: 'EMPTY_OUTPUT',
    })

    const failedStatusProvider = createGoogleExtractionProvider({
      client: {
        interactions: {
          async create() {
            return makeFakeInteraction({
              status: 'failed',
              errors: [{ message: 'internal model fault' }],
            })
          },
        },
      },
    })

    await expect(
      failedStatusProvider.extractPage({
        imageBytes: Uint8Array.from([1]),
        mimeType: 'image/jpeg',
        prompt: 'Extract',
        promptVersion: SUPERINDO_EXTRACTION_PROMPT_VERSION,
      })
    ).rejects.toMatchObject({
      name: 'GoogleAiProviderError',
      code: 'INTERACTION_FAILED',
    })
  })

  it('aborts via BudgetGuard before invoking the SDK client', async () => {
    let sdkCalls = 0
    const provider = createGoogleExtractionProvider({
      client: {
        interactions: {
          async create() {
            sdkCalls += 1
            return makeFakeInteraction()
          },
        },
      },
    })

    const guard = createBudgetGuard({ maxCalls: 1, maxSpendUsd: 0.05 })
    guard.assertCanSpend()
    const res1 = await provider.extractPage({
      imageBytes: Uint8Array.from([1]),
      mimeType: 'image/jpeg',
      prompt: 'Extract',
      promptVersion: SUPERINDO_EXTRACTION_PROMPT_VERSION,
    })
    guard.record(res1.usage)

    expect(() => guard.assertCanSpend()).toThrow(BudgetExceededError)
    expect(sdkCalls).toBe(1)
  })

  it('uses Flex timeout/retry defaults (600s/300s, maxRetries=4, 3s base capped at 30s) and retries 429/503/5xx errors', async () => {
    expect(DEFAULT_EXTRACTION_TIMEOUT_MS).toBe(240_000)
    expect(DEFAULT_FLEX_EXTRACTION_TIMEOUT_MS).toBe(600_000)
    expect(DEFAULT_FLEX_CANONICALIZATION_TIMEOUT_MS).toBe(300_000)
    expect(DEFAULT_EXTRACTION_TIMEOUT_MS).toBeGreaterThanOrEqual(MIN_EXTRACTION_TIMEOUT_FLOOR_MS)
    expect(DEFAULT_EXTRACTION_MAX_RETRIES).toBe(2)
    expect(DEFAULT_FLEX_MAX_RETRIES).toBe(4)
    expect(DEFAULT_FLEX_RETRY_BACKOFF_MS).toBe(3_000)
    expect(DEFAULT_FLEX_MAX_RETRY_BACKOFF_MS).toBe(30_000)

    const sleeps: number[] = []
    let calls429 = 0
    const retry429Provider = createGoogleExtractionProvider({
      sleep: async (ms) => {
        sleeps.push(ms)
      },
      client: {
        interactions: {
          async create() {
            calls429 += 1
            if (calls429 === 1) throw Object.assign(new Error('rate limited'), { status: 429 })
            if (calls429 === 2)
              throw Object.assign(new Error('backend unavailable'), { status: 503 })
            if (calls429 === 3) throw Object.assign(new Error('still overloaded'), { status: 503 })
            if (calls429 === 4)
              throw Object.assign(new Error('still rate limited'), { status: 429 })
            return makeFakeInteraction({ id: 'int-after-retries' })
          },
        },
      },
    })

    const res = await retry429Provider.extractPage({
      imageBytes: Uint8Array.from([1]),
      mimeType: 'image/jpeg',
      prompt: 'Extract',
      promptVersion: SUPERINDO_EXTRACTION_PROMPT_VERSION,
    })
    expect(calls429).toBe(5)
    expect(sleeps).toEqual([3_000, 6_000, 12_000, 24_000])
    expect(res.interactionId).toBe('int-after-retries')

    const cappedSleeps: number[] = []
    let exhaustedCalls = 0
    const exhaustedProvider = createGoogleExtractionProvider({
      retryBackoffMs: 10_000,
      sleep: async (ms) => {
        cappedSleeps.push(ms)
      },
      client: {
        interactions: {
          async create() {
            exhaustedCalls += 1
            throw Object.assign(new Error('gateway error'), { status: 502 })
          },
        },
      },
    })

    await expect(
      exhaustedProvider.extractPage({
        imageBytes: Uint8Array.from([1]),
        mimeType: 'image/jpeg',
        prompt: 'Extract',
        promptVersion: SUPERINDO_EXTRACTION_PROMPT_VERSION,
      })
    ).rejects.toMatchObject({
      name: 'GoogleAiProviderError',
      code: 'INTERACTION_FAILED',
      status: 502,
    })
    expect(exhaustedCalls).toBe(5)
    expect(cappedSleeps).toEqual([10_000, 20_000, 30_000, 30_000])
  })

  it('enforces per-call timeoutMs with bounded retry and never retries permanent 4xx or caller AbortSignal', async () => {
    let timeoutCalls = 0
    const timeoutProvider = createGoogleExtractionProvider({
      timeoutMs: 25,
      retryBackoffMs: 5,
      sleep: async () => {},
      client: {
        interactions: {
          create(_params, options) {
            timeoutCalls += 1
            return new Promise((_resolve, reject) => {
              options?.signal?.addEventListener(
                'abort',
                () => reject(options.signal?.reason ?? new Error('aborted')),
                { once: true }
              )
            })
          },
        },
      },
    })

    await expect(
      timeoutProvider.extractPage({
        imageBytes: Uint8Array.from([1]),
        mimeType: 'image/jpeg',
        prompt: 'Extract',
        promptVersion: SUPERINDO_EXTRACTION_PROMPT_VERSION,
      })
    ).rejects.toMatchObject({
      name: 'GoogleAiProviderError',
      code: 'TIMEOUT',
    })
    expect(timeoutCalls).toBe(5)

    let permanent400Calls = 0
    const permanent400Provider = createGoogleExtractionProvider({
      sleep: async () => {},
      client: {
        interactions: {
          async create() {
            permanent400Calls += 1
            throw Object.assign(new Error('invalid argument'), { status: 400 })
          },
        },
      },
    })

    await expect(
      permanent400Provider.extractPage({
        imageBytes: Uint8Array.from([1]),
        mimeType: 'image/jpeg',
        prompt: 'Extract',
        promptVersion: SUPERINDO_EXTRACTION_PROMPT_VERSION,
      })
    ).rejects.toMatchObject({
      name: 'GoogleAiProviderError',
      code: 'INTERACTION_FAILED',
      status: 400,
    })
    expect(permanent400Calls).toBe(1)

    let abortCalls = 0
    const callerController = new AbortController()
    const abortProvider = createGoogleExtractionProvider({
      retryBackoffMs: 5_000,
      client: {
        interactions: {
          async create() {
            abortCalls += 1
            callerController.abort(new DOMException('caller cancelled', 'AbortError'))
            throw Object.assign(new Error('transient 503'), { status: 503 })
          },
        },
      },
    })

    await expect(
      abortProvider.extractPage({
        imageBytes: Uint8Array.from([1]),
        mimeType: 'image/jpeg',
        prompt: 'Extract',
        promptVersion: SUPERINDO_EXTRACTION_PROMPT_VERSION,
        signal: callerController.signal,
      })
    ).rejects.toThrow(/caller cancelled|AbortError/)
    expect(abortCalls).toBe(1)
  })
})

describe('Google AI Studio decision provider (mocked @google/genai v1beta decisions.create)', () => {
  it('sends exact v1beta decisions.create shape using sealed taxonomy criteria and computes cost', async () => {
    const captured: Array<{
      params: Decisions.CreateDecisionRequest & { api_version?: string }
      options?: GoogleGenAIRequestOptions
    }> = []

    const fakeClient: GoogleDecisionSdkClient = {
      decisions: {
        async create(params, options) {
          captured.push({ params, options })
          return {
            answers: {
              kategori: {
                type: 'choice',
                choice: 'saus-kecap',
                confidence: 0.96,
                probabilities: { 'saus-kecap': 0.96, 'bumbu-bahan-masak': 0.04 },
              },
            },
            usage: {
              total_input_tokens: 2_000,
              total_output_tokens: 0,
              total_tokens: 2_000,
            },
          }
        },
      },
    }

    const provider = createDecisionProvider({
      provider: 'google-ai-studio',
      model: 'gemini-decision-1',
      client: fakeClient,
    })

    const { kategori } = kategoriQuestion()
    const result = await provider.decideChoice({
      input: 'Bango Kecap Manis Refill PCH 950gr',
      instructions: kategori.instructions,
      criteria: kategori.criteria,
    })

    expect(captured).toHaveLength(1)
    expect(captured[0]!.params).toEqual({
      model: 'gemini-decision-1',
      input: 'Bango Kecap Manis Refill PCH 950gr',
      questions: {
        kategori: {
          type: 'choice',
          instructions: kategori.instructions,
          criteria: CRITERIA,
        },
      },
    })

    expect(result).toEqual({
      provider: 'google-ai-studio',
      model: 'gemini-decision-1',
      questionId: 'kategori',
      choice: 'saus-kecap',
      confidence: 0.96,
      probabilities: { 'saus-kecap': 0.96, 'bumbu-bahan-masak': 0.04 },
      usage: {
        inputTokens: 2_000,
        outputTokens: 0,
        thinkingTokens: 0,
        cachedInputTokens: 0,
        totalTokens: 2_000,
        estimatedCostUsd: 0.0002,
      },
    })
  })

  it('fails closed on blocked decision or out-of-vocabulary choice', async () => {
    const blockedProvider = createGoogleDecisionProvider({
      client: {
        decisions: {
          async create() {
            return {
              prompt_feedback: { block_reason: 'SAFETY' },
            }
          },
        },
      },
    })

    await expect(
      blockedProvider.decideChoice({
        input: 'Test item',
        instructions: 'Classify',
        criteria: { snack: 'Snack', lainnya: 'Other' },
      })
    ).rejects.toMatchObject({
      name: 'GoogleAiProviderError',
      code: 'DECISION_BLOCKED',
    })

    const invalidChoiceProvider = createGoogleDecisionProvider({
      client: {
        decisions: {
          async create() {
            return {
              answers: {
                kategori: {
                  type: 'choice',
                  choice: 'invented-bucket',
                  confidence: 0.9,
                  probabilities: { 'invented-bucket': 0.9 },
                },
              },
            }
          },
        },
      },
    })

    await expect(
      invalidChoiceProvider.decideChoice({
        input: 'Test item',
        instructions: 'Classify',
        criteria: { snack: 'Snack', lainnya: 'Other' },
      })
    ).rejects.toMatchObject({
      name: 'GoogleAiProviderError',
      code: 'INVALID_DECISION_ANSWER',
    })
  })

  it('constructs GoogleGenAI with apiKey + v1beta cleanly without network calls and fails on missing key', () => {
    const provider = createGoogleDecisionProvider({ apiKey: 'non-empty-dummy-key' })
    expect(provider.provider).toBe('google-ai-studio')
    expect(provider.model).toBe('gemini-decision-2')

    expect(() => createGoogleExtractionProvider({ apiKey: '   ' })).toThrow(GoogleAiProviderError)
    expect(() => createGoogleDecisionProvider({})).toThrow(GoogleAiProviderError)
  })
})

describe('AI registry', () => {
  it('defaults extraction/canonicalization to gemini-helium and decision to gemini-decision-2 while keeping legacy models registered', () => {
    expect(DEFAULT_EXTRACTION_MODEL).toBe('gemini-helium')
    expect(DEFAULT_CANONICALIZATION_MODEL).toBe('gemini-helium')
    expect(DEFAULT_GOOGLE_DECISION_MODEL).toBe('gemini-decision-2')
    expect(DEFAULT_DECISION_MODEL).toBe('gemini-decision-2')
    expect(Object.keys(EXTRACTION_MODEL_REGISTRY).sort()).toEqual([
      'gemini-4-hydrogen',
      'gemini-helium',
    ])
    expect(Object.keys(CANONICALIZATION_MODEL_REGISTRY).sort()).toEqual([
      'gemini-4-hydrogen',
      'gemini-helium',
    ])
    expect(Object.keys(DECISION_MODEL_REGISTRY).sort()).toEqual([
      'gemini-decision-1',
      'gemini-decision-2',
    ])

    expect(createExtractionProvider({ apiKey: 'non-empty-dummy-key' }).model).toBe('gemini-helium')
    expect(createCanonicalizationProvider({ apiKey: 'non-empty-dummy-key' }).model).toBe(
      'gemini-helium'
    )
    expect(createDecisionProvider({ apiKey: 'non-empty-dummy-key' }).model).toBe(
      'gemini-decision-2'
    )
    expect(
      createDecisionProvider({ model: 'gemini-decision-1', apiKey: 'non-empty-dummy-key' }).model
    ).toBe('gemini-decision-1')
    expect(
      createExtractionProvider({ model: 'gemini-4-hydrogen', apiKey: 'non-empty-dummy-key' }).model
    ).toBe('gemini-4-hydrogen')
    expect(
      createCanonicalizationProvider({
        model: 'gemini-4-hydrogen',
        apiKey: 'non-empty-dummy-key',
      }).model
    ).toBe('gemini-4-hydrogen')
  })

  it('fails closed on unknown providers or models', () => {
    expect(() =>
      createExtractionProvider({
        provider: 'unknown-provider' as 'google-ai-studio',
      })
    ).toThrow(/Unsupported AI extraction provider/)

    expect(() =>
      createExtractionProvider({
        provider: 'google-ai-studio',
        model: 'gemini-2.5-flash',
      })
    ).toThrow(/Unsupported extraction model/)

    expect(() =>
      createDecisionProvider({
        provider: 'unknown-provider' as 'google-ai-studio',
      })
    ).toThrow(/Unsupported AI decision provider/)

    expect(() =>
      createDecisionProvider({
        provider: 'google-ai-studio',
        model: 'unknown-decider',
      })
    ).toThrow(/Unsupported decision model/)

    expect(() =>
      createCanonicalizationProvider({
        provider: 'unknown-provider' as 'google-ai-studio',
      })
    ).toThrow(/Unsupported AI canonicalization provider/)

    expect(() =>
      createCanonicalizationProvider({
        provider: 'google-ai-studio',
        model: 'gemini-2.5-flash',
      })
    ).toThrow(/Unsupported canonicalization model/)
  })
})

describe('Google AI Studio canonicalization provider and multimodal decision retry', () => {
  it('sends text-only gemini-helium low interaction and sanitizes/validates 1:1 batch output', async () => {
    expect(DEFAULT_CANONICALIZATION_TIMEOUT_MS).toBe(90_000)
    expect(DEFAULT_CANONICALIZATION_MAX_RETRIES).toBe(2)

    const captured: Array<{
      params: Interactions.InteractionCreateParams.CreateModelInteractionParamsNonStreaming
    }> = []
    const itemId = '01930000-0000-7000-8000-000000000701'

    const fakeClient: GoogleExtractionSdkClient = {
      interactions: {
        async create(params) {
          captured.push({ params })
          return makeFakeInteraction({
            id: 'int-canon-001',
            output_text: JSON.stringify({
              items: [
                {
                  extractionItemId: itemId,
                  brand: 'Bango',
                  name: 'Bango Kecap Manis',
                  variant: null,
                  sizeValue: 520,
                  sizeUnit: 'ml',
                  packCount: 1,
                  packLabel: 'Pouch',
                  form: null,
                  isMultiSizeBundle: false,
                  suggestedSplitSkus: [],
                  notes: null,
                },
              ],
            }),
          })
        },
      },
    }

    const provider = createCanonicalizationProvider({
      provider: 'google-ai-studio',
      model: 'gemini-helium',
      client: fakeClient,
    })

    const res = await provider.canonicalizeBatch({
      promptVersion: CANONICALIZATION_PROMPT_VERSION,
      items: [
        {
          extractionItemId: itemId,
          tileNo: 1,
          rawName: 'BANGO KECAP MANIS PCH 520ML',
          rawBrand: 'Bango',
          sizeRaw: '520ml',
          sizeValue: 520,
          sizeUnit: 'ml',
          pack: 'PCH',
          form: null,
          variant: null,
          shelfPriceIdr: 22900,
          memberPriceIdr: null,
          promoLabels: [],
          notes: null,
        },
      ],
    })

    expect(captured).toHaveLength(1)
    expect(captured[0]!.params.model).toBe('gemini-helium')
    expect(captured[0]!.params.service_tier).toBe('flex')
    expect(captured[0]!.params.store).toBe(false)
    expect(captured[0]!.params.generation_config).toEqual({
      thinking_level: 'low',
      temperature: 0,
    })
    expect(captured[0]!.params.response_format).toEqual({
      type: 'text',
      mime_type: 'application/json',
      schema: CANONICALIZATION_JSON_SCHEMA,
    })
    expect(Array.isArray(captured[0]!.params.input)).toBe(true)
    expect((captured[0]!.params.input as Array<{ type: string }>)[0]!.type).toBe('text')

    expect(res.thinkingLevel).toBe('low')
    expect(res.items).toHaveLength(1)
    expect(res.items[0]!.name).toBe('Kecap Manis')
    expect(res.items[0]!.sizeLabel).toBe('520 ml')
    expect(res.usage.estimatedCostUsd).toBeCloseTo(0.0117, 10)
  })

  it('throws SCHEMA_VALIDATION_FAILED with preserved usage/rawText on 1:1 coverage mismatch', async () => {
    const provider = createGoogleCanonicalizationProvider({
      client: {
        interactions: {
          async create() {
            return makeFakeInteraction({
              id: 'int-canon-missing',
              output_text: JSON.stringify({ items: [] }),
            })
          },
        },
      },
    })

    await expect(
      provider.canonicalizeBatch({
        promptVersion: CANONICALIZATION_PROMPT_VERSION,
        items: [
          {
            extractionItemId: '01930000-0000-7000-8000-000000000702',
            tileNo: 1,
            rawName: 'INDOMIE GORENG 85G',
            rawBrand: 'Indomie',
            sizeRaw: '85g',
            sizeValue: 85,
            sizeUnit: 'g',
            pack: null,
            form: null,
            variant: null,
            shelfPriceIdr: 3100,
            memberPriceIdr: null,
            promoLabels: [],
            notes: null,
          },
        ],
      })
    ).rejects.toMatchObject({
      name: 'GoogleAiProviderError',
      code: 'SCHEMA_VALIDATION_FAILED',
      interactionId: 'int-canon-missing',
      rawText: '{"items":[]}',
    })
  })

  it('sends [TextContent, ImageContent] array to decisions.create when image is provided', async () => {
    const captured: Array<Decisions.CreateDecisionRequest> = []
    const provider = createGoogleDecisionProvider({
      client: {
        decisions: {
          async create(params) {
            captured.push(params)
            return {
              answers: {
                kategori: {
                  type: 'choice',
                  choice: 'popok-perlengkapan-bayi',
                  confidence: 0.95,
                  probabilities: { 'popok-perlengkapan-bayi': 0.95, lainnya: 0.05 },
                },
              },
              usage: { total_input_tokens: 2800, total_output_tokens: 0, total_tokens: 2800 },
            }
          },
        },
      },
    })

    const cropBytes = Uint8Array.from([0xff, 0xd8, 0xff, 0xd9])
    const res = await provider.decideChoice({
      input: 'MamyPoko Pants Boy & Girl L 52 pcs Bag Celana',
      image: {
        bytes: cropBytes,
        mimeType: 'image/jpeg',
        resolution: 'medium',
      },
      instructions: 'Classify grocery item',
      criteria: CRITERIA,
    })

    expect(captured).toHaveLength(1)
    expect(captured[0]!.input).toEqual([
      {
        type: 'text',
        text: 'MamyPoko Pants Boy & Girl L 52 pcs Bag Celana',
      },
      {
        type: 'image',
        mime_type: 'image/jpeg',
        data: Buffer.from(cropBytes).toString('base64'),
        resolution: 'medium',
      },
    ])
    expect(res.choice).toBe('popok-perlengkapan-bayi')
    expect(res.confidence).toBe(0.95)
  })
})
