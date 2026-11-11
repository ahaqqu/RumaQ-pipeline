// The verifier-shadow report, derived offline from the committed sample and
// run files. No network, no clock, no key: two renders of the same bytes are
// identical, and a hand edit to report.md is lost on the next `report`.
//
// What the report answers (and refuses to overclaim):
//   - verdict distribution per arm, split into identity pairs and self-pair
//     controls (the queue's taxonomy flags, issue #373);
//   - the disagreement list, with both product names and both verdicts;
//   - when a committed owner-label file exists: ACCURACY per arm on the labelled
//     identity set and on the self-pair controls, the miss list, and the prompt
//     version behind each score (the committed gemini run is v1; the #80 probe
//     is the v2 measurement);
//   - cost per 1,000 pairs and p50/p95 latency, from measured usage;
//   - a plain recommendation (switch / keep / needs labels first) with the
//     reasoning printed, never just the verdict.
//
// The hard caveat is structural: `match_review_items` still has ZERO decided
// rows, so the committed label files are human verdicts, not DB labels, and the
// report says so beside every accuracy table. Without a label file the report
// measures AGREEMENT BETWEEN MODELS, NOT ACCURACY: it prints the zero-label
// counts it loaded from the frozen manifest, the 95% Wilson interval around
// every rate (a point estimate on a small identity set reads as more precise
// than it is), and what would be needed to settle the disagreement set.

import { wilsonInterval } from './decision-report.js'
import {
  verifierLabelMap,
  loadVerifierLabels,
  type VerifierLabel,
  type VerifierLabelSet,
  type VerifierLabelVerdict,
} from './verifier-labels.js'
import {
  isSelfPair,
  type VerifierProbe,
  type VerifierQuestionShapeProbe,
  type VerifierSamplePair,
  type VerifierSamples,
} from './verifier-samples.js'
import { listVerifierRuns } from './verifier-store.js'
import { loadPriceAnchoringProbe, type PriceAnchoringProbeArtifact } from './verifier-probe.js'
import { PRICE_ANCHORING_PROBE } from './verifier-variants.js'
import {
  verifierPromptIdentity,
  verifierQuestion,
  type VerdictCounts,
  type VerifierRun,
  type VerifierVerdict,
} from './verifier.js'
import { BenchError } from './store.js'

/** One arm (one committed run) summarized for the report. */
export interface VerifierArmSummary {
  arm: VerifierRun['arm']
  model: string
  modelSlug: string
  /** Path relative to the verifier directory, e.g. `runs/<slug>.json`. */
  file: string
  resolvedModel: string | null
  provider: string | null
  transport: VerifierRun['transport']
  /** The prompt identity the run header records (a run keeps what it measured). */
  prompt: { id: string; hash: string; version: number }
  calls: number
  answered: number
  failed: number
  coverage: number
  verdicts: { yes: number; no: number; unresolved: number }
  identity: VerdictCounts
  self: VerdictCounts
  /** Measured `usage.cost` over every record (failures carry no cost). */
  cost: number
  costMissing: number
  /** Measured cost per 1,000 answered pairs (null when nothing was answered). */
  costPer1000Pairs: number | null
  /** Measured cost per 1,000 answered IDENTITY pairs (the signal-bearing set). */
  costPer1000Identity: number | null
  p50: number | null
  p95: number | null
  max: number | null
  promptTokens: number
  completionTokens: number
  startedAt: string
  finishedAt: string
}

export interface VerifierAgreement {
  /** `identity`, `self` or `all`. */
  set: 'identity' | 'self' | 'all'
  total: number
  /** Pairs every arm answered with a verdict (the only comparable denominator). */
  comparable: number
  agreed: number
  /** `agreed / comparable`; null when nothing is comparable. */
  rate: number | null
  /** 95% Wilson interval for `rate`; null when nothing is comparable. */
  interval: { low: number; high: number } | null
  /**
   * Pairs with at least one failed call or unparseable (`unresolved`) reply: a
   * missing observation, never a disagreement and never an agreement.
   */
  missing: number
  /**
   * Cross-tab over the comparable pairs, in arm order: [first arm][second arm].
   * Only meaningful with exactly two arms; zero when the counts do not apply.
   * Only `yes`/`no` verdicts reach it (unresolved pairs are `missing`).
   */
  matrix: { yesYes: number; yesNo: number; noYes: number; noNo: number }
}

/** One pair at least two arms answered differently. */
export interface VerifierDisagreement {
  pairId: string
  itemName: string
  entryName: string
  itemStore: string
  entryStore: string
  itemUnit: string | null
  entryUnit: string | null
  itemPrice: number
  entryPrice: number
  selfPair: boolean
  reason: string
  matchMethod: string
  /** The arms that answered, in run order. */
  verdicts: Array<{ arm: string; model: string; verdict: VerifierVerdict }>
  /** The arms that failed on this pair (excluded from the disagreement). */
  failed: Array<{ arm: string; model: string; failure: string | null; error: string | null }>
}

export interface VerifierRecommendation {
  choice: 'switch' | 'keep' | 'needs-labels-first'
  headline: string
  reasons: string[]
  /**
   * The conditions that would justify reopening the decision. Empty when there
   * is no labelled decision yet (the report then prints the label batch instead).
   */
  revisitTriggers: string[]
}

