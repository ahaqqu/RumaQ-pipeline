// Report math and Markdown rendering for the decision benchmark. Everything
// here is a pure function of the JSONL records: agreement, confidence
// distributions, measured cost per 1,000 decisions, latency percentiles,
// coverage and the disagreement shortlist. No network, no clock beyond the
// injected `generatedAt`, so the whole module is unit-tested offline.

import type {
  Arm,
  ArmReport,
  BenchMeta,
  BenchReport,
  CallRecord,
  Disagreement,
  PairReport,
} from './types.js'

/** Both arms must clear this confidence for a row to count as "confident". */
export const CONFIDENCE_FLOOR = 0.6

export const CONFIDENCE_BUCKETS: ReadonlyArray<{ label: string; min: number; max: number }> = [
  { label: '< 0.50', min: Number.NEGATIVE_INFINITY, max: 0.5 },
  { label: '0.50–0.60', min: 0.5, max: 0.6 },
  { label: '0.60–0.80', min: 0.6, max: 0.8 },
  { label: '0.80–0.95', min: 0.8, max: 0.95 },
  { label: '0.95–0.99', min: 0.95, max: 0.99 },
  { label: '≥ 0.99', min: 0.99, max: Number.POSITIVE_INFINITY },
]

/** Nearest-rank percentile of an unsorted sample; null for an empty sample. */
export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const rank = Math.ceil(p * sorted.length)
  const index = Math.min(sorted.length - 1, Math.max(0, rank - 1))
  return sorted[index]!
}

export function bucketOf(confidence: number): string {
  for (const bucket of CONFIDENCE_BUCKETS) {
    if (confidence >= bucket.min && confidence < bucket.max) return bucket.label
  }
  return CONFIDENCE_BUCKETS[CONFIDENCE_BUCKETS.length - 1]!.label
}

function mean(values: readonly number[]): number | null {
  if (values.length === 0) return null
  return values.reduce((sum, value) => sum + value, 0) / values.length
}

function sumCost(records: readonly CallRecord[]): number {
  return records.reduce((total, record) => total + (record.cost_usd ?? 0), 0)
}

/** Arms in configuration order (meta), then any extra arm seen in the records. */
function armOrder(records: readonly CallRecord[], meta: BenchMeta | null): Arm[] {
  const arms: Arm[] = []
  const seen = new Set<string>()
  for (const arm of meta?.arms ?? []) {
    arms.push(arm)
    seen.add(arm.id)
  }
  for (const record of records) {
    if (seen.has(record.arm)) continue
    seen.add(record.arm)
    arms.push({ id: record.arm, label: record.label, model: record.model })
  }
  return arms
}

function armReport(records: readonly CallRecord[], arm: Arm): ArmReport {
  const rows = records.filter((record) => record.arm === arm.id)
  const answered = rows.filter(
    (record): record is CallRecord & { choice: string; confidence: number } =>
      record.ok && record.choice !== null && record.confidence !== null
  )
  const confidences = answered.map((record) => record.confidence)
  const latencies = answered.map((record) => record.latency_ms)
  const priced = answered.filter((record) => record.cost_usd !== null)
  const totalCostUsd = sumCost(rows)
  // Divide by the calls that actually carry `usage.cost`: an unpriced answer is
  // unknown cost, not free, and counting it in the denominator would understate
  // the headline cost per 1,000.
  const meanCostUsd = priced.length > 0 ? totalCostUsd / priced.length : null

  const failures = new Map<string, number>()
  for (const record of rows) {
    if (record.ok || !record.failure) continue
    failures.set(record.failure, (failures.get(record.failure) ?? 0) + 1)
  }

  const choiceCounts = new Map<string, number>()
  for (const record of answered) {
    choiceCounts.set(record.choice, (choiceCounts.get(record.choice) ?? 0) + 1)
  }
  const topChoices = [...choiceCounts.entries()]
    .map(([choice, count]) => ({ choice, count }))
    .sort((a, b) => b.count - a.count || a.choice.localeCompare(b.choice))
    .slice(0, 3)

  const resolvedModels = [...new Set(rows.map((record) => record.resolved_model).filter(isString))]
  const bucketCounts = CONFIDENCE_BUCKETS.map((bucket) => ({
    label: bucket.label,
    count: confidences.filter((confidence) => bucketOf(confidence) === bucket.label).length,
  }))

  return {
    id: arm.id,
    label: arm.label,
    model: arm.model,
    resolvedModels,
    attempted: rows.length,
    answered: answered.length,
    failed: rows.length - answered.length,
    coveragePct: rows.length > 0 ? (answered.length / rows.length) * 100 : 0,
    failures: [...failures.entries()].map(([code, count]) => ({ code, count })),
    totalCostUsd,
    unpricedAnswered: answered.length - priced.length,
    meanCostUsd,
    costPerThousandUsd: meanCostUsd === null ? null : meanCostUsd * 1000,
    meanConfidence: mean(confidences),
    medianConfidence: percentile(confidences, 0.5),
    confidenceBuckets: bucketCounts,
    p50LatencyMs: percentile(latencies, 0.5),
    p95LatencyMs: percentile(latencies, 0.95),
    distinctChoices: choiceCounts.size,
    topChoices,
    inputTokens: mean(
      answered
        .map((record) => record.input_tokens)
        .filter((value): value is number => value !== null)
    ),
    outputTokens: mean(
      answered
        .map((record) => record.output_tokens)
        .filter((value): value is number => value !== null)
    ),
  }
}

