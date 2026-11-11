// StageClock unit tests (issue #409): the timing aggregation helper behind
// status.json's and the run report's timing blocks. Deterministic via an
// injected ms counter — no real timers anywhere.

import { describe, expect, it } from 'vite-plus/test'

import {
  runTimingSnapshot,
  StageClock,
  storeTimingSnapshot,
  timedSleep,
} from '../../src/util/timing.js'

/** A fake now() the test advances by hand — same pattern as the OCR stubs. */
function fakeNow() {
  let ms = 1_000_000
  return {
    now: () => ms,
    advance: (by: number) => {
      ms += by
    },
  }
}

describe('StageClock (issue #409)', () => {
  it('accumulates sequential spans of one label and ignores a stop without a start', () => {
    const { now, advance } = fakeNow()
    const clock = new StageClock(now)

    clock.stop('fetch') // no-op — nothing open
    clock.start('fetch')
    advance(120)
    clock.stop('fetch')
    clock.start('fetch') // same label again: accumulate, not replace
    advance(80)
    clock.stop('fetch')

    expect(clock.ms('fetch')).toBe(200)
    expect(clock.ms('ocr')).toBe(0) // untouched labels read as 0
  })

  it('counts an open span up to the read, and never counts negative durations', () => {
    const { now, advance } = fakeNow()
    const clock = new StageClock(now)

    clock.start('ocr')
    advance(50)
    expect(clock.ms('ocr')).toBe(50) // open: counts up to the read — a scope
    // that fails mid-span still lands its partial time in the snapshot
    clock.stop('ocr')
    expect(clock.ms('ocr')).toBe(50) // stopped: the closed span only

    // A now() that jumps backwards (a skewed injectable clock) must not
    // poison the accumulator.
    advance(-500)
    clock.start('upload')
    advance(-10)
    clock.stop('upload')
    expect(clock.ms('upload')).toBe(0)
  })

  it('addSleep accumulates the requested waits; add folds measured blocks in', () => {
    const { now } = fakeNow()
    const clock = new StageClock(now)

    clock.addSleep(18_000)
    clock.addSleep(2000)
    clock.addSleep(-5) // defensive: negative waits are ignored
    expect(clock.sleepMs()).toBe(20_000)

    clock.add('fetch', 1200)
    clock.add('fetch', 300)
    expect(clock.ms('fetch')).toBe(1500)
  })

  it('pause/resume charge a nested phase to its own label, never to both (issue #31)', () => {
    const { now, advance } = fakeNow()
    const clock = new StageClock(now)

    clock.pause('fetch') // never opened: a no-op, and resume must not invent it
    clock.resume('fetch')
    expect(clock.ms('fetch')).toBe(0)

    clock.start('fetch')
    advance(100) // the page fetch itself
    clock.pause('fetch')
    clock.start('upload')
    advance(250) // the page's evidence PUTs
    clock.stop('upload')
    clock.resume('fetch')
    advance(40) // the rest of the page loop
    clock.stop('fetch')

    // The upload is uploadMs only; the interrupted fetch span loses nothing
    // and is not charged for the PUTs (a run-level breakdown, not a sum that
    // double-counts the same wall clock).
    expect(clock.ms('upload')).toBe(250)
    expect(clock.ms('fetch')).toBe(140)
    // A direct stop ends the stage: a later resume must not reopen it.
    clock.pause('fetch')
    clock.stop('fetch')
    advance(999)
    clock.resume('fetch')
    expect(clock.ms('fetch')).toBe(140)
  })

  it('nests pauses so only the outermost resume reopens the fetch span (issue #115)', () => {
    const { now, advance } = fakeNow()
    const clock = new StageClock(now)

    clock.start('fetch')
    advance(100) // fetch work before either upload
    // Two concurrent uploaders pause the fetch span (the shape a future
    // concurrent uploader would have): the fetch span stays closed until BOTH
    // have resumed, so neither upload's time can leak into fetchMs.
    clock.pause('fetch')
    clock.pause('fetch')
    clock.start('upload')
    advance(250)
    clock.stop('upload')
    clock.resume('fetch') // the first uploader finishes: still paused
    expect(clock.ms('fetch')).toBe(100)
    clock.start('upload')
    advance(60)
    clock.stop('upload')
    clock.resume('fetch') // the last pause: the fetch span reopens here
    advance(40)
    clock.stop('fetch')

    // fetchMs is the 140 ms of actual fetch work, never the 310 ms of uploads.
    expect(clock.ms('upload')).toBe(310)
    expect(clock.ms('fetch')).toBe(140)
  })

  it('a direct stop clears a nested pause, so a later resume cannot reopen it (issue #115)', () => {
    const { now, advance } = fakeNow()
    const clock = new StageClock(now)

    clock.start('fetch')
    advance(100)
    clock.pause('fetch')
    clock.pause('fetch')
    clock.stop('fetch') // the stage is over — nesting included
    advance(1_000)
    clock.resume('fetch')
    clock.resume('fetch')
    expect(clock.ms('fetch')).toBe(100)
  })

  it('timedSleep attributes the requested wait to every clock and delegates', async () => {
    const { now } = fakeNow()
    const storeClock = new StageClock(now)
    const runClock = new StageClock(now)
    const slept: number[] = []

    const sleep = timedSleep([storeClock, runClock], async (ms) => {
      slept.push(ms)
    })
    await sleep(18_000)
    await sleep(4000)

    expect(slept).toEqual([18_000, 4000])
    expect(storeClock.sleepMs()).toBe(22_000)
    expect(runClock.sleepMs()).toBe(22_000)
  })

  it('snapshots carry the exact contract key sets, rounded and clamped', () => {
    const { now, advance } = fakeNow()
    const clock = new StageClock(now)
    clock.start('fetch')
    advance(100.6)
    clock.stop('fetch')
    clock.addSleep(4000.4)
    clock.add('ocr', 2500)

    const store = storeTimingSnapshot(clock, 12_345.6)
    expect(Object.keys(store).sort()).toEqual([
      'fetchMs',
      'ocrMs',
      'sleepMs',
      'totalMs',
      'uploadMs',
    ])
    expect(store).toEqual({ fetchMs: 101, ocrMs: 2500, uploadMs: 0, sleepMs: 4000, totalMs: 12346 })

    const run = runTimingSnapshot(clock, -3)
    expect(Object.keys(run).sort()).toEqual([
      'fetchMs',
      'matchMs',
      'ocrMs',
      'publishMs',
      'sleepMs',
      'taxonomyMs',
      'totalMs',
      'uploadMs',
    ])
    expect(run.totalMs).toBe(0) // a negative wall clock clamps, never lies
  })
})
