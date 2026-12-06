// CLI argument parsing — extracted from main.ts so the rules are unit-testable
// (main.ts is a side-effectful entry: importing it runs the pipeline).

import { SCRAPE_STORE_SLUGS } from '@rumaq/contract'

import { COMMAND_ID_PATTERN } from './command-report.js'

export interface DiscoverCliArgs {
  storeCode: string
  stateDir: string
  freezeDir?: string
  replayDir?: string
  campaignRefKatalog?: string
  campaignRefKoran?: string
  offline: boolean
  maxPagesBudget?: number
}

export type CliArgs = {
  command: 'legacy' | 'discover'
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
  discover?: DiscoverCliArgs
  discoverError?: string
}

const DEFAULT_DISCOVER_STORE = 'superindo-jabodetabek-palembang'

function parseDiscoverArgs(argv: string[], env: NodeJS.ProcessEnv): CliArgs {
  const defaultStateDir = env.RUMAQ_SCRAPER_STATE_DIR ?? 'state'
  const rest = argv.filter((arg, index) => !(index === 0 && arg === 'discover'))
  // Handle `discover` placed after flags too (though positional first is standard).
  const flags = rest.length === argv.length ? argv.filter((arg) => arg !== 'discover') : rest

  let storeCode = DEFAULT_DISCOVER_STORE
  let stateDir = defaultStateDir
  let freezeDir: string | undefined
  let replayDir: string | undefined
  let campaignRefKatalog: string | undefined
  let campaignRefKoran: string | undefined
  let offline = false
  let maxPagesBudget: number | undefined
  let discoverError: string | undefined

  const readRequiredValue = (arg: string, prefix: string): string | undefined => {
    const val = arg.slice(prefix.length).trim()
    if (!val) {
      discoverError ??= `${prefix} requires a non-empty value`
      return undefined
    }
    return val
  }

  for (const arg of flags) {
    if (arg === '--publish' || arg.startsWith('--publish=')) {
      discoverError ??= 'discover never publishes: --publish is forbidden with discover'
      continue
    }
    if (arg === '--offline') {
      offline = true
      continue
    }
    if (arg.startsWith('--store=')) {
      const val = readRequiredValue(arg, '--store=')
      if (val !== undefined) storeCode = val
      continue
    }
    if (arg.startsWith('--state-dir=')) {
      const val = readRequiredValue(arg, '--state-dir=')
      if (val !== undefined) stateDir = val
      continue
    }
    if (arg.startsWith('--freeze-dir=')) {
      const val = readRequiredValue(arg, '--freeze-dir=')
      if (val !== undefined) freezeDir = val
      continue
    }
    if (arg.startsWith('--replay=')) {
      const val = readRequiredValue(arg, '--replay=')
      if (val !== undefined) replayDir = val
      continue
    }
    if (arg.startsWith('--campaign-ref-katalog=')) {
      const val = readRequiredValue(arg, '--campaign-ref-katalog=')
      if (val !== undefined) campaignRefKatalog = val
      continue
    }
    if (arg.startsWith('--campaign-ref-koran=')) {
      const val = readRequiredValue(arg, '--campaign-ref-koran=')
      if (val !== undefined) campaignRefKoran = val
      continue
    }
    if (arg.startsWith('--max-pages=')) {
      const raw = readRequiredValue(arg, '--max-pages=')
      if (raw !== undefined) {
        if (!/^\d+$/.test(raw) || Number(raw) < 1) {
          discoverError ??= `--max-pages=${JSON.stringify(raw)} must be a positive integer`
        } else {
          maxPagesBudget = Number(raw)
        }
      }
      continue
    }
    discoverError ??= `unknown discover flag or argument: ${arg}`
  }

  // Ambient RUMAQ_PUBLISH=true is deliberately ignored in discover mode.
  return {
    command: 'discover',
    publish: false,
    selfCheck: false,
    stateDir,
    discover: discoverError
      ? undefined
      : {
          storeCode,
          stateDir,
          ...(freezeDir !== undefined ? { freezeDir } : {}),
          ...(replayDir !== undefined ? { replayDir } : {}),
          ...(campaignRefKatalog !== undefined ? { campaignRefKatalog } : {}),
          ...(campaignRefKoran !== undefined ? { campaignRefKoran } : {}),
          offline,
          ...(maxPagesBudget !== undefined ? { maxPagesBudget } : {}),
        },
    ...(discoverError !== undefined ? { discoverError } : {}),
  }
}

export function parseArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): CliArgs {
  if (argv[0] === 'discover' || argv.some((arg) => arg === 'discover')) {
    return parseDiscoverArgs(argv, env)
  }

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

  return {
    command: 'legacy',
    publish,
    selfCheck,
    stateDir,
    stores,
    storesError,
    commandId,
    commandIdError,
  }
}
