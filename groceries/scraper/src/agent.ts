// Scrape Now agent (docs/plan/scrape-now.md §2) — a long-running service on
// the VPS that polls the Worker's command queue and drives on-demand scrapes:
//
//   every 15s  GET  {base}/api/internal/scrape/next          → claim (or null)
//   on claim   flock run.lock → spawn index.js --publish --stores=… --command-id=…
//              → the run's stdout+stderr go to <stateDir>/runs/<id>.log, the
//              agent tails that file → POST …/commands/:id/events
//   on exit    POST …/commands/:id/finish (status/exitCode/error) — a BACKSTOP:
//              the run posts its own finish (issue #56, see below)
//
// The base URL and bearer are derived from the SAME RUMAQ_INGEST_URL /
// RUMAQ_INGEST_SECRET env vars the pipeline already uses (same derivation
// pattern as deriveRunsUrl) — no new env vars. The nightly timer path is
// untouched; flock on <stateDir>/run.lock guarantees a manual run and the
// nightly never overlap (the nightly side wraps its own ExecStart in
// `flock -n`, so a collision skips tonight's run instead of queuing).
//
// Issue #56: a deploy used to kill the run. The agent was the run's only
// reporter and the run was a plain member of the agent's systemd cgroup, so
// `systemctl restart rumaq-scraper-agent` (KillMode=control-group, the
// default) took the 40–90 min run down with the 2 s agent — the work was lost
// and the command row sat in `running` until the Worker's 2 h stale sweep.
// Now:
//   - the child is spawned DETACHED (its own session/process group) with its
//     stdio on a log FILE the agent does not own. Nothing the agent owns can
//     kill it: no pipe to break (a write to a closed pipe is EPIPE, and an
//     unhandled EPIPE is a dead run), no shared fd, no kill signal.
//   - the run posts its own `finish` (command-report.ts), so the command row
//     reaches a terminal state whether or not the agent that spawned it is
//     alive. The agent's post below stays as the backstop for a run that dies
//     before it can report; the Worker's `running → terminal` guard makes the
//     two idempotent.
//   - the last half is the unit: `KillMode=process` in ahaqqu/vps is what
//     stops systemd from SIGTERMing the whole cgroup (follow-up on the PR).
//     Even before that lands, a SIGTERMed run reports itself failed instead of
//     vanishing — the "stuck command" half is fixed in this repo alone.
//
// Issue #54: the lock is no longer anonymous. The holder writes its pid,
// start time and lease to <stateDir>/run.lock.json; this agent sweeps that
// sidecar on every poll and immediately before spawning a run, and breaks a
// holder whose lease expired (SIGTERM → SIGKILL → re-probe the lock). A live,
// young holder still blocks exactly as before. The sweep is also what keeps
// the nightly's `flock -n` from skipping silently on a stale holder: it is
// gone before the next schedule (see run-lock.ts for the safety rules). A
// detached run that outlives the agent is exactly such a holder: the next
// agent instance sees it in the sidecar (pid + start + lease) and leaves it
// alone until its lease expires.
//
// Failure philosophy: the agent NEVER exits on error (systemd Restart=always
// is only a backstop) — a dead Worker, a failed POST, a crashed child are all
// logged and the loop continues.
//
// Event backpressure: lines are batch-posted (≈2s or 25 lines) with the
// agent-assigned monotonic seq as the idempotency key (the Worker upserts
// ON CONFLICT DO NOTHING). A ring buffer bounds unposted events at
// 512KB / 5000 events — overflow drops the HEAD and raises logTruncated, so
// the admin always sees the TAIL of the log, never unbounded memory. The
// events are read from the run's log file (stdout and stderr are merged
// there, so a line's `level` is content-derived: stderr itself is not a
// signal the agent can see any more). If the agent is restarted mid-run the
// events stop — the run keeps writing the file and still reports its finish,
// and (issue #105) posts the last 100 lines itself as its final event batch
// before that finish, numbered by log line so a line the agent already posted
// dedupes. From the run's point of view nothing is lost.

import { spawn as nodeSpawn } from 'node:child_process'
import { closeSync, existsSync, openSync } from 'node:fs'
import { mkdir, open, readdir, rm, stat } from 'node:fs/promises'
import path from 'node:path'

import { SCRAPE_STORE_SLUGS } from '@rumaq/contract'

import { Effect } from 'effect'

import { isPaused, PAUSED_FILENAME } from './fetch/state.js'
import {
  clampScrapeError,
  clampScrapeExitCode,
  clearRunHandshake,
  deriveScrapeBase,
  readRunEnd,
  runLogMarkerOwner,
  runLogPath,
  runLogPathsFor,
  writeRunDrained,
  writeRunDraining,
} from './command-report.js'
import { POST_DEADLINE_HEADROOM_MS, resolveDeadlines } from './deadlines.js'
import {
  breakStaleRunLock,
  processParentPid,
  readRunLockMetadata,
  type StaleLockOptions,
  type StaleLockResult,
} from './run-lock.js'
import {
  RUN_TAIL_MAX_EVENTS,
  createEventStamper,
  lineToEvent,
  type RunLogEvent,
} from './run-tail.js'
import { createLog, type LogFn } from './util/log.js'
import { POST_TIMEOUT_MS, postJson, type FetchLike } from './util/post.js'

export { deriveScrapeBase, lineToEvent, runLogPath }
export type { FetchLike }
/** The agent's historical name for the shared event shape (run-tail.ts). */
export type AgentEvent = RunLogEvent

