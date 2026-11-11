// The decision run store: schema parsing, the internal-consistency checks, the
// append-only guard, and the guarantee that every committed run file parses.

import { createHash } from 'node:crypto'
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { describe, expect, it } from 'vite-plus/test'

import { listRuns, stableJson } from './store.js'
import {
  assertDecisionAppendable,
  listDecisionRuns,
  listSupersededDecisionRuns,
  parseDecisionRunFile,
  writeDecisionRun,
} from './decision-store.js'
import {
  decisionModelSlug,
  decisionRunFile,
  decisionSupersededFile,
  generateDecisionSamples,
  loadDecisionSamples,
} from './decision-samples.js'
import {
  decisionRunFixture,
  makeDecisionRepo,
  REPO_ROOT,
  writeArchivedDecisionRun,
} from './decision-test-helpers.js'

describe('decision run parsing', () => {
  it('round-trips a fixture through the deterministic serializer', () => {
    const repo = makeDecisionRepo()
    try {
      const run = decisionRunFixture({
        samples: repo.decision,
        model: 'perplexity/pplx-decider-v1.2',
      })
      const text = stableJson(run)
      const parsed = parseDecisionRunFile(JSON.parse(text), 'run.json')
      expect(parsed).toEqual(run)
      expect(stableJson(parsed)).toBe(text)
      expect(run.records).toHaveLength(3)
      expect(run.totals.calls).toBe(3)
      expect(run.budget.plannedCalls).toBe(3)
    } finally {
      repo.cleanup()
    }
  })

  it('refuses a totals block that its records do not support', () => {
    const repo = makeDecisionRepo()
    try {
      const run = decisionRunFixture({ samples: repo.decision, model: 'x/y' })
      const tampered = JSON.parse(JSON.stringify(run)) as typeof run
      tampered.totals.usage.cost += 1
      expect(() => parseDecisionRunFile(tampered, 'run.json')).toThrow(/totals do not match/)
    } finally {
      repo.cleanup()
    }
  })

  it('refuses an ok record with no answer and a failed record with one', () => {
    const repo = makeDecisionRepo()
    try {
      const run = decisionRunFixture({ samples: repo.decision, model: 'x/y' })
      const noAnswer = JSON.parse(JSON.stringify(run)) as typeof run
      noAnswer.records[0]!.choice = null
      expect(() => parseDecisionRunFile(noAnswer, 'run.json')).toThrow(
        /is ok but carries no choice/
      )
      const answeredFailure = JSON.parse(JSON.stringify(run)) as typeof run
      answeredFailure.records[0]!.ok = false
      answeredFailure.records[0]!.failure = 'unavailable'
      expect(() => parseDecisionRunFile(answeredFailure, 'run.json')).toThrow(
        /is failed but carries an answer|totals do not match/
      )
    } finally {
      repo.cleanup()
    }
  })

  it('refuses a modelSlug that does not match the model', () => {
    const repo = makeDecisionRepo()
    try {
      const run = decisionRunFixture({ samples: repo.decision, model: 'x/y' })
      run.modelSlug = 'something-else'
      expect(() => parseDecisionRunFile(run, 'run.json')).toThrow(/modelSlug/)
    } finally {
      repo.cleanup()
    }
  })

  it('refuses more calls than the recorded cap', () => {
    const repo = makeDecisionRepo()
    try {
      const run = decisionRunFixture({ samples: repo.decision, model: 'x/y' })
      run.budget.cap = 1
      expect(() => parseDecisionRunFile(run, 'run.json')).toThrow(/above its planned\/cap budget/)
    } finally {
      repo.cleanup()
    }
  })

  it('refuses a frozen gold block that does not describe the run', () => {
    const repo = makeDecisionRepo()
    try {
      const base = decisionRunFixture({ samples: repo.decision, model: 'x/y' })
      expect(base.goldMeasured).toMatchObject({ items: 2, answered: 2, correct: 2 })
      const cases: Array<{
        variant: string
        edit: (run: typeof base) => unknown
        message: RegExp
      }> = [
        {
          variant: 'planned items',
          edit: (run) => ({ ...run, goldMeasured: { ...run.goldMeasured!, items: 1 } }),
          message: /froze 1 gold item\(s\) but planned 2/,
        },
        {
          variant: 'answered items',
          edit: (run) => ({ ...run, goldMeasured: { ...run.goldMeasured!, answered: 1 } }),
          message: /froze 1 answered gold item\(s\) but its records hold 2/,
        },
        {
          variant: 'impossible counts',
          edit: (run) => ({ ...run, goldMeasured: { ...run.goldMeasured!, correct: 3 } }),
          message: /frozen gold counts are impossible/,
        },
        {
          variant: 'half the provenance',
          edit: (run) => ({ ...run, goldMeasured: null }),
          message: /carries only half the gold provenance/,
        },
      ]
      for (const { variant, edit, message } of cases) {
        expect(() => parseDecisionRunFile(edit(base), 'run.json'), variant).toThrow(message)
      }
    } finally {
      repo.cleanup()
    }
  })
})

