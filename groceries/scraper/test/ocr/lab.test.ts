// OCR prompt lab (manual action I): sampler, scorer, matrix budget and the
// derived metrics block. Pure functions only — no network, no key, no SDK.

import { describe, expect, it } from 'vite-plus/test'

import {
  assertWithinCallBudget,
  pinnedRepeatOf,
  pinnedVariantId,
  planMatrix,
} from '../../scripts/ocr-lab/matrix.js'
import {
  buildMetricsReport,
  classifyFailure,
  parseRejectedLog,
  renderMetricsMarkdown,
} from '../../scripts/ocr-lab/report.js'
import { evenPick, filterPeriod, samplePages } from '../../scripts/ocr-lab/sample.js'
import {
  aggregateVariant,
  compareScores,
  compareScoresScoped,
  scoreResponse,
} from '../../scripts/ocr-lab/score.js'
import type { PageRef } from '../../scripts/ocr-lab/types.js'

function pages(count: number, store: string, period = '20261106'): PageRef[] {
  return Array.from({ length: count }, (_, i) => ({
    store,
    period,
    filename: `page-${String(i + 1).padStart(2, '0')}.jpg`,
    path: `/tmp/${store}/${period}/page-${String(i + 1).padStart(2, '0')}.jpg`,
  }))
}

function score(variantId: string, text: string) {
  return scoreResponse(
    { store: 'hypermart', period: '20261106', filename: 'page-01.jpg', variantId },
    text
  )
}

const BASELINE = JSON.stringify([
  { name: 'Indomie Mi Goreng 85 g', unit: '85 g', price: 3500 },
  { name: 'Frisian Flag 1+ 900 g', unit: '900 g', price: 42000 },
  { name: 'Frisian Flag 1+ 900 g', unit: '900 g', price: 42000 },
])

describe('samplePages', () => {
  it('evenPick is deterministic, distinct and order-preserving', () => {
    const list = Array.from({ length: 13 }, (_, i) => i)
    expect(evenPick(list, 5)).toEqual(evenPick(list, 5))
    expect(new Set(evenPick(list, 5)).size).toBe(5)
    expect(evenPick(list, 5)).toEqual([...evenPick(list, 5)].sort((a, b) => a - b))
    expect(evenPick(list, 0)).toEqual([])
    expect(evenPick(list, 99)).toEqual(list)
  })

  it('spreads a 20-page sample evenly across four stores', () => {
    const all = [
      ...pages(13, 'superindo'),
      ...pages(8, 'hypermart'),
      ...pages(8, 'indomaret'),
      ...pages(40, 'yogya'),
    ]
    const sample = samplePages(all, { total: 20 })
    expect(sample).toHaveLength(20)
    const counts = new Map<string, number>()
    for (const page of sample) counts.set(page.store, (counts.get(page.store) ?? 0) + 1)
    expect([...counts.values()]).toEqual([5, 5, 5, 5])
    // The same stored set always yields the same sample.
    expect(samplePages(all, { total: 20 })).toEqual(sample)
  })

  it('honours a per-store cap so a 40-page store cannot crowd the rest', () => {
    const all = [...pages(40, 'yogya'), ...pages(4, 'superindo')]
    const sample = samplePages(all, { total: 20, perStore: 5 })
    expect(sample.filter((p) => p.store === 'yogya')).toHaveLength(5)
    expect(sample.filter((p) => p.store === 'superindo')).toHaveLength(4)
  })

  it('keeps only the latest period per store', () => {
    const all = [
      ...pages(3, 'superindo', '20261101'),
      ...pages(3, 'superindo', '20261106'),
      ...pages(3, 'hypermart', '20261105'),
    ]
    const latest = filterPeriod(all, 'latest')
    expect(latest.filter((p) => p.store === 'superindo')).toHaveLength(3)
    expect(latest.every((p) => p.period === '20261106' || p.store === 'hypermart')).toBe(true)
  })
})

