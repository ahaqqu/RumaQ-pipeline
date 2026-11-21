// Port of haqita scripts/matching/matcher.py gates 0–5 — each gate is an
// isolated pure function; the orchestrator (matcher.ts) checks the config
// flags before calling. The AI verifier (gate 6) lives in ocr/verify.ts
// because it shares the vision stage's model plumbing.

import {
  canonicalTokens,
  normalizeBrand,
  normalizeName,
  sizeEvidenceCompatible,
  sizeEvidenceOf,
  sizeValuesCompatible,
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
  /**
   * QA-06/QA-10 (2026-11-18 OCR QA, issue #160): the identity-gate battery —
   * pack format, form words, variant tokens, origin codes, name-borne brand
   * families, multi-variant/bundle lists and the size near-miss band — over a
   * matched pair. Conservative by construction (fires on CLEAR mismatches
   * only; calibrated to 0 fires over the committed 82-pair embedding sample);
   * a gated pair never auto-accepts, it routes to review.
   */
  gate7Identity: boolean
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
  gate7Identity: true,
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

// ---------------------------------------------------------------------------
// Identity gates (QA-06/QA-10, 2026-11-18 OCR QA, issue #160)
// ---------------------------------------------------------------------------

// RumaQ additions, not haqita ports. The embedding score cannot gate the QA
// sample's wrong links (0.80–0.96 overlaps correct links at 0.9868), so the
// acceptance decision reads NAME identity directly. Every rule fires on CLEAR
// mismatches only and was calibrated against the committed floor
// (benchmarks/samples/embedding-{items,entries}.json, 82 item→true-entry
// pairs: 0 fires) and the QA report's 26 OCR + 6 catalogue wrong links
// (32/32 fire). The battery runs over the sweep's best candidate BEFORE any
// attach or verifier hold: a gated pair routes to review (reason
// 'identity_gate') and the item resolves onto its own key instead.

/** Why the identity battery refused a pair — the review record's triage class. */
export type IdentityGateRule =
  | 'brand' // raw brand vs canonical brand (field- or name-borne) disagree
  | 'origin' // origin codes (RRT vs RRC) disagree
  | 'pack' // carton/box pack format on one side only
  | 'form' // product form (liquid vs powder) or packaging (pouch vs refill)
  | 'bundle' // raw name is a multi-product list vs a single-product canonical
  | 'variant' // differing content words on BOTH sides (Spicy Wings vs Nugget)
  | 'family' // raw is a variant family ("semua varian") vs a specific variant
  | 'lexicon' // one-sided canonical flavor/color/variant word (Hitam, Lemon)
  | 'qualifier' // identity-bearing qualifier (Special/Gold) on one side only
  | 'size' // sizes differ inside the tolerance band (160 g vs 150 g)

export interface IdentityGateVerdict {
  rule: IdentityGateRule
  /** The offending tokens/values, for the journal line and review triage. */
  detail: string
}

/**
 * Normalized brand strings the gate may treat as identity-bearing: brand
 * fields the pipeline has actually seen (catalog entries, this run's items,
 * the canonical index) plus the store display names. A brand is only a gate
 * signal when it is KNOWN — an unknown token must never act as one.
 */
export type BrandVocabulary = ReadonlySet<string>

/**
 * Collect the brand vocabulary for one match sweep. Empty/null brands are
 * skipped; the set holds normalizeBrand values, so the gate compares
 * normalized forms only.
 */
export function buildBrandVocabulary(
  ...sources: ReadonlyArray<Iterable<string | null | undefined>>
): BrandVocabulary {
  const brands = new Set<string>()
  for (const source of sources) {
    for (const brand of source) {
      const normalized = normalizeBrand(brand)
      if (normalized.length > 0) brands.add(normalized)
    }
  }
  return brands
}

// "Semua varian" / "all variants" — the raw name declares a variant FAMILY.
// A family name never auto-accepts onto a single-variant canonical (task req 2).
// Deliberately only the words the corpus attests AS family list markers
// (review A3): generic product words that merely happen to co-occur —
// "Kacang Mix", "*selected item", "assorted" marketing — are not family
// declarations, and a one-sided difference there belongs to the variant rule.
//
// Exported for the naming normalizer (docs/plan/multivariant-naming.md §3,
// stage A2): the noise stop-list shares these words — one vocabulary, never
// re-maintained. Read-only consumers; the sets themselves never change here.
export const FAMILY_MARKERS: ReadonlySet<string> = new Set([
  'all',
  'semua',
  'variants',
  'varian',
  'jenis',
  'tertentu',
])

// Connector filler that is never identity-bearing. 'per' is unit-pricing
// wording ("per 500 g", "per pack"), not a variant word — and it must not
// read as an origin code either (review A5).
//
// Exported for the naming normalizer (multivariant-naming.md §3, stage A2) —
// same single-vocabulary rule as FAMILY_MARKERS above.
export const STOPWORDS: ReadonlySet<string> = new Set([
  'dan',
  'dengan',
  'untuk',
  'rasa',
  'isi',
  'promo',
  'per',
])

// Identity-bearing qualifiers: present on one side and absent on the other,
// the pair is a different product line (Bimoli Special vs non-Special).
const QUALIFIER_WORDS: ReadonlySet<string> = new Set([
  'special',
  'spesial',
  'gold',
  'platinum',
  'premium',
  'plus',
  'extra',
  'xtra',
])

// Origin codes seen on Indonesian produce (RRT/RRC = China, plus ISO-3-style
// codes). Fired only when BOTH sides carry codes and they differ. No code
// that doubles as a common standalone word ('per' — a unit-pricing word and
// Peru's code, review A5) is listed: the rule keys on exact normalized
// tokens, so a surviving per-unit wording would misfire as `origin`.
const ORIGIN_CODES: ReadonlySet<string> = new Set([
  'rrt',
  'rrc',
  'usa',
  'tha',
  'kor',
  'jpn',
  'chn',
  'vnm',
  'aus',
  'nzl',
  'mys',
  'sgp',
  'egy',
  'tur',
  'irn',
  'chl',
  'zaf',
  'twn',
  'phl',
])

// One-sided canonical tokens that name a variant: colors, scents, flavors and
// the fresh-produce variety words the QA sample shows (SOSRO Hitam, Jeruk
// Lemon, Pear Sweet). Deliberately bounded; a word outside this set never
// fires the one-sided rule (two-sided differences belong to 'variant').
const VARIANT_LEXICON: ReadonlySet<string> = new Set([
  'hitam',
  'merah',
  'putih',
  'hijau',
  'biru',
  'kuning',
  'ungu',
  'pink',
  'lemon',
  'pandan',
  'vanilla',
  'coklat',
  'stroberi',
  'melon',
  'mocha',
  'bluebell',
  'rose',
  'lily',
  'lavender',
  'jasmine',
  'blossom',
  'peach',
  'golden',
  'sweet',
  'jumbo',
  'original',
])

// Product-form words: a liquid is not a powder.
const PRODUCT_FORM_CLASSES: Readonly<Record<string, string>> = {
  liquid: 'liquid',
  cair: 'liquid',
  powder: 'powder',
  bubuk: 'powder',
}

// Packaging-form words: a pouch is not a bag, a bag is not a bottle. One
// class per token; a pair whose classes are disjoint AND both non-empty fires.
//
// `refill` IS the bag class (review A2): Indonesian retail spells the same
// flexible pack `bks`/`bungkus`/`pack`/`pck`/`kantung`/`Refill` depending on
// the listing, and refusing bks-vs-Refill splits real same-product pairs.
// The Proclin wrong-link class still fires — a `pch`/pouch listing vs a
// refill/bag canonical is pouch-vs-bag, a genuinely different pack. Tetra
// Pak singles (`tp`/`tpk`) are their own class, distinct from a `karton`
// multipack: "115ml KTN" vs "115ml TP" is the carton-price-on-single-pack
// wrong link (QA-06 c49cc4ef), not a spelling variance.
//
// Exported for the naming normalizer (multivariant-naming.md §3, stage B2):
// the battery's map is the packaging vocabulary's single source ("the
// battery's PACKAGING_CLASSES verbatim"). The normalizer's attested `toples`
// extension lives on the normalizer side for now — promoting it INTO this
// map changes gate behavior (§3: owner approval) and rides the migration
// phase, not this export.
export const PACKAGING_CLASSES: Readonly<Record<string, string>> = {
  karton: 'carton',
  ktn: 'carton',
  dus: 'carton',
  kotak: 'carton',
  box: 'carton',
  ctn: 'carton',
  carton: 'carton',
  cse: 'carton',
  case: 'carton',
  tpk: 'tetrapak',
  tp: 'tetrapak',
  pch: 'pouch',
  pouch: 'pouch',
  sachet: 'sachet',
  satchet: 'sachet',
  btl: 'bottle',
  botol: 'bottle',
  kaleng: 'can',
  can: 'can',
  tin: 'can',
  tub: 'tub',
  refill: 'bag',
  bag: 'bag',
  kantung: 'bag',
  kantong: 'bag',
  bks: 'bag',
  bungkus: 'bag',
  pack: 'bag',
  pck: 'bag',
}

// The pack rule's carton/box words, derived from the single source above
// (review B1): a multipack container declared on exactly one side is a
// price-basis mismatch (single 600 ml btl vs "KARTON ISI : 24 BTL", per-box
// vs per-unit). The pack rule reads the RAW name — normalizeName strips some
// spellings — while the form rule reads the normalized one; the VOCABULARY
// is shared, never re-maintained. `pck`/`pack` are bag-class and excluded by
// construction: they are symmetric across listings.
const CARTON_RE = new RegExp(
  `\\b(${Object.entries(PACKAGING_CLASSES)
    .filter(([, cls]) => cls === 'carton')
    .map(([token]) => token)
    .join('|')})\\b`,
  'i'
)

// The variant gate strips size tokens itself: normalizeName's UNIT_TOKEN_RE
// misses real spellings the corpus carries ('gr' — "450GR", 'butir', 'dus').
const SIZE_TOKEN_RE =
  /\b\d+(?:[.,]\d+)?\s*(?:[x×]\s*\d+(?:[.,]\d+)?\s*)?(?:kgs?|klg|grms|grs|gr|gram|g|mls|ml|ltr|liter|lt|l|pcs|pc|pack|pck|sachet|satchets|bks|bungkus|botol|btl|kaleng|pch|tub|box|bag|butir|dus|kantung|kantong|sheets?|lembar|s)\b/gi

// A size difference inside the tolerance band is not auto-accepted either
// (Kapal Api 160 g vs 150 g): the tolerance exists for OCR noise, so a
// same-type same-pack pair differing by >= 3% routes to review instead of
// publishing one size under the other size's key.
const SIZE_NEAR_MISS_RATIO = 0.97

/**
 * Variant-content tokens of one name: sizes, packaging words, brand tokens,
 * stop/family words and single letters are removed; what remains must agree
 * across a pair that claims to be the same product.
 */
// Unit-grammar leftovers that survive as standalone tokens when their number
// was stripped or OCR-mangled ("per kg", "600/600+50ml klg"): they are never
// content words.
const JUNK_UNIT_TOKENS: ReadonlySet<string> = new Set([
  'kg',
  'kgs',
  'klg',
  'gr',
  'grs',
  'grms',
  'gram',
  'ml',
  'ltr',
  'lt',
  'liter',
  'pcs',
  'pc',
])

function variantTokens(name: string, brandTokens: ReadonlySet<string>): Set<string> {
  const stripped = normalizeName(name).replace(SIZE_TOKEN_RE, ' ')
  const tokens = new Set<string>()
  for (const token of stripped.split(' ')) {
    if (token.length <= 1) continue
    if (/^\d+$/.test(token)) continue
    if (PACKAGING_CLASSES[token] !== undefined) continue
    if (brandTokens.has(token)) continue
    if (STOPWORDS.has(token)) continue
    if (FAMILY_MARKERS.has(token)) continue
    if (JUNK_UNIT_TOKENS.has(token)) continue
    tokens.add(token)
  }
  return tokens
}

function classesOf(map: Readonly<Record<string, string>>, name: string): Set<string> {
  const classes = new Set<string>()
  for (const token of normalizeName(name).split(' ')) {
    const cls = map[token]
    if (cls !== undefined) classes.add(cls)
  }
  return classes
}

function tokensOf(name: string, set: ReadonlySet<string>): Set<string> {
  const found = new Set<string>()
  for (const token of normalizeName(name).split(' ')) {
    if (set.has(token)) found.add(token)
  }
  return found
}

/**
 * Count the SIZED product segments of a comma/plus/ampersand list
 * ("… 350GR, NUGGET ANIMAL 400GR, KARAAGE 450GR" → 3). A segment counts only
 * when it carries a quantity, so ordinary commas in marketing text never
 * build a phantom list. Returns 0 for a single-segment name.
 */
function sizedSegments(name: string): number {
  const segments = name
    .split(/\s*[+,&]\s*/)
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0)
  if (segments.length <= 1) return 0
  let sized = 0
  for (const segment of segments) {
    if (/\d+\s*(?:kgs?|klg|gr|gram|g|ml|ltr|lt|l|pcs|pc)\b/i.test(segment)) sized++
  }
  return sized
}

