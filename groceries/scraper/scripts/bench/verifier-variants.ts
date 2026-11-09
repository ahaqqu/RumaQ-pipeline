// The verifier prompt variants — issue #80's price-anchoring probe.
//
// The production prompt prints BOTH brochures' price and store lines. On the
// frozen sample the production arm answered NO on 6 of the 11 self-pair
// controls that carry a price gap, while the decider (which never sees a price)
// answered SAME on every one; all 305 equal-price controls were YES/YES. The
// suspicion is price anchoring, but a missing unit is an equally good
// explanation for the one identity disagreement (Fitmee Beras Porang: no unit
// vs 1 kg), so the suspicion is measured, never assumed.
//
// Three variants of the SAME pre-#80 prompt, over the SAME frozen pairs:
//
//   baseline          the pre-#80 production prompt, unchanged — prices and
//                     stores present, no price instruction. Pinned byte for
//                     byte to the prompt the committed shadow run recorded.
//   price-stripped    the DATA change: the baseline with the store and the Rp
//                     amount removed from both product lines. The template, the
//                     names, the units and every rule line are unchanged.
//   price-instructed  the INSTRUCTION change: the baseline plus ONE line saying
//                     a price difference between stores is expected and must
//                     not affect the identity verdict. Byte-identical to the
//                     shipped v2 template.
//
// The probe is pinned to the PRE-#80 production prompt (v1): the experiment
// measured what the committed shadow run actually sent, and re-deriving the
// baseline from today's template would silently compare against the fix. The
// pinned bytes are checked against the committed run's recorded prompt hash, so
// a typo in the constant fails before any paid call. The two transforms are
// line-level edits on the rendered prompt and fail loudly (BenchError) if the
// pinned template no longer has the shape they are written against.
//
// The probe sample is the same frozen v1 sample the shadow used: the 11 gapped
// self-pair controls + all 28 identity pairs + a 20-pair equal-price control
// sample drawn from the 305 taxonomy self-pairs by a committed seed. Selection
// is deterministic and its ids are recorded in the probe artifact.

import { AI_PRICE_INSTRUCTION } from '../../src/ocr/verify.js'

import { BenchError, sha256, stableJson } from './store.js'
import {
  isSelfPair,
  type VerifierPairData,
  type VerifierSamplePair,
  type VerifierSamples,
} from './verifier-samples.js'

/** The three arms of the price-anchoring probe. */
export const VERIFIER_VARIANTS = ['baseline', 'price-stripped', 'price-instructed'] as const
export type VerifierVariant = (typeof VERIFIER_VARIANTS)[number]

export function isVerifierVariant(value: string): value is VerifierVariant {
  return (VERIFIER_VARIANTS as readonly string[]).includes(value)
}

/**
 * Parse a `--variant` value: a comma-separated list of the three names, in any
 * order. The result keeps the canonical order and has no duplicates, so the
 * artifact is byte-identical for `--variant all` and `--variant
 * baseline,price-stripped,price-instructed`.
 */
export function parseVariantList(value: string): VerifierVariant[] {
  const parts = value
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
  if (parts.length === 0) {
    throw new BenchError(`--variant needs at least one of ${VERIFIER_VARIANTS.join('|')}`)
  }
  if (parts.includes('all')) {
    if (parts.length > 1) throw new BenchError('--variant all cannot be combined with other names')
    return [...VERIFIER_VARIANTS]
  }
  const unknown = parts.filter((part) => !isVerifierVariant(part))
  if (unknown.length > 0) {
    throw new BenchError(
      `--variant must be ${VERIFIER_VARIANTS.join('|')} (or all), got "${unknown.join(', ')}"`
    )
  }
  const wanted = new Set(parts as VerifierVariant[])
  return VERIFIER_VARIANTS.filter((variant) => wanted.has(variant))
}

/**
 * The production verifier prompt as it stood before issue #80 (v1), byte for
 * byte. The probe is defined against THIS text, not the current template: the
 * committed shadow run was measured with it, and #80 shipped the instruction
 * (v2) as a separate change. `PRICE_PROBE_TEMPLATE_HASH` is the `prompt.hash`
 * the committed run file records, so the constant is pinned to evidence.
 */
