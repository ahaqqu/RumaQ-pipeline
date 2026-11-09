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
// coordination.
//
// Only the command-queue path opts in: the nightly unit passes no
// `--command-id`, so `createCommandReporter` returns null and the nightly's
// behaviour is untouched. The base URL and bearer are derived from the same
// RUMAQ_INGEST_URL / RUMAQ_INGEST_SECRET the run already inherits — no new env
// vars, same derivation as the agent (deriveScrapeBase, which lives here so
// the run bundle does not have to import the agent).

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
    finish: (outcome, attempts) => post(outcome, attempts ?? options.attempts ?? 3),
    // One attempt: a stopping run must not hold the box (or the deploy) for a
    // Worker that is not answering.
    finishForSignal: (signal) =>
      post(
        {
          status: 'failed',
          exitCode: 1,
          error: `scrape terminated by ${signal} before it finished`,
        },
        1
      ),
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
