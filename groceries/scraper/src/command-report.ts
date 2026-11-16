// The run reports its own outcome (issue #56) — the half of the deploy-safe
// design that lives in the run, not in the agent.
//
// Background: the Scrape Now agent claims a command and spawns the run as a
// child. Until #56 the agent was the run's only reporter: every deploy or
// `systemctl restart rumaq-scraper-agent` killed the whole unit cgroup
// (systemd's default KillMode=control-group) 40–90 minutes before the run
// could finish, so the run vanished mid-flight and its `scrape_commands` row
// stayed `running` until the Worker's 2 h stale sweep — which also made every
// new `POST /api/admin/scrape` 409 for those two hours.
//
// The fix has two halves:
//   1. the agent spawns the run detached with its stdio on a log FILE (not a
//      pipe the agent owns), so the agent's death cannot kill the run and the
//      run's writes cannot hit EPIPE (agent.ts);
//   2. the run reports its own terminal state here. Whoever observes the end
//      of the run, the row reaches a terminal state: the agent's post is only
//      a backstop for a run that died before it could report.
//
// The finish POST is idempotent at the Worker (only `running → terminal`, a
// repeat is ignored), so the agent and the run may both post without any
// coordination. They must not, however, post in the WRONG ORDER: the Worker
// refuses events for a terminal command (409, non-retryable), so a finish that
// overtakes the agent's last event batch silently drops the run's summary lines
// (issue #56 review A1 — 5 of 43 lines on a measured run). The run therefore
// ends its log with `<log>.end`, waits for the agent's `<log>.drained` ack, and
// only reports itself when no agent answers. See `handOff` below.
//
// Issue #105: when the run does report itself it now owns the final EVENT
// batch too, not only the finish. A deploy that restarts the agent mid-run
// used to leave the tail in the file only; the run reads the last lines of its
// own log and posts them through the same ingest channel before its finish.
// Both reporters number a line by its zero-based index in the log, so a line
// both of them posted dedupes on the Worker's `(command_id, seq)` key
// (run-tail.ts is the shared definition).
//
// Only the command-queue path opts in: the nightly unit passes no
// `--command-id`, so `createCommandReporter` returns null and the nightly's
// behaviour is untouched. The base URL and bearer are derived from the same
// RUMAQ_INGEST_URL / RUMAQ_INGEST_SECRET the run already inherits — no new env
// vars, same derivation as the agent (deriveScrapeBase, which lives here so
// the run bundle does not have to import the agent).

