// Small pure helpers shared by the samples generator, the task runners and the
// report. No IO, no network: every function here is directly unit-testable.
//
import type { LatencyTotals, UsageRecord, UsageTotals } from './types.js'

// `alnumTokens` is the benchmark's frozen "hard variant" rule: lower-case,
// every non-alphanumeric run becomes a separator, split on whitespace, then
// dedupe (a set). Jaccard on those sets < HARD_JACCARD is the 26-item bucket
// documented in benchmarks/README.md. The pipeline's own `tokenOverlap`
// (src/match/normalize.ts) is deliberately NOT used here: it strips size
// tokens, which makes nearly every observed variant look identical to its
// canonical name — useless as a difficulty signal.

/** Lower-cased alphanumeric tokens, deduped in a set. */
export function alnumTokens(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .split(' ')
      .filter((token) => token.length > 0)
  )
}

/** Jaccard similarity on token sets; two empty sets are identical. */
export function jaccardTokens(left: ReadonlySet<string>, right: ReadonlySet<string>): number {
  if (left.size === 0 && right.size === 0) return 1
  if (left.size === 0 || right.size === 0) return 0
  let intersection = 0
  for (const token of left) if (right.has(token)) intersection++
  return intersection / (left.size + right.size - intersection)
}

/** Variants at or below this similarity are the `hard` bucket (`< 0.7`). */
export const HARD_JACCARD = 0.7

export function isHardVariant(variant: string, canonicalName: string): boolean {
  return jaccardTokens(alnumTokens(variant), alnumTokens(canonicalName)) < HARD_JACCARD
}

/**
 * The report's name join key for vision agreement: lower-cased, whitespace
 * collapsed. Punctuation is kept — two spellings that differ only by a token
 * (`Susu 1 L` vs `Susu 1L`) are the model's difference to report, not to erase.
 */
export function nameKey(name: string | null | undefined): string {
  return String(name ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
}

/**
 * Nearest-rank percentile (the same rule as scripts/decision-bench/report.ts):
 * rank = ceil(p * n), 1-based, clamped. Returns null for an empty list.
 */
export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const rank = Math.ceil(p * sorted.length)
  const index = Math.min(sorted.length - 1, Math.max(0, rank - 1))
  return sorted[index]!
}

/** Round to 6 decimals — enough to distinguish similarities, stable bytes. */
export function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000
}

// ---------------------------------------------------------------------------
// Usage and latency aggregation (shared by both task runners)
// ---------------------------------------------------------------------------
//
// The cost rule is the report's contract, so it lives in ONE place: a call whose
// reply carried no `usage.cost` is counted in `costMissing` and never estimated
// as zero.

/** Sum measured usage; `costMissing` counts replies the provider left unpriced. */
export function usageTotals(records: readonly UsageRecord[]): UsageTotals {
  const totals: UsageTotals = { promptTokens: 0, completionTokens: 0, cost: 0, costMissing: 0 }
  for (const usage of records) {
    totals.promptTokens += usage.promptTokens
    totals.completionTokens += usage.completionTokens
    if (usage.cost === null) totals.costMissing += 1
    else totals.cost += usage.cost
  }
  return totals
}

/** Nearest-rank p50 plus the max; both null for an empty list. */
export function latencyTotals(values: readonly number[]): LatencyTotals {
  return { p50: percentile(values, 0.5), max: values.length === 0 ? null : Math.max(...values) }
}
