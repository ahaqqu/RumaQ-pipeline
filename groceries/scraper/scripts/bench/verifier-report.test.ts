// The verifier report: agreement maths, the disagreement list, the cost per
// 1,000 pairs, the recommendation rule and the "agreement, not accuracy"
// caveat. All runs are fixtures built from the frozen sample.

import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vite-plus/test'

import { loadVerifierLabels } from './verifier-labels.js'
import { loadPriceAnchoringProbe } from './verifier-probe.js'
import {
  buildVerifierReport,
  loadVerifierReport,
  type VerifierProbeVerdictInput,
} from './verifier-report.js'
import { priceProbeInput } from './verifier-accuracy.js'
import { renderVerifierReport } from './verifier-report-render.js'
import { loadVerifierProbes, loadVerifierSamples, type VerifierProbe } from './verifier-samples.js'
import {
  makeVerifierRepo,
  verifierRunFixture,
  writeVerifierLabels,
} from './verifier-test-helpers.js'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')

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

/** The two-arm fixture with the owner labels for its two identity pairs. */
function labelledProbeFixture(): {
  repo: ReturnType<typeof makeVerifierRepo>
  samples: ReturnType<typeof makeVerifierRepo>['samples']
  build: (priceProbe: VerifierProbeVerdictInput | null) => ReturnType<typeof buildVerifierReport>
} {
  const repo = makeVerifierRepo()
  writeVerifierLabels(repo.root, repo.samples, {
    verdicts: { p001: 'different', p002: 'same' },
  })
  const labels = loadVerifierLabels(repo.root, repo.samples)
  if (labels === null) throw new Error('fixture labels were not written')
  const gemini = verifierRunFixture({
    samples: repo.samples,
    verdicts: { p001: 'yes', p002: 'yes', p003: 'yes', p004: 'no' },
  })
  const decider = verifierRunFixture({
    samples: repo.samples,
    arm: 'decider',
    verdicts: { p001: 'no', p002: 'yes', p003: 'yes', p004: 'yes' },
  })
  return {
    repo,
    samples: repo.samples,
    build: (priceProbe) =>
      buildVerifierReport({
        samples: repo.samples,
        runs: [gemini, decider],
        probes: [],
        labels,
        priceProbe,
      }),
  }
}

function labelledReport(): {
  report: ReturnType<typeof buildVerifierReport>
  repo: ReturnType<typeof makeVerifierRepo>
} {
  const fixture = labelledProbeFixture()
  return { repo: fixture.repo, report: fixture.build(null) }
}

function probeVerdicts(
  samples: ReturnType<typeof makeVerifierRepo>['samples'],
  verdicts: Record<string, 'yes' | 'no'>
): VerifierProbeVerdictInput {
  return {
    file: 'probes/2026-01-01-price-anchoring.json',
    probedAt: '2026-01-01T00:00:00.000Z',
    model: 'google/gemini-3.8-flash',
    resolvedModel: 'google/gemini-3.8-flash',
    variant: 'price-instructed',
    completed: true,
    samples: { manifestHash: samples.manifestHash, pairsHash: samples.pairsHash },
    records: samples.pairs.map((pair) => ({
      id: pair.id,
      ok: true,
      verdict: verdicts[pair.id] ?? 'no',
    })),
  }
}

