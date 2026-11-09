// The decision report maths and rendering: accuracy + Wilson interval,
// calibration buckets/ECE, the agreement matrix, the selection rule, and byte
// stability. All fixtures; no network, no clock.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { describe, expect, it } from 'vite-plus/test'

import type { DecisionArmSummary } from './decision-report.js'
import {
  agreementBetween,
  buildDecisionReport,
  CALIBRATION_TOLERANCE,
  calibrationOf,
  CONFIDENCE_FLOOR,
  renderDecisionReport,
  selectionOf,
  shortLabel,
  wilsonInterval,
} from './decision-report.js'
import { decisionRunFile } from './decision-samples.js'
import { listDecisionRuns, writeDecisionRun } from './decision-store.js'
import { stableJson } from './store.js'
import { decisionRunFixture, makeDecisionRepo } from './decision-test-helpers.js'

describe('wilson interval', () => {
  it('returns a non-degenerate interval at the edge of a small sample', () => {
    // 60/60 correct: the normal approximation would be p ± 0, Wilson is not.
    const interval = wilsonInterval(60, 60)!
    expect(interval.high).toBe(1)
    expect(interval.low).toBeGreaterThan(0.9)
    expect(interval.low).toBeLessThan(0.95)
  })

  it('brackets the point estimate and is symmetric around 50%', () => {
    const interval = wilsonInterval(30, 60)!
    expect(interval.low).toBeLessThan(0.5)
    expect(interval.high).toBeGreaterThan(0.5)
    expect(interval.low + interval.high).toBeCloseTo(1, 6)
  })

  it('returns null for an empty sample', () => {
    expect(wilsonInterval(0, 0)).toBeNull()
  })
})

describe('calibration', () => {
  it('reports a calibrated bucket when confidence matches observed accuracy', () => {
    const answers = Array.from({ length: 10 }, () => ({ confidence: 0.9, correct: true }))
    const calibration = calibrationOf(answers)
    expect(calibration.items).toBe(10)
    expect(calibration.ece).toBeCloseTo(0.1, 6)
    // 0.9 stated vs 1.0 observed is a 0.1 gap: at the tolerance, calibrated.
    expect(calibration.calibrated).toBe(true)
    const bucket = calibration.buckets.find((entry) => entry.label === '0.80–0.95')!
    expect(bucket.count).toBe(10)
    expect(bucket.correct).toBe(10)
  })

  it('flags an over-confident model as not calibrated', () => {
    const answers = [
      ...Array.from({ length: 10 }, () => ({ confidence: 0.99, correct: true })),
      ...Array.from({ length: 10 }, () => ({ confidence: 0.99, correct: false })),
    ]
    const calibration = calibrationOf(answers)
    // Stated 0.99, observed 0.5: ECE 0.49, far above the 0.10 tolerance.
    expect(calibration.ece).toBeCloseTo(0.49, 6)
    expect(calibration.calibrated).toBe(false)
    expect(calibration.buckets.find((bucket) => bucket.label === '≥ 0.99')!.count).toBe(20)
  })

  it('buckets every confidence on the documented edges', () => {
    const calibration = calibrationOf([
      { confidence: 0.49, correct: false },
      { confidence: 0.5, correct: false },
      { confidence: 0.6, correct: true },
      { confidence: 0.8, correct: true },
      { confidence: 0.95, correct: true },
      { confidence: 0.99, correct: true },
    ])
    const counts = Object.fromEntries(
      calibration.buckets.map((bucket) => [bucket.label, bucket.count])
    )
    expect(counts).toEqual({
      '< 0.50': 1,
      '0.50–0.60': 1,
      '0.60–0.80': 1,
      '0.80–0.95': 1,
      '0.95–0.99': 1,
      '≥ 0.99': 1,
    })
  })
})

