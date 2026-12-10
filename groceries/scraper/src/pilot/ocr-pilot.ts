import { existsSync } from 'node:fs'
import path from 'node:path'
import * as v from 'valibot'

import {
  buildSuperindoExtractionPrompt,
  extractionToDraftGoldPage,
  SUPERINDO_EXTRACTION_PROMPT_VERSION,
  superindoExtractionSchema,
} from '../ai/extraction-schema.js'
import {
  createBudgetGuard,
  type AiUsage,
  type BudgetGuard,
  type BudgetSummary,
  type ExtractedPagePayload,
  type ExtractedPricedTile,
  type ExtractionProvider,
  type ThinkingLevel,
} from '../ai/ports.js'
import { createExtractionProvider } from '../ai/registry.js'
import { goldPageSchema, type GoldPage } from '../../gold/schema.js'
import {
  loadSubsetAndManifest,
  matchTileLists,
  normalizeMatchText,
  padPageNo,
  percentile,
  readAndValidateJson,
  verifyFreezeImages,
  writeFileAtomicSync,
  type CoverValidityInfo,
  type GoldSubsetPage,
} from './shared.js'

export const DEFAULT_OCR_MAX_CALLS = 12
export const DEFAULT_OCR_MAX_SPEND_USD = 2.0

export type SingleOcrArm = 'ocr-high' | 'ocr-medium'
export type OcrPilotArm = SingleOcrArm | 'ocr-both'

export const ocrArmPageOutputSchema = v.object({
  schemaVersion: v.literal(1),
  arm: v.picklist(['ocr-high', 'ocr-medium']),
  pageNo: v.pipe(v.number(), v.integer(), v.minValue(1)),
  hubSlug: v.string(),
  sourceCampaignRef: v.string(),
  evidenceSha256Hex: v.string(),
  imageWidth: v.pipe(v.number(), v.integer(), v.minValue(1)),
  imageHeight: v.pipe(v.number(), v.integer(), v.minValue(1)),
  provider: v.string(),
  model: v.string(),
  promptVersion: v.string(),
  thinkingLevel: v.picklist(['minimal', 'low', 'medium', 'high', 'xhigh']),
  latencyMs: v.pipe(v.number(), v.finite(), v.minValue(0)),
  usage: v.object({
    inputTokens: v.number(),
    outputTokens: v.number(),
    thinkingTokens: v.number(),
    cachedInputTokens: v.number(),
    totalTokens: v.number(),
    estimatedCostUsd: v.nullable(v.number()),
  }),
  rawText: v.string(),
  payload: superindoExtractionSchema,
  extractedAt: v.string(),
})

export interface OcrArmPageOutput {
  schemaVersion: 1
  arm: SingleOcrArm
  pageNo: number
  hubSlug: string
  sourceCampaignRef: string
  evidenceSha256Hex: string
  imageWidth: number
  imageHeight: number
  provider: string
  model: string
  promptVersion: string
  thinkingLevel: ThinkingLevel
  latencyMs: number
  usage: AiUsage
  rawText: string
  payload: ExtractedPagePayload
  extractedAt: string
}

export interface OcrPageDifference {
  kind: 'page' | 'tile_field' | 'missing_in_medium' | 'extra_in_medium'
  field: string
  tileLabel: string | null
  highValue: string
  mediumValue: string
  summary: string
}

export interface OcrArmPageStats {
  pageType: string
  printedPageValidity: string | null
  pricedTileCount: number
  noPriceRegionCount: number
  deliberateOmissionCount: number
  acceptedCount: number
  quarantinedCount: number
  costUsd: number | null
  latencyMs: number
}

export interface OcrArmComparisonPage {
  pageNo: number
  hubSlug: string
  high: OcrArmPageStats
  medium: OcrArmPageStats
  differences: OcrPageDifference[]
  hasDifferences: boolean
}

export interface OcrHighVsMediumDiff {
  schemaVersion: 1
  generatedAt: string
  campaignIdRef: string
  totalPagesCompared: number
  pagesWithDifferences: number
  summary: {
    highTotalCostUsd: number
    mediumTotalCostUsd: number
    highP50LatencyMs: number | null
    mediumP50LatencyMs: number | null
    totalHighTiles: number
    totalMediumTiles: number
  }
  pages: OcrArmComparisonPage[]
}

