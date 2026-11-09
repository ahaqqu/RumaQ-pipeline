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
import { loadDecisionSamples, type DecisionSamples } from './decision-samples.js'
import type { DecisionProbe } from './decision-samples.js'
import { percentile } from './text.js'
import { listDecisionRuns, listSupersededDecisionRuns, type DecisionRun } from './decision-store.js'
import type { DecisionRecord } from './decision.js'
import { BenchError } from './store.js'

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
  /** The samples version the run was produced at (may predate the committed one). */
  samplesVersion: number
  /** The exact sample bytes that run recorded in its header. */
  samplesManifestHash: string
  /** The prompt identity the run was scored with, not necessarily the committed one. */
  taxonomyVersion: string
  taxonomyHash: string
  /**
   * True when the run predates the committed samples (older version or a
   * different manifest). Its numbers are reproduced as committed historical
   * evidence — never presented as a result at the current sample.
   */
  superseded: boolean
  /** How many of the run's sample names are also in the COMMITTED draw. */
  sampleOverlap: number
  resolvedModels: string[]
  /** Which providers answered, and how many calls each — a run can be split. */
  providers: Array<{ provider: string; answered: number }>
  calls: number
  answered: number
  failed: number
  coveragePct: number
  sampleNames: number
  sampleAnswered: number
  goldItems: number
  goldAnswered: number
  goldCorrect: number
  /** The gold file the run pinned at measurement time; null on legacy files. */
  goldSha256: string | null
  /** True when the pinned gold file is the committed gold file (same bytes). */
  goldPinnedToCommitted: boolean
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
    /** The sealed bucket count (one choice over this many criteria). */
    buckets: number
    /**
     * Seal notes verbatim from the manifest: why this generation exists and
     * whether it was measured. Empty on manifests that predate the field.
     */
    notes: string[]
    /**
     * Gold labels this generation deliberately moved, with the previous
     * expectation recorded in gold.json (never inferred from a run).
     */
    relabelled: Array<{ name: string; expected: string; previousExpected: string }>
  }
  probes: DecisionProbe[]
  runs: number
  /** Committed runs produced at an earlier samples seal than the committed one. */
  supersededRuns: number
  /** Runs measured at the committed samples generation (the ones selection uses). */
  measuredRuns: number
  /**
   * The samples generation the comparison sections (agreement, calibration,
   * selection) describe. It is the committed version when a run exists at it;
   * otherwise the NEWEST superseded generation is compared on its own, because
   * mixing generations would score a prompt change as a model disagreement.
   */
  focusSamplesVersion: number
  totalCalls: number
  totalCostUsd: number
  /** Calls/spend of the measured generation only; the rest is superseded history. */
  measuredCalls: number
  measuredCostUsd: number
  baseline: { model: string; modelSlug: string } | null
  /** The configured production model, printed so a recommendation is not read as a switch. */
  productionDefault: string | null
  arms: DecisionArmSummary[]
  pairs: DecisionPairSummary[]
  selection: DecisionSelection
}