describe('agreement', () => {
  it('matches by entry id, counts only both-answered rows and applies the floor', () => {
    const repo = makeDecisionRepo()
    try {
      const left = decisionRunFixture({
        samples: repo.decision,
        model: 'a/left',
        choices: {
          [repo.decision.names[0]!.sourceEntryId]: 'susu-uht',
          [repo.decision.names[1]!.sourceEntryId]: 'beras',
          [repo.decision.names[2]!.sourceEntryId]: 'alat-mandi',
        },
      })
      // Right splits on the second sample name and is unsure on the third.
      const right = decisionRunFixture({
        samples: repo.decision,
        model: 'b/right',
        choices: {
          [repo.decision.names[1]!.sourceEntryId]: 'lainnya',
          [repo.decision.names[2]!.sourceEntryId]: 'lainnya',
        },
        confidences: { [repo.decision.names[2]!.sourceEntryId]: 0.2 },
      })
      const pair = agreementBetween(left, right)
      expect(pair.bothAnswered).toBe(3)
      expect(pair.agree).toBe(1)
      expect(pair.agreementPct).toBeCloseTo(100 / 3, 6)
      expect(pair.confidentBoth).toBe(2)
      expect(pair.confidentAgree).toBe(1)
      expect(pair.confidentAgreementPct).toBe(50)
      expect(pair.disagreements).toHaveLength(2)
      expect(pair.disagreements[0]!.name).toBe(repo.decision.names[1]!.name)
      // Sorted by the lower confidence first: the 0.9/0.9 split beats the 0.9/0.2 one.
      expect(pair.disagreements[0]!.rightConfidence).toBe(0.9)
      expect(CONFIDENCE_FLOOR).toBe(0.6)
    } finally {
      repo.cleanup()
    }
  })

  it('does not count a failed call as a disagreement', () => {
    const repo = makeDecisionRepo()
    try {
      const left = decisionRunFixture({ samples: repo.decision, model: 'a/left' })
      const right = decisionRunFixture({
        samples: repo.decision,
        model: 'b/right',
        answers: { [repo.decision.names[0]!.sourceEntryId]: false },
      })
      const pair = agreementBetween(left, right)
      expect(pair.bothAnswered).toBe(2)
      expect(pair.agree).toBe(2)
      expect(pair.disagreements).toHaveLength(0)
    } finally {
      repo.cleanup()
    }
  })
})

describe('selection rule', () => {
  function arm(overrides: Partial<DecisionArmSummary> & { model: string }): DecisionArmSummary {
    return {
      modelSlug: overrides.model.replace(/[^a-z0-9]+/gi, '-').toLowerCase(),
      runFile: '',
      baseline: false,
      resolvedModels: [],
      calls: 0,
      answered: 0,
      failed: 0,
      coveragePct: 100,
      sampleNames: 0,
      sampleAnswered: 0,
      goldItems: 0,
      goldAnswered: 0,
      goldCorrect: 0,
      accuracyPct: null,
      accuracyInterval: null,
      goldMisses: [],
      promptTokens: 0,
      completionTokens: 0,
      costUsd: 0,
      costMissing: 0,
      costPerThousandUsd: null,
      p50LatencyMs: null,
      p95LatencyMs: null,
      maxLatencyMs: null,
      calibration: { items: 0, buckets: [], ece: null, calibrated: null },
      ...overrides,
    }
  }

  it('picks the cheapest arm whose interval overlaps the best accuracy', () => {
    const arms = [
      arm({
        model: 'a/pricey',
        accuracyPct: 95,
        accuracyInterval: { lowPct: 86, highPct: 99, level: 0.95 },
        costPerThousandUsd: 0.1,
      }),
      arm({
        model: 'b/cheap',
        accuracyPct: 88,
        accuracyInterval: { lowPct: 77, highPct: 94, level: 0.95 },
        costPerThousandUsd: 0.03,
      }),
      arm({
        model: 'c/separated',
        accuracyPct: 50,
        accuracyInterval: { lowPct: 38, highPct: 62, level: 0.95 },
        costPerThousandUsd: 0.01,
      }),
    ]
    const selection = selectionOf(arms)
    expect(selection.bestAccuracy?.modelSlug).toBe('a-pricey')
    // c is cheaper but its interval does not overlap the best, so it is out.
    expect(selection.recommended?.modelSlug).toBe('b-cheap')
    expect(selection.cheapest?.modelSlug).toBe('c-separated')
  })
})

