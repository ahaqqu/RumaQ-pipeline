// Shadow-OCR extraction audit (issue #367, phase 1): an env-gated second
// ("shadow") one-shot model call per sampled fresh page, diffed field-by-field
// against the primary extraction to measure per-store agreement. Everything
// here is measurement only — shadow results NEVER enter products, matching,
// or publishing — and every failure is swallowed (sample skipped, log line,
// store never fails). The gate defaults OFF: an unset RUMAQ_OCR_AUDIT makes
// zero shadow calls, byte-for-byte the pre-audit behavior.

import { Effect } from 'effect'

import {
  AUDIT_DISAGREEMENTS_LIMIT,
  AUDIT_DISAGREEMENT_LIMITS,
  type AuditDisagreement,
  type RunAudit,
} from '@rumaq/contract'

import { tokenOverlap } from '../match/normalize.js'
import type { ChatClient, OpenRouterUsage } from '../util/openrouter.js'
import { createOcr, type Ocr } from './vision.js'
import { normalizePromo, parseIdrValue, type RawOcrItem, type ValidatedProduct } from './parse.js'

// ---------------------------------------------------------------------------
// Gate
// ---------------------------------------------------------------------------

/**
 * RUMAQ_OCR_AUDIT (issue #367): `off` (default — zero behavior change, zero
 * cost) | `all` (every fresh page) | `sample:N` (1-in-N fresh pages).
 */
export type AuditGate = { mode: 'off' } | { mode: 'all' } | { mode: 'sample'; every: number }

/**
 * Parse the gate env value. Unset/blank/`off` → off; `all` → all;
 * `sample:N` (N ≥ 1) → sample. Anything else falls back to off — the audit
 * must never turn itself on by accident.
 */
export function parseAuditGate(raw: string | undefined): AuditGate {
  const value = raw?.trim().toLowerCase()
  if (!value || value === 'off') return { mode: 'off' }
  if (value === 'all') return { mode: 'all' }
  const sample = /^sample:(\d+)$/.exec(value)
  if (sample && Number(sample[1]) >= 1) return { mode: 'sample', every: Number(sample[1]) }
  return { mode: 'off' }
}

/**
 * Whether the fresh page at `freshPageIndex` (0-based, per store run) gets a
 * shadow call under the GATE alone. Deterministic positional sampling (first
 * page, then every Nth) so a run is reproducible and testable without a
 * clock. The run-level budget is applied by `takeSample` on top of this.
 */
export function shouldSamplePage(gate: AuditGate, freshPageIndex: number): boolean {
  if (gate.mode === 'off') return false
  if (gate.mode === 'all') return true
  return freshPageIndex % gate.every === 0
}

/**
 * The shadow model for a run: `RUMAQ_OCR_AUDIT_MODEL` when set, else the OCR
 * model itself. A DIFFERENT model is still the point — the diff then measures
 * cross-model agreement rather than run-to-run variance — and with the vision
 * fallback chain retired there is no second rung to borrow automatically, so
 * an operator who wants a cross-model audit names one. The same-model default
 * is a self-consistency check and is recorded honestly in status.json.
 */
export function resolveShadowModel(ocrModel: string, override: string | undefined): string {
  return override?.trim() || ocrModel
}

/**
 * The run-level audit budget (issue #373 review item 3). The #367 audit could
 * spend every sample in one store — 36 of its 42 lifetime samples were
 * Indomaret pages from a single run, and all 36 failed (503 storm), producing
 * zero measurement. The cap is therefore the RUN's, shared evenly across the
 * stores in scope, not a per-store allowance: an all-mode night cannot burn
 * the whole night's audit on the first store's page list.
 */
export interface AuditPlan {
  gate: AuditGate
  shadowModel: string
  /** Run-level cap on shadow samples, all stores together (≥ 1). */
  maxSamples: number
  /** Stores in scope — the divisor for the share re-derived per store. */
  storeCount: number
  /**
   * The running store's allowance, re-derived by `openStoreShare` from what is
   * LEFT and how many stores are left, and seeded at creation with the even
   * floor so a caller that never opens a share cannot exceed it either.
   */
  share: number
  /** Stores that have opened their share so far (they run sequentially). */
  storesStarted: number
  /** Samples already spent this run — mutated by takeSample. */
  consumed: number
}

export function createAuditPlan(input: {
  gate: AuditGate
  shadowModel: string
  maxSamples: number
  storeCount: number
}): AuditPlan {
  const maxSamples = Math.max(1, Math.trunc(input.maxSamples))
  const storeCount = Math.max(1, input.storeCount)
  return {
    gate: input.gate,
    shadowModel: input.shadowModel,
    maxSamples,
    storeCount,
    // Floor, not ceil: ceil shares sum ABOVE the cap (12 samples over 9
    // stores → ceil 2 each = 18), so the tail stores were starved by the
    // run total instead of measured (issue #373 review: the "spread evenly"
    // promise only held when maxSamples divided storeCount exactly).
    share: evenShare(maxSamples, storeCount),
    storesStarted: 0,
    consumed: 0,
  }
}

