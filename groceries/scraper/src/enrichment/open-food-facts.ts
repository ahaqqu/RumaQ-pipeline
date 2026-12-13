import type { FetchLike } from '../fetch/plain.js'
import {
  classifyBrandParity,
  DEFAULT_ENRICHMENT_USER_AGENT,
  DEFAULT_OFF_MIN_INTERVAL_MS,
  DEFAULT_OFF_TIMEOUT_MS,
  MAX_IMAGE_ENRICHMENT_CANDIDATES,
  type EnrichmentCandidateRef,
  type ImageEnrichmentProductInput,
} from './types.js'

export const OPEN_FOOD_FACTS_SEARCH_URL = 'https://world.openfoodfacts.org/cgi/search.pl'
export const OPEN_FOOD_FACTS_ATTRIBUTION = 'Open Food Facts contributors'
export const DEFAULT_OFF_USER_AGENT = DEFAULT_ENRICHMENT_USER_AGENT
export const DEFAULT_OFF_MAX_RETRIES = 1
export const DEFAULT_OFF_RETRY_BASE_DELAY_MS = 1_500
export const DEFAULT_OFF_CIRCUIT_BREAKER_THRESHOLD = 3
export const DEFAULT_OFF_CIRCUIT_BREAKER_COOLDOWN_MS = 60_000

export class OpenFoodFactsCircuitOpenError extends Error {
  constructor() {
    super('Open Food Facts circuit breaker open')
    this.name = 'OpenFoodFactsCircuitOpenError'
  }
}

interface OpenFoodFactsProductRecord {
  product_name?: unknown
  brands?: unknown
  brands_tags?: unknown
  image_front_url?: unknown
  image_url?: unknown
}

interface OpenFoodFactsSearchResponse {
  products?: unknown
}

export interface OpenFoodFactsClientOptions {
  fetch?: FetchLike
  userAgent?: string
  timeoutMs?: number
  minIntervalMs?: number
  maxCandidates?: number
  maxRetries?: number
  retryBaseDelayMs?: number
  circuitBreakerThreshold?: number
  circuitBreakerCooldownMs?: number
  now?: () => number
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
}

export interface OpenFoodFactsSearchResult {
  query: string
  candidates: EnrichmentCandidateRef[]
  filteredMismatches: number
}

export interface OpenFoodFactsClient {
  searchProductImages(
    product: ImageEnrichmentProductInput,
    options?: { signal?: AbortSignal }
  ): Promise<OpenFoodFactsSearchResult>
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(
      signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError')
    )
  }
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(
        signal?.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError')
      )
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function isValidHttpsImageUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false
  const trimmed = raw.trim()
  if (!trimmed) return false
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === 'https:'
  } catch {
    return false
  }
}

function buildSearchTerms(product: ImageEnrichmentProductInput): string {
  return [product.brand, product.name, product.sizeLabel]
    .map((part) => part?.trim())
    .filter((part): part is string => Boolean(part))
    .join(' ')
}

export function buildOpenFoodFactsSearchUrl(product: ImageEnrichmentProductInput): string {
  const url = new URL(OPEN_FOOD_FACTS_SEARCH_URL)
  url.searchParams.set('search_terms', buildSearchTerms(product))
  url.searchParams.set('countries_tags_en', 'indonesia')
  url.searchParams.set('json', '1')
  url.searchParams.set('page_size', '5')
  return url.toString()
}

function isTransientHttpStatus(status: number): boolean {
  return status === 429 || status >= 500
}

function abortErrorFromSignal(signal?: AbortSignal): Error {
  return signal?.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError')
}

/**
 * Creates a rate-limited (1 req/s), 8s-timeout Open Food Facts search client
 * with transient retry, consecutive-failure circuit breaker, D2 strict brand
 * matching, and unbranded illustrative tagging.
 */