describe('report assembly and rendering', () => {
  function makeRuns() {
    const repo = makeDecisionRepo()
    const firstGold = repo.decision.gold.items[0]!
    const secondGold = repo.decision.gold.items[1]!
    const first = decisionRunFixture({
      samples: repo.decision,
      model: 'perplexity/pplx-decider-v1.2',
    })
    const second = decisionRunFixture({
      samples: repo.decision,
      model: 'perplexity/pplx-decider-flash-v1.2',
      choices: { [secondGold.sourceEntryId]: 'snack' },
      cost: 0.00000174,
    })
    const third = decisionRunFixture({
      samples: repo.decision,
      model: '~typesafe/jev-latest',
      confidences: { [firstGold.sourceEntryId]: 0.7 },
      cost: 0.0001085,
    })
    for (const run of [first, second, third]) writeDecisionRun(repo.root, run)
    return { repo, first, second, third }
  }

  it('scores gold accuracy, cost per 1,000, coverage and latency per arm', () => {
    const { repo } = makeRuns()
    try {
      const report = buildDecisionReport({
        root: repo.root,
        baseline: 'perplexity/pplx-decider-v1.2',
        defaultModel: 'perplexity/pplx-decider-v1.2',
      })
      expect(report.runs).toBe(3)
      expect(report.arms).toHaveLength(3)
      expect(report.baseline?.modelSlug).toBe('perplexity-pplx-decider-v1-2')
      expect(report.arms[0]!.baseline).toBe(true)
      const baseline = report.arms.find((arm) => arm.baseline)!
      expect(baseline.goldAnswered).toBe(2)
      expect(baseline.goldCorrect).toBe(2)
      expect(baseline.accuracyPct).toBe(100)
      expect(baseline.accuracyInterval).not.toBeNull()
      expect(baseline.coveragePct).toBe(100)
      expect(baseline.costPerThousandUsd).toBeCloseTo(0.00348, 9)
      expect(baseline.p50LatencyMs).toBe(800)
      expect(baseline.p95LatencyMs).toBe(800)
      const flash = report.arms.find((arm) => arm.model.includes('flash'))!
      expect(flash.goldCorrect).toBe(1)
      expect(flash.accuracyPct).toBe(50)
      expect(flash.goldMisses).toHaveLength(1)
      expect(flash.goldMisses[0]!.expected).toBe('beras')
      expect(flash.goldMisses[0]!.answered).toBe('snack')
      expect(flash.costPerThousandUsd).toBeCloseTo(0.00174, 9)
      expect(report.pairs).toHaveLength(3)
      expect(report.totalCalls).toBe(9)
      expect(report.totalCostUsd).toBeCloseTo(3 * 0.00000348 + 3 * 0.00000174 + 3 * 0.0001085, 9)
      expect(shortLabel('~typesafe/jev-latest')).toBe('jev-latest')
      expect(listDecisionRuns(repo.root)).toHaveLength(3)
    } finally {
      repo.cleanup()
    }
  })

  it('renders the tables, the CI, both agreement matrices and the calibration verdict', () => {
    const { repo } = makeRuns()
    try {
      const report = buildDecisionReport({ root: repo.root, baseline: null })
      const markdown = renderDecisionReport(report)
      expect(markdown).toContain('# Decision benchmark report')
      expect(markdown).toContain('## Agreement matrix (raw)')
      expect(markdown).toContain('## Agreement matrix (both confidence ≥ 0.60)')
      expect(markdown).toContain('## Is confidence calibrated?')
      expect(markdown).toContain('95% CI')
      expect(markdown).toContain('Gold accuracy')
      expect(markdown).toContain('Cost / 1,000')
      expect(markdown).toContain('## Selection')
      expect(markdown).toContain('ECE')
      expect(markdown).toContain('pplx-decider-v1.2')
      expect(markdown).toContain('## Gold misses')
      expect(markdown).toContain('## Where the arms disagree')
      expect(markdown).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:/)
      // Calibration tolerance is named, not hidden.
      expect(markdown).toContain(CALIBRATION_TOLERANCE.toFixed(2))
      // A deterministic render: same inputs, same bytes.
      expect(renderDecisionReport(buildDecisionReport({ root: repo.root, baseline: null }))).toBe(
        markdown
      )
    } finally {
      repo.cleanup()
    }
  })

  it('refuses a run whose declared coverage or taxonomy does not match the samples', () => {
    const { repo } = makeRuns()
    try {
      const runs = listDecisionRuns(repo.root)
      const target = runs[0]!
      const filePath = decisionRunFile(repo.root, target.modelSlug)
      const goldItems = target.sets.goldItems - 1
      writeFileSync(
        filePath,
        stableJson({
          ...target,
          sets: { ...target.sets, goldItems },
          totals: { ...target.totals, goldItems },
        })
      )
      expect(() => buildDecisionReport({ root: repo.root, baseline: null })).toThrow(
        /but the committed samples have/
      )
    } finally {
      repo.cleanup()
    }
  })

  it('refuses a baseline that is not a committed run', () => {
    const { repo } = makeRuns()
    try {
      expect(() => buildDecisionReport({ root: repo.root, baseline: 'not/a-model' })).toThrow(
        /is not a committed decision run/
      )
      // A run slug is accepted as a baseline token too.
      const report = buildDecisionReport({
        root: repo.root,
        baseline: 'typesafe-jev-latest',
      })
      expect(report.baseline?.modelSlug).toBe('typesafe-jev-latest')
    } finally {
      repo.cleanup()
    }
  })

  it('writes a report that is byte-identical on regeneration', () => {
    const { repo } = makeRuns()
    try {
      const first = buildDecisionReport({ root: repo.root, baseline: null })
      const firstText = renderDecisionReport(first)
      const reportPath = path.join(repo.root, 'benchmarks/decisions/report.md')
      mkdirSync(path.dirname(reportPath), { recursive: true })
      writeFileSync(reportPath, firstText)
      const second = buildDecisionReport({ root: repo.root, baseline: null })
      expect(renderDecisionReport(second)).toBe(firstText)
      expect(readFileSync(reportPath, 'utf8')).toBe(firstText)
    } finally {
      repo.cleanup()
    }
  })
})
