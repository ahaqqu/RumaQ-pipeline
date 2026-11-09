// Offline report for the decision task. Everything here is a pure function of
// the committed samples and run files: no network, no clock, no env. The
// rendered Markdown is byte-identical for the same inputs, which is what lets
// `./scripts/bench.sh report --task decision` be the only way the file is made
// (never hand-edited).
//
// What it answers, in the owner's terms:
//   - is the selected decider the best on an ABSOLUTE anchor (the hand-labelled
//     gold set), with a binomial confidence interval?
//   - what does a decision cost at 1,000 calls, and how fast is it (p50/p95)?
//   - do the arms agree, raw and when both are confident?
//   - is confidence calibrated (does 0.9 mean 90% right)?
//   - which names do they disagree on, so the taxonomy's ambiguous edges are
//     visible instead of averaged away?

import path from 'node:path'

import { BUCKETS } from '../../src/categorize/taxonomy.js'
import {
  DECISION_DIR,
  decisionReportFile,
  loadDecisionSamples,
  type DecisionSamples,
} from './decision-samples.js'
import type { DecisionProbe } from './decision-samples.js'
import { percentile } from './text.js'
import { listDecisionRuns, type DecisionRun } from './decision-store.js'
import type { DecisionRecord } from './decision.js'
import { BenchError, stableJson } from './store.js'

/** Both arms must clear this confidence for a row to count as "confident". */
export const CONFIDENCE_FLOOR = 0.6

/** The 95% binomial interval's normal quantile (Wilson score interval). */
export const WILSON_Z = 1.96

/** Expected calibration error at or below this counts as calibrated. */
export const CALIBRATION_TOLERANCE = 0.1

export const CONFIDENCE_BUCKETS: ReadonlyArray<{ label: string; min: number; max: number }> = [
  { label: '< 0.50', min: Number.NEGATIVE_INFINITY, max: 0.5 },
  { label: '0.50–0.60', min: 0.5, max: 0.6 },
  { label: '0.60–0.80', min: 0.6, max: 0.8 },
  { label: '0.80–0.95', min: 0.8, max: 0.95 },
  { label: '0.95–0.99', min: 0.95, max: 0.99 },
  { label: '≥ 0.99', min: 0.99, max: Number.POSITIVE_INFINITY },
]

export interface ConfidenceBucketReport {
  label: string
  count: number
  correct: number
  accuracyPct: number | null
  meanConfidence: number | null
}

export interface CalibrationReport {
  items: number
  buckets: ConfidenceBucketReport[]
  /** Weighted mean |accuracy − confidence| over non-empty buckets, 0–1. */
  ece: number | null
  calibrated: boolean | null
}

export interface Interval {
  lowPct: number
  highPct: number
  /** The confidence level, 0.95 for the Wilson interval. */
  level: number
}

/** One gold item an arm labelled differently from the hand-written label. */
export interface DecisionGoldMiss {
  id: string
  name: string
  sourceEntryId: string
  expected: string
  answered: string
  confidence: number
  rationale: string
}

export interface DecisionArmSummary {
  model: string
  modelSlug: string
  /** Repo-relative run file path, so a reader can open the evidence. */
  runFile: string
  baseline: boolean
  resolvedModels: string[]
  calls: number
  answered: number
  failed: number
  coveragePct: number
  sampleNames: number
  sampleAnswered: number
  goldItems: number
  goldAnswered: number
  goldCorrect: number
  /** correct / answered gold items; null when no gold item was answered. */
  accuracyPct: number | null
  accuracyInterval: Interval | null
  /** Wrong gold answers, most confident first (empty when the arm is perfect). */
  goldMisses: DecisionGoldMiss[]
  promptTokens: number
  completionTokens: number
  costUsd: number
  costMissing: number
  /** Mean measured cost of a priced answered call × 1,000. */
  costPerThousandUsd: number | null
  p50LatencyMs: number | null
  p95LatencyMs: number | null
  maxLatencyMs: number | null
  calibration: CalibrationReport
}

export interface DecisionDisagreement {
  name: string
  sourceEntryId: string
  leftChoice: string
  leftConfidence: number
  rightChoice: string
  rightConfidence: number
}

export interface DecisionPairSummary {
  left: string
  right: string
  bothAnswered: number
  agree: number
  agreementPct: number | null
  confidentBoth: number
  confidentAgree: number
  confidentAgreementPct: number | null
  disagreements: DecisionDisagreement[]
}

