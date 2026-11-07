// OCR prompt lab — replay stored brochure pages through the CURRENT prompt and
// a CANDIDATE prompt, then score the results without human labels.
//
//   scripts/ocr-lab.sh sample   --pages-dir <state>            # plan, 0 calls
//   scripts/ocr-lab.sh fetch    --dest <dir>                   # copy pages, 0 calls
//   scripts/ocr-lab.sh run      --plan <plan.json>             # bounded calls
//   scripts/ocr-lab.sh score    --run <run-dir>                # re-score, 0 calls
//   scripts/ocr-lab.sh report   --status <status.json>         # metrics block
//
// The tool reads GEMINI_API_KEY from the environment when (and only when) it
// makes a call, and never prints it. Every call is metered against --max-calls
// before it is sent; the matrix is printed up front and written to plan.json.

import { GoogleGenAI, type GenerateContentConfig } from '@google/genai'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs'
import path from 'node:path'

import { DEFAULT_VISION_MODEL_CHAIN } from '../../src/config.js'
import { assertWithinCallBudget, planMatrix, type PlannedVariant } from './matrix.js'
import { candidatePrompt, currentPrompt, ITEM_JSON_SCHEMA, promptHash } from './prompt.js'
import { buildMetricsReport, renderMetricsMarkdown } from './report.js'
import {
  comparePages,
  discoverPages,
  filterPeriod,
  formatPlan,
  pageKey,
  samplePages,
} from './sample.js'
import { aggregateVariant, compareScores, scoreResponse, variantOf } from './score.js'
import type {
  Agreement,
  CallRecord,
  ConfigKind,
  GenerationConfig,
  PageRef,
  PageScore,
  SpotCheckRow,
} from './types.js'

const DEFAULT_STORES = ['superindo', 'hypermart', 'indomaret', 'yogya'] as const
const DEFAULT_MAX_CALLS = 60
const DEFAULT_PAGES = 20
const DEFAULT_STATE_DIR = '/var/lib/rumaq-scraper'
const DEFAULT_BROCHURE_BASE = 'https://rumaq.ahaqqu.com'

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

interface RunPlan {
  generatedAt: string
  pagesDir: string
  period: string
  stores: string[]
  pages: PageRef[]
}