export const PRICE_PROBE_TEMPLATE = `You are comparing grocery products from two Indonesian supermarket brochures.
Decide if these two listings refer to the SAME physical product.

Product A ({storeA}): "{nameA}" — {unitA} — Rp {priceA}
Product B ({storeB}): "{nameB}" — {unitB} — Rp {priceB}

Rules:
- SAME: same brand, same variant, same (or very close) size
- DIFFERENT: different brand, different variant, OR clearly different size (e.g. 85g vs 250g)
- OCR spelling typos do NOT make products different
- Different pack sizes are DIFFERENT even if per-unit price is similar

Reply with exactly one word: YES or NO`

/** `prompt.hash` in benchmarks/verifier/runs/google-gemini-3-8-flash.json. */
export const PRICE_PROBE_TEMPLATE_HASH =
  'sha256:9ce5ddc4242fc941185c2e4dbe262d5d0ee69d7b5e94f19bd52b7f711b17f235'

/** The pinned template's hash, refusing a hand-edited constant. */
export function priceProbeTemplateHash(): string {
  const actual = `sha256:${sha256(PRICE_PROBE_TEMPLATE)}`
  if (actual !== PRICE_PROBE_TEMPLATE_HASH) {
    throw new BenchError(
      `verifier probe: the pinned pre-#80 prompt hashes to ${actual}, but the committed shadow ` +
        `run records ${PRICE_PROBE_TEMPLATE_HASH}. The probe measures the prompt that run sent; ` +
        "restore the constant rather than re-basing it on today's template."
    )
  }
  return actual
}

/**
 * The one added instruction line; the ONLY difference from the baseline. It is
 * imported from the production module, not retyped, so the probe's
 * `price-instructed` prompt and the shipped v2 template cannot drift apart.
 */
export const PRICE_INSTRUCTION = AI_PRICE_INSTRUCTION

/**
 * A human description of each variant and the exact transform that defines it.
 * `transformHash` hashes `{variant, transform, sourceTemplateHash}`, so a change
 * to the pinned template or to a transform invalidates that variant's identity.
 */
export interface VariantDefinition {
  variant: VerifierVariant
  description: string
  transform: string
  /** The prompt identity recorded in the probe artifact. */
  prompt: { id: string; sourceTemplateHash: string; transformHash: string }
}

const VARIANT_DESCRIPTIONS: Record<VerifierVariant, { description: string; transform: string }> = {
  baseline: {
    description:
      'the pre-#80 production prompt (v1), pinned by the committed shadow run: prices and stores ' +
      'present, no price instruction',
    transform: 'none',
  },
  'price-stripped': {
    description:
      'the pre-#80 production prompt with the store name and the Rp amount removed from both ' +
      'product lines',
    transform:
      'remove " ({store})" and " — Rp {price}" from the two Product lines; keep the names, the ' +
      'units, the rules and the reply line byte-for-byte',
  },
  'price-instructed': {
    description:
      'the pre-#80 production prompt plus one explicit line that a price difference must not ' +
      'change the verdict',
    transform: `insert before the reply line: "${PRICE_INSTRUCTION}"`,
  },
}

/** The variants' definitions, derived from the pinned pre-#80 template's hash. */
export function variantDefinitions(): VariantDefinition[] {
  const sourceTemplateHash = priceProbeTemplateHash()
  return VERIFIER_VARIANTS.map((variant) => {
    const entry = VARIANT_DESCRIPTIONS[variant]
    return {
      variant,
      description: entry.description,
      transform: entry.transform,
      prompt: {
        id: `bench.verifier.variant.${variant}`,
        sourceTemplateHash,
        transformHash: `sha256:${sha256(
          stableJson({
            variant,
            transform: entry.transform,
            sourceTemplateHash,
          })
        )}`,
      },
    }
  })
}

export function variantDefinition(variant: VerifierVariant): VariantDefinition {
  const found = variantDefinitions().find((entry) => entry.variant === variant)
  if (!found) throw new BenchError(`internal: no definition for verifier variant "${variant}"`)
  return found
}

/**
 * The rendered pre-#80 production prompt for a frozen pair. It is the same
 * placeholder substitution `buildVerifyPrompt` performed at v1; the pinned
 * template hash (not this function) is what ties the bytes to the evidence.
 */
export function productionPrompt(pair: VerifierPairData): string {
  return PRICE_PROBE_TEMPLATE.replace('{storeA}', pair.itemStore)
    .replace('{nameA}', pair.itemName)
    .replace('{unitA}', pair.itemUnit ?? '')
    .replace('{priceA}', pair.itemPrice.toLocaleString('en-US'))
    .replace('{storeB}', pair.entryStore)
    .replace('{nameB}', pair.entryName)
    .replace('{unitB}', pair.entryUnit ?? '')
    .replace('{priceB}', pair.entryPrice.toLocaleString('en-US'))
}

