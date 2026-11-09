// Guard for the COMMITTED frozen samples. If a sample file changes without a
// deliberate version bump (or the generator drifts), this test fails before any
// model run can produce an incomparable result.

import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vite-plus/test'

import { loadSamples } from './store.js'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')

describe('committed samples', () => {
  const samples = loadSamples(repoRoot)

  it('is v1 with the documented counts', () => {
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
