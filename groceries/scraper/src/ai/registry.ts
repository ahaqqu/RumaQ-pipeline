import {
  createGoogleCanonicalizationProvider,
  createGoogleDecisionProvider,
  createGoogleExtractionProvider,
  DEFAULT_CANONICALIZATION_THINKING_LEVEL,
  DEFAULT_EXTRACTION_THINKING_LEVEL,
  DEFAULT_GOOGLE_CANONICALIZATION_MODEL,
  DEFAULT_GOOGLE_DECISION_MODEL,
  DEFAULT_GOOGLE_EXTRACTION_MODEL,
  GOOGLE_AI_STUDIO_PROVIDER,
  type GoogleDecisionSdkClient,
  type GoogleExtractionSdkClient,
} from './google-ai-studio.js'
import type {
  CanonicalizationProvider,
  DecisionProvider,
  ExtractionProvider,
  ThinkingLevel,
} from './ports.js'
import type { AiServiceTier } from './pricing.js'

export type AiProviderId = typeof GOOGLE_AI_STUDIO_PROVIDER

export const DEFAULT_EXTRACTION_PROVIDER: AiProviderId = GOOGLE_AI_STUDIO_PROVIDER
export const DEFAULT_EXTRACTION_MODEL = DEFAULT_GOOGLE_EXTRACTION_MODEL
export const DEFAULT_CANONICALIZATION_PROVIDER: AiProviderId = GOOGLE_AI_STUDIO_PROVIDER
export const DEFAULT_CANONICALIZATION_MODEL = DEFAULT_GOOGLE_CANONICALIZATION_MODEL
export const DEFAULT_DECISION_PROVIDER: AiProviderId = GOOGLE_AI_STUDIO_PROVIDER
export const DEFAULT_DECISION_MODEL = DEFAULT_GOOGLE_DECISION_MODEL

export interface GoogleAiExtractionConfig {
  provider?: typeof GOOGLE_AI_STUDIO_PROVIDER
  model?: string
  apiKey?: string
  defaultThinkingLevel?: ThinkingLevel
  serviceTier?: AiServiceTier
  timeoutMs?: number
  maxRetries?: number
  retryBackoffMs?: number
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  client?: GoogleExtractionSdkClient
}

export interface GoogleAiCanonicalizationConfig {
  provider?: typeof GOOGLE_AI_STUDIO_PROVIDER
  model?: string
  apiKey?: string
  defaultThinkingLevel?: ThinkingLevel
  serviceTier?: AiServiceTier
  timeoutMs?: number
  maxRetries?: number
  retryBackoffMs?: number
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  client?: GoogleExtractionSdkClient
}

export interface GoogleAiDecisionConfig {
  provider?: typeof GOOGLE_AI_STUDIO_PROVIDER
  model?: string
  apiKey?: string
  client?: GoogleDecisionSdkClient
}

export type ExtractionProviderConfig = GoogleAiExtractionConfig
export type CanonicalizationProviderConfig = GoogleAiCanonicalizationConfig
export type DecisionProviderConfig = GoogleAiDecisionConfig

export interface RegisteredModelDescriptor {
  readonly provider: AiProviderId
  readonly model: string
  readonly defaultThinkingLevel?: ThinkingLevel
}

export const EXTRACTION_MODEL_REGISTRY: Readonly<Record<string, RegisteredModelDescriptor>> = {
  'gemini-helium': {
    provider: GOOGLE_AI_STUDIO_PROVIDER,
    model: 'gemini-helium',
    defaultThinkingLevel: DEFAULT_EXTRACTION_THINKING_LEVEL,
  },
  'gemini-4-hydrogen': {
    provider: GOOGLE_AI_STUDIO_PROVIDER,
    model: 'gemini-4-hydrogen',
    defaultThinkingLevel: DEFAULT_EXTRACTION_THINKING_LEVEL,
  },
}

export const CANONICALIZATION_MODEL_REGISTRY: Readonly<Record<string, RegisteredModelDescriptor>> =
  {
    'gemini-helium': {
      provider: GOOGLE_AI_STUDIO_PROVIDER,
      model: 'gemini-helium',
      defaultThinkingLevel: DEFAULT_CANONICALIZATION_THINKING_LEVEL,
    },
    'gemini-4-hydrogen': {
      provider: GOOGLE_AI_STUDIO_PROVIDER,
      model: 'gemini-4-hydrogen',
      defaultThinkingLevel: DEFAULT_CANONICALIZATION_THINKING_LEVEL,
    },
  }

export const DECISION_MODEL_REGISTRY: Readonly<Record<string, RegisteredModelDescriptor>> = {
  'gemini-decision-1': {
    provider: GOOGLE_AI_STUDIO_PROVIDER,
    model: 'gemini-decision-1',
  },
  'gemini-decision-2': {
    provider: GOOGLE_AI_STUDIO_PROVIDER,
    model: 'gemini-decision-2',
  },
}

const EXTRACTION_PROVIDER_FACTORIES: Readonly<
  Record<AiProviderId, (config: GoogleAiExtractionConfig) => ExtractionProvider>
