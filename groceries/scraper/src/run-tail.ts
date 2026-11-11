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

/** One captured output line = one event (docs/plan/scrape-now.md §2). */
export function lineToEvent(
  seq: number,
  line: string,
  source: 'stdout' | 'stderr',
  now: () => Date = () => new Date()
): RunLogEvent {
  const trimmed = line.replace(/\r$/, '')
  const parsed = ISO_PREFIX.test(trimmed)
    ? trimmed.slice(0, ISO_PREFIX.exec(trimmed)![0].length)
    : null
  const level: RunLogEvent['level'] =
    source === 'stderr' || /error|fail/i.test(trimmed) ? 'error' : 'info'
  return {
    seq,
    ts: parsed ?? now().toISOString(),
    level,
    // Contract cap; a longer line is truncated, never rejected.
    message: trimmed.slice(0, 8000),
  }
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
  return lines.slice(start).map((line, index) => lineToEvent(start + index, line, 'stdout', now))
}
