import {
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vite-plus/test'
import { Effect } from 'effect'

import type { PlainFetcher } from '../../src/fetch/plain.js'
import { prettyCanonicalJsonString } from '../../src/discovery/manifest.js'
import {
  createForbiddenNetworkFetcher,
  ForbiddenNetworkError,
  replayFreezeBundle,
  ReplayIntegrityError,
} from '../../src/discovery/replay.js'
import { DiscoverySentinelError } from '../../src/discovery/sentinels.js'
import { runDiscover } from '../../src/discovery/run-discover.js'
import { SUPERINDO_KATALOG_URL, SUPERINDO_KORAN_URL } from '../../src/discovery/superindo-v2.js'
import { loadSuperindoHtmlFixture, makeSyntheticJpeg } from './fixtures.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

function fixtureFetcher(): PlainFetcher {
  let seq = 0
  return {
    fetchHtml(url) {
      if (url === SUPERINDO_KATALOG_URL) {
        return Effect.succeed(loadSuperindoHtmlFixture('katalog-super-hemat.html'))
      }
      if (url === SUPERINDO_KORAN_URL) {
        return Effect.succeed(loadSuperindoHtmlFixture('promo-koran.html'))
      }
      return Effect.die(new Error(`Unexpected fetchHtml(${url})`))
    },
    fetchRendered(url) {
      return this.fetchHtml(url)
    },
    fetchBytes() {
      seq += 1
      return Effect.succeed({ bytes: makeSyntheticJpeg(seq), contentType: 'image/jpeg' })
    },
    fetchDocument(url) {
      return Effect.die(new Error(`Unexpected fetchDocument(${url})`))
    },
    async close() {},
  }
}

async function createValidFreezeDir(): Promise<string> {
  const freezeDir = makeTempDir('p4-freeze-')
  const stateDir = makeTempDir('p4-state-')
  await runDiscover({
    offline: true,
    stateDir,
    freezeDir,
    now: () => new Date('2026-05-12T03:00:00.000Z'),
    pipelineReleaseRef: 'rumaq-pipeline@testsha',
    fetcher: fixtureFetcher(),
  })
  return freezeDir
}

describe('freeze bundle & deterministic offline replay', () => {
  it('writes complete freeze layout and replays byte-identically with forbiddenNetworkFetcher', async () => {
    const freezeDir = await createValidFreezeDir()

    expect(existsSync(path.join(freezeDir, 'bundle.json'))).toBe(true)
    expect(existsSync(path.join(freezeDir, 'manifest.json'))).toBe(true)
    expect(existsSync(path.join(freezeDir, 'SHA256SUMS'))).toBe(true)
    expect(existsSync(path.join(freezeDir, 'html/katalog-super-hemat.html'))).toBe(true)
    expect(existsSync(path.join(freezeDir, 'html/promo-koran.html'))).toBe(true)

    const forbidden = createForbiddenNetworkFetcher()
    expect(() => forbidden.fetchHtml(SUPERINDO_KATALOG_URL)).toThrow(ForbiddenNetworkError)
    expect(() => forbidden.fetchBytes('https://www.superindo.co.id/a.jpg')).toThrow(
      ForbiddenNetworkError
    )
    expect(() => forbidden.fetchRendered(SUPERINDO_KATALOG_URL)).toThrow(ForbiddenNetworkError)
    expect(() => forbidden.fetchDocument('https://www.superindo.co.id/a.pdf')).toThrow(
      ForbiddenNetworkError
    )

    const diskManifest = readFileSync(path.join(freezeDir, 'manifest.json'), 'utf8')
    const replay1 = await replayFreezeBundle({ replayDir: freezeDir })
    const replay2 = await replayFreezeBundle({ replayDir: freezeDir })

    expect(replay1.manifest.totalDiscoveredPages).toBe(12)
    expect(replay1.manifest.replayMode).toBe(true)
    expect(prettyCanonicalJsonString(replay1.manifest)).toBe(
      prettyCanonicalJsonString(replay2.manifest)
    )

    // With replayMode aligned to frozen manifest.json, bytes are 100% identical.
    const aligned = prettyCanonicalJsonString({ ...replay1.manifest, replayMode: false })
    expect(aligned).toBe(diskManifest)
  })

  it('fails closed when SHA256SUMS, page bytes, html, or bundle.json are tampered', async () => {
    const tamperedSumsDir = await createValidFreezeDir()
    const sumsPath = path.join(tamperedSumsDir, 'SHA256SUMS')
    const sumsContent = readFileSync(sumsPath, 'utf8')
    writeFileSync(sumsPath, sumsContent.replace(/^[0-9a-f]{64}/m, '0'.repeat(64)))
    await expect(replayFreezeBundle({ replayDir: tamperedSumsDir })).rejects.toThrow(
      ReplayIntegrityError
    )

    const tamperedHtmlDir = await createValidFreezeDir()
    writeFileSync(
      path.join(tamperedHtmlDir, 'html/promo-koran.html'),
      `${readFileSync(path.join(tamperedHtmlDir, 'html/promo-koran.html'), 'utf8')}<!--tamper-->`
    )
    await expect(replayFreezeBundle({ replayDir: tamperedHtmlDir })).rejects.toThrow(
      ReplayIntegrityError
    )

    const extraFileDir = await createValidFreezeDir()
    writeFileSync(path.join(extraFileDir, 'pages/unverified.jpg'), 'bad')
    await expect(replayFreezeBundle({ replayDir: extraFileDir })).rejects.toThrow(
      ReplayIntegrityError
    )

    const symlinkDir = await createValidFreezeDir()
    symlinkSync('/etc/passwd', path.join(symlinkDir, 'pages/evil-link.jpg'))
    await expect(replayFreezeBundle({ replayDir: symlinkDir })).rejects.toThrow(
      ReplayIntegrityError
    )

    const symlinkParentDir = await createValidFreezeDir()
    const realPages = makeTempDir('p4-real-pages-')
    renameSync(path.join(symlinkParentDir, 'pages'), path.join(realPages, 'pages'))
    symlinkSync(path.join(realPages, 'pages'), path.join(symlinkParentDir, 'pages'))
    await expect(replayFreezeBundle({ replayDir: symlinkParentDir })).rejects.toThrow(
      ReplayIntegrityError
    )

    const symlinkRoot = path.join(makeTempDir('p4-sym-root-'), 'linked-bundle')
    symlinkSync(await createValidFreezeDir(), symlinkRoot)
    await expect(replayFreezeBundle({ replayDir: symlinkRoot })).rejects.toThrow(
      ReplayIntegrityError
    )
  })

  it('supports caller campaign-ref and maxPagesBudget overrides on replay without breaking determinism', async () => {
    const freezeDir = await createValidFreezeDir()
    const replayed = await replayFreezeBundle({
      replayDir: freezeDir,
      campaignRefKatalog: 'superindo:jabodetabek-palembang:katalog-super-hemat:campaign-a',
      campaignRefKoran: 'superindo:jabodetabek-palembang:promo-koran:campaign-a',
      maxPagesBudget: 25,
    })
    expect(replayed.manifest.maxPagesBudget).toBe(25)
    expect(replayed.manifest.hubs[0]!.sourceCampaignRef).toBe(
      'superindo:jabodetabek-palembang:katalog-super-hemat:campaign-a'
    )
    expect(replayed.manifest.hubs[1]!.sourceCampaignRef).toBe(
      'superindo:jabodetabek-palembang:promo-koran:campaign-a'
    )

    await expect(
      replayFreezeBundle({
        replayDir: freezeDir,
        maxPagesBudget: 5,
      })
    ).rejects.toThrow(DiscoverySentinelError)
  })
})
