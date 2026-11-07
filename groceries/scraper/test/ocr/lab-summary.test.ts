// OCR prompt lab run summary: the report must separate provider-side failures
// (503/timeout) from content failures (invalid JSON), so a flaky provider can
// never masquerade as a bad prompt. Also covers the resume/only reporting and
// the reject-histogram total.

import { describe, expect, it } from 'vite-plus/test'

import { scoreResponse } from '../../scripts/ocr-lab/score.js'
import { renderRunSummary } from '../../scripts/ocr-lab/summary.js'
import type { RunMatrixFile } from '../../scripts/ocr-lab/runner.js'
import type {
  CallFailureKind,
  CallRecord,
  LabRunPlan,
  PageScore,
} from '../../scripts/ocr-lab/types.js'

const STORE = 'hypermart'
const PERIOD = '20261106'

function record(input: {
  id: string
  variantId: string
  ok: boolean
  error?: string
  errorClass?: CallFailureKind
  attempts?: number
}): CallRecord {
  const value: CallRecord = {
    id: input.id,
    variantId: input.variantId,
    store: STORE,
    period: PERIOD,
    filename: `${input.id}.jpg`,
    model: 'gemini-3.8-flash',
    promptHash: 'sha256:test',
    generation: {},
    startedAt: '2026-11-07T04:30:00.000Z',
    latencyMs: 1000,
    ok: input.ok,
    attempts: input.attempts ?? 1,
  }
  if (input.error !== undefined) value.error = input.error
  if (input.errorClass !== undefined) value.errorClass = input.errorClass
  if (input.ok) value.textPath = `raw/${input.id}.txt`
  return value
}

function score(variantId: string, filename: string, text: string): PageScore {
  return scoreResponse(
    { store: STORE, period: PERIOD, filename: `${filename}.jpg`, variantId },
    text
  )
}

function plan(): LabRunPlan {
  return {
    generatedAt: '2026-11-07T04:30:00.000Z',
    pagesDir: '/tmp/pages',
    period: PERIOD,
    stores: [STORE],
    pages: ['page-01', 'page-02', 'page-03', 'page-04'].map((name) => ({
      store: STORE,
      period: PERIOD,
      filename: `${name}.jpg`,
      path: `/tmp/pages/${STORE}/${PERIOD}/${name}.jpg`,
    })),
  }
}

function matrix(overrides: Partial<RunMatrixFile> = {}): RunMatrixFile {
  return {
    generatedAt: '2026-11-07T04:30:00.000Z',
    model: 'gemini-3.8-flash',
    maxCalls: 60,
    totalCalls: 6,
    candidate: null,
    candidateHash: null,
    candidatePages: 0,
    pinnedPages: 0,
    dropped: [],
    retries: 1,
    retryBackoffMs: 2000,
    timeoutMs: 180000,
    variants: [
      { id: 'current-r1', prompt: 'current', config: 'default', pages: 4 },
      { id: 'current-r2', prompt: 'current', config: 'default', pages: 2 },
    ],
    ...overrides,
  }
}

const VALID = JSON.stringify([
  { name: 'Indomie Mi Goreng 85 g', unit: '85 g', price: 3500 },
  { name: 'Frisian Flag 1+ 900 g', unit: '900 g', price: 42000 },
])

/** Two ok + one 503 + one timeout on r1; one ok + one auth on r2. */
function records(): CallRecord[] {
  return [
    record({ id: 'current-r1__page-01', variantId: 'current-r1', ok: true }),
    record({ id: 'current-r1__page-02', variantId: 'current-r1', ok: true }),
    record({
      id: 'current-r1__page-03',
      variantId: 'current-r1',
      ok: false,
      // Legacy record shape: no errorClass, classified from the text.
      error: '{"error":{"code":503,"message":"high demand","status":"UNAVAILABLE"}}',
      attempts: 2,
    }),
    record({
      id: 'current-r1__page-04',
      variantId: 'current-r1',
      ok: false,
      error: 'The operation was aborted',
    }),
    record({ id: 'current-r2__page-01', variantId: 'current-r2', ok: true }),
    record({
      id: 'current-r2__page-02',
      variantId: 'current-r2',
      ok: false,
      errorClass: 'auth',
      error: 'API key not valid',
    }),
  ]
}

