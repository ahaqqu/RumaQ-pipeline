// OCR prompt lab — replay stored brochure pages through the CURRENT prompt and
// a CANDIDATE prompt, then score the results without human labels.
//
//   scripts/ocr-lab.sh sample   --pages-dir <state>            # plan, 0 calls
//   scripts/ocr-lab.sh fetch    --dest <dir>                   # copy pages, 0 calls
//   scripts/ocr-lab.sh run      --plan <plan.json>             # bounded calls
//   scripts/ocr-lab.sh run      --resume                       # fill the gaps
//   scripts/ocr-lab.sh score    --run <run-dir>                # re-score, 0 calls
//   scripts/ocr-lab.sh report   --status <status.json>         # metrics block
//
// The tool reads OPEN_ROUTER_KEY from the environment when (and only when) it
// makes a call, and never prints it. Every call is metered against --max-calls
// before it is sent — retries included; the matrix is printed up front and
// written to matrix.json. A transient provider failure (503/UNAVAILABLE, 429,
// abort/timeout, connection reset) gets one short-backoff retry; auth errors,
// hard quota and deterministic 400s fail immediately.

import { Effect } from 'effect'
import { execFileSync } from 'node:child_process'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'

import { DEFAULT_VISION_MODEL } from '../../src/config.js'
import { OCR_PROMPT_HASH } from '../../src/ocr/vision.js'
import {
  createOpenRouterClient,
  resolveOpenRouterKey,
  type ChatReasoning,
  type OpenRouterClient,
} from '../../src/util/openrouter.js'

import { generationConfigFor, type LabSdkConfig } from './generation.js'
import { assertWithinCallBudget, planMatrix, type PlannedVariant } from './matrix.js'
import { candidatePrompt, currentPrompt, promptHash } from './prompt.js'
import { buildMetricsReport, renderMetricsMarkdown } from './report.js'
import {
  buildResumeState,
  cellId,
  DEFAULT_RETRIES,
  DEFAULT_RETRY_BACKOFF_MS,
  DEFAULT_TIMEOUT_MS,
  effectiveRecords,
  executeCells,
  filterPagesByOnly,
  generationFingerprint,
  MAX_RETRIES,
  matrixMeta,
  matrixSettingsFrom,
  parseCallLog,
  planPageFingerprint,
  sanitizeError,
  recordedGenerations,
  selectPendingCells,
  type EffectiveCalls,
  type ExecuteResult,
  type LastRunInfo,
  type ParsedCallLog,
  type ResumeCounts,
  type RunCell,
  type RunMatrixFile,
} from './runner.js'
import {
  comparePages,
  discoverPages,
  filterPeriod,
  formatPlan,
  pageKey,
  samplePages,
} from './sample.js'
import { scoreResponse, variantOf } from './score.js'
import { renderRunSummary, renderSpotCheck } from './summary.js'
import type { LabRunPlan, PageScore } from './types.js'

/**
 * The lab's default model is the pipeline's own vision pin: the lab sends
 * through the SAME OpenRouter chat client production OCR uses
 * (src/ocr/vision.ts, docs/OPENROUTER.md), so a default other than
 * `DEFAULT_VISION_MODEL` would not measure production. --model still
 * overrides with any OpenRouter chat id.
 */
const LAB_DEFAULT_MODEL = DEFAULT_VISION_MODEL

const DEFAULT_STORES = ['superindo', 'hypermart', 'indomaret', 'yogya'] as const
const DEFAULT_MAX_CALLS = 60
const DEFAULT_PAGES = 20
const DEFAULT_STATE_DIR = '/var/lib/rumaq-scraper'
const DEFAULT_BROCHURE_BASE = 'https://rumaq.ahaqqu.com'
const DEFAULT_RUN_ROOT = '.ocr-lab'

interface Args {
  command: string
  flags: Map<string, string | true>
}

function parseArgs(argv: readonly string[]): Args {
  const flags = new Map<string, string | true>()
  const positional: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!
    if (!token.startsWith('--')) {
      positional.push(token)
      continue
    }
    const eq = token.indexOf('=')
    if (eq > 0) {
      flags.set(token.slice(2, eq), token.slice(eq + 1))
      continue
    }
    const name = token.slice(2)
    const next = argv[i + 1]
    if (next !== undefined && !next.startsWith('--')) {
      flags.set(name, next)
      i += 1
    } else {
      flags.set(name, true)
    }
  }
  return { command: positional[0] ?? 'help', flags }
}

function flagString(args: Args, name: string, fallback?: string): string | undefined {
  const value = args.flags.get(name)
  return typeof value === 'string' ? value : fallback
}

function flagNumber(args: Args, name: string, fallback: number): number {
  const value = args.flags.get(name)
  if (typeof value !== 'string') return fallback
  const parsed = Number.parseInt(value, 10)
  return Number.isFinite(parsed) ? parsed : fallback
}

function flagBool(args: Args, name: string): boolean {
  return args.flags.get(name) === true || args.flags.get(name) === 'true'
}

/** True when the operator passed the flag at all (distinguishes "default" from "chosen"). */
function flagGiven(args: Args, name: string): boolean {
  return args.flags.has(name)
}

function flagList(args: Args, name: string, fallback: readonly string[]): string[] {
  const value = flagString(args, name)
  return value
    ? value
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : [...fallback]
}

function timestampSlug(date = new Date()): string {
  return date.toISOString().replace(/[:.]/g, '-').replace('Z', '')
}

function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true })
}

function writeJson(file: string, value: unknown): void {
  ensureDir(path.dirname(file))
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n', 'utf8')
}

function readJson(file: string): unknown {
  return JSON.parse(readFileSync(file, 'utf8')) as unknown
}