import { access, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { readRunLogTail } from './run-tail.js'
import { POST_ATTEMPTS, POST_TIMEOUT_MS, postJson, type FetchLike } from './util/post.js'
import type { LogFn } from './util/log.js'

/**
 * A command id we are willing to put in a URL path and a log file name. The
 * Worker generates UUIDs; the looser shape is future-proof but still excludes
 * `/`, `.` and whitespace.
 */
export const COMMAND_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/

/** The contract's `scrapeFinishSchema.error` cap (≤2000 chars). */
export const FINISH_ERROR_MAX = 2000

/**
 * Per-POST timeout for the run's own terminal report. Shorter than the scrape
 * policy (`POST_TIMEOUT_MS` in util/post.ts): the run is finishing anyway and
 * the finish is idempotent, so a slow one must not keep the process alive. The
 * rescue tail BEFORE it is not held to this — see `postTail`.
 */
export const FINISH_POST_TIMEOUT_MS = 10_000

export type ScrapeCommandFinish = {
  status: 'success' | 'failed'
  exitCode: 0 | 1 | 2
  error: string | null
  logTruncated?: boolean
}

/** …/api/internal/ingest/prices → <origin>/api/internal/scrape */
export function deriveScrapeBase(ingestUrl: string): string {
  const marker = '/api/internal/ingest/'
  const idx = ingestUrl.indexOf(marker)
  const origin = idx >= 0 ? ingestUrl.slice(0, idx) : ingestUrl.replace(/\/+$/, '')
  return `${origin}/api/internal/scrape`
}

/** The finish route the agent owns today and the run now owns for itself. */
export function commandFinishUrl(ingestUrl: string, commandId: string): string {
  return `${deriveScrapeBase(ingestUrl)}/commands/${commandId}/finish`
}

/** The events route the agent tailed into; the run owns the final batch (#105). */
export function commandEventsUrl(ingestUrl: string, commandId: string): string {
  return `${deriveScrapeBase(ingestUrl)}/commands/${commandId}/events`
}

/** The pipeline-clamp rule: only 0 (ok) and 2 (quota) survive, the rest is 1. */
export function clampScrapeExitCode(code: number | null | undefined): 0 | 1 | 2 {
  if (code === 0) return 0
  if (code === 2) return 2
  return 1
}

/** Trim the error to the contract's cap, keeping the failure's head. */
export function clampScrapeError(error: string | null | undefined): string | null {
  if (error === null || error === undefined) return null
  const trimmed = error.trim()
  if (trimmed.length === 0) return null
  return trimmed.length > FINISH_ERROR_MAX ? trimmed.slice(0, FINISH_ERROR_MAX) : trimmed
}

// --- the run log and its handshake markers (issues #56, #90) ------------------
//
// The run's stdout/stderr are a FILE the agent tails (agent.ts), which is what
// lets the run outlive its supervisor. Files beside it carry the ordering
// handshake A1 needs:
//
//   <log>.end      written by the RUN once it has finished writing the log
//                  (content: its terminal outcome) — the agent stops tailing
//                  there, drains, and posts; the run is still alive. The
//                  notable addition is the #102 cap warning, which can only be
//                  known after the wait: it is written after `.end` and the
//                  run's own fallback batch (issue #105) carries it to the feed.
//   <log>.draining written by the AGENT while the drain makes progress (a
//                  heartbeat, issue #90) — the run renews its wait while this
//                  file keeps moving, so a live but slow agent (a 30 s POST)
//                  still delivers the tail
//   <log>.drained  written by the AGENT once the log's events are posted and
//                  the finish is terminal — the run then exits without posting
//
// With no agent (a deploy killed it, a direct CLI run) `<log>.drained` never
// appears and the heartbeat stops moving, so the run reports itself after a
// bounded stall — not after a fixed wall clock. The wait is what keeps the
// ordering on every path: events, then the terminal state. Issue #102 adds the
// other bound: a live agent whose drain never settles is cut off at
// DRAIN_MAX_WAIT_MS (see that constant for the sizing), and issue #105 makes
// the run the owner of the final event batch whenever it has to report itself.

/** Marker suffixes beside `<stateDir>/runs/<command>.log`. */
export const RUN_LOG_END_SUFFIX = '.end'
/** The agent's drain heartbeat (issue #90): the run renews its wait while it moves. */
export const RUN_LOG_DRAINING_SUFFIX = '.draining'
export const RUN_LOG_DRAINED_SUFFIX = '.drained'

/**
 * The atomic marker write's temp tail: `<marker>.<pid>.tmp` (issue #81 D6).
 * `writeRunEnd` renames the temp onto the marker, so a crash between the two
 * leaves one file per crash behind until the run-log prune sweeps it.
 */
const MARKER_TEMP_TAIL = /\.\d+\.tmp$/

/** `<marker>.<pid>.tmp` — the temp `writeRunEnd` renames onto `<marker>`. */
export function runLogMarkerTempPath(markerPath: string, pid: number = process.pid): string {
  return `${markerPath}.${pid}.tmp`
}

/**
 * The `<command>.log` a handshake marker (`.end`, `.draining`, `.drained`) or
 * its atomic-write temp belongs to; null for any other directory entry. The
 * run-log prune deletes an entry exactly when this owner is gone, so the
 * marker naming is decided here, next to the writer that produces it.
 */
export function runLogMarkerOwner(name: string): string | null {
  const temp = MARKER_TEMP_TAIL.exec(name)
  const markerName = temp === null ? name : name.slice(0, -temp[0].length)
  const marker = markerName.endsWith(RUN_LOG_END_SUFFIX)
    ? RUN_LOG_END_SUFFIX
    : markerName.endsWith(RUN_LOG_DRAINING_SUFFIX)
      ? RUN_LOG_DRAINING_SUFFIX
      : markerName.endsWith(RUN_LOG_DRAINED_SUFFIX)
        ? RUN_LOG_DRAINED_SUFFIX
        : null
  return marker === null ? null : markerName.slice(0, -marker.length)
}

/** How long a finished run waits for the agent's ack before reporting itself. */
export const DEFAULT_DRAIN_TIMEOUT_MS = 15_000

/**
 * The absolute ceiling on the drain wait, however healthy the heartbeat looks
 * (issue #102). The quiet window above bounds a DEAD agent; this bounds a LIVE
 * agent whose drain never settles (an outbox flush that never reaches the
 * terminal ack, an events POST retry loop).
 *
 * This doc-comment is the one place the 120 s is justified — the other comments
 * and docs/DEPLOY.md point here instead of restating it (issue #111 B3).
 *
 * - One events batch is `POST_TIMEOUT_MS` × `POST_ATTEMPTS` (30 s × 3, plus
 *   the 1 s/2 s backoff) ≈ 93 s. Anything below that would cut off a
 *   legitimately slow POST chain — the exact #81/#90 case this handshake
 *   exists to protect.
 * - The cap bounds the agent's WHOLE drain, not one POST: a clean events flush
 *   followed by a slow finish chain is ≈186 s worst case, so the cap can expire
 *   mid-finish. That case is safe: the events are already in and the run's
 *   fallback batch dedupes. The lossy mode is an events flush that has NOT
 *   completed; the run can then only post the last `RUN_TAIL_MAX_EVENTS` lines.
 * - 120 s is 8× the quiet window, so a dead agent is still bounded by silence
 *   long before it, and far below RUN_DEADLINE_MS (90 min), so the cap can
 *   never become the run's real deadline.
 *
 * It is measured from the start of the wait (the `.end` write), not from the
 * agent's clock.
 */
export const DRAIN_MAX_WAIT_MS = 120_000

/** A stopping run (SIGTERM/SIGINT) waits less: its supervisor is often the one stopping. */
export const SIGNAL_DRAIN_TIMEOUT_MS = 5_000

/** Poll cadence for both halves of the handshake. */
export const RUN_HANDSHAKE_POLL_MS = 100

export type RunLogPaths = {
  /** `<stateDir>/runs/<command>.log` — the agent's event source. */
  logPath: string
  /** `<logPath>.end` — the run's "my log is complete" marker + outcome. */
  endPath: string
  /** `<logPath>.draining` — the agent's drain heartbeat (issue #90). */
  drainingPath: string
  /** `<logPath>.drained` — the agent's "events + finish are in" ack. */
  drainedPath: string
}

/** The handshake paths for a known log path (the agent's side). */
export function runLogPathsFor(logPath: string): RunLogPaths {
  return {
    logPath,
    endPath: `${logPath}${RUN_LOG_END_SUFFIX}`,
    drainingPath: `${logPath}${RUN_LOG_DRAINING_SUFFIX}`,
    drainedPath: `${logPath}${RUN_LOG_DRAINED_SUFFIX}`,
  }
}

/** The three paths for a command (the run's side; same rule as the agent). */
export function runLogPaths(stateDir: string, commandId: string): RunLogPaths {
  const safe = COMMAND_ID_PATTERN.test(commandId)
    ? commandId
    : commandId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64) || 'run'
  return runLogPathsFor(path.join(stateDir, 'runs', `${safe}.log`))
}

