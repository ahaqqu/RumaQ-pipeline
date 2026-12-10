import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import path from 'node:path'
import * as v from 'valibot'

import { goldPageSchema, type GoldPage } from '../../gold/schema.js'
import type { OcrArmComparisonPage, OcrHighVsMediumDiff } from './ocr-pilot.js'
import { renderReviewStudioHtml, type ReviewPageEntry } from './review-html.js'
import {
  assertNonSymlinkDirectory,
  formatValibotIssues,
  loadSubsetAndManifest,
  padPageNo,
  readAndValidateJson,
  sha256Hex,
  verifyFreezeImages,
  writeFileAtomicSync,
  type GoldSubset,
  type GoldSubsetPage,
} from './shared.js'

export const DEFAULT_REVIEW_PORT = 4319
const MAX_POST_BODY_BYTES = 2 * 1024 * 1024

export interface ReviewServerOptions {
  freezeDir: string
  outDir: string
  port?: number
  subsetPath?: string
  manifestPath?: string
}

export interface ReviewServerHandle {
  server: Server
  host: '127.0.0.1'
  port: number
  url: string
  close: () => Promise<void>
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  res.end(payload)
}

function sendHtml(res: ServerResponse, html: string): void {
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy':
      "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'",
  })
  res.end(html)
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return await new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    let done = false

    req.on('data', (chunk: Buffer) => {
      if (done) return
      total += chunk.length
      if (total > MAX_POST_BODY_BYTES) {
        done = true
        reject(new Error('Request body exceeds 2 MiB limit'))
        return
      }
      chunks.push(chunk)
    })

    req.on('end', () => {
      if (done) return
      done = true
      const text = Buffer.concat(chunks).toString('utf8')
      try {
        resolve(JSON.parse(text))
      } catch (error) {
        reject(
          new Error(`Invalid JSON body: ${error instanceof Error ? error.message : String(error)}`)
        )
      }
    })

    req.on('error', (err) => {
      if (done) return
      done = true
      reject(err)
    })
  })
}

function loadOptionalDiffMap(outDir: string): ReadonlyMap<number, OcrArmComparisonPage> {
  const map = new Map<number, OcrArmComparisonPage>()
  const diffPath = path.join(outDir, 'diff-high-vs-medium.json')
  if (!existsSync(diffPath)) return map

  const stat = lstatSync(diffPath)
  if (stat.isSymbolicLink() || !stat.isFile()) return map

  try {
    const parsed = JSON.parse(readFileSync(diffPath, 'utf8')) as Partial<OcrHighVsMediumDiff>
    if (Array.isArray(parsed.pages)) {
      for (const page of parsed.pages) {
        if (page && typeof page.pageNo === 'number') {
          map.set(page.pageNo, page)
        }
      }
    }
  } catch {
    return map
  }
  return map
}

function buildFallbackPendingPage(subset: GoldSubset, subPage: GoldSubsetPage): GoldPage {
  return v.parse(goldPageSchema, {
    schemaVersion: 1,
    labelingGuideVersion: subset.labelingGuideVersion,
    campaignIdRef: subset.campaignIdRef,
    hubSlug: subPage.hubSlug,
    pageNo: subPage.pageNo,
    evidenceSha256Hex: subPage.sha256Hex,
    imageWidth: subPage.width,
    imageHeight: subPage.height,
    pageType: 'product_grid',
    printedPageValidity: null,
    provenance: 'ai_draft_human_verified',
    draftModel: subset.draftModel,
    draftThinkingLevel: subset.draftThinkingLevel,
    verifiedTileCount: null,
    ocrCallsUsed: 0,
    labeledBy: subset.draftModel,
    labeledAt: new Date().toISOString(),
    adjudicationStatus: 'pending',
    regions: [
      {
        kind: 'no_price_region',
        regionNo: 1,
        evidenceBbox: null,
        category: 'decorative',
        literalText: 'Pending review draft',
      },
    ],
  })
}

function loadPageEntries(
  subset: GoldSubset,
  outDir: string,
  diffMap: ReadonlyMap<number, OcrArmComparisonPage>
): ReviewPageEntry[] {
  const labelsDir = path.join(outDir, 'labels')
  const entries: ReviewPageEntry[] = []
  const sorted = [...subset.pages].sort((a, b) => a.pageNo - b.pageNo)

  for (const subPage of sorted) {
    const relGold = `labels/page-${padPageNo(subPage.pageNo)}.gold.json`
    const absGold = path.join(labelsDir, `page-${padPageNo(subPage.pageNo)}.gold.json`)
    const goldPage = existsSync(absGold)
      ? readAndValidateJson(absGold, goldPageSchema, relGold).parsed
      : buildFallbackPendingPage(subset, subPage)

    entries.push({
      pageNo: subPage.pageNo,
      hubPageNo: subPage.hubPageNo,
      hubSlug: subPage.hubSlug,
      sourceCampaignRef: subPage.sourceCampaignRef,
      evidenceSha256Hex: subPage.sha256Hex,
      imageWidth: subPage.width,
      imageHeight: subPage.height,
      imageUrl: `/images/${subPage.sha256Hex}.jpg`,
      goldFile: relGold,
      goldPage,
      diff: diffMap.get(subPage.pageNo) ?? null,
    })
  }

  return entries
}

