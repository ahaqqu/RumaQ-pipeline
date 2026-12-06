import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vite-plus/test'

import {
  advanceDiscoveryStateV2,
  discoveryStatePath,
  DiscoveryStateError,
  emptyDiscoveryStateV2,
  loadDiscoveryStateV2,
  saveDiscoveryStateV2,
} from '../../src/discovery/state-v2.js'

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

describe('state-v2 isolated SHA-256 novelty', () => {
  it('stores v2 state isolated at <state-dir>/v2-discovery/<storeCode>/state.json with zero pHash', async () => {
    const stateDir = makeTempDir('p4-state-v2-')
    const storeCode = 'superindo-jabodetabek-palembang'
    const expectedPath = path.join(stateDir, 'v2-discovery', storeCode, 'state.json')
    expect(discoveryStatePath(stateDir, storeCode)).toBe(expectedPath)

    const initial = await loadDiscoveryStateV2(stateDir, storeCode)
    expect(initial).toEqual(emptyDiscoveryStateV2(storeCode))

    const hash1 = 'a'.repeat(64)
    const hash2 = 'b'.repeat(64)
    const next = advanceDiscoveryStateV2(initial, {
      runId: '018f0000-0000-7000-8000-000000000001',
      updatedAtUtc: '2026-05-12T03:00:00.000Z',
      hubs: [
        {
          hubSlug: 'katalog-super-hemat',
          sourceCampaignRef: 'superindo:jabodetabek-palembang:katalog-super-hemat:edisi-20-2026',
          revisionId: '01930000-0000-7000-8000-000000000401',
          manifestSha256Hex: 'c'.repeat(64),
          pageSha256Hexes: [hash1],
        },
        {
          hubSlug: 'promo-koran',
          sourceCampaignRef: 'superindo:jabodetabek-palembang:promo-koran:4024-ssrk-11-14-mei-2026',
          revisionId: '01930000-0000-7000-8000-000000000402',
          manifestSha256Hex: 'd'.repeat(64),
          pageSha256Hexes: [hash2],
        },
      ],
    })

    const savedPath = await saveDiscoveryStateV2(stateDir, next)
    expect(savedPath).toBe(expectedPath)
    expect(existsSync(path.join(stateDir, 'superindo', 'state.json'))).toBe(false)

    const raw = readFileSync(savedPath, 'utf8')
    expect(raw).not.toContain('perceptual')
    expect(raw).not.toContain('phash')

    const reloaded = await loadDiscoveryStateV2(stateDir, storeCode)
    expect(reloaded.processedSha256).toEqual([hash1, hash2])
    expect(reloaded.hubs['katalog-super-hemat']?.lastRevisionId).toBe(
      '01930000-0000-7000-8000-000000000401'
    )
  })

  it('fails closed on corrupt JSON instead of silently resetting novelty', async () => {
    const stateDir = makeTempDir('p4-state-corrupt-')
    const storeCode = 'superindo-jabodetabek-palembang'
    const file = discoveryStatePath(stateDir, storeCode)
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, '{not valid json')

    await expect(loadDiscoveryStateV2(stateDir, storeCode)).rejects.toThrow(DiscoveryStateError)
  })
})
