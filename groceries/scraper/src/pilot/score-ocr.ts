import { existsSync, readdirSync } from 'node:fs'
import path from 'node:path'

import {
  goldPageSchema,
  type GoldPage,
  type PricedTile,
  type ProductSize,
  type ValidDates,
} from '../../gold/schema.js'
import type { ExtractedPagePayload, ExtractedPricedTile } from '../ai/ports.js'
import { ocrArmPageOutputSchema, type OcrArmPageOutput, type SingleOcrArm } from './ocr-pilot.js'
import {
  assertNonSymlinkDirectory,
  DEFAULT_MANIFEST_PATH,
  matchTileLists,
  normalizeMatchText,
  padPageNo,
  percentile,
  pilotDiscoveryManifestSchema,
  readAndValidateJson,
  writeFileAtomicSync,
  type CoverValidityInfo,
} from './shared.js'

export interface OcrScorePageMetrics {
  pageNo: number
  hubSlug: string
  verifiedTileCount: number
  goldPricedTiles: number
  predictedPricedTiles: number
  matchedTiles: number
  tileRecallVsGoldTiles: number
  tileRecallVsVerifiedCount: number
  tilePrecision: number
  shelfPriceMatches: number
  brandMatches: number
  sizeMatches: number
  originalPriceMatches: number
  memberPriceMatches: number
  validDatesMatches: number
  dispositionMatches: number
  costUsd: number | null
  latencyMs: number
}

export interface OcrArmScorecard {
  arm: SingleOcrArm
  model: string | null
  pagesScored: number
  goldVerifiedTileCountTotal: number
  goldPricedTilesTotal: number
  predictedPricedTilesTotal: number
  matchedTiles: number
  tileRecallVsGoldTiles: number
  tileRecallVsVerifiedCount: number
  tilePrecision: number
  tileF1: number
  shelfPriceAccuracy: number
  brandMatchRate: number
  sizeMatchRate: number
  originalPriceMatchRate: number
  memberPriceMatchRate: number
  validDatesMatchRate: number
  dispositionMatchRate: number
  totalCostUsd: number
  costPerPageUsd: number | null
  unpricedCalls: number
  p50LatencyMs: number | null
  p95LatencyMs: number | null
  perPage: OcrScorePageMetrics[]
}

export interface OcrScorecard {
  schemaVersion: 1
  generatedAt: string
  adjudicatedPageNos: number[]
  pendingPageNos: number[]
  arms: Partial<Record<SingleOcrArm, OcrArmScorecard>>
}

export interface ScoreOcrOptions {
  outDir: string
  labelsDir?: string
  ocrDir?: string
  manifestPath?: string
  now?: () => Date
}

export interface ScoreOcrResult {
  scorecard: OcrScorecard
  jsonPath: string
  mdPath: string
}

function shelfKey(
  roles: readonly { basis: string; amountIdr: number; perUnitBasis: string | null }[]
): string {
  return roles
    .filter((role) => role.basis === 'shelf')
    .map((role) => `${role.amountIdr}:${role.perUnitBasis ?? ''}`)
    .sort()
    .join('|')
}

function shelfAmount(roles: readonly { basis: string; amountIdr: number }[]): number | null {
  const shelf = roles.find((role) => role.basis === 'shelf')
  return shelf ? shelf.amountIdr : null
}

function normalizeBrand(brand: string | null): string {
  return brand === null ? '' : normalizeMatchText(brand)
}

function normalizeSize(size: ProductSize | null): string {
  if (size === null) return ''
  if (size.value !== null && size.unit !== null) {
    return `${size.value}:${normalizeMatchText(size.unit)}`
  }
  return normalizeMatchText(size.raw)
}

function resolvePredEffectiveDates(
  tile: ExtractedPricedTile,
  payload: ExtractedPagePayload,
  coverValidity: CoverValidityInfo | null
): Pick<ValidDates, 'validFrom' | 'validUntilInclusive'> | null {
  if (tile.validDates !== null) {
    return {
      validFrom: tile.validDates.validFrom,
      validUntilInclusive: tile.validDates.validUntilInclusive,
    }
  }
  if (payload.printedPageValidity !== null) {
    return {
      validFrom: payload.printedPageValidity.validFrom,
      validUntilInclusive: payload.printedPageValidity.validUntilInclusive,
    }
  }
  if (coverValidity !== null) {
    return {
      validFrom: coverValidity.validFrom,
      validUntilInclusive: coverValidity.validUntilInclusive,
    }
  }
  return null
}

