// Port of haqita scripts/matching/matcher.py gates 0–5 — each gate is an
// isolated pure function; the orchestrator (matcher.ts) checks the config
// flags before calling. The AI verifier (gate 6) lives in ocr/verify.ts
// because it shares the vision stage's model plumbing.

import {
  canonicalTokens,
  normalizeBrand,
  sizeEvidenceCompatible,
  sizeEvidenceOf,
  tokenOverlap,
} from './normalize.js'

export type GateResult = 'skip' | 'pass' | 'match' | 'no_match' | 'ambiguous' | 'review'

/** Structural slice both OCR items and catalog entries satisfy. */
export interface MatchableItem {
  name?: string | null
  brand?: string | null
  unit?: string | null
}

/** Per-gate feature flags — port of haqita config.yaml `consolidation.gates`. */
export interface GateFlags {
  gate0UnitType: boolean
  gate1Brand: boolean
  gate2TokenJaccard: boolean
  gate3ExactMatch: boolean
  gate4Embedding: boolean
  gate5PricePlausibility: boolean
  gate6AiVerifier: boolean
}

/** The consolidation thresholds the gates read (config.ts consolidation). */
export interface MatchThresholds {
  tokenJaccardMin: number
  embeddingAutoMatch: number
  embeddingAmbiguousLow: number
  unitTolerancePct: number
  priceRatioMax: number
}

export interface MatchGateConfig extends MatchThresholds {
  gates: GateFlags
}

const ENABLED_GATES: GateFlags = {
  gate0UnitType: true,
  gate1Brand: true,
  gate2TokenJaccard: true,
  gate3ExactMatch: true,
  gate4Embedding: true,
  gate5PricePlausibility: true,
  gate6AiVerifier: true,
}

/** All gates on — the shape tests build partial overrides from. */
export function allGates(overrides: Partial<GateFlags> = {}): GateFlags {
  return { ...ENABLED_GATES, ...overrides }
}

// ---------------------------------------------------------------------------
// Gate 0 — Unit type pre-filter
// ---------------------------------------------------------------------------

/**
 * Gate 0: Skip if size-evidence types are incompatible (weight vs volume vs
 * count). Evidence comes from the canonical parser and may live in the name
 * (Alfamart), the same primitive gates 3 and 4 use. One side without evidence
 * passes: the later size check, not this pre-filter, rejects one-sided pairs.
 */
export function gate0UnitType(
  a: MatchableItem,
  b: MatchableItem,
  cfg: MatchGateConfig
): GateResult {
  if (!cfg.gates.gate0UnitType) return 'pass'
  const aSize = sizeEvidenceOf(a)
  const bSize = sizeEvidenceOf(b)
  if (aSize !== null && bSize !== null && aSize.type !== bSize.type) return 'skip'
  return 'pass'
}

// ---------------------------------------------------------------------------
// Gate 1 — Brand pre-filter
// ---------------------------------------------------------------------------

/** Gate 1: Skip if normalized brands are known and different. */
export function gate1Brand(a: MatchableItem, b: MatchableItem, cfg: MatchGateConfig): GateResult {
  if (!cfg.gates.gate1Brand) return 'pass'
  const b1 = normalizeBrand(a.brand)
  const b2 = normalizeBrand(b.brand)
  if (b1 && b2 && b1 !== b2) return 'skip'
  return 'pass'
}

// ---------------------------------------------------------------------------
// Gate 2 — Token Jaccard pre-filter
// ---------------------------------------------------------------------------

/** Gate 2: Skip if token Jaccard overlap is below the threshold. */
export function gate2TokenJaccard(
  a: MatchableItem,
  b: MatchableItem,
  cfg: MatchGateConfig
): GateResult {
  if (!cfg.gates.gate2TokenJaccard) return 'pass'
  const score = tokenOverlap(a.name ?? '', b.name ?? '')
  if (score < cfg.tokenJaccardMin) return 'skip'
  return 'pass'
}

// ---------------------------------------------------------------------------
// Gate 3 — Exact token-set match
// ---------------------------------------------------------------------------