export interface DecisionSelection {
  bestAccuracy: { model: string; modelSlug: string } | null
  cheapest: { model: string; modelSlug: string; costPerThousandUsd: number } | null
  recommended: { model: string; modelSlug: string } | null
  /** One deterministic sentence explaining the pick. */
  reason: string
}

export interface DecisionReport {
  task: 'decision'
  samples: {
    version: number
    seed: string
    names: number
    goldItems: number
    goldExcluded: number
    taxonomyVersion: string
    taxonomyHash: string
  }
  probes: DecisionProbe[]
  runs: number
  totalCalls: number
  totalCostUsd: number
  baseline: { model: string; modelSlug: string } | null
  arms: DecisionArmSummary[]
  pairs: DecisionPairSummary[]
  selection: DecisionSelection
}

/* ------------------------------------------------------------------------- */
/* Maths                                                                      */
/* ------------------------------------------------------------------------- */

/** Nearest-rank percentile of an unsorted sample; null for an empty sample. */
/**
 * The Wilson score interval for a binomial proportion — the accuracy CI. It is
 * preferred to the normal approximation because the gold set is small (~60) and
 * an accuracy near 1 would otherwise produce a degenerate `p ± 0` interval.
 */
export function wilsonInterval(
  correct: number,
  total: number,
  z = WILSON_Z
): { low: number; high: number } | null {
  if (total <= 0) return null
  const p = correct / total
  const denominator = 1 + (z * z) / total
  const centre = p + (z * z) / (2 * total)
  const spread = z * Math.sqrt((p * (1 - p)) / total + (z * z) / (4 * total * total))
  // Clamp floating dust so the published bounds read as exact 0/1 at the edges.
  const clamp = (value: number): number => (value < 1e-12 ? 0 : value > 1 - 1e-12 ? 1 : value)
  return {
    low: clamp(Math.max(0, (centre - spread) / denominator)),
    high: clamp(Math.min(1, (centre + spread) / denominator)),
  }
}

export function bucketOf(confidence: number): string {
  for (const bucket of CONFIDENCE_BUCKETS) {
    if (confidence >= bucket.min && confidence < bucket.max) return bucket.label
  }
  return CONFIDENCE_BUCKETS[CONFIDENCE_BUCKETS.length - 1]!.label
}

/**
 * Calibration over the gold answers: bucket the stated confidence, compare the
 * observed accuracy with the mean confidence, and summarise with the
 * count-weighted expected calibration error (ECE). A model whose 0.95 bucket is
 * right 60% of the time is over-confident even if its headline accuracy is
 * decent — that is the failure mode the flash arm was rejected for.
 */
export function calibrationOf(
  answers: ReadonlyArray<{ confidence: number; correct: boolean }>
): CalibrationReport {
  const buckets: ConfidenceBucketReport[] = CONFIDENCE_BUCKETS.map((bucket) => {
    const rows = answers.filter((answer) => bucketOf(answer.confidence) === bucket.label)
    const correct = rows.filter((row) => row.correct).length
    const meanConfidence =
      rows.length > 0 ? rows.reduce((sum, row) => sum + row.confidence, 0) / rows.length : null
    return {
      label: bucket.label,
      count: rows.length,
      correct,
      accuracyPct: rows.length > 0 ? (correct / rows.length) * 100 : null,
      meanConfidence,
    }
  })
  let weighted = 0
  let counted = 0
  for (const bucket of buckets) {
    if (bucket.count === 0 || bucket.accuracyPct === null || bucket.meanConfidence === null)
      continue
    weighted += bucket.count * Math.abs(bucket.accuracyPct / 100 - bucket.meanConfidence)
    counted += bucket.count
  }
  const ece = counted > 0 ? weighted / counted : null
  return {
    items: answers.length,
    buckets,
    ece,
    calibrated: ece === null ? null : ece <= CALIBRATION_TOLERANCE,
  }
}

function answered(
  records: readonly DecisionRecord[]
): Array<DecisionRecord & { choice: string; confidence: number }> {
  return records.filter(
    (record): record is DecisionRecord & { choice: string; confidence: number } =>
      record.ok && record.choice !== null && record.confidence !== null
  )
}

