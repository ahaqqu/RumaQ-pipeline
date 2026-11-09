// The price-anchoring probe (issue #80): run the three verifier prompt variants
// over the SAME frozen probe sample and commit one artifact plus one note.
//
// This module is a probe, not a run: it does not write
// `benchmarks/verifier/runs/`, so the shadow report and its two-arm store stay
// exactly as they are. What it reuses from the run path is the production call
// itself (`callProductionGemini`, the same prompt parser, the same
// deterministic config), the same record shape and the same measured-cost
// accounting. It adds only two things the run store has no place for: the exact
// prompt each call sent, and the group a pair belongs to.
//
// Spend control (issue #80's $0.05 cap):
//   1. before any call the CLI prints a projection derived from the committed
//      baseline run's measured per-call cost for these same pairs and refuses
//      to start when it exceeds the cap;
//   2. during the run the first 10 calls are measured and the remaining calls
//      projected from their mean; a projection over the cap aborts before the
//      next call and writes nothing;
//   3. the gapped controls run FIRST, so the measured mean includes the
//      expensive long NO replies instead of projecting from cheap YES calls.
// A trip is a `BenchError` with the measured numbers, never a silent stop.

import { existsSync } from 'node:fs'

import type { ChatClient } from '../../src/util/openrouter.js'

import { percentile } from './text.js'
import {
  BenchError,
  readJson,
  sha256,
  stableJson,
  writeJsonAtomic,
  writeTextAtomic,
} from './store.js'
import {
  callProductionGemini,
  VERIFIER_CONCURRENCY,
  VERIFIER_PROBE_CALLS,
  type VerifierFailure,
  type VerifierRun,
  type VerifierVerdict,
} from './verifier.js'
import { verifierProbesDir, type VerifierSamples } from './verifier-samples.js'
import {
  PROBE_GROUPS,
  PRICE_ANCHORING_PROBE,
  isProbeGroup,
  isVerifierVariant,
  variantDefinition,
  variantPrompt,
  type ProbeGroup,
  type ProbePair,
  type ProbeSelection,
  type VariantDefinition,
  type VerifierVariant,
} from './verifier-variants.js'

/** One committed probe observation: the exact prompt, the raw reply, the verdict. */
export interface PriceProbeRecord {
  id: string
  group: ProbeGroup
  /** The product name pair the prompt describes (report readability, no state). */
  itemName: string
  entryName: string
  ok: boolean
  verdict: VerifierVerdict | null
  /** The exact prompt text this call sent — the evidence for what the arm saw. */
  prompt: string
  promptHash: string
  rawResponse: string | null
  latencyMs: number
  /** Measured `usage.cost`; null when the provider priced nothing. */
  costUsd: number | null
  promptTokens: number
  completionTokens: number
  resolvedModel: string | null
  failure: VerifierFailure | null
  error: string | null
}

export interface PriceProbeGroupTotals {
  total: number
  yes: number
  no: number
  unresolved: number
  failed: number
}

export interface PriceProbeTotals {
  calls: number
  answered: number
  failed: number
  yes: number
  no: number
  unresolved: number
  costUsd: number
  costMissing: number
  latencyMs: { p50: number | null; p95: number | null; max: number | null }
  groups: Record<ProbeGroup, PriceProbeGroupTotals>
}

export interface PriceProbeVariant {
  variant: VerifierVariant
  definition: VariantDefinition
  prompt: VariantDefinition['prompt']
  /** True when the arm answered every selected pair; false = partial evidence. */
  completed: boolean
  /** SHA-256 over every prompt this variant sent, in plan order. */
  promptsHash: string
  totals: PriceProbeTotals
  records: PriceProbeRecord[]
}

export interface PriceProbeSpend {
  limitUsd: number
  measuredUsd: number
  calls: number
  plannedCalls: number
  /** The measured mean used by the in-run gate, at the evaluation point. */
  probeCalls: number
  probeCostUsd: number
  projectedCostUsd: number
  projectedAtCall: number
}

export interface PriceProbeSampleIdentity {
  version: number
  manifestHash: string
  pairsHash: string
}

export interface PriceAnchoringProbeArtifact {
  schema: 1
  kind: 'verifier.price-anchoring-probe'
  probedAt: string
  issue: number
  model: string
  resolvedModel: string | null
  samples: PriceProbeSampleIdentity
  selection: {
    seed: string
    rule: string
    counts: ProbeSelection['counts']
    ids: Record<ProbeGroup, string[]>
    hash: string
  }
  variants: PriceProbeVariant[]
  spend: PriceProbeSpend
  /**
   * False when the probe stopped before every arm answered every pair (a gate
   * trip). The partial records are kept and the note says which comparisons are
   * missing — never a silently "topped up" artifact.
   */
  complete: boolean
  stopReason: string | null
  notes: string[]
}

// ---------------------------------------------------------------------------
// Totals
// ---------------------------------------------------------------------------

function emptyGroupTotals(): PriceProbeGroupTotals {
  return { total: 0, yes: 0, no: 0, unresolved: 0, failed: 0 }
}

export function priceProbeTotals(records: readonly PriceProbeRecord[]): PriceProbeTotals {
  const groups = Object.fromEntries(
    PROBE_GROUPS.map((group) => [group, emptyGroupTotals()])
  ) as Record<ProbeGroup, PriceProbeGroupTotals>
  let answered = 0
  let yes = 0
  let no = 0
  let unresolved = 0
  let costUsd = 0
  let costMissing = 0
  const latencies: number[] = []
  for (const record of records) {
    const group = groups[record.group]
    group.total += 1
    if (!record.ok) {
      group.failed += 1
      continue
    }
    answered += 1
    latencies.push(record.latencyMs)
    if (record.costUsd === null) costMissing += 1
    else costUsd += record.costUsd
    if (record.verdict === 'yes') {
      yes += 1
      group.yes += 1
    } else if (record.verdict === 'no') {
      no += 1
      group.no += 1
    } else {
      unresolved += 1
      group.unresolved += 1
    }
  }
  const sorted = [...latencies].sort((a, b) => a - b)
  return {
    calls: records.length,
    answered,
    failed: records.length - answered,
    yes,
    no,
    unresolved,
    costUsd,
    costMissing,
    latencyMs: {
      p50: percentile(sorted, 0.5),
      p95: percentile(sorted, 0.95),
      max: sorted.length === 0 ? null : sorted[sorted.length - 1]!,
    },
    groups,
  }
}