function normalizeRegionsForSave(rawRegions: unknown): unknown[] {
  if (!Array.isArray(rawRegions)) {
    throw new Error('regions must be an array')
  }
  let nextTileNo = 1
  let nextRegionNo = 1
  let nextOmissionNo = 1

  return rawRegions.map((item) => {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      return item
    }
    const rec = { ...(item as Record<string, unknown>) }
    if (rec.kind === 'priced_tile') {
      rec.tileNo = nextTileNo
      nextTileNo += 1
    } else if (rec.kind === 'no_price_region') {
      rec.regionNo = nextRegionNo
      nextRegionNo += 1
    } else if (rec.kind === 'deliberate_omission') {
      rec.omissionNo = nextOmissionNo
      nextOmissionNo += 1
    }
    return rec
  })
}

/**
 * Starts the local-only (`127.0.0.1`) Side-by-Side HTML Verification Studio server.
 * Serves strictly verified frozen JPEGs and validates every save through `goldPageSchema`.
 */
export async function startReviewServer(options: ReviewServerOptions): Promise<ReviewServerHandle> {
  const freezeDir = path.resolve(options.freezeDir)
  const outDir = path.resolve(options.outDir)
  const pagesDir = path.join(freezeDir, 'pages')

  const { subset } = loadSubsetAndManifest({
    subsetPath: options.subsetPath,
    manifestPath: options.manifestPath,
  })
  verifyFreezeImages(subset.pages, freezeDir)
  assertNonSymlinkDirectory(pagesDir, 'freeze-dir/pages')

  const allowedShaSet = new Set(subset.pages.map((p) => p.sha256Hex))
  const diffMap = loadOptionalDiffMap(outDir)
  const pageEntries = loadPageEntries(subset, outDir, diffMap)
  const entryByPageNo = new Map<number, ReviewPageEntry>(
    pageEntries.map((entry) => [entry.pageNo, entry])
  )

  const handleImageRequest = (rawUrl: string, res: ServerResponse): void => {
    const rawPath = rawUrl.split('?')[0] ?? ''
    if (rawPath.includes('%') || rawPath.includes('..') || rawPath.includes('\\')) {
      sendJson(res, 400, { ok: false, error: 'Refused unsafe image path' })
      return
    }
    const match = /^\/images\/([0-9a-f]{64}\.jpg)$/.exec(rawPath)
    if (!match) {
      sendJson(res, 400, { ok: false, error: 'Invalid image filename; expected <sha256>.jpg' })
      return
    }
    const filename = match[1]!
    const sha = filename.slice(0, 64)
    if (!allowedShaSet.has(sha)) {
      sendJson(res, 404, { ok: false, error: 'Unknown frozen image hash' })
      return
    }

    const resolvedPath = path.resolve(pagesDir, filename)
    const rel = path.relative(pagesDir, resolvedPath)
    if (rel !== filename || path.isAbsolute(rel)) {
      sendJson(res, 400, { ok: false, error: 'Image path escapes freeze-dir/pages' })
      return
    }
    if (!existsSync(resolvedPath)) {
      sendJson(res, 404, { ok: false, error: 'Frozen image missing on disk' })
      return
    }
    const stat = lstatSync(resolvedPath)
    if (stat.isSymbolicLink() || !stat.isFile()) {
      sendJson(res, 403, { ok: false, error: 'Refused symlink or non-regular image file' })
      return
    }

    const bytes = readFileSync(resolvedPath)
    if (sha256Hex(bytes) !== sha) {
      sendJson(res, 500, { ok: false, error: 'Frozen image failed SHA-256 verification' })
      return
    }

    res.writeHead(200, {
      'Content-Type': 'image/jpeg',
      'Content-Length': String(bytes.length),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    })
    res.end(bytes)
  }

  const handleSavePage = async (
    pageNo: number,
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> => {
    const entry = entryByPageNo.get(pageNo)
    if (!entry) {
      sendJson(res, 404, { ok: false, error: `Unknown subset pageNo ${pageNo}` })
      return
    }

    let rawBody: unknown
    try {
      rawBody = await readJsonBody(req)
    } catch (error) {
      sendJson(res, 400, {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      })
      return
    }

    if (typeof rawBody !== 'object' || rawBody === null || Array.isArray(rawBody)) {
      sendJson(res, 400, { ok: false, error: 'Request body must be a JSON object' })
      return
    }

    const body = rawBody as Record<string, unknown>

    let normalizedRegions: unknown[]
    try {
      normalizedRegions = normalizeRegionsForSave(body.regions)
    } catch (error) {
      sendJson(res, 400, {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      })
      return
    }

    const pricedTileCount = normalizedRegions.filter(
      (r) => typeof r === 'object' && r !== null && (r as { kind?: unknown }).kind === 'priced_tile'
    ).length

    const verifiedTileCount = body.verifiedTileCount
    if (
      typeof verifiedTileCount !== 'number' ||
      !Number.isInteger(verifiedTileCount) ||
      verifiedTileCount < 0
    ) {
      sendJson(res, 400, {
        ok: false,
        error:
          'Bias guard: verifiedTileCount is required and must be a non-negative integer matching the printed tiles counted on the image',
      })
      return
    }

    if (verifiedTileCount !== pricedTileCount) {
      sendJson(res, 400, {
        ok: false,
        error: `Bias guard mismatch: verifiedTileCount (${verifiedTileCount}) does not match priced_tile count (${pricedTileCount})`,
      })
      return
    }

    const existing = entry.goldPage
    const candidate = {
      ...body,
      schemaVersion: 1,
      labelingGuideVersion: existing.labelingGuideVersion,
      campaignIdRef: existing.campaignIdRef,
      hubSlug: existing.hubSlug,
      pageNo: existing.pageNo,
      evidenceSha256Hex: existing.evidenceSha256Hex,
      imageWidth: existing.imageWidth,
      imageHeight: existing.imageHeight,
      provenance: existing.provenance ?? 'ai_draft_human_verified',
      draftModel: existing.draftModel ?? subset.draftModel,
      draftThinkingLevel: existing.draftThinkingLevel ?? subset.draftThinkingLevel,
      ocrCallsUsed: existing.ocrCallsUsed,
      verifiedTileCount,
      adjudicationStatus: 'adjudicated',
      labeledAt:
        typeof body.labeledAt === 'string' && body.labeledAt.trim().length > 0
          ? body.labeledAt
          : new Date().toISOString(),
      regions: normalizedRegions,
    }

    const parsed = v.safeParse(goldPageSchema, candidate)
    if (!parsed.success) {
      sendJson(res, 400, {
        ok: false,
        error: `Gold page validation failed: ${formatValibotIssues(parsed.issues)}`,
      })
      return
    }

    const targetPath = path.join(outDir, 'labels', `page-${padPageNo(pageNo)}.gold.json`)
    writeFileAtomicSync(targetPath, `${JSON.stringify(parsed.output, null, 2)}\n`)
    entry.goldPage = parsed.output

    sendJson(res, 200, { ok: true, page: parsed.output })
  }

  const server = createServer((req, res) => {
    const method = req.method ?? 'GET'
    const rawUrl = req.url ?? '/'
    const rawPath = rawUrl.split('?')[0] ?? '/'

    if (method === 'GET' && rawPath === '/') {
      const html = renderReviewStudioHtml({
        campaignIdRef: subset.campaignIdRef,
        storeCode: subset.storeCode,
        labelingGuideVersion: subset.labelingGuideVersion,
        pages: pageEntries,
      })
      sendHtml(res, html)
      return
    }

    if (method === 'GET' && rawPath.startsWith('/images/')) {
      handleImageRequest(rawUrl, res)
      return
    }

    if (method === 'GET' && rawPath === '/api/state') {
      sendJson(res, 200, {
        ok: true,
        campaignIdRef: subset.campaignIdRef,
        storeCode: subset.storeCode,
        labelingGuideVersion: subset.labelingGuideVersion,
        pages: pageEntries,
      })
      return
    }

    const pageMatch = /^\/api\/pages\/(\d+)$/.exec(rawPath)
    if (pageMatch) {
      const pageNo = Number(pageMatch[1])
      if (method === 'GET') {
        const entry = entryByPageNo.get(pageNo)
        if (!entry) {
          sendJson(res, 404, { ok: false, error: `Unknown subset pageNo ${pageNo}` })
          return
        }
        sendJson(res, 200, {
          ok: true,
          page: entry.goldPage,
          diff: entry.diff,
          imageUrl: entry.imageUrl,
        })
        return
      }
      if (method === 'POST') {
        void handleSavePage(pageNo, req, res)
        return
      }
    }

    sendJson(res, 404, { ok: false, error: 'Not found' })
  })

  const requestedPort = options.port ?? DEFAULT_REVIEW_PORT
  if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
    throw new RangeError(`Invalid port: ${requestedPort}`)
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(requestedPort, '127.0.0.1', () => {
      server.removeListener('error', reject)
      resolve()
    })
  })

  const address = server.address()
  if (!address || typeof address === 'string') {
    throw new Error('Failed to bind review server to 127.0.0.1')
  }

  return {
    server,
    host: '127.0.0.1',
    port: address.port,
    url: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()))
      }),
  }
}