export interface OcrPilotOptions {
  freezeDir: string
  outDir: string
  arm: OcrPilotArm
  maxCalls?: number
  maxSpendUsd?: number
  provider?: ExtractionProvider
  apiKey?: string
  subsetPath?: string
  manifestPath?: string
  budgetGuard?: BudgetGuard
  overwriteAdjudicated?: boolean
  now?: () => Date
}

export interface OcrPilotResult {
  campaignIdRef: string
  armsRun: SingleOcrArm[]
  budget: BudgetSummary
  outputs: OcrArmPageOutput[]
  draftPaths: string[]
  draftPages: GoldPage[]
  skippedAdjudicatedPages: number[]
  diff: OcrHighVsMediumDiff | null
  diffJsonPath: string | null
  diffMdPath: string | null
}

function shelfAmount(tile: ExtractedPricedTile): number | null {
  const shelf = tile.priceRoles.find((role) => role.basis === 'shelf')
  return shelf ? shelf.amountIdr : null
}

function summarizeArmPage(output: OcrArmPageOutput): OcrArmPageStats {
  const { payload } = output
  const acceptedCount = payload.regions.pricedTiles.filter(
    (t) => t.expectedDisposition === 'accepted'
  ).length
  const quarantinedCount = payload.regions.pricedTiles.filter(
    (t) => t.expectedDisposition === 'quarantined'
  ).length
  return {
    pageType: payload.pageType,
    printedPageValidity: payload.printedPageValidity
      ? `${payload.printedPageValidity.validFrom}..${payload.printedPageValidity.validUntilInclusive}`
      : null,
    pricedTileCount: payload.regions.pricedTiles.length,
    noPriceRegionCount: payload.regions.noPriceRegions.length,
    deliberateOmissionCount: payload.regions.deliberateOmissions.length,
    acceptedCount,
    quarantinedCount,
    costUsd: output.usage.estimatedCostUsd,
    latencyMs: output.latencyMs,
  }
}

function formatNullable(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return 'null'
  return String(value)
}

function compareTileFields(
  highTile: ExtractedPricedTile,
  mediumTile: ExtractedPricedTile
): OcrPageDifference[] {
  const diffs: OcrPageDifference[] = []
  const label = highTile.name

  const pushDiff = (field: string, highVal: string, medVal: string) => {
    if (highVal === medVal) return
    diffs.push({
      kind: 'tile_field',
      field,
      tileLabel: label,
      highValue: highVal,
      mediumValue: medVal,
      summary: `Tile "${label}" ${field}: high=${highVal} vs medium=${medVal}`,
    })
  }

  if (normalizeMatchText(highTile.name) !== normalizeMatchText(mediumTile.name)) {
    pushDiff('name', highTile.name, mediumTile.name)
  }
  if (normalizeMatchText(highTile.brand) !== normalizeMatchText(mediumTile.brand)) {
    pushDiff('brand', formatNullable(highTile.brand), formatNullable(mediumTile.brand))
  }
  pushDiff('size', formatNullable(highTile.size?.raw), formatNullable(mediumTile.size?.raw))

  const highShelf = highTile.priceRoles
    .filter((r) => r.basis === 'shelf')
    .map((r) => `${r.amountIdr}${r.perUnitBasis ? `/${r.perUnitBasis}` : ''}`)
    .sort()
    .join(',')
  const medShelf = mediumTile.priceRoles
    .filter((r) => r.basis === 'shelf')
    .map((r) => `${r.amountIdr}${r.perUnitBasis ? `/${r.perUnitBasis}` : ''}`)
    .sort()
    .join(',')
  pushDiff('shelfPrice', highShelf || 'none', medShelf || 'none')

  pushDiff(
    'memberPrice',
    formatNullable(highTile.memberPrice?.amountIdr),
    formatNullable(mediumTile.memberPrice?.amountIdr)
  )
  pushDiff(
    'originalPrice',
    formatNullable(highTile.originalPrice?.amountIdr),
    formatNullable(mediumTile.originalPrice?.amountIdr)
  )
  pushDiff('expectedDisposition', highTile.expectedDisposition, mediumTile.expectedDisposition)
  pushDiff(
    'expectedReasonCode',
    formatNullable(highTile.expectedReasonCode),
    formatNullable(mediumTile.expectedReasonCode)
  )

  const highMulti = highTile.promoConditions.multiBuy
    ? `${highTile.promoConditions.multiBuy.quantity}x:${highTile.promoConditions.multiBuy.basis}:${highTile.promoConditions.multiBuy.amountIdr}`
    : 'none'
  const medMulti = mediumTile.promoConditions.multiBuy
    ? `${mediumTile.promoConditions.multiBuy.quantity}x:${mediumTile.promoConditions.multiBuy.basis}:${mediumTile.promoConditions.multiBuy.amountIdr}`
    : 'none'
  pushDiff('multiBuy', highMulti, medMulti)

  const highLimit = highTile.quantityLimit
    ? `${highTile.quantityLimit.maxQty}:${highTile.quantityLimit.scope}`
    : 'none'
  const medLimit = mediumTile.quantityLimit
    ? `${mediumTile.quantityLimit.maxQty}:${mediumTile.quantityLimit.scope}`
    : 'none'
  pushDiff('quantityLimit', highLimit, medLimit)

  const highDates = highTile.validDates
    ? `${highTile.validDates.validFrom}..${highTile.validDates.validUntilInclusive}`
    : 'inherited'
  const medDates = mediumTile.validDates
    ? `${mediumTile.validDates.validFrom}..${mediumTile.validDates.validUntilInclusive}`
    : 'inherited'
  pushDiff('validDates', highDates, medDates)

  return diffs
}

