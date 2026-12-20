import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import * as v from 'valibot'

import { canonicalPackLabelSchema, canonicalSizeUnitSchema } from '../ai/canonicalization-schema.js'
import { CANONICALIZATION_PROMPT_VERSION } from '../ai/canonicalization-schema.js'
import {
  createBudgetGuard,
  type BudgetGuard,
  type BudgetSummary,
  type CanonicalizationInputItem,
  type CanonicalizationProvider,
  type CanonicalizedItemDraft,
} from '../ai/ports.js'
import { GoogleAiProviderError } from '../ai/google-ai-studio.js'
import { createCanonicalizationProvider } from '../ai/registry.js'
import { uuidSchema } from '@rumaq/contract-v2'
import { readAndValidateJson, writeFileAtomicSync } from './shared.js'

export const DEFAULT_RECANON_MAX_CALLS = 20
export const DEFAULT_RECANON_MAX_SPEND_USD = 0.25
export const DEFAULT_RECANON_BATCH_SIZE = 25

const exportedProductRowSchema = v.object({
  productId: uuidSchema,
  version: v.pipe(v.number(), v.integer(), v.minValue(1)),
  brand: v.nullable(v.string()),
  name: v.pipe(v.string(), v.minLength(1)),
  variant: v.optional(v.nullable(v.string()), null),
  sizeValue: v.optional(v.nullable(v.number()), null),
  sizeUnit: v.optional(v.nullable(canonicalSizeUnitSchema), null),
  packCount: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1)), 1),
  sizeLabel: v.optional(v.nullable(v.string()), null),
  packLabel: v.optional(v.nullable(v.string()), null),
  form: v.optional(v.nullable(v.string()), null),
})

export const exportedProductsFileSchema = v.object({
  schemaVersion: v.literal(1),
  products: v.pipe(v.array(exportedProductRowSchema), v.minLength(1)),
})

export type ExportedProductRow = v.InferOutput<typeof exportedProductRowSchema>

const patchFieldsSchema = v.strictObject({
  brand: v.nullable(v.pipe(v.string(), v.minLength(1), v.maxLength(200))),
  name: v.pipe(v.string(), v.minLength(1), v.maxLength(300)),
  variant: v.nullable(v.pipe(v.string(), v.minLength(1), v.maxLength(200))),
  sizeValue: v.nullable(v.pipe(v.number(), v.finite(), v.gtValue(0))),
  sizeUnit: v.nullable(canonicalSizeUnitSchema),
  packCount: v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(10000)),
  sizeLabel: v.nullable(v.pipe(v.string(), v.minLength(1), v.maxLength(100))),
  packLabel: v.nullable(canonicalPackLabelSchema),
  form: v.nullable(v.pipe(v.string(), v.minLength(1), v.maxLength(100))),
})

const diffEntrySchema = v.object({
  productId: uuidSchema,
  expectedVersion: v.pipe(v.number(), v.integer(), v.minValue(1)),
  changed: v.boolean(),
  applyRecommended: v.boolean(),
  isMultiSizeBundle: v.boolean(),
  suggestedSplitCount: v.pipe(v.number(), v.integer(), v.minValue(0)),
  notes: v.nullable(v.string()),
  before: v.object({
    brand: v.nullable(v.string()),
    name: v.string(),
    variant: v.nullable(v.string()),
    sizeValue: v.nullable(v.number()),
    sizeUnit: v.nullable(v.string()),
    packCount: v.number(),
    sizeLabel: v.nullable(v.string()),
    packLabel: v.nullable(v.string()),
    form: v.nullable(v.string()),
  }),
  after: patchFieldsSchema,
})

export const recanonicalizeDiffFileSchema = v.object({
  schemaVersion: v.literal(1),
  generatedAt: v.string(),
  totalProducts: v.pipe(v.number(), v.integer(), v.minValue(0)),
  changedCount: v.pipe(v.number(), v.integer(), v.minValue(0)),
  multiSizeFlaggedCount: v.pipe(v.number(), v.integer(), v.minValue(0)),
  entries: v.array(diffEntrySchema),
})

export type RecanonicalizeDiffEntry = v.InferOutput<typeof diffEntrySchema>
export type RecanonicalizeDiffFile = v.InferOutput<typeof recanonicalizeDiffFileSchema>