/**
 * The even floor of one store's share, never 0: a cap smaller than the store
 * count still gives every store one chance, and `takeSample`'s run-total check
 * is what keeps the sum bounded.
 */
function evenShare(remaining: number, storesLeft: number): number {
  return Math.max(1, Math.floor(remaining / Math.max(1, storesLeft)))
}

/**
 * Claim the running store's fair share of what is left, and make it the plan's
 * current share. Called ONCE per store flow when its sampling site comes up
 * (stores run sequentially, so the plan's single `share` slot is the current
 * store's — the same reasoning as `consumed`).
 *
 * Re-deriving from the remaining budget is what makes "spread evenly" true for
 * every store count: a store's share is the floor of what no earlier store
 * spent, so the tail stores keep their slot instead of being starved by the
 * run total (12 samples over 9 stores: 1,1,1,1,1,1,2,2,2 — every store sampled,
 * still 12 spent).
 */
export function openStoreShare(plan: AuditPlan): number {
  plan.storesStarted += 1
  const storesLeft = Math.max(1, plan.storeCount - plan.storesStarted + 1)
  plan.share = evenShare(plan.maxSamples - plan.consumed, storesLeft)
  return plan.share
}

/**
 * Decide whether the fresh page at `freshPageIndex` gets a shadow call, and
 * spend the budget when it does: the gate's positional rule AND this store's
 * share AND the run total. `sampledThisStore` counts ATTEMPTS (a failed
 * sample spends a slot — it cost a call, and the #367 failure storm must not
 * look free). Mutation is deliberate: the plan is the run's one shared
 * counter, and stores run sequentially.
 */
export function takeSample(
  plan: AuditPlan,
  freshPageIndex: number,
  sampledThisStore: number
): boolean {
  if (!shouldSamplePage(plan.gate, freshPageIndex)) return false
  if (sampledThisStore >= plan.share) return false
  if (plan.consumed >= plan.maxSamples) return false
  plan.consumed += 1
  return true
}

// ---------------------------------------------------------------------------
// Shadow call
// ---------------------------------------------------------------------------

export interface ShadowOcrOptions {
  model: string
  storeSlug: string
  apiKey?: string
  client?: ChatClient
  sleep?: (ms: number) => Promise<void>
  log?: (message: string) => void
  /** Usage accounting: a shadow call is a paid OCR call (owner decision). */
  onUsage?: (usage: OpenRouterUsage) => void
}

/**
 * The shadow OCR is a one-shot per PAGE with ONE transient retry (issue #373
 * review item 3): one pinned model id (no fallback — none can advance) and
 * `retries: 1`, so a 503/timeout gets a second chance
 * instead of silently losing the sample — the #367 audit lost 42 of 42
 * samples to transient failures with zero retries. Hard quota and model-gone
 * errors still fail fast inside withQuotaPolicy, and runShadowAudit swallows
 * whatever escapes. It reuses createOcr's machinery so the prompt, client
 * resolution, and error typing have exactly one definition.
 */
export function createShadowOcr(options: ShadowOcrOptions): Ocr {
  return createOcr({
    model: options.model,
    storeSlug: options.storeSlug,
    retries: 1,
    apiKey: options.apiKey,
    client: options.client,
    sleep: options.sleep,
    log: options.log,
    onUsage: options.onUsage,
  })
}

/**
 * Run one shadow call, swallowing EVERY failure into a null sample (a 429,
 * a 503, an unparseable response — the audit is observability and must never
 * fail the store, issue #367). The skip carries a ctx-style log line.
 */
export function runShadowAudit(
  shadow: Ocr,
  storeSlug: string,
  imageBytes: Uint8Array,
  mimeType?: string,
  log?: (message: string) => void
): Effect.Effect<RawOcrItem[] | null> {
  return shadow.ocrImage(imageBytes, mimeType).pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        log?.(
          `[audit] ${storeSlug}: shadow OCR failed — sample skipped: ` +
            `${error instanceof Error ? error.message : String(error)}`
        )
        return null
      })
    )
  )
}

// ---------------------------------------------------------------------------
// Diff + accumulation
// ---------------------------------------------------------------------------

/** Fallback name-match floor (issue #367): token Jaccard ≥ 0.6. */
export const NAME_MATCH_JACCARD_MIN = 0.6

