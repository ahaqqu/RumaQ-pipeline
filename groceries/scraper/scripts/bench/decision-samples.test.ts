// The frozen decision samples: hash verification, the documented draw, and the
// hand-labelled gold set. The committed files are checked for real (no network,
// no key); the mutable paths use a throwaway repo so a failure never edits the
// evidence.

import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { describe, expect, it } from 'vite-plus/test'

import {
  DECISION_GOLD_FILE,
  DECISION_NAMES_FILE,
  DECISION_SAMPLES_DIR,
  DECISION_VERSION_FILE,
  drawDecisionNames,
  generateDecisionSamples,
  loadCatalogEntries,
  loadDecisionSamples,
  taxonomyHash,
  validateGold,
  type DecisionGoldFile,
} from './decision-samples.js'
import { stableJson } from './store.js'
import { makeDecisionRepo, REPO_ROOT } from './decision-test-helpers.js'

const sourcePath = path.join(REPO_ROOT, 'benchmarks/samples/embedding-entries.json')

describe('committed decision samples', () => {
  it('loads v1, verifies both hashes and reproduces the draw', () => {
    const samples = loadDecisionSamples(REPO_ROOT)
    expect(samples.version).toBe(1)
    expect(samples.names).toHaveLength(500)
    expect(samples.gold.items).toHaveLength(60)
    expect(samples.gold.excluded).toHaveLength(5)
    expect(samples.taxonomy.version).toBe('v0.2')
    expect(samples.taxonomy.hash).toBe(taxonomyHash())
    expect(new Set(samples.names.map((item) => item.id)).size).toBe(500)
    expect(new Set(samples.names.map((item) => item.sourceEntryId)).size).toBe(500)
    // The draw is a pure function of the committed source + seed + count.
    const entries = loadCatalogEntries(sourcePath)
    const redrawn = drawDecisionNames(entries, samples.draw.seed, samples.draw.count)
    expect(redrawn.names).toEqual(samples.names)
    expect(redrawn.strata).toEqual(samples.strata)
  })

  it('covers every stratum with at least one name and every gold slug is a bucket', () => {
    const samples = loadDecisionSamples(REPO_ROOT)
    expect(Object.keys(samples.strata)).toHaveLength(47)
    for (const count of Object.values(samples.strata)) expect(count).toBeGreaterThan(0)
    for (const item of samples.gold.items) {
      expect(item.rationale.length).toBeGreaterThan(20)
      expect(item.expected).not.toBe('')
    }
  })

  it('records the probe evidence so a rejected id is not folklore', () => {
    const samples = loadDecisionSamples(REPO_ROOT)
    const accepted = samples.probes.filter((probe) => probe.accepted).map((probe) => probe.model)
    expect(accepted).toContain('perplexity/pplx-decider-v1.2')
    expect(accepted).toContain('perplexity/pplx-decider-flash-v1.2')
    expect(accepted).toContain('~typesafe/jev-latest')
    const control = samples.probes.find((probe) => probe.model === 'google/gemini-3.8-flash')
    expect(control?.accepted).toBe(false)
    expect(control?.status).toBe(400)
    const newer = samples.probes.filter(
      (probe) =>
        probe.model === 'perplexity/pplx-decider-v1.3' ||
        probe.model === 'perplexity/pplx-decider-v2'
    )
    expect(newer).toHaveLength(2)
    expect(newer.every((probe) => !probe.accepted)).toBe(true)
  })

  it('refuses an edited names file (hash mismatch)', () => {
    const repo = makeDecisionRepo()
    try {
      const namesPath = path.join(repo.root, DECISION_SAMPLES_DIR, DECISION_NAMES_FILE)
      writeFileSync(namesPath, `${readFileSync(namesPath, 'utf8')} `)
      expect(() => loadDecisionSamples(repo.root)).toThrow(/does not match version\.json/)
    } finally {
      repo.cleanup()
    }
  })

  it('refuses a source catalog that no longer matches the sealed hash', () => {
    const repo = makeDecisionRepo()
    try {
      const entriesPath = path.join(repo.root, 'benchmarks/samples/embedding-entries.json')
      writeFileSync(entriesPath, readFileSync(entriesPath, 'utf8').replace('Susu', 'SOUS'))
      expect(() => loadDecisionSamples(repo.root)).toThrow(
        /the draw would no longer be the committed one/
      )
    } finally {
      repo.cleanup()
    }
  })

  it('refuses a missing gold file before any call', () => {
    const repo = makeDecisionRepo()
    try {
      const goldPath = path.join(repo.root, DECISION_SAMPLES_DIR, DECISION_GOLD_FILE)
      writeFileSync(goldPath, '')
      expect(() => loadDecisionSamples(repo.root)).toThrow(/does not match version\.json/)
    } finally {
      repo.cleanup()
    }
  })
})