export class RecanonicalizeConfirmPaidRequiredError extends Error {
  readonly exitCode = 2

  constructor() {
    super(
      '[v2-recanonicalize-products] refused: --confirm-paid is required before executing paid Canonicalizer calls (omit --confirm-paid or pass --dry-run to preview)'
    )
    this.name = 'RecanonicalizeConfirmPaidRequiredError'
  }
}

function defaultOutDir(): string {
  return (
    process.env.RUMAQ_PILOT_OUT_DIR ||
    path.join(homedir(), '.local', 'share', 'rumaq-gold', 'recanonicalize-products')
  )
}

function productToCanonicalInput(
  row: ExportedProductRow,
  index: number
): CanonicalizationInputItem {
  return {
    extractionItemId: row.productId,
    tileNo: index + 1,
    rawName: row.name,
    rawBrand: row.brand,
    sizeRaw: row.sizeLabel,
    sizeValue: row.sizeValue,
    sizeUnit: row.sizeUnit,
    pack: row.packLabel,
    form: row.form,
    variant: row.variant,
    shelfPriceIdr: null,
    memberPriceIdr: null,
    promoLabels: [],
    notes: null,
  }
}

function hasFieldDiff(before: ExportedProductRow, after: CanonicalizedItemDraft): boolean {
  return (
    before.brand !== after.brand ||
    before.name !== after.name ||
    before.variant !== after.variant ||
    before.sizeValue !== after.sizeValue ||
    before.sizeUnit !== after.sizeUnit ||
    before.packCount !== after.packCount ||
    before.sizeLabel !== after.sizeLabel ||
    before.packLabel !== after.packLabel ||
    before.form !== after.form
  )
}

function renderDiffMarkdown(diff: RecanonicalizeDiffFile): string {
  const lines: string[] = []
  lines.push('# Product Re-Canonicalization Diff (`OD1=A`)')
  lines.push('')
  lines.push(`- **Generated:** \`${diff.generatedAt}\``)
  lines.push(`- **Total Products:** ${diff.totalProducts}`)
  lines.push(`- **Changed:** ${diff.changedCount}`)
  lines.push(
    `- **Multi-Size Bundles Flagged (skipped from auto-apply):** ${diff.multiSizeFlaggedCount}`
  )
  lines.push('')
  lines.push('| Product ID | Version | Apply? | Multi-Size? | Before | After |')
  lines.push('| --- | ---: | :---: | :---: | --- | --- |')
  for (const entry of diff.entries) {
    const beforeDesc = [
      entry.before.brand,
      entry.before.name,
      entry.before.sizeLabel,
      entry.before.packLabel,
      entry.before.variant,
      entry.before.form,
    ]
      .filter(Boolean)
      .join(' · ')
    const afterDesc = [
      entry.after.brand,
      entry.after.name,
      entry.after.sizeLabel,
      entry.after.packLabel,
      entry.after.variant,
      entry.after.form,
    ]
      .filter(Boolean)
      .join(' · ')
    lines.push(
      `| \`${entry.productId}\` | ${entry.expectedVersion} | ${entry.applyRecommended ? 'yes' : 'no'} | ${entry.isMultiSizeBundle ? `yes (${entry.suggestedSplitCount})` : 'no'} | ${beforeDesc.replaceAll('|', '\\|')} | ${afterDesc.replaceAll('|', '\\|')} |`
    )
  }
  return `${lines.join('\n')}\n`
}

export interface PlanRecanonicalizationOptions {
  inputPath?: string
  outDir: string
  dryRun?: boolean
  confirmPaid?: boolean
  maxCalls?: number
  maxSpendUsd?: number
  batchSize?: number
  canonicalizationProvider?: CanonicalizationProvider
  apiKey?: string
  budgetGuard?: BudgetGuard
  now?: () => Date
  log?: (line: string) => void
}

export interface PlanRecanonicalizationResult {
  dryRun: boolean
  totalProducts: number
  plannedBatches: number
  diff?: RecanonicalizeDiffFile
  jsonPath?: string
  mdPath?: string
  budget: BudgetSummary
}

/**
 * Generates an owner-reviewable before/after re-canonicalization diff (`OD1=A`).
 * Defaults to `--dry-run` (0 paid calls). Requires `confirmPaid: true` for LLM calls.
 */