function buildPlan(args: Args): LabRunPlan {
  const pagesDir = flagString(args, 'pages-dir')
  if (!pagesDir) throw new Error('--pages-dir is required (the scraper state directory)')
  const stores = flagList(args, 'stores', DEFAULT_STORES)
  const period = flagString(args, 'period', 'latest')!
  const pages = samplePages(filterPeriod(discoverPages(pagesDir, stores), period), {
    total: flagNumber(args, 'pages', DEFAULT_PAGES),
    perStore: flagNumber(args, 'per-store', 0),
  })
  return {
    generatedAt: new Date().toISOString(),
    pagesDir,
    period,
    stores,
    pages,
  }
}

function loadPlan(args: Args, fallbackPlanFile?: string): LabRunPlan {
  const planFile = flagString(args, 'plan') ?? fallbackPlanFile
  if (planFile) return readJson(planFile) as LabRunPlan
  return buildPlan(args)
}

function printPlan(pages: LabRunPlan['pages']): void {
  console.log(formatPlan(pages))
  const byStore = new Map<string, number>()
  for (const page of pages) byStore.set(page.store, (byStore.get(page.store) ?? 0) + 1)
  console.log(
    'per store: ' + [...byStore.entries()].map(([store, n]) => `${store}=${n}`).join(', ')
  )
}

// ---------------------------------------------------------------------------
// sample
// ---------------------------------------------------------------------------

function cmdSample(args: Args): void {
  const plan = buildPlan(args)
  const out = flagString(args, 'out', path.join(DEFAULT_RUN_ROOT, `plan-${timestampSlug()}`))!
  ensureDir(out)
  writeJson(path.join(out, 'plan.json'), plan)
  printPlan(plan.pages)
  console.log(`\nplan: ${path.join(out, 'plan.json')} (0 model calls)`)
}

// ---------------------------------------------------------------------------
// fetch — read-only copy of the sample pages off the box
// ---------------------------------------------------------------------------

// Reject a leading '-' as well: ssh would parse it as an option.
const SAFE_HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const SAFE_REMOTE_ROOT_RE = /^\/[A-Za-z0-9._/-]+$/

function remotePageList(host: string, remoteRoot: string): LabRunPlan['pages'] {
  if (!SAFE_HOST_RE.test(host)) throw new Error(`unsafe --host value: ${host}`)
  if (!SAFE_REMOTE_ROOT_RE.test(remoteRoot)) {
    throw new Error(`unsafe --remote-root value: ${remoteRoot}`)
  }
  const output = execFileSync(
    'ssh',
    [
      '-o',
      'BatchMode=yes',
      host,
      `find '${remoteRoot}' -maxdepth 4 -type f \\( -name '*.jpg' -o -name '*.jpeg' -o -name '*.png' -o -name '*.webp' \\) 2>/dev/null | sort`,
    ],
    { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }
  )
  const pages: LabRunPlan['pages'] = []
  for (const line of output.split('\n')) {
    if (!line.trim()) continue
    const parts = line.split('/')
    // <remoteRoot>/<store>/images/<period>/<file>
    const filename = parts.pop()
    const period = parts.pop()
    const images = parts.pop()
    const store = parts.pop()
    if (!filename || !period || !store || images !== 'images') continue
    pages.push({ store, period, filename, path: line })
  }
  return pages.sort(comparePages)
}

function cmdFetch(args: Args): void {
  const host = flagString(args, 'host', 'rumaq-vps')!
  const dest = flagString(args, 'dest')
  if (!dest) throw new Error('--dest is required (a local directory for the copied pages)')
  const remoteRoot = flagString(args, 'remote-root', DEFAULT_STATE_DIR)!
  const stores = flagList(args, 'stores', DEFAULT_STORES)
  const period = flagString(args, 'period', 'latest')!
  const all = remotePageList(host, remoteRoot).filter((page) => stores.includes(page.store))
  const pages = samplePages(filterPeriod(all, period), {
    total: flagNumber(args, 'pages', DEFAULT_PAGES),
    perStore: flagNumber(args, 'per-store', 0),
  })
  if (pages.length === 0) throw new Error('no pages matched the store/period filter')
  printPlan(pages)
  if (flagBool(args, 'dry-run')) {
    console.log('\n(dry run — nothing copied)')
    return
  }
  let copied = 0
  const failed: string[] = []
  const localPages: LabRunPlan['pages'] = []
  for (const page of pages) {
    const localPath = path.join(dest, page.store, 'images', page.period, page.filename)
    ensureDir(path.dirname(localPath))
    try {
      execFileSync('scp', ['-q', '-o', 'BatchMode=yes', `${host}:${page.path}`, localPath], {
        stdio: 'pipe',
      })
      copied += 1
      localPages.push({ ...page, path: localPath })
    } catch (cause) {
      failed.push(`${pageKey(page)}: ${cause instanceof Error ? cause.message : String(cause)}`)
    }
  }
  const plan: LabRunPlan = {
    generatedAt: new Date().toISOString(),
    pagesDir: dest,
    period,
    stores,
    pages: localPages,
  }
  writeJson(path.join(dest, 'plan.json'), plan)
  console.log(`\ncopied ${copied}/${pages.length} page(s) to ${dest}`)
  if (failed.length > 0) {
    console.error(`failed:\n  ${failed.join('\n  ')}`)
    process.exitCode = 1
  }
  console.log(`plan: ${path.join(dest, 'plan.json')} (0 model calls)`)
}

// ---------------------------------------------------------------------------
// run
// ---------------------------------------------------------------------------

const MIME_BY_EXT: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
}

function mimeTypeOf(file: string): string {
  return MIME_BY_EXT[path.extname(file).toLowerCase()] ?? 'image/jpeg'
}

function promptFor(
  variant: PlannedVariant,
  store: string,
  candidateFile: string | undefined
): { text: string; hash: string } {
  const text =
    variant.prompt === 'candidate' && candidateFile
      ? candidatePrompt(store, candidateFile)
      : currentPrompt(store)
  return { text, hash: promptHash(text) }
}