/** Correct/wrong/unresolved counts for one arm on one labelled set. */
export interface VerifierAccuracySet {
  set: 'identity' | 'self' | 'all'
  total: number
  /** Pairs the arm answered yes/no: the accuracy denominator. */
  scored: number
  correct: number
  incorrect: number
  /** No yes/no answer: a failed call or an unparseable reply. */
  unresolved: number
  /** `correct / scored`; null when the arm answered nothing. */
  rate: number | null
  /** 95% Wilson interval for `rate`; null when nothing was scored. */
  interval: { low: number; high: number } | null
}

/** One pair an arm answered against its label. */
export interface VerifierAccuracyMiss {
  pairId: string
  itemName: string
  entryName: string
  itemStore: string
  entryStore: string
  itemPrice: number
  entryPrice: number
  selfPair: boolean
  reason: string
  matchMethod: string
  /** The label: `same` means `yes` is correct; self-pairs are `same` by construction. */
  expected: VerifierLabelVerdict
  answer: 'yes' | 'no'
  /** The owner's note for an identity label; null for a self-pair control. */
  note: string | null
}

/** One arm scored against the committed owner labels. */
export interface VerifierArmAccuracy {
  arm: VerifierRun['arm']
  model: string
  prompt: { id: string; hash: string; version: number }
  identity: VerifierAccuracySet
  self: VerifierAccuracySet
  all: VerifierAccuracySet
  misses: VerifierAccuracyMiss[]
}

/**
 * The #80 probe's instruction variant, reduced to what scoring needs. The probe
 * is not a shadow run: it covers its own 59-pair selection, and its variant is
 * byte-identical to the shipped production prompt v2 (asserted by the probe's
 * tests), so it is the only committed accuracy evidence for v2.
 */
export interface VerifierProbeVerdictInput {
  /** Artifact path relative to the verifier directory, e.g. `probes/<date>-….json`. */
  file: string
  probedAt: string
  model: string
  resolvedModel: string | null
  variant: 'price-instructed'
  completed: boolean
  samples: { manifestHash: string; pairsHash: string }
  records: ReadonlyArray<{ id: string; ok: boolean; verdict: VerifierVerdict | null }>
}

/** The v2 probe row, scored against the same labels. */
export interface VerifierProbeAccuracy {
  file: string
  probedAt: string
  model: string
  resolvedModel: string | null
  /** The pairs the probe selected, in frozen sample order. */
  ids: string[]
  identity: VerifierAccuracySet
  self: VerifierAccuracySet
  all: VerifierAccuracySet
  misses: VerifierAccuracyMiss[]
}

/** The labelled accuracy block: the owner's labels and every arm scored on them. */
export interface VerifierAccuracy {
  labels: {
    file: string
    sampleManifestSha256: string
    decidedBy: string
    decidedAt: string
    same: number
    different: number
    notes: string | null
  }
  arms: VerifierArmAccuracy[]
  /** The #80 probe's v2 row; null when no complete variant probe is committed. */
  probe: VerifierProbeAccuracy | null
}

export interface VerifierReport {
  samples: {
    version: number
    manifestHash: string
    created: string
    pairs: number
    identityPairs: number
    selfPairs: number
    byReason: Record<string, number>
    byMatchMethod: Record<string, number>
    sourceTable: string
    sourceQuery: string
    snapshotDate: string
    decidedRows: number
    aiVerdictRows: number
  }
  arms: VerifierArmSummary[]
  agreement: { identity: VerifierAgreement; self: VerifierAgreement; all: VerifierAgreement }
  disagreements: VerifierDisagreement[]
  identityDisagreements: VerifierDisagreement[]
  selfDisagreements: VerifierDisagreement[]
  probes: VerifierQuestionShapeProbe[]
  /**
   * The decider arm's question: the two criteria the committed run was measured
   * against (the run header records their SHA-256; `parseVerifierRunFile`
   * refuses a committed run whose hash does not match this code). Rendered so a
   * reader can check the criteria mirror the production verifier's rules
   * without reading the source.
   */
  question: { id: string; hash: string; criteria: Record<string, string> } | null
  /** The prompt production ships today, so the renderer can flag a stale run. */
  productionPrompt: { id: string; hash: string; version: number }
  /** Labelled accuracy; null when no label file exists ("needs labels first"). */
  accuracy: VerifierAccuracy | null
  recommendation: VerifierRecommendation
  /** The report's own caveat numbers, so the renderer never hard-codes them. */
  labels: { decidedRows: number; aiVerdictRows: number; unresolvedPairs: number }
}

function relativeFile(slug: string): string {
  return `runs/${slug}.json`
}

function perThousand(cost: number, count: number): number | null {
  return count > 0 ? (cost / count) * 1000 : null
}

function armSummary(run: VerifierRun): VerifierArmSummary {
  const identityCost = run.records
    .filter((record) => record.ok && !record.selfPair)
    .reduce((sum, record) => sum + (record.usage.cost ?? 0), 0)
  return {
    arm: run.arm,
    model: run.model,
    modelSlug: run.modelSlug,
    file: relativeFile(run.modelSlug),
    resolvedModel: run.resolvedModel,
    provider: run.provider,
    transport: run.transport,
    prompt: run.prompt,
    calls: run.totals.calls,
    answered: run.totals.answered,
    failed: run.totals.failed,
    coverage: run.totals.coverage,
    verdicts: run.totals.verdicts,
    identity: run.totals.identity,
    self: run.totals.self,
    cost: run.totals.usage.cost,
    costMissing: run.totals.usage.costMissing,
    costPer1000Pairs: perThousand(run.totals.usage.cost, run.totals.answered),
    costPer1000Identity: perThousand(identityCost, run.totals.identity.answered),
    p50: run.totals.latencyMs.p50,
    p95: run.totals.latencyMs.p95,
    max: run.totals.latencyMs.max,
    promptTokens: run.totals.usage.promptTokens,
    completionTokens: run.totals.usage.completionTokens,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
  }
}

