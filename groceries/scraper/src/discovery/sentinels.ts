// Fail-closed discovery sentinels (Phase 4 §3.4).
// Uses the vendored kernel vocabulary from @rumaq/contract-v2 so sentinel
// codes can never drift between pipeline and server.

import * as v from 'valibot'
import { discoverySentinelCodeSchema, type DiscoverySentinelCode } from '@rumaq/contract-v2'

export type SuperindoHubSlug = 'katalog-super-hemat' | 'promo-koran'

export const ALL_DISCOVERY_SENTINEL_CODES: readonly DiscoverySentinelCode[] =
  discoverySentinelCodeSchema.options

/** Validate a sentinel code against the kernel contract schema. */
export function assertSentinelCode(code: string): DiscoverySentinelCode {
  return v.parse(discoverySentinelCodeSchema, code)
}

/** Map a tripped sentinel code to the terminal campaign revision state when blocked. */
export function sentinelRevisionTarget(
  code: DiscoverySentinelCode
): 'coverage_failed' | 'review_required' {
  return code === 'validity_ambiguous' ? 'review_required' : 'coverage_failed'
}

export interface DiscoverySentinelOptions {
  code: DiscoverySentinelCode
  message: string
  hubSlug?: SuperindoHubSlug | null
  details?: Record<string, unknown>
  cause?: unknown
}

/**
 * Typed fail-closed error raised when any discovery sentinel trips.
 * Replaces silent truncation (.slice(0, maxPages)) and silent URL drops.
 */
export class DiscoverySentinelError extends Error {
  readonly code: DiscoverySentinelCode
  readonly hubSlug: SuperindoHubSlug | null
  readonly details: Record<string, unknown>

  constructor(options: DiscoverySentinelOptions) {
    super(options.message, options.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = 'DiscoverySentinelError'
    this.code = assertSentinelCode(options.code)
    this.hubSlug = options.hubSlug ?? null
    this.details = options.details ?? {}
  }
}
