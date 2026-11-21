// Multi-variant naming normalizer (docs/plan/multivariant-naming.md, issue
// #21 step 4): the Option A derivation rules — canonical name, mined brand,
// keyed unit and the v2 product key — as pure functions over one raw variant
// sighting `(rawName, rawBrand, rawUnit)`.
//
// Fifteen rules in four stages (spec §2): stage A normalizes one sighting's
// text (A1 sight-normalization, A2 noise strip, A3 abbreviation/OCR fold),
// stage B classifies its tokens (B1 size extraction, B2 packaging, B3 brand
// mining, B4 residual), stage C adjudicates the merge class (C1 canonical
// assembly, C2 size display, C3 single-signature attribution, C4 brand-prefix
// promotion, C5 cross-key consolidation), stage D derives the key (D1
// composition, D2 keyed-unit segment, D3 fallbacks).
//
// Order: each rule consumes the output of the previous ones and the first
// rule that resolves a token owns it. One documented sequencing note — B1's
// size readers "consume the A1-normalized text" (spec, rule B1), so size
// extraction runs directly on the A1 text (before the A2/A3 token strips):
// `karton isi : 24` must still read "isi 24" through the canonical parser,
// and `isi` is in the battery's STOPWORDS the A2 strip shares. The size tuple
// always comes from the shipped parsers (`sizeEvidenceOf` / the raw third
// state) — the normalizer never invents a size — and the strip pass only
// removes the size-shaped tokens the residual must not carry.
//
// This phase wires NOTHING: no call site in pipeline.ts / payload.ts changes,
// the live keys tonight are untouched, and the gates are not re-wired (spec
// §5 composition — the battery runs before any attach/verifier exactly as
// shipped). The exported functions are the seam the migration phase (step 5)
// will call: derive (`deriveSighting`) → adjudicate a class
// (`adjudicateClass`) → propose consolidation (`consolidate`); the vocabulary
// maps of spec §3 are exported constants so the review flow can extend them
// in one place.
//
// The §1.4 do-not-guess rule is structural: a rule that cannot fire leaves
// the tokens verbatim and adds a review note — it never invents a value. The
// 13 UNCERTAIN rows derive distinct keys (spec §6.3) and nothing here merges
// them; aliases are proposals for admin approval, never auto-applied.

import { createHash } from 'node:crypto'

import {
  FAMILY_MARKERS,
  PACKAGING_CLASSES,
  STOPWORDS,
  type BrandVocabulary,
} from '../match/gates.js'
import { MASS_VOLUME_UNIT_TABLE } from '../units/parse.js'
import {
  hasFractionalSize,
  sizeEvidenceOf,
  type SizeTuple,
  type UnitType,
} from '../match/normalize.js'
import { rawSizeEvidenceOf } from '../match/raw-size.js'
import { INGEST_ITEM_CAPS, clampToCodePoint, makeProductKey } from '../publish/payload.js'

// ---------------------------------------------------------------------------
// §3 — the admin-owned vocabularies (closed maps, seeded once, extended only
// through review outcomes; the shared seeds are imported, never re-maintained)
// ---------------------------------------------------------------------------

/**
 * Brand tokens that live only in listing names (the step-1 research's mined
 * yogya houseware prefixes). B3's known-brand set = the runtime
 * `buildBrandVocabulary` sources PLUS this seed PLUS the alias forms below.
 * Closed and admin-owned: review approvals extend it, nothing here derives a
 * new brand spelling on its own.
 */
export const MINED_BRAND_SEED: ReadonlySet<string> = new Set([
  'psd',
  'tbj',
  'sk',
  'smt',
  'znt',
  'kenmaster',
  'moriihome',
  'solid',
  'tos tos',
  'wiggle',
  'technoplast',
  'colorfun',
  'fancy',
  'rolinson',
  'kenm',
  'ats',
  'aica',
  'kuda terbang',
  'chalmer',
])

/**
 * Brand-alias forms (spec B3): `DK = Dua Kelinci`, and the same brand in
 * either token order (`Kara Sun` / `Sun Kara`). Keys are normalized alias
 * spellings, values the canonical mined form; a sighting whose name carries
 * either spelling mines the VALUE.
 */
export const BRAND_ALIAS_FORMS: Readonly<Record<string, string>> = {
  dk: 'dua kelinci',
  'sun kara': 'kara sun',
}

/**
 * A3 — abbreviation + attested-OCR fold map. Two seed sections: unit
 * spellings (`gr/gram→g`, `ltr/liter/lt→l`) and packaging abbreviations whose
 * targets are ALREADY `PACKAGING_CLASSES` tokens (`pch→pouch`, `pck→pack`,
 * `btl→botol`); then the OCR/token folds step 1 attested (`kadu→kaldu`,
 * `harumanis→harum manis`, `20ch→20cm` — display-only for identity, `cm`
 * parses nowhere; `rrc/rrt→prc` on produce) plus the product-word
 * abbreviations (`krp→kerupuk`, `shp→shampoo`, `makan→makanan`,
 * `pg→pasta gigi`).
 *
 * Deliberately NOT in the map (grammar collisions — spec A3, do-not-guess):
 * `klg` is KILOGRAM in the shipped grammar (`units/parse.ts`,
 * `raw-size.ts`, three gates.ts treatments) — folding it to `kaleng` would
 * destroy mass. `btg` is batang/stick (`raw-size.ts`) — folding it to
 * `botol` would turn stick counts into bottles. `tpk` stays unfolded so B2
 * can classify it `tetrapak`. An attested KLG-as-kaleng listing (research row
 * #115) therefore cannot derive — gap row, review surface.
 */
export const ABBREV_FOLD_MAP: Readonly<Record<string, string>> = {
  // unit spellings
  gr: 'g',
  gram: 'g',
  ltr: 'l',
  liter: 'l',
  lt: 'l',
  // packaging abbreviations → PACKAGING_CLASSES tokens
  pch: 'pouch',
  pck: 'pack',
  btl: 'botol',
  // product-word abbreviations
  krp: 'kerupuk',
  shp: 'shampoo',
  makan: 'makanan',
  pg: 'pasta gigi',
  // attested OCR folds
  kadu: 'kaldu',
  harumanis: 'harum manis',
  '20ch': '20cm',
  rrc: 'prc',
  rrt: 'prc',
}

/**
 * A2 — retailer/listing noise strip. The battery's STOPWORDS/FAMILY_MARKERS
 * are the shared source for the overlapping words (one vocabulary, never
 * re-maintained — spec §3); the attested noise adds the category tags and
 * listing jargon the research caught (`FROZEN`, `RTD`, `PE`, `pohon`, `new`)
 * plus the multi-token phrases. A stripped family marker does NOT merge the
 * sighting anywhere by itself — the class adjudication (C3/C4) decides.
 * Unknown tokens are never stripped (closed list).
 */
