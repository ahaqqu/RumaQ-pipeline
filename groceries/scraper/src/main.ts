// CLI entry — supports:
//   1. v2 subcommands (`discover`, `extract`, `reprocess`, `enrich-images`, `publish`, `scheduled-run` — dynamically imported so
//      they never load legacy ocr/, match/, categorize/classify.ts, or v1 publish/)
//   2. legacy scrape/self-check pipeline (`bun src/main.ts [--publish] [--self-check] ...`)

import { parseArgs } from './args.js'
import type { ScrapeCommandFinish } from './command-report.js'

const args = parseArgs(process.argv.slice(2))

if (args.command === 'discover') {
  if (args.discoverError || !args.discover) {
    process.stderr.write(`[discover] ${args.discoverError ?? 'invalid discover arguments'}\n`)
    process.exit(1)
  }
  const { runDiscoverCli } = await import('./discovery/run-discover.js')
  const exitCode = await runDiscoverCli(args.discover)
  process.exit(exitCode)
}

if (args.command === 'extract') {
  if (args.extractError || !args.extract) {
    process.stderr.write(`[extract] ${args.extractError ?? 'invalid extract arguments'}\n`)
    process.exit(1)
  }
  const { runExtractCli } = await import('./orchestrator/run-extract.js')
  const exitCode = await runExtractCli(args.extract)
  process.exit(exitCode)
}

if (args.command === 'reprocess') {
  if (args.reprocessError || !args.reprocess) {
    process.stderr.write(`[reprocess] ${args.reprocessError ?? 'invalid reprocess arguments'}\n`)
    process.exit(1)
  }
  const { runReprocessCli } = await import('./orchestrator/run-extract.js')
  const exitCode = await runReprocessCli(args.reprocess)
  process.exit(exitCode)
}

if (args.command === 'enrich-images') {
  if (args.enrichImagesError || !args.enrichImages) {
    process.stderr.write(
      `[enrich-images] ${args.enrichImagesError ?? 'invalid enrich-images arguments'}\n`
    )
    process.exit(1)
  }
  const { runEnrichImagesCli } = await import('./orchestrator/run-enrich-images.js')
  const exitCode = await runEnrichImagesCli(args.enrichImages)
  process.exit(exitCode)
}

if (args.command === 'publish') {
  if (args.publishError || !args.publishArgs) {
    process.stderr.write(`[publish] ${args.publishError ?? 'invalid publish arguments'}\n`)
    process.exit(1)
  }
  const { runPublishCli } = await import('./orchestrator/run-publish.js')
  const exitCode = await runPublishCli(args.publishArgs)
  process.exit(exitCode)
}

if (args.command === 'scheduled-run') {
  if (args.scheduledRunError || !args.scheduledRun) {
    process.stderr.write(
      `[scheduled-run] ${args.scheduledRunError ?? 'invalid scheduled-run arguments'}\n`
    )
    process.exit(2)
  }
  const { runScheduledCli } = await import('./orchestrator/run-scheduled.js')
  const exitCode = await runScheduledCli(args.scheduledRun)
  process.exit(exitCode)
}

if (args.storesError || args.commandIdError) {
  process.stderr.write(`[scraper] ${args.storesError ?? args.commandIdError}\n`)
  process.exit(1)
}

// Legacy v1 pipeline imports remain strictly inside this branch so `discover`
// never loads ocr/, match/, categorize/, or v1 publish/.
const path = await import('node:path')
const { Effect } = await import('effect')
const {
  clampScrapeError,
  clampScrapeExitCode,
  createCommandReporter,
  createSignalReport,
  installCrashReport,
} = await import('./command-report.js')
const { resolveDeadlines } = await import('./deadlines.js')
const { isMissingCredential, PipelineFailure, runPipeline } = await import('./pipeline.js')
const { holdRunLockMetadata } = await import('./run-lock.js')
const { runSelfCheck } = await import('./selfcheck.js')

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
  const deadlines = resolveDeadlines()
  const reporter = createCommandReporter({
    commandId: args.commandId,
    stateDir: args.stateDir,
  })
  installCrashReport(reporter)
  const report = (outcome: ScrapeCommandFinish): Promise<void> =>
    reporter === null ? Promise.resolve() : reporter.finish(outcome).then(() => undefined)
  const lockHandle = await holdRunLockMetadata({
    lockPath: path.join(args.stateDir, 'run.lock'),
    runDeadlineMs: deadlines.runDeadlineMs,
    mode: args.stores ? 'scoped' : 'nightly',
    log: (message) => process.stderr.write(`${message}\n`),
    onSignal: createSignalReport(reporter),
  })
  const program = runPipeline({
    stateDir: args.stateDir,
    dryRun: !args.publish,
    stores: args.stores,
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
      await report({ status: 'success', exitCode: 0, error: null })
      process.exit(0)
    },
    async (error) => {
      if (args.stores) {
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
      if (isMissingCredential(error)) {
        process.stderr.write(
          `[scraper] nightly run blocked at preflight (exit 1, no store touched): ${String(error)}\n`
        )
        lockHandle.release()
        process.exit(1)
      }
      process.stderr.write(
        `[scraper] nightly run failed (logged + reported; retrying next scheduled run): ${String(error)}\n`
      )
      lockHandle.release()
      process.exit(0)
    }
  )
}