describe('append-only guard', () => {
  it('refuses an existing model run without --force, but a dry run may plan it', () => {
    const repo = makeDecisionRepo()
    try {
      const samples = repo.decision
      const run = decisionRunFixture({ samples, model: 'perplexity/pplx-decider-v1.2' })
      const filePath = writeDecisionRun(repo.root, run)
      expect(filePath).toContain(
        path.join('benchmarks', 'decisions', 'runs', 'perplexity-pplx-decider-v1-2.json')
      )
      expect(() => assertDecisionAppendable(repo.root, run.model, samples, false)).toThrow(
        /refusing to overwrite/
      )
      const dry = assertDecisionAppendable(repo.root, run.model, samples, false, { dryRun: true })
      expect(dry.overwritten).toBe(true)
      expect(dry.previousSamplesVersion).toBe(1)
      expect(assertDecisionAppendable(repo.root, run.model, samples, true).overwritten).toBe(true)
    } finally {
      repo.cleanup()
    }
  })

  it('refuses a real write into a superseded store but lets a dry run plan it', () => {
    const repo = makeDecisionRepo()
    try {
      const stored = decisionRunFixture({ samples: repo.decision, model: 'x/y' })
      writeDecisionRun(repo.root, stored)
      // The samples move on (the documented bump) while the runs stay put.
      generateDecisionSamples({
        root: repo.root,
        version: 2,
        seed: 'test-seed',
        count: 3,
        created: '2026-02-02T00:00:00.000Z',
      })
      const samples = loadDecisionSamples(repo.root)
      expect(() => assertDecisionAppendable(repo.root, 'a/model', samples, false)).toThrow(
        /superseded by v2/
      )
      const dry = assertDecisionAppendable(repo.root, 'a/model', samples, false, { dryRun: true })
      expect(dry.supersededStoreVersion).toBe(1)
      expect(dry.overwritten).toBe(false)
    } finally {
      repo.cleanup()
    }
  })

  it('refuses a run when the store is at another samples version', () => {
    const repo = makeDecisionRepo()
    try {
      const samples = repo.decision
      const run = decisionRunFixture({ samples, model: 'x/y' })
      const stored = { ...run, samples: { ...run.samples, version: 2 } }
      const filePath = decisionRunFile(repo.root, run.modelSlug)
      mkdirSync(path.dirname(filePath), { recursive: true })
      writeFileSync(filePath, stableJson(stored))
      expect(() => assertDecisionAppendable(repo.root, 'other/model', samples, false)).toThrow(
        /run store is at samples v2 but samples\/version\.json is v1/
      )
    } finally {
      repo.cleanup()
    }
  })

  it('refuses to append when the store pinned different sample bytes at the same version', () => {
    const repo = makeDecisionRepo()
    try {
      const samples = repo.decision
      writeDecisionRun(repo.root, decisionRunFixture({ samples, model: 'a/model' }))
      // Same version, different manifest: `samples --force` re-sealed v1.
      const resealed = { ...samples, manifestHash: 'deadbeef' }
      expect(() => assertDecisionAppendable(repo.root, 'b/model', resealed, false)).toThrow(
        /re-sealed at the same version|different draw/
      )
    } finally {
      repo.cleanup()
    }
  })

  it('refuses a store that mixes sample manifests at one version', () => {
    const repo = makeDecisionRepo()
    try {
      const samples = repo.decision
      const first = decisionRunFixture({ samples, model: 'a/model' })
      const second = {
        ...decisionRunFixture({ samples, model: 'b/model' }),
        samples: { ...first.samples, manifestHash: 'deadbeef' },
      }
      writeDecisionRun(repo.root, first)
      writeFileSync(decisionRunFile(repo.root, second.modelSlug), stableJson(second))
      expect(() => listDecisionRuns(repo.root)).toThrow(/mixes samples manifests/)
    } finally {
      repo.cleanup()
    }
  })

  it('refuses a store that mixes samples versions', () => {
    const repo = makeDecisionRepo()
    try {
      const samples = repo.decision
      const first = decisionRunFixture({ samples, model: 'a/model' })
      const second = {
        ...decisionRunFixture({ samples, model: 'b/model' }),
        samples: { ...first.samples, version: 2 },
      }
      writeDecisionRun(repo.root, first)
      writeFileSync(decisionRunFile(repo.root, second.modelSlug), stableJson(second))
      expect(() => listDecisionRuns(repo.root)).toThrow(/mixes samples versions/)
    } finally {
      repo.cleanup()
    }
  })

  it('refuses a slug collision between two different model ids', () => {
    const repo = makeDecisionRepo()
    try {
      const samples = repo.decision
      const first = decisionRunFixture({ samples, model: 'perplexity/pplx-decider-v1.2' })
      writeDecisionRun(repo.root, first)
      // A different id whose slug collapses to the same file.
      const collision = 'perplexity.pplx_decider.v1.2'
      expect(decisionModelSlug(collision)).toBe(first.modelSlug)
      expect(() => assertDecisionAppendable(repo.root, collision, samples, true)).toThrow(
        /slug collision/
      )
    } finally {
      repo.cleanup()
    }
  })
})