describe('verifier report accuracy against owner labels', () => {
  it('scores identity pairs from the file and self-pairs as same by construction', () => {
    const { report, repo } = labelledReport()
    try {
      expect(report.accuracy).not.toBeNull()
      const accuracy = report.accuracy!
      expect(accuracy.labels).toMatchObject({
        file: 'labels/2026-01-01.json',
        decidedBy: 'owner',
        same: 1,
        different: 1,
      })
      const gemini = accuracy.arms.find((arm) => arm.arm === 'production-gemini')!
      const decider = accuracy.arms.find((arm) => arm.arm === 'decider')!
      expect(gemini.identity).toMatchObject({
        total: 2,
        scored: 2,
        correct: 1,
        incorrect: 1,
        unresolved: 0,
        rate: 0.5,
      })
      expect(gemini.self).toMatchObject({ total: 2, scored: 2, correct: 1, incorrect: 1 })
      expect(gemini.all).toMatchObject({ total: 4, scored: 4, correct: 2, incorrect: 2 })
      expect(decider.identity).toMatchObject({ correct: 2, incorrect: 0, rate: 1 })
      expect(decider.self).toMatchObject({ correct: 2, incorrect: 0 })
      expect(decider.all).toMatchObject({ correct: 4, incorrect: 0, rate: 1 })
      // 1/2 is printed with its interval, never alone.
      expect(gemini.identity.interval).not.toBeNull()
      expect(gemini.identity.interval!.low).toBeCloseTo(0.0945, 3)
      expect(gemini.identity.interval!.high).toBeCloseTo(0.9055, 3)
      expect(gemini.misses.map((miss) => [miss.pairId, miss.expected, miss.answer])).toEqual([
        ['p001', 'different', 'yes'],
        ['p004', 'same', 'no'],
      ])
      expect(decider.misses).toHaveLength(0)
    } finally {
      repo.cleanup()
    }
  })

  it('counts unresolved and failed calls separately, never as wrong', () => {
    const repo = makeVerifierRepo()
    try {
      writeVerifierLabels(repo.root, repo.samples, {
        verdicts: { p001: 'different', p002: 'same' },
      })
      const labels = loadVerifierLabels(repo.root, repo.samples)!
      const gemini = verifierRunFixture({
        samples: repo.samples,
        verdicts: { p001: 'yes', p002: 'unresolved', p003: 'yes', p004: 'yes' },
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
        labels,
      })
      const accuracy = report.accuracy!
      for (const arm of accuracy.arms) {
        expect(arm.identity).toMatchObject({ total: 2, scored: 1, unresolved: 1 })
        expect(arm.all).toMatchObject({ total: 4, scored: 3, unresolved: 1 })
      }
      // The no-answer pair is not a miss for either arm.
      expect(accuracy.arms.flatMap((arm) => arm.misses.map((miss) => miss.pairId))).toEqual([
        'p001',
      ])
      expect(report.labels.unresolvedPairs).toBe(1)
    } finally {
      repo.cleanup()
    }
  })

  it('turns the recommendation into the owner keep decision with revisit triggers', () => {
    const { report, repo } = labelledReport()
    try {
      expect(report.recommendation.choice).toBe('keep')
      expect(report.recommendation.headline).toContain(
        'Keep `production-gemini` on prompt v2 (owner decision, #88)'
      )
      const reasons = report.recommendation.reasons.join('\n')
      expect(reasons).toContain('owner labelled all 2 frozen identity pairs')
      expect(reasons).toContain('Scored yes=same / no=different')
      expect(reasons).toContain('committed owner labels, not `match_review_items` rows')
      expect(reasons).toContain('Decision: keep `production-gemini` on prompt v2')
      expect(reasons).not.toContain('ZERO human labels')
      expect(report.recommendation.revisitTriggers).toHaveLength(4)
      expect(report.recommendation.revisitTriggers.join('\n')).toContain('#108')
      expect(report.recommendation.revisitTriggers.join('\n')).toContain(
        'larger labelled identity sample'
      )
    } finally {
      repo.cleanup()
    }
  })

  it('renders the Accuracy section, the v1/v2 prompt note and the revisit triggers', () => {
    const repo = makeVerifierRepo()
    try {
      writeVerifierLabels(repo.root, repo.samples, {
        verdicts: { p001: 'different', p002: 'same' },
      })
      const labels = loadVerifierLabels(repo.root, repo.samples)!
      const gemini = verifierRunFixture({
        samples: repo.samples,
        verdicts: { p001: 'yes', p002: 'yes', p003: 'yes', p004: 'no' },
      })
      // The committed shadow run's shape: the run is v1, production ships v2.
      gemini.prompt = {
        id: 'ocr.verifier.ai_prompt_template',
        hash: `sha256:${'9'.repeat(64)}`,
        version: 1,
      }
      const decider = verifierRunFixture({
        samples: repo.samples,
        arm: 'decider',
        verdicts: { p001: 'no', p002: 'yes', p003: 'yes', p004: 'yes' },
      })
      const report = buildVerifierReport({
        samples: repo.samples,
        runs: [gemini, decider],
        probes: [],
        labels,
        priceProbe: probeVerdicts(repo.samples, {
          p001: 'no',
          p002: 'yes',
          p003: 'yes',
          p004: 'yes',
        }),
      })
      const markdown = renderVerifierReport(report)
      expect(markdown).toContain('## Accuracy')
      expect(markdown).toContain('| `production-gemini` | v1 | 1/2 (50.0%) | 1/2 (50.0%)')
      expect(markdown).toContain('| `decider` | v1 | 2/2 (100.0%) | 2/2 (100.0%)')
      expect(markdown).toContain('**The committed `production-gemini` run is prompt v1**')
      expect(markdown).toContain('production ships prompt v2')
      expect(markdown).toContain('**v2** (`price-instructed`, #80 probe)')
      expect(markdown).toContain('4/4 (100.0%)')
      expect(markdown).toContain('### Misses (2)')
      expect(markdown).toContain('p001 · SEDAAP Kecap Manis Pouch 250g')
      expect(markdown).toContain('| `production-gemini` | p004 ·')
      expect(markdown).toContain('### Revisit triggers')
      expect(markdown).toContain('When the astro missing-size fix (#108) lands')
      // The agreement section and the zero-DB-label honesty note stay.
      expect(markdown).toContain('## Agreement')
      expect(markdown).toContain('match_review_items` still holds 4 pending / 0 decided')
      expect(markdown).toContain('These are committed owner labels, not `match_review_items` rows')
      expect(markdown).not.toContain('What would settle the disagreement set')
    } finally {
      repo.cleanup()
    }
  })

  it('says the prompt is unmeasured when no complete #80 probe is committed', () => {
    const { report, repo } = labelledReport()
    try {
      expect(report.accuracy!.probe).toBeNull()
      const markdown = renderVerifierReport(report)
      expect(markdown).toContain('No complete #80 probe is committed')
      expect(markdown).not.toContain('**v2** (`price-instructed`, #80 probe)')
      expect(report.recommendation.reasons.join('\n')).toContain(
        'No complete #80 probe is committed'
      )
    } finally {
      repo.cleanup()
    }
  })

  it('does not invent a production run when only the decider is committed', () => {
    const repo = makeVerifierRepo()
    try {
      writeVerifierLabels(repo.root, repo.samples, {
        verdicts: { p001: 'different', p002: 'same' },
      })
      const labels = loadVerifierLabels(repo.root, repo.samples)!
      const decider = verifierRunFixture({
        samples: repo.samples,
        arm: 'decider',
        verdicts: { p001: 'no', p002: 'yes', p003: 'yes', p004: 'yes' },
      })
      const report = buildVerifierReport({
        samples: repo.samples,
        runs: [decider],
        probes: [],
        labels,
        priceProbe: null,
      })
      const reasons = report.recommendation.reasons.join('\n')
      expect(reasons).toContain('No committed `production-gemini` run is scored here')
      expect(reasons).not.toContain('vunknown')
      expect(reasons).not.toContain('The committed `production-gemini` run is prompt')
    } finally {
      repo.cleanup()
    }
  })

  it('scores the committed owner labels, both arms and the #80 v2 probe (committed evidence)', () => {
    const samples = loadVerifierSamples(repoRoot)
    const report = loadVerifierReport(repoRoot, samples, loadVerifierProbes(repoRoot))
    expect(report.accuracy).not.toBeNull()
    const accuracy = report.accuracy!
    expect(accuracy.labels).toMatchObject({
      file: 'labels/2026-11-11.json',
      same: 1,
      different: 27,
    })
    const gemini = accuracy.arms.find((arm) => arm.arm === 'production-gemini')!
    const decider = accuracy.arms.find((arm) => arm.arm === 'decider')!
    expect(gemini.identity).toMatchObject({ total: 28, scored: 28, correct: 28, incorrect: 0 })
    expect(gemini.self).toMatchObject({ total: 316, correct: 310, incorrect: 6 })
    expect(gemini.all).toMatchObject({ total: 344, correct: 338, incorrect: 6 })
    expect(gemini.prompt.version).toBe(1)
    expect(gemini.misses.map((miss) => miss.pairId).sort()).toEqual([
      'p047',
      'p206',
      'p286',
      'p327',
      'p329',
      'p333',
    ])
    expect(decider.identity).toMatchObject({ correct: 27, incorrect: 1 })
    expect(decider.self).toMatchObject({ correct: 316, incorrect: 0 })
    expect(decider.all).toMatchObject({ correct: 343, incorrect: 1 })
    expect(decider.misses.map((miss) => miss.pairId)).toEqual(['p330'])
    expect(accuracy.probe).not.toBeNull()
    expect(accuracy.probe!.identity).toMatchObject({ total: 28, correct: 28, scored: 28 })
    expect(accuracy.probe!.self).toMatchObject({ total: 31, correct: 31, scored: 31 })
    expect(accuracy.probe!.all).toMatchObject({ total: 59, correct: 59, scored: 59 })
    expect(accuracy.probe!.misses).toHaveLength(0)
    expect(report.recommendation.choice).toBe('keep')
    expect(report.samples.pairsHash).toBe(samples.pairsHash)
    const committedMarkdown = renderVerifierReport(report)
    expect(committedMarkdown).toContain('59/59 (100.0%)')
    expect(committedMarkdown).toContain('pinned to the pairs `sha256:a4a2dcc3')
    expect(committedMarkdown).toContain('pairs `sha256:a4a2dcc3')
    expect(committedMarkdown).toContain('the other 285 frozen pairs were not re-measured')
    expect(committedMarkdown).not.toContain('removes exactly the errors')
    // The mapping from the committed artifact is what the report scored.
    const artifact = loadPriceAnchoringProbe(repoRoot)
    expect(artifact).not.toBeNull()
    const input = priceProbeInput(artifact!)
    expect(input).not.toBeNull()
    expect(input!.variant).toBe('price-instructed')
    expect(input!.completed).toBe(true)
    expect(input!.records).toHaveLength(59)
  })

  it('refuses a probe measured against other sample bytes', () => {
    const fixture = labelledProbeFixture()
    try {
      const probe = probeVerdicts(fixture.samples, {
        p001: 'no',
        p002: 'yes',
        p003: 'yes',
        p004: 'yes',
      })
      probe.samples = { manifestHash: 'f'.repeat(64), pairsHash: fixture.samples.pairsHash }
      expect(() => fixture.build(probe)).toThrow(/was measured against samples/)
    } finally {
      fixture.repo.cleanup()
    }
  })

  it('refuses a probe record for a pair the frozen sample does not hold', () => {
    const fixture = labelledProbeFixture()
    try {
      const probe = probeVerdicts(fixture.samples, {
        p001: 'no',
        p002: 'yes',
        p003: 'yes',
        p004: 'yes',
      })
      probe.records = [...probe.records, { id: 'p999', ok: true, verdict: 'yes' }]
      expect(() => fixture.build(probe)).toThrow(/holds pair "p999" that the committed sample/)
    } finally {
      fixture.repo.cleanup()
    }
  })

  it('refuses a probe that records the same pair twice', () => {
    const fixture = labelledProbeFixture()
    try {
      const probe = probeVerdicts(fixture.samples, {
        p001: 'no',
        p002: 'yes',
        p003: 'yes',
        p004: 'yes',
      })
      probe.records = [...probe.records, { ...probe.records[0]! }]
      expect(() => fixture.build(probe)).toThrow(/holds pair "p001" more than once/)
    } finally {
      fixture.repo.cleanup()
    }
  })

  it('does not score an incomplete probe', () => {
    const fixture = labelledProbeFixture()
    try {
      const probe = probeVerdicts(fixture.samples, {
        p001: 'no',
        p002: 'yes',
        p003: 'yes',
        p004: 'yes',
      })
      probe.completed = false
      expect(fixture.build(probe).accuracy!.probe).toBeNull()
    } finally {
      fixture.repo.cleanup()
    }
  })

  it('compares identity rates, not raw counts, when the denominators differ', () => {
    const repo = makeVerifierRepo()
    try {
      writeVerifierLabels(repo.root, repo.samples, {
        verdicts: { p001: 'different', p002: 'same' },
      })
      const labels = loadVerifierLabels(repo.root, repo.samples)!
      // The reviewer's shape: 1/2 vs 1/1. The decider's p002 is unresolved, so
      // its raw correct count and its rate point in different directions.
      const gemini = verifierRunFixture({
        samples: repo.samples,
        verdicts: { p001: 'no', p002: 'no', p003: 'yes', p004: 'yes' },
      })
      const decider = verifierRunFixture({
        samples: repo.samples,
        arm: 'decider',
        verdicts: { p001: 'no', p002: 'unresolved', p003: 'yes', p004: 'yes' },
      })
      const report = buildVerifierReport({
        samples: repo.samples,
        runs: [gemini, decider],
        probes: [],
        labels,
      })
      const accuracy = report.accuracy!
      const incumbent = accuracy.arms.find((arm) => arm.arm === 'production-gemini')!
      const challenger = accuracy.arms.find((arm) => arm.arm === 'decider')!
      expect(incumbent.identity).toMatchObject({
        scored: 2,
        correct: 1,
        unresolved: 0,
        rate: 0.5,
      })
      expect(challenger.identity).toMatchObject({
        scored: 1,
        correct: 1,
        unresolved: 1,
        rate: 1,
      })
      const headline = report.recommendation.headline
      expect(headline).toContain('50.0%')
      expect(headline).toContain('100.0%')
      expect(headline).toContain('different denominators')
      expect(headline).not.toContain('not behind')
      expect(headline).not.toContain('does not beat')
      const reasons = report.recommendation.reasons.join('\n')
      expect(reasons).toContain('different denominators: 2 vs 1 answered')
      expect(reasons).toContain('so this compares rates, not raw counts')
      expect(reasons).toContain('the decider leads the labelled identity rate')
      expect(reasons).not.toContain('does not beat')
    } finally {
      repo.cleanup()
    }
  })

  it('derives the prompt version from the run instead of assuming v1', () => {
    const repo = makeVerifierRepo()
    try {
      writeVerifierLabels(repo.root, repo.samples, {
        verdicts: { p001: 'different', p002: 'same' },
      })
      const labels = loadVerifierLabels(repo.root, repo.samples)!
      const gemini = verifierRunFixture({
        samples: repo.samples,
        verdicts: { p001: 'no', p002: 'yes', p003: 'yes', p004: 'yes' },
      })
      gemini.prompt = {
        id: 'ocr.verifier.ai_prompt_template',
        hash: `sha256:${'8'.repeat(64)}`,
        version: 2,
      }
      const decider = verifierRunFixture({
        samples: repo.samples,
        arm: 'decider',
        verdicts: { p001: 'no', p002: 'yes', p003: 'yes', p004: 'yes' },
      })
      const report = buildVerifierReport({
        samples: repo.samples,
        runs: [gemini, decider],
        probes: [],
        labels,
        priceProbe: probeVerdicts(repo.samples, {
          p001: 'no',
          p002: 'yes',
          p003: 'yes',
          p004: 'yes',
        }),
      })
      const markdown = renderVerifierReport(report)
      expect(markdown).toContain('**The committed `production-gemini` run is prompt v2**')
      expect(markdown).toContain('The run and the shipped prompt record the same version.')
      expect(markdown).not.toContain('run is prompt v1')
      expect(markdown).not.toContain('measured arm is prompt v1')
      expect(report.recommendation.reasons.join('\n')).not.toContain('prompt v1')
    } finally {
      repo.cleanup()
    }
  })

  it('does not claim every miss was fixed when a probe record failed', () => {
    const fixture = labelledProbeFixture()
    try {
      const probe = probeVerdicts(fixture.samples, {
        p001: 'no',
        p002: 'yes',
        p003: 'yes',
        p004: 'yes',
      })
      // p001 is the committed run's identity miss; a failed record is no
      // answer, so it must not be counted as the probe fixing that miss.
      probe.records = probe.records.map((record) =>
        record.id === 'p001' ? { id: 'p001', ok: false, verdict: null } : record
      )
      const report = fixture.build(probe)
      expect(report.accuracy!.probe!.all.unresolved).toBe(1)
      const markdown = renderVerifierReport(report)
      expect(markdown).not.toContain('answered every one correctly')
      expect(markdown).toContain('have no answered verdict')
      expect(report.recommendation.reasons.join('\n')).not.toContain('answered every one correctly')
    } finally {
      fixture.repo.cleanup()
    }
  })
})