// ---------------------------------------------------------------------------
// The runner
// ---------------------------------------------------------------------------

export interface PriceAnchoringProbeOptions {
  samples: VerifierSamples
  selection: ProbeSelection
  variants: readonly VerifierVariant[]
  model: string
  client: ChatClient
  /** Hard ceiling on THIS probe's measured spend, in USD. */
  costLimitUsd: number
  /**
   * Prior per-pair cost from the committed baseline run (the pre-run
   * projection's own basis). The in-run gate replaces each completed pair's
   * prior with its measured cost and projects the rest from these priors —
   * because the plan puts the expensive gapped controls first, a plain
   * first-10-call mean would project from the worst possible sample.
   */
  priorCostUsd?: ReadonlyMap<string, number>
  clock?: () => number
  now?: () => Date
  concurrency?: number
  onRecord?: (
    variant: VerifierVariant,
    record: PriceProbeRecord,
    done: number,
    total: number
  ) => void
  log?: (message: string) => void
}

function toRecord(
  pair: ProbePair,
  prompt: string,
  result: Awaited<ReturnType<typeof callProductionGemini>>
): PriceProbeRecord {
  return {
    id: pair.row.id,
    group: pair.group,
    itemName: pair.row.pair.itemName,
    entryName: pair.row.pair.entryName,
    ok: result.ok,
    verdict: result.verdict,
    prompt,
    promptHash: `sha256:${sha256(prompt)}`,
    rawResponse: result.rawResponse,
    latencyMs: result.latencyMs,
    costUsd: result.usage.cost,
    promptTokens: result.usage.promptTokens,
    completionTokens: result.usage.completionTokens,
    resolvedModel: result.resolvedModel,
    failure: result.failure,
    error: result.error,
  }
}

/**
 * Run every selected variant over the same probe pairs, in selection order
 * (gapped controls first). A failed call is a record; the gate is the only
 * thing that stops the probe, and it writes nothing.
 */