/**
 * The brand identity one side carries: the structured brand field when set,
 * else a KNOWN brand that leads the name ("Alfamart Air Mineral …"). Empty
 * string = no known brand.
 */
function brandIdentityOf(
  name: string,
  brand: string | null | undefined,
  vocab: BrandVocabulary
): string {
  const fieldBrand = normalizeBrand(brand)
  if (fieldBrand.length > 0) return fieldBrand
  const nameTokens = normalizeName(name).split(' ')
  for (const candidate of vocab) {
    const brandTokens = candidate.split(' ')
    if (brandTokens.length === 0) continue
    let leading = true
    for (let i = 0; i < brandTokens.length; i++) {
      if (nameTokens[i] !== brandTokens[i]) {
        leading = false
        break
      }
    }
    if (leading) return candidate
  }
  return ''
}

/**
 * The QA-06/QA-10 identity battery over one matched pair. Returns the FIRST
 * rule that fires (the sweep stops at the first refusal) or null when the
 * pair survives — null is the common case: the battery is calibrated to 0
 * fires over the committed 82-pair floor.
 *
 * Order is the triage order (brand/origin/pack/form first — the cheapest and
 * most specific signals — then list shape, variant tokens, qualifiers, and
 * finally the size near-miss band).
 */
export function identityGateVerdict(
  item: MatchableItem,
  entry: MatchableItem,
  cfg: MatchGateConfig,
  vocab: BrandVocabulary
): IdentityGateVerdict | null {
  if (!cfg.gates.gate7Identity) return null
  const raw = item.name ?? ''
  const canonical = entry.name ?? ''
  if (raw.length === 0 || canonical.length === 0) return null

  // Cross-brand: the raw brand (field- or name-borne) vs the canonical
  // brand. Both must be KNOWN — an unknown brand never gates.
  const rawBrand = brandIdentityOf(raw, item.brand, vocab)
  const canonicalBrand = brandIdentityOf(canonical, entry.brand, vocab)
  if (rawBrand.length > 0 && canonicalBrand.length > 0 && rawBrand !== canonicalBrand) {
    return { rule: 'brand', detail: `${rawBrand} != ${canonicalBrand}` }
  }

  // Origin codes.
  const rawOrigins = tokensOf(raw, ORIGIN_CODES)
  const canonicalOrigins = tokensOf(canonical, ORIGIN_CODES)
  if (rawOrigins.size > 0 && canonicalOrigins.size > 0) {
    const shared = [...rawOrigins].some((code) => canonicalOrigins.has(code))
    if (!shared) {
      return {
        rule: 'origin',
        detail: `${[...rawOrigins].join('/')} != ${[...canonicalOrigins].join('/')}`,
      }
    }
  }

  // Pack format: a carton/box container on exactly one side — a single
  // pack must never absorb a multipack's price basis (or vice versa).
  const rawCarton = CARTON_RE.test(raw)
  const canonicalCarton = CARTON_RE.test(canonical)
  if (rawCarton !== canonicalCarton) {
    return {
      rule: 'pack',
      detail: rawCarton ? 'carton on item only' : 'carton on canonical only',
    }
  }

  // Form words: liquid vs powder; pouch vs bag/bottle.
  const rawForm = classesOf(PRODUCT_FORM_CLASSES, raw)
  const canonicalForm = classesOf(PRODUCT_FORM_CLASSES, canonical)
  if (rawForm.size > 0 && canonicalForm.size > 0 && !sharesAnyClass(rawForm, canonicalForm)) {
    return {
      rule: 'form',
      detail: `${[...rawForm].join('/')} vs ${[...canonicalForm].join('/')}`,
    }
  }
  const rawPackaging = classesOf(PACKAGING_CLASSES, raw)
  const canonicalPackaging = classesOf(PACKAGING_CLASSES, canonical)
  if (
    rawPackaging.size > 0 &&
    canonicalPackaging.size > 0 &&
    !sharesAnyClass(rawPackaging, canonicalPackaging)
  ) {
    return {
      rule: 'form',
      detail: `packaging ${[...rawPackaging].join('/')} vs ${[...canonicalPackaging].join('/')}`,
    }
  }

  // Multi-variant/bundle → single: a raw name that is a sized product list
  // ("A 350 g, B 400 g") never auto-accepts onto a single-product canonical.
  if (sizedSegments(raw) >= 2 && sizedSegments(canonical) <= 1) {
    return { rule: 'bundle', detail: `${sizedSegments(raw)} sized segments on item` }
  }

  // Variant tokens.
  const brandTokens = new Set<string>()
  for (const brand of vocab) {
    for (const token of brand.split(' ')) {
      if (token.length > 1) brandTokens.add(token)
    }
  }
  const rawTokens = variantTokens(raw, brandTokens)
  const canonicalTokensSet = variantTokens(canonical, brandTokens)
  const rawOnly = [...rawTokens].filter((token) => !canonicalTokensSet.has(token))
  const canonicalOnly = [...canonicalTokensSet].filter((token) => !rawTokens.has(token))
  if (rawOnly.length > 0 && canonicalOnly.length > 0) {
    return { rule: 'variant', detail: `${rawOnly.join(',')} vs ${canonicalOnly.join(',')}` }
  }
  // Multi-variant family ("semua varian") vs a SPECIFIC variant: the raw name
  // cannot pick ONE variant's identity (task req 2 — provisional, never
  // auto-accept). Deliberately scoped to a single-variant canonical (review
  // A3): a canonical that is itself a sized variant list ("… Lemon 300ml, …
  // Original 300ml") IS the correct resolution for an all-variants row, and
  // the list shape — not a bare comma — is what sizedSegments measures
  // (fixture 77efe4b5's "Ultra Teh Kotak, Lemon 300ml" stays single-variant).
  const rawHasFamily = [...FAMILY_MARKERS].some((marker) =>
    normalizeName(raw).split(' ').includes(marker)
  )
  if (rawHasFamily && canonicalOnly.length > 0 && sizedSegments(canonical) <= 1) {
    return { rule: 'family', detail: `family name vs ${canonicalOnly.join(',')}` }
  }
  // One-sided canonical variant words from the bounded lexicon: the item's
  // name lacks a variant the canonical names (SOSRO Teh Celup vs … Hitam …).
  // Same single-variant scope as the family rule (review A3): a canonical
  // that is itself a sized variant list legitimately names every variant it
  // lists, and a family raw name must resolve it, not gate on it.
  const lexiconOnly = canonicalOnly.filter((token) => VARIANT_LEXICON.has(token))
  if (lexiconOnly.length > 0 && sizedSegments(canonical) <= 1) {
    return { rule: 'lexicon', detail: `canonical variant ${lexiconOnly.join(',')}` }
  }

  // Identity-bearing qualifier on the ITEM side only (Bimoli Special vs the
  // non-Special canonical). Deliberately one-directional: an item WITHOUT the
  // qualifier resolving a qualified entry must not gate — the committed floor
  // auto-matches "Indomie Goreng" onto "Indomie Goreng Spesial" (the entry
  // name is the fuller founding name), and a canonical-side qualifier there
  // would regress it. The raw-qualified direction is the QA-10 class: the
  // printed tile names the qualifier the canonical lacks.
  const rawQualifiers = tokensOf(raw, QUALIFIER_WORDS)
  const canonicalQualifiers = tokensOf(canonical, QUALIFIER_WORDS)
  if (rawQualifiers.size > 0 && canonicalQualifiers.size === 0) {
    return { rule: 'qualifier', detail: `item qualifier ${[...rawQualifiers].join(',')}` }
  }

  // Size near-miss band: same type/pack count, inside the configured
  // tolerance but differing by >= 3% — an OCR-misread-or-different-SKU zone.
  const itemSize = sizeEvidenceOf(item)
  const entrySize = sizeEvidenceOf(entry)
  if (
    itemSize !== null &&
    entrySize !== null &&
    itemSize.type === entrySize.type &&
    itemSize.packCount === entrySize.packCount
  ) {
    const ratio =
      Math.min(itemSize.perPack, entrySize.perPack) / Math.max(itemSize.perPack, entrySize.perPack)
    if (
      ratio < SIZE_NEAR_MISS_RATIO &&
      sizeValuesCompatible(itemSize.perPack, entrySize.perPack, cfg.unitTolerancePct / 100)
    ) {
      return {
        rule: 'size',
        detail: `${itemSize.perPack} vs ${entrySize.perPack} ${itemSize.type}`,
      }
    }
  }

  return null
}

/** True when the two class sets share at least one class — no contradiction. */
function sharesAnyClass(a: Set<string>, b: Set<string>): boolean {
  for (const cls of a) if (b.has(cls)) return true
  return false
}