/** The pinned-arm flag overrides (unset means production's pinned values). */
function generationOverrides(args: Args): {
  temperature?: number
  seed?: number
  thinkingBudget?: number
} {
  const temperature = flagString(args, 'pinned-temperature')
  const thinking = flagString(args, 'pinned-thinking-budget')
  return {
    ...(temperature !== undefined ? { temperature: Number.parseFloat(temperature) } : {}),
    ...(flagGiven(args, 'seed') ? { seed: flagNumber(args, 'seed', 42) } : {}),
    ...(thinking !== undefined ? { thinkingBudget: Number.parseInt(thinking, 10) } : {}),
  }
}

interface PlannedCall {
  cell: RunCell
  prompt: string
  sdk: LabSdkConfig
}

function buildCalls(
  args: Args,
  variants: readonly PlannedVariant[],
  candidateFile: string | undefined,
  model: string
): PlannedCall[] {
  const calls: PlannedCall[] = []
  for (const variant of variants) {
    for (const page of variant.pages) {
      const { text, hash } = promptFor(variant, page.store, candidateFile)
      const { generation, sdk } = generationConfigFor(variant.config, generationOverrides(args))
      calls.push({
        cell: {
          id: cellId(variant.id, page),
          variantId: variant.id,
          store: page.store,
          period: page.period,
          filename: page.filename,
          pagePath: page.path,
          model,
          promptHash: hash,
          generation,
        },
        prompt: text,
        sdk,
      })
    }
  }
  return calls
}

async function callOnce(
  client: OpenRouterClient,
  call: PlannedCall
): Promise<{ text: string; latencyMs: number; usage?: unknown }> {
  const bytes = readFileSync(call.cell.pagePath)
  const started = Date.now()
  // Same wire as production OCR (src/ocr/vision.ts): the shared OpenRouter
  // chat client builds the request body, so the lab measures exactly what the
  // nightly sends. The per-attempt abort timeout lives in the client
  // (--timeout-ms); the lab's executeCells ladder owns retries, so the client
  // is built with retries: 0 — one HTTP attempt per ladder attempt.
  const reasoning = reasoningOf(call.sdk)
  const response = await Effect.runPromise(
    client.chat({
      model: call.cell.model,
      text: call.prompt,
      image: { mimeType: mimeTypeOf(call.cell.filename), base64: bytes.toString('base64') },
      ...(call.sdk.temperature !== undefined ? { temperature: call.sdk.temperature } : {}),
      ...(call.sdk.seed !== undefined ? { seed: call.sdk.seed } : {}),
      ...(reasoning ? { reasoning } : {}),
    })
  )
  return { text: response.text, latencyMs: Date.now() - started, usage: response.usage }
}

/**
 * Map the lab's SDK-shaped thinking config onto OpenRouter's normalised
 * reasoning field: budget 0 is the shared "no thinking" shape
 * (`{ max_tokens: 0 }`); a positive Gemini thinkingBudget has no exact
 * OpenRouter equivalent, so it is refused instead of silently re-interpreted.
 */
function reasoningOf(sdk: LabSdkConfig): ChatReasoning | null {
  const budget = sdk.thinkingConfig?.thinkingBudget
  if (budget === undefined) return null
  if (budget === 0) return { max_tokens: 0 }
  throw new Error(
    `thinkingBudget ${budget} has no exact OpenRouter reasoning shape — drop ` +
      '--pinned-thinking-budget or pin 0'
  )
}

interface MatrixSettings {
  repeats: number
  pinnedPages: number
  pinnedRepeats: number
  candidatePages: number
  candidateSchema: boolean
}

function resolveMatrixSettings(args: Args): MatrixSettings {
  return {
    repeats: flagNumber(args, 'repeats', 2),
    pinnedPages: flagNumber(args, 'pinned-pages', 10),
    pinnedRepeats: flagNumber(args, 'pinned-repeats', 1),
    candidatePages: flagNumber(args, 'candidate-pages', 10),
    candidateSchema: flagBool(args, 'candidate-schema'),
  }
}

/**
 * The newest run directory under .ocr-lab/ that has a call log and a plan —
 * what a bare `--resume` targets. Chosen by calls.jsonl mtime, so a resumed
 * run remains the newest activity.
 */
function latestRunDir(root = DEFAULT_RUN_ROOT): string | undefined {
  if (!existsSync(root)) return undefined
  const candidates: { dir: string; mtimeMs: number }[] = []
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith('run-')) continue
    const dir = path.join(root, entry.name)
    const callsFile = path.join(dir, 'calls.jsonl')
    if (!existsSync(callsFile) || !existsSync(path.join(dir, 'plan.json'))) continue
    let mtimeMs: number
    try {
      mtimeMs = statSync(callsFile).mtimeMs
    } catch {
      continue
    }
    candidates.push({ dir, mtimeMs })
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return candidates[0]?.dir
}

function candidateFileHash(file: string): string {
  return promptHash(readFileSync(file, 'utf8'))
}

/** A crashed append can leave a partial line; give the next record its own line. */
function ensureTrailingNewline(file: string): void {
  if (!existsSync(file)) return
  const text = readFileSync(file, 'utf8')
  if (text.length > 0 && !text.endsWith('\n')) appendFileSync(file, '\n')
}

interface LoadedRun {
  plan: LabRunPlan
  matrix: RunMatrixFile
  callLog: ParsedCallLog
  effective: EffectiveCalls
  scores: PageScore[]
  missingRaw: number
}