export const NOISE_PHRASES: ReadonlyArray<readonly string[]> = [
  ['astro', 'goods'],
  ['semua', 'varian'],
  ['all', 'variant'],
  ['jenis', 'tertentu'],
  ['selected', 'item'],
]

export const NOISE_TOKENS: ReadonlySet<string> = new Set([
  ...STOPWORDS,
  ...FAMILY_MARKERS,
  'frozen',
  'rtd',
  'pe',
  'pohon',
  'new',
])

/**
 * B2 — packaging classes: the battery's `PACKAGING_CLASSES` map verbatim (the
 * single source, shared with the `pack`/`form` rules) extended with the
 * spec's one attested addition (`toples: 'jar'`). Promoting `toples` INTO the
 * battery's own map changes gate behavior (§3: owner approval) and rides the
 * migration phase — tonight the battery is untouched, so the extension is
 * normalizer-side and pinned by the composition fixtures.
 */
export const PACKAGING_CLASSES_EXTENDED: Readonly<Record<string, string>> = {
  ...PACKAGING_CLASSES,
  toples: 'jar',
}

/** The packaging class union — one class per token in the extended map. */
export type PackagingClass = string

/**
 * D2 — the approved closed class→key-word map (OQ1). The keyed-unit segment's
 * packaging tail ALWAYS comes from this table, never from the raw token, so
 * `pck`, `pack`, `bks` and `bungkus` all key as `pack` and `box`, `kotak` and
 * `karton` all key as `kotak`.
 */
export const PACKAGING_KEY_WORDS: Readonly<Record<string, string>> = {
  bag: 'pack',
  bottle: 'botol',
  can: 'kaleng',
  carton: 'kotak',
  pouch: 'pouch',
  sachet: 'sachet',
  tetrapak: 'tepak',
  tub: 'tub',
  jar: 'toples',
}

// ---------------------------------------------------------------------------
// Stage A1 — sight normalization
// ---------------------------------------------------------------------------

// Unit spellings whose glue onto a number must split before anything else
// reads the stream (`58.5gr` → `58.5` + `gr`, never `58` + `5gr`; spec A1's
// decimal-safe tokenization). Built from the canonical grammar's exported
// mass/volume table plus the count/count-token spellings the shipped parsers
// read; a spelling missing here stays glued verbatim (closed map — an unknown
// glue is never split by guess). Removing a size token is cosmetic only: the
// size TUPLE always comes from the parsers, never from this list.
const GLUE_UNIT_SPELLINGS: readonly string[] = Object.freeze(
  [
    ...Object.keys(MASS_VOLUME_UNIT_TABLE),
    'pcs',
    'pc',
    'buah',
    'btg',
    'batang',
    'sheets',
    'sheet',
    'lembar',
    'butir',
    'dus',
    'sachet',
    'renceng',
    'karton',
    'pack',
    's',
  ].sort((a, b) => b.length - a.length)
)

const GLUE_UNIT_RE = new RegExp(`(\\d)(${GLUE_UNIT_SPELLINGS.join('|')})\\b`, 'g')

/**
 * A1 — lowercase, accent-strip, punctuation → space with the decimal-safe
 * rule (a `.`/`,`/`-`/`/` between two digits is NOT a split boundary: `58.5`,
 * `1,5`, `450-550`, `650/600` survive; `Shinzu'i`, `Fun&Fresh`, `RRC/RRT`
 * split), `N×M` pack separators spaced, and number+unit glue split. Output is
 * the normalized text every later stage reads.
 */
export function sightNormalize(rawName: string): string {
  let n = rawName.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '')
  // "24x330ml" → "24 x 330 ml" — the pack separator is a glyph, not a letter.
  n = n.replace(/(\d)\s*[x×]\s*(\d)/g, '$1 x $2')
  // Decimal-safe punctuation: [.,/-] between digits stays, otherwise splits.
  n = n.replace(/(?<!\d)[.,/-]|[.,/-](?!\d)/gu, ' ')
  n = n.replace(/[^\p{L}\p{N}_\s.,/-]/gu, ' ')
  n = n.replace(/\s+/g, ' ').trim()
  n = n.replace(GLUE_UNIT_RE, '$1 $2')
  return n
}

// ---------------------------------------------------------------------------
// Stage A2 — noise strip; Stage A3 — abbreviation/OCR fold
// ---------------------------------------------------------------------------

/** A2 — strip the closed noise list; unknown tokens are never stripped. */
export function stripNoise(tokens: readonly string[]): string[] {
  const out: string[] = []
  let i = 0
  outer: while (i < tokens.length) {
    // Longest phrase first so "jenis tertentu" never leaves "tertentu".
    for (const phrase of NOISE_PHRASES) {
      if (phrase.length > 1 && tokens.length - i >= phrase.length) {
        let matched = true
        for (let j = 0; j < phrase.length; j++) {
          if (tokens[i + j] !== phrase[j]) {
            matched = false
            break
          }
        }
        if (matched) {
          i += phrase.length
          continue outer
        }
      }
    }
    if (NOISE_TOKENS.has(tokens[i]!)) {
      i += 1
      continue
    }
    out.push(tokens[i]!)
    i += 1
  }
  return out
}

/**
 * A3 — fold the closed abbreviation/OCR map. Multi-word targets (`pasta
 * gigi`, `harum manis`) expand in place; a fold output equal to the
 * previously pushed fold output collapses (`RRC/RRT` is ONE origin mention,
 * not `prc prc`). Unattested artifacts stay verbatim (review extends the
 * map); the grammar-collision tokens (`klg`, `btg`, `tpk`) are not keys of
 * the map and can never fold.
 */
export function foldAbbreviations(tokens: readonly string[]): string[] {
  const out: string[] = []
  for (const token of tokens) {
    const fold = ABBREV_FOLD_MAP[token]
    if (fold === undefined) {
      out.push(token)
      continue
    }
    const parts = fold.split(' ')
    if (parts.length === 1 && out.length > 0 && out[out.length - 1] === parts[0]) continue
    out.push(...parts)
  }
  return out
}

// ---------------------------------------------------------------------------
// Stage B1 — size extraction (the shipped parsers, verbatim)
// ---------------------------------------------------------------------------

// Number literal: integers and one decimal separator (the parsers' own rule).
const NUM = String.raw`\d+(?:[.,]\d+)?`

// The range shape (`450-550 g`, `650/600 g`): bounds kept, never a midpoint.
// Mass/volume units only — count ranges are unattested. Built from the
// exported mass/volume table so the unit grammar keeps one source.
const RANGE_UNIT_ALT = Object.keys(MASS_VOLUME_UNIT_TABLE)
  .sort((a, b) => b.length - a.length)
  .join('|')