export type AgentConfig = {
  scrapeBase: string
  secret: string
  /** Where index.js lives — the agent bundle ships beside it in dist/. */
  distDir: string
  stateDir: string
  bunPath: string
  flockPath: string
  /** <stateDir>/run.lock — the nightly unit flock -n's the same file. */
  lockPath: string
  /** flock -w: give the nightly up to 30min before the manual run gives up. */
  lockWaitSec: number
  pollMs: number
  /**
   * Issue #54: the pipeline's RUN_DEADLINE_MS. The same value is the
   * stale-lock threshold (a holder older than this may be signalled) and the
   * base of the agent's own hard kill for a wedged child.
   */
  runDeadlineMs: number
  /**
   * Hard kill for a wedged child. Deliberately OUTSIDE the pipeline's fetch
   * deadline: matching/publishing continue after RUN_DEADLINE_MS, so the
   * pipeline must be the one that stops gracefully (the agent's kill is only
   * the backstop for a process that ignores its own deadlines). Measured from
   * the RUN's start (issue #136): the timer arms at the spawn as the fallback
   * and re-anchors at the sidecar's startedAtMs once <stateDir>/run.lock.json
   * names this spawn's holder — the `flock -w` queue wait is not charged to
   * the run's budget.
   */
  childTimeoutMs: number
  /**
   * How long the run has to exit after the agent's drain ends before the agent
   * kills it. Defaults to `RUN_EXIT_GRACE_MS`; the seam exists so the kill can
   * be tested without a 150 s test.
   */
  postReportGraceMs?: number
  /**
   * Issue #136: how often the agent re-reads the run.lock sidecar while a
   * spawn is queued on `flock -w`, waiting to anchor the hard stop at the
   * run's start. Defaults to `RUN_LOCK_SIDECAR_POLL_MS`; the seam exists so
   * the anchor can be tested without a real interval (same pattern as
   * postReportGraceMs).
   */
  sidecarPollMs?: number
  /** Ring-buffer caps for unposted events (head is dropped, tail kept). */
  maxBufferBytes: number
  maxBufferEvents: number
  /** Batch-post cadence: flush when this much time passed or this many lines. */
  flushIntervalMs: number
  flushBatchLines: number
  /** Per-POST timeout. */
  postTimeoutMs: number
}

export function agentConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  /**
   * Test seam (issue #111 review B3). Production leaves it at the shared
   * scrape policy (`POST_TIMEOUT_MS`); a test passes another value to prove
   * the config USES that policy rather than re-typing 30_000 as a literal,
   * which an equality assertion cannot tell apart at the shipped value.
   */
  postTimeoutMs: number = POST_TIMEOUT_MS
): AgentConfig | null {
  const ingestUrl = env.RUMAQ_INGEST_URL
  const secret = env.RUMAQ_INGEST_SECRET
  if (!ingestUrl || !secret) return null
  const stateDir = env.RUMAQ_SCRAPER_STATE_DIR ?? 'state'
  const runDeadlineMs = resolveDeadlines(env).runDeadlineMs
  return {
    scrapeBase: deriveScrapeBase(ingestUrl),
    secret,
    // The agent bundle and index.js ship side by side in dist/; the script
    // path (argv[1] = …/dist/agent.js) locates them. Override exists for
    // tests and exotic installs.
    distDir: env.RUMAQ_SCRAPER_DIST_DIR ?? path.dirname(process.argv[1] ?? '.'),
    stateDir,
    // The box's bun; the same override seam as distDir (tests, exotic
    // installs — the deploy installs /usr/bin/bun).
    bunPath: env.RUMAQ_SCRAPER_BUN_PATH ?? '/usr/bin/bun',
    flockPath: '/usr/bin/flock',
    lockPath: `${stateDir}/run.lock`,
    lockWaitSec: 30 * 60,
    pollMs: 15_000,
    runDeadlineMs,
    // Issue #54: 30 min of publish/match headroom above the fetch deadline.
    childTimeoutMs: runDeadlineMs + POST_DEADLINE_HEADROOM_MS,
    maxBufferBytes: 512 * 1024,
    maxBufferEvents: 5000,
    flushIntervalMs: 2_000,
    flushBatchLines: 25,
    postTimeoutMs,
  }
}

// --- child process seam (tests inject a fake; prod wraps node:child_process) ---

export interface AgentChild {
  stdout: AsyncIterable<Uint8Array>
  stderr: AsyncIterable<Uint8Array>
  /** Resolves with the exit code, or null when killed by a signal. */
  exited: Promise<number | null>
  kill(): void
  /**
   * Issue #136: the spawned wrapper's pid — the flock process whose direct
   * child is the run holder the sidecar names. Null/undefined when unknown
   * (a spawn that never happened, a test fake without one): the agent cannot
   * verify a sidecar's ancestry then and keeps the spawn anchor.
   */
  pid?: number | null
}

/** Everything a spawn needs: the env the run inherits and its log file. */
export type AgentSpawnOptions = {
  env: Record<string, string | undefined>
  /** Where the run's stdout+stderr are written — the file the agent tails. */
  logPath: string
}

export type AgentSpawn = (cmd: string[], opts: AgentSpawnOptions) => AgentChild

/** How often the agent re-reads the run's log file. */
export const RUN_LOG_POLL_MS = 200

/**
 * How often the agent re-reads `<stateDir>/run.lock.json` while a spawned run
 * is queued on `flock -w` (issue #136): the sidecar is what tells the agent
 * the run STARTED, and the hard stop is re-anchored the moment it does. The
 * same cadence run-lock.ts's breaker uses for its own sidecar waits.
 */
export const RUN_LOCK_SIDECAR_POLL_MS = 100

/**
 * Runs keep their own log file so the agent's death cannot break the run's
 * stdio (issue #56). The files are an operator-facing artifact too (`tail -f
 * <stateDir>/runs/<command>.log` shows a live run after a deploy), so they are
 * pruned rather than accumulated.
 */
export const RUN_LOG_KEEP = 20

