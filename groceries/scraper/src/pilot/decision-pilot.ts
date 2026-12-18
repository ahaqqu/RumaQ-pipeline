import path from 'node:path'
import * as v from 'valibot'

import {
  createBudgetGuard,
  type AiUsage,
  type BudgetGuard,
  type BudgetSummary,
  type DecisionProvider,
} from '../ai/ports.js'
import { createDecisionProvider } from '../ai/registry.js'
import { BUCKETS, kategoriQuestion, TAXO_VERSION } from '../categorize/taxonomy.js'
import {
  DEFAULT_DECISION_GOLD_PATH,
  percentile,
  readAndValidateJson,
  wilsonInterval,
  writeFileAtomicSync,
} from './shared.js'

export const DEFAULT_DECISION_MAX_CALLS = 60
export const DEFAULT_DECISION_MAX_SPEND_USD = 0.25
export const CALIBRATION_TOLERANCE = 0.1

export const CONFIDENCE_BUCKETS: ReadonlyArray<{ label: string; min: number; max: number }> = [
  { label: '< 0.50', min: Number.NEGATIVE_INFINITY, max: 0.5 },
  { label: '0.50-0.60', min: 0.5, max: 0.6 },
  { label: '0.60-0.80', min: 0.6, max: 0.8 },
  { label: '0.80-0.95', min: 0.8, max: 0.95 },
  { label: '0.95-0.99', min: 0.95, max: 0.99 },
  { label: '>= 0.99', min: 0.99, max: Number.POSITIVE_INFINITY },
]

const decisionGoldItemSchema = v.object({
  id: v.string(),
  name: v.string(),
  expected: v.string(),
  rationale: v.string(),
  sourceEntryId: v.string(),
  previousExpected: v.optional(v.string()),
})

const decisionGoldFileSchema = v.object({
  version: v.literal(1),
  taxonomy: v.object({
    version: v.string(),
    hash: v.string(),
  }),
  items: v.pipe(v.array(decisionGoldItemSchema), v.minLength(1)),
})

export type DecisionGoldItem = v.InferOutput<typeof decisionGoldItemSchema>
export type DecisionGoldFile = v.InferOutput<typeof decisionGoldFileSchema>

export interface ConfidenceBucketSummary {
  label: string
  count: number
  correct: number
  accuracyPct: number | null
  meanConfidence: number | null
}

export interface DecisionBenchmarkItemResult {
  id: string
  name: string
  sourceEntryId: string
  expected: string
  answered: string
  confidence: number
  correct: boolean
  latencyMs: number
  usage: AiUsage
  probabilities: Readonly<Record<string, number>>
}

export interface DecisionBenchmarkMiss {
  id: string
  name: string
  sourceEntryId: string
  expected: string
  answered: string
  confidence: number
  rationale: string
}

export interface DecisionBenchmarkReport {
  schemaVersion: 1
  generatedAt: string
  provider: string
  model: string
  taxonomyVersion: string
  taxonomyHash: string
  bucketCount: number
  totalItems: number
  correctItems: number
  accuracy: number
  accuracyPct: number
  wilson95Ci: {
    low: number
    high: number
    lowPct: number
    highPct: number
    level: number
  } | null
  latencyMs: {
    p50: number | null
    p95: number | null
    max: number | null
  }
  cost: {
    totalUsd: number
    avgPerItemUsd: number | null
    costPerThousandUsd: number | null
    unpricedCalls: number
  }
  tokens: {
    inputTokens: number
    outputTokens: number
    thinkingTokens: number
    cachedInputTokens: number
    totalTokens: number
  }
  calibration: {
    items: number
    buckets: ConfidenceBucketSummary[]
    ece: number | null
    calibrated: boolean | null
  }
  misses: DecisionBenchmarkMiss[]
  results: DecisionBenchmarkItemResult[]
  budget: BudgetSummary
}

export interface DecisionPilotOptions {
  outDir: string
  maxCalls?: number
  maxSpendUsd?: number
  provider?: DecisionProvider
  apiKey?: string
  goldPath?: string
  budgetGuard?: BudgetGuard
  now?: () => Date
}

export interface DecisionPilotResult {
  report: DecisionBenchmarkReport
  jsonPath: string
  mdPath: string
}

/** Loads and validates `benchmarks/decisions/samples/gold.json` against the sealed 49 buckets. */
export function loadDecisionGold(goldPath = DEFAULT_DECISION_GOLD_PATH): DecisionGoldFile {
  const { parsed } = readAndValidateJson(goldPath, decisionGoldFileSchema, 'decision gold.json')
  if (parsed.taxonomy.version !== TAXO_VERSION) {
    throw new Error(
      `Decision gold taxonomy version "${parsed.taxonomy.version}" mismatches sealed "${TAXO_VERSION}"`
    )
  }
  const bucketSet = new Set(BUCKETS)
  if (bucketSet.size !== 49) {
    throw new Error(`Expected 49 sealed taxonomy buckets, got ${bucketSet.size}`)
  }
  for (const item of parsed.items) {
    if (!bucketSet.has(item.expected)) {
      throw new Error(
        `Decision gold item "${item.id}" references unknown bucket "${item.expected}"`
      )
    }
  }
  return parsed
}

