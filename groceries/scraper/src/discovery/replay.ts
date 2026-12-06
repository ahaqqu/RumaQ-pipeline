// Deterministic frozen-byte replay engine (Phase 4 §3.5):
// - Injects forbiddenNetworkFetcher that throws immediately on any network/browser call
// - Verifies SHA256SUMS and bundle.json integrity (regular files, no symlinks, no traversal)
// - Re-runs the exact HTML parsers, allowlist, sentinels, image probes, and manifest builder
// - Asserts byte-identical manifest determinism against the frozen manifest.json

import { lstat, readdir, readFile } from 'node:fs/promises'
import path from 'node:path'

import * as v from 'valibot'
import {
  evidenceMimeTypeSchema,
  httpsUrlSchema,
  isoDateSchema,
  sha256HexSchema,
} from '@rumaq/contract-v2'
import type { FetchLike, PlainFetcher } from '../fetch/plain.js'
import type { FreezeBundle, FreezeBundleHubEntry } from './freeze.js'
import { sha256BytesHex, verifyImagePayload } from './image-probe.js'
import {
  buildDiscoveryManifest,
  prettyCanonicalJsonString,
  type BuildDiscoveryManifestResult,
} from './manifest.js'
import {
  assertUniqueHubContentHashes,
  parseKatalogHub,
  parsePromoKoranHub,
  validateParsedHubs,
  type CapturedHub,
  type CapturedHubSlide,
} from './superindo-v2.js'

export class ReplayIntegrityError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ReplayIntegrityError'
  }
}

export class ForbiddenNetworkError extends Error {
  constructor(operation: string, url?: string) {
    super(
      `forbiddenNetworkFetcher: attempted ${operation}${url ? `(${url})` : ''} during offline/replay execution`
    )
    this.name = 'ForbiddenNetworkError'
  }
}

/** Network/browser fetcher that fails immediately on any call. */
export function createForbiddenNetworkFetcher(): PlainFetcher {
  return {
    fetchHtml(url: string) {
      throw new ForbiddenNetworkError('fetchHtml', url)
    },
    fetchRendered(url: string) {
      throw new ForbiddenNetworkError('fetchRendered', url)
    },
    fetchAction(url: string) {
      throw new ForbiddenNetworkError('fetchAction', url)
    },
    fetchBytes(url: string) {
      throw new ForbiddenNetworkError('fetchBytes', url)
    },
    fetchDocument(url: string) {
      throw new ForbiddenNetworkError('fetchDocument', url)
    },
    async close() {},
  }
}

/** Raw FetchLike double that throws on any network call. */
export const forbiddenFetchLike: FetchLike = async (url: string) => {
  throw new ForbiddenNetworkError('fetch', url)
}

const freezeBundlePageSchema = v.strictObject({
  pageNo: v.pipe(v.number(), v.integer(), v.minValue(1)),
  hubPageNo: v.pipe(v.number(), v.integer(), v.minValue(1)),
  sourceUrl: httpsUrlSchema,
  imageUrl: httpsUrlSchema,
  attribution: v.pipe(v.string(), v.minLength(1)),
  caption: v.nullable(v.string()),
  slideId: v.nullable(v.string()),
  captionSlug: v.nullable(v.string()),
  sha256Hex: sha256HexSchema,
  sizeBytes: v.pipe(v.number(), v.integer(), v.minValue(1)),
  mimeType: evidenceMimeTypeSchema,
  width: v.pipe(v.number(), v.integer(), v.minValue(1)),
  height: v.pipe(v.number(), v.integer(), v.minValue(1)),
  filePath: v.pipe(v.string(), v.minLength(1)),
})

const freezeBundleHubSchema = v.strictObject({
  hubSlug: v.picklist(['katalog-super-hemat', 'promo-koran']),
  hubUrl: httpsUrlSchema,
  fancyboxFilter: v.pipe(v.string(), v.minLength(1)),
  sourceCampaignRef: v.pipe(v.string(), v.minLength(1)),
  htmlPath: v.pipe(v.string(), v.minLength(1)),
  htmlSha256Hex: sha256HexSchema,
  pages: v.array(freezeBundlePageSchema),
})

const freezeBundleSchema = v.strictObject({
  bundleSchemaVersion: v.literal(1),
  storeCode: v.pipe(v.string(), v.minLength(1)),
  retailerSlug: v.pipe(v.string(), v.minLength(1)),
  regionCode: v.pipe(v.string(), v.minLength(1)),
  capturedAtUtc: v.pipe(v.string(), v.minLength(1)),
  capturedDateWib: isoDateSchema,
  pipelineReleaseRef: v.pipe(v.string(), v.minLength(1)),
  maxPagesBudget: v.pipe(v.number(), v.integer(), v.minValue(1)),
  hubs: v.array(freezeBundleHubSchema),
})

