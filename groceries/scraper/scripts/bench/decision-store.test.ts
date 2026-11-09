// The decision run store: schema parsing, the internal-consistency checks, the
// append-only guard, and the guarantee that every committed run file parses.

import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { describe, expect, it } from 'vite-plus/test'

import { listRuns, stableJson } from './store.js'
import {
  assertDecisionAppendable,
  listDecisionRuns,
  parseDecisionRunFile,
  writeDecisionRun,
} from './decision-store.js'
import {
  decisionModelSlug,
  decisionRunFile,
  generateDecisionSamples,
  loadDecisionSamples,
} from './decision-samples.js'
import { decisionRunFixture, makeDecisionRepo, REPO_ROOT } from './decision-test-helpers.js'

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
  it('parses every committed decision run file', () => {
    const runs = listDecisionRuns(REPO_ROOT)
    for (const run of runs) {
      expect(run.task).toBe('decision')
      expect(run.modelSlug).toBe(decisionModelSlug(run.model))
      expect(run.records.length).toBe(run.totals.calls)
      // Committed evidence stays in the writer's canonical bytes; the formatter
      // is told to ignore benchmarks/decisions/** for exactly this reason.
      expect(stableJson(run)).toBe(readFileSync(decisionRunFile(REPO_ROOT, run.modelSlug), 'utf8'))
    }
  })

  it('pins every committed run to the v1 seal it was produced at, now superseded by v2', () => {
    const samples = loadDecisionSamples(REPO_ROOT)
    const versionPath = path.join(REPO_ROOT, 'benchmarks/decisions/samples/version.json')
    const manifestHash = createHash('sha256').update(readFileSync(versionPath)).digest('hex')
    // The committed samples are v2 (taxonomy v0.3); the committed runs are the
    // v1 evidence kept deliberately: they must still name the seal they were
    // measured at, and that seal must not be the frozen one.
    expect(samples.version).toBe(2)
    expect(samples.taxonomy.version).toBe('v0.3')
    const runs = listDecisionRuns(REPO_ROOT)
    expect(runs.length).toBe(3)
    for (const run of runs) {
      expect(run.samples.version).toBe(1)
      expect(run.samples.manifestHash).not.toBe(manifestHash)
      expect(run.taxonomy.version).toBe('v0.2')
      expect(run.taxonomy.hash).not.toBe(samples.taxonomy.hash)
    }
  })

  it('parses every committed vision and embedding run file too', () => {
    for (const task of ['vision', 'embedding'] as const) {
      for (const run of listRuns(REPO_ROOT, task)) expect(run.task).toBe(task)
    }
  })
})
