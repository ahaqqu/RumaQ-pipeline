// The LIVE key derivation seam — the naming key switch (the multivariant
// naming spec's migration step, docs/plan/multivariant-naming.md §7.3, issue
// #21): every NEW product's key derives through the naming normalizer's
// stages A–D instead of the raw sighting strings. Solo founding (the local
// matcher, match/matcher.ts) and every item-derived fallback (the payload
// builder, the classifier, the catalog-card same-key grouping) compose their
// keys HERE, so one item can never key differently across those surfaces.
//
// D1 composes `makeProductKey(canonicalName-without-tail, minedBrand,
// keyedUnit)` over the derived attributes — keyed unit `{size} {packaging}`
// with the D2 class→key-word map (OQ1), unbranded canonicals kept and
// name-borne brands mined per OQ2, size normalized through the C2 family
// switch (2 liter ≡ 2000 ml ≡ `2 L`). Matched items keep the registry's own
// key: only the item-derived path switches.
//
// D3's refusal (an all-noise/all-size sighting has an EMPTY name segment) has
// no review queue on the live path — a sighting must still publish somewhere —
// so the fallback is the pre-switch derivation over the raw strings. That is
// the honest degradation: the sighting keys exactly as it did before the
// switch, and the registry (not this module) owns any later merge.
//
// NOTE FOR REVIEWERS (the #744 ordering rule): a v2 key founded here lands in
// the registry as a provisional product; when a merge is later approved in
// the review flow, the registry re-points observations at approval time — so
// alias-candidate approvals must precede/accompany key merges post-rebuild.
// The pipeline never merges keys itself; it only derives and proposes.

import type { BrandVocabulary } from '../match/gates.js'
import { makeProductKey } from '../publish/product-key.js'
import { deriveSighting, type SightInput } from './normalize.js'

/**
 * The item-derived product key of one sighting: stages A–D of the naming
 * normalizer (per-sighting solo path — C3/C4/C5 class adjudication stays the
 * review flow's surface), falling back to the pre-switch raw-string key when
 * the normalizer refuses to key (D3's `empty_name_segment`). `vocab` is the
 * caller's brand vocabulary when one exists (the matcher's per-sweep
 * vocabulary); the vocab-less callers mine from the closed seed lists only —
 * the same input always derives the same key either way.
 */
export function deriveLiveProductKey(input: SightInput, vocab?: BrandVocabulary): string {
  const derived = deriveSighting(input, vocab)
  if (derived.v2Key !== null) return derived.v2Key
  // Unclamped on purpose (#215 review C4) — this branch IS the v1 behaviour:
  // every wire site clamps (the payload builder applies clampProductKey);
  // catalog/review keys were unclamped pre-switch.
  return makeProductKey(input.rawName, input.rawBrand ?? null, input.rawUnit ?? null)
}
