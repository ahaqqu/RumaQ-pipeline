// StoreFetchBudget unit tests (issue #115): the per-store fetch-budget state
// extracted from the pipeline's store loop. Pure arithmetic and flags — an
// injected log sink only, no timers, no pipeline run.

import { describe, expect, it } from 'vite-plus/test'

import { StoreFetchBudget, type StoreFetchBudgetInput } from '../../src/util/fetch-budget.js'

function makeBudget(overrides: Partial<StoreFetchBudgetInput> = {}) {
  const logs: string[] = []
  const budget = new StoreFetchBudget({
    slug: 'superindo',
    budgetMs: 5_000,
    runDeadlineAtMs: 1_000_000,
    storeStartedAtMs: 10_000,
    nearRatio: 0.8,
    log: (line) => logs.push(line),
    ...overrides,
  })
  return { budget, logs }
}

describe('StoreFetchBudget (issues #104, #115)', () => {
  it('lets the earlier STORE budget own the class and arms the near-wire mark', () => {
    // run deadline 1_000_000 is far past start + budget: the store budget is
    // the earlier bound, so it owns the cut and 80 % is a real threshold.
    const { budget, logs } = makeBudget()

    expect(budget.failureClass).toBe('fetch timed out')
    expect(budget.budgetMs).toBe(5_000)
    expect(budget.nearWarning()).toBeNull()

    budget.noteFetchWork(3_999) // just below ceil(5000 * 0.8)
    expect(logs).toEqual([])
    expect(budget.nearWarning()).toBeNull()

    budget.noteFetchWork(4_000) // crosses the mark: one line
    expect(logs).toEqual([
      '[deadline] superindo fetch crossed 80% of its budget ' +
        '(4000ms of 5000ms fetch work; upload and OCR time are outside it)',
    ])
    // Later polls keep the ONE line and the FIRST crossing's spend.
    budget.noteFetchWork(4_800)
    expect(logs).toHaveLength(1)
    expect(budget.nearWarning()).toBe(
      'fetch leg crossed 80% of its 5000ms budget (4000ms of ' +
        'fetch work; upload/OCR time is outside it)'
    )
  })

  it('gives a clamped run deadline the class, the absence of a mark, and no fetch overrun', () => {
    // Less than one store budget left in the run: the run deadline is the
    // earlier bound and owns the outcome (issue #104 review A1).
    const { budget, logs } = makeBudget({
      storeStartedAtMs: 10_000,
      runDeadlineAtMs: 14_000,
    })

    expect(budget.failureClass).toBe('deadline')
    // The 80 % mark cannot fire: a warning about this budget would name a
    // bound that does not own the store.
    budget.noteFetchWork(4_999)
    expect(logs).toEqual([])
    expect(budget.nearWarning()).toBeNull()
    // A leg that finished past its budget is still not a fetch timeout when
    // the deadline owns the store.
    budget.markLegDone(6_000)
    expect(budget.overran).toBe(true)
    expect(budget.fetchOverran).toBe(false)
    // Leg completion is the second place the mark is read: it cannot warn
    // under a clamped bound either (neither the log line nor the report one).
    expect(logs).toEqual([])
    expect(budget.nearWarning()).toBeNull()
  })

  it('records the leg completion, treats overrun as strict, and falls back to live spend', () => {
    const { budget } = makeBudget()

    // Before the leg reports, the timeout path names the live fetch span.
    expect(budget.done).toBe(false)
    expect(budget.fetchSpentMs(1_234)).toBe(1_234)

    // A leg that reported ZERO fetch work stays zero (the old `> 0` sentinel
    // would have reread the clock here — issue #115 removes that ambiguity).
    budget.markLegDone(0)
    expect(budget.done).toBe(true)
    expect(budget.fetchSpentMs(9_999)).toBe(0)
    expect(budget.overran).toBe(false)

    // Exactly the budget is not an overrun; one millisecond past is.
    const atBudget = makeBudget()
    atBudget.budget.markLegDone(5_000)
    expect(atBudget.budget.overran).toBe(false)
    expect(atBudget.budget.fetchOverran).toBe(false)

    const pastBudget = makeBudget()
    pastBudget.budget.markLegDone(5_001)
    expect(pastBudget.budget.overran).toBe(true)
    expect(pastBudget.budget.fetchOverran).toBe(true)
    expect(pastBudget.budget.fetchSpentMs(1)).toBe(5_001)
  })

  it('fires the near-wire warning from leg completion too, once', () => {
    const { budget, logs } = makeBudget()

    budget.markLegDone(4_500) // the leg finished above the mark
    expect(logs).toHaveLength(1)
    expect(logs[0]).toContain('(4500ms of 5000ms fetch work')
    expect(budget.nearWarning()).toContain('(4500ms of fetch work')

    budget.noteFetchWork(4_600) // a later poll: still one line
    expect(logs).toHaveLength(1)
  })

  it('compares the run deadline by wall clock, inclusive', () => {
    const { budget } = makeBudget({ runDeadlineAtMs: 20_000 })

    expect(budget.runDeadlineReached(19_999)).toBe(false)
    expect(budget.runDeadlineReached(20_000)).toBe(true)
    expect(budget.runDeadlineReached(20_001)).toBe(true)
  })
})