function armSummary(
  run: DecisionRun,
  samples: DecisionSamples,
  goldByEntry: ReadonlyMap<string, string>,
  baseline: boolean
): DecisionArmSummary {
  const rows = run.records
  const answers = answered(rows)
  const priced = answers.filter((record) => record.usage.cost !== null)
  const totalCost = rows.reduce((sum, record) => sum + (record.usage.cost ?? 0), 0)
  const meanCost = priced.length > 0 ? totalCost / priced.length : null
  const goldAnswers = answers.filter((record) => record.sets.includes('gold'))
  const goldCorrect = goldAnswers.filter(
    (record) => goldByEntry.get(record.sourceEntryId) === record.choice
  ).length
  const interval = wilsonInterval(goldCorrect, goldAnswers.length)
  const latencies = answers.map((record) => record.latencyMs)
  const calibration = calibrationOf(
    goldAnswers.map((record) => ({
      confidence: record.confidence,
      correct: goldByEntry.get(record.sourceEntryId) === record.choice,
    }))
  )
  const goldMisses: DecisionGoldMiss[] = goldAnswers
    .filter((record) => goldByEntry.get(record.sourceEntryId) !== record.choice)
    .map((record) => ({
      id: record.goldId ?? record.id,
      name: record.name,
      sourceEntryId: record.sourceEntryId,
      expected: goldByEntry.get(record.sourceEntryId) ?? '',
      answered: record.choice,
      confidence: record.confidence,
      rationale:
        samples.gold.items.find((item) => item.sourceEntryId === record.sourceEntryId)?.rationale ??
        '',
    }))
    .sort(
      (left, right) =>
        right.confidence - left.confidence ||
        (left.name < right.name ? -1 : left.name > right.name ? 1 : 0)
    )
  return {
    model: run.model,
    modelSlug: run.modelSlug,
    runFile: path.posix.join('runs', `${run.modelSlug}.json`),
    baseline,
    resolvedModels: run.totals.resolvedModels,
    calls: rows.length,
    answered: answers.length,
    failed: rows.length - answers.length,
    coveragePct: rows.length > 0 ? (answers.length / rows.length) * 100 : 0,
    sampleNames: samples.names.length,
    sampleAnswered: answers.filter((record) => record.sets.includes('sample')).length,
    goldItems: samples.gold.items.length,
    goldAnswered: goldAnswers.length,
    goldCorrect,
    accuracyPct: goldAnswers.length > 0 ? (goldCorrect / goldAnswers.length) * 100 : null,
    accuracyInterval:
      interval === null
        ? null
        : { lowPct: interval.low * 100, highPct: interval.high * 100, level: 0.95 },
    goldMisses,
    promptTokens: answers.reduce((sum, record) => sum + record.usage.promptTokens, 0),
    completionTokens: answers.reduce((sum, record) => sum + record.usage.completionTokens, 0),
    costUsd: totalCost,
    costMissing: answers.length - priced.length,
    costPerThousandUsd: meanCost === null ? null : meanCost * 1000,
    p50LatencyMs: percentile(latencies, 0.5),
    p95LatencyMs: percentile(latencies, 0.95),
    maxLatencyMs: percentile(latencies, 1),
    calibration,
  }
}

/**
 * Pairwise agreement over the 500-name sample, matched by source entry id (not
 * name: two catalog entries may share a spelling). Only rows BOTH runs answered
 * enter the denominator. The confident view additionally requires both
 * confidences at or above CONFIDENCE_FLOOR.
 */
export function agreementBetween(left: DecisionRun, right: DecisionRun): DecisionPairSummary {
  const leftRows = new Map(
    answered(left.records)
      .filter((record) => record.sets.includes('sample'))
      .map((record) => [record.sourceEntryId, record])
  )
  const rightRows = new Map(
    answered(right.records)
      .filter((record) => record.sets.includes('sample'))
      .map((record) => [record.sourceEntryId, record])
  )
  let bothAnswered = 0
  let agree = 0
  let confidentBoth = 0
  let confidentAgree = 0
  const disagreements: DecisionDisagreement[] = []
  for (const [entryId, leftRecord] of leftRows) {
    const rightRecord = rightRows.get(entryId)
    if (!rightRecord) continue
    bothAnswered += 1
    const same = leftRecord.choice === rightRecord.choice
    if (same) agree += 1
    if (leftRecord.confidence >= CONFIDENCE_FLOOR && rightRecord.confidence >= CONFIDENCE_FLOOR) {
      confidentBoth += 1
      if (same) confidentAgree += 1
    }
    if (!same) {
      disagreements.push({
        name: leftRecord.name,
        sourceEntryId: entryId,
        leftChoice: leftRecord.choice,
        leftConfidence: leftRecord.confidence,
        rightChoice: rightRecord.choice,
        rightConfidence: rightRecord.confidence,
      })
    }
  }
  // Most-confident conflicts first: those are the rows where both were sure and
  // still differed, i.e. the taxonomy edges worth reading.
  disagreements.sort(
    (a, b) =>
      Math.min(b.leftConfidence, b.rightConfidence) -
        Math.min(a.leftConfidence, a.rightConfidence) ||
      (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) ||
      (a.sourceEntryId < b.sourceEntryId ? -1 : 1)
  )
  return {
    left: left.modelSlug,
    right: right.modelSlug,
    bothAnswered,
    agree,
    agreementPct: bothAnswered > 0 ? (agree / bothAnswered) * 100 : null,
    confidentBoth,
    confidentAgree,
    confidentAgreementPct: confidentBoth > 0 ? (confidentAgree / confidentBoth) * 100 : null,
    disagreements,
  }
}

