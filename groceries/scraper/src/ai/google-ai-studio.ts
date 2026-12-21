import {
  GoogleGenAI,
  type Decisions,
  type GoogleGenAIInteraction,
  type GoogleGenAIRequestOptions,
  type Interactions,
} from '@google/genai'
import * as v from 'valibot'

import {
  buildCanonicalizationPrompt,
  CANONICALIZATION_JSON_SCHEMA,
  sanitizeAndValidateCanonicalizationPayload,
} from './canonicalization-schema.js'
import { SUPERINDO_EXTRACTION_JSON_SCHEMA, superindoExtractionSchema } from './extraction-schema.js'
import type {
  AiUsage,
  CanonicalizationProvider,
  CanonicalizeBatchRequest,
  CanonicalizeBatchResult,
  DecisionChoiceRequest,
  DecisionChoiceResult,
  DecisionProvider,
  ExtractionPageRequest,
  ExtractionPageResult,
  ExtractionProvider,
  ThinkingLevel,
} from './ports.js'
import { estimateCallCostUsd, type AiServiceTier } from './pricing.js'

export const GOOGLE_AI_STUDIO_PROVIDER = 'google-ai-studio'
export const DEFAULT_GOOGLE_EXTRACTION_MODEL = 'gemini-helium'
export const DEFAULT_GOOGLE_CANONICALIZATION_MODEL = 'gemini-helium'
export const DEFAULT_GOOGLE_DECISION_MODEL = 'gemini-decision-2'
export const DEFAULT_EXTRACTION_THINKING_LEVEL: ThinkingLevel = 'high'
export const DEFAULT_CANONICALIZATION_THINKING_LEVEL: ThinkingLevel = 'low'
export const DEFAULT_SERVICE_TIER: AiServiceTier = 'flex'
export const DEFAULT_EXTRACTION_TIMEOUT_MS = 240_000
export const DEFAULT_FLEX_EXTRACTION_TIMEOUT_MS = 600_000
export const DEFAULT_CANONICALIZATION_TIMEOUT_MS = 90_000
export const DEFAULT_FLEX_CANONICALIZATION_TIMEOUT_MS = 300_000
export const MIN_EXTRACTION_TIMEOUT_FLOOR_MS = 180_000
export const DEFAULT_EXTRACTION_MAX_RETRIES = 2
export const DEFAULT_CANONICALIZATION_MAX_RETRIES = 2
export const DEFAULT_FLEX_MAX_RETRIES = 4
export const DEFAULT_EXTRACTION_RETRY_BACKOFF_MS = 1_000
export const DEFAULT_FLEX_RETRY_BACKOFF_MS = 3_000
export const DEFAULT_FLEX_MAX_RETRY_BACKOFF_MS = 30_000

export type GoogleAiErrorCode =
  | 'MISSING_API_KEY'
  | 'INTERACTION_FAILED'
  | 'TIMEOUT'
  | 'EMPTY_OUTPUT'
  | 'INVALID_JSON'
  | 'SCHEMA_VALIDATION_FAILED'
  | 'DECISION_BLOCKED'
  | 'INVALID_DECISION_ANSWER'

export class GoogleAiProviderError extends Error {
  readonly code: GoogleAiErrorCode
  readonly model: string
  readonly usage?: AiUsage
  readonly rawText?: string
  readonly interactionId?: string
  readonly status?: number

