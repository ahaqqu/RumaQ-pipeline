// The run's own final operator tail (issue #105), and the event shaping it
// shares with the agent (docs/plan/scrape-now.md §2).
//
// The agent tails `<stateDir>/runs/<command>.log` and posts its lines as
// events. A deploy restarts the agent; if that happens mid-run the tailer is
// gone and the run's closing lines — the per-store summary, the match summary,
// "published N prices" — used to stay in the file only. The run already posts
// its own finish (issue #56), so it can post its final batch through the same
// ingest channel before that finish.
//
// The dedupe key is the one the Worker uses: `(command_id, seq)`, with seq the
// zero-based line number in the run log. The agent numbers the lines it reads
// from the start of the same file, so a line posted by both carries the same
// seq and the Worker's `ON CONFLICT DO NOTHING` keeps one row. This module is
// therefore the ONE definition of "a log line is an event": the run and the
// agent must number alike, and they must derive `ts`/`level` alike.
//
// Issue #106: `seq` is authoritative, and `ts` is stamped monotonic with it
// wherever the log itself carries a timestamp. The log is one file both of the
// run's stdio streams are redirected into, and stdout is buffered while stderr
// is not — so a line stamped 4 ms earlier can reach the file after a line
// stamped later (QA #103: seq 17 carried a timestamp 4 ms BEFORE seq 14–16).
// seq is the file order and stays the ordering key; a line's timestamp is
// clamped forward to the newest ISO prefix already seen (see `logStamp`).
//
// Two deliberate limits of that clamp, both documented in docs/DEPLOY.md:
//
// - Only a line's OWN ISO prefix may become the clamp floor. A prefixless line
//   (a runtime warning, a raw stderr write) inherits the floor when one exists,
//   but takes the reporter's clock when the log has no prefix yet and NEVER
//   raises the floor. The fallback runs at finish time, so letting its clock
//   become the floor would pin every later line to the finish instant.
// - The clamp is unbounded forward (a forward clock step or a third-party line
//   parsed later pins subsequent events until the clock catches up) and a
//   backward NTP step flattens the feed's time column. That is inherent to
//   "ts never moves backwards"; seq stays the order.

import { readFile } from 'node:fs/promises'

/** The contract's `scrapeEventsPostSchema.events` cap (and the agent's batch). */
export const RUN_TAIL_MAX_EVENTS = 100

/** One event as the agent has always shaped it (contract `scrapeEventSchema`). */
export type RunLogEvent = {
  seq: number
  ts: string
  level: 'info' | 'error'
  message: string
}

/**
 * A line's leading ISO timestamp, including its zone designator when it has
 * one (`Z`, `+07:00`, `-0700`) so the emitted `ts` denotes the real instant and
 * ordering compares instants, not wall-clock digits. A prefix without a zone
 * is treated as UTC by `tsMs`.
 */
const ISO_PREFIX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/

/** Does a stamp carry an explicit zone? (The prefix regex allows it to be absent.) */
const ZONED = /(?:Z|[+-]\d{2}:?\d{2})$/

/**
 * Parse an event timestamp for ORDERING, not for display. A stamp without a
 * zone designator (a third-party line, not the pipeline's own `toISOString`)
 * is compared as UTC rather than as the host's local time.
 */
function tsMs(ts: string): number {
  return Date.parse(ZONED.test(ts) ? ts : `${ts}Z`)
}

/**
 * The monotonic stamp chain of one feed (issue #106). `floorTs` is the newest
 * ISO timestamp the LOG has carried — never a reporter clock.
 */
type StampChain = { floorTs: string | undefined }

/**
 * The log-derived stamp for one line, or null when the line carries no ISO
 * prefix. A line whose prefix predates the floor is clamped forward to it; a
 * newer prefix becomes the new floor. Only this function may raise `floorTs`,
 * which is what keeps the chain derived from the log content alone — so the
 * agent's live batch and the run's finish fallback stamp a shared line alike.
 *
 * Uncomparable stamps (`Date.parse` failures) stand as stamped and replace the
 * floor: the contract's ISO regex makes that unreachable in practice, and a bad
 * clock format must never silently rewrite a timestamp.
 */
function logStamp(line: string, chain: StampChain): string | null {
  const own = ISO_PREFIX.exec(line)?.[0] ?? null
  if (own === null) return null
  const floorTs = chain.floorTs
  if (floorTs === undefined) {
    chain.floorTs = own
    return own
  }
  const ownMs = tsMs(own)
  const floorMs = tsMs(floorTs)
  if (Number.isNaN(ownMs) || Number.isNaN(floorMs) || ownMs >= floorMs) {
    chain.floorTs = own
    return own
  }
  return floorTs
}