export async function planProductRecanonicalization(
  options: PlanRecanonicalizationOptions
): Promise<PlanRecanonicalizationResult> {
  const dryRun = options.dryRun ?? true
  const confirmPaid = options.confirmPaid ?? false
  const maxCalls = options.maxCalls ?? DEFAULT_RECANON_MAX_CALLS
  const maxSpendUsd = options.maxSpendUsd ?? DEFAULT_RECANON_MAX_SPEND_USD
  const batchSize = options.batchSize ?? DEFAULT_RECANON_BATCH_SIZE
  const now = options.now ?? (() => new Date())
  const log = options.log ?? (() => {})

  if (!dryRun && !confirmPaid) {
    throw new RecanonicalizeConfirmPaidRequiredError()
  }
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 50) {
    throw new RangeError(`batchSize must be an integer in 1..50, got ${batchSize}`)
  }

  const budgetGuard = options.budgetGuard ?? createBudgetGuard({ maxCalls, maxSpendUsd })

  if (!options.inputPath) {
    if (!dryRun) {
      throw new Error('--input=<path> is required when running --plan --confirm-paid')
    }
    log(
      `[v2-recanonicalize-products] dry-run mode=plan input=not_provided maxCalls=${maxCalls} maxSpendUsd=$${maxSpendUsd.toFixed(2)} spend=$0.000000`
    )
    return {
      dryRun: true,
      totalProducts: 0,
      plannedBatches: 0,
      budget: budgetGuard.summary(),
    }
  }

  const { parsed } = readAndValidateJson(
    options.inputPath,
    exportedProductsFileSchema,
    'exported products JSON'
  )
  const plannedBatches = Math.ceil(parsed.products.length / batchSize)

  if (dryRun) {
    log(
      `[v2-recanonicalize-products] dry-run mode=plan products=${parsed.products.length} plannedBatches=${plannedBatches} batchSize=${batchSize} maxCalls=${maxCalls} maxSpendUsd=$${maxSpendUsd.toFixed(2)} spend=$0.000000`
    )
    return {
      dryRun: true,
      totalProducts: parsed.products.length,
      plannedBatches,
      budget: budgetGuard.summary(),
    }
  }

  const provider =
    options.canonicalizationProvider ?? createCanonicalizationProvider({ apiKey: options.apiKey })
  const draftById = new Map<string, CanonicalizedItemDraft>()

  for (let offset = 0; offset < parsed.products.length; offset += batchSize) {
    const slice = parsed.products.slice(offset, offset + batchSize)
    budgetGuard.assertCanSpend()
    const res = await provider.canonicalizeBatch({
      items: slice.map((row, idx) => productToCanonicalInput(row, offset + idx)),
      promptVersion: CANONICALIZATION_PROMPT_VERSION,
      thinkingLevel: 'low',
    })
    budgetGuard.record(res.usage)
    for (const draft of res.items) {
      draftById.set(draft.extractionItemId, draft)
    }
  }

  const entries: RecanonicalizeDiffEntry[] = parsed.products.map((row) => {
    const draft = draftById.get(row.productId)
    if (!draft) {
      throw new Error(`Canonicalizer response missing productId ${row.productId}`)
    }
    const changed = hasFieldDiff(row, draft)
    const applyRecommended = changed && !draft.isMultiSizeBundle
    return {
      productId: row.productId,
      expectedVersion: row.version,
      changed,
      applyRecommended,
      isMultiSizeBundle: draft.isMultiSizeBundle,
      suggestedSplitCount: draft.suggestedSplitSkus.length,
      notes: draft.notes,
      before: {
        brand: row.brand,
        name: row.name,
        variant: row.variant,
        sizeValue: row.sizeValue,
        sizeUnit: row.sizeUnit,
        packCount: row.packCount,
        sizeLabel: row.sizeLabel,
        packLabel: row.packLabel,
        form: row.form,
      },
      after: {
        brand: draft.brand,
        name: draft.name,
        variant: draft.variant,
        sizeValue: draft.sizeValue,
        sizeUnit: draft.sizeUnit,
        packCount: draft.packCount,
        sizeLabel: draft.sizeLabel,
        packLabel: draft.packLabel,
        form: draft.form,
      },
    }
  })

  const diff: RecanonicalizeDiffFile = {
    schemaVersion: 1,
    generatedAt: now().toISOString(),
    totalProducts: entries.length,
    changedCount: entries.filter((e) => e.changed).length,
    multiSizeFlaggedCount: entries.filter((e) => e.isMultiSizeBundle).length,
    entries,
  }

  mkdirSync(options.outDir, { recursive: true })
  const jsonPath = path.join(options.outDir, 'recanonicalize-diff.json')
  const mdPath = path.join(options.outDir, 'recanonicalize-diff.md')
  writeFileAtomicSync(jsonPath, `${JSON.stringify(diff, null, 2)}\n`)
  writeFileAtomicSync(mdPath, renderDiffMarkdown(diff))

  const budget = budgetGuard.summary()
  log(
    `[v2-recanonicalize-products] plan ok products=${diff.totalProducts} changed=${diff.changedCount} multiSizeFlagged=${diff.multiSizeFlaggedCount} spend=$${budget.spendUsd.toFixed(6)} json=${jsonPath}`
  )
  return {
    dryRun: false,
    totalProducts: diff.totalProducts,
    plannedBatches,
    diff,
    jsonPath,
    mdPath,
    budget,
  }
}

