import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  DEFAULT_GOOGLE_DECISION_MODEL,
  DEFAULT_GOOGLE_EXTRACTION_MODEL,
} from '../ai/google-ai-studio.js'
import type { DecisionProvider, ExtractionProvider } from '../ai/ports.js'
import {
  DEFAULT_DECISION_MAX_CALLS,
  DEFAULT_DECISION_MAX_SPEND_USD,
  loadDecisionGold,
  runDecisionPilot,
} from './decision-pilot.js'
import {
  DEFAULT_OCR_MAX_CALLS,
  DEFAULT_OCR_MAX_SPEND_USD,
  runOcrPilot,
  type OcrPilotArm,
} from './ocr-pilot.js'
import { DEFAULT_REVIEW_PORT, startReviewServer, type ReviewServerHandle } from './review-server.js'
import { scoreOcrPilot } from './score-ocr.js'
import { loadSubsetAndManifest, verifyFreezeImages } from './shared.js'

export type PilotArm = OcrPilotArm | 'decision' | 'all'

export interface ParsedPilotArgs {
  help: boolean
  dryRun: boolean
  execute: boolean
  serveReview: boolean
  scoreVerified: boolean
  arm: PilotArm
  freezeDir: string
  outDir: string
  maxOcrSpendUsd: number
  maxDecisionSpendUsd: number
  port: number
  subsetPath?: string
  manifestPath?: string
  decisionGoldPath?: string
}

export interface PilotCliDeps {
  stdout?: (chunk: string) => void
  stderr?: (chunk: string) => void
  extractionProvider?: ExtractionProvider
  decisionProvider?: DecisionProvider
  apiKey?: string
  keepServerAlive?: boolean
}

export interface PilotCliResult {
  exitCode: number
  reviewServer?: ReviewServerHandle
}

const VALID_ARMS = new Set<PilotArm>(['ocr-high', 'ocr-medium', 'ocr-both', 'decision', 'all'])

function defaultFreezeDir(): string {
  return (
    process.env.RUMAQ_GOLD_FREEZE_DIR ||
    path.join(homedir(), '.local', 'share', 'rumaq-gold', 'superindo-campaign-a')
  )
}

function defaultOutDir(): string {
  return (
    process.env.RUMAQ_PILOT_OUT_DIR ||
    path.join(homedir(), '.local', 'share', 'rumaq-gold', 'pilot-run')
  )
}

function parseFiniteNonNeg(raw: string, flag: string): number {
  const num = Number(raw)
  if (!Number.isFinite(num) || num < 0) {
    throw new Error(`Invalid value for ${flag}: "${raw}" (expected finite number >= 0)`)
  }
  return num
}

function parsePort(raw: string): number {
  const num = Number(raw)
  if (!Number.isInteger(num) || num < 0 || num > 65535) {
    throw new Error(`Invalid --port value: "${raw}" (expected integer 0..65535)`)
  }
  return num
}

export function pilotUsageText(): string {
  return [
    'Usage: bun groceries/scraper/src/pilot/cli.ts [options]',
    '',
    'Gate C2 Gemini Micro-Pilot & Local Verification Studio (Superindo 6-page + 60-item decision)',
    '',
    'Modes (default: --dry-run):',
    '  --dry-run                    Validate frozen images & decision gold; print plan (DEFAULT, $0 spend)',
    '  --execute                    Permit live AI calls for the selected --arm',
    '  --serve-review               Start local 127.0.0.1 side-by-side HTML Verification Studio (zero AI)',
    '  --score-verified             Score saved ocr-high/ocr-medium outputs vs adjudicated gold labels',
    '',
    'Options:',
    '  --arm=<arm>                  ocr-high | ocr-medium | ocr-both | decision | all (default: all)',
    '  --freeze-dir=<dir>           Off-git freeze dir with pages/<sha256>.jpg',
    '  --out-dir=<dir>              Off-git pilot output dir',
    `  --max-ocr-spend-usd=<n>      Hard OCR spend cap in USD (default: ${DEFAULT_OCR_MAX_SPEND_USD.toFixed(2)})`,
    `  --max-decision-spend-usd=<n> Hard decision spend cap in USD (default: ${DEFAULT_DECISION_MAX_SPEND_USD.toFixed(2)})`,
    `  --port=<n>                   Port for --serve-review on 127.0.0.1 (default: ${DEFAULT_REVIEW_PORT})`,
    '  --subset=<path>              Override gold-subset-6.json path (for offline fixture tests)',
    '  --manifest=<path>            Override manifest.json path (for offline fixture tests)',
    '  --decision-gold=<path>       Override decision gold.json path (for offline fixture tests)',
    '  -h, --help                   Show this help text',
    '',
    'Refused:',
    '  --publish / --publish=*      Hard-refused (exit 2): Gate C2 pilot never publishes to production.',
  ].join('\n')
}