  constructor(params: {
    code: GoogleAiErrorCode
    model: string
    message: string
    usage?: AiUsage
    rawText?: string
    interactionId?: string
    status?: number
    cause?: unknown
  }) {
    super(params.message, params.cause !== undefined ? { cause: params.cause } : undefined)
    this.name = 'GoogleAiProviderError'
    this.code = params.code
    this.model = params.model
    this.usage = params.usage
    this.rawText = params.rawText
    this.interactionId = params.interactionId
    this.status = params.status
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
  serviceTier?: AiServiceTier
  timeoutMs?: number
  maxRetries?: number
  retryBackoffMs?: number
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  client?: GoogleExtractionSdkClient
}

export interface GoogleCanonicalizationProviderOptions {
  apiKey?: string
  model?: string
  defaultThinkingLevel?: ThinkingLevel
  serviceTier?: AiServiceTier
  timeoutMs?: number
  maxRetries?: number
  retryBackoffMs?: number
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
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

function extractUsage(
  model: string,
  rawUsage: Interactions.Usage | undefined,
  serviceTier?: AiServiceTier
): AiUsage {
  const inputTokens = rawUsage?.total_input_tokens ?? 0
  const outputTokens = rawUsage?.total_output_tokens ?? 0
  const thinkingTokens = rawUsage?.total_thought_tokens ?? 0
  const cachedInputTokens = rawUsage?.total_cached_tokens ?? 0
  const totalTokens = rawUsage?.total_tokens ?? inputTokens + outputTokens + thinkingTokens
  const estimatedCostUsd = estimateCallCostUsd(
    model,
    {
      inputTokens,
      outputTokens,
      thinkingTokens,
      cachedInputTokens,
    },
    serviceTier
  )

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

function validateTimeoutMs(timeoutMs: number): number {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError(`timeoutMs must be a finite positive number, got ${timeoutMs}`)
  }
  return timeoutMs
}

function validateMaxRetries(maxRetries: number): number {
  if (!Number.isInteger(maxRetries) || maxRetries < 0) {
    throw new RangeError(`maxRetries must be a non-negative integer, got ${maxRetries}`)
  }
  return maxRetries
}

function abortErrorFromSignal(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason
  if (typeof signal.reason === 'string' && signal.reason.length > 0) {
    return new DOMException(signal.reason, 'AbortError')
  }
  return new DOMException('The operation was aborted', 'AbortError')
}

function defaultAbortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortErrorFromSignal(signal))
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(abortErrorFromSignal(signal!))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function extractHttpStatus(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const record = error as { status?: unknown; statusCode?: unknown; code?: unknown }
  if (typeof record.status === 'number' && Number.isInteger(record.status)) return record.status
  if (typeof record.statusCode === 'number' && Number.isInteger(record.statusCode)) {
    return record.statusCode
  }
  if (typeof record.code === 'number' && Number.isInteger(record.code)) return record.code
  return undefined
}

function extractNetworkCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const record = error as { code?: unknown; cause?: unknown }
  if (typeof record.code === 'string') return record.code
  if (typeof record.cause === 'object' && record.cause !== null) {
    const causeCode = (record.cause as { code?: unknown }).code
    if (typeof causeCode === 'string') return causeCode
  }
  return undefined
}

const TRANSIENT_NETWORK_CODES = new Set([
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'EAI_AGAIN',
  'ENOTFOUND',
  'EPIPE',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
])

function isTransientExtractionError(error: unknown, timedOut: boolean): boolean {
  if (timedOut) return true
  const status = extractHttpStatus(error)
  if (status !== undefined) {
    return status === 429 || (status >= 500 && status <= 599)
  }
  const netCode = extractNetworkCode(error)
  if (netCode && TRANSIENT_NETWORK_CODES.has(netCode)) return true
  if (error instanceof Error) {
    if (error.name === 'TimeoutError') return true
    const msg = error.message
    if (/\b429\b|RESOURCE_EXHAUSTED/i.test(msg)) return true
    if (/\b50[0-4]\b|UNAVAILABLE/i.test(msg)) return true
    if (/timed?\s*out|network\s*(error|timeout)|fetch failed/i.test(msg)) return true
  }
  return false
}