/**
 * The rendered Product line the transform edits. The v1 builder emitted
 * `Product A (Store): "Name" — Unit — Rp 1,234`; a missing unit leaves the two
 * separators adjacent, which the `.*?` captures as the empty string.
 */
const PRODUCTION_PRODUCT_LINE = /^Product ([AB]) \([^)]*\): ("[^"]*") — (.*?) — Rp [\d,]+$/u

/** Drop the store and the price from both Product lines of a rendered prompt. */
export function stripPriceAndStore(prompt: string): string {
  let changed = 0
  const lines = prompt.split('\n').map((line) => {
    const match = PRODUCTION_PRODUCT_LINE.exec(line)
    if (match === null) return line
    changed += 1
    const [, label, name, unit] = match
    return unit.length > 0 ? `Product ${label}: ${name} — ${unit}` : `Product ${label}: ${name}`
  })
  if (changed !== 2) {
    throw new BenchError(
      'verifier probe: the rendered prompt no longer has two editable Product lines ' +
        `(found ${changed}); the pinned template changed under the price-stripped variant. ` +
        'Update the variant transform deliberately.'
    )
  }
  return lines.join('\n')
}

/** Insert the one price instruction line before the reply line. */
export function addPriceInstruction(prompt: string): string {
  if (prompt.includes(PRICE_INSTRUCTION)) {
    throw new BenchError(
      'verifier probe: this prompt already carries the price instruction (production prompt v2); ' +
        'the price-instructed variant is defined against the pre-#80 prompt (v1) only.'
    )
  }
  const reply = 'Reply with exactly one word: YES or NO'
  const occurrences = prompt.split(reply).length - 1
  if (occurrences !== 1) {
    throw new BenchError(
      `verifier probe: the reply line "${reply}" appears ${occurrences} time(s) in the pinned ` +
        'prompt, expected exactly 1; the pinned template changed under the price-instructed ' +
        'variant. Update the variant transform deliberately.'
    )
  }
  return prompt.replace(reply, `${PRICE_INSTRUCTION}\n\n${reply}`)
}

/**
 * The exact prompt one variant sends for one pair: `baseline` renders the pinned
 * template, the other two transform its output.
 */
export function variantPrompt(pair: VerifierPairData, variant: VerifierVariant): string {
  const prompt = productionPrompt(pair)
  if (variant === 'baseline') return prompt
  if (variant === 'price-stripped') return stripPriceAndStore(prompt)
  return addPriceInstruction(prompt)
}

// ---------------------------------------------------------------------------
// The probe sample: 11 gapped controls + 28 identity pairs + 20 equal controls
// ---------------------------------------------------------------------------

/** The three groups the probe reports on, in plan order (expensive first). */
export const PROBE_GROUPS = ['gapped-control', 'identity-pair', 'equal-price-control'] as const
export type ProbeGroup = (typeof PROBE_GROUPS)[number]

export function isProbeGroup(value: string): value is ProbeGroup {
  return (PROBE_GROUPS as readonly string[]).includes(value)
}

/** The committed selection seed; changing it re-draws the equal-price sample. */
export const PRICE_ANCHORING_SEED = 'price-anchoring-2026-11-09'

/**
 * The committed probe identity. The file name carries the SNAPSHOT date
 * (2026-11-09), not the run date: the frozen pairs and the seed are the
 * evidence, and re-running later must update the same file in place (with
 * --force) rather than fork a second name.
 */
export const PRICE_ANCHORING_PROBE = {
  key: 'price-anchoring',
  fileName: '2026-11-09-price-anchoring.json',
  noteFileName: '2026-11-09-price-anchoring.md',
  seed: PRICE_ANCHORING_SEED,
  /** The equal-price control sample size (fixed by the issue, not a knob). */
  equalPriceControls: 20,
  expected: { gappedControls: 11, identityPairs: 28, total: 59 },
  rule:
    'gapped-control = self-pair with reason price_ratio (the only 11 controls carrying a price ' +
    'gap); identity-pair = itemProductKey !== entryProductKey (all 28); equal-price-control = ' +
    'self-pair with reason taxonomy and itemPrice === entryPrice (305 qualify), 20 chosen by ' +
    `ascending sha256("${PRICE_ANCHORING_SEED}:<pair id>")`,
} as const