/** Read a run directory exactly as `score` sees it (one record per cell). */
function loadRun(runDir: string): LoadedRun {
  const planFile = path.join(runDir, 'plan.json')
  const matrixFile = path.join(runDir, 'matrix.json')
  const callsFile = path.join(runDir, 'calls.jsonl')
  for (const file of [planFile, matrixFile, callsFile]) {
    if (!existsSync(file)) {
      throw new Error(`missing ${file} — is ${runDir} a directory written by \`run\`?`)
    }
  }
  const plan = readJson(planFile) as LabRunPlan
  const matrix = readJson(matrixFile) as RunMatrixFile
  const callLog = parseCallLog(readFileSync(callsFile, 'utf8'))
  const effective = effectiveRecords(callLog.records)
  const scores: PageScore[] = []
  let missingRaw = 0
  for (const record of effective.records) {
    if (!record.ok) continue
    if (!record.textPath) {
      missingRaw += 1
      continue
    }
    const textFile = path.join(runDir, record.textPath)
    if (!existsSync(textFile)) {
      missingRaw += 1
      continue
    }
    scores.push(
      scoreResponse(
        {
          store: record.store,
          period: record.period,
          filename: record.filename,
          variantId: record.variantId,
        },
        readFileSync(textFile, 'utf8')
      )
    )
  }
  return { plan, matrix, callLog, effective, scores, missingRaw }
}

/** Write scores.json/summary.md/spot-check.csv from what is on disk now. */
function writeRunOutputs(runDir: string, loaded: LoadedRun, args: Args): string {
  writeJson(path.join(runDir, 'scores.json'), {
    generatedAt: new Date().toISOString(),
    startedAt: loaded.effective.records[0]?.startedAt ?? null,
    model: loaded.matrix.model,
    calls: loaded.effective.sent,
    failed: loaded.effective.records.filter((record) => !record.ok).length,
    scores: loaded.scores,
  })
  const summary = renderRunSummary({
    plan: loaded.plan,
    matrix: loaded.matrix,
    records: loaded.effective.records,
    scores: loaded.scores,
    sent: loaded.effective.sent,
    retries: loaded.effective.retries,
    runDir,
    missingRaw: loaded.missingRaw,
  })
  writeFileSync(path.join(runDir, 'summary.md'), summary, 'utf8')
  writeFileSync(
    path.join(runDir, 'spot-check.csv'),
    renderSpotCheck({
      count: flagNumber(args, 'spot', 20),
      baseUrl: flagString(args, 'brochure-base-url', DEFAULT_BROCHURE_BASE)!,
      brochureDate: flagString(args, 'brochure-date'),
      plan: loaded.plan,
      scores: variantOf(loaded.scores, 'current-r1'),
    }),
    'utf8'
  )
  return summary
}

