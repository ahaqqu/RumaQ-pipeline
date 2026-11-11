// Score the verifier arms against the committed owner labels.
//
// This module owns the accuracy maths and its types, separate from the report
// assembly (verifier-report.ts): a label is a human verdict for one frozen
// identity pair, and an arm's answer is `yes` = same / `no` = different. Self-
// pair controls carry the same product key on both sides, so their label is
// `same` by construction; they are scored because the production prompt's price
// anchoring shows up there as errors.
//
// Two evidence sources are scored:
//   - every committed shadow run (the two arms on all 344 frozen pairs);
//   - the #80 price-anchoring probe's `price-instructed` variant, which measured
//     the instruction that became production prompt v2 on its own 59-pair
//     selection. It is a subset measurement, not a full-arm replay, and the
//     report says so beside its scores.
//
// The probe is validated against the same sample bytes as the labels before a
// single verdict is scored: a probe measured on other pairs cannot support
// these labels. The committed artifact is evidence, so a bad pin, an unknown
// pair id, a duplicate id or a failed record is an error, never silently
// dropped.

import { wilsonInterval } from './decision-report.js'
import {
  verifierLabelMap,
  type VerifierLabel,
  type VerifierLabelSet,
  type VerifierLabelVerdict,
} from './verifier-labels.js'
import { isSelfPair, type VerifierSamplePair, type VerifierSamples } from './verifier-samples.js'
import { PRICE_ANCHORING_PROBE } from './verifier-variants.js'
import { BenchError } from './store.js'
import type { PriceAnchoringProbeArtifact } from './verifier-probe.js'
import type { VerifierArm, VerifierVerdict } from './verifier.js'

/**
 * The prompt version the #80 probe measured: the `price-instructed` variant is
 * byte-identical to the template that shipped as v2 (the probe's tests assert
 * the equality), and that identity is historical — a later production prompt
 * does not relabel this artifact. The report prints it only as the probe's own
 * prompt identity, never as "the prompt production ships today" (that comes
 * from `VerifierReport.productionPrompt`).
 */
export const VERIFIER_PROBE_PROMPT_VERSION = 2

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
  arm: VerifierArm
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
 * byte-identical to the historical production prompt v2 (asserted by the
 * probe's tests).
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

/** The probe row, scored against the same labels. */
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
    /**
     * The sample pin the label file records. The committed file pins the
     * **pairs** hash (`samples/pairs.json`), not `version.json`; the loader also
     * accepts the manifest hash, which pins the pairs through `hashes.pairs`.
     */
    samplePin: string
    decidedBy: string
    decidedAt: string
    same: number
    different: number
    notes: string | null
  }
  arms: VerifierArmAccuracy[]
  /** The #80 probe's row; null when no complete variant probe is committed. */
  probe: VerifierProbeAccuracy | null
}

/** The arm fields scoring needs (structurally satisfied by `VerifierArmSummary`). */
export interface VerifierAccuracyArmInput {
  arm: VerifierArm
  model: string
  prompt: { id: string; hash: string; version: number }
}

/** One arm's answers in run order (structurally satisfied by the report's `PairVerdict`). */
export interface VerifierAccuracyPairInput {
  pair: VerifierSamplePair
  verdicts: Array<VerifierVerdict | null>
}

/** `50.0%` — the one percentage formatter the model and renderer share. */
export function percent(rate: number | null): string {
  return rate === null ? '—' : `${(rate * 100).toFixed(1)}%`
}

/**
 * `28/28` plus the unresolved count when there is one: the model's compact
 * progress cell, deliberately WITHOUT a rate (the renderer adds the rate via
 * `accuracyRate`). Keeping the two formatters separate prevents the model and
 * the Markdown table from silently disagreeing about what a cell means.
 */
export function accuracyProgress(set: VerifierAccuracySet): string {
  const score = `${set.correct}/${set.scored}`
  return set.unresolved === 0 ? score : `${score} (${set.unresolved} unresolved)`
}

/** `28/28 (100.0%)` — the table cell: correctness with its denominator. */
export function accuracyRate(set: VerifierAccuracySet): string {
  const score = `${set.correct}/${set.scored}`
  return set.rate === null ? score : `${score} (${percent(set.rate)})`
}

/** `87.9%–100.0%` — the 95% Wilson interval, without the parenthetical label. */
export function accuracyInterval(set: VerifierAccuracySet): string {
  if (set.interval === null) return 'no interval'
  return `${percent(set.interval.low)}–${percent(set.interval.high)}`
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
 * Score each committed run against the owner labels, and the #80 probe's
 * instruction variant (when committed) on its own selection.
 */
export function buildAccuracy(options: {
  samples: VerifierSamples
  arms: readonly VerifierAccuracyArmInput[]
  covered: readonly VerifierAccuracyPairInput[]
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
      samplePin: options.labels.samplePin,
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
  const seen = new Set<string>()
  for (const record of priceProbe.records) {
    if (!known.has(record.id)) {
      throw new BenchError(
        `verifier report: the #80 probe (${priceProbe.file}) holds pair "${record.id}" that the ` +
          'committed sample does not; the probe is not from this sample.'
      )
    }
    if (seen.has(record.id)) {
      throw new BenchError(
        `verifier report: the #80 probe (${priceProbe.file}) holds pair "${record.id}" more than ` +
          'once; a probe asks each selected pair once.'
      )
    }
    seen.add(record.id)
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
 * `price-instructed` variant is the one that became prompt v2 (the probe's
 * tests assert byte-equality), so it is the only variant that may be called
 * "the v2 measurement".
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