export async function runPriceAnchoringProbe(
  options: PriceAnchoringProbeOptions
): Promise<PriceAnchoringProbeArtifact> {
  const { samples, selection, variants, model, client } = options
  const clock = options.clock ?? (() => performance.now())
  const now = options.now ?? (() => new Date())
  const concurrency = Math.max(
    1,
    Math.min(options.concurrency ?? VERIFIER_CONCURRENCY, selection.pairs.length)
  )
  const plannedCalls = selection.pairs.length * variants.length
  const limitUsd = options.costLimitUsd
  const priorCost = options.priorCostUsd ?? new Map<string, number>()
  const priorValues = selection.pairs
    .map((pair) => priorCost.get(pair.row.id))
    .filter((value): value is number => value !== undefined)
  const meanPrior =
    priorValues.length === 0
      ? 0
      : priorValues.reduce((sum, value) => sum + value, 0) / priorValues.length
  const spend: PriceProbeSpend = {
    limitUsd,
    measuredUsd: 0,
    calls: 0,
    plannedCalls,
    probeCalls: 0,
    probeCostUsd: 0,
    projectedCostUsd: 0,
    projectedAtCall: 0,
  }
  let done = 0
  let pricedCalls = 0
  let gateEvaluated = false

  const completedByVariant = new Map<VerifierVariant, PriceProbeRecord[]>()
  let current: { variant: VerifierVariant; records: PriceProbeRecord[] } = {
    variant: variants[0] ?? 'baseline',
    records: [],
  }

  /**
   * The remaining-cost estimate: each completed pair contributes its MEASURED
   * cost, each not-yet-called pair its prior cost from the committed baseline
   * run, and a variant whose measured calls are more expensive than its prior
   * scales its own remainder by the observed ratio. This is what makes the
   * gate honest on a plan that puts the expensive gapped controls first: a
   * plain first-10 mean would project $0.48 and abort a $0.165 probe.
   */
  const remainingCost = (): number => {
    if (priorValues.length === 0) {
      const mean = pricedCalls > 0 ? spend.measuredUsd / pricedCalls : 0
      return mean * (plannedCalls - done)
    }
    let remaining = 0
    for (const variant of variants) {
      const completed =
        completedByVariant.get(variant) ?? (current.variant === variant ? current.records : [])
      const doneIds = new Set(completed.map((record) => record.id))
      const priorDone = completed.reduce(
        (sum, record) => sum + (priorCost.get(record.id) ?? meanPrior),
        0
      )
      const measuredDone = completed.reduce((sum, record) => sum + (record.costUsd ?? 0), 0)
      const ratio =
        priorDone > 0 && completed.length >= 5
          ? Math.min(4, Math.max(0.5, measuredDone / priorDone))
          : 1
      for (const pair of selection.pairs) {
        if (doneIds.has(pair.row.id)) continue
        remaining += (priorCost.get(pair.row.id) ?? meanPrior) * ratio
      }
    }
    return remaining
  }

  const evaluateGate = (): void => {
    if (spend.measuredUsd > limitUsd) {
      throw new BenchError(
        `verifier probe: measured spend $${spend.measuredUsd.toFixed(6)} already exceeds the ` +
          `$${limitUsd.toFixed(2)} cap after ${done} call(s). The partial artifact is kept.`
      )
    }
    // The projection is only trusted once the probe has measured
    // VERIFIER_PROBE_CALLS calls; before that only actual spend can stop it.
    if (done < VERIFIER_PROBE_CALLS) return
    const remaining = remainingCost()
    const projected = spend.measuredUsd + remaining
    if (!gateEvaluated) {
      gateEvaluated = true
      spend.probeCalls = pricedCalls
      spend.probeCostUsd = spend.measuredUsd
      spend.projectedAtCall = done
      spend.projectedCostUsd = projected
    }
    if (projected > limitUsd) {
      throw new BenchError(
        `verifier probe: spend gate tripped after ${done} of ${plannedCalls} calls — measured ` +
          `$${spend.measuredUsd.toFixed(6)}, remaining calls projected at ` +
          `$${remaining.toFixed(4)}, total $${projected.toFixed(4)} against the ` +
          `$${limitUsd.toFixed(2)} cap. The completed arms are kept in a partial artifact; ` +
          'the gate stops spending here.'
      )
    }
  }

  const runVariant = async (
    variant: VerifierVariant
  ): Promise<{ result: PriceProbeVariant; stopReason: string | null }> => {
    const definition = variantDefinition(variant)
    const collected: PriceProbeRecord[] = []
    current = { variant, records: collected }
    let next = 0
    let gateReason: string | null = null
    const worker = async (): Promise<void> => {
      while (true) {
        if (gateReason !== null) return
        try {
          evaluateGate()
        } catch (error) {
          gateReason = error instanceof Error ? error.message : String(error)
          return
        }
        const index = next
        next += 1
        const pair = selection.pairs[index]
        if (!pair) return
        const prompt = variantPrompt(pair.row.pair, variant)
        const result = await callProductionGemini({ row: pair.row, model, client, clock, prompt })
        const record = toRecord(pair, prompt, result)
        collected.push(record)
        done += 1
        if (record.ok && record.costUsd !== null) {
          pricedCalls += 1
          spend.measuredUsd += record.costUsd
        }
        // Completion order is not plan order; the artifact re-sorts by sample.
        options.onRecord?.(variant, record, done, plannedCalls)
        options.log?.(
          `${done}/${plannedCalls} ${variant} ${record.id} [${record.group}] ` +
            (record.ok ? String(record.verdict) : `FAILED ${record.failure}`)
        )
      }
    }
    await Promise.all(Array.from({ length: concurrency }, () => worker()))
    const order = new Map(selection.pairs.map((pair, index) => [pair.row.id, index]))
    const ordered = [...collected].sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0))
    completedByVariant.set(variant, ordered)
    return {
      result: {
        variant,
        definition,
        prompt: definition.prompt,
        completed: ordered.length === selection.pairs.length && gateReason === null,
        promptsHash: `sha256:${sha256(stableJson(ordered.map((record) => record.promptHash)))}`,
        totals: priceProbeTotals(ordered),
        records: ordered,
      },
      stopReason: gateReason,
    }
  }

  const results: PriceProbeVariant[] = []
  let stopReason: string | null = null
  for (const variant of variants) {
    const { result, stopReason: reason } = await runVariant(variant)
    results.push(result)
    if (reason !== null || !result.completed) {
      stopReason = reason ?? `variant "${variant}" stopped early`
      break
    }
  }
  const measuredUsd = results.reduce((sum, variant) => sum + variant.totals.costUsd, 0)
  const resolvedModels = results
    .flatMap((variant) => variant.records.map((record) => record.resolvedModel))
    .filter((value): value is string => typeof value === 'string' && value.length > 0)
  const complete =
    results.length === variants.length && results.every((variant) => variant.completed)
  return {
    schema: 1,
    kind: 'verifier.price-anchoring-probe',
    probedAt: now().toISOString(),
    issue: 80,
    model,
    resolvedModel: resolvedModels[0] ?? null,
    samples: {
      version: samples.version,
      manifestHash: samples.manifestHash,
      pairsHash: samples.pairsHash,
    },
    selection: {
      seed: selection.seed,
      rule: selection.rule,
      counts: selection.counts,
      ids: selection.ids,
      hash: selection.hash,
    },
    variants: results,
    spend: { ...spend, measuredUsd, calls: done },
    complete,
    stopReason,
    notes: [
      'A probe, not a run: nothing under benchmarks/verifier/runs/ changed, so the shadow ' +
        'report and its two-arm store are untouched.',
      'Every call is one attempt, no retries, through the production chat path with the ' +
        "production deterministic config (temperature 0, seed 42). The baseline arm's prompt " +
        'bytes are the pre-#80 production prompt the committed shadow run recorded (pinned by ' +
        'its prompt hash); the price-instructed arm is byte-identical to the shipped v2 ' +
        'template, and a test asserts that.',
      "The gapped controls run first. The in-run gate replaces each completed pair's prior " +
        'cost (the committed baseline run) with its measured cost and projects the rest, so the ' +
        'expensive replies cannot fake an over-budget projection.',
    ],
  }
}

// ---------------------------------------------------------------------------
// Artifact + note IO
// ---------------------------------------------------------------------------

export function priceAnchoringProbeFile(root: string): string {
  return `${verifierProbesDir(root)}/${PRICE_ANCHORING_PROBE.fileName}`
}

export function priceAnchoringNoteFile(root: string): string {
  return `${verifierProbesDir(root)}/${PRICE_ANCHORING_PROBE.noteFileName}`
}

/**
 * Write the artifact and its generated note (the note derives from the JSON).
 * `outDir` is the test/`--out` path; omitted = the committed probes directory.
 */