describe('scoreResponse', () => {
  it('scores a clean response: no banner smell, duplicates counted', () => {
    const result = score('current-r1', BASELINE)
    expect(result.jsonOk).toBe(true)
    expect(result.rawCount).toBe(3)
    expect(result.validCount).toBe(3)
    expect(result.bannerLike).toBe(0)
    expect(result.bannerLikeRejected).toBe(0)
    expect(result.priceTextMissing).toBe(3)
    expect(result.priceTextMismatch).toBe(0)
    expect(result.duplicateNames).toBe(2)
    expect(result.rejects).toEqual({
      price_missing: 0,
      price_invalid: 0,
      name_too_short: 0,
      banner_like: 0,
      price_text_mismatch: 0,
      bblm_tier_pricing: 0,
      member_pair_missing: 0,
      price_date_mismatch: 0,
      tile_unextracted: 0,
      other: 0,
    })
  })

  it('rejects banner rows as banner_like and keeps a real promo-word product', () => {
    // Issue #373 review item 3: the pipeline now rejects the banner shapes the
    // lab used to count as "published smell" — and a genuine product whose name
    // merely CONTAINS a promo word still publishes.
    const text = JSON.stringify([
      { name: 'All Variant 380g', unit: '380 g', price: 169900 },
      { name: 'BELI 2 GRATIS 1', unit: null, price: null },
      { name: 'Sabun Lifebuoy Diskon 20% 85g', unit: '85 g', price: 4500 },
    ])
    const result = score('current-r1', text)
    expect(result.validCount).toBe(1)
    expect(result.rejects.banner_like).toBe(2)
    // The smell counter still sees the published row's promo word — smell is
    // not rejection, which is exactly the distinction the 4.1% figure needs.
    expect(result.bannerLike).toBe(1)
    expect(result.bannerLikeRejected).toBe(2)
    expect(result.items.find((item) => item.name === 'All Variant 380g')!.reason).toBe(
      'banner_like'
    )
    expect(result.items.find((item) => item.name === 'BELI 2 GRATIS 1')!.reason).toBe('banner_like')
  })

  it('classifies missing, zero and short-name rejects without throwing', () => {
    const text = JSON.stringify([
      { name: 'No Price Item 300 g', unit: '300 g', price: null },
      { name: 'Zero Price 500 g', unit: '500 g', price: 0 },
      { name: 'X', unit: '1 g', price: 1000 },
    ])
    const result = score('current-r1', text)
    expect(result.validCount).toBe(0)
    expect(result.rejects.price_missing).toBe(1)
    expect(result.rejects.price_invalid).toBe(1)
    expect(result.rejects.name_too_short).toBe(1)
    expect(result.items.find((i) => i.rawPrice === '0')!.flags).toContain('price_zero')
  })

  it('records invalid JSON as a scorable failure instead of crashing', () => {
    const result = score('current-r1', 'I could not read this image.')
    expect(result.jsonOk).toBe(false)
    expect(result.rawCount).toBe(0)
    expect(result.validCount).toBe(0)
    expect(result.jsonError).toContain('No JSON array found')
  })

  it('scores a non-object array element as a reject instead of crashing', () => {
    const result = score('current-r1', '[1, {"name":"Still Fine 1 L","unit":"1 L","price":1000}]')
    expect(result.jsonOk).toBe(true)
    expect(result.rawCount).toBe(2)
    expect(result.validCount).toBe(1)
    expect(result.rejects.other).toBe(1)
  })

  it('separates published banner names from rejected ones', () => {
    const result = score(
      'current-r1',
      JSON.stringify([{ name: 'All Variant 380g', unit: '380 g', price: 0 }])
    )
    expect(result.validCount).toBe(0)
    expect(result.bannerLike).toBe(0)
    expect(result.bannerLikeRejected).toBe(1)
  })

  it('scores priceText grounding coverage and mismatch (recommendation 6)', () => {
    const text = JSON.stringify([
      { name: 'A 1 L', unit: '1 L', price: 15000, priceText: 'Rp 15.000' },
      { name: 'B 1 L', unit: '1 L', price: 15000, priceText: 'Rp 16.000' },
      { name: 'C 1 L', unit: '1 L', price: 15000 },
    ])
    const result = score('candidate', text)
    // The validator now REJECTS the mismatching row (verdict §5.2), so it is
    // absent from `valid` — the scorer still has to count its inconsistency,
    // otherwise the metric would be structurally pinned at zero.
    expect(result.validCount).toBe(2)
    expect(result.priceTextMissing).toBe(1)
    expect(result.priceTextMismatch).toBe(1)
    expect(result.rejects.price_text_mismatch).toBe(1)
    const wrong = result.items.find((i) => i.name === 'B 1 L')!
    expect(wrong.valid).toBe(false)
    expect(wrong.reason).toBe('price_text_mismatch: Rp 16.000')
    expect(wrong.flags).toContain('price_text_mismatch')
    expect(result.items.find((i) => i.name === 'A 1 L')!.flags).not.toContain('price_text_mismatch')
    // A current-shaped row (no field at all) is missing coverage, not bad.
    expect(result.items.find((i) => i.name === 'C 1 L')!.flags).toContain('price_text_missing')
  })

  it('counts every disagreeing quote, not only the validator-rejected ones', () => {
    // A banner row is rejected before the price check, but its quote still
    // disagrees with its own price — that is a grounding fact the summary's
    // `priceText bad` column must not hide.
    const result = score(
      'current-r1',
      JSON.stringify([
        { name: 'All Variant 380g', unit: '380 g', price: 169900, priceText: 'Rp 16.900' },
      ])
    )
    expect(result.validCount).toBe(0)
    expect(result.rejects.banner_like).toBe(1)
    expect(result.priceTextMismatch).toBe(1)
    expect(result.items[0]!.reason).toBe('banner_like')
    expect(result.items[0]!.flags).toEqual(
      expect.arrayContaining(['banner_like', 'price_text_mismatch'])
    )
  })

  it('flags a page-internal price outlier (digit-error smell)', () => {
    const text = JSON.stringify([
      { name: 'Oil A 1 L', unit: '1 L', price: 15000 },
      { name: 'Oil B 1 L', unit: '1 L', price: 16000 },
      { name: 'Oil C 1 L', unit: '1 L', price: 17000 },
      { name: 'Oil D 1 L', unit: '1 L', price: 18000 },
      { name: 'Oil E 1 L', unit: '1 L', price: 900000 },
    ])
    const result = score('current-r1', text)
    expect(result.priceOutliers).toBe(1)
  })

  it('aggregates reject rate over the page set', () => {
    const clean = score('current-r1', BASELINE)
    const broken = score('current-r1', JSON.stringify([{ name: 'Zero Price 500 g', price: 0 }]))
    const aggregate = aggregateVariant([clean, broken])
    expect(aggregate.pages).toBe(2)
    expect(aggregate.validItems).toBe(3)
    expect(aggregate.rejects.price_invalid).toBe(1)
    expect(aggregate.rejectRate).toBeCloseTo(1 / 4)
  })

  it('uses an item-level median, not the median of page medians', () => {
    const cheap = score(
      'current-r1',
      JSON.stringify([
        { name: 'Cheap A 1 L', unit: '1 L', price: 1000 },
        { name: 'Cheap B 1 L', unit: '1 L', price: 1000 },
        { name: 'Cheap C 1 L', unit: '1 L', price: 1000 },
      ])
    )
    const dear = score(
      'current-r1',
      JSON.stringify([
        { name: 'Dear A 1 L', unit: '1 L', price: 9000 },
        { name: 'Dear B 1 L', unit: '1 L', price: 9000 },
      ])
    )
    expect(aggregateVariant([cheap, dear]).medianPrice).toBe(1000)
  })
})

