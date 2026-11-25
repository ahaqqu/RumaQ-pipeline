// CLI entry — scrapes new brochure pages, OCRs them, matches against the
// canonical catalog, and publishes a price snapshot (dry-run until go-live).
// Exit codes: 0 ok, 1 self-check/usage failure (the post-deploy gate), and
// the pipeline's real exit code for scoped runs.
//
//   bun src/main.ts [--publish] [--self-check] [--state-dir=DIR] [--stores=slug1,slug2]
//                   [--command-id=ID]
//
// --publish may also come from RUMAQ_PUBLISH=true in the environment (the
// systemd unit's go-live switch: no unit edit, one env line as root).
// --self-check is the post-deploy gate (vps-deploy rumaq's health_unit).
// --stores scopes a run to the given slugs (docs/plan/scrape-now.md §2) —
// that is the on-demand path the scrape agent drives.
//
// --command-id is the same on-demand path's second half (issue #56): the agent
// claims a command, spawns this process detached with the id, and this process
// posts its OWN `finish` when it ends (including on SIGTERM), so a deploy that
// kills the agent cannot leave the command stuck in `running`. The agent still
// posts a backstop finish; the Worker only accepts `running → terminal`, so
// the two cannot conflict. Unset for the nightly and for direct CLI runs.
//
// --reset-novelty / --wipe-ingest are the re-ingest flags (issue #219): the
// agent forwards them from a claimed command and nothing else sets them. The
// run purges each scoped store's novelty state before its phase (reset) and
// surfaces that a wipe was requested in its log (wipe — the Worker did the
// wipe before queuing; the run only reports it). Without both flags every run
// is byte-for-byte today's behavior.
//
// The pause flag (issue #219): `<stateDir>/PAUSED` present short-circuits this
// entry BEFORE the lock, the reporter and any store work — exit 0, one log
// line, nothing written. It gates BOTH shapes of this entry (the nightly and
// the agent-spawned Scrape-Now run); the agent's own poll checks it too
// (agent.ts), so a claimed command that races the flag still closes cleanly
// (this process exits 0 before creating a reporter, so the agent's backstop
// — alive by construction, it spawned this run — posts the finish).
//
// A failed NIGHTLY run exits 0 on purpose: the failure is logged to the
// journal and recorded in status.json (the pipeline still carries its own
// exit code 1/2 internally), the systemd unit stays green, and the timer
// simply retries tomorrow. Seven consecutive failed nights trip the
// freshness gate instead (scripts/github/check-price-freshness.sh) — that,
// not one bad run, is the service-down signal. A scoped (--stores) run must
// NOT soft-exit: the scrape agent depends on the real exit code to finish
// its command failed, so scoped failures exit 1/2. The deploy-time
// self-check still exits 1 so a tree that cannot run fails its deploy.
//
// One nightly failure is NOT soft (issue #58): `missing_credential`. A blank
// OPEN_ROUTER_KEY is a deploy misconfiguration that tomorrow's timer cannot
// heal, and the operator must see the unit red next to the failed self-check
// instead of a fresh status.json on an otherwise silent box.

import path from 'node:path'

import { Effect } from 'effect'

import { parseArgs } from './args.js'
import {
  clampScrapeError,
  clampScrapeExitCode,
  createCommandReporter,
  createSignalReport,
  installCrashReport,
  type ScrapeCommandFinish,
} from './command-report.js'
import { resolveDeadlines } from './deadlines.js'
import { isPaused, PAUSED_FILENAME } from './fetch/state.js'
import { isMissingCredential, PipelineFailure, runPipeline } from './pipeline.js'
import { holdRunLockMetadata } from './run-lock.js'
import { runSelfCheck } from './selfcheck.js'

const args = parseArgs(process.argv.slice(2))

if (args.storesError || args.commandIdError) {
  process.stderr.write(`[scraper] ${args.storesError ?? args.commandIdError}\n`)
  process.exit(1)
}