export function parsePilotArgs(argv: readonly string[]): ParsedPilotArgs {
  let help = false
  let dryRunFlag = false
  let executeFlag = false
  let serveReview = false
  let scoreVerified = false
  let arm: PilotArm = 'all'
  let freezeDir = defaultFreezeDir()
  let outDir = defaultOutDir()
  let maxOcrSpendUsd = DEFAULT_OCR_MAX_SPEND_USD
  let maxDecisionSpendUsd = DEFAULT_DECISION_MAX_SPEND_USD
  let port = DEFAULT_REVIEW_PORT
  let subsetPath: string | undefined
  let manifestPath: string | undefined
  let decisionGoldPath: string | undefined

  for (const arg of argv) {
    if (arg === '-h' || arg === '--help') {
      help = true
      continue
    }
    if (arg === '--publish' || arg.startsWith('--publish=')) {
      throw new Error('Refused: Gate C2 pilot never publishes (--publish is forbidden)')
    }
    if (arg === '--dry-run') {
      dryRunFlag = true
      continue
    }
    if (arg === '--execute') {
      executeFlag = true
      continue
    }
    if (arg === '--serve-review') {
      serveReview = true
      continue
    }
    if (arg === '--score-verified') {
      scoreVerified = true
      continue
    }
    if (arg.startsWith('--arm=')) {
      const value = arg.slice('--arm='.length) as PilotArm
      if (!VALID_ARMS.has(value)) {
        throw new Error(
          `Invalid --arm "${value}" (expected ocr-high|ocr-medium|ocr-both|decision|all)`
        )
      }
      arm = value
      continue
    }
    if (arg.startsWith('--freeze-dir=')) {
      const val = arg.slice('--freeze-dir='.length).trim()
      if (!val) throw new Error('--freeze-dir must not be empty')
      freezeDir = val
      continue
    }
    if (arg.startsWith('--out-dir=')) {
      const val = arg.slice('--out-dir='.length).trim()
      if (!val) throw new Error('--out-dir must not be empty')
      outDir = val
      continue
    }
    if (arg.startsWith('--max-ocr-spend-usd=')) {
      maxOcrSpendUsd = parseFiniteNonNeg(
        arg.slice('--max-ocr-spend-usd='.length),
        '--max-ocr-spend-usd'
      )
      continue
    }
    if (arg.startsWith('--max-decision-spend-usd=')) {
      maxDecisionSpendUsd = parseFiniteNonNeg(
        arg.slice('--max-decision-spend-usd='.length),
        '--max-decision-spend-usd'
      )
      continue
    }
    if (arg.startsWith('--port=')) {
      port = parsePort(arg.slice('--port='.length))
      continue
    }
    if (arg.startsWith('--subset=')) {
      subsetPath = arg.slice('--subset='.length).trim()
      continue
    }
    if (arg.startsWith('--manifest=')) {
      manifestPath = arg.slice('--manifest='.length).trim()
      continue
    }
    if (arg.startsWith('--decision-gold=')) {
      decisionGoldPath = arg.slice('--decision-gold='.length).trim()
      continue
    }
    throw new Error(`Unknown option or argument: ${arg}`)
  }

  const modeFlags = [
    dryRunFlag ? '--dry-run' : null,
    executeFlag ? '--execute' : null,
    serveReview ? '--serve-review' : null,
    scoreVerified ? '--score-verified' : null,
  ].filter((flag): flag is string => flag !== null)
  if (modeFlags.length > 1) {
    throw new Error(`Cannot combine mode flags: ${modeFlags.join(', ')}`)
  }

  return {
    help,
    dryRun: !executeFlag && !serveReview && !scoreVerified,
    execute: executeFlag,
    serveReview,
    scoreVerified,
    arm,
    freezeDir,
    outDir,
    maxOcrSpendUsd,
    maxDecisionSpendUsd,
    port,
    subsetPath,
    manifestPath,
    decisionGoldPath,
  }
}