const RANGE_RE = new RegExp(
  String.raw`(?<![\d.,])(${NUM})\s*([-/])\s*(${NUM})\s*(${RANGE_UNIT_ALT})\b`,
  'gi'
)

// The size-shaped tokens the residual must not carry, removed leftmost-shape
// first so the richest shape wins ("Pack 24 x 330 ml" is ONE pack identity).
// Order: N x M unit, isi N [unit], pack N, range, plain N unit, N count-token.
const SIZE_UNIT_ALT = Object.keys(MASS_VOLUME_UNIT_TABLE)
  .concat(['pcs', 'pc', 'buah', 'btg', 'batang'])
  .sort((a, b) => b.length - a.length)
  .join('|')
const COUNT_TOKEN_ALT = 'sheets|sheet|lembar|butir|dus|sachet|renceng|karton|pack|s'
const REMOVE_PACK_NX_M_RE = new RegExp(
  String.raw`(?<![\d.,])(${NUM})\s*[x×]\s*(${NUM})\s*(${SIZE_UNIT_ALT})\b`,
  'gi'
)
const REMOVE_ISI_RE = new RegExp(
  String.raw`\bisi\b[\s:.]*(${NUM})(?:\s*(${SIZE_UNIT_ALT}))?\b`,
  'gi'
)
const REMOVE_PACK_N_RE = new RegExp(String.raw`\bpack\b[\s:]*(${NUM})\b`, 'gi')
const REMOVE_RANGE_RE = new RegExp(
  String.raw`(?<![\d.,])(${NUM})\s*[-/]\s*(${NUM})\s*(${SIZE_UNIT_ALT})\b`,
  'gi'
)
const REMOVE_PLAIN_RE = new RegExp(String.raw`(?<![\d.,])(${NUM})\s*(${SIZE_UNIT_ALT})\b`, 'gi')
const REMOVE_COUNT_RE = new RegExp(String.raw`(?<![\d.,])(${NUM})\s*(${COUNT_TOKEN_ALT})\b`, 'gi')

/** Display unit + scale for one base-unit family (spec C2's switch at 1000). */
function displayUnitOf(type: UnitType, baseValue: number): { unit: string; divisor: number } {
  if (type === 'weight')
    return baseValue >= 1000 ? { unit: 'kg', divisor: 1000 } : { unit: 'g', divisor: 1 }
  if (type === 'volume')
    return baseValue >= 1000 ? { unit: 'L', divisor: 1000 } : { unit: 'ml', divisor: 1 }
  return { unit: 'pcs', divisor: 1 }
}

/** Integer-clean when integral, decimal kept otherwise ("2 L", "1.05 L"). */
function fmtNumber(value: number): string {
  return String(Number(value.toFixed(6)))
}

/**
 * C2 — the display form of one size tuple. The family switches at 1000 base
 * units (`ml` below → `L` at and above; `g` below → `kg` at and above), which
 * IS the identity normalization: `2 liter` and `2000 ml` display — and key —
 * identically (`2 L`). Multipacks keep the pack identity in the display
 * (`24 x 330 ml`), so the keyed unit still parses to the same tuple. A RANGE
 * tuple renders its bounds in the normalized source shape (`450-550 g`):
 * bounds kept, never a midpoint — the ONE display per tuple, so the solo and
 * class paths key identically and C5's v2Key grouping can see identical
 * derived tuples (thermos B1). The normalized shape is also what keeps
 * `keyedSizeMatches` agreeing: its plain reading takes the TRAILING bound,
 * which equals `perPack` (= max) only in sorted order — an as-written
 * reversed range (`650/600 g` → `650-600-g`) would desync the authority.
 * Null → empty string (no size segment).
 */
export function displaySize(size: SizeTuple | null): string {
  if (size === null) return ''
  if (size.min !== null || size.max !== null) {
    const lo = size.min ?? size.perPack
    const hi = size.max ?? size.perPack
    const unit = displayUnitOf(size.type, hi)
    return `${fmtNumber(lo / unit.divisor)}-${fmtNumber(hi / unit.divisor)} ${unit.unit}`
  }
  const perPack = displayUnitOf(size.type, size.perPack)
  const shown = fmtNumber(size.perPack / perPack.divisor)
  const core =
    size.packCount > 1 ? `${size.packCount} x ${shown} ${perPack.unit}` : `${shown} ${perPack.unit}`
  return core
}

/** Tuple equality for class adjudication: exact base-unit values, no band. */
function sameTuple(a: SizeTuple | null, b: SizeTuple | null): boolean {
  if (a === null || b === null) return a === b
  return (
    a.type === b.type &&
    a.perPack === b.perPack &&
    a.packCount === b.packCount &&
    a.min === b.min &&
    a.max === b.max
  )
}

function tupleKey(size: SizeTuple | null): string {
  if (size === null) return '-'
  return `${size.type}|${size.perPack}|${size.packCount}|${size.min ?? ''}|${size.max ?? ''}`
}

/**
 * B1 — the size evidence of one sighting, from the A1-normalized text. The
 * tuple comes from the shipped parsers verbatim: the canonical
 * `sizeEvidenceOf` (structured unit field first, name fallback), the raw
 * third-state detector (`rawSizeEvidenceOf`), and the range reader for the
 * `450-550 g` / `650/600 g` shapes whose bounds the plain parse drops.
 * Precedence: an `N x M unit` pack identity the canonical parse FLATTENS
 * (`Pack 24 x 330 ml` → `24 pcs`) is read by the raw detector first; then the
 * range; then the canonical parse; then the raw count (`400 s`). A fractional
 * source (`1/2 kg`) is no evidence at all. Null means "no size", never "any
 * size" — a bare number stays an identity token (`111`, `M8`).
 */