/** Builds a structured comparison between saved `ocr-high` and `ocr-medium` page outputs. */
export function buildHighVsMediumDiff(params: {
  campaignIdRef: string
  highOutputs: ReadonlyMap<number, OcrArmPageOutput>
  mediumOutputs: ReadonlyMap<number, OcrArmPageOutput>
  now?: () => Date
}): OcrHighVsMediumDiff {
  const pageNos = [...params.highOutputs.keys()]
    .filter((pageNo) => params.mediumOutputs.has(pageNo))
    .sort((a, b) => a - b)

  const pages: OcrArmComparisonPage[] = []
  let highTotalCostUsd = 0
  let mediumTotalCostUsd = 0
  const highLatencies: number[] = []
  const mediumLatencies: number[] = []
  let totalHighTiles = 0
  let totalMediumTiles = 0

  for (const pageNo of pageNos) {
    const highOut = params.highOutputs.get(pageNo)!
    const medOut = params.mediumOutputs.get(pageNo)!
    const highStats = summarizeArmPage(highOut)
    const medStats = summarizeArmPage(medOut)

    highTotalCostUsd += highOut.usage.estimatedCostUsd ?? 0
    mediumTotalCostUsd += medOut.usage.estimatedCostUsd ?? 0
    highLatencies.push(highOut.latencyMs)
    mediumLatencies.push(medOut.latencyMs)
    totalHighTiles += highStats.pricedTileCount
    totalMediumTiles += medStats.pricedTileCount

    const differences: OcrPageDifference[] = []
    if (highStats.pageType !== medStats.pageType) {
      differences.push({
        kind: 'page',
        field: 'pageType',
        tileLabel: null,
        highValue: highStats.pageType,
        mediumValue: medStats.pageType,
        summary: `pageType: high=${highStats.pageType} vs medium=${medStats.pageType}`,
      })
    }
    if (highStats.printedPageValidity !== medStats.printedPageValidity) {
      differences.push({
        kind: 'page',
        field: 'printedPageValidity',
        tileLabel: null,
        highValue: formatNullable(highStats.printedPageValidity),
        mediumValue: formatNullable(medStats.printedPageValidity),
        summary: `printedPageValidity: high=${formatNullable(highStats.printedPageValidity)} vs medium=${formatNullable(medStats.printedPageValidity)}`,
      })
    }
    if (highStats.pricedTileCount !== medStats.pricedTileCount) {
      differences.push({
        kind: 'page',
        field: 'pricedTileCount',
        tileLabel: null,
        highValue: String(highStats.pricedTileCount),
        mediumValue: String(medStats.pricedTileCount),
        summary: `pricedTileCount: high=${highStats.pricedTileCount} vs medium=${medStats.pricedTileCount}`,
      })
    }
    if (highStats.deliberateOmissionCount !== medStats.deliberateOmissionCount) {
      differences.push({
        kind: 'page',
        field: 'deliberateOmissionCount',
        tileLabel: null,
        highValue: String(highStats.deliberateOmissionCount),
        mediumValue: String(medStats.deliberateOmissionCount),
        summary: `deliberateOmissionCount: high=${highStats.deliberateOmissionCount} vs medium=${medStats.deliberateOmissionCount}`,
      })
    }

    const highTiles = highOut.payload.regions.pricedTiles
    const medTiles = medOut.payload.regions.pricedTiles
    const matching = matchTileLists(
      highTiles.map((t) => ({ name: t.name, shelfAmountIdr: shelfAmount(t) })),
      medTiles.map((t) => ({ name: t.name, shelfAmountIdr: shelfAmount(t) }))
    )

    for (const pair of matching.pairs) {
      differences.push(...compareTileFields(highTiles[pair.leftIndex]!, medTiles[pair.rightIndex]!))
    }
    for (const idx of matching.unmatchedLeftIndices) {
      const tile = highTiles[idx]!
      differences.push({
        kind: 'missing_in_medium',
        field: 'tile',
        tileLabel: tile.name,
        highValue: `present (${formatNullable(shelfAmount(tile))})`,
        mediumValue: 'absent',
        summary: `Only in high: "${tile.name}" (shelf=${formatNullable(shelfAmount(tile))})`,
      })
    }
    for (const idx of matching.unmatchedRightIndices) {
      const tile = medTiles[idx]!
      differences.push({
        kind: 'extra_in_medium',
        field: 'tile',
        tileLabel: tile.name,
        highValue: 'absent',
        mediumValue: `present (${formatNullable(shelfAmount(tile))})`,
        summary: `Only in medium: "${tile.name}" (shelf=${formatNullable(shelfAmount(tile))})`,
      })
    }

    pages.push({
      pageNo,
      hubSlug: highOut.hubSlug,
      high: highStats,
      medium: medStats,
      differences,
      hasDifferences: differences.length > 0,
    })
  }

  return {
    schemaVersion: 1,
    generatedAt: (params.now ? params.now() : new Date()).toISOString(),
    campaignIdRef: params.campaignIdRef,
    totalPagesCompared: pages.length,
    pagesWithDifferences: pages.filter((p) => p.hasDifferences).length,
    summary: {
      highTotalCostUsd,
      mediumTotalCostUsd,
      highP50LatencyMs: percentile(highLatencies, 0.5),
      mediumP50LatencyMs: percentile(mediumLatencies, 0.5),
      totalHighTiles,
      totalMediumTiles,
    },
    pages,
  }
}