export function writePriceAnchoringProbe(
  root: string,
  artifact: PriceAnchoringProbeArtifact,
  outDir?: string
): { json: string; markdown: string } {
  const json =
    outDir === undefined
      ? priceAnchoringProbeFile(root)
      : `${outDir}/${PRICE_ANCHORING_PROBE.fileName}`
  writeJsonAtomic(json, artifact)
  const markdown =
    outDir === undefined
      ? priceAnchoringNoteFile(root)
      : `${outDir}/${PRICE_ANCHORING_PROBE.noteFileName}`
  writeTextAtomic(markdown, renderPriceAnchoringNote(artifact))
  return { json, markdown }
}

export interface ProbeCostProjection {
  known: boolean
  /** How the projection was derived, for the pre-run line. */
  basis: string
  perVariantUsd: number | null
  totalUsd: number | null
  /** Probe pairs the committed run priced directly (the rest use the arm mean). */
  measuredPairs: number
  /** Prior per-pair cost the in-run gate projects the remaining calls from. */
  costById: Map<string, number>
}

/**
 * The PRE-RUN projection the CLI prints before spending: the committed
 * production-gemini run's own measured `usage.cost` for these exact pairs, per
 * variant. Variants that answer more briefly cost less, so this is a
 * conservative projection from real measurements rather than a price-list
 * guess; the in-run gate re-projects from this probe's first 10 calls.
 */
export function projectProbeCost(
  selection: ProbeSelection,
  arms: number,
  runs: readonly VerifierRun[]
): ProbeCostProjection {
  const baseline = runs.find((run) => run.arm === 'production-gemini')
  if (!baseline) {
    return {
      known: false,
      basis: 'no committed production-gemini run to project from',
      perVariantUsd: null,
      totalUsd: null,
      measuredPairs: 0,
      costById: new Map(),
    }
  }
  const priced: Array<{ id: string; cost: number }> = []
  for (const record of baseline.records) {
    if (record.ok && record.usage.cost !== null) {
      priced.push({ id: record.id, cost: record.usage.cost })
    }
  }
  const mean =
    priced.length === 0 ? 0 : priced.reduce((sum, entry) => sum + entry.cost, 0) / priced.length
  const byId = new Map(priced.map((entry) => [entry.id, entry.cost]))
  let measuredPairs = 0
  let perVariant = 0
  for (const pair of selection.pairs) {
    const measured = byId.get(pair.row.id)
    if (measured === undefined) {
      perVariant += mean
    } else {
      measuredPairs += 1
      perVariant += measured
    }
  }
  return {
    known: true,
    basis:
      `committed ${baseline.modelSlug} run at samples v${baseline.samples.version}: ` +
      `${measuredPairs}/${selection.pairs.length} probe pairs priced directly, the rest at the ` +
      `arm's measured mean $${mean.toFixed(6)}/call`,
    perVariantUsd: perVariant,
    totalUsd: perVariant * arms,
    measuredPairs,
    costById: byId,
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function needString(value: unknown, what: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new BenchError(`verifier probe: ${what} must be a non-empty string`)
  }
  return value
}

function needNumber(value: unknown, what: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new BenchError(`verifier probe: ${what} must be a finite number`)
  }
  return value
}

function needInteger(value: unknown, what: string, min = 0): number {
  const number = needNumber(value, what)
  if (!Number.isInteger(number) || number < min) {
    throw new BenchError(`verifier probe: ${what} must be an integer >= ${min}`)
  }
  return number
}

function parseRecord(raw: unknown, what: string): PriceProbeRecord {
  if (!isRecord(raw)) throw new BenchError(`verifier probe: ${what} must be an object`)
  const group = needString(raw.group, `${what}.group`)
  if (!isProbeGroup(group)) {
    throw new BenchError(`verifier probe: ${what}.group "${group}" is not a probe group`)
  }
  const verdict = raw.verdict
  if (verdict !== null && verdict !== 'yes' && verdict !== 'no' && verdict !== 'unresolved') {
    throw new BenchError(`verifier probe: ${what}.verdict must be yes|no|unresolved|null`)
  }
  if (typeof raw.ok !== 'boolean')
    throw new BenchError(`verifier probe: ${what}.ok must be boolean`)
  return {
    id: needString(raw.id, `${what}.id`),
    group,
    itemName: needString(raw.itemName, `${what}.itemName`),
    entryName: needString(raw.entryName, `${what}.entryName`),
    ok: raw.ok,
    verdict,
    prompt: needString(raw.prompt, `${what}.prompt`),
    promptHash: needString(raw.promptHash, `${what}.promptHash`),
    rawResponse:
      raw.rawResponse === null ? null : needString(raw.rawResponse, `${what}.rawResponse`),
    latencyMs: needNumber(raw.latencyMs, `${what}.latencyMs`),
    costUsd: raw.costUsd === null ? null : needNumber(raw.costUsd, `${what}.costUsd`),
    promptTokens: needInteger(raw.promptTokens, `${what}.promptTokens`),
    completionTokens: needInteger(raw.completionTokens, `${what}.completionTokens`),
    resolvedModel:
      raw.resolvedModel === null ? null : needString(raw.resolvedModel, `${what}.resolvedModel`),
    failure:
      raw.failure === null ? null : (needString(raw.failure, `${what}.failure`) as VerifierFailure),
    error: raw.error === null ? null : needString(raw.error, `${what}.error`),
  }
}

