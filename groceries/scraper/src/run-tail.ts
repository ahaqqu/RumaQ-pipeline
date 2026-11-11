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

import { open, type FileHandle } from 'node:fs/promises'

/** The contract's `scrapeEventsPostSchema.events` cap (and the agent's batch). */
export const RUN_TAIL_MAX_EVENTS = 100

/**
 * Bytes per chunk of the tail reader's streaming pass (issue #111 A4). The
 * reader's memory is this chunk, plus at most the one line that spans a chunk
 * boundary, plus the `maxEvents`-line window — never the whole file. Reading a
 * 19.5 MB log whole cost 41 ms and +23 MB RSS; the log is unbounded.
 */
export const RUN_TAIL_READ_CHUNK_BYTES = 64 * 1024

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
 * Read the last `maxEvents` lines of a run log as events, numbered from the
 * file's first line so they collide with the agent's copies on `(command, seq)`.
 *
 * One forward streaming pass (issue #111 A4). The file still has to be walked
 * end to end — a tail line's seq is its line number, and the timestamp floor
 * starts at the log's FIRST line — so a reverse read would save no I/O; it
 * would only add offset arithmetic. What is bounded here is MEMORY: one
 * `RUN_TAIL_READ_CHUNK_BYTES` chunk, one line spanning a chunk boundary, and
 * the `maxEvents`-line window (each entry carrying the floor it starts from).
 * The whole-file read this replaces held every line plus the file text.
 *
 * The line rule is the agent's `pumpLines` rule: every `\n`-terminated line,
 * plus the final unterminated remainder (if any), and never an extra empty line
 * for a trailing newline. Line N here is therefore event seq N there.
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
  let handle: FileHandle
  try {
    handle = await open(logPath, 'r')
  } catch {
    return null
  }
  try {
    const limit = Math.max(0, maxEvents)
    const chain: StampChain = { floorTs: undefined }
    // seq is the file's line index: every line advances it, including the head
    // lines that only exist for their timestamp floor.
    let seq = 0
    // The last `limit` lines: each entry remembers the floor BEFORE its line,
    // so the finished window can be stamped exactly as the old two-phase walk
    // stamped it. `shift` is cheap here — production's window is 100 lines.
    const window: Array<{ seq: number; line: string; floorTs: string | undefined }> = []
    // Bytes of the line that is still unterminated at the end of a chunk.
    // Newline bytes are ASCII and never appear inside a UTF-8 sequence, so
    // lines can be split on bytes and decoded whole.
    let pending: Buffer[] = []
    const consume = (line: string): void => {
      const floorTs = chain.floorTs
      logStamp(line, chain)
      if (limit > 0) {
        window.push({ seq, line, floorTs })
        if (window.length > limit) window.shift()
      }
      seq++
    }
    const chunk = Buffer.allocUnsafe(RUN_TAIL_READ_CHUNK_BYTES)
    for (;;) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null)
      if (bytesRead === 0) break
      const view = chunk.subarray(0, bytesRead)
      let start = 0
      for (;;) {
        const newline = view.indexOf(0x0a, start)
        if (newline === -1) break
        const piece = view.subarray(start, newline)
        if (pending.length === 0) {
          consume(piece.toString('utf8'))
        } else {
          // The chunk buffer is reused by the next read, so the tail of this
          // line must be copied before it is joined with the previous chunks.
          pending.push(Buffer.from(piece))
          consume(Buffer.concat(pending).toString('utf8'))
          pending = []
        }
        start = newline + 1
      }
      if (start < bytesRead) pending.push(Buffer.from(view.subarray(start)))
    }
    // An unterminated final line is still a line (the agent's `pumpLines`
    // emits the remainder too); a file ending in `\n` adds no empty line.
    if (pending.length > 0) consume(Buffer.concat(pending).toString('utf8'))
    if (window.length === 0) return []
    const events: RunLogEvent[] = []
    const stamper = createEventStamper(now, window[0]!.floorTs)
    for (const entry of window) {
      events.push(stamper.stamp(entry.seq, entry.line, 'stdout'))
    }
    return events
  } catch {
    // An unreadable log is "nothing to tail", exactly as the whole-file read
    // treated it; the fallback must never take the run down.
    return null
  } finally {
    await handle.close().catch(() => undefined)
  }
}
