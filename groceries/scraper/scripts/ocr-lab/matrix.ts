// The call matrix: which pages get which prompt/config/repeat, under a hard
// call budget. Pure and clock-free so the budget arithmetic is unit-tested —
// the lab must never exceed --max-calls by "just one more page".

import type { ConfigKind, PageRef, PromptKind } from './types.js'

export interface MatrixOptions {
  pages: PageRef[]
  repeats: number
  maxCalls: number
  pinnedPages: number
  /**
   * How many times the pinned probe runs over the SAME page sample. 1 (the
   * default) is the old single pinned cell; ≥2 is what makes determinism
   * measurable — the verdict (docs/OCR-LAB-VERDICT.md §2) could not answer
   * "does the pinned config reproduce itself" because no pinned↔pinned
   * duplicate existed. Pairs are `current-pinned-r{n}` when > 1.
   */
  pinnedRepeats?: number
  candidatePages: number
  candidateAvailable: boolean
  candidateSchema: boolean
}

export interface PlannedVariant {
  id: string
  prompt: PromptKind
  config: ConfigKind
  repeat: number
  pages: PageRef[]
}

export interface MatrixPlan {
  variants: PlannedVariant[]
  totalCalls: number
  dropped: string[]
}

/** Evenly spaced picks without importing the sampler (keeps the matrix pure). */
function evenPick<T>(list: readonly T[], count: number): T[] {
  if (count <= 0 || list.length === 0) return []
  if (count >= list.length) return [...list]
  if (count === 1) return [list[Math.floor((list.length - 1) / 2)]!]
  const out: T[] = []
  const seen = new Set<number>()
  for (let i = 0; i < count; i++) {
    let idx = Math.round((i * (list.length - 1)) / (count - 1))
    while (seen.has(idx)) idx = (idx + 1) % list.length
    seen.add(idx)
    out.push(list[idx]!)
  }
  return out
}

/**
 * The pinned probe's variant id for its `repeat`-th sample. One sample keeps
 * the bare `current-pinned` (older run directories and the summary's fixed pair
 * names read it); N ≥ 2 names each sample `current-pinned-r{n}` so the
 * pinned↔pinned determinism pair exists.
 *
 * The id protocol lives HERE: the planner builds it, and the resume reader
 * (`matrixSettingsFrom`), the matrix metadata and the summary parse it through
 * `pinnedRepeatOf` instead of re-encoding the regex — a rename must not have to
 * be found in four modules.
 */
export function pinnedVariantId(repeat: number, repeats: number): string {
  return repeats === 1 ? 'current-pinned' : `current-pinned-r${repeat}`
}

/** The repeat number of a pinned variant id, or null when it is not one. */
export function pinnedRepeatOf(variantId: string): number | null {
  const match = /^current-pinned(?:-r(\d+))?$/.exec(variantId)
  if (!match) return null
  return match[1] ? Number.parseInt(match[1], 10) : 1
}

/** Defensive hard stop: a plan may never exceed the operator's call cap. */
export function assertWithinCallBudget(totalCalls: number, maxCalls: number): void {
  if (!Number.isInteger(totalCalls) || totalCalls < 0) {
    throw new Error(`invalid planned call count: ${totalCalls}`)
  }
  if (!Number.isInteger(maxCalls) || maxCalls < 1) {
    throw new Error(`invalid --max-calls value: ${maxCalls}`)
  }
  if (totalCalls > maxCalls) {
    throw new Error(`planned ${totalCalls} call(s) exceeds the hard cap of ${maxCalls}`)
  }
}

/**
 * Build the matrix and trim it to the budget. Trimming order is deliberate:
 * the repeated current-prompt calls are the consistency baseline and are kept
 * first; then the candidate prompt (the review's primary question); then the
 * secondary pinned probe. A pinned repeat multiplies that probe's cells, so
 * its page count is trimmed (whole pages, shared by every repeat — a
 * per-repeat page subset would break the pinned↔pinned pairing) until the
 * samples fit the remaining budget. Every trim is reported in `dropped` so a
 * run is never silently smaller than requested.
 */
export function planMatrix(options: MatrixOptions): MatrixPlan {
  const pageCount = options.pages.length
  const repeats = Math.max(1, Math.trunc(options.repeats))
  const maxCalls = Math.max(1, Math.trunc(options.maxCalls))
  const fixed = pageCount * repeats
  if (fixed > maxCalls) {
    throw new Error(
      `--max-calls ${maxCalls} cannot cover ${repeats} repeat(s) of ${pageCount} page(s) ` +
        `(${fixed} calls); lower --pages/--repeats or raise --max-calls`
    )
  }
  const dropped: string[] = []
  let budget = maxCalls - fixed

  // Candidate before pinned: at a squeezed budget the prompt-diff probe is
  // worth more to this review than the determinism probe, which is secondary.
  let candidatePages = options.candidateAvailable
    ? Math.max(0, Math.min(options.candidatePages, pageCount))
    : 0
  if (candidatePages > budget) {
    if (candidatePages > 0) dropped.push(`candidate pages ${candidatePages} → ${budget}`)
    candidatePages = budget
  }
  budget -= candidatePages

  const pinnedRepeats = Math.max(1, Math.trunc(options.pinnedRepeats ?? 1))
  let pinnedPages = Math.max(0, Math.min(options.pinnedPages, pageCount))
  const maxPinnedPages = Math.max(0, Math.floor(budget / pinnedRepeats))
  if (pinnedPages > maxPinnedPages) {
    if (pinnedPages > 0) {
      dropped.push(`pinned pages ${pinnedPages} → ${maxPinnedPages} (x${pinnedRepeats} repeat(s))`)
    }
    pinnedPages = maxPinnedPages
  }

  const variants: PlannedVariant[] = []
  for (let repeat = 1; repeat <= repeats; repeat++) {
    variants.push({
      id: `current-r${repeat}`,
      prompt: 'current',
      config: 'default',
      repeat,
      pages: options.pages,
    })
  }
  if (pinnedPages > 0) {
    // One page sample shared by every pinned repeat, so the pinned↔pinned
    // agreement compares like with like.
    const pinnedSample = evenPick(options.pages, pinnedPages)
    for (let repeat = 1; repeat <= pinnedRepeats; repeat++) {
      variants.push({
        id: pinnedVariantId(repeat, pinnedRepeats),
        prompt: 'current',
        config: 'pinned',
        repeat,
        pages: pinnedSample,
      })
    }
  }
  if (candidatePages > 0) {
    variants.push({
      id: 'candidate',
      prompt: 'candidate',
      config: options.candidateSchema ? 'candidate' : 'default',
      repeat: 1,
      pages: evenPick(options.pages, candidatePages),
    })
  }
  return {
    variants,
    totalCalls: variants.reduce((sum, variant) => sum + variant.pages.length, 0),
    dropped,
  }
}