function intervalsOverlap(left: Interval | null, right: Interval | null): boolean {
  if (!left || !right) return false
  return left.lowPct <= right.highPct && right.lowPct <= left.highPct
}

/**
 * The selection rule behind the benchmark: among the arms whose 95% gold
 * accuracy interval overlaps the best arm's, the cheapest one wins. That is the
 * owner's rule ("if quality is similar, choose the cheaper") made explicit and
 * reproducible rather than eyeballed.
 */
export function selectionOf(arms: readonly DecisionArmSummary[]): DecisionSelection {
  type ScoredArm = DecisionArmSummary & { accuracyPct: number }
  type PricedArm = DecisionArmSummary & { costPerThousandUsd: number }
  const scored = arms.filter((arm): arm is ScoredArm => arm.accuracyPct !== null)
  if (scored.length === 0) {
    return {
      bestAccuracy: null,
      cheapest: null,
      recommended: null,
      reason: 'No arm answered a gold item, so there is no accuracy anchor to rank on.',
    }
  }
  const sorted = [...scored].sort(
    (a, b) =>
      b.accuracyPct - a.accuracyPct ||
      (a.modelSlug < b.modelSlug ? -1 : a.modelSlug > b.modelSlug ? 1 : 0)
  )
  const best = sorted[0]!
  const comparable = sorted.filter((arm) =>
    intervalsOverlap(arm.accuracyInterval, best.accuracyInterval)
  )
  const priced = comparable
    .filter((arm): arm is ScoredArm & PricedArm => arm.costPerThousandUsd !== null)
    .sort(
      (a, b) =>
        a.costPerThousandUsd - b.costPerThousandUsd ||
        b.accuracyPct - a.accuracyPct ||
        (a.modelSlug < b.modelSlug ? -1 : 1)
    )
  const bestAccuracy = { model: best.model, modelSlug: best.modelSlug }
  const cheapestArm = [...arms]
    .filter((arm): arm is PricedArm => arm.costPerThousandUsd !== null)
    .sort(
      (a, b) => a.costPerThousandUsd - b.costPerThousandUsd || (a.modelSlug < b.modelSlug ? -1 : 1)
    )[0]
  const cheapest = cheapestArm
    ? {
        model: cheapestArm.model,
        modelSlug: cheapestArm.modelSlug,
        costPerThousandUsd: cheapestArm.costPerThousandUsd,
      }
    : null
  const pick = priced[0]
  if (!pick) {
    return {
      bestAccuracy,
      cheapest,
      recommended: null,
      reason: 'No priced arm with overlapping accuracy was found, so cost cannot break the tie.',
    }
  }
  const sameAsBest = pick.modelSlug === best.modelSlug
  const coverage =
    pick.accuracyInterval === null
      ? ''
      : ` (95% CI ${pick.accuracyInterval.lowPct.toFixed(1)}–${pick.accuracyInterval.highPct.toFixed(1)}%)`
  const missed = pick.goldMisses[0]
  const risk =
    !sameAsBest && missed
      ? ` Risk: the cheaper pick still missed ${pick.goldMisses.length} gold item(s) the best arm ` +
        `did not (e.g. "${missed.name}" → ${missed.answered} at ${missed.confidence.toFixed(2)}); ` +
        'if those taxonomy edges matter operationally, buy the extra accuracy.'
      : ''
  return {
    bestAccuracy,
    cheapest,
    recommended: { model: pick.model, modelSlug: pick.modelSlug },
    reason:
      (sameAsBest
        ? `${pick.model} has both the best measured gold accuracy${coverage} and the lowest price among the indistinguishable arms.`
        : `${pick.model} is recommended: its gold accuracy${coverage} overlaps the best arm's interval, and it is the cheapest of those arms.`) +
      risk,
  }
}

/* ------------------------------------------------------------------------- */
/* Report assembly                                                            */
/* ------------------------------------------------------------------------- */

export interface DecisionReportOptions {
  root: string
  /** Model id or run slug to mark as the baseline; null picks the default. */
  baseline?: string | null
  /** Production default, used when no baseline is named. */
  defaultModel?: string
}