/** `<stateDir>/runs/<command>.log`, with the id made safe for a path. */
export function runLogPath(stateDir: string, commandId: string): string {
  return runLogPaths(stateDir, commandId).logPath
}

async function isFile(target: string): Promise<boolean> {
  try {
    await access(target)
    return true
  } catch {
    return false
  }
}

/**
 * Publications of `<log>.end` still in flight, per marker path. Two writers
 * share one process — a finish and a signal report racing inside the drain
 * window (issue #137) — and one temp name (`<marker>.<pid>.tmp`), so the
 * check-then-rename below is only first-writer-wins if they cannot interleave:
 * each publication is chained behind the previous one on the same marker.
 * Cross-process there is nothing to chain: the lock serialises runs, so one
 * command id has one writer, and the agent never writes `.end`.
 */
const runEndPublications = new Map<string, Promise<boolean>>()

/**
 * One publication, on the (serialised) writer chain: first writer wins
 * (issue #137, audit M2 — terminal is immutable), so a published outcome is
 * THE run's terminal state and is never replaced. A malformed `.end` (never
 * produced by the atomic write, but possible by hand) is still rewritten, as
 * it always was.
 */
async function publishRunEndOnce(
  paths: RunLogPaths,
  outcome: ScrapeCommandFinish
): Promise<boolean> {
  if ((await readRunEnd(paths)) !== null) return true
  const temp = runLogMarkerTempPath(paths.endPath)
  try {
    await writeFile(
      temp,
      JSON.stringify({
        status: outcome.status,
        exitCode: outcome.exitCode,
        error: clampScrapeError(outcome.error),
      }),
      'utf8'
    )
    await rename(temp, paths.endPath)
    return true
  } catch {
    await rm(temp, { force: true }).catch(() => undefined)
    return false
  }
}

