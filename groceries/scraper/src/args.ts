// CLI argument parsing — extracted from main.ts so the rules are unit-testable
// (main.ts is a side-effectful entry: importing it runs the pipeline).

import { SCRAPE_STORE_SLUGS } from '@rumaq/contract'

import { COMMAND_ID_PATTERN } from './command-report.js'

export type CliArgs = {
  publish: boolean
  selfCheck: boolean
  stateDir: string
  /** Store slugs to scrape; unset = every configured store (the nightly). */
  stores?: string[]
  /** Set when --stores carried an empty or unknown slug list. */
  storesError?: string
  /**
   * The Scrape Now command this run serves (issue #56). Set by the agent;
   * the run uses it to post its own `finish`, so a deploy that kills the
   * agent cannot leave the command stuck in `running`. Unset for the nightly.
   */
  commandId?: string
  /** Set when --command-id carried a value the Worker could not accept. */
  commandIdError?: string
  /**
   * Issue #219: the claimed command carried resetNovelty — the run purges each
   * scoped store's novelty state before its phase so every live page
   * re-classifies as new. Never set by the nightly or a direct CLI run; the
   * agent passes it only from a claimed command's flag.
   */
  resetNovelty?: boolean
  /**
   * Issue #219: the claimed command carried wipeIngest — the Worker already
   * wiped the store's ingest rows before queuing; the run only SURFACES that
   * in its log (the admin feed), it takes no wipe action.
   */
  wipeIngest?: boolean
}

export function parseArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): CliArgs {
  const selfCheck = argv.includes('--self-check')
  const publish =
    argv.includes('--publish') || ['1', 'true', 'yes'].includes(env.RUMAQ_PUBLISH ?? '')
  const stateDirArg = argv.find((arg) => arg.startsWith('--state-dir='))
  const stateDir = stateDirArg
    ? stateDirArg.slice('--state-dir='.length)
    : (env.RUMAQ_SCRAPER_STATE_DIR ?? 'state')

  // --stores=slug1,slug2 scopes a run to the given stores (docs/plan/
  // scrape-now.md §2). Validated here so an unknown slug is a loud usage
  // error, never a silently empty run.
  const storesArg = argv.find((arg) => arg.startsWith('--stores='))
  let stores: string[] | undefined
  let storesError: string | undefined
  if (storesArg !== undefined) {
    const slugs = storesArg
      .slice('--stores='.length)
      .split(',')
      .map((slug) => slug.trim())
      .filter(Boolean)
    const unknown = slugs.filter(
      (slug) => !(SCRAPE_STORE_SLUGS as readonly string[]).includes(slug)
    )
    if (slugs.length === 0) {
      storesError = '--stores= needs at least one store slug'
    } else if (unknown.length > 0) {
      storesError =
        `unknown store slug(s): ${unknown.join(', ')} — ` +
        `known stores: ${SCRAPE_STORE_SLUGS.join(', ')}`
    } else {
      stores = [...new Set(slugs)]
    }
  }

  // --command-id=<id> ties this run to a claimed scrape command (issue #56).
  // Validated here for the same reason the slugs are: the value ends up in a
  // URL path and a log file name, so a bad one must be a loud usage error,
  // never a silently unreported run.
  const commandIdArg = argv.find((arg) => arg.startsWith('--command-id='))
  let commandId: string | undefined
  let commandIdError: string | undefined
  if (commandIdArg !== undefined) {
    const value = commandIdArg.slice('--command-id='.length).trim()
    if (COMMAND_ID_PATTERN.test(value)) {
      commandId = value
    } else {
      commandIdError = `--command-id=${JSON.stringify(value)} is not a valid command id`
    }
  }

  // Issue #219: the re-ingest flags the agent forwards from a claimed command.
  // Presence flags (no value): the agent appends them only when the claimed
  // command carries the flag, and nothing else in the command line is parsed
  // differently when they are absent — a run without them behaves byte-for-byte
  // like every run before this issue.
  const resetNovelty = argv.includes('--reset-novelty') || undefined
  const wipeIngest = argv.includes('--wipe-ingest') || undefined

  return {
    publish,
    selfCheck,
    stateDir,
    stores,
    storesError,
    commandId,
    commandIdError,
    resetNovelty,
    wipeIngest,
  }
}
