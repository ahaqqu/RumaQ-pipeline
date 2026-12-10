import type {
  Decisions,
  GoogleGenAIInteraction,
  GoogleGenAIRequestOptions,
  Interactions,
} from '@google/genai'
import { describe, expect, it } from 'vite-plus/test'

import {
  SUPERINDO_EXTRACTION_JSON_SCHEMA,
  SUPERINDO_EXTRACTION_PROMPT_VERSION,
} from '../../src/ai/extraction-schema.js'
import {
  createGoogleDecisionProvider,
  createGoogleExtractionProvider,
  GoogleAiProviderError,
  type GoogleDecisionSdkClient,
  type GoogleExtractionSdkClient,
} from '../../src/ai/google-ai-studio.js'
import { BudgetExceededError, createBudgetGuard } from '../../src/ai/ports.js'
import { createDecisionProvider, createExtractionProvider } from '../../src/ai/registry.js'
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
      model: 'gemini-4-hydrogen',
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
      model: 'gemini-4-hydrogen',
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
    expect(captured[0]!.options).toEqual({ signal: controller.signal })

    expect(result.provider).toBe('google-ai-studio')
    expect(result.model).toBe('gemini-4-hydrogen')
    expect(result.thinkingLevel).toBe('high')
    expect(result.payload.regions.pricedTiles).toHaveLength(1)
    expect(result.usage.inputTokens).toBe(10_000)
    expect(result.usage.outputTokens).toBe(1_000)
    expect(result.usage.thinkingTokens).toBe(500)
    expect(result.usage.cachedInputTokens).toBe(2_000)
    expect(result.usage.totalTokens).toBe(11_500)
    // uncached = 8000 * 1.5/1M = 0.012; cached = 2000 * 0.075/1M = 0.00015; out+think = 1500 * 7.5/1M = 0.01125
    expect(result.usage.estimatedCostUsd).toBeCloseTo(0.0234, 10)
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

  it('fails closed on invalid JSON, schema mismatch, empty output, and failed interaction status', async () => {
    const invalidJsonProvider = createGoogleExtractionProvider({
      client: {
        interactions: {
          async create() {
            return makeFakeInteraction({ output_text: '{not-valid-json' })
          },
        },
      },
    })

    await expect(
      invalidJsonProvider.extractPage({
        imageBytes: Uint8Array.from([1]),
        mimeType: 'image/jpeg',
        prompt: 'Extract',
        promptVersion: SUPERINDO_EXTRACTION_PROMPT_VERSION,
      })
    ).rejects.toMatchObject({
      name: 'GoogleAiProviderError',
      code: 'INVALID_JSON',
    })

    const badSchemaProvider = createGoogleExtractionProvider({
      client: {
        interactions: {
          async create() {
            return makeFakeInteraction({
              output_text: JSON.stringify({
                printedPageValidity: null,
                pageType: 'banner_only',
                regions: { pricedTiles: [], noPriceRegions: [], deliberateOmissions: [] },
              }),
            })
          },
        },
      },
    })

    await expect(
      badSchemaProvider.extractPage({
        imageBytes: Uint8Array.from([1]),
        mimeType: 'image/jpeg',
        prompt: 'Extract',
        promptVersion: SUPERINDO_EXTRACTION_PROMPT_VERSION,
      })
    ).rejects.toMatchObject({
      name: 'GoogleAiProviderError',
      code: 'SCHEMA_VALIDATION_FAILED',
    })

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
    expect(provider.model).toBe('gemini-decision-1')

    expect(() => createGoogleExtractionProvider({ apiKey: '   ' })).toThrow(GoogleAiProviderError)
    expect(() => createGoogleDecisionProvider({})).toThrow(GoogleAiProviderError)
  })
})

describe('AI registry', () => {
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
  })
})