/**
 * Publish the run's terminal state beside its log. Atomic (write + rename):
 * the agent watches for the marker's EXISTENCE, so it must never observe a
 * half-written file. Best effort — a read-only state dir falls back to the run
 * reporting itself.
 *
 * The marker is EXCLUSIVE (issue #137, audit M2): when a valid `.end` is
 * already published, this call leaves it untouched and resolves true — the
 * marker is in place either way, so a caller cannot tell "wrote" from
 * "already there" and never needs to. Concurrent publications in one process
 * (a finish and a signal report racing the drain) are serialised per marker,
 * which is also what keeps the shared `<marker>.<pid>.tmp` temp honest.
 */
export async function writeRunEnd(
  paths: RunLogPaths,
  outcome: ScrapeCommandFinish
): Promise<boolean> {
  const pending = runEndPublications.get(paths.endPath)
  // A settled chain never rejects (the publish catches its own I/O errors);
  // the `catch` only keeps a hypothetical future rejection from wedging it.
  const publishing =
    pending === undefined
      ? publishRunEndOnce(paths, outcome)
      : pending.catch(() => undefined).then(() => publishRunEndOnce(paths, outcome))
  runEndPublications.set(paths.endPath, publishing)
  // Drop the entry when the LAST queued publication settles; a newer writer
  // has replaced it by then, so the chain never grows unbounded. The trailing
  // catch keeps the same hypothetical future rejection from surfacing as an
  // UNHANDLED rejection — installCrashReport would answer it with a crash
  // report and exit 1 mid-finish, not just wedge the chain.
  void publishing
    .finally(() => {
      if (runEndPublications.get(paths.endPath) === publishing) {
        runEndPublications.delete(paths.endPath)
      }
    })
    .catch(() => undefined)
  return publishing
}

/** The agent's read of the run's own outcome; null when absent or malformed. */
export async function readRunEnd(paths: RunLogPaths): Promise<ScrapeCommandFinish | null> {
  try {
    const parsed = JSON.parse(await readFile(paths.endPath, 'utf8')) as Partial<ScrapeCommandFinish>
    if (parsed.status !== 'success' && parsed.status !== 'failed') return null
    if (parsed.exitCode !== 0 && parsed.exitCode !== 1 && parsed.exitCode !== 2) return null
    return {
      status: parsed.status,
      exitCode: parsed.exitCode,
      error: clampScrapeError(parsed.error),
    }
  } catch {
    return null
  }
}

/**
 * The agent's drain heartbeat (issue #90): called when the drain starts and
 * renewed while it makes progress, so the run can tell "slow" from "dead".
 * Content is the wall clock, so a human `cat` of the file sees when the last
 * beat was; the run only needs the mtime to move. Best effort — a heartbeat
 * that cannot be written costs the tail, never the run.
 */
export async function writeRunDraining(paths: RunLogPaths): Promise<boolean> {
  try {
    await writeFile(paths.drainingPath, `${Date.now()}\n`, 'utf8')
    return true
  } catch {
    return false
  }
}

/** The agent's ack: the run log is drained and the command is terminal. */
export async function writeRunDrained(paths: RunLogPaths): Promise<boolean> {
  try {
    await writeFile(paths.drainedPath, '', 'utf8')
    return true
  } catch {
    return false
  }
}

/**
 * Remove the three handshake markers. One command id owns one run log and the lock
 * serialises runs, so a marker present before a spawn belongs to a finished or
 * abandoned run: a stale `.end` would stop the new tailer at its first EOF, and
 * a stale `.drained` would let the new run skip its own report. Best effort —
 * a state dir we cannot clean still runs.
 */