async function cmdRun(args: Args): Promise<void> {
  const dryRun = flagBool(args, 'dry-run')
  const resumeValue = flagString(args, 'resume') ?? flagString(args, 'skip-existing')
  const resume =
    resumeValue !== undefined || flagBool(args, 'resume') || flagBool(args, 'skip-existing')
  let out = flagString(args, 'out')
  if (resume && !out) {
    out = resumeValue ?? latestRunDir()
    if (!out) {
      throw new Error(
        `--resume found no earlier run under ${DEFAULT_RUN_ROOT}/; ` +
          'pass --resume <run-dir> (or --out <run-dir>)'
      )
    }
    console.log(`resume: ${out}`)
  }
  if (!out) out = path.join(DEFAULT_RUN_ROOT, `run-${timestampSlug()}`)

  const planFile = path.join(out, 'plan.json')
  const matrixFile = path.join(out, 'matrix.json')
  const callsFile = path.join(out, 'calls.jsonl')
  const priorCallText = existsSync(callsFile) ? readFileSync(callsFile, 'utf8') : ''
  const priorLog = parseCallLog(priorCallText)
  if (priorLog.skippedLines > 0) {
    console.error(
      `warning: ignored ${priorLog.skippedLines} unreadable line(s) in ${callsFile} ` +
        '(a crashed append leaves a truncated last line; that is not fatal)'
    )
  }
  if (!resume && priorLog.records.length > 0) {
    throw new Error(
      `${callsFile} already has ${priorLog.records.length} recorded call(s); ` +
        'pass --resume to fill its gaps, or choose a new --out'
    )
  }
  if (resume && !existsSync(callsFile)) {
    throw new Error(`--resume needs an existing calls.jsonl in ${out}`)
  }
  const priorMatrix =
    resume && existsSync(matrixFile) ? (readJson(matrixFile) as RunMatrixFile) : undefined
  if (resume && !priorMatrix) {
    console.error(
      `warning: no matrix.json in ${out}; using this invocation's flags. ` +
        'Recorded cells are still skipped.'
    )
  }

  const plan = loadPlan(args, resume && existsSync(planFile) ? planFile : undefined)
  if (plan.pages.length === 0) throw new Error('the plan contains no pages')
  if (resume && flagString(args, 'plan') && existsSync(planFile)) {
    const storedPlan = readJson(planFile) as LabRunPlan
    if (planPageFingerprint(plan) !== planPageFingerprint(storedPlan)) {
      console.error(
        `warning: --plan differs from ${planFile}; recorded cells outside the new plan ` +
          'stay in calls.jsonl and are still scored'
      )
    }
  }

  const only = flagList(args, 'only', [])
  const selectedPages = filterPagesByOnly(plan.pages, only)
  if (selectedPages.length === 0) {
    throw new Error(
      `--only ${only.join(',')} matched no page (${plan.pages.length} in the plan; ` +
        'page ids look like hypermart/JAWA)'
    )
  }
  const selectedPlan: LabRunPlan = { ...plan, pages: selectedPages }
  // A resumed run keeps the original full plan for scoring/spot-check lookup;
  // --only only narrows what this invocation sends.
  const runPlan = resume && existsSync(planFile) ? (readJson(planFile) as LabRunPlan) : selectedPlan

  const candidateFile = flagString(args, 'candidate') ?? priorMatrix?.candidate ?? undefined
  if (candidateFile && !existsSync(candidateFile)) {
    throw new Error(`candidate prompt not found: ${candidateFile}`)
  }
  const candidateHash = candidateFile ? candidateFileHash(candidateFile) : null
  if (resume && priorMatrix) {
    if ((priorMatrix.candidate ?? null) !== (candidateFile ?? null)) {
      throw new Error(
        `the candidate prompt differs from the run's (${priorMatrix.candidate ?? 'none'}); ` +
          'a resumed matrix must send the same prompts — use a new --out to measure a change'
      )
    }
    if (priorMatrix.candidateHash && candidateHash !== priorMatrix.candidateHash) {
      throw new Error(
        'the candidate prompt file changed since the run started; ' +
          'a resumed matrix must send the same prompt text — use a new --out'
      )
    }
    // Issue #50: the SHIPPING prompt is the run's identity too. The `current`
    // arm replays `src/ocr/vision.ts` as it ships today, so a prompt edit
    // between the original cells and this fill would put two prompts under one
    // variant id and make every agreement row compare two prompts.
    if (priorMatrix.shippingPromptHash === undefined) {
      console.error(
        `warning: ${out} records no shipping prompt hash (written before the check); ` +
          `cannot prove its cells were sent with the current prompt (${OCR_PROMPT_HASH}) — ` +
          'start a new --out if the prompt changed since'
      )
    } else if (priorMatrix.shippingPromptHash !== OCR_PROMPT_HASH) {
      throw new Error(
        `the shipping OCR prompt changed since the run started (${priorMatrix.shippingPromptHash} ` +
          `→ ${OCR_PROMPT_HASH}); a resumed matrix must send the same prompt — ` +
          'use a new --out to measure a change'
      )
    }
  }

  const model = flagString(args, 'model') ?? priorMatrix?.model ?? LAB_DEFAULT_MODEL
  if (resume && priorMatrix?.model && model !== priorMatrix.model) {
    throw new Error(
      `--model ${model} differs from the run's model ${priorMatrix.model}; ` +
        'a resumed matrix must use the same model — use a new --out for a new model'
    )
  }
  const capInherited = !flagGiven(args, 'max-calls') && Boolean(priorMatrix)
  const maxCalls = capInherited
    ? (priorMatrix!.maxCalls ?? DEFAULT_MAX_CALLS)
    : flagNumber(args, 'max-calls', DEFAULT_MAX_CALLS)
  if (!Number.isInteger(maxCalls) || maxCalls < 1) {
    throw new Error('--max-calls must be a positive integer')
  }
  const retries = flagGiven(args, 'retries')
    ? flagNumber(args, 'retries', DEFAULT_RETRIES)
    : DEFAULT_RETRIES
  if (!Number.isInteger(retries) || retries < 0 || retries > MAX_RETRIES) {
    throw new Error(`--retries must be an integer between 0 and ${MAX_RETRIES}`)
  }
  const retryBackoffMs = Math.max(0, flagNumber(args, 'retry-backoff-ms', DEFAULT_RETRY_BACKOFF_MS))
  const timeoutMs = Math.max(1_000, flagNumber(args, 'timeout-ms', DEFAULT_TIMEOUT_MS))

  let settings: MatrixSettings
  if (resume && priorMatrix) {
    settings = matrixSettingsFrom(priorMatrix)
    // Matrix-shaping flags must match the run, otherwise the resumed plan
    // would target different cells than calls.jsonl already records.
    const explicit: [string, number | boolean][] = [
      ['repeats', flagNumber(args, 'repeats', settings.repeats)],
      ['pinned-pages', flagNumber(args, 'pinned-pages', settings.pinnedPages)],
      ['pinned-repeats', flagNumber(args, 'pinned-repeats', settings.pinnedRepeats)],
      ['candidate-pages', flagNumber(args, 'candidate-pages', settings.candidatePages)],
      ['candidate-schema', flagBool(args, 'candidate-schema')],
    ]
    for (const [flag, value] of explicit) {
      const recorded =
        flag === 'repeats'
          ? settings.repeats
          : flag === 'pinned-pages'
            ? settings.pinnedPages
            : flag === 'pinned-repeats'
              ? settings.pinnedRepeats
              : flag === 'candidate-pages'
                ? settings.candidatePages
                : settings.candidateSchema
      if (flagGiven(args, flag) && value !== recorded) {
        throw new Error(
          `--${flag} differs from the run's matrix (${String(recorded)}); ` +
            "resume with the run's settings or use a new --out"
        )
      }
    }
  } else {
    settings = resolveMatrixSettings(args)
  }

  // --max-calls meters SENDS. A resume must reproduce the run's recorded cell
  // set, so the cap may not reshape the matrix: planning against a smaller cap
  // used to either refuse outright ("cannot cover 2 repeat(s) of 20 page(s)",
  // which forbids the free tier's 20-request day) or silently drop pending
  // gaps (pinned 10 → 6). Plan against the recorded run size instead and let
  // the executor's hard stop meter what this invocation actually spends.
  const planBudget =
    resume && priorMatrix ? Math.max(maxCalls, priorMatrix.totalCalls ?? maxCalls) : maxCalls
  const matrix = planMatrix({
    pages: selectedPlan.pages,
    repeats: settings.repeats,
    maxCalls: planBudget,
    pinnedPages: settings.pinnedPages,
    pinnedRepeats: settings.pinnedRepeats,
    candidatePages: settings.candidatePages,
    candidateAvailable: Boolean(candidateFile),
    candidateSchema: settings.candidateSchema,
  })
  // The matrix is the planning guard; this is the defensive hard stop that
  // keeps a future matrix bug from spending one call past the operator's cap.
  assertWithinCallBudget(matrix.totalCalls, planBudget)

  const calls = buildCalls(args, matrix.variants, candidateFile, model)
  // A resumed matrix must keep its generation config, not just its cells: the
  // lab's `default` arm used to send provider defaults and now sends
  // production's deterministicConfig(), so filling an OLD run's gaps would
  // mix two sampling configs under one variant id.
  if (resume) {
    const recorded = recordedGenerations(priorLog.records)
    for (const call of calls) {
      const fingerprint = recorded.get(call.cell.variantId)
      if (fingerprint === undefined) continue
      if (fingerprint !== generationFingerprint(call.cell.generation)) {
        throw new Error(
          `the run's ${call.cell.variantId} generation config differs (${fingerprint}); ` +
            'a resumed matrix must use the same config — use a new --out'
        )
      }
    }
  }
  const payloads = new Map(calls.map((call) => [call.cell.id, call]))
  if (calls.some((call) => call.sdk.responseJsonSchema !== undefined)) {
    console.error(
      '[lab] NOTE: the OpenRouter chat wire carries no response schema — candidate cells ' +
        'send their prompt text without `responseSchema`; calls.jsonl keeps the recorded intent.'
    )
  }
  const resumeState = buildResumeState(priorLog.records)
  const selection = selectPendingCells(
    calls.map((call) => call.cell),
    resumeState
  )
  const pendingIds = new Set(selection.pending.map((cell) => cell.id))
  const pending = calls.filter((call) => pendingIds.has(call.cell.id))
  const resumeCounts: ResumeCounts = {
    skippedSucceeded: selection.skippedSucceeded,
    retriedTransient: selection.retriedTransient,
    retriedTerminal: selection.retriedTerminal,
    newCells: selection.newCells,
  }
  const worstCaseSends = pending.length * (retries + 1)
  const worstCaseMs = worstCaseSends * timeoutMs
  // A missing page image would turn every pending send into a deterministic
  // ENOENT; catch it before the key check instead of spending the run on it.
  const missingImages = pending.filter((call) => !existsSync(call.cell.pagePath))
  if (missingImages.length > 0) {
    const example = missingImages[0]!.cell.pagePath
    if (dryRun) {
      console.error(
        `warning: ${missingImages.length} pending page image(s) are missing on disk ` +
          `(e.g. ${example}); a live run would fail them without calling the model`
      )
    } else {
      throw new Error(
        `${missingImages.length} pending page image(s) are missing on disk (e.g. ${example}); ` +
          're-fetch the pages (scripts/ocr-lab.sh fetch) before resuming'
      )
    }
  }

  console.log(`model: ${model}`)
  console.log(`plan: ${runPlan.pages.length} page(s) (period ${runPlan.period})`)
  if (only.length > 0) {
    console.log(`only: ${only.join(', ')} → ${selectedPages.length}/${plan.pages.length} page(s)`)
  }
  console.log(
    `matrix${resume ? ' (this invocation)' : ''}: ` +
      `${matrix.variants.map((variant) => `${variant.id}=${variant.pages.length}`).join(', ')} ` +
      `→ ${matrix.totalCalls} cell(s)`
  )
  for (const note of matrix.dropped) console.log(`budget: ${note}`)
  console.log(
    `cap: --max-calls ${maxCalls}${capInherited ? ' (inherited from the run)' : ''}; ` +
      `retries: ${retries} (up to ${retries + 1} attempt(s)/cell, ${retryBackoffMs} ms + jitter); ` +
      `timeout: ${timeoutMs} ms/attempt`
  )
  if (resume) {
    console.log(
      `resume: ${resumeCounts.skippedSucceeded} succeeded skipped; ` +
        `${resumeCounts.retriedTransient} transient + ${resumeCounts.retriedTerminal} ` +
        `deterministic failure(s) re-attempted; ${resumeCounts.newCells} new cell(s)`
    )
  }
  console.log(
    `calls to send: ${pending.length} cell(s) → worst case ${worstCaseSends} send(s)` +
      (resume ? ` (run total: ${priorMatrix?.totalCalls ?? matrix.totalCalls} cell(s))` : '')
  )
  if (worstCaseSends > 0) {
    console.log(
      `worst-case wall clock: ${(worstCaseMs / 3_600_000).toFixed(1)} h if every attempt ` +
        `hits the ${timeoutMs} ms timeout (successful pages took 40–95 s live)`
    )
  }
  if (worstCaseSends > maxCalls) {
    const notEvenAttempted = Math.max(0, pending.length - maxCalls)
    console.error(
      `WARNING: worst case ${worstCaseSends} send(s) exceeds --max-calls ${maxCalls}. ` +
        'The cap is a hard stop on sends, so retries consume the budget' +
        (notEvenAttempted > 0
          ? ` and at least ${notEvenAttempted} of the ${pending.length} pending cell(s) will ` +
            'not be attempted at all.'
          : ' and later cells will not be attempted.') +
        ` Pass --max-calls ${worstCaseSends} or more to keep full retry coverage.`
    )
  }

  const baseMatrix = matrixMeta({
    prior: priorMatrix,
    current: matrix,
    model,
    maxCalls,
    candidateFile,
    candidateHash,
    retries,
    retryBackoffMs,
    timeoutMs,
    shippingPromptHash: OCR_PROMPT_HASH,
  })
  // Write descriptors before the first send so a crash still leaves a resumable
  // run. A resume must not rewrite the original plan (and a dry run must not
  // touch an existing run at all).
  if (!resume || !dryRun) {
    if (!resume || !existsSync(planFile)) writeJson(planFile, selectedPlan)
    writeJson(matrixFile, baseMatrix)
  }

  if (dryRun) {
    console.log(`\n(dry run — 0 calls made; output dir ${out})`)
    return
  }

  let client: OpenRouterClient | undefined
  if (pending.length > 0) {
    if (!resolveOpenRouterKey()) {
      throw new Error(
        'OPEN_ROUTER_KEY is not set. Export it in this shell (the tool never prints it), ' +
          'or use --dry-run to inspect the call matrix without spending quota.'
      )
    }
    client = createOpenRouterClient({ timeoutMs, retries: 0 })
  } else {
    console.log('nothing to send — every selected cell already has a recorded outcome')
  }

  const rawDir = path.join(out, 'raw')
  ensureDir(rawDir)
  if (!resume) writeFileSync(callsFile, '', 'utf8')
  else ensureTrailingNewline(callsFile)

  let done = 0
  const result: ExecuteResult =
    pending.length === 0
      ? {
          outcomes: [],
          sent: 0,
          retries: 0,
          notAttempted: [],
          stoppedByCap: false,
          stoppedByKind: null,
        }
      : await executeCells({
          cells: pending.map((call) => call.cell),
          send: async (cell) => {
            const call = payloads.get(cell.id)
            if (!call) throw new Error(`internal: no planned payload for ${cell.id}`)
            if (!client) throw new Error('internal: no Gemini client')
            return callOnce(client, call)
          },
          maxCalls,
          retries,
          backoffMs: retryBackoffMs,
          onRetry: (event) => {
            const message = event.failure.message.replace(/\s+/g, ' ').slice(0, 200)
            console.error(
              `[${done + 1}/${pending.length}] ${event.cell.variantId} ` +
                `${event.cell.store}/${event.cell.filename} ${event.failure.kind} ` +
                `(attempt ${event.attempt}/${event.maxAttempts}) — retry in ${event.delayMs} ms: ${message}`
            )
          },
          onOutcome: (outcome) => {
            done += 1
            const { cell, record } = outcome
            if (record.ok && outcome.text !== undefined) {
              const textPath = path.join(rawDir, `${record.id}.txt`)
              writeFileSync(textPath, outcome.text, 'utf8')
              record.textPath = path.relative(out, textPath)
            }
            appendFileSync(callsFile, JSON.stringify(record) + '\n', 'utf8')
            if (record.ok) {
              console.log(
                `[${done}/${pending.length}] ${cell.variantId} ${cell.store}/${cell.filename} ` +
                  `${(record.latencyMs / 1000).toFixed(1)}s ${outcome.text?.length ?? 0}b` +
                  ((record.attempts ?? 1) > 1 ? ` (attempt ${record.attempts})` : '')
              )
            } else {
              console.error(
                `[${done}/${pending.length}] ${cell.variantId} ${cell.store}/${cell.filename} ` +
                  `FAILED (${record.errorClass ?? 'unknown'} after ${record.attempts ?? 1} attempt(s)): ` +
                  `${record.error ?? ''}`
              )
            }
          },
        })

  if (result.stoppedByKind) {
    const why =
      result.stoppedByKind === 'quota'
        ? 'hard provider quota is exhausted (the provider message usually says when it resets)'
        : 'authentication failed (check OPEN_ROUTER_KEY)'
    console.error(
      `STOPPED: ${why} — ${result.notAttempted.length} remaining cell(s) were not attempted. ` +
        'Rerun with --resume after the quota window resets / the key is fixed; successful cells are kept. ' +
        'The stop is recorded in summary.md and this run exits 1.'
    )
  } else if (result.notAttempted.length > 0) {
    console.error(
      `WARNING: --max-calls ${maxCalls} reached — ${result.notAttempted.length} cell(s) were ` +
        'not attempted. Rerun with --resume to fill them (raise --max-calls if the cap is the limit).'
    )
  }

  const lastRun: LastRunInfo = {
    at: new Date().toISOString(),
    only,
    resume: resume ? resumeCounts : null,
    sent: result.sent,
    retries: result.retries,
    // Persist the account-side stop (and the cells it left) so `score` can
    // still explain a gap after the stderr line is long gone.
    stoppedByKind: result.stoppedByKind,
    notAttempted: result.notAttempted.length,
  }
  writeJson(matrixFile, { ...baseMatrix, lastRun })

  const loaded = loadRun(out)
  if (loaded.callLog.skippedLines > 0) {
    console.error(`warning: ignored ${loaded.callLog.skippedLines} unreadable call-log line(s)`)
  }
  const summary = writeRunOutputs(out, loaded, args)
  console.log(summary)
  console.log(`\nrun dir: ${out}`)
  console.log(
    `model calls made by this invocation: ${result.sent} ` +
      `(retries: ${result.retries}; failed cells: ${result.outcomes.filter((outcome) => !outcome.record.ok).length})`
  )
  console.log(
    `model calls across the run: ${loaded.effective.sent} ` +
      `(cells: ${loaded.effective.records.length})`
  )
  // A quota/auth stop means the matrix was NOT covered: the run must not look
  // successful to a wrapper or CI. Every unsent cell stays resumable, so this
  // is "rerun later", not a crash.
  if (result.stoppedByKind) process.exitCode = 1
}