/**
 * How often the agent renews the run's drain heartbeat while it drains (issue
 * #90). The run treats the file's mtime as progress and reports itself only
 * after `DEFAULT_DRAIN_TIMEOUT_MS` (15 s) with no renewal, so this must stay far
 * below it: at 1 s a slow POST is bounded by the POST timeout, never by the
 * run's patience.
 *
 * The timer runs on the same event loop as the drain itself, so a heartbeat is
 * evidence that loop is still turning — a run does not have to trust that a
 * live pid means live work.
 */
export const DRAIN_HEARTBEAT_MS = 1_000

/**
 * How long the agent waits, after its drain ends, for the run to exit before
 * killing it. It must cover the run's own fallback REPORT (issue #111 A1), not
 * only noticing an ack: on the withheld-ack path the agent has just stopped
 * beating and the run still has to wait out its quiet window
 * (`DEFAULT_DRAIN_TIMEOUT_MS`), post its rescue tail (`POST_ATTEMPTS` ×
 * `POST_TIMEOUT_MS` plus the 1 s/2 s backoff) and post the finish
 * (`POST_ATTEMPTS` × `FINISH_POST_TIMEOUT_MS` plus backoff) — ≈141 s with the
 * shipped values. Killing sooner would cut the very report the fallback exists
 * to deliver. A wedged run is still bounded: it is killed here rather than
 * waited on for ever, and `RUN_KILL_WAIT_MS` bounds the wait after the kill.
 */
export const RUN_EXIT_GRACE_MS = 150_000

/**
 * How long the agent waits for a run it just SIGTERMed to actually die before
 * moving on. The run's own signal path reports within ~25 s (a 5 s drain wait
 * plus two bounded posts), so 30 s is already generous. Deliberately NOT
 * `RUN_EXIT_GRACE_MS`: that one is sized for a run's fallback REPORT and must
 * not also double how long a truly wedged run can hold the agent's poll loop.
 */
export const RUN_KILL_WAIT_MS = 30_000

/** Create the run-log directory; best effort (a read-only state dir still runs). */
export async function ensureRunLogDir(logPath: string): Promise<boolean> {
  try {
    await mkdir(path.dirname(logPath), { recursive: true })
    return true
  } catch {
    return false
  }
}

/**
 * Keep only the newest `keep` run logs. Best effort by design: a prune that
 * fails must never stop a scrape, and a log we cannot stat is not a log we
 * should delete.
 */
export async function pruneRunLogs(logDir: string, keep = RUN_LOG_KEEP): Promise<void> {
  try {
    const entries = await readdir(logDir)
    const logs: Array<{ name: string; mtimeMs: number }> = []
    for (const name of entries) {
      if (!name.endsWith('.log')) continue
      const info = await stat(path.join(logDir, name)).catch(() => null)
      if (info?.isFile()) logs.push({ name, mtimeMs: info.mtimeMs })
    }
    if (logs.length > keep) {
      logs.sort((a, b) => b.mtimeMs - a.mtimeMs)
      for (const stale of logs.slice(keep)) {
        await rm(path.join(logDir, stale.name), { force: true }).catch(() => undefined)
      }
    }
    // The handshake markers (A1) are not logs: they are pruned with their log,
    // and swept when the log is already gone (a run before #56, a manual rm).
    // Without this the directory grows four files per run for ever. The
    // marker's atomic-write temp (`<log>.end.<pid>.tmp`, issue #81 D6) is the
    // same file: a crash before the rename leaves one behind per crash, and
    // `runLogMarkerOwner` names the marker it belongs to. The drain heartbeat
    // (issue #90) is one of those markers, so it is swept by the same rule.
    const remaining = new Set(await readdir(logDir).catch(() => [] as string[]))
    for (const name of remaining) {
      const owner = runLogMarkerOwner(name)
      if (owner === null) continue
      // A marker (and its temp) stays while its log is here: the newest log
      // keeps its handshake, and a live run's temp may be mid-rename.
      if (remaining.has(owner)) continue
      await rm(path.join(logDir, name), { force: true }).catch(() => undefined)
    }
  } catch {
    // No directory yet (first run) or an unreadable one: nothing to prune.
  }
}

/**
 * Follow a run log file — the replacement for the child pipe the agent used to
 * own (issue #56).
 *
 * Yields the bytes appended since the last read and returns once `done`
 * (the child's exit) has resolved — or `stopWhen` says the run announced the
 * end of its log (`<log>.end`) — AND everything written was read out. The
 * child's stdio is a file, so there is no half-line hazard beyond the newline
 * `pumpLines` already buffers, and no EPIPE to lose the tail to.
 *
 * `stopWhen` is what lets the agent drain and post BEFORE the run exits
 * (issue #56 review A1): the run writes `.end` after its last line and then
 * waits for the agent's ack, so the reader finishing early is the handshake,
 * not an early exit.
 */
export async function* followLogFile(
  filePath: string,
  done: Promise<unknown>,
  pollMs: number = RUN_LOG_POLL_MS,
  stopWhen?: () => boolean
): AsyncIterable<Uint8Array> {
  let finished = false
  const finishedPromise = done.then(
    () => {
      finished = true
    },
    () => {
      finished = true
    }
  )
  const handle = await open(filePath, 'r').catch(() => null)
  if (handle === null) {
    await finishedPromise
    return
  }
  try {
    const buffer = Buffer.alloc(64 * 1024)
    let offset = 0
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset).catch(() => ({
        bytesRead: 0,
      }))
      if (bytesRead > 0) {
        offset += bytesRead
        // Copy: the caller decodes asynchronously and this buffer is reused.
        yield Buffer.from(buffer.subarray(0, bytesRead))
        continue
      }
      // A zero-byte read at the end: only now is the marker meaningful (the
      // run wrote every line before it, so there is nothing left behind it).
      if (finished || stopWhen?.() === true) return
      await Promise.race([finishedPromise, new Promise((resolve) => setTimeout(resolve, pollMs))])
    }
  } finally {
    await handle.close().catch(() => undefined)
  }
}