> = {
  [GOOGLE_AI_STUDIO_PROVIDER]: (config) =>
    createGoogleExtractionProvider({
      apiKey: config.apiKey,
      model: config.model,
      defaultThinkingLevel: config.defaultThinkingLevel,
      serviceTier: config.serviceTier,
      timeoutMs: config.timeoutMs,
      maxRetries: config.maxRetries,
      retryBackoffMs: config.retryBackoffMs,
      sleep: config.sleep,
      client: config.client,
    }),
}

const CANONICALIZATION_PROVIDER_FACTORIES: Readonly<
  Record<AiProviderId, (config: GoogleAiCanonicalizationConfig) => CanonicalizationProvider>
> = {
  [GOOGLE_AI_STUDIO_PROVIDER]: (config) =>
    createGoogleCanonicalizationProvider({
      apiKey: config.apiKey,
      model: config.model,
      defaultThinkingLevel: config.defaultThinkingLevel,
      serviceTier: config.serviceTier,
      timeoutMs: config.timeoutMs,
      maxRetries: config.maxRetries,
      retryBackoffMs: config.retryBackoffMs,
      sleep: config.sleep,
      client: config.client,
    }),
}

const DECISION_PROVIDER_FACTORIES: Readonly<
  Record<AiProviderId, (config: GoogleAiDecisionConfig) => DecisionProvider>
> = {
  [GOOGLE_AI_STUDIO_PROVIDER]: (config) =>
    createGoogleDecisionProvider({
      apiKey: config.apiKey,
      model: config.model,
      client: config.client,
    }),
}

/** Instantiates a configured extraction provider, failing closed on unknown providers or models. */
export function createExtractionProvider(
  config: ExtractionProviderConfig = {}
): ExtractionProvider {
  const provider = config.provider ?? DEFAULT_EXTRACTION_PROVIDER
  const factory = Object.prototype.hasOwnProperty.call(EXTRACTION_PROVIDER_FACTORIES, provider)
    ? EXTRACTION_PROVIDER_FACTORIES[provider]
    : undefined
  if (!factory) {
    throw new Error(`Unsupported AI extraction provider: ${String(provider)}`)
  }

  const model = config.model?.trim() || DEFAULT_EXTRACTION_MODEL
  const descriptor = Object.prototype.hasOwnProperty.call(EXTRACTION_MODEL_REGISTRY, model)
    ? EXTRACTION_MODEL_REGISTRY[model]
    : undefined
  if (!descriptor || descriptor.provider !== provider) {
    throw new Error(`Unsupported extraction model "${model}" for provider "${provider}"`)
  }

  return factory({
    ...config,
    model: descriptor.model,
    defaultThinkingLevel: config.defaultThinkingLevel ?? descriptor.defaultThinkingLevel,
  })
}

/** Instantiates a configured canonicalization provider, failing closed on unknown providers or models. */
export function createCanonicalizationProvider(
  config: CanonicalizationProviderConfig = {}
): CanonicalizationProvider {
  const provider = config.provider ?? DEFAULT_CANONICALIZATION_PROVIDER
  const factory = Object.prototype.hasOwnProperty.call(
    CANONICALIZATION_PROVIDER_FACTORIES,
    provider
  )
    ? CANONICALIZATION_PROVIDER_FACTORIES[provider]
    : undefined
  if (!factory) {
    throw new Error(`Unsupported AI canonicalization provider: ${String(provider)}`)
  }

  const model = config.model?.trim() || DEFAULT_CANONICALIZATION_MODEL
  const descriptor = Object.prototype.hasOwnProperty.call(CANONICALIZATION_MODEL_REGISTRY, model)
    ? CANONICALIZATION_MODEL_REGISTRY[model]
    : undefined
  if (!descriptor || descriptor.provider !== provider) {
    throw new Error(`Unsupported canonicalization model "${model}" for provider "${provider}"`)
  }

  return factory({
    ...config,
    model: descriptor.model,
    defaultThinkingLevel: config.defaultThinkingLevel ?? descriptor.defaultThinkingLevel,
  })
}

/** Instantiates a configured decision provider, failing closed on unknown providers or models. */
export function createDecisionProvider(config: DecisionProviderConfig = {}): DecisionProvider {
  const provider = config.provider ?? DEFAULT_DECISION_PROVIDER
  const factory = Object.prototype.hasOwnProperty.call(DECISION_PROVIDER_FACTORIES, provider)
    ? DECISION_PROVIDER_FACTORIES[provider]
    : undefined
  if (!factory) {
    throw new Error(`Unsupported AI decision provider: ${String(provider)}`)
  }

  const model = config.model?.trim() || DEFAULT_DECISION_MODEL
  const descriptor = Object.prototype.hasOwnProperty.call(DECISION_MODEL_REGISTRY, model)
    ? DECISION_MODEL_REGISTRY[model]
    : undefined
  if (!descriptor || descriptor.provider !== provider) {
    throw new Error(`Unsupported decision model "${model}" for provider "${provider}"`)
  }

  return factory({
    ...config,
    model: descriptor.model,
  })
}