// ---------------------------------------------------------------------------
// score (offline)
// ---------------------------------------------------------------------------

function cmdScore(args: Args): void {
  const runDir = flagString(args, 'run')
  if (!runDir) throw new Error('--run is required (a directory written by `run`)')
  const loaded = loadRun(runDir)
  if (loaded.callLog.skippedLines > 0) {
    console.error(`warning: ignored ${loaded.callLog.skippedLines} unreadable call-log line(s)`)
  }
  console.log(writeRunOutputs(runDir, loaded, args))
}

// ---------------------------------------------------------------------------
// report
// ---------------------------------------------------------------------------

function cmdReport(args: Args): void {
  const statusFile = flagString(args, 'status')
  if (!statusFile) throw new Error('--status is required (a status.json path)')
  const rejectedLogFile = flagString(args, 'rejected-log')
  const catalogFile = flagString(args, 'catalog')
  const model = flagString(args, 'model', LAB_DEFAULT_MODEL)!
  const storeFilter = flagList(args, 'stores', [])
  // status.json has no prompt identity. Hash the full current prompt table, not
  // the filtered report rows, so the fingerprint is stable across --stores; it
  // is still a current-config fingerprint, not a historical run record.
  const promptText = DEFAULT_STORES.map((store) => currentPrompt(store)).join('\n\n')
  const temperature = flagString(args, 'temperature')
  const topP = flagString(args, 'top-p')
  const seed = flagString(args, 'seed')
  const thinking = flagString(args, 'thinking-budget')
  const report = buildMetricsReport({
    status: readJson(statusFile),
    prompt: {
      model,
      promptHash: promptHash(promptText),
      temperature: temperature ? Number(temperature) : null,
      topP: topP ? Number(topP) : null,
      seed: seed ? Number(seed) : null,
      responseSchema: flagBool(args, 'response-schema'),
      thinkingBudget: thinking ? Number(thinking) : null,
      retries: flagNumber(args, 'retries', 2),
    },
    stores: storeFilter.length > 0 ? storeFilter : undefined,
    rejectedLogText: rejectedLogFile ? readFileSync(rejectedLogFile, 'utf8') : null,
    rejectedLogPath: rejectedLogFile ?? null,
    catalog: catalogFile ? readJson(catalogFile) : null,
    since: flagString(args, 'since'),
    until: flagString(args, 'until'),
  })
  const out = flagString(args, 'out')
  if (out) writeJson(out, report)
  if (flagBool(args, 'markdown')) {
    console.log(renderMetricsMarkdown(report))
  } else {
    console.log(JSON.stringify(report, null, 2))
  }
  if (out) console.error(`\nwritten: ${out}`)
}