/** Renders the `high`-vs-`medium` OCR comparison summary in Markdown. */
export function renderHighVsMediumDiffMarkdown(diff: OcrHighVsMediumDiff): string {
  const lines: string[] = []
  lines.push(`# OCR High vs Medium Diff — \`${diff.campaignIdRef}\``)
  lines.push('')
  lines.push(`- **Generated:** \`${diff.generatedAt}\``)
  lines.push(`- **Pages compared:** ${diff.totalPagesCompared}`)
  lines.push(`- **Pages with differences:** ${diff.pagesWithDifferences}`)
  lines.push(
    `- **Total tiles (high / medium):** ${diff.summary.totalHighTiles} / ${diff.summary.totalMediumTiles}`
  )
  lines.push(
    `- **Total cost USD (high / medium):** $${diff.summary.highTotalCostUsd.toFixed(6)} / $${diff.summary.mediumTotalCostUsd.toFixed(6)}`
  )
  lines.push(
    `- **p50 latency ms (high / medium):** ${diff.summary.highP50LatencyMs ?? 'n/a'} / ${diff.summary.mediumP50LatencyMs ?? 'n/a'}`
  )
  lines.push('')
  lines.push('| Page | Hub | High Tiles | Medium Tiles | Diff Count | Status |')
  lines.push('| ---: | --- | ---: | ---: | ---: | --- |')
  for (const page of diff.pages) {
    lines.push(
      `| ${page.pageNo} | \`${page.hubSlug}\` | ${page.high.pricedTileCount} | ${page.medium.pricedTileCount} | ${page.differences.length} | ${page.hasDifferences ? 'DIFF' : 'MATCH'} |`
    )
  }
  lines.push('')

  for (const page of diff.pages) {
    lines.push(`## Page ${page.pageNo} (\`${page.hubSlug}\`)`)
    lines.push('')
    if (page.differences.length === 0) {
      lines.push('- No differences detected between `ocr-high` and `ocr-medium`.')
    } else {
      for (const item of page.differences) {
        lines.push(`- ${item.summary}`)
      }
    }
    lines.push('')
  }

  return lines.join('\n')
}

