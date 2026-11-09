// The frozen verifier sample: generation from a D1 dump, the manifest's
// integrity checks, and the identity/self-pair split. Every test uses a
// fake-but-shaped `cf d1 query` output; no network, no D1.

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { describe, expect, it } from 'vite-plus/test'

import {
  generateVerifierSamples,
  isSelfPair,
  loadVerifierProbes,
  loadVerifierSamples,
  parseSnapshotDump,
  verifierSamplesFile,
  VERIFIER_IDENTITY_RULE,
  VERIFIER_PAIRS_FILE,
  VERIFIER_SNAPSHOT_SQL,
  VERIFIER_VERSION_FILE,
} from './verifier-samples.js'
import { readJson, sha256, stableJson } from './store.js'
import { DEFAULT_VERIFIER_PAIRS, makeVerifierRepo, verifierDump } from './verifier-test-helpers.js'

describe('verifier sample generation', () => {
  it('freezes every row with a stable id, the verbatim pair and a hashed manifest', () => {
    const repo = makeVerifierRepo()
    try {
      expect(repo.samples.version).toBe(1)
      expect(repo.samples.created).toBe('2026-01-01T00:00:00.000Z')
      expect(repo.samples.pairs).toHaveLength(DEFAULT_VERIFIER_PAIRS.length)
      expect(repo.samples.pairs.map((pair) => pair.id)).toEqual(['p001', 'p002', 'p003', 'p004'])
      expect(repo.samples.counts).toEqual({
        pairs: 4,
        identityPairs: 2,
        selfPairs: 2,
        byReason: { price_ratio: 2, taxonomy: 2 },
        byMatchMethod: { ai: 2, embedding: 1, exact: 1 },
      })
      // The frozen pair keeps every contract field, including the URL fields.
      expect(repo.samples.pairs[0]!.pair).toMatchObject({
        itemName: 'SEDAAP Kecap Manis Pouch 250g',
        entryName: 'Sedaap Kecap Manis Pouch 1 kg',
        itemPrice: 6700,
        entryPrice: 21900,
        itemSourceUrl: 'https://yogya.example/promo',
      })
      expect(repo.samples.source).toMatchObject({
        table: 'match_review_items',
        status: 'pending',
        snapshotDate: '2026-01-01',
        decided: 0,
        aiVerdicts: 10,
        query: VERIFIER_SNAPSHOT_SQL,
      })
      expect(repo.samples.rules.identityPair).toBe(VERIFIER_IDENTITY_RULE)

      const pairsText = readFileSync(verifierSamplesFile(repo.root, VERIFIER_PAIRS_FILE), 'utf8')
      const manifest = readJson<{ hashes: { pairs: string } }>(
        verifierSamplesFile(repo.root, VERIFIER_VERSION_FILE)
      )
      expect(manifest.hashes.pairs).toBe(`sha256:${sha256(pairsText)}`)
      expect(repo.samples.manifestHash).toBe(
        sha256(readFileSync(verifierSamplesFile(repo.root, VERIFIER_VERSION_FILE), 'utf8'))
      )
    } finally {
      repo.cleanup()
    }
  })

  it('refuses to redefine a version that is already committed', () => {
    const repo = makeVerifierRepo()
    try {
      expect(() =>
        generateVerifierSamples({
          root: repo.root,
          version: 1,
          sourcePath: path.join(repo.root, 'd1-dump.json'),
          created: '2026-01-02T00:00:00.000Z',
        })
      ).toThrow(/samples v1 is sealed/)
    } finally {
      repo.cleanup()
    }
  })

  it('refuses a dump that is not the 3-statement query output', () => {
    const repo = makeVerifierRepo()
    try {
      const dumpPath = path.join(repo.root, 'partial.json')
      writeFileSync(dumpPath, stableJson([{ results: [], success: true }]))
      expect(() =>
        generateVerifierSamples({
          root: repo.root,
          version: 1,
          sourcePath: dumpPath,
          created: '2026-01-02T00:00:00.000Z',
          outDir: path.join(repo.root, 'other-samples'),
        })
      ).toThrow(/must be the 3-statement cf d1 query output/)
    } finally {
      repo.cleanup()
    }
  })

  it('refuses a row whose product keys disagree with its pair_data', () => {
    const dump = verifierDump() as Array<{ results: Array<Record<string, unknown>> }>
    const row = dump[0]!.results[1]!
    row.entry_product_key = 'a-different-key'
    expect(() => parseSnapshotDump(dump, 'dump.json')).toThrow(
      /product keys disagree with its pair_data/
    )
  })

  it('refuses a row whose scalar columns disagree with its pair_data', () => {
    const dump = verifierDump() as Array<{ results: Array<Record<string, unknown>> }>
    dump[0]!.results[0]!.confidence = 0.5
    expect(() => parseSnapshotDump(dump, 'dump.json')).toThrow(
      /reason\/match_method\/confidence disagree/
    )
  })

  it('refuses an empty pending set instead of freezing an empty sample', () => {
    const dump = [
      { results: [], success: true },
      { results: [{ decided: 0 }], success: true },
      { results: [{ ai_verdicts: 0 }], success: true },
    ]
    const repo = makeVerifierRepo()
    try {
      const dumpPath = path.join(repo.root, 'empty.json')
      writeFileSync(dumpPath, stableJson(dump))
      expect(() =>
        generateVerifierSamples({
          root: repo.root,
          version: 1,
          sourcePath: dumpPath,
          created: '2026-01-02T00:00:00.000Z',
          outDir: path.join(repo.root, 'empty-samples'),
        })
      ).toThrow(/no pending rows/)
    } finally {
      repo.cleanup()
    }
  })
})

