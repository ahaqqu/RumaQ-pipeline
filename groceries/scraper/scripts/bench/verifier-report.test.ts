// The verifier report: agreement maths, the disagreement list, the cost per
// 1,000 pairs, the recommendation rule and the "agreement, not accuracy"
// caveat. All runs are fixtures built from the frozen sample.

import { describe, expect, it } from 'vite-plus/test'

import { buildVerifierReport } from './verifier-report.js'
import { renderVerifierReport } from './verifier-report-render.js'
import type { VerifierProbe } from './verifier-samples.js'
import { makeVerifierRepo, verifierRunFixture } from './verifier-test-helpers.js'

function twoArms(): {
  report: ReturnType<typeof buildVerifierReport>
  cleanup: () => void
} {
  const repo = makeVerifierRepo()
  const gemini = verifierRunFixture({
    samples: repo.samples,
    verdicts: { p001: 'yes', p002: 'yes', p003: 'yes', p004: 'no' },
  })
  const decider = verifierRunFixture({
    samples: repo.samples,
    arm: 'decider',
    verdicts: { p001: 'no', p002: 'yes', p003: 'yes', p004: 'yes' },
  })
  const report = buildVerifierReport({ samples: repo.samples, runs: [gemini, decider], probes: [] })
  return { report, cleanup: repo.cleanup }
}