interface PairVerdict {
  pair: VerifierSamplePair
  /** One entry per arm, in run order; null when that arm failed the pair. */
  verdicts: Array<VerifierVerdict | null>
  failures: Array<{ failure: string | null; error: string | null } | null>
}

function indexRecords(
  runs: readonly VerifierRun[],
  pairs: readonly VerifierSamplePair[]
): PairVerdict[] {
  const byPair = new Map<string, PairVerdict>()
  for (const pair of pairs) {
    byPair.set(pair.id, {
      pair,
      verdicts: new Array<VerifierVerdict | null>(runs.length).fill(null),
      failures: new Array<{ failure: string | null; error: string | null } | null>(
        runs.length
      ).fill(null),
    })
  }
  for (const [armIndex, run] of runs.entries()) {
    for (const record of run.records) {
      const entry = byPair.get(record.id)
      if (!entry) {
        throw new BenchError(
          `verifier report: run ${run.modelSlug} holds pair "${record.id}" that the committed ` +
            'sample does not; the run is not from this sample.'
        )
      }
      if (record.ok) entry.verdicts[armIndex] = record.verdict
      else entry.failures[armIndex] = { failure: record.failure, error: record.error }
    }
  }
  return [...byPair.values()]
}

function agreementFor(
  entries: readonly PairVerdict[],
  set: VerifierAgreement['set']
): VerifierAgreement {
  let comparable = 0
  let agreed = 0
  let missing = 0
  const matrix = { yesYes: 0, yesNo: 0, noYes: 0, noNo: 0 }
  for (const entry of entries) {
    // Agreement needs at least two arms to be a comparison: a partial store
    // (one committed arm, or none) makes every pair a missing observation
    // rather than a trivial agreement.
    if (entry.verdicts.length < 2) {
      missing += 1
      continue
    }
    const answered = entry.verdicts.filter(
      (verdict): verdict is VerifierVerdict => verdict !== null
    )
    // An unparseable reply is a paid observation with no answer: two
    // `unresolved` verdicts are not an agreement, and `unresolved` vs `no` is
    // not a disagreement. Both are missing observations.
    if (answered.length < entry.verdicts.length || answered.includes('unresolved')) {
      missing += 1
      continue
    }
    comparable += 1
    if (new Set(answered).size === 1) agreed += 1
    if (answered.length === 2) {
      const [first, second] = answered
      if (first === 'yes' && second === 'yes') matrix.yesYes += 1
      else if (first === 'yes' && second === 'no') matrix.yesNo += 1
      else if (first === 'no' && second === 'yes') matrix.noYes += 1
      else matrix.noNo += 1
    }
  }
  return {
    set,
    total: entries.length,
    comparable,
    agreed,
    rate: comparable > 0 ? agreed / comparable : null,
    interval: comparable > 0 ? wilsonInterval(agreed, comparable) : null,
    missing,
    matrix,
  }
}

/**
 * The truth for one pair: the owner's label when it is an identity pair, and
 * `same` by construction for a self-pair control (identical product key). The
 * label loader guarantees full identity coverage; this is the report's own
 * guard against an unlabelled identity pair slipping through a hand-built set.
 */
function expectedVerdict(
  pair: VerifierSamplePair,
  labels: ReadonlyMap<string, VerifierLabel>
): VerifierLabelVerdict {
  const label = labels.get(pair.id)
  if (label !== undefined) return label.verdict
  if (isSelfPair(pair.pair)) return 'same'
  throw new BenchError(
    `verifier report: identity pair ${pair.id} has no owner label; the label file must cover ` +
      'every frozen identity pair.'
  )
}

/**
 * Score one arm's yes/no answers against the labels over one pair set.
 * `yes` = same product, `no` = different. A failed call or an unparseable
 * (`unresolved`) reply has no answer: it is counted as `unresolved`, never as
 * wrong, so a broken batch cannot improve or worsen an arm's accuracy rate.
 */
function scoreAnswers(
  pairs: readonly VerifierSamplePair[],
  answers: ReadonlyMap<string, VerifierVerdict | null>,
  labels: ReadonlyMap<string, VerifierLabel>,
  set: VerifierAccuracySet['set']
): { accuracy: VerifierAccuracySet; misses: VerifierAccuracyMiss[] } {
  let scored = 0
  let correct = 0
  let unresolved = 0
  const misses: VerifierAccuracyMiss[] = []
  for (const pair of pairs) {
    const expected = expectedVerdict(pair, labels)
    const answer = answers.get(pair.id) ?? null
    if (answer === null || answer === 'unresolved') {
      unresolved += 1
      continue
    }
    scored += 1
    const isCorrect = expected === 'same' ? answer === 'yes' : answer === 'no'
    if (isCorrect) {
      correct += 1
      continue
    }
    misses.push({
      pairId: pair.id,
      itemName: pair.pair.itemName,
      entryName: pair.pair.entryName,
      itemStore: pair.pair.itemStore,
      entryStore: pair.pair.entryStore,
      itemPrice: pair.pair.itemPrice,
      entryPrice: pair.pair.entryPrice,
      selfPair: isSelfPair(pair.pair),
      reason: pair.reason,
      matchMethod: pair.matchMethod,
      expected,
      answer,
      note: labels.get(pair.id)?.note ?? null,
    })
  }
  return {
    accuracy: {
      set,
      total: pairs.length,
      scored,
      correct,
      incorrect: scored - correct,
      unresolved,
      rate: scored > 0 ? correct / scored : null,
      interval: scored > 0 ? wilsonInterval(correct, scored) : null,
    },
    misses,
  }
}

