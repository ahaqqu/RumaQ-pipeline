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
 * reader's memory is this chunk, plus the one line currently being assembled
 * (capped at `RUN_TAIL_MAX_LINE_BYTES`), plus the `maxEvents`-line window — it
 * never materialises the file. Reading a 19.5 MB log whole cost 41 ms and
 * +23 MB RSS; the log is unbounded.
 */
export const RUN_TAIL_READ_CHUNK_BYTES = 64 * 1024

/**
 * The most bytes of one line the reader retains (issue #111 review A3). The
 * contract caps an event message at 8 000 chars and `ts` comes from the line's
 * leading ISO prefix, so a longer line's content can never reach the feed;
 * 32 KiB is 4 bytes × 8 000 chars, which guarantees the first 8 000 chars sit
 * inside the retained prefix for any encoding. The remaining bytes of a longer
 * line are scanned, not kept, so a log written without newlines costs this cap
 * instead of its own size. The scan covers the one whole-line reading — the
 * `error|fail` level token — so a truncated line's level stays identical too.
 */
export const RUN_TAIL_MAX_LINE_BYTES = 32 * 1024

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
 * `RUN_TAIL_READ_CHUNK_BYTES` chunk, one line being assembled (retained up to
 * `RUN_TAIL_MAX_LINE_BYTES`), and the `maxEvents`-line window (each entry
 * carrying the floor it starts from). A newline-free log is bounded by the
 * per-line cap too: its extra bytes are scanned for the level token, not kept.
 * The whole-file read this replaces held the file text plus every line.
 *
 * The line rule is the agent's `pumpLines` rule: every `\n`-terminated line,
 * plus the final unterminated remainder (if any), and never an extra empty line
 * for a trailing newline. Line N here is therefore event seq N there.
 *
 * Issue #106: the timestamp clamp also starts at the log's FIRST line, not at
 * the window's first line, so a line that both reporters carry gets the same
 * `ts` from each (the running floor depends on the log content alone). The
 * chain is advanced for every line as it is read; a window entry then stamps
 * through `lineToEvent` with the floor that was current BEFORE it, which is the
 * same event the agent's single-stamper recursion produces (no event objects
 * are allocated for lines outside the window).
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
    // so `lineToEvent` can stamp it exactly as the agent's recursion would.
    // `shift` is cheap here — production's window is 100 lines.
    type WindowEntry = {
      seq: number
      line: string
      floorTs: string | undefined
      errorToken: boolean
    }
    const window: WindowEntry[] = []
    // The line currently being assembled. Only its retained prefix is kept;
    // `lineErrorToken` records an `error|fail` match in the dropped remainder.
    let lineChunks: Buffer[] = []
    let lineBytes = 0
    let lineErrorToken = false
    // The last <= 4 bytes of the RETAINED prefix, rolled across pieces. A
    // token straddling the cap cut can have at most 4 chars retained, and the
    // cut is not aligned to the 64 KiB read chunk, so those chars may sit in
    // an earlier piece — or the cap may be filled exactly at a chunk boundary,
    // where no partial piece exists at all (issue #111 review A1').
    const retainedTail: number[] = []
    let scanSeeded = false
    // Rolling ASCII match state for the dropped bytes. `byte | 0x20` folds
    // A-Z onto a-z; every non-letter stays non-matching (bytes >= 0x80 can
    // never spell an ASCII token), so this is the agent's /error|fail/i test.
    let errorMatch = 0
    let failMatch = 0
    const resetLine = (): void => {
      lineChunks = []
      lineBytes = 0
      lineErrorToken = false
      retainedTail.length = 0
      scanSeeded = false
      errorMatch = 0
      failMatch = 0
    }
    const scanByte = (byte: number): void => {
      if (lineErrorToken) return
      const folded = byte | 0x20
      if (folded === 0x65 /* e */) errorMatch = 1
      else if (errorMatch === 1 && folded === 0x72 /* r */) errorMatch = 2
      else if (errorMatch === 2 && folded === 0x72 /* r */) errorMatch = 3
      else if (errorMatch === 3 && folded === 0x6f /* o */) errorMatch = 4
      else if (errorMatch === 4 && folded === 0x72 /* r */) lineErrorToken = true
      else errorMatch = 0
      if (folded === 0x66 /* f */) failMatch = 1
      else if (failMatch === 1 && folded === 0x61 /* a */) failMatch = 2
      else if (failMatch === 2 && folded === 0x69 /* i */) failMatch = 3
      else if (failMatch === 3 && folded === 0x6c /* l */) lineErrorToken = true
      else failMatch = 0
    }
    const scanBytes = (bytes: Buffer): void => {
      for (let index = 0; index < bytes.length && !lineErrorToken; index++) {
        scanByte(bytes[index]!)
      }
    }
    /** Remember the last <= 4 bytes kept, across pieces. */
    const noteRetained = (bytes: Buffer): void => {
      for (let index = Math.max(0, bytes.length - 4); index < bytes.length; index++) {
        retainedTail.push(bytes[index]!)
        if (retainedTail.length > 4) retainedTail.shift()
      }
    }
    /** Feed the rolled lookback to the scan, once, before the first dropped byte. */
    const seedScan = (): void => {
      if (scanSeeded) return
      scanSeeded = true
      for (const byte of retainedTail) scanByte(byte)
    }
    const appendLine = (piece: Buffer): void => {
      const room = RUN_TAIL_MAX_LINE_BYTES - lineBytes
      if (room <= 0) {
        // The cap was already reached — possibly exactly at a chunk boundary,
        // so the tail from the last retained piece is all the lookback there
        // is (the `piece.length > room` branch below never ran).
        seedScan()
        scanBytes(piece)
        return
      }
      if (piece.length > room) {
        const keep = piece.subarray(0, room)
        lineChunks.push(Buffer.from(keep))
        lineBytes = RUN_TAIL_MAX_LINE_BYTES
        // The retained tail as it stands AT the cut: earlier pieces + the kept
        // prefix of this one.
        noteRetained(keep)
        seedScan()
        scanBytes(piece.subarray(room))
        return
      }
      lineChunks.push(Buffer.from(piece))
      lineBytes += piece.length
      noteRetained(piece)
    }
    const consume = (line: string, errorToken: boolean): void => {
      const floorTs = chain.floorTs
      logStamp(line, chain)
      if (limit > 0) {
        window.push({ seq, line, floorTs, errorToken })
        if (window.length > limit) window.shift()
      }
      seq++
    }
    const finishLine = (): void => {
      // At most RUN_TAIL_MAX_LINE_BYTES: bounded, unlike the whole line.
      consume(Buffer.concat(lineChunks).toString('utf8'), lineErrorToken)
      resetLine()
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
        // Common case: a whole line inside one chunk and under the cap needs
        // no assembly at all.
        if (lineBytes === 0 && piece.length <= RUN_TAIL_MAX_LINE_BYTES) {
          consume(piece.toString('utf8'), false)
        } else {
          appendLine(piece)
          finishLine()
        }
        start = newline + 1
      }
      if (start < bytesRead) appendLine(view.subarray(start))
    }
    // An unterminated final line is still a line (the agent's `pumpLines`
    // emits the remainder too); a file ending in `\n` adds no empty line, and
    // `lineBytes` is 0 exactly when there is no unterminated content.
    if (lineBytes > 0) finishLine()
    if (window.length === 0) return []
    return window.map((entry) => {
      const event = lineToEvent(entry.seq, entry.line, 'stdout', now, entry.floorTs)
      // A token in the dropped remainder can only add the error level to the
      // retained prefix's result; the message and ts come from the prefix.
      return entry.errorToken ? { ...event, level: 'error' as const } : event
    })
  } catch {
    // An unreadable log is "nothing to tail", exactly as the whole-file read
    // treated it; the fallback must never take the run down.
    return null
  } finally {
    await handle.close().catch(() => undefined)
  }
}
