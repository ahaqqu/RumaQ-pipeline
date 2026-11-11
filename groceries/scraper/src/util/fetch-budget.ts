// One store's FETCH-budget bookkeeping (issues #64, #104; extracted by #115).
//
// The policy lives in deadlines.ts and the measurement is the store clock's
// accounted `fetch` span (util/timing.ts), so an upload performed inside the
// fetch leg cannot spend the fetch budget (issue #104). This file is only the
// per-store state the store loop needs to decide with, moved out of the loop
// so the loop asks questions instead of re-deriving them from a spread of
// locals (a class + a nullable threshold + two one-shot flags + a `> 0`
// sentinel meaning "the fetch leg already reported"). It measures nothing:
// every number it records is passed in by the caller.
//
// One instance per store, created before the store's fetch starts. It owns:
// - which bound will own the store's cut — the EARLIER of the store's fetch
//   budget and the run deadline (issue #104 review A1). A store started with
//   less than one fetch budget left in the run is cut by the run deadline, so
//   its class must be `deadline`, never `fetch timed out`.
// - the fetch-leg completion record: done? finished past the budget?
// - the once-per-store near-wire mark (80 % of the store budget), armed only
//   when the store budget is that earlier bound. Under a clamped run deadline
//   the mark can never fire, and an "80 % of its budget" line would name a
//   bound that does not own the store.

import type { StoreFailureClass } from '../pipeline.js'

/**
 * What one store's budget needs to be constructed: the two bounds, the
 * store's start instant, the near-wire ratio and the run log sink. Every
 * timing number stays in the caller — this object measures nothing.
 */
export interface StoreFetchBudgetInput {
  /** Store slug — used in the cross-the-wire log line only. */
  slug: string
  /** STORE_FETCH_TIMEOUT_MS: the store's own fetch-leg budget. */
  budgetMs: number
  /** Absolute RUN_DEADLINE_MS instant, in ms since epoch. */
  runDeadlineAtMs: number
  /** The instant this store started, in ms since epoch. */
  storeStartedAtMs: number
  /** FETCH_NEAR_BUDGET_RATIO: the fraction of the budget that is "near the wire". */
  nearRatio: number
  log: (line: string) => void
}

export class StoreFetchBudget {
  /**
   * The bound that owns this store's cut — the earlier one (review A1) — in
   * the pipeline's own `StoreFailureClass` vocabulary (type-only import, the
   * repo's pattern: status/failures.ts), so the two cannot drift.
   */
  readonly failureClass: StoreFailureClass
  readonly budgetMs: number

  private readonly input: StoreFetchBudgetInput
  /** Near-wire threshold in fetch ms, or null when the mark is not armed. */
  private readonly nearBudgetAtMs: number | null
  private readonly nearBudgetPercent: number
  private legDone = false
  private legOverrun = false
  /** Fetch work recorded when the leg reported done; undefined until then. */
  private legSpentMs: number | undefined
  private nearWarned = false
  private nearSpentMs = 0

  constructor(input: StoreFetchBudgetInput) {
    this.input = input
    this.budgetMs = input.budgetMs
    this.nearBudgetPercent = Math.round(input.nearRatio * 100)
    this.failureClass =
      input.runDeadlineAtMs <= input.storeStartedAtMs + input.budgetMs
        ? 'deadline'
        : 'fetch timed out'
    this.nearBudgetAtMs =
      this.failureClass === 'fetch timed out' ? Math.ceil(input.budgetMs * input.nearRatio) : null
  }

  /**
   * The fetch leg reported complete (listing scraped, candidate images
   * downloaded): record its accounted fetch work, arm the overrun flag and
   * take the near-wire reading. Called once per store, by the pipeline's
   * `onFetchLegDone`.
   */
  markLegDone(fetchMs: number): void {
    this.legDone = true
    this.legSpentMs = fetchMs
    this.legOverrun = fetchMs > this.input.budgetMs
    this.noteFetchWork(fetchMs)
  }

  /** The leg reported done — the budget disarms. */
  get done(): boolean {
    return this.legDone
  }

  /**
   * The leg finished PAST the store budget. The poll treats this as spent
   * before it treats `done` as disarmed: a leg that ended beyond its budget
   * is a timeout even when the store raced to the finish line first (the
   * poll-gap closer, issue #64).
   */
  get overran(): boolean {
    return this.legOverrun
  }

  /**
   * True when the leg overran a store budget that owns this store's class.
   * Under a clamped run deadline the wire is the deadline, so an overrun is
   * not a fetch timeout for this store.
   */
  get fetchOverran(): boolean {
    return this.legOverrun && this.failureClass === 'fetch timed out'
  }

  /**
   * The poll's near-wire reading: warns exactly once, when `spentMs` is at or
   * past the mark. A no-op when the mark is not armed (the run deadline owns
   * the store) or the mark was already crossed — the once-per-store guard
   * lives here, so the polling loop does not re-check flags.
   */
  noteFetchWork(spentMs: number): void {
    const mark = this.nearBudgetAtMs
    if (mark === null || this.nearWarned || spentMs < mark) return
    this.nearWarned = true
    this.nearSpentMs = spentMs
    this.input.log(
      `[deadline] ${this.input.slug} fetch crossed ${this.nearBudgetPercent}% of its budget ` +
        `(${spentMs}ms of ${this.input.budgetMs}ms fetch work; upload and OCR ` +
        'time are outside it)'
    )
  }

  /** True when the run's wall clock has reached the run fetch deadline. */
  runDeadlineReached(nowMs: number): boolean {
    return nowMs >= this.input.runDeadlineAtMs
  }

  /**
   * The accounted fetch work to name in a timeout: what the leg recorded when
   * it reported, or the live span for a leg the budget cut mid-fetch. The
   * fallback is explicit (`undefined`, not a `> 0` sentinel), so a leg that
   * genuinely reported zero fetch work is not mistaken for a missing report.
   */
  fetchSpentMs(liveMs: number): number {
    return this.legSpentMs ?? liveMs
  }

  /**
   * The store-exit report warning when the mark was crossed, else null — the
   * line the operator sees on a store that was near the wire (and keeps even
   * when the same store then times out, issue #104).
   */
  nearWarning(): string | null {
    if (!this.nearWarned) return null
    return (
      `fetch leg crossed ${this.nearBudgetPercent}% of its ` +
      `${this.input.budgetMs}ms budget (${this.nearSpentMs}ms of ` +
      'fetch work; upload/OCR time is outside it)'
    )
  }
}