describe('committed run store', () => {
  it('parses every committed decision run file in the archive', () => {
    // v3 is unmeasured by owner decision, so the ACTIVE store is empty and all
    // six committed rows are history: the v1 generation and the v2 one just
    // archived beside it.
    expect(listDecisionRuns(REPO_ROOT)).toHaveLength(0)
    const archived = listSupersededDecisionRuns(REPO_ROOT)
    expect(archived).toHaveLength(6)
    for (const { run, file } of archived) {
      expect(run.task).toBe('decision')
      expect(run.modelSlug).toBe(decisionModelSlug(run.model))
      expect(run.records.length).toBe(run.totals.calls)
      expect(file).toMatch(/^superseded\/v[12]\/.+\.json$/)
      // Committed evidence stays in the writer's canonical bytes; the formatter
      // is told to ignore benchmarks/decisions/** for exactly this reason.
      expect(stableJson(run)).toBe(
        readFileSync(path.join(REPO_ROOT, 'benchmarks/decisions', file), 'utf8')
      )
    }
  })

  it('keeps the v2 measurement archived and the v4 sample unmeasured', () => {
    const samples = loadDecisionSamples(REPO_ROOT)
    const versionPath = path.join(REPO_ROOT, 'benchmarks/decisions/samples/version.json')
    const manifestHash = createHash('sha256').update(readFileSync(versionPath)).digest('hex')
    // The committed samples are v4 (taxonomy v0.5) and no arm has been re-measured
    // against them: `runs/` is empty, both earlier generations are archived, and
    // the committed gold has moved (the paper re-label) so no v2 row may be
    // re-scored against it.
    expect(samples.version).toBe(4)
    expect(samples.taxonomy.version).toBe('v0.5')
    expect(listDecisionRuns(REPO_ROOT)).toHaveLength(0)
    const archived = listSupersededDecisionRuns(REPO_ROOT)
    const v2 = archived.filter((entry) => entry.run.samples.version === 2)
    const v1 = archived.filter((entry) => entry.run.samples.version === 1)
    expect(v2).toHaveLength(3)
    expect(v1).toHaveLength(3)
    for (const { run } of v2) {
      expect(run.samples.manifestHash).not.toBe(manifestHash)
      expect(run.taxonomy.version).toBe('v0.3')
      expect(run.taxonomy.hash).not.toBe(samples.taxonomy.hash)
    }
    for (const { run } of v1) {
      expect(run.samples.manifestHash).not.toBe(manifestHash)
      expect(run.taxonomy.version).toBe('v0.2')
      expect(run.taxonomy.hash).not.toBe(samples.taxonomy.hash)
    }
    // The same three arms were measured at both earlier generations.
    expect(v2.map((entry) => entry.run.model).sort()).toEqual(
      v1.map((entry) => entry.run.model).sort()
    )
    // Every archived row pins the gold bytes it was measured against and freezes
    // the outcome instead of leaving it to be re-scored later: v2 rows the v2
    // gold (fb6acadc…), v1 rows the archived v1 gold (f8e2bba4…).
    expect(new Set(v2.map((entry) => entry.run.goldSha256))).toEqual(
      new Set(['fb6acadce995a75cc749510f9dda66d772c7c0c613c274ab2c70ee33006ccd66'])
    )
    expect(new Set(v1.map((entry) => entry.run.goldSha256))).toEqual(
      new Set(['f8e2bba4d414624e0cce33f49a8f3820840c8644b3880585b370495309583eda'])
    )
    expect([...v2, ...v1].every((entry) => entry.run.goldSha256 !== samples.goldSha256)).toBe(true)
    for (const { run } of archived) {
      expect(run.goldMeasured).toMatchObject({ items: 60, answered: 60 })
    }
    const correctByModel = new Map(
      archived.map((entry) => [
        `${entry.run.model}#v${entry.run.samples.version}`,
        entry.run.goldMeasured?.correct,
      ])
    )
    expect(correctByModel.get('perplexity/pplx-decider-v1.2#v2')).toBe(60)
    expect(correctByModel.get('perplexity/pplx-decider-flash-v1.2#v2')).toBe(59)
    expect(correctByModel.get('~typesafe/jev-latest#v2')).toBe(59)
    expect(correctByModel.get('perplexity/pplx-decider-v1.2#v1')).toBe(60)
    expect(correctByModel.get('perplexity/pplx-decider-flash-v1.2#v1')).toBe(59)
    expect(correctByModel.get('~typesafe/jev-latest#v1')).toBe(59)
    // N1: each earlier sample manifest is committed inside its archive, so a
    // generation's provenance is checkable without reaching into git history.
    for (const [dirVersion, entries] of [
      [1, v1],
      [2, v2],
    ] as const) {
      const archivedManifest = readFileSync(
        path.join(REPO_ROOT, `benchmarks/decisions/superseded/v${dirVersion}/samples/version.json`)
      )
      const archivedManifestHash = createHash('sha256').update(archivedManifest).digest('hex')
      for (const { run } of entries) expect(run.samples.manifestHash).toBe(archivedManifestHash)
    }
  })

  it('refuses an archived run filed under the wrong generation or slug', () => {
    const repo = makeDecisionRepo()
    try {
      const run = decisionRunFixture({ samples: repo.decision, model: 'a/model' })
      writeArchivedDecisionRun(repo.root, run)
      expect(listSupersededDecisionRuns(repo.root)).toHaveLength(1)
      // A v1 header in a v2 directory: the path is the generation the report
      // links to, so the mismatch must fail rather than be relabelled.
      writeArchivedDecisionRun(repo.root, run, { dirVersion: 2 })
      expect(() => listSupersededDecisionRuns(repo.root)).toThrow(/archive directory v2/)
      // A file name that is not the model slug.
      writeFileSync(decisionSupersededFile(repo.root, 1, 'not-the-slug'), stableJson(run))
      expect(() => listSupersededDecisionRuns(repo.root)).toThrow(/file name must match/)
    } finally {
      repo.cleanup()
    }
  })

  it('refuses an archived run whose sample manifest is missing or does not pin it', () => {
    const repo = makeDecisionRepo()
    try {
      const run = decisionRunFixture({ samples: repo.decision, model: 'a/model' })
      const file = decisionSupersededFile(repo.root, 1, run.modelSlug)
      mkdirSync(path.dirname(file), { recursive: true })
      writeFileSync(file, stableJson(run))
      expect(() => listSupersededDecisionRuns(repo.root)).toThrow(/sample manifest/)

      writeArchivedDecisionRun(repo.root, run)
      expect(listSupersededDecisionRuns(repo.root)).toHaveLength(1)
      const manifestPath = path.join(
        repo.root,
        'benchmarks/decisions/superseded/v1/samples/version.json'
      )
      appendFileSync(manifestPath, '\n')
      expect(() => listSupersededDecisionRuns(repo.root)).toThrow(
        /archive manifest must pin the run/
      )
    } finally {
      repo.cleanup()
    }
  })

  it('refuses an archived gold pin that its generation manifest does not seal', () => {
    const repo = makeDecisionRepo()
    try {
      const run = decisionRunFixture({ samples: repo.decision, model: 'a/model' })
      writeArchivedDecisionRun(repo.root, run)
      // The manifest is the authority for the gold seal: keep its bytes (the
      // run's manifestHash still matches) and change only the run's pin.
      run.goldSha256 = 'deadbeef'
      writeFileSync(decisionSupersededFile(repo.root, 1, run.modelSlug), stableJson(run))
      expect(() => listSupersededDecisionRuns(repo.root)).toThrow(
        /archived gold file is not the one/
      )
    } finally {
      repo.cleanup()
    }
  })

  it('parses every committed vision and embedding run file too', () => {
    for (const task of ['vision', 'embedding'] as const) {
      for (const run of listRuns(REPO_ROOT, task)) expect(run.task).toBe(task)
    }
  })
})