describe('compareScores', () => {
  it('reports perfect agreement for identical runs', () => {
    const agreement = compareScores([score('a', BASELINE)], [score('b', BASELINE)], {
      left: 'a',
      right: 'b',
    })
    expect(agreement.pages).toBe(1)
    expect(agreement.matchedPairs).toBe(3)
    expect(agreement.namePairs).toBe(3)
    expect(agreement.countDelta).toBe(0)
    expect(agreement.nameJaccard).toBe(1)
    expect(agreement.priceAgree).toBe(1)
    expect(agreement.unitAgree).toBe(1)
    expect(agreement.originalAgree).toBe(1)
    expect(agreement.promoAgree).toBe(1)
  })

  it('quantifies a single price drift as a partial disagreement', () => {
    const changed = JSON.stringify([
      { name: 'Indomie Mi Goreng 85 g', unit: '85 g', price: 5300 },
      { name: 'Frisian Flag 1+ 900 g', unit: '900 g', price: 42000 },
      { name: 'Frisian Flag 1+ 900 g', unit: '900 g', price: 42000 },
    ])
    const agreement = compareScores([score('a', BASELINE)], [score('b', changed)], {
      left: 'a',
      right: 'b',
    })
    expect(agreement.priceAgree).toBeCloseTo(2 / 3)
    expect(agreement.unitAgree).toBe(1)
  })

  it('matches a near-identical name using the Jaccard fallback', () => {
    const left = JSON.stringify([{ name: 'Indomie Mi Goreng 85 g', unit: '85 g', price: 3500 }])
    const right = JSON.stringify([
      { name: 'Indomie Mi Goreng Spesial 85 g', unit: '85 g', price: 3500 },
    ])
    const agreement = compareScores([score('a', left)], [score('b', right)], {
      left: 'a',
      right: 'b',
    })
    expect(agreement.matchedPairs).toBe(1)
    expect(agreement.namePairs).toBe(1)
    expect(agreement.priceAgree).toBe(1)
  })

  it('excludes rejected pairs from field agreement so nulls cannot inflate it', () => {
    const left = JSON.stringify([
      { name: 'Indomie Mi Goreng 85 g', unit: '85 g', price: 3500 },
      { name: 'Frisian Flag 1+ 900 g', unit: '900 g', price: 42000 },
      { name: 'Zero Price 500 g', unit: '500 g', price: 0 },
    ])
    const right = JSON.stringify([
      { name: 'Indomie Mi Goreng 85 g', unit: '85 g', price: 5300 },
      { name: 'Frisian Flag 1+ 900 g', unit: '900 g', price: 42000 },
      { name: 'Zero Price 500 g', unit: '500 g', price: 0 },
    ])
    const agreement = compareScores([score('a', left)], [score('b', right)], {
      left: 'a',
      right: 'b',
    })
    expect(agreement.matchedPairs).toBe(2)
    expect(agreement.namePairs).toBe(3)
    expect(agreement.priceAgree).toBeCloseTo(1 / 2)
  })

  it('counts a page missing from one side as a full count mismatch', () => {
    const twoPages = [
      score('a', BASELINE),
      scoreResponse(
        { store: 'yogya', period: '20261106', filename: 'page-02.jpg', variantId: 'a' },
        BASELINE
      ),
    ]
    const agreement = compareScores(twoPages, [twoPages[0]!], { left: 'a', right: 'b' })
    expect(agreement.pages).toBe(2)
    expect(agreement.countDelta).toBe(0.5)
  })
})