/** Build one event from a line, stamped through `chain` (issue #106 rules). */
function eventFor(
  seq: number,
  line: string,
  source: 'stdout' | 'stderr',
  now: () => Date,
  chain: StampChain
): RunLogEvent {
  const trimmed = line.replace(/\r$/, '')
  const level: RunLogEvent['level'] =
    source === 'stderr' || /error|fail/i.test(trimmed) ? 'error' : 'info'
  return {
    seq,
    // A prefixless line inherits the last log stamp; with no prefix seen yet it
    // takes the reporter's own clock and (crucially) does not become the floor.
    ts: logStamp(trimmed, chain) ?? chain.floorTs ?? now().toISOString(),
    level,
    // Contract cap; a longer line is truncated, never rejected.
    message: trimmed.slice(0, 8000),
  }
}

/** One event stamper per feed: the agent's running floor, and the run's tail. */
export type EventStamper = {
  /** Stamp the next log line. `seq` is the caller's line number. */
  stamp: (seq: number, line: string, source: 'stdout' | 'stderr') => RunLogEvent
}

/**
 * Create the monotonic stamper for one command feed (issue #106).
 *
 * `initialFloorTs` seeds the chain when the caller already stamped a prefix of
 * the log (`readRunLogTail` derives its head floor that way); it must be
 * log-derived. The agent uses one stamper per command, so the floor carries
 * across batches.
 */
export function createEventStamper(
  now: () => Date = () => new Date(),
  initialFloorTs?: string
): EventStamper {
  const chain: StampChain = { floorTs: initialFloorTs }
  return { stamp: (seq, line, source) => eventFor(seq, line, source, now, chain) }
}

/**
 * One captured output line = one event (docs/plan/scrape-now.md §2).
 *
 * A one-shot convenience over `createEventStamper`: no running floor. Pass
 * `floorTs` — the previous event's LOG-DERIVED timestamp — to clamp this line
 * against it; omit it for a fresh feed. Long-lived feeds should keep a stamper
 * instead, so a prefixless line can never be mistaken for a floor.
 */
export function lineToEvent(
  seq: number,
  line: string,
  source: 'stdout' | 'stderr',
  now: () => Date = () => new Date(),
  floorTs?: string
): RunLogEvent {
  return eventFor(seq, line, source, now, { floorTs })
}

/**
 * Split a complete run log into the lines the agent would have seen. The
 * agent's `pumpLines` emits every `\n`-terminated line and the final unterminated
 * remainder (if any), and never an extra empty line for a trailing newline;
 * this is that rule, so line N here is event seq N there.
 */
export function splitRunLogLines(text: string): string[] {
  if (text.length === 0) return []
  const lines = text.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  return lines
}

/**
 * Read the last `maxEvents` lines of a run log as events, numbered from the
 * file's first line so they collide with the agent's copies on `(command, seq)`.
 *
 * The whole file is read because the seq of a tail line is its line number — a
 * byte-offset seek could not number it without counting the head anyway. The
 * log is one operator-sized file per run, read exactly once at finish, and
 * `RUN_TAIL_MAX_EVENTS` bounds what is held.
 *
 * Issue #106: the timestamp clamp also starts at the log's FIRST line, not at
 * the window's first line, so a line that both reporters carry gets the same
 * `ts` from each (the running floor depends on the log content alone). Only the
 * skipped head is walked for its floor — no event objects are allocated for
 * lines outside the window, and a prefixless head line is skipped without even
 * reading the clock (it can never raise the floor).
 *
 * Null when the file cannot be read: no log, nothing tailed this run (a direct
 * CLI run), so there is no tail to own.
 */
export async function readRunLogTail(
  logPath: string,
  maxEvents: number = RUN_TAIL_MAX_EVENTS,
  now: () => Date = () => new Date()
): Promise<RunLogEvent[] | null> {
  let text: string
  try {
    text = await readFile(logPath, 'utf8')
  } catch {
    return null
  }
  const lines = splitRunLogLines(text)
  const start = Math.max(0, lines.length - maxEvents)
  const head: StampChain = { floorTs: undefined }
  for (let index = 0; index < start; index++) {
    // Prefixless lines contribute nothing to the floor and must not consult
    // the finish clock: see the module header.
    logStamp(lines[index]!, head)
  }
  const stamper = createEventStamper(now, head.floorTs)
  const events: RunLogEvent[] = []
  for (let index = start; index < lines.length; index++) {
    events.push(stamper.stamp(index, lines[index]!, 'stdout'))
  }
  return events
}