const SHA256_LINE_RE = /^([0-9a-f]{64})  ([^\r\n]+)$/

function assertSafeRelativePath(relPath: string): void {
  if (
    relPath.length === 0 ||
    relPath.startsWith('/') ||
    relPath.includes('\\') ||
    relPath.includes('\0')
  ) {
    throw new ReplayIntegrityError(
      `Unsafe relative path in freeze bundle: ${JSON.stringify(relPath)}`
    )
  }
  const segments = relPath.split('/')
  if (segments.some((s) => s === '' || s === '.' || s === '..')) {
    throw new ReplayIntegrityError(
      `Path traversal segment in freeze bundle: ${JSON.stringify(relPath)}`
    )
  }
}

async function assertNoSymlinkSubdir(dirPath: string, label: string): Promise<boolean> {
  let st: Awaited<ReturnType<typeof lstat>>
  try {
    st = await lstat(dirPath)
  } catch {
    return false
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new ReplayIntegrityError(`Freeze bundle directory must not be a symlink: ${label}`)
  }
  return true
}

async function readRegularFileVerified(
  rootDir: string,
  relPath: string
): Promise<{ bytes: Uint8Array; sha256Hex: string }> {
  assertSafeRelativePath(relPath)
  const resolvedRoot = path.resolve(rootDir)
  const segments = relPath.split('/')
  let cur = resolvedRoot
  for (let i = 0; i < segments.length - 1; i++) {
    cur = path.join(cur, segments[i]!)
    let dirStat: Awaited<ReturnType<typeof lstat>>
    try {
      dirStat = await lstat(cur)
    } catch (cause) {
      throw new ReplayIntegrityError(
        `Missing freeze bundle directory for ${relPath}: ${String(cause)}`
      )
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new ReplayIntegrityError(`Symlink or non-directory parent in freeze bundle: ${relPath}`)
    }
  }

  const target = path.resolve(resolvedRoot, relPath)
  if (!target.startsWith(`${resolvedRoot}${path.sep}`)) {
    throw new ReplayIntegrityError(`Escaped root path in freeze bundle: ${relPath}`)
  }
  let stat: Awaited<ReturnType<typeof lstat>>
  try {
    stat = await lstat(target)
  } catch (cause) {
    throw new ReplayIntegrityError(`Missing freeze bundle file ${relPath}: ${String(cause)}`)
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new ReplayIntegrityError(`Freeze bundle entry must be a regular file: ${relPath}`)
  }
  const bytes = new Uint8Array(await readFile(target))
  return { bytes, sha256Hex: sha256BytesHex(bytes) }
}

async function listRelativeFiles(dir: string, prefix: string): Promise<string[]> {
  if (!(await assertNoSymlinkSubdir(dir, prefix))) {
    return []
  }
  let entries: string[]
  try {
    entries = await readdir(dir)
  } catch {
    return []
  }
  const out: string[] = []
  for (const name of entries.sort()) {
    const full = path.join(dir, name)
    const st = await lstat(full)
    if (st.isSymbolicLink()) {
      throw new ReplayIntegrityError(`Symlink forbidden in freeze bundle: ${prefix}/${name}`)
    }
    if (st.isFile()) {
      out.push(`${prefix}/${name}`)
    }
  }
  return out
}

export interface ReplayExecutionResult extends BuildDiscoveryManifestResult {
  bundle: FreezeBundle
  katalog: CapturedHub
  koran: CapturedHub
  fetcher: PlainFetcher
}

/**
 * Load, integrity-verify, and deterministically replay a freeze bundle directory.
 * Always injects forbiddenNetworkFetcher so zero network/browser calls can occur.
 */
