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
// Issue #106: `seq` is authoritative, and `ts` is now stamped monotonic with
// it. The log is one file both of the run's stdio streams are redirected into,
// and stdout is buffered while stderr is not — so a line stamped 4 ms earlier
// can reach the file after a line stamped later (QA #103: seq 17 carried a
// timestamp 4 ms BEFORE seq 14–16). seq is the file order and stays the
// ordering key; the emitted `ts` never moves backwards (see `effectiveTs`), so
// a consumer that renders the feed in seq order never shows time running
// backwards. `normalizeEventBatch` is the same rule enforced at the emission
// boundary.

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

const ISO_PREFIX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?/

/**
 * Parse an event timestamp for ORDERING, not for display. The prefix regex
 * above cannot capture a zone offset, so a stamp without a trailing `Z`
 * (a third-party line, not the pipeline's own `toISOString`) is compared as
 * UTC rather than as the host's local time.
 */
function tsMs(ts: string): number {
  return Date.parse(ts.endsWith('Z') ? ts : `${ts}Z`)
}

/**
 * The effective timestamp of one log line (issue #106), never earlier than the
 * previous event's `ts` (`floorTs`).
 *
 * - A line with an ISO prefix carries its own stamp — the pipeline writes
 *   `<toISOString()> [label] message`, so the prefix is the instant the line
 *   was logged.
 * - A line WITHOUT a prefix inherits `floorTs` when the feed has one. Those
 *   are the raw stderr lines (a CLI guard, a signal report) written in the
 *   same breath as the line before them; inheriting keeps the stamp derived
 *   from the log content alone, so the agent's live batch and the run's
 *   fallback tail stamp the same line identically. With no earlier event (the
 *   log's first line) it falls back to `now()`.
 * - A prefix EARLIER than the floor is clamped forward to the floor. That is
 *   the QA #103 case: stderr is unbuffered while stdout is buffered, so a line
 *   stamped 4 ms earlier can be written after one stamped later. Its seq (the
 *   file order) is unchanged — seq stays authoritative — and the emitted
 *   timestamp simply cannot precede its predecessor's.
 */
function effectiveTs(line: string, now: () => Date, floorTs: string | undefined): string {
  const own = ISO_PREFIX.exec(line)?.[0] ?? null
  if (own === null) return floorTs ?? now().toISOString()
  if (floorTs === undefined) return own
  const ownMs = tsMs(own)
  const floorMs = tsMs(floorTs)
  // Uncomparable stamps keep the line's own value: the contract's ISO regex
  // makes this unreachable in practice, and a bad clock format must never
  // silently rewrite a timestamp.
  if (Number.isNaN(ownMs) || Number.isNaN(floorMs) || ownMs >= floorMs) return own
  return floorTs
}

/**
 * One captured output line = one event (docs/plan/scrape-now.md §2).
 *
 * `floorTs` is the previous event's effective `ts` (issue #106). Pass it on
 * every line of a stream so `ts` stays monotonic with `seq`; omit it for a
 * one-off line (a fresh feed).
 */
export function lineToEvent(
  seq: number,
  line: string,
  source: 'stdout' | 'stderr',
  now: () => Date = () => new Date(),
  floorTs?: string
): RunLogEvent {
  const trimmed = line.replace(/\r$/, '')
  const level: RunLogEvent['level'] =
    source === 'stderr' || /error|fail/i.test(trimmed) ? 'error' : 'info'
  return {
    seq,
    ts: effectiveTs(trimmed, now, floorTs),
    level,
    // Contract cap; a longer line is truncated, never rejected.
    message: trimmed.slice(0, 8000),
  }
}

/**
 * Normalise an event batch at the emission boundary (issue #106).
 *
 * Orders the batch by `seq` (stable for equal seqs, which the producer never
 * generates) and clamps `ts` to be non-decreasing in that order. The
 * producers already stamp monotonically, so this is the belt-and-braces rule
 * the contract leaves implicit: whatever a batch carries, what leaves this
 * process is ordered by seq and its timestamps never disagree with that order.
 * `seq` itself is untouched — it is the dedupe key and stays authoritative.
 *
 * Returns a new array; the input is left alone (a failed POST re-buffers the
 * original events and the next attempt normalises again).
 */
export function normalizeEventBatch(events: readonly RunLogEvent[]): RunLogEvent[] {
  const ordered = events
    .map((event, index) => ({ event, index }))
    .sort((a, b) => a.event.seq - b.event.seq || a.index - b.index)
    .map(({ event }) => event)
  let floorTs: string | undefined
  let floorMs = Number.NaN
  return ordered.map((event) => {
    // The first event, and any stamp that cannot be compared, stands as
    // stamped and becomes the next floor.
    if (floorTs === undefined || Number.isNaN(floorMs)) {
      floorTs = event.ts
      floorMs = tsMs(event.ts)
      return event
    }
    const ownMs = tsMs(event.ts)
    if (Number.isNaN(ownMs) || ownMs >= floorMs) {
      floorTs = event.ts
      floorMs = ownMs
      return event
    }
    return { ...event, ts: floorTs }
  })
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
 * `ts` from each (the running floor depends on the log content alone). Only
 * the skipped head is walked for its floor — no event objects are allocated
 * for lines outside the window.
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
  let floorTs: string | undefined
  for (let index = 0; index < start; index++) {
    floorTs = effectiveTs(lines[index]!, now, floorTs)
  }
  const events: RunLogEvent[] = []
  for (let index = start; index < lines.length; index++) {
    const event = lineToEvent(index, lines[index]!, 'stdout', now, floorTs)
    floorTs = event.ts
    events.push(event)
  }
  return events
}
