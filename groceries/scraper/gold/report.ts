import * as v from 'valibot'

import {
  coverageReportSchema,
  type AdjudicationEntry,
  type CoverageHubSummary,
  type CoveragePageSummary,
  type CoverageReport,
  type ExpectedDisposition,
  type ExpectedIdentityDisposition,
  type GoldManifest,
  type GoldPage,
  type OmissionCode,
} from './schema.js'

export const EXPECTED_DISPOSITIONS: readonly ExpectedDisposition[] = [
  'accepted',
  'rejected',
  'blocker',
  'quarantined',
]

export const EXPECTED_IDENTITY_DISPOSITIONS: readonly ExpectedIdentityDisposition[] = [
  'new_product_requires_approval',
  'attach_existing_approved',
  'ambiguous_requires_review',
  'multi_variant_quarantine',
  'not_applicable',
]

export const OMISSION_CODES: readonly OmissionCode[] = [
  'percent_discount_only_no_price',
  'harga_mulai_multi_sku',
  'bundle_without_unit_clarity',
  'non_grocery_service',
  'out_of_region_callout',
  'illegible_source_print',
]

export function buildCoverageReport(
  manifest: GoldManifest,
  manifestSha256Hex: string,
  pagesByNo: ReadonlyMap<number, GoldPage>,
  adjudications: readonly AdjudicationEntry[]
): CoverageReport {
  const expectedDispositionCounts = {
    accepted: 0,
    rejected: 0,
    blocker: 0,
    quarantined: 0,
  }
  const expectedIdentityDispositionCounts = {
    new_product_requires_approval: 0,
    attach_existing_approved: 0,
    ambiguous_requires_review: 0,
    multi_variant_quarantine: 0,
    not_applicable: 0,
  }
  const dispositionMatrix: Record<
    ExpectedDisposition,
    Record<ExpectedIdentityDisposition, number>
  > = {
    accepted: {
      new_product_requires_approval: 0,
      attach_existing_approved: 0,
      ambiguous_requires_review: 0,
      multi_variant_quarantine: 0,
      not_applicable: 0,
    },
    rejected: {
      new_product_requires_approval: 0,
      attach_existing_approved: 0,
      ambiguous_requires_review: 0,
      multi_variant_quarantine: 0,
      not_applicable: 0,
    },
    blocker: {
      new_product_requires_approval: 0,
      attach_existing_approved: 0,
      ambiguous_requires_review: 0,
      multi_variant_quarantine: 0,
      not_applicable: 0,
    },
    quarantined: {
      new_product_requires_approval: 0,
      attach_existing_approved: 0,
      ambiguous_requires_review: 0,
      multi_variant_quarantine: 0,
      not_applicable: 0,
    },
  }
  const specialConditionCounts = {
    memberPrice: 0,
    originalPrice: 0,
    multiBuy: 0,
    quantityLimit: 0,
    per100g: 0,
  }
  const omissionCodeCounts: Record<OmissionCode, number> = {
    percent_discount_only_no_price: 0,
    harga_mulai_multi_sku: 0,
    bundle_without_unit_clarity: 0,
    non_grocery_service: 0,
    out_of_region_callout: 0,
    illegible_source_print: 0,
  }

  const hubSummaries: CoverageHubSummary[] = []
  const pageSummaries: CoveragePageSummary[] = []

  let adjudicatedPages = 0
  let pendingPages = 0
  let totalPricedTiles = 0
  let totalNoPriceRegions = 0
  let totalDeliberateOmissions = 0
  let totalPageOcrCalls = 0

  for (const hub of manifest.hubs) {
    let hubAdjudicated = 0
    let hubPricedTiles = 0
    let hubNoPriceRegions = 0
    let hubDeliberateOmissions = 0

    for (const manifestPage of hub.pages) {
      const page = pagesByNo.get(manifestPage.pageNo)
      if (!page) continue
      totalPageOcrCalls += page.ocrCallsUsed

      if (page.adjudicationStatus === 'adjudicated') {
        adjudicatedPages += 1
        hubAdjudicated += 1
      } else {
        pendingPages += 1
      }

      let pagePriced = 0
      let pageNoPrice = 0
      let pageOmissions = 0

      for (const region of page.regions) {
        if (region.kind === 'priced_tile') {
          pagePriced += 1
          expectedDispositionCounts[region.expectedDisposition] += 1
          expectedIdentityDispositionCounts[region.expectedIdentityDisposition] += 1
          dispositionMatrix[region.expectedDisposition][region.expectedIdentityDisposition] += 1

          if (region.memberPrice !== null) specialConditionCounts.memberPrice += 1
          if (region.originalPrice !== null) specialConditionCounts.originalPrice += 1
          if (region.promoConditions.multiBuy !== null) specialConditionCounts.multiBuy += 1
          if (region.quantityLimit !== null) specialConditionCounts.quantityLimit += 1
          if (
            region.pack === '100g' ||
            region.priceRoles.some((role) => role.perUnitBasis === '100g')
          ) {
            specialConditionCounts.per100g += 1
          }
        } else if (region.kind === 'no_price_region') {
          pageNoPrice += 1
        } else {
          pageOmissions += 1
          omissionCodeCounts[region.omissionCode] += 1
        }
      }

      hubPricedTiles += pagePriced
      hubNoPriceRegions += pageNoPrice
      hubDeliberateOmissions += pageOmissions
      totalPricedTiles += pagePriced
      totalNoPriceRegions += pageNoPrice
      totalDeliberateOmissions += pageOmissions

      pageSummaries.push({
        pageNo: page.pageNo,
        hubSlug: page.hubSlug,
        pageType: page.pageType,
        evidenceSha256Hex: page.evidenceSha256Hex,
        adjudicationStatus: page.adjudicationStatus,
        pricedTiles: pagePriced,
        noPriceRegions: pageNoPrice,
        deliberateOmissions: pageOmissions,
      })
    }

    hubSummaries.push({
      hubSlug: hub.hubSlug,
      sourceCampaignRef: hub.sourceCampaignRef,
      pages: hub.pages.length,
      adjudicatedPages: hubAdjudicated,
      pricedTiles: hubPricedTiles,
      noPriceRegions: hubNoPriceRegions,
      deliberateOmissions: hubDeliberateOmissions,
    })
  }

  pageSummaries.sort((a, b) => a.pageNo - b.pageNo)

  const provenance = manifest.provenance ?? 'manual_zero_ai'
  const totalOcrCalls =
    provenance === 'manual_zero_ai' ? 0 : Math.max(manifest.ocrCallsUsed, totalPageOcrCalls)
  const paidSpendUsd = provenance === 'manual_zero_ai' ? 0 : (manifest.paidSpendUsd ?? 0)
  const zeroAiAssistanceAttested =
    provenance === 'manual_zero_ai' && totalOcrCalls === 0 && paidSpendUsd === 0

  const report: CoverageReport = {
    schemaVersion: 1,
    storeCode: manifest.storeCode,
    campaignIdRef: manifest.campaignIdRef,
    labelingGuideVersion: manifest.labelingGuideVersion,
    provenance,
    manifestSha256Hex,
    attestation: {
      ocrCallsUsed: totalOcrCalls,
      paidSpendUsd,
      gateC2Signed: false,
      zeroAiAssistanceAttested,
    },
    totals: {
      hubs: manifest.hubs.length,
      pages: pageSummaries.length,
      adjudicatedPages,
      pendingPages,
      regions: totalPricedTiles + totalNoPriceRegions + totalDeliberateOmissions,
      pricedTiles: totalPricedTiles,
      noPriceRegions: totalNoPriceRegions,
      deliberateOmissions: totalDeliberateOmissions,
      adjudications: adjudications.length,
    },
    hubs: hubSummaries,
    expectedDispositionCounts,
    expectedIdentityDispositionCounts,
    dispositionMatrix,
    specialConditionCounts,
    omissionCodeCounts,
    pageSummaries,
  }

  return v.parse(coverageReportSchema, report)
}