// ---------------------------------------------------------------------------
// entrypoint
// ---------------------------------------------------------------------------

function usage(): string {
  return `OCR prompt lab

  scripts/ocr-lab.sh sample --pages-dir <state-dir> [--stores a,b] [--period latest|YYYYMMDD|all]
                            [--pages 20] [--per-store 5] [--out <dir>]
  scripts/ocr-lab.sh fetch  --dest <dir> [--host rumaq-vps] [--remote-root /var/lib/rumaq-scraper]
                            [--stores a,b] [--period latest] [--pages 20] [--dry-run]
  scripts/ocr-lab.sh run    --plan <plan.json> [--candidate <prompt.md>] [--model <id>]
                            [--repeats 2] [--pinned-pages 10] [--pinned-repeats 1]
                            [--candidate-pages 10]
                            [--pinned-temperature 0] [--seed 42] [--pinned-thinking-budget 0]
                            [--candidate-schema] [--only <substr[,substr]>]
                            [--max-calls 60] [--retries 1] [--retry-backoff-ms 2000]
                            [--timeout-ms 180000] [--resume[=<run-dir>]] [--skip-existing]
                            [--spot 20] [--brochure-base-url <url>] [--brochure-date YYYYMMDD]
                            [--out <dir>] [--dry-run]
  scripts/ocr-lab.sh score  --run <run-dir> [--spot 20] [--brochure-base-url <url>]
                            [--brochure-date YYYYMMDD]
  scripts/ocr-lab.sh report --status <status.json> [--rejected-log <log>] [--catalog <json>]
                            [--stores a,b] [--since ISO] [--until ISO] [--model <id>]
                            [--temperature 0] [--top-p N] [--seed 42] [--thinking-budget N]
                            [--response-schema] [--retries 2] [--markdown] [--out <file>]

--timeout-ms (run, default 180000 = 180 s)
  Per-ATTEMPT abort timeout; each retry gets a fresh one. The first live
  60-call run aborted calls at the old 120 s ceiling while successful pages
  took 40-95 s, so the 120 s default was too tight under provider load and is
  now 180 s. Raise it for a slower model, lower it for a quick fail-and-retry
  pass.

Retries and resume
  A transient provider failure gets one retry by default with a 2 s + jitter
  backoff: 503 UNAVAILABLE / high demand (also 500/502/504), 429 rate limit,
  abort/timeout, and connection resets. Auth errors, hard quota and
  deterministic 400s fail immediately. Every send, retries included, counts
  against --max-calls, so the worst case printed before a run is
  cells x (1 + --retries); the cap is a hard stop and can truncate the
  matrix, so raise it for full retry cover.
  On a resume the cap bounds sends only: the matrix is reproduced from
  matrix.json, so a smaller cap just stops that invocation early.

  --resume (or --skip-existing) reads the run's calls.jsonl and skips cells
  that already succeeded (work already paid for). Every recorded FAILURE is
  re-attempted: a transient one is the gap a resume exists to fill, and a
  deterministic one (auth/400/quota) is worth another send after the key or
  request is fixed. A bare --resume targets the newest run under .ocr-lab/
  and takes its plan, model, candidate prompt and matrix shape from the run
  directory. --only <substr> restricts the matrix to matching page ids (e.g.
  hypermart/JAWA) for a targeted fill.

The run reads OPEN_ROUTER_KEY from the environment; it is never printed or
written. Calls are capped by --max-calls before anything is sent.`
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  switch (args.command) {
    case 'sample':
      cmdSample(args)
      break
    case 'fetch':
      cmdFetch(args)
      break
    case 'run':
      await cmdRun(args)
      break
    case 'score':
      cmdScore(args)
      break
    case 'report':
      cmdReport(args)
      break
    case 'help':
    case '--help':
      console.log(usage())
      break
    default:
      console.error(`unknown command: ${args.command}\n`)
      console.error(usage())
      process.exitCode = 2
  }
}

main().catch((cause: unknown) => {
  console.error(`ocr-lab: ${sanitizeError(cause)}`)
  process.exitCode = 1
})