describe('gold validation', () => {
  const samples = loadDecisionSamples(REPO_ROOT)
  const entries = samples.entries
  const base = (): DecisionGoldFile => JSON.parse(JSON.stringify(samples.gold)) as DecisionGoldFile

  it('accepts the committed labels', () => {
    expect(() => validateGold(base(), entries)).not.toThrow()
  })

  it('refuses a slug outside the sealed taxonomy', () => {
    const gold = base()
    gold.items[0]!.expected = 'bukan-bucket'
    expect(() => validateGold(gold, entries)).toThrow(/is not a taxonomy bucket/)
  })

  it('refuses a label whose name is not the frozen catalog name', () => {
    const gold = base()
    gold.items[0]!.name = `${gold.items[0]!.name} (edited)`
    expect(() => validateGold(gold, entries)).toThrow(/does not match catalog entry/)
  })

  it('refuses the same entry twice (accuracy cannot score it twice)', () => {
    const gold = base()
    gold.items[1]!.sourceEntryId = gold.items[0]!.sourceEntryId
    gold.items[1]!.name = gold.items[0]!.name
    expect(() => validateGold(gold, entries)).toThrow(/repeats a name\/entry/)
  })

  it('refuses an entry that is both excluded for ambiguity and scored', () => {
    const gold = base()
    gold.excluded[0] = {
      ...gold.excluded[0]!,
      sourceEntryId: gold.items[0]!.sourceEntryId,
      name: gold.items[0]!.name,
    }
    expect(() => validateGold(gold, entries)).toThrow(/both excluded for ambiguity and scored/)
  })

  it('refuses labels written against a different taxonomy prompt', () => {
    const gold = base()
    gold.taxonomy.hash = 'sha256:0000'
    expect(() => validateGold(gold, entries)).toThrow(/labelled against taxonomy/)
  })
})

describe('sample generation', () => {
  it('refuses to redefine an existing version without --force', () => {
    const repo = makeDecisionRepo()
    try {
      expect(() =>
        generateDecisionSamples({ root: repo.root, version: 1, seed: 'test-seed', count: 3 })
      ).toThrow(/already exists/)
    } finally {
      repo.cleanup()
    }
  })

  it('regenerates byte-identical names with --force and preserves gold', () => {
    const repo = makeDecisionRepo()
    try {
      const before = readFileSync(
        path.join(repo.root, DECISION_SAMPLES_DIR, DECISION_NAMES_FILE),
        'utf8'
      )
      const generated = generateDecisionSamples({
        root: repo.root,
        version: 1,
        seed: 'test-seed',
        count: 3,
        force: true,
      })
      const after = readFileSync(
        path.join(repo.root, DECISION_SAMPLES_DIR, DECISION_NAMES_FILE),
        'utf8'
      )
      expect(after).toBe(before)
      expect(generated.counts.goldItems).toBe(2)
      const loaded = loadDecisionSamples(repo.root)
      expect(loaded.names).toHaveLength(3)
      expect(loaded.gold.items).toHaveLength(2)
    } finally {
      repo.cleanup()
    }
  })

  it('writes the manifest with hashes and the draw rule it actually used', () => {
    const repo = makeDecisionRepo()
    try {
      const manifest = JSON.parse(
        readFileSync(path.join(repo.root, DECISION_SAMPLES_DIR, DECISION_VERSION_FILE), 'utf8')
      ) as Record<string, unknown>
      const draw = manifest.draw as Record<string, unknown>
      expect(draw.seed).toBe('test-seed')
      expect(draw.count).toBe(3)
      expect(draw.source).toBe('benchmarks/samples/embedding-entries.json')
      expect(manifest.taxonomy).toEqual({ version: 'v0.2', hash: taxonomyHash() })
      expect(manifest.hashes).toHaveProperty('names')
      expect(manifest.hashes).toHaveProperty('gold')
      expect(manifest.counts).toEqual({ names: 3, goldItems: 2, goldExcluded: 0 })
    } finally {
      repo.cleanup()
    }
  })

  it('does not generate gold.json when it is missing', () => {
    const repo = makeDecisionRepo()
    try {
      const goldPath = path.join(repo.root, DECISION_SAMPLES_DIR, DECISION_GOLD_FILE)
      writeFileSync(goldPath, '')
      expect(() =>
        generateDecisionSamples({
          root: repo.root,
          version: 1,
          seed: 'x',
          count: 3,
          force: true,
        })
      ).toThrow()
    } finally {
      repo.cleanup()
    }
  })

  it('uses a hash order, so the same seed and source give the same bytes on a copy', () => {
    const repo = makeDecisionRepo()
    try {
      const copy = path.join(repo.root, 'copy')
      mkdirSync(path.join(copy, 'benchmarks/samples'), { recursive: true })
      copyFileSync(
        path.join(repo.root, 'benchmarks/samples/embedding-entries.json'),
        path.join(copy, 'benchmarks/samples/embedding-entries.json')
      )
      mkdirSync(path.join(copy, DECISION_SAMPLES_DIR), { recursive: true })
      copyFileSync(
        path.join(repo.root, DECISION_SAMPLES_DIR, DECISION_GOLD_FILE),
        path.join(copy, DECISION_SAMPLES_DIR, DECISION_GOLD_FILE)
      )
      generateDecisionSamples({ root: copy, version: 1, seed: 'test-seed', count: 3 })
      const first = readFileSync(path.join(repo.root, DECISION_SAMPLES_DIR, DECISION_NAMES_FILE))
      const second = readFileSync(path.join(copy, DECISION_SAMPLES_DIR, DECISION_NAMES_FILE))
      expect(second.equals(first)).toBe(true)
      expect(stableJson(JSON.parse(first.toString('utf8')))).toBe(first.toString('utf8'))
    } finally {
      repo.cleanup()
    }
  })
})