function loadHubValidityMap(manifestPath: string): ReadonlyMap<string, CoverValidityInfo | null> {
  const map = new Map<string, CoverValidityInfo | null>()
  if (!existsSync(manifestPath)) return map
  const { parsed } = readAndValidateJson(
    manifestPath,
    pilotDiscoveryManifestSchema,
    'manifest.json'
  )
  for (const hub of parsed.hubs) {
    const validity = hub.validity
    if (
      validity &&
      validity.status === 'parsed' &&
      validity.validFrom &&
      validity.validUntilInclusive &&
      validity.rawText
    ) {
      map.set(hub.hubSlug, {
        rawText: validity.rawText,
        literalText: validity.rawText,
        validFrom: validity.validFrom,
        validUntilInclusive: validity.validUntilInclusive,
      })
    } else {
      map.set(hub.hubSlug, null)
    }
  }
  return map
}

function datesEqual(
  pred: Pick<ValidDates, 'validFrom' | 'validUntilInclusive'> | null,
  gold: ValidDates | null
): boolean {
  if (pred === null && gold === null) return true
  if (pred === null || gold === null) return false
  return pred.validFrom === gold.validFrom && pred.validUntilInclusive === gold.validUntilInclusive
}

function rate(hits: number, total: number): number {
  return total > 0 ? Math.round((hits / total) * 10_000) / 10_000 : 0
}

function scoreSingleArm(
  arm: SingleOcrArm,
  adjudicatedPages: readonly GoldPage[],
  armOutputsByPage: ReadonlyMap<number, OcrArmPageOutput>,
  hubValidityBySlug: ReadonlyMap<string, CoverValidityInfo | null>
): OcrArmScorecard {
  const perPage: OcrScorePageMetrics[] = []
  let model: string | null = null

  let goldVerifiedTileCountTotal = 0
  let goldPricedTilesTotal = 0
  let predictedPricedTilesTotal = 0
  let matchedTilesTotal = 0
  let shelfMatchesTotal = 0
  let brandMatchesTotal = 0
  let sizeMatchesTotal = 0
  let originalPriceMatchesTotal = 0
  let memberPriceMatchesTotal = 0
  let validDatesMatchesTotal = 0
  let dispositionMatchesTotal = 0

  let totalCostUsd = 0
  let pricedCalls = 0
  let unpricedCalls = 0
  const latencies: number[] = []

  for (const goldPage of adjudicatedPages) {
    const predOut = armOutputsByPage.get(goldPage.pageNo)
    if (!predOut) continue
    if (predOut.evidenceSha256Hex !== goldPage.evidenceSha256Hex) {
      throw new Error(
        `SHA-256 mismatch on page ${goldPage.pageNo} for arm "${arm}": gold=${goldPage.evidenceSha256Hex}, ocr=${predOut.evidenceSha256Hex}`
      )
    }

    if (model === null) model = predOut.model

    const goldTiles = goldPage.regions.filter(
      (region): region is PricedTile => region.kind === 'priced_tile'
    )
    const predTiles = predOut.payload.regions.pricedTiles
    const verifiedCount = goldPage.verifiedTileCount ?? goldTiles.length

    const matching = matchTileLists(
      predTiles.map((t) => ({ name: t.name, shelfAmountIdr: shelfAmount(t.priceRoles) })),
      goldTiles.map((t) => ({ name: t.name, shelfAmountIdr: shelfAmount(t.priceRoles) }))
    )

    let shelfPriceMatches = 0
    let brandMatches = 0
    let sizeMatches = 0
    let originalPriceMatches = 0
    let memberPriceMatches = 0
    let validDatesMatches = 0
    let dispositionMatches = 0

    for (const pair of matching.pairs) {
      const predTile = predTiles[pair.leftIndex]!
      const goldTile = goldTiles[pair.rightIndex]!

      if (shelfKey(predTile.priceRoles) === shelfKey(goldTile.priceRoles)) {
        shelfPriceMatches += 1
      }
      if (normalizeBrand(predTile.brand) === normalizeBrand(goldTile.brand)) {
        brandMatches += 1
      }
      if (normalizeSize(predTile.size) === normalizeSize(goldTile.size)) {
        sizeMatches += 1
      }
      if (
        (predTile.originalPrice?.amountIdr ?? null) === (goldTile.originalPrice?.amountIdr ?? null)
      ) {
        originalPriceMatches += 1
      }
      if ((predTile.memberPrice?.amountIdr ?? null) === (goldTile.memberPrice?.amountIdr ?? null)) {
        memberPriceMatches += 1
      }
      if (
        datesEqual(
          resolvePredEffectiveDates(
            predTile,
            predOut.payload,
            hubValidityBySlug.get(goldPage.hubSlug) ?? null
          ),
          goldTile.validDates
        )
      ) {
        validDatesMatches += 1
      }
      if (predTile.expectedDisposition === goldTile.expectedDisposition) {
        dispositionMatches += 1
      }
    }

    const matchedCount = matching.pairs.length
    goldVerifiedTileCountTotal += verifiedCount
    goldPricedTilesTotal += goldTiles.length
    predictedPricedTilesTotal += predTiles.length
    matchedTilesTotal += matchedCount
    shelfMatchesTotal += shelfPriceMatches
    brandMatchesTotal += brandMatches
    sizeMatchesTotal += sizeMatches
    originalPriceMatchesTotal += originalPriceMatches
    memberPriceMatchesTotal += memberPriceMatches
    validDatesMatchesTotal += validDatesMatches
    dispositionMatchesTotal += dispositionMatches

    if (predOut.usage.estimatedCostUsd === null) {
      unpricedCalls += 1
    } else {
      pricedCalls += 1
      totalCostUsd += predOut.usage.estimatedCostUsd
    }
    latencies.push(predOut.latencyMs)

    perPage.push({
      pageNo: goldPage.pageNo,
      hubSlug: goldPage.hubSlug,
      verifiedTileCount: verifiedCount,
      goldPricedTiles: goldTiles.length,
      predictedPricedTiles: predTiles.length,
      matchedTiles: matchedCount,
      tileRecallVsGoldTiles: rate(matchedCount, goldTiles.length),
      tileRecallVsVerifiedCount: rate(matchedCount, verifiedCount),
      tilePrecision: rate(matchedCount, predTiles.length),
      shelfPriceMatches,
      brandMatches,
      sizeMatches,
      originalPriceMatches,
      memberPriceMatches,
      validDatesMatches,
      dispositionMatches,
      costUsd: predOut.usage.estimatedCostUsd,
      latencyMs: predOut.latencyMs,
    })
  }

  const recall = rate(matchedTilesTotal, goldPricedTilesTotal)
  const precision = rate(matchedTilesTotal, predictedPricedTilesTotal)
  const f1 =
    recall + precision > 0
      ? Math.round(((2 * recall * precision) / (recall + precision)) * 10_000) / 10_000
      : 0

  return {
    arm,
    model,
    pagesScored: perPage.length,
    goldVerifiedTileCountTotal,
    goldPricedTilesTotal,
    predictedPricedTilesTotal,
    matchedTiles: matchedTilesTotal,
    tileRecallVsGoldTiles: recall,
    tileRecallVsVerifiedCount: rate(matchedTilesTotal, goldVerifiedTileCountTotal),
    tilePrecision: precision,
    tileF1: f1,
    shelfPriceAccuracy: rate(shelfMatchesTotal, matchedTilesTotal),
    brandMatchRate: rate(brandMatchesTotal, matchedTilesTotal),
    sizeMatchRate: rate(sizeMatchesTotal, matchedTilesTotal),
    originalPriceMatchRate: rate(originalPriceMatchesTotal, matchedTilesTotal),
    memberPriceMatchRate: rate(memberPriceMatchesTotal, matchedTilesTotal),
    validDatesMatchRate: rate(validDatesMatchesTotal, matchedTilesTotal),
    dispositionMatchRate: rate(dispositionMatchesTotal, matchedTilesTotal),
    totalCostUsd,
    costPerPageUsd: pricedCalls > 0 ? totalCostUsd / pricedCalls : null,
    unpricedCalls,
    p50LatencyMs: percentile(latencies, 0.5),
    p95LatencyMs: percentile(latencies, 0.95),
    perPage,
  }
}

