// Report-math tests: agreement (overall and confidence-gated), cost per 1,000
// decisions from the API's own usage.cost, latency percentiles, coverage,
// failure breakdown and the Markdown rendering. Pure fixtures, no calls.

import { describe, expect, it } from 'vite-plus/test'

import {
  bucketOf,
  buildReport,
  CONFIDENCE_BUCKETS,
  CONFIDENCE_FLOOR,
  formatUsd,
  percentile,
  renderMarkdown,
} from './report.js'
import type { BenchMeta, CallRecord } from './types.js'

const JEV = { id: 'jev', label: 'Jev', model: '~typesafe/jev-latest' }
const PPLX = { id: 'pplx', label: 'Perplexity decider', model: 'perplexity/pplx-decider-v1.2' }

function record(overrides: Partial<CallRecord>): CallRecord {
  return {
    ts: '2026-01-01T00:00:00.000Z',
    arm: JEV.id,
    label: JEV.label,
    model: JEV.model,
    name: 'A',
    ok: true,
    choice: 'snack',
    confidence: 0.9,
    probabilities: null,
    cost_usd: 0.00001,
    input_tokens: 1000,
    output_tokens: 10,
    latency_ms: 100,
    attempts: 1,
    http_status: 200,
    resolved_model: 'typesafe/jev-1.14-20261014',
    provider: 'TypeSafe',
    failure: null,
    error: null,
    ...overrides,
  }
}

const pplx = (overrides: Partial<CallRecord>): CallRecord =>
  record({
    arm: PPLX.id,
    label: PPLX.label,
    model: PPLX.model,
    cost_usd: 0.000002,
    provider: 'Makora',
    resolved_model: 'perplexity/pplx-decider-v1.2-20261016',
    ...overrides,
  })

/**
 * Four names, one failed call:
 *   A: both snack            (agree, both confident)
 *   B: jev snack / pplx minyak-goreng (disagree, both confident)
 *   C: both minyak-goreng    (agree, both confident)
 *   D: both lainnya, jev 0.4 (agree, not confident on the jev side)
 *   E: jev failed 429, pplx answered
 */
const RECORDS: CallRecord[] = [
  record({ name: 'A', choice: 'snack', confidence: 0.95, latency_ms: 100 }),
  record({ name: 'B', choice: 'snack', confidence: 0.95, latency_ms: 200 }),
  record({ name: 'C', choice: 'minyak-goreng', confidence: 0.95, latency_ms: 300 }),
  record({ name: 'D', choice: 'lainnya', confidence: 0.4, latency_ms: 400 }),
  record({
    name: 'E',
    ok: false,
    choice: null,
    confidence: null,
    cost_usd: null,
    failure: 'rate_limited',
    error: 'HTTP 429',
    http_status: 429,
    resolved_model: null,
  }),
  pplx({ name: 'A', choice: 'snack', confidence: 0.9, latency_ms: 50 }),
  pplx({ name: 'B', choice: 'minyak-goreng', confidence: 0.9, latency_ms: 60 }),
  pplx({ name: 'C', choice: 'minyak-goreng', confidence: 0.9, latency_ms: 70 }),
  pplx({ name: 'D', choice: 'lainnya', confidence: 0.9, latency_ms: 80 }),
  pplx({ name: 'E', choice: 'snack', confidence: 0.8, latency_ms: 90 }),
]

function meta(arms = [JEV, PPLX]): BenchMeta {
  return {
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:01:00.000Z',
    namesFile: '/tmp/names.txt',
    namesSha256: 'a'.repeat(64),
    namesTotal: 5,
    namesUnique: 5,
    declaredCount: 5,
    warnings: [],
    arms,
    concurrency: 4,
    retries: 2,
    maxCalls: 20,
    endpoint: 'https://openrouter.ai/api/alpha/decisions',
    command: 'run --names /tmp/names.txt',
  }
}

function report(records: CallRecord[] = RECORDS, info: BenchMeta | null = meta()) {
  return buildReport({
    records,
    meta: info,
    runDir: '.decision-bench/run-test',
    generatedAt: '2026-01-01T00:02:00.000Z',
  })
}