/**
 * Score each committed run against the owner labels, and the #80 probe's v2
 * variant (when committed) on its own selection. The probe is validated to be
 * from the same sample bytes before any of its verdicts are scored: a probe
 * measured on other pairs cannot support these labels.
 */
function buildAccuracy(options: {
  samples: VerifierSamples
  arms: readonly VerifierArmSummary[]
  covered: readonly PairVerdict[]
  labels: VerifierLabelSet
  priceProbe: VerifierProbeVerdictInput | null
}): VerifierAccuracy {
  const labelMap = verifierLabelMap(options.labels)
  const identityPairs = options.samples.pairs.filter((pair) => !isSelfPair(pair.pair))
  const selfPairs = options.samples.pairs.filter((pair) => isSelfPair(pair.pair))
  const armAccuracy = options.arms.map((arm, index): VerifierArmAccuracy => {
    const answers = new Map<string, VerifierVerdict | null>()
    for (const entry of options.covered) {
      answers.set(entry.pair.id, entry.verdicts[index] ?? null)
    }
    const identity = scoreAnswers(identityPairs, answers, labelMap, 'identity')
    const self = scoreAnswers(selfPairs, answers, labelMap, 'self')
    const all = scoreAnswers(options.samples.pairs, answers, labelMap, 'all')
    return {
      arm: arm.arm,
      model: arm.model,
      prompt: arm.prompt,
      identity: identity.accuracy,
      self: self.accuracy,
      all: all.accuracy,
      misses: [...identity.misses, ...self.misses],
    }
  })
  const probe =
    options.priceProbe === null
      ? null
      : buildProbeAccuracy(options.priceProbe, options.samples, labelMap)
  const same = options.labels.labels.filter((label) => label.verdict === 'same').length
  return {
    labels: {
      file: options.labels.file,
      sampleManifestSha256: options.labels.sampleManifestSha256,
      decidedBy: options.labels.decidedBy,
      decidedAt: options.labels.decidedAt,
      same,
      different: options.labels.labels.length - same,
      notes: options.labels.notes,
    },
    arms: armAccuracy,
    probe,
  }
}

function buildProbeAccuracy(
  priceProbe: VerifierProbeVerdictInput,
  samples: VerifierSamples,
  labels: ReadonlyMap<string, VerifierLabel>
): VerifierProbeAccuracy | null {
  // An incomplete probe is partial evidence: do not score a rate on it.
  if (!priceProbe.completed) return null
  if (
    priceProbe.samples.manifestHash !== samples.manifestHash ||
    priceProbe.samples.pairsHash !== samples.pairsHash
  ) {
    throw new BenchError(
      `verifier report: the #80 probe (${priceProbe.file}) was measured against samples ` +
        `manifest ${priceProbe.samples.manifestHash} / pairs ${priceProbe.samples.pairsHash}, but ` +
        `the committed sample is ${samples.manifestHash} / ${samples.pairsHash}. The probe's ` +
        'verdicts cannot be scored against these labels.'
    )
  }
  const known = new Set(samples.pairs.map((pair) => pair.id))
  const answers = new Map<string, VerifierVerdict | null>()
  for (const record of priceProbe.records) {
    if (!known.has(record.id)) {
      throw new BenchError(
        `verifier report: the #80 probe (${priceProbe.file}) holds pair "${record.id}" that the ` +
          'committed sample does not; the probe is not from this sample.'
      )
    }
    if (answers.has(record.id)) {
      throw new BenchError(
        `verifier report: the #80 probe (${priceProbe.file}) holds pair "${record.id}" more than ` +
          'once; a probe asks each selected pair once.'
      )
    }
    answers.set(record.id, record.ok ? record.verdict : null)
  }
  if (answers.size === 0) return null
  const selected = samples.pairs.filter((pair) => answers.has(pair.id))
  const identity = scoreAnswers(
    selected.filter((pair) => !isSelfPair(pair.pair)),
    answers,
    labels,
    'identity'
  )
  const self = scoreAnswers(
    selected.filter((pair) => isSelfPair(pair.pair)),
    answers,
    labels,
    'self'
  )
  const all = scoreAnswers(selected, answers, labels, 'all')
  return {
    file: priceProbe.file,
    probedAt: priceProbe.probedAt,
    model: priceProbe.model,
    resolvedModel: priceProbe.resolvedModel,
    ids: selected.map((pair) => pair.id),
    identity: identity.accuracy,
    self: self.accuracy,
    all: all.accuracy,
    misses: [...identity.misses, ...self.misses],
  }
}

/**
 * Reduce the committed #80 price-anchoring artifact to the scoring input. The
 * `price-instructed` variant is the one that became the shipped prompt v2 (the
 * probe's tests assert byte-equality), so it is the only variant that may be
 * called "the v2 measurement".
 */