/** A stream that yields nothing (a log file we could not create). */
function emptyStream(): AsyncIterable<Uint8Array> {
  return (async function* () {
    // Nothing: the run self-reports its finish; only its live log is missing.
  })()
}

/**
 * Spawns the child through node:child_process (fully supported under the Bun
 * runtime, which is what ExecStart uses) as its own session and process GROUP,
 * with its stdio on a FILE rather than a pipe.
 *
 * Why the file (issue #56): a pipe is owned by the agent. When systemd kills
 * the agent's cgroup the read end closes, and the run's next log write is an
 * EPIPE — an unhandled one is a dead run, which is exactly the work this issue
 * exists to protect. With a file there is nothing to break: the run keeps
 * writing, the agent tails the file while it is alive, and the operator can
 * tail it after a deploy.
 *
 * Why detached: the command is [flock, …, bun, index.js, …] — flock
 * fork+exec's the scraper, so the process we spawn is only the WRAPPER. As a
 * group leader the hard-timeout kill below reaches the whole group; without
 * it, killing flock would orphan the bun scraper (still holding the lock fd).
 * `close` — not `exit` — feeds the exited promise so the stdio is fully
 * flushed before we read the code.
 */
export function defaultSpawn(cmd: string[], opts: AgentSpawnOptions): AgentChild {
  let fd: number | null = null
  try {
    fd = openSync(opts.logPath, 'a')
  } catch {
    // Read-only or missing state dir: run anyway, lose only the live log. The
    // run still reports its own finish (#56).
    fd = null
  }
  let proc: ReturnType<typeof nodeSpawn>
  try {
    proc = nodeSpawn(cmd[0]!, cmd.slice(1), {
      env: opts.env,
      stdio: fd === null ? ['ignore', 'ignore', 'ignore'] : ['ignore', fd, fd],
      detached: true,
    })
  } finally {
    // The child holds its own dup; the parent's copy must not keep the file
    // open (and an append fd is cheap to reopen for tailing).
    if (fd !== null) closeSync(fd)
  }
  // A spawn that never happened (missing flock/bun) or a kill that failed:
  // resolve the exit as "unknown" instead of hanging the agent's run for ever.
  // The run cannot self-report in that case, so the agent's finish below is
  // the one that closes the row.
  const exited = new Promise<number | null>((resolve) => {
    proc.on('close', (code) => resolve(code))
    proc.on('error', () => resolve(null))
  })
  const paths = runLogPathsFor(opts.logPath)
  return {
    // Issue #56 (A1): stop at the run's `.end` marker, not only at its exit,
    // so the agent can drain and post before the run reports itself.
    stdout: followLogFile(opts.logPath, exited, RUN_LOG_POLL_MS, () => existsSync(paths.endPath)),
    stderr: emptyStream(),
    exited,
    // Issue #136: the flock wrapper's pid — the ancestry anchor for the sidecar.
    pid: proc.pid ?? null,
    kill: () => {
      try {
        if (proc.pid !== undefined) process.kill(-proc.pid, 'SIGTERM')
        return
      } catch {
        // Group already reaped (exit raced the timeout) — fall through.
      }
      proc.kill()
    },
  }
}

// --- claimed command + events -------------------------------------------------

export type ClaimedCommand = {
  id: string
  stores: string[]
  createdAt: string
  /**
   * Issue #219: the re-ingest flags, carried by the claim JSON verbatim from
   * the command row (scrape_commands.reset_novelty / wipe_ingest — the Worker
   * sends both booleans on every claim). Optional here so an older Worker's
   * claim parses unchanged; absent reads as false, and both flags reach the
   * run only as appended CLI flags, so a claim without them spawns the exact
   * command line every pre-#219 run got.
   */
  resetNovelty?: boolean
  wipeIngest?: boolean
}

type EventBuffer = {
  pending: AgentEvent[]
  bytes: number
  truncated: boolean
}

function bufferPush(buffer: EventBuffer, event: AgentEvent, config: AgentConfig): void {
  buffer.pending.push(event)
  buffer.bytes += event.message.length
  // Keep the TAIL: drop from the head while over either cap. Dropped events
  // were never posted — the admin view is a tail, hence logTruncated.
  while (buffer.pending.length > config.maxBufferEvents || buffer.bytes > config.maxBufferBytes) {
    const dropped = buffer.pending.shift()
    if (!dropped) break
    buffer.bytes -= dropped.message.length
    buffer.truncated = true
  }
}

// --- HTTP helpers --------------------------------------------------------------

/** The agent's POSTs (events + the finish backstop) via the shared retry helper. */
function post(
  fetchFn: FetchLike,
  config: AgentConfig,
  url: string,
  body: unknown,
  log: LogFn
): Promise<boolean> {
  return postJson({
    fetch: fetchFn,
    url,
    secret: config.secret,
    body,
    timeoutMs: config.postTimeoutMs,
    tag: 'agent',
    log,
  })
}

// --- the command lifecycle -----------------------------------------------------