function findBaseline(
  runs: readonly DecisionRun[],
  wanted: string | null,
  defaultModel: string | undefined
): DecisionRun | null {
  if (runs.length === 0) return null
  const token = wanted ?? defaultModel
  if (token) {
    const exact = runs.find((run) => run.model === token || run.modelSlug === token)
    if (exact) return exact
    if (wanted) {
      throw new BenchError(
        `--baseline "${wanted}" is not a committed decision run; committed models: ` +
          runs.map((run) => run.model).join(', ')
      )
    }
  }
  return runs[0]!
}

/** Build the whole report from the committed samples + run files. */
export function buildDecisionReport(options: DecisionReportOptions): DecisionReport {
  const samples = loadDecisionSamples(options.root)
  const runs = listDecisionRuns(options.root)
  for (const run of runs) {
    if (run.samples.version !== samples.version) {
      throw new BenchError(
        `decision report: run ${run.modelSlug} was produced at samples v${run.samples.version}, ` +
          `but the committed samples are v${samples.version}; a mixed store cannot be compared.`
      )
    }
    if (
      run.sets.sampleNames !== samples.names.length ||
      run.sets.goldItems !== samples.gold.items.length
    ) {
      throw new BenchError(
        `decision report: run ${run.modelSlug} says it covered ${run.sets.sampleNames} sampled / ` +
          `${run.sets.goldItems} gold names, but the committed samples have ` +
          `${samples.names.length} / ${samples.gold.items.length}; restore the run or the samples.`
      )
    }
    if (
      run.taxonomy.version !== samples.taxonomy.version ||
      run.taxonomy.hash !== samples.taxonomy.hash
    ) {
      throw new BenchError(
        `decision report: run ${run.modelSlug} was scored with taxonomy ` +
          `${run.taxonomy.version} (${run.taxonomy.hash}), the samples pin ` +
          `${samples.taxonomy.version} (${samples.taxonomy.hash}); re-run against the committed prompt.`
      )
    }
  }
  const baselineRun = findBaseline(runs, options.baseline ?? null, options.defaultModel)
  const goldByEntry = new Map(
    samples.gold.items.map((item) => [item.sourceEntryId, item.expected] as const)
  )
  const ordered = [...runs].sort((left, right) => {
    if (baselineRun) {
      if (left.modelSlug === baselineRun.modelSlug) return -1
      if (right.modelSlug === baselineRun.modelSlug) return 1
    }
    return left.modelSlug < right.modelSlug ? -1 : left.modelSlug > right.modelSlug ? 1 : 0
  })
  const arms = ordered.map((run) =>
    armSummary(run, samples, goldByEntry, run.modelSlug === baselineRun?.modelSlug)
  )
  const pairs: DecisionPairSummary[] = []
  for (let index = 0; index < ordered.length; index++) {
    for (let next = index + 1; next < ordered.length; next++) {
      pairs.push(agreementBetween(ordered[index]!, ordered[next]!))
    }
  }
  return {
    task: 'decision',
    samples: {
      version: samples.version,
      seed: samples.draw.seed,
      names: samples.names.length,
      goldItems: samples.gold.items.length,
      goldExcluded: samples.gold.excluded.length,
      taxonomyVersion: samples.taxonomy.version,
      taxonomyHash: samples.taxonomy.hash,
    },
    probes: samples.probes,
    runs: runs.length,
    totalCalls: runs.reduce((sum, run) => sum + run.records.length, 0),
    totalCostUsd: arms.reduce((sum, arm) => sum + arm.costUsd, 0),
    baseline: baselineRun ? { model: baselineRun.model, modelSlug: baselineRun.modelSlug } : null,
    arms,
    pairs,
    selection: selectionOf(arms),
  }
}

/* ------------------------------------------------------------------------- */
/* Markdown rendering                                                         */
/* ------------------------------------------------------------------------- */

export function formatUsd(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—'
  if (value === 0) return '$0'
  const magnitude = Math.abs(value)
  if (magnitude < 0.001) return `$${value.toFixed(6)}`
  if (magnitude < 1) return `$${value.toFixed(4)}`
  return `$${value.toFixed(2)}`
}

function pct(value: number | null): string {
  return value === null ? '—' : `${value.toFixed(1)}%`
}

function ms(value: number | null): string {
  return value === null ? '—' : `${Math.round(value)} ms`
}

function confidence(value: number | null): string {
  return value === null ? '—' : value.toFixed(3)
}

