// CLI argument parsing — extracted from main.ts so the rules are unit-testable
// (main.ts is a side-effectful entry: importing it runs the pipeline).

import * as v from 'valibot'
import { SCRAPE_STORE_SLUGS } from '@rumaq/contract'
import {
  idempotencyKeySchema,
  sha256HexSchema,
  storeCodeSchema,
  uuidSchema,
} from '@rumaq/contract-v2'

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

export interface ExtractCliArgs {
  storeCode: string
  stateDir: string
  revisionId: string
  runId?: string
  dryRun: boolean
  confirmPaid: boolean
  maxCalls?: number
  maxSpendUsd?: number
  maxImageGroundingCalls: number
  skipImageEnrichment: boolean
  enableCanonicalization?: boolean
  canonicalizerBatchSize?: number
  enableMultimodalDecisionRetry?: boolean
  serviceTier?: 'flex' | 'standard'
  autoPublish?: boolean
  idempotencyKey?: string
}

export interface ReprocessCliArgs extends ExtractCliArgs {
  freezeDir?: string
}

export interface EnrichImagesCliArgs {
  storeCode: string
  stateDir: string
  revisionId: string
  runId: string
  dryRun: boolean
  confirmPaid: boolean
  maxCalls?: number
  maxSpendUsd?: number
  maxImageGroundingCalls: number
}

export interface PublishCliArgs {
  batchId: string
  manifestSha256: string
  idempotencyKey: string
  dryRun: boolean
}

export interface ScheduledRunCliArgs {
  storeCode: string
  stateDir: string
  statusFile?: string
  dryRun: boolean
  confirmPaid: boolean
  maxSpendUsd: number
  maxCalls?: number
  skipImageEnrichment: boolean
  maxImageGroundingCalls: number
  serviceTier: 'flex' | 'standard'
  autoPublish: boolean
}

export type CliArgs = {
  command:
    | 'legacy'
    | 'discover'
    | 'extract'
    | 'reprocess'
    | 'enrich-images'
    | 'publish'
    | 'scheduled-run'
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
  extract?: ExtractCliArgs
  extractError?: string
  reprocess?: ReprocessCliArgs
  reprocessError?: string
  enrichImages?: EnrichImagesCliArgs
  enrichImagesError?: string
  publishArgs?: PublishCliArgs
  publishError?: string
  scheduledRun?: ScheduledRunCliArgs
  scheduledRunError?: string
}

const DEFAULT_V2_STORE = 'superindo-jabodetabek-palembang'
const DEFAULT_MAX_IMAGE_GROUNDING_CALLS = 50
const DEFAULT_SERVICE_TIER: 'flex' | 'standard' = 'flex'
const DEFAULT_SCHEDULED_MAX_SPEND_USD = 3.5
type V2Subcommand =
  | 'discover'
  | 'extract'
  | 'reprocess'
  | 'enrich-images'
  | 'publish'
  | 'scheduled-run'
const V2_SUBCOMMANDS = new Set<V2Subcommand>([
  'discover',
  'extract',
  'reprocess',
  'enrich-images',
  'publish',
  'scheduled-run',
])

function detectV2Subcommand(argv: readonly string[]): V2Subcommand | null {
  if (argv.length === 0) return null
  if (V2_SUBCOMMANDS.has(argv[0]! as V2Subcommand)) {
    return argv[0] as V2Subcommand
  }
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!
    if (token.startsWith('-')) {
      // Skip value token if flag uses space-separated syntax (not `--flag=val` and not boolean flag)
      if (!token.includes('=') && i + 1 < argv.length && !argv[i + 1]!.startsWith('-')) {
        const next = argv[i + 1]!
        if (!V2_SUBCOMMANDS.has(next as V2Subcommand)) {
          i += 1
        }
      }
      continue
    }
    if (V2_SUBCOMMANDS.has(token as V2Subcommand)) {
      return token as V2Subcommand
    }
    return null
  }
  return null
}