export type RunCommandDeps = {
  fetch: FetchLike
  spawn: AgentSpawn
  /** Injectable sleep so tests never wait out real intervals. */
  sleep?: (ms: number) => Promise<void>
  now?: () => Date
  log?: LogFn
  /**
   * Issue #54: stale-lock breaker seams. Production leaves this unset (real
   * pids, real `flock -n` probe); tests inject pure fakes.
   */
  lock?: Omit<StaleLockOptions, 'staleAfterMs' | 'flockPath' | 'log'>
  /**
   * Issue #136: parent-pid seam for the run-start anchor. Production reads
   * /proc/<pid>/stat (the sidecar names the run holder, whose parent is this
   * spawn's flock wrapper); tests inject a fake to tie a sidecar to a fake
   * child. Null means "cannot verify" — the spawn anchor stays.
   */
  lockHolderParent?: (pid: number) => Promise<number | null>
}

/**
 * Runs one claimed command to completion: flock → spawn → stream → finish.
 * Resolves once the command is terminal in the Worker (or every retry to
 * make it so failed — the Worker's stale sweep is the last resort).
 */
export async function runCommand(
  command: ClaimedCommand,
  config: AgentConfig,
  deps: RunCommandDeps
): Promise<void> {
  const log = deps.log ?? createLog('agent')
  const now = deps.now ?? (() => new Date())
  const eventsUrl = `${config.scrapeBase}/commands/${command.id}/events`
  const finishUrl = `${config.scrapeBase}/commands/${command.id}/finish`

  // Defense-in-depth: the Worker validated these slugs at create time, but
  // the args below end up in a child command line — re-validate here.
  const slugs = [...new Set(command.stores)].filter((slug) =>
    (SCRAPE_STORE_SLUGS as readonly string[]).includes(slug)
  )
  if (slugs.length === 0) {
    log(`[agent] command ${command.id}: no valid stores in ${JSON.stringify(command.stores)}`)
    await post(
      deps.fetch,
      config,
      finishUrl,
      {
        status: 'failed',
        exitCode: 1,
        error: 'no valid store slugs in command',
        logTruncated: false,
      },
      log
    )
    return
  }

  // Issue #54: the stale-lock breaker runs BEFORE flock is spawned. A live,
  // young holder still blocks exactly as before (the `flock -w` below waits
  // and fails after lockWaitSec); a holder older than RUN_DEADLINE_MS is
  // signalled and the lock is re-probed, so the run proceeds instead of
  // waiting out a dead night. The nightly's outer `flock -n` is protected by
  // the same sweep in runAgentLoop — a stale holder is gone before the next
  // schedule, never a silent skip.
  const lock = await breakStaleRunLock(config.lockPath, {
    staleAfterMs: config.runDeadlineMs,
    flockPath: config.flockPath,
    log,
    ...deps.lock,
  })
  logLockOutcome(log, 'before on-demand run', lock)

  // Issue #56: the run's stdio goes to a file this agent does not own, so the
  // agent's death cannot break it. The path is created here (not in the spawn)
  // because a read-only state dir must still let the run happen — it just
  // loses the live log, and its own finish report still lands.
  const logPath = runLogPath(config.stateDir, command.id)
  const logDirReady = await ensureRunLogDir(logPath)
  // A new run starts with no handshake markers (issue #56 review). The tailer
  // trusts `.end` and the run trusts `.drained`, so a leftover pair — a reused
  // command id, a restored state dir — would either truncate this run's tail
  // (the tailer stops at its first EOF) or let the run skip its own report.
  // The command id is unique per claim, so any marker here belongs to a
  // finished or abandoned run.
  await clearRunHandshake(runLogPathsFor(logPath))

  // flock wraps the CHILD, not the agent: the lock is held exactly as long
  // as the scrape runs and released when it exits. The nightly unit holds
  // the same file with flock -n — whoever is first wins, the other skips.
  // `--command-id` is what makes the run report its own finish (issue #56);
  // the nightly never passes it, so the nightly path is unchanged.
  const cmd = [
    config.flockPath,
    '-w',
    String(config.lockWaitSec),
    config.lockPath,
    config.bunPath,
    `${config.distDir}/index.js`,
    '--publish',
    `--stores=${slugs.join(',')}`,
    `--state-dir=${config.stateDir}`,
    `--command-id=${command.id}`,
  ]
  // Issue #219: the re-ingest flags ride the command line only when the claim
  // carries them — an unflagged claim spawns today's exact command line.
  if (command.resetNovelty === true) cmd.push('--reset-novelty')
  if (command.wipeIngest === true) cmd.push('--wipe-ingest')
  const flagNames = [
    ...(command.resetNovelty === true ? ['resetNovelty'] : []),
    ...(command.wipeIngest === true ? ['wipeIngest'] : []),
  ]
  log(
    `[agent] command ${command.id}: spawning ${slugs.join(',')}` +
      (flagNames.length > 0 ? ` (re-ingest: ${flagNames.join(' + ')})` : '') +
      (logDirReady ? ` (log ${logPath})` : ' (no writable run-log dir)')
  )
  const child = deps.spawn(cmd, { env: { ...process.env }, logPath })
  // Prune AFTER the spawn: the log this run just created must count toward the
  // keep, otherwise the directory settles one file above RUN_LOG_KEEP.
  void pruneRunLogs(path.dirname(logPath))

  const buffer: EventBuffer = { pending: [], bytes: 0, truncated: false }
  let nextSeq = 0
  // Issue #106: one stamper per command. Its floor carries across batches, so a
  // buffered line stamped 4 ms earlier than the one before it is clamped
  // forward instead of making the feed's clock go backwards — and only a line's
  // own ISO prefix can raise that floor.
  const stamper = createEventStamper(now)
  let timedOut = false
  let exitCode: number | null = null
  let lastErrorLine: string | null = null
  let linesSinceFlush = 0

  // Serialized flush chain: batches post strictly in seq order, one at a
  // time, and only fully-posted batches leave the buffer. Each batch is
  // SPLICED out of the buffer synchronously — before any await — so a
  // truncation head-drop that lands during the in-flight POST can never
  // remove the wrong (still-unposted) events, and the byte accounting stays
  // exact; a failed POST puts its batch back at the head for the retry.
  let flushChain: Promise<void> = Promise.resolve()
  const takeBatch = (): AgentEvent[] => {
    const batch = buffer.pending.splice(0, RUN_TAIL_MAX_EVENTS)
    for (const event of batch) buffer.bytes -= event.message.length
    return batch
  }
  const flush = async (): Promise<void> => {
    while (buffer.pending.length > 0) {
      const batch = takeBatch()
      const ok = await post(deps.fetch, config, eventsUrl, { events: batch }, log)
      if (!ok) {
        buffer.pending.unshift(...batch)
        for (const event of batch) buffer.bytes += event.message.length
        return // keep everything; the next flush retries (idempotent)
      }
    }
  }
  const scheduleFlush = () => {
    flushChain = flushChain
      .then(() => flush())
      .catch((cause) => log(`[agent] flush: ${String(cause)}`))
  }

  const capture = (line: string, source: 'stdout' | 'stderr') => {
    // Issue #106: the stamper clamps to the newest ISO prefix seen, so the feed
    // is monotonic with seq even when the log's own prefixes are not.
    const event = stamper.stamp(nextSeq++, line, source)
    if (event.level === 'error') lastErrorLine = event.message
    bufferPush(buffer, event, config)
    linesSinceFlush++
    // Lines-based cadence: flush as soon as a batch of lines is waiting.
    if (linesSinceFlush >= config.flushBatchLines) {
      linesSinceFlush = 0
      scheduleFlush()
    }
  }

  const paths = runLogPathsFor(logPath)
  const readerDone = Promise.all([
    pumpLines(child.stdout, (line) => capture(line, 'stdout')),
    pumpLines(child.stderr, (line) => capture(line, 'stderr')),
  ]).then(() => undefined)
  // Kill a wedged child at the hard timeout. Issue #136 (audit S2, machine
  // M1): the timer anchors at the RUN's start — the moment
  // <stateDir>/run.lock.json names a holder that descends from THIS spawn
  // (the run writes the sidecar right after acquiring the lock, main.ts
  // holdRunLockMetadata) — not at the spawn: the `flock -w` queue wait is the
  // lock's budget, not the run's (childTimeoutMs's doc, docs/DEPLOY.md).
  // Until the sidecar is observed the SPAWN anchor stays armed as the named
  // fallback (a read-only state dir writes no sidecar; an unverifiable holder
  // is never anchored on), so the old bound exists whenever evidence is
  // missing. With the shipped config (childTimeoutMs = RUN_DEADLINE_MS + 30
  // min > the 30 min lockWaitSec) the fallback never fires during a queue —
  // the anchor always replaces it first.
  const spawnMs = Date.now()
  let killTimer: ReturnType<typeof setTimeout> | undefined
  const armKillAt = (deadlineMs: number, anchor: 'spawn' | 'run start'): void => {
    if (killTimer !== undefined) clearTimeout(killTimer)
    killTimer = setTimeout(
      () => {
        timedOut = true
        log(
          `[agent] command ${command.id}: exceeded ${config.childTimeoutMs}ms since ` +
            `${anchor} — killing child`
        )
        child.kill()
      },
      Math.max(0, deadlineMs - Date.now())
    )
  }
  armKillAt(spawnMs + config.childTimeoutMs, 'spawn')

  // The queued ──sidecar(pid)──▶ running transition (audit M1): watch the
  // sidecar while the flock wrapper waits, and re-anchor the hard stop at
  // `sidecar.startedAtMs + childTimeoutMs` once the holder belongs to this
  // spawn. Ancestry is the one identity the sidecar carries that this agent
  // can verify: the run holder's parent is the spawned flock wrapper (see
  // processParentPid). A pre-existing holder's sidecar — the nightly this run
  // is queued behind — never matches and never steals the anchor. The
  // watcher stops when the child is gone; the main flow decides the outcome.
  let runStartAtMs: number | null = null
  void (async () => {
    const holderParent = deps.lockHolderParent ?? processParentPid
    const pollMs = config.sidecarPollMs ?? RUN_LOCK_SIDECAR_POLL_MS
    const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)))
    for (;;) {
      const metadata = await readRunLockMetadata(config.lockPath)
      if (
        metadata !== null &&
        runStartAtMs === null &&
        typeof child.pid === 'number' &&
        child.pid > 0
      ) {
        const parent = await holderParent(metadata.pid).catch(() => null)
        if (parent === child.pid) {
          runStartAtMs = metadata.startedAtMs
          armKillAt(metadata.startedAtMs + config.childTimeoutMs, 'run start')
          log(
            `[agent] command ${command.id}: run.lock acquired by pid ${metadata.pid} — ` +
              `hard stop armed ${Math.round(config.childTimeoutMs / 60000)}min from run start`
          )
          return
        }
      }
      const childGone = await Promise.race([
        sleep(pollMs).then(() => false),
        child.exited.then(() => true),
      ])
      if (childGone) return
    }
  })().catch((cause) =>
    log(`[agent] command ${command.id}: run-start watcher failed: ${String(cause)}`)
  )

  // Time-based flush cadence while the child runs.
  const flushTimer = setInterval(scheduleFlush, config.flushIntervalMs)
  // The drain heartbeat (issue #90), started when the drain phase begins and
  // cleared by both the normal path and the finally. Declared outside the try
  // so the error paths can stop it too.
  let drainHeartbeatTimer: ReturnType<typeof setInterval> | undefined

  try {
    // Issue #56 review A1: the run announces the end of its log with
    // `<log>.end` BEFORE it reports itself, and the tailer (defaultSpawn) stops
    // there. So this resolves either at the handshake (the run is still alive)
    // or at the exit of a run that crashed or was killed without one. Waiting
    // only on the exit here would make the drain — and the finish — race the
    // run's own report, and the Worker refuses events for a terminal command.
    await Promise.race([readerDone, child.exited])
    // Bounded: a wedged reader must not block the report.
    await Promise.race([readerDone, new Promise((resolve) => setTimeout(resolve, 5000))])
    clearInterval(flushTimer)

    // Issue #90: the drain starts here and can outlast the run's patience (a
    // stalled events POST is bounded by `postTimeoutMs`, production 30 s, while
    // the run waits 15 s). Renew the heartbeat while this phase is alive — at
    // once, then every DRAIN_HEARTBEAT_MS — so the run distinguishes a slow
    // agent from a dead one and keeps the tail. Cleared once the finish is
    // posted (and in the finally for the error paths).
    void writeRunDraining(paths)
    drainHeartbeatTimer = setInterval(() => void writeRunDraining(paths), DRAIN_HEARTBEAT_MS)

    // Drain whatever the final lines left below the batch threshold — the
    // readers may have captured events after the last scheduled flush.
    flushChain = flushChain.then(flush, () => {})
    await flushChain

    // The run's own outcome, published in `<log>.end` before it started
    // waiting. Null when it crashed/was killed before writing one.
    const reported = await readRunEnd(paths)
    if (reported === null && !timedOut) {
      // No handshake: the run crashed or was killed without announcing an end,
      // so its exit code is all we have. The kill timer may also fire while we
      // wait here — the composition below re-checks it.
      exitCode = await child.exited
      // Issue #136 (audit M1, queued → failed): a child that exits before any
      // sidecar named this spawn's holder, at or past the flock wait budget,
      // is a run that never acquired run.lock — flock gave up. A run that
      // STARTED is anchored by the watcher above within one sidecar poll, so
      // this shape can only be the lock's (and the drain above was a no-op on
      // the empty log). Report it typed instead of a bare "exited 1": the
      // operator must see that the lock, not the scrape, failed.
      if (runStartAtMs === null && Date.now() - spawnMs >= config.lockWaitSec * 1000) {
        const waitSec = Math.round(config.lockWaitSec)
        log(
          `[agent] command ${command.id}: flock gave up after ${waitSec}s — run.lock not acquired`
        )
        await post(
          deps.fetch,
          config,
          finishUrl,
          {
            status: 'failed',
            exitCode: 1,
            error: `lock wait exceeded: run.lock not acquired within ${waitSec}s`,
            logTruncated: buffer.truncated,
          },
          log
        )
        return
      }
    }
    let status: 'success' | 'failed'
    let reportedExit: 0 | 1 | 2
    let error: string | null
    if (timedOut) {
      // The kill is authoritative: a timed-out run is a failure with exit 1
      // even if its own report (or an exit code 0 racing the deadline) says
      // otherwise — "failed / exit code 0" would read as a contradiction.
      status = 'failed'
      reportedExit = 1
      error = `timeout: scrape exceeded ${Math.round(config.childTimeoutMs / 60000)} minutes and was killed`
    } else if (reported !== null) {
      status = reported.status
      reportedExit = clampScrapeExitCode(reported.exitCode)
      error = clampScrapeError(reported.error)
    } else {
      reportedExit = clampScrapeExitCode(exitCode)
      status = reportedExit === 0 ? 'success' : 'failed'
      error =
        lastErrorLine ?? (exitCode === 0 ? null : `scrape exited with code ${exitCode ?? 'signal'}`)
    }

    // Issue #56: the run posts its own finish too (it holds the same command
    // id and ingest secret), which is what makes a deploy harmless — the run
    // outlives this agent and still closes its row. When this agent is alive
    // it reports FIRST (from the run's own `.end` outcome) and then acks, so
    // the events above are never refused for a terminal command. The Worker
    // only accepts `running → terminal`, so a second post is a no-op.
    //
    // Issue #105 review (A2): the ack is the run's cue to stay silent, so it
    // must cover BOTH halves this agent owns. A finish-only ack would let the
    // run take the drained early return while a permanently failing events
    // POST kept the tail out of the feed — the exact loss #105 exists to
    // prevent. Posting the finish alone is no better: the Worker refuses
    // events for a terminal command (409), so the run could never deliver the
    // tail afterwards. A run that is still alive (`reported !== null`) and
    // whose final flush could not post a batch therefore keeps BOTH: the run's
    // fallback owns the final tail and the terminal state. `pending` is
    // non-empty exactly when that flush failed.
    const eventsFlushed = buffer.pending.length === 0
    if (reported !== null && !eventsFlushed) {
      log(
        `[agent] command ${command.id}: ${buffer.pending.length} event(s) unposted — ` +
          'leaving the finish and the drain ack to the run'
      )
    } else {
      const posted = await post(
        deps.fetch,
        config,
        finishUrl,
        { status, exitCode: reportedExit, error, logTruncated: buffer.truncated },
        log
      )
      if (reported !== null && posted) {
        // The ack is the run's cue to exit without reporting itself. Only
        // after a successful post: if the Worker refused it, the run retries
        // on its own, which is the whole point of having two reporters.
        await writeRunDrained(paths)
      }
      if (posted) {
        // Logged only when this agent actually posted the terminal state: the
        // journal line means "reported", not "about to report" — and it
        // carries the real exit code when there is one. The withheld path
        // above logs that the run owns the report instead.
        log(`[agent] command ${command.id}: finished ${status} (exit ${exitCode ?? reportedExit})`)
      }
    }
    // The drain is over (acked or not): stop claiming progress. The run's wait
    // then ends on its own ack or after a quiet window, exactly as documented.
    clearInterval(drainHeartbeatTimer)

    // The run exits as soon as it sees the ack, or after its own fallback
    // report when there is none (issue #111 A1: quiet window + rescue tail +
    // finish). The grace is sized for that report (`RUN_EXIT_GRACE_MS`) and
    // still bounded: a run that hangs after the drain must not wedge the
    // agent's poll loop.
    const graceMs = config.postReportGraceMs ?? RUN_EXIT_GRACE_MS
    const exitedInTime = await Promise.race([
      child.exited.then(() => true),
      new Promise<false>((resolve) => setTimeout(() => resolve(false), graceMs)),
    ])
    if (exitedInTime) {
      exitCode = await child.exited
    } else {
      log(`[agent] command ${command.id}: run did not exit after the drain — killing it`)
      child.kill()
      await Promise.race([
        child.exited,
        new Promise((resolve) => setTimeout(() => resolve(null), RUN_KILL_WAIT_MS)),
      ])
    }
  } finally {
    clearTimeout(killTimer)
    clearInterval(flushTimer)
    clearInterval(drainHeartbeatTimer)
  }
}

