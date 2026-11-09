// Guard for the COMMITTED frozen samples. If a sample file changes without a
// deliberate version bump (or the generator drifts), this test fails before any
// model run can produce an incomparable result.

import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vite-plus/test'

import { loadSamples, sha256, VISION_PAGES_DIR, visionPagePath } from './store.js'
import { loadVerifierSamples } from './verifier-samples.js'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')

describe('committed samples', () => {
  const samples = loadSamples(repoRoot)

  it('is v1 (amended in place: identity unchanged, page metadata added)', () => {
    expect(samples.version).toBe(1)
    expect(samples.counts).toEqual({
      visionPages: 10,
      embeddingItems: 82,
      embeddingHardItems: 26,
      embeddingEntries: 2032,
    })
    expect(samples.manifestHash).toMatch(/^[0-9a-f]{64}$/)
  })

  it('carries 10 distinct vision pages with 64-hex image digests', () => {
    expect(samples.pages).toHaveLength(10)
    expect(new Set(samples.pages.map((page) => page.id)).size).toBe(10)
    expect(
      new Set(samples.pages.map((page) => `${page.store}/${page.period}/${page.filename}`)).size
    ).toBe(10)
    for (const page of samples.pages) expect(page.sha256).toMatch(/^[0-9a-f]{64}$/)
  })

  // The fresh-clone contract: the pages are IN the repo, and the manifest
  // describes exactly those bytes. No lab fetch, no network, no $TMPDIR.
  it('points every vision page at a committed file with the recorded size and sha256', () => {
    let total = 0
    for (const page of samples.pages) {
      expect(page.path).toBe(visionPagePath(1, page))
      expect(page.path.startsWith(`${VISION_PAGES_DIR}/`)).toBe(true)
      const filePath = path.join(repoRoot, ...page.path.split('/'))
      expect(existsSync(filePath)).toBe(true)
      const bytes = readFileSync(filePath)
      expect(bytes.byteLength).toBe(page.bytes)
      expect(sha256(bytes)).toBe(page.sha256)
      total += page.bytes
    }
    // The v1 page set is frozen: this is the committed byte weight the README
    // quotes (~18 MiB of brochure scans, the sample itself).
    expect(total).toBe(18_868_172)
  })

  it('carries 82 real variants (26 hard) that all point at canonical entries', () => {
    expect(samples.items).toHaveLength(82)
    expect(samples.items.filter((item) => item.hard)).toHaveLength(26)
    expect(new Set(samples.items.map((item) => item.text)).size).toBe(82)
    const entryIds = new Set(samples.entries.map((entry) => entry.id))
    for (const item of samples.items) expect(entryIds.has(item.entryId)).toBe(true)
  })

  it('carries 2,032 canonical entries with unique ids', () => {
    expect(samples.entries).toHaveLength(2032)
    expect(new Set(samples.entries.map((entry) => entry.id)).size).toBe(2032)
  })
})

describe('committed verifier sample', () => {
  const verifier = loadVerifierSamples(repoRoot)

  it('is v1: the 344 pending pairs frozen on 2026-11-09, with zero labels', () => {
    expect(verifier.version).toBe(1)
    expect(verifier.counts.pairs).toBe(344)
    expect(verifier.counts.identityPairs).toBe(28)
    expect(verifier.counts.selfPairs).toBe(316)
    expect(verifier.counts.identityPairs + verifier.counts.selfPairs).toBe(344)
    expect(verifier.counts.byReason).toEqual({ price_ratio: 39, taxonomy: 305 })
    expect(verifier.source).toMatchObject({
      table: 'match_review_items',
      status: 'pending',
      snapshotDate: '2026-11-09',
      decided: 0,
      aiVerdicts: 10,
    })
    expect(verifier.manifestHash).toMatch(/^[0-9a-f]{64}$/)
  })

  it('freezes every pair with a unique review item and a stable sample id', () => {
    expect(new Set(verifier.pairs.map((pair) => pair.id)).size).toBe(344)
    expect(new Set(verifier.pairs.map((pair) => pair.reviewItemId)).size).toBe(344)
    expect(verifier.pairs[0]!.id).toBe('p001')
    for (const pair of verifier.pairs) {
      expect(pair.pair.itemName.length).toBeGreaterThan(0)
      expect(pair.pair.entryName.length).toBeGreaterThan(0)
      expect(pair.flagCount).toBeGreaterThanOrEqual(1)
    }
  })

  it('records the read-only snapshot query as the sample provenance', () => {
    expect(verifier.source.query).toContain('FROM match_review_items')
    expect(verifier.source.query).toContain("WHERE status = 'pending'")
    expect(verifier.source.query).toContain('review_ai_verdicts')
  })
})