export async function replayFreezeBundle(options: {
  replayDir: string
  maxPagesBudget?: number
  campaignRefKatalog?: string
  campaignRefKoran?: string
  /** Optional hook for tests to verify forbiddenNetworkFetcher is active. */
  fetcher?: PlainFetcher
}): Promise<ReplayExecutionResult> {
  const fetcher = options.fetcher ?? createForbiddenNetworkFetcher()
  const { replayDir } = options

  let rootStat: Awaited<ReturnType<typeof lstat>>
  try {
    rootStat = await lstat(replayDir)
  } catch (cause) {
    throw new ReplayIntegrityError(`Missing replayDir ${replayDir}: ${String(cause)}`)
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new ReplayIntegrityError(`replayDir must be a non-symlink directory: ${replayDir}`)
  }

  const sumsFile = await readRegularFileVerified(replayDir, 'SHA256SUMS')
  const sumsText = Buffer.from(sumsFile.bytes).toString('utf8')
  const sumLines = sumsText.split('\n').filter((line) => line.length > 0)
  if (sumLines.length === 0) {
    throw new ReplayIntegrityError('SHA256SUMS is empty')
  }

  const checksums = new Map<string, string>()
  for (const line of sumLines) {
    const match = SHA256_LINE_RE.exec(line)
    if (!match) {
      throw new ReplayIntegrityError(`Malformed SHA256SUMS line: ${JSON.stringify(line)}`)
    }
    const [, expectedHash, relPath] = match
    assertSafeRelativePath(relPath!)
    if (checksums.has(relPath!)) {
      throw new ReplayIntegrityError(`Duplicate SHA256SUMS entry: ${relPath}`)
    }
    const actual = await readRegularFileVerified(replayDir, relPath!)
    if (actual.sha256Hex !== expectedHash) {
      throw new ReplayIntegrityError(
        `SHA256SUMS mismatch for ${relPath}: expected ${expectedHash}, got ${actual.sha256Hex}`
      )
    }
    checksums.set(relPath!, expectedHash!)
  }

  if (!checksums.has('bundle.json')) {
    throw new ReplayIntegrityError('SHA256SUMS missing bundle.json')
  }

  const bundleBytes = (await readRegularFileVerified(replayDir, 'bundle.json')).bytes
  let rawBundle: unknown
  try {
    rawBundle = JSON.parse(Buffer.from(bundleBytes).toString('utf8'))
  } catch (cause) {
    throw new ReplayIntegrityError(`Invalid JSON in bundle.json: ${String(cause)}`)
  }
  const bundleParsed = v.safeParse(freezeBundleSchema, rawBundle)
  if (!bundleParsed.success) {
    throw new ReplayIntegrityError('bundle.json failed schema validation')
  }
  const bundle: FreezeBundle = bundleParsed.output

  // Verify no unchecksummed files exist under html/ or pages/.
  for (const rel of [
    ...(await listRelativeFiles(path.join(replayDir, 'html'), 'html')),
    ...(await listRelativeFiles(path.join(replayDir, 'pages'), 'pages')),
  ]) {
    if (!checksums.has(rel)) {
      throw new ReplayIntegrityError(`Unverified file in freeze bundle (not in SHA256SUMS): ${rel}`)
    }
  }

  const katalogEntry = bundle.hubs.find((h) => h.hubSlug === 'katalog-super-hemat')
  const koranEntry = bundle.hubs.find((h) => h.hubSlug === 'promo-koran')
  if (!katalogEntry || !koranEntry) {
    throw new ReplayIntegrityError(
      'bundle.json must contain both katalog-super-hemat and promo-koran'
    )
  }

  const loadHubFromBundle = async (
    entry: FreezeBundleHubEntry,
    expectedOffset: number
  ): Promise<CapturedHub> => {
    if (!checksums.has(entry.htmlPath)) {
      throw new ReplayIntegrityError(`SHA256SUMS missing ${entry.htmlPath}`)
    }
    const htmlVerified = await readRegularFileVerified(replayDir, entry.htmlPath)
    if (htmlVerified.sha256Hex !== entry.htmlSha256Hex) {
      throw new ReplayIntegrityError(
        `bundle.json htmlSha256Hex mismatch for ${entry.htmlPath}: ${entry.htmlSha256Hex} !== ${htmlVerified.sha256Hex}`
      )
    }
    const html = Buffer.from(htmlVerified.bytes).toString('utf8')

    // Re-run exact HTML parsers on frozen HTML bytes.
    const parsed =
      entry.hubSlug === 'katalog-super-hemat'
        ? parseKatalogHub(html, entry.hubUrl)
        : parsePromoKoranHub(html, entry.hubUrl)

    if (parsed.slides.length !== entry.pages.length) {
      throw new ReplayIntegrityError(
        `Parsed slide count (${parsed.slides.length}) differs from bundle pages (${entry.pages.length}) for ${entry.hubSlug}`
      )
    }

    const pages: CapturedHubSlide[] = []
    for (let i = 0; i < parsed.slides.length; i++) {
      const slide = parsed.slides[i]!
      const bundlePage = entry.pages[i]!
      if (bundlePage.imageUrl !== slide.imageUrl || bundlePage.hubPageNo !== slide.hubPageNo) {
        throw new ReplayIntegrityError(
          `Bundle page mismatch at ${entry.hubSlug} index ${i}: ${bundlePage.imageUrl} vs ${slide.imageUrl}`
        )
      }
      if (!checksums.has(bundlePage.filePath)) {
        throw new ReplayIntegrityError(`SHA256SUMS missing page file ${bundlePage.filePath}`)
      }
      const pageFile = await readRegularFileVerified(replayDir, bundlePage.filePath)
      if (pageFile.sha256Hex !== bundlePage.sha256Hex) {
        throw new ReplayIntegrityError(
          `bundle.json page sha256 mismatch for ${bundlePage.filePath}`
        )
      }
      const payload = verifyImagePayload(pageFile.bytes, {
        declaredContentType: bundlePage.mimeType,
        hubSlug: entry.hubSlug,
        imageUrl: slide.imageUrl,
        pageNo: slide.hubPageNo,
      })
      if (
        payload.width !== bundlePage.width ||
        payload.height !== bundlePage.height ||
        payload.sizeBytes !== bundlePage.sizeBytes
      ) {
        throw new ReplayIntegrityError(`Probed image metadata mismatch for ${bundlePage.filePath}`)
      }
      pages.push({
        ...slide,
        pageNo: expectedOffset + slide.hubPageNo,
        bytes: pageFile.bytes,
        payload,
      })
    }

    assertUniqueHubContentHashes(entry.hubSlug, pages)
    return {
      hubSlug: parsed.hubSlug,
      hubUrl: parsed.hubUrl,
      fancyboxFilter: parsed.fancyboxFilter,
      title: parsed.title,
      htmlSha256Hex: parsed.htmlSha256Hex,
      declaredSlideCount: parsed.declaredSlideCount,
      editionNumber: parsed.editionNumber,
      html,
      pages,
    }
  }

  // Re-run HTML parsers before cross-hub validation and page verification.
  const katalogHtmlText = Buffer.from(
    (await readRegularFileVerified(replayDir, katalogEntry.htmlPath)).bytes
  ).toString('utf8')
  const koranHtmlText = Buffer.from(
    (await readRegularFileVerified(replayDir, koranEntry.htmlPath)).bytes
  ).toString('utf8')
  const parsedKatalog = parseKatalogHub(katalogHtmlText, katalogEntry.hubUrl)
  const parsedKoran = parsePromoKoranHub(koranHtmlText, koranEntry.hubUrl)
  validateParsedHubs(parsedKatalog, parsedKoran, bundle.maxPagesBudget)

  const katalog = await loadHubFromBundle(katalogEntry, 0)
  const koran = await loadHubFromBundle(koranEntry, katalog.pages.length)

  const frozenManifestOpts = {
    katalog,
    koran,
    capturedAtUtc: bundle.capturedAtUtc,
    capturedDateWib: bundle.capturedDateWib,
    pipelineReleaseRef: bundle.pipelineReleaseRef,
    maxPagesBudget: bundle.maxPagesBudget,
    campaignRefKatalog: katalogEntry.sourceCampaignRef,
    campaignRefKoran: koranEntry.sourceCampaignRef,
  }

  // Verify byte-identical determinism against disk manifest.json using the
  // bundle's frozen parameters BEFORE applying caller overrides.
  if (checksums.has('manifest.json')) {
    const diskManifestBytes = (await readRegularFileVerified(replayDir, 'manifest.json')).bytes
    const diskManifestText = Buffer.from(diskManifestBytes).toString('utf8')
    let diskReplayMode = false
    try {
      const parsedDisk = JSON.parse(diskManifestText) as { replayMode?: unknown }
      if (typeof parsedDisk.replayMode === 'boolean') {
        diskReplayMode = parsedDisk.replayMode
      }
    } catch (cause) {
      throw new ReplayIntegrityError(`Invalid JSON in manifest.json: ${String(cause)}`)
    }
    const deterministicCheck = buildDiscoveryManifest({
      ...frozenManifestOpts,
      replayMode: diskReplayMode,
    })
    const rebuiltText = prettyCanonicalJsonString(deterministicCheck.manifest)
    if (rebuiltText !== diskManifestText) {
      throw new ReplayIntegrityError(
        'Deterministic replay manifest mismatch: rebuilt manifest.json differs from frozen manifest.json'
      )
    }
  }

  const effectiveMaxPagesBudget = options.maxPagesBudget ?? bundle.maxPagesBudget
  if (effectiveMaxPagesBudget !== bundle.maxPagesBudget) {
    validateParsedHubs(parsedKatalog, parsedKoran, effectiveMaxPagesBudget)
  }

  const built = buildDiscoveryManifest({
    katalog,
    koran,
    capturedAtUtc: bundle.capturedAtUtc,
    capturedDateWib: bundle.capturedDateWib,
    pipelineReleaseRef: bundle.pipelineReleaseRef,
    maxPagesBudget: effectiveMaxPagesBudget,
    campaignRefKatalog: options.campaignRefKatalog ?? katalogEntry.sourceCampaignRef,
    campaignRefKoran: options.campaignRefKoran ?? koranEntry.sourceCampaignRef,
    replayMode: true,
  })

  return {
    ...built,
    bundle,
    katalog,
    koran,
    fetcher,
  }
}
