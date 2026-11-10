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
// Only the command-queue path opts in: the nightly unit passes no
// `--command-id`, so `createCommandReporter` returns null and the nightly's
// behaviour is untouched. The base URL and bearer are derived from the same
// RUMAQ_INGEST_URL / RUMAQ_INGEST_SECRET the run already inherits — no new env
// vars, same derivation as the agent (deriveScrapeBase, which lives here so
// the run bundle does not have to import the agent).

import { access, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { postJson, type FetchLike } from './util/post.js'
import type { LogFn } from './util/log.js'

/**
 * A command id we are willing to put in a URL path and a log file name. The
 * Worker generates UUIDs; the looser shape is future-proof but still excludes
 * `/`, `.` and whitespace.
 */
export const COMMAND_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/

/** The contract's `scrapeFinishSchema.error` cap (≤2000 chars). */
export const FINISH_ERROR_MAX = 2000

/** Per-POST timeout for the run's own report; the run is finishing anyway. */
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

// --- the run log and its two handshake markers (issue #56) --------------------
//
// The run's stdout/stderr are a FILE the agent tails (agent.ts), which is what
// lets the run outlive its supervisor. Two empty-ish files beside it carry the
// ordering handshake A1 needs:
//
//   <log>.end      written by the RUN once it has finished writing the log
//                  (content: its terminal outcome) — the agent stops tailing
//                  there, drains, and posts; the run is still alive
//   <log>.drained  written by the AGENT once the log's events are posted and
//                  the finish is terminal — the run then exits without posting
//
// With no agent (a deploy killed it, a direct CLI run) `<log>.drained` never
// appears and the run reports itself after a bounded wait. The wait is what
// keeps the ordering on every path: events, then the terminal state.

/** Marker suffixes beside `<stateDir>/runs/<command>.log`. */
export const RUN_LOG_END_SUFFIX = '.end'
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
 * The `<command>.log` a handshake marker (`.end`, `.drained`) or its
 * atomic-write temp belongs to; null for any other directory entry. The
 * run-log prune deletes an entry exactly when this owner is gone, so the
 * marker naming is decided here, next to the writer that produces it.
 */
export function runLogMarkerOwner(name: string): string | null {
  const temp = MARKER_TEMP_TAIL.exec(name)
  const markerName = temp === null ? name : name.slice(0, -temp[0].length)
  const marker = markerName.endsWith(RUN_LOG_END_SUFFIX)
    ? RUN_LOG_END_SUFFIX
    : markerName.endsWith(RUN_LOG_DRAINED_SUFFIX)
      ? RUN_LOG_DRAINED_SUFFIX
      : null
  return marker === null ? null : markerName.slice(0, -marker.length)
}

/** How long a finished run waits for the agent's ack before reporting itself. */
export const DEFAULT_DRAIN_TIMEOUT_MS = 15_000

/** A stopping run (SIGTERM/SIGINT) waits less: its supervisor is often the one stopping. */
export const SIGNAL_DRAIN_TIMEOUT_MS = 5_000

/** Poll cadence for both halves of the handshake. */
export const RUN_HANDSHAKE_POLL_MS = 100

export type RunLogPaths = {
  /** `<stateDir>/runs/<command>.log` — the agent's event source. */
  logPath: string
  /** `<logPath>.end` — the run's "my log is complete" marker + outcome. */
  endPath: string
  /** `<logPath>.drained` — the agent's "events + finish are in" ack. */
  drainedPath: string
}

/** The three paths for a known log path (the agent's side). */
export function runLogPathsFor(logPath: string): RunLogPaths {
  return {
    logPath,
    endPath: `${logPath}${RUN_LOG_END_SUFFIX}`,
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
 * Publish the run's terminal state beside its log. Atomic (write + rename):
 * the agent watches for the marker's EXISTENCE, so it must never observe a
 * half-written file. Best effort — a read-only state dir falls back to the run
 * reporting itself.
 */
export async function writeRunEnd(
  paths: RunLogPaths,
  outcome: ScrapeCommandFinish
): Promise<boolean> {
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
 * Remove both handshake markers. One command id owns one run log and the lock
 * serialises runs, so a marker present before a spawn belongs to a finished or
 * abandoned run: a stale `.end` would stop the new tailer at its first EOF, and
 * a stale `.drained` would let the new run skip its own report. Best effort —
 * a state dir we cannot clean still runs.
 */
export async function clearRunHandshake(paths: RunLogPaths): Promise<boolean> {
  let cleared = true
  for (const marker of [paths.endPath, paths.drainedPath]) {
    try {
      await rm(marker, { force: true })
    } catch {
      cleared = false
    }
  }
  return cleared
}

/** Wait (bounded) for the agent's ack. */
export async function waitForRunDrained(
  paths: RunLogPaths,
  timeoutMs: number,
  pollMs: number = RUN_HANDSHAKE_POLL_MS
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await isFile(paths.drainedPath)) return true
    if (Date.now() >= deadline) return false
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
  timeoutMs?: number
  /** Attempts for a normal finish (default 3); a signal report uses 1. */
  attempts?: number
  /**
   * The run's `--state-dir`. Set by the agent's on-demand spawn: it is where
   * the agent's run log and the two handshake markers live. Unset for a
   * direct CLI run — nothing is tailing it, so it reports at once.
   */
  stateDir?: string
  /**
   * How long the run waits for the agent's drain ack before reporting itself
   * (default 15 s). 0 disables the handshake.
   */
  drainTimeoutMs?: number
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
  const fetchFn: FetchLike = options.fetch ?? ((target, init) => fetch(target, init))
  const paths = options.stateDir === undefined ? null : runLogPaths(options.stateDir, commandId)
  const drainTimeoutMs = options.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS
  const pollMs = options.pollMs ?? RUN_HANDSHAKE_POLL_MS
  /**
   * Give the terminal state to the agent, which owns the event stream, and
   * wait to be told the log is drained. Returns true when the agent confirmed
   * it posted the events AND the finish — the run then just exits.
   *
   * Skipped when there is no run log: nothing is tailing this process (a
   * direct CLI run, the nightly), so the wait could only ever be a timeout.
   */
  const handOff = async (outcome: ScrapeCommandFinish, waitMs: number): Promise<boolean> => {
    if (paths === null) return false
    if (!(await isFile(paths.logPath))) return false
    if (!(await writeRunEnd(paths, outcome))) return false
    if (waitMs <= 0) return false
    return waitForRunDrained(paths, waitMs, pollMs)
  }
  const post = (body: ScrapeCommandFinish, attempts: number): Promise<boolean> =>
    postJson({
      fetch: fetchFn,
      url,
      secret,
      body: { ...body, error: clampScrapeError(body.error) },
      timeoutMs: options.timeoutMs ?? FINISH_POST_TIMEOUT_MS,
      attempts,
      tag: 'scraper',
      log,
    })
  return {
    commandId,
    finish: async (outcome, attempts) => {
      if (await handOff(outcome, drainTimeoutMs)) return true
      return post(outcome, attempts ?? options.attempts ?? 3)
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
      if (await handOff(outcome, Math.min(drainTimeoutMs, SIGNAL_DRAIN_TIMEOUT_MS))) return true
      return post(outcome, 1)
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