function table(headers: readonly string[], rows: readonly (readonly string[])[]): string {
  const head = `| ${headers.join(' | ')} |`
  const rule = `| ${headers.map(() => '---').join(' | ')} |`
  const body = rows.map((row) => `| ${row.join(' | ')} |`)
  return [head, rule, ...body].join('\n')
}

/** A short, stable column label: the model id without the provider prefix. */
export function shortLabel(model: string): string {
  return model.replace(/^~/, '').split('/').pop() ?? model
}

function accuracyCell(arm: DecisionArmSummary): string {
  if (arm.accuracyPct === null || arm.accuracyInterval === null) return '—'
  return (
    `${arm.accuracyPct.toFixed(1)}% (${arm.goldCorrect}/${arm.goldAnswered}; ` +
    `95% CI ${arm.accuracyInterval.lowPct.toFixed(1)}–${arm.accuracyInterval.highPct.toFixed(1)}%)`
  )
}

function agreementCell(pair: DecisionPairSummary): string {
  if (pair.bothAnswered === 0) return '—'
  return `${pair.agree}/${pair.bothAnswered} (${pair.agreementPct!.toFixed(1)}%)`
}

function confidentCell(pair: DecisionPairSummary): string {
  if (pair.confidentBoth === 0) return '—'
  return `${pair.confidentAgree}/${pair.confidentBoth} (${pair.confidentAgreementPct!.toFixed(1)}%)`
}

