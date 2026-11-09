// The append-only verifier run store: parse/validate a committed run, refuse an
// overwrite, and refuse a store that mixes samples identities. Everything here
// is filesystem-only; no model call, no key.

import { readFileSync, writeFileSync } from 'node:fs'

import { describe, expect, it } from 'vite-plus/test'

import { readJson, stableJson, writeJsonAtomic } from './store.js'
import { verifierRunFile } from './verifier-samples.js'
import {
  assertVerifierAppendable,
  listVerifierRuns,
  parseVerifierRunFile,
  verifierCommittedSpend,
  writeVerifierRun,
} from './verifier-store.js'
import { VERIFIER_PROMPT_HISTORY, type VerifierRun } from './verifier.js'
import { makeVerifierRepo, verifierRunFixture } from './verifier-test-helpers.js'

function storedRun(root: string, slug: string): VerifierRun {
  return readJson<VerifierRun>(verifierRunFile(root, slug))
}

function persist(root: string, run: VerifierRun): void {
  writeJsonAtomic(verifierRunFile(root, run.modelSlug), run)
}

describe('verifier run store', () => {
  it('writes one deterministic file per arm and lists it', () => {
    const repo = makeVerifierRepo()
    try {
      const run = verifierRunFixture({ samples: repo.samples })
      const file = writeVerifierRun(repo.root, run)
      expect(file).toBe(verifierRunFile(repo.root, 'google-gemini-3-8-flash'))
      const text = readFileSync(file, 'utf8')
      expect(text.endsWith('\n')).toBe(true)
      // Sorted keys at every depth: re-serializing the parsed file is identical.
      expect(stableJson(JSON.parse(text))).toBe(text)
      expect(listVerifierRuns(repo.root).map((entry) => entry.modelSlug)).toEqual([
        'google-gemini-3-8-flash',
      ])
      expect(verifierCommittedSpend(repo.root)).toBeCloseTo(run.totals.usage.cost, 10)
      expect(storedRun(repo.root, 'google-gemini-3-8-flash').arm).toBe('production-gemini')
    } finally {
      repo.cleanup()
    }
  })

  it('parses the decider arm and keeps its probabilities', () => {
    const repo = makeVerifierRepo()
    try {
      const run = verifierRunFixture({ samples: repo.samples, arm: 'decider' })
      writeVerifierRun(repo.root, run)
      const parsed = listVerifierRuns(repo.root)[0]!
      expect(parsed.transport).toBe('decisions')
      expect(parsed.generation).toBeNull()
      expect(parsed.records[0]!.probabilities).toEqual({ sama: 0.9, beda: 0.1 })
    } finally {
      repo.cleanup()
    }
  })

  it('refuses totals that do not match the records', () => {
    const repo = makeVerifierRepo()
    try {
      const run = verifierRunFixture({ samples: repo.samples })
      run.totals.answered = 3
      expect(() => parseVerifierRunFile(run, 'run.json')).toThrow(/totals do not match/)
    } finally {
      repo.cleanup()
    }
  })

  it('refuses a hand-edited prompt identity', () => {
    const repo = makeVerifierRepo()
    try {
      const run = verifierRunFixture({ samples: repo.samples })
      run.prompt = { id: 'copied.prompt', hash: 'sha256:deadbeef' }
      expect(() => parseVerifierRunFile(run, 'run.json')).toThrow(/records prompt copied.prompt/)
    } finally {
      repo.cleanup()
    }
  })

  it('accepts the pre-#80 prompt identity the committed shadow run records', () => {
    const repo = makeVerifierRepo()
    try {
      const run = verifierRunFixture({ samples: repo.samples })
      const v1 = VERIFIER_PROMPT_HISTORY.find(
        (entry) => entry.arm === 'production-gemini' && entry.version === 1
      )!
      run.prompt = { id: v1.id, hash: v1.hash }
      expect(() => parseVerifierRunFile(run, 'run.json')).not.toThrow()
      // An unknown hash for the same id is still refused.
      run.prompt = { id: v1.id, hash: 'sha256:deadbeef' }
      expect(() => parseVerifierRunFile(run, 'run.json')).toThrow(/not a known/)
    } finally {
      repo.cleanup()
    }
  })

  it('refuses an arm/transport mismatch and a generation config on the decisions wire', () => {
    const repo = makeVerifierRepo()
    try {
      const decider = verifierRunFixture({ samples: repo.samples, arm: 'decider' })
      decider.transport = 'chat'
      expect(() => parseVerifierRunFile(decider, 'run.json')).toThrow(
        /arm "decider" with transport "chat"/
      )
      const chat = verifierRunFixture({ samples: repo.samples })
      chat.generation = null
      expect(() => parseVerifierRunFile(chat, 'run.json')).toThrow(/no generation config/)
      const decisions = verifierRunFixture({ samples: repo.samples, arm: 'decider' })
      decisions.generation = { temperature: 0, seed: 42 }
      expect(() => parseVerifierRunFile(decisions, 'run.json')).toThrow(
        /decisions wire has no temperature\/seed/
      )
    } finally {
      repo.cleanup()
    }
  })

  it('refuses an incoherent record and a duplicated pair', () => {
    const repo = makeVerifierRepo()
    try {
      const okWithFailure = verifierRunFixture({ samples: repo.samples })
      okWithFailure.records[0]!.failure = 'network'
      expect(() => parseVerifierRunFile(okWithFailure, 'run.json')).toThrow(
        /is ok but carries no verdict or a failure code/
      )
      const failedWithVerdict = verifierRunFixture({
        samples: repo.samples,
        verdicts: { p001: 'fail' },
      })
      failedWithVerdict.records[0]!.verdict = 'yes'
      expect(() => parseVerifierRunFile(failedWithVerdict, 'run.json')).toThrow(
        /is failed but carries a verdict/
      )
      const duplicated = verifierRunFixture({ samples: repo.samples })
      duplicated.records[1]!.id = duplicated.records[0]!.id
      expect(() => parseVerifierRunFile(duplicated, 'run.json')).toThrow(/more than once/)
    } finally {
      repo.cleanup()
    }
  })

  it('refuses a run that claims more calls than its cap', () => {
    const repo = makeVerifierRepo()
    try {
      const run = verifierRunFixture({ samples: repo.samples })
      run.budget.cap = 2
      expect(() => parseVerifierRunFile(run, 'run.json')).toThrow(/above its planned\/cap budget/)
    } finally {
      repo.cleanup()
    }
  })

  it('refuses an overwrite without --force and allows a dry-run plan', () => {
    const repo = makeVerifierRepo()
    try {
      writeVerifierRun(repo.root, verifierRunFixture({ samples: repo.samples }))
      expect(() =>
        assertVerifierAppendable(repo.root, 'google/gemini-3.8-flash', repo.samples, false)
      ).toThrow(/refusing to overwrite/)
      const planned = assertVerifierAppendable(
        repo.root,
        'google/gemini-3.8-flash',
        repo.samples,
        false,
        { dryRun: true }
      )
      expect(planned.overwritten).toBe(true)
      const forced = assertVerifierAppendable(
        repo.root,
        'google/gemini-3.8-flash',
        repo.samples,
        true
      )
      expect(forced.previousSamplesVersion).toBe(1)
    } finally {
      repo.cleanup()
    }
  })

  it('refuses two model ids that collide on one file slug', () => {
    const repo = makeVerifierRepo()
    try {
      writeVerifierRun(repo.root, verifierRunFixture({ samples: repo.samples }))
      expect(() =>
        assertVerifierAppendable(repo.root, 'google-gemini-3-8-flash', repo.samples, true)
      ).toThrow(/model slug collision/)
    } finally {
      repo.cleanup()
    }
  })

  it('refuses a store that mixes samples versions or manifests', () => {
    const repo = makeVerifierRepo()
    try {
      writeVerifierRun(repo.root, verifierRunFixture({ samples: repo.samples }))
      const otherModel = verifierRunFixture({
        samples: repo.samples,
        model: 'google/gemini-3.7-flash',
      })
      otherModel.samples = { version: 2, manifestHash: repo.samples.manifestHash }
      persist(repo.root, otherModel)
      expect(() => listVerifierRuns(repo.root)).toThrow(/mixes samples versions/)

      // Same version, different sample bytes: also incomparable.
      writeFileSync(
        verifierRunFile(repo.root, 'google-gemini-3-7-flash'),
        stableJson({
          ...otherModel,
          samples: { version: 1, manifestHash: 'a'.repeat(64) },
        })
      )
      expect(() => listVerifierRuns(repo.root)).toThrow(/mixes samples manifests/)
    } finally {
      repo.cleanup()
    }
  })

  it('refuses a run whose file name is not its model slug', () => {
    const repo = makeVerifierRepo()
    try {
      const run = verifierRunFixture({ samples: repo.samples })
      writeJsonAtomic(verifierRunFile(repo.root, 'some-other-model'), run)
      expect(() => listVerifierRuns(repo.root)).toThrow(
        /declares modelSlug "google-gemini-3-8-flash"; the file name must match/
      )
    } finally {
      repo.cleanup()
    }
  })
})