function parseDiscoverArgs(argv: string[], env: NodeJS.ProcessEnv): CliArgs {
  const defaultStateDir = env.RUMAQ_SCRAPER_STATE_DIR ?? 'state'
  const rest = argv.filter((arg, index) => !(index === 0 && arg === 'discover'))
  // Handle `discover` placed after flags too (though positional first is standard).
  const flags = rest.length === argv.length ? argv.filter((arg) => arg !== 'discover') : rest

  let storeCode = DEFAULT_V2_STORE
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

function readFlagValue(
  argv: readonly string[],
  index: number,
  flagName: string
): { value: string | undefined; nextIndex: number; error?: string } {
  const arg = argv[index]!
  const prefix = `${flagName}=`
  if (arg.startsWith(prefix)) {
    const val = arg.slice(prefix.length).trim()
    if (!val) {
      return { value: undefined, nextIndex: index, error: `${flagName} requires a non-empty value` }
    }
    return { value: val, nextIndex: index }
  }
  if (arg === flagName) {
    const next = argv[index + 1]
    if (next === undefined || next.startsWith('--')) {
      return { value: undefined, nextIndex: index, error: `${flagName} requires a non-empty value` }
    }
    const trimmed = next.trim()
    if (!trimmed) {
      return {
        value: undefined,
        nextIndex: index + 1,
        error: `${flagName} requires a non-empty value`,
      }
    }
    return { value: trimmed, nextIndex: index + 1 }
  }
  return { value: undefined, nextIndex: index }
}

function parseExtractOrReprocessArgs(
  commandKind: 'extract' | 'reprocess' | 'enrich-images',
  argv: readonly string[],
  env: NodeJS.ProcessEnv
): CliArgs {
  const defaultStateDir = env.RUMAQ_SCRAPER_STATE_DIR ?? 'state'
  let storeCode = DEFAULT_V2_STORE
  let stateDir = defaultStateDir
  let revisionId: string | undefined
  let runId: string | undefined
  let freezeDir: string | undefined
  let dryRun = false
  let confirmPaid = false
  let maxCalls: number | undefined
  let maxSpendUsd: number | undefined
  let maxImageGroundingCalls = DEFAULT_MAX_IMAGE_GROUNDING_CALLS
  let skipImageEnrichment = false
  let enableCanonicalization: boolean | undefined
  let canonicalizerBatchSize: number | undefined
  let enableMultimodalDecisionRetry: boolean | undefined
  let serviceTier: 'flex' | 'standard' = DEFAULT_SERVICE_TIER
  let autoPublish: boolean | undefined
  let idempotencyKey: string | undefined
  let parseError: string | undefined

  let consumedSubcommand = false
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (!consumedSubcommand && arg === commandKind) {
      consumedSubcommand = true
      continue
    }
    if (arg === '--publish' || arg.startsWith('--publish=')) {
      parseError ??= `${commandKind} never publishes: --publish is forbidden with ${commandKind}`
      continue
    }
    if (arg === '--dry-run') {
      dryRun = true
      continue
    }
    if (arg === '--confirm-paid') {
      confirmPaid = true
      continue
    }
    if (arg === '--skip-image-enrichment' || arg.startsWith('--skip-image-enrichment=')) {
      if (commandKind === 'enrich-images') {
        parseError ??= '--skip-image-enrichment is forbidden with enrich-images'
      } else if (arg === '--skip-image-enrichment') {
        skipImageEnrichment = true
      } else {
        parseError ??= `unknown ${commandKind} flag or argument: ${arg}`
      }
      continue
    }

    const matchValueFlag = (flagName: string): string | undefined => {
      if (arg === flagName || arg.startsWith(`${flagName}=`)) {
        const res = readFlagValue(argv, i, flagName)
        i = res.nextIndex
        if (res.error) parseError ??= res.error
        return res.value
      }
      return undefined
    }

    if (arg === '--store' || arg.startsWith('--store=')) {
      const val = matchValueFlag('--store')
      if (val !== undefined) {
        if (!v.safeParse(storeCodeSchema, val).success) {
          parseError ??= `--store=${JSON.stringify(val)} is not a valid store code`
        } else {
          storeCode = val
        }
      }
      continue
    }

    if (arg === '--state-dir' || arg.startsWith('--state-dir=')) {
      const val = matchValueFlag('--state-dir')
      if (val !== undefined) stateDir = val
      continue
    }

    if (arg === '--revision-id' || arg.startsWith('--revision-id=')) {
      const val = matchValueFlag('--revision-id')
      if (val !== undefined) {
        if (!v.safeParse(uuidSchema, val).success) {
          parseError ??= `--revision-id=${JSON.stringify(val)} must be a valid UUID`
        } else {
          revisionId = val
        }
      }
      continue
    }

    if (arg === '--run-id' || arg.startsWith('--run-id=')) {
      const val = matchValueFlag('--run-id')
      if (val !== undefined) {
        if (!v.safeParse(uuidSchema, val).success) {
          parseError ??= `--run-id=${JSON.stringify(val)} must be a valid UUID`
        } else {
          runId = val
        }
      }
      continue
    }

    if (arg === '--freeze-dir' || arg.startsWith('--freeze-dir=')) {
      if (commandKind !== 'reprocess') {
        parseError ??= '--freeze-dir is only valid with reprocess'
        const res = readFlagValue(argv, i, '--freeze-dir')
        i = res.nextIndex
      } else {
        const val = matchValueFlag('--freeze-dir')
        if (val !== undefined) freezeDir = val
      }
      continue
    }

    if (arg === '--max-calls' || arg.startsWith('--max-calls=')) {
      const val = matchValueFlag('--max-calls')
      if (val !== undefined) {
        if (!/^\d+$/.test(val)) {
          parseError ??= `--max-calls=${JSON.stringify(val)} must be a non-negative integer`
        } else {
          maxCalls = Number(val)
        }
      }
      continue
    }

    if (arg === '--max-spend-usd' || arg.startsWith('--max-spend-usd=')) {
      const val = matchValueFlag('--max-spend-usd')
      if (val !== undefined) {
        const num = Number(val)
        if (!Number.isFinite(num) || num < 0) {
          parseError ??= `--max-spend-usd=${JSON.stringify(val)} must be a finite non-negative number`
        } else {
          maxSpendUsd = num
        }
      }
      continue
    }

    if (arg === '--max-image-grounding-calls' || arg.startsWith('--max-image-grounding-calls=')) {
      const val = matchValueFlag('--max-image-grounding-calls')
      if (val !== undefined) {
        if (!/^\d+$/.test(val)) {
          parseError ??= `--max-image-grounding-calls=${JSON.stringify(val)} must be a non-negative integer`
        } else {
          maxImageGroundingCalls = Number(val)
        }
      }
      continue
    }

    if (
      commandKind !== 'enrich-images' &&
      (arg === '--idempotency-key' || arg.startsWith('--idempotency-key='))
    ) {
      const val = matchValueFlag('--idempotency-key')
      if (val !== undefined) {
        if (!v.safeParse(idempotencyKeySchema, val).success) {
          parseError ??= `--idempotency-key=${JSON.stringify(val)} is invalid`
        } else {
          idempotencyKey = val
        }
      }
      continue
    }

    if (arg === '--no-canonicalize' && commandKind !== 'enrich-images') {
      enableCanonicalization = false
      continue
    }

    if (arg === '--no-auto-publish' && commandKind !== 'enrich-images') {
      autoPublish = false
      continue
    }

    if (arg === '--enable-multimodal-decision-retry' && commandKind !== 'enrich-images') {
      enableMultimodalDecisionRetry = true
      continue
    }

    if (arg === '--no-multimodal-decision-retry' && commandKind !== 'enrich-images') {
      enableMultimodalDecisionRetry = false
      continue
    }

    if (
      commandKind !== 'enrich-images' &&
      (arg === '--canonicalizer-batch-size' || arg.startsWith('--canonicalizer-batch-size='))
    ) {
      const val = matchValueFlag('--canonicalizer-batch-size')
      if (val !== undefined) {
        if (!/^\d+$/.test(val) || Number(val) < 1 || Number(val) > 50) {
          parseError ??= `--canonicalizer-batch-size=${JSON.stringify(val)} must be an integer in 1..50`
        } else {
          canonicalizerBatchSize = Number(val)
        }
      }
      continue
    }

    if (
      commandKind !== 'enrich-images' &&
      (arg === '--service-tier' || arg.startsWith('--service-tier='))
    ) {
      const val = matchValueFlag('--service-tier')
      if (val !== undefined) {
        if (val !== 'flex' && val !== 'standard') {
          parseError ??= `--service-tier=${JSON.stringify(val)} must be "flex" or "standard"`
        } else {
          serviceTier = val
        }
      }
      continue
    }

    parseError ??= `unknown ${commandKind} flag or argument: ${arg}`
  }

  if (!parseError && !revisionId) {
    parseError = `${commandKind} requires --revision-id=<uuid>`
  }
  if (!parseError && commandKind === 'enrich-images' && !runId) {
    parseError = 'enrich-images requires --run-id=<uuid>'
  }

  if (commandKind === 'enrich-images') {
    const enrichImagesArgs: EnrichImagesCliArgs | undefined =
      parseError || !revisionId || !runId
        ? undefined
        : {
            storeCode,
            stateDir,
            revisionId,
            runId,
            dryRun,
            confirmPaid,
            ...(maxCalls !== undefined ? { maxCalls } : {}),
            ...(maxSpendUsd !== undefined ? { maxSpendUsd } : {}),
            maxImageGroundingCalls,
          }

    return {
      command: 'enrich-images',
      publish: false,
      selfCheck: false,
      stateDir,
      enrichImages: enrichImagesArgs,
      ...(parseError !== undefined ? { enrichImagesError: parseError } : {}),
    }
  }

  const parsedArgs: ExtractCliArgs | undefined =
    parseError || !revisionId
      ? undefined
      : {
          storeCode,
          stateDir,
          revisionId,
          ...(runId !== undefined ? { runId } : {}),
          dryRun,
          confirmPaid,
          ...(maxCalls !== undefined ? { maxCalls } : {}),
          ...(maxSpendUsd !== undefined ? { maxSpendUsd } : {}),
          maxImageGroundingCalls,
          skipImageEnrichment,
          ...(enableCanonicalization !== undefined ? { enableCanonicalization } : {}),
          ...(canonicalizerBatchSize !== undefined ? { canonicalizerBatchSize } : {}),
          ...(enableMultimodalDecisionRetry !== undefined ? { enableMultimodalDecisionRetry } : {}),
          serviceTier,
          ...(autoPublish !== undefined ? { autoPublish } : {}),
          ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
          ...(commandKind === 'reprocess' && freezeDir !== undefined ? { freezeDir } : {}),
        }

  if (commandKind === 'extract') {
    return {
      command: 'extract',
      publish: false,
      selfCheck: false,
      stateDir,
      extract: parsedArgs,
      ...(parseError !== undefined ? { extractError: parseError } : {}),
    }
  }

  return {
    command: 'reprocess',
    publish: false,
    selfCheck: false,
    stateDir,
    reprocess: parsedArgs as ReprocessCliArgs | undefined,
    ...(parseError !== undefined ? { reprocessError: parseError } : {}),
  }
}