function scores(): PageScore[] {
  return [
    score('current-r1', 'page-01', VALID),
    // A returned response that is not the expected JSON array: content failure.
    score('current-r1', 'page-02', 'I could not read this image.'),
    score('current-r2', 'page-01', VALID),
  ]
}

function summary(overrides: Partial<RunMatrixFile> = {}): string {
  return renderRunSummary({
    plan: plan(),
    matrix: matrix(overrides),
    records: records(),
    scores: scores(),
    sent: 7,
    retries: 1,
    runDir: '/tmp/ocr-lab-run',
  })
}

describe('renderRunSummary — provider vs content', () => {
  const text = summary()

  it('counts a timeout/abort as a provider-side failure, not content', () => {
    expect(text).toContain('- model calls: 7 send(s) for 6 cell(s) (retries: 1)')
    expect(text).toContain(
      '- transport: 3 returned, 2 provider-side failure(s), 1 configuration failure(s)'
    )
    expect(text).toContain('- content: 1 response(s) were not valid JSON')
    expect(text).toContain('unavailable 1, rate_limit 0, timeout 1, network 0')
    expect(text).toContain('auth 1, quota 0, bad_request 0, fatal 0')
  })

  it('splits the per-variant outcome table', () => {
    expect(text).toContain(
      '| variant | planned | attempted | returned | provider | config | invalid JSON | not attempted |'
    )
    expect(text).toContain('| current-r1 | 4 | 4 | 2 | 2 | 0 | 1 | 0 |')
    expect(text).toContain('| current-r2 | 2 | 2 | 1 | 0 | 1 | 0 | 0 |')
  })

  it('states the retry/timeout policy that produced the run', () => {
    expect(text).toContain(
      '- retry policy: up to 1 retry/cell, 2000 ms + jitter; per-attempt timeout: 180000 ms'
    )
  })

  it('reports cells with no recorded call as not attempted', () => {
    const gapped = summary({ totalCalls: 8 })
    expect(gapped).toContain(
      '- not attempted: 2 cell(s) — no recorded call (rerun with `--resume` to fill)'
    )
  })

  it('states why a run stopped early instead of a bare gap count', () => {
    const stopped = summary({
      totalCalls: 8,
      lastRun: {
        at: '2026-11-07T06:00:00.000Z',
        only: [],
        resume: null,
        sent: 4,
        retries: 0,
        stoppedByKind: 'quota',
        notAttempted: 2,
      },
    })
    expect(stopped).toContain('- stopped early: hard provider quota exhausted')
    expect(stopped).toContain('2 cell(s) left unsent as gaps')
    expect(stopped).toContain('rerun with `--resume` after the quota window resets')
  })

  it('reports what the last resume/only invocation did', () => {
    const resumed = summary({
      lastRun: {
        at: '2026-11-07T06:00:00.000Z',
        only: ['hypermart/JAWA'],
        resume: {
          skippedSucceeded: 44,
          retriedTransient: 14,
          retriedTerminal: 2,
          newCells: 0,
        },
        sent: 32,
        retries: 16,
      },
    })
    expect(resumed).toContain(
      'resume skipped 44 succeeded, re-attempted 14 transient + 2 deterministic, 0 new'
    )
    expect(resumed).toContain('only: hypermart/JAWA')
  })

  it('renders n/a agreement when one arm returned nothing', () => {
    const onlyR1 = renderRunSummary({
      plan: plan(),
      matrix: matrix(),
      records: records(),
      scores: scores().filter((entry) => entry.variantId === 'current-r1'),
      sent: 7,
      retries: 1,
      runDir: '/tmp/ocr-lab-run',
    })
    const na = Array.from({ length: 10 }, () => 'n/a').join(' | ')
    expect(onlyR1).toContain(`| raw | current-r1 | current-r2 | ${na} |`)
    expect(onlyR1).toContain(`| scoped | current-r1 | current-r2 | ${na} |`)
    expect(onlyR1).toContain('A flaky provider is missing data, not a prompt disagreement')
  })

  it('includes banner_like rejects in the intrinsic rejected total', () => {
    // The pipeline validator rejects the banner row as banner_like; the
    // summary's "rejected" column must count every histogram bucket.
    const bannerText = JSON.stringify([{ name: 'All Variant 380g', unit: '380 g', price: 169900 }])
    const bannerSummary = renderRunSummary({
      plan: plan(),
      matrix: matrix({
        totalCalls: 1,
        variants: [{ id: 'current-r1', prompt: 'current', config: 'default', pages: 1 }],
      }),
      records: [record({ id: 'current-r1__page-01', variantId: 'current-r1', ok: true })],
      scores: [score('current-r1', 'page-01', bannerText)],
      sent: 1,
      retries: 0,
      runDir: '/tmp/ocr-lab-run',
    })
    // variant | pages | JSON ok | raw | valid | rejected | price_missing |
    // price_invalid | name_short | price_text_mismatch | unit_missing |
    // banner_like | banner_like_rej | priceText missing | priceText bad |
    // dup | unparsable | outliers | median
    expect(bannerSummary).toContain(
      '| current-r1 | 1 | 1 | 1 | 0 | 1 | 0 | 0 | 0 | 0 | 0 | 0 | 1 | 0 | 0 | 0 | 0 | 0 | n/a |'
    )
  })

  it('counts a price_text_mismatch reject as a first-class bucket', () => {
    // The quote disagrees with the stored price: the validator drops the row
    // and the summary must show it under its own column, not in `other`.
    const mismatch = JSON.stringify([
      { name: 'Frisian Flag 1+ 900 g', unit: '900 g', price: 15000, priceText: 'Rp 16.000' },
    ])
    const text = renderRunSummary({
      plan: plan(),
      matrix: matrix({
        totalCalls: 1,
        variants: [{ id: 'current-r1', prompt: 'current', config: 'default', pages: 1 }],
      }),
      records: [record({ id: 'current-r1__page-01', variantId: 'current-r1', ok: true })],
      scores: [score('current-r1', 'page-01', mismatch)],
      sent: 1,
      retries: 0,
      runDir: '/tmp/ocr-lab-run',
    })
    expect(text).toContain(
      '| current-r1 | 1 | 1 | 1 | 0 | 1 | 0 | 0 | 0 | 1 | 0 | 0 | 0 | 0 | 1 | 0 | 0 | 0 | n/a |'
    )
  })
})

