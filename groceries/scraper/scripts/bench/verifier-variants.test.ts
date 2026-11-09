// The price-anchoring variants and their probe selection. Pure functions only:
// the prompt transforms are asserted byte-by-byte against the production
// builder, and the selection is asserted to be deterministic over a synthetic
// frozen sample shaped like v1 (11 gapped controls, 28 identity pairs, 305
// equal-price controls).

import { describe, expect, it } from 'vite-plus/test'

import {
  AI_PRICE_INSTRUCTION,
  AI_PROMPT_TEMPLATE,
  buildVerifyPrompt,
} from '../../src/ocr/verify.js'
import { sha256 } from './store.js'
import {
  PRICE_ANCHORING_PROBE,
  PRICE_INSTRUCTION,
  PRICE_PROBE_TEMPLATE,
  PRICE_PROBE_TEMPLATE_HASH,
  addPriceInstruction,
  parseVariantList,
  priceProbeTemplateHash,
  selectPriceAnchoringPairs,
  stripPriceAndStore,
  variantDefinition,
  variantPrompt,
} from './verifier-variants.js'
import type { VerifierPairData, VerifierSamplePair, VerifierSamples } from './verifier-samples.js'

const PAIR: VerifierPairData = {
  itemProductKey: 'cap-kaki-tiga',
  itemName: 'Cap Kaki Tiga Larutan Penyegar Leci Kaleng 320 ml',
  itemBrand: null,
  itemUnit: null,
  itemPrice: 6500,
  itemEffectiveUnitPrice: null,
  itemStore: 'alfamart',
  entryProductKey: 'cap-kaki-tiga',
  entryName: 'Cap Kaki Tiga Larutan Penyegar Leci Kaleng 320 ml',
  entryBrand: null,
  entryUnit: null,
  entryPrice: 20900,
  entryEffectiveUnitPrice: null,
  entryStore: 'alfamart',
  matchMethod: 'exact',
  confidence: 1,
  reason: 'price_ratio',
}

function sampleRow(id: string, pair: VerifierPairData, reason: string): VerifierSamplePair {
  return {
    id,
    reviewItemId: `review-${id}`,
    reason,
    matchMethod: pair.matchMethod,
    confidence: pair.confidence,
    runStartedAt: '2026-11-09T00:00:00.000Z',
    firstFlaggedAt: '2026-11-09T00:00:00.000Z',
    lastFlaggedAt: '2026-11-09T00:00:00.000Z',
    flagCount: 1,
    pair,
  }
}

function syntheticSamples(): VerifierSamples {
  const pairs: VerifierSamplePair[] = []
  // 11 gapped controls: same key, price gap.
  for (let index = 0; index < 11; index++) {
    pairs.push(
      sampleRow(
        `p${String(100 + index).padStart(3, '0')}`,
        { ...PAIR, itemName: `Gapped ${index}`, entryName: `Gapped ${index}` },
        'price_ratio'
      )
    )
  }
  // 28 identity pairs: different keys.
  for (let index = 0; index < 28; index++) {
    pairs.push(
      sampleRow(
        `p${String(200 + index).padStart(3, '0')}`,
        {
          ...PAIR,
          itemProductKey: `identity-a-${index}`,
          entryProductKey: `identity-b-${index}`,
          itemName: `Identity ${index} A`,
          entryName: `Identity ${index} B`,
        },
        'price_ratio'
      )
    )
  }
  // 305 equal-price controls, all with itemPrice === entryPrice.
  for (let index = 0; index < 305; index++) {
    pairs.push(
      sampleRow(
        `p${String(1000 + index).padStart(4, '0')}`,
        {
          ...PAIR,
          itemProductKey: `equal-${index}`,
          entryProductKey: `equal-${index}`,
          itemName: `Equal ${index}`,
          entryName: `Equal ${index}`,
          itemPrice: 1000,
          entryPrice: 1000,
        },
        'taxonomy'
      )
    )
  }
  return {
    version: 1,
    created: '2026-11-09T00:00:00.000Z',
    manifestHash: 'a'.repeat(64),
    pairsHash: 'b'.repeat(64),
    source: {
      table: 'match_review_items',
      database: 'db',
      status: 'pending',
      query: 'q',
      snapshotDate: '2026-11-09',
      decided: 0,
      aiVerdicts: 0,
    },
    counts: {
      pairs: pairs.length,
      identityPairs: 28,
      selfPairs: 316,
      byReason: {},
      byMatchMethod: {},
    },
    rules: { identityPair: 'rule' },
    notes: [],
    pairs,
  }
}

