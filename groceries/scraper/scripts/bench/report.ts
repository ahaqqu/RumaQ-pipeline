// The offline report: read only the committed run files, derive one table per
// task plus pairwise agreement against a chosen baseline, and render
// deterministic Markdown. Nothing here calls a model, reads a key, or uses the
// clock — the same run files always render the same bytes.
//
// Agreement is NOT accuracy:
//   - vision row coverage / price agreement say whether two models read the
//     same page the same way, not whether either read it right;
//   - embedding recall@1 uses the frozen variant→canonical pairing as its only
//     label, so it measures ranking against that label, not human judgment.
// The report says so in its caveats section; benchmarks/README.md repeats it.
//
// Vision rows are paired on NORMALISED names (NFKD, lower-case, punctuation to
// space) with difflib's string ratio, not on raw-name equality. Raw names score
// 0.16–0.29 on models that are near-identical; the fuzzy pairing scores 87/140
// baseline rows matched at 98.9% price agreement on the same evidence.

import { REJECT_REASONS, type RejectHistogram, type RejectReason } from '../../src/ocr/parse.js'
import {
  BenchError,
  listRuns,
  loadSamples,
  modelSlug,
  reasoningLabel,
  reasoningOf,
} from './store.js'
import { normalizeAgreementName, percentile, stringSimilarity } from './text.js'
import type {
  BenchRun,
  EmbeddingRun,
  ReasoningLabel,
  Samples,
  SamplesCounts,
  VisionRun,
} from './types.js'

const REJECT_COLUMNS: readonly (RejectReason | 'other')[] = [...REJECT_REASONS, 'other']

export interface VisionModelSummary {
  model: string
  slug: string
  /** The reasoning budget the run sent (`default` = the field was not sent). */
  reasoning: ReasoningLabel
  calls: number
  callsOk: number
  parsedRows: number
  validRows: number
  rejects: RejectHistogram
  bannerRows: number
  invalidJson: number
  totalCost: number
  costMissing: number
  costPerPage: number | null
  costPerThousandRows: number | null
  p50LatencyMs: number | null
}

export interface EmbeddingModelSummary {
  model: string
  slug: string
  calls: number
  callsOk: number
  items: number
  correct: number
  recallAt1: number | null
  hardItems: number
  hardCorrect: number
  hardRecallAt1: number | null
  texts: number
  entries: number
  totalCost: number
  costMissing: number
  costPerThousandItems: number | null
  p50LatencyMs: number | null
}

/** Normalised-string similarity at or above which two rows are the same product. */
export const VISION_MATCH_THRESHOLD = 0.85

/** One paired row: a baseline row and the model row it matched on one page. */
export interface VisionRowPair {
  /** Index into the page's baseline `validItems`. */
  baselineIndex: number
  /** Index into the page's model `validItems`. */
  candidateIndex: number
  /** Similarity of the two normalised names (≥ the threshold). */
  similarity: number
}

export interface VisionAgreement {
  baseline: string
  model: string
  /** The candidate run's reasoning budget (`default` = field not sent). */
  reasoning: ReasoningLabel
  /** Pages where both runs produced a parseable reply (compared set). */
  pagesCompared: number
  /** Baseline valid rows on the compared pages (the coverage denominator). */
  baselineRows: number
  /** Baseline rows paired with a model row on the same page. */
  matchedRows: number
  /** `matchedRows / baselineRows`; null when the compared pages have no baseline rows. */
  coverage: number | null
  /** Matched pairs whose validated price is equal. */
  priceMatches: number
  /** `priceMatches / matchedRows`; null when nothing matched. */
  priceAgreement: number | null
  /** Model valid rows on the compared pages. */
  modelRows: number
  /** Model rows left without a baseline counterpart. */
  extraRows: number
}

export interface EmbeddingAgreement {
  baseline: string
  model: string
  itemsCompared: number
  agree: number
  agreement: number | null
}

/** Cutoffs the calibration table sweeps — one row each, in this order. */
export const THRESHOLD_SWEEP = [0.7, 0.75, 0.8, 0.85, 0.9] as const