function isString(value: string | null): value is string {
  return typeof value === 'string' && value.length > 0
}

/**
 * Pairwise agreement. Rows are matched by NAME (the payload's `state`), never
 * by position, so different call orders cannot mis-align two arms. The
 * confident view only counts rows where BOTH arms answered at or above
 * CONFIDENCE_FLOOR — a low-confidence abstention is not a disagreement worth
 * scoring.
 *
 * A cell is one (name, arm) pair. If the JSONL holds more than one record for
 * the same cell (a duplicate product name in the sample, or concatenated
 * runs), the LAST record wins here while coverage and cost still count every
 * call; `buildReport` surfaces the duplicate count rather than hiding it.
 */
function pairReport(records: readonly CallRecord[], left: string, right: string): PairReport {
  const byName = new Map<string, Map<string, CallRecord>>()
  for (const record of records) {
    let row = byName.get(record.name)
    if (!row) {
      row = new Map()
      byName.set(record.name, row)
    }
    row.set(record.arm, record)
  }

  let bothAnswered = 0
  let agree = 0
  let confidentBoth = 0
  let confidentAgree = 0
  const disagreements: Disagreement[] = []

  for (const [name, row] of byName) {
    const leftRecord = row.get(left)
    const rightRecord = row.get(right)
    if (!leftRecord?.ok || !rightRecord?.ok) continue
    if (leftRecord.choice === null || rightRecord.choice === null) continue
    if (leftRecord.confidence === null || rightRecord.confidence === null) continue
    bothAnswered += 1
    const same = leftRecord.choice === rightRecord.choice
    if (same) agree += 1
    if (leftRecord.confidence >= CONFIDENCE_FLOOR && rightRecord.confidence >= CONFIDENCE_FLOOR) {
      confidentBoth += 1
      if (same) confidentAgree += 1
    }
    if (!same) {
      disagreements.push({
        name,
        leftChoice: leftRecord.choice,
        leftConfidence: leftRecord.confidence,
        rightChoice: rightRecord.choice,
        rightConfidence: rightRecord.confidence,
      })
    }
  }

  // Most-confident conflicts first: those are the rows where both models were
  // sure and still disagreed, i.e. the taxonomy's genuinely ambiguous names.
  disagreements.sort(
    (a, b) =>
      Math.min(b.leftConfidence, b.rightConfidence) -
        Math.min(a.leftConfidence, a.rightConfidence) || a.name.localeCompare(b.name)
  )

  return {
    left,
    right,
    bothAnswered,
    agree,
    agreementPct: bothAnswered > 0 ? (agree / bothAnswered) * 100 : null,
    confidentBoth,
    confidentAgree,
    confidentAgreementPct: confidentBoth > 0 ? (confidentAgree / confidentBoth) * 100 : null,
    disagreements,
  }
}

export interface ReportInput {
  records: readonly CallRecord[]
  meta: BenchMeta | null
  runDir: string
  generatedAt: string
}

