import { createHash } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as v from 'valibot'

import { buildCoverageReport, renderCoverageReportMarkdown } from './report.js'
import {
  adjudicationEntrySchema,
  goldManifestSchema,
  goldPageSchema,
  type AdjudicationEntry,
  type CoverageReport,
  type GoldManifest,
  type GoldPage,
  type PricedTile,
} from './schema.js'

export { renderCoverageReportMarkdown }

export interface GoldVerificationIssue {
  code: string
  path: string
  message: string
}

export class GoldVerificationError extends Error {
  readonly issues: readonly GoldVerificationIssue[]

  constructor(issues: readonly GoldVerificationIssue[]) {
    const summary = issues
      .slice(0, 5)
      .map((issue) => `[${issue.code}] ${issue.path}: ${issue.message}`)
      .join('; ')
    const suffix = issues.length > 5 ? ` (+${issues.length - 5} more)` : ''
    super(`Gold corpus verification failed (${issues.length} issue(s)): ${summary}${suffix}`)
    this.name = 'GoldVerificationError'
    this.issues = issues
  }
}

export interface VerifyGoldCorpusOptions {
  writeReport?: boolean
}

export interface VerifyGoldCorpusResult {
  corpusDir: string
  manifestSha256Hex: string
  manifest: GoldManifest
  pages: GoldPage[]
  adjudications: AdjudicationEntry[]
  report: CoverageReport
  markdown: string
}

function formatValibotIssues(issues: readonly v.BaseIssue<unknown>[]): string {
  return issues
    .map((issue) => {
      const issuePath =
        issue.path && issue.path.length > 0
          ? issue.path.map((segment) => String(segment.key)).join('.')
          : '<root>'
      return `${issuePath}: ${issue.message}`
    })
    .join('; ')
}

function defaultGoldFilePath(pageNo: number): string {
  return `labels/page-${String(pageNo).padStart(2, '0')}.gold.json`
}

function resolveInsideCorpus(
  corpusDir: string,
  relPath: string,
  issues: GoldVerificationIssue[],
  issuePath: string
): string | null {
  if (path.isAbsolute(relPath)) {
    issues.push({
      code: 'UNSAFE_PATH',
      path: issuePath,
      message: `Relative path required, got absolute path "${relPath}"`,
    })
    return null
  }
  const resolved = path.resolve(corpusDir, relPath)
  const rel = path.relative(corpusDir, resolved)
  if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    issues.push({
      code: 'UNSAFE_PATH',
      path: issuePath,
      message: `Path "${relPath}" escapes corpus directory`,
    })
    return null
  }
  return resolved
}

function readRegularFileBytes(
  filePath: string,
  displayPath: string,
  missingCode: string,
  issues: GoldVerificationIssue[]
): Buffer | null {
  if (!existsSync(filePath)) {
    issues.push({
      code: missingCode,
      path: displayPath,
      message: `Required file does not exist: ${displayPath}`,
    })
    return null
  }
  const stat = lstatSync(filePath)
  if (stat.isSymbolicLink() || !stat.isFile()) {
    issues.push({
      code: 'INVALID_FILE_TYPE',
      path: displayPath,
      message: `Expected regular non-symlink file at ${displayPath}`,
    })
    return null
  }
  return readFileSync(filePath)
}

function writeFileAtomicSync(targetPath: string, content: string): void {
  const dir = path.dirname(targetPath)
  const base = path.basename(targetPath)
  const tempPath = path.join(dir, `.${base}.tmp-${process.pid}`)
  try {
    writeFileSync(tempPath, content, 'utf8')
    renameSync(tempPath, targetPath)
  } catch (error) {
    rmSync(tempPath, { force: true })
    throw error
  }
}

function checkRawZeroOcrAndSpend(
  raw: unknown,
  displayPath: string,
  issues: GoldVerificationIssue[]
): void {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return
  const record = raw as Record<string, unknown>
  const provenance = record.provenance ?? 'manual_zero_ai'
  if (provenance !== 'manual_zero_ai') return
  if ('ocrCallsUsed' in record && record.ocrCallsUsed !== 0) {
    issues.push({
      code: 'NON_ZERO_OCR_CALLS',
      path: displayPath,
      message: `Anti-contamination violation: ocrCallsUsed must be 0, got ${String(record.ocrCallsUsed)}`,
    })
  }
  if ('paidSpendUsd' in record && record.paidSpendUsd !== undefined && record.paidSpendUsd !== 0) {
    issues.push({
      code: 'NON_ZERO_PAID_SPEND',
      path: displayPath,
      message: `Anti-contamination violation: paidSpendUsd must be 0, got ${String(record.paidSpendUsd)}`,
    })
  }
}