/**
 * One cutoff's measured outcome, from the matcher's point of view: the matcher
 * commits to the BEST candidate, so the unit of measurement is the item's
 * decision, not an individual candidate pair.
 */
export interface EmbeddingThresholdRow {
  threshold: number
  /** Items whose top-1 (best) score clears the cutoff — auto-matched. */
  matched: number
  /** Auto-matched to their true canonical entry (the correct decisions). */
  correct: number
  /** Auto-matched to a wrong entry (false positives). */
  wrong: number
  /** Items below the cutoff: the verifier band, or a new entry below its floor. */
  below: number
  /** `correct / items` — the embedding stage's recall at this cutoff. */
  recall: number | null
  /** `correct / matched` — precision among the decisions the stage made. */
  precision: number | null
}

/** The measured similarity spread a cutoff has to separate. */
export interface EmbeddingCalibration {
  model: string
  slug: string
  items: number
  /** True-entry similarity: min / p50 / max over the scored items. */
  positiveMin: number
  positiveP50: number
  positiveMax: number
  /** Best-wrong-entry similarity: p50 / max; null when no negative exists. */
  negativeP50: number | null
  negativeMax: number | null
  rows: EmbeddingThresholdRow[]
}

/**
 * Derive the cosine-cutoff sweep from a run's per-item similarities.
 *
 * The benchmark scores the argmax; production matches on a cutoff, and a
 * cutoff only transfers across models if it is re-derived. Two measured spreads
 * feed it: the positive side (item → its true canonical entry, the frozen
 * label) and the negative side (item → its best wrong entry). The row that
 * matters is the item decision, because the matcher holds only the best
 * candidate — an item is auto-matched to its top-1 when that score clears the
 * cutoff, and is correct only if that top-1 is the true entry. Items below the
 * cutoff fall to the verifier (the ambiguous band) or to a new entry (below the
 * ambiguous floor). Deterministic: the items are frozen and the sweep is a
 * fixed list, so the same run files always render the same table.
 *
 * Returns null for a run file written before the calibration fields existed
 * (the committed pre-calibration runs); the report then has nothing to derive.
 */
export function embeddingCalibration(run: EmbeddingRun): EmbeddingCalibration | null {
  if (run.items.length === 0) return null
  const items: {
    top1: number
    trueSimilarity: number
    runnerUp: number | null
    correct: boolean
  }[] = []
  for (const item of run.items) {
    // All three keys must be present: that is the shape this version writes,
    // and a missing one means the file predates the calibration block.
    if (
      item.top1Similarity === undefined ||
      item.trueSimilarity === undefined ||
      item.runnerUpSimilarity === undefined
    ) {
      return null
    }
    items.push({
      top1: item.top1Similarity,
      trueSimilarity: item.trueSimilarity,
      runnerUp: item.runnerUpSimilarity,
      correct: item.correct,
    })
  }
  const positives = items.map((item) => item.trueSimilarity)
  const negatives = items.flatMap((item) => (item.runnerUp === null ? [] : [item.runnerUp]))
  return {
    model: run.model,
    slug: run.modelSlug,
    items: items.length,
    positiveMin: Math.min(...positives),
    positiveP50: percentile(positives, 0.5)!,
    positiveMax: Math.max(...positives),
    negativeP50: percentile(negatives, 0.5),
    negativeMax: negatives.length === 0 ? null : Math.max(...negatives),
    rows: THRESHOLD_SWEEP.map((threshold) => {
      const matchedItems = items.filter((item) => item.top1 >= threshold)
      const correct = matchedItems.filter((item) => item.correct).length
      return {
        threshold,
        matched: matchedItems.length,
        correct,
        wrong: matchedItems.length - correct,
        below: items.length - matchedItems.length,
        recall: correct / items.length,
        precision: matchedItems.length === 0 ? null : correct / matchedItems.length,
      }
    }),
  }
}

/**
 * The run a task's agreement table is measured against. One model can be
 * committed at several reasoning budgets, so the model id alone no longer
 * identifies the baseline: the run file (slug) and the budget it sent travel
 * with it, and the report prints all three.
 */
export interface BaselineRun {
  model: string
  slug: string
  reasoning: ReasoningLabel
}

