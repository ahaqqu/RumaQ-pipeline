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
  selectionOf,
  wilsonInterval,
} from './decision-report.js'
import { renderDecisionReport, shortLabel } from './decision-report-render.js'
import {
  DECISION_GOLD_FILE,
  DECISION_SAMPLES_DIR,
  decisionRunFile,
  generateDecisionSamples,
  loadDecisionSamples,
} from './decision-samples.js'
import { decisionTotals } from './decision.js'
import { listDecisionRuns, writeDecisionRun } from './decision-store.js'
import { stableJson } from './store.js'
import {
  decisionRunFixture,
  makeDecisionRepo,
  writeArchivedDecisionRun,
} from './decision-test-helpers.js'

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

  it('pins the published 95% bounds so a wrong quantile cannot pass', () => {
    // The report's headline intervals. A different z (e.g. the 99% quantile)
    // still satisfies "low > 0.9 < 0.95" above, but not these values.
    expect(wilsonInterval(60, 60)!.low).toBeCloseTo(0.9398, 4)
    const oneMiss = wilsonInterval(59, 60)!
    expect(oneMiss.low).toBeCloseTo(0.9114, 4)
    expect(oneMiss.high).toBeCloseTo(0.9971, 4)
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
    // The table renders in this order; a reordered bucket array is a mis-sort
    // even when every count is still right.
    expect(calibration.buckets.map((bucket) => bucket.label)).toEqual([
      '< 0.50',
      '0.50–0.60',
      '0.60–0.80',
      '0.80–0.95',
      '0.95–0.99',
      '≥ 0.99',
    ])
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
      samplesVersion: 2,
      samplesManifestHash: 'sha256:fixture',
      taxonomyVersion: 'v0.3',
      taxonomyHash: 'sha256:fixture',
      superseded: false,
      sampleOverlap: 0,
      resolvedModels: [],
      providers: [],
      calls: 0,
      answered: 0,
      failed: 0,
      coveragePct: 100,
      sampleNames: 0,
      sampleAnswered: 0,
      goldItems: 0,
      goldAnswered: 0,
      goldCorrect: 0,
      goldSha256: null,
      goldPinnedToCommitted: false,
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

  it('never recommends an arm that skipped a gold item', () => {
    const arms = [
      arm({
        model: 'a/complete',
        accuracyPct: 98,
        accuracyInterval: { lowPct: 91, highPct: 99.7, level: 0.95 },
        costPerThousandUsd: 0.1,
        goldAnswered: 60,
        goldItems: 60,
      }),
      arm({
        model: 'b/partial-cheapest',
        accuracyPct: 100,
        accuracyInterval: { lowPct: 20, highPct: 100, level: 0.95 },
        costPerThousandUsd: 0.01,
        goldAnswered: 1,
        goldItems: 60,
      }),
    ]
    const selection = selectionOf(arms)
    // The cheap arm's 100% is one lucky answer, not a comparable accuracy.
    expect(selection.recommended?.modelSlug).toBe('a-complete')
    expect(selection.reason).toContain('incomplete gold coverage')
    expect(selection.reason).toContain('b/partial-cheapest (1/60)')

    const noneComplete = selectionOf([arms[1]!])
    expect(noneComplete.recommended).toBeNull()
    expect(noneComplete.reason).toMatch(/No arm answered every gold item/)
  })

  it('only counts misses the best arm did not share, and names the expected label', () => {
    const miss = (id: string, name: string, answered: string, confidence: number) => ({
      id,
      name,
      sourceEntryId: id,
      expected: 'lainnya',
      answered,
      confidence,
      rationale:
        'lainnya: no bucket lists paper/stationery ("Tidak cocok dengan kategori mana pun di atas")',
    })
    const paper = miss('e1', 'Kertas Hvs A4 75gr', 'tissue-towel', 0.83)
    const other = miss('e2', 'Kertas F4', 'tissue-towel', 0.71)
    const best = arm({
      model: 'a/best',
      accuracyPct: 98.3,
      accuracyInterval: { lowPct: 91.1, highPct: 99.7, level: 0.95 },
      costPerThousandUsd: 0.1,
      goldAnswered: 60,
      goldItems: 60,
      goldMisses: [paper],
    })
    const cheap = arm({
      model: 'b/cheap',
      accuracyPct: 96.7,
      accuracyInterval: { lowPct: 89, highPct: 99.1, level: 0.95 },
      costPerThousandUsd: 0.03,
      goldAnswered: 60,
      goldItems: 60,
      goldMisses: [paper, other],
    })
    const selection = selectionOf([best, cheap])
    expect(selection.recommended?.modelSlug).toBe('b-cheap')
    // paper is shared, so only "other" is a miss the best arm did not make.
    expect(selection.reason).toContain('missed 1 gold item(s)')
    expect(selection.reason).toContain('Kertas F4')
    expect(selection.reason).not.toContain('Kertas Hvs A4 75gr')
    expect(selection.reason).toContain('the hand label is lainnya')
    expect(selection.reason).toContain('no bucket lists paper/stationery')
    // The rationale's own slug prefix is stripped, not printed twice.
    expect(selection.reason).not.toContain('lainnya: lainnya:')
    // The recommendation names the arm it is trading against.
    expect(selection.reason).toContain('a/best')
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
      // Drop one gold-covering call and declare a one-item gold set, consistently:
      // the parser's provenance block, totals and budget must all agree before the
      // report can reject the run against the committed samples' two gold items.
      const dropped = target.records.find((record) => record.sets.includes('gold'))!
      const records = target.records.filter((record) => record !== dropped)
      const sets = { ...target.sets, goldItems: 1 }
      writeFileSync(
        filePath,
        stableJson({
          ...target,
          budget: { ...target.budget, calls: records.length },
          sets,
          totals: decisionTotals(records, {
            sampleNames: sets.sampleNames,
            goldItems: sets.goldItems,
          }),
          goldMeasured: { items: 1, answered: 1, correct: 1 },
          records,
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

  it('scores accuracy over answered gold items and exposes the missing ones as coverage', () => {
    const repo = makeDecisionRepo()
    try {
      const gold = repo.decision.gold.items[0]!
      const run = decisionRunFixture({
        samples: repo.decision,
        model: 'a/partial',
        answers: { [gold.sourceEntryId]: false },
      })
      writeDecisionRun(repo.root, run)
      const report = buildDecisionReport({ root: repo.root, baseline: null })
      const arm = report.arms[0]!
      // One gold call failed: the denominator is the ANSWERED gold item (1), and
      // the interval's n follows it. Counting all gold items would report 50%.
      expect(arm.goldAnswered).toBe(1)
      expect(arm.goldCorrect).toBe(1)
      expect(arm.accuracyPct).toBe(100)
      expect(arm.accuracyInterval!.lowPct).toBeCloseTo(20.65, 2)
      expect(arm.coveragePct).toBeCloseTo(200 / 3, 6)
      expect(renderDecisionReport(report)).toContain('read Coverage beside accuracy')
    } finally {
      repo.cleanup()
    }
  })

  it('does not blame a moved gold pin when a MEASURED run answered no gold item', () => {
    const repo = makeDecisionRepo()
    try {
      // Every gold call fails. The run is still measured at the committed seal
      // (its gold pin IS the committed gold), so the "gold pins are not the
      // committed gold bytes" explanation would be a lie; per-arm "No answered
      // gold items" is the honest line.
      const answers = Object.fromEntries(
        repo.decision.gold.items.map((item) => [item.sourceEntryId, false])
      )
      const run = decisionRunFixture({
        samples: repo.decision,
        model: 'perplexity/pplx-decider-v1.2',
        answers,
      })
      writeDecisionRun(repo.root, run)
      const report = buildDecisionReport({ root: repo.root, baseline: null })
      const arm = report.arms[0]!
      expect(report.measuredRuns).toBe(1)
      expect(arm.goldPinnedToCommitted).toBe(true)
      expect(arm.calibration.items).toBe(0)
      const markdown = renderDecisionReport(report)
      expect(markdown).not.toContain('gold pins are not the committed gold bytes')
      expect(markdown).toContain('No answered gold items: calibration is not measurable.')
    } finally {
      repo.cleanup()
    }
  })

  it('does not invent a baseline when the production default is not committed', () => {
    const { repo } = makeRuns()
    try {
      const report = buildDecisionReport({
        root: repo.root,
        defaultModel: 'not/committed',
      })
      expect(report.productionDefault).toBe('not/committed')
      expect(report.baseline).toBeNull()
      expect(report.arms.every((arm) => !arm.baseline)).toBe(true)
    } finally {
      repo.cleanup()
    }
  })

  it('prints a run sealed at earlier sample bytes as superseded, not as current', () => {
    const repo = makeDecisionRepo()
    try {
      const run = decisionRunFixture({ samples: repo.decision, model: 'x/y' })
      // Same version, different manifest bytes: a re-seal under the same number.
      writeDecisionRun(repo.root, {
        ...run,
        samples: { ...run.samples, manifestHash: 'deadbeef' },
      })
      const report = buildDecisionReport({ root: repo.root, baseline: null })
      expect(report.supersededRuns).toBe(1)
      expect(report.arms[0]).toMatchObject({
        superseded: true,
        samplesVersion: 1,
        samplesManifestHash: 'deadbeef',
      })
      const markdown = renderDecisionReport(report)
      expect(markdown).toContain('**Superseded evidence.**')
      expect(markdown).toContain('v1 (superseded)')
      expect(markdown).toContain('This recommendation rests on superseded evidence')
      // The numbers themselves are the committed ones, untouched.
      expect(report.arms[0]!.goldCorrect).toBe(2)
    } finally {
      repo.cleanup()
    }
  })

  it('prints the seal notes, the gold re-label and the unmeasured warning', () => {
    const repo = makeDecisionRepo()
    try {
      // Seal v2 over the fixture v1 and measure one arm there.
      generateDecisionSamples({
        root: repo.root,
        version: 2,
        seed: 'test-seed',
        count: 3,
        created: '2026-02-02T00:00:00.000Z',
        notes: ['v2 was measured'],
      })
      const v2 = loadDecisionSamples(repo.root)
      writeDecisionRun(
        repo.root,
        decisionRunFixture({ samples: v2, model: 'perplexity/pplx-decider-v1.2' })
      )
      // Re-seal v3 over a gold edit: g01 records the label it replaced, so the
      // report can print the move without inferring it from a run.
      const goldPath = path.join(repo.root, DECISION_SAMPLES_DIR, DECISION_GOLD_FILE)
      const gold = JSON.parse(readFileSync(goldPath, 'utf8')) as {
        items: Array<Record<string, unknown>>
      }
      gold.items[0]!.previousExpected = 'beras'
      writeFileSync(goldPath, stableJson(gold))
      generateDecisionSamples({
        root: repo.root,
        version: 3,
        seed: 'test-seed',
        count: 3,
        created: '2026-03-03T00:00:00.000Z',
        notes: ['v3 is unmeasured by decision'],
      })
      const report = buildDecisionReport({ root: repo.root, baseline: null })
      expect(report.measuredRuns).toBe(0)
      expect(report.samples.notes).toEqual(['v3 is unmeasured by decision'])
      expect(report.samples.relabelled).toEqual([
        { name: 'Susu UHT Coklat', expected: 'susu-uht', previousExpected: 'beras' },
      ])
      const markdown = renderDecisionReport(report)
      expect(markdown).toContain('- **Seal note:** v3 is unmeasured by decision')
      expect(markdown).toContain(
        '- **Gold re-label:** `Susu UHT Coklat` now expects `susu-uht` (previously `beras`)'
      )
      expect(markdown).toContain('**Unmeasured by decision.**')
      expect(markdown).toContain('**0 measured at v3**')
      expect(markdown).toContain('Cheapest committed arm (history)')
    } finally {
      repo.cleanup()
    }
  })

  it('marks the committed v1 runs superseded once the samples move to v2', () => {
    const repo = makeDecisionRepo()
    try {
      const v1 = repo.decision
      const run = decisionRunFixture({ samples: v1, model: 'x/y' })
      writeDecisionRun(repo.root, run)
      // The documented bump: same seed/count, only the taxonomy seal moves.
      generateDecisionSamples({
        root: repo.root,
        version: 2,
        seed: 'test-seed',
        count: 3,
        created: '2026-02-02T00:00:00.000Z',
      })
      const report = buildDecisionReport({ root: repo.root, baseline: null })
      expect(report.samples.version).toBe(2)
      expect(report.supersededRuns).toBe(1)
      expect(report.arms[0]).toMatchObject({
        superseded: true,
        samplesVersion: 1,
        taxonomyVersion: v1.taxonomy.version,
      })
      // The run's own numbers survive the bump; nothing is re-estimated.
      expect(report.arms[0]!.goldCorrect).toBe(run.totals.goldItems)
      expect(report.totalCalls).toBe(run.records.length)
    } finally {
      repo.cleanup()
    }
  })

  it('keeps the archived v1 arm visible but ranks only the measured v2 arms', () => {
    const repo = makeDecisionRepo()
    try {
      const v1 = repo.decision
      const oldRun = decisionRunFixture({ samples: v1, model: 'a/older', cost: 0.00000001 })
      writeArchivedDecisionRun(repo.root, oldRun)
      // The documented bump: same seed/count, only the taxonomy seal moves.
      generateDecisionSamples({
        root: repo.root,
        version: 2,
        seed: 'test-seed',
        count: 3,
        created: '2026-02-02T00:00:00.000Z',
      })
      const v2 = loadDecisionSamples(repo.root)
      const newRun = decisionRunFixture({ samples: v2, model: 'a/newer', cost: 0.0001 })
      writeDecisionRun(repo.root, newRun)

      const report = buildDecisionReport({ root: repo.root, baseline: null })
      expect(report.runs).toBe(2)
      expect(report.measuredRuns).toBe(1)
      expect(report.supersededRuns).toBe(1)
      expect(report.measuredCalls).toBe(newRun.records.length)
      expect(report.measuredCostUsd).toBeCloseTo(newRun.totals.usage.cost, 9)
      // The archived arm is cheaper; if it were ranked it would win. Only the
      // measured generation is eligible, and a lone arm has no pair.
      expect(report.pairs).toHaveLength(0)
      expect(report.selection.recommended?.modelSlug).toBe(newRun.modelSlug)
      expect(report.selection.cheapest?.modelSlug).toBe(newRun.modelSlug)

      const oldArm = report.arms.find((arm) => arm.model === 'a/older')!
      expect(oldArm).toMatchObject({
        superseded: true,
        runFile: 'superseded/v1/a-older.json',
        samplesVersion: 1,
      })
      expect(report.arms.find((arm) => arm.model === 'a/newer')).toMatchObject({
        superseded: false,
        runFile: 'runs/a-newer.json',
        samplesVersion: 2,
      })
      const markdown = renderDecisionReport(report)
      expect(markdown).toContain('superseded/v1/a-older.json')
      expect(markdown).toContain('v1 (superseded)')
      expect(markdown).toContain('**1 measured at v2**')
      expect(markdown).toContain('**Selection uses the 1 v2 measurement(s) only.**')
    } finally {
      repo.cleanup()
    }
  })

  it('refuses current-generation evidence filed in the superseded archive', () => {
    const repo = makeDecisionRepo()
    try {
      const run = decisionRunFixture({ samples: repo.decision, model: 'a/current' })
      writeArchivedDecisionRun(repo.root, run)
      expect(() => buildDecisionReport({ root: repo.root, baseline: null })).toThrow(
        /archived under superseded\/ but was produced at the committed samples v1/
      )
    } finally {
      repo.cleanup()
    }
  })

  it('prints an archived accuracy frozen at measurement time across a gold re-seal', () => {
    const repo = makeDecisionRepo()
    try {
      const v1 = repo.decision
      const oldRun = decisionRunFixture({ samples: v1, model: 'a/old' })
      expect(oldRun.goldMeasured).toMatchObject({ items: 2, answered: 2, correct: 2 })
      writeArchivedDecisionRun(repo.root, oldRun)
      const v1GoldSha = v1.goldSha256

      // Relabel the two gold items (same ids and count, different expected
      // buckets), then re-seal as v2. Re-scoring the archived records against
      // this gold would report 0/2; the frozen v1 measurement must survive.
      const goldPath = path.join(repo.root, 'benchmarks/decisions/samples/gold.json')
      const gold = JSON.parse(readFileSync(goldPath, 'utf8')) as {
        items: Array<{ expected: string }>
      }
      const expected = ['beras', 'susu-uht']
      gold.items.forEach((item, index) => {
        item.expected = expected[index]!
      })
      writeFileSync(goldPath, stableJson(gold))
      generateDecisionSamples({
        root: repo.root,
        version: 2,
        seed: 'test-seed',
        count: 3,
        created: '2026-02-02T00:00:00.000Z',
      })
      const v2 = loadDecisionSamples(repo.root)
      expect(v2.goldSha256).not.toBe(v1GoldSha)

      const report = buildDecisionReport({ root: repo.root, baseline: null })
      const arm = report.arms.find((candidate) => candidate.model === 'a/old')!
      expect(arm.superseded).toBe(true)
      expect(arm.goldPinnedToCommitted).toBe(false)
      expect(arm.goldSha256).toBe(v1GoldSha)
      // The frozen number, not a re-score: the current labels would give 0/2.
      expect(arm.goldCorrect).toBe(2)
      expect(arm.goldAnswered).toBe(2)
      expect(arm.accuracyPct).toBe(100)
      const markdown = renderDecisionReport(report)
      expect(markdown).toContain('pinned gold `' + v1GoldSha + '` (different bytes')
      expect(markdown).toContain('accuracy frozen at measurement time')
    } finally {
      repo.cleanup()
    }
  })

  it('refuses each invalid gold-provenance variant with its own message', () => {
    const generateV2 = (root: string) =>
      generateDecisionSamples({
        root,
        version: 2,
        seed: 'test-seed',
        count: 3,
        created: '2026-02-02T00:00:00.000Z',
      })
    const cases: Array<{
      variant: string
      prepare: (root: string) => void
      message: RegExp
    }> = [
      {
        // G3: history without a pin would have to be re-scored to be printed.
        variant: 'archived without a pin',
        prepare: (root) => {
          const run = decisionRunFixture({ samples: loadDecisionSamples(root), model: 'old' })
          run.goldSha256 = null
          run.goldMeasured = null
          writeArchivedDecisionRun(root, run)
          generateV2(root)
        },
        message: /superseded run old \(samples v1\) has no gold provenance pin/,
      },
      {
        // G5: current evidence must carry the pin; there is no history excuse.
        variant: 'current without a pin',
        prepare: (root) => {
          const run = decisionRunFixture({ samples: loadDecisionSamples(root), model: 'current' })
          run.goldSha256 = null
          run.goldMeasured = null
          writeDecisionRun(root, run)
        },
        message: /current run current has no gold provenance/,
      },
      {
        // G6: the frozen value must agree with the records under current labels.
        variant: 'current frozen value',
        prepare: (root) => {
          const run = decisionRunFixture({ samples: loadDecisionSamples(root), model: 'current' })
          run.goldMeasured = { ...run.goldMeasured!, correct: 1 }
          writeDecisionRun(root, run)
        },
        message:
          /froze 1 correct gold answer\(s\) but its records yield 2 under the committed labels/,
      },
      {
        // G7: a pinned archive is cross-checked against the committed gold.
        variant: 'pinned archive frozen value',
        prepare: (root) => {
          const run = decisionRunFixture({ samples: loadDecisionSamples(root), model: 'archived' })
          run.goldMeasured = { ...run.goldMeasured!, correct: 1 }
          writeArchivedDecisionRun(root, run)
          generateV2(root)
        },
        message: /froze 1\/2 correct but its records yield 2 under the committed gold/,
      },
    ]
    for (const { variant, prepare, message } of cases) {
      const repo = makeDecisionRepo()
      try {
        prepare(repo.root)
        expect(() => buildDecisionReport({ root: repo.root, baseline: null }), variant).toThrow(
          message
        )
      } finally {
        repo.cleanup()
      }
    }
  })

  it('refuses a current run whose gold pin differs from the committed gold', () => {
    const repo = makeDecisionRepo()
    try {
      const run = decisionRunFixture({ samples: repo.decision, model: 'a/pinned' })
      run.goldSha256 = 'deadbeef'
      writeDecisionRun(repo.root, run)
      expect(() => buildDecisionReport({ root: repo.root, baseline: null })).toThrow(
        /pinned gold deadbeef/
      )
    } finally {
      repo.cleanup()
    }
  })

  it('refuses to carry a superseded run scored against a different gold set', () => {
    const repo = makeDecisionRepo()
    try {
      const run = decisionRunFixture({ samples: repo.decision, model: 'x/y' })
      let ghost = 0
      const ghosted = {
        ...run,
        records: run.records.map((record) =>
          record.sets.includes('gold') ? { ...record, sourceEntryId: `ghost-${ghost++}` } : record
        ),
        samples: { ...run.samples, manifestHash: 'deadbeef' },
      }
      writeDecisionRun(repo.root, ghosted)
      expect(() => buildDecisionReport({ root: repo.root, baseline: null })).toThrow(
        /different gold set/
      )
    } finally {
      repo.cleanup()
    }
  })

  it('refuses a run that declares a NEWER samples version than the committed one', () => {
    const repo = makeDecisionRepo()
    try {
      const run = decisionRunFixture({ samples: repo.decision, model: 'x/y' })
      writeDecisionRun(repo.root, { ...run, samples: { ...run.samples, version: 2 } })
      expect(() => buildDecisionReport({ root: repo.root, baseline: null })).toThrow(
        /newer than the committed samples v1/
      )
    } finally {
      repo.cleanup()
    }
  })

  it('prints the provider split when one arm was served by more than one provider', () => {
    const repo = makeDecisionRepo()
    try {
      const run = decisionRunFixture({ samples: repo.decision, model: 'x/y' })
      run.records[0]!.provider = 'Alpha'
      run.records[1]!.provider = 'Beta'
      run.records[2]!.provider = 'Beta'
      writeDecisionRun(repo.root, run)
      const markdown = renderDecisionReport(
        buildDecisionReport({ root: repo.root, baseline: null })
      )
      expect(markdown).toContain('**Provider routing:**')
      expect(markdown).toContain('Beta (2)')
      expect(markdown).toContain('Alpha (1)')
    } finally {
      repo.cleanup()
    }
  })

  it('names the production default so a recommendation is not read as a switch', () => {
    const repo = makeDecisionRepo()
    try {
      writeDecisionRun(
        repo.root,
        decisionRunFixture({
          samples: repo.decision,
          model: 'perplexity/pplx-decider-v1.2',
          cost: 0.00000348,
        })
      )
      writeDecisionRun(
        repo.root,
        decisionRunFixture({
          samples: repo.decision,
          model: 'perplexity/pplx-decider-flash-v1.2',
          cost: 0.00000174,
        })
      )
      const markdown = renderDecisionReport(
        buildDecisionReport({
          root: repo.root,
          baseline: null,
          defaultModel: 'perplexity/pplx-decider-v1.2',
        })
      )
      expect(markdown).toContain(
        '**Production default:** `perplexity/pplx-decider-v1.2` stays the default.'
      )
      expect(markdown).toContain('does not switch the default by itself')
    } finally {
      repo.cleanup()
    }
  })
})