function validatePageRegions(
  page: GoldPage,
  displayPath: string,
  issues: GoldVerificationIssue[]
): { pricedTiles: PricedTile[]; noPriceRegionsCount: number; deliberateOmissionsCount: number } {
  const pricedTiles: PricedTile[] = []
  let expectedTileNo = 1
  let expectedRegionNo = 1
  let expectedOmissionNo = 1
  let noPriceRegionsCount = 0
  let deliberateOmissionsCount = 0

  for (const region of page.regions) {
    if (region.kind === 'priced_tile') {
      if (region.tileNo !== expectedTileNo) {
        issues.push({
          code: 'NON_CONTIGUOUS_TILE_NO',
          path: displayPath,
          message: `Expected contiguous 1-based tileNo ${expectedTileNo}, got ${region.tileNo}`,
        })
      }
      expectedTileNo += 1
      pricedTiles.push(region)

      if (region.expectedDisposition === 'accepted') {
        if (region.priceRoles.length === 0) {
          issues.push({
            code: 'EMPTY_PRICE_ROLES',
            path: `${displayPath}#tile-${region.tileNo}`,
            message: 'Accepted priced_tile must have at least one priceRoles entry',
          })
        }
        if (region.validDates === null) {
          issues.push({
            code: 'MISSING_VALID_DATES',
            path: `${displayPath}#tile-${region.tileNo}`,
            message: 'Accepted priced_tile must have bounded validDates',
          })
        }
      } else if (region.expectedReasonCode === null) {
        issues.push({
          code: 'MISSING_REASON_CODE',
          path: `${displayPath}#tile-${region.tileNo}`,
          message: `Non-accepted priced_tile (${region.expectedDisposition}) must specify expectedReasonCode`,
        })
      }

      const memberRoles = region.priceRoles.filter((role) => role.basis === 'member')
      if (region.memberPrice !== null) {
        const expectedAmount = region.memberPrice.amountIdr
        if (!memberRoles.some((role) => role.amountIdr === expectedAmount)) {
          issues.push({
            code: 'MEMBER_PRICE_ROLE_MISMATCH',
            path: `${displayPath}#tile-${region.tileNo}`,
            message: `memberPrice (${expectedAmount}) must have a matching basis:'member' entry in priceRoles`,
          })
        }
      } else if (memberRoles.length > 0) {
        issues.push({
          code: 'MEMBER_PRICE_FIELD_MISSING',
          path: `${displayPath}#tile-${region.tileNo}`,
          message: `priceRoles contains basis:'member' but memberPrice is null`,
        })
      }
    } else if (region.kind === 'no_price_region') {
      if (region.regionNo !== expectedRegionNo) {
        issues.push({
          code: 'NON_CONTIGUOUS_REGION_NO',
          path: displayPath,
          message: `Expected contiguous 1-based regionNo ${expectedRegionNo}, got ${region.regionNo}`,
        })
      }
      expectedRegionNo += 1
      noPriceRegionsCount += 1
    } else {
      if (region.omissionNo !== expectedOmissionNo) {
        issues.push({
          code: 'NON_CONTIGUOUS_OMISSION_NO',
          path: displayPath,
          message: `Expected contiguous 1-based omissionNo ${expectedOmissionNo}, got ${region.omissionNo}`,
        })
      }
      expectedOmissionNo += 1
      deliberateOmissionsCount += 1
    }
  }

  return { pricedTiles, noPriceRegionsCount, deliberateOmissionsCount }
}