function loadExistingArmOutputs(
  outDir: string,
  arm: SingleOcrArm,
  pages: readonly GoldSubsetPage[]
): Map<number, OcrArmPageOutput> {
  const map = new Map<number, OcrArmPageOutput>()
  for (const page of pages) {
    const filePath = path.join(outDir, 'ocr', arm, `page-${padPageNo(page.pageNo)}.json`)
    if (!existsSync(filePath)) continue
    const { parsed } = readAndValidateJson(
      filePath,
      ocrArmPageOutputSchema,
      `ocr/${arm}/page-${padPageNo(page.pageNo)}.json`
    )
    map.set(page.pageNo, parsed)
  }
  return map
}

function toCoverValidityContext(cover: CoverValidityInfo | null | undefined): {
  promptCover: { rawText: string; validFrom: string; validUntilInclusive: string } | null
  draftCover: { literalText: string; validFrom: string; validUntilInclusive: string } | null
} {
  if (!cover) {
    return { promptCover: null, draftCover: null }
  }
  return {
    promptCover: {
      rawText: cover.rawText,
      validFrom: cover.validFrom,
      validUntilInclusive: cover.validUntilInclusive,
    },
    draftCover: {
      literalText: cover.literalText,
      validFrom: cover.validFrom,
      validUntilInclusive: cover.validUntilInclusive,
    },
  }
}

/**
 * Executes the Gate C2 OCR micro-pilot across the 6-page gold subset under `BudgetGuard`,
 * writing arm outputs, `high`-vs-`medium` diffs, and editable `ai_draft_human_verified` drafts.
 */