export function priceProbeInput(
  artifact: PriceAnchoringProbeArtifact
): VerifierProbeVerdictInput | null {
  const variant = artifact.variants.find((entry) => entry.variant === 'price-instructed')
  if (variant === undefined) return null
  return {
    file: `probes/${PRICE_ANCHORING_PROBE.fileName}`,
    probedAt: artifact.probedAt,
    model: artifact.model,
    resolvedModel: artifact.resolvedModel,
    variant: 'price-instructed',
    completed: variant.completed,
    samples: {
      manifestHash: artifact.samples.manifestHash,
      pairsHash: artifact.samples.pairsHash,
    },
    records: variant.records.map((record) => ({
      id: record.id,
      ok: record.ok,
      verdict: record.verdict,
    })),
  }
}

function disagreementFor(
  entry: PairVerdict,
  arms: readonly VerifierArmSummary[]
): VerifierDisagreement | null {
  const answered = entry.verdicts.filter((verdict): verdict is VerifierVerdict => verdict !== null)
  // A split needs two yes/no verdicts. `unresolved` is a paid reply with no
  // answer: counting it would list a "disagreement" against a non-answer.
  if (answered.length < 2 || answered.includes('unresolved')) return null
  if (new Set(answered).size === 1) return null
  const pair = entry.pair
  return {
    pairId: pair.id,
    itemName: pair.pair.itemName,
    entryName: pair.pair.entryName,
    itemStore: pair.pair.itemStore,
    entryStore: pair.pair.entryStore,
    itemUnit: pair.pair.itemUnit,
    entryUnit: pair.pair.entryUnit,
    itemPrice: pair.pair.itemPrice,
    entryPrice: pair.pair.entryPrice,
    selfPair: isSelfPair(pair.pair),
    reason: pair.reason,
    matchMethod: pair.matchMethod,
    verdicts: entry.verdicts.flatMap((verdict, index) => {
      const arm = arms[index]
      return verdict === null || arm === undefined
        ? []
        : [{ arm: arm.arm, model: arm.model, verdict }]
    }),
    failed: entry.failures.flatMap((failure, index) => {
      const arm = arms[index]
      return failure === null || arm === undefined
        ? []
        : [{ arm: arm.arm, model: arm.model, failure: failure.failure, error: failure.error }]
    }),
  }
}

function accuracyCell(set: VerifierAccuracySet): string {
  return set.unresolved === 0
    ? `${set.correct}/${set.scored}`
    : `${set.correct}/${set.scored} (${set.unresolved} unresolved)`
}

function percent(rate: number | null): string {
  return rate === null ? '—' : `${(rate * 100).toFixed(1)}%`
}

function intervalText(set: VerifierAccuracySet): string {
  if (set.interval === null) return 'no interval'
  return `${percent(set.interval.low)}–${percent(set.interval.high)}`
}

/**
 * The recommendation, in two modes:
 *  - no label file: the original "needs labels first" rule, unchanged, so a
 *    checkout that predates the owner labels still reports the same thing;
 *  - labels committed: the owner's keep decision (#88), justified by the
 *    labelled accuracy and honest about the prompt versions it compares.
 */