export interface BenchReport {
  samplesVersion: number
  samplesCounts: SamplesCounts
  /** Samples version the committed runs were produced at; null when no runs. */
  runsVersion: number | null
  runsVersionNote: string | null
  vision: VisionModelSummary[]
  embedding: EmbeddingModelSummary[]
  /** Runs that carry the per-item calibration block, in file-name order. */
  embeddingCalibrations: EmbeddingCalibration[]
  visionBaseline: BaselineRun | null
  embeddingBaseline: string | null
  visionAgreements: VisionAgreement[]
  embeddingAgreements: EmbeddingAgreement[]
  visionCount: number
  embeddingCount: number
}

export interface ReportOptions {
  root: string
  /** Model ids (or slugs) to compare against; one may be given per task. */
  baselineIds?: readonly string[]
}

function asVision(run: BenchRun): VisionRun {
  if (run.task !== 'vision') throw new BenchError(`expected a vision run, got "${run.task}"`)
  return run
}

function asEmbedding(run: BenchRun): EmbeddingRun {
  if (run.task !== 'embedding') throw new BenchError(`expected an embedding run, got "${run.task}"`)
  return run
}

function visionSummary(run: VisionRun): VisionModelSummary {
  const { totals } = run
  return {
    model: run.model,
    slug: run.modelSlug,
    reasoning: reasoningLabel(run.reasoning),
    calls: totals.pages,
    callsOk: totals.pagesOk,
    parsedRows: totals.parsedRows,
    validRows: totals.validRows,
    rejects: totals.rejects,
    bannerRows: totals.bannerRows,
    invalidJson: totals.invalidJson,
    totalCost: totals.usage.cost,
    costMissing: totals.usage.costMissing,
    costPerPage: totals.pagesOk === 0 ? null : totals.usage.cost / totals.pagesOk,
    costPerThousandRows:
      totals.validRows === 0 ? null : (totals.usage.cost / totals.validRows) * 1000,
    p50LatencyMs: totals.latencyMs.p50,
  }
}

function embeddingSummary(run: EmbeddingRun): EmbeddingModelSummary {
  const { totals } = run
  return {
    model: run.model,
    slug: run.modelSlug,
    calls: totals.batches,
    callsOk: totals.batches,
    items: totals.items,
    correct: totals.correct,
    recallAt1: totals.items === 0 ? null : totals.recallAt1,
    hardItems: totals.hardItems,
    hardCorrect: totals.hardCorrect,
    hardRecallAt1: totals.hardItems === 0 ? null : totals.hardRecallAt1,
    texts: totals.texts,
    entries: totals.entries,
    totalCost: totals.usage.cost,
    costMissing: totals.usage.costMissing,
    costPerThousandItems: totals.items === 0 ? null : (totals.usage.cost / totals.items) * 1000,
    p50LatencyMs: totals.latencyMs.p50,
  }
}

/**
 * Pair each baseline row with at most one model row on the same page.
 *
 * Similarity is `stringSimilarity` on `normalizeAgreementName` output,
 * thresholded at `VISION_MATCH_THRESHOLD`; it is the ratio the manual analysis
 * used, so a one-character OCR difference (`AUTAN Borol` vs `AUTAN Botol`,
 * 0.909) still pairs while different products (`Beras` vs `Beras Pandan`, 0.588)
 * do not. A bare `serah` vs `sereh` is 0.800: a single-letter slip survives only
 * when the rest of the name is long enough to absorb it. Pairing is best-first
 * greedy over all threshold-passing pairs (similarity DESC, baseline row ASC,
 * candidate row ASC), so the result is deterministic and independent of any
 * Map/Set iteration order:
 * the strongest pairs win, and an exact tie always favours the earlier row on
 * each side. Rows with an empty normalised name are never paired, though they
 * still count in the coverage denominator (the validator's 3-char floor makes
 * them unreachable in practice). Duplicate names on a page remain distinct
 * rows, exactly as the validator emitted them.
 */
