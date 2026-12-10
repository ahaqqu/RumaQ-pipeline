import { createHash } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as v from 'valibot'

import {
  draftThinkingLevelSchema,
  goldProvenanceSchema,
  hubValiditySchema,
  isoDateSchema,
  isoTimestampSchema,
  labelingGuideVersionSchema,
  mimeTypeSchema,
  nonEmptyStringSchema,
  positiveIntSchema,
  sha256HexSchema,
  storeCodeSchema,
  type GoldManifestHub,
} from '../../gold/schema.js'

const PILOT_DIR = path.dirname(fileURLToPath(import.meta.url))
export const DEFAULT_CAMPAIGN_A_DIR = path.resolve(PILOT_DIR, '../../gold/superindo/campaign-a')
export const DEFAULT_SUBSET_PATH = path.join(DEFAULT_CAMPAIGN_A_DIR, 'gold-subset-6.json')
export const DEFAULT_MANIFEST_PATH = path.join(DEFAULT_CAMPAIGN_A_DIR, 'manifest.json')
export const DEFAULT_DECISION_GOLD_PATH = path.resolve(
  PILOT_DIR,
  '../../../../benchmarks/decisions/samples/gold.json'
)

export const goldSubsetPageSchema = v.strictObject({
  pageNo: positiveIntSchema,
  hubPageNo: positiveIntSchema,
  hubSlug: nonEmptyStringSchema,
  sourceCampaignRef: nonEmptyStringSchema,
  goldFile: nonEmptyStringSchema,
  sourceUrl: nonEmptyStringSchema,
  imageUrl: nonEmptyStringSchema,
  attribution: nonEmptyStringSchema,
  sha256Hex: sha256HexSchema,
  sizeBytes: positiveIntSchema,
  mimeType: mimeTypeSchema,
  width: positiveIntSchema,
  height: positiveIntSchema,
  caption: v.nullable(v.string()),
})
export type GoldSubsetPage = v.InferOutput<typeof goldSubsetPageSchema>

export const goldSubsetSchema = v.strictObject({
  schemaVersion: v.literal(1),
  campaignIdRef: nonEmptyStringSchema,
  storeCode: storeCodeSchema,
  retailerSlug: nonEmptyStringSchema,
  regionCode: nonEmptyStringSchema,
  manifestSha256Hex: sha256HexSchema,
  labelingGuideVersion: labelingGuideVersionSchema,
  provenance: goldProvenanceSchema,
  draftModel: nonEmptyStringSchema,
  draftThinkingLevel: draftThinkingLevelSchema,
  totalPages: positiveIntSchema,
  pages: v.pipe(v.array(goldSubsetPageSchema), v.minLength(1)),
})
export type GoldSubset = v.InferOutput<typeof goldSubsetSchema>

const discoveryManifestPageSchema = v.object({
  pageNo: positiveIntSchema,
  hubPageNo: positiveIntSchema,
  sha256Hex: sha256HexSchema,
  sizeBytes: positiveIntSchema,
  mimeType: mimeTypeSchema,
  width: positiveIntSchema,
  height: positiveIntSchema,
})

const discoveryManifestHubSchema = v.object({
  hubSlug: nonEmptyStringSchema,
  sourceCampaignRef: nonEmptyStringSchema,
  title: nonEmptyStringSchema,
  validity: v.optional(v.nullable(hubValiditySchema), null),
  pages: v.pipe(v.array(discoveryManifestPageSchema), v.minLength(1)),
})

export const pilotDiscoveryManifestSchema = v.object({
  schemaVersion: v.literal(1),
  storeCode: storeCodeSchema,
  retailerSlug: nonEmptyStringSchema,
  regionCode: nonEmptyStringSchema,
  capturedAtUtc: isoTimestampSchema,
  capturedDateWib: isoDateSchema,
  totalDiscoveredPages: positiveIntSchema,
  hubs: v.pipe(v.array(discoveryManifestHubSchema), v.minLength(1)),
})
export type PilotDiscoveryManifest = v.InferOutput<typeof pilotDiscoveryManifestSchema>

export interface CoverValidityInfo {
  rawText: string
  literalText: string
  validFrom: string
  validUntilInclusive: string
}

export interface LoadedSubsetAndManifest {
  subset: GoldSubset
  manifest: PilotDiscoveryManifest
  manifestSha256Hex: string
  hubValidityBySlug: ReadonlyMap<string, CoverValidityInfo | null>
}

export interface VerifiedFreezeImage {
  page: GoldSubsetPage
  imagePath: string
  bytes: Buffer
  sha256Hex: string
}