describe('variant prompt transforms', () => {
  it("pins the pre-#80 prompt to the committed shadow run, not to today's template", () => {
    // The v1 constant must hash to the prompt.hash the committed gemini run
    // records; that is what makes the probe's baseline evidence, not a retyping.
    expect(`sha256:${sha256(PRICE_PROBE_TEMPLATE)}`).toBe(PRICE_PROBE_TEMPLATE_HASH)
    expect(priceProbeTemplateHash()).toBe(PRICE_PROBE_TEMPLATE_HASH)
    expect(variantDefinition('baseline').prompt.sourceTemplateHash).toBe(PRICE_PROBE_TEMPLATE_HASH)
    // The shipped template is NOT the probe's baseline: #80 changed it.
    expect(AI_PROMPT_TEMPLATE).not.toBe(PRICE_PROBE_TEMPLATE)
    expect(AI_PROMPT_TEMPLATE).toContain(AI_PRICE_INSTRUCTION)
  })

  it('baseline renders the pinned production prompt with prices and stores', () => {
    const baseline = variantPrompt(PAIR, 'baseline')
    expect(baseline).toContain('Product A (alfamart): "Cap Kaki Tiga')
    expect(baseline).toContain('Rp 6,500')
    expect(baseline).toContain('Rp 20,900')
    expect(baseline).not.toContain(PRICE_INSTRUCTION)
    expect(baseline.endsWith('Reply with exactly one word: YES or NO')).toBe(true)
  })

  it('the shipped production prompt is exactly the probed price-instructed arm', () => {
    // #80's fix and the probe's winning arm must be the same bytes: the whole
    // claim is that the shipped prompt was measured.
    const shipped = buildVerifyPrompt({
      storeA: PAIR.itemStore,
      nameA: PAIR.itemName,
      unitA: PAIR.itemUnit,
      priceA: PAIR.itemPrice,
      storeB: PAIR.entryStore,
      nameB: PAIR.entryName,
      unitB: PAIR.entryUnit,
      priceB: PAIR.entryPrice,
    })
    expect(shipped).toBe(addPriceInstruction(variantPrompt(PAIR, 'baseline')))
  })

  it('price-stripped removes only the store and price fields', () => {
    const stripped = variantPrompt(PAIR, 'price-stripped')
    expect(stripped).not.toContain('Rp')
    expect(stripped).not.toContain('alfamart')
    expect(stripped).toContain('Product A: "Cap Kaki Tiga Larutan Penyegar Leci Kaleng 320 ml"')
    // The names, the rules and the reply line are the production bytes.
    const baseline = variantPrompt(PAIR, 'baseline').split('\n')
    const strippedLines = stripped.split('\n')
    expect(strippedLines).toHaveLength(baseline.length)
    const changed = baseline.filter((line, index) => line !== strippedLines[index])
    expect(changed).toHaveLength(2)
    expect(stripped).toContain(
      '- Different pack sizes are DIFFERENT even if per-unit price is similar'
    )
    expect(stripped.endsWith('Reply with exactly one word: YES or NO')).toBe(true)
  })

  it('price-stripped keeps a captured unit and drops the separator when it is missing', () => {
    const withUnit = stripPriceAndStore(
      buildVerifyPrompt({
        storeA: 'alfa',
        nameA: 'Leci',
        unitA: '320 ml',
        priceA: 1000,
        storeB: 'alfa',
        nameB: 'Leci',
        unitB: '320 ml',
        priceB: 1000,
      })
    )
    expect(withUnit).toContain('Product A: "Leci" — 320 ml')
    const withoutUnit = stripPriceAndStore(
      buildVerifyPrompt({
        storeA: 'alfa',
        nameA: 'Leci',
        unitA: null,
        priceA: 1000,
        storeB: 'alfa',
        nameB: 'Leci',
        unitB: null,
        priceB: 1000,
      })
    )
    expect(withoutUnit).toContain('Product A: "Leci"')
    expect(withoutUnit).not.toContain('—  —')
  })

  it('price-instructed adds exactly one line before the reply, keeping every baseline line', () => {
    const baseline = variantPrompt(PAIR, 'baseline')
    const instructed = variantPrompt(PAIR, 'price-instructed')
    const baselineLines = baseline.split('\n')
    const instructedLines = instructed.split('\n')
    expect(instructedLines).toHaveLength(baselineLines.length + 2) // the line + its blank separator
    const inserted = instructedLines.filter((line) => !baselineLines.includes(line))
    expect(inserted).toEqual([PRICE_INSTRUCTION])
    expect(instructed).toContain('Rp 6,500')
    expect(instructed.endsWith('Reply with exactly one word: YES or NO')).toBe(true)
    // Every baseline line survives in order.
    let cursor = 0
    for (const line of baselineLines) {
      const found = instructedLines.indexOf(line, cursor)
      expect(found).toBeGreaterThanOrEqual(0)
      cursor = found + 1
    }
  })

  it('fails loudly when the pinned template has drifted or the fix is already present', () => {
    expect(() => stripPriceAndStore('no product lines here')).toThrow(/two editable Product lines/)
    expect(() => addPriceInstruction('no reply line here')).toThrow(/reply line/)
    // The production template now carries the instruction; adding it again would
    // define a different experiment, so the transform refuses instead.
    expect(() => addPriceInstruction(AI_PROMPT_TEMPLATE)).toThrow(/already carries the price/)
  })

  it('parses --variant names in canonical order and refuses unknown or empty lists', () => {
    expect(parseVariantList('all')).toEqual(['baseline', 'price-stripped', 'price-instructed'])
    expect(parseVariantList('price-instructed,baseline')).toEqual(['baseline', 'price-instructed'])
    expect(parseVariantList('baseline,baseline')).toEqual(['baseline'])
    expect(() => parseVariantList('baseline,nope')).toThrow(/--variant must be/)
    expect(() => parseVariantList('')).toThrow(/at least one/)
    expect(() => parseVariantList('all,baseline')).toThrow(/cannot be combined/)
  })
})