function includesOcr(arm: PilotArm): boolean {
  return arm === 'ocr-high' || arm === 'ocr-medium' || arm === 'ocr-both' || arm === 'all'
}

function includesDecision(arm: PilotArm): boolean {
  return arm === 'decision' || arm === 'all'
}

function ocrCallCount(arm: PilotArm, pageCount: number): number {
  if (arm === 'ocr-high' || arm === 'ocr-medium') return pageCount
  if (arm === 'ocr-both' || arm === 'all') return pageCount * 2
  return 0
}

/** Runs the Gate C2 pilot CLI and returns a deterministic exit code. */
export async function runPilotCli(
  argv: readonly string[],
  deps: PilotCliDeps = {}
): Promise<PilotCliResult> {
  const stdout = deps.stdout ?? ((chunk: string) => process.stdout.write(chunk))
  const stderr = deps.stderr ?? ((chunk: string) => process.stderr.write(chunk))

  let parsed: ParsedPilotArgs
  try {
    parsed = parsePilotArgs(argv)
  } catch (error) {
    stderr(`${error instanceof Error ? error.message : String(error)}\n${pilotUsageText()}\n`)
    return { exitCode: 2 }
  }

  if (parsed.help) {
    stdout(`${pilotUsageText()}\n`)
    return { exitCode: 0 }
  }

  try {
    if (parsed.serveReview) {
      const handle = await startReviewServer({
        freezeDir: parsed.freezeDir,
        outDir: parsed.outDir,
        port: parsed.port,
        subsetPath: parsed.subsetPath,
        manifestPath: parsed.manifestPath,
      })
      stdout(
        `Review Studio listening on ${handle.url} (freezeDir=${path.resolve(parsed.freezeDir)}, outDir=${path.resolve(parsed.outDir)})\n`
      )
      if (deps.keepServerAlive) {
        await new Promise<void>((resolve) => {
          const shutdown = () => {
            void handle.close().finally(resolve)
          }
          process.once('SIGINT', shutdown)
          process.once('SIGTERM', shutdown)
        })
      }
      return { exitCode: 0, reviewServer: handle }
    }

    if (parsed.scoreVerified) {
      const scored = scoreOcrPilot({
        outDir: parsed.outDir,
        manifestPath: parsed.manifestPath,
      })
      stdout(
        `OCR Scorecard written: ${scored.jsonPath} and ${scored.mdPath} (adjudicated pages: ${scored.scorecard.adjudicatedPageNos.join(', ')})\n`
      )
      return { exitCode: 0 }
    }

    if (parsed.dryRun) {
      const lines: string[] = [
        '[pilot] dry-run mode (zero network calls, zero AI spend, no GEMINI_API_KEY required)',
        `  arm:                     ${parsed.arm}`,
        `  freezeDir:               ${path.resolve(parsed.freezeDir)}`,
        `  outDir:                  ${path.resolve(parsed.outDir)}`,
        `  maxOcrSpendUsd:          $${parsed.maxOcrSpendUsd.toFixed(2)}`,
        `  maxDecisionSpendUsd:     $${parsed.maxDecisionSpendUsd.toFixed(2)}`,
      ]

      let plannedOcrCalls = 0
      let plannedDecisionCalls = 0

      if (includesOcr(parsed.arm)) {
        const { subset } = loadSubsetAndManifest({
          subsetPath: parsed.subsetPath,
          manifestPath: parsed.manifestPath,
        })
        const verified = verifyFreezeImages(subset.pages, parsed.freezeDir)
        plannedOcrCalls = ocrCallCount(parsed.arm, verified.size)
        lines.push(
          `  ocrCheck:                PASS (${verified.size} frozen JPEGs verified by SHA-256)`
        )
        lines.push(
          `  ocrPlan:                 ${plannedOcrCalls} calls on model ${DEFAULT_GOOGLE_EXTRACTION_MODEL} (cap: ${DEFAULT_OCR_MAX_CALLS} calls / $${parsed.maxOcrSpendUsd.toFixed(2)})`
        )
      }

      if (includesDecision(parsed.arm)) {
        const gold = loadDecisionGold(parsed.decisionGoldPath)
        plannedDecisionCalls = gold.items.length
        lines.push(
          `  decisionCheck:           PASS (${gold.items.length} gold items, taxonomy ${gold.taxonomy.version})`
        )
        lines.push(
          `  decisionPlan:            ${plannedDecisionCalls} calls on model ${DEFAULT_GOOGLE_DECISION_MODEL} (cap: ${DEFAULT_DECISION_MAX_CALLS} calls / $${parsed.maxDecisionSpendUsd.toFixed(2)})`
        )
      }

      lines.push(`  totalPlannedCalls:       ${plannedOcrCalls + plannedDecisionCalls}`)
      stdout(`${lines.join('\n')}\n`)
      return { exitCode: 0 }
    }

    // --execute branch
    const apiKey = deps.apiKey ?? process.env.GEMINI_API_KEY

    if (includesOcr(parsed.arm)) {
      const ocrArm: OcrPilotArm = parsed.arm === 'all' ? 'ocr-both' : (parsed.arm as OcrPilotArm)
      const ocrResult = await runOcrPilot({
        freezeDir: parsed.freezeDir,
        outDir: parsed.outDir,
        arm: ocrArm,
        maxCalls: DEFAULT_OCR_MAX_CALLS,
        maxSpendUsd: parsed.maxOcrSpendUsd,
        provider: deps.extractionProvider,
        apiKey,
        subsetPath: parsed.subsetPath,
        manifestPath: parsed.manifestPath,
      })
      const skippedSuffix =
        ocrResult.skippedAdjudicatedPages.length > 0
          ? `, preservedAdjudicated=[${ocrResult.skippedAdjudicatedPages.join(',')}]`
          : ''
      stdout(
        `[pilot] OCR complete: arms=${ocrResult.armsRun.join(',')}, calls=${ocrResult.budget.callsUsed}, spend=$${ocrResult.budget.spendUsd.toFixed(6)}, drafts=${ocrResult.draftPaths.length}${skippedSuffix}\n`
      )
    }

    if (includesDecision(parsed.arm)) {
      const decResult = await runDecisionPilot({
        outDir: parsed.outDir,
        maxCalls: DEFAULT_DECISION_MAX_CALLS,
        maxSpendUsd: parsed.maxDecisionSpendUsd,
        provider: deps.decisionProvider,
        apiKey,
        goldPath: parsed.decisionGoldPath,
      })
      stdout(
        `[pilot] Decision complete: accuracy=${decResult.report.correctItems}/${decResult.report.totalItems} (${decResult.report.accuracyPct.toFixed(2)}%), spend=$${decResult.report.cost.totalUsd.toFixed(6)}, report=${decResult.jsonPath}\n`
      )
    }

    return { exitCode: 0 }
  } catch (error) {
    stderr(`[pilot] error: ${error instanceof Error ? error.message : String(error)}\n`)
    return { exitCode: 1 }
  }
}

const entryFile = process.argv[1]
if (entryFile && path.resolve(entryFile) === fileURLToPath(import.meta.url)) {
  const { exitCode } = await runPilotCli(process.argv.slice(2), { keepServerAlive: true })
  process.exitCode = exitCode
}