export function pairVisionRows(
  baseline: readonly { name: string }[],
  candidates: readonly { name: string }[]
): VisionRowPair[] {
  const left = baseline.map((row) => normalizeAgreementName(row.name))
  const right = candidates.map((row) => normalizeAgreementName(row.name))
  const scored: VisionRowPair[] = []
  for (let i = 0; i < left.length; i++) {
    if (left[i]!.length === 0) continue
    for (let j = 0; j < right.length; j++) {
      if (right[j]!.length === 0) continue
      const similarity = stringSimilarity(left[i]!, right[j]!)
      if (similarity >= VISION_MATCH_THRESHOLD) {
        scored.push({ baselineIndex: i, candidateIndex: j, similarity })
      }
    }
  }
  scored.sort(
    (a, b) =>
      b.similarity - a.similarity ||
      a.baselineIndex - b.baselineIndex ||
      a.candidateIndex - b.candidateIndex
  )
  const usedBaseline = new Set<number>()
  const usedCandidate = new Set<number>()
  const pairs: VisionRowPair[] = []
  for (const pair of scored) {
    if (usedBaseline.has(pair.baselineIndex) || usedCandidate.has(pair.candidateIndex)) continue
    usedBaseline.add(pair.baselineIndex)
    usedCandidate.add(pair.candidateIndex)
    pairs.push(pair)
  }
  return pairs
}

export function visionAgreement(baseline: VisionRun, run: VisionRun): VisionAgreement {
  const baselinePages = new Map(baseline.pages.map((page) => [page.id, page]))
  let pagesCompared = 0
  let baselineRows = 0
  let matchedRows = 0
  let priceMatches = 0
  let modelRows = 0
  let extraRows = 0
  for (const page of run.pages) {
    const other = baselinePages.get(page.id)
    // A failed call or an unparseable reply has no rows to compare; it is not
    // a disagreement, it is a missing observation (reported in the model table).
    if (!other || !page.ok || !other.ok || page.invalidJson || other.invalidJson) continue
    pagesCompared += 1
    baselineRows += other.validItems.length
    modelRows += page.validItems.length
    const pairs = pairVisionRows(other.validItems, page.validItems)
    matchedRows += pairs.length
    for (const pair of pairs) {
      const baselinePrice = other.validItems[pair.baselineIndex]!.price
      const modelPrice = page.validItems[pair.candidateIndex]!.price
      if (baselinePrice === modelPrice) priceMatches += 1
    }
    extraRows += page.validItems.length - pairs.length
  }
  return {
    baseline: baseline.model,
    model: run.model,
    reasoning: reasoningLabel(run.reasoning),
    pagesCompared,
    baselineRows,
    matchedRows,
    coverage: baselineRows === 0 ? null : matchedRows / baselineRows,
    priceMatches,
    priceAgreement: matchedRows === 0 ? null : priceMatches / matchedRows,
    modelRows,
    extraRows,
  }
}

export function embeddingAgreement(baseline: EmbeddingRun, run: EmbeddingRun): EmbeddingAgreement {
  const baselineItems = new Map(baseline.items.map((item) => [item.id, item.predictedEntryId]))
  let itemsCompared = 0
  let agree = 0
  for (const item of run.items) {
    const predicted = baselineItems.get(item.id)
    if (predicted === undefined) continue
    itemsCompared += 1
    if (predicted === item.predictedEntryId) agree += 1
  }
  return {
    baseline: baseline.model,
    model: run.model,
    itemsCompared,
    agree,
    agreement: itemsCompared === 0 ? null : agree / itemsCompared,
  }
}

/**
 * The baseline for one task: the first requested id that belongs to this task,
 * or that task's first run (file-name order) when the request covered only the
 * other task. The report always names the baseline it used.
 *
 * An id can name a run (`google-gemini-3-8-flash-reasoning-off`, one setting) or
 * a model (`google/gemini-3.8-flash`, every setting). An exact run slug wins;
 * a model id resolves to that model's DEFAULT run — the run with no reasoning
 * field — even though a variant's file name sorts before it. Without that
 * rule, adding an `off` run would silently move the report's baseline off the
 * production configuration.
 */
