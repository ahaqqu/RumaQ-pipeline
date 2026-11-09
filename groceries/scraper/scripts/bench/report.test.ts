// Report math on tiny fixtures: per-model tables, reject breakdown, cost
// normalisation, p50, agreement (normalised-name row coverage + price,
// top-1), baseline selection, version mixing and byte-for-byte determinism.
// No network.

import { describe, expect, it } from 'vite-plus/test'

import { buildReport, embeddingCalibration, renderReport, THRESHOLD_SWEEP } from './report.js'
import { runSlug } from './store.js'
import {
  bumpSamples,
  embeddingRunFixture,
  emptyRejects,
  makeRepo,
  visionPage,
  visionRunFixture,
  writeRunFixture,
} from './test-helpers.js'
import type { VisionRun } from './types.js'

const MODEL_A = 'alpha/vision-model'
const MODEL_B = 'beta/vision-model'
const EMB_A = 'alpha/embedding-model'
const EMB_B = 'beta/embedding-model'

function visionFixture(model: string, overrides: Partial<VisionRun> = {}): VisionRun {
  const run: VisionRun = {
    ...visionRunFixture({
      model,
      pages: [
        visionPage({
          id: 'p01',
          validItems: [
            { name: 'Sabun Lifebuoy', price: 6500 },
            { name: 'Sabun Wangi', price: 5000 },
          ],
          rejects: emptyRejects({ banner_like: 1 }),
          usage: { promptTokens: 100, completionTokens: 20, cost: 0.001 },
          latencyMs: 100,
        }),
        visionPage({
          id: 'p02',
          validItems: [{ name: 'Beras', price: 10000 }],
          rejects: emptyRejects({ price_missing: 2 }),
          usage: { promptTokens: 100, completionTokens: 20, cost: 0.002 },
          latencyMs: 200,
        }),
      ],
      totals: {
        pages: 2,
        pagesOk: 2,
        parsedRows: 8,
        validRows: 3,
        invalidJson: 0,
        bannerRows: 1,
        rejects: emptyRejects({ banner_like: 1, price_missing: 2 }),
        usage: { promptTokens: 200, completionTokens: 40, cost: 0.003, costMissing: 1 },
        latencyMs: { p50: 150, max: 200 },
      },
    }),
    ...overrides,
  }
  // The file identity is derived, never hand-set: a reasoning override must
  // move the slug too, exactly as the writer does.
  const identity: VisionRun = { ...run, modelSlug: runSlug(run.model, run.reasoning) }
  return identity
}

function embeddingFixture(model: string) {
  return embeddingRunFixture({
    model,
    items: [
      {
        id: 'v001',
        entryId: 'entry-coklat',
        predictedEntryId: 'entry-coklat',
        top1Similarity: 1,
        trueSimilarity: 1,
        runnerUpSimilarity: 0.6,
        correct: true,
      },
      {
        id: 'v002',
        entryId: 'entry-beras',
        predictedEntryId: 'entry-sabun',
        top1Similarity: 0.4,
        trueSimilarity: 0.2,
        runnerUpSimilarity: 0.4,
        correct: false,
      },
    ],
    totals: {
      entries: 3,
      texts: 5,
      items: 2,
      correct: 1,
      recallAt1: 0.5,
      hardItems: 1,
      hardCorrect: 0,
      hardRecallAt1: 0,
      usage: { promptTokens: 50, completionTokens: 0, cost: 0.004, costMissing: 0 },
      latencyMs: { p50: 300, max: 300 },
    },
  })
}