/**
 * Gate 3: Match if canonical tokens are equal AND size evidence agrees.
 *
 * Size evidence is the §6.4 tuple — same type, same pack count, per-pack
 * values within tolerance (#135, audit S1: "6 x 200 ml" is not a 1200 ml
 * product) — plus the raw third-state detector (issue #119): a both-sided raw
 * size the canonical parser drops or flattens (`400 s` vs `220 s`, `Pack 24 x
 * 330 ml` vs `Pack 24 x 600 ml`) refuses the match even when the canonical
 * parse says "no evidence" or "same pcs". A pair refused here founds its own
 * key; it never attaches. A one-sided raw token stays compatible — #117's
 * one-sided refusal belongs to the canonical evidence.
 */
export function gate3ExactMatch(
  a: MatchableItem,
  b: MatchableItem,
  cfg: MatchGateConfig
): GateResult {
  if (!cfg.gates.gate3ExactMatch) return 'pass'
  if (setsEqual(canonicalTokens(a.name ?? ''), canonicalTokens(b.name ?? ''))) {
    if (sizeEvidenceCompatible(a, b, cfg.unitTolerancePct / 100)) return 'match'
  }
  return 'pass'
}

// ---------------------------------------------------------------------------
// Gate 4 — Embedding similarity
// ---------------------------------------------------------------------------

/**
 * Gate 4: Embedding similarity. A null score means there is no vector pair to
 * compare: either gate 4 is configured off (an explicit deployment capability —
 * production's allGates() always enables it), or the catalog entry was founded
 * earlier in this same sweep and so missed the embedding batch (gate 3 exact
 * matching still applies to it). A null score is never an embedding failure:
 * the matcher aborts the run before publishing a sweep computed without
 * vectors.
 */
export function gate4Embedding(
  a: MatchableItem,
  b: MatchableItem,
  cfg: MatchGateConfig,
  score: number | null
): GateResult {
  if (!cfg.gates.gate4Embedding) return 'pass'
  if (score === null) return 'pass'
  if (score < cfg.embeddingAmbiguousLow) return 'no_match'

  // One size-compat check for BOTH acceptance bands (#135 + its RC2 scope).
  // The score decides how the pair resolves, never whether the sizes agree:
  // the exact path's tuple gate (same type, same pack count, per-pack values
  // within tolerance, one-sided evidence refused, both-sided raw
  // contradictions refused) applies to the score-based path too. Paid only by
  // pairs at or above the ambiguous floor — the sub-floor band abstains
  // without reading size evidence at all.
  const sizeAgrees = sizeEvidenceCompatible(a, b, cfg.unitTolerancePct / 100)

  if (score >= cfg.embeddingAutoMatch) {
    if (sizeAgrees) return 'match'
    // High similarity cannot overrule a size contradiction, one-sided
    // canonical evidence (issue #108), or a both-sided raw third-state
    // disagreement (issue #119): a sizeless stale entry must not absorb a sized
    // item, and two unreadable/misparsed sizes must not merge because the
    // canonical parse saw nothing or the same pack count. The item founds its
    // own entry instead.
    return 'no_match'
  }
  // The ambiguous band feeds the AI verifier, and a verifier YES (or a null
  // verdict, or gate 6 being disabled) attaches the pair. A pair the size
  // evidence already refuses is therefore split HERE (RC2, issue #135): the
  // production pairs (320 ml kaleng vs 500 ml botol, two Giv variants) were
  // accepted exactly because the verifier saw what the gate should have
  // refused. The verifier judges name/price nuance the tokens miss; it never
  // overrules a size contradiction.
  return sizeAgrees ? 'ambiguous' : 'no_match'
}

// ---------------------------------------------------------------------------
// Gate 5 — Price plausibility check
// ---------------------------------------------------------------------------

/** Gate 5: Flag for review if the per-unit price ratio exceeds the max. */
export function gate5PricePlausibility(
  cfg: MatchGateConfig,
  effectivePriceA: number,
  effectivePriceB: number
): GateResult {
  if (!cfg.gates.gate5PricePlausibility) return 'pass'
  if (effectivePriceA <= 0 || effectivePriceB <= 0) return 'pass'
  const ratio =
    Math.max(effectivePriceA, effectivePriceB) / Math.min(effectivePriceA, effectivePriceB)
  if (ratio > cfg.priceRatioMax) return 'review'
  return 'pass'
}

function setsEqual(a: Set<string>, b: Set<string>): boolean {
  if (a.size !== b.size) return false
  for (const token of a) if (!b.has(token)) return false
  return true
}