describe('probe selection', () => {
  it('selects the 11 gapped controls, all 28 identity pairs and 20 seeded equal-price controls', () => {
    const samples = syntheticSamples()
    const selection = selectPriceAnchoringPairs(samples)
    expect(selection.counts).toEqual({
      gappedControl: 11,
      identityPair: 28,
      equalPriceControl: 20,
      total: 59,
    })
    expect(selection.pairs).toHaveLength(59)
    expect(selection.pairs[0]!.group).toBe('gapped-control')
    expect(selection.pairs[10]!.group).toBe('gapped-control')
    expect(selection.pairs[11]!.group).toBe('identity-pair')
    expect(selection.pairs[38]!.group).toBe('identity-pair')
    expect(selection.pairs[39]!.group).toBe('equal-price-control')
    // The selected equal-price ids are a deterministic function of the seed.
    expect(selection.ids['equal-price-control']).toHaveLength(20)
    const again = selectPriceAnchoringPairs(syntheticSamples())
    expect(again).toEqual(selection)
  })

  it('orders the plan with the expensive gapped controls first', () => {
    const selection = selectPriceAnchoringPairs(syntheticSamples())
    expect(selection.pairs.map((pair) => pair.group)).toEqual([
      ...Array<string>(11).fill('gapped-control'),
      ...Array<string>(28).fill('identity-pair'),
      ...Array<string>(20).fill('equal-price-control'),
    ])
  })

  it('refuses a frozen sample whose shape does not match v1', () => {
    const samples = syntheticSamples()
    const broken: VerifierSamples = {
      ...samples,
      pairs: samples.pairs.filter((row) => row.id !== 'p100'),
    }
    expect(() => selectPriceAnchoringPairs(broken)).toThrow(/expected 11 gapped controls/)
  })

  it('records a selection hash that covers the seed and the chosen ids', () => {
    const selection = selectPriceAnchoringPairs(syntheticSamples())
    expect(selection.seed).toBe(PRICE_ANCHORING_PROBE.seed)
    expect(selection.hash).toMatch(/^sha256:[0-9a-f]{64}$/)
    const other = selectPriceAnchoringPairs(syntheticSamples())
    expect(other.hash).toBe(selection.hash)
  })
})
