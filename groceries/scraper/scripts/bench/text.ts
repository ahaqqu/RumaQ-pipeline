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
 * The report's name normaliser for vision agreement: NFKD then drop the
 * combining marks (so accents fold to their base letter instead of splitting
 * the word: `Crème` → `creme`), lower-case, every run of non-alphanumeric
 * characters becomes one space, then whitespace is collapsed and trimmed. This
 * is the ONE normaliser both the pairing and the similarity use — a raw-name
 * comparison reports 0.16–0.29 for models that read the same page almost
 * identically (`AUTAN Botol/spray` vs `AUTAN Borol spray`), which is a metric
 * artefact, not a model difference.
 *
 * Deliberately NOT the pipeline's `normalizeName` (`src/match/normalize.ts`):
 * that one strips unit and size tokens so the production matcher can compare
 * products across pack sizes, which would erase exactly the size drift this
 * agreement metric wants to see. Hence the distinct name.
 *
 * `\p{L}\p{N}` (not `[a-z0-9]`) keeps letters of any script: dropping
 * non-ASCII letters would erase a whole name instead of normalising it.
 * Punctuation (`/`, `.`, `'`, `-`) becomes a space so `50ml/100ml` and
 * `50ml 100ml` normalise to the same text.
 */
export function normalizeAgreementName(name: string | null | undefined): string {
  return String(name ?? '')
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
}

/**
 * Normalised string similarity: `2 * M / (len(a) + len(b))`, where M is the
 * total matched length of the Ratcliff/Obershelp longest-common-block
 * algorithm — Python's `difflib.SequenceMatcher(None, a, b).ratio()` with no
 * junk. Every product name here is far shorter than difflib's 200-element
 * autojunk threshold, so autojunk cannot change the result. The expected values
 * in `text.test.ts` come from the stdlib; the manual analysis that set the
 * vision pairing threshold (0.85) used difflib too, so this rule keeps the
 * report reproducible by anyone with Python installed.
 *
 * Code points, not UTF-16 units, are compared, matching Python's string
 * semantics; the normaliser above removes astral punctuation anyway.
 */
export function stringSimilarity(left: string, right: string): number {
  const a = [...left]
  const b = [...right]
  const total = a.length + b.length
  if (total === 0) return 1
  return (2 * matchedLength(a, b)) / total
}

/** Total length of the longest-common-block decomposition (difflib's M). */
function matchedLength(a: readonly string[], b: readonly string[]): number {
  const positions = new Map<string, number[]>()
  for (let j = 0; j < b.length; j++) {
    const bucket = positions.get(b[j]!)
    if (bucket === undefined) positions.set(b[j]!, [j])
    else bucket.push(j)
  }
  let matched = 0
  // get_matching_blocks(): partition the unmatched prefixes/suffixes around
  // each longest match. The sum is order-independent; only the total matters
  // to the ratio, so no block sort/merge is needed.
  const queue: [number, number, number, number][] = [[0, a.length, 0, b.length]]
  while (queue.length > 0) {
    const [alo, ahi, blo, bhi] = queue.pop()!
    const [i, j, size] = longestMatch(a, b, positions, alo, ahi, blo, bhi)
    if (size === 0) continue
    matched += size
    if (alo < i && blo < j) queue.push([alo, i, blo, j])
    if (i + size < ahi && j + size < bhi) queue.push([i + size, ahi, j + size, bhi])
  }
  return matched
}

/**
 * find_longest_match() from difflib, without junk: a DP over the b-position
 * index, then extend backwards/forwards. The extension loops are no-ops when
 * nothing is junk, but they are kept so the arithmetic stays difflib's.
 */
function longestMatch(
  a: readonly string[],
  b: readonly string[],
  positions: ReadonlyMap<string, readonly number[]>,
  alo: number,
  ahi: number,
  blo: number,
  bhi: number
): [number, number, number] {
  let bestI = alo
  let bestJ = blo
  let bestSize = 0
  let previous = new Map<number, number>()
  for (let i = alo; i < ahi; i++) {
    const current = new Map<number, number>()
    for (const j of positions.get(a[i]!) ?? []) {
      if (j < blo) continue
      if (j >= bhi) break
      const size = (previous.get(j - 1) ?? 0) + 1
      current.set(j, size)
      if (size > bestSize) {
        bestI = i - size + 1
        bestJ = j - size + 1
        bestSize = size
      }
    }
    previous = current
  }
  while (bestI > alo && bestJ > blo && a[bestI - 1] === b[bestJ - 1]) {
    bestI -= 1
    bestJ -= 1
    bestSize += 1
  }
  while (
    bestI + bestSize < ahi &&
    bestJ + bestSize < bhi &&
    a[bestI + bestSize] === b[bestJ + bestSize]
  ) {
    bestSize += 1
  }
  return [bestI, bestJ, bestSize]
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
