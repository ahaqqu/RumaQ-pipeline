// The append-only verifier run store: parse/validate a committed run, refuse an
// overwrite, and refuse a store that mixes samples identities. Everything here
// is filesystem-only; no model call, no key.

import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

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
import {
  VERIFIER_DECIDER_PROMPT_VERSION,
  VERIFIER_PROMPT_HISTORY,
  VERIFIER_PROMPT_VERSION,
  verifierPromptVersion,
  type VerifierRun,
} from './verifier.js'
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
      const stored = storedRun(repo.root, 'google-gemini-3-8-flash')
      expect(stored.arm).toBe('production-gemini')
      // Issue #93: the version is part of the written artifact, not resolved
      // by the reader from the hash.
      expect(stored.prompt.version).toBe(VERIFIER_PROMPT_VERSION)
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
      run.prompt = { id: 'copied.prompt', hash: 'sha256:deadbeef', version: 1 }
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
      run.prompt = { id: v1.id, hash: v1.hash, version: 1 }
      expect(() => parseVerifierRunFile(run, 'run.json')).not.toThrow()
      // An unknown hash for the same id is still refused.
      run.prompt = { id: v1.id, hash: 'sha256:deadbeef', version: 1 }
      expect(() => parseVerifierRunFile(run, 'run.json')).toThrow(/not a known/)
    } finally {
      repo.cleanup()
    }
  })

  it('refuses a run relabelled between two known prompt identities (issue #93)', () => {
    const repo = makeVerifierRepo()
    try {
      const v1 = VERIFIER_PROMPT_HISTORY.find(
        (entry) => entry.arm === 'production-gemini' && entry.version === 1
      )!
      const v2 = VERIFIER_PROMPT_HISTORY.find(
        (entry) => entry.arm === 'production-gemini' && entry.version === 2
      )!
      const run = verifierRunFixture({ samples: repo.samples })

      // BOTH halves are legitimate history entries — hash v1, version v2 —
      // which is exactly the relabel the hash alone could not tell apart. The
      // store must name the pair and refuse the file.
      run.prompt = { id: v1.id, hash: v1.hash, version: 2 }
      expect(() => parseVerifierRunFile(run, 'run.json')).toThrow(
        new RegExp(
          `records the production-gemini prompt ${v1.hash} as v2, but the registry holds ` +
            `production-gemini ${v1.hash} as v1`,
          'u'
        )
      )

      // The mirror: the current hash under the historical version is refused.
      run.prompt = { id: v2.id, hash: v2.hash, version: 1 }
      expect(() => parseVerifierRunFile(run, 'run.json')).toThrow(
        new RegExp(`as v1, but the registry holds production-gemini ${v2.hash} as v2`, 'u')
      )

      // The same hash under its OWN version stays accepted (v1 is committed
      // evidence; the store keeps historical runs readable, never relabels).
      run.prompt = { id: v1.id, hash: v1.hash, version: 1 }
      expect(() => parseVerifierRunFile(run, 'run.json')).not.toThrow()
    } finally {
      repo.cleanup()
    }
  })

  it('loads a pre-#93 file and backfills its version from the registry', () => {
    const repo = makeVerifierRepo()
    try {
      for (const arm of ['production-gemini', 'decider'] as const) {
        const run = verifierRunFixture({ samples: repo.samples, arm })
        const legacy = JSON.parse(stableJson(run)) as { prompt: { version?: number } }
        delete legacy.prompt.version
        writeJsonAtomic(verifierRunFile(repo.root, run.modelSlug), legacy)
      }
      // Nothing rewrote the committed evidence: the files on disk still carry
      // no version, and the loader supplies it from the registry.
      for (const slug of ['google-gemini-3-8-flash', 'perplexity-pplx-decider-v1-2']) {
        expect(
          readJson<{ prompt: { version?: number } }>(verifierRunFile(repo.root, slug)).prompt
            .version
        ).toBeUndefined()
      }
      const loaded = listVerifierRuns(repo.root)
      expect(loaded).toHaveLength(2)
      const byArm = new Map(loaded.map((run) => [run.arm, run]))
      expect(byArm.get('production-gemini')!.prompt.version).toBe(VERIFIER_PROMPT_VERSION)
      expect(byArm.get('decider')!.prompt.version).toBe(VERIFIER_DECIDER_PROMPT_VERSION)
    } finally {
      repo.cleanup()
    }
  })

  it('still loads the committed verifier runs (issue #93 backwards compatibility)', () => {
    // The evidence in benchmarks/verifier/runs/ predates the header field. CI's
    // report freshness and `bench.sh status` read it through this same parser,
    // so the committed files must keep loading — with the version the registry
    // holds for their hash, not the current version.
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')
    const runs = listVerifierRuns(repoRoot)
    expect(runs.length).toBeGreaterThan(0)
    for (const run of runs) {
      // The version is the one the registry pins for that arm + hash — never
      // today's version.
      expect(run.prompt.version).toBe(verifierPromptVersion(run.arm, run.prompt))
    }
    // The committed gemini run is the pre-#80 v1 evidence; backfilling it to
    // today's v2 would silently re-label what that run measured. A deliberate
    // re-run that replaces it at v2 must update this line.
    const gemini = runs.find((run) => run.arm === 'production-gemini')
    expect(gemini?.prompt.version).toBe(1)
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