export function extractSize(
  rawUnit: string | null | undefined,
  normalized: string
): { tuple: SizeTuple; display: string } | null {
  const carrier = { name: normalized, unit: rawUnit ?? null }

  // The raw pack shape wins when it is richer than the canonical parse (the
  // documented flatten): `Pack 24 x 330 ml` parses canonically as 24 pcs.
  if (
    !hasFractionalSize(normalized) &&
    !(typeof rawUnit === 'string' && hasFractionalSize(rawUnit))
  ) {
    const raw = rawSizeEvidenceOf(carrier)
    if (raw !== null && raw.packCount > 1) {
      const tuple: SizeTuple = {
        type: raw.unit === 'pcs' ? 'count' : raw.unit === 'ml' ? 'volume' : 'weight',
        perPack: raw.perPack,
        packCount: raw.packCount,
        min: null,
        max: null,
      }
      return { tuple, display: displaySize(tuple) }
    }
  }

  // The range shape keeps both bounds (never a midpoint) and displays via
  // displaySize's normalized bounds shape — the ONE display per tuple, so the
  // solo and class paths key identically (thermos B1). The shipped fraction
  // guard cannot tell "1/2 kg" from "650/600 g" (both are digit/digit), and
  // that ambiguity only exists on the SLASH separator: a simple fraction
  // (1/2, 3/4) always carries a one-digit side, while attested quantity
  // ranges never do. So the multi-digit discriminator (>= 10) applies to
  // SLASH shapes only — a HYPHEN range is never fraction-flagged and keeps
  // small bounds ("2-3 kg" is a range, not a misread).
  for (const m of normalized.matchAll(RANGE_RE)) {
    const first = Number.parseFloat(m[1]!.replace(',', '.'))
    const second = Number.parseFloat(m[3]!.replace(',', '.'))
    if (!Number.isFinite(first) || !Number.isFinite(second) || first <= 0 || second <= 0) continue
    if (m[2] === '/' && (first < 10 || second < 10)) continue
    if (/^0\d/.test(m[1]!) || /^0\d/.test(m[3]!)) continue
    const entry = MASS_VOLUME_UNIT_TABLE[m[4]!.toLowerCase()]
    if (entry === undefined) continue
    const lo = Math.min(first, second) * entry.scale
    const hi = Math.max(first, second) * entry.scale
    const tuple: SizeTuple = {
      type: entry.unit === 'g' ? 'weight' : 'volume',
      perPack: hi,
      packCount: 1,
      min: lo,
      max: hi,
    }
    return { tuple, display: displaySize(tuple) }
  }

  // The canonical parse (structured unit field first, then the name).
  const canonical = sizeEvidenceOf(carrier)
  if (canonical !== null) {
    const tuple: SizeTuple = {
      type: canonical.type,
      perPack: canonical.perPack,
      packCount: canonical.packCount,
      min: null,
      max: null,
    }
    return { tuple, display: displaySize(tuple) }
  }

  // The raw third state (`400 s`, `30 butir`, `1 dus`, `10 sachet`).
  if (
    !hasFractionalSize(normalized) &&
    !(typeof rawUnit === 'string' && hasFractionalSize(rawUnit))
  ) {
    const raw = rawSizeEvidenceOf(carrier)
    if (raw !== null) {
      const tuple: SizeTuple = {
        type: raw.unit === 'pcs' ? 'count' : raw.unit === 'ml' ? 'volume' : 'weight',
        perPack: raw.perPack,
        packCount: raw.packCount,
        min: null,
        max: null,
      }
      return { tuple, display: displaySize(tuple) }
    }
  }

  return null
}

/**
 * Remove the size-shaped tokens the residual must not carry. Gated on "did
 * B1 resolve a tuple", NOT on `hasFractionalSize`: the fraction guard flags
 * ANY digit/digit — including the attested range `650/600 g` — and bailing on
 * it leaked the whole range into the residual, putting the size slug into D1
 * segment 1 AND segment 3 (a malformed identity). When B1 resolved nothing
 * (`1/2 kg` — the range reader's fraction discriminator refuses it, the
 * parsers drop it) the tokens stay verbatim: that is "no size", never a
 * guess.
 */
function stripSizeTokens(normalized: string, sizeResolved: boolean): string {
  if (!sizeResolved) return normalized
  let text = normalized.replace(REMOVE_PACK_NX_M_RE, ' ')
  text = text.replace(REMOVE_ISI_RE, ' ')
  text = text.replace(REMOVE_PACK_N_RE, ' ')
  text = text.replace(REMOVE_RANGE_RE, ' ')
  text = text.replace(REMOVE_PLAIN_RE, ' ')
  text = text.replace(REMOVE_COUNT_RE, ' ')
  return text.replace(/\s+/g, ' ').trim()
}

// ---------------------------------------------------------------------------
// Stage B2 — packaging classification
// ---------------------------------------------------------------------------

export interface PackagingReading {
  /** The ONE packaging class of the sighting, or null. */
  packaging: PackagingClass | null
  /** True when the class token was folded OUT into the attribute. */
  foldedOut: boolean
  /** True when ≥2 DISTINCT classes appear — bundle/listing candidate. */
  conflict: boolean
  tokens: string[]
}

/**
 * B2 — fold packaging tokens OUT of the name stream INTO the sighting's
 * packaging attribute, using the extended class map (battery verbatim +
 * `toples`). One class per sighting: a sighting carrying ≥2 DISTINCT classes
 * is a bundle/listing candidate → review, and the tokens stay in the name
 * (do-not-guess). When stripping would leave the name stream empty the token
 * stays in the name (the class is still known — D2 keys it, C1 does not
 * duplicate the tail). A token not in the closed map stays verbatim.
 */
export function classifyPackaging(tokens: readonly string[]): PackagingReading {
  const classes = new Set<string>()
  for (const token of tokens) {
    const cls = PACKAGING_CLASSES_EXTENDED[token]
    if (cls !== undefined) classes.add(cls)
  }
  if (classes.size === 0)
    return { packaging: null, foldedOut: false, conflict: false, tokens: [...tokens] }
  if (classes.size > 1) {
    // Bundle/listing signal — new normalizer-side logic, NOT the shipped
    // sizedSegments counter. The tokens stay; review decides.
    return { packaging: null, foldedOut: false, conflict: true, tokens: [...tokens] }
  }
  const cls = [...classes][0]! as PackagingClass
  const stripped = tokens.filter((token) => PACKAGING_CLASSES_EXTENDED[token] !== cls)
  // B2's fallback: when stripping would leave the name stream EMPTY the token
  // stays in the name (the class is still known — D2 keys it, C1 does not
  // duplicate the tail). The collision risk stays visible to the matcher.
  const foldedOut = stripped.length > 0
  return { packaging: cls, foldedOut, conflict: false, tokens: foldedOut ? stripped : [...tokens] }
}

// ---------------------------------------------------------------------------
// Stage B3 — brand mining (from the raw-name brand position)
// ---------------------------------------------------------------------------

export interface BrandMining {
  /** The mined/field brand in normalized form, or null (unbranded). */
  brand: string | null
  /** ≥2 different known brands — do-not-guess, review. */
  conflict: boolean
  tokens: string[]
}

interface BrandCandidate {
  value: string
  tokens: string[]
}

function normalizeBrandValue(brand: string): string {
  const normalized = brand.toLowerCase().trim()
  return BRAND_ALIAS_FORMS[normalized] ?? normalized
}