/** Parse and integrity-check a price-anchoring probe artifact. */
export function parsePriceAnchoringProbe(raw: unknown, what: string): PriceAnchoringProbeArtifact {
  if (!isRecord(raw)) throw new BenchError(`verifier probe: ${what} must be an object`)
  if (raw.schema !== 1) throw new BenchError(`verifier probe: ${what}.schema must be 1`)
  if (raw.kind !== 'verifier.price-anchoring-probe') {
    throw new BenchError(`verifier probe: ${what}.kind must be "verifier.price-anchoring-probe"`)
  }
  if (!isRecord(raw.samples) || !isRecord(raw.selection) || !isRecord(raw.spend)) {
    throw new BenchError(`verifier probe: ${what} must carry samples, selection and spend`)
  }
  if (!Array.isArray(raw.variants) || raw.variants.length === 0) {
    throw new BenchError(`verifier probe: ${what}.variants must be a non-empty array`)
  }
  if (!isRecord(raw.selection.ids) || !isRecord(raw.selection.counts)) {
    throw new BenchError(`verifier probe: ${what}.selection must carry ids and counts`)
  }
  const ids = Object.fromEntries(
    PROBE_GROUPS.map((group) => {
      const list = (raw.selection as Record<string, unknown>).ids as Record<string, unknown>
      const value = list[group]
      if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
        throw new BenchError(`verifier probe: ${what}.selection.ids.${group} must be strings`)
      }
      return [group, value as string[]]
    })
  ) as Record<ProbeGroup, string[]>
  const counts = raw.selection.counts as Record<string, unknown>
  const selectionCounts = {
    gappedControl: needInteger(counts.gappedControl, `${what}.selection.counts.gappedControl`),
    identityPair: needInteger(counts.identityPair, `${what}.selection.counts.identityPair`),
    equalPriceControl: needInteger(
      counts.equalPriceControl,
      `${what}.selection.counts.equalPriceControl`
    ),
    total: needInteger(counts.total, `${what}.selection.counts.total`),
  }
  const selectionGroupById = new Map<string, ProbeGroup>()
  for (const group of PROBE_GROUPS) {
    for (const id of ids[group]) {
      if (selectionGroupById.has(id)) {
        throw new BenchError(`verifier probe: ${what}.selection.ids holds ${id} twice`)
      }
      selectionGroupById.set(id, group)
    }
  }
  const variants = raw.variants.map((entry, index) => {
    const at = `${what}.variants[${index}]`
    if (!isRecord(entry)) throw new BenchError(`verifier probe: ${at} must be an object`)
    const variant = needString(entry.variant, `${at}.variant`)
    if (!isVerifierVariant(variant)) {
      throw new BenchError(`verifier probe: ${at}.variant "${variant}" is not a known variant`)
    }
    // The committed definition wins: the artifact is historical evidence of the
    // prompt version it measured, so re-deriving the description/hashes from
    // today's code would silently rewrite what the run says it sent.
    if (!isRecord(entry.definition) || !isRecord(entry.definition.prompt)) {
      throw new BenchError(`verifier probe: ${at}.definition must carry the prompt identity`)
    }
    const promptIdentity = entry.definition.prompt
    const definition: VariantDefinition = {
      variant,
      description: needString(entry.definition.description, `${at}.definition.description`),
      transform: needString(entry.definition.transform, `${at}.definition.transform`),
      prompt: {
        id: needString(promptIdentity.id, `${at}.definition.prompt.id`),
        sourceTemplateHash: needString(
          promptIdentity.sourceTemplateHash,
          `${at}.definition.prompt.sourceTemplateHash`
        ),
        transformHash: needString(
          promptIdentity.transformHash,
          `${at}.definition.prompt.transformHash`
        ),
      },
    }
    if (!isRecord(entry.totals) || !Array.isArray(entry.records)) {
      throw new BenchError(`verifier probe: ${at} must carry totals and records`)
    }
    if (typeof entry.completed !== 'boolean') {
      throw new BenchError(`verifier probe: ${at}.completed must be a boolean`)
    }
    const records = entry.records.map((record, recordIndex) =>
      parseRecord(record, `${at}.records[${recordIndex}]`)
    )
    // The artifact's own hashes are part of the evidence, so verify them
    // instead of trusting the strings: a hand-edited prompt must fail here
    // rather than reach the committed note.
    for (const [recordIndex, record] of records.entries()) {
      const expected = `sha256:${sha256(record.prompt)}`
      if (record.promptHash !== expected) {
        throw new BenchError(
          `verifier probe: ${at}.records[${recordIndex}] (${record.id}) records prompt hash ` +
            `${record.promptHash}, but its prompt hashes to ${expected} — hand-edited?`
        )
      }
    }
    const promptsHash = needString(entry.promptsHash, `${at}.promptsHash`)
    const derivedPromptsHash = `sha256:${sha256(
      stableJson(records.map((record) => record.promptHash))
    )}`
    if (promptsHash !== derivedPromptsHash) {
      throw new BenchError(
        `verifier probe: ${at}.promptsHash is ${promptsHash}, but the records' prompts hash to ` +
          `${derivedPromptsHash} — hand-edited?`
      )
    }
    for (const record of records) {
      const selectedGroup = selectionGroupById.get(record.id)
      if (selectedGroup === undefined) {
        throw new BenchError(
          `verifier probe: ${at} holds pair ${record.id}, which is not in the committed ` +
            'selection — hand-edited?'
        )
      }
      if (selectedGroup !== record.group) {
        throw new BenchError(
          `verifier probe: ${at} files pair ${record.id} under "${record.group}", but the ` +
            `committed selection puts it in "${selectedGroup}" — hand-edited?`
        )
      }
    }
    if (new Set(records.map((record) => record.id)).size !== records.length) {
      throw new BenchError(`verifier probe: ${at} holds the same pair more than once`)
    }
    const derived = priceProbeTotals(records)
    if (stableJson(derived) !== stableJson(entry.totals)) {
      throw new BenchError(
        `verifier probe: ${at}.totals do not match its records (hand-edited?) — regenerate the probe`
      )
    }
    if (entry.completed) {
      const planned = (raw.selection as Record<string, unknown>).counts as Record<string, unknown>
      const total = needInteger(planned.total, `${what}.selection.counts.total`)
      if (records.length !== total) {
        throw new BenchError(
          `verifier probe: ${at} claims to be complete but carries ${records.length} of ${total} ` +
            'records'
        )
      }
    }
    return {
      variant: variant as VerifierVariant,
      definition,
      prompt: definition.prompt,
      completed: entry.completed,
      promptsHash,
      totals: derived,
      records,
    }
  })
  const selectionSeed = needString(
    (raw.selection as Record<string, unknown>).seed,
    `${what}.selection.seed`
  )
  const selectionRule = needString(
    (raw.selection as Record<string, unknown>).rule,
    `${what}.selection.rule`
  )
  const selectionHash = needString(
    (raw.selection as Record<string, unknown>).hash,
    `${what}.selection.hash`
  )
  const derivedSelectionHash = `sha256:${sha256(stableJson({ seed: selectionSeed, ids }))}`
  if (selectionHash !== derivedSelectionHash) {
    throw new BenchError(
      `verifier probe: ${what}.selection.hash is ${selectionHash}, but {seed, ids} hashes to ` +
        `${derivedSelectionHash} — hand-edited?`
    )
  }
  const declared = {
    'gapped-control': selectionCounts.gappedControl,
    'identity-pair': selectionCounts.identityPair,
    'equal-price-control': selectionCounts.equalPriceControl,
  } as const
  for (const group of PROBE_GROUPS) {
    if (ids[group].length !== declared[group]) {
      throw new BenchError(
        `verifier probe: ${what}.selection.ids.${group} has ${ids[group].length} id(s), but ` +
          `selection.counts says ${declared[group]}`
      )
    }
  }
  if (
    selectionCounts.gappedControl +
      selectionCounts.identityPair +
      selectionCounts.equalPriceControl !==
    selectionCounts.total
  ) {
    throw new BenchError(`verifier probe: ${what}.selection.counts do not add up to their total`)
  }
  return {
    schema: 1,
    kind: 'verifier.price-anchoring-probe',
    probedAt: needString(raw.probedAt, `${what}.probedAt`),
    issue: needInteger(raw.issue, `${what}.issue`, 1),
    model: needString(raw.model, `${what}.model`),
    resolvedModel:
      raw.resolvedModel === null ? null : needString(raw.resolvedModel, `${what}.resolvedModel`),
    samples: {
      version: needInteger(
        (raw.samples as Record<string, unknown>).version,
        `${what}.samples.version`
      ),
      manifestHash: needString(
        (raw.samples as Record<string, unknown>).manifestHash,
        `${what}.samples.manifestHash`
      ),
      pairsHash: needString(
        (raw.samples as Record<string, unknown>).pairsHash,
        `${what}.samples.pairsHash`
      ),
    },
    selection: {
      seed: selectionSeed,
      rule: selectionRule,
      counts: selectionCounts,
      ids,
      hash: selectionHash,
    },
    complete: Boolean(raw.complete),
    stopReason: raw.stopReason === null ? null : needString(raw.stopReason, `${what}.stopReason`),
    variants,
    spend: {
      limitUsd: needNumber(
        (raw.spend as Record<string, unknown>).limitUsd,
        `${what}.spend.limitUsd`
      ),
      measuredUsd: needNumber(
        (raw.spend as Record<string, unknown>).measuredUsd,
        `${what}.spend.measuredUsd`
      ),
      calls: needInteger((raw.spend as Record<string, unknown>).calls, `${what}.spend.calls`),
      plannedCalls: needInteger(
        (raw.spend as Record<string, unknown>).plannedCalls,
        `${what}.spend.plannedCalls`
      ),
      probeCalls: needInteger(
        (raw.spend as Record<string, unknown>).probeCalls,
        `${what}.spend.probeCalls`
      ),
      probeCostUsd: needNumber(
        (raw.spend as Record<string, unknown>).probeCostUsd,
        `${what}.spend.probeCostUsd`
      ),
      projectedCostUsd: needNumber(
        (raw.spend as Record<string, unknown>).projectedCostUsd,
        `${what}.spend.projectedCostUsd`
      ),
      projectedAtCall: needInteger(
        (raw.spend as Record<string, unknown>).projectedAtCall,
        `${what}.spend.projectedAtCall`
      ),
    },
    notes:
      Array.isArray(raw.notes) && raw.notes.every((note) => typeof note === 'string')
        ? (raw.notes as string[])
        : [],
  }
}