function chooseBaseline<T extends BenchRun>(runs: readonly T[], ids: readonly string[]): T | null {
  if (runs.length === 0) return null
  for (const id of ids) {
    const exact = runs.find((run) => run.modelSlug === id)
    if (exact) return exact
    const byModel = runs.filter((run) => run.model === id)
    if (byModel.length > 0) {
      const canonical = byModel.find((run) => run.modelSlug === modelSlug(run.model))
      // Several budgets committed, none of them the default: there is no honest
      // pick. Falling through to a variant would move the baseline off the
      // production configuration without saying so.
      if (canonical === undefined && byModel.length > 1) {
        throw new BenchError(
          `--baseline "${id}" names ${byModel.length} runs (${byModel
            .map((run) => run.modelSlug)
            .join(', ')}) and none is the default-budget run; pass one of those run slugs ` +
            'to pick the baseline explicitly.'
        )
      }
      return canonical ?? byModel[0]!
    }
  }
  return runs[0]!
}

/** Build the full report model from committed run files. */
export function buildReport(options: ReportOptions): BenchReport {
  const samples: Samples = loadSamples(options.root)
  const visionRuns = listRuns(options.root, 'vision').map(asVision)
  const embeddingRuns = listRuns(options.root, 'embedding').map(asEmbedding)
  const baselineIds = options.baselineIds ?? []

  const knownIds = new Set<string>()
  for (const run of [...visionRuns, ...embeddingRuns]) {
    knownIds.add(run.model)
    knownIds.add(run.modelSlug)
  }
  for (const id of baselineIds) {
    if (!knownIds.has(id)) {
      const available = [...new Set([...visionRuns, ...embeddingRuns].map((run) => run.model))]
      throw new BenchError(
        `--baseline "${id}" is not a committed run; available: ${available.join(', ') || '(none)'}`
      )
    }
  }

  const versions = [...new Set([...visionRuns, ...embeddingRuns].map((run) => run.samples.version))]
  if (versions.length > 1) {
    throw new BenchError(
      `the run store mixes samples versions ${versions.sort((a, b) => a - b).join(', ')}; ` +
        'runs from different sample sets cannot be compared. Archive one set first.'
    )
  }
  const runsVersion = versions[0] ?? null

  const visionBaseline = chooseBaseline(visionRuns, baselineIds)
  const embeddingBaseline = chooseBaseline(embeddingRuns, baselineIds)

  return {
    samplesVersion: samples.version,
    samplesCounts: samples.counts,
    runsVersion,
    runsVersionNote:
      runsVersion !== null && runsVersion !== samples.version
        ? `Runs were produced at samples v${runsVersion}; current samples are v${samples.version}. ` +
          'The tables below describe the runs, not the current sample set.'
        : null,
    vision: visionRuns.map(visionSummary),
    embedding: embeddingRuns.map(embeddingSummary),
    embeddingCalibrations: embeddingRuns
      .map(embeddingCalibration)
      .filter((calibration): calibration is EmbeddingCalibration => calibration !== null),
    visionBaseline:
      visionBaseline === null
        ? null
        : {
            model: visionBaseline.model,
            slug: visionBaseline.modelSlug,
            reasoning: reasoningLabel(reasoningOf(visionBaseline)),
          },
    embeddingBaseline: embeddingBaseline?.model ?? null,
    visionAgreements:
      visionBaseline === null
        ? []
        : visionRuns
            .filter((run) => run !== visionBaseline)
            .map((run) => visionAgreement(visionBaseline, run)),
    embeddingAgreements:
      embeddingBaseline === null
        ? []
        : embeddingRuns
            .filter((run) => run !== embeddingBaseline)
            .map((run) => embeddingAgreement(embeddingBaseline, run)),
    visionCount: visionRuns.length,
    embeddingCount: embeddingRuns.length,
  }
}

// ---------------------------------------------------------------------------
// Markdown rendering (deterministic: no clock, fixed number formats)
// ---------------------------------------------------------------------------

function cell(value: string): string {
  return value.replace(/\|/g, '\\|')
}

function table(headers: readonly string[], rows: readonly (readonly string[])[]): string {
  const lines = [
    `| ${headers.map(cell).join(' | ')} |`,
    `| ${headers.map(() => '---').join(' | ')} |`,
    ...rows.map((row) => `| ${row.map(cell).join(' | ')} |`),
  ]
  return lines.join('\n')
}