function bucketLabelForConfidence(confidence: number): string {
  for (const bucket of CONFIDENCE_BUCKETS) {
    if (confidence >= bucket.min && confidence < bucket.max) {
      return bucket.label
    }
  }
  return CONFIDENCE_BUCKETS[CONFIDENCE_BUCKETS.length - 1]!.label
}

export function buildCalibration(
  results: readonly Pick<DecisionBenchmarkItemResult, 'confidence' | 'correct'>[]
): DecisionBenchmarkReport['calibration'] {
  const buckets: ConfidenceBucketSummary[] = CONFIDENCE_BUCKETS.map((bucket) => {
    const rows = results.filter((r) => bucketLabelForConfidence(r.confidence) === bucket.label)
    const correct = rows.filter((r) => r.correct).length
    const meanConfidence =
      rows.length > 0 ? rows.reduce((sum, r) => sum + r.confidence, 0) / rows.length : null
    return {
      label: bucket.label,
      count: rows.length,
      correct,
      accuracyPct: rows.length > 0 ? Math.round((correct / rows.length) * 10_000) / 100 : null,
      meanConfidence: meanConfidence === null ? null : Math.round(meanConfidence * 10_000) / 10_000,
    }
  })

  let weightedDiff = 0
  let counted = 0
  for (const bucket of buckets) {
    if (bucket.count === 0 || bucket.accuracyPct === null || bucket.meanConfidence === null)
      continue
    weightedDiff += bucket.count * Math.abs(bucket.accuracyPct / 100 - bucket.meanConfidence)
    counted += bucket.count
  }
  const ece = counted > 0 ? Math.round((weightedDiff / counted) * 10_000) / 10_000 : null

  return {
    items: results.length,
    buckets,
    ece,
    calibrated: ece === null ? null : ece <= CALIBRATION_TOLERANCE,
  }
}

/** Renders the decision pilot benchmark report as Markdown. */
export function renderDecisionBenchmarkMarkdown(report: DecisionBenchmarkReport): string {
  const lines: string[] = []
  lines.push(`# Decision Pilot Benchmark — \`${report.model}\``)
  lines.push('')
  lines.push(`- **Generated:** \`${report.generatedAt}\``)
  lines.push(`- **Provider / Model:** \`${report.provider}\` / \`${report.model}\``)
  lines.push(`- **Taxonomy:** \`${report.taxonomyVersion}\` (${report.bucketCount} sealed buckets)`)
  lines.push(
    `- **Accuracy:** ${report.correctItems}/${report.totalItems} (**${report.accuracyPct.toFixed(2)}%**)`
  )
  if (report.wilson95Ci) {
    lines.push(
      `- **95% Wilson CI:** [${report.wilson95Ci.lowPct.toFixed(2)}%, ${report.wilson95Ci.highPct.toFixed(2)}%]`
    )
  }
  lines.push(
    `- **Latency ms (p50 / p95 / max):** ${report.latencyMs.p50 ?? 'n/a'} / ${report.latencyMs.p95 ?? 'n/a'} / ${report.latencyMs.max ?? 'n/a'}`
  )
  lines.push(
    `- **Cost USD (total / avg / per 1k):** $${report.cost.totalUsd.toFixed(6)} / ${report.cost.avgPerItemUsd !== null ? `$${report.cost.avgPerItemUsd.toFixed(6)}` : 'n/a'} / ${report.cost.costPerThousandUsd !== null ? `$${report.cost.costPerThousandUsd.toFixed(4)}` : 'n/a'}`
  )
  lines.push(
    `- **Calibration ECE:** ${report.calibration.ece ?? 'n/a'} (calibrated=${String(report.calibration.calibrated)})`
  )
  lines.push('')
  lines.push('## Confidence Calibration Buckets')
  lines.push('')
  lines.push('| Bucket | Count | Correct | Accuracy % | Mean Confidence |')
  lines.push('| --- | ---: | ---: | ---: | ---: |')
  for (const bucket of report.calibration.buckets) {
    lines.push(
      `| ${bucket.label} | ${bucket.count} | ${bucket.correct} | ${bucket.accuracyPct !== null ? `${bucket.accuracyPct.toFixed(2)}%` : 'n/a'} | ${bucket.meanConfidence !== null ? bucket.meanConfidence.toFixed(4) : 'n/a'} |`
    )
  }
  lines.push('')
  lines.push(`## Misses (${report.misses.length})`)
  lines.push('')
  if (report.misses.length === 0) {
    lines.push('Zero misses — 100% accuracy on all 60 gold items.')
  } else {
    lines.push('| ID | Product Name | Expected | Answered | Confidence |')
    lines.push('| --- | --- | --- | --- | ---: |')
    for (const miss of report.misses) {
      lines.push(
        `| \`${miss.id}\` | ${miss.name} | \`${miss.expected}\` | \`${miss.answered}\` | ${miss.confidence.toFixed(4)} |`
      )
    }
  }
  lines.push('')
  return lines.join('\n')
}