export function renderCoverageReportMarkdown(report: CoverageReport): string {
  const lines: string[] = []
  lines.push(`# Gold Corpus Coverage Report — \`${report.campaignIdRef}\``)
  lines.push('')
  lines.push(`- **Store Code:** \`${report.storeCode}\``)
  lines.push(`- **Labeling Guide:** \`${report.labelingGuideVersion}\``)
  lines.push(`- **Manifest SHA-256:** \`${report.manifestSha256Hex}\``)
  lines.push('')
  lines.push('## Anti-Contamination Attestation')
  lines.push('')
  lines.push('| Metric | Value |')
  lines.push('| --- | --- |')
  lines.push(`| \`provenance\` | \`${report.provenance ?? 'manual_zero_ai'}\` |`)
  lines.push(`| \`ocrCallsUsed\` | \`${report.attestation.ocrCallsUsed}\` |`)
  lines.push(`| \`paidSpendUsd\` | \`${report.attestation.paidSpendUsd}\` |`)
  lines.push(`| \`gateC2Signed\` | \`${report.attestation.gateC2Signed}\` |`)
  lines.push(
    `| \`zeroAiAssistanceAttested\` | \`${report.attestation.zeroAiAssistanceAttested}\` |`
  )
  lines.push('')
  lines.push('## Corpus Totals')
  lines.push('')
  lines.push('| Metric | Count |')
  lines.push('| --- | ---: |')
  lines.push(`| Hubs | ${report.totals.hubs} |`)
  lines.push(`| Pages | ${report.totals.pages} |`)
  lines.push(`| Adjudicated pages | ${report.totals.adjudicatedPages} |`)
  lines.push(`| Pending pages | ${report.totals.pendingPages} |`)
  lines.push(`| Total regions | ${report.totals.regions} |`)
  lines.push(`| Priced tiles | ${report.totals.pricedTiles} |`)
  lines.push(`| No-price regions | ${report.totals.noPriceRegions} |`)
  lines.push(`| Deliberate omissions | ${report.totals.deliberateOmissions} |`)
  lines.push(`| Adjudication log entries | ${report.totals.adjudications} |`)
  lines.push('')
  lines.push('## Per-Hub Breakdown')
  lines.push('')
  lines.push(
    '| Hub | Pages | Adjudicated | Priced Tiles | No-Price Regions | Deliberate Omissions |'
  )
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: |')
  for (const hub of report.hubs) {
    lines.push(
      `| \`${hub.hubSlug}\` | ${hub.pages} | ${hub.adjudicatedPages} | ${hub.pricedTiles} | ${hub.noPriceRegions} | ${hub.deliberateOmissions} |`
    )
  }
  lines.push('')
  lines.push('## Disposition × Identity Matrix (`priced_tile`)')
  lines.push('')
  lines.push(
    `| Disposition | ${EXPECTED_IDENTITY_DISPOSITIONS.map((id) => `\`${id}\``).join(' | ')} | Total |`
  )
  lines.push(`| --- | ${EXPECTED_IDENTITY_DISPOSITIONS.map(() => '---:').join(' | ')} | ---: |`)
  for (const disp of EXPECTED_DISPOSITIONS) {
    const row = report.dispositionMatrix[disp]
    const cells = EXPECTED_IDENTITY_DISPOSITIONS.map((id) => String(row?.[id] ?? 0))
    lines.push(`| \`${disp}\` | ${cells.join(' | ')} | ${report.expectedDispositionCounts[disp]} |`)
  }
  lines.push('')
  lines.push('## Special Conditions (`priced_tile`)')
  lines.push('')
  lines.push('| Condition | Count |')
  lines.push('| --- | ---: |')
  lines.push(`| \`memberPrice\` | ${report.specialConditionCounts.memberPrice} |`)
  lines.push(`| \`originalPrice\` | ${report.specialConditionCounts.originalPrice} |`)
  lines.push(`| \`multiBuy\` | ${report.specialConditionCounts.multiBuy} |`)
  lines.push(`| \`quantityLimit\` | ${report.specialConditionCounts.quantityLimit} |`)
  lines.push(`| \`per100g\` | ${report.specialConditionCounts.per100g} |`)
  lines.push('')
  lines.push('## Deliberate Omissions by Code')
  lines.push('')
  lines.push('| Omission Code | Count |')
  lines.push('| --- | ---: |')
  for (const code of OMISSION_CODES) {
    lines.push(`| \`${code}\` | ${report.omissionCodeCounts[code]} |`)
  }
  lines.push('')
  lines.push('## Page Accounting')
  lines.push('')
  lines.push(
    '| Page | Hub | Type | Status | Priced Tiles | No-Price | Omissions | Evidence SHA-256 (prefix) |'
  )
  lines.push('| ---: | --- | --- | --- | ---: | ---: | ---: | --- |')
  for (const page of report.pageSummaries) {
    lines.push(
      `| ${page.pageNo} | \`${page.hubSlug}\` | \`${page.pageType}\` | \`${page.adjudicationStatus}\` | ${page.pricedTiles} | ${page.noPriceRegions} | ${page.deliberateOmissions} | \`${page.evidenceSha256Hex.slice(0, 12)}\` |`
    )
  }
  lines.push('')
  return lines.join('\n')
}