/** Splits a byte stream into lines (without the trailing newline). */
async function pumpLines(
  stream: AsyncIterable<Uint8Array>,
  onLine: (line: string) => void
): Promise<void> {
  const decoder = new TextDecoder()
  let buf = ''
  for await (const chunk of stream) {
    buf += decoder.decode(chunk, { stream: true })
    let idx: number
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx)
      buf = buf.slice(idx + 1)
      // Every line is an event — even an empty one the admin would have seen.
      onLine(line)
    }
  }
  buf += decoder.decode()
  if (buf.length > 0) onLine(buf)
}

// --- the poll loop --------------------------------------------------------------

export type PollDeps = RunCommandDeps

/** One poll → at most one claimed command, driven to completion. */
export async function pollOnce(config: AgentConfig, deps: PollDeps): Promise<boolean> {
  // Issue #219: the pause gate at the agent's entry. While `<stateDir>/PAUSED`
  // exists nothing is CLAIMED — a command row is never moved to running, so
  // there is no row to strand and the Worker's queue simply waits. One clear
  // log line per poll (the loop sleeps past it); the loop keeps sweeping the
  // run lock as usual. The claimed-then-paused race is covered on the run
  // side: the spawned process checks the same file first thing (main.ts).
  if (await Effect.runPromise(isPaused(config.stateDir))) {
    ;(deps.log ?? createLog('agent'))(
      `[agent] paused; delete the file to resume (${path.join(config.stateDir, PAUSED_FILENAME)})`
    )
    return false
  }
  const res = await deps.fetch(`${config.scrapeBase}/next`, {
    headers: { Authorization: `Bearer ${config.secret}` },
    signal: AbortSignal.timeout(config.postTimeoutMs),
  })
  if (!res.ok) throw new Error(`scrape/next → HTTP ${res.status}`)
  const body = (await res.json()) as { command: ClaimedCommand | null }
  if (!body.command) return false
  await runCommand(body.command, config, deps)
  return true
}