export async function clearRunHandshake(paths: RunLogPaths): Promise<boolean> {
  let cleared = true
  for (const marker of [paths.endPath, paths.drainingPath, paths.drainedPath]) {
    try {
      await rm(marker, { force: true })
    } catch {
      cleared = false
    }
  }
  return cleared
}

export type DrainWaitOptions = {
  /**
   * Renew the wait while the agent's heartbeat advances (default true). The
   * signal path passes false: its supervisor is what is stopping the run, so
   * that wait stays a hard bound.
   */
  progress?: boolean
  /**
   * The absolute ceiling on the whole wait, heartbeat or not (default
   * `DRAIN_MAX_WAIT_MS`, issue #102; see that constant for the sizing). The
   * quiet window bounds a dead agent; this bounds a live one whose drain never
   * settles.
   */
  maxWaitMs?: number
}

/** How the drain wait ended: the ack, a quiet window, or the absolute cap. */
export type DrainWaitOutcome = 'drained' | 'quiet' | 'capped'

/**
 * The drain heartbeat's mtime, or null when the agent has not beaten yet (or
 * the file is unreadable — either way there is no progress to credit).
 */
async function heartbeatMtimeMs(paths: RunLogPaths): Promise<number | null> {
  try {
    return (await stat(paths.drainingPath)).mtimeMs
  } catch {
    return null
  }
}

/**
 * Wait for the agent's ack, bounded by a STALL window rather than a wall clock
 * (issue #90): every advance of `<log>.draining` renews the wait, so a live
 * agent whose events POST is stalled (production's 30 s post timeout) still
 * wins the argument and keeps the tail. A dead or wedged agent stops beating,
 * so the run still reports itself after `timeoutMs` of silence.
 *
 * Issue #102 adds the missing other half: a heartbeat that never stops but
 * never acks is cut off at `maxWaitMs` (`DRAIN_MAX_WAIT_MS` by default; see its
 * doc-comment for the sizing). The caller distinguishes `capped` to log the
 * typed "tail abandoned" warning; a dead agent still ends as `quiet`.
 */
export async function waitForRunDrained(
  paths: RunLogPaths,
  timeoutMs: number,
  pollMs: number = RUN_HANDSHAKE_POLL_MS,
  options: DrainWaitOptions = {}
): Promise<DrainWaitOutcome> {
  const renew = options.progress ?? true
  const maxWaitMs = options.maxWaitMs ?? DRAIN_MAX_WAIT_MS
  const startedAt = Date.now()
  let lastProgress = startedAt
  let lastBeat = renew ? await heartbeatMtimeMs(paths) : null
  for (;;) {
    if (await isFile(paths.drainedPath)) return 'drained'
    if (renew) {
      const beat = await heartbeatMtimeMs(paths)
      // Strictly newer: a heartbeat that was already there when the wait began
      // is not progress this wait can credit.
      if (beat !== null && (lastBeat === null || beat > lastBeat)) {
        lastBeat = beat
        lastProgress = Date.now()
      }
    }
    const now = Date.now()
    // The cap is checked first so it is truly absolute: no heartbeat and no
    // quiet-window arithmetic can postpone it (DRAIN_MAX_WAIT_MS documents the
    // shipped values and why a dead agent ends on silence first).
    if (now - startedAt >= maxWaitMs) return 'capped'
    if (now - lastProgress >= timeoutMs) return 'quiet'
    await new Promise((resolve) => setTimeout(resolve, pollMs))
  }
}

export type CommandReporter = {
  commandId: string
  /**
   * Post one terminal outcome. Resolves false when nothing landed; never
   * throws. `attempts` overrides the default: a run that is already going
   * down (a crash, a signal) must not hold the box for a Worker that is not
   * answering.
   */
  finish: (outcome: ScrapeCommandFinish, attempts?: number) => Promise<boolean>
  /**
   * SIGTERM/SIGINT before the run finished — a deploy's cgroup kill, the
   * agent's hard timeout, an operator `systemctl stop`. The row is terminal
   * either way: the alternative is the Worker's 2 h stale sweep and a 409 on
   * every new command in between.
   */
  finishForSignal: (signal: NodeJS.Signals) => Promise<boolean>
}