/** Render the report markdown. No clock, no locale, fixed decimals. */
export function renderDecisionReport(report: DecisionReport): string {
  const lines: string[] = []
  const labels = new Map(report.arms.map((arm) => [arm.modelSlug, shortLabel(arm.model)]))
  const nameOf = (slug: string): string => labels.get(slug) ?? slug

  lines.push('# Decision benchmark report')
  lines.push('')
  lines.push(
    'Generated offline from the committed samples (`benchmarks/decisions/samples/`) and run ' +
      'files (`benchmarks/decisions/runs/`) — never hand-edited. The request is the production ' +
      'categorization prompt (`kategoriQuestion()`), one HTTP attempt per name, no retries.'
  )
  lines.push('')
  lines.push(
    `- Samples **v${report.samples.version}** — **${report.samples.names}** drawn names ` +
      `(seed \`${report.samples.seed}\`) + **${report.samples.goldItems}** hand-labelled gold ` +
      `items (${report.samples.goldExcluded} excluded for taxonomy ambiguity).`
  )
  lines.push(
    `- Taxonomy **${report.samples.taxonomyVersion}** (\`${report.samples.taxonomyHash}\`), one ` +
      'choice over the 48 sealed buckets.'
  )
  lines.push(
    `- Runs: **${report.runs}**, calls: **${report.totalCalls}**, measured spend: ` +
      `**${formatUsd(report.totalCostUsd)}** (\`usage.cost\`).`
  )
  lines.push('')

  lines.push('## Probe evidence')
  lines.push('')
  if (report.probes.length === 0) {
    lines.push('No probe records are committed in the sample manifest.')
  } else {
    lines.push(
      'The decisions endpoint accepts only decider endpoints; these were the probe attempts, ' +
        'recorded in `samples/version.json` so the rejections are evidence, not folklore.'
    )
    lines.push('')
    lines.push(
      table(
        ['Model', 'HTTP', 'Accepted', 'Resolved id', 'Provider message'],
        report.probes.map((probe) => [
          `\`${probe.model}\``,
          String(probe.status),
          probe.accepted ? 'yes' : 'no',
          probe.resolvedModel ? `\`${probe.resolvedModel}\`` : '—',
          probe.error ?? '—',
        ])
      )
    )
  }
  lines.push('')

  lines.push('## Arms')
  lines.push('')
  if (report.arms.length === 0) {
    lines.push('No decision runs committed yet.')
    lines.push('')
    return `${lines.join('\n')}\n`
  }
  lines.push(
    table(
      [
        'Model',
        'Run file',
        'Baseline',
        'Resolved id',
        'Calls ok',
        'Coverage',
        'Gold accuracy',
        'Cost / 1,000',
        'p50',
        'p95',
      ],
      report.arms.map((arm) => [
        `\`${arm.model}\``,
        `\`${arm.runFile}\``,
        arm.baseline ? 'yes' : '—',
        arm.resolvedModels.length > 0
          ? arm.resolvedModels.map((id) => `\`${id}\``).join(', ')
          : '—',
        `${arm.answered}/${arm.calls}`,
        pct(arm.coveragePct),
        accuracyCell(arm),
        formatUsd(arm.costPerThousandUsd),
        ms(arm.p50LatencyMs),
        ms(arm.p95LatencyMs),
      ])
    )
  )
  lines.push('')
  const unpriced = report.arms.reduce((sum, arm) => sum + arm.costMissing, 0)
  if (unpriced > 0) {
    lines.push(
      `**Unpriced calls:** ${unpriced} answered call(s) returned no \`usage.cost\`; means and ` +
        'cost per 1,000 exclude them rather than guessing.'
    )
    lines.push('')
  }
  lines.push(
    'Gold accuracy is `correct / answered gold items`, with a 95% Wilson binomial interval. ' +
      `${report.arms[0]!.goldItems} gold items make the interval wide: read overlapping intervals ` +
      'as "not separated by this sample", not as a tie on quality.'
  )
  lines.push('')

  lines.push('## Selection')
  lines.push('')
  const selection = report.selection
  if (selection.recommended === null) {
    lines.push(selection.reason)
  } else {
    lines.push(`**Recommendation: \`${selection.recommended.model}\`.** ${selection.reason}`)
    if (selection.cheapest) {
      lines.push('')
      lines.push(
        `Cheapest measured arm: \`${selection.cheapest.model}\` at ` +
          `${formatUsd(selection.cheapest.costPerThousandUsd)} per 1,000 decisions` +
          (selection.bestAccuracy
            ? `; best measured gold accuracy: \`${selection.bestAccuracy.model}\`.`
            : '.')
      )
    }
  }
  lines.push('')
  lines.push(
    'The rule is mechanical: the recommended arm is the cheapest among the arms whose 95% gold ' +
      'accuracy interval overlaps the best arm\'s. That is "if quality is similar, choose the ' +
      'cheaper" made explicit; when the intervals do not overlap the best-accuracy arm wins on ' +
      'cost only if it is also the pick.'
  )
  lines.push('')

  lines.push('## Agreement matrix (raw)')
  lines.push('')
  const rawRows = report.arms.map((rowArm) => [
    shortLabel(rowArm.model),
    ...report.arms.map((columnArm) => {
      if (rowArm.modelSlug === columnArm.modelSlug) return '—'
      const pair = report.pairs.find(
        (candidate) =>
          (candidate.left === rowArm.modelSlug && candidate.right === columnArm.modelSlug) ||
          (candidate.left === columnArm.modelSlug && candidate.right === rowArm.modelSlug)
      )
      return pair ? agreementCell(pair) : '—'
    }),
  ])
  lines.push(table(['Arm', ...report.arms.map((arm) => shortLabel(arm.model))], rawRows))
  lines.push('')
  lines.push(
    `Cells are \`agree/both (percent)\` over the ${report.samples.names}-name draw, matched by ` +
      'source entry id. A failed call or a missing answer is not a disagreement: it leaves the ' +
      'denominator.'
  )
  lines.push('')

  lines.push(`## Agreement matrix (both confidence ≥ ${CONFIDENCE_FLOOR.toFixed(2)})`)
  lines.push('')
  const confidentRows = report.arms.map((rowArm) => [
    shortLabel(rowArm.model),
    ...report.arms.map((columnArm) => {
      if (rowArm.modelSlug === columnArm.modelSlug) return '—'
      const pair = report.pairs.find(
        (candidate) =>
          (candidate.left === rowArm.modelSlug && candidate.right === columnArm.modelSlug) ||
          (candidate.left === columnArm.modelSlug && candidate.right === rowArm.modelSlug)
      )
      return pair ? confidentCell(pair) : '—'
    }),
  ])
  lines.push(table(['Arm', ...report.arms.map((arm) => shortLabel(arm.model))], confidentRows))
  lines.push('')
  lines.push(
    'The confident view only counts rows where BOTH arms answered at or above the floor — a ' +
      'low-confidence abstention is not a disagreement worth scoring.'
  )
  lines.push('')

  lines.push('## Gold misses')
  lines.push('')
  lines.push(
    'The absolute anchor is only useful if its misses are visible. These are the hand-labelled ' +
      'items an arm got wrong, most confident first. A single confident miss on a taxonomy edge ' +
      'is a real failure mode even when the headline accuracy is high.'
  )
  lines.push('')
  const withMisses = report.arms.filter((arm) => arm.goldMisses.length > 0)
  if (withMisses.length === 0) {
    lines.push('No arm missed a gold item.')
    lines.push('')
  }
  for (const arm of withMisses) {
    lines.push(`### ${shortLabel(arm.model)} — ${arm.goldMisses.length} miss(es)`)
    lines.push('')
    lines.push(
      table(
        ['Name', 'Expected', 'Answered', 'Confidence', 'Taxonomy rationale'],
        arm.goldMisses.map((miss) => [
          miss.name.replace(/\|/g, '\\|'),
          miss.expected,
          miss.answered,
          confidence(miss.confidence),
          miss.rationale.replace(/\|/g, '\\|'),
        ])
      )
    )
    lines.push('')
  }

  lines.push('## Is confidence calibrated?')
  lines.push('')
  lines.push(
    'Calibration is measured on the gold answers only (accuracy is known there). `ECE` is the ' +
      `count-weighted gap between stated confidence and observed accuracy; ≤ ${CALIBRATION_TOLERANCE.toFixed(2)} ` +
      'is reported as calibrated. A well-ranked but over-confident model can be useful and still ' +
      'fail this check — the point is to know which it is.'
  )
  lines.push('')
  for (const arm of report.arms) {
    lines.push(`### ${shortLabel(arm.model)} — ${arm.model}`)
    lines.push('')
    lines.push(
      table(
        ['Confidence', 'Answers', 'Correct', 'Accuracy', 'Mean stated'],
        arm.calibration.buckets.map((bucket) => [
          bucket.label,
          String(bucket.count),
          String(bucket.correct),
          pct(bucket.accuracyPct),
          confidence(bucket.meanConfidence),
        ])
      )
    )
    lines.push('')
    if (arm.calibration.ece === null) {
      lines.push('No answered gold items: calibration is not measurable.')
    } else {
      lines.push(
        `ECE **${arm.calibration.ece.toFixed(3)}** over ${arm.calibration.items} gold answer(s) — ` +
          `**${arm.calibration.calibrated ? 'confidence is calibrated' : 'confidence is not calibrated'}** ` +
          `at the ${CALIBRATION_TOLERANCE.toFixed(2)} tolerance.`
      )
    }
    lines.push('')
  }

  lines.push('## Where the arms disagree')
  lines.push('')
  if (report.pairs.length === 0) {
    lines.push('A single arm has no pair to disagree with.')
    lines.push('')
  }
  for (const pair of report.pairs) {
    lines.push(
      `### ${nameOf(pair.left)} ↔ ${nameOf(pair.right)} — ` +
        `${pair.disagreements.length}/${pair.bothAnswered} rows`
    )
    lines.push('')
    if (pair.disagreements.length === 0) {
      lines.push('No disagreements on the draw.')
      lines.push('')
      continue
    }
    lines.push(
      table(
        ['Name', nameOf(pair.left), nameOf(pair.right)],
        pair.disagreements.map((row) => [
          row.name.replace(/\|/g, '\\|'),
          `${row.leftChoice} (${confidence(row.leftConfidence)})`,
          `${row.rightChoice} (${confidence(row.rightConfidence)})`,
        ])
      )
    )
    lines.push('')
    lines.push(
      'Sorted by the lower of the two confidences, descending: the top rows are where both arms ' +
        'were sure and still split.'
    )
    lines.push('')
  }

  lines.push('## How to read this')
  lines.push('')
  lines.push(
    '- **Accuracy is gold-set accuracy.** The 500-name draw measures agreement, not truth; the ' +
      'hand-labelled gold items are the only absolute anchor. Their rationales quote the ' +
      'taxonomy, and the `excluded` entries are the names the taxonomy itself cannot decide ' +
      '(they are never scored).'
  )
  lines.push(
    '- **Cost is measured.** `usage.cost` from the provider, per answered call, × 1,000; a run ' +
      'that failed calls shows it in coverage, not in a lower price.'
  )
  lines.push(
    '- **One attempt per call.** A 429, a 5xx or a timeout is a failed row, never retried. Re-run ' +
      'that model later if the failure rate is material.'
  )
  lines.push(
    '- **Adding a model is two commands:** `./scripts/bench.sh run --task decision --model <id>` ' +
      'then `./scripts/bench.sh report --task decision`. No old file is touched.'
  )
  return `${lines.join('\n')}\n`
}

/** Where a decision report is written by default. */
export function decisionReportPath(root: string): string {
  return decisionReportFile(root)
}

/** Repo-relative label of the decision directory (for messages). */
export const DECISION_DIR_LABEL = DECISION_DIR

/** A stable digest of a report's structured form (byte-stability tests). */
export function reportDigest(report: DecisionReport): string {
  return stableJson(report)
}

/** Buckets exported for tests that assert every gold slug is a taxonomy bucket. */
export const DECISION_BUCKETS: readonly string[] = BUCKETS