describe('verifier report agreement and disagreements', () => {
  it('splits identity pairs from self-pair controls and names every disagreement', () => {
    const { report, cleanup } = twoArms()
    try {
      expect(report.agreement.identity).toMatchObject({
        set: 'identity',
        total: 2,
        comparable: 2,
        agreed: 1,
        rate: 0.5,
        missing: 0,
      })
      expect(report.agreement.self).toMatchObject({
        set: 'self',
        total: 2,
        comparable: 2,
        agreed: 1,
      })
      expect(report.agreement.all).toMatchObject({ total: 4, comparable: 4, agreed: 2 })
      // p001 yes/no, p002 yes/yes → one off-diagonal; the self-pairs are not
      // part of the identity cross-tab.
      expect(report.agreement.identity.matrix).toEqual({
        yesYes: 1,
        yesNo: 1,
        noYes: 0,
        noNo: 0,
      })
      // 1/2 has a wide Wilson interval: the report never prints the rate alone.
      expect(report.agreement.identity.interval).not.toBeNull()
      expect(report.agreement.identity.interval!.low).toBeCloseTo(0.0945, 3)
      expect(report.agreement.identity.interval!.high).toBeCloseTo(0.9055, 3)
      expect(report.agreement.self.interval!.low).toBeCloseTo(0.0945, 3)
      expect(report.agreement.self.matrix).toEqual({ yesYes: 1, yesNo: 0, noYes: 1, noNo: 0 })
      expect(report.identityDisagreements).toHaveLength(1)
      expect(report.selfDisagreements).toHaveLength(1)
      const identity = report.identityDisagreements[0]!
      expect(identity.pairId).toBe('p001')
      expect(identity.itemName).toBe('SEDAAP Kecap Manis Pouch 250g')
      expect(identity.entryName).toBe('Sedaap Kecap Manis Pouch 1 kg')
      expect(identity.selfPair).toBe(false)
      expect(identity.itemUnit).toBe('250g')
      // The fixture's entry has no unit column; the report says so rather than
      // inventing one from the name.
      expect(identity.entryUnit).toBeNull()
      expect(identity.itemPrice).toBe(6700)
      expect(identity.entryPrice).toBe(21900)
      expect(identity.verdicts).toEqual([
        { arm: 'production-gemini', model: 'google/gemini-3.8-flash', verdict: 'yes' },
        { arm: 'decider', model: 'perplexity/pplx-decider-v1.2', verdict: 'no' },
      ])
      const control = report.selfDisagreements[0]!
      expect(control.pairId).toBe('p004')
      expect(control.verdicts.map((entry) => entry.verdict)).toEqual(['no', 'yes'])
    } finally {
      cleanup()
    }
  })

  it('reports cost per 1,000 pairs and p50/p95 from measured usage', () => {
    const { report, cleanup } = twoArms()
    try {
      for (const arm of report.arms) {
        expect(arm.cost).toBeCloseTo(0.002, 10)
        expect(arm.costPer1000Pairs).toBeCloseTo(0.5, 10)
        expect(arm.costPer1000Identity).toBeCloseTo(0.5, 10)
        expect(arm.p50).toBe(500)
        expect(arm.p95).toBe(500)
        expect(arm.coverage).toBe(1)
      }
      expect(report.arms.map((arm) => arm.arm)).toEqual(['production-gemini', 'decider'])
    } finally {
      cleanup()
    }
  })

  it('recommends labels first when the arms disagree, and says why', () => {
    const { report, cleanup } = twoArms()
    try {
      expect(report.recommendation.choice).toBe('needs-labels-first')
      expect(report.recommendation.headline).toContain('Needs labels first')
      const reasons = report.recommendation.reasons.join('\n')
      expect(reasons).toContain('comparable on 2, agree on 1')
      expect(reasons).toContain('ZERO human labels')
      expect(reasons).toContain('1 identity pair(s) disagree')
    } finally {
      cleanup()
    }
  })

  it('recommends keeping the incumbent when every comparable identity pair agrees', () => {
    const repo = makeVerifierRepo()
    try {
      const gemini = verifierRunFixture({ samples: repo.samples })
      const decider = verifierRunFixture({ samples: repo.samples, arm: 'decider' })
      const report = buildVerifierReport({
        samples: repo.samples,
        runs: [gemini, decider],
        probes: [],
      })
      expect(report.recommendation.choice).toBe('keep')
      expect(report.recommendation.headline).toContain('Keep google/gemini-3.8-flash')
      expect(report.identityDisagreements).toHaveLength(0)
    } finally {
      repo.cleanup()
    }
  })

  it('treats a failed call as a missing observation, not a disagreement', () => {
    const repo = makeVerifierRepo()
    try {
      const gemini = verifierRunFixture({
        samples: repo.samples,
        verdicts: { p001: 'yes', p002: 'yes', p003: 'yes', p004: 'yes' },
      })
      const decider = verifierRunFixture({
        samples: repo.samples,
        arm: 'decider',
        verdicts: { p001: 'no', p002: 'fail', p003: 'yes', p004: 'yes' },
      })
      const report = buildVerifierReport({
        samples: repo.samples,
        runs: [gemini, decider],
        probes: [],
      })
      expect(report.agreement.identity).toMatchObject({
        total: 2,
        comparable: 1,
        agreed: 0,
        missing: 1,
      })
      expect(report.identityDisagreements.map((entry) => entry.pairId)).toEqual(['p001'])
      expect(report.labels.unresolvedPairs).toBe(0)
    } finally {
      repo.cleanup()
    }
  })

  it('treats an unparseable reply as missing, never as agreement or disagreement', () => {
    const repo = makeVerifierRepo()
    try {
      const gemini = verifierRunFixture({
        samples: repo.samples,
        verdicts: { p001: 'yes', p002: 'unresolved', p003: 'yes', p004: 'no' },
      })
      const decider = verifierRunFixture({
        samples: repo.samples,
        arm: 'decider',
        verdicts: { p001: 'yes', p002: 'unresolved', p003: 'yes', p004: 'yes' },
      })
      const report = buildVerifierReport({
        samples: repo.samples,
        runs: [gemini, decider],
        probes: [],
      })
      // p002 is unparseable on both sides: two non-answers are not an agreement.
      expect(report.agreement.identity).toMatchObject({
        total: 2,
        comparable: 1,
        agreed: 1,
        missing: 1,
      })
      expect(report.agreement.identity.matrix).toEqual({
        yesYes: 1,
        yesNo: 0,
        noYes: 0,
        noNo: 0,
      })
      // An unparseable reply is not a "no" either, so it cannot be a disagreement.
      expect(report.identityDisagreements).toHaveLength(0)
      expect(report.labels.unresolvedPairs).toBe(1)
    } finally {
      repo.cleanup()
    }
  })

  it('does not count `unresolved` against `no` as a disagreement', () => {
    const repo = makeVerifierRepo()
    try {
      const gemini = verifierRunFixture({
        samples: repo.samples,
        verdicts: { p001: 'unresolved', p002: 'yes', p003: 'yes', p004: 'yes' },
      })
      const decider = verifierRunFixture({
        samples: repo.samples,
        arm: 'decider',
        verdicts: { p001: 'no', p002: 'yes', p003: 'yes', p004: 'yes' },
      })
      const report = buildVerifierReport({
        samples: repo.samples,
        runs: [gemini, decider],
        probes: [],
      })
      expect(report.agreement.identity).toMatchObject({ comparable: 1, agreed: 1, missing: 1 })
      expect(report.identityDisagreements).toHaveLength(0)
    } finally {
      repo.cleanup()
    }
  })

  it('refuses a run produced against another sample', () => {
    const repo = makeVerifierRepo()
    try {
      const gemini = verifierRunFixture({ samples: repo.samples })
      gemini.samples = { version: 1, manifestHash: 'b'.repeat(64) }
      expect(() =>
        buildVerifierReport({ samples: repo.samples, runs: [gemini], probes: [] })
      ).toThrow(/was produced at samples v1/)
      const wrongSplit = verifierRunFixture({ samples: repo.samples })
      wrongSplit.pairs = { total: 4, identity: 1, self: 3 }
      expect(() =>
        buildVerifierReport({ samples: repo.samples, runs: [wrongSplit], probes: [] })
      ).toThrow(/not from this sample/)
    } finally {
      repo.cleanup()
    }
  })

  it('refuses a run that holds a pair the frozen sample does not', () => {
    const repo = makeVerifierRepo()
    try {
      const gemini = verifierRunFixture({ samples: repo.samples })
      gemini.records[0]!.id = 'p999'
      expect(() =>
        buildVerifierReport({ samples: repo.samples, runs: [gemini], probes: [] })
      ).toThrow(/holds pair "p999" that the committed sample does not/)
    } finally {
      repo.cleanup()
    }
  })
})

