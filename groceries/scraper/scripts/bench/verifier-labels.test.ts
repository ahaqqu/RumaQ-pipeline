// The committed owner-label loader: pin validation, verdict validation,
// identity coverage and the `--labels` override. Every refusal is exercised
// against a real frozen sample fixture, so a label file cannot be scored
// against the wrong sample bytes or a partial identity set.

import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { describe, expect, it } from 'vite-plus/test'

import { loadVerifierLabels, parseVerifierLabelSet, verifierLabelMap } from './verifier-labels.js'
import { makeVerifierRepo, writeVerifierLabels } from './verifier-test-helpers.js'
import { VERIFIER_LABELS_DIR, type VerifierSamples } from './verifier-samples.js'

/** A valid label body for the fixture sample (2 identity pairs). */
function labelBody(samples: VerifierSamples) {
  return {
    sample: 'benchmarks/verifier/samples/pairs.json',
    sampleManifestSha256: `sha256:${samples.pairsHash}`,
    decidedBy: 'owner',
    decidedAt: '2026-11-11',
    identityPairs: 2,
    labels: [
      { id: 'p001', verdict: 'different', note: '250 g vs 1 kg' },
      { id: 'p002', verdict: 'same', note: null },
    ],
    notes: 'fixture',
  }
}

describe('verifier labels loading', () => {
  it('defaults to the newest file and exposes the labels by pair id', () => {
    const repo = makeVerifierRepo()
    try {
      writeVerifierLabels(repo.root, repo.samples, {
        fileName: '2026-01-01.json',
        verdicts: { p001: 'same', p002: 'same' },
      })
      const newest = writeVerifierLabels(repo.root, repo.samples, {
        fileName: '2026-11-11.json',
        verdicts: { p001: 'different', p002: 'same' },
      })
      const labels = loadVerifierLabels(repo.root, repo.samples)
      expect(labels).not.toBeNull()
      expect(labels!.file).toBe('labels/2026-11-11.json')
      expect(labels!.decidedBy).toBe('owner')
      expect(labels!.decidedAt).toBe('2026-01-01')
      expect(labels!.sampleManifestSha256).toBe(`sha256:${repo.samples.pairsHash}`)
      expect(verifierLabelMap(labels!).get('p001')).toMatchObject({
        verdict: 'different',
        note: null,
      })
      expect(path.basename(newest)).toBe('2026-11-11.json')
    } finally {
      repo.cleanup()
    }
  })

  it('returns null when no label file exists', () => {
    const repo = makeVerifierRepo()
    try {
      expect(loadVerifierLabels(repo.root, repo.samples)).toBeNull()
    } finally {
      repo.cleanup()
    }
  })

  it('loads an explicit --labels file instead of the default', () => {
    const repo = makeVerifierRepo()
    try {
      const defaultFile = writeVerifierLabels(repo.root, repo.samples, {
        fileName: '2026-01-01.json',
        verdicts: { p001: 'same', p002: 'same' },
      })
      const override = path.join(repo.root, 'custom-labels.json')
      writeFileSync(override, readFileSync(defaultFile, 'utf8'))
      // Make the override distinguishable from the default's content.
      const body = JSON.parse(readFileSync(override, 'utf8')) as {
        labels: Array<{ id: string; verdict: string }>
      }
      body.labels[0]!.verdict = 'different'
      writeFileSync(override, JSON.stringify(body))
      const labels = loadVerifierLabels(repo.root, repo.samples, { file: override })
      expect(labels).not.toBeNull()
      expect(labels!.file).toBe('custom-labels.json')
      expect(verifierLabelMap(labels!).get('p001')!.verdict).toBe('different')
    } finally {
      repo.cleanup()
    }
  })

  it('refuses an explicit --labels file that does not exist', () => {
    const repo = makeVerifierRepo()
    try {
      expect(() => loadVerifierLabels(repo.root, repo.samples, { file: 'nope.json' })).toThrow(
        /does not exist/
      )
    } finally {
      repo.cleanup()
    }
  })

  it('refuses a file pinned to another sample', () => {
    const repo = makeVerifierRepo()
    try {
      const raw = labelBody(repo.samples)
      raw.sampleManifestSha256 = `sha256:${'a'.repeat(64)}`
      expect(() => parseVerifierLabelSet(raw, 'labels/x.json', repo.samples)).toThrow(
        /pins sha256:a{64}, but the frozen sample/
      )
    } finally {
      repo.cleanup()
    }
  })

  it('accepts the version.json manifest hash as a pin too (it pins the pairs transitively)', () => {
    const repo = makeVerifierRepo()
    try {
      const raw = labelBody(repo.samples)
      raw.sampleManifestSha256 = `sha256:${repo.samples.manifestHash}`
      expect(() => parseVerifierLabelSet(raw, 'labels/x.json', repo.samples)).not.toThrow()
    } finally {
      repo.cleanup()
    }
  })

  it('refuses a verdict outside same|different', () => {
    const repo = makeVerifierRepo()
    try {
      const raw = labelBody(repo.samples)
      raw.labels[0]!.verdict = 'maybe'
      expect(() => parseVerifierLabelSet(raw, 'labels/x.json', repo.samples)).toThrow(
        /verdict must be "same" or "different", got "maybe"/
      )
    } finally {
      repo.cleanup()
    }
  })

  it('refuses a label for a pair the sample does not hold', () => {
    const repo = makeVerifierRepo()
    try {
      const raw = labelBody(repo.samples)
      raw.labels[0]!.id = 'p999'
      expect(() => parseVerifierLabelSet(raw, 'labels/x.json', repo.samples)).toThrow(
        /labels pair "p999", which the frozen sample does not hold/
      )
    } finally {
      repo.cleanup()
    }
  })

  it('refuses a label for a self-pair control', () => {
    const repo = makeVerifierRepo()
    try {
      const raw = labelBody(repo.samples)
      raw.labels[1]!.id = 'p003'
      expect(() => parseVerifierLabelSet(raw, 'labels/x.json', repo.samples)).toThrow(
        /self-pair control/
      )
    } finally {
      repo.cleanup()
    }
  })

  it('refuses a missing identity label (a partial file is not a smaller sample)', () => {
    const repo = makeVerifierRepo()
    try {
      const raw = labelBody(repo.samples)
      raw.identityPairs = 1
      raw.labels = [raw.labels[0]!]
      expect(() => parseVerifierLabelSet(raw, 'labels/x.json', repo.samples)).toThrow(
        /declares 1 identity pair\(s\), but the frozen sample holds 2/
      )
      const incomplete = labelBody(repo.samples)
      incomplete.labels = [incomplete.labels[0]!]
      expect(() => parseVerifierLabelSet(incomplete, 'labels/x.json', repo.samples)).toThrow(
        /holds 1 label\(s\) but declares 2 identity pair/
      )
    } finally {
      repo.cleanup()
    }
  })

  it('refuses a duplicate pair id', () => {
    const repo = makeVerifierRepo()
    try {
      const raw = labelBody(repo.samples)
      raw.labels[1] = { ...raw.labels[0]! }
      expect(() => parseVerifierLabelSet(raw, 'labels/x.json', repo.samples)).toThrow(
        /labels pair "p001" more than once/
      )
    } finally {
      repo.cleanup()
    }
  })

  it('refuses a malformed pin and a non-object file', () => {
    const repo = makeVerifierRepo()
    try {
      const raw = labelBody(repo.samples)
      raw.sampleManifestSha256 = 'a4a2dcc3'
      expect(() => parseVerifierLabelSet(raw, 'labels/x.json', repo.samples)).toThrow(
        /sampleManifestSha256 must be "sha256:" \+ 64 lowercase hex/
      )
      expect(() => parseVerifierLabelSet([], 'labels/x.json', repo.samples)).toThrow(
        /must be a JSON object/
      )
    } finally {
      repo.cleanup()
    }
  })

  it('names the label directory in the missing-directory case', () => {
    const repo = makeVerifierRepo()
    try {
      expect(VERIFIER_LABELS_DIR).toBe('benchmarks/verifier/labels')
      expect(loadVerifierLabels(repo.root, repo.samples)).toBeNull()
    } finally {
      repo.cleanup()
    }
  })
})