describe('compareScoresScoped', () => {
  const pageName = (index: number): string => `page-${String(index).padStart(2, '0')}.jpg`
  const pageScore = (variantId: string, index: number, text = BASELINE) =>
    scoreResponse(
      { store: 'hypermart', period: '20261106', filename: pageName(index), variantId },
      text
    )
  // The verdict's shape: the left arm ran 20 pages, the right arm only the
  // first 10 — and on those 10 the extractions are identical.
  const left = Array.from({ length: 20 }, (_, i) => pageScore('current-r1', i + 1))
  const right = Array.from({ length: 10 }, (_, i) => pageScore('current-pinned', i + 1))

  it('does not charge 100 % for a page the other arm was never scheduled to run', () => {
    const raw = compareScores(left, right, { left: 'current-r1', right: 'current-pinned' })
    // The missing-call semantics must stay: 10 unshared pages = 50 % delta and
    // a halved Jaccard on the raw view.
    expect(raw.pages).toBe(20)
    expect(raw.countDelta).toBe(0.5)
    expect(raw.nameJaccard).toBe(0.5)

    const scoped = compareScoresScoped(left, right, {
      left: 'current-r1',
      right: 'current-pinned',
    })
    // On the 10 shared pages the arms agree completely — the 50 % was a
    // denominator artifact, not a prompt difference.
    expect(scoped.pages).toBe(10)
    expect(scoped.countDelta).toBe(0)
    expect(scoped.nameJaccard).toBe(1)
    expect(scoped.matchedPairs).toBe(30)
    expect(scoped.leftOnlyPages).toBe(10)
    expect(scoped.rightOnlyPages).toBe(0)
  })

  it('still reports a real item difference on the shared pages', () => {
    const changed = JSON.stringify([
      { name: 'Indomie Mi Goreng 85 g', unit: '85 g', price: 3500 },
      { name: 'Frisian Flag 1+ 900 g', unit: '900 g', price: 42000 },
    ])
    const partial = left
      .slice(0, 10)
      .map((entry, i) =>
        i === 0 ? pageScore('current-pinned', 1, changed) : pageScore('current-pinned', i + 1)
      )
    const scoped = compareScoresScoped(left, partial, {
      left: 'current-r1',
      right: 'current-pinned',
    })
    // One shared page out of ten has 2 items instead of 3: a real, visible
    // difference that the scoping must not hide.
    expect(scoped.pages).toBe(10)
    expect(scoped.countDelta).toBeCloseTo(1 / 3 / 10)
    expect(scoped.rightOnlyPages).toBe(0)
  })

  it('equals compareScores when both arms ran the same pages', () => {
    const sameRight = left.map((entry) => ({ ...entry, variantId: 'current-r2' }))
    const labels = { left: 'current-r1', right: 'current-r2' }
    const raw = compareScores(left, sameRight, labels)
    const scoped = compareScoresScoped(left, sameRight, labels)
    expect(scoped.pages).toBe(raw.pages)
    expect(scoped.countDelta).toBe(raw.countDelta)
    expect(scoped.nameJaccard).toBe(raw.nameJaccard)
    expect(scoped.matchedPairs).toBe(raw.matchedPairs)
    expect(scoped.leftOnlyPages + scoped.rightOnlyPages).toBe(0)
  })

  it('reports right-only pages as coverage too', () => {
    const scoped = compareScoresScoped(right, left, {
      left: 'current-pinned',
      right: 'current-r1',
    })
    expect(scoped.pages).toBe(10)
    expect(scoped.leftOnlyPages).toBe(0)
    expect(scoped.rightOnlyPages).toBe(10)
  })
})