/** Renders the OCR scorecard as Markdown. */
export function renderOcrScorecardMarkdown(scorecard: OcrScorecard): string {
  const lines: string[] = []
  lines.push('# Gate C2 OCR Scorecard')
  lines.push('')
  lines.push(`- **Generated:** \`${scorecard.generatedAt}\``)
  lines.push(
    `- **Adjudicated pages (${scorecard.adjudicatedPageNos.length}):** ${scorecard.adjudicatedPageNos.join(', ')}`
  )
  lines.push(
    `- **Pending pages (${scorecard.pendingPageNos.length}):** ${scorecard.pendingPageNos.length > 0 ? scorecard.pendingPageNos.join(', ') : 'none'}`
  )
  lines.push('')
  lines.push(
    '| Arm | Pages | Matched / Gold / Pred | Recall | Precision | Shelf Price | Brand | Size | Orig Price | Member Price | Valid Dates | Cost/Page | p50 Latency |'
  )
  lines.push(
    '| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |'
  )

  for (const armName of ['ocr-high', 'ocr-medium'] as const) {
    const s = scorecard.arms[armName]
    if (!s) continue
    const fmtPct = (v: number) => `${(v * 100).toFixed(1)}%`
    lines.push(
      `| \`${s.arm}\` | ${s.pagesScored} | ${s.matchedTiles} / ${s.goldPricedTilesTotal} / ${s.predictedPricedTilesTotal} | ${fmtPct(s.tileRecallVsVerifiedCount)} | ${fmtPct(s.tilePrecision)} | ${fmtPct(s.shelfPriceAccuracy)} | ${fmtPct(s.brandMatchRate)} | ${fmtPct(s.sizeMatchRate)} | ${fmtPct(s.originalPriceMatchRate)} | ${fmtPct(s.memberPriceMatchRate)} | ${fmtPct(s.validDatesMatchRate)} | ${s.costPerPageUsd !== null ? `$${s.costPerPageUsd.toFixed(5)}` : 'n/a'} | ${s.p50LatencyMs !== null ? `${s.p50LatencyMs} ms` : 'n/a'} |`
    )
  }
  lines.push('')
  return lines.join('\n')
}

