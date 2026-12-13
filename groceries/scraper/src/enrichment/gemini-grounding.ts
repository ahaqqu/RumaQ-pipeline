import {
  GoogleGenAI,
  type GoogleGenAIInteraction,
  type GoogleGenAIRequestOptions,
  type Interactions,
} from '@google/genai'
import * as v from 'valibot'

import type { BudgetGuard, ThinkingLevel } from '../ai/ports.js'
import { AI_PRICING_VERSION, estimateCallCostUsd } from '../ai/pricing.js'
import {
  classifyBrandParity,
  DEFAULT_MAX_IMAGE_GROUNDING_CALLS,
  MAX_IMAGE_ENRICHMENT_CANDIDATES,
  type EnrichmentCandidateRef,
  type GroundingTelemetryRecord,
  type ImageEnrichmentProductInput,
} from './types.js'

export const DEFAULT_GEMINI_GROUNDING_MODEL = 'gemini-4-hydrogen'
export const DEFAULT_GEMINI_GROUNDING_THINKING_LEVEL: ThinkingLevel = 'low'
export const DEFAULT_GROUNDING_TIMEOUT_MS = 30_000

export class ImageGroundingLimitError extends Error {
  readonly callsUsed: number
  readonly maxCalls: number

  constructor(callsUsed: number, maxCalls: number) {
    super(`Image grounding call cap reached: ${callsUsed}/${maxCalls} calls used`)
    this.name = 'ImageGroundingLimitError'
    this.callsUsed = callsUsed
    this.maxCalls = maxCalls
  }
}

/** Structural subset of `@google/genai`'s `GoogleGenAI` for `interactions.create` Google Search grounding. */
export interface GoogleImageGroundingSdkClient {
  interactions: {
    create(
      params: Interactions.InteractionCreateParams.CreateModelInteractionParamsNonStreaming,
      options?: GoogleGenAIRequestOptions
    ): Promise<
      Pick<GoogleGenAIInteraction, 'id' | 'status' | 'output_text' | 'steps' | 'usage' | 'errors'>
    >
  }
}

export interface ImageGroundingRequest {
  product: ImageEnrichmentProductInput
  signal?: AbortSignal
}

export interface ImageGroundingResult {
  candidates: EnrichmentCandidateRef[]
  filteredMismatches: number
  telemetry: GroundingTelemetryRecord
}

export interface ImageGroundingProvider {
  readonly model: string
  readonly maxCalls: number
  callsUsed(): number
  remainingCalls(): number
  findProductImages(request: ImageGroundingRequest): Promise<ImageGroundingResult>
}

export interface GeminiImageGroundingOptions {
  apiKey?: string
  model?: string
  thinkingLevel?: ThinkingLevel
  budgetGuard: BudgetGuard
  maxImageGroundingCalls?: number
  pricingVersion?: string
  timeoutMs?: number
  client?: GoogleImageGroundingSdkClient
}

/** JSON Schema passed to Gemini Interactions `response_format` for Google Search image grounding. */
export const GROUNDING_RESPONSE_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['candidates'],
  properties: {
    candidates: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['url', 'sourceBrand', 'attribution'],
        properties: {
          url: { type: 'string' },
          sourceBrand: { type: ['string', 'null'] },
          attribution: { type: ['string', 'null'] },
        },
      },
    },
  },
}

const groundingCandidateSchema = v.object({
  url: v.string(),
  sourceBrand: v.optional(v.nullable(v.string()), null),
  attribution: v.optional(v.nullable(v.string()), null),
})

const groundingResponseSchema = v.object({
  candidates: v.array(groundingCandidateSchema),
})

function extractInteractionText(
  interaction: Pick<GoogleGenAIInteraction, 'output_text' | 'steps'>
): string {
  if (typeof interaction.output_text === 'string' && interaction.output_text.trim().length > 0) {
    return interaction.output_text
  }

  const chunks: string[] = []
  for (const step of interaction.steps ?? []) {
    if (step.type !== 'model_output') continue
    for (const part of step.content ?? []) {
      if (part.type === 'text' && typeof part.text === 'string') {
        chunks.push(part.text)
      }
    }
  }
  return chunks.join('')
}

function stripJsonFences(raw: string): string {
  const trimmed = raw.trim()
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed)
  return fenced?.[1]?.trim() ?? trimmed
}