export interface ProbePair {
  row: VerifierSamplePair
  group: ProbeGroup
}

export interface ProbeSelection {
  seed: string
  rule: string
  counts: { gappedControl: number; identityPair: number; equalPriceControl: number; total: number }
  /** Pair ids per group, in plan order — committed in the artifact. */
  ids: Record<ProbeGroup, string[]>
  pairs: ProbePair[]
  /** SHA-256 of `{seed, ids}`: an edited selection fails the artifact check. */
  hash: string
}

function byId(a: VerifierSamplePair, b: VerifierSamplePair): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

function equalPriceKey(seed: string, id: string): string {
  return sha256(`${seed}:${id}`)
}

/**
 * Select the probe's 59 pairs from the frozen sample. Deterministic: the same
 * sample + seed always yields the same ids. The counts are asserted against the
 * frozen v1 shape so a re-frozen sample fails here (before any paid call)
 * instead of silently probing a different question.
 */
export function selectPriceAnchoringPairs(samples: VerifierSamples): ProbeSelection {
  const gapped = samples.pairs
    .filter((row) => isSelfPair(row.pair) && row.reason === 'price_ratio')
    .sort(byId)
  const identity = samples.pairs.filter((row) => !isSelfPair(row.pair)).sort(byId)
  const equalPool = samples.pairs
    .filter(
      (row) =>
        isSelfPair(row.pair) &&
        row.reason === 'taxonomy' &&
        row.pair.itemPrice === row.pair.entryPrice
    )
    .sort(byId)

  const expected = PRICE_ANCHORING_PROBE.expected
  if (gapped.length !== expected.gappedControls) {
    throw new BenchError(
      `verifier probe: expected ${expected.gappedControls} gapped controls (self-pair, ` +
        `price_ratio) in the frozen sample, found ${gapped.length}. The sample changed; the ` +
        'price-anchoring probe is defined against samples v1.'
    )
  }
  if (identity.length !== expected.identityPairs) {
    throw new BenchError(
      `verifier probe: expected ${expected.identityPairs} identity pairs in the frozen sample, ` +
        `found ${identity.length}. The sample changed; the probe is defined against samples v1.`
    )
  }
  if (equalPool.length < PRICE_ANCHORING_PROBE.equalPriceControls) {
    throw new BenchError(
      `verifier probe: expected at least ${PRICE_ANCHORING_PROBE.equalPriceControls} equal-price ` +
        `controls (self-pair, taxonomy, itemPrice === entryPrice), found ${equalPool.length}.`
    )
  }

  const equal = [...equalPool]
    .map((row) => ({ row, key: equalPriceKey(PRICE_ANCHORING_PROBE.seed, row.id) }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : byId(a.row, b.row)))
    .slice(0, PRICE_ANCHORING_PROBE.equalPriceControls)
    .map((entry) => entry.row)
    .sort(byId)

  const ids: Record<ProbeGroup, string[]> = {
    'gapped-control': gapped.map((row) => row.id),
    'identity-pair': identity.map((row) => row.id),
    'equal-price-control': equal.map((row) => row.id),
  }
  const pairs: ProbePair[] = [
    ...gapped.map((row) => ({ row, group: 'gapped-control' as const })),
    ...identity.map((row) => ({ row, group: 'identity-pair' as const })),
    ...equal.map((row) => ({ row, group: 'equal-price-control' as const })),
  ]
  const seen = new Set<string>()
  for (const pair of pairs) {
    if (seen.has(pair.row.id)) {
      throw new BenchError(`verifier probe: pair ${pair.row.id} is selected twice`)
    }
    seen.add(pair.row.id)
  }
  if (pairs.length !== expected.total) {
    throw new BenchError(
      `verifier probe: selection has ${pairs.length} pairs, expected ${expected.total}`
    )
  }
  return {
    seed: PRICE_ANCHORING_PROBE.seed,
    rule: PRICE_ANCHORING_PROBE.rule,
    counts: {
      gappedControl: gapped.length,
      identityPair: identity.length,
      equalPriceControl: equal.length,
      total: pairs.length,
    },
    ids,
    pairs,
    hash: `sha256:${sha256(stableJson({ seed: PRICE_ANCHORING_PROBE.seed, ids }))}`,
  }
}
