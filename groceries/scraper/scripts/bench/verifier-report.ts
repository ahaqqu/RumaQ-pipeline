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
//     version behind each score (the committed run's version versus the shipped
//     prompt's version, both read from the run/prompt identities; the #80 probe's
//     price-instruction variant is the historical v2 measurement);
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
import { loadVerifierLabels, type VerifierLabelSet } from './verifier-labels.js'
import {
  accuracyInterval,
  accuracyProgress,
  accuracyRate,
  buildAccuracy,
  priceProbeInput,
  VERIFIER_PROBE_PROMPT_VERSION,
  type VerifierAccuracy,
  type VerifierProbeVerdictInput,
} from './verifier-accuracy.js'
import {
  isSelfPair,
  type VerifierProbe,
  type VerifierQuestionShapeProbe,
  type VerifierSamplePair,
  type VerifierSamples,
} from './verifier-samples.js'
import { listVerifierRuns } from './verifier-store.js'
import { loadPriceAnchoringProbe } from './verifier-probe.js'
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

// The accuracy model and its types live in verifier-accuracy.ts; re-exported
// here so the report's public surface stays one import for callers/tests.
export type {
  VerifierAccuracy,
  VerifierAccuracyMiss,
  VerifierAccuracySet,
  VerifierArmAccuracy,
  VerifierProbeAccuracy,
  VerifierProbeVerdictInput,
} from './verifier-accuracy.js'