async function callInteractionWithTimeout(
  client: GoogleExtractionSdkClient,
  params: Interactions.InteractionCreateParams.CreateModelInteractionParamsNonStreaming,
  timeoutMs: number,
  callerSignal?: AbortSignal
): Promise<{
  interaction: Pick<
    GoogleGenAIInteraction,
    'id' | 'status' | 'output_text' | 'steps' | 'usage' | 'errors'
  >
}> {
  if (callerSignal?.aborted) {
    throw abortErrorFromSignal(callerSignal)
  }

  const timeoutController = new AbortController()
  const attemptController = new AbortController()
  let timedOut = false

  const timer = setTimeout(() => {
    timedOut = true
    const timeoutErr = new DOMException(
      `Gemini extraction timed out after ${timeoutMs}ms`,
      'TimeoutError'
    )
    timeoutController.abort(timeoutErr)
    attemptController.abort(timeoutErr)
  }, timeoutMs)

  const onCallerAbort = () => {
    attemptController.abort(abortErrorFromSignal(callerSignal!))
  }
  callerSignal?.addEventListener('abort', onCallerAbort, { once: true })

  let onAttemptAbort: (() => void) | undefined
  const abortPromise = new Promise<never>((_, reject) => {
    onAttemptAbort = () => {
      reject(
        timedOut
          ? new DOMException(`Gemini extraction timed out after ${timeoutMs}ms`, 'TimeoutError')
          : callerSignal
            ? abortErrorFromSignal(callerSignal)
            : new DOMException('The operation was aborted', 'AbortError')
      )
    }
    attemptController.signal.addEventListener('abort', onAttemptAbort, { once: true })
  })

  try {
    const interaction = await Promise.race([
      client.interactions.create(params, { signal: attemptController.signal }),
      abortPromise,
    ])
    return { interaction }
  } catch (error) {
    if (callerSignal?.aborted) {
      throw abortErrorFromSignal(callerSignal)
    }
    if (timedOut || timeoutController.signal.aborted) {
      throw Object.assign(
        new Error(`Gemini extraction timed out after ${timeoutMs}ms`, { cause: error }),
        { name: 'TimeoutError', isExtractionTimeout: true }
      )
    }
    throw error
  } finally {
    clearTimeout(timer)
    callerSignal?.removeEventListener('abort', onCallerAbort)
    if (onAttemptAbort) {
      attemptController.signal.removeEventListener('abort', onAttemptAbort)
    }
  }
}

