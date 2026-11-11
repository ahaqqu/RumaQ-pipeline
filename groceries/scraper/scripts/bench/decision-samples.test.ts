// The frozen decision samples: hash verification, the documented draw, and the
// hand-labelled gold set. The committed files are checked for real (no network,
// no key); the mutable paths use a throwaway repo so a failure never edits the
// evidence.

import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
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
import { sha256, stableJson } from './store.js'
import { makeDecisionRepo, REPO_ROOT } from './decision-test-helpers.js'
import { kategoriQuestion, TAXO_VERSION } from '../../src/categorize/taxonomy.js'

const sourcePath = path.join(REPO_ROOT, 'benchmarks/samples/embedding-entries.json')

describe('committed decision samples', () => {
  it('loads v4, verifies both hashes and reproduces the documented draw', () => {
    const samples = loadDecisionSamples(REPO_ROOT)
    expect(samples.version).toBe(4)
    expect(samples.names).toHaveLength(500)
    expect(samples.gold.items).toHaveLength(60)
    expect(samples.gold.excluded).toHaveLength(5)
    expect(samples.taxonomy.version).toBe('v0.5')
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
    // Taxonomy v0.5 has 49 buckets but only 48 strata: `cocok-tanam` has no
    // catalog entry and `lainnya` is empty again now that stationery has its
    // own bucket, so neither gets a seat. Every non-empty stratum is covered.
    expect(Object.keys(samples.strata)).toHaveLength(48)
    expect(samples.strata['alat-tulis-kantor']).toBeGreaterThanOrEqual(1)
    expect(samples.strata.lainnya).toBeUndefined()
    for (const count of Object.values(samples.strata)) expect(count).toBeGreaterThan(0)
    for (const item of samples.gold.items) {
      expect(item.rationale.length).toBeGreaterThan(20)
      expect(item.expected).not.toBe('')
    }
  })

  it('keeps the v0.4 gold re-label with the expectation it replaced', () => {
    const samples = loadDecisionSamples(REPO_ROOT)
    const paper = samples.gold.items.find((item) => item.name === 'Kertas Hvs A4 75gr')!
    expect(paper.expected).toBe('alat-tulis-kantor')
    expect(paper.previousExpected).toBe('lainnya')
    // Exactly one label moved: everything else has no previous expectation.
    expect(samples.gold.items.filter((item) => item.previousExpected !== undefined)).toHaveLength(1)
    expect(paper.rationale).toContain('alat-tulis-kantor')
  })

  it('preserves the v3 notes and seals v4 as unmeasured', () => {
    const samples = loadDecisionSamples(REPO_ROOT)
    const notes = samples.notes.join('\n')
    // A re-seal keeps the previous generation's seal notes: why v3 exists
    // outlives the version bump, and the probe is still the named evidence.
    expect(samples.notes.length).toBeGreaterThanOrEqual(3)
    expect(notes).toMatch(/Unmeasured by owner decision/)
    expect(notes).toMatch(/probes\/2026-11-09-stationery-alat-tulis-kantor\.json/)
    // v4 has no measurement of its own, and says why: the re-measure needs a
    // model key this environment does not have.
    expect(notes).toMatch(/v4 re-seals/)
    expect(notes).toMatch(/re-measure is blocked in the working environment/)
    expect(notes).toMatch(/OPEN_ROUTER_KEY/)
  })

  it('keeps the one-item v0.4 probe auditable as superseded evidence', () => {
    const probesDir = path.join(REPO_ROOT, 'benchmarks/decisions/probes')
    const files = readdirSync(probesDir).filter(
      (file) => file.endsWith('.json') && file.includes('stationery-alat-tulis-kantor')
    )
    expect(files).toHaveLength(1)
    const record = JSON.parse(readFileSync(path.join(probesDir, files[0]!), 'utf8')) as {
      taxonomy: { version: string; hash: string; buckets: number }
      budget: { capCalls: number; calls: number; spendUsd: number }
      calls: Array<{
        name: string
        expected: string
        rulesHead: string | null
        choice: string | null
        confidence: number | null
        request: { body: { state: string[]; questions: unknown }; bodySha256: string }
        response: {
          status: number
          bodySha256: string
          body: {
            answers: { kategori: { choice: string; confidence: number } }
            usage: { input_tokens: number; output_tokens: number; cost: number }
          }
        }
        usage: { promptTokens: number | null; completionTokens: number | null; cost: number }
      }>
    }
    // The probe was captured against the v0.4 prompt and stays sealed there;
    // v0.5 has no probe of its own (measurement blocked: no model key). The
    // hash is taxonomyHash() AT THE SEAL, i.e. the sha-256 of the committed
    // request's `questions` record — asserted per call below.
    expect(record.taxonomy).toEqual({
      version: 'v0.4',
      hash: 'sha256:169d36eef7f2070a86f6bff2dcdcbf020dc6eb630d56045c517fb7b438d5c64b',
      buckets: 49,
    })
    // The owner capped the probe at five paid calls; the record must prove it
    // stayed inside that and did not hide an attempt in a retry loop.
    expect(record.budget.calls).toBeLessThanOrEqual(record.budget.capCalls)
    expect(record.calls).toHaveLength(record.budget.calls)
    expect(record.budget.spendUsd).toBeCloseTo(0.000118, 6)
    const expected = new Map([
      ['Kertas Hvs A4 75gr', 'alat-tulis-kantor'],
      ['Handuk Kertas 2 ply', 'tissue-towel'],
      ['Tisu Basah Bayi', 'popok-perlengkapan-bayi'],
    ])
    for (const call of record.calls) {
      // The record is self-verifying: the request carries the prompt committed
      // with the probe, both bodies are hash-pinned, and every summarised field
      // is derived from the committed reply rather than asserted next to it. A
      // tampered answer (not just a tampered request) therefore fails here.
      // The request bytes are pinned to the v0.4 prompt the probe was sent
      // with: hashing the committed `questions` record must reproduce the
      // seal's taxonomy hash. It is deliberately NOT compared with the live
      // `kategoriQuestion()` — the prompt moved at v0.5 and this evidence
      // must not be rewritten to match.
      const questions = call.request.body.questions as ReturnType<typeof kategoriQuestion>
      expect(Object.keys(questions.kategori.criteria)).toHaveLength(49)
      expect(`sha256:${sha256(JSON.stringify(questions))}`).toBe(record.taxonomy.hash)
      expect(call.request.body.state).toEqual([call.name])
      expect(call.request.bodySha256).toBe(`sha256:${sha256(JSON.stringify(call.request.body))}`)
      expect(call.response.bodySha256).toBe(`sha256:${sha256(JSON.stringify(call.response.body))}`)
      expect(expected.get(call.name)).toBe(call.expected)
      expect(call.response.status).toBe(200)
      expect(call.choice).toBe(call.response.body.answers.kategori.choice)
      expect(call.confidence).toBe(call.response.body.answers.kategori.confidence)
      expect(call.usage.cost).toBe(call.response.body.usage.cost)
      expect(call.usage.promptTokens).toBe(call.response.body.usage.input_tokens)
      expect(call.usage.completionTokens).toBe(call.response.body.usage.output_tokens)
      expect(call.choice).toBe(call.expected)
      expect(call.rulesHead).toBe(call.expected)
      expect(call.confidence).toBeGreaterThan(0.5)
      // A committed probe record must never carry the API key.
      expect(JSON.stringify(call)).not.toMatch(/Bearer [^<"]/)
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
  it('refuses a version the schema does not define', () => {
    const repo = makeDecisionRepo()
    try {
      expect(() =>
        generateDecisionSamples({ root: repo.root, version: 5, seed: 'test-seed', count: 3 })
      ).toThrow(/version must be one of 1, 2, 3, 4/)
    } finally {
      repo.cleanup()
    }
  })

  it('bumps to v2 over a committed v1 manifest without --force, and keeps gold', () => {
    const repo = makeDecisionRepo()
    try {
      // The fixture repo holds a v1 manifest; a version bump is a NEW sample
      // set, not a redefinition of v1, so it needs no --force.
      const generated = generateDecisionSamples({
        root: repo.root,
        version: 2,
        seed: 'test-seed',
        count: 3,
        created: '2026-02-02T00:00:00.000Z',
      })
      expect(generated.version).toBe(2)
      const loaded = loadDecisionSamples(repo.root)
      expect(loaded.version).toBe(2)
      expect(loaded.created).toBe('2026-02-02T00:00:00.000Z')
      expect(loaded.gold.items).toHaveLength(2)
      expect(loaded.taxonomy).toEqual({ version: TAXO_VERSION, hash: taxonomyHash() })
    } finally {
      repo.cleanup()
    }
  })

  it('refuses a v1 manifest whose taxonomy the production prompt has moved past', () => {
    const repo = makeDecisionRepo()
    try {
      // A v1 manifest still parses (the report needs to read history), but it
      // cannot be loaded as the CURRENT samples once the taxonomy version moved:
      // a v0.2 sample would score a different question.
      const versionPath = path.join(repo.root, DECISION_SAMPLES_DIR, DECISION_VERSION_FILE)
      const manifest = JSON.parse(readFileSync(versionPath, 'utf8')) as Record<string, unknown>
      manifest.version = 1
      manifest.taxonomy = { version: 'v0.2', hash: 'sha256:a7b9e06d' }
      writeFileSync(versionPath, stableJson(manifest))
      expect(() => loadDecisionSamples(repo.root)).toThrow(
        /pins taxonomy v0\.2, production is v0\.5/
      )
    } finally {
      repo.cleanup()
    }
  })

  it('preserves seal notes across a version bump and clears them only explicitly', () => {
    const repo = makeDecisionRepo()
    try {
      generateDecisionSamples({
        root: repo.root,
        version: 2,
        seed: 'test-seed',
        count: 3,
        created: '2026-02-02T00:00:00.000Z',
        notes: ['measured at v2', 'kept for the record'],
      })
      generateDecisionSamples({
        root: repo.root,
        version: 3,
        seed: 'test-seed',
        count: 3,
        created: '2026-03-03T00:00:00.000Z',
      })
      expect(loadDecisionSamples(repo.root).notes).toEqual([
        'measured at v2',
        'kept for the record',
      ])
      generateDecisionSamples({
        root: repo.root,
        version: 3,
        seed: 'test-seed',
        count: 3,
        notes: [],
        force: true,
      })
      expect(loadDecisionSamples(repo.root).notes).toEqual([])
    } finally {
      repo.cleanup()
    }
  })

  it('refuses a notes file that is not a JSON array of non-empty strings', () => {
    const repo = makeDecisionRepo()
    try {
      expect(() =>
        generateDecisionSamples({
          root: repo.root,
          version: 2,
          seed: 'test-seed',
          count: 3,
          notes: [''],
        })
      ).toThrow(/notes\[0\] must be a non-empty string/)
    } finally {
      repo.cleanup()
    }
  })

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
      expect(manifest.taxonomy).toEqual({ version: TAXO_VERSION, hash: taxonomyHash() })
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