/**
 * The audit's status.json health surface (issue #373 review item 3): the
 * counts the #367 audit swallowed. `sampled` is every shadow ATTEMPT (a failed
 * call is a sample spent — 42 samples / 42 failures must read as 42/42, never
 * as "no data"), `failed` the attempts that returned no items, and `diffs` the
 * TOTAL field disagreements observed (the report's `disagreements` array is
 * capped at the contract limit, so it cannot be used as the count).
 */
export interface AuditHealth {
  sampled: number
  failed: number
  diffs: number
}

/** Per-store running audit state across one run's sampled pages. */
export interface AuditAccumulator {
  sampledPages: number
  /** Shadow ATTEMPTS on this store (successful or failed) — AuditHealth.sampled. */
  attempts: number
  /** Attempts whose shadow call failed after its retry — AuditHealth.failed. */
  failedSamples: number
  /** TOTAL disagreements observed, capped array notwithstanding — AuditHealth.diffs. */
  diffs: number
  /** Primary items seen on sampled pages — the name denominator. */
  primaryItems: number
  /** Primary items that matched a shadow item — name agreement. */
  nameAgree: number
  /** Matched pairs — the price/originalPrice/promo denominator. */
  matchedPairs: number
  priceAgree: number
  originalAgree: number
  promoAgree: number
  disagreements: AuditDisagreement[]
}

export function newAuditAccumulator(): AuditAccumulator {
  return {
    sampledPages: 0,
    attempts: 0,
    failedSamples: 0,
    diffs: 0,
    primaryItems: 0,
    nameAgree: 0,
    matchedPairs: 0,
    priceAgree: 0,
    originalAgree: 0,
    promoAgree: 0,
    disagreements: [],
  }
}

/** The shadow item's comparable shape — prices parsed, promo to presence. */
interface ShadowItem {
  name: string
  price: number | null
  originalPrice: number | null
  promo: string[] | null
}

function toShadowItem(raw: RawOcrItem): ShadowItem {
  const price = parseIdrValue(raw.price)
  const originalPrice = parseIdrValue(raw.originalPrice ?? null)
  return {
    name: String(raw.name ?? '').trim(),
    price: price !== null && price >= 0 ? price : null,
    originalPrice: originalPrice !== null && originalPrice >= 0 ? originalPrice : null,
    promo: normalizePromo(raw.promo),
  }
}

function renderValue(value: number | null): string {
  return value === null ? 'none' : String(value)
}

function renderPromo(promo: string[] | null): string {
  return promo ? promo.join('; ') : 'none'
}

function truncate(disagreement: AuditDisagreement): AuditDisagreement {
  return {
    imageFilename: disagreement.imageFilename.slice(0, AUDIT_DISAGREEMENT_LIMITS.imageFilename),
    field: disagreement.field.slice(0, AUDIT_DISAGREEMENT_LIMITS.field),
    primary: disagreement.primary.slice(0, AUDIT_DISAGREEMENT_LIMITS.primary),
    shadow: disagreement.shadow.slice(0, AUDIT_DISAGREEMENT_LIMITS.shadow),
  }
}

/**
 * Diff one sampled page's primary items against the shadow items, mutating
 * the accumulator. Matching: lower-cased exact name first, then the globally
 * best token-Jaccard ≥ 0.6 partners among the leftovers (strongest claim
 * wins, so an early weak match cannot steal a better one — thermos A1,
 * PR #369). Matched
 * pairs compare price (parsed equality), originalPrice (null-safe equality),
 * and promo PRESENCE (wording differs too freely to diff); unmatched primary
 * items are name disagreements. Promo disagreement lines render the present
 * side's text so the line is actionable.
 */
