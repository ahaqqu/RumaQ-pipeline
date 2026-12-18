import { BudgetExceededError } from '../ai/ports.js'
import { ImageGroundingLimitError, type ImageGroundingProvider } from './gemini-grounding.js'
import { buildOpenFoodFactsSearchUrl, type OpenFoodFactsClient } from './open-food-facts.js'
import { downloadAndValidateProductImage, type SsrfDownloadOptions } from './ssrf-image.js'
import {
  MAX_IMAGE_ENRICHMENT_CANDIDATES,
  type EnrichmentCandidateRef,
  type GroundingTelemetryRecord,
  type ImageEnrichmentProductInput,
  type ValidatedProductImageCandidate,
} from './types.js'

export * from './types.js'
export * from './crop-tile.js'
export * from './open-food-facts.js'
export * from './gemini-grounding.js'
export * from './ssrf-image.js'

export interface EnrichProductImagesOptions {
  openFoodFacts: OpenFoodFactsClient
  groundingProvider?: ImageGroundingProvider
  downloadOptions?: SsrfDownloadOptions
  maxCandidates?: number
  signal?: AbortSignal
}

export interface RejectedCandidateFailure {
  sourceUrl: string
  reason: string
}

export interface ProductImageEnrichmentResult {
  candidates: ValidatedProductImageCandidate[]
  usedGroundingFallback: boolean
  groundingSkippedReason:
    | 'off_had_candidates'
    | 'no_provider'
    | 'max_grounding_calls_reached'
    | null
  groundingTelemetry: GroundingTelemetryRecord | null
  rejectedCandidates: RejectedCandidateFailure[]
}

async function collectValidatedCandidates(
  refs: readonly EnrichmentCandidateRef[],
  validated: ValidatedProductImageCandidate[],
  rejectedCandidates: RejectedCandidateFailure[],
  maxCandidates: number,
  options: EnrichProductImagesOptions
): Promise<void> {
  for (const ref of refs) {
    if (validated.length >= maxCandidates) break
    try {
      const downloaded = await downloadAndValidateProductImage(ref.sourceUrl, {
        ...options.downloadOptions,
        signal: options.signal ?? options.downloadOptions?.signal,
      })
      validated.push({
        ...ref,
        ...downloaded,
      })
    } catch (error) {
      if (options.signal?.aborted) {
        throw error
      }
      rejectedCandidates.push({
        sourceUrl: ref.sourceUrl,
        reason: error instanceof Error ? error.message : String(error),
      })
    }
  }
}

/**
 * Runs D2 one-time new-product image enrichment:
 * 1. Open Food Facts search (free, 1 req/s, strict brand parity) + SSRF-safe validation.
 * 2. Gemini Google Search grounding fallback ONLY when OFF yields 0 validated candidates
 *    and grounding cap / BudgetGuard permit.
 * 3. SSRF-safe download and binary validation for up to 3 grounding candidates.
 */
export async function enrichProductImages(
  product: ImageEnrichmentProductInput,
  options: EnrichProductImagesOptions
): Promise<ProductImageEnrichmentResult> {
  const maxCandidates = options.maxCandidates ?? MAX_IMAGE_ENRICHMENT_CANDIDATES
  const validated: ValidatedProductImageCandidate[] = []
  const rejectedCandidates: RejectedCandidateFailure[] = []

  let offCandidates: EnrichmentCandidateRef[] = []
  try {
    const offResult = await options.openFoodFacts.searchProductImages(product, {
      signal: options.signal,
    })
    offCandidates = offResult.candidates
  } catch (error) {
    if (options.signal?.aborted) {
      throw error
    }
    rejectedCandidates.push({
      sourceUrl: buildOpenFoodFactsSearchUrl(product),
      reason: `off_error: ${error instanceof Error ? error.message : String(error)}`,
    })
  }

  await collectValidatedCandidates(
    offCandidates,
    validated,
    rejectedCandidates,
    maxCandidates,
    options
  )

  let usedGroundingFallback = false
  let groundingSkippedReason: ProductImageEnrichmentResult['groundingSkippedReason'] =
    validated.length > 0 ? 'off_had_candidates' : null
  let groundingTelemetry: GroundingTelemetryRecord | null = null

  if (validated.length === 0) {
    if (!options.groundingProvider) {
      groundingSkippedReason = 'no_provider'
    } else if (options.groundingProvider.remainingCalls() <= 0) {
      groundingSkippedReason = 'max_grounding_calls_reached'
    } else {
      try {
        const grounding = await options.groundingProvider.findProductImages({
          product,
          signal: options.signal,
        })
        usedGroundingFallback = true
        groundingTelemetry = grounding.telemetry
        await collectValidatedCandidates(
          grounding.candidates,
          validated,
          rejectedCandidates,
          maxCandidates,
          options
        )
      } catch (error) {
        if (options.signal?.aborted) {
          throw error
        }
        if (error instanceof ImageGroundingLimitError) {
          groundingSkippedReason = 'max_grounding_calls_reached'
        } else if (error instanceof BudgetExceededError) {
          throw error
        } else {
          usedGroundingFallback = true
          rejectedCandidates.push({
            sourceUrl: 'gemini:google_search_grounding',
            reason: `grounding_error: ${error instanceof Error ? error.message : String(error)}`,
          })
        }
      }
    }
  }

  return {
    candidates: validated,
    usedGroundingFallback,
    groundingSkippedReason,
    groundingTelemetry,
    rejectedCandidates,
  }
}