function recommend(
  arms: readonly VerifierArmSummary[],
  agreement: VerifierReport['agreement'],
  identityDisagreements: readonly VerifierDisagreement[],
  accuracy: VerifierAccuracy | null,
  productionPrompt: VerifierReport['productionPrompt']
): VerifierRecommendation {
  const reasons: string[] = []
  const answered = arms.filter((arm) => arm.answered > 0)
  const cheapest = [...answered].sort(
    (left, right) => (left.costPer1000Pairs ?? Infinity) - (right.costPer1000Pairs ?? Infinity)
  )[0]
  const costliest = [...answered].sort(
    (left, right) => (right.costPer1000Pairs ?? -Infinity) - (left.costPer1000Pairs ?? -Infinity)
  )[0]
  if (cheapest !== undefined && costliest !== undefined && cheapest.arm !== costliest.arm) {
    const ratio = (costliest.costPer1000Pairs ?? 0) / Math.max(cheapest.costPer1000Pairs ?? 0, 1e-9)
    reasons.push(
      `${cheapest.arm} costs $${(cheapest.costPer1000Pairs ?? 0).toFixed(4)} per 1,000 answered ` +
        `pairs; ${costliest.arm} costs $${(costliest.costPer1000Pairs ?? 0).toFixed(4)} ` +
        `(${ratio.toFixed(1)}x). Cost is not the deciding evidence here.`
    )
  }
  for (const arm of arms) {
    reasons.push(
      `${arm.arm} (${arm.model}) answered ${arm.answered}/${arm.calls} pairs ` +
        `(${(arm.coverage * 100).toFixed(1)}%): yes ${arm.verdicts.yes}, no ${arm.verdicts.no}, ` +
        `unresolved ${arm.verdicts.unresolved}.`
    )
  }

  if (accuracy !== null) {
    const incumbent = accuracy.arms.find((arm) => arm.arm === 'production-gemini')
    const challenger = accuracy.arms.find((arm) => arm.arm === 'decider')
    const labelled = accuracy.labels.same + accuracy.labels.different
    reasons.push(
      `The owner labelled all ${labelled} frozen identity pairs ` +
        `(${accuracy.labels.different} different, ${accuracy.labels.same} same) in ` +
        `\`${accuracy.labels.file}\` (${accuracy.labels.decidedBy}, ${accuracy.labels.decidedAt}). ` +
        'These are committed owner labels, not `match_review_items` rows: the table still holds 0 ' +
        'decided rows, so the zero-DB-label caveat stands.'
    )
    if (incumbent !== undefined && challenger !== undefined) {
      reasons.push(
        'Scored yes=same / no=different: ' +
          `\`${incumbent.arm}\` (prompt v${incumbent.prompt.version}) is ` +
          `${accuracyCell(incumbent.identity)} identity, ${accuracyCell(incumbent.self)} self-pair ` +
          `controls and ${accuracyCell(incumbent.all)} total; \`${challenger.arm}\` is ` +
          `${accuracyCell(challenger.identity)} identity, ${accuracyCell(challenger.self)} controls ` +
          `and ${accuracyCell(challenger.all)} total.`
      )
    }
    for (const arm of accuracy.arms) {
      const identityMisses = arm.misses.filter((miss) => !miss.selfPair)
      const selfMisses = arm.misses.filter((miss) => miss.selfPair)
      reasons.push(
        `\`${arm.arm}\` misses: ${identityMisses.length} identity` +
          (identityMisses.length > 0
            ? ` (${identityMisses.map((miss) => miss.pairId).join(', ')})`
            : '') +
          `, ${selfMisses.length} self-pair control(s)` +
          (selfMisses.length > 0 ? ` (${selfMisses.map((miss) => miss.pairId).join(', ')})` : '') +
          '.'
      )
    }
    if (accuracy.probe !== null) {
      const probe = accuracy.probe
      const probeIds = new Set(probe.ids)
      const coveredMisses =
        incumbent === undefined
          ? 0
          : incumbent.misses.filter((miss) => probeIds.has(miss.pairId)).length
      const runVersion = incumbent?.prompt.version
      const stale = runVersion === undefined || runVersion !== productionPrompt.version
      const measuredBy = stale
        ? `The committed \`production-gemini\` run is prompt v${runVersion ?? '?'} ` +
          `(\`${incumbent?.prompt.hash ?? 'unknown'}\`), not the shipped prompt ` +
          `v${productionPrompt.version} (\`${productionPrompt.hash}\`). ` +
          `v${productionPrompt.version} was measured by the #80 probe, not by this run`
        : `The committed \`production-gemini\` run records the shipped prompt ` +
          `v${productionPrompt.version} (\`${productionPrompt.hash}\`). The #80 probe measured ` +
          'the same prompt'
      reasons.push(
        `${measuredBy}: over its ${probe.all.total} labelled pairs it scored ` +
          `${accuracyCell(probe.all)} (identity ${accuracyCell(probe.identity)}, controls ` +
          `${accuracyCell(probe.self)}).` +
          (coveredMisses > 0 && probe.misses.length === 0
            ? ` The probe re-ran ${coveredMisses} of the committed run's ` +
              `${coveredMisses === 1 ? 'miss' : 'misses'} and answered every one correctly` +
              (stale ? ', so v2 removes exactly the errors in the v1 total.' : '.')
            : '')
      )
    } else {
      const runVersion = incumbent?.prompt.version
      const stale = runVersion === undefined || runVersion !== productionPrompt.version
      reasons.push(
        stale
          ? `The committed \`production-gemini\` run is prompt v${runVersion ?? '?'}, not the ` +
              `shipped v${productionPrompt.version}; no complete #80 probe is committed, so this ` +
              'report has no accuracy measurement for the shipped prompt.'
          : `No complete #80 probe is committed; the committed \`production-gemini\` run records ` +
              `the shipped prompt v${productionPrompt.version}, and its score above is that ` +
              'prompt.'
      )
    }
    if (incumbent !== undefined && challenger !== undefined) {
      const gap = challenger.identity.correct - incumbent.identity.correct
      reasons.push(
        'Decision: ' +
          `keep \`production-gemini\` on prompt v${productionPrompt.version}. On the signal-bearing ` +
          `identity set the incumbent is ${incumbent.identity.correct}/${incumbent.identity.scored} ` +
          `and the decider ${challenger.identity.correct}/${challenger.identity.scored}` +
          (gap <= 0
            ? '; the decider does not beat the incumbent where the question is pair identity.'
            : '; the decider leads the identity set on this sample, which is a revisit trigger, not ' +
              'a switch on one sample.') +
          ' The decider is cheaper, but cost is not the deciding evidence: the production arm ' +
          'holds the asymmetric risk (a false yes creates a wrong link).'
      )
      if (incumbent.identity.interval !== null && challenger.identity.interval !== null) {
        reasons.push(
          `The identity set is ${incumbent.identity.scored} pairs: ` +
            `${incumbent.identity.correct}/${incumbent.identity.scored} has a 95% Wilson interval ` +
            `of ${intervalText(incumbent.identity)} and ` +
            `${challenger.identity.correct}/${challenger.identity.scored} one of ` +
            `${intervalText(challenger.identity)}. A one-pair difference does not rank the arms — ` +
            'the totals differ on the self-pair controls, where the measured arm is v1 and v2 is ' +
            'the shipped prompt. That is why the revisit trigger is a larger labelled identity ' +
            'sample, not a switch.'
        )
      }
    } else {
      reasons.push(
        `Decision: keep \`production-gemini\` on prompt v${productionPrompt.version} (owner ` +
          'decision, #88). At least one arm has no committed run at this sample, so the labelled ' +
          'comparison is incomplete; the production prompt stays.'
      )
    }
    const identityMissIds =
      challenger === undefined
        ? []
        : challenger.misses.filter((miss) => !miss.selfPair).map((miss) => miss.pairId)
    const p330Explanation = identityMissIds.includes('p330')
      ? " p330 was labelled `different` because astro did not capture the item's size, not because " +
        'the products are visibly different.'
      : ''
    const revisitTriggers = [
      'When the astro missing-size fix (#108) lands: re-check the identity miss(es) ' +
        (identityMissIds.length > 0 ? `${identityMissIds.join(', ')} ` : '') +
        'with the size/pack captured.' +
        p330Explanation,
      `When a larger labelled identity sample exists: ${labelled} labelled pairs cannot rank a ` +
        'one-pair difference (the intervals overlap); label a new frozen version before claiming a ' +
        'ranking. This is the revisit trigger the owner named for #88.',
      `If a later production prompt ships (v${productionPrompt.version + 1}+): re-run both arms ` +
        'and re-score; a v1 run is not evidence for a later prompt.',
      'If the decider beats the production arm on the identity set of a larger labelled sample: ' +
        'revisit the decision, not the total-pair arithmetic.',
    ]
    const headline =
      incumbent !== undefined && challenger !== undefined
        ? `Keep \`production-gemini\` on prompt v${productionPrompt.version} (owner decision, #88). ` +
          `The labelled identity set is ${incumbent.identity.correct}/${incumbent.identity.scored} ` +
          `for the production arm against ${challenger.identity.correct}/${challenger.identity.scored} ` +
          'for the decider; ' +
          (incumbent.identity.correct >= challenger.identity.correct
            ? challenger.all.correct > incumbent.all.correct
              ? 'the decider only leads the total through self-pair errors v1 makes and v2 fixes.'
              : 'the production arm is not behind on the signal-bearing set.'
            : 'the decider leads the labelled identity set on this sample, which is a revisit ' +
              'trigger, not a switch.')
        : `Keep \`production-gemini\` on prompt v${productionPrompt.version} (owner decision, #88). ` +
          'The labelled comparison is incomplete at this sample, so the production prompt stays.'
    return { choice: 'keep', headline, reasons, revisitTriggers }
  }

  reasons.push(
    `On the ${agreement.identity.total} identity pairs the arms are comparable on ` +
      `${agreement.identity.comparable}, agree on ${agreement.identity.agreed}` +
      (agreement.identity.rate === null
        ? ' (no comparable pair).'
        : ` (${(agreement.identity.rate * 100).toFixed(1)}%).`)
  )
  if (agreement.identity.interval !== null) {
    reasons.push(
      `The identity set is small: ${agreement.identity.agreed}/${agreement.identity.comparable} ` +
        `has a 95% Wilson interval of ${(agreement.identity.interval.low * 100).toFixed(1)}–` +
        `${(agreement.identity.interval.high * 100).toFixed(1)}%, so this sample bounds the ` +
        'disagreement; it does not pin an agreement rate. Treat it as "no large disagreement", ' +
        'not as a precise number.'
    )
  }
  if (agreement.self.total > 0) {
    reasons.push(
      `On the ${agreement.self.total} self-pair controls (identical product key on both sides) ` +
        `they agree on ${agreement.self.agreed}/${agreement.self.comparable}` +
        (agreement.self.rate === null ? '.' : ` (${(agreement.self.rate * 100).toFixed(1)}%).`)
    )
  }
  reasons.push(
    'This report has ZERO human labels: match_review_items holds 0 decided rows and ' +
      'review_ai_verdicts holds only model-produced rows. Agreement between the arms is not ' +
      'accuracy, and a pair both arms call "yes" can still be wrong.'
  )

  const failedArm = arms.find((arm) => arm.failed > 0)
  if (identityDisagreements.length > 0) {
    reasons.push(
      `${identityDisagreements.length} identity pair(s) disagree. That set — not the agreed ` +
        'majority — is the only evidence that can separate the arms, and settling it needs a ' +
        'human verdict per pair.'
    )
    return {
      choice: 'needs-labels-first',
      headline:
        `Needs labels first. The arms disagree on ${identityDisagreements.length} of ` +
        `${agreement.identity.comparable} comparable identity pairs; without a human verdict on ` +
        'those, neither "switch" nor "keep" is evidence-based.',
      reasons,
      revisitTriggers: [],
    }
  }
  if (agreement.identity.comparable === 0) {
    reasons.push(
      'No identity pair was answered by every arm, so the shadow produced no comparable evidence.'
    )
    return {
      choice: 'needs-labels-first',
      headline:
        'Needs labels first. No identity pair was answered by every arm, so there is nothing to ' +
        'compare; a larger or healthier sample is required before any model decision.',
      reasons,
      revisitTriggers: [],
    }
  }
  if (failedArm !== undefined) {
    reasons.push(
      `${failedArm.arm} failed ${failedArm.failed} call(s); an arm that cannot answer the whole ` +
        'batch is not eligible to replace the production model on this evidence.'
    )
  }
  reasons.push(
    'The arms agree on every comparable identity pair, and agreement is still not accuracy: ' +
      'the incumbent keeps its asymmetric risk profile (a false yes creates a wrong link) and the ' +
      'cheaper arm buys no measured quality. Keeping the production model is the honest default ' +
      'until labels exist.'
  )
  const incumbent = arms.find((arm) => arm.arm === 'production-gemini') ?? arms[0]
  return {
    choice: 'keep',
    headline:
      `Keep ${incumbent?.model ?? 'the production model'}. The arms agree on every comparable ` +
      'identity pair, so this sample measures no quality difference; the production model stays ' +
      'because a switch would not be supported by accuracy evidence.',
    reasons,
    revisitTriggers: [],
  }
}