function isHttpsUrl(value: string): boolean {
  try {
    const parsed = new URL(value.trim())
    return parsed.protocol === 'https:'
  } catch {
    return false
  }
}

function deriveAttribution(urlStr: string, explicitAttribution: string | null | undefined): string {
  const trimmed = explicitAttribution?.trim()
  if (trimmed) return trimmed.slice(0, 500)
  try {
    return new URL(urlStr).hostname
  } catch {
    return 'Google Search grounding'
  }
}

export function buildImageGroundingPrompt(product: ImageEnrichmentProductInput): string {
  const descriptors = [product.name, product.sizeLabel, product.packLabel, product.variant]
    .map((x) => x?.trim())
    .filter((x): x is string => Boolean(x))
    .join(' ')

  if (product.brand !== null && product.brand.trim().length > 0) {
    const brand = product.brand.trim()
    return [
      'Use Google Search to find up to 3 direct public HTTPS product packshot image URLs (.jpg, .jpeg, .png, or .webp) from Indonesian retail or manufacturer websites.',
      `Target branded product: Brand="${brand}", Product="${descriptors}".`,
      'URL rules: ONLY return direct public HTTPS image file URLs (.jpg, .jpeg, .png, or .webp) actually observed in Google Search results. NEVER fabricate or guess URLs, and NEVER return HTML product pages.',
      `Strict brand rule: ONLY return images whose product brand is an EXACT match for "${brand}". Do NOT substitute a competitor brand or different product.`,
      'Return ONLY valid JSON matching: {"candidates":[{"url":"https://...","sourceBrand":"...","attribution":"..."}]}',
      'If no exact brand match direct image URL is observed in search results, return {"candidates":[]}.',
    ].join('\n')
  }

  return [
    'Use Google Search to find up to 3 direct public HTTPS clean product photo URLs (.jpg, .jpeg, .png, or .webp) for an unbranded grocery item.',
    `Target unbranded item: "${descriptors}".`,
    'These are illustrative generic product photos (not branded packaged goods).',
    'URL rules: ONLY return direct public HTTPS image file URLs (.jpg, .jpeg, .png, or .webp) actually observed in Google Search results. NEVER fabricate or guess URLs, and NEVER return HTML product pages.',
    'Return ONLY valid JSON matching: {"candidates":[{"url":"https://...","sourceBrand":null,"attribution":"..."}]}',
    'If no suitable direct image URL is observed in search results, return {"candidates":[]}.',
  ].join('\n')
}

/**
 * Creates a Gemini Google Search grounding fallback provider backed by `@google/genai`
 * `interactions.create` with the `google_search` tool under `BudgetGuard` and a hard call cap.
 */
