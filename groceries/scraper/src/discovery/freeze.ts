// Freeze bundle writer for deterministic offline replay (Phase 4 §3.5):
// writes <freeze-dir>/{bundle.json,manifest.json,html/*.html,pages/<sha256>.<ext>,SHA256SUMS}.

import { mkdir, open, rename, rm } from 'node:fs/promises'
import path from 'node:path'

import type { EvidenceMimeType } from '@rumaq/contract-v2'
import { atomicTempPath, pruneStaleAtomicTemps } from '../util/atomic-temp.js'
import { writeFileAtomic } from '../util/io.js'
import { extensionForMimeType, sha256BytesHex } from './image-probe.js'
import { prettyCanonicalJsonString, type DiscoveryManifest } from './manifest.js'
import type { SuperindoHubSlug } from './sentinels.js'
import type { CapturedHub } from './superindo-v2.js'

export interface FreezeBundlePageEntry {
  pageNo: number
  hubPageNo: number
  sourceUrl: string
  imageUrl: string
  attribution: string
  caption: string | null
  slideId: string | null
  captionSlug: string | null
  sha256Hex: string
  sizeBytes: number
  mimeType: EvidenceMimeType
  width: number
  height: number
  filePath: string
}

export interface FreezeBundleHubEntry {
  hubSlug: SuperindoHubSlug
  hubUrl: string
  fancyboxFilter: string
  sourceCampaignRef: string
  htmlPath: string
  htmlSha256Hex: string
  pages: FreezeBundlePageEntry[]
}

export interface FreezeBundle {
  bundleSchemaVersion: 1
  storeCode: string
  retailerSlug: string
  regionCode: string
  capturedAtUtc: string
  capturedDateWib: string
  pipelineReleaseRef: string
  maxPagesBudget: number
  hubs: FreezeBundleHubEntry[]
}

async function writeBinaryAtomic(file: string, bytes: Uint8Array): Promise<void> {
  await pruneStaleAtomicTemps(file)
  const temp = atomicTempPath(file)
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(temp, 'w')
    let offset = 0
    while (offset < bytes.byteLength) {
      const { bytesWritten } = await handle.write(bytes, offset, bytes.byteLength - offset)
      if (bytesWritten === 0) throw new Error(`short write to ${temp}`)
      offset += bytesWritten
    }
    await handle.close()
    handle = undefined
    await rename(temp, file)
  } catch (cause) {
    await handle?.close().catch(() => undefined)
    await rm(temp, { force: true }).catch(() => undefined)
    throw cause
  }
}

export interface WriteFreezeBundleResult {
  freezeDir: string
  bundlePath: string
  manifestPath: string
  sha256SumsPath: string
  bundle: FreezeBundle
}

/** Write a deterministic, SHA256SUMS-verified freeze bundle to freezeDir. */
export async function writeFreezeBundle(options: {
  freezeDir: string
  manifest: DiscoveryManifest
  katalog: CapturedHub
  koran: CapturedHub
}): Promise<WriteFreezeBundleResult> {
  const { freezeDir, manifest, katalog, koran } = options
  const htmlDir = path.join(freezeDir, 'html')
  const pagesDir = path.join(freezeDir, 'pages')
  await mkdir(htmlDir, { recursive: true })
  await mkdir(pagesDir, { recursive: true })

  const checksums = new Map<string, string>()

  const buildHubEntry = async (hub: CapturedHub): Promise<FreezeBundleHubEntry> => {
    const manifestHub = manifest.hubs.find((h) => h.hubSlug === hub.hubSlug)
    if (!manifestHub) {
      throw new Error(`manifest missing hub ${hub.hubSlug}`)
    }
    const htmlRelPath = `html/${hub.hubSlug}.html`
    const htmlBytes = Buffer.from(hub.html, 'utf8')
    await writeBinaryAtomic(path.join(freezeDir, htmlRelPath), htmlBytes)
    checksums.set(htmlRelPath, sha256BytesHex(htmlBytes))

    const pageEntries: FreezeBundlePageEntry[] = []
    for (const page of hub.pages) {
      const ext = extensionForMimeType(page.payload.mimeType)
      const fileRelPath = `pages/${page.payload.sha256Hex}.${ext}`
      if (!checksums.has(fileRelPath)) {
        await writeBinaryAtomic(path.join(freezeDir, fileRelPath), page.bytes)
        checksums.set(fileRelPath, page.payload.sha256Hex)
      }
      pageEntries.push({
        pageNo: page.pageNo,
        hubPageNo: page.hubPageNo,
        sourceUrl: page.sourceUrl,
        imageUrl: page.imageUrl,
        attribution: page.attribution,
        caption: page.caption,
        slideId: page.slideId,
        captionSlug: page.captionSlug,
        sha256Hex: page.payload.sha256Hex,
        sizeBytes: page.payload.sizeBytes,
        mimeType: page.payload.mimeType,
        width: page.payload.width,
        height: page.payload.height,
        filePath: fileRelPath,
      })
    }

    return {
      hubSlug: hub.hubSlug,
      hubUrl: hub.hubUrl,
      fancyboxFilter: hub.fancyboxFilter,
      sourceCampaignRef: manifestHub.sourceCampaignRef,
      htmlPath: htmlRelPath,
      htmlSha256Hex: hub.htmlSha256Hex,
      pages: pageEntries,
    }
  }

  const katalogEntry = await buildHubEntry(katalog)
  const koranEntry = await buildHubEntry(koran)

  const bundle: FreezeBundle = {
    bundleSchemaVersion: 1,
    storeCode: manifest.storeCode,
    retailerSlug: manifest.retailerSlug,
    regionCode: manifest.regionCode,
    capturedAtUtc: manifest.capturedAtUtc,
    capturedDateWib: manifest.capturedDateWib,
    pipelineReleaseRef: manifest.pipelineReleaseRef,
    maxPagesBudget: manifest.maxPagesBudget,
    hubs: [katalogEntry, koranEntry],
  }

  const bundlePath = path.join(freezeDir, 'bundle.json')
  const bundleText = prettyCanonicalJsonString(bundle)
  await writeFileAtomic(bundlePath, bundleText)
  checksums.set('bundle.json', sha256BytesHex(Buffer.from(bundleText, 'utf8')))

  const manifestPath = path.join(freezeDir, 'manifest.json')
  const manifestText = prettyCanonicalJsonString(manifest)
  await writeFileAtomic(manifestPath, manifestText)
  checksums.set('manifest.json', sha256BytesHex(Buffer.from(manifestText, 'utf8')))

  const sumsLines = [...checksums.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([relPath, hash]) => `${hash}  ${relPath}`)
  const sha256SumsPath = path.join(freezeDir, 'SHA256SUMS')
  await writeFileAtomic(sha256SumsPath, `${sumsLines.join('\n')}\n`)

  return {
    freezeDir,
    bundlePath,
    manifestPath,
    sha256SumsPath,
    bundle,
  }
}