async function executeJsonInteraction(options: {
  client: GoogleExtractionSdkClient
  model: string
  serviceTier?: AiServiceTier
  params: Interactions.InteractionCreateParams.CreateModelInteractionParamsNonStreaming
  timeoutMs: number
  maxRetries: number
  retryBackoffMs: number
  maxRetryBackoffMs?: number
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>
  signal?: AbortSignal
  operationLabel: string
}): Promise<{
  parsedJson: unknown
  rawText: string
  usage: AiUsage
  interactionId?: string
}> {
  const {
    client,
    model,
    serviceTier,
    params,
    timeoutMs,
    maxRetries,
    retryBackoffMs,
    maxRetryBackoffMs,
    sleep,
    signal,
    operationLabel,
  } = options

  let interaction: Pick<
    GoogleGenAIInteraction,
    'id' | 'status' | 'output_text' | 'steps' | 'usage' | 'errors'
  > | null = null

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (signal?.aborted) {
      throw abortErrorFromSignal(signal)
    }
    try {
      const result = await callInteractionWithTimeout(client, params, timeoutMs, signal)
      interaction = result.interaction
      break
    } catch (error) {
      if (signal?.aborted) {
        throw abortErrorFromSignal(signal)
      }
      const timedOut =
        typeof error === 'object' &&
        error !== null &&
        (error as { isExtractionTimeout?: unknown }).isExtractionTimeout === true
      const transient = isTransientExtractionError(error, timedOut)
      if (!transient || attempt >= maxRetries) {
        if (timedOut) {
          throw new GoogleAiProviderError({
            code: 'TIMEOUT',
            model,
            message: `${operationLabel} timed out after ${timeoutMs}ms (${attempt + 1} attempt(s))`,
            cause: error,
          })
        }
        const status = extractHttpStatus(error)
        if (error instanceof GoogleAiProviderError) throw error
        throw new GoogleAiProviderError({
          code: 'INTERACTION_FAILED',
          model,
          status,
          message: `Gemini interaction request failed: ${error instanceof Error ? error.message : String(error)}`,
          cause: error,
        })
      }
      const rawDelayMs = retryBackoffMs * 2 ** attempt
      const delayMs =
        maxRetryBackoffMs !== undefined ? Math.min(rawDelayMs, maxRetryBackoffMs) : rawDelayMs
      await sleep(delayMs, signal)
    }
  }

  if (!interaction) {
    throw new GoogleAiProviderError({
      code: 'INTERACTION_FAILED',
      model,
      message: 'Gemini interaction completed without a response',
    })
  }

  const interactionId = typeof interaction.id === 'string' ? interaction.id : undefined
  const usage = extractUsage(model, interaction.usage, serviceTier)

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
      interactionId,
      message: `Gemini interaction ended with status "${interaction.status}"${faultDetails ? `: ${faultDetails}` : ''}`,
    })
  }

  const rawText = extractInteractionText(interaction)
  if (rawText.trim().length === 0) {
    throw new GoogleAiProviderError({
      code: 'EMPTY_OUTPUT',
      model,
      usage,
      rawText,
      interactionId,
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
      rawText,
      interactionId,
      message: `Gemini interaction returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
      cause: error,
    })
  }

  return { parsedJson, rawText, usage, interactionId }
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
  const serviceTier: AiServiceTier = options.serviceTier ?? DEFAULT_SERVICE_TIER
  const defaultTimeoutMs = validateTimeoutMs(
    options.timeoutMs ??
      (serviceTier === 'flex' ? DEFAULT_FLEX_EXTRACTION_TIMEOUT_MS : DEFAULT_EXTRACTION_TIMEOUT_MS)
  )
  const maxRetries = validateMaxRetries(
    options.maxRetries ??
      (serviceTier === 'flex' ? DEFAULT_FLEX_MAX_RETRIES : DEFAULT_EXTRACTION_MAX_RETRIES)
  )
  const retryBackoffMs =
    options.retryBackoffMs ??
    (serviceTier === 'flex' ? DEFAULT_FLEX_RETRY_BACKOFF_MS : DEFAULT_EXTRACTION_RETRY_BACKOFF_MS)
  const maxRetryBackoffMs = serviceTier === 'flex' ? DEFAULT_FLEX_MAX_RETRY_BACKOFF_MS : undefined
  const sleep = options.sleep ?? defaultAbortableSleep
  const client: GoogleExtractionSdkClient =
    options.client ?? new GoogleGenAI({ apiKey: requireApiKey(options.apiKey, model) })

  return {
    provider: GOOGLE_AI_STUDIO_PROVIDER,
    model,
    async extractPage(request: ExtractionPageRequest): Promise<ExtractionPageResult> {
      const thinkingLevel = request.thinkingLevel ?? defaultThinkingLevel
      const timeoutMs = validateTimeoutMs(request.timeoutMs ?? defaultTimeoutMs)
      const imageBase64 = Buffer.from(request.imageBytes).toString('base64')
      const params: Interactions.InteractionCreateParams.CreateModelInteractionParamsNonStreaming =
        {
          model,
          service_tier: serviceTier,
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
        }

      const { parsedJson, rawText, usage, interactionId } = await executeJsonInteraction({
        client,
        model,
        serviceTier,
        params,
        timeoutMs,
        maxRetries,
        retryBackoffMs,
        maxRetryBackoffMs,
        sleep,
        signal: request.signal,
        operationLabel: 'Gemini extraction',
      })

      const parsed = v.safeParse(superindoExtractionSchema, parsedJson)
      if (!parsed.success) {
        throw new GoogleAiProviderError({
          code: 'SCHEMA_VALIDATION_FAILED',
          model,
          usage,
          rawText,
          interactionId,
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
        ...(interactionId !== undefined ? { interactionId } : {}),
      }
    },
  }
}

/**
 * Creates a Google AI Studio text-only post-OCR SKU canonicalization provider powered by
 * `@google/genai` `ai.interactions.create` (`gemini-helium`, `thinking_level: 'low'`).
 */
export function createGoogleCanonicalizationProvider(
  options: GoogleCanonicalizationProviderOptions
): CanonicalizationProvider {
  const model = options.model?.trim() || DEFAULT_GOOGLE_CANONICALIZATION_MODEL
  const defaultThinkingLevel =
    options.defaultThinkingLevel ?? DEFAULT_CANONICALIZATION_THINKING_LEVEL
  const serviceTier: AiServiceTier = options.serviceTier ?? DEFAULT_SERVICE_TIER
  const defaultTimeoutMs = validateTimeoutMs(
    options.timeoutMs ??
      (serviceTier === 'flex'
        ? DEFAULT_FLEX_CANONICALIZATION_TIMEOUT_MS
        : DEFAULT_CANONICALIZATION_TIMEOUT_MS)
  )
  const maxRetries = validateMaxRetries(
    options.maxRetries ??
      (serviceTier === 'flex' ? DEFAULT_FLEX_MAX_RETRIES : DEFAULT_CANONICALIZATION_MAX_RETRIES)
  )
  const retryBackoffMs =
    options.retryBackoffMs ??
    (serviceTier === 'flex' ? DEFAULT_FLEX_RETRY_BACKOFF_MS : DEFAULT_EXTRACTION_RETRY_BACKOFF_MS)
  const maxRetryBackoffMs = serviceTier === 'flex' ? DEFAULT_FLEX_MAX_RETRY_BACKOFF_MS : undefined
  const sleep = options.sleep ?? defaultAbortableSleep
  const client: GoogleExtractionSdkClient =
    options.client ?? new GoogleGenAI({ apiKey: requireApiKey(options.apiKey, model) })

  return {
    provider: GOOGLE_AI_STUDIO_PROVIDER,
    model,
    async canonicalizeBatch(request: CanonicalizeBatchRequest): Promise<CanonicalizeBatchResult> {
      if (request.items.length === 0) {
        throw new RangeError('Canonicalization batch must contain at least 1 item')
      }
      const thinkingLevel = request.thinkingLevel ?? defaultThinkingLevel
      const timeoutMs = validateTimeoutMs(request.timeoutMs ?? defaultTimeoutMs)
      const prompt = buildCanonicalizationPrompt(request.items)

      const params: Interactions.InteractionCreateParams.CreateModelInteractionParamsNonStreaming =
        {
          model,
          service_tier: serviceTier,
          store: false,
          input: [
            {
              type: 'text',
              text: prompt,
            },
          ],
          generation_config: {
            thinking_level: thinkingLevel,
            temperature: 0,
          },
          response_format: {
            type: 'text',
            mime_type: 'application/json',
            schema: CANONICALIZATION_JSON_SCHEMA,
          },
        }

      const { parsedJson, rawText, usage, interactionId } = await executeJsonInteraction({
        client,
        model,
        serviceTier,
        params,
        timeoutMs,
        maxRetries,
        retryBackoffMs,
        maxRetryBackoffMs,
        sleep,
        signal: request.signal,
        operationLabel: 'Gemini canonicalization',
      })

      const expectedIds = request.items.map((item) => item.extractionItemId)
      const validated = sanitizeAndValidateCanonicalizationPayload(parsedJson, expectedIds)
      if (!validated.ok) {
        throw new GoogleAiProviderError({
          code: 'SCHEMA_VALIDATION_FAILED',
          model,
          usage,
          rawText,
          interactionId,
          message: validated.reason,
        })
      }

      return {
        provider: GOOGLE_AI_STUDIO_PROVIDER,
        model,
        promptVersion: request.promptVersion,
        thinkingLevel,
        items: validated.items,
        usage,
        rawText,
        ...(interactionId !== undefined ? { interactionId } : {}),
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
      const decisionInput: Decisions.CreateDecisionRequest['input'] = request.image
        ? [
            {
              type: 'text',
              text: request.input,
            },
            {
              type: 'image',
              mime_type: request.image.mimeType,
              data: Buffer.from(request.image.bytes).toString('base64'),
              resolution: request.image.resolution ?? 'medium',
            },
          ]
        : request.input

      const response = await client.decisions.create(
        {
          model,
          input: decisionInput,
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
