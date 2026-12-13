import type {
  BrandMatchStatusWire,
  EvidenceMimeType,
  ImageKindWire,
  ImageSourceWire,
  ProviderCallTelemetry,
  ThinkingLevelWire,
} from '@rumaq/contract-v2'

export const DEFAULT_ENRICHMENT_USER_AGENT =
  'RumaQ-Pipeline/2.0 (https://rumaq.ahaqqu.com; groceries image enrichment)'
export const MAX_IMAGE_ENRICHMENT_CANDIDATES = 3
export const DEFAULT_MAX_IMAGE_GROUNDING_CALLS = 50
export const DEFAULT_OFF_TIMEOUT_MS = 8_000
export const DEFAULT_OFF_MIN_INTERVAL_MS = 1_000
export const DEFAULT_IMAGE_DOWNLOAD_TIMEOUT_MS = 10_000
export const MAX_IMAGE_REDIRECT_HOPS = 3
export const MIN_PRODUCT_IMAGE_DIMENSION = 200
export const MAX_PRODUCT_IMAGE_DIMENSION = 4096
export const MIN_PRODUCT_IMAGE_ASPECT_RATIO = 0.33
export const MAX_PRODUCT_IMAGE_ASPECT_RATIO = 3.0

export interface ImageEnrichmentProductInput {
  name: string
  brand: string | null
  sizeLabel?: string | null
  packLabel?: string | null
  variant?: string | null
}

export interface EnrichmentCandidateRef {
  source: Exclude<ImageSourceWire, 'manual_upload'>
  sourceUrl: string
  attribution: string
  imageKind: ImageKindWire
  brandMatchStatus: BrandMatchStatusWire
  sourceBrand: string | null
}

export interface ValidatedProductImageCandidate extends EnrichmentCandidateRef {
  bytes: Uint8Array
  sha256Hex: string
  mimeType: EvidenceMimeType
  sizeBytes: number
  width: number
  height: number
  finalUrl: string
}

export interface BrandParityClassification {
  imageKind: ImageKindWire
  brandMatchStatus: BrandMatchStatusWire
  sourceBrand: string | null
}

/** Normalize a brand label for deterministic strict-parity comparison. */
export function normalizeBrandToken(raw: string): string {
  return raw
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function compactBrandToken(normalized: string): string {
  return normalized.replace(/\s+/g, '')
}

function singleBrandMatches(expectedRaw: string, candidateRaw: string): boolean {
  const expectedNorm = normalizeBrandToken(expectedRaw)
  const candidateNorm = normalizeBrandToken(candidateRaw)
  if (!expectedNorm || !candidateNorm) return false
  if (expectedNorm === candidateNorm) return true
  if (compactBrandToken(expectedNorm) === compactBrandToken(candidateNorm)) return true

  // Allow whole-token containment when a parent brand & sub-brand appear together
  // (e.g. "Indofood" vs "Indofood Bogasari"), without matching accidental substrings.
  const paddedExpected = ` ${expectedNorm} `
  const paddedCandidate = ` ${candidateNorm} `
  return paddedCandidate.includes(paddedExpected) || paddedExpected.includes(paddedCandidate)
}

/**
 * Splits a raw brand field (such as Open Food Facts `brands: "Bimoli, PT ..."`) into
 * clean non-empty brand entries.
 */
export function extractBrandEntries(
  rawBrands: string | null | undefined,
  tags?: readonly string[]
): string[] {
  const entries: string[] = []
  if (typeof rawBrands === 'string' && rawBrands.trim().length > 0) {
    for (const part of rawBrands.split(',')) {
      const trimmed = part.trim()
      if (trimmed.length > 0) entries.push(trimmed)
    }
  }
  if (entries.length === 0 && Array.isArray(tags)) {
    for (const tag of tags) {
      if (typeof tag !== 'string') continue
      const cleaned = tag
        .replace(/^[a-z]{2}:/, '')
        .replace(/-/g, ' ')
        .trim()
      if (cleaned.length > 0) entries.push(cleaned)
    }
  }
  return entries
}

/**
 * Classifies D2 brand parity and image kind for a candidate image.
 * - Unbranded products (`productBrand === null`) always become `illustrative_placeholder`
 *   with `brandMatchStatus: 'unbranded_illustrative'`.
 * - Branded products (`productBrand !== null`) always have `imageKind: 'exact_packshot'`
 *   and strict brand matching (`'matched' | 'unverified' | 'mismatch'`).
 */
export function classifyBrandParity(
  productBrand: string | null,
  rawSourceBrands: string | null | undefined,
  sourceBrandTags?: readonly string[]
): BrandParityClassification {
  const expected = productBrand?.trim() ?? ''
  const entries = extractBrandEntries(rawSourceBrands, sourceBrandTags)
  const primarySourceBrand = entries[0] ?? null

  if (!expected) {
    return {
      imageKind: 'illustrative_placeholder',
      brandMatchStatus: 'unbranded_illustrative',
      sourceBrand: primarySourceBrand,
    }
  }

  if (entries.length === 0) {
    return {
      imageKind: 'exact_packshot',
      brandMatchStatus: 'unverified',
      sourceBrand: null,
    }
  }

  const matchedEntry = entries.find((entry) => singleBrandMatches(expected, entry))
  if (matchedEntry !== undefined) {
    return {
      imageKind: 'exact_packshot',
      brandMatchStatus: 'matched',
      sourceBrand: matchedEntry,
    }
  }

  return {
    imageKind: 'exact_packshot',
    brandMatchStatus: 'mismatch',
    sourceBrand: primarySourceBrand,
  }
}

export interface GroundingTelemetryRecord {
  model: string
  thinkingLevel?: ThinkingLevelWire
  externalInteractionId: string | null
  providerCall: ProviderCallTelemetry
}