/**
 * Build the report from the committed sample, run files and probes. Refuses a
 * run store that does not cover this sample exactly (ids, split, manifest), so
 * the printed numbers always describe the committed evidence.
 */
export function buildVerifierReport(options: {
  samples: VerifierSamples
  runs: VerifierRun[]
  probes: VerifierProbe[]
  /** The committed owner labels; null/absent keeps the "needs labels first" report. */
  labels?: VerifierLabelSet | null
  /** The #80 probe's v2 verdicts; scored only when labels exist. */
  priceProbe?: VerifierProbeVerdictInput | null
}): VerifierReport {
  const { samples } = options
  // The report renders the decisions question-shape probe only; the
  // price-anchoring variant probe (issue #80) is its own artifact + note.
  const questionProbes = options.probes.filter(
    (probe): probe is VerifierQuestionShapeProbe => probe.type === 'question-shape'
  )
  for (const run of options.runs) {
    if (
      run.samples.version !== samples.version ||
      run.samples.manifestHash !== samples.manifestHash
    ) {
      throw new BenchError(
        `verifier report: run ${run.modelSlug} was produced at samples v${run.samples.version} ` +
          `(manifest ${run.samples.manifestHash}), but the committed samples are v${samples.version} ` +
          `(manifest ${samples.manifestHash}). Re-run both arms at the committed sample.`
      )
    }
    if (
      run.pairs.total !== samples.counts.pairs ||
      run.pairs.identity !== samples.counts.identityPairs ||
      run.pairs.self !== samples.counts.selfPairs
    ) {
      throw new BenchError(
        `verifier report: run ${run.modelSlug} records pairs ${JSON.stringify(run.pairs)}, but ` +
          `the committed sample is ${JSON.stringify(samples.counts)}; the run is not from this sample.`
      )
    }
  }
  const covered = indexRecords(options.runs, samples.pairs)
  const identity = covered.filter((entry) => !isSelfPair(entry.pair.pair))
  const self = covered.filter((entry) => isSelfPair(entry.pair.pair))
  const arms = options.runs.map(armSummary)
  const allDisagreements = covered
    .map((entry) => disagreementFor(entry, arms))
    .filter((entry): entry is VerifierDisagreement => entry !== null)
  const identityDisagreements = allDisagreements.filter((entry) => !entry.selfPair)
  const selfDisagreements = allDisagreements.filter((entry) => entry.selfPair)
  const agreement = {
    identity: agreementFor(identity, 'identity'),
    self: agreementFor(self, 'self'),
    all: agreementFor(covered, 'all'),
  }
  const unresolvedPairs = covered.filter((entry) =>
    entry.verdicts.some((verdict) => verdict === 'unresolved')
  ).length
  const labels = options.labels ?? null
  const accuracy =
    labels === null
      ? null
      : buildAccuracy({
          samples,
          arms,
          covered,
          labels,
          priceProbe: options.priceProbe ?? null,
        })
  const deciderRun = options.runs.find((run) => run.arm === 'decider')
  const deciderQuestion = verifierQuestion().verdict
  const deciderPrompt = verifierPromptIdentity('decider')
  const productionPrompt = verifierPromptIdentity('production-gemini')
  return {
    samples: {
      version: samples.version,
      manifestHash: samples.manifestHash,
      created: samples.created,
      pairs: samples.counts.pairs,
      identityPairs: samples.counts.identityPairs,
      selfPairs: samples.counts.selfPairs,
      byReason: samples.counts.byReason,
      byMatchMethod: samples.counts.byMatchMethod,
      sourceTable: samples.source.table,
      sourceQuery: samples.source.query,
      snapshotDate: samples.source.snapshotDate,
      decidedRows: samples.source.decided,
      aiVerdictRows: samples.source.aiVerdicts,
    },
    arms,
    agreement,
    disagreements: allDisagreements,
    identityDisagreements,
    selfDisagreements,
    probes: questionProbes,
    question:
      deciderRun === undefined
        ? null
        : { id: deciderPrompt.id, hash: deciderPrompt.hash, criteria: deciderQuestion.criteria },
    productionPrompt: {
      id: productionPrompt.id,
      hash: productionPrompt.hash,
      version: productionPrompt.version,
    },
    accuracy,
    recommendation: recommend(arms, agreement, identityDisagreements, accuracy, productionPrompt),
    labels: {
      decidedRows: samples.source.decided,
      aiVerdictRows: samples.source.aiVerdicts,
      unresolvedPairs,
    },
  }
}

/** Load the committed artifacts and build the report (the CLI's `report` path). */
export function loadVerifierReport(
  root: string,
  samples: VerifierSamples,
  probes: VerifierProbe[],
  options: { labels?: string | null } = {}
): VerifierReport {
  const labels = loadVerifierLabels(root, samples, { file: options.labels ?? null })
  // The v2 evidence is the #80 artifact, never a run: load it only when there
  // is a label set to score it against.
  const priceProbe = labels === null ? null : loadPriceAnchoringProbe(root)
  return buildVerifierReport({
    samples,
    runs: listVerifierRuns(root),
    probes,
    labels,
    priceProbe: priceProbe === null ? null : priceProbeInput(priceProbe),
  })
}