describe('verifier sample loading', () => {
  it('refuses edited pair bytes', () => {
    const repo = makeVerifierRepo()
    try {
      const pairsPath = verifierSamplesFile(repo.root, VERIFIER_PAIRS_FILE)
      const pairs = readJson<Array<Record<string, unknown>>>(pairsPath)
      pairs[0]!.reviewItemId = 'tampered'
      writeFileSync(pairsPath, stableJson(pairs))
      expect(() => loadVerifierSamples(repo.root)).toThrow(/does not match version.json/)
    } finally {
      repo.cleanup()
    }
  })

  it('refuses manifest counts that do not match the frozen pairs', () => {
    const repo = makeVerifierRepo()
    try {
      const versionPath = verifierSamplesFile(repo.root, VERIFIER_VERSION_FILE)
      const manifest = readJson<Record<string, unknown>>(versionPath)
      ;(manifest.counts as Record<string, unknown>).identityPairs = 3
      writeFileSync(versionPath, stableJson(manifest))
      expect(() => loadVerifierSamples(repo.root)).toThrow(/counts do not match/)
    } finally {
      repo.cleanup()
    }
  })

  it('refuses an unknown sample version', () => {
    const repo = makeVerifierRepo()
    try {
      const versionPath = verifierSamplesFile(repo.root, VERIFIER_VERSION_FILE)
      const manifest = readJson<Record<string, unknown>>(versionPath)
      manifest.version = 2
      writeFileSync(versionPath, stableJson(manifest))
      expect(() => loadVerifierSamples(repo.root)).toThrow(/unknown version 2/)
    } finally {
      repo.cleanup()
    }
  })

  it('names the missing sample directory instead of failing obscurely', () => {
    const repo = makeVerifierRepo()
    try {
      rmSync(verifierSamplesFile(repo.root, VERIFIER_VERSION_FILE))
      expect(() => loadVerifierSamples(repo.root)).toThrow(/cannot read/)
    } finally {
      repo.cleanup()
    }
  })
})

describe('identity/self-pair rule', () => {
  it('treats the same product key on both sides as a self-pair control', () => {
    const repo = makeVerifierRepo()
    try {
      expect(repo.samples.pairs.map((pair) => isSelfPair(pair.pair))).toEqual([
        false,
        false,
        true,
        true,
      ])
    } finally {
      repo.cleanup()
    }
  })
})

describe('probe records', () => {
  it('loads no probes when the directory is absent, and refuses a malformed one', () => {
    const repo = makeVerifierRepo()
    try {
      expect(loadVerifierProbes(repo.root)).toEqual([])
      const dir = path.join(repo.root, 'benchmarks/verifier/probes')
      mkdirSync(dir, { recursive: true })
      writeFileSync(path.join(dir, 'bad.json'), stableJson({ kind: 'x' }))
      expect(() => loadVerifierProbes(repo.root)).toThrow(/attempts must be a non-empty array/)
    } finally {
      repo.cleanup()
    }
  })
})