function buildPlan(args: Args): RunPlan {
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

function loadPlan(args: Args): RunPlan {
  const planFile = flagString(args, 'plan')
  if (planFile) return readJson(planFile) as RunPlan
  return buildPlan(args)
}

function printPlan(pages: readonly PageRef[]): void {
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
  const out = flagString(args, 'out', path.join('.ocr-lab', `plan-${timestampSlug()}`))!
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

function remotePageList(host: string, remoteRoot: string): PageRef[] {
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
  const pages: PageRef[] = []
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
  const localPages: PageRef[] = []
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
  const plan: RunPlan = {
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

function sanitizeError(cause: unknown): string {
  const message = cause instanceof Error ? cause.message : String(cause)
  return message
    .replace(/([?&](?:key|api_key|token)=)[^&\s]+/gi, '$1[redacted]')
    .replace(/\bAIza[0-9A-Za-z_-]{35}\b/g, '[redacted]')
    .slice(0, 1000)
}

function planRunMatrix(args: Args, plan: RunPlan) {
  return planMatrix({
    pages: plan.pages,
    repeats: flagNumber(args, 'repeats', 2),
    maxCalls: flagNumber(args, 'max-calls', DEFAULT_MAX_CALLS),
    pinnedPages: flagNumber(args, 'pinned-pages', 10),
    candidatePages: flagNumber(args, 'candidate-pages', 10),
    candidateAvailable: Boolean(flagString(args, 'candidate')),
    candidateSchema: flagBool(args, 'candidate-schema'),
  })
}

function generationConfigFor(
  args: Args,
  config: ConfigKind
): { generation: GenerationConfig; sdk: GenerateContentConfig | undefined } {
  if (config === 'pinned') {
    const temperature = Number.parseFloat(flagString(args, 'pinned-temperature', '0')!)
    const seed = flagNumber(args, 'seed', 42)
    const thinking = flagString(args, 'pinned-thinking-budget')
    const generation: GenerationConfig = {
      temperature,
      seed,
      ...(thinking ? { thinkingBudget: Number.parseInt(thinking, 10) } : {}),
    }
    const sdk: GenerateContentConfig = {
      temperature,
      seed,
      ...(thinking ? { thinkingConfig: { thinkingBudget: Number.parseInt(thinking, 10) } } : {}),
    }
    return { generation, sdk }
  }
  if (config === 'candidate') {
    return {
      generation: { responseMimeType: 'application/json', responseSchema: true },
      sdk: {
        responseMimeType: 'application/json',
        responseJsonSchema: ITEM_JSON_SCHEMA,
      },
    }
  }
  return { generation: {}, sdk: undefined }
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

async function callOnce(
  client: GoogleGenAI,
  args: Args,
  page: PageRef,
  prompt: string,
  sdkConfig: GenerateContentConfig | undefined,
  model: string
): Promise<{ text: string; latencyMs: number; usage?: unknown }> {
  const bytes = readFileSync(page.path)
  const timeoutMs = Math.max(1000, flagNumber(args, 'timeout-ms', 120_000))
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const started = Date.now()
  try {
    const response = await client.models.generateContent({
      model,
      contents: [
        {
          parts: [
            { text: prompt },
            {
              inlineData: {
                mimeType: mimeTypeOf(page.filename),
                data: bytes.toString('base64'),
              },
            },
          ],
        },
      ],
      ...(sdkConfig
        ? { config: { ...sdkConfig, abortSignal: controller.signal } }
        : { config: { abortSignal: controller.signal } }),
    })
    return {
      text: response.text ?? '',
      latencyMs: Date.now() - started,
      usage: response.usageMetadata,
    }
  } finally {
    clearTimeout(timer)
  }
}

async function cmdRun(args: Args): Promise<void> {
  const plan = loadPlan(args)
  if (plan.pages.length === 0) throw new Error('the plan contains no pages')
  const dryRun = flagBool(args, 'dry-run')
  const candidateFile = flagString(args, 'candidate')
  if (candidateFile && !existsSync(candidateFile)) {
    throw new Error(`candidate prompt not found: ${candidateFile}`)
  }
  const model = flagString(args, 'model', DEFAULT_VISION_MODEL_CHAIN[0])!
  const maxCalls = flagNumber(args, 'max-calls', DEFAULT_MAX_CALLS)
  const matrix = planRunMatrix(args, plan)
  const { variants, dropped, totalCalls } = matrix
  // The matrix is the planning guard; this is the defensive hard stop that
  // keeps a future matrix bug from spending one call past the operator's cap.
  assertWithinCallBudget(totalCalls, maxCalls)
  const out = flagString(args, 'out', path.join('.ocr-lab', `run-${timestampSlug()}`))!
  ensureDir(out)
  writeJson(path.join(out, 'plan.json'), plan)
  writeJson(path.join(out, 'matrix.json'), {
    generatedAt: new Date().toISOString(),
    model,
    maxCalls,
    totalCalls,
    candidate: candidateFile ?? null,
    candidatePages: variants.find((v) => v.id === 'candidate')?.pages.length ?? 0,
    pinnedPages: variants.find((v) => v.id === 'current-pinned')?.pages.length ?? 0,
    dropped,
    variants: variants.map((v) => ({
      id: v.id,
      prompt: v.prompt,
      config: v.config,
      pages: v.pages.length,
    })),
  })

  console.log(`model: ${model}`)
  console.log(
    `matrix: ${variants.map((v) => `${v.id}=${v.pages.length}`).join(', ')} ` +
      `→ ${totalCalls} call(s) (cap ${maxCalls})`
  )
  for (const note of dropped) console.log(`budget: ${note}`)
  if (!candidateFile) {
    console.log('candidate: none (pass --candidate <file> to diff a proposed prompt)')
  }
  if (dryRun) {
    console.log(`\n(dry run — 0 calls made; output dir ${out})`)
    return
  }
  const apiKey = process.env.GEMINI_API_KEY
  if (!apiKey) {
    throw new Error(
      'GEMINI_API_KEY is not set. Export it in this shell (the tool never prints it), ' +
        'or use --dry-run to inspect the call matrix without spending quota.'
    )
  }

  const client = new GoogleGenAI({ apiKey })
  const rawDir = path.join(out, 'raw')
  ensureDir(rawDir)
  const callsFile = path.join(out, 'calls.jsonl')
  // A run owns its output directory: appending to a pre-existing calls.jsonl
  // would mix two runs in one score pass and double the apparent call count.
  writeFileSync(callsFile, '', 'utf8')
  const scores: PageScore[] = []
  let made = 0
  let failed = 0
  const startedAt = new Date().toISOString()
  for (const variant of variants) {
    for (const page of variant.pages) {
      if (made >= maxCalls) {
        throw new Error(`call cap reached (${maxCalls}); refusing to send another request`)
      }
      made += 1
      const { text: prompt, hash } = promptFor(variant, page.store, candidateFile)
      const { generation, sdk } = generationConfigFor(args, variant.config)
      const slug = `${variant.id}__${page.store}__${page.period}__${page.filename.replace(/\.[^.]+$/, '')}`
      const record: CallRecord = {
        id: `${slug}`,
        variantId: variant.id,
        store: page.store,
        period: page.period,
        filename: page.filename,
        model,
        promptHash: hash,
        generation,
        startedAt: new Date().toISOString(),
        latencyMs: 0,
        ok: false,
      }
      try {
        const result = await callOnce(client, args, page, prompt, sdk, model)
        record.ok = true
        record.latencyMs = result.latencyMs
        record.usage = result.usage
        const textPath = path.join(rawDir, `${slug}.txt`)
        writeFileSync(textPath, result.text, 'utf8')
        record.textPath = path.relative(out, textPath)
        scores.push(
          scoreResponse(
            {
              store: page.store,
              period: page.period,
              filename: page.filename,
              variantId: variant.id,
            },
            result.text
          )
        )
        console.log(
          `[${made}/${totalCalls}] ${variant.id} ${page.store}/${page.filename} ` +
            `${(result.latencyMs / 1000).toFixed(1)}s ${result.text.length}b`
        )
      } catch (cause) {
        failed += 1
        record.error = sanitizeError(cause)
        console.error(
          `[${made}/${totalCalls}] ${variant.id} ${page.store}/${page.filename} FAILED: ${record.error}`
        )
      }
      appendFileSync(callsFile, JSON.stringify(record) + '\n', 'utf8')
    }
  }
  writeJson(path.join(out, 'scores.json'), {
    generatedAt: new Date().toISOString(),
    startedAt,
    model,
    calls: made,
    failed,
    scores,
  })
  const summary = renderRunSummary({
    plan,
    variants: variants.map((v) => ({ id: v.id, pages: v.pages.length })),
    scores,
    calls: made,
    failed,
    model,
    out,
    candidateFile,
  })
  writeFileSync(path.join(out, 'summary.md'), summary, 'utf8')
  const csv = renderSpotCheck({
    args,
    plan,
    scores: variantOf(scores, 'current-r1'),
  })
  writeFileSync(path.join(out, 'spot-check.csv'), csv, 'utf8')
  console.log(summary)
  console.log(`\nrun dir: ${out}`)
  console.log(`model calls made: ${made} (failed: ${failed})`)
}

// ---------------------------------------------------------------------------
// score (offline)
// ---------------------------------------------------------------------------

function cmdScore(args: Args): void {
  const runDir = flagString(args, 'run')
  if (!runDir) throw new Error('--run is required (a directory written by `run`)')
  const callsFile = path.join(runDir, 'calls.jsonl')
  const plan = readJson(path.join(runDir, 'plan.json')) as RunPlan
  const lines = readFileSync(callsFile, 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
  const scores: PageScore[] = []
  let calls = 0
  let failed = 0
  for (const line of lines) {
    const record = JSON.parse(line) as CallRecord
    calls += 1
    if (!record.ok || !record.textPath) {
      failed += 1
      continue
    }
    const text = readFileSync(path.join(runDir, record.textPath), 'utf8')
    scores.push(
      scoreResponse(
        {
          store: record.store,
          period: record.period,
          filename: record.filename,
          variantId: record.variantId,
        },
        text
      )
    )
  }
  const matrix = readJson(path.join(runDir, 'matrix.json')) as {
    model: string
    candidate?: string | null
    variants: { id: string; prompt: string; config: string; pages: number }[]
  }
  const variants: VariantSummary[] = matrix.variants.map((v) => ({ id: v.id, pages: v.pages }))
  writeJson(path.join(runDir, 'scores.json'), {
    generatedAt: new Date().toISOString(),
    model: matrix.model,
    calls,
    failed,
    scores,
  })
  const summary = renderRunSummary({
    plan,
    variants,
    scores,
    calls,
    failed,
    model: matrix.model,
    out: runDir,
    candidateFile: matrix.candidate ?? undefined,
  })
  writeFileSync(path.join(runDir, 'summary.md'), summary, 'utf8')
  // Re-score must leave the same artifacts the summary points at; otherwise
  // `summary.md` references a spot-check.csv that was never written.
  writeFileSync(
    path.join(runDir, 'spot-check.csv'),
    renderSpotCheck({ args, plan, scores: variantOf(scores, 'current-r1') }),
    'utf8'
  )
  console.log(summary)
}

// ---------------------------------------------------------------------------
// summary + spot-check CSV
// ---------------------------------------------------------------------------

function pct(value: number): string {
  return `${(100 * value).toFixed(1)}%`
}

interface VariantSummary {
  id: string
  pages: number
}

function renderRunSummary(input: {
  plan: RunPlan
  variants: VariantSummary[]
  scores: PageScore[]
  calls: number
  failed: number
  model: string
  out: string
  candidateFile: string | undefined
}): string {
  const lines: string[] = []
  const ids = [...new Set(input.variants.map((v) => v.id))]
  lines.push('# OCR prompt lab — run summary')
  lines.push('')
  lines.push(`- model: \`${input.model}\``)
  lines.push(`- pages: ${input.plan.pages.length} (period ${input.plan.period})`)
  lines.push(`- matrix: ${input.variants.map((v) => `${v.id}=${v.pages}`).join(', ')}`)
  lines.push(`- model calls: ${input.calls} (failed: ${input.failed})`)
  lines.push(`- candidate prompt: ${input.candidateFile ?? 'none (current prompt only)'}`)
  lines.push(`- generated: ${new Date().toISOString()}`)
  lines.push('')
  lines.push(
    'No human labels: these metrics detect structural errors (invalid JSON, price-less promos, banner rows) and instability (repeat/config/prompt disagreement). They do not prove a price is factually correct.'
  )
  lines.push('')
  lines.push('## Intrinsic scores')
  lines.push('')
  lines.push(
    '| variant | pages | JSON ok | raw items | valid | rejected | price_missing | price_invalid | name_short | unit_missing | banner_like | banner_like_rej | priceText missing | priceText bad | dup names | unit unparsable | price outliers | median price |'
  )
  lines.push(
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |'
  )
  for (const id of ids) {
    const aggregate = aggregateVariant(variantOf(input.scores, id))
    lines.push(
      `| ${id} | ${aggregate.pages} | ${aggregate.jsonOk} | ${aggregate.rawItems} | ` +
        `${aggregate.validItems} | ${aggregate.rejects.price_missing + aggregate.rejects.price_invalid + aggregate.rejects.name_too_short + aggregate.rejects.other} | ` +
        `${aggregate.rejects.price_missing} | ${aggregate.rejects.price_invalid} | ${aggregate.rejects.name_too_short} | ` +
        `${aggregate.unitMissing} | ${aggregate.bannerLike} | ${aggregate.bannerLikeRejected} | ` +
        `${aggregate.priceTextMissing} | ${aggregate.priceTextMismatch} | ${aggregate.duplicateNames} | ` +
        `${aggregate.unitUnparsable} | ${aggregate.priceOutliers} | ${aggregate.medianPrice ?? 'n/a'} |`
    )
  }
  lines.push('')
  lines.push('## Agreement (same pages, different runs)')
  lines.push('')
  lines.push(
    '| left | right | valid pairs | name pairs | count delta | name Jaccard | price agree | unit agree | originalPrice agree | promo agree |'
  )
  lines.push('| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |')
  const pairs: { left: string; right: string }[] = []
  if (ids.includes('current-r1') && ids.includes('current-r2')) {
    pairs.push({ left: 'current-r1', right: 'current-r2' })
  }
  if (ids.includes('current-r1') && ids.includes('current-pinned')) {
    pairs.push({ left: 'current-r1', right: 'current-pinned' })
  }
  if (ids.includes('current-r1') && ids.includes('candidate')) {
    pairs.push({ left: 'current-r1', right: 'candidate' })
  }
  for (const pair of pairs) {
    const agreement: Agreement = compareScores(
      variantOf(input.scores, pair.left),
      variantOf(input.scores, pair.right),
      pair
    )
    lines.push(
      `| ${pair.left} | ${pair.right} | ${agreement.matchedPairs} | ${agreement.namePairs} | ` +
        `${pct(agreement.countDelta)} | ${pct(agreement.nameJaccard)} | ${pct(agreement.priceAgree)} | ` +
        `${pct(agreement.unitAgree)} | ${pct(agreement.originalAgree)} | ${pct(agreement.promoAgree)} |`
    )
  }
  lines.push('')
  lines.push('`current-r1` vs `current-r2` is pure repeat variance (production config);')
  lines.push('`current-pinned` is temperature 0 + seed; `candidate` is the proposed prompt.')
  lines.push(
    'Field agreement uses valid pairs on both sides; `name pairs` also counts pairs the validator rejected. ' +
      'The candidate is one production-config sample, so compare its delta against the repeat-variance row.'
  )
  lines.push('')
  lines.push('## Files')
  lines.push('')
  lines.push(`- raw responses: \`${input.out}/raw/\``)
  lines.push(`- scores: \`${input.out}/scores.json\``)
  lines.push(`- owner spot-check: \`${input.out}/spot-check.csv\` (fill verdict/error_type/note)`)
  return lines.join('\n') + '\n'
}

function csvCell(value: string): string {
  // Model/brochure text can start with a spreadsheet formula leader. Prefix an
  // apostrophe so opening spot-check.csv in Excel/Sheets cannot execute it.
  const safe = /^[=+@-]/.test(value) ? `'${value}` : value
  return /[",\n\r\t]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe
}

function renderSpotCheck(input: { args: Args; plan: RunPlan; scores: PageScore[] }): string {
  const count = Math.max(1, Math.min(40, flagNumber(input.args, 'spot', 20)))
  const base = flagString(input.args, 'brochure-base-url', DEFAULT_BROCHURE_BASE)!
  const brochureDate = flagString(input.args, 'brochure-date')
  interface Candidate {
    priority: number
    score: PageScore
    itemIndex: number
  }
  const candidates: Candidate[] = []
  for (const score of input.scores) {
    score.items.forEach((item, itemIndex) => {
      if (item.name.trim().length === 0) return
      let priority = 4
      if (!item.valid) priority = 1
      else if (item.flags.includes('banner_like')) priority = 2
      else if (item.flags.includes('unit_missing') || item.flags.includes('unit_unparsable')) {
        priority = 3
      }
      candidates.push({ priority, score, itemIndex })
    })
  }
  candidates.sort(
    (a, b) =>
      a.priority - b.priority ||
      a.score.store.localeCompare(b.score.store) ||
      a.score.filename.localeCompare(b.score.filename) ||
      a.itemIndex - b.itemIndex
  )
  const perStore = Math.max(
    1,
    Math.ceil(count / Math.max(1, new Set(candidates.map((c) => c.score.store)).size))
  )
  const chosen: Candidate[] = []
  const used = new Set<string>()
  for (const candidate of candidates) {
    if (chosen.length >= count) break
    const storeCount = chosen.filter((c) => c.score.store === candidate.score.store).length
    if (storeCount >= perStore) continue
    const key = `${pageKey(candidate.score)}#${candidate.itemIndex}`
    if (used.has(key)) continue
    used.add(key)
    chosen.push(candidate)
  }
  for (const candidate of candidates) {
    if (chosen.length >= count) break
    const key = `${pageKey(candidate.score)}#${candidate.itemIndex}`
    if (used.has(key)) continue
    used.add(key)
    chosen.push(candidate)
  }
  const rows: SpotCheckRow[] = chosen.map((candidate, index) => {
    const item = candidate.score.items[candidate.itemIndex]!
    const page = input.plan.pages.find(
      (p) =>
        p.store === candidate.score.store &&
        p.period === candidate.score.period &&
        p.filename === candidate.score.filename
    )
    const date = brochureDate ?? candidate.score.period
    const pageUrl = page
      ? `${base.replace(/\/$/, '')}/api/brochures/${page.store}/${date}/${page.filename}`
      : ''
    return {
      itemId: `S${String(index + 1).padStart(2, '0')}`,
      store: candidate.score.store,
      pageImage: page?.path ?? '',
      pageUrl,
      prompt: 'current',
      name: item.name,
      unit: item.unit ?? '',
      price: item.rawPrice || (item.price === null ? '' : String(item.price)),
      priceText: item.priceText,
      originalPrice: item.originalPrice === null ? '' : String(item.originalPrice),
      promo: item.promo?.join('; ') ?? '',
      autoFlags: item.flags.join('; '),
      verdict: '',
      errorType: '',
      note: '',
    }
  })
  const header = [
    'item_id',
    'store',
    'page_image',
    'page_url',
    'prompt',
    'name',
    'unit',
    'price',
    'price_text',
    'original_price',
    'promo',
    'auto_flags',
    'verdict(right/wrong/partial)',
    'error_type(price/name/unit/false_item/missed_item)',
    'note',
  ]
  const lines = [header.join(',')]
  for (const row of rows) {
    lines.push(
      [
        row.itemId,
        row.store,
        row.pageImage,
        row.pageUrl,
        row.prompt,
        row.name,
        row.unit,
        row.price,
        row.priceText,
        row.originalPrice,
        row.promo,
        row.autoFlags,
        row.verdict,
        row.errorType,
        row.note,
      ]
        .map((value) => csvCell(String(value)))
        .join(',')
    )
  }
  return lines.join('\n') + '\n'
}

// ---------------------------------------------------------------------------
// report
// ---------------------------------------------------------------------------

function cmdReport(args: Args): void {
  const statusFile = flagString(args, 'status')
  if (!statusFile) throw new Error('--status is required (a status.json path)')
  const rejectedLogFile = flagString(args, 'rejected-log')
  const catalogFile = flagString(args, 'catalog')
  const model = flagString(args, 'model', DEFAULT_VISION_MODEL_CHAIN[0])!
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
                            [--repeats 2] [--pinned-pages 10] [--candidate-pages 10]
                            [--pinned-temperature 0] [--seed 42] [--pinned-thinking-budget 0]
                            [--candidate-schema] [--max-calls 60] [--timeout-ms 120000]
                            [--spot 20] [--brochure-base-url <url>] [--brochure-date YYYYMMDD]
                            [--out <dir>] [--dry-run]
  scripts/ocr-lab.sh score  --run <run-dir> [--spot 20] [--brochure-base-url <url>]
                            [--brochure-date YYYYMMDD]
  scripts/ocr-lab.sh report --status <status.json> [--rejected-log <log>] [--catalog <json>]
                            [--stores a,b] [--since ISO] [--until ISO] [--model <id>]
                            [--temperature 0] [--top-p N] [--seed 42] [--thinking-budget N]
                            [--response-schema] [--retries 2] [--markdown] [--out <file>]

The run reads GEMINI_API_KEY from the environment; it is never printed or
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