export interface VerifierReport {
  samples: {
    version: number
    manifestHash: string
    /** `samples/pairs.json` sha256: the bytes the labels and runs attach to. */
    pairsHash: string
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

/** Cost and coverage evidence shared by both recommendation modes. */
function evidenceReasons(arms: readonly VerifierArmSummary[]): string[] {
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
  return reasons
}

/**
 * The recommendation, in two modes:
 *  - labels committed: the owner's keep decision (#88), justified by the
 *    labelled accuracy and honest about the prompt versions it compares;
 *  - no label file: the original "needs labels first" rule, unchanged, so a
 *    checkout that predates the owner labels still reports the same thing.
 */
function recommend(
  arms: readonly VerifierArmSummary[],
  agreement: VerifierReport['agreement'],
  identityDisagreements: readonly VerifierDisagreement[],
  accuracy: VerifierAccuracy | null,
  productionPrompt: VerifierReport['productionPrompt']
): VerifierRecommendation {
  const reasons = evidenceReasons(arms)
  return accuracy === null
    ? recommendUnlabelled(arms, agreement, identityDisagreements, reasons)
    : recommendLabelled(accuracy, productionPrompt, reasons)
}

/** The labelled decision: keep the production arm, with rate-aware reasoning. */
function recommendLabelled(
  accuracy: VerifierAccuracy,
  productionPrompt: VerifierReport['productionPrompt'],
  reasons: string[]
): VerifierRecommendation {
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
        `${accuracyProgress(incumbent.identity)} identity, ${accuracyProgress(incumbent.self)} ` +
        `self-pair controls and ${accuracyProgress(incumbent.all)} total; ` +
        `\`${challenger.arm}\` is ${accuracyProgress(challenger.identity)} identity, ` +
        `${accuracyProgress(challenger.self)} controls and ${accuracyProgress(challenger.all)} total.`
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
    const probeMissIds = new Set(probe.misses.map((miss) => miss.pairId))
    const coveredRunMisses =
      incumbent === undefined ? [] : incumbent.misses.filter((miss) => probeIds.has(miss.pairId))
    const fixedMisses = coveredRunMisses.filter((miss) => !probeMissIds.has(miss.pairId))
    const fixedOnSelection =
      probe.all.unresolved === 0 &&
      coveredRunMisses.length > 0 &&
      fixedMisses.length === coveredRunMisses.length
    const runVersion = incumbent?.prompt.version
    const stale = incumbent !== undefined && runVersion !== productionPrompt.version
    const measuredBy =
      incumbent === undefined
        ? `No committed \`production-gemini\` run is scored here. The #80 probe measured the ` +
          `v${VERIFIER_PROBE_PROMPT_VERSION} price-instruction variant`
        : stale
          ? `The committed \`production-gemini\` run is prompt v${runVersion} ` +
            `(\`${incumbent.prompt.hash}\`), not the shipped prompt v${productionPrompt.version} ` +
            `(\`${productionPrompt.hash}\`). The #80 probe measured the ` +
            `v${VERIFIER_PROBE_PROMPT_VERSION} price-instruction variant, not this run`
          : `The committed \`production-gemini\` run records the shipped prompt ` +
            `v${productionPrompt.version} (\`${productionPrompt.hash}\`). The #80 probe measured ` +
            `the v${VERIFIER_PROBE_PROMPT_VERSION} price-instruction variant`
    const fixedSentence = fixedOnSelection
      ? ` The probe re-ran ${coveredRunMisses.length} of the committed run's ` +
        `${coveredRunMisses.length === 1 ? 'miss' : 'misses'} and answered every one correctly; ` +
        `the other ${(incumbent?.all.total ?? probe.all.total) - probe.all.total} frozen pairs ` +
        'were not re-measured, so ' +
        (stale
          ? 'this is a subset fix, not a full-arm total.'
          : 'this is run-to-run variance on the same prompt version, not a version fix.')
      : probe.all.unresolved > 0
        ? ` ${probe.all.unresolved} of its selected pairs have no answered verdict, so it does not ` +
          'support an "every miss fixed" claim.'
        : ''
    reasons.push(
      `${measuredBy}: over its ${probe.all.total} labelled pairs it scored ` +
        `${accuracyProgress(probe.all)} (identity ${accuracyProgress(probe.identity)}, controls ` +
        `${accuracyProgress(probe.self)}).${fixedSentence}`
    )
  } else if (incumbent === undefined) {
    reasons.push(
      'No committed `production-gemini` run is scored here; no complete #80 probe is committed, ' +
        `so this report has no accuracy measurement for the shipped prompt ` +
        `v${productionPrompt.version}.`
    )
  } else {
    const stale = incumbent.prompt.version !== productionPrompt.version
    reasons.push(
      stale
        ? `The committed \`production-gemini\` run is prompt v${incumbent.prompt.version}, not ` +
            `the shipped v${productionPrompt.version}; no complete #80 probe is committed, so this ` +
            'report has no accuracy measurement for the shipped prompt.'
        : `No complete #80 probe is committed; the committed \`production-gemini\` run records ` +
            `the shipped prompt v${productionPrompt.version}, and its score above is that ` +
            'prompt.'
    )
  }
  if (incumbent !== undefined && challenger !== undefined) {
    const sameDenominator = incumbent.identity.scored === challenger.identity.scored
    const ratesComparable = incumbent.identity.rate !== null && challenger.identity.rate !== null
    const ratesEqual = ratesComparable && incumbent.identity.rate === challenger.identity.rate
    const incumbentLeads =
      ratesComparable && (incumbent.identity.rate as number) > (challenger.identity.rate as number)
    const leader = !ratesComparable
      ? 'one arm has no scored identity answer, so no rate comparison is stated'
      : ratesEqual
        ? 'the arms tie on the labelled identity rate'
        : incumbentLeads
          ? 'the production arm leads the labelled identity rate on this sample'
          : 'the decider leads the labelled identity rate on this sample, which is a revisit ' +
            'trigger, not a switch'
    reasons.push(
      'Decision: ' +
        `keep \`production-gemini\` on prompt v${productionPrompt.version}. The labelled identity ` +
        `rates are ${accuracyRate(incumbent.identity)} for the incumbent and ` +
        `${accuracyRate(challenger.identity)} for the decider` +
        (sameDenominator
          ? ''
          : ` (different denominators: ${incumbent.identity.scored} vs ` +
            `${challenger.identity.scored} answered, so this compares rates, not raw counts)`) +
        `; ${leader}. The decider is cheaper, but cost is not the deciding evidence: the ` +
        'production arm holds the asymmetric risk (a false yes creates a wrong link).'
    )
    if (incumbent.identity.interval !== null && challenger.identity.interval !== null) {
      reasons.push(
        (sameDenominator
          ? `The identity set is ${incumbent.identity.scored} pairs: `
          : `The identity sets are ${incumbent.identity.scored} and ` +
            `${challenger.identity.scored} pairs answered: `) +
          `${accuracyRate(incumbent.identity)} has a 95% Wilson interval of ` +
          `${accuracyInterval(incumbent.identity)} and ${accuracyRate(challenger.identity)} one of ` +
          `${accuracyInterval(challenger.identity)}. A one-pair difference does not rank the arms` +
          (sameDenominator
            ? ''
            : ', and unequal denominators make the point rates even less comparable') +
          '.' +
          (incumbent.prompt.version !== productionPrompt.version
            ? ` The totals differ on the self-pair controls, where the measured arm is prompt ` +
              `v${incumbent.prompt.version} and the shipped prompt is v${productionPrompt.version}.`
            : '') +
          ' That is why the revisit trigger is a larger labelled identity sample, not a switch.'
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
      'and re-score; a run at an earlier prompt is not evidence for a later prompt.',
    'If the decider beats the production arm on the identity set of a larger labelled sample: ' +
      'revisit the decision, not the total-pair arithmetic.',
  ]
  const headline =
    incumbent !== undefined && challenger !== undefined
      ? `Keep \`production-gemini\` on prompt v${productionPrompt.version} (owner decision, #88). ` +
        `The labelled identity rates are ${accuracyRate(incumbent.identity)} for the production ` +
        `arm and ${accuracyRate(challenger.identity)} for the decider` +
        (incumbent.identity.scored === challenger.identity.scored
          ? ''
          : '; the arms scored different denominators, so this compares rates, not raw counts') +
        '; ' +
        (incumbent.identity.rate === null || challenger.identity.rate === null
          ? 'one arm has no scored identity answer, so no rate comparison is stated.'
          : incumbent.identity.rate === challenger.identity.rate
            ? 'they tie on this sample; the production arm keeps the asymmetric risk profile.'
            : incumbent.identity.rate > challenger.identity.rate
              ? 'the production arm has the higher labelled identity rate on this sample.'
              : 'the decider leads this sample, which is a revisit trigger, not a switch.')
      : `Keep \`production-gemini\` on prompt v${productionPrompt.version} (owner decision, #88). ` +
        'The labelled comparison is incomplete at this sample, so the production prompt stays.'
  return { choice: 'keep', headline, reasons, revisitTriggers }
}

/** The no-label decision: unchanged "needs labels first" behaviour. */
function recommendUnlabelled(
  arms: readonly VerifierArmSummary[],
  agreement: VerifierReport['agreement'],
  identityDisagreements: readonly VerifierDisagreement[],
  reasons: string[]
): VerifierRecommendation {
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
  /** The #80 probe's price-instruction verdicts; scored only when labels exist. */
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
      pairsHash: samples.pairsHash,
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
  // The probe evidence is the #80 artifact, never a run: load it only when there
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