/**
 * Load the committed probe artifact, or null when it has not been written.
 * Absence is the only reason to return null: a file that exists but cannot be
 * read or parsed is evidence corruption, and reporting it as "not written"
 * would silently hide a broken artifact.
 */
export function loadPriceAnchoringProbe(root: string): PriceAnchoringProbeArtifact | null {
  const file = priceAnchoringProbeFile(root)
  if (!existsSync(file)) return null
  return parsePriceAnchoringProbe(readJson<unknown>(file), relativeProbe(file))
}

function relativeProbe(file: string): string {
  const marker = '/benchmarks/verifier/probes/'
  const index = file.lastIndexOf(marker)
  return index >= 0 ? `benchmarks/verifier/probes/${file.slice(index + marker.length)}` : file
}

// ---------------------------------------------------------------------------
// Analysis and the generated note
// ---------------------------------------------------------------------------

export interface ProbeArmSummary {
  variant: VerifierVariant
  completed: boolean
  gappedYes: number
  gappedNo: number
  gappedTotal: number
  identityYes: number
  identityNo: number
  identityTotal: number
  equalYes: number
  equalNo: number
  equalTotal: number
  costUsd: number
  calls: number
  answered: number
}

export function probeArmSummaries(artifact: PriceAnchoringProbeArtifact): ProbeArmSummary[] {
  return artifact.variants.map((variant) => ({
    variant: variant.variant,
    completed: variant.completed,
    gappedYes: variant.totals.groups['gapped-control'].yes,
    gappedNo: variant.totals.groups['gapped-control'].no,
    gappedTotal: variant.totals.groups['gapped-control'].total,
    identityYes: variant.totals.groups['identity-pair'].yes,
    identityNo: variant.totals.groups['identity-pair'].no,
    identityTotal: variant.totals.groups['identity-pair'].total,
    equalYes: variant.totals.groups['equal-price-control'].yes,
    equalNo: variant.totals.groups['equal-price-control'].no,
    equalTotal: variant.totals.groups['equal-price-control'].total,
    costUsd: variant.totals.costUsd,
    calls: variant.totals.calls,
    answered: variant.totals.answered,
  }))
}