function brandCandidates(vocab: BrandVocabulary | undefined): BrandCandidate[] {
  const seen = new Set<string>()
  const candidates: BrandCandidate[] = []
  const add = (value: string, tokens: string[]) => {
    if (value.length === 0) return
    const id = `${value}\u0000${tokens.join(' ')}`
    if (seen.has(id)) return
    seen.add(id)
    candidates.push({ value, tokens })
  }
  const addBrand = (brand: string) => {
    const value = normalizeBrandValue(brand)
    add(value, value.split(' '))
  }
  if (vocab !== undefined) for (const brand of vocab) addBrand(brand)
  for (const brand of MINED_BRAND_SEED) addBrand(brand)
  // The alias SOURCE spellings match too ("DK", "Sun Kara"), mining the
  // canonical VALUE ("dua kelinci", "kara sun"). The source must stay in its
  // RAW spelling here — normalizeBrandValue would map it through the same
  // alias table and the source form would never be matchable.
  for (const [source, target] of Object.entries(BRAND_ALIAS_FORMS)) {
    add(normalizeBrandValue(target), source.toLowerCase().trim().split(' '))
  }
  // Longest first: at one position the longest run wins ("my baby" over a
  // hypothetical 1-token overlap; "sgm eksplor" over "sgm").
  return candidates.sort((a, b) => b.tokens.length - a.tokens.length)
}

/** True when `brand`'s token run is a prefix of `longer`'s (SGM ⊑ SGM Eksplor). */
function isPrefixBrand(brand: string, longer: string): boolean {
  const brandTokens = normalizeBrandValue(brand).split(' ')
  const longerTokens = normalizeBrandValue(longer).split(' ')
  if (brandTokens.length > longerTokens.length) return false
  return brandTokens.every((token, i) => token === longerTokens[i])
}

function multisetEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false
  const counts = new Map<string, number>()
  for (const token of a) counts.set(token, (counts.get(token) ?? 0) + 1)
  for (const token of b) {
    const left = counts.get(token) ?? 0
    if (left === 0) return false
    counts.set(token, left - 1)
  }
  return true
}

/**
 * B3 — the brand is the LEFTMOST known-brand run in the normalized name (the
 * brand position: Indonesian retail listings lead with the manufacturer).
 * Known = the runtime brand vocabulary PLUS the mined seed PLUS the alias
 * forms. At one position the longest run wins; when no order-sensitive run
 * matches, a leading order-insensitive window catches the reordered forms
 * (`Sun Kara` → `kara sun`). Two DIFFERENT known brands in one name →
 * do-not-guess (null + review). A non-null field brand wins over mining only
 * when they agree (exact, or the field is a prefix of the name-borne run —
 * SGM vs SGM Eksplor); on disagreement the mined value is dropped and the
 * conflict is a review item — re-keying must not launder a brand fight. With
 * no name-borne candidate the field brand stands, and its token run is
 * stripped from the name wherever it appears so the canonical never
 * duplicates it.
 */
export function mineBrand(
  tokens: readonly string[],
  rawBrand: string | null | undefined,
  vocab: BrandVocabulary | undefined
): BrandMining {
  const candidates = brandCandidates(vocab)
  const field = typeof rawBrand === 'string' ? normalizeBrandValue(rawBrand) : ''

  // Order-sensitive scan: longest run at each position, non-overlapping.
  const runs: Array<{ value: string; start: number; length: number }> = []
  let i = 0
  while (i < tokens.length) {
    let hit: BrandCandidate | null = null
    for (const candidate of candidates) {
      if (candidate.tokens.length === 0) continue
      if (candidate.tokens.every((token, j) => tokens[i + j] === token)) {
        hit = candidate
        break
      }
    }
    if (hit === null) {
      i += 1
      continue
    }
    runs.push({ value: hit.value, start: i, length: hit.tokens.length })
    i += hit.tokens.length
  }

  const distinct = [...new Set(runs.map((run) => run.value))]

  let mined: string | null = null
  let conflict = false
  let stripped = [...tokens]

  if (distinct.length > 1) {
    conflict = true
    mined = null
  } else if (distinct.length === 1) {
    const run = runs[0]!
    mined = run.value
    stripped = tokens.slice(0, run.start).concat(tokens.slice(run.start + run.length))
  } else {
    // No order-sensitive run: the leading order-insensitive window (Kara Sun
    // / Sun Kara). Longest window first.
    for (const candidate of candidates) {
      if (candidate.tokens.length < 2) continue
      if (multisetEqual(tokens.slice(0, candidate.tokens.length), candidate.tokens)) {
        mined = candidate.value
        stripped = tokens.slice(candidate.tokens.length)
        break
      }
    }
  }

  if (field.length > 0) {
    if (mined !== null) {
      // Agreement: exact, or one form is a prefix of the other (SGM ⊑
      // SGM Eksplor — the research's field-variant pair is the same brand).
      // The richer (longer) form carries the attribute.
      if (mined === field || isPrefixBrand(field, mined) || isPrefixBrand(mined, field)) {
        const richer =
          mined === field
            ? mined
            : field.split(' ').length > mined.split(' ').length
              ? field
              : mined
        return { brand: richer, conflict: false, tokens: stripped }
      }
      // Field vs name-borne disagreement: the battery's brand rule refuses
      // the pair at match time; re-keying must not launder it.
      return { brand: null, conflict: true, tokens: stripped }
    }
    if (conflict) return { brand: null, conflict: true, tokens: stripped }
    // Field brand with no name-borne candidate: strip its run so the
    // canonical carries it once, wherever the listing spelled it.
    const fieldTokens = field.split(' ')
    for (let start = 0; start + fieldTokens.length <= stripped.length; start++) {
      if (fieldTokens.every((token, j) => stripped[start + j] === token)) {
        return {
          brand: field,
          conflict: false,
          tokens: stripped.slice(0, start).concat(stripped.slice(start + fieldTokens.length)),
        }
      }
    }
    return { brand: field, conflict: false, tokens: stripped }
  }

  return { brand: mined, conflict, tokens: stripped }
}

// ---------------------------------------------------------------------------
// Stage B4 — the residual, and the per-sighting classification
// ---------------------------------------------------------------------------

export interface SightInput {
  rawName: string
  rawBrand?: string | null
  rawUnit?: string | null
}

export interface SightClassification {
  /** The A1-normalized text. */
  normalized: string
  /** B1 — the size tuple, or null (no provable size). */
  size: SizeTuple | null
  /** C2 — the display form of the size ("" when sizeless). */
  sizeDisplay: string
  /** B2 — the packaging class, or null. */
  packaging: PackagingClass | null
  /** B2 — the class token was folded out of the name stream. */
  packagingFoldedOut: boolean
  /** B2 — ≥2 distinct packaging classes on one sighting. */
  packagingConflict: boolean
  /** B3 — the mined/field brand, or null (unbranded or conflicted). */
  brand: string | null
  /** B3 — ≥2 candidate brands, or field-vs-name disagreement. */
  brandConflict: boolean
  /** B4 — the type+variant residual in raw word order (identity). */
  residual: string[]
  /** The §1.4 do-not-guess notes accumulated so far. */
  review: string[]
}