export async function runOcrPilot(options: OcrPilotOptions): Promise<OcrPilotResult> {
  const now = options.now ?? (() => new Date())
  const { subset, hubValidityBySlug } = loadSubsetAndManifest({
    subsetPath: options.subsetPath,
    manifestPath: options.manifestPath,
  })
  const verifiedImages = verifyFreezeImages(subset.pages, options.freezeDir)

  const armsRun: SingleOcrArm[] =
    options.arm === 'ocr-both' ? ['ocr-high', 'ocr-medium'] : [options.arm]

  const budgetGuard =
    options.budgetGuard ??
    createBudgetGuard({
      maxCalls: options.maxCalls ?? DEFAULT_OCR_MAX_CALLS,
      maxSpendUsd: options.maxSpendUsd ?? DEFAULT_OCR_MAX_SPEND_USD,
    })

  const provider =
    options.provider ??
    createExtractionProvider({
      apiKey: options.apiKey,
    })

  const outDir = path.resolve(options.outDir)
  const outputs: OcrArmPageOutput[] = []
  const draftPaths: string[] = []
  const draftPages: GoldPage[] = []
  const skippedAdjudicatedPages: number[] = []

  const sortedPages = [...subset.pages].sort((a, b) => a.pageNo - b.pageNo)

  for (const armName of armsRun) {
    const thinkingLevel: ThinkingLevel = armName === 'ocr-high' ? 'high' : 'medium'

    for (const page of sortedPages) {
      budgetGuard.assertCanSpend()

      const verified = verifiedImages.get(page.pageNo)!
      const { promptCover, draftCover } = toCoverValidityContext(
        hubValidityBySlug.get(page.hubSlug) ?? null
      )
      const prompt = buildSuperindoExtractionPrompt({
        hubSlug: page.hubSlug,
        pageNo: page.pageNo,
        sourceCampaignRef: page.sourceCampaignRef,
        coverValidity: promptCover,
      })

      const started = performance.now()
      const result = await provider.extractPage({
        imageBytes: new Uint8Array(verified.bytes),
        mimeType: page.mimeType,
        prompt,
        promptVersion: SUPERINDO_EXTRACTION_PROMPT_VERSION,
        thinkingLevel,
      })
      const latencyMs = Math.round((performance.now() - started) * 100) / 100

      budgetGuard.record(result.usage)

      const extractedAt = now().toISOString()
      const armOutput: OcrArmPageOutput = {
        schemaVersion: 1,
        arm: armName,
        pageNo: page.pageNo,
        hubSlug: page.hubSlug,
        sourceCampaignRef: page.sourceCampaignRef,
        evidenceSha256Hex: page.sha256Hex,
        imageWidth: page.width,
        imageHeight: page.height,
        provider: result.provider,
        model: result.model,
        promptVersion: result.promptVersion,
        thinkingLevel: result.thinkingLevel,
        latencyMs,
        usage: result.usage,
        rawText: result.rawText,
        payload: result.payload,
        extractedAt,
      }

      const armFilePath = path.join(outDir, 'ocr', armName, `page-${padPageNo(page.pageNo)}.json`)
      writeFileAtomicSync(armFilePath, `${JSON.stringify(armOutput, null, 2)}\n`)
      outputs.push(armOutput)

      if (armName === 'ocr-high') {
        const draftPath = path.join(outDir, 'labels', `page-${padPageNo(page.pageNo)}.gold.json`)
        let preserveAdjudicated = false
        if (!options.overwriteAdjudicated && existsSync(draftPath)) {
          const existing = readAndValidateJson(
            draftPath,
            goldPageSchema,
            `labels/page-${padPageNo(page.pageNo)}.gold.json`
          ).parsed
          if (existing.adjudicationStatus === 'adjudicated') {
            preserveAdjudicated = true
          }
        }

        if (preserveAdjudicated) {
          skippedAdjudicatedPages.push(page.pageNo)
        } else {
          const draft = extractionToDraftGoldPage(result.payload, {
            campaignIdRef: subset.campaignIdRef,
            hubSlug: page.hubSlug,
            pageNo: page.pageNo,
            evidenceSha256Hex: page.sha256Hex,
            imageWidth: page.width,
            imageHeight: page.height,
            labelingGuideVersion: subset.labelingGuideVersion,
            draftModel: result.model,
            draftThinkingLevel: 'high',
            ocrCallsUsed: 1,
            labeledAt: extractedAt,
            coverValidity: draftCover,
          })
          writeFileAtomicSync(draftPath, `${JSON.stringify(draft, null, 2)}\n`)
          draftPaths.push(draftPath)
          draftPages.push(draft)
        }
      }
    }
  }

  const highMap = loadExistingArmOutputs(outDir, 'ocr-high', sortedPages)
  const mediumMap = loadExistingArmOutputs(outDir, 'ocr-medium', sortedPages)
  const commonCount = sortedPages.filter(
    (p) => highMap.has(p.pageNo) && mediumMap.has(p.pageNo)
  ).length

  let diff: OcrHighVsMediumDiff | null = null
  let diffJsonPath: string | null = null
  let diffMdPath: string | null = null

  if (commonCount > 0) {
    diff = buildHighVsMediumDiff({
      campaignIdRef: subset.campaignIdRef,
      highOutputs: highMap,
      mediumOutputs: mediumMap,
      now,
    })
    diffJsonPath = path.join(outDir, 'diff-high-vs-medium.json')
    diffMdPath = path.join(outDir, 'diff-high-vs-medium.md')
    writeFileAtomicSync(diffJsonPath, `${JSON.stringify(diff, null, 2)}\n`)
    writeFileAtomicSync(diffMdPath, renderHighVsMediumDiffMarkdown(diff))
  }

  return {
    campaignIdRef: subset.campaignIdRef,
    armsRun,
    budget: budgetGuard.summary(),
    outputs,
    draftPaths,
    draftPages,
    skippedAdjudicatedPages,
    diff,
    diffJsonPath,
    diffMdPath,
  }
}