export type CommandReporterOptions = {
  commandId: string | undefined
  env?: NodeJS.ProcessEnv
  fetch?: FetchLike
  log?: LogFn
  /** Per-attempt timeout for the finish POST (default `FINISH_POST_TIMEOUT_MS`). */
  timeoutMs?: number
  /** Attempts for a normal finish (default `POST_ATTEMPTS`); a signal report uses 1. */
  attempts?: number
  /** Test seam for the POST backoff; production keeps util/post.ts's 1 s/2 s. */
  postSleep?: (ms: number) => Promise<void>
  /**
   * The run's `--state-dir`. Set by the agent's on-demand spawn: it is where
   * the agent's run log and the handshake markers live. Unset for a direct
   * CLI run — nothing is tailing it, so it reports at once.
   */
  stateDir?: string
  /**
   * How long the run waits without drain progress (no advance of the agent's
   * `.draining` heartbeat) before reporting itself (default 15 s, issue #90).
   * 0 disables the handshake.
   */
  drainTimeoutMs?: number
  /**
   * The absolute ceiling on that wait, even while the heartbeat keeps moving
   * (default `DRAIN_MAX_WAIT_MS`, issue #102; see that constant for the
   * sizing). The seam exists so the cap can be tested without two minutes of
   * heartbeats.
   */
  drainMaxWaitMs?: number
  /** Handshake poll cadence (default 100 ms). */
  pollMs?: number
}

/**
 * Build the reporter for a queue-driven run. Null (with one log line) when
 * there is nothing to report to: the nightly, a direct CLI run, or a command
 * id the Worker would not accept in a URL. A missing ingest credential is not
 * fatal either — the agent's own finish post is the backstop.
 */