/**
 * Stages A + B over one sighting. Everything is derived from the raw text;
 * nothing is guessed: unknown tokens stay verbatim, conflicts become review
 * notes, and the residual keeps raw word order (B4 — variant tokens are
 * identity; differing variants are different products).
 */
export function classifySighting(input: SightInput, vocab?: BrandVocabulary): SightClassification {
  const normalized = sightNormalize(input.rawName ?? '')
  const review: string[] = []

  const sizeReading = extractSize(input.rawUnit, normalized)
  const afterSize = stripSizeTokens(normalized, sizeReading !== null)
  let tokens = afterSize.split(' ').filter((token) => token.length > 0)

  tokens = stripNoise(tokens)
  tokens = foldAbbreviations(tokens)

  const packagingReading = classifyPackaging(tokens)
  tokens = packagingReading.tokens
  if (packagingReading.conflict) {
    review.push('packaging_conflict: multiple packaging classes on one sighting')
  }

  const brandMining = mineBrand(tokens, input.rawBrand, vocab)
  tokens = brandMining.tokens
  if (brandMining.conflict) review.push('brand_conflict: multiple candidate brands')

  return {
    normalized,
    size: sizeReading === null ? null : sizeReading.tuple,
    sizeDisplay: sizeReading === null ? '' : sizeReading.display,
    packaging: packagingReading.packaging,
    packagingFoldedOut: packagingReading.foldedOut,
    packagingConflict: packagingReading.conflict,
    brand: brandMining.brand,
    brandConflict: brandMining.conflict,
    residual: tokens,
    review,
  }
}

// ---------------------------------------------------------------------------
// Stage C1 + D1/D2/D3 — assembly and the key (per derivation)
// ---------------------------------------------------------------------------

export interface SightDerivation {
  /** The classification stages produced (kept for the review surface). */
  classification: SightClassification
  /** C1 — `{Brand} {Type+Variant} {Size} [{Packaging}]`, title-ish display. */
  canonicalName: string
  /** D1 segment 1 — the canonical minus its {Size} [{Packaging}] tail. */
  nameSegment: string
  /** D2 — slug("{size display} {key word}"); "" = sizeless by identity. */
  keyedUnit: string
  /** D1 — the v2 key, or null when D3 refuses. */
  v2Key: string | null
  /** D3 — the refusal reason, or null. */
  refusal: string | null
}

/** Title-ish display casing: first alpha of each word upper, rest lower. */
function titleWords(value: string): string {
  return value
    .split(' ')
    .filter((word) => word.length > 0)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ')
}

/** makeProductKey's slug, mirrored for the keyed-unit segment (see parity
 * fixture: the composed key is byte-identical to `makeProductKey`'s output). */