export function createOpenFoodFactsClient(
  options: OpenFoodFactsClientOptions = {}
): OpenFoodFactsClient {
  const fetchFn = options.fetch ?? fetch
  const userAgent = options.userAgent?.trim() || DEFAULT_OFF_USER_AGENT
  const timeoutMs = options.timeoutMs ?? DEFAULT_OFF_TIMEOUT_MS
  const minIntervalMs = options.minIntervalMs ?? DEFAULT_OFF_MIN_INTERVAL_MS
  const maxCandidates = options.maxCandidates ?? MAX_IMAGE_ENRICHMENT_CANDIDATES
  const maxRetries = options.maxRetries ?? DEFAULT_OFF_MAX_RETRIES
  if (!Number.isInteger(maxRetries) || maxRetries < 0) {
    throw new RangeError(`maxRetries must be a non-negative integer, got ${maxRetries}`)
  }
  const retryBaseDelayMs = options.retryBaseDelayMs ?? DEFAULT_OFF_RETRY_BASE_DELAY_MS
  if (!Number.isFinite(retryBaseDelayMs) || retryBaseDelayMs < 0) {
    throw new RangeError(
      `retryBaseDelayMs must be a finite non-negative number, got ${retryBaseDelayMs}`
    )
  }
  const circuitBreakerThreshold =
    options.circuitBreakerThreshold ?? DEFAULT_OFF_CIRCUIT_BREAKER_THRESHOLD
  if (!Number.isInteger(circuitBreakerThreshold) || circuitBreakerThreshold < 1) {
    throw new RangeError(
      `circuitBreakerThreshold must be a positive integer, got ${circuitBreakerThreshold}`
    )
  }
  const circuitBreakerCooldownMs =
    options.circuitBreakerCooldownMs ?? DEFAULT_OFF_CIRCUIT_BREAKER_COOLDOWN_MS
  if (!Number.isFinite(circuitBreakerCooldownMs) || circuitBreakerCooldownMs < 0) {
    throw new RangeError(
      `circuitBreakerCooldownMs must be a finite non-negative number, got ${circuitBreakerCooldownMs}`
    )
  }
  const now = options.now ?? (() => Date.now())
  const sleep = options.sleep ?? defaultSleep

  let lastRequestAtMs: number | null = null
  let gate: Promise<void> = Promise.resolve()
  let consecutiveFailures = 0
  let circuitOpenUntilMs: number | null = null
  let halfOpenProbeInFlight = false

  async function acquireRateLimitSlot(signal?: AbortSignal): Promise<void> {
    const prev = gate
    let release!: () => void
    gate = new Promise<void>((resolve) => {
      release = resolve
    })
    await prev
    try {
      if (lastRequestAtMs !== null && minIntervalMs > 0) {
        const elapsed = now() - lastRequestAtMs
        const waitMs = minIntervalMs - elapsed
        if (waitMs > 0) {
          await sleep(waitMs, signal)
        }
      }
      lastRequestAtMs = now()
    } finally {
      release()
    }
  }

  return {
    async searchProductImages(
      product: ImageEnrichmentProductInput,
      callOptions?: { signal?: AbortSignal }
    ): Promise<OpenFoodFactsSearchResult> {
      const query = buildSearchTerms(product)
      const searchUrl = buildOpenFoodFactsSearchUrl(product)
      if (!query) {
        return { query, candidates: [], filteredMismatches: 0 }
      }

      if (callOptions?.signal?.aborted) {
        throw abortErrorFromSignal(callOptions.signal)
      }

      const isHalfOpenProbe = circuitOpenUntilMs !== null
      if (isHalfOpenProbe) {
        if (now() < circuitOpenUntilMs! || halfOpenProbeInFlight) {
          throw new OpenFoodFactsCircuitOpenError()
        }
        halfOpenProbeInFlight = true
      }

      let response: Response | null = null
      try {
        let lastTransientError: Error | null = null

        for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
          if (callOptions?.signal?.aborted) {
            throw abortErrorFromSignal(callOptions.signal)
          }

          await acquireRateLimitSlot(callOptions?.signal)

          const timeoutSignal = AbortSignal.timeout(timeoutMs)
          const signal = callOptions?.signal
            ? AbortSignal.any([callOptions.signal, timeoutSignal])
            : timeoutSignal

          let res: Response | null = null
          let transientError: Error | null = null
          try {
            res = await fetchFn(searchUrl, {
              method: 'GET',
              headers: {
                'User-Agent': userAgent,
                Accept: 'application/json',
              },
              signal,
            })
          } catch (error) {
            if (callOptions?.signal?.aborted) {
              throw error
            }
            transientError = error instanceof Error ? error : new Error(String(error))
          }

          if (res !== null) {
            if (res.ok) {
              consecutiveFailures = 0
              circuitOpenUntilMs = null
              response = res
              break
            }
            void res.body?.cancel()
            const httpError = new Error(`Open Food Facts search failed with HTTP ${res.status}`)
            if (!isTransientHttpStatus(res.status)) {
              throw httpError
            }
            transientError = httpError
          }

          lastTransientError = transientError
          if (attempt < maxRetries) {
            if (callOptions?.signal?.aborted) {
              throw abortErrorFromSignal(callOptions.signal)
            }
            const backoffMs = retryBaseDelayMs * (attempt + 1)
            if (backoffMs > 0) {
              await sleep(backoffMs, callOptions?.signal)
            }
          }
        }

        if (!response) {
          consecutiveFailures += 1
          if (consecutiveFailures >= circuitBreakerThreshold) {
            circuitOpenUntilMs = now() + circuitBreakerCooldownMs
          }
          throw lastTransientError ?? new Error('Open Food Facts search failed')
        }
      } finally {
        if (isHalfOpenProbe) {
          halfOpenProbeInFlight = false
        }
      }

      const json = (await response.json()) as OpenFoodFactsSearchResponse
      const products = Array.isArray(json.products) ? json.products : []

      const seenUrls = new Set<string>()
      const matched: EnrichmentCandidateRef[] = []
      const unverifiedOrUnbranded: EnrichmentCandidateRef[] = []
      let filteredMismatches = 0

      for (const item of products) {
        if (!item || typeof item !== 'object') continue
        const rec = item as OpenFoodFactsProductRecord
        const imageUrls = [rec.image_front_url, rec.image_url].filter(isValidHttpsImageUrl)
        if (imageUrls.length === 0) continue

        const rawBrands = typeof rec.brands === 'string' ? rec.brands : null
        const rawTags = Array.isArray(rec.brands_tags)
          ? rec.brands_tags.filter((tag): tag is string => typeof tag === 'string')
          : undefined
        const parity = classifyBrandParity(product.brand, rawBrands, rawTags)

        if (product.brand !== null && parity.brandMatchStatus === 'mismatch') {
          filteredMismatches += 1
          continue
        }

        const primaryUrl = imageUrls[0]!
        if (seenUrls.has(primaryUrl)) continue
        seenUrls.add(primaryUrl)

        const candidate: EnrichmentCandidateRef = {
          source: 'open_food_facts',
          sourceUrl: primaryUrl,
          attribution: OPEN_FOOD_FACTS_ATTRIBUTION,
          imageKind: parity.imageKind,
          brandMatchStatus: parity.brandMatchStatus,
          sourceBrand: parity.sourceBrand,
        }

        if (parity.brandMatchStatus === 'matched') {
          matched.push(candidate)
        } else {
          unverifiedOrUnbranded.push(candidate)
        }
      }

      // Rank strict brand matches ahead of unverified candidates, bounded to 3.
      const candidates = [...matched, ...unverifiedOrUnbranded].slice(0, maxCandidates)
      return {
        query,
        candidates,
        filteredMismatches,
      }
    },
  }
}