export interface ProbeFlip {
  id: string
  itemName: string
  entryName: string
  from: VerifierVerdict
  to: VerifierVerdict
}

/** Pairs whose yes/no verdict differs between two variants (unresolved ignored). */
export function probeFlips(
  artifact: PriceAnchoringProbeArtifact,
  baseline: VerifierVariant,
  other: VerifierVariant
): ProbeFlip[] {
  const base = artifact.variants.find((entry) => entry.variant === baseline)
  const next = artifact.variants.find((entry) => entry.variant === other)
  if (!base || !next) return []
  const baseById = new Map(base.records.map((record) => [record.id, record]))
  const flips: ProbeFlip[] = []
  for (const record of next.records) {
    const before = baseById.get(record.id)
    if (!before || before.verdict === null || record.verdict === null) continue
    if (before.verdict !== record.verdict) {
      flips.push({
        id: record.id,
        itemName: record.itemName,
        entryName: record.entryName,
        from: before.verdict,
        to: record.verdict,
      })
    }
  }
  return flips
}

/** Groups a flip id belongs to, so the note can name the set precisely. */
export function probeGroupOf(artifact: PriceAnchoringProbeArtifact, id: string): ProbeGroup | null {
  for (const group of PROBE_GROUPS) {
    if (artifact.selection.ids[group].includes(id)) return group
  }
  return null
}

interface Conclusion {
  headline: string
  detail: string[]
}

/**
 * The issue's decision rule, applied to the measured numbers — no labels are
 * invented, and the rule is printed so a reader can check it:
 *   both variants flip every baseline gapped NO and no equal-price control
 *     regresses  -> price anchoring confirmed; the instruction (no data loss)
 *                   is the cheaper fix
 *   only stripping flips them  -> the price DATA is the anchor
 *   anything else              -> the premise is not supported by this probe
 */
export function probeConclusion(artifact: PriceAnchoringProbeArtifact): Conclusion | null {
  const baseline = artifact.variants.find((entry) => entry.variant === 'baseline')
  const stripped = artifact.variants.find((entry) => entry.variant === 'price-stripped')
  const instructed = artifact.variants.find((entry) => entry.variant === 'price-instructed')
  if (!baseline || !stripped || !instructed) return null
  if (artifact.variants.some((entry) => !entry.completed)) return null
  const baselineGappedNo = baseline.totals.groups['gapped-control'].no
  if (baselineGappedNo === 0) {
    return {
      headline:
        'The baseline arm did not reproduce the 6-of-11 gapped split, so this probe cannot ' +
        'separate the explanations; the committed shadow result stands and the premise is untested.',
      detail: [],
    }
  }
  const flipped = (variant: PriceProbeVariant): number =>
    baseline.records.filter((record) => {
      if (record.group !== 'gapped-control' || record.verdict !== 'no') return false
      const after = variant.records.find((entry) => entry.id === record.id)
      return after?.verdict === 'yes'
    }).length
  const equalRegressions = (variant: PriceProbeVariant): number =>
    baseline.records.filter((record) => {
      if (record.group !== 'equal-price-control' || record.verdict !== 'yes') return false
      const after = variant.records.find((entry) => entry.id === record.id)
      return after?.verdict === 'no'
    }).length
  const strippedFlips = flipped(stripped)
  const instructedFlips = flipped(instructed)
  const strippedRegressions = equalRegressions(stripped)
  const instructedRegressions = equalRegressions(instructed)
  // Flipping the baseline NOs is not enough: an arm that also turns a
  // previously-matched gapped control into a NO still splits identical
  // products, so it cannot be called clean. The rule below reads the arm's own
  // NO count, not just the flips against the baseline.
  const strippedGappedNo = stripped.totals.groups['gapped-control'].no
  const instructedGappedNo = instructed.totals.groups['gapped-control'].no
  const detail = [
    `Baseline: ${baselineGappedNo} of 11 gapped controls NO, ` +
      `${baseline.totals.groups['gapped-control'].yes} YES.`,
    `price-stripped: flipped ${strippedFlips}/${baselineGappedNo} baseline NOs to YES; ` +
      `${strippedRegressions} equal-price control(s) regressed to NO.`,
    `price-instructed: flipped ${instructedFlips}/${baselineGappedNo} baseline NOs to YES; ` +
      `${instructedRegressions} equal-price control(s) regressed to NO.`,
  ]
  if (
    strippedFlips === baselineGappedNo &&
    instructedFlips === baselineGappedNo &&
    strippedRegressions === 0 &&
    instructedRegressions === 0 &&
    strippedGappedNo === 0 &&
    instructedGappedNo === 0
  ) {
    return {
      headline:
        'Price anchoring confirmed: both the data change and the instruction turn every gapped ' +
        'NO back to YES with no equal-price regression, so the cheaper instruction (no data ' +
        'loss) is the favoured production fix.',
      detail,
    }
  }
  if (
    strippedFlips === baselineGappedNo &&
    strippedRegressions === 0 &&
    strippedGappedNo === 0 &&
    instructedFlips < baselineGappedNo
  ) {
    return {
      headline:
        'The price DATA is the anchor: stripping price and store flips every gapped NO with no ' +
        'equal-price regression, while the instruction alone does not. The production fix must ' +
        'remove the price from the identity prompt.',
      detail,
    }
  }
  return {
    headline:
      'The probe does not support the issue premise: neither variant removed the gapped split ' +
      'cleanly. Do not change the production prompt on this evidence.',
    detail,
  }
}