function slugValue(value: string): string {
  return value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

/**
 * `clampProductKey`'s hash-suffix cap, mirrored byte-for-byte from
 * publish/payload.ts (there it is private and this phase must not touch that
 * file; the migration can collapse this to the payload-side clamp — the
 * formula is pinned by the D3 fixture against the exported primitives).
 */
function clampKey(key: string): string {
  if (key.length <= INGEST_ITEM_CAPS.productKey) return key
  const suffix = `-${createHash('sha1').update(key).digest('hex').slice(0, 12)}`
  return clampToCodePoint(key, INGEST_ITEM_CAPS.productKey - suffix.length) + suffix
}

/**
 * Assemble one sighting's canonical parts (C1/C2) and key (D1/D2). The
 * packaging tail joins the canonical only when the class token was folded
 * OUT of the name; the keyed unit always carries the class's key word when a
 * class is known (D2's `Toples 500 g` case: the name keeps `Toples`, the key
 * still spells `500-g-toples`).
 */
export function assembleSighting(classification: SightClassification): SightDerivation {
  const { brand, residual, sizeDisplay, packaging, packagingFoldedOut } = classification
  const tail =
    packaging !== null && packagingFoldedOut ? (PACKAGING_KEY_WORDS[packaging] ?? '') : ''
  const canonicalName = [
    brand !== null ? titleWords(brand) : '',
    titleWords(residual.join(' ')),
    sizeDisplay,
    tail,
  ]
    .filter((part) => part.length > 0)
    .join(' ')
  const nameSegment = [brand ?? '', residual.join(' ')].filter((part) => part.length > 0).join(' ')
  const keyedUnit = slugValue(
    [sizeDisplay, packaging !== null ? (PACKAGING_KEY_WORDS[packaging] ?? '') : '']
      .filter((part) => part.length > 0)
      .join(' ')
  )

  if (nameSegment.length === 0) {
    // D3 — a sighting that was all noise/size/packaging: refuse to key,
    // route to review (never publish a `----`-style garbage identity).
    return {
      classification,
      canonicalName,
      nameSegment,
      keyedUnit,
      v2Key: null,
      refusal: 'empty_name_segment',
    }
  }
  return {
    classification,
    canonicalName,
    nameSegment,
    keyedUnit,
    v2Key: clampKey(makeProductKey(nameSegment, brand, keyedUnit)),
    refusal: null,
  }
}

/** One sighting end-to-end: stages A → D (the solo-founding path). */
export function deriveSighting(input: SightInput, vocab?: BrandVocabulary): SightDerivation {
  return assembleSighting(classifySighting(input, vocab))
}

// ---------------------------------------------------------------------------
// Stage C3/C4 — class adjudication (per merge class)
// ---------------------------------------------------------------------------

export type MemberAttribution =
  | 'sized' // carries its own readable size
  | 'attributed' // adopted the class's single signature (C3) / packaging
  | 'sizeless' // nothing to attribute (no signature, or ≥2 → review)

export interface ClassMember {
  input: SightInput
  derivation: SightDerivation
  attribution: MemberAttribution
}

export interface ClassAdjudication {
  /** 'single' — one canonical + one v2 key for the whole class. */
  verdict: 'single' | 'split'
  /** The class canonical when 'single' (assembled from the class tuple). */
  canonical: SightDerivation | null
  members: ClassMember[]
  /** Raw variant names proposed as alias candidates (admin approval only). */
  aliasCandidates: string[]
  /** The §1.4 do-not-guess notes (member + class level). */
  review: string[]
}

function distinctSizes(sizes: SizeTuple[]): SizeTuple[] {
  const out: SizeTuple[] = []
  for (const size of sizes) {
    if (!out.some((seen) => sameTuple(seen, size))) out.push(size)
  }
  return out
}

/**
 * True when `shorter` is an order-preserving subsequence of `longer` whose
 * uncovered tokens are all size-shaped (number-bearing): the C3 merge allows
 * a member to omit the size side of the name (`30cm`, an unreadable length)
 * but never a variant/line word (`putih`, `natural`) — differing variants are
 * different products (B4), and an omitted line word is the §6.2 gap.
 */
function residualOmissionCompatible(
  shorter: readonly string[],
  longer: readonly string[]
): boolean {
  let j = 0
  const uncovered: string[] = []
  for (const token of longer) {
    if (j < shorter.length && shorter[j] === token) j += 1
    else uncovered.push(token)
  }
  if (j < shorter.length) return false
  return uncovered.every((token) => /\d/.test(token))
}

function reclassify(
  classification: SightClassification,
  adopted: { size: SizeTuple | null; packaging: PackagingClass | null }
): SightClassification {
  let residual = classification.residual
  let foldedOut = classification.packagingFoldedOut
  if (
    adopted.packaging !== null &&
    classification.packaging === null &&
    !classification.packagingConflict
  ) {
    // C3's packaging arm: the sighting had no packaging token and the class
    // holds exactly one — adopt it without touching the residual.
    foldedOut = !residual.some((token) => PACKAGING_CLASSES_EXTENDED[token] === adopted.packaging)
  }
  return {
    ...classification,
    size: adopted.size ?? classification.size,
    sizeDisplay: adopted.size === null ? classification.sizeDisplay : displaySize(adopted.size),
    packaging: adopted.packaging ?? classification.packaging,
    packagingFoldedOut: foldedOut,
  }
}

/**
 * C3 + C4 — adjudicate one merge class (a SHOULD-MERGE entry, or a sibling
 * group a split produces) and emit the class canonical + v2 key.
 *
 * C3: a sizeless sighting merges into the class ONLY when the class holds
 * exactly ONE sized signature (canonical parse OR raw third-state evidence —
 * a `20 s` count is a signature, a `cm` length is not); ≥2 signatures → the
 * sighting is not attributable → split/review (the Whiskas/SGM disease). The
 * same single-signature logic covers packaging. C4: when every token except
 * the brand run agrees (size included), the class merges and the canonical
 * carries the brand; the bare forms become alias candidates. Two different
 * brands → split/review (B3's two-candidate rule).
 *
 * The verdict and the canonical are pure functions of the members' derived
 * tuples — the same sightings in any arrival order produce the same class
 * key (spec §9's determinism promise).
 */
export function adjudicateClass(
  inputs: readonly SightInput[],
  vocab?: BrandVocabulary
): ClassAdjudication {
  const review: string[] = []
  const members: ClassMember[] = inputs.map((input) => ({
    input,
    derivation: deriveSighting(input, vocab),
    attribution: 'sized' as MemberAttribution,
  }))

  const usable = members.filter((member) => member.derivation.refusal === null)
  for (const member of members) {
    if (member.derivation.refusal !== null)
      review.push(`${member.derivation.refusal}: all-noise sighting`)
  }

  // C3 — the sized signatures and packaging classes of the class.
  const signatures = distinctSizes(
    usable
      .map((member) => member.derivation.classification.size)
      .filter((size): size is SizeTuple => size !== null)
  )
  const classes = [
    ...new Set(
      usable
        .map((member) => member.derivation.classification.packaging)
        .filter((packaging) => packaging !== null)
    ),
  ]
  const signature = signatures.length === 1 ? signatures[0]! : null
  const packagingClass = classes.length === 1 ? classes[0]! : null
  if (signatures.length > 1) {
    // The Whiskas/SGM disease at class level — every member keeps its own
    // key and review names the variants.
    review.push(`size_unattributable: ${signatures.length} sized signatures in class`)
  }

  for (const member of usable) {
    const cls = member.derivation.classification
    if (cls.size === null) {
      if (signatures.length === 1) {
        member.attribution = 'attributed'
        member.derivation = assembleSighting(
          reclassify(cls, { size: signature, packaging: packagingClass })
        )
      } else {
        member.attribution = 'sizeless'
      }
    } else if (cls.packaging === null && !cls.packagingConflict && classes.length === 1) {
      member.attribution = 'attributed'
      member.derivation = assembleSighting(
        reclassify(cls, { size: cls.size, packaging: packagingClass })
      )
    }
  }

  // The class tuple after attribution: brand (with C4 promotion), residual,
  // size, packaging. Every comparison is on derived values, never arrival
  // order.
  if (usable.length === 0) {
    return { verdict: 'split', canonical: null, members, aliasCandidates: [], review }
  }
  const brands = [...new Set(usable.map((member) => member.derivation.classification.brand))]
  const brandValues = brands.filter((brand) => brand !== null)
  const classBrand =
    brandValues.length === 0 ? null : brandValues.length === 1 ? (brandValues[0] as string) : null
  if (brandValues.length > 1) review.push('brand_conflict: two candidate brands in class')

  const residualLists = usable.map((member) => member.derivation.classification.residual)
  const longest = residualLists.reduce((acc, cur) => (cur.length > acc.length ? cur : acc))
  const sizes = distinctSizes(
    usable
      .map((member) => member.derivation.classification.size)
      .filter((size): size is SizeTuple => size !== null)
  )
  const packagings = new Set(usable.map((member) => member.derivation.classification.packaging))
  const conflicts = usable.some(
    (member) =>
      member.derivation.classification.brandConflict ||
      member.derivation.classification.packagingConflict
  )

  // B4/C3 residual rule: when ONE sized signature exists, a member may omit
  // SIZE-SHAPED tokens only (Hers's unreadable `30cm` rides the sized side —
  // the count signature carries the identity); a variant/line word missing on
  // one side (`putih`, `stroberi`, `natural`) is a different product or the
  // §6.2 gap (do-not-guess). With NO signature the residuals must be EQUAL
  // (#113: two sizeless sightings with a token difference stand apart).
  const residualsCompatible =
    signatures.length === 1
      ? residualLists.every((list) => residualOmissionCompatible(list, longest))
      : residualLists.every((list) => list.length === longest.length)

  const singleShape =
    !conflicts &&
    brandValues.length <= 1 &&
    packagings.size <= 1 &&
    sizes.length <= 1 &&
    residualsCompatible

  if (!singleShape) {
    if (signatures.length === 1 && !residualsCompatible) {
      review.push('variant_residual_difference: one-sided variant/line token')
    } else if (signatures.length === 0) {
      review.push('no_signature_residual_difference: both sightings sizeless (#113 class)')
    }
    return { verdict: 'split', canonical: null, members, aliasCandidates: [], review }
  }

  // C4 — the bare sightings adopt the class brand (their raw names stay as
  // alias candidates; the brand prefix is part of the canonical).
  for (const member of usable) {
    if (member.derivation.classification.brand !== classBrand) {
      member.derivation = assembleSighting(
        reclassify(
          { ...member.derivation.classification, brand: classBrand, brandConflict: false },
          {
            size: member.derivation.classification.size,
            packaging: member.derivation.classification.packaging,
          }
        )
      )
    }
  }

  // The class canonical is assembled from the class TUPLE (never from one
  // member's arrival position): the residual is the longest compatible one
  // (the fullest sighting's words), the size the class signature (or the
  // members' shared sizelessness), the packaging the class's one class.
  const adopted =
    usable.find((member) => member.derivation.classification.size !== null) ?? usable[0]!
  const packagingCls = packagings.size === 1 ? ([...packagings][0] as PackagingClass) : null
  const classClassification: SightClassification = {
    ...adopted.derivation.classification,
    brand: classBrand,
    residual: longest,
    sizeDisplay: displaySize(
      sizes.length === 1 ? sizes[0]! : adopted.derivation.classification.size
    ),
    packaging: packagingCls ?? adopted.derivation.classification.packaging,
    packagingFoldedOut:
      packagingCls === null
        ? adopted.derivation.classification.packagingFoldedOut
        : !longest.some((token) => PACKAGING_CLASSES_EXTENDED[token] === packagingCls),
  }
  const canonical = assembleSighting(classClassification)
  const aliasCandidates = [...new Set(usable.map((member) => member.input.rawName))]
    .filter((name) => name !== canonical.canonicalName)
    .sort((a, b) => a.localeCompare(b))

  return { verdict: 'single', canonical, members, aliasCandidates, review }
}

// ---------------------------------------------------------------------------
// Stage C5 + D3 — cross-key consolidation (proposals, never silent)
// ---------------------------------------------------------------------------

export interface ConsolidationEntry {
  /** The entry's CURRENT (v1) product key. */
  currentKey: string
  /** The entry's adjudication (a 'single' class, or a split class). */
  adjudication: ClassAdjudication
}

export interface ConsolidationProposal {
  v2Key: string | null
  tupleKey: string
  currentKeys: string[]
  /** The losing current keys of a merge proposal (admin approves). */
  aliasKeys: string[]
  verdict: 'keep' | 'merge_proposal' | 'review'
  reason: string | null
}

function classTupleKey(adjudication: ClassAdjudication): string {
  if (adjudication.verdict !== 'single' || adjudication.canonical === null) return ''
  const cls = adjudication.canonical.classification
  return JSON.stringify([
    cls.brand ?? '',
    cls.residual.join(' '),
    tupleKey(cls.size),
    cls.packaging ?? '',
  ])
}

/**
 * C5 — group classes whose DERIVED v2 keys collide and propose consolidation:
 * identical derived tuples merge (loser keys become alias candidates), the
 * unbranded/garbage-name class is refused to review (C5's failure mode — a
 * first-sighting garbage name must not auto-merge), a derived-key COLLISION
 * (different tuples, same slug) is do-not-guess (D3), and unkeyable sightings
 * route to review. Confirmed duplicates merge via the review queue, never
 * silently — every non-keep verdict here is a PROPOSAL for the admin surface
 * (RumaQ#423), and observation re-assignment is backend-owned (OQ8).
 */
export function consolidate(entries: readonly ConsolidationEntry[]): ConsolidationProposal[] {
  interface KeyRecord {
    v2Key: string
    tupleKey: string
    currentKey: string
    brand: string | null
    residualLength: number
  }
  const records: KeyRecord[] = []
  const proposals: ConsolidationProposal[] = []

  for (const entry of entries) {
    if (entry.adjudication.verdict === 'single' && entry.adjudication.canonical?.v2Key) {
      const cls = entry.adjudication.canonical.classification
      records.push({
        v2Key: entry.adjudication.canonical.v2Key,
        tupleKey: classTupleKey(entry.adjudication),
        currentKey: entry.currentKey,
        brand: cls.brand,
        residualLength: cls.residual.length,
      })
      continue
    }
    // Split classes: each solo member founds its own key (a gated pair never
    // keys across a refusal); refusals are unkeyable → review.
    for (const member of entry.adjudication.members) {
      if (member.derivation.refusal !== null) {
        proposals.push({
          v2Key: null,
          tupleKey: '',
          currentKeys: [entry.currentKey],
          aliasKeys: [],
          verdict: 'review',
          reason: member.derivation.refusal,
        })
        continue
      }
      if (member.derivation.v2Key === null) continue
      const cls = member.derivation.classification
      records.push({
        v2Key: member.derivation.v2Key,
        tupleKey: JSON.stringify([
          cls.brand ?? '',
          cls.residual.join(' '),
          tupleKey(cls.size),
          cls.packaging ?? '',
        ]),
        currentKey: entry.currentKey,
        brand: cls.brand,
        residualLength: cls.residual.length,
      })
    }
  }

  const byKey = new Map<string, KeyRecord[]>()
  for (const record of records) {
    const group = byKey.get(record.v2Key)
    if (group) group.push(record)
    else byKey.set(record.v2Key, [record])
  }

  for (const [v2Key, group] of [...byKey.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const currentKeys = [...new Set(group.map((record) => record.currentKey))]
    const tupleKeys = [...new Set(group.map((record) => record.tupleKey))]
    if (group.length === 1) {
      proposals.push({
        v2Key,
        tupleKey: group[0]!.tupleKey,
        currentKeys,
        aliasKeys: [],
        verdict: 'keep',
        reason: null,
      })
      continue
    }
    if (tupleKeys.length > 1) {
      // D3 — two different classes slug to the same key: do-not-guess.
      proposals.push({
        v2Key,
        tupleKey: group[0]!.tupleKey,
        currentKeys,
        aliasKeys: [],
        verdict: 'review',
        reason: 'derived_key_collision',
      })
      continue
    }
    const head = group[0]!
    if (head.brand === null) {
      proposals.push({
        v2Key,
        tupleKey: head.tupleKey,
        currentKeys,
        aliasKeys: [],
        verdict: 'review',
        reason: 'unbranded_generic_identity',
      })
      continue
    }
    if (head.residualLength === 0) {
      proposals.push({
        v2Key,
        tupleKey: head.tupleKey,
        currentKeys,
        aliasKeys: [],
        verdict: 'review',
        reason: 'empty_residual',
      })
      continue
    }
    // C5 — identical derived tuples: the loser keys become alias candidates.
    // The deterministic default winner is the alphabetically-first current
    // key; the admin surface owns the actual decision.
    const sorted = [...currentKeys].sort((a, b) => a.localeCompare(b))
    proposals.push({
      v2Key,
      tupleKey: head.tupleKey,
      currentKeys,
      aliasKeys: sorted.slice(1),
      verdict: 'merge_proposal',
      reason: 'identical_derived_tuple',
    })
  }
  return proposals
}