describe('planMatrix', () => {
  const base = pages(20, 'hypermart')

  it('default matrix is 60 calls and shows every probe', () => {
    const plan = planMatrix({
      pages: base,
      repeats: 2,
      maxCalls: 60,
      pinnedPages: 10,
      candidatePages: 10,
      candidateAvailable: true,
      candidateSchema: false,
    })
    expect(plan.totalCalls).toBe(60)
    expect(plan.variants.map((v) => `${v.id}=${v.pages.length}`)).toEqual([
      'current-r1=20',
      'current-r2=20',
      'current-pinned=10',
      'candidate=10',
    ])
    expect(plan.dropped).toEqual([])
  })

  it('keeps the candidate probe and trims the secondary pinned probe first', () => {
    const plan = planMatrix({
      pages: base,
      repeats: 2,
      maxCalls: 45,
      pinnedPages: 10,
      candidatePages: 10,
      candidateAvailable: true,
      candidateSchema: false,
    })
    expect(plan.totalCalls).toBe(45)
    expect(plan.variants.find((v) => v.id === 'candidate')?.pages ?? []).toHaveLength(5)
    expect(plan.variants.find((v) => v.id === 'current-pinned')).toBeUndefined()
    expect(plan.dropped.length).toBeGreaterThan(0)
  })

  it('refuses a budget that cannot cover the repeated baseline', () => {
    expect(() =>
      planMatrix({
        pages: base,
        repeats: 2,
        maxCalls: 30,
        pinnedPages: 10,
        candidatePages: 10,
        candidateAvailable: true,
        candidateSchema: false,
      })
    ).toThrow(/cannot cover/)
  })

  it('never plans past the hard cap across a budget grid', () => {
    for (let maxCalls = 40; maxCalls <= 60; maxCalls++) {
      const plan = planMatrix({
        pages: base,
        repeats: 2,
        maxCalls,
        pinnedPages: 10,
        candidatePages: 10,
        candidateAvailable: true,
        candidateSchema: false,
      })
      expect(plan.totalCalls).toBeLessThanOrEqual(maxCalls)
      expect(() => assertWithinCallBudget(plan.totalCalls, maxCalls)).not.toThrow()
    }
    expect(() => assertWithinCallBudget(61, 60)).toThrow(/hard cap/)
  })

  it('repeats the pinned probe over ONE shared page sample (--pinned-repeats 2)', () => {
    // The verdict could not answer "does the pinned config reproduce itself"
    // because no pinned↔pinned duplicate existed. Two repeats of the SAME
    // pages is what makes that pair measurable.
    const plan = planMatrix({
      pages: base,
      repeats: 2,
      maxCalls: 70,
      pinnedPages: 10,
      pinnedRepeats: 2,
      candidatePages: 10,
      candidateAvailable: true,
      candidateSchema: false,
    })
    expect(plan.totalCalls).toBe(70)
    expect(plan.variants.map((v) => v.id)).toEqual([
      'current-r1',
      'current-r2',
      'current-pinned-r1',
      'current-pinned-r2',
      'candidate',
    ])
    const first = plan.variants.find((v) => v.id === 'current-pinned-r1')!
    const second = plan.variants.find((v) => v.id === 'current-pinned-r2')!
    expect(first.pages.map((p) => p.filename)).toEqual(second.pages.map((p) => p.filename))
    expect(first.pages).toHaveLength(10)
    expect(plan.dropped).toEqual([])
  })

  it('trims pinned PAGES (not a per-repeat subset) when the repeats do not fit', () => {
    const plan = planMatrix({
      pages: base,
      repeats: 2,
      maxCalls: 60,
      pinnedPages: 10,
      pinnedRepeats: 2,
      candidatePages: 10,
      candidateAvailable: true,
      candidateSchema: false,
    })
    // 40 baseline + 10 candidate leaves 10 cells for the pinned probe: 5 pages
    // × 2 repeats, both repeats on the same 5 pages.
    expect(plan.totalCalls).toBe(60)
    const first = plan.variants.find((v) => v.id === 'current-pinned-r1')!
    const second = plan.variants.find((v) => v.id === 'current-pinned-r2')!
    expect(first.pages).toHaveLength(5)
    expect(first.pages.map((p) => p.filename)).toEqual(second.pages.map((p) => p.filename))
    expect(plan.dropped.join(' ')).toContain('pinned pages 10 → 5 (x2 repeat(s))')
  })

  it('drops the pinned probe entirely when no page fits its repeats', () => {
    const plan = planMatrix({
      pages: base,
      repeats: 2,
      maxCalls: 45,
      pinnedPages: 10,
      pinnedRepeats: 2,
      candidatePages: 10,
      candidateAvailable: true,
      candidateSchema: false,
    })
    expect(plan.variants.some((v) => v.id.startsWith('current-pinned'))).toBe(false)
    expect(plan.totalCalls).toBeLessThanOrEqual(45)
  })

  it('owns the pinned-variant id protocol in one place (thermos B3)', () => {
    // The planner, the resume reader, the matrix metadata and the summary all
    // round-trip through these two helpers instead of re-encoding the regex.
    expect(pinnedVariantId(1, 1)).toBe('current-pinned')
    expect(pinnedVariantId(2, 2)).toBe('current-pinned-r2')
    expect(pinnedRepeatOf('current-pinned')).toBe(1)
    expect(pinnedRepeatOf('current-pinned-r2')).toBe(2)
    expect(pinnedRepeatOf('current-r1')).toBeNull()
    expect(pinnedRepeatOf('candidate')).toBeNull()
    expect(pinnedRepeatOf('current-pinned-r2x')).toBeNull()
  })

  it('skips the candidate variant when no candidate file is available', () => {
    const plan = planMatrix({
      pages: base,
      repeats: 2,
      maxCalls: 60,
      pinnedPages: 10,
      candidatePages: 10,
      candidateAvailable: false,
      candidateSchema: false,
    })
    expect(plan.variants.map((v) => v.id)).toEqual(['current-r1', 'current-r2', 'current-pinned'])
  })
})