/**
 * The service loop: never exits. Errors are logged and the loop continues
 * after the poll interval (systemd Restart=always is only a backstop).
 */
export async function runAgentLoop(config: AgentConfig, deps: PollDeps): Promise<never> {
  const log = deps.log ?? createLog('agent')
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)))
  // The promise never resolves; the type lie keeps the signature honest
  // about "this only returns if the process is killed".
  for (;;) {
    try {
      // Issue #54: the nightly's stale-lock breaker. The agent is the only
      // long-running service, so its 15s sweep is what keeps a wedged holder
      // (including one left by a pre-#54 run) from making the nightly's
      // `flock -n` exit silently. It never throws: an unreadable sidecar or
      // an unkillable pid is logged and the loop continues.
      const lock = await breakStaleRunLock(config.lockPath, {
        staleAfterMs: config.runDeadlineMs,
        flockPath: config.flockPath,
        log,
        ...deps.lock,
      })
      logLockOutcome(log, 'sweep', lock)
      const worked = await pollOnce(config, deps)
      if (worked) continue // another command may be waiting — poll immediately
    } catch (cause) {
      log(`[agent] poll failed (continuing): ${String(cause)}`)
    }
    await sleep(config.pollMs)
  }
}

/**
 * Journal the breaker's non-routine outcomes. `held` is the normal case and
 * stays silent — a young live run is not news; a takeover or an unidentifiable
 * holder is.
 */