describe('renderRunSummary — coverage-scoped agreement', () => {
  const STORE = 'hypermart'
  const PERIOD = '20261106'
  const VALID = JSON.stringify([
    { name: 'Indomie Mi Goreng 85 g', unit: '85 g', price: 3500 },
    { name: 'Frisian Flag 1+ 900 g', unit: '900 g', price: 42000 },
  ])

  /** The verdict's shape: r1 ran 20 pages, pinned only the first 10, same rows. */
  function uneven(): { input: Parameters<typeof renderRunSummary>[0] } {
    const pageName = (index: number): string => `page-${String(index).padStart(2, '0')}`
    const scores: PageScore[] = []
    const records: CallRecord[] = []
    const cell = (variantId: string, index: number): void => {
      const name = pageName(index)
      scores.push(
        scoreResponse({ store: STORE, period: PERIOD, filename: `${name}.jpg`, variantId }, VALID)
      )
      records.push(record({ id: `${variantId}__${name}`, variantId, ok: true }))
    }
    for (let i = 1; i <= 20; i++) cell('current-r1', i)
    for (let i = 1; i <= 10; i++) cell('current-pinned', i)
    return {
      input: {
        plan: {
          generatedAt: '2026-11-07T04:30:00.000Z',
          pagesDir: '/tmp/pages',
          period: PERIOD,
          stores: [STORE],
          pages: Array.from({ length: 20 }, (_, i) => ({
            store: STORE,
            period: PERIOD,
            filename: `${pageName(i + 1)}.jpg`,
            path: `/tmp/pages/${i + 1}.jpg`,
          })),
        },
        matrix: matrix({
          totalCalls: 30,
          variants: [
            { id: 'current-r1', prompt: 'current', config: 'default', pages: 20 },
            { id: 'current-pinned', prompt: 'current', config: 'pinned', pages: 10 },
          ],
        }),
        records,
        scores,
        sent: 30,
        retries: 0,
        runDir: '/tmp/ocr-lab-run',
      },
    }
  }

  it('does not report the 20-vs-10 coverage penalty as a prompt difference', () => {
    const text = renderRunSummary(uneven().input)
    // The raw row still carries the left-arm denominator (10 unshared pages =
    // 50 %) — that is the missing-call semantics and it must stay visible.
    expect(text).toContain(
      '| raw | current-r1 | current-pinned | 20 | 10 | 20 | 20 | 50.0% | 50.0% |'
    )
    // The scoped row compares only the 10 shared pages: 0 delta, 100 % Jaccard.
    expect(text).toContain(
      '| scoped | current-r1 | current-pinned | 10 | 10 | 20 | 20 | 0.0% | 100.0% |'
    )
    // The summary must say which row is the signal.
    expect(text).toContain('the raw delta measures coverage, not')
    expect(text).toContain('read `scoped` for the prompt/config signal')
  })

  it('renders n/a, not 0.0 %, when the two arms share no page (review B5)', () => {
    // Disjoint page sets (a --only fill, or two arms sampled from different
    // page orders): `compareScores` returns countDelta 0 and agreement 0 when
    // pages === 0, which used to print as "0.0 % delta / 0.0 % agreement" — a
    // clean-looking comparison that compared nothing.
    const text = renderRunSummary({
      plan: plan(),
      matrix: matrix({
        totalCalls: 4,
        variants: [
          { id: 'current-r1', prompt: 'current', config: 'default', pages: 2 },
          { id: 'current-pinned', prompt: 'current', config: 'pinned', pages: 2 },
        ],
      }),
      records: [
        record({ id: 'current-r1__page-01', variantId: 'current-r1', ok: true }),
        record({ id: 'current-r1__page-02', variantId: 'current-r1', ok: true }),
        record({ id: 'current-pinned__page-03', variantId: 'current-pinned', ok: true }),
        record({ id: 'current-pinned__page-04', variantId: 'current-pinned', ok: true }),
      ],
      scores: [
        score('current-r1', 'page-01', VALID),
        score('current-r1', 'page-02', VALID),
        score('current-pinned', 'page-03', VALID),
        score('current-pinned', 'page-04', VALID),
      ],
      sent: 4,
      retries: 0,
      runDir: '/tmp/ocr-lab-run',
    })
    // Raw still charges the page-only penalty (0 shared, 2 left-only + 2 right-only).
    expect(text).toContain('| raw | current-r1 | current-pinned | 4 | 4 |')
    // Scoped measured nothing: coverage columns stay, every measurement is n/a.
    expect(text).toContain(
      '| scoped | current-r1 | current-pinned | 0 | 4 | 0 | 0 | n/a | n/a | n/a | n/a | n/a | n/a |'
    )
    // No fabricated 0.0 % anywhere in the scoped measurement cells.
    expect(text).not.toContain('| scoped | current-r1 | current-pinned | 0 | 4 | 0 | 0 | 0.0%')
  })
})
