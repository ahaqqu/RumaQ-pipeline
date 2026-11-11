// The committed #117 evidence sample: the 82 frozen catalog-name variants and
// the 2,032 canonical names (benchmarks/samples/embedding-*.json). Each variant
// carries the `entryId` it truly belongs to; #117 measured the size-evidence
// guard over those 82 pairs and rejected 74, leaving 8 survivors. Three of the
// survivors were different REAL sizes that escaped only because the canonical
// parser could not read or flattened the token:
//
//   v032  Hansaplast … 100 s vs … 10 s        (no evidence on either side)
//   v055  Alfamart Tisu Wajah 400 s vs 220 s  (no evidence on either side)
//   v070  Crystalin … Pack 24 x 330 ml vs 600 ml  (both "24 pcs")
//
// Issue #119's raw detector must refuse those three and leave the other five
// alone. The canonical-only comparison is kept here as the pre-#119 rule: if
// the raw check is ever removed from `sizeEvidenceCompatible`, this file's
// expected survivor sets diverge and the mutation is visible.

import { readFileSync } from 'node:fs'

import { describe, expect, it } from 'vite-plus/test'

import { EMBEDDING_AMBIGUOUS_LOW, EMBEDDING_AUTO_MATCH } from '../../src/config.js'
import {
  allGates,
  gate3ExactMatch,
  gate4Embedding,
  type MatchGateConfig,
} from '../../src/match/gates.js'
import {
  canonicalTokens,
  sizeEvidenceCompatible,
  sizeEvidenceOf,
  sizeValuesCompatible,
  type SizeCarrier,
} from '../../src/match/normalize.js'

interface SampleItem {
  id: string
  text: string
  entryId: string
  hard: boolean
}

interface SampleEntry {
  id: string
  name: string
}

const SAMPLES = new URL('../../../../benchmarks/samples/', import.meta.url)
const items = JSON.parse(
  readFileSync(new URL('embedding-items.json', SAMPLES), 'utf8')
) as SampleItem[]
const entries = JSON.parse(
  readFileSync(new URL('embedding-entries.json', SAMPLES), 'utf8')
) as SampleEntry[]
const entriesById = new Map(entries.map((entry) => [entry.id, entry]))

const pairs = items.map((item) => {
  const entry = entriesById.get(item.entryId)
  if (!entry) throw new Error(`sample item ${item.id} points at a missing entry ${item.entryId}`)
  return {
    id: item.id,
    item: { name: item.text, unit: null },
    entry: { name: entry.name, unit: null },
  }
})

/** The pre-#119 rule: canonical evidence only (issue #108 / #117). */
function canonicalOnlyCompatible(a: SizeCarrier, b: SizeCarrier, tolerance: number): boolean {
  const p1 = sizeEvidenceOf(a)
  const p2 = sizeEvidenceOf(b)
  if (p1 === null || p2 === null) return p1 === null && p2 === null
  if (p1.type !== p2.type) return false
  return sizeValuesCompatible(p1.value, p2.value, tolerance)
}

const TOLERANCE = 0.15

function survivors(compatible: (a: SizeCarrier, b: SizeCarrier) => boolean): string[] {
  return pairs.filter(({ item, entry }) => compatible(item, entry)).map(({ id }) => id)
}

function cfg(): MatchGateConfig {
  return {
    tokenJaccardMin: 0.3,
    embeddingAutoMatch: EMBEDDING_AUTO_MATCH,
    embeddingAmbiguousLow: EMBEDDING_AMBIGUOUS_LOW,
    unitTolerancePct: 15,
    priceRatioMax: 3.0,
    gates: allGates(),
  }
}

const THIRD_STATE = ['v032', 'v055', 'v070'] as const
const STILL_MATCHING = ['v004', 'v058', 'v078', 'v079', 'v082'] as const

describe('the 82-pair variant sample (#117 evidence, #119 third state)', () => {
  it('is the frozen 82-item / 26-hard sample with a true-entry pair for each item', () => {
    expect(items).toHaveLength(82)
    expect(items.filter((item) => item.hard)).toHaveLength(26)
    expect(pairs).toHaveLength(82)
  })

  // MUTATION CHECK: removing the raw detector makes `sizeEvidenceCompatible`
  // behave exactly like this pre-#119 rule, which brings the three wrong
  // survivors back into the match set.
  it('pre-#119 canonical-only rule yields 8 survivors, including the 3 wrong sizes', () => {
    const old = survivors((a, b) => canonicalOnlyCompatible(a, b, TOLERANCE))
    expect(old).toHaveLength(8)
    expect(old).toEqual([...STILL_MATCHING, ...THIRD_STATE].sort())
    for (const id of THIRD_STATE) expect(old).toContain(id)
  })

  it('the raw detector refuses the 3 visibly different sizes and keeps 5', () => {
    const now = survivors((a, b) => sizeEvidenceCompatible(a, b, TOLERANCE))
    expect(now).toEqual([...STILL_MATCHING])
    for (const id of THIRD_STATE) expect(now).not.toContain(id)
    // The difference between the two rules is exactly the third state: remove
    // the detector and the 3 return.
    expect(new Set([...now, ...THIRD_STATE].sort())).toEqual(
      new Set(survivors((a, b) => canonicalOnlyCompatible(a, b, TOLERANCE)))
    )
  })

  it('the 3 pairs normalize to the same tokens (that is how they matched)', () => {
    for (const id of THIRD_STATE) {
      const { item, entry } = pairs.find((pair) => pair.id === id)!
      expect([...canonicalTokens(item.name!)].sort()).toEqual(
        [...canonicalTokens(entry.name!)].sort()
      )
    }
    // Why the canonical rule could not see it: two nulls, or the same pack count.
    const v055 = pairs.find((pair) => pair.id === 'v055')!
    expect(sizeEvidenceOf(v055.item)).toBeNull()
    expect(sizeEvidenceOf(v055.entry)).toBeNull()
    const v070 = pairs.find((pair) => pair.id === 'v070')!
    expect(sizeEvidenceOf(v070.item)).toMatchObject({ value: 24, type: 'count' })
    expect(sizeEvidenceOf(v070.entry)).toMatchObject({ value: 24, type: 'count' })
  })

  it('the 3 no longer auto-match at gate 3 or gate 4', () => {
    for (const id of THIRD_STATE) {
      const { item, entry } = pairs.find((pair) => pair.id === id)!
      expect(gate3ExactMatch(item, entry, cfg())).toBe('pass')
      expect(gate4Embedding(item, entry, cfg(), 0.99)).toBe('no_match')
    }
  })
})
