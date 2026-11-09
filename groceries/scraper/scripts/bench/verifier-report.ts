// The verifier-shadow report, derived offline from the committed sample and
// run files. No network, no clock, no key: two renders of the same bytes are
// identical, and a hand edit to report.md is lost on the next `report`.
//
// What the report answers (and refuses to overclaim):
//   - verdict distribution per arm, split into identity pairs and self-pair
//     controls (the queue's taxonomy flags, issue #373);
//   - the disagreement list, with both product names and both verdicts;
//   - cost per 1,000 pairs and p50/p95 latency, from measured usage;
//   - a plain recommendation (switch / keep / needs labels first) with the
//     reasoning printed, never just the verdict.
//
// The hard caveat is structural: `match_review_items` has ZERO decided rows, so
// this measures AGREEMENT BETWEEN MODELS, NOT ACCURACY. The report prints the
// zero-label counts it loaded from the frozen manifest, the 95% Wilson interval
// around every agreement rate (a point estimate on a small identity set reads
// as more precise than it is), and what would be needed to settle the
// disagreement set (a human verdict per pair).

import { wilsonInterval } from './decision-report.js'
import {
  isSelfPair,
  type VerifierProbe,
  type VerifierQuestionShapeProbe,
  type VerifierSamplePair,
  type VerifierSamples,
} from './verifier-samples.js'
import { listVerifierRuns } from './verifier-store.js'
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

function recommend(
  arms: readonly VerifierArmSummary[],
  agreement: VerifierReport['agreement'],
  identityDisagreements: readonly VerifierDisagreement[]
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
  const deciderRun = options.runs.find((run) => run.arm === 'decider')
  const deciderQuestion = verifierQuestion().verdict
  const deciderPrompt = verifierPromptIdentity('decider')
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
    recommendation: recommend(arms, agreement, identityDisagreements),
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
  probes: VerifierProbe[]
): VerifierReport {
  return buildVerifierReport({ samples, runs: listVerifierRuns(root), probes })
}