export function createGeminiImageGroundingProvider(
  options: GeminiImageGroundingOptions
): ImageGroundingProvider {
  const model = options.model?.trim() || DEFAULT_GEMINI_GROUNDING_MODEL
  const thinkingLevel = options.thinkingLevel ?? DEFAULT_GEMINI_GROUNDING_THINKING_LEVEL
  const maxCalls = options.maxImageGroundingCalls ?? DEFAULT_MAX_IMAGE_GROUNDING_CALLS
  if (!Number.isInteger(maxCalls) || maxCalls < 0) {
    throw new RangeError(`maxImageGroundingCalls must be a non-negative integer, got ${maxCalls}`)
  }
  const pricingVersion = options.pricingVersion?.trim() || AI_PRICING_VERSION
  const timeoutMs = options.timeoutMs ?? DEFAULT_GROUNDING_TIMEOUT_MS
  const client: GoogleImageGroundingSdkClient =
    options.client ??
    (() => {
      const apiKey = options.apiKey?.trim()
      if (!apiKey) {
        throw new Error(
          'Google AI Studio API key is required when no grounding SDK client is injected'
        )
      }
      return new GoogleGenAI({ apiKey })
    })()

  let usedCalls = 0

  return {
    model,
    maxCalls,
    callsUsed: () => usedCalls,
    remainingCalls: () => Math.max(0, maxCalls - usedCalls),
    async findProductImages(request: ImageGroundingRequest): Promise<ImageGroundingResult> {
      if (usedCalls >= maxCalls) {
        throw new ImageGroundingLimitError(usedCalls, maxCalls)
      }
      options.budgetGuard.assertCanSpend()

      const timeoutSignal = AbortSignal.timeout(timeoutMs)
      const abortSignal = request.signal
        ? AbortSignal.any([request.signal, timeoutSignal])
        : timeoutSignal

      const startedAt = Date.now()
      usedCalls += 1
      const interaction = await client.interactions.create(
        {
          model,
          store: false,
          input: buildImageGroundingPrompt(request.product),
          tools: [{ type: 'google_search' }],
          generation_config: {
            thinking_level: thinkingLevel,
            temperature: 0,
          },
          response_format: {
            type: 'text',
            mime_type: 'application/json',
            schema: GROUNDING_RESPONSE_JSON_SCHEMA,
          },
        },
        { signal: abortSignal }
      )
      const latencyMs = Math.max(0, Date.now() - startedAt)

      const inputTokens = interaction.usage?.total_input_tokens ?? 0
      const outputTokens = interaction.usage?.total_output_tokens ?? 0
      const thinkingTokens = interaction.usage?.total_thought_tokens ?? 0
      const cachedInputTokens = interaction.usage?.total_cached_tokens ?? 0
      const totalTokens =
        interaction.usage?.total_tokens ?? inputTokens + outputTokens + thinkingTokens
      const estimatedCostUsd = estimateCallCostUsd(model, {
        inputTokens,
        outputTokens,
        thinkingTokens,
        cachedInputTokens,
      })

      options.budgetGuard.record({
        inputTokens,
        outputTokens,
        thinkingTokens,
        cachedInputTokens,
        totalTokens,
        estimatedCostUsd,
      })

      if (
        interaction.status === 'failed' ||
        interaction.status === 'cancelled' ||
        interaction.status === 'incomplete'
      ) {
        const faultDetails = interaction.errors
          ?.map((err) => err.message)
          .filter(Boolean)
          .join('; ')
        throw new Error(
          `Gemini grounding interaction ended with status "${interaction.status}"${faultDetails ? `: ${faultDetails}` : ''}`
        )
      }

      const rawText = extractInteractionText(interaction)
      const externalInteractionId = typeof interaction.id === 'string' ? interaction.id : null

      const telemetry: GroundingTelemetryRecord = {
        model,
        thinkingLevel,
        externalInteractionId,
        providerCall: {
          externalInteractionId,
          status: 'succeeded',
          inputTokens,
          outputTokens,
          thinkingTokens,
          cachedInputTokens,
          latencyMs,
          estimatedCostUsd,
          pricingVersion,
        },
      }

      let parsedPayload: v.InferOutput<typeof groundingResponseSchema> = { candidates: [] }
      if (rawText.trim().length > 0) {
        try {
          const decoded = JSON.parse(stripJsonFences(rawText)) as unknown
          const validated = v.safeParse(groundingResponseSchema, decoded)
          if (validated.success) {
            parsedPayload = validated.output
          }
        } catch {
          // Malformed model JSON yields zero candidates instead of crashing the run.
          telemetry.providerCall = { ...telemetry.providerCall, status: 'failed' }
          return { candidates: [], filteredMismatches: 0, telemetry }
        }
      }

      const seenUrls = new Set<string>()
      const matched: EnrichmentCandidateRef[] = []
      const unverifiedOrUnbranded: EnrichmentCandidateRef[] = []
      let filteredMismatches = 0

      for (const item of parsedPayload.candidates) {
        const candidateUrl = item.url.trim()
        if (!isHttpsUrl(candidateUrl) || seenUrls.has(candidateUrl)) continue

        const parity = classifyBrandParity(request.product.brand, item.sourceBrand)
        if (request.product.brand !== null && parity.brandMatchStatus === 'mismatch') {
          filteredMismatches += 1
          continue
        }

        seenUrls.add(candidateUrl)
        const ref: EnrichmentCandidateRef = {
          source: 'gemini_search_grounding',
          sourceUrl: candidateUrl,
          attribution: deriveAttribution(candidateUrl, item.attribution),
          imageKind: parity.imageKind,
          brandMatchStatus: parity.brandMatchStatus,
          sourceBrand: parity.sourceBrand,
        }

        if (parity.brandMatchStatus === 'matched') {
          matched.push(ref)
        } else {
          unverifiedOrUnbranded.push(ref)
        }
      }

      return {
        candidates: [...matched, ...unverifiedOrUnbranded].slice(
          0,
          MAX_IMAGE_ENRICHMENT_CANDIDATES
        ),
        filteredMismatches,
        telemetry,
      }
    },
  }
}
