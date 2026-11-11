// Per-stage/per-process timing (issue #409) — one small accumulation helper
// so "which process took long" (a nightly can run ~70 minutes) is answered
// by status.json and the run report instead of journal spelunking. The clock
// is deliberately dumb: labelled start/stop spans accumulate (same-label
// spans are sequential, never nested), sleeps attribute their REQUESTED wait
// duration — the journal's "Sleeping Nms" (quota) and "Retrying in Nms"
// (ladder/publish) lines — which stays deterministic under the injected test
// sleep (instant resolve), and snapshots round to integer milliseconds.
// Stage spans are wall clock, so sleepMs is a cross-cutting breakdown that
// OVERLAPS the stage times, never a partition of them. Overhead is one map
// lookup per span boundary: per stage and per store, never per item.

export type TimingLabel = 'fetch' | 'ocr' | 'upload' | 'match' | 'taxonomy' | 'publish'

export class StageClock {
  private readonly open = new Map<TimingLabel, number>()
  // Pause DEPTH per label (issue #115), not a flag: `pause` nests, so a
  // concurrent uploader's pause cannot be ended by another one's resume. Only
  // the 0→1 transition closes the span and only 1→0 reopens it; a pause that
  // found nothing open is not counted, so its resume cannot invent a span.
  private readonly paused = new Map<TimingLabel, number>()
  private readonly accumulated = new Map<TimingLabel, number>()
  private sleepTotal = 0

  constructor(private readonly now: () => number) {}

  /** Open a span of `label`; a second open before its stop replaces it. */
  start(label: TimingLabel): void {
    this.paused.delete(label)
    this.open.set(label, this.now())
  }

  /** Close a span opened earlier; a stop without a start is a no-op. */
  stop(label: TimingLabel): void {
    // A direct stop also cancels a pause: the stage is over, so a later
    // resume must not reopen it.
    this.paused.delete(label)
    const startedAt = this.open.get(label)
    if (startedAt === undefined) return
    this.open.delete(label)
    this.accumulated.set(
      label,
      (this.accumulated.get(label) ?? 0) + Math.max(0, this.now() - startedAt)
    )
  }

  /**
   * Close a span without ending its stage, so a nested phase can be charged
   * to its own label instead of double-counted (issue #31: a page's evidence
   * PUTs happen inside that page's fetch leg, and must count as uploadMs,
   * never as fetchMs too).
   *
   * Pauses NEST (issue #115): pausing an already-paused label only deepens the
   * pause, and {@link resume} only reopens the span on the outermost resume.
   * That keeps the fetch-ms measure independent of how many uploaders run
   * concurrently, instead of one uploader's resume reopening the span while
   * another is still uploading. Pausing a span that is not open (and was not
   * paused) is a no-op, and its matching resume must stay one.
   */
  pause(label: TimingLabel): void {
    const depth = this.paused.get(label) ?? 0
    if (depth > 0) {
      this.paused.set(label, depth + 1)
      return
    }
    if (!this.open.has(label)) return
    this.stop(label)
    this.paused.set(label, 1)
  }

  /** Reopen a span {@link pause} closed once every pause has resumed. */
  resume(label: TimingLabel): void {
    const depth = this.paused.get(label) ?? 0
    if (depth === 0) return
    if (depth > 1) {
      this.paused.set(label, depth - 1)
      return
    }
    this.paused.delete(label)
    this.open.set(label, this.now())
  }

  /** Attribute a requested wait (rate-limit/backoff/challenge-poll sleep). */
  addSleep(ms: number): void {
    this.sleepTotal += Math.max(0, ms)
  }

  /**
   * Fold an already-measured duration into a label — the store loop adds
   * each store's closed blocks back into the run clock, so the run-level
   * stage sums are exactly the per-store values (stores run sequentially).
   */
  add(label: TimingLabel, ms: number): void {
    this.accumulated.set(label, (this.accumulated.get(label) ?? 0) + Math.max(0, ms))
  }

  /**
   * Rounded accumulated milliseconds for `label`. An OPEN span counts up to
   * this read: snapshots happen at scope exit (store loop `ensuring`, the
   * run report), so a scope that failed mid-span still lands its partial
   * time — a store that died mid-fetch keeps its fetchMs instead of losing
   * the stage its failure happened in.
   */
  ms(label: TimingLabel): number {
    const openedAt = this.open.get(label)
    const openMs = openedAt === undefined ? 0 : Math.max(0, this.now() - openedAt)
    return Math.round((this.accumulated.get(label) ?? 0) + openMs)
  }

  sleepMs(): number {
    return Math.round(this.sleepTotal)
  }
}

/**
 * A sleep that attributes its requested wait to every given clock before
 * delegating. The per-store clocks and the run clock share one wrapper (the
 * store's sleeps count on both), and the delegation preserves the caller's
 * default — production components otherwise each apply the same setTimeout
 * default, so routing them through here changes nothing but the accounting.
 */
export function timedSleep(
  clocks: readonly StageClock[],
  base?: (ms: number) => Promise<void>
): (ms: number) => Promise<void> {
  const sleep = base ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  return (ms: number) => {
    for (const clock of clocks) clock.addSleep(ms)
    return sleep(ms)
  }
}

/** Run-level timing block — status.json `timing` + the report's `timing`. */
export interface RunTiming {
  fetchMs: number
  ocrMs: number
  uploadMs: number
  matchMs: number
  taxonomyMs: number
  publishMs: number
  sleepMs: number
  totalMs: number
}

/**
 * Per-store timing block — status.json store entry + the report's
 * perStore.<slug>.timing. No matchMs/publishMs here: match and publish are
 * single global sweeps over all stores' items (one matcher pass, one ingest
 * POST), so their time is run-level only; uploadMs exists because the R2
 * brochure upload is structurally per-store work in the scrape loop.
 */
export interface StoreTiming {
  fetchMs: number
  ocrMs: number
  uploadMs: number
  sleepMs: number
  totalMs: number
}

export function runTimingSnapshot(clock: StageClock, totalMs: number): RunTiming {
  return {
    fetchMs: clock.ms('fetch'),
    ocrMs: clock.ms('ocr'),
    uploadMs: clock.ms('upload'),
    matchMs: clock.ms('match'),
    taxonomyMs: clock.ms('taxonomy'),
    publishMs: clock.ms('publish'),
    sleepMs: clock.sleepMs(),
    totalMs: Math.round(Math.max(0, totalMs)),
  }
}

export function storeTimingSnapshot(clock: StageClock, totalMs: number): StoreTiming {
  return {
    fetchMs: clock.ms('fetch'),
    ocrMs: clock.ms('ocr'),
    uploadMs: clock.ms('upload'),
    sleepMs: clock.sleepMs(),
    totalMs: Math.round(Math.max(0, totalMs)),
  }
}
