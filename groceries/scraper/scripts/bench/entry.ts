// CLI entrypoint for scripts/bench.sh. Kept separate from main.ts so the test
// suite can import runCli without executing the CLI at module load.
import { main } from './main.js'

main(process.argv.slice(2)).catch((error: unknown) => {
  process.stderr.write(`bench: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
})