function parsePublishSubcommandArgs(argv: readonly string[], env: NodeJS.ProcessEnv): CliArgs {
  const defaultStateDir = env.RUMAQ_SCRAPER_STATE_DIR ?? 'state'
  let batchId: string | undefined
  let manifestSha256: string | undefined
  let idempotencyKey: string | undefined
  let dryRun = false
  let publishError: string | undefined

  let consumedSubcommand = false
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (!consumedSubcommand && arg === 'publish') {
      consumedSubcommand = true
      continue
    }
    if (arg === '--dry-run') {
      dryRun = true
      continue
    }

    const matchValueFlag = (flagName: string): string | undefined => {
      if (arg === flagName || arg.startsWith(`${flagName}=`)) {
        const res = readFlagValue(argv, i, flagName)
        i = res.nextIndex
        if (res.error) publishError ??= res.error
        return res.value
      }
      return undefined
    }

    if (arg === '--batch-id' || arg.startsWith('--batch-id=')) {
      const val = matchValueFlag('--batch-id')
      if (val !== undefined) {
        if (!v.safeParse(uuidSchema, val).success) {
          publishError ??= `--batch-id=${JSON.stringify(val)} must be a valid UUID`
        } else {
          batchId = val
        }
      }
      continue
    }

    if (arg === '--manifest-sha256' || arg.startsWith('--manifest-sha256=')) {
      const val = matchValueFlag('--manifest-sha256')
      if (val !== undefined) {
        if (!v.safeParse(sha256HexSchema, val).success) {
          publishError ??= `--manifest-sha256=${JSON.stringify(val)} must be a 64-char lowercase hex SHA-256`
        } else {
          manifestSha256 = val
        }
      }
      continue
    }

    if (arg === '--idempotency-key' || arg.startsWith('--idempotency-key=')) {
      const val = matchValueFlag('--idempotency-key')
      if (val !== undefined) {
        if (!v.safeParse(idempotencyKeySchema, val).success) {
          publishError ??= `--idempotency-key=${JSON.stringify(val)} is invalid`
        } else {
          idempotencyKey = val
        }
      }
      continue
    }

    publishError ??= `unknown or forbidden publish flag or argument: ${arg}`
  }

  if (!publishError && !batchId) {
    publishError = 'publish requires --batch-id=<uuid>'
  }
  if (!publishError && !manifestSha256) {
    publishError = 'publish requires --manifest-sha256=<sha256>'
  }
  if (!publishError && !idempotencyKey) {
    publishError = 'publish requires --idempotency-key=<key>'
  }

  return {
    command: 'publish',
    publish: false,
    selfCheck: false,
    stateDir: defaultStateDir,
    publishArgs:
      publishError || !batchId || !manifestSha256 || !idempotencyKey
        ? undefined
        : {
            batchId,
            manifestSha256,
            idempotencyKey,
            dryRun,
          },
    ...(publishError !== undefined ? { publishError } : {}),
  }
}

