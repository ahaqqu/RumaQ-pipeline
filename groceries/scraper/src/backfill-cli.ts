// CLI entry for the offline replay-backfill job (issue #373, checklist
// item 5) — see categorize/backfill.ts for the contract. Exits 0 when the
// queue drained (or was already empty), 1 on any typed failure; the job is
// idempotent, so a failed run is simply re-run.
//
//   bun groceries/scraper/src/backfill-cli.ts [--state-dir=DIR]

import { Effect } from 'effect'

import { runBackfill } from './categorize/backfill.js'

function argValue(name: string): string | undefined {
  const inline = process.argv.find((a) => a.startsWith(`--${name}=`))
  if (inline) return inline.slice(name.length + 3)
  return undefined
}

const stateDir = argValue('state-dir') ?? 'state'

Effect.runPromise(
  runBackfill({
    stateDir,
    log: (message) => process.stdout.write(`${message}\n`),
  })
).then(
  () => process.exit(0),
  (error) => {
    process.stderr.write(`[backfill] failed: ${String(error)}\n`)
    process.exit(1)
  }
)
