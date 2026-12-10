import {
  GoogleGenAI,
  type Decisions,
  type GoogleGenAIInteraction,
  type GoogleGenAIRequestOptions,
  type Interactions,
} from '@google/genai'
import * as v from 'valibot'

import { SUPERINDO_EXTRACTION_JSON_SCHEMA, superindoExtractionSchema } from './extraction-schema.js'
import type {
  AiUsage,
  DecisionChoiceRequest,
  DecisionChoiceResult,
  DecisionProvider,
  ExtractionPageRequest,
  ExtractionPageResult,
  ExtractionProvider,
  ThinkingLevel,
} from './ports.js'
import { estimateCallCostUsd } from './pricing.js'

export const GOOGLE_AI_STUDIO_PROVIDER = 'google-ai-studio'
export const DEFAULT_GOOGLE_EXTRACTION_MODEL = 'gemini-4-hydrogen'
export const DEFAULT_GOOGLE_DECISION_MODEL = 'gemini-decision-1'
export const DEFAULT_EXTRACTION_THINKING_LEVEL: ThinkingLevel = 'high'

export type GoogleAiErrorCode =
  | 'MISSING_API_KEY'
  | 'INTERACTION_FAILED'
  | 'EMPTY_OUTPUT'
  | 'INVALID_JSON'
  | 'SCHEMA_VALIDATION_FAILED'
  | 'DECISION_BLOCKED'
  | 'INVALID_DECISION_ANSWER'

export class GoogleAiProviderError extends Error {
  readonly code: GoogleAiErrorCode
  readonly model: string
  readonly usage?: AiUsage

  constructor(params: {
    code: GoogleAiErrorCode
    model: string
    message: string
    usage?: AiUsage
  }) {
    super(params.message)
    this.name = 'GoogleAiProviderError'
    this.code = params.code
    this.model = params.model
    this.usage = params.usage
  }
}

/** Structural subset of `GoogleGenAI` used for `interactions.create`. */
export interface GoogleExtractionSdkClient {
  interactions: {
    create(
      params: Interactions.InteractionCreateParams.CreateModelInteractionParamsNonStreaming,
      options?: GoogleGenAIRequestOptions
    ): Promise<
      Pick<GoogleGenAIInteraction, 'id' | 'status' | 'output_text' | 'steps' | 'usage' | 'errors'>
    >
  }
}

/** Structural subset of `GoogleGenAI` used for `decisions.create`. */
export interface GoogleDecisionSdkClient {
  decisions: {
    create(
      params: Decisions.CreateDecisionRequest & { api_version?: string },
      options?: GoogleGenAIRequestOptions
    ): Promise<Decisions.CreateDecisionResponse>
  }
}

export interface GoogleExtractionProviderOptions {
  apiKey?: string
  model?: string
  defaultThinkingLevel?: ThinkingLevel
  client?: GoogleExtractionSdkClient
}

export interface GoogleDecisionProviderOptions {
  apiKey?: string
  model?: string
  client?: GoogleDecisionSdkClient
}

function requireApiKey(apiKey: string | undefined, model: string): string {
  const trimmed = apiKey?.trim()
  if (!trimmed) {
    throw new GoogleAiProviderError({
      code: 'MISSING_API_KEY',
      model,
      message: 'Google AI Studio API key is required when no SDK client is injected',
    })
  }
  return trimmed
}

function extractUsage(model: string, rawUsage: Interactions.Usage | undefined): AiUsage {
  const inputTokens = rawUsage?.total_input_tokens ?? 0
  const outputTokens = rawUsage?.total_output_tokens ?? 0
  const thinkingTokens = rawUsage?.total_thought_tokens ?? 0
  const cachedInputTokens = rawUsage?.total_cached_tokens ?? 0
  const totalTokens = rawUsage?.total_tokens ?? inputTokens + outputTokens + thinkingTokens
  const estimatedCostUsd = estimateCallCostUsd(model, {
    inputTokens,
    outputTokens,
    thinkingTokens,
    cachedInputTokens,
  })

  return {
    inputTokens,
    outputTokens,
    thinkingTokens,
    cachedInputTokens,
    totalTokens,
    estimatedCostUsd,
  }
}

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

function formatValibotIssues(issues: readonly v.BaseIssue<unknown>[]): string {
  return issues
    .map((issue) => {
      const issuePath =
        issue.path && issue.path.length > 0
          ? issue.path.map((segment) => String(segment.key)).join('.')
          : '<root>'
      return `${issuePath}: ${issue.message}`
    })
    .join('; ')
}

/**
 * Creates a Google AI Studio brochure extraction provider powered by
 * `@google/genai` `ai.interactions.create` (never legacy `generateContent`).
 */
