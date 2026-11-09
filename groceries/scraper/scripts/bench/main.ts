// `scripts/bench.sh` — CLI for the append-only vision/embedding benchmark.
//
//   run      one bounded model run (writes one run file; refuses overwrite and
//            refuses to mix samples versions)
//   report   offline Markdown from the committed run files
//   status   samples + run-store inventory; no key, no network
//   samples  maintainer path: rebuild the frozen samples from a catalog snapshot
//
// Every flag is parsed by args.ts before anything else happens. `run --dry-run`
// loads the samples and prints the planned call count, but builds no client,
// reads no key and makes no request. A live run reads OPEN_ROUTER_KEY from the
// caller's environment lazily through the production client and never prints it.

import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

import {
  createOpenRouterClient,
  resolveOpenRouterKey,
  type ChatClient,
  type ChatReasoning,
  type EmbeddingsClient,
} from '../../src/util/openrouter.js'
import { parseCommand, USAGE } from './args.js'
import { EMBEDDING_BATCH_SIZE, planTexts, plannedBatchCount, runEmbedding } from './embedding.js'
import { buildReport, renderReport } from './report.js'
import { generateSamples } from './samples.js'
import {
  assertAppendable,
  BenchError,
  listRuns,
  loadSamples,
  reasoningLabel,
  reasoningOf,
  reportFile,
  UsageError,
  writeRun,
  writeTextAtomic,
} from './store.js'
import type { EmbeddingRun, Samples, Task, VisionRun } from './types.js'
import { runVision, verifyVisionPages, VISION_ATTEMPTS_PER_PAGE } from './vision.js'

export interface CliDeps {
  /** Repo root: `benchmarks/` lives here. */
  root: string
  stdout?: (line: string) => void
  stderr?: (line: string) => void
  /** Injected clients make the CLI testable without a key or a network. */
  chatClient?: ChatClient
  embeddingsClient?: EmbeddingsClient
  /** Injected clocks for deterministic tests. */
  now?: () => Date
  clock?: () => number
  /** Key probe override; defaults to the production resolver. */
  hasKey?: () => boolean
}

function defaultChatClient(): ChatClient {
  return createOpenRouterClient({ retries: 0 })
}

function defaultEmbeddingsClient(): EmbeddingsClient {
  return createOpenRouterClient({ retries: 0 })
}

function relative(root: string, filePath: string): string {
  const rel = path.relative(root, filePath)
  return rel.startsWith('..') ? filePath : rel
}

