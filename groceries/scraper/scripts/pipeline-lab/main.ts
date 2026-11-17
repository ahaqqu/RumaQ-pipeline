// Pipeline lab CLI (issue #161) — the operator surface behind
// `./scripts/pipeline-lab.sh`.
//
//   run [flags]          the real pipeline, once, isolated and forced dry-run
//   inspect <out-dir>    re-render summary.md from run.json
//   help                 usage
//
// `run --dry-run` resolves and prints the plan, touches no network, reads no
// credential and writes nothing. A live `run` reads OPEN_ROUTER_KEY from the
// exported environment only (the wrapper passes `bun --no-env-file`), never
// prints it, and never needs any other secret: the publish guard answers every
// publish-side call locally.

import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { resolveDecisionModel } from '../../src/categorize/decision.js'
import { DEFAULT_EMBEDDING_MODEL, DEFAULT_VISION_MODEL, loadConfig } from '../../src/config.js'

import {
  DEFAULT_MAX_CALLS,
  DEFAULT_OUT_ROOT,
  labStateDir,
  LabUsageError,
  parseLabArgs,
  usage,
  type LabModelOverrides,
  type LabRunArgs,
} from './args.js'
import { LAB_VERSION, renderSummary, type LabRunJson } from './report.js'
import { runLab, type LabPromptOverride } from './run.js'
import { assertOutDirFresh, assertSafeLabState, LabSafetyError, previewSeed } from './seed.js'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')

function timestampSlug(date = new Date()): string {
  return date.toISOString().replace(/[:.]/g, '-')
}

function envOr(name: string, fallback: string): string {
  return process.env[name]?.trim() || fallback
}

/** The model ids a run with these flags would use — printed without mutating env. */
function plannedModels(models: LabModelOverrides): LabRunJson['config']['models'] {
  return {
    ocr: models.ocr ?? envOr('OCR_MODEL', DEFAULT_VISION_MODEL),
    verifier: models.verifier ?? envOr('OCR_VERIFIER_MODEL', DEFAULT_VISION_MODEL),
    embedding: models.embedding ?? envOr('EMBEDDING_MODEL', DEFAULT_EMBEDDING_MODEL),
    decision: models.decision ?? resolveDecisionModel(),
  }
}

async function readPromptOverride(file: string | undefined): Promise<LabPromptOverride | null> {
  if (file === undefined) return null
  const resolved = path.resolve(file)
  const bytes = await readFile(resolved)
  const text = bytes.toString('utf8')
  if (text.trim().length === 0) {
    throw new Error(`--prompt-file ${resolved} is empty — a candidate prompt must have text`)
  }
  return {
    text,
    file,
    sha256: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
  }
}

async function plannedStores(stores: string[] | undefined): Promise<string[]> {
  if (stores !== undefined) return stores
  // Reads env (store switches like LOTTE_SOURCE) but no credential and no network.
  return loadConfig().stores.map((store) => store.slug)
}