function loadAndValidateAdjudications(
  corpusDir: string,
  pagesByNo: ReadonlyMap<number, GoldPage>,
  issues: GoldVerificationIssue[]
): AdjudicationEntry[] {
  const adjPath = path.join(corpusDir, 'adjudications.jsonl')
  const bytes = readRegularFileBytes(
    adjPath,
    'adjudications.jsonl',
    'MISSING_ADJUDICATIONS_FILE',
    issues
  )
  if (bytes === null) return []

  const text = bytes.toString('utf8')
  const lines = text.split(/\r?\n/)
  const entries: AdjudicationEntry[] = []
  const seenIds = new Set<string>()

  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1
    const rawLine = lines[i] ?? ''
    if (rawLine.trim().length === 0) continue

    let parsedJson: unknown
    try {
      parsedJson = JSON.parse(rawLine)
    } catch (error) {
      issues.push({
        code: 'INVALID_ADJUDICATION_JSON',
        path: `adjudications.jsonl:${lineNo}`,
        message: `Invalid JSON line: ${error instanceof Error ? error.message : String(error)}`,
      })
      continue
    }

    const parsed = v.safeParse(adjudicationEntrySchema, parsedJson)
    if (!parsed.success) {
      issues.push({
        code: 'ADJUDICATION_SCHEMA_INVALID',
        path: `adjudications.jsonl:${lineNo}`,
        message: formatValibotIssues(parsed.issues),
      })
      continue
    }

    const entry = parsed.output
    if (seenIds.has(entry.id)) {
      issues.push({
        code: 'DUPLICATE_ADJUDICATION_ID',
        path: `adjudications.jsonl:${lineNo}`,
        message: `Duplicate adjudication id "${entry.id}"`,
      })
      continue
    }
    seenIds.add(entry.id)

    const targetPage = pagesByNo.get(entry.pageNo)
    if (!targetPage) {
      issues.push({
        code: 'UNKNOWN_ADJUDICATION_PAGE',
        path: `adjudications.jsonl:${lineNo}`,
        message: `Adjudication references unknown pageNo ${entry.pageNo}`,
      })
      continue
    }

    if (entry.tileNo !== null) {
      const hasTile = targetPage.regions.some(
        (region) => region.kind === 'priced_tile' && region.tileNo === entry.tileNo
      )
      if (!hasTile) {
        issues.push({
          code: 'UNKNOWN_ADJUDICATION_TILE',
          path: `adjudications.jsonl:${lineNo}`,
          message: `Adjudication references unknown tileNo ${entry.tileNo} on page ${entry.pageNo}`,
        })
        continue
      }
    }

    entries.push(entry)
  }

  return entries
}