describe('buildReport', () => {
  it('derives vision table numbers, cost normalisation and p50', () => {
    const repo = makeRepo()
    try {
      writeRunFixture(repo.root, 'vision', visionFixture(MODEL_A))
      const report = buildReport({ root: repo.root })
      const model = report.vision[0]!
      expect(model.model).toBe(MODEL_A)
      expect(model.calls).toBe(2)
      expect(model.callsOk).toBe(2)
      expect(model.validRows).toBe(3)
      expect(model.bannerRows).toBe(1)
      expect(model.invalidJson).toBe(0)
      expect(model.totalCost).toBeCloseTo(0.003, 12)
      expect(model.costMissing).toBe(1)
      expect(model.costPerPage).toBeCloseTo(0.0015, 12)
      expect(model.costPerThousandRows).toBeCloseTo(1, 12)
      expect(model.p50LatencyMs).toBe(150)
      expect(Object.values(model.rejects).reduce((sum, value) => sum + value, 0)).toBe(3)
    } finally {
      repo.cleanup()
    }
  })

  it('covers baseline rows by normalised pairing and prices only matched pairs', () => {
    const repo = makeRepo()
    try {
      writeRunFixture(repo.root, 'vision', visionFixture(MODEL_A))
      const modelB = visionFixture(MODEL_B)
      // Same p01; p02 names a different product → below the pairing threshold.
      modelB.pages[1] = visionPage({
        id: 'p02',
        validItems: [{ name: 'Beras Pandan', price: 10000 }],
      })
      writeRunFixture(repo.root, 'vision', modelB)

      const report = buildReport({ root: repo.root, baselineIds: [MODEL_A] })
      expect(report.visionBaseline?.model).toBe(MODEL_A)
      const pair = report.visionAgreements[0]!
      expect(pair.model).toBe(MODEL_B)
      expect(pair.pagesCompared).toBe(2)
      // Baseline rows on the compared pages: 2 on p01 (both paired) + 1 on
      // p02 (`Beras` vs `Beras Pandan` = 0.59, below 0.85 → unmatched).
      expect(pair.baselineRows).toBe(3)
      expect(pair.matchedRows).toBe(2)
      expect(pair.coverage).toBeCloseTo(2 / 3, 12)
      // The denominator is the matched pairs, not the baseline rows or the
      // union: both matched names carry the same price.
      expect(pair.priceMatches).toBe(2)
      expect(pair.priceAgreement).toBe(1)
      // B's `Beras Pandan` row has no baseline counterpart.
      expect(pair.modelRows).toBe(3)
      expect(pair.extraRows).toBe(1)
    } finally {
      repo.cleanup()
    }
  })

  it('flags a price disagreement on an otherwise matched name', () => {
    const repo = makeRepo()
    try {
      writeRunFixture(repo.root, 'vision', visionFixture(MODEL_A))
      const modelB = visionFixture(MODEL_B)
      modelB.pages = [
        visionPage({
          id: 'p01',
          validItems: [
            { name: 'Sabun Lifebuoy', price: 9999 },
            { name: 'Sabun Wangi', price: 5000 },
          ],
        }),
      ]
      writeRunFixture(repo.root, 'vision', modelB)
      const report = buildReport({ root: repo.root, baselineIds: [MODEL_A] })
      const pair = report.visionAgreements[0]!
      expect(pair.pagesCompared).toBe(1)
      // Only p01 exists in B's run, so only its two baseline rows count.
      expect(pair.baselineRows).toBe(2)
      expect(pair.matchedRows).toBe(2)
      expect(pair.priceMatches).toBe(1)
      expect(pair.priceAgreement).toBe(0.5)
      expect(pair.extraRows).toBe(0)
    } finally {
      repo.cleanup()
    }
  })

  it('treats a failed or unparseable page as a missing observation, not a disagreement', () => {
    const repo = makeRepo()
    try {
      writeRunFixture(repo.root, 'vision', visionFixture(MODEL_A))
      const modelB = visionFixture(MODEL_B, {
        pages: [
          // p01 agrees with A.
          visionPage({
            id: 'p01',
            validItems: [
              { name: 'Sabun Lifebuoy', price: 6500 },
              { name: 'Sabun Wangi', price: 5000 },
            ],
          }),
          // p02's call FAILED for B: no rows, no evidence either way.
          visionPage({ id: 'p02', ok: false, error: 'HTTP 500', validItems: [] }),
          // p03 came back as text with no JSON array.
          visionPage({ id: 'p03', invalidJson: true, parsedRows: 0, validItems: [] }),
        ],
        totals: {
          pages: 3,
          pagesOk: 2,
          parsedRows: 2,
          validRows: 2,
          invalidJson: 1,
          bannerRows: 0,
          rejects: emptyRejects(),
          usage: { promptTokens: 300, completionTokens: 40, cost: 0.004, costMissing: 1 },
          latencyMs: { p50: 100, max: 200 },
        },
      })
      writeRunFixture(repo.root, 'vision', modelB)

      const report = buildReport({ root: repo.root, baselineIds: [MODEL_A] })
      const pair = report.visionAgreements[0]!
      // Only p01 is comparable: the failure and the unparseable reply are
      // missing observations, so they must not enter the coverage denominator.
      expect(pair.pagesCompared).toBe(1)
      expect(pair.baselineRows).toBe(2)
      expect(pair.matchedRows).toBe(2)
      expect(pair.coverage).toBe(1)
      expect(pair.priceAgreement).toBe(1)
      expect(pair.extraRows).toBe(0)
      // ...they are reported in the model table instead, where they belong.
      expect(report.vision[1]!.callsOk).toBe(2)
      expect(report.vision[1]!.invalidJson).toBe(1)
      expect(report.vision[1]!.costMissing).toBe(1)
    } finally {
      repo.cleanup()
    }
  })

  it('divides cost per page by SUCCESSFUL pages, not attempts', () => {
    const repo = makeRepo()
    try {
      // 3 attempts, 2 billable: the failed call carries no cost and is only
      // counted in costMissing. cost/page must use the 2 pages that produced a
      // reply, so a flaky model does not look cheaper than it is.
      writeRunFixture(
        repo.root,
        'vision',
        visionFixture(MODEL_A, {
          pages: [
            visionPage({ id: 'p01', validItems: [{ name: 'Sabun', price: 1000 }] }),
            visionPage({ id: 'p02', ok: false, error: 'HTTP 500', validItems: [] }),
            visionPage({ id: 'p03', validItems: [{ name: 'Beras', price: 2000 }] }),
          ],
          totals: {
            pages: 3,
            pagesOk: 2,
            parsedRows: 2,
            validRows: 2,
            invalidJson: 0,
            bannerRows: 0,
            rejects: emptyRejects(),
            usage: { promptTokens: 300, completionTokens: 40, cost: 0.006, costMissing: 1 },
            latencyMs: { p50: 100, max: 300 },
          },
        })
      )
      const model = buildReport({ root: repo.root }).vision[0]!
      expect(model.calls).toBe(3)
      expect(model.callsOk).toBe(2)
      expect(model.costPerPage).toBeCloseTo(0.003, 12) // 0.006 / 2, not / 3
      expect(model.costPerThousandRows).toBeCloseTo(3, 12)
      expect(model.costMissing).toBe(1)
    } finally {
      repo.cleanup()
    }
  })

  it('derives embedding recall, hard recall, cost per 1,000 items and top-1 agreement', () => {
    const repo = makeRepo()
    try {
      writeRunFixture(repo.root, 'embedding', embeddingFixture(EMB_A))
      const modelB = embeddingFixture(EMB_B)
      modelB.items[1] = {
        id: 'v002',
        entryId: 'entry-beras',
        predictedEntryId: 'entry-coklat',
        top1Similarity: 0.6,
        trueSimilarity: 0.2,
        runnerUpSimilarity: 0.6,
        correct: false,
      }
      writeRunFixture(repo.root, 'embedding', modelB)

      const report = buildReport({ root: repo.root, baselineIds: [EMB_A] })
      const model = report.embedding[0]!
      expect(model.items).toBe(2)
      expect(model.recallAt1).toBe(0.5)
      expect(model.hardRecallAt1).toBe(0)
      expect(model.costPerThousandItems).toBeCloseTo(2, 12)
      expect(report.embeddingAgreements[0]!.itemsCompared).toBe(2)
      expect(report.embeddingAgreements[0]!.agreement).toBe(0.5)
    } finally {
      repo.cleanup()
    }
  })

  it('defaults each task baseline to its first run in file-name order', () => {
    const repo = makeRepo()
    try {
      writeRunFixture(repo.root, 'vision', visionFixture(MODEL_B))
      writeRunFixture(repo.root, 'vision', visionFixture(MODEL_A))
      const report = buildReport({ root: repo.root })
      expect(report.visionBaseline?.model).toBe(MODEL_A)
      expect(report.visionAgreements.map((pair) => pair.model)).toEqual([MODEL_B])
    } finally {
      repo.cleanup()
    }
  })

  it('applies a comma-separated baseline to the task each id belongs to', () => {
    const repo = makeRepo()
    try {
      writeRunFixture(repo.root, 'vision', visionFixture(MODEL_A))
      writeRunFixture(repo.root, 'vision', visionFixture(MODEL_B))
      writeRunFixture(repo.root, 'embedding', embeddingFixture(EMB_A))
      writeRunFixture(repo.root, 'embedding', embeddingFixture(EMB_B))
      const report = buildReport({
        root: repo.root,
        baselineIds: [MODEL_B, EMB_B],
      })
      expect(report.visionBaseline?.model).toBe(MODEL_B)
      expect(report.embeddingBaseline).toBe(EMB_B)
    } finally {
      repo.cleanup()
    }
  })

  it('lists the same model at different reasoning settings as separate rows', () => {
    const repo = makeRepo()
    try {
      writeRunFixture(repo.root, 'vision', visionFixture(MODEL_A))
      writeRunFixture(repo.root, 'vision', visionFixture(MODEL_A, { reasoning: { max_tokens: 0 } }))
      writeRunFixture(repo.root, 'vision', visionFixture(MODEL_A, { reasoning: { effort: 'low' } }))
      const report = buildReport({ root: repo.root, baselineIds: [MODEL_A] })
      expect(report.visionCount).toBe(3)
      expect(report.vision.map((row) => row.reasoning)).toEqual(['low', 'off', 'default'])
      expect(report.vision.map((row) => row.slug)).toEqual([
        'alpha-vision-model-reasoning-low',
        'alpha-vision-model-reasoning-off',
        'alpha-vision-model',
      ])
      // The model id names the DEFAULT run even though the variant file sorts
      // first: `off`/`low` are the variants, the default is the reference.
      expect(report.visionBaseline).toEqual({
        model: MODEL_A,
        slug: 'alpha-vision-model',
        reasoning: 'default',
      })
      expect(report.visionAgreements.map((pair) => pair.reasoning)).toEqual(['low', 'off'])

      const markdown = renderReport(report)
      expect(markdown).toContain('| Model | Run file | Reasoning |')
      expect(markdown).toContain(
        '| `alpha/vision-model` | vision/alpha-vision-model.json | default |'
      )
      expect(markdown).toContain(
        '| `alpha/vision-model` | vision/alpha-vision-model-reasoning-off.json | off |'
      )
      // Both agreements are rendered, so neither budget hides the other.
      expect(markdown).toContain('| `alpha/vision-model` | off |')
      expect(markdown).toContain('| `alpha/vision-model` | low |')
      // The reject histogram is attributable to a budget too: without the
      // label its rows are anonymous (two budgets can share a histogram).
      expect(markdown).toContain('| `alpha/vision-model` | low | 0 | 2 | 0 | 1 | 0 | 0 |')
      // Three rows share one model id, so naming the model is not enough: the
      // header names the run file and the budget it sent.
      expect(markdown).toContain(
        'Baseline: `alpha/vision-model` — run `vision/alpha-vision-model.json`, ' +
          'reasoning `default`.'
      )
    } finally {
      repo.cleanup()
    }
  })

  it('refuses a model id naming several runs when none is the default', () => {
    const repo = makeRepo()
    try {
      writeRunFixture(repo.root, 'vision', visionFixture(MODEL_A, { reasoning: { effort: 'low' } }))
      writeRunFixture(
        repo.root,
        'vision',
        visionFixture(MODEL_A, { reasoning: { effort: 'medium' } })
      )
      // Picking a variant here would silently move the baseline off the
      // production configuration; the fix is to say which run is wanted.
      expect(() => buildReport({ root: repo.root, baselineIds: [MODEL_A] })).toThrow(
        /none is the default-budget run/
      )
      // Naming one run slug is always allowed, variants included.
      expect(
        buildReport({ root: repo.root, baselineIds: ['alpha-vision-model-reasoning-low'] })
          .visionBaseline?.reasoning
      ).toBe('low')
    } finally {
      repo.cleanup()
    }
  })

  it('selects one reasoning variant as the baseline by its run slug', () => {
    const repo = makeRepo()
    try {
      writeRunFixture(repo.root, 'vision', visionFixture(MODEL_A))
      writeRunFixture(repo.root, 'vision', visionFixture(MODEL_A, { reasoning: { max_tokens: 0 } }))
      const report = buildReport({
        root: repo.root,
        baselineIds: ['alpha-vision-model-reasoning-off'],
      })
      expect(report.visionBaseline?.reasoning).toBe('off')
      // The default run is now a candidate, not the baseline.
      expect(report.visionAgreements.map((pair) => pair.reasoning)).toEqual(['default'])
    } finally {
      repo.cleanup()
    }
  })

  it('refuses an unknown baseline id', () => {
    const repo = makeRepo()
    try {
      writeRunFixture(repo.root, 'vision', visionFixture(MODEL_A))
      expect(() => buildReport({ root: repo.root, baselineIds: ['nope/nope'] })).toThrow(
        /is not a committed run/
      )
    } finally {
      repo.cleanup()
    }
  })

  it('refuses a store that mixes samples versions', () => {
    const repo = makeRepo()
    try {
      writeRunFixture(repo.root, 'vision', visionFixture(MODEL_A))
      writeRunFixture(
        repo.root,
        'vision',
        visionFixture(MODEL_B, { samples: { version: 2, manifestHash: 'other' } })
      )
      expect(() => buildReport({ root: repo.root })).toThrow(/mixes samples versions 1, 2/)
    } finally {
      repo.cleanup()
    }
  })

  it('notes runs produced at a different samples version than the current files', () => {
    const repo = makeRepo()
    try {
      writeRunFixture(repo.root, 'vision', visionFixture(MODEL_A))
      bumpSamples(repo.root, 2)
      const report = buildReport({ root: repo.root })
      expect(report.samplesVersion).toBe(2)
      expect(report.runsVersion).toBe(1)
      expect(report.runsVersionNote).toMatch(/Runs were produced at samples v1/)
    } finally {
      repo.cleanup()
    }
  })

  it('renders an empty store without pretending there are runs', () => {
    const repo = makeRepo()
    try {
      const report = buildReport({ root: repo.root })
      expect(report.vision).toEqual([])
      expect(report.embedding).toEqual([])
      const markdown = renderReport(report)
      expect(markdown).toContain('No vision runs committed yet.')
      expect(markdown).toContain('No embedding runs committed yet.')
      expect(markdown).toContain('Derived offline from the committed run files')
    } finally {
      repo.cleanup()
    }
  })
})

