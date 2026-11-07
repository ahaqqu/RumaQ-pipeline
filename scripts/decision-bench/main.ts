// Decision bench — measure Jev against the Perplexity decider arms on the
// pipeline's REAL categorization task.
//
//   scripts/decision-bench.sh dry-run --names <file>          # plan + payload, 0 calls
//   scripts/decision-bench.sh run     --names <file>          # live calls, bounded
//   scripts/decision-bench.sh report  --run <dir>             # re-render, 0 calls
//
// The question is imported from the production taxonomy (kategoriQuestion()),
// not retyped. `run` reads OPEN_ROUTER_KEY from the environment when — and only
// when — it makes a call, and never prints it. Every attempt is metered against
// --max-calls before it is sent (retries included); a failed call is one JSONL
// row and the run continues.
import { createHash } from 'node:crypto'
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'

import { buildPayload, parseNames } from './payload.js'
import { buildReport, formatUsd, renderMarkdown } from './report.js'
import {
  createBudget,
  DECISIONS_URL,
  DEFAULT_CONCURRENCY,
  DEFAULT_RETRIES,
  runBench,
} from './runner.js'
import { DEFAULT_ARMS, type Arm, type BenchMeta, type CallRecord } from './types.js'

const DEFAULT_RUN_ROOT = '.decision-bench'
const DEFAULT_LIMIT = 0
const DEFAULT_MAX_CALLS_MULTIPLIER = 2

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

function flagString(args: Args, name: string): string | undefined {
  const value = args.flags.get(name)
  return typeof value === 'string' ? value : undefined
}

function flagNumber(args: Args, name: string, fallback: number): number {
  const value = args.flags.get(name)
  if (typeof value !== 'string') return fallback
  const parsed = Number.parseInt(value, 10)
  return Number.isFinite(parsed) ? parsed : fallback
}

function flagBool(args: Args, name: string): boolean {
  return args.flags.get(name) === true
}

function fail(message: string, code = 1): never {
  process.stderr.write(`decision-bench: ${message}\n`)
  process.exit(code)
}

function usage(): string {
  return [
    'Usage:',
    '  decision-bench.sh dry-run --names <file> [--limit N] [--models a,b,c]',
    '  decision-bench.sh run     --names <file> [--limit N] [--models a,b,c]',
    '                            [--concurrency 4] [--max-calls N] [--run-dir DIR]',
    '                            [--retries 2] [--timeout-ms 30000] [--verbose]',
    '  decision-bench.sh report  --run <run-dir>',
    '',
    'The names file is one product name per line; an optional first line holds the count.',
    'Live runs need OPEN_ROUTER_KEY in the environment (never written to disk by this tool).',
  ].join('\n')
}

function timestampSlug(date: Date): string {
  return date.toISOString().replace(/[:.]/g, '-')
}