/** Formats Valibot validation issues into a single human-readable diagnostic string. */
export function formatValibotIssues(issues: readonly v.BaseIssue<unknown>[]): string {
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

/** Computes lowercase hex SHA-256 of bytes or UTF-8 string. */
export function sha256Hex(data: Uint8Array | Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}

/** Zero-pads a 1-based page number to at least two digits (e.g. `2 -> "02"`). */
export function padPageNo(pageNo: number): string {
  return String(pageNo).padStart(2, '0')
}

/** Asserts that `dirPath` exists and is a regular non-symlink directory. */
export function assertNonSymlinkDirectory(dirPath: string, label = dirPath): void {
  if (!existsSync(dirPath)) {
    throw new Error(`Required directory does not exist: ${label} (${dirPath})`)
  }
  const stat = lstatSync(dirPath)
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Expected regular non-symlink directory for ${label}: ${dirPath}`)
  }
}

/** Reads a regular non-symlink file, failing closed on missing files or symlinks. */
export function readRegularFileBytes(filePath: string, label = filePath): Buffer {
  if (!existsSync(filePath)) {
    throw new Error(`Required file does not exist: ${label} (${filePath})`)
  }
  const stat = lstatSync(filePath)
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`Expected regular non-symlink file for ${label}: ${filePath}`)
  }
  return readFileSync(filePath)
}

/** Writes UTF-8 text atomically via sibling temp file + rename. */
export function writeFileAtomicSync(targetPath: string, content: string): void {
  const dir = path.dirname(targetPath)
  mkdirSync(dir, { recursive: true })
  const base = path.basename(targetPath)
  const suffix = `${process.pid}-${Math.random().toString(36).slice(2, 8)}`
  const tempPath = path.join(dir, `.${base}.tmp-${suffix}`)
  try {
    writeFileSync(tempPath, content, 'utf8')
    renameSync(tempPath, targetPath)
  } catch (error) {
    rmSync(tempPath, { force: true })
    throw error
  }
}

/** Parses JSON from a regular non-symlink file and validates it with Valibot. */
export function readAndValidateJson<TSchema extends v.GenericSchema>(
  filePath: string,
  schema: TSchema,
  label = filePath
): { parsed: v.InferOutput<TSchema>; rawBytes: Buffer } {
  const rawBytes = readRegularFileBytes(filePath, label)
  let decoded: unknown
  try {
    decoded = JSON.parse(rawBytes.toString('utf8'))
  } catch (error) {
    throw new Error(
      `Invalid JSON in ${label}: ${error instanceof Error ? error.message : String(error)}`
    )
  }
  const result = v.safeParse(schema, decoded)
  if (!result.success) {
    throw new Error(`Schema validation failed for ${label}: ${formatValibotIssues(result.issues)}`)
  }
  return { parsed: result.output, rawBytes }
}

/**
 * Loads `gold-subset-6.json` and `manifest.json`, verifying manifest SHA-256 parity
 * and per-page metadata alignment between the subset and discovery manifest.
 */
export function loadSubsetAndManifest(options?: {
  subsetPath?: string
  manifestPath?: string
}): LoadedSubsetAndManifest {
  const subsetPath = options?.subsetPath ?? DEFAULT_SUBSET_PATH
  const manifestPath = options?.manifestPath ?? DEFAULT_MANIFEST_PATH

  const { parsed: subset } = readAndValidateJson(subsetPath, goldSubsetSchema, 'gold-subset-6.json')
  const { parsed: manifest, rawBytes: manifestBytes } = readAndValidateJson(
    manifestPath,
    pilotDiscoveryManifestSchema,
    'manifest.json'
  )

  const manifestSha256Hex = sha256Hex(manifestBytes)
  if (subset.manifestSha256Hex !== manifestSha256Hex) {
    throw new Error(
      `Manifest SHA-256 mismatch: gold-subset-6 expects ${subset.manifestSha256Hex}, got ${manifestSha256Hex}`
    )
  }

  if (subset.pages.length !== subset.totalPages) {
    throw new Error(
      `Subset totalPages (${subset.totalPages}) does not match pages.length (${subset.pages.length})`
    )
  }

  const manifestHubBySlug = new Map<
    string,
    PilotDiscoveryManifest['hubs'][number] & { validity?: GoldManifestHub['validity'] }
  >()
  const manifestPageByNo = new Map<
    number,
    { hubSlug: string; page: PilotDiscoveryManifest['hubs'][number]['pages'][number] }
  >()
  const hubValidityBySlug = new Map<string, CoverValidityInfo | null>()

  for (const hub of manifest.hubs) {
    manifestHubBySlug.set(hub.hubSlug, hub)
    const validity = hub.validity
    if (
      validity &&
      validity.status === 'parsed' &&
      validity.validFrom &&
      validity.validUntilInclusive &&
      validity.rawText
    ) {
      hubValidityBySlug.set(hub.hubSlug, {
        rawText: validity.rawText,
        literalText: validity.rawText,
        validFrom: validity.validFrom,
        validUntilInclusive: validity.validUntilInclusive,
      })
    } else {
      hubValidityBySlug.set(hub.hubSlug, null)
    }

    for (const page of hub.pages) {
      manifestPageByNo.set(page.pageNo, { hubSlug: hub.hubSlug, page })
    }
  }

  const seenSubsetPages = new Set<number>()
  for (const subPage of subset.pages) {
    if (seenSubsetPages.has(subPage.pageNo)) {
      throw new Error(`Duplicate pageNo ${subPage.pageNo} in gold-subset-6.json`)
    }
    seenSubsetPages.add(subPage.pageNo)

    const manifestEntry = manifestPageByNo.get(subPage.pageNo)
    if (!manifestEntry) {
      throw new Error(`Subset pageNo ${subPage.pageNo} is absent from manifest.json`)
    }
    if (manifestEntry.hubSlug !== subPage.hubSlug) {
      throw new Error(
        `Subset page ${subPage.pageNo} hubSlug "${subPage.hubSlug}" mismatches manifest "${manifestEntry.hubSlug}"`
      )
    }
    const mp = manifestEntry.page
    if (mp.sha256Hex !== subPage.sha256Hex) {
      throw new Error(
        `Subset page ${subPage.pageNo} sha256Hex "${subPage.sha256Hex}" mismatches manifest "${mp.sha256Hex}"`
      )
    }
    if (
      mp.sizeBytes !== subPage.sizeBytes ||
      mp.width !== subPage.width ||
      mp.height !== subPage.height
    ) {
      throw new Error(`Subset page ${subPage.pageNo} dimensions/sizeBytes mismatch manifest.json`)
    }
  }

  return { subset, manifest, manifestSha256Hex, hubValidityBySlug }
}

/**
 * Verifies every frozen JPEG in `<freezeDir>/pages/<sha256>.jpg` against exact
 * SHA-256 and byte length, failing closed on missing, corrupt, or symlinked files.
 */
export function verifyFreezeImages(
  pages: readonly GoldSubsetPage[],
  freezeDir: string
): Map<number, VerifiedFreezeImage> {
  const resolvedFreezeDir = path.resolve(freezeDir)
  assertNonSymlinkDirectory(resolvedFreezeDir, 'freeze-dir')
  const pagesDir = path.join(resolvedFreezeDir, 'pages')
  assertNonSymlinkDirectory(pagesDir, 'freeze-dir/pages')

  const verified = new Map<number, VerifiedFreezeImage>()
  for (const page of pages) {
    if (!/^[0-9a-f]{64}$/.test(page.sha256Hex)) {
      throw new Error(`Invalid sha256Hex for page ${page.pageNo}: ${page.sha256Hex}`)
    }
    const imagePath = path.join(pagesDir, `${page.sha256Hex}.jpg`)
    const bytes = readRegularFileBytes(
      imagePath,
      `pages/${page.sha256Hex}.jpg (page ${page.pageNo})`
    )
    const actualSha256 = sha256Hex(bytes)
    if (actualSha256 !== page.sha256Hex) {
      throw new Error(
        `SHA-256 mismatch for page ${page.pageNo} (${imagePath}): expected ${page.sha256Hex}, got ${actualSha256}`
      )
    }
    if (bytes.length !== page.sizeBytes) {
      throw new Error(
        `Byte size mismatch for page ${page.pageNo} (${imagePath}): expected ${page.sizeBytes}, got ${bytes.length}`
      )
    }
    verified.set(page.pageNo, {
      page,
      imagePath,
      bytes,
      sha256Hex: actualSha256,
    })
  }
  return verified
}

/** Nearest-rank percentile (`rank = ceil(p * n)`). Returns `null` when empty. */
export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const rank = Math.ceil(p * sorted.length)
  const index = Math.min(sorted.length - 1, Math.max(0, rank - 1))
  return sorted[index] ?? null
}

/** 95% Wilson binomial confidence interval (`z = 1.96`). */
export function wilsonInterval(
  correct: number,
  total: number,
  z = 1.96
): { low: number; high: number; lowPct: number; highPct: number; level: number } | null {
  if (total <= 0) return null
  const p = correct / total
  const z2 = z * z
  const denom = 1 + z2 / total
  const center = p + z2 / (2 * total)
  const spread = z * Math.sqrt((p * (1 - p)) / total + z2 / (4 * total * total))
  const clamp = (val: number): number => (val < 1e-12 ? 0 : val > 1 - 1e-12 ? 1 : val)
  const low = clamp(Math.max(0, (center - spread) / denom))
  const high = clamp(Math.min(1, (center + spread) / denom))
  return {
    low,
    high,
    lowPct: Math.round(low * 10_000) / 100,
    highPct: Math.round(high * 10_000) / 100,
    level: 0.95,
  }
}

/** Escapes HTML special characters to prevent XSS in rendered templates. */
export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

/** Normalizes a product title or label for deterministic matching and diffs. */
export function normalizeMatchText(value: string | null | undefined): string {
  return String(value ?? '')
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
}

function diceSimilarity(left: string, right: string): number {
  if (left === right) return 1
  if (left.length < 2 || right.length < 2) return 0
  const leftBigrams = new Map<string, number>()
  for (let i = 0; i < left.length - 1; i += 1) {
    const bg = left.slice(i, i + 2)
    leftBigrams.set(bg, (leftBigrams.get(bg) ?? 0) + 1)
  }
  let intersection = 0
  for (let i = 0; i < right.length - 1; i += 1) {
    const bg = right.slice(i, i + 2)
    const count = leftBigrams.get(bg) ?? 0
    if (count > 0) {
      intersection += 1
      leftBigrams.set(bg, count - 1)
    }
  }
  return (2 * intersection) / (left.length - 1 + (right.length - 1))
}

export interface TileMatchCandidate {
  name: string
  shelfAmountIdr: number | null
}

export interface TilePairMatch {
  leftIndex: number
  rightIndex: number
  score: number
}

/**
 * Greedily pairs left and right tile lists 1-to-1 by normalized name similarity
 * (with exact shelf-price tie-breaking), preventing mid-page shifts from cascading.
 */
export function matchTileLists(
  leftTiles: readonly TileMatchCandidate[],
  rightTiles: readonly TileMatchCandidate[],
  minScore = 0.55
): {
  pairs: TilePairMatch[]
  unmatchedLeftIndices: number[]
  unmatchedRightIndices: number[]
} {
  const candidates: TilePairMatch[] = []
  const normLeft = leftTiles.map((t) => normalizeMatchText(t.name))
  const normRight = rightTiles.map((t) => normalizeMatchText(t.name))

  for (let i = 0; i < leftTiles.length; i += 1) {
    for (let j = 0; j < rightTiles.length; j += 1) {
      const a = normLeft[i] ?? ''
      const b = normRight[j] ?? ''
      if (!a || !b) continue
      let score = a === b ? 1 : diceSimilarity(a, b)
      if (score < minScore) continue
      const priceBonus =
        leftTiles[i]!.shelfAmountIdr !== null &&
        leftTiles[i]!.shelfAmountIdr === rightTiles[j]!.shelfAmountIdr
          ? 0.05
          : 0
      score = Math.min(1.05, score + priceBonus)
      candidates.push({ leftIndex: i, rightIndex: j, score })
    }
  }

  candidates.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    const distA = Math.abs(a.leftIndex - a.rightIndex)
    const distB = Math.abs(b.leftIndex - b.rightIndex)
    if (distA !== distB) return distA - distB
    if (a.leftIndex !== b.leftIndex) return a.leftIndex - b.leftIndex
    return a.rightIndex - b.rightIndex
  })

  const usedLeft = new Set<number>()
  const usedRight = new Set<number>()
  const pairs: TilePairMatch[] = []

  for (const cand of candidates) {
    if (usedLeft.has(cand.leftIndex) || usedRight.has(cand.rightIndex)) continue
    usedLeft.add(cand.leftIndex)
    usedRight.add(cand.rightIndex)
    pairs.push(cand)
  }

  pairs.sort((a, b) => a.leftIndex - b.leftIndex)

  const unmatchedLeftIndices: number[] = []
  for (let i = 0; i < leftTiles.length; i += 1) {
    if (!usedLeft.has(i)) unmatchedLeftIndices.push(i)
  }
  const unmatchedRightIndices: number[] = []
  for (let j = 0; j < rightTiles.length; j += 1) {
    if (!usedRight.has(j)) unmatchedRightIndices.push(j)
  }

  return { pairs, unmatchedLeftIndices, unmatchedRightIndices }
}