export function verifyGoldCorpus(
  corpusDir: string,
  options?: VerifyGoldCorpusOptions
): VerifyGoldCorpusResult {
  const resolvedDir = path.resolve(corpusDir)
  const issues: GoldVerificationIssue[] = []

  if (!existsSync(resolvedDir)) {
    throw new GoldVerificationError([
      {
        code: 'MISSING_CORPUS_DIR',
        path: corpusDir,
        message: `Corpus directory does not exist: ${resolvedDir}`,
      },
    ])
  }
  const dirStat = lstatSync(resolvedDir)
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new GoldVerificationError([
      {
        code: 'INVALID_CORPUS_DIR',
        path: corpusDir,
        message: `Corpus path must be a non-symlink directory: ${resolvedDir}`,
      },
    ])
  }

  const manifestPath = path.join(resolvedDir, 'manifest.json')
  const manifestBytes = readRegularFileBytes(
    manifestPath,
    'manifest.json',
    'MISSING_MANIFEST',
    issues
  )
  if (manifestBytes === null) {
    throw new GoldVerificationError(issues)
  }

  const manifestSha256Hex = createHash('sha256').update(manifestBytes).digest('hex')
  let rawManifest: unknown
  try {
    rawManifest = JSON.parse(manifestBytes.toString('utf8'))
  } catch (error) {
    throw new GoldVerificationError([
      {
        code: 'INVALID_MANIFEST_JSON',
        path: 'manifest.json',
        message: `Invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
      },
    ])
  }

  checkRawZeroOcrAndSpend(rawManifest, 'manifest.json', issues)
  const manifestParsed = v.safeParse(goldManifestSchema, rawManifest)
  if (!manifestParsed.success) {
    issues.push({
      code: 'MANIFEST_SCHEMA_INVALID',
      path: 'manifest.json',
      message: formatValibotIssues(manifestParsed.issues),
    })
    throw new GoldVerificationError(issues)
  }
  if (issues.length > 0) {
    throw new GoldVerificationError(issues)
  }

  const manifest = manifestParsed.output
  const seenHubs = new Set<string>()
  const seenPageNos = new Set<number>()
  const seenPageHashes = new Set<string>()
  const expectedGoldFiles = new Set<string>()
  const pagesByNo = new Map<number, GoldPage>()
  const orderedPages: GoldPage[] = []

  let manifestPageTotal = 0

  for (const hub of manifest.hubs) {
    if (seenHubs.has(hub.hubSlug)) {
      issues.push({
        code: 'DUPLICATE_HUB_SLUG',
        path: 'manifest.json',
        message: `Duplicate hubSlug "${hub.hubSlug}"`,
      })
    }
    seenHubs.add(hub.hubSlug)

    for (const manifestPage of hub.pages) {
      manifestPageTotal += 1
      if (seenPageNos.has(manifestPage.pageNo)) {
        issues.push({
          code: 'DUPLICATE_PAGE_NO',
          path: 'manifest.json',
          message: `Duplicate manifest pageNo ${manifestPage.pageNo}`,
        })
      }
      seenPageNos.add(manifestPage.pageNo)

      if (seenPageHashes.has(manifestPage.sha256Hex)) {
        issues.push({
          code: 'DUPLICATE_MANIFEST_SHA256',
          path: 'manifest.json',
          message: `Duplicate manifest sha256Hex "${manifestPage.sha256Hex}"`,
        })
      }
      seenPageHashes.add(manifestPage.sha256Hex)

      const relGoldFile = manifestPage.goldFile ?? defaultGoldFilePath(manifestPage.pageNo)
      const resolvedGoldFile = resolveInsideCorpus(
        resolvedDir,
        relGoldFile,
        issues,
        `manifest.json#page-${manifestPage.pageNo}`
      )
      if (resolvedGoldFile === null) continue

      if (expectedGoldFiles.has(resolvedGoldFile)) {
        issues.push({
          code: 'DUPLICATE_GOLD_FILE_REF',
          path: 'manifest.json',
          message: `Multiple manifest pages point to "${relGoldFile}"`,
        })
        continue
      }
      expectedGoldFiles.add(resolvedGoldFile)

      const pageBytes = readRegularFileBytes(
        resolvedGoldFile,
        relGoldFile,
        'MISSING_GOLD_FILE',
        issues
      )
      if (pageBytes === null) continue

      let rawPage: unknown
      try {
        rawPage = JSON.parse(pageBytes.toString('utf8'))
      } catch (error) {
        issues.push({
          code: 'INVALID_PAGE_JSON',
          path: relGoldFile,
          message: `Invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
        })
        continue
      }

      checkRawZeroOcrAndSpend(rawPage, relGoldFile, issues)
      const pageParsed = v.safeParse(goldPageSchema, rawPage)
      if (!pageParsed.success) {
        issues.push({
          code: 'PAGE_SCHEMA_INVALID',
          path: relGoldFile,
          message: formatValibotIssues(pageParsed.issues),
        })
        continue
      }

      const page = pageParsed.output
      if (page.campaignIdRef !== manifest.campaignIdRef) {
        issues.push({
          code: 'CAMPAIGN_REF_MISMATCH',
          path: relGoldFile,
          message: `Expected campaignIdRef "${manifest.campaignIdRef}", got "${page.campaignIdRef}"`,
        })
      }
      if (page.labelingGuideVersion !== manifest.labelingGuideVersion) {
        issues.push({
          code: 'GUIDE_VERSION_MISMATCH',
          path: relGoldFile,
          message: `Expected labelingGuideVersion "${manifest.labelingGuideVersion}", got "${page.labelingGuideVersion}"`,
        })
      }
      if (page.hubSlug !== hub.hubSlug) {
        issues.push({
          code: 'HUB_SLUG_MISMATCH',
          path: relGoldFile,
          message: `Expected hubSlug "${hub.hubSlug}", got "${page.hubSlug}"`,
        })
      }
      if (page.pageNo !== manifestPage.pageNo) {
        issues.push({
          code: 'PAGE_NO_MISMATCH',
          path: relGoldFile,
          message: `Expected pageNo ${manifestPage.pageNo}, got ${page.pageNo}`,
        })
      }
      if (page.evidenceSha256Hex !== manifestPage.sha256Hex) {
        issues.push({
          code: 'SHA256_MISMATCH',
          path: relGoldFile,
          message: `SHA-256 mismatch vs manifest: expected "${manifestPage.sha256Hex}", got "${page.evidenceSha256Hex}"`,
        })
      }
      if (page.imageWidth !== manifestPage.width || page.imageHeight !== manifestPage.height) {
        issues.push({
          code: 'IMAGE_DIMENSIONS_MISMATCH',
          path: relGoldFile,
          message: `Expected ${manifestPage.width}x${manifestPage.height}, got ${page.imageWidth}x${page.imageHeight}`,
        })
      }
      if (page.adjudicationStatus !== 'adjudicated') {
        issues.push({
          code: 'UNADJUDICATED_PAGE',
          path: relGoldFile,
          message: `Page adjudicationStatus must be 'adjudicated', got '${page.adjudicationStatus}'`,
        })
      }
      const manifestProvenance = manifest.provenance ?? 'manual_zero_ai'
      const pageProvenance = page.provenance ?? 'manual_zero_ai'
      if (manifestProvenance === 'manual_zero_ai' && pageProvenance !== 'manual_zero_ai') {
        issues.push({
          code: 'PROVENANCE_MISMATCH',
          path: relGoldFile,
          message: `manual_zero_ai manifest cannot include page with provenance '${pageProvenance}'`,
        })
      }

      const { pricedTiles } = validatePageRegions(page, relGoldFile, issues)
      if (
        page.provenance === 'ai_draft_human_verified' &&
        page.adjudicationStatus === 'adjudicated'
      ) {
        if (page.verifiedTileCount === null || page.verifiedTileCount === undefined) {
          issues.push({
            code: 'MISSING_VERIFIED_TILE_COUNT',
            path: relGoldFile,
            message: 'Adjudicated ai_draft_human_verified page requires verifiedTileCount',
          })
        } else if (page.verifiedTileCount !== pricedTiles.length) {
          issues.push({
            code: 'VERIFIED_TILE_COUNT_MISMATCH',
            path: relGoldFile,
            message: `verifiedTileCount (${page.verifiedTileCount}) does not match priced_tile count (${pricedTiles.length})`,
          })
        }
      }
      pagesByNo.set(page.pageNo, page)
      orderedPages.push(page)
    }
  }

  if (manifest.sourceManifestSha256Hex !== undefined) {
    if (manifestPageTotal < 1) {
      issues.push({
        code: 'EMPTY_SUBSET_MANIFEST',
        path: 'manifest.json',
        message: 'Subset manifest must contain at least 1 page',
      })
    }
    if (
      manifest.totalDiscoveredPages !== undefined &&
      manifestPageTotal > manifest.totalDiscoveredPages
    ) {
      issues.push({
        code: 'TOTAL_PAGES_MISMATCH',
        path: 'manifest.json',
        message: `Subset manifest pages (${manifestPageTotal}) exceed totalDiscoveredPages (${manifest.totalDiscoveredPages})`,
      })
    }
    const maxAllowedPageNo = manifest.totalDiscoveredPages ?? Number.MAX_SAFE_INTEGER
    for (const pageNo of seenPageNos) {
      if (pageNo > maxAllowedPageNo) {
        issues.push({
          code: 'SUBSET_PAGE_NO_OUT_OF_RANGE',
          path: `manifest.json#page-${pageNo}`,
          message: `Subset manifest pageNo (${pageNo}) exceeds totalDiscoveredPages (${maxAllowedPageNo})`,
        })
      }
    }
  } else {
    if (
      manifest.totalDiscoveredPages !== undefined &&
      manifest.totalDiscoveredPages !== manifestPageTotal
    ) {
      issues.push({
        code: 'TOTAL_PAGES_MISMATCH',
        path: 'manifest.json',
        message: `totalDiscoveredPages (${manifest.totalDiscoveredPages}) does not match actual manifest pages (${manifestPageTotal})`,
      })
    }

    for (let expectedNo = 1; expectedNo <= manifestPageTotal; expectedNo += 1) {
      if (!seenPageNos.has(expectedNo)) {
        issues.push({
          code: 'NON_CONTIGUOUS_MANIFEST_PAGE_NO',
          path: 'manifest.json',
          message: `Manifest pageNo sequence must be contiguous 1..${manifestPageTotal}; missing page ${expectedNo}`,
        })
      }
    }
  }

  const labelsDir = path.join(resolvedDir, 'labels')
  if (existsSync(labelsDir)) {
    const labelsStat = lstatSync(labelsDir)
    if (labelsStat.isSymbolicLink() || !labelsStat.isDirectory()) {
      issues.push({
        code: 'INVALID_LABELS_DIR',
        path: 'labels',
        message: 'labels/ must be a non-symlink directory',
      })
    } else {
      for (const entry of readdirSync(labelsDir).sort()) {
        if (!entry.endsWith('.gold.json')) continue
        const fullEntry = path.join(labelsDir, entry)
        if (!expectedGoldFiles.has(fullEntry)) {
          issues.push({
            code: 'ORPHAN_GOLD_FILE',
            path: `labels/${entry}`,
            message: `Gold label file labels/${entry} is not referenced in manifest.json`,
          })
        }
      }
    }
  }

  const adjudications = loadAndValidateAdjudications(resolvedDir, pagesByNo, issues)

  if (issues.length > 0) {
    throw new GoldVerificationError(issues)
  }

  const report = buildCoverageReport(manifest, manifestSha256Hex, pagesByNo, adjudications)
  const markdown = renderCoverageReportMarkdown(report)

  if (options?.writeReport) {
    writeFileAtomicSync(
      path.join(resolvedDir, 'coverage-report.json'),
      `${JSON.stringify(report, null, 2)}\n`
    )
    writeFileAtomicSync(path.join(resolvedDir, 'coverage-report.md'), markdown)
  }

  orderedPages.sort((a, b) => a.pageNo - b.pageNo)

  return {
    corpusDir: resolvedDir,
    manifestSha256Hex,
    manifest,
    pages: orderedPages,
    adjudications,
    report,
    markdown,
  }
}