if (args.selfCheck) {
  // The unit's journal is the only place a failed deploy explains itself —
  // never run this silent.
  Effect.runPromise(
    runSelfCheck({
      stateDir: args.stateDir,
      publish: args.publish,
      log: (message) => process.stdout.write(`${message}\n`),
    })
  ).then(
    (results) => {
      const failed = results.filter((result) => !result.ok)
      process.exitCode = failed.length > 0 ? 1 : 0
    },
    (error) => {
      process.stderr.write(`${String(error)}\n`)
      process.exitCode = 1
    }
  )
} else {
  // Issue #219: the pause gate, FIRST — before the lock, the reporter, the
  // sidecar and any store work, so a paused box writes nothing and touches
  // no command row. --self-check deliberately bypasses this branch: it is the
  // deploy gate and must prove the tree runs even while paused.
  const paused = await Effect.runPromise(isPaused(args.stateDir))
  if (paused) {
    process.stdout.write(
      `[scraper] paused; delete the file to resume (${path.join(args.stateDir, PAUSED_FILENAME)})\n`
    )
    process.exit(0)
  }
  // Issue #54: the lock now has a visible owner. Every production invocation
  // runs under the shared flock (the nightly unit's `flock -n`, the agent's
  // `flock -w`); writing the pid/start sidecar here is what lets the stale-lock
  // breaker tell a live young holder from a 12-hour-old wedged one. Metadata is
  // best-effort observability — a state dir we cannot write logs and continues.
  // `--self-check` is a fast deploy gate, not a scrape: no lock, no sidecar.
  const deadlines = resolveDeadlines()
  // Issue #56: the run reports its own terminal state. Null for the nightly
  // and for a direct CLI run — nothing to report to, and the behaviour must
  // stay exactly as it was.
  const reporter = createCommandReporter({
    commandId: args.commandId,
    // Where the agent's run log and the drain handshake live (#56 A1): the run
    // announces its end there and waits to be drained before it exits.
    stateDir: args.stateDir,
  })
  // A crash is the third way a run ends (the other two are the Effect's own
  // success/failure branches): report it, or the row is `running` for 2 h.
  installCrashReport(reporter)
  const report = (outcome: ScrapeCommandFinish): Promise<void> =>
    reporter === null ? Promise.resolve() : reporter.finish(outcome).then(() => undefined)
  const lockHandle = await holdRunLockMetadata({
    lockPath: path.join(args.stateDir, 'run.lock'),
    runDeadlineMs: deadlines.runDeadlineMs,
    mode: args.stores ? 'scoped' : 'nightly',
    log: (message) => process.stderr.write(`${message}\n`),
    // A SIGTERM is a deploy, the agent's hard timeout or an operator stop: the
    // sidecar is already cleaned by then, so this is the last chance to leave
    // a terminal `scrape_commands` row instead of a `running` one for the
    // Worker's 2 h stale sweep. Bounded (one attempt) so a stopping run never
    // holds the box for a Worker that is not answering.
    onSignal: createSignalReport(reporter),
  })
  const program = runPipeline({
    stateDir: args.stateDir,
    dryRun: !args.publish,
    stores: args.stores,
    // Issue #219: the re-ingest flags, forwarded only from a claimed command.
    resetNovelty: args.resetNovelty,
    wipeIngest: args.wipeIngest,
  }).pipe(
    Effect.tap((status) =>
      Effect.sync(() => {
        for (const [slug, entry] of Object.entries(status.stores)) {
          process.stdout.write(
            `${slug}: ${entry.pagesFound} pages, ${entry.newImages} new, ` +
              `${entry.existingImages} existing, ${entry.itemsExtracted} items, ${entry.itemsRejected} rejected\n`
          )
        }
        if (status.match) {
          process.stdout.write(
            `match: ${status.match.exact} exact, ${status.match.embedding} embedding, ` +
              `${status.match.ai} ai, ${status.match.solo} new, ${status.match.reviewItems} review\n`
          )
        }
      })
    )
  )

  Effect.runPromise(program).then(
    async () => {
      // Report before exiting: the process's own exit must not be what makes
      // the row terminal (that is exactly the coupling #56 removes).
      await report({ status: 'success', exitCode: 0, error: null })
      process.exit(0)
    },
    async (error) => {
      if (args.stores) {
        // Scoped runs report the pipeline's REAL exit code — the scrape
        // agent finishes its command failed with it. See the header.
        const exitCode = error instanceof PipelineFailure ? error.exitCode : 1
        process.stderr.write(`[scraper] scoped run failed (exit ${exitCode}): ${String(error)}\n`)
        await report({
          status: 'failed',
          exitCode: clampScrapeExitCode(exitCode),
          error: clampScrapeError(String(error)),
        })
        lockHandle.release()
        process.exit(exitCode === 2 ? 2 : 1)
      }
      // Issue #58: the one nightly failure that is not soft. A missing
      // OpenRouter credential cannot heal overnight; keep the unit red so the
      // operator sees it beside the failed deploy self-check.
      if (isMissingCredential(error)) {
        process.stderr.write(
          `[scraper] nightly run blocked at preflight (exit 1, no store touched): ${String(error)}\n`
        )
        lockHandle.release()
        process.exit(1)
      }
      // Soft on purpose — see the header: a failed nightly run is logged
      // (journal + status.json) and retried by tomorrow's timer, not turned
      // into a failed unit that flags the box's shared doctor.
      process.stderr.write(
        `[scraper] nightly run failed (logged + reported; retrying next scheduled run): ${String(error)}\n`
      )
      lockHandle.release()
      process.exit(0)
    }
  )
}