export function diffOcrItems(
  primary: readonly ValidatedProduct[],
  shadowRaw: readonly RawOcrItem[],
  imageFilename: string,
  acc: AuditAccumulator
): void {
  acc.sampledPages += 1
  const shadow = shadowRaw.map(toShadowItem)
  const taken = new Set<number>()
  const partner = new Map<number, number>()

  // Pass 1 — lower-cased exact name (first unmatched partner wins).
  for (let i = 0; i < primary.length; i++) {
    const name = primary[i]!.name.toLowerCase()
    for (let j = 0; j < shadow.length; j++) {
      if (taken.has(j)) continue
      if (shadow[j]!.name.toLowerCase() === name) {
        partner.set(i, j)
        taken.add(j)
        break
      }
    }
  }
  // Pass 2 — best token-Jaccard ≥ 0.6 among the leftovers, assigned globally
  // best-first (thermos A1, PR #369): a per-primary greedy pass would let an
  // early weak claim (0.6) steal a shadow item a later primary matches far
  // more strongly (0.9), mis-pairing the diff and skewing the percentages.
  // The stable sort keeps first-primary-wins on ties, so unambiguous pages
  // pair exactly as before.
  const candidates: { i: number; j: number; score: number }[] = []
  for (let i = 0; i < primary.length; i++) {
    if (partner.has(i)) continue
    for (let j = 0; j < shadow.length; j++) {
      if (taken.has(j)) continue
      const score = tokenOverlap(primary[i]!.name, shadow[j]!.name)
      if (score >= NAME_MATCH_JACCARD_MIN) candidates.push({ i, j, score })
    }
  }
  candidates.sort((a, b) => b.score - a.score)
  for (const { i, j } of candidates) {
    if (partner.has(i) || taken.has(j)) continue
    partner.set(i, j)
    taken.add(j)
  }

  acc.primaryItems += primary.length
  for (let i = 0; i < primary.length; i++) {
    const j = partner.get(i)
    if (j === undefined) {
      recordDisagreement(acc, {
        imageFilename,
        field: 'name',
        primary: primary[i]!.name,
        shadow: '(no match)',
      })
      continue
    }
    acc.matchedPairs += 1
    acc.nameAgree += 1
    const s = shadow[j]!
    if (primary[i]!.price !== s.price) {
      recordDisagreement(acc, {
        imageFilename,
        field: 'price',
        primary: String(primary[i]!.price),
        shadow: renderValue(s.price),
      })
    } else {
      acc.priceAgree += 1
    }
    if (primary[i]!.originalPrice !== s.originalPrice) {
      recordDisagreement(acc, {
        imageFilename,
        field: 'originalPrice',
        primary: renderValue(primary[i]!.originalPrice),
        shadow: renderValue(s.originalPrice),
      })
    } else {
      acc.originalAgree += 1
    }
    if ((primary[i]!.promo !== null) !== (s.promo !== null)) {
      recordDisagreement(acc, {
        imageFilename,
        field: 'promo',
        primary: renderPromo(primary[i]!.promo),
        shadow: renderPromo(s.promo),
      })
    } else {
      acc.promoAgree += 1
    }
  }
}

/**
 * Record one disagreement (issue #373 review item 3). The TOTAL counter
 * always moves — that is the health block's `diffs`, which must not be
 * truncated by the contract's array cap — while the report-bound array stops
 * at AUDIT_DISAGREEMENTS_LIMIT so a catastrophic page can only crowd out
 * later ones, never blow the schema.
 */
function recordDisagreement(acc: AuditAccumulator, disagreement: AuditDisagreement): void {
  acc.diffs += 1
  if (acc.disagreements.length < AUDIT_DISAGREEMENTS_LIMIT) {
    acc.disagreements.push(truncate(disagreement))
  }
}

/**
 * Fold the accumulator into the report's audit object. A zero denominator
 * (nothing sampled / nothing matched) reports 100 — vacuous agreement, no
 * observed disagreement — with sampledPages carrying the real sample size.
 */
export function summarizeAudit(acc: AuditAccumulator): RunAudit {
  const pct = (agree: number, total: number): number =>
    total === 0 ? 100 : Math.round((agree / total) * 100)
  return {
    sampledPages: acc.sampledPages,
    nameAgreePct: pct(acc.nameAgree, acc.primaryItems),
    priceAgreePct: pct(acc.priceAgree, acc.matchedPairs),
    originalAgreePct: pct(acc.originalAgree, acc.matchedPairs),
    promoAgreePct: pct(acc.promoAgree, acc.matchedPairs),
    disagreements: acc.disagreements.slice(0, AUDIT_DISAGREEMENTS_LIMIT),
  }
}

/**
 * Fold the accumulator into the status.json health surface (issue #373 review
 * item 3): samples attempted, failures, and the total disagreement count. This
 * is the line that makes "42 sampled / 42 failed / 0 diffs" visible instead of
 * indistinguishable from "audit off" (the #367 report simply omitted `audit`).
 */
export function summarizeAuditHealth(acc: AuditAccumulator): AuditHealth {
  return { sampled: acc.attempts, failed: acc.failedSamples, diffs: acc.diffs }
}

/**
 * Record one attempted sample's outcome: a null shadow result (the call failed
 * after its ONE retry) is a counted failure, never a skipped sample; a
 * successful one folds into the field diff. Also increments the attempt
 * counter that spends the run-level sampling budget's slot.
 */
export function recordSample(
  acc: AuditAccumulator,
  outcome: {
    primary: readonly ValidatedProduct[]
    shadowItems: RawOcrItem[] | null
    imageFilename: string
  }
): void {
  acc.attempts += 1
  if (outcome.shadowItems === null) {
    acc.failedSamples += 1
    return
  }
  diffOcrItems(outcome.primary, outcome.shadowItems, outcome.imageFilename, acc)
}