export interface CliIo {
  stdout: (chunk: string) => void
  stderr: (chunk: string) => void
}

const DEFAULT_IO: CliIo = {
  stdout: (chunk) => {
    process.stdout.write(chunk)
  },
  stderr: (chunk) => {
    process.stderr.write(chunk)
  },
}

function usageText(): string {
  return [
    'Usage: gold-verify <corpus-dir> [--write-report] [--json]',
    '',
    'Validates a human-labeled gold corpus fail-closed against strict Valibot schemas',
    'and accounting invariants (SHA-256 parity, ocrCallsUsed === 0, adjudicated status,',
    'contiguous tileNo, valid bboxes, bounded dates on accepted tiles, reason codes).',
    '',
    'Options:',
    '  --write-report   Atomically write coverage-report.json and coverage-report.md',
    '  --json           Emit verification result or errors as JSON',
    '  -h, --help       Show this help message',
  ].join('\n')
}

export function runGoldVerifyCli(argv: readonly string[], io: CliIo = DEFAULT_IO): number {
  let corpusDir: string | null = null
  let writeReport = false
  let jsonOutput = false

  for (const arg of argv) {
    if (arg === '-h' || arg === '--help') {
      io.stdout(`${usageText()}\n`)
      return 0
    }
    if (arg === '--write-report') {
      writeReport = true
      continue
    }
    if (arg === '--json') {
      jsonOutput = true
      continue
    }
    if (arg.startsWith('-')) {
      io.stderr(`Unknown option: ${arg}\n${usageText()}\n`)
      return 2
    }
    if (corpusDir !== null) {
      io.stderr(`Unexpected positional argument: ${arg}\n${usageText()}\n`)
      return 2
    }
    corpusDir = arg
  }

  if (corpusDir === null) {
    io.stderr(`Missing <corpus-dir> argument\n${usageText()}\n`)
    return 2
  }

  try {
    const result = verifyGoldCorpus(corpusDir, { writeReport })
    if (jsonOutput) {
      io.stdout(`${JSON.stringify({ ok: true, report: result.report }, null, 2)}\n`)
    } else {
      const { totals } = result.report
      io.stdout(
        `OK: ${result.report.campaignIdRef} (${totals.pages} pages, ${totals.pricedTiles} priced tiles, ${totals.noPriceRegions} no-price regions, ${totals.deliberateOmissions} omissions, ${totals.adjudications} adjudications, ocrCallsUsed=${result.report.attestation.ocrCallsUsed}, provenance=${result.report.provenance})\n`
      )
      if (writeReport) {
        io.stdout(
          `Wrote ${path.join(result.corpusDir, 'coverage-report.json')} and ${path.join(result.corpusDir, 'coverage-report.md')}\n`
        )
      }
    }
    return 0
  } catch (error) {
    if (error instanceof GoldVerificationError) {
      if (jsonOutput) {
        io.stderr(`${JSON.stringify({ ok: false, issues: error.issues }, null, 2)}\n`)
      } else {
        io.stderr(`${error.message}\n`)
        for (const issue of error.issues) {
          io.stderr(`  - [${issue.code}] ${issue.path}: ${issue.message}\n`)
        }
      }
      return 1
    }
    io.stderr(`${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  }
}

const entryFile = process.argv[1]
if (entryFile && path.resolve(entryFile) === fileURLToPath(import.meta.url)) {
  process.exitCode = runGoldVerifyCli(process.argv.slice(2))
}