function parseOptionalBooleanEnv(
  envValue: string | undefined,
  envName: string
): { value?: boolean; error?: string } {
  const trimmed = envValue?.trim().toLowerCase()
  if (!trimmed) return {}
  if (trimmed === '1' || trimmed === 'true' || trimmed === 'yes') return { value: true }
  if (trimmed === '0' || trimmed === 'false' || trimmed === 'no') return { value: false }
  return { error: `${envName}=${JSON.stringify(envValue)} must be true/false/1/0` }
}

function parseScheduledRunArgs(argv: readonly string[], env: NodeJS.ProcessEnv): CliArgs {
  const defaultStateDir = env.RUMAQ_SCRAPER_STATE_DIR?.trim() || 'state'
  let storeCode = DEFAULT_V2_STORE
  let stateDir = defaultStateDir
  let statusFile: string | undefined
  let dryRun = false
  let confirmPaid = false
  let maxSpendUsd = DEFAULT_SCHEDULED_MAX_SPEND_USD
  let maxCalls: number | undefined
  let skipImageEnrichment = true
  let maxImageGroundingCalls: number | undefined
  let serviceTier: 'flex' | 'standard' = DEFAULT_SERVICE_TIER
  let autoPublish = true
  let parseError: string | undefined

  // Non-secret env defaults (overridden by CLI flags when present).
  const envStore = env.RUMAQ_V2_SCHEDULED_STORE?.trim()
  if (envStore) {
    if (!v.safeParse(storeCodeSchema, envStore).success) {
      parseError ??= `RUMAQ_V2_SCHEDULED_STORE=${JSON.stringify(envStore)} is not a valid store code`
    } else {
      storeCode = envStore
    }
  }
  const envStatusFile = env.RUMAQ_V2_SCHEDULED_STATUS_FILE?.trim()
  if (envStatusFile) statusFile = envStatusFile

  const envMaxSpend = env.RUMAQ_V2_SCHEDULED_MAX_SPEND_USD?.trim()
  if (envMaxSpend) {
    const num = Number(envMaxSpend)
    if (!Number.isFinite(num) || num < 0) {
      parseError ??= `RUMAQ_V2_SCHEDULED_MAX_SPEND_USD=${JSON.stringify(envMaxSpend)} must be a finite non-negative number`
    } else {
      maxSpendUsd = num
    }
  }

  const envMaxCalls = env.RUMAQ_V2_SCHEDULED_MAX_CALLS?.trim()
  if (envMaxCalls) {
    if (!/^\d+$/.test(envMaxCalls)) {
      parseError ??= `RUMAQ_V2_SCHEDULED_MAX_CALLS=${JSON.stringify(envMaxCalls)} must be a non-negative integer`
    } else {
      maxCalls = Number(envMaxCalls)
    }
  }

  const envSkipImg = parseOptionalBooleanEnv(
    env.RUMAQ_V2_SCHEDULED_SKIP_IMAGE_ENRICHMENT,
    'RUMAQ_V2_SCHEDULED_SKIP_IMAGE_ENRICHMENT'
  )
  if (envSkipImg.error) {
    parseError ??= envSkipImg.error
  } else if (envSkipImg.value !== undefined) {
    skipImageEnrichment = envSkipImg.value
  }

  const envMaxGrounding = env.RUMAQ_V2_SCHEDULED_MAX_IMAGE_GROUNDING_CALLS?.trim()
  if (envMaxGrounding) {
    if (!/^\d+$/.test(envMaxGrounding)) {
      parseError ??= `RUMAQ_V2_SCHEDULED_MAX_IMAGE_GROUNDING_CALLS=${JSON.stringify(envMaxGrounding)} must be a non-negative integer`
    } else {
      maxImageGroundingCalls = Number(envMaxGrounding)
    }
  }

  const envServiceTier = env.RUMAQ_V2_SCHEDULED_SERVICE_TIER?.trim()
  if (envServiceTier) {
    if (envServiceTier !== 'flex' && envServiceTier !== 'standard') {
      parseError ??= `RUMAQ_V2_SCHEDULED_SERVICE_TIER=${JSON.stringify(envServiceTier)} must be "flex" or "standard"`
    } else {
      serviceTier = envServiceTier
    }
  }

  let consumedSubcommand = false
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (!consumedSubcommand && arg === 'scheduled-run') {
      consumedSubcommand = true
      continue
    }
    if (arg === '--publish' || arg.startsWith('--publish=')) {
      parseError ??= 'scheduled-run never uses --publish: --publish is forbidden with scheduled-run'
      continue
    }
    if (arg === '--dry-run') {
      dryRun = true
      continue
    }
    if (arg === '--confirm-paid') {
      confirmPaid = true
      continue
    }
    if (arg === '--skip-image-enrichment') {
      skipImageEnrichment = true
      continue
    }
    if (arg === '--no-skip-image-enrichment' || arg === '--enrich-images') {
      skipImageEnrichment = false
      continue
    }
    if (arg === '--no-auto-publish') {
      autoPublish = false
      continue
    }

    const matchValueFlag = (flagName: string): string | undefined => {
      if (arg === flagName || arg.startsWith(`${flagName}=`)) {
        const res = readFlagValue(argv, i, flagName)
        i = res.nextIndex
        if (res.error) parseError ??= res.error
        return res.value
      }
      return undefined
    }

    if (arg === '--store' || arg.startsWith('--store=')) {
      const val = matchValueFlag('--store')
      if (val !== undefined) {
        if (!v.safeParse(storeCodeSchema, val).success) {
          parseError ??= `--store=${JSON.stringify(val)} is not a valid store code`
        } else {
          storeCode = val
        }
      }
      continue
    }

    if (arg === '--state-dir' || arg.startsWith('--state-dir=')) {
      const val = matchValueFlag('--state-dir')
      if (val !== undefined) stateDir = val
      continue
    }

    if (arg === '--status-file' || arg.startsWith('--status-file=')) {
      const val = matchValueFlag('--status-file')
      if (val !== undefined) statusFile = val
      continue
    }

    if (arg === '--max-spend-usd' || arg.startsWith('--max-spend-usd=')) {
      const val = matchValueFlag('--max-spend-usd')
      if (val !== undefined) {
        const num = Number(val)
        if (!Number.isFinite(num) || num < 0) {
          parseError ??= `--max-spend-usd=${JSON.stringify(val)} must be a finite non-negative number`
        } else {
          maxSpendUsd = num
        }
      }
      continue
    }

    if (arg === '--max-calls' || arg.startsWith('--max-calls=')) {
      const val = matchValueFlag('--max-calls')
      if (val !== undefined) {
        if (!/^\d+$/.test(val)) {
          parseError ??= `--max-calls=${JSON.stringify(val)} must be a non-negative integer`
        } else {
          maxCalls = Number(val)
        }
      }
      continue
    }

    if (arg === '--max-image-grounding-calls' || arg.startsWith('--max-image-grounding-calls=')) {
      const val = matchValueFlag('--max-image-grounding-calls')
      if (val !== undefined) {
        if (!/^\d+$/.test(val)) {
          parseError ??= `--max-image-grounding-calls=${JSON.stringify(val)} must be a non-negative integer`
        } else {
          maxImageGroundingCalls = Number(val)
        }
      }
      continue
    }

    if (arg === '--service-tier' || arg.startsWith('--service-tier=')) {
      const val = matchValueFlag('--service-tier')
      if (val !== undefined) {
        if (val !== 'flex' && val !== 'standard') {
          parseError ??= `--service-tier=${JSON.stringify(val)} must be "flex" or "standard"`
        } else {
          serviceTier = val
        }
      }
      continue
    }

    parseError ??= `unknown scheduled-run flag or argument: ${arg}`
  }

  if (!parseError && !dryRun && !confirmPaid) {
    parseError =
      'scheduled-run requires --confirm-paid before executing paid AI calls (pass --dry-run to preview without spend)'
  }

  const resolvedGroundingCalls = skipImageEnrichment
    ? 0
    : (maxImageGroundingCalls ?? DEFAULT_MAX_IMAGE_GROUNDING_CALLS)

  // Ambient RUMAQ_PUBLISH=true is deliberately ignored in scheduled-run mode.
  return {
    command: 'scheduled-run',
    publish: false,
    selfCheck: false,
    stateDir,
    scheduledRun: parseError
      ? undefined
      : {
          storeCode,
          stateDir,
          ...(statusFile !== undefined ? { statusFile } : {}),
          dryRun,
          confirmPaid,
          maxSpendUsd,
          ...(maxCalls !== undefined ? { maxCalls } : {}),
          skipImageEnrichment,
          maxImageGroundingCalls: resolvedGroundingCalls,
          serviceTier,
          autoPublish,
        },
    ...(parseError !== undefined ? { scheduledRunError: parseError } : {}),
  }
}

export function parseArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): CliArgs {
  const subcommand = detectV2Subcommand(argv)
  if (subcommand === 'discover') {
    return parseDiscoverArgs(argv, env)
  }
  if (subcommand === 'extract' || subcommand === 'reprocess' || subcommand === 'enrich-images') {
    return parseExtractOrReprocessArgs(subcommand, argv, env)
  }
  if (subcommand === 'publish') {
    return parsePublishSubcommandArgs(argv, env)
  }
  if (subcommand === 'scheduled-run') {
    return parseScheduledRunArgs(argv, env)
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