describe('verifier report rendering', () => {
  it('is deterministic and prints the caveat, both arms and every disagreement', () => {
    const { report, cleanup } = twoArms()
    try {
      const first = renderVerifierReport(report)
      const second = renderVerifierReport(report)
      expect(second).toBe(first)
      expect(first).toContain('# Verifier shadow report')
      expect(first).toContain('Agreement, not accuracy')
      expect(first).toContain('match_review_items` holds 4 pending / 0 decided')
      expect(first).toContain('**Needs labels first. The arms disagree')
      expect(first).toContain('SEDAAP Kecap Manis Pouch 250g (Rp 6.700, 250g) — yogya')
      expect(first).toContain(
        'Sedaap Kecap Manis Pouch 1 kg (Rp 21.900, unit not captured) — alfamart'
      )
      expect(first).toContain('Rate (95% Wilson interval)')
      expect(first).toContain('50.0% (9.5–90.5%)')
      expect(first).toContain('**Sample size.** The identity set is 2 pairs.')
      expect(first).toContain('95% Wilson interval of 9.5–90.5%')
      // The rate column is agreement, never accuracy: the only "accuracy" the
      // document may print is the caveat that disclaims it.
      expect(first).not.toContain('Identity accuracy')
      expect(first).not.toContain('| Accuracy |')
      expect(first).not.toContain('Accuracy (')
      expect(first).toContain('Cross-tab over the comparable identity pairs')
      expect(first).toContain('| `production-gemini` yes | 1 | 1 |')
      expect(first).toContain('| `production-gemini` no | 0 | 0 |')
      expect(first).toContain('| 1 |')
      expect(first).toContain('In all 1 split(s) the "no" comes from `production-gemini`')
      expect(first).toContain('price-anchoring signal in the production prompt')
      expect(first).toContain('| `production-gemini` | `google/gemini-3.8-flash` |')
      expect(first).toContain('| `decider` | `perplexity/pplx-decider-v1.2` |')
      expect(first).toContain('Cost / 1,000 identity pairs')
      expect(first).toContain('What would settle the disagreement set')
      expect(first).toContain('$0.00 of model spend')
      expect(first).toContain('FROM match_review_items')
      expect(first).toContain("WHERE status = 'pending'")
      expect(first).toContain('The first label batch is the 1 identity pair(s) in the table above')
    } finally {
      cleanup()
    }
  })

  it('prints the identity/self-pair split and the zero-label counts', () => {
    const { report, cleanup } = twoArms()
    try {
      const markdown = renderVerifierReport(report)
      expect(markdown).toContain('**2** identity pairs (item key ≠ entry key)')
      expect(markdown).toContain('**2** self-pair controls')
      expect(markdown).toContain('**Labels: 0 decided rows.**')
      expect(markdown).toContain('review_ai_verdicts` holds 10 model-produced row(s)')
      expect(markdown).toContain('price_ratio 2, taxonomy 2')
    } finally {
      cleanup()
    }
  })

  it('renders the question-shape probe evidence', () => {
    const repo = makeVerifierRepo()
    try {
      const probes: VerifierProbe[] = [
        {
          type: 'question-shape',
          kind: 'decider-question',
          probedAt: '2026-01-01T00:00:00.000Z',
          model: 'perplexity/pplx-decider-v1.2',
          resolvedModel: 'perplexity/pplx-decider-v1.2-20261016',
          costUsd: 0.0000026,
          calls: 2,
          attempts: [
            {
              questionType: 'single_choice',
              httpStatus: 400,
              accepted: false,
              error: "Invalid discriminator value. Expected 'noul' | 'choice' | 'score' | 'box'",
              rawResponse: null,
            },
            {
              questionType: 'choice',
              httpStatus: 200,
              accepted: true,
              error: null,
              rawResponse: '{"answers":{}}',
            },
          ],
        },
      ]
      const gemini = verifierRunFixture({ samples: repo.samples })
      const decider = verifierRunFixture({ samples: repo.samples, arm: 'decider' })
      const report = buildVerifierReport({
        samples: repo.samples,
        runs: [gemini, decider],
        probes,
      })
      const markdown = renderVerifierReport(report)
      expect(markdown).toContain('## Question-shape probe')
      expect(markdown).toContain('`single_choice` | 400 | no')
      expect(markdown).toContain('`choice` | 200 | yes')
      // "the two criteria below" must actually be below.
      expect(markdown).toContain('| Slug | Criterion |')
      expect(markdown).toContain('| `sama` | Same brand, same variant, and the same')
      expect(markdown).toContain('| `beda` | Different brand, different variant')
      expect(markdown).toContain('`bench.verifier.sama_question`')
    } finally {
      repo.cleanup()
    }
  })

  it('renders a loud no-run state instead of an empty table', () => {
    const repo = makeVerifierRepo()
    try {
      const report = buildVerifierReport({ samples: repo.samples, runs: [], probes: [] })
      const markdown = renderVerifierReport(report)
      expect(markdown).toContain('Runs: **none committed**')
      expect(markdown).toContain('No verifier run is committed.')
      expect(report.recommendation.choice).toBe('needs-labels-first')
      expect(report.recommendation.headline).toContain('No identity pair was answered by every arm')
      // A no-run report has nothing to recommend: it prints the command block,
      // not a recommendation section built from missing evidence.
      expect(markdown).not.toContain('## Recommendation')
    } finally {
      repo.cleanup()
    }
  })
})