export interface ApplyRecanonicalizationOptions {
  diffPath: string
  baseUrl: string
  adminToken?: string
  adminCookie?: string
  dryRun?: boolean
  fetchFn?: typeof fetch
  log?: (line: string) => void
}

export interface ApplyRecanonicalizationResult {
  dryRun: boolean
  considered: number
  applied: number
  skipped: number
  failed: Array<{ productId: string; status: number; message: string }>
}

/**
 * Applies an owner-reviewed diff JSON via `PATCH /api/admin/products/:productId`
 * (never writes PostgreSQL directly; 0 LLM calls).
 */
export async function applyProductRecanonicalization(
  options: ApplyRecanonicalizationOptions
): Promise<ApplyRecanonicalizationResult> {
  const dryRun = options.dryRun ?? false
  const log = options.log ?? (() => {})
  const fetchFn = options.fetchFn ?? fetch
  const baseUrl = options.baseUrl.replace(/\/+$/, '')
  const origin = new URL(baseUrl).origin

  const { parsed: diff } = readAndValidateJson(
    options.diffPath,
    recanonicalizeDiffFileSchema,
    'recanonicalize diff JSON'
  )

  let applied = 0
  let skipped = 0
  const failed: Array<{ productId: string; status: number; message: string }> = []

  for (const entry of diff.entries) {
    if (!entry.applyRecommended) {
      skipped += 1
      continue
    }

    const patchBody = {
      expectedVersion: entry.expectedVersion,
      ...entry.after,
    }

    if (dryRun) {
      log(
        `[v2-recanonicalize-products] dry-run PATCH ${baseUrl}/api/admin/products/${entry.productId} expectedVersion=${entry.expectedVersion}`
      )
      applied += 1
      continue
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Origin: origin,
    }
    if (options.adminToken?.trim()) {
      headers.Authorization = `Bearer ${options.adminToken.trim()}`
    }
    if (options.adminCookie?.trim()) {
      headers.Cookie = options.adminCookie.trim()
    }

    const res = await fetchFn(`${baseUrl}/api/admin/products/${entry.productId}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify(patchBody),
    })

    if (!res.ok) {
      const errText = await res.text().catch(() => '')
      const message = errText.slice(0, 300) || `HTTP ${res.status}`
      failed.push({
        productId: entry.productId,
        status: res.status,
        message,
      })
      if (failed.length <= 5) {
        log(
          `[v2-recanonicalize-products] failed productId=${entry.productId} status=${res.status} message=${message}`
        )
      }
      if (res.status === 401 || res.status === 403) {
        log(
          `[v2-recanonicalize-products] auth required (HTTP ${res.status}): export RUMAQ_ADMIN_COOKIE='__Host-rumaq_v2_session=<value>' from a signed-in admin browser session on ${origin}`
        )
        break
      }
      continue
    }
    applied += 1
  }

  log(
    `[v2-recanonicalize-products] apply ${dryRun ? 'dry-run ' : ''}considered=${diff.entries.length} applied=${applied} skipped=${skipped} failed=${failed.length}`
  )
  return {
    dryRun,
    considered: diff.entries.length,
    applied,
    skipped,
    failed,
  }
}

export function recanonicalizeUsageText(): string {
  return [
    'Usage: scripts/v2-recanonicalize-products.sh [options]',
    '',
    'OD1=A Product Re-Canonicalization Plan/Diff & Audited Admin PATCH Helper',
    '(Never writes PostgreSQL directly; applies via PATCH /api/admin/products/:productId)',
    '',
    'Modes:',
    '  --plan                  Generate reviewable JSON/MD diff (default: --dry-run unless --confirm-paid)',
    '  --apply                 Apply reviewed diff JSON via PATCH /api/admin/products/:productId (0 LLM calls)',
    '',
    'Safety / Options:',
    '  --dry-run               Preview plan or PATCH requests without LLM spend or HTTP mutations (DEFAULT for --plan)',
    '  --confirm-paid          Permit paid Canonicalizer LLM calls in --plan mode',
    '  --input=<path>          Exported products JSON for --plan',
    '  --diff=<path>           Reviewed recanonicalize-diff.json for --apply',
    '  --out-dir=<dir>         Off-git directory for diff JSON/MD outputs',
    '  --base-url=<url>        Admin API base URL for --apply (default: ${RUMAQ_API_URL:-http://127.0.0.1:8787})',
    `  --max-calls=<n>         Hard AI call cap in --plan (default: ${DEFAULT_RECANON_MAX_CALLS})`,
    `  --max-spend-usd=<n>     Hard USD cap in --plan (default: ${DEFAULT_RECANON_MAX_SPEND_USD.toFixed(2)})`,
    `  --batch-size=<n>        Batch size 1..50 (default: ${DEFAULT_RECANON_BATCH_SIZE})`,
    '  -h, --help              Show this help text',
    '',
    'Refused:',
    '  --publish / --publish=* Hard-refused (exit 2).',
  ].join('\n')
}

export async function runRecanonicalizeProductsCli(
  argv: readonly string[],
  io: {
    stdout?: (msg: string) => void
    stderr?: (msg: string) => void
    canonicalizationProvider?: CanonicalizationProvider
    fetchFn?: typeof fetch
    apiKey?: string
    adminToken?: string
    adminCookie?: string
  } = {}
): Promise<number> {
  const stdout = io.stdout ?? ((msg: string) => process.stdout.write(msg))
  const stderr = io.stderr ?? ((msg: string) => process.stderr.write(msg))

  let mode: 'plan' | 'apply' | null = null
  let dryRunFlag = false
  let confirmPaidFlag = false
  let inputPath: string | undefined
  let diffPath: string | undefined
  let outDir = defaultOutDir()
  let baseUrl = process.env.RUMAQ_API_URL || 'http://127.0.0.1:8787'
  let maxCalls = DEFAULT_RECANON_MAX_CALLS
  let maxSpendUsd = DEFAULT_RECANON_MAX_SPEND_USD
  let batchSize = DEFAULT_RECANON_BATCH_SIZE

  for (const arg of argv) {
    if (arg === '-h' || arg === '--help') {
      stdout(`${recanonicalizeUsageText()}\n`)
      return 0
    }
    if (arg === '--publish' || arg.startsWith('--publish=')) {
      stderr('[v2-recanonicalize-products] refused: --publish is forbidden\n')
      return 2
    }
    if (arg === '--plan') {
      if (mode === 'apply') {
        stderr('[v2-recanonicalize-products] cannot combine --plan and --apply\n')
        return 2
      }
      mode = 'plan'
      continue
    }
    if (arg === '--apply') {
      if (mode === 'plan') {
        stderr('[v2-recanonicalize-products] cannot combine --plan and --apply\n')
        return 2
      }
      mode = 'apply'
      continue
    }
    if (arg === '--dry-run') {
      dryRunFlag = true
      continue
    }
    if (arg === '--confirm-paid') {
      confirmPaidFlag = true
      continue
    }
    if (arg.startsWith('--input=')) {
      inputPath = arg.slice('--input='.length).trim()
      if (!inputPath) {
        stderr('[v2-recanonicalize-products] --input requires a non-empty value\n')
        return 2
      }
      continue
    }
    if (arg.startsWith('--diff=')) {
      diffPath = arg.slice('--diff='.length).trim()
      if (!diffPath) {
        stderr('[v2-recanonicalize-products] --diff requires a non-empty value\n')
        return 2
      }
      continue
    }
    if (arg.startsWith('--out-dir=')) {
      outDir = arg.slice('--out-dir='.length).trim()
      if (!outDir) {
        stderr('[v2-recanonicalize-products] --out-dir requires a non-empty value\n')
        return 2
      }
      continue
    }
    if (arg.startsWith('--base-url=')) {
      baseUrl = arg.slice('--base-url='.length).trim()
      if (!baseUrl) {
        stderr('[v2-recanonicalize-products] --base-url requires a non-empty value\n')
        return 2
      }
      continue
    }
    if (arg.startsWith('--max-calls=')) {
      const raw = arg.slice('--max-calls='.length)
      if (!/^\d+$/.test(raw)) {
        stderr('[v2-recanonicalize-products] invalid --max-calls\n')
        return 2
      }
      maxCalls = Number(raw)
      continue
    }
    if (arg.startsWith('--max-spend-usd=')) {
      const val = Number(arg.slice('--max-spend-usd='.length))
      if (!Number.isFinite(val) || val < 0) {
        stderr('[v2-recanonicalize-products] invalid --max-spend-usd\n')
        return 2
      }
      maxSpendUsd = val
      continue
    }
    if (arg.startsWith('--batch-size=')) {
      const raw = arg.slice('--batch-size='.length)
      if (!/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > 50) {
        stderr('[v2-recanonicalize-products] invalid --batch-size (expected 1..50)\n')
        return 2
      }
      batchSize = Number(raw)
      continue
    }
    stderr(`[v2-recanonicalize-products] unknown flag or argument: ${arg}\n`)
    return 2
  }

  if (dryRunFlag && confirmPaidFlag) {
    stderr('[v2-recanonicalize-products] cannot combine --dry-run and --confirm-paid\n')
    return 2
  }

  const effectiveMode = mode ?? 'plan'
  if (effectiveMode === 'apply') {
    if (confirmPaidFlag) {
      stderr('[v2-recanonicalize-products] --confirm-paid is only for --plan, not --apply\n')
      return 2
    }
    if (!diffPath) {
      stderr('[v2-recanonicalize-products] --apply requires --diff=<path>\n')
      return 2
    }
    try {
      const result = await applyProductRecanonicalization({
        diffPath,
        baseUrl,
        dryRun: dryRunFlag,
        adminToken: io.adminToken ?? process.env.RUMAQ_ADMIN_TOKEN,
        adminCookie: io.adminCookie ?? process.env.RUMAQ_ADMIN_COOKIE,
        fetchFn: io.fetchFn,
        log: (line) => stdout(`${line}\n`),
      })
      return result.failed.length > 0 ? 1 : 0
    } catch (error) {
      stderr(
        `[v2-recanonicalize-products] apply failed: ${error instanceof Error ? error.message : String(error)}\n`
      )
      return 1
    }
  }

  const dryRun = !confirmPaidFlag
  const apiKey = io.apiKey ?? process.env.GEMINI_API_KEY
  try {
    await planProductRecanonicalization({
      inputPath,
      outDir,
      dryRun,
      confirmPaid: confirmPaidFlag,
      maxCalls,
      maxSpendUsd,
      batchSize,
      canonicalizationProvider: io.canonicalizationProvider,
      apiKey,
      log: (line) => stdout(`${line}\n`),
    })
    return 0
  } catch (error) {
    if (error instanceof RecanonicalizeConfirmPaidRequiredError) {
      stderr(`${error.message}\n`)
      return error.exitCode
    }
    const hint =
      error instanceof GoogleAiProviderError && error.code === 'MISSING_API_KEY'
        ? ' (set GEMINI_API_KEY in your shell environment)'
        : ''
    stderr(
      `[v2-recanonicalize-products] plan failed: ${error instanceof Error ? error.message : String(error)}${hint}\n`
    )
    return 1
  }
}

if (import.meta.main) {
  const code = await runRecanonicalizeProductsCli(process.argv.slice(2))
  process.exit(code)
}