export function createCommandReporter(options: CommandReporterOptions): CommandReporter | null {
  const commandId = options.commandId
  if (commandId === undefined || commandId.length === 0) return null
  const log = options.log ?? ((message: string) => process.stderr.write(`${message}\n`))
  if (!COMMAND_ID_PATTERN.test(commandId)) {
    log(`[scraper] --command-id=${JSON.stringify(commandId)} is not a command id — not reporting`)
    return null
  }
  const env = options.env ?? process.env
  const ingestUrl = env.RUMAQ_INGEST_URL
  const secret = env.RUMAQ_INGEST_SECRET
  if (!ingestUrl || !secret) {
    log(
      '[scraper] RUMAQ_INGEST_URL/RUMAQ_INGEST_SECRET are unset — this run cannot report ' +
        'its own finish; the agent remains the reporter'
    )
    return null
  }
  const url = commandFinishUrl(ingestUrl, commandId)
  const eventsUrl = commandEventsUrl(ingestUrl, commandId)
  const fetchFn: FetchLike = options.fetch ?? ((target, init) => fetch(target, init))
  const paths = options.stateDir === undefined ? null : runLogPaths(options.stateDir, commandId)
  const drainTimeoutMs = options.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS
  const drainMaxWaitMs = options.drainMaxWaitMs ?? DRAIN_MAX_WAIT_MS
  const pollMs = options.pollMs ?? RUN_HANDSHAKE_POLL_MS
  /**
   * Give the terminal state to the agent, which owns the event stream, and
   * wait to be told the log is drained. Returns `drained` when the agent
   * confirmed it posted the events AND the finish — the run then just exits.
   *
   * Skipped (`none`) when there is no run log: nothing is tailing this process
   * (a direct CLI run, the nightly), so the wait could only ever be a timeout.
   */
  const handOff = async (
    outcome: ScrapeCommandFinish,
    waitMs: number,
    progress: boolean
  ): Promise<DrainWaitOutcome | 'none'> => {
    if (paths === null) return 'none'
    if (!(await isFile(paths.logPath))) return 'none'
    if (!(await writeRunEnd(paths, outcome))) return 'none'
    if (waitMs <= 0) return 'none'
    return waitForRunDrained(paths, waitMs, pollMs, { progress, maxWaitMs: drainMaxWaitMs })
  }
  /** The typed #102 warning when the cap — not the agent — ended the wait. */
  const logCapWarning = (): void => {
    // The wait is measured and logged in ms; deriving a seconds label added
    // formatting for no information (issue #111 B2).
    log(
      `[scraper] drain wait capped: tail abandoned after ${drainMaxWaitMs} ms of unbroken ` +
        'heartbeats — the run posts its own tail and finish'
    )
  }
  /**
   * The run's own final event batch (issue #105). Posted only when the agent
   * did NOT ack: on the normal path the agent owns the events and the run must
   * stay silent. Line seqs are the log's own line numbers, so anything the
   * agent already posted (before it was restarted, or while it stalled) is
   * deduped by the Worker's `(command_id, seq)` key instead of duplicated.
   *
   * This is the rescue path, so it must not be the weakest request in the
   * handshake (issue #111 A3). It fires exactly when the drain failed — in
   * practice that means a degraded network, the worst moment to spend one
   * short attempt — so it gets the agent's own events-batch policy from
   * util/post.ts (`POST_TIMEOUT_MS` × `POST_ATTEMPTS`: 30 s × 3). The finish
   * after it is idempotent and the run's own reporting budget covers the chain:
   * `RUN_EXIT_GRACE_MS` is sized above the quiet window plus this tail and the
   * finish, so even a live agent's post-drain kill cannot cut it short, and a
   * dead agent never kills at all. The caller's explicit `attempts` override
   * still shortens it (the crash handler passes 1 with the finish's 10 s
   * timeout: a dying run must not hold the box), and the signal path overrides
   * it wholesale (see `finishForSignal`).
   */
  const postTail = async (
    attempts: number = POST_ATTEMPTS,
    timeoutMs: number = POST_TIMEOUT_MS
  ): Promise<void> => {
    if (paths === null) return
    const events = await readRunLogTail(paths.logPath)
    if (events === null || events.length === 0) return
    await postJson({
      fetch: fetchFn,
      url: eventsUrl,
      secret,
      // Issue #106: `readRunLogTail` stamps the batch with the same
      // log-derived, monotonic rule the agent applies, so whichever reporter
      // posts a line, the feed's clock agrees with seq.
      body: { events },
      timeoutMs,
      attempts,
      sleep: options.postSleep,
      tag: 'scraper',
      log,
    })
  }
  const post = (body: ScrapeCommandFinish, attempts: number): Promise<boolean> =>
    postJson({
      fetch: fetchFn,
      url,
      secret,
      body: { ...body, error: clampScrapeError(body.error) },
      timeoutMs: options.timeoutMs ?? FINISH_POST_TIMEOUT_MS,
      attempts,
      sleep: options.postSleep,
      tag: 'scraper',
      log,
    })
  /**
   * The outcome to post: whatever `.end` PUBLISHES, not what this caller
   * brought (issue #137, audit M2 — the first terminal writer wins). Both
   * posters read the marker AFTER their exclusive write attempt, when it is
   * final: if a concurrent writer won the race — the signal path inside a
   * finish's drain window, the crash handler inside a signal's — this
   * reporter republishes the recorded outcome, so the file and the Worker row
   * can only ever agree (a repeat finish is the Worker's 409 no-op). With no
   * state dir — or a marker that never appeared — the caller's own outcome is
   * all there is.
   */
  const publishedOutcome = async (own: ScrapeCommandFinish): Promise<ScrapeCommandFinish> =>
    paths === null ? own : ((await readRunEnd(paths)) ?? own)
  return {
    commandId,
    finish: async (outcome, attempts) => {
      const handoff = await handOff(outcome, drainTimeoutMs, true)
      if (handoff === 'drained') return true
      if (handoff === 'capped') logCapWarning()
      // Events before the terminal state: the Worker refuses events for a
      // finished command, and the tail is what #105 exists to keep. An
      // explicit `attempts` override (the crash handler's "a dying run must
      // not hold the box") shortens the rescue too, attempts AND per-attempt
      // timeout (issue #111 review A2).
      const urgency = attempts ?? options.attempts
      await postTail(urgency, urgency === undefined ? POST_TIMEOUT_MS : FINISH_POST_TIMEOUT_MS)
      return post(await publishedOutcome(outcome), attempts ?? options.attempts ?? POST_ATTEMPTS)
    },
    // One attempt: a stopping run must not hold the box (or the deploy) for a
    // Worker that is not answering. The wait is shorter than a finished run's:
    // the supervisor is often what is stopping.
    finishForSignal: async (signal) => {
      const outcome: ScrapeCommandFinish = {
        status: 'failed',
        exitCode: 1,
        error: `scrape terminated by ${signal} before it finished`,
      }
      // A stopping run does not renew on progress: the supervisor stopping it
      // is the deadline, so this stays a hard 5 s.
      const handoff = await handOff(
        outcome,
        Math.min(drainTimeoutMs, SIGNAL_DRAIN_TIMEOUT_MS),
        false
      )
      if (handoff === 'drained') return true
      if (handoff === 'capped') logCapWarning()
      // The rescue batch keeps ONE short attempt here: systemd SIGKILLs the
      // cgroup at its stop timeout, so a 30 s × 3 tail would trade the finish
      // for a tail that cannot land either. A deploy's tail is best-effort.
      await postTail(1, FINISH_POST_TIMEOUT_MS)
      // The write above is exclusive, so `.end` holds the run's FIRST terminal
      // outcome here: a finish() that won the race has the run PUBLISHED, and
      // this posts that instead of `failed` (issue #137).
      return post(await publishedOutcome(outcome), 1)
    },
  }
}

