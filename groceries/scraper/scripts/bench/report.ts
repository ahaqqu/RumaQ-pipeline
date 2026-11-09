// The offline report: read only the committed run files, derive one table per
// task plus pairwise agreement against a chosen baseline, and render
// deterministic Markdown. Nothing here calls a model, reads a key, or uses the
// clock — the same run files always render the same bytes.
//
// Agreement is NOT accuracy:
//   - vision name Jaccard / price agreement say whether two models read the
//     same page the same way, not whether either read it right;
//   - embedding recall@1 uses the frozen variant→canonical pairing as its only
//     label, so it measures ranking against that label, not human judgment.
// The report says so in its caveats section; benchmarks/README.md repeats it.

import { REJECT_REASONS, type RejectHistogram, type RejectReason } from '../../src/ocr/parse.js'
import { BenchError, listRuns, loadSamples } from './store.js'
import { nameKey } from './text.js'
import type { BenchRun, EmbeddingRun, Samples, SamplesCounts, VisionRun } from './types.js'

const REJECT_COLUMNS: readonly (RejectReason | 'other')[] = [...REJECT_REASONS, 'other']

export interface VisionModelSummary {
  model: string
  slug: string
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

export interface VisionAgreement {
  baseline: string
  model: string
  /** Pages where both runs produced a parseable reply (compared set). */
  pagesCompared: number
  /** Micro Jaccard over valid-row name sets, per compared page. */
  nameJaccard: number | null
  /** Names (lower-cased, whitespace-collapsed) both models emitted with a price. */
  matchedNames: number
  priceAgreement: number | null
}

export interface EmbeddingAgreement {
  baseline: string
  model: string
  itemsCompared: number
  agree: number
  agreement: number | null
}

export interface BenchReport {
  samplesVersion: number
  samplesCounts: SamplesCounts
  /** Samples version the committed runs were produced at; null when no runs. */
  runsVersion: number | null
  runsVersionNote: string | null
  vision: VisionModelSummary[]
  embedding: EmbeddingModelSummary[]
  visionBaseline: string | null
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

/** Per-page name→price map; the first valid row for a name wins. */
function priceMap(page: VisionRun['pages'][number]): Map<string, number> {
  const map = new Map<string, number>()
  for (const item of page.validItems) {
    const key = nameKey(item.name)
    if (key.length > 0 && !map.has(key)) map.set(key, item.price)
  }
  return map
}

export function visionAgreement(baseline: VisionRun, run: VisionRun): VisionAgreement {
  const baselinePages = new Map(baseline.pages.map((page) => [page.id, page]))
  let intersection = 0
  let union = 0
  let matchedNames = 0
  let priceAgree = 0
  let pagesCompared = 0
  for (const page of run.pages) {
    const other = baselinePages.get(page.id)
    // A failed call or an unparseable reply has no rows to compare; it is not
    // a disagreement, it is a missing observation (reported in the model table).
    if (!other || !page.ok || !other.ok || page.invalidJson || other.invalidJson) continue
    pagesCompared += 1
    const left = priceMap(other)
    const right = priceMap(page)
    let pageIntersection = 0
    for (const key of right.keys()) if (left.has(key)) pageIntersection += 1
    intersection += pageIntersection
    union += left.size + right.size - pageIntersection
    for (const [key, price] of right) {
      if (!left.has(key)) continue
      matchedNames += 1
      if (left.get(key) === price) priceAgree += 1
    }
  }
  return {
    baseline: baseline.model,
    model: run.model,
    pagesCompared,
    nameJaccard: union === 0 ? (pagesCompared === 0 ? null : 1) : intersection / union,
    matchedNames,
    priceAgreement: matchedNames === 0 ? null : priceAgree / matchedNames,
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

function matchesId(run: BenchRun, id: string): boolean {
  return run.model === id || run.modelSlug === id
}

/**
 * The baseline for one task: the first requested id that belongs to this task,
 * or that task's first run (file-name order) when the request covered only the
 * other task. The report always names the baseline it used.
 */
function chooseBaseline<T extends BenchRun>(runs: readonly T[], ids: readonly string[]): T | null {
  if (runs.length === 0) return null
  for (const id of ids) {
    const match = runs.find((run) => matchesId(run, id))
    if (match) return match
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
    visionBaseline: visionBaseline?.model ?? null,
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

function ratio(value: number | null): string {
  return value === null ? '—' : value.toFixed(4)
}

function ms(value: number | null): string {
  return value === null ? '—' : `${value} ms`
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
    lines.push('Rejects by reason:')
    lines.push('')
    lines.push(
      table(
        ['Model', ...REJECT_COLUMNS],
        report.vision.map((model) => [
          `\`${model.model}\``,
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

  lines.push('## Agreement')
  lines.push('')
  lines.push('### Vision')
  lines.push('')
  if (report.visionBaseline === null) {
    lines.push('No vision runs committed yet.')
  } else {
    lines.push(`Baseline: \`${report.visionBaseline}\`.`)
    lines.push('')
    if (report.visionAgreements.length === 0) {
      lines.push('Only the baseline has run.')
    } else {
      lines.push(
        table(
          ['Model', 'Pages compared', 'Name Jaccard', 'Matched names', 'Price agreement'],
          report.visionAgreements.map((pair) => [
            `\`${pair.model}\``,
            String(pair.pagesCompared),
            ratio(pair.nameJaccard),
            String(pair.matchedNames),
            pct(pair.priceAgreement),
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
      'the numbers compare models with each other, not against the brochure.'
  )
  lines.push(
    '- **No human labels.** Vision rows are scored by the production validator ' +
      '(rejects, banner guard, price/quote consistency); embedding recall uses the frozen ' +
      'variant→canonical pairing as its only label.'
  )
  lines.push(
    '- **Images are not committed.** Vision runs read the 10 pages fetched at run time with ' +
      '`./scripts/ocr-lab.sh fetch --dest /tmp/ocr-pages --pages 10`; each image is checked ' +
      'against its frozen sha256 before it is sent.'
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