/* ------------------------------------------------------------------------- */
/* Maths                                                                      */
/* ------------------------------------------------------------------------- */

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
  sampleEntryIds: ReadonlySet<string>,
  baseline: boolean,
  runFile: string
): DecisionArmSummary {
  const rows = run.records
  const answers = answered(rows)
  const priced = answers.filter((record) => record.usage.cost !== null)
  const totalCost = rows.reduce((sum, record) => sum + (record.usage.cost ?? 0), 0)
  const meanCost = priced.length > 0 ? totalCost / priced.length : null
  const superseded =
    run.samples.version !== samples.version || run.samples.manifestHash !== samples.manifestHash
  const goldAnswers = answers.filter((record) => record.sets.includes('gold'))
  const goldPinnedToCommitted = run.goldSha256 !== null && run.goldSha256 === samples.goldSha256
  // A CURRENT run is scored against the committed labels (the caller has already
  // enforced that its pin matches those bytes). A SUPERSEDED row is printed from
  // the measurement frozen in its header, so a later gold re-seal cannot silently
  // rewrite history. Per-item misses/calibration for a superseded row are only
  // meaningful when its pinned gold is byte-identical to the committed one.
  let goldItems: number
  let goldAnswered: number
  let goldCorrect: number
  if (superseded) {
    const measured = run.goldMeasured
    if (measured === null) {
      throw new BenchError(
        `decision report: ${run.modelSlug} (samples v${run.samples.version}) has no frozen gold ` +
          'measurement; restore its goldMeasured block before printing it as history.'
      )
    }
    goldItems = measured.items
    goldAnswered = measured.answered
    goldCorrect = measured.correct
    if (goldPinnedToCommitted) {
      const recomputed = goldAnswers.filter(
        (record) => goldByEntry.get(record.sourceEntryId) === record.choice
      ).length
      if (recomputed !== goldCorrect) {
        throw new BenchError(
          `decision report: ${run.modelSlug} froze ${goldCorrect}/${goldAnswered} correct but its ` +
            `records yield ${recomputed} under the committed gold; the archived evidence is ` +
            'internally inconsistent and is not printed.'
        )
      }
    }
  } else {
    goldItems = samples.gold.items.length
    goldAnswered = goldAnswers.length
    goldCorrect = goldAnswers.filter(
      (record) => goldByEntry.get(record.sourceEntryId) === record.choice
    ).length
    if (run.goldMeasured !== null && run.goldMeasured.correct !== goldCorrect) {
      throw new BenchError(
        `decision report: ${run.modelSlug} froze ${run.goldMeasured.correct} correct gold answer(s) ` +
          `but its records yield ${goldCorrect} under the committed labels; refusing to print a ` +
          'measurement the evidence does not support.'
      )
    }
  }
  const interval = wilsonInterval(goldCorrect, goldAnswered)
  const latencies = answers.map((record) => record.latencyMs)
  const scoreable = !superseded || goldPinnedToCommitted
  const calibration = calibrationOf(
    scoreable
      ? goldAnswers.map((record) => ({
          confidence: record.confidence,
          correct: goldByEntry.get(record.sourceEntryId) === record.choice,
        }))
      : []
  )
  const goldMisses: DecisionGoldMiss[] = scoreable
    ? goldAnswers
        .filter((record) => goldByEntry.get(record.sourceEntryId) !== record.choice)
        .map((record) => ({
          id: record.goldId ?? record.id,
          name: record.name,
          sourceEntryId: record.sourceEntryId,
          expected: goldByEntry.get(record.sourceEntryId) ?? '',
          answered: record.choice,
          confidence: record.confidence,
          rationale:
            samples.gold.items.find((item) => item.sourceEntryId === record.sourceEntryId)
              ?.rationale ?? '',
        }))
        .sort(
          (left, right) =>
            right.confidence - left.confidence ||
            (left.name < right.name ? -1 : left.name > right.name ? 1 : 0)
        )
    : []
  // Provider routing is per call, not per run: a provider may split one arm
  // across serving backends. The header can only name one, so expose the split.
  const providerCalls = new Map<string, number>()
  for (const record of answers) {
    if (record.provider)
      providerCalls.set(record.provider, (providerCalls.get(record.provider) ?? 0) + 1)
  }
  const providers = [...providerCalls.entries()]
    .map(([provider, count]) => ({ provider, answered: count }))
    .sort(
      (left, right) => right.answered - left.answered || (left.provider < right.provider ? -1 : 1)
    )
  return {
    model: run.model,
    modelSlug: run.modelSlug,
    runFile,
    baseline,
    samplesVersion: run.samples.version,
    samplesManifestHash: run.samples.manifestHash,
    taxonomyVersion: run.taxonomy.version,
    taxonomyHash: run.taxonomy.hash,
    superseded,
    sampleOverlap: answers.filter(
      (record) => record.sets.includes('sample') && sampleEntryIds.has(record.sourceEntryId)
    ).length,
    resolvedModels: run.totals.resolvedModels,
    providers,
    calls: rows.length,
    answered: answers.length,
    failed: rows.length - answers.length,
    coveragePct: rows.length > 0 ? (answers.length / rows.length) * 100 : 0,
    sampleNames: samples.names.length,
    sampleAnswered: answers.filter((record) => record.sets.includes('sample')).length,
    goldItems,
    goldAnswered,
    goldCorrect,
    goldSha256: run.goldSha256,
    goldPinnedToCommitted,
    accuracyPct: goldAnswered > 0 ? (goldCorrect / goldAnswered) * 100 : null,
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
 *
 * An arm that did not answer every gold item is never eligible: its accuracy is
 * measured over the answers it chose to give, so a model that skips its hard
 * items would otherwise look perfect and cheap. The exclusion is printed.
 */
export function selectionOf(arms: readonly DecisionArmSummary[]): DecisionSelection {
  type ScoredArm = DecisionArmSummary & { accuracyPct: number }
  type PricedArm = DecisionArmSummary & { costPerThousandUsd: number }
  const pricedArms = [...arms]
    .filter((arm): arm is PricedArm => arm.costPerThousandUsd !== null)
    .sort(
      (a, b) => a.costPerThousandUsd - b.costPerThousandUsd || (a.modelSlug < b.modelSlug ? -1 : 1)
    )
  const cheapestArm = pricedArms[0]
  const cheapest = cheapestArm
    ? {
        model: cheapestArm.model,
        modelSlug: cheapestArm.modelSlug,
        costPerThousandUsd: cheapestArm.costPerThousandUsd,
      }
    : null
  const withAccuracy = arms.filter((arm): arm is ScoredArm => arm.accuracyPct !== null)
  const scored = withAccuracy.filter((arm) => arm.goldAnswered >= arm.goldItems)
  const partial = withAccuracy.filter((arm) => arm.goldAnswered < arm.goldItems)
  const partialNote =
    partial.length === 0
      ? ''
      : ` Excluded from selection for incomplete gold coverage: ${partial
          .map((arm) => `${arm.model} (${arm.goldAnswered}/${arm.goldItems})`)
          .join(', ')}.`
  if (withAccuracy.length === 0) {
    return {
      bestAccuracy: null,
      cheapest,
      recommended: null,
      reason: 'No arm answered a gold item, so there is no accuracy anchor to rank on.',
    }
  }
  if (scored.length === 0) {
    return {
      bestAccuracy: null,
      cheapest,
      recommended: null,
      reason: `No arm answered every gold item, so no accuracy is comparable.${partialNote}`,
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
  const pick = priced[0]
  if (!pick) {
    return {
      bestAccuracy,
      cheapest,
      recommended: null,
      reason: `No priced arm with overlapping accuracy was found, so cost cannot break the tie.${partialNote}`,
    }
  }
  const sameAsBest = pick.modelSlug === best.modelSlug
  const coverage =
    pick.accuracyInterval === null
      ? ''
      : ` (95% CI ${pick.accuracyInterval.lowPct.toFixed(1)}–${pick.accuracyInterval.highPct.toFixed(1)}%)`
  // "the best arm did not" must be a set difference, not a count: a miss both
  // arms share does not explain the accuracy gap.
  const bestMissed = new Set(best.goldMisses.map((miss) => miss.sourceEntryId))
  const extraMisses = pick.goldMisses.filter((miss) => !bestMissed.has(miss.sourceEntryId))
  const missed = extraMisses[0]
  // The rationale starts with its own "<slug>: " prefix; the sentence already
  // names the expected slug, so strip it instead of printing "expected x: x: …".
  const rationale = missed
    ? missed.rationale.startsWith(`${missed.expected}: `)
      ? missed.rationale.slice(missed.expected.length + 2)
      : missed.rationale
    : ''
  const risk =
    !sameAsBest && missed
      ? ` Risk: the cheaper pick missed ${extraMisses.length} gold item(s) the more accurate arm ` +
        `answered correctly (e.g. "${missed.name}" → ${missed.answered} at ` +
        `${missed.confidence.toFixed(2)}; the hand label is ${missed.expected} — ${rationale}); ` +
        'if that edge matters operationally, the more accurate arm is the safer default.'
      : ''
  const bestCoverage =
    best.accuracyInterval === null
      ? ''
      : `: ${best.accuracyPct.toFixed(1)}%, 95% CI ${best.accuracyInterval.lowPct.toFixed(1)}–${best.accuracyInterval.highPct.toFixed(1)}%`
  return {
    bestAccuracy,
    cheapest,
    recommended: { model: pick.model, modelSlug: pick.modelSlug },
    reason:
      (sameAsBest
        ? `${pick.model} has both the best measured gold accuracy${coverage} and the lowest price among the indistinguishable arms.`
        : `${pick.model} is recommended: its gold accuracy${coverage} overlaps the best arm's interval (\`${best.model}\`${bestCoverage}), and it is the cheapest of those arms.`) +
      risk +
      partialNote,
  }
}

/* ------------------------------------------------------------------------- */
/* Report assembly                                                            */
/* ------------------------------------------------------------------------- */

export interface DecisionReportOptions {
  root: string
  /** Model id or run slug to mark as the baseline; null picks the default. */
  baseline?: string | null
  /** Production default. Marked as the baseline when none is named, never invented. */
  defaultModel?: string
}

/**
 * The baseline is the arm the report colours as "the one in production". An
 * explicit `--baseline` that is not committed is an error; a configured default
 * that is not among the runs simply means the production model was not measured
 * here — falling back to an arbitrary run would print "Baseline: yes" over an
 * arm that is not the default.
 */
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
    return null
  }
  return runs[0]!
}

/** Build the whole report from the committed samples + run files. */
export function buildDecisionReport(options: DecisionReportOptions): DecisionReport {
  const samples = loadDecisionSamples(options.root)
  const active = listDecisionRuns(options.root)
  const archived = listSupersededDecisionRuns(options.root)
  // The ACTIVE store and the read-only archive can hold the same model at
  // different generations. That is expected history: `runFile` (not the model
  // alone) is what identifies a row on the page.
  const fileOf = new Map<DecisionRun, string>()
  for (const run of active) fileOf.set(run, path.posix.join('runs', `${run.modelSlug}.json`))
  for (const entry of archived) fileOf.set(entry.run, entry.file)
  const archivedRuns = new Set(archived.map((entry) => entry.run))
  // Measured generation first: both baseline resolution and selection prefer the
  // committed sample over an archived generation.
  const runs = [...active, ...archived.map((entry) => entry.run)]
  const isCurrent = (run: DecisionRun): boolean =>
    run.samples.version === samples.version && run.samples.manifestHash === samples.manifestHash
  const goldByEntry = new Map(
    samples.gold.items.map((item) => [item.sourceEntryId, item.expected] as const)
  )
  const sampleEntryIds = new Set(samples.names.map((name) => name.sourceEntryId))
  for (const run of runs) {
    // A run from a NEWER seal than the committed samples means the checkout is
    // inconsistent (samples rolled back under the runs) — never "superseded".
    if (run.samples.version > samples.version) {
      throw new BenchError(
        `decision report: run ${run.modelSlug} was produced at samples v${run.samples.version}, ` +
          `newer than the committed samples v${samples.version}; restore the matching samples or ` +
          'move the run out of the committed evidence.'
      )
    }
    const current = isCurrent(run)
    if (current && archivedRuns.has(run)) {
      throw new BenchError(
        `decision report: ${fileOf.get(run)} is archived under superseded/ but was produced at the ` +
          `committed samples v${samples.version}; current evidence belongs in runs/.`
      )
    }
    if (current) {
      if (run.goldSha256 === null || run.goldMeasured === null) {
        throw new BenchError(
          `decision report: current run ${run.modelSlug} has no gold provenance ` +
            '(goldSha256/goldMeasured); re-run the arm so its accuracy is pinned to the gold file it ' +
            'was measured against.'
        )
      }
      if (run.goldSha256 !== samples.goldSha256) {
        throw new BenchError(
          `decision report: run ${run.modelSlug} pinned gold ${run.goldSha256}, but the committed ` +
            `gold file is ${samples.goldSha256}; the labels changed under a measured run. Re-run the ` +
            'arm at the committed samples instead of re-scoring it.'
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
      continue
    }
    // A superseded run (an older samples seal) is printed as historical
    // evidence. Its accuracy is the measurement frozen in the run header, not a
    // re-score against the committed gold — the pinned gold file is what it was
    // measured under. The DRAW may differ (a taxonomy bump can move names
    // between strata) and `arm.sampleOverlap` says by how much. The existing
    // gold-set check stays: the archived run must at least have been measured on
    // the same 60 catalog entries, or its number is not about this anchor at all.
    if (run.goldSha256 === null || run.goldMeasured === null) {
      throw new BenchError(
        `decision report: superseded run ${run.modelSlug} (samples v${run.samples.version}) has no ` +
          'gold provenance pin; its accuracy cannot be carried over without being re-scored against ' +
          'a later gold file. Restore its goldSha256/goldMeasured block from the measurement.'
      )
    }
    const goldIds = new Set(
      run.records
        .filter((record) => record.sets.includes('gold'))
        .map((record) => record.sourceEntryId)
    )
    if (
      goldIds.size !== samples.gold.items.length ||
      [...goldIds].some((id) => !goldByEntry.has(id))
    ) {
      throw new BenchError(
        `decision report: superseded run ${run.modelSlug} (samples v${run.samples.version}) was ` +
          'scored against a different gold set than the committed one; its accuracy cannot be ' +
          'carried over. Restore the samples the run names, or archive the run and re-measure at ' +
          `v${samples.version}.`
      )
    }
  }
  const baselineRun = findBaseline(runs, options.baseline ?? null, options.defaultModel)
  const ordered = [...runs].sort((left, right) => {
    const leftCurrent = isCurrent(left)
    const rightCurrent = isCurrent(right)
    if (leftCurrent !== rightCurrent) return leftCurrent ? -1 : 1
    if (baselineRun) {
      if (left === baselineRun) return -1
      if (right === baselineRun) return 1
    }
    if (!leftCurrent) {
      return (
        left.samples.version - right.samples.version ||
        (left.modelSlug < right.modelSlug ? -1 : left.modelSlug > right.modelSlug ? 1 : 0)
      )
    }
    return left.modelSlug < right.modelSlug ? -1 : left.modelSlug > right.modelSlug ? 1 : 0
  })
  // Selection and pairwise agreement compare only runs measured at the committed
  // sample; an archived generation is history. A checkout between the samples
  // bump and the re-run has no current run, so the report falls back to history
  // and says above the selection that the pick rests on superseded evidence.
  const measuredRuns = ordered.filter(isCurrent)
  // Comparing a v1 row against a v2 row would measure the taxonomy edit, not the
  // arms: when the committed generation is unmeasured, focus the newest measured
  // generation only and let the older rows print as separate history.
  const newestMeasuredVersion =
    ordered.length > 0 ? Math.max(...ordered.map((run) => run.samples.version)) : samples.version
  const focusRuns =
    measuredRuns.length > 0
      ? measuredRuns
      : ordered.filter((run) => run.samples.version === newestMeasuredVersion)
  const arms = ordered.map((run) =>
    armSummary(run, samples, goldByEntry, sampleEntryIds, run === baselineRun, fileOf.get(run)!)
  )
  const armOf = new Map(ordered.map((run, index) => [run, arms[index]!] as const))
  const focusArms = focusRuns.map((run) => armOf.get(run)!)
  const pairs: DecisionPairSummary[] = []
  for (let index = 0; index < focusRuns.length; index++) {
    for (let next = index + 1; next < focusRuns.length; next++) {
      pairs.push(agreementBetween(focusRuns[index]!, focusRuns[next]!))
    }
  }
  const measuredArms = arms.filter((arm) => !arm.superseded)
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
      buckets: BUCKETS.length,
      notes: [...samples.notes],
      relabelled: samples.gold.items
        .filter(
          (item): item is typeof item & { previousExpected: string } =>
            item.previousExpected !== undefined
        )
        .map((item) => ({
          name: item.name,
          expected: item.expected,
          previousExpected: item.previousExpected,
        })),
    },
    probes: samples.probes,
    runs: runs.length,
    supersededRuns: arms.filter((arm) => arm.superseded).length,
    measuredRuns: measuredArms.length,
    focusSamplesVersion: focusRuns[0]?.samples.version ?? samples.version,
    totalCalls: runs.reduce((sum, run) => sum + run.records.length, 0),
    totalCostUsd: arms.reduce((sum, arm) => sum + arm.costUsd, 0),
    measuredCalls: measuredArms.reduce((sum, arm) => sum + arm.calls, 0),
    measuredCostUsd: measuredArms.reduce((sum, arm) => sum + arm.costUsd, 0),
    baseline: baselineRun ? { model: baselineRun.model, modelSlug: baselineRun.modelSlug } : null,
    productionDefault: options.defaultModel ?? null,
    arms,
    pairs,
    selection: selectionOf(focusArms),
  }
}
