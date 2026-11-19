// reviewPairsForReport (QA-06/QA-10/F7, 2026-11-18 OCR QA, #160): the strict
// run-report review-pair queue composition — the contract's picklist reasons
// ride, the pipeline-only reasons ('identity_gate'/'determinism'/
// 'provisional') and the status-only `provisional`/`gateRule` fields never
// do, and the cap bounds the payload. reportRun composes its queue through
// this helper, so a new reason cannot 400 the whole report by leaking in.

import { describe, expect, it } from 'vite-plus/test'

import { reviewPairsForReport } from '../../src/pipeline.js'
import type { ReviewItemRecord } from '../../src/match/matcher.js'

function pair(over: Partial<ReviewItemRecord> = {}): ReviewItemRecord {
  return {
    itemProductKey: 'indomie-goreng--indomie--85-g',
    itemName: 'Indomie Goreng',
    itemBrand: 'Indomie',
    itemUnit: '85 g',
    itemPrice: 35000,
    itemEffectiveUnitPrice: 35000,
    itemStore: 'lotte-mart',
    itemBrochureUrl: null,
    itemSourceUrl: null,
    entryProductKey: 'indomie-goreng--indomie--85-g',
    entryName: 'Indomie Goreng',
    entryBrand: 'Indomie',
    entryUnit: '85 g',
    entryPrice: 3500,
    entryEffectiveUnitPrice: 3500,
    entryStore: 'superindo',
    entryBrochureUrl: null,
    entrySourceUrl: null,
    entryObservedAt: null,
    matchMethod: 'exact',
    confidence: 1.0,
    reason: 'price_ratio',
    ...over,
  }
}

describe('reviewPairsForReport', () => {
  it('keeps the contract reasons and strips the status-only fields', () => {
    const { pairs, total, truncated } = reviewPairsForReport([
      pair({ reason: 'price_ratio', provisional: true, gateRule: 'variant' }),
      pair({ reason: 'verifier_unresolved' }),
      pair({ reason: 'taxonomy' }),
    ])
    expect(total).toBe(3)
    expect(truncated).toBe(false)
    expect(pairs.map((p) => p.reason)).toEqual(['price_ratio', 'verifier_unresolved', 'taxonomy'])
    for (const p of pairs) {
      expect('provisional' in p).toBe(false)
      expect('gateRule' in p).toBe(false)
    }
  })

  it('drops the pipeline-only reasons from the payload while counting them in the total', () => {
    const { pairs, total, truncated } = reviewPairsForReport([
      pair({ reason: 'identity_gate', gateRule: 'brand' }),
      pair({ reason: 'determinism' }),
      pair({ reason: 'provisional', provisional: true }),
      pair({ reason: 'price_ratio' }),
    ])
    expect(total).toBe(4)
    // One pair rode the report; three stayed pipeline-side (status.json).
    expect(pairs).toHaveLength(1)
    expect(pairs[0]!.reason).toBe('price_ratio')
    expect(truncated).toBe(true)
  })

  it('caps the report slice at 200 and keeps the total honest', () => {
    const many = Array.from({ length: 250 }, (_, i) => pair({ itemName: `item ${i}` }))
    const { pairs, total, truncated } = reviewPairsForReport(many)
    expect(total).toBe(250)
    expect(pairs).toHaveLength(200)
    expect(truncated).toBe(true)
  })

  it('an empty queue reports no truncation', () => {
    expect(reviewPairsForReport([])).toEqual({ pairs: [], total: 0, truncated: false })
  })
})