function mib(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`
}

function planCounts(task: Task, samples: Samples): { calls: number; detail: string } {
  if (task === 'vision') {
    return {
      calls: samples.pages.length * VISION_ATTEMPTS_PER_PAGE,
      detail: `${samples.pages.length} pages × ${VISION_ATTEMPTS_PER_PAGE} attempt`,
    }
  }
  const texts = planTexts(
    samples.items.map((item) => item.text),
    samples.entries.map((entry) => entry.name)
  ).length
  return {
    calls: plannedBatchCount(texts),
    detail:
      `${samples.items.length} items + ${samples.entries.length} entries = ${texts} distinct texts, ` +
      `batches of ≤${EMBEDDING_BATCH_SIZE}`,
  }
}

function printStatus(root: string, stdout: (line: string) => void): void {
  const samples = loadSamples(root)
  stdout(`bench samples: v${samples.version} (created ${samples.created})`)
  stdout(`  vision-pages.json        ${samples.counts.visionPages} pages`)
  stdout(
    `  embedding-items.json     ${samples.counts.embeddingItems} items ` +
      `(${samples.counts.embeddingHardItems} hard)`
  )
  stdout(`  embedding-entries.json   ${samples.counts.embeddingEntries} entries`)
  stdout('  integrity: ok — all 3 file hashes match version.json')
  // The page bytes are part of the sample: status proves a fresh clone has
  // them, offline. This reads ~19 MB and no network.
  const pages = verifyVisionPages(root, null, samples.pages)
  stdout(
    `  vision pages             ${pages.pages}/${samples.counts.visionPages} verified · ` +
      `${mib(pages.bytes)} · ${pages.source}/`
  )
  stdout('runs:')
  const runFiles: string[] = []
  for (const task of ['vision', 'embedding'] as const) {
    const runs = listRuns(root, task)
    // The run identity, not just the model: the same model at two reasoning
    // settings is two runs, and the inventory must not read as a duplicate.
    const models = runs.map((run) => {
      const label = reasoningLabel(reasoningOf(run))
      return label === 'default' ? run.model : `${run.model} [reasoning ${label}]`
    })
    stdout(
      `  ${task.padEnd(9)} ${runs.length} run(s)${models.length ? `: ${models.join(', ')}` : ''}`
    )
    for (const run of runs) runFiles.push(`${task}/${run.modelSlug}.json`)
  }
  const report = reportFile(root)
  if (!existsSync(report)) {
    stdout('report: benchmarks/report.md (missing)')
  } else {
    // Content check, not mtimes: after a fresh checkout every file shares one
    // timestamp, so mtime staleness would be noise. A report is up to date when
    // every committed run file is listed in it.
    const markdown = readFileSync(report, 'utf8')
    const missing = runFiles.filter((file) => !markdown.includes(file))
    stdout(
      `report: benchmarks/report.md (${
        missing.length > 0 ? 'STALE — run ./scripts/bench.sh report' : 'up to date'
      })`
    )
  }
  stdout('No network call; no key read.')
}

function dryRun(
  root: string,
  task: Task,
  model: string,
  samples: Samples,
  target: string,
  overwritten: boolean,
  pagesDir: string | null,
  stdout: (line: string) => void,
  reasoning?: ChatReasoning
): void {
  const plan = planCounts(task, samples)
  stdout(`plan: ${task} · ${model}`)
  stdout(`samples: v${samples.version}`)
  if (task === 'vision') {
    const pages = verifyVisionPages(root, pagesDir, samples.pages)
    stdout(
      `pages: ${pages.pages}/${samples.counts.visionPages} verified · ${mib(pages.bytes)} · ` +
        `${pages.source}/`
    )
  }
  stdout(`reasoning: ${reasoningLabel(reasoning)}`)
  stdout(
    `output: ${relative(root, target)} ` +
      `(${overwritten ? 'exists; --force would overwrite it' : 'new'})`
  )
  stdout(plan.detail)
  stdout(`calls: ${plan.calls} (no retries)`)
  stdout('dry run: no network, no key read, nothing written.')
}

function costLine(totals: {
  usage: { cost: number; costMissing: number }
  latencyMs: { p50: number | null }
}): string {
  return (
    `cost $${totals.usage.cost.toFixed(6)}` +
    (totals.usage.costMissing > 0 ? ` (${totals.usage.costMissing} call(s) unpriced)` : '') +
    ` · p50 ${totals.latencyMs.p50 ?? '—'} ms`
  )
}

function visionSummary(run: VisionRun): string[] {
  const { totals } = run
  return [
    `pages ${totals.pagesOk}/${totals.pages} ok · rows ${totals.validRows} valid of ` +
      `${totals.parsedRows} · rejects ` +
      `${Object.values(totals.rejects).reduce((sum, value) => sum + value, 0)}` +
      ` (banner ${totals.bannerRows}) · invalid JSON ${totals.invalidJson}`,
    costLine(totals),
  ]
}

function embeddingSummary(run: EmbeddingRun): string[] {
  const { totals } = run
  return [
    `batches ${totals.batches}/${totals.batches} ok · recall@1 ` +
      `${(totals.recallAt1 * 100).toFixed(1)}% (${totals.correct}/${totals.items}) · hard ` +
      `${(totals.hardRecallAt1 * 100).toFixed(1)}% (${totals.hardCorrect}/${totals.hardItems})`,
    costLine(totals),
  ]
}

async function runCommand(
  cmd: Extract<ReturnType<typeof parseCommand>, { kind: 'run' }>,
  deps: CliDeps
): Promise<number> {
  const stdout = deps.stdout ?? ((line: string) => process.stdout.write(`${line}\n`))
  const stderr = deps.stderr ?? ((line: string) => process.stderr.write(`${line}\n`))
  const samples = loadSamples(deps.root)
  const reasoning = cmd.reasoning ?? undefined
  // Build the guard BEFORE any model work; a refusal costs zero calls.
  const target = assertAppendable(deps.root, cmd.task, cmd.model, samples, cmd.force, {
    dryRun: cmd.dryRun,
    ...(reasoning === undefined ? {} : { reasoning }),
  })
  if (cmd.dryRun) {
    dryRun(
      deps.root,
      cmd.task,
      cmd.model,
      samples,
      target.filePath,
      target.overwritten,
      cmd.task === 'vision' ? cmd.pagesDir : null,
      stdout,
      reasoning
    )
    return 0
  }
  // The one destructive path in the store. It must SAY SO: an append-only store
  // whose only overwrite is silent lets an operator replace committed evidence
  // without noticing. stderr keeps stdout parseable.
  if (target.overwritten) {
    stderr(
      `warning: overwriting ${relative(deps.root, target.filePath)} — a run at samples ` +
        `v${target.previousSamplesVersion ?? '?'} is being replaced; the old bytes survive only ` +
        'in git history.'
    )
  }

  const plan = planCounts(cmd.task, samples)
  const hasKey = deps.hasKey ?? (() => resolveOpenRouterKey() !== undefined)
  const injectedClient = cmd.task === 'vision' ? deps.chatClient : deps.embeddingsClient
  if (injectedClient === undefined && !hasKey()) {
    throw new BenchError(
      'OPEN_ROUTER_KEY is not set in this shell; the run would spend credit and cannot call. ' +
        'Export the key in the caller environment (never via .env) or use --dry-run.'
    )
  }
  stdout(
    `run: ${cmd.task} · ${cmd.model} · reasoning ${reasoningLabel(reasoning)} · ` +
      `samples v${samples.version} · ${plan.calls} call(s)`
  )
  stdout(`spend: ${plan.calls} bounded call(s), no retries; ${plan.detail}`)

  let written: string
  if (cmd.task === 'vision') {
    const run = await runVision({
      root: deps.root,
      model: cmd.model,
      pagesDir: cmd.pagesDir,
      client: deps.chatClient ?? defaultChatClient(),
      ...(reasoning === undefined ? {} : { reasoning }),
      ...(deps.now ? { now: deps.now } : {}),
      ...(deps.clock ? { clock: deps.clock } : {}),
    })
    written = writeRun(deps.root, run)
    for (const line of visionSummary(run)) stdout(line)
  } else {
    const run = await runEmbedding({
      root: deps.root,
      model: cmd.model,
      client: deps.embeddingsClient ?? defaultEmbeddingsClient(),
      ...(deps.now ? { now: deps.now } : {}),
      ...(deps.clock ? { clock: deps.clock } : {}),
    })
    written = writeRun(deps.root, run)
    for (const line of embeddingSummary(run)) stdout(line)
  }
  stdout(`run: wrote ${relative(deps.root, written)}`)
  stdout('next: ./scripts/bench.sh report')
  return 0
}

/** Dispatch one CLI invocation; returns the process exit code. */
export async function runCli(argv: readonly string[], deps: CliDeps): Promise<number> {
  const stdout = deps.stdout ?? ((line: string) => process.stdout.write(`${line}\n`))
  const stderr = deps.stderr ?? ((line: string) => process.stderr.write(`${line}\n`))
  let command: ReturnType<typeof parseCommand>
  try {
    command = parseCommand(argv)
  } catch (error) {
    if (error instanceof UsageError) {
      stderr(`bench: ${error.message}`)
      stderr('')
      stderr(USAGE.trimEnd())
      return 2
    }
    throw error
  }

  try {
    switch (command.kind) {
      case 'help':
        stdout(USAGE.trimEnd())
        return 0
      case 'status':
        printStatus(deps.root, stdout)
        return 0
      case 'report': {
        const report = buildReport({ root: deps.root, baselineIds: command.baseline })
        const markdown = renderReport(report)
        if (command.out === '-') {
          stdout(markdown.trimEnd())
          return 0
        }
        const out = command.out === null ? reportFile(deps.root) : path.resolve(command.out)
        writeTextAtomic(out, markdown)
        stdout(`report: wrote ${relative(deps.root, out)}`)
        return 0
      }
      case 'samples': {
        const generated = generateSamples({
          outDir: path.resolve(command.out),
          version: command.version,
          catalogPath: path.resolve(command.catalog),
          canonicalPath: path.resolve(command.canonical),
          pagesDir: path.resolve(command.pagesDir),
          ...(deps.now ? { now: deps.now } : {}),
        })
        stdout(
          `samples: wrote v${generated.version} to ${path.resolve(command.out)} — ` +
            `${generated.counts.visionPages} pages, ${generated.counts.embeddingItems} items ` +
            `(${generated.counts.embeddingHardItems} hard), ` +
            `${generated.counts.embeddingEntries} entries`
        )
        for (const file of generated.files) {
          stdout(
            `  ${file.fileName.padEnd(24)} ${String(file.bytes).padStart(8)} bytes  ${file.sha256}`
          )
        }
        stdout('next: commit the samples; archive the previous run set per benchmarks/README.md')
        return 0
      }
      case 'run':
        return await runCommand(command, deps)
    }
  } catch (error) {
    if (error instanceof UsageError) {
      stderr(`bench: ${error.message}`)
      return 2
    }
    if (error instanceof BenchError) {
      stderr(`bench: ${error.message}`)
      return 1
    }
    throw error
  }
}

/** Entry point used by scripts/bench.sh. */
export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  const root = process.cwd()
  let code: number
  try {
    code = await runCli(argv, { root })
  } catch (error) {
    process.stderr.write(
      `bench: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`
    )
    code = 1
  }
  process.exitCode = code
}
