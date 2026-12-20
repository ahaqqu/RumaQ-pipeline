import { existsSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import * as v from 'valibot'

import {
  CANONICALIZATION_PROMPT_VERSION,
  stripLeadingBrandFromName,
} from '../ai/canonicalization-schema.js'
import {
  createBudgetGuard,
  type BudgetGuard,
  type BudgetSummary,
  type CanonicalizationInputItem,
  type CanonicalizationProvider,
  type CanonicalizedItemDraft,
  type DecisionProvider,
} from '../ai/ports.js'
import type { EvidenceMimeType } from '@rumaq/contract-v2'
import { GoogleAiProviderError } from '../ai/google-ai-studio.js'
import { createCanonicalizationProvider, createDecisionProvider } from '../ai/registry.js'
import { BUCKETS, kategoriQuestion } from '../categorize/taxonomy.js'
import { createDecodedPageCache } from '../enrichment/index.js'
import { buildCalibration, type DecisionBenchmarkReport } from './decision-pilot.js'
import {
  assertNonSymlinkDirectory,
  percentile,
  readAndValidateJson,
  readRegularFileBytes,
  sha256Hex,
  wilsonInterval,
  writeFileAtomicSync,
} from './shared.js'

export const DEFAULT_BENCHMARK_MAX_CALLS = 60
export const DEFAULT_BENCHMARK_MAX_SPEND_USD = 0.5
export const DEFAULT_BENCHMARK_BATCH_SIZE = 18
export const BENCHMARK_PROMOTION_THRESHOLD = 0.8

export type BenchmarkArm = 'A' | 'B' | 'C'

const benchmarkCorpusItemSchema = v.object({
  id: v.pipe(v.string(), v.minLength(1)),
  subset: v.picklist(['low_confidence', 'multi_size']),
  tileNo: v.pipe(v.number(), v.integer(), v.minValue(1)),
  rawName: v.pipe(v.string(), v.minLength(1)),
  rawBrand: v.nullable(v.string()),
  sizeRaw: v.nullable(v.string()),
  sizeValue: v.nullable(v.number()),
  sizeUnit: v.nullable(v.string()),
  pack: v.nullable(v.string()),
  form: v.nullable(v.string()),
  variant: v.nullable(v.string()),
  shelfPriceIdr: v.nullable(v.number()),
  memberPriceIdr: v.nullable(v.number()),
  promoLabels: v.optional(v.array(v.string()), []),
  notes: v.nullable(v.string()),
  baselineSlug: v.optional(v.nullable(v.string()), null),
  baselineConfidence: v.optional(v.nullable(v.number()), null),
  expectedCategorySlug: v.optional(v.nullable(v.string()), null),
  expectedIsMultiSizeBundle: v.optional(v.nullable(v.boolean()), null),
  expectedSplitCount: v.optional(v.nullable(v.number()), null),
  pageSha256Hex: v.optional(v.nullable(v.string()), null),
  pageMimeType: v.optional(v.nullable(v.picklist(['image/jpeg', 'image/png', 'image/webp'])), null),
  box2d: v.optional(v.nullable(v.tuple([v.number(), v.number(), v.number(), v.number()])), null),
})

export const benchmarkCorpusSchema = v.object({
  schemaVersion: v.literal(1),
  items: v.pipe(v.array(benchmarkCorpusItemSchema), v.minLength(1)),
})

export type BenchmarkCorpusItem = v.InferOutput<typeof benchmarkCorpusItemSchema>
export type BenchmarkCorpus = v.InferOutput<typeof benchmarkCorpusSchema>

export interface CanonicalizerBenchmarkOptions {
  corpusPath?: string
  freezeDir: string
  outDir: string
  dryRun?: boolean
  confirmPaid?: boolean
  maxCalls?: number
  maxSpendUsd?: number
  batchSize?: number
  arms?: readonly BenchmarkArm[]
  canonicalizationProvider?: CanonicalizationProvider
  decisionProvider?: DecisionProvider
  apiKey?: string
  budgetGuard?: BudgetGuard
  now?: () => Date
  log?: (line: string) => void
}

export interface ArmDecisionMetrics {
  evaluatedItems: number
  promotedCount: number
  promotedRatePct: number | null
  correctAll: number
  accuracyAllPct: number | null
  correctPromoted: number
  accuracyPromotedPct: number | null
  catastrophicHighConfMisses: number
  wilson95CiAll: ReturnType<typeof wilsonInterval> | null
  calibration: DecisionBenchmarkReport['calibration'] | null
  latencyMs: {
    p50: number | null
    p95: number | null
    max: number | null
  }
}

export interface CanonicalizerQualityMetrics {
  totalItems: number
  schemaAdherentCount: number
  schemaAdherencePct: number
  brandDuplicationCount: number
  hallucinatedPriceCount: number
  splitClassificationEvaluated: number
  splitClassificationCorrect: number
  splitClassificationPct: number | null
}

export interface CanonicalizerBenchmarkReport {
  schemaVersion: 1
  generatedAt: string
  dryRun: boolean
  corpusItems: number
  lowConfidenceItems: number
  multiSizeItems: number
  armsExecuted: BenchmarkArm[]
  canonicalizerQuality: CanonicalizerQualityMetrics | null
  armA: ArmDecisionMetrics | null
  armB: ArmDecisionMetrics | null
  armC: ArmDecisionMetrics | null
  budget: BudgetSummary
  goNoGo: {
    canonicalizerPassed: boolean | null
    multimodalPromotionPassed: boolean | null
    multimodalAccuracyPassed: boolean | null
    multimodalCalibrationPassed: boolean | null
    recommendEnableMultimodalRetry: boolean | null
  }
}

export interface CanonicalizerBenchmarkResult {
  report: CanonicalizerBenchmarkReport
  jsonPath?: string
  mdPath?: string
}

export class BenchmarkConfirmPaidRequiredError extends Error {
  readonly exitCode = 2

  constructor() {
    super(
      '[v2-canonicalizer-benchmark] refused: --confirm-paid is required before executing paid AI calls (default is --dry-run)'
    )
    this.name = 'BenchmarkConfirmPaidRequiredError'
  }
}

function defaultFreezeDir(): string {
  return (
    process.env.RUMAQ_GOLD_FREEZE_DIR ||
    path.join(homedir(), '.local', 'share', 'rumaq-gold', 'superindo-campaign-a')
  )
}

function defaultOutDir(): string {
  return (
    process.env.RUMAQ_PILOT_OUT_DIR ||
    path.join(homedir(), '.local', 'share', 'rumaq-gold', 'canonicalizer-benchmark')
  )
}

function formatDecisionInputFromDraft(draft: CanonicalizedItemDraft): string {
  const parts: string[] = []
  const lowerName = draft.name.toLowerCase()
  if (draft.brand && !lowerName.includes(draft.brand.toLowerCase())) {
    parts.push(draft.brand)
  }
  parts.push(draft.name)
  if (draft.variant && !lowerName.includes(draft.variant.toLowerCase())) {
    parts.push(draft.variant)
  }
  if (draft.sizeLabel && !lowerName.includes(draft.sizeLabel.toLowerCase())) {
    parts.push(draft.sizeLabel)
  }
  if (draft.packLabel && !lowerName.includes(draft.packLabel.toLowerCase())) {
    parts.push(draft.packLabel)
  }
  if (draft.form && !lowerName.includes(draft.form.toLowerCase())) {
    parts.push(draft.form)
  }
  return parts.join(' ').trim()
}

function summarizeDecisionArm(
  rows: ReadonlyArray<{
    answered: string | null
    confidence: number | null
    expected: string | null
    latencyMs?: number
  }>
): ArmDecisionMetrics {
  const evaluated = rows.filter((r) => r.answered !== null && r.confidence !== null)
  const promoted = evaluated.filter((r) => r.confidence! >= BENCHMARK_PROMOTION_THRESHOLD)
  const withExpected = evaluated.filter((r) => r.expected !== null)
  const correctAll = withExpected.filter((r) => r.answered === r.expected).length
  const promotedWithExpected = promoted.filter((r) => r.expected !== null)
  const correctPromoted = promotedWithExpected.filter((r) => r.answered === r.expected).length
  const catastrophicHighConfMisses = withExpected.filter(
    (r) => r.confidence! >= 0.9 && r.answered !== r.expected
  ).length

  const calRows = withExpected.map((r) => ({
    confidence: r.confidence!,
    correct: r.answered === r.expected,
  }))
  const latencies = rows
    .map((r) => r.latencyMs)
    .filter((n): n is number => typeof n === 'number' && Number.isFinite(n))

  return {
    evaluatedItems: evaluated.length,
    promotedCount: promoted.length,
    promotedRatePct:
      evaluated.length > 0 ? Math.round((promoted.length / evaluated.length) * 10_000) / 100 : null,
    correctAll,
    accuracyAllPct:
      withExpected.length > 0
        ? Math.round((correctAll / withExpected.length) * 10_000) / 100
        : null,
    correctPromoted,
    accuracyPromotedPct:
      promotedWithExpected.length > 0
        ? Math.round((correctPromoted / promotedWithExpected.length) * 10_000) / 100
        : null,
    catastrophicHighConfMisses,
    wilson95CiAll: withExpected.length > 0 ? wilsonInterval(correctAll, withExpected.length) : null,
    calibration: calRows.length > 0 ? buildCalibration(calRows) : null,
    latencyMs: {
      p50: percentile(latencies, 0.5),
      p95: percentile(latencies, 0.95),
      max: latencies.length > 0 ? Math.max(...latencies) : null,
    },
  }
}

function loadFrozenPageBytesFromDir(
  freezeDir: string,
  sha256: string,
  mimeType: EvidenceMimeType
): Uint8Array {
  const ext = mimeType === 'image/png' ? 'png' : mimeType === 'image/webp' ? 'webp' : 'jpg'
  const candidates = [
    path.join(freezeDir, 'pages', `${sha256}.${ext}`),
    path.join(freezeDir, 'pages', `${sha256}.jpg`),
    path.join(freezeDir, 'pages', `${sha256}.jpeg`),
    path.join(freezeDir, 'pages', `${sha256}.png`),
  ]
  const foundPath = candidates.find((candidate) => existsSync(candidate))
  if (!foundPath) {
    throw new Error(`Frozen page image not found in ${freezeDir}/pages for sha256=${sha256}`)
  }
  const bytes = readRegularFileBytes(foundPath, `frozen page ${sha256}`)
  const actualSha = sha256Hex(bytes)
  if (actualSha !== sha256) {
    throw new Error(
      `Frozen page SHA-256 mismatch at ${foundPath}: expected ${sha256}, computed ${actualSha}`
    )
  }
  return new Uint8Array(bytes)
}

function renderBenchmarkMarkdown(report: CanonicalizerBenchmarkReport): string {
  const lines: string[] = []
  lines.push('# Campaign A Canonicalizer & Multimodal Decision Benchmark (`#932`)')
  lines.push('')
  lines.push(`- **Generated:** \`${report.generatedAt}\``)
  lines.push(
    `- **Corpus Items:** ${report.corpusItems} (${report.lowConfidenceItems} low-confidence, ${report.multiSizeItems} multi-size/noisy)`
  )
  lines.push(`- **Arms Executed:** ${report.armsExecuted.join(', ')}`)
  lines.push(
    `- **Budget Used:** ${report.budget.callsUsed}/${report.budget.maxCalls} calls · $${report.budget.spendUsd.toFixed(6)} / $${report.budget.maxSpendUsd.toFixed(2)}`
  )
  lines.push('')

  if (report.canonicalizerQuality) {
    const q = report.canonicalizerQuality
    lines.push('## Canonicalizer Quality')
    lines.push('')
    lines.push(
      `- Schema Adherence: ${q.schemaAdherentCount}/${q.totalItems} (${q.schemaAdherencePct.toFixed(2)}%)`
    )
    lines.push(`- Brand Duplication Violations: ${q.brandDuplicationCount}`)
    lines.push(`- Hallucinated Prices: ${q.hallucinatedPriceCount}`)
    lines.push(
      `- Split vs Flavor-Family Classification: ${q.splitClassificationCorrect}/${q.splitClassificationEvaluated} (${q.splitClassificationPct !== null ? `${q.splitClassificationPct.toFixed(2)}%` : 'n/a'})`
    )
    lines.push('')
  }

  lines.push('## Decision Arms Comparison')
  lines.push('')
  lines.push(
    '| Arm | Evaluated | Promoted (>= 0.80) | All Accuracy | Promoted Accuracy | >=0.90 Misses | ECE |'
  )
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: |')
  for (const [label, arm] of [
    ['Arm A (Baseline)', report.armA],
    ['Arm B (Canonicalized Text)', report.armB],
    ['Arm C (Canonicalized + Crop)', report.armC],
  ] as const) {
    if (!arm) continue
    lines.push(
      `| ${label} | ${arm.evaluatedItems} | ${arm.promotedCount} (${arm.promotedRatePct ?? 'n/a'}%) | ${arm.accuracyAllPct ?? 'n/a'}% | ${arm.accuracyPromotedPct ?? 'n/a'}% | ${arm.catastrophicHighConfMisses} | ${arm.calibration?.ece ?? 'n/a'} |`
    )
  }
  lines.push('')
  lines.push('## Go / No-Go Verdict')
  lines.push('')
  lines.push(`- Canonicalizer Passed: \`${String(report.goNoGo.canonicalizerPassed)}\``)
  lines.push(
    `- Multimodal Promotion Passed: \`${String(report.goNoGo.multimodalPromotionPassed)}\``
  )
  lines.push(`- Multimodal Accuracy Passed: \`${String(report.goNoGo.multimodalAccuracyPassed)}\``)
  lines.push(
    `- Multimodal Calibration Passed: \`${String(report.goNoGo.multimodalCalibrationPassed)}\``
  )
  lines.push(
    `- Recommend Enabling Multimodal Retry by Default: \`${String(report.goNoGo.recommendEnableMultimodalRetry)}\``
  )
  return `${lines.join('\n')}\n`
}

/**
 * Executes the OD4=A Campaign A Canonicalizer + Multimodal Decision Benchmark.
 * Defaults to `--dry-run` (0 paid calls). Paid execution requires `confirmPaid: true`
 * and runs under a fail-closed `BudgetGuard` (`maxCalls: 60`, `maxSpendUsd: 0.50` default).
 */
export async function runCanonicalizerBenchmark(
  options: CanonicalizerBenchmarkOptions
): Promise<CanonicalizerBenchmarkResult> {
  const dryRun = options.dryRun ?? true
  const confirmPaid = options.confirmPaid ?? false
  const maxCalls = options.maxCalls ?? DEFAULT_BENCHMARK_MAX_CALLS
  const maxSpendUsd = options.maxSpendUsd ?? DEFAULT_BENCHMARK_MAX_SPEND_USD
  const batchSize = options.batchSize ?? DEFAULT_BENCHMARK_BATCH_SIZE
  const arms: BenchmarkArm[] =
    options.arms && options.arms.length > 0 ? [...options.arms] : ['A', 'B', 'C']
  const now = options.now ?? (() => new Date())
  const log = options.log ?? (() => {})

  if (!dryRun && !confirmPaid) {
    throw new BenchmarkConfirmPaidRequiredError()
  }
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 50) {
    throw new RangeError(`batchSize must be an integer in 1..50, got ${batchSize}`)
  }

  const budgetGuard = options.budgetGuard ?? createBudgetGuard({ maxCalls, maxSpendUsd })

  const defaultCorpusPath = path.join(options.freezeDir, 'canonicalizer-benchmark-corpus.json')
  const resolvedCorpusPath =
    options.corpusPath ?? (existsSync(defaultCorpusPath) ? defaultCorpusPath : undefined)

  if (!resolvedCorpusPath) {
    if (!dryRun) {
      throw new Error(
        `Missing benchmark corpus JSON: pass --corpus=<path> or place canonicalizer-benchmark-corpus.json in ${options.freezeDir}`
      )
    }
    log(
      `[v2-canonicalizer-benchmark] dry-run corpus=not_provided estimatedCalls=44 maxCalls=${maxCalls} maxSpendUsd=$${maxSpendUsd.toFixed(2)} arms=${arms.join(',')} spend=$0.000000`
    )
    return {
      report: {
        schemaVersion: 1,
        generatedAt: now().toISOString(),
        dryRun: true,
        corpusItems: 0,
        lowConfidenceItems: 0,
        multiSizeItems: 0,
        armsExecuted: arms,
        canonicalizerQuality: null,
        armA: null,
        armB: null,
        armC: null,
        budget: budgetGuard.summary(),
        goNoGo: {
          canonicalizerPassed: null,
          multimodalPromotionPassed: null,
          multimodalAccuracyPassed: null,
          multimodalCalibrationPassed: null,
          recommendEnableMultimodalRetry: null,
        },
      },
    }
  }

  const { parsed: corpus } = readAndValidateJson(
    resolvedCorpusPath,
    benchmarkCorpusSchema,
    'benchmark corpus'
  )

  const bucketSet = new Set<string>(BUCKETS)
  for (const item of corpus.items) {
    if (item.expectedCategorySlug && !bucketSet.has(item.expectedCategorySlug)) {
      throw new Error(
        `Benchmark item "${item.id}" references unknown taxonomy slug "${item.expectedCategorySlug}"`
      )
    }
  }

  const lowConfItems = corpus.items.filter((i) => i.subset === 'low_confidence')
  const multiSizeItems = corpus.items.filter((i) => i.subset === 'multi_size')

  // Validate Arm C frozen pages upfront so dry-run catches missing/corrupt freeze images.
  const pageBytesBySha = new Map<string, { bytes: Uint8Array; mimeType: EvidenceMimeType }>()
  if (arms.includes('C')) {
    const needsFreeze = lowConfItems.some((i) => i.pageSha256Hex && i.box2d)
    if (needsFreeze) {
      assertNonSymlinkDirectory(options.freezeDir, 'freeze-dir')
      for (const item of lowConfItems) {
        if (!item.pageSha256Hex || !item.box2d) continue
        const mime: EvidenceMimeType = item.pageMimeType ?? 'image/jpeg'
        if (!pageBytesBySha.has(item.pageSha256Hex)) {
          const bytes = loadFrozenPageBytesFromDir(options.freezeDir, item.pageSha256Hex, mime)
          pageBytesBySha.set(item.pageSha256Hex, { bytes, mimeType: mime })
        }
      }
    }
  }

  const plannedCanonCalls =
    arms.includes('B') || arms.includes('C') ? Math.ceil(corpus.items.length / batchSize) : 0
  const plannedArmBCalls = arms.includes('B') ? lowConfItems.length : 0
  const plannedArmCCalls = arms.includes('C')
    ? lowConfItems.filter((i) => i.pageSha256Hex && i.box2d).length
    : 0
  const plannedCalls = plannedCanonCalls + plannedArmBCalls + plannedArmCCalls

  if (dryRun) {
    log(
      `[v2-canonicalizer-benchmark] dry-run corpusItems=${corpus.items.length} lowConf=${lowConfItems.length} multiSize=${multiSizeItems.length} plannedCalls=${plannedCalls} maxCalls=${maxCalls} maxSpendUsd=$${maxSpendUsd.toFixed(2)} arms=${arms.join(',')} spend=$0.000000`
    )
    return {
      report: {
        schemaVersion: 1,
        generatedAt: now().toISOString(),
        dryRun: true,
        corpusItems: corpus.items.length,
        lowConfidenceItems: lowConfItems.length,
        multiSizeItems: multiSizeItems.length,
        armsExecuted: arms,
        canonicalizerQuality: null,
        armA: null,
        armB: null,
        armC: null,
        budget: budgetGuard.summary(),
        goNoGo: {
          canonicalizerPassed: null,
          multimodalPromotionPassed: null,
          multimodalAccuracyPassed: null,
          multimodalCalibrationPassed: null,
          recommendEnableMultimodalRetry: null,
        },
      },
    }
  }

  const armA = arms.includes('A')
    ? summarizeDecisionArm(
        lowConfItems.map((i) => ({
          answered: i.baselineSlug,
          confidence: i.baselineConfidence,
          expected: i.expectedCategorySlug,
        }))
      )
    : null

  const draftById = new Map<string, CanonicalizedItemDraft>()
  let canonicalizerQuality: CanonicalizerQualityMetrics | null = null

  if (arms.includes('B') || arms.includes('C')) {
    const canonProvider =
      options.canonicalizationProvider ?? createCanonicalizationProvider({ apiKey: options.apiKey })

    for (let offset = 0; offset < corpus.items.length; offset += batchSize) {
      const batch = corpus.items.slice(offset, offset + batchSize)
      budgetGuard.assertCanSpend()
      const inputItems: CanonicalizationInputItem[] = batch.map((item) => ({
        extractionItemId: item.id,
        tileNo: item.tileNo,
        rawName: item.rawName,
        rawBrand: item.rawBrand,
        sizeRaw: item.sizeRaw,
        sizeValue: item.sizeValue,
        sizeUnit: item.sizeUnit,
        pack: item.pack,
        form: item.form,
        variant: item.variant,
        shelfPriceIdr: item.shelfPriceIdr,
        memberPriceIdr: item.memberPriceIdr,
        promoLabels: item.promoLabels,
        notes: item.notes,
      }))
      const res = await canonProvider.canonicalizeBatch({
        items: inputItems,
        promptVersion: CANONICALIZATION_PROMPT_VERSION,
        thinkingLevel: 'low',
      })
      budgetGuard.record(res.usage)
      for (const draft of res.items) {
        draftById.set(draft.extractionItemId, draft)
      }
    }

    let schemaAdherentCount = 0
    let brandDuplicationCount = 0
    let hallucinatedPriceCount = 0
    let splitEvaluated = 0
    let splitCorrect = 0

    for (const item of corpus.items) {
      const draft = draftById.get(item.id)
      if (!draft) continue
      const stripped = stripLeadingBrandFromName(draft.name, draft.brand)
      const hasBrandDup = stripped !== draft.name
      if (hasBrandDup) brandDuplicationCount += 1

      const validPairing = (draft.sizeValue === null) === (draft.sizeUnit === null)
      if (draft.name.trim().length > 0 && validPairing && !hasBrandDup) {
        schemaAdherentCount += 1
      }

      const allowedPrices = new Set<number>()
      if (item.shelfPriceIdr !== null) allowedPrices.add(item.shelfPriceIdr)
      if (item.memberPriceIdr !== null) allowedPrices.add(item.memberPriceIdr)
      for (const splitSku of draft.suggestedSplitSkus) {
        if (splitSku.shelfPriceIdr !== null && !allowedPrices.has(splitSku.shelfPriceIdr)) {
          hallucinatedPriceCount += 1
        }
        if (splitSku.memberPriceIdr !== null && !allowedPrices.has(splitSku.memberPriceIdr)) {
          hallucinatedPriceCount += 1
        }
      }

      if (item.expectedIsMultiSizeBundle !== null) {
        splitEvaluated += 1
        const bundleMatches = draft.isMultiSizeBundle === item.expectedIsMultiSizeBundle
        const countMatches =
          item.expectedSplitCount === null ||
          draft.suggestedSplitSkus.length === item.expectedSplitCount
        if (bundleMatches && countMatches) {
          splitCorrect += 1
        }
      }
    }

    canonicalizerQuality = {
      totalItems: corpus.items.length,
      schemaAdherentCount,
      schemaAdherencePct: Math.round((schemaAdherentCount / corpus.items.length) * 10_000) / 100,
      brandDuplicationCount,
      hallucinatedPriceCount,
      splitClassificationEvaluated: splitEvaluated,
      splitClassificationCorrect: splitCorrect,
      splitClassificationPct:
        splitEvaluated > 0 ? Math.round((splitCorrect / splitEvaluated) * 10_000) / 100 : null,
    }
  }

  const question = kategoriQuestion().kategori
  let decisionProvider: DecisionProvider | null = options.decisionProvider ?? null
  const getDecisionProvider = () => {
    if (!decisionProvider) {
      decisionProvider = createDecisionProvider({ apiKey: options.apiKey })
    }
    return decisionProvider
  }

  let armB: ArmDecisionMetrics | null = null
  if (arms.includes('B')) {
    const armBRows: Array<{
      answered: string | null
      confidence: number | null
      expected: string | null
      latencyMs: number
    }> = []
    for (const item of lowConfItems) {
      const draft = draftById.get(item.id)
      const text = draft ? formatDecisionInputFromDraft(draft) : item.rawName
      budgetGuard.assertCanSpend()
      const startedAt = Date.now()
      const res = await getDecisionProvider().decideChoice({
        questionId: 'kategori',
        input: text,
        instructions: question.instructions,
        criteria: question.criteria,
      })
      const latencyMs = Math.max(0, Date.now() - startedAt)
      budgetGuard.record(res.usage)
      armBRows.push({
        answered: res.choice,
        confidence: res.confidence,
        expected: item.expectedCategorySlug,
        latencyMs,
      })
    }
    armB = summarizeDecisionArm(armBRows)
  }

  let armC: ArmDecisionMetrics | null = null
  if (arms.includes('C')) {
    const pageCache = createDecodedPageCache()
    const armCRows: Array<{
      answered: string | null
      confidence: number | null
      expected: string | null
      latencyMs: number
    }> = []
    for (const item of lowConfItems) {
      if (!item.pageSha256Hex || !item.box2d) continue
      const pageData = pageBytesBySha.get(item.pageSha256Hex)
      if (!pageData) continue
      const crop = pageCache.cropTile(
        item.pageSha256Hex,
        pageData.bytes,
        pageData.mimeType,
        item.box2d
      )
      if (!crop) continue
      const draft = draftById.get(item.id)
      const text = draft ? formatDecisionInputFromDraft(draft) : item.rawName
      budgetGuard.assertCanSpend()
      const startedAt = Date.now()
      const res = await getDecisionProvider().decideChoice({
        questionId: 'kategori',
        input: text,
        image: {
          bytes: crop.bytes,
          mimeType: crop.mimeType,
          resolution: 'medium',
        },
        instructions: question.instructions,
        criteria: question.criteria,
      })
      const latencyMs = Math.max(0, Date.now() - startedAt)
      budgetGuard.record(res.usage)
      armCRows.push({
        answered: res.choice,
        confidence: res.confidence,
        expected: item.expectedCategorySlug,
        latencyMs,
      })
    }
    pageCache.clear()
    armC = summarizeDecisionArm(armCRows)
  }

  const canonicalizerPassed = canonicalizerQuality
    ? canonicalizerQuality.schemaAdherencePct >= 95 &&
      canonicalizerQuality.hallucinatedPriceCount === 0 &&
      (canonicalizerQuality.splitClassificationPct === null ||
        canonicalizerQuality.splitClassificationPct >= 90)
    : null
  const multimodalPromotionPassed =
    armC && armC.promotedRatePct !== null ? armC.promotedRatePct >= 50 : null
  const multimodalAccuracyPassed =
    armC && armC.accuracyPromotedPct !== null
      ? armC.accuracyPromotedPct >= 95 && armC.catastrophicHighConfMisses === 0
      : null
  const multimodalCalibrationPassed =
    armC?.calibration?.ece !== null && armC?.calibration?.ece !== undefined
      ? armC.calibration.ece <= 0.1
      : null
  const recommendEnableMultimodalRetry =
    multimodalPromotionPassed !== null &&
    multimodalAccuracyPassed !== null &&
    multimodalCalibrationPassed !== null
      ? multimodalPromotionPassed && multimodalAccuracyPassed && multimodalCalibrationPassed
      : null

  const report: CanonicalizerBenchmarkReport = {
    schemaVersion: 1,
    generatedAt: now().toISOString(),
    dryRun: false,
    corpusItems: corpus.items.length,
    lowConfidenceItems: lowConfItems.length,
    multiSizeItems: multiSizeItems.length,
    armsExecuted: arms,
    canonicalizerQuality,
    armA,
    armB,
    armC,
    budget: budgetGuard.summary(),
    goNoGo: {
      canonicalizerPassed,
      multimodalPromotionPassed,
      multimodalAccuracyPassed,
      multimodalCalibrationPassed,
      recommendEnableMultimodalRetry,
    },
  }

  mkdirSync(options.outDir, { recursive: true })
  const jsonPath = path.join(options.outDir, 'canonicalizer-benchmark-report.json')
  const mdPath = path.join(options.outDir, 'canonicalizer-benchmark-report.md')
  writeFileAtomicSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`)
  writeFileAtomicSync(mdPath, renderBenchmarkMarkdown(report))

  log(
    `[v2-canonicalizer-benchmark] ok calls=${report.budget.callsUsed} spend=$${report.budget.spendUsd.toFixed(6)} json=${jsonPath}`
  )
  return { report, jsonPath, mdPath }
}

export function benchmarkUsageText(): string {
  return [
    'Usage: scripts/v2-canonicalizer-benchmark.sh [options]',
    '',
    'OD4=A Campaign A Canonicalizer & Multimodal Decision Benchmark (36-item corpus)',
    '',
    'Modes (default: --dry-run):',
    '  --dry-run               Validate corpus & frozen pages; print plan (DEFAULT, $0 spend)',
    '  --confirm-paid          Permit paid AI calls under BudgetGuard caps',
    '',
    'Options:',
    '  --corpus=<path>         Path to exported Campaign A benchmark corpus JSON',
    '  --freeze-dir=<dir>      Off-git freeze dir with pages/<sha256>.jpg',
    '  --out-dir=<dir>         Off-git report output dir',
    `  --max-spend-usd=<n>     Hard USD spend cap (default: ${DEFAULT_BENCHMARK_MAX_SPEND_USD.toFixed(2)})`,
    `  --max-calls=<n>         Hard AI call cap (default: ${DEFAULT_BENCHMARK_MAX_CALLS})`,
    `  --batch-size=<n>        Canonicalizer batch size 1..50 (default: ${DEFAULT_BENCHMARK_BATCH_SIZE})`,
    '  --arms=<A,B,C>          Comma-separated arms to execute (default: A,B,C)',
    '  -h, --help              Show this help text',
    '',
    'Refused:',
    '  --publish / --publish=* Hard-refused (exit 2): benchmark never publishes.',
  ].join('\n')
}

export async function runCanonicalizerBenchmarkCli(
  argv: readonly string[],
  io: {
    stdout?: (msg: string) => void
    stderr?: (msg: string) => void
    canonicalizationProvider?: CanonicalizationProvider
    decisionProvider?: DecisionProvider
    apiKey?: string
  } = {}
): Promise<number> {
  const stdout = io.stdout ?? ((msg: string) => process.stdout.write(msg))
  const stderr = io.stderr ?? ((msg: string) => process.stderr.write(msg))

  let dryRunFlag = false
  let confirmPaidFlag = false
  let corpusPath: string | undefined
  let freezeDir = defaultFreezeDir()
  let outDir = defaultOutDir()
  let maxSpendUsd = DEFAULT_BENCHMARK_MAX_SPEND_USD
  let maxCalls = DEFAULT_BENCHMARK_MAX_CALLS
  let batchSize = DEFAULT_BENCHMARK_BATCH_SIZE
  let arms: BenchmarkArm[] = ['A', 'B', 'C']

  for (const arg of argv) {
    if (arg === '-h' || arg === '--help') {
      stdout(`${benchmarkUsageText()}\n`)
      return 0
    }
    if (arg === '--publish' || arg.startsWith('--publish=')) {
      stderr(
        '[v2-canonicalizer-benchmark] refused: benchmark never publishes (--publish is forbidden)\n'
      )
      return 2
    }
    if (arg === '--dry-run') {
      dryRunFlag = true
      continue
    }
    if (arg === '--confirm-paid') {
      confirmPaidFlag = true
      continue
    }
    if (arg.startsWith('--corpus=')) {
      corpusPath = arg.slice('--corpus='.length).trim()
      if (!corpusPath) {
        stderr('[v2-canonicalizer-benchmark] --corpus requires a non-empty value\n')
        return 2
      }
      continue
    }
    if (arg.startsWith('--freeze-dir=')) {
      freezeDir = arg.slice('--freeze-dir='.length).trim()
      if (!freezeDir) {
        stderr('[v2-canonicalizer-benchmark] --freeze-dir requires a non-empty value\n')
        return 2
      }
      continue
    }
    if (arg.startsWith('--out-dir=')) {
      outDir = arg.slice('--out-dir='.length).trim()
      if (!outDir) {
        stderr('[v2-canonicalizer-benchmark] --out-dir requires a non-empty value\n')
        return 2
      }
      continue
    }
    if (arg.startsWith('--max-spend-usd=')) {
      const val = Number(arg.slice('--max-spend-usd='.length))
      if (!Number.isFinite(val) || val < 0) {
        stderr('[v2-canonicalizer-benchmark] invalid --max-spend-usd\n')
        return 2
      }
      maxSpendUsd = val
      continue
    }
    if (arg.startsWith('--max-calls=')) {
      const raw = arg.slice('--max-calls='.length)
      if (!/^\d+$/.test(raw)) {
        stderr('[v2-canonicalizer-benchmark] invalid --max-calls\n')
        return 2
      }
      maxCalls = Number(raw)
      continue
    }
    if (arg.startsWith('--batch-size=')) {
      const raw = arg.slice('--batch-size='.length)
      if (!/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > 50) {
        stderr('[v2-canonicalizer-benchmark] invalid --batch-size (expected 1..50)\n')
        return 2
      }
      batchSize = Number(raw)
      continue
    }
    if (arg.startsWith('--arms=')) {
      const raw = arg.slice('--arms='.length).trim().toUpperCase()
      const parts =
        raw === 'ALL'
          ? ['A', 'B', 'C']
          : raw
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
      if (parts.length === 0 || parts.some((p) => p !== 'A' && p !== 'B' && p !== 'C')) {
        stderr('[v2-canonicalizer-benchmark] invalid --arms (expected A, B, C, or all)\n')
        return 2
      }
      arms = parts as BenchmarkArm[]
      continue
    }
    stderr(`[v2-canonicalizer-benchmark] unknown flag or argument: ${arg}\n`)
    return 2
  }

  if (dryRunFlag && confirmPaidFlag) {
    stderr('[v2-canonicalizer-benchmark] cannot combine --dry-run and --confirm-paid\n')
    return 2
  }

  const dryRun = !confirmPaidFlag
  const apiKey = io.apiKey ?? process.env.GEMINI_API_KEY
  try {
    await runCanonicalizerBenchmark({
      corpusPath,
      freezeDir,
      outDir,
      dryRun,
      confirmPaid: confirmPaidFlag,
      maxCalls,
      maxSpendUsd,
      batchSize,
      arms,
      canonicalizationProvider: io.canonicalizationProvider,
      decisionProvider: io.decisionProvider,
      apiKey,
      log: (line) => stdout(`${line}\n`),
    })
    return 0
  } catch (error) {
    if (error instanceof BenchmarkConfirmPaidRequiredError) {
      stderr(`${error.message}\n`)
      return error.exitCode
    }
    const hint =
      error instanceof GoogleAiProviderError && error.code === 'MISSING_API_KEY'
        ? ' (set GEMINI_API_KEY in your shell environment)'
        : ''
    stderr(
      `[v2-canonicalizer-benchmark] failed: ${error instanceof Error ? error.message : String(error)}${hint}\n`
    )
    return 1
  }
}

if (import.meta.main) {
  const code = await runCanonicalizerBenchmarkCli(process.argv.slice(2))
  process.exit(code)
}