/**
 * Runs the Gate C2 decision benchmark across all 60 items in `benchmarks/decisions/samples/gold.json`
 * against `DecisionProvider` (`gemini-decision-1`) under `BudgetGuard`.
 */
export async function runDecisionPilot(
  options: DecisionPilotOptions
): Promise<DecisionPilotResult> {
  const now = options.now ?? (() => new Date())
  const gold = loadDecisionGold(options.goldPath)
  const question = kategoriQuestion().kategori

  const budgetGuard =
    options.budgetGuard ??
    createBudgetGuard({
      maxCalls: options.maxCalls ?? DEFAULT_DECISION_MAX_CALLS,
      maxSpendUsd: options.maxSpendUsd ?? DEFAULT_DECISION_MAX_SPEND_USD,
    })

  const provider =
    options.provider ??
    createDecisionProvider({
      apiKey: options.apiKey,
    })

  const results: DecisionBenchmarkItemResult[] = []
  const misses: DecisionBenchmarkMiss[] = []
  const latencies: number[] = []
  let pricedCalls = 0

  for (const item of gold.items) {
    budgetGuard.assertCanSpend()

    const started = performance.now()
    const res = await provider.decideChoice({
      questionId: 'kategori',
      input: item.name,
      instructions: question.instructions,
      criteria: question.criteria,
    })
    const latencyMs = Math.round((performance.now() - started) * 100) / 100
    latencies.push(latencyMs)

    budgetGuard.record(res.usage)
    if (res.usage.estimatedCostUsd !== null) {
      pricedCalls += 1
    }

    const correct = res.choice === item.expected
    results.push({
      id: item.id,
      name: item.name,
      sourceEntryId: item.sourceEntryId,
      expected: item.expected,
      answered: res.choice,
      confidence: res.confidence,
      correct,
      latencyMs,
      usage: res.usage,
      probabilities: res.probabilities,
    })

    if (!correct) {
      misses.push({
        id: item.id,
        name: item.name,
        sourceEntryId: item.sourceEntryId,
        expected: item.expected,
        answered: res.choice,
        confidence: res.confidence,
        rationale: item.rationale,
      })
    }
  }

  misses.sort((a, b) => b.confidence - a.confidence || a.id.localeCompare(b.id))

  const budget = budgetGuard.summary()
  const totalItems = results.length
  const correctItems = results.filter((r) => r.correct).length
  const accuracy = totalItems > 0 ? correctItems / totalItems : 0
  const accuracyPct = Math.round(accuracy * 10_000) / 100

  const report: DecisionBenchmarkReport = {
    schemaVersion: 1,
    generatedAt: now().toISOString(),
    provider: provider.provider,
    model: provider.model,
    taxonomyVersion: gold.taxonomy.version,
    taxonomyHash: gold.taxonomy.hash,
    bucketCount: BUCKETS.length,
    totalItems,
    correctItems,
    accuracy,
    accuracyPct,
    wilson95Ci: wilsonInterval(correctItems, totalItems),
    latencyMs: {
      p50: percentile(latencies, 0.5),
      p95: percentile(latencies, 0.95),
      max: latencies.length > 0 ? Math.max(...latencies) : null,
    },
    cost: {
      totalUsd: budget.spendUsd,
      avgPerItemUsd: pricedCalls > 0 ? budget.spendUsd / pricedCalls : null,
      costPerThousandUsd: pricedCalls > 0 ? (budget.spendUsd / pricedCalls) * 1000 : null,
      unpricedCalls: budget.unpricedCalls,
    },
    tokens: {
      inputTokens: budget.inputTokens,
      outputTokens: budget.outputTokens,
      thinkingTokens: budget.thinkingTokens,
      cachedInputTokens: budget.cachedInputTokens,
      totalTokens: budget.totalTokens,
    },
    calibration: buildCalibration(results),
    misses,
    results,
    budget,
  }

  const outDir = path.resolve(options.outDir)
  const jsonPath = path.join(outDir, 'decision-benchmark.json')
  const mdPath = path.join(outDir, 'decision-benchmark.md')

  writeFileAtomicSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`)
  writeFileAtomicSync(mdPath, renderDecisionBenchmarkMarkdown(report))

  return { report, jsonPath, mdPath }
}