describe('embeddingCalibration', () => {
  const calibrated = () =>
    embeddingRunFixture({
      model: EMB_A,
      items: [
        {
          id: 'v001',
          entryId: 'e1',
          predictedEntryId: 'e1',
          top1Similarity: 0.95,
          trueSimilarity: 0.95,
          runnerUpSimilarity: 0.8,
          correct: true,
        },
        {
          id: 'v002',
          entryId: 'e2',
          predictedEntryId: 'e2',
          top1Similarity: 0.9,
          trueSimilarity: 0.9,
          runnerUpSimilarity: 0.6,
          correct: true,
        },
        {
          id: 'v003',
          entryId: 'e3',
          predictedEntryId: 'e3',
          top1Similarity: 0.85,
          trueSimilarity: 0.85,
          runnerUpSimilarity: 0.4,
          correct: true,
        },
        {
          id: 'v004',
          entryId: 'e4',
          predictedEntryId: 'e4',
          top1Similarity: 0.7,
          trueSimilarity: 0.7,
          runnerUpSimilarity: null,
          correct: true,
        },
        {
          id: 'v005',
          entryId: 'e5',
          predictedEntryId: 'e9',
          top1Similarity: 0.93,
          trueSimilarity: 0.8,
          runnerUpSimilarity: 0.93,
          correct: false,
        },
      ],
    })

  it('sweeps the fixed cutoffs over the measured positive/negative spread', () => {
    const calibration = embeddingCalibration(calibrated())!
    expect(THRESHOLD_SWEEP).toEqual([0.7, 0.75, 0.8, 0.85, 0.9])
    expect(calibration.items).toBe(5)
    expect(calibration.positiveMin).toBeCloseTo(0.7, 12)
    expect(calibration.positiveP50).toBeCloseTo(0.85, 12)
    expect(calibration.positiveMax).toBeCloseTo(0.95, 12)
    // Null runner-ups (no other canonical name) never enter the negative side.
    expect(calibration.negativeP50).toBeCloseTo(0.6, 12)
    expect(calibration.negativeMax).toBeCloseTo(0.93, 12)
    expect(calibration.rows).toEqual([
      { threshold: 0.7, matched: 5, correct: 4, wrong: 1, below: 0, recall: 0.8, precision: 0.8 },
      { threshold: 0.75, matched: 4, correct: 3, wrong: 1, below: 1, recall: 0.6, precision: 0.75 },
      { threshold: 0.8, matched: 4, correct: 3, wrong: 1, below: 1, recall: 0.6, precision: 0.75 },
      { threshold: 0.85, matched: 4, correct: 3, wrong: 1, below: 1, recall: 0.6, precision: 0.75 },
      { threshold: 0.9, matched: 3, correct: 2, wrong: 1, below: 2, recall: 0.4, precision: 2 / 3 },
    ])
  })

  it('has nothing to derive from a pre-calibration run file', () => {
    const legacy = embeddingRunFixture({
      model: EMB_A,
      items: [
        {
          id: 'v001',
          entryId: 'e1',
          predictedEntryId: 'e1',
          similarity: 0.9,
          correct: true,
        },
      ],
    })
    expect(embeddingCalibration(legacy)).toBeNull()
    expect(embeddingCalibration(embeddingRunFixture({ model: EMB_A, items: [] }))).toBeNull()
  })

  it('ignores an incomplete pair instead of reporting a zero negative', () => {
    const partial = embeddingRunFixture({
      model: EMB_A,
      items: [
        {
          id: 'v001',
          entryId: 'e1',
          predictedEntryId: 'e1',
          top1Similarity: 0.9,
          trueSimilarity: 0.9,
          correct: true,
        },
      ],
    })
    expect(embeddingCalibration(partial)).toBeNull()
  })
})