function usd(value: number | null): string {
  return value === null ? '—' : `$${value.toFixed(6)}`
}

function pct(value: number | null): string {
  return value === null ? '—' : `${(value * 100).toFixed(1)}%`
}

/** `87/140 (62.1%)` — the count first, the share second. */
function covered(matched: number, total: number): string {
  return `${matched}/${total} (${pct(total === 0 ? null : matched / total)})`
}

/** `98.9% (86/87)` — the share first, the denominator visible. */
function agreement(agree: number, total: number): string {
  return `${pct(total === 0 ? null : agree / total)} (${agree}/${total})`
}

function ms(value: number | null): string {
  return value === null ? '—' : `${value} ms`
}

/** Similarities print at 3 decimals: the cutoff table is compared at 2. */
function sim(value: number | null): string {
  return value === null ? '—' : value.toFixed(3)
}

/** Thousands separators without a locale (deterministic across machines). */
function formatInt(value: number): string {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

export function renderReport(report: BenchReport): string {
  const lines: string[] = []
  const counts = report.samplesCounts
  lines.push('# Model benchmark report')
  lines.push('')
  lines.push(
    'Derived offline from the committed run files in `benchmarks/runs/**` — never hand-edited. ' +
      '`report` makes no model call. Agreement between models is a consistency signal, not ' +
      'truth: there are no human labels here.'
  )
  lines.push('')
  lines.push(
    `- Samples: **v${report.samplesVersion}** — ${counts.visionPages} vision pages, ` +
      `${counts.embeddingItems} embedding items (${counts.embeddingHardItems} hard), ` +
      `${formatInt(counts.embeddingEntries)} canonical entries.`
  )
  lines.push(
    `- Runs: **${report.visionCount} vision**, **${report.embeddingCount} embedding**` +
      (report.runsVersion === null
        ? ' (none committed yet).'
        : ` (samples v${report.runsVersion}).`)
  )
  lines.push('')
  if (report.runsVersionNote) {
    lines.push(`> ${report.runsVersionNote}`)
    lines.push('')
  }

  lines.push('## Vision')
  lines.push('')
  if (report.vision.length === 0) {
    lines.push('No vision runs committed yet.')
  } else {
    lines.push(
      table(
        [
          'Model',
          'Run file',
          'Reasoning',
          'Calls ok',
          'Valid rows',
          'Rejects',
          'Banner rows',
          'Invalid JSON',
          'Cost / page',
          'Cost / 1,000 rows',
          'p50',
        ],
        report.vision.map((model) => [
          `\`${model.model}\``,
          `vision/${model.slug}.json`,
          model.reasoning,
          `${model.callsOk}/${model.calls}`,
          String(model.validRows),
          String(rejectTotal(model.rejects)),
          String(model.bannerRows),
          String(model.invalidJson),
          usd(model.costPerPage),
          usd(model.costPerThousandRows),
          ms(model.p50LatencyMs),
        ])
      )
    )
    lines.push('')
    lines.push(
      '`Reasoning` is the budget the run sent: `default` = the request carried no `reasoning` ' +
        'field (the provider default), `off` = `{ max_tokens: 0 }`, `low`/`medium`/`high` = ' +
        '`{ effort }`. The same model at two budgets is two run files and two rows. A budget the ' +
        'provider refuses never appears here: it is a probe, not a run (`benchmarks/README.md`).'
    )
    lines.push('')
    lines.push('Rejects by reason:')
    lines.push('')
    lines.push(
      table(
        ['Model', 'Reasoning', ...REJECT_COLUMNS],
        report.vision.map((model) => [
          `\`${model.model}\``,
          model.reasoning,
          ...REJECT_COLUMNS.map((reason) => String(model.rejects[reason] ?? 0)),
        ])
      )
    )
  }
  lines.push('')

  lines.push('## Embedding')
  lines.push('')
  if (report.embedding.length === 0) {
    lines.push('No embedding runs committed yet.')
  } else {
    lines.push(
      table(
        [
          'Model',
          'Run file',
          'Calls ok',
          'Recall@1',
          'Recall@1 (hard)',
          'Correct',
          'Hard correct',
          'Cost',
          'Cost / 1,000 items',
          'p50',
        ],
        report.embedding.map((model) => [
          `\`${model.model}\``,
          `embedding/${model.slug}.json`,
          `${model.callsOk}/${model.calls}`,
          pct(model.recallAt1),
          pct(model.hardRecallAt1),
          `${model.correct}/${model.items}`,
          `${model.hardCorrect}/${model.hardItems}`,
          usd(model.totalCost),
          usd(model.costPerThousandItems),
          ms(model.p50LatencyMs),
        ])
      )
    )
    lines.push('')
    lines.push(
      '`Cost / 1,000 items` includes embedding the full canonical side ' +
        `(${formatInt(counts.embeddingEntries)} entries); it is the cost of scoring, not a marginal ` +
        'per-item price.'
    )
  }
  lines.push('')

  lines.push('### Cosine-cutoff calibration')
  lines.push('')
  if (report.embeddingCalibrations.length === 0) {
    lines.push(
      'No committed embedding run carries the per-item calibration similarities yet; re-run a ' +
        'model with this bench version to derive a cutoff.'
    )
  } else {
    lines.push(
      'Production matches on a cosine **cutoff**, not on the argmax recall is scored against, and ' +
        'similarity scales differ between models — so the cutoff is re-derived from the committed ' +
        'items, never assumed. The two spreads are the positive side (item → its true canonical ' +
        'entry, the frozen label) and the negative side (item → its best wrong entry; a duplicate ' +
        'canonical name is the same product name under another id and is excluded). The sweep then ' +
        "applies each cutoff to the matcher's actual decision: an item is auto-matched to its " +
        'top-1 when that score clears the cutoff, so `Correct`/`Wrong` count the decisions the ' +
        'embedding stage would make and `Below cutoff` counts the items the verifier band (or, ' +
        'below its floor, a new entry) would receive. `Precision` is `correct / matched` — the ' +
        'share of its own decisions the stage gets right — not a per-candidate score, because the ' +
        'matcher commits to the best candidate. The candidate gates (unit, brand, token) are ' +
        'not applied here: the bench ranks against the whole catalogue, so this is the ' +
        "embedding stage's own view, not a full-pipeline prediction."
    )
    lines.push('')
    lines.push(
      table(
        ['Model', 'Positive min / p50 / max', 'Negative p50 / max', 'Items'],
        report.embeddingCalibrations.map((calibration) => [
          `\`${calibration.model}\``,
          `${sim(calibration.positiveMin)} / ${sim(calibration.positiveP50)} / ${sim(calibration.positiveMax)}`,
          `${sim(calibration.negativeP50)} / ${sim(calibration.negativeMax)}`,
          String(calibration.items),
        ])
      )
    )
    lines.push('')
    lines.push(
      table(
        ['Model', 'Cutoff', 'Correct', 'Wrong', 'Below cutoff', 'Matched', 'Recall', 'Precision'],
        report.embeddingCalibrations.flatMap((calibration) =>
          calibration.rows.map((row) => [
            `\`${calibration.model}\``,
            row.threshold.toFixed(2),
            String(row.correct),
            String(row.wrong),
            String(row.below),
            String(row.matched),
            pct(row.recall),
            pct(row.precision),
          ])
        )
      )
    )
  }
  lines.push('')

  lines.push('## Agreement')
  lines.push('')
  lines.push('### Vision')
  lines.push('')
  if (report.visionBaseline === null) {
    lines.push('No vision runs committed yet.')
  } else {
    lines.push(
      `Baseline: \`${report.visionBaseline.model}\` — run ` +
        `\`vision/${report.visionBaseline.slug}.json\`, reasoning ` +
        `\`${report.visionBaseline.reasoning}\`.`
    )
    lines.push('')
    if (report.visionAgreements.length === 0) {
      lines.push('Only the baseline has run.')
    } else {
      lines.push(
        'Rows are paired on the same page after normalising the name (NFKD, lower-case, ' +
          'every non-alphanumeric run → a space, whitespace collapsed): a baseline row takes the ' +
          'model row with the highest normalised-string similarity (Ratcliff/Obershelp, the ' +
          '`difflib.SequenceMatcher.ratio()` rule) at or above ' +
          `**${VISION_MATCH_THRESHOLD.toFixed(2)}**; pairing is one-to-one, best similarity first, ` +
          'ties broken by row order. `Baseline rows covered` is matched baseline rows over the ' +
          'baseline rows on the compared pages. `Price agreement` is the share of matched pairs ' +
          'whose validated price is equal — the denominator is matched pairs, never all rows. ' +
          '`Extra rows` are model rows with no baseline counterpart. A page a model failed or left ' +
          'unparseable is a missing observation, not a miss: it is excluded here and shown in the ' +
          'model table above. **`Baseline rows covered` is name agreement, not provenance**: a run ' +
          'that drops the brand or the pack size from a product name scores as uncovered even when ' +
          'it returns the same promotion at the same price, so read it as name fidelity next to the ' +
          'price column, never as a count of missed promotions.'
      )
      lines.push('')
      lines.push(
        table(
          [
            'Model',
            'Reasoning',
            'Pages compared',
            'Baseline rows covered',
            'Price agreement',
            'Extra rows',
          ],
          report.visionAgreements.map((pair) => [
            `\`${pair.model}\``,
            pair.reasoning,
            String(pair.pagesCompared),
            covered(pair.matchedRows, pair.baselineRows),
            agreement(pair.priceMatches, pair.matchedRows),
            String(pair.extraRows),
          ])
        )
      )
    }
  }
  lines.push('')
  lines.push('### Embedding')
  lines.push('')
  if (report.embeddingBaseline === null) {
    lines.push('No embedding runs committed yet.')
  } else {
    lines.push(`Baseline: \`${report.embeddingBaseline}\`.`)
    lines.push('')
    if (report.embeddingAgreements.length === 0) {
      lines.push('Only the baseline has run.')
    } else {
      lines.push(
        table(
          ['Model', 'Items compared', 'Top-1 agreement'],
          report.embeddingAgreements.map((pair) => [
            `\`${pair.model}\``,
            String(pair.itemsCompared),
            pct(pair.agreement),
          ])
        )
      )
    }
  }
  lines.push('')

  const unpriced = [...report.vision, ...report.embedding].reduce(
    (sum, model) => sum + model.costMissing,
    0
  )
  if (unpriced > 0) {
    lines.push(
      `> ${unpriced} call(s) carried no \`usage.cost\`; cost totals exclude them — ` +
        'never estimated.'
    )
    lines.push('')
  }

  lines.push('## Caveats')
  lines.push('')
  lines.push(
    '- **Agreement is not truth.** Two models can agree and both be wrong; ' +
      'the numbers compare models with each other, not against the brochure. ' +
      'Vision pairing erases spelling, punctuation and accent differences by design, so a ' +
      'shared OCR error reads as agreement — coverage (how much the model returned) is the ' +
      'check that keeps a short reply from looking good.'
  )
  lines.push(
    '- **No human labels.** Vision rows are scored by the production validator ' +
      '(rejects, banner guard, price/quote consistency); embedding recall uses the frozen ' +
      'variant→canonical pairing as its only label.'
  )
  lines.push(
    '- **The vision pages are committed.** The 10 images live under ' +
      '`benchmarks/samples/vision/` and each is verified (size + SHA-256) before it is sent; ' +
      '`--pages-dir` can read an OCR-lab checkout instead, with the same check.'
  )
  lines.push(
    '- **Raw replies start at run schema 2.** Runs committed before the capture have no ' +
      '`pages[].rawReply`, so their parser/prompt results cannot be re-scored offline without ' +
      're-spending those calls; they remain valid, comparable evidence.'
  )
  lines.push(
    '- **Costs are provider-reported** (`usage.cost`), measured when the run executed; a ' +
      're-run on another day can move them. The embedding cost includes the canonical side.'
  )
  lines.push('')
  return lines.join('\n')
}

function rejectTotal(rejects: RejectHistogram): number {
  return Object.values(rejects).reduce((sum, value) => sum + value, 0)
}