export function createGoogleExtractionProvider(
  options: GoogleExtractionProviderOptions
): ExtractionProvider {
  const model = options.model?.trim() || DEFAULT_GOOGLE_EXTRACTION_MODEL
  const defaultThinkingLevel = options.defaultThinkingLevel ?? DEFAULT_EXTRACTION_THINKING_LEVEL
  const client: GoogleExtractionSdkClient =
    options.client ?? new GoogleGenAI({ apiKey: requireApiKey(options.apiKey, model) })

  return {
    provider: GOOGLE_AI_STUDIO_PROVIDER,
    model,
    async extractPage(request: ExtractionPageRequest): Promise<ExtractionPageResult> {
      const thinkingLevel = request.thinkingLevel ?? defaultThinkingLevel
      const imageBase64 = Buffer.from(request.imageBytes).toString('base64')
      const requestOptions: GoogleGenAIRequestOptions | undefined = request.signal
        ? { signal: request.signal }
        : undefined

      const interaction = await client.interactions.create(
        {
          model,
          store: false,
          input: [
            {
              type: 'image',
              mime_type: request.mimeType,
              data: imageBase64,
            },
            {
              type: 'text',
              text: request.prompt,
            },
          ],
          generation_config: {
            thinking_level: thinkingLevel,
            temperature: 0,
          },
          response_format: {
            type: 'text',
            mime_type: 'application/json',
            schema: SUPERINDO_EXTRACTION_JSON_SCHEMA,
          },
        },
        requestOptions
      )

      const usage = extractUsage(model, interaction.usage)

      if (
        interaction.status === 'failed' ||
        interaction.status === 'cancelled' ||
        interaction.status === 'incomplete'
      ) {
        const faultDetails = interaction.errors
          ?.map((err) => err.message)
          .filter(Boolean)
          .join('; ')
        throw new GoogleAiProviderError({
          code: 'INTERACTION_FAILED',
          model,
          usage,
          message: `Gemini interaction ended with status "${interaction.status}"${faultDetails ? `: ${faultDetails}` : ''}`,
        })
      }

      const rawText = extractInteractionText(interaction)
      if (rawText.trim().length === 0) {
        throw new GoogleAiProviderError({
          code: 'EMPTY_OUTPUT',
          model,
          usage,
          message: 'Gemini interaction returned empty text output',
        })
      }

      let parsedJson: unknown
      try {
        parsedJson = JSON.parse(rawText)
      } catch (error) {
        throw new GoogleAiProviderError({
          code: 'INVALID_JSON',
          model,
          usage,
          message: `Gemini interaction returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
        })
      }

      const parsed = v.safeParse(superindoExtractionSchema, parsedJson)
      if (!parsed.success) {
        throw new GoogleAiProviderError({
          code: 'SCHEMA_VALIDATION_FAILED',
          model,
          usage,
          message: `Extraction payload failed schema validation: ${formatValibotIssues(parsed.issues)}`,
        })
      }

      return {
        provider: GOOGLE_AI_STUDIO_PROVIDER,
        model,
        promptVersion: request.promptVersion,
        thinkingLevel,
        payload: parsed.output,
        usage,
        rawText,
      }
    },
  }
}

/**
 * Creates a Google AI Studio calibrated choice decision provider powered by
 * `new GoogleGenAI({ apiKey, apiVersion: 'v1beta' }).decisions.create`.
 */
export function createGoogleDecisionProvider(
  options: GoogleDecisionProviderOptions
): DecisionProvider {
  const model = options.model?.trim() || DEFAULT_GOOGLE_DECISION_MODEL
  const client: GoogleDecisionSdkClient =
    options.client ??
    new GoogleGenAI({
      apiKey: requireApiKey(options.apiKey, model),
      apiVersion: 'v1beta',
    })

  return {
    provider: GOOGLE_AI_STUDIO_PROVIDER,
    model,
    async decideChoice(request: DecisionChoiceRequest): Promise<DecisionChoiceResult> {
      const questionId = request.questionId?.trim() || 'kategori'
      const requestOptions: GoogleGenAIRequestOptions | undefined = request.signal
        ? { signal: request.signal }
        : undefined

      const response = await client.decisions.create(
        {
          model,
          input: request.input,
          questions: {
            [questionId]: {
              type: 'choice',
              instructions: request.instructions,
              criteria: { ...request.criteria },
            },
          },
        },
        requestOptions
      )

      const usage = extractUsage(model, response.usage)

      if (response.prompt_feedback?.block_reason) {
        throw new GoogleAiProviderError({
          code: 'DECISION_BLOCKED',
          model,
          usage,
          message: `Decision request was blocked: ${response.prompt_feedback.block_reason}`,
        })
      }

      const answer = response.answers?.[questionId]
      if (!answer || answer.type !== 'choice') {
        throw new GoogleAiProviderError({
          code: 'INVALID_DECISION_ANSWER',
          model,
          usage,
          message: `Missing or non-choice answer for question "${questionId}"`,
        })
      }

      if (
        typeof answer.choice !== 'string' ||
        !Object.prototype.hasOwnProperty.call(request.criteria, answer.choice)
      ) {
        throw new GoogleAiProviderError({
          code: 'INVALID_DECISION_ANSWER',
          model,
          usage,
          message: `Decision choice "${String(answer.choice)}" is not in allowed criteria keys`,
        })
      }

      if (!Number.isFinite(answer.confidence) || answer.confidence < 0 || answer.confidence > 1) {
        throw new GoogleAiProviderError({
          code: 'INVALID_DECISION_ANSWER',
          model,
          usage,
          message: `Decision confidence must be in [0, 1], got ${String(answer.confidence)}`,
        })
      }

      return {
        provider: GOOGLE_AI_STUDIO_PROVIDER,
        model,
        questionId,
        choice: answer.choice,
        confidence: answer.confidence,
        probabilities: { ...answer.probabilities },
        usage,
      }
    },
  }
}