describe('buildReport — arms', () => {
  it('counts answered calls, coverage and the failure breakdown', () => {
    const jev = report().arms.find((arm) => arm.id === 'jev')!
    expect(jev.attempted).toBe(5)
    expect(jev.answered).toBe(4)
    expect(jev.failed).toBe(1)
    expect(jev.coveragePct).toBe(80)
    expect(jev.failures).toEqual([{ code: 'rate_limited', count: 1 }])
  })

  it('computes cost per 1,000 decisions from the measured usage.cost', () => {
    const built = report()
    const jev = built.arms.find((arm) => arm.id === 'jev')!
    const perplexity = built.arms.find((arm) => arm.id === 'pplx')!
    // jev: 4 answered × $0.00001 = $0.00004 → $0.01 / 1,000.
    expect(jev.totalCostUsd).toBeCloseTo(0.00004, 12)
    expect(jev.meanCostUsd).toBeCloseTo(0.00001, 12)
    expect(jev.costPerThousandUsd).toBeCloseTo(0.01, 12)
    // pplx: 5 answered × $0.000002 = $0.00001 → $0.002 / 1,000.
    expect(perplexity.costPerThousandUsd).toBeCloseTo(0.002, 12)
    expect(built.cheapest).toEqual({
      id: 'pplx',
      label: 'Perplexity decider',
      costPerThousandUsd: 0.002,
    })
    expect(built.costSpread).toBeCloseTo(5, 12)
    expect(built.totalCostUsd).toBeCloseTo(0.00005, 12)
    expect(built.totalCalls).toBe(10)
    expect(built.totalAnswered).toBe(9)
  })

  it('computes confidence stats, buckets and latency percentiles', () => {
    const jev = report().arms.find((arm) => arm.id === 'jev')!
    expect(jev.meanConfidence).toBeCloseTo((0.95 + 0.95 + 0.95 + 0.4) / 4, 12)
    expect(jev.medianConfidence).toBeCloseTo(0.95, 12)
    expect(jev.p50LatencyMs).toBe(200)
    expect(jev.p95LatencyMs).toBe(400)
    expect(jev.confidenceBuckets.map((bucket) => bucket.count)).toEqual([1, 0, 0, 0, 3, 0])
    expect(jev.distinctChoices).toBe(3)
    expect(jev.topChoices[0]).toEqual({ choice: 'snack', count: 2 })
  })

  it('keeps the configured arm order (meta), even when records arrive out of order', () => {
    const built = report(RECORDS, meta([PPLX, JEV]))
    expect(built.arms.map((arm) => arm.id)).toEqual(['pplx', 'jev'])
    expect(built.pairs[0]!.left).toBe('pplx')
  })

  it('derives arms from the records when no meta exists', () => {
    const built = report(RECORDS, null)
    expect(built.arms.map((arm) => arm.id)).toEqual(['jev', 'pplx'])
    expect(built.names).toEqual({ total: 5, unique: 5 })
  })
})

describe('buildReport — agreement', () => {
  it('matches rows by name: 3 of 4 both-answered rows agree', () => {
    const pair = report().pairs[0]!
    expect(pair).toMatchObject({
      left: 'jev',
      right: 'pplx',
      bothAnswered: 4,
      agree: 3,
      agreementPct: 75,
    })
    expect(pair.disagreements).toHaveLength(1)
    expect(pair.disagreements[0]).toEqual({
      name: 'B',
      leftChoice: 'snack',
      leftConfidence: 0.95,
      rightChoice: 'minyak-goreng',
      rightConfidence: 0.9,
    })
  })

  it('restricts the confident view to rows where BOTH arms clear 0.60', () => {
    const pair = report().pairs[0]!
    // A, B and C clear the floor on both sides; D's jev answer (0.4) does not.
    expect(pair.confidentBoth).toBe(3)
    expect(pair.confidentAgree).toBe(2)
    expect(pair.confidentAgreementPct).toBeCloseTo(66.6666, 3)
  })

  it('excludes failed calls from every agreement denominator', () => {
    const pair = report().pairs[0]!
    // E's jev call failed, so E cannot contribute to bothAnswered.
    expect(pair.bothAnswered).toBe(4)
  })

  it('sorts the disagreement shortlist by the weaker confidence, descending', () => {
    const records = [
      record({ name: 'low', choice: 'snack', confidence: 0.61 }),
      record({ name: 'high', choice: 'snack', confidence: 0.99 }),
      pplx({ name: 'low', choice: 'buah', confidence: 0.7 }),
      pplx({ name: 'high', choice: 'buah', confidence: 0.98 }),
    ]
    const pair = report(records, null).pairs[0]!
    expect(pair.disagreements.map((row) => row.name)).toEqual(['high', 'low'])
  })
})

describe('buildReport — measurement guards', () => {
  it('keeps unpriced answers out of the measured cost mean and says so', () => {
    const built = report(
      [record({ name: 'A', cost_usd: 0.001 }), record({ name: 'B', cost_usd: null })],
      null
    )
    const jev = built.arms[0]!
    expect(jev.answered).toBe(2)
    expect(jev.unpricedAnswered).toBe(1)
    expect(jev.totalCostUsd).toBeCloseTo(0.001, 12)
    // Only the priced call enters the denominator: $0.001/call, not $0.0005.
    expect(jev.meanCostUsd).toBeCloseTo(0.001, 12)
    expect(jev.costPerThousandUsd).toBeCloseTo(1, 12)
    expect(renderMarkdown(built)).toContain('returned no `usage.cost`')
  })

  it('counts duplicate (name, arm) cells instead of collapsing them silently', () => {
    const built = report(
      [
        record({ name: 'A', choice: 'snack', cost_usd: 0.001 }),
        record({ name: 'A', choice: 'minyak-goreng', cost_usd: 0.001 }),
        pplx({ name: 'A', choice: 'snack' }),
      ],
      null
    )
    expect(built.duplicateCells).toBe(1)
    expect(built.arms[0]!.attempted).toBe(2)
    expect(built.pairs[0]!.bothAnswered).toBe(1)
    expect(renderMarkdown(built)).toContain('appeared more than once')
  })
})