/** Build the whole report from records: the single source for MD and JSON. */
export function buildReport(input: ReportInput): BenchReport {
  const { records, meta, runDir, generatedAt } = input
  const arms = armOrder(records, meta).map((arm) => armReport(records, arm))
  const ids = arms.map((arm) => arm.id)
  const pairs: PairReport[] = []
  for (let i = 0; i < ids.length; i++) {
    for (let j = i + 1; j < ids.length; j++) {
      pairs.push(pairReport(records, ids[i]!, ids[j]!))
    }
  }

  const priced = arms
    .filter(
      (arm): arm is ArmReport & { costPerThousandUsd: number } =>
        arm.costPerThousandUsd !== null && arm.answered > 0
    )
    .sort((a, b) => a.costPerThousandUsd - b.costPerThousandUsd)
  const cheapest = priced[0]
    ? {
        id: priced[0].id,
        label: priced[0].label,
        costPerThousandUsd: priced[0].costPerThousandUsd,
      }
    : null
  const costSpread =
    priced.length >= 2
      ? priced[priced.length - 1]!.costPerThousandUsd /
        Math.max(priced[0]!.costPerThousandUsd, 1e-12)
      : null

  const names = new Set(records.map((record) => record.name))
  const cells = new Map<string, number>()
  for (const record of records) {
    const key = `${record.name}\u0000${record.arm}`
    cells.set(key, (cells.get(key) ?? 0) + 1)
  }
  let duplicateCells = 0
  for (const count of cells.values()) {
    if (count > 1) duplicateCells += 1
  }
  return {
    runDir,
    generatedAt,
    meta,
    names: {
      total: meta?.namesTotal ?? names.size,
      unique: meta?.namesUnique ?? names.size,
    },
    arms,
    pairs,
    totalCalls: records.length,
    totalAnswered: arms.reduce((total, arm) => total + arm.answered, 0),
    totalCostUsd: records.reduce((total, record) => total + (record.cost_usd ?? 0), 0),
    duplicateCells,
    cheapest,
    costSpread,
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

function formatPct(value: number | null): string {
  return value === null ? '—' : `${value.toFixed(1)} %`
}

function formatMs(value: number | null): string {
  return value === null ? '—' : `${Math.round(value)} ms`
}

function formatConfidence(value: number | null): string {
  return value === null ? '—' : value.toFixed(3)
}

function table(headers: readonly string[], rows: readonly (readonly string[])[]): string {
  const head = `| ${headers.join(' | ')} |`
  const rule = `| ${headers.map(() => '---').join(' | ')} |`
  const body = rows.map((row) => `| ${row.join(' | ')} |`)
  return [head, rule, ...body].join('\n')
}

function disagreementRows(pair: PairReport): string[][] {
  return pair.disagreements
    .slice(0, 10)
    .map((row) => [
      row.name,
      `${row.leftChoice} (${formatConfidence(row.leftConfidence)})`,
      `${row.rightChoice} (${formatConfidence(row.rightConfidence)})`,
    ])
}

/**
 * Render the Markdown report. Every number comes from `buildReport`, so the
 * summary.md the run writes and the `report` command's re-render agree byte for
 * byte given the same JSONL.
 */
export function renderMarkdown(report: BenchReport): string {
  const lines: string[] = []
  const armCount = report.arms.length
  const names = report.names.total

  lines.push('# Decision bench — Jev vs Perplexity deciders')
  lines.push('')
  lines.push(
    `Run \`${report.runDir}\` · ${names} names × ${armCount} arms · ` +
      `${report.totalCalls} calls · generated ${report.generatedAt}`
  )
  lines.push('')
  if (report.cheapest && report.costSpread !== null) {
    const costs = report.arms
      .filter((arm) => arm.costPerThousandUsd !== null)
      .sort((a, b) => a.costPerThousandUsd! - b.costPerThousandUsd!)
      .map((arm) => `${arm.label} ${formatUsd(arm.costPerThousandUsd)}`)
      .join(' · ')
    lines.push(
      `**Cost per 1,000 decisions (measured from \`usage.cost\`):** ${costs} — ` +
        `cheapest is ${report.cheapest.label}, ${report.costSpread.toFixed(1)}× below the most expensive arm.`
    )
    lines.push('')
  }
  const unpriced = report.arms.reduce((total, arm) => total + arm.unpricedAnswered, 0)
  if (unpriced > 0) {
    lines.push(
      `**Unpriced calls:** ${unpriced} answered call(s) returned no \`usage.cost\`; ` +
        `the means and cost per 1,000 exclude them.`
    )
    lines.push('')
  }

  lines.push('## Arms')
  lines.push('')
  lines.push(
    table(
      [
        'Arm',
        'Model',
        'Answered',
        'Coverage',
        'Mean conf',
        'p50',
        'p95',
        'Total cost',
        'Cost / 1,000',
      ],
      report.arms.map((arm) => [
        arm.label,
        `\`${arm.model}\``,
        `${arm.answered}/${arm.attempted}`,
        formatPct(arm.coveragePct),
        formatConfidence(arm.meanConfidence),
        formatMs(arm.p50LatencyMs),
        formatMs(arm.p95LatencyMs),
        formatUsd(arm.totalCostUsd),
        formatUsd(arm.costPerThousandUsd),
      ])
    )
  )
  lines.push('')
  const resolved = report.arms
    .filter((arm) => arm.resolvedModels.length > 0)
    .map((arm) => `${arm.label} → \`${arm.resolvedModels.join('`, `')}\``)
  if (resolved.length > 0) {
    lines.push(`Resolved model ids: ${resolved.join(' · ')}.`)
    lines.push('')
  }

  lines.push('## Agreement between arms')
  lines.push('')
  lines.push(
    table(
      [
        'Pair',
        'Both answered',
        'Agree',
        'Agreement',
        `Both ≥ ${CONFIDENCE_FLOOR.toFixed(2)}`,
        'Agree',
        'Agreement',
      ],
      report.pairs.map((pair) => {
        const left = report.arms.find((arm) => arm.id === pair.left)?.label ?? pair.left
        const right = report.arms.find((arm) => arm.id === pair.right)?.label ?? pair.right
        return [
          `${left} ↔ ${right}`,
          String(pair.bothAnswered),
          String(pair.agree),
          formatPct(pair.agreementPct),
          String(pair.confidentBoth),
          String(pair.confidentAgree),
          formatPct(pair.confidentAgreementPct),
        ]
      })
    )
  )
  lines.push('')
  lines.push(
    `Agreement is choice equality over rows BOTH arms answered, matched by name. The ` +
      `confident columns restrict to rows where both arms answered with confidence ≥ ${CONFIDENCE_FLOOR.toFixed(2)}.`
  )
  lines.push('')
  if (report.duplicateCells > 0) {
    lines.push(
      `**Duplicate rows:** ${report.duplicateCells} (name, arm) cell(s) appeared more than once; ` +
        `agreement uses the last record for that cell, while coverage and cost count every call.`
    )
    lines.push('')
  }

  lines.push('## Confidence distribution (answered calls)')
  lines.push('')
  lines.push(
    table(
      ['Arm', ...CONFIDENCE_BUCKETS.map((bucket) => bucket.label), 'Mean', 'Median'],
      report.arms.map((arm) => [
        arm.label,
        ...arm.confidenceBuckets.map((bucket) => String(bucket.count)),
        formatConfidence(arm.meanConfidence),
        formatConfidence(arm.medianConfidence),
      ])
    )
  )
  lines.push('')

  lines.push('## Choice spread')
  lines.push('')
  lines.push(
    table(
      ['Arm', 'Distinct buckets', 'Top buckets'],
      report.arms.map((arm) => [
        arm.label,
        `${arm.distinctChoices}`,
        arm.topChoices.map((entry) => `${entry.choice} ${entry.count}`).join(', ') || '—',
      ])
    )
  )
  lines.push('')

  const failureRows = report.arms.flatMap((arm) =>
    arm.failures.map((failure) => [arm.label, failure.code, String(failure.count)])
  )
  lines.push('## Failures and coverage')
  lines.push('')
  if (failureRows.length === 0) {
    lines.push(`No failed calls: ${report.totalAnswered}/${report.totalCalls} answered.`)
  } else {
    lines.push(table(['Arm', 'Failure', 'Count'], failureRows))
    lines.push('')
    lines.push(
      `Answered ${report.totalAnswered}/${report.totalCalls} calls; every failure is one row, and the ` +
        `run continued (fail-soft per call).`
    )
  }
  lines.push('')

  lines.push('## Where the arms disagree')
  lines.push('')
  for (const pair of report.pairs) {
    const left = report.arms.find((arm) => arm.id === pair.left)?.label ?? pair.left
    const right = report.arms.find((arm) => arm.id === pair.right)?.label ?? pair.right
    lines.push(
      `### ${left} ↔ ${right} — ${pair.disagreements.length}/${pair.bothAnswered} rows ` +
        `(${formatPct(pair.bothAnswered > 0 ? (pair.disagreements.length / pair.bothAnswered) * 100 : null)})`
    )
    lines.push('')
    if (pair.disagreements.length === 0) {
      lines.push('No disagreements.')
    } else {
      lines.push(table(['Name', left, right], disagreementRows(pair)))
      if (pair.disagreements.length > 10) {
        lines.push('')
        lines.push(
          `_First 10 of ${pair.disagreements.length}; the full list is in \`report.json\`._`
        )
      }
    }
    lines.push('')
  }

  lines.push('## Reading')
  lines.push('')
  lines.push(
    '- No human labels are used: agreement is a consistency measure between two deciders, ' +
      'not accuracy. A shared wrong answer counts as agreement.'
  )
  lines.push(
    "- Cost is the API's own `usage.cost` per answered call, so it includes the provider's " +
      'real token accounting (the criteria prompt is large; token counts differ by tokenizer).'
  )
  lines.push(
    `- Latency is the wall time of the successful attempt (p50/p95 over answered calls). ` +
      `Coverage shows how many calls produced a usable answer.`
  )
  lines.push('')

  return lines.join('\n')
}