/** Conventional exit codes for a run stopped by a signal (128 + signal). */
export const SIGNAL_EXIT_CODE = { SIGTERM: 143, SIGINT: 130 } as const

/**
 * The queue-driven run's signal path (issue #56): report the terminal state,
 * then exit. `undefined` when there is no reporter — the nightly and a direct
 * CLI run keep the lock module's own exit-at-once behaviour.
 *
 * This lives here, not inline in main.ts, because it is the half of the fix
 * that ships BEFORE the `KillMode=process` host follow-up: without it a
 * `systemctl restart` still kills the run, and the row is stuck `running`
 * until the Worker's 2 h stale sweep. It is worth a test of its own.
 */
export function createSignalReport(
  reporter: CommandReporter | null,
  exit: (code: number) => void = (code) => process.exit(code)
): ((signal: 'SIGTERM' | 'SIGINT') => void) | undefined {
  if (reporter === null) return undefined
  return (signal) => {
    // The process must not die before the POST lands: that would leave the
    // command `running`, which is exactly what this run reports to avoid. It
    // must also not hang if the report somehow rejects — a stopping run has to
    // stop, and the Worker's stale sweep is the last resort.
    const leave = (): void => exit(SIGNAL_EXIT_CODE[signal])
    void reporter.finishForSignal(signal).then(leave, leave)
  }
}

/** A run that crashed exits like the runtime's own crash (exit 1). */
export const CRASH_EXIT_CODE = 1

/**
 * The last terminal-state path (issue #56): the run crashed instead of
 * reaching `main`'s success/failure branch.
 *
 * Bun terminates on an uncaught exception AND on an unhandled rejection with
 * exit 1, so installing these handlers changes nothing about the outcome — it
 * only adds the report before the process goes. Without them a crashed run
 * that outlived its agent leaves the row `running` until the Worker's 2 h
 * stale sweep: the exact stuck command #56 exists to remove, reached by a
 * different door (an OOM-adjacent crash, a throw from a timer callback, a
 * stray rejected promise).
 *
 * The stack/error still goes to stderr first — a report must never cost the
 * operator the reason.
 */
export function installCrashReport(
  reporter: CommandReporter | null,
  hooks: { exit?: (code: number) => void; writeStderr?: (message: string) => void } = {}
): void {
  if (reporter === null) return
  const exit = hooks.exit ?? ((code: number) => process.exit(code))
  const writeStderr = hooks.writeStderr ?? ((message: string) => process.stderr.write(message))
  const report = (label: string, cause: unknown): void => {
    writeStderr(`[scraper] ${label}: ${String(cause)}\n`)
    const leave = (): void => exit(CRASH_EXIT_CODE)
    void reporter
      .finish(
        {
          status: 'failed',
          exitCode: CRASH_EXIT_CODE,
          error: clampScrapeError(`scrape crashed (${label}): ${String(cause)}`),
        },
        1
      )
      .then(leave, leave)
  }
  process.once('uncaughtException', (cause) => report('uncaught exception', cause))
  process.once('unhandledRejection', (cause) => report('unhandled rejection', cause))
}