/**
 * Scores saved `ocr-high` and `ocr-medium` pilot outputs against owner-verified
 * (`adjudicationStatus === 'adjudicated'`) `labels/page-NN.gold.json` files.
 */
export function scoreOcrPilot(options: ScoreOcrOptions): ScoreOcrResult {
  const now = options.now ?? (() => new Date())
  const outDir = path.resolve(options.outDir)
  const labelsDir = options.labelsDir
    ? path.resolve(options.labelsDir)
    : path.join(outDir, 'labels')
  const ocrDir = options.ocrDir ? path.resolve(options.ocrDir) : path.join(outDir, 'ocr')

  assertNonSymlinkDirectory(labelsDir, 'labelsDir')

  const labelFiles = readdirSync(labelsDir)
    .filter((name) => /^page-\d+\.gold\.json$/.test(name))
    .sort()

  if (labelFiles.length === 0) {
    throw new Error(`No page-NN.gold.json files found in ${labelsDir}`)
  }

  const adjudicatedPages: GoldPage[] = []
  const pendingPageNos: number[] = []

  for (const fileName of labelFiles) {
    const { parsed } = readAndValidateJson(
      path.join(labelsDir, fileName),
      goldPageSchema,
      `labels/${fileName}`
    )
    if (parsed.adjudicationStatus === 'adjudicated') {
      adjudicatedPages.push(parsed)
    } else {
      pendingPageNos.push(parsed.pageNo)
    }
  }

  adjudicatedPages.sort((a, b) => a.pageNo - b.pageNo)
  pendingPageNos.sort((a, b) => a - b)

  if (adjudicatedPages.length === 0) {
    throw new Error(
      `No adjudicated gold pages found in ${labelsDir} (pending pages: ${pendingPageNos.join(', ')})`
    )
  }

  const hubValidityBySlug = loadHubValidityMap(options.manifestPath ?? DEFAULT_MANIFEST_PATH)
  const arms: Partial<Record<SingleOcrArm, OcrArmScorecard>> = {}

  for (const armName of ['ocr-high', 'ocr-medium'] as const) {
    const armDir = path.join(ocrDir, armName)
    if (!existsSync(armDir)) continue
    assertNonSymlinkDirectory(armDir, `ocr/${armName}`)

    const armOutputs = new Map<number, OcrArmPageOutput>()
    for (const goldPage of adjudicatedPages) {
      const outputFile = path.join(armDir, `page-${padPageNo(goldPage.pageNo)}.json`)
      if (!existsSync(outputFile)) continue
      const { parsed } = readAndValidateJson(
        outputFile,
        ocrArmPageOutputSchema,
        `ocr/${armName}/page-${padPageNo(goldPage.pageNo)}.json`
      )
      armOutputs.set(goldPage.pageNo, parsed)
    }

    if (armOutputs.size > 0) {
      arms[armName] = scoreSingleArm(armName, adjudicatedPages, armOutputs, hubValidityBySlug)
    }
  }

  if (!arms['ocr-high'] && !arms['ocr-medium']) {
    throw new Error(
      `No saved ocr-high or ocr-medium outputs found under ${ocrDir} for adjudicated pages`
    )
  }

  const scorecard: OcrScorecard = {
    schemaVersion: 1,
    generatedAt: now().toISOString(),
    adjudicatedPageNos: adjudicatedPages.map((p) => p.pageNo),
    pendingPageNos,
    arms,
  }

  const jsonPath = path.join(outDir, 'ocr-scorecard.json')
  const mdPath = path.join(outDir, 'ocr-scorecard.md')
  writeFileAtomicSync(jsonPath, `${JSON.stringify(scorecard, null, 2)}\n`)
  writeFileAtomicSync(mdPath, renderOcrScorecardMarkdown(scorecard))

  return { scorecard, jsonPath, mdPath }
}