describe('confident agreement boundary', () => {
  const pairFor = (left: number, right: number) =>
    report(
      [
        record({ name: 'X', choice: 'snack', confidence: left }),
        pplx({ name: 'X', choice: 'snack', confidence: right }),
      ],
      null
    ).pairs[0]!

  it('counts a row where both arms answered exactly 0.60', () => {
    expect(CONFIDENCE_FLOOR).toBe(0.6)
    const pair = pairFor(0.6, 0.6)
    expect(pair.confidentBoth).toBe(1)
    expect(pair.confidentAgree).toBe(1)
    // The rendered table names the floor it actually uses.
    expect(
      renderMarkdown(
        report(
          [
            record({ name: 'X', choice: 'snack', confidence: 0.6 }),
            pplx({ name: 'X', choice: 'snack', confidence: 0.6 }),
          ],
          null
        )
      )
    ).toContain('Both ≥ 0.60')
  })

  it('excludes a row that is just under the floor', () => {
    const pair = pairFor(0.599, 0.9)
    expect(pair.confidentBoth).toBe(0)
    expect(pair.confidentAgreementPct).toBeNull()
  })
})

describe('percentiles and buckets', () => {
  it('uses nearest-rank percentiles', () => {
    expect(percentile([], 0.5)).toBeNull()
    expect(percentile([400, 100, 300, 200], 0.5)).toBe(200)
    expect(percentile([400, 100, 300, 200], 0.95)).toBe(400)
    expect(percentile([10, 20, 30, 40, 50], 0.5)).toBe(30)
  })

  it('puts bucket boundaries in the higher bucket', () => {
    expect(bucketOf(0.49)).toBe('< 0.50')
    expect(bucketOf(0.5)).toBe('0.50–0.60')
    expect(bucketOf(0.6)).toBe('0.60–0.80')
    expect(bucketOf(0.95)).toBe('0.95–0.99')
    expect(bucketOf(0.99)).toBe('≥ 0.99')
    expect(CONFIDENCE_BUCKETS.map((bucket) => bucket.label)).toHaveLength(6)
  })
})

describe('renderMarkdown', () => {
  it('leads with the measured cost per 1,000 decisions', () => {
    const markdown = renderMarkdown(report())
    expect(markdown).toContain(
      '**Cost per 1,000 decisions (measured from `usage.cost`):** ' +
        'Perplexity decider $0.0020 · Jev $0.0100 — cheapest is Perplexity decider, 5.0× below the most expensive arm.'
    )
    expect(markdown).toContain(
      '| Arm | Model | Answered | Coverage | Mean conf | p50 | p95 | Total cost | Cost / 1,000 |'
    )
    expect(markdown).toContain(
      '| Jev | `~typesafe/jev-latest` | 4/5 | 80.0 % | 0.812 | 200 ms | 400 ms | $0.000040 | $0.0100 |'
    )
  })

  it('renders the agreement table, confidence distribution and choice spread', () => {
    const markdown = renderMarkdown(report())
    expect(markdown).toContain('| Jev ↔ Perplexity decider | 4 | 3 | 75.0 % | 3 | 2 | 66.7 % |')
    expect(markdown).toContain(
      '| Arm | < 0.50 | 0.50–0.60 | 0.60–0.80 | 0.80–0.95 | 0.95–0.99 | ≥ 0.99 | Mean | Median |'
    )
    expect(markdown).toContain('| Jev | 1 | 0 | 0 | 0 | 3 | 0 | 0.812 | 0.950 |')
    expect(markdown).toContain('| Perplexity decider | 3 | minyak-goreng 2, snack 2, lainnya 1 |')
  })

  it('reports failures and the disagreeing names with both answers', () => {
    const markdown = renderMarkdown(report())
    expect(markdown).toContain('| Jev | rate_limited | 1 |')
    expect(markdown).toContain('### Jev ↔ Perplexity decider — 1/4 rows (25.0 %)')
    expect(markdown).toContain('| B | snack (0.950) | minyak-goreng (0.900) |')
    expect(markdown).toContain('No human labels are used')
  })

  it('says so when nothing failed', () => {
    const clean = RECORDS.filter((row) => row.ok)
    expect(renderMarkdown(report(clean, null))).toContain('No failed calls: 9/9 answered.')
  })
})

describe('formatUsd', () => {
  it('keeps per-decision costs precise enough to compare', () => {
    expect(formatUsd(null)).toBe('—')
    expect(formatUsd(0)).toBe('$0')
    expect(formatUsd(0.000014448)).toBe('$0.000014')
    expect(formatUsd(0.002)).toBe('$0.0020')
    expect(formatUsd(0.0144)).toBe('$0.0144')
    expect(formatUsd(1.5)).toBe('$1.50')
  })
})