async function cmdRun(args: LabRunArgs): Promise<number> {
  const outDir = path.resolve(args.out ?? path.join(DEFAULT_OUT_ROOT, `run-${timestampSlug()}`))
  const stateDir = labStateDir(outDir)
  const prompt = await readPromptOverride(args.promptFile)
  const models = args.models
  const maxCalls = args.maxCalls ?? DEFAULT_MAX_CALLS

  // Fences are checked in plan mode too: the same bad --out that a live run
  // refuses should fail the dry run, before any model spend.
  await assertOutDirFresh(outDir)
  await assertSafeLabState(stateDir, REPO_ROOT)
  const seedPreview =
    args.seedFrom === undefined ? null : await previewSeed(args.seedFrom, stateDir)

  if (args.dryRun) {
    const stores = await plannedStores(args.stores)
    const planned = plannedModels(models)
    const lines: string[] = []
    lines.push('pipeline lab — plan only (--dry-run: nothing runs, nothing is written)')
    lines.push('')
    lines.push(`  out dir        ${outDir}`)
    lines.push(`  state dir      ${stateDir}  (fresh; under the out dir, guarded)`)
    lines.push(`  stores         ${stores.join(', ')}`)
    lines.push(`  label          ${args.label ?? '—'}`)
    lines.push(`  models         ocr=${planned.ocr}`)
    lines.push(`                 verifier=${planned.verifier}`)
    lines.push(`                 embedding=${planned.embedding}`)
    lines.push(`                 decision=${planned.decision}`)
    lines.push(`  call cap       ${maxCalls} AI call(s), shared across the four stages`)
    if (prompt === null) {
      lines.push('  OCR prompt     shipped production prompt')
    } else {
      const template = prompt.text.includes('{{store}}') ? ' ({{store}} substituted per store)' : ''
      lines.push(
        `  OCR prompt     candidate ${path.resolve(prompt.file)} — ` +
          `${prompt.text.length} chars, ${prompt.sha256}${template}`
      )
    }
    if (seedPreview === null) {
      lines.push('  seed           cold start (no --seed-from)')
      lines.push(
        '                 note: the pipeline needs a canonical-index.json before matching; ' +
          'a cold run fails at the match stage (production behaviour)'
      )
    } else {
      lines.push(`  seed           ${seedPreview.from}`)
      lines.push(
        `                 copy (allowlist only): ${seedPreview.present.join(', ') || 'none'}`
      )
      if (seedPreview.missing.length > 0) {
        lines.push(`                 missing (skipped): ${seedPreview.missing.join(', ')}`)
        if (seedPreview.missing.includes('canonical-index.json')) {
          lines.push(
            '                 warning: no canonical-index.json in the seed → the run fails ' +
              'at the match stage'
          )
        }
      }
    }
    lines.push('  isolation      publish forced to dry-run; guarded publishFetch; 0 mutating calls')
    lines.push('  credential     not read (--dry-run needs no key)')
    lines.push('')
    lines.push('Nothing was written. Run without --dry-run to execute.')
    console.log(lines.join('\n'))
    return 0
  }

  const apiKey = process.env.OPEN_ROUTER_KEY?.trim()
  if (!apiKey) {
    console.error(
      'pipeline-lab: OPEN_ROUTER_KEY is not exported — a live run needs it for the model calls.\n' +
        '  export OPEN_ROUTER_KEY=<your key>   # exported environment only; .env is never read\n' +
        `  ./scripts/pipeline-lab.sh run${args.stores ? ` --stores=${args.stores.join(',')}` : ''}` +
        `${args.seedFrom ? ` --seed-from=${args.seedFrom}` : ''}\n` +
        'Run with --dry-run to print the plan without a key.'
    )
    return 1
  }

  const result = await runLab({
    outDir,
    repoRoot: REPO_ROOT,
    stores: args.stores,
    seedFrom: args.seedFrom,
    label: args.label,
    promptOverride: prompt,
    models,
    maxCalls,
    apiKey,
    logSink: (line) => process.stderr.write(`${line}\n`),
  })

  const { runJson } = result
  console.log('')
  console.log(`pipeline lab run: ${result.outDir}`)
  console.log(
    `  status      ${result.exitCode === 0 ? 'success' : `failed (exit ${result.exitCode})`}` +
      (runJson.failure ? ` — ${runJson.failure.code}: ${runJson.failure.message}` : '')
  )
  console.log(
    `  items       ${runJson.derived.items}  rejects ${runJson.derived.rejects}  ` +
      `review ${runJson.derived.reviewItems}`
  )
  console.log(
    `  cost        $${runJson.derived.cost.totalUsd.toFixed(6)}  ` +
      `wall ${(runJson.wallMs / 1000).toFixed(1)} s`
  )
  console.log(
    `  isolation   ${runJson.isolation.mutatingCalls} mutating publish call(s), ` +
      `publish mode ${runJson.isolation.publishMode ?? 'not reached'}`
  )
  console.log(
    `  artifacts   ${path.join(result.outDir, 'run.json')}, ` +
      `${path.join(result.outDir, 'summary.md')}, ` +
      `${path.join(result.outDir, 'run.log')}` +
      (runJson.payload ? `, ${path.join(result.outDir, 'payload.json')}` : '')
  )
  return result.exitCode
}

async function cmdInspect(outDirArg: string): Promise<number> {
  const outDir = path.resolve(outDirArg)
  const file = path.join(outDir, 'run.json')
  let raw: string
  try {
    raw = await readFile(file, 'utf8')
  } catch {
    console.error(`pipeline-lab: no run.json at ${file} — pass a run directory`)
    return 1
  }
  let run: LabRunJson
  try {
    run = JSON.parse(raw) as LabRunJson
  } catch (cause) {
    console.error(`pipeline-lab: ${file} is not valid JSON: ${String(cause)}`)
    return 1
  }
  if (run.labVersion !== LAB_VERSION) {
    console.error(
      `pipeline-lab: ${file} is labVersion ${String(run.labVersion)}, this tool renders ` +
        `${LAB_VERSION} — regenerate the run instead of re-rendering it`
    )
    return 1
  }
  let summary: string
  try {
    summary = renderSummary(run)
  } catch (cause) {
    console.error(
      `pipeline-lab: run.json is not a lab record this version understands: ${String(cause)}`
    )
    return 1
  }
  const summaryFile = path.join(outDir, 'summary.md')
  await writeFile(summaryFile, `${summary}\n`, 'utf8')
  console.log(summary)
  console.error(`\npipeline-lab: re-rendered ${summaryFile}`)
  return 0
}

async function main(argv: readonly string[]): Promise<number> {
  const args = parseLabArgs(argv)
  if (args.command === 'run') return cmdRun(args)
  if (args.command === 'inspect') return cmdInspect(args.outDir)
  console.log(usage())
  return 0
}

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code
  })
  .catch((cause: unknown) => {
    if (cause instanceof LabUsageError) {
      console.error(`pipeline-lab: ${cause.message}\n`)
      console.error(usage())
      process.exitCode = 2
      return
    }
    if (cause instanceof LabSafetyError) {
      console.error(`pipeline-lab: ${cause.message}`)
      process.exitCode = 1
      return
    }
    console.error(`pipeline-lab: ${cause instanceof Error ? cause.message : String(cause)}`)
    process.exitCode = 1
  })