function logLockOutcome(log: LogFn, context: string, result: StaleLockResult): void {
  switch (result.action) {
    case 'taken-over':
      log(
        `[agent] ${context}: took over run.lock from stale pid ${result.pid} ` +
          `(${Math.round(result.ageMs / 1000)}s old) — retrying the lock`
      )
      break
    case 'failed':
      log(`[agent] ${context}: stale-lock takeover failed (${result.reason}) — flock will wait`)
      break
    case 'none':
      if (result.reason === 'holder-unknown') {
        log(
          `[agent] ${context}: run.lock is held without readable holder metadata ` +
            '(pre-#54 holder?) — cannot safely break it; flock will wait/skip'
        )
      }
      break
    default:
      break
  }
}

// --- entrypoint -------------------------------------------------------------------

if (import.meta.main) {
  const config = agentConfigFromEnv()
  if (!config) {
    process.stderr.write(
      '[agent] RUMAQ_INGEST_URL and RUMAQ_INGEST_SECRET must be set (they come\n' +
        '[agent] from /etc/rumaq-scraper/env via the systemd unit).\n'
    )
    process.exit(1)
  }
  const log = createLog('agent')
  log(`polling ${config.scrapeBase}/next every ${config.pollMs}ms`)
  void runAgentLoop(config, { fetch: (...args) => fetch(...args), spawn: defaultSpawn })
}