function resolveArms(raw: string | undefined): Arm[] {
  if (!raw) return [...DEFAULT_ARMS]
  const arms: Arm[] = []
  for (const token of raw
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean)) {
    const known = DEFAULT_ARMS.find((arm) => arm.id === token || arm.model === token)
    if (known) {
      if (!arms.some((arm) => arm.id === known.id)) arms.push(known)
      continue
    }
    const id = token
      .replace(/[^a-zA-Z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .toLowerCase()
    if (!id) fail(`cannot derive an arm id from model "${token}"`, 2)
    if (!arms.some((arm) => arm.id === id)) arms.push({ id, label: token, model: token })
  }
  if (arms.length === 0) fail('--models selected no arms', 2)
  return arms
}

interface LoadedNames {
  names: string[]
  filePath: string
  sha256: string
  declaredCount: number | null
  warnings: string[]
}

function loadNames(args: Args): LoadedNames {
  const filePath = flagString(args, 'names')
  if (!filePath) fail('--names <file> is required (one product name per line)', 2)
  if (!existsSync(filePath)) fail(`names file not found: ${filePath}`, 2)
  const bytes = readFileSync(filePath)
  const parsed = parseNames(bytes.toString('utf8'))
  const limit = flagNumber(args, 'limit', DEFAULT_LIMIT)
  const names = limit > 0 ? parsed.names.slice(0, limit) : parsed.names
  if (names.length === 0) fail(`names file has no product names: ${filePath}`, 2)
  return {
    names,
    filePath,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    declaredCount: parsed.declaredCount,
    warnings: parsed.warnings,
  }
}

function readMeta(runDir: string): BenchMeta | null {
  const metaPath = path.join(runDir, 'meta.json')
  if (!existsSync(metaPath)) return null
  try {
    return JSON.parse(readFileSync(metaPath, 'utf8')) as BenchMeta
  } catch {
    return null
  }
}

function readRecords(jsonlPath: string): CallRecord[] {
  const text = readFileSync(jsonlPath, 'utf8')
  const records: CallRecord[] = []
  let skipped = 0
  for (const line of text.split('\n')) {
    if (line.trim().length === 0) continue
    try {
      records.push(JSON.parse(line) as CallRecord)
    } catch {
      skipped += 1
    }
  }
  if (records.length === 0) fail(`no usable records in ${jsonlPath}`, 1)
  if (skipped > 0)
    process.stderr.write(`decision-bench: skipped ${skipped} malformed JSONL line(s)\n`)
  return records
}

function writeReportArtifacts(
  runDir: string,
  records: readonly CallRecord[],
  meta: BenchMeta | null,
  generatedAt: string
): ReturnType<typeof buildReport> {
  const report = buildReport({ records, meta, runDir, generatedAt })
  writeFileSync(path.join(runDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`)
  writeFileSync(path.join(runDir, 'summary.md'), `${renderMarkdown(report)}\n`)
  return report
}

function printReport(report: ReturnType<typeof buildReport>): void {
  process.stdout.write(`${renderMarkdown(report)}\n`)
  process.stdout.write('\n')
  process.stdout.write(
    `Run cost: ${formatUsd(report.totalCostUsd)} measured (usage.cost) for ` +
      `${report.totalAnswered}/${report.totalCalls} answered calls.\n`
  )
}

function cmdDryRun(args: Args): void {
  const loaded = loadNames(args)
  const arms = resolveArms(flagString(args, 'models'))
  for (const warning of loaded.warnings) process.stderr.write(`decision-bench: ${warning}\n`)
  const firstName = loaded.names[0]!
  const payload = buildPayload(firstName, arms[0]!.model)
  const planCalls = loaded.names.length * arms.length
  process.stdout.write(
    [
      `Names: ${loaded.names.length} from ${loaded.filePath} (sha256 ${loaded.sha256.slice(0, 12)}…)`,
      `Arms: ${arms.map((arm) => `${arm.id}=${arm.model}`).join(', ')}`,
      `Plan: ${planCalls} calls (${loaded.names.length} names × ${arms.length} arms)`,
      `Endpoint: ${DECISIONS_URL}`,
      `Sample payload (${arms[0]!.id}, ${firstName}):`,
      JSON.stringify(payload, null, 2),
      'Dry run: 0 calls made.',
    ].join('\n') + '\n'
  )
}

async function cmdRun(args: Args): Promise<void> {
  const loaded = loadNames(args)
  const arms = resolveArms(flagString(args, 'models'))
  for (const warning of loaded.warnings) process.stderr.write(`decision-bench: ${warning}\n`)
  const apiKey = process.env.OPEN_ROUTER_KEY
  if (!apiKey) {
    fail('OPEN_ROUTER_KEY is not set — source the owner env file (never commit it) and retry', 2)
  }

  const planCalls = loaded.names.length * arms.length
  const maxCalls = flagNumber(
    args,
    'max-calls',
    Math.max(100, planCalls * DEFAULT_MAX_CALLS_MULTIPLIER)
  )
  if (maxCalls < planCalls) {
    fail(`--max-calls ${maxCalls} is below the plan (${planCalls} calls)`, 2)
  }
  const concurrency = Math.max(1, flagNumber(args, 'concurrency', DEFAULT_CONCURRENCY))
  const retries = Math.max(0, flagNumber(args, 'retries', DEFAULT_RETRIES))
  const timeoutMs = Math.max(1_000, flagNumber(args, 'timeout-ms', 30_000))
  const verbose = flagBool(args, 'verbose')

  const runDir =
    flagString(args, 'run-dir') ?? path.join(DEFAULT_RUN_ROOT, `run-${timestampSlug(new Date())}`)
  mkdirSync(runDir, { recursive: true })
  const jsonlPath = path.join(runDir, 'calls.jsonl')
  if (existsSync(jsonlPath) && readFileSync(jsonlPath, 'utf8').trim().length > 0) {
    fail(
      `run dir already holds evidence in ${jsonlPath} — pick a new --run-dir or delete it (nothing was overwritten)`,
      2
    )
  }
  // Keep the exact input sample next to the evidence so the run is reproducible
  // and self-contained (a /tmp sample does not survive a reboot).
  const namesCopy = path.join(runDir, 'names.txt')
  if (path.resolve(loaded.filePath) !== path.resolve(namesCopy)) {
    copyFileSync(loaded.filePath, namesCopy)
  }
  writeFileSync(jsonlPath, '')
  const metaPath = path.join(runDir, 'meta.json')

  const startedAt = new Date().toISOString()
  const meta: BenchMeta = {
    startedAt,
    finishedAt: null,
    namesFile: loaded.filePath,
    namesSha256: loaded.sha256,
    namesTotal: loaded.names.length,
    namesUnique: new Set(loaded.names).size,
    declaredCount: loaded.declaredCount,
    warnings: loaded.warnings,
    arms,
    concurrency,
    retries,
    maxCalls,
    endpoint: DECISIONS_URL,
    command: process.argv.slice(2).join(' '),
  }
  writeFileSync(metaPath, `${JSON.stringify(meta, null, 2)}\n`)

  process.stdout.write(
    [
      `Decision bench: ${loaded.names.length} names × ${arms.length} arms = ${planCalls} calls`,
      `Arms: ${arms.map((arm) => `${arm.id}=${arm.model}`).join(', ')}`,
      `Concurrency ${concurrency}, retries ${retries}, call cap ${maxCalls}, endpoint ${DECISIONS_URL}`,
      `Run dir: ${runDir}`,
    ].join('\n') + '\n'
  )

  const budget = createBudget(maxCalls)
  let seen = 0
  const records = await runBench({
    arms,
    names: loaded.names,
    apiKey,
    concurrency,
    retries,
    timeoutMs,
    budget,
    onRecord: (record) => {
      appendFileSync(jsonlPath, `${JSON.stringify(record)}\n`)
      seen += 1
      if (verbose) {
        process.stdout.write(
          `${seen}/${planCalls} ${record.arm} ${record.name} → ` +
            (record.ok
              ? `${record.choice} (${record.confidence?.toFixed(3)}) ${record.latency_ms} ms`
              : `FAILED ${record.failure ?? 'unknown'}`) +
            '\n'
        )
      } else if (seen % 50 === 0) {
        process.stdout.write(`… ${seen}/${planCalls} calls recorded\n`)
      }
    },
  })

  meta.finishedAt = new Date().toISOString()
  writeFileSync(metaPath, `${JSON.stringify(meta, null, 2)}\n`)

  const report = writeReportArtifacts(runDir, records, meta, new Date().toISOString())
  printReport(report)
  process.stdout.write(
    `JSONL: ${jsonlPath}\nMarkdown: ${path.join(runDir, 'summary.md')}\n` +
      `JSON: ${path.join(runDir, 'report.json')}\n`
  )
}

function cmdReport(args: Args): void {
  const runDir = flagString(args, 'run')
  if (!runDir) fail('--run <run-dir> is required', 2)
  const jsonlPath = path.join(runDir, 'calls.jsonl')
  if (!existsSync(jsonlPath)) fail(`no calls.jsonl in ${runDir}`, 2)
  const records = readRecords(jsonlPath)
  const report = writeReportArtifacts(runDir, records, readMeta(runDir), new Date().toISOString())
  printReport(report)
  process.stdout.write(`Markdown: ${path.join(runDir, 'summary.md')}\n`)
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  switch (args.command) {
    case 'run':
      await cmdRun(args)
      return
    case 'dry-run':
    case 'dry_run':
      cmdDryRun(args)
      return
    case 'report':
      cmdReport(args)
      return
    case 'help':
    case '--help':
    case '-h':
      process.stdout.write(`${usage()}\n`)
      return
    default:
      fail(`unknown command "${args.command}"\n\n${usage()}`, 2)
  }
}

main().catch((error: unknown) => {
  fail(error instanceof Error ? error.message : String(error))
})