function cell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\n/g, ' ')
}

function money(value: number, digits = 6): string {
  return `$${value.toFixed(digits)}`
}

/** Render the committed markdown note from the artifact (never hand-edited). */
export function renderPriceAnchoringNote(artifact: PriceAnchoringProbeArtifact): string {
  const lines: string[] = []
  lines.push('# Price-anchoring probe')
  lines.push('')
  lines.push(
    `Generated from \`${PRICE_ANCHORING_PROBE.fileName}\` — never hand-edited. Issue #80: the ` +
      'production verifier prompt carries both prices and stores; the decider question carries ' +
      'neither. Three variants of the SAME pre-#80 prompt (the one the committed shadow run ' +
      'recorded) over the SAME frozen pairs.'
  )
  lines.push('')
  lines.push(
    `- Model \`${artifact.model}\` (\`${artifact.resolvedModel ?? 'unresolved'}\`), probed ` +
      `${artifact.probedAt}; ${artifact.spend.calls} call(s), measured cost ` +
      `${money(artifact.spend.measuredUsd)} against a ${money(artifact.spend.limitUsd, 2)} cap.`
  )
  lines.push(
    `- Samples v${artifact.samples.version} manifest \`${artifact.samples.manifestHash}\`; ` +
      `selection seed \`${artifact.selection.seed}\`, ${artifact.selection.counts.total} pairs ` +
      `(${artifact.selection.counts.gappedControl} gapped controls, ` +
      `${artifact.selection.counts.identityPair} identity pairs, ` +
      `${artifact.selection.counts.equalPriceControl} equal-price controls), ` +
      `selection \`${artifact.selection.hash}\`.`
  )
  lines.push('')
  lines.push('## Per arm')
  lines.push('')
  lines.push(
    '| Variant | Gapped YES / 11 | Identity YES / 28 | Equal-price YES / 20 | Calls | Cost |'
  )
  lines.push('| --- | --- | --- | --- | --- | --- |')
  for (const arm of probeArmSummaries(artifact)) {
    lines.push(
      `| \`${arm.variant}\` | ${arm.gappedYes} | ${arm.identityYes} | ${arm.equalYes} | ` +
        `${arm.answered}/${arm.calls} | ${money(arm.costUsd)} |`
    )
  }
  lines.push('')
  if (!artifact.complete) {
    lines.push('## Incomplete probe')
    lines.push('')
    lines.push(
      `The probe stopped after ${artifact.spend.calls} of ${artifact.spend.plannedCalls} planned ` +
        'calls, so the arms are NOT comparable as a set. Missing comparisons are named here ' +
        'rather than filled in.'
    )
    lines.push('')
    if (artifact.stopReason !== null) lines.push(`- Stop reason: ${cell(artifact.stopReason)}`)
    for (const variant of artifact.variants) {
      if (!variant.completed) {
        lines.push(
          `- \`${variant.variant}\` is partial: ${variant.totals.calls}/` +
            `${artifact.selection.counts.total} pairs answered.`
        )
      }
    }
    const measured = new Set(artifact.variants.map((variant) => variant.variant))
    for (const name of ['baseline', 'price-stripped', 'price-instructed']) {
      if (!measured.has(name as never)) lines.push(`- \`${name}\` was not measured at all.`)
    }
    lines.push('')
  }
  lines.push('## Flips against the baseline')
  lines.push('')
  for (const variant of artifact.variants.filter((entry) => entry.variant !== 'baseline')) {
    const flips = probeFlips(artifact, 'baseline', variant.variant)
    lines.push(
      `\`${variant.variant}\`: ${flips.length} pair(s) changed verdict` +
        (flips.length === 0 ? '.' : ':') +
        (variant.completed ? '' : ' (partial arm — not comparable)')
    )
    if (flips.length > 0) {
      lines.push('')
      lines.push('| Pair | Group | Baseline | This arm |')
      lines.push('| --- | --- | --- | --- |')
      for (const flip of flips) {
        const group = probeGroupOf(artifact, flip.id) ?? 'unknown'
        lines.push(`| ${cell(flip.itemName)} (${flip.id}) | ${group} | ${flip.from} | ${flip.to} |`)
      }
    }
    lines.push('')
  }
  const conclusion = probeConclusion(artifact)
  lines.push('## What the numbers say')
  lines.push('')
  if (conclusion === null) {
    lines.push(
      artifact.complete
        ? 'The artifact does not carry all three arms; no comparison is possible.'
        : 'The artifact is incomplete (see above), so no cross-variant conclusion is drawn.'
    )
  } else {
    lines.push(conclusion.headline)
    lines.push('')
    for (const line of conclusion.detail) lines.push(`- ${line}`)
    lines.push('')
    lines.push(
      'The decision rule: both variants flip every baseline gapped NO with no equal-price ' +
        'regression → anchoring confirmed, the instruction is the cheaper fix; only stripping ' +
        'flips them → the price data itself is the anchor; anything else → the premise is not ' +
        'supported.'
    )
  }
  lines.push('')
  lines.push('## Provenance')
  lines.push('')
  for (const note of artifact.notes) lines.push(`- ${note}`)
  lines.push('')
  lines.push(
    'The `price_ratio` review reason still carries price sanity for the queue; this probe only ' +
      'asks whether the price belongs in the IDENTITY question.'
  )
  lines.push('')
  return lines.join('\n')
}