describe('renderReport', () => {
  it('is byte-for-byte deterministic and independent of run file creation order', () => {
    const renderFrom = (order: [string, string]): string => {
      const repo = makeRepo()
      try {
        for (const model of order) {
          writeRunFixture(repo.root, 'vision', visionFixture(model))
        }
        writeRunFixture(repo.root, 'embedding', embeddingFixture(EMB_A))
        return renderReport(buildReport({ root: repo.root, baselineIds: [MODEL_A] }))
      } finally {
        repo.cleanup()
      }
    }
    const first = renderFrom([MODEL_A, MODEL_B])
    const second = renderFrom([MODEL_B, MODEL_A])
    expect(first).toBe(second)
    expect(renderFrom([MODEL_A, MODEL_B])).toBe(first)
  })

  it('prints the reject breakdown, agreement and caveats', () => {
    const repo = makeRepo()
    try {
      writeRunFixture(repo.root, 'vision', visionFixture(MODEL_A))
      writeRunFixture(repo.root, 'vision', visionFixture(MODEL_B))
      writeRunFixture(repo.root, 'embedding', embeddingFixture(EMB_A))
      const markdown = renderReport(buildReport({ root: repo.root, baselineIds: [MODEL_A, EMB_A] }))
      expect(markdown).toContain('| Model | Reasoning | name_too_short | price_missing |')
      expect(markdown).toContain('`alpha/vision-model`')
      expect(markdown).toContain('$0.001500')
      expect(markdown).toContain('$1.000000')
      expect(markdown).toContain('150 ms')
      expect(markdown).toContain('50.0%')
      expect(markdown).toContain('**Agreement is not truth.**')
      expect(markdown).toContain('**No human labels.**')
      expect(markdown).toContain('vision/alpha-vision-model.json')
      expect(markdown.endsWith('\n')).toBe(true)
    } finally {
      repo.cleanup()
    }
  })

  it('prints the cutoff sweep only for runs that carry the calibration block', () => {
    const repo = makeRepo()
    try {
      // Legacy shape: only the top-1 score, no calibration pair.
      writeRunFixture(
        repo.root,
        'embedding',
        embeddingRunFixture({
          model: EMB_A,
          items: [
            {
              id: 'v001',
              entryId: 'e1',
              predictedEntryId: 'e1',
              similarity: 0.9,
              correct: true,
            },
          ],
        })
      )
      const legacy = renderReport(buildReport({ root: repo.root }))
      expect(legacy).toContain('### Cosine-cutoff calibration')
      expect(legacy).toContain('No committed embedding run carries the per-item calibration')

      writeRunFixture(repo.root, 'embedding', embeddingFixture(EMB_B))
      const markdown = renderReport(buildReport({ root: repo.root }))
      expect(markdown).toContain(
        '| Model | Cutoff | Correct | Wrong | Below cutoff | Matched | Recall | Precision |'
      )
      expect(markdown).toContain('| `beta/embedding-model` | 0.70 |')
      expect(markdown).toContain('| `beta/embedding-model` | 0.90 |')
      expect(markdown).toContain('0.200 / 0.200 / 1.000')
      expect(markdown).toContain('the matcher commits to the best candidate')
    } finally {
      repo.cleanup()
    }
  })
})