describe('report classification', () => {
  it.each([
    ['Embedding quota exhausted — failing before publish', 'embedding_quota'],
    ['PublishRejected: Ingest endpoint rejected credentials (HTTP 401)', 'publish_auth'],
    ['BrowserTierRequired: Incapsula challenge', 'browser_tier'],
    ['Daily quota exhausted for gemini-3.8-flash', 'ocr_quota'],
    ['ChainExhausted: all 5 chain rungs exhausted', 'ocr_chain_exhausted'],
    [
      'VisionModelError: vision model google/gemini-3.8-flash failed (no fallback, fail closed): HTTP 503',
      'ocr_chain_exhausted',
    ],
    ['OcrError: Gemini OCR timed out after 120000ms', 'ocr_timeout'],
    ['PublishRejected: payload schema invalid', 'publish_rejected'],
    ['something unknown', 'store_failure'],
  ])('classifies %s as %s', (message, code) => {
    expect(classifyFailure(message)?.code).toBe(code)
    expect(classifyFailure(null)).toBeNull()
  })

  it('redacts credential-shaped strings from the failure message', () => {
    const key = `AIza${'a'.repeat(35)}`
    const failure = classifyFailure(`PublishHttpStatus: HTTP 500 at https://x?key=${key}`)
    expect(failure?.code).toBe('publish_http')
    expect(failure?.message).not.toContain(key)
    expect(failure?.message).toContain('key=[redacted]')
  })

  it('parses the rejection log histogram', () => {
    const log = [
      '2026-11-06T21:33:50.038Z\thypermart\tJAWA-10.jpg\tItem A\tprice_missing',
      '2026-11-06T21:33:51.000Z\thypermart\tJAWA-10.jpg\tItem B\tprice_invalid: 0',
      '2026-11-06T21:40:00.000Z\tyogya\tNAT-16.jpg\tItem C\tprice_missing',
      '',
    ].join('\n')
    const summary = parseRejectedLog(log, { path: 'rejected-items.log' })
    expect(summary.lines).toBe(3)
    expect(summary.byStore).toEqual({ hypermart: 2, yogya: 1 })
    expect(summary.byReason).toEqual({ price_missing: 2, price_invalid: 1 })
    expect(summary.topPages[0]).toEqual({ page: 'hypermart/JAWA-10.jpg', count: 2 })
  })

  it('derives the proposed metrics block from status + log + catalog', () => {
    const report = buildMetricsReport({
      status: {
        runStartedAt: '2026-11-07T04:30:32.373Z',
        stage: 'done',
        stores: {
          hypermart: {
            pagesFound: 8,
            newImages: 8,
            existingImages: 0,
            skipped: 0,
            itemsExtracted: 177,
            itemsRejected: 75,
            warnings: ['Hypermart campaign rendered 0 product cards — skipped'],
            error: 'PublishRejected: Ingest endpoint rejected credentials (HTTP 401)',
            provisionalMatches: 3,
          },
        },
        match: {
          exact: 1,
          embedding: 0,
          ai: 0,
          solo: 1,
          provisionalMatches: 3,
          reviewItems: 0,
          embeddingsDegraded: false,
          verifierPairs: 0,
          verifierCalls: 0,
        },
        publish: { mode: 'published', accepted: 177, skipped: 0 },
      },
      prompt: {
        model: 'gemini-3.8-flash',
        promptHash: 'sha256:test',
        temperature: null,
        topP: null,
        seed: null,
        responseSchema: false,
        thinkingBudget: null,
        retries: 2,
      },
      // The status run started on 11-07, so the R4 log window must be explicit;
      // without it the new default window correctly excludes the older lines.
      since: '2026-11-06T21:00:00.000Z',
      rejectedLogText: [
        '2026-11-06T21:33:50.038Z\thypermart\tJAWA-10.jpg\tItem A\tprice_missing',
        '2026-11-06T21:33:51.000Z\thypermart\tJAWA-10.jpg\tItem B\tprice_invalid: 0',
      ].join('\n'),
      rejectedLogPath: 'rejected-items.log',
      catalog: {
        entries: {
          a: {
            lastStoreSlug: 'hypermart',
            name: 'A 500 g',
            unit: null,
            brand: null,
            lastPrice: 1000,
          },
          b: {
            lastStoreSlug: 'hypermart',
            name: 'B 500 g',
            unit: '500 g',
            brand: 'B',
            lastPrice: 3000,
          },
        },
      },
      now: new Date('2026-11-07T00:00:00.000Z'),
    })
    const store = report.stores[0]!
    expect(store.pages).toEqual({ found: 8, failed: 1, empty: 1 })
    expect(store.items.accepted).toBe(177)
    expect(store.items.rejected).toBe(75)
    expect(store.rejects).toEqual({
      price_missing: 1,
      price_invalid: 1,
      name_too_short: 0,
      banner_like: 0,
      price_text_mismatch: 0,
      bblm_tier_pricing: 0,
      member_pair_missing: 0,
      price_date_mismatch: 0,
      tile_unextracted: 0,
      other: 0,
    })
    expect(store.quality.source).toBe('catalog-last-sighting')
    expect(store.quality.items).toBe(2)
    expect(store.quality.unitMissing).toBe(1)
    expect(store.quality.medianPrice).toBe(3000)
    expect(store.failure?.code).toBe('publish_auth')
    expect(store.rejectsSampled).toBe(2)
    expect(report.run.match?.provisional).toBe(3)
    expect(report.run.failure?.code).toBe('publish_auth')
    expect(renderMetricsMarkdown(report)).toContain('2/75')
  })

  it('filters report rows when --stores is supplied', () => {
    const report = buildMetricsReport({
      status: {
        runStartedAt: '2026-11-07T04:30:32.373Z',
        stage: 'done',
        stores: { hypermart: { itemsExtracted: 1 }, yogya: { itemsExtracted: 2 } },
      },
      prompt: {
        model: 'gemini-3.8-flash',
        promptHash: 'sha256:test',
        temperature: null,
        topP: null,
        seed: null,
        responseSchema: false,
        thinkingBudget: null,
        retries: 2,
      },
      stores: ['yogya'],
    })
    expect(report.stores.map((store) => store.store)).toEqual(['yogya'])
  })

  it('computes duplicateNameRate on the unit-agnostic normalized name', () => {
    const report = buildMetricsReport({
      status: {
        runStartedAt: '2026-11-07T04:30:32.373Z',
        stage: 'done',
        stores: { hypermart: { itemsExtracted: 3, itemsRejected: 0 } },
      },
      prompt: {
        model: 'gemini-3.8-flash',
        promptHash: 'sha256:test',
        temperature: null,
        topP: null,
        seed: null,
        responseSchema: false,
        thinkingBudget: null,
        retries: 2,
      },
      catalog: {
        entries: {
          a: { lastStoreSlug: 'hypermart', name: 'Dup 500 g', unit: '500 g', lastPrice: 1000 },
          b: { lastStoreSlug: 'hypermart', name: 'Dup 1 kg', unit: '1 kg', lastPrice: 2000 },
          c: { lastStoreSlug: 'hypermart', name: 'Solo 500 g', unit: '500 g', lastPrice: 3000 },
        },
      },
      now: new Date('2026-11-07T00:00:00.000Z'),
    })
    expect(report.stores[0]!.quality.items).toBe(3)
    expect(report.stores[0]!.quality.duplicateNameRate).toBeCloseTo(2 / 3)
  })

  it('ignores log lines older than the status run unless --since overrides', () => {
    const status = {
      runStartedAt: '2026-11-07T04:30:32.373Z',
      stage: 'done',
      stores: { hypermart: { itemsExtracted: 10, itemsRejected: 0 } },
    }
    const rejectedLogText = [
      '2026-11-06T21:33:50.038Z\thypermart\tJAWA-10.jpg\tItem A\tprice_missing',
    ].join('\n')
    const report = buildMetricsReport({
      status,
      prompt: {
        model: 'gemini-3.8-flash',
        promptHash: 'sha256:test',
        temperature: null,
        topP: null,
        seed: null,
        responseSchema: false,
        thinkingBudget: null,
        retries: 2,
      },
      rejectedLogText,
      rejectedLogPath: 'rejected-items.log',
      now: new Date('2026-11-07T00:00:00.000Z'),
    })
    expect(report.rejectedLog.lines).toBe(0)
    expect(report.stores[0]!.rejects).toEqual({
      price_missing: 0,
      price_invalid: 0,
      name_too_short: 0,
      banner_like: 0,
      price_text_mismatch: 0,
      bblm_tier_pricing: 0,
      member_pair_missing: 0,
      price_date_mismatch: 0,
      tile_unextracted: 0,
      other: 0,
    })

    const backfilled = buildMetricsReport({
      status,
      prompt: {
        model: 'gemini-3.8-flash',
        promptHash: 'sha256:test',
        temperature: null,
        topP: null,
        seed: null,
        responseSchema: false,
        thinkingBudget: null,
        retries: 2,
      },
      since: '2026-11-06T21:00:00.000Z',
      rejectedLogText,
      rejectedLogPath: 'rejected-items.log',
      now: new Date('2026-11-07T00:00:00.000Z'),
    })
    expect(backfilled.rejectedLog.lines).toBe(1)
  })
})
