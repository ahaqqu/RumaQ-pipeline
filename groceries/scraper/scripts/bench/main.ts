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

import { DECISION_MODEL } from '../../src/categorize/decision.js'
import {
  createOpenRouterClient,
  resolveOpenRouterKey,
  type ChatClient,
  type EmbeddingsClient,
} from '../../src/util/openrouter.js'
import { parseCommand, USAGE, type Command, type RunCommand } from './args.js'
import {
  planDecisionTasks,
  runDecision,
  DECISION_TIMEOUT_MS,
  type DecisionRecord,
  type FetchLike,
} from './decision.js'
import {
  DECISION_GOLD_FILE,
  DECISION_NAMES_FILE,
  DECISION_SAMPLES_DIR,
  DECISION_VERSION_FILE,
  decisionReportFile,
  decisionSamplesFile,
  decisionSupersededDir,
  generateDecisionSamples,
  loadDecisionSamples,
  loadNotesFile,
  loadProbeFile,
  type DecisionSamples,
} from './decision-samples.js'
import {
  assertDecisionAppendable,
  listDecisionRuns,
  listSupersededDecisionRuns,
  writeDecisionRun,
  type DecisionAppendableTarget,
} from './decision-store.js'
import { buildDecisionReport } from './decision-report.js'
import { renderDecisionReport } from './decision-report-render.js'
import {
  runVerifier,
  VERIFIER_COST_LIMIT_USD,
  VERIFIER_PROBE_CALLS,
  type VerifierRun,
} from './verifier.js'
import {
  generateVerifierSamples,
  loadVerifierProbes,
  loadVerifierSamples,
  verifierReportFile,
  verifierSamplesFile,
  VERIFIER_SAMPLES_DIR,
  VERIFIER_VERSION_FILE,
} from './verifier-samples.js'
import {
  priceAnchoringProbeFile,
  probeArmSummaries,
  probeConclusion,
  projectProbeCost,
  runPriceAnchoringProbe,
  writePriceAnchoringProbe,
} from './verifier-probe.js'
import { PRICE_ANCHORING_PROBE, selectPriceAnchoringPairs } from './verifier-variants.js'
import {
  assertVerifierAppendable,
  listVerifierRuns,
  verifierCommittedSpend,
  writeVerifierRun,
} from './verifier-store.js'
import { loadVerifierLabels } from './verifier-labels.js'
import { loadVerifierReport } from './verifier-report.js'
import { renderVerifierReport } from './verifier-report-render.js'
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
  type AppendableTarget,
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
  /**
   * Injected decision transport/clock: CLI tests never touch the network. The
   * verifier's decider arm reuses the same transport (same decisions endpoint).
   */
  decisionFetch?: FetchLike
  decisionClock?: () => number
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
  printDecisionStatus(root, stdout)
  printVerifierStatus(root, stdout)
  stdout('No network call; no key read.')
}

/**
 * Decision samples + run inventory. A checkout before the decision samples were
 * generated prints `missing` instead of failing, so the vision/embedding store
 * remains usable on its own; once committed, every hash, the documented draw and
 * the gold labels are verified here with no key and no network.
 */
function printDecisionStatus(root: string, stdout: (line: string) => void): void {
  const versionPath = decisionSamplesFile(root, DECISION_VERSION_FILE)
  if (!existsSync(versionPath)) {
    stdout(
      `decision samples: missing under ${DECISION_SAMPLES_DIR}/ — generate the draw with ` +
        './scripts/bench.sh samples --task decision --version 1'
    )
    return
  }
  const samples = loadDecisionSamples(root)
  stdout(
    `decision samples: v${samples.version} (seed ${samples.draw.seed}, taxonomy ` +
      `${samples.taxonomy.version})`
  )
  stdout(
    `  ${DECISION_NAMES_FILE.padEnd(23)} ${samples.names.length} drawn names from ${samples.draw.source}`
  )
  stdout(
    `  ${DECISION_GOLD_FILE.padEnd(23)} ${samples.gold.items.length} labelled items ` +
      `(+${samples.gold.excluded.length} excluded: taxonomy ambiguity)`
  )
  stdout('  integrity: ok — 2 file hashes match version.json; the documented draw reproduces')
  const accepted = samples.probes.filter((probe) => probe.accepted).length
  stdout(
    `  probes                   ${accepted}/${samples.probes.length} model id(s) accepted by the ` +
      'decisions endpoint'
  )
  const runs = listDecisionRuns(root)
  const archived = listSupersededDecisionRuns(root)
  const models = runs.map((run) => run.model)
  stdout(
    `  decision ${String(runs.length).padStart(2)} run(s)${models.length ? `: ${models.join(', ')}` : ''}`
  )
  const superseded = runs.filter(
    (run) =>
      run.samples.version !== samples.version || run.samples.manifestHash !== samples.manifestHash
  ).length
  if (superseded > 0) {
    // History, not the current sample: the report prints these rows marked, and
    // a new run is refused until they are archived and every arm re-run.
    stdout(
      `             ${superseded} superseded (samples v${runs[0]?.samples.version} / taxonomy ` +
        `${runs[0]?.taxonomy.version}; the committed samples are v${samples.version} / ` +
        `${samples.taxonomy.version})`
    )
  }
  if (archived.length > 0) {
    const versions = [...new Set(archived.map((entry) => entry.run.samples.version))].sort()
    stdout(
      `             ${archived.length} archived superseded run(s) under ` +
        `${relative(root, decisionSupersededDir(root))}/ (samples v${versions.join(', v')})`
    )
  }
  const report = decisionReportFile(root)
  if (!existsSync(report)) {
    stdout(
      `decision report: ${relative(root, report)} (missing — run ./scripts/bench.sh report --task decision)`
    )
  } else {
    const markdown = readFileSync(report, 'utf8')
    const expected = [
      ...runs.map((run) => `runs/${run.modelSlug}.json`),
      ...archived.map((entry) => entry.file),
    ]
    const missing = expected.filter((file) => !markdown.includes(file))
    stdout(
      `decision report: ${relative(root, report)} (${
        missing.length > 0 ? 'STALE — run ./scripts/bench.sh report --task decision' : 'up to date'
      })`
    )
  }
}

/**
 * Verifier samples + run inventory. A checkout before the queue was frozen
 * prints `missing` instead of failing; once committed, the pairs hash, the
 * manifest counts and the frozen split are verified here with no key and no
 * network. The zero-label counts are printed because they are the report's
 * hard caveat, not a detail.
 */
function printVerifierStatus(root: string, stdout: (line: string) => void): void {
  const versionPath = verifierSamplesFile(root, VERIFIER_VERSION_FILE)
  if (!existsSync(versionPath)) {
    stdout(
      `verifier samples: missing under ${relative(root, path.join(root, VERIFIER_SAMPLES_DIR))}/ — ` +
        'freeze the queue with ./scripts/bench.sh samples --task verifier --version 1 ' +
        '--source <d1-query-output.json>'
    )
    return
  }
  const samples = loadVerifierSamples(root)
  stdout(
    `verifier samples: v${samples.version} (${samples.counts.pairs} pending pairs, snapshot ` +
      `${samples.source.snapshotDate}, created ${samples.created})`
  )
  stdout(
    `  pairs                    ${samples.counts.identityPairs} identity + ` +
      `${samples.counts.selfPairs} self-pair controls · ${Object.entries(samples.counts.byReason)
        .map(([reason, count]) => `${reason} ${count}`)
        .join(', ')}`
  )
  stdout(
    `  labels                   ${samples.source.decided} decided row(s) · ` +
      `${samples.source.aiVerdicts} model-produced verdict(s), not labels`
  )
  const labels = loadVerifierLabels(root, samples)
  stdout(
    `  owner labels             ${
      labels === null
        ? 'none committed (needs labels first)'
        : `${labels.labels.length} in ${labels.file}`
    }`
  )
  stdout('  integrity: ok — pairs.json matches version.json; the manifest counts reproduce')
  const probes = loadVerifierProbes(root)
  const questionProbes = probes.filter((probe) => probe.type === 'question-shape').length
  const variantProbes = probes.length - questionProbes
  stdout(
    `  probes                   ${probes.length} committed probe(s)` +
      (variantProbes > 0 ? `: ${questionProbes} question-shape, ${variantProbes} variant` : '')
  )
  const runs = listVerifierRuns(root)
  const models = runs.map((run) => `${run.arm} (${run.model})`)
  stdout(
    `  verifier ${String(runs.length).padStart(2)} run(s)${models.length ? `: ${models.join(', ')}` : ''}`
  )
  const report = verifierReportFile(root)
  if (!existsSync(report)) {
    stdout(
      `verifier report: ${relative(root, report)} (missing — run ./scripts/bench.sh report ` +
        '--task verifier)'
    )
  } else {
    const markdown = readFileSync(report, 'utf8')
    const expected = runs.map((run) => `runs/${run.modelSlug}.json`)
    if (labels !== null) expected.push(labels.file)
    const missing = expected.filter((file) => !markdown.includes(file))
    stdout(
      `verifier report: ${relative(root, report)} (${
        missing.length > 0 ? 'STALE — run ./scripts/bench.sh report --task verifier' : 'up to date'
      })`
    )
  }
}

function decisionGoldMap(samples: DecisionSamples): Map<string, string> {
  return new Map(samples.gold.items.map((item) => [item.sourceEntryId, item.expected]))
}

function dryRunDecision(
  root: string,
  cmd: RunCommand,
  samples: DecisionSamples,
  target: DecisionAppendableTarget,
  stdout: (line: string) => void
): void {
  const tasks = planDecisionTasks(samples.names, samples.gold.items)
  const goldOnly = tasks.filter((task) => !task.sets.includes('sample')).length
  stdout(`plan: decision · ${cmd.model}`)
  stdout(
    `samples: v${samples.version} · seed ${samples.draw.seed} · taxonomy ${samples.taxonomy.version}`
  )
  if (target.supersededStoreVersion !== null) {
    stdout(
      `store: committed runs are samples v${target.supersededStoreVersion}, superseded by ` +
        `v${samples.version} — a write is refused until they are archived ` +
        '(git rm benchmarks/decisions/runs/*.json) and every arm is re-run at the current version'
    )
  }
  stdout(
    `names: ${samples.names.length} sampled + ${samples.gold.items.length} gold = ` +
      `${tasks.length} distinct calls (${goldOnly} gold-only)`
  )
  stdout(
    `output: ${relative(root, target.filePath)} ` +
      `(${target.overwritten ? 'exists; --force would overwrite it' : 'new'})`
  )
  stdout(
    `calls: ${tasks.length} (one attempt each, ${DECISION_TIMEOUT_MS} ms timeout) · ` +
      `${samples.probes.filter((probe) => probe.accepted).length} probe-accepted arm(s) available`
  )
  stdout('dry run: no network, no key read, nothing written.')
}

function decisionSummary(
  run: {
    records: DecisionRecord[]
    totals: {
      answered: number
      calls: number
      sampleAnswered: number
      goldAnswered: number
      usage: { cost: number; costMissing: number }
      latencyMs: { p50: number | null }
      resolvedModels: string[]
    }
  },
  samples: DecisionSamples
): string[] {
  const gold = decisionGoldMap(samples)
  const correct = run.records.filter(
    (record) =>
      record.ok && record.sets.includes('gold') && record.choice === gold.get(record.sourceEntryId)
  ).length
  return [
    `calls ${run.totals.answered}/${run.totals.calls} ok · sample ${run.totals.sampleAnswered}/${samples.names.length} · ` +
      `gold ${run.totals.goldAnswered}/${samples.gold.items.length} (${correct} correct)`,
    costLine(run.totals),
    `resolved: ${run.totals.resolvedModels.length > 0 ? run.totals.resolvedModels.join(', ') : '—'}`,
  ]
}

async function runDecisionCommand(cmd: RunCommand, deps: CliDeps): Promise<number> {
  const stdout = deps.stdout ?? ((line: string) => process.stdout.write(`${line}\n`))
  const stderr = deps.stderr ?? ((line: string) => process.stderr.write(`${line}\n`))
  const samples = loadDecisionSamples(deps.root)
  // The guard runs before any model work: a refusal costs zero calls.
  const target = assertDecisionAppendable(deps.root, cmd.model, samples, cmd.force, {
    dryRun: cmd.dryRun,
  })
  if (cmd.dryRun) {
    dryRunDecision(deps.root, cmd, samples, target, stdout)
    return 0
  }
  if (target.overwritten) {
    stderr(
      `warning: overwriting ${relative(deps.root, target.filePath)} — a run at samples ` +
        `v${target.previousSamplesVersion ?? '?'} is being replaced; the old bytes survive only ` +
        'in git history.'
    )
  }
  const hasKey = deps.hasKey ?? (() => resolveOpenRouterKey() !== undefined)
  if (deps.decisionFetch === undefined && !hasKey()) {
    throw new BenchError(
      'OPEN_ROUTER_KEY is not set in this shell; the run would spend credit and cannot call. ' +
        'Export the key in the caller environment (never via .env) or use --dry-run.'
    )
  }
  const apiKey = deps.decisionFetch !== undefined ? 'injected' : (resolveOpenRouterKey() ?? '')
  if (apiKey.length === 0) {
    throw new BenchError('OPEN_ROUTER_KEY resolved empty; refusing to send unauthenticated calls')
  }
  const tasks = planDecisionTasks(samples.names, samples.gold.items)
  stdout(
    `run: decision · ${cmd.model} · samples v${samples.version} · ` +
      `${tasks.length} call(s) (${samples.names.length} sampled + ${samples.gold.items.length} gold)`
  )
  stdout('spend: one attempt per call, no retries')
  const run = await runDecision({
    samples,
    model: cmd.model,
    apiKey,
    ...(deps.decisionFetch ? { fetch: deps.decisionFetch } : {}),
    ...(deps.decisionClock ? { clock: deps.decisionClock } : {}),
    ...(deps.now ? { now: deps.now } : {}),
    onRecord: (record, done, total) => {
      if (done % 50 === 0 || done === total) {
        stdout(`… ${done}/${total} calls recorded`)
      }
    },
  })
  const written = writeDecisionRun(deps.root, run)
  for (const line of decisionSummary(run, samples)) stdout(line)
  stdout(`run: wrote ${relative(deps.root, written)}`)
  stdout('next: ./scripts/bench.sh report --task decision')
  return 0
}

function verifierSummary(run: VerifierRun): string[] {
  const totals = run.totals
  const latency = totals.latencyMs
  return [
    `calls ${totals.answered}/${totals.calls} ok · verdicts yes ${totals.verdicts.yes} / ` +
      `no ${totals.verdicts.no} / unresolved ${totals.verdicts.unresolved}`,
    `identity ${totals.identity.yes}/${totals.identity.no}/${totals.identity.unresolved} of ` +
      `${totals.identity.total} · self-pair ${totals.self.yes}/${totals.self.no}/` +
      `${totals.self.unresolved} of ${totals.self.total}`,
    `cost $${totals.usage.cost.toFixed(6)}` +
      (totals.usage.costMissing > 0
        ? ` (${totals.usage.costMissing} answered call(s) unpriced)`
        : '') +
      ` · p50 ${latency.p50 ?? '—'} ms · p95 ${latency.p95 ?? '—'} ms`,
    `spend gate: first ${run.budget.probeCalls} priced call(s) ` +
      `$${run.budget.probeCostUsd.toFixed(6)} → projected $${run.budget.projectedCostUsd.toFixed(4)} ` +
      `for ${run.budget.plannedCalls} (prior $${run.budget.priorSpendUsd.toFixed(4)} + this arm ` +
      `≤ $${run.budget.limitUsd.toFixed(2)})`,
    `resolved: ${run.resolvedModel ?? '—'}${run.provider === null ? '' : ` via ${run.provider}`}`,
  ]
}

type VerifierTaskRun = RunCommand & { task: 'verifier' }

function isVerifierRun(cmd: RunCommand): cmd is VerifierTaskRun {
  return cmd.task === 'verifier'
}

function dryRunVerifier(
  root: string,
  cmd: VerifierTaskRun,
  samples: ReturnType<typeof loadVerifierSamples>,
  target: { filePath: string; overwritten: boolean },
  priorSpendUsd: number,
  limitUsd: number,
  stdout: (line: string) => void
): void {
  const arm = cmd.arm
  if (arm === null) throw new BenchError('internal: a verifier run reached the plan without an arm')
  stdout(`plan: verifier · ${arm} · ${cmd.model}`)
  stdout(
    `samples: v${samples.version} · ${samples.counts.pairs} frozen pairs ` +
      `(${samples.counts.identityPairs} identity + ${samples.counts.selfPairs} self-pair controls) · ` +
      `snapshot ${samples.source.snapshotDate}`
  )
  stdout(
    `labels: ${samples.source.decided} decided row(s) — the shadow measures agreement, not accuracy`
  )
  stdout(
    `output: ${relative(root, target.filePath)} ` +
      `(${target.overwritten ? 'exists; --force would overwrite it' : 'new'})`
  )
  stdout(
    `calls: ${samples.counts.pairs} (one attempt each; hard cap ${cmd.maxCalls ?? samples.counts.pairs})`
  )
  stdout(
    `spend: first ${VERIFIER_PROBE_CALLS} calls measured, then projected; committed verifier ` +
      `spend $${priorSpendUsd.toFixed(4)} + this arm must stay ≤ $${limitUsd.toFixed(2)}`
  )
  stdout('dry run: no network, no key read, nothing written.')
}

/**
 * Run one verifier arm. The order is the store's: freeze check → guard → key
 * check → calls. A refusal costs zero calls, and a spend-gate trip writes no
 * run file (the measured projection is in the error).
 */
async function runVerifierCommand(cmd: VerifierTaskRun, deps: CliDeps): Promise<number> {
  const stdout = deps.stdout ?? ((line: string) => process.stdout.write(`${line}\n`))
  const stderr = deps.stderr ?? ((line: string) => process.stderr.write(`${line}\n`))
  const arm = cmd.arm
  if (arm === null) {
    throw new BenchError(
      'internal: --task verifier parsed without an arm; the run has no transport to send'
    )
  }
  const samples = loadVerifierSamples(deps.root)
  const target = assertVerifierAppendable(deps.root, cmd.model, samples, cmd.force, {
    dryRun: cmd.dryRun,
  })
  const priorSpendUsd = verifierCommittedSpend(deps.root)
  const limitUsd = cmd.budgetUsd ?? VERIFIER_COST_LIMIT_USD
  if (cmd.dryRun) {
    dryRunVerifier(deps.root, cmd, samples, target, priorSpendUsd, limitUsd, stdout)
    return 0
  }
  if (target.overwritten) {
    stderr(
      `warning: overwriting ${relative(deps.root, target.filePath)} — a run at samples ` +
        `v${target.previousSamplesVersion ?? '?'} is being replaced; the old bytes survive only ` +
        'in git history.'
    )
  }
  const injected = arm === 'decider' ? deps.decisionFetch : deps.chatClient
  const hasKey = deps.hasKey ?? (() => resolveOpenRouterKey() !== undefined)
  if (injected === undefined && !hasKey()) {
    throw new BenchError(
      'OPEN_ROUTER_KEY is not set in this shell; the run would spend credit and cannot call. ' +
        'Export the key in the caller environment (never via .env) or use --dry-run.'
    )
  }
  const apiKey = injected !== undefined ? 'injected' : (resolveOpenRouterKey() ?? '')
  if (arm === 'decider' && apiKey.length === 0) {
    throw new BenchError('OPEN_ROUTER_KEY resolved empty; refusing to send unauthenticated calls')
  }
  stdout(
    `run: verifier · ${arm} · ${cmd.model} · samples v${samples.version} · ` +
      `${samples.counts.pairs} call(s) (${samples.counts.identityPairs} identity + ` +
      `${samples.counts.selfPairs} self-pair controls)`
  )
  stdout(
    `spend: one attempt per call, no retries; probe at ${VERIFIER_PROBE_CALLS}, budget ` +
      `$${limitUsd.toFixed(2)} including $${priorSpendUsd.toFixed(4)} already committed`
  )
  const run = await runVerifier({
    arm,
    model: cmd.model,
    samples,
    ...(arm === 'decider'
      ? { apiKey, ...(deps.decisionFetch ? { fetch: deps.decisionFetch } : {}) }
      : { ...(deps.chatClient ? { client: deps.chatClient } : { client: defaultChatClient() }) }),
    ...(deps.clock ? { clock: deps.clock } : {}),
    ...(deps.now ? { now: deps.now } : {}),
    ...(cmd.maxCalls === null ? {} : { maxCalls: cmd.maxCalls }),
    costLimitUsd: limitUsd,
    priorSpendUsd,
    onRecord: (_record, done, total) => {
      if (done % 50 === 0 || done === total) stdout(`… ${done}/${total} calls recorded`)
    },
  })
  const written = writeVerifierRun(deps.root, run)
  for (const line of verifierSummary(run)) stdout(line)
  stdout(`run: wrote ${relative(deps.root, written)}`)
  stdout('next: ./scripts/bench.sh report --task verifier')
  return 0
}

type ProbeVerifierCommand = Extract<Command, { kind: 'probe-verifier' }>

/**
 * The price-anchoring probe (issue #80). It is a probe, not a run: nothing
 * under benchmarks/verifier/runs/ changes, so the shadow report's two-arm
 * store stays intact. The order is: frozen-sample check → selection → pre-run
 * projection against the cap → existing-artifact guard → key check → calls.
 * A refused pre-run projection costs zero calls.
 */
async function runProbeVerifierCommand(cmd: ProbeVerifierCommand, deps: CliDeps): Promise<number> {
  const stdout = deps.stdout ?? ((line: string) => process.stdout.write(`${line}\n`))
  const stderr = deps.stderr ?? ((line: string) => process.stderr.write(`${line}\n`))
  const samples = loadVerifierSamples(deps.root)
  const selection = selectPriceAnchoringPairs(samples)
  const projection = projectProbeCost(selection, cmd.variants.length, listVerifierRuns(deps.root))
  const outDir = cmd.out === null ? null : path.resolve(cmd.out)
  const targetJson =
    outDir === null
      ? priceAnchoringProbeFile(deps.root)
      : path.join(outDir, PRICE_ANCHORING_PROBE.fileName)
  const overwritten = existsSync(targetJson)
  const plannedCalls = selection.pairs.length * cmd.variants.length

  stdout(`plan: verifier price-anchoring probe · ${cmd.variants.join(', ')} · ${cmd.model}`)
  stdout(
    `samples: v${samples.version} · ${samples.counts.pairs} frozen pairs · probe ${selection.counts.total} ` +
      `(${selection.counts.gappedControl} gapped + ${selection.counts.identityPair} identity + ` +
      `${selection.counts.equalPriceControl} equal-price) · seed ${selection.seed}`
  )
  stdout(`selection: ${selection.hash}`)
  stdout(
    `calls: ${plannedCalls} = ${selection.pairs.length} pair(s) × ${cmd.variants.length} variant(s); ` +
      `one attempt each, no retries`
  )
  stdout(
    `gapped controls first, so the spend gate measures the expensive replies before projecting`
  )
  if (projection.known && projection.totalUsd !== null) {
    stdout(
      `projected: $${projection.totalUsd.toFixed(4)} (${projection.basis}) — cap ` +
        `$${cmd.budgetUsd.toFixed(2)} for this probe`
    )
  } else {
    stdout(
      `projected: unknown (${projection.basis}); the in-run gate measures the first ` +
        `${VERIFIER_PROBE_CALLS} calls`
    )
  }
  stdout(
    `output: ${relative(deps.root, targetJson)} ` +
      `(${overwritten ? 'exists; --force would overwrite it' : 'new'})`
  )
  if (cmd.dryRun) {
    stdout('dry run: no network, no key read, nothing written.')
    return 0
  }
  if (projection.known && projection.totalUsd !== null && projection.totalUsd > cmd.budgetUsd) {
    throw new BenchError(
      `verifier probe: the pre-run projection for ${plannedCalls} call(s) is ` +
        `$${projection.totalUsd.toFixed(4)} (${projection.basis}), above the ` +
        `$${cmd.budgetUsd.toFixed(2)} cap. No call made and nothing written; raise --budget-usd ` +
        'deliberately or lower the sample.'
    )
  }
  if (overwritten && !cmd.force) {
    throw new BenchError(
      `refusing to overwrite ${relative(deps.root, targetJson)}; the probe artifact is evidence. ` +
        'Pass --force to re-measure it deliberately.'
    )
  }
  const injected = deps.chatClient
  const hasKey = deps.hasKey ?? (() => resolveOpenRouterKey() !== undefined)
  if (injected === undefined && !hasKey()) {
    throw new BenchError(
      'OPEN_ROUTER_KEY is not set in this shell; the probe would spend credit and cannot call. ' +
        'Export the key in the caller environment (never via .env) or use --dry-run.'
    )
  }
  // Printed once more immediately before the first paid call: the number this
  // run is authorised against, on the same measured basis as the dry run.
  stdout(
    `spend: one attempt per call; hard cap $${cmd.budgetUsd.toFixed(2)} (this probe only)` +
      (projection.known && projection.totalUsd !== null
        ? ` · pre-run projection $${projection.totalUsd.toFixed(4)}`
        : ' · pre-run projection unknown (in-run gate only)')
  )
  const artifact = await runPriceAnchoringProbe({
    samples,
    selection,
    variants: cmd.variants,
    model: cmd.model,
    client: injected ?? defaultChatClient(),
    costLimitUsd: cmd.budgetUsd,
    ...(projection.known ? { priorCostUsd: projection.costById } : {}),
    ...(deps.clock ? { clock: deps.clock } : {}),
    ...(deps.now ? { now: deps.now } : {}),
    onRecord: (_variant, _record, done, total) => {
      if (done % 20 === 0 || done === total) stdout(`… ${done}/${total} calls recorded`)
    },
    log: () => {},
  })
  const written = writePriceAnchoringProbe(deps.root, artifact, outDir ?? undefined)
  stdout(
    `measured: $${artifact.spend.measuredUsd.toFixed(6)} over ${artifact.spend.calls} call(s) ` +
      `(gate: first ${artifact.spend.probeCalls} priced call(s) at $${artifact.spend.probeCostUsd.toFixed(6)} ` +
      `→ projected $${artifact.spend.projectedCostUsd.toFixed(4)} at call ${artifact.spend.projectedAtCall})`
  )
  for (const arm of probeArmSummaries(artifact)) {
    stdout(
      `arm ${arm.variant}: gapped ${arm.gappedYes}/${arm.gappedTotal} YES · ` +
        `identity ${arm.identityYes}/${arm.identityTotal} YES · ` +
        `equal-price ${arm.equalYes}/${arm.equalTotal} YES · ` +
        `cost $${arm.costUsd.toFixed(6)} · ${arm.answered}/${arm.calls} answered` +
        (arm.completed ? '' : ' · PARTIAL')
    )
  }
  const conclusion = probeConclusion(artifact)
  if (conclusion !== null) {
    stdout(`conclusion: ${conclusion.headline}`)
  } else {
    stdout('conclusion: no cross-variant conclusion (partial probe or missing arm)')
  }
  stdout(
    `probe: wrote ${relative(deps.root, written.json)} + ${relative(deps.root, written.markdown)}`
  )
  if (!artifact.complete) {
    stderr(
      `bench: probe incomplete — ${artifact.stopReason ?? 'an arm stopped early'}. The partial ` +
        'artifact is committed as evidence; the missing comparisons are listed in the note.'
    )
    return 1
  }
  return 0
}

type SampleTaskRun = RunCommand & { task: Task }

function dryRun(
  root: string,
  cmd: SampleTaskRun,
  samples: Samples,
  target: AppendableTarget,
  stdout: (line: string) => void
): void {
  const plan = planCounts(cmd.task, samples)
  stdout(`plan: ${cmd.task} · ${cmd.model}`)
  stdout(`samples: v${samples.version}`)
  if (cmd.task === 'vision') {
    const pages = verifyVisionPages(root, cmd.pagesDir, samples.pages)
    stdout(
      `pages: ${pages.pages}/${samples.counts.visionPages} verified · ${mib(pages.bytes)} · ` +
        `${pages.source}/`
    )
  }
  stdout(`reasoning: ${reasoningLabel(cmd.reasoning ?? undefined)}`)
  stdout(
    `output: ${relative(root, target.filePath)} ` +
      `(${target.overwritten ? 'exists; --force would overwrite it' : 'new'})`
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

function isDecisionRun(cmd: RunCommand): cmd is RunCommand & { task: 'decision' } {
  return cmd.task === 'decision'
}

/**
 * The store helper takes the two sample-backed tasks only; a decision command
 * has already returned by the time this is called, and this keeps that
 * narrowing explicit instead of casting at each call site.
 */
function sampleTaskRun(cmd: RunCommand): SampleTaskRun {
  if (cmd.task === 'decision' || cmd.task === 'verifier') {
    throw new BenchError(`internal: a ${cmd.task} run reached the vision/embedding path`)
  }
  return { ...cmd, task: cmd.task }
}

async function runCommand(cmd: RunCommand, deps: CliDeps): Promise<number> {
  if (isDecisionRun(cmd)) return await runDecisionCommand(cmd, deps)
  if (isVerifierRun(cmd)) return await runVerifierCommand(cmd, deps)
  const sampleCmd = sampleTaskRun(cmd)
  const stdout = deps.stdout ?? ((line: string) => process.stdout.write(`${line}\n`))
  const stderr = deps.stderr ?? ((line: string) => process.stderr.write(`${line}\n`))
  const samples = loadSamples(deps.root)
  const reasoning = sampleCmd.reasoning ?? undefined
  // Build the guard BEFORE any model work; a refusal costs zero calls.
  const target = assertAppendable(
    deps.root,
    sampleCmd.task,
    sampleCmd.model,
    samples,
    sampleCmd.force,
    {
      dryRun: sampleCmd.dryRun,
      ...(reasoning === undefined ? {} : { reasoning }),
    }
  )
  if (sampleCmd.dryRun) {
    dryRun(deps.root, sampleCmd, samples, target, stdout)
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

  const plan = planCounts(sampleCmd.task, samples)
  const hasKey = deps.hasKey ?? (() => resolveOpenRouterKey() !== undefined)
  const injectedClient = sampleCmd.task === 'vision' ? deps.chatClient : deps.embeddingsClient
  if (injectedClient === undefined && !hasKey()) {
    throw new BenchError(
      'OPEN_ROUTER_KEY is not set in this shell; the run would spend credit and cannot call. ' +
        'Export the key in the caller environment (never via .env) or use --dry-run.'
    )
  }
  stdout(
    `run: ${sampleCmd.task} · ${sampleCmd.model} · reasoning ${reasoningLabel(reasoning)} · ` +
      `samples v${samples.version} · ${plan.calls} call(s)`
  )
  stdout(`spend: ${plan.calls} bounded call(s), no retries; ${plan.detail}`)

  let written: string
  if (sampleCmd.task === 'vision') {
    const run = await runVision({
      root: deps.root,
      model: sampleCmd.model,
      pagesDir: sampleCmd.pagesDir,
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
      model: sampleCmd.model,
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
      case 'probe-verifier':
        return await runProbeVerifierCommand(command, deps)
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
      case 'report-decision': {
        const report = buildDecisionReport({
          root: deps.root,
          baseline: command.baseline[0] ?? null,
          defaultModel: DECISION_MODEL,
        })
        const markdown = renderDecisionReport(report)
        if (command.out === '-') {
          stdout(markdown.trimEnd())
          return 0
        }
        const out = command.out === null ? decisionReportFile(deps.root) : path.resolve(command.out)
        writeTextAtomic(out, markdown)
        stdout(`report: wrote ${relative(deps.root, out)}`)
        return 0
      }
      case 'report-verifier': {
        if (command.baseline.length > 0) {
          throw new UsageError(
            '--baseline does not apply to --task verifier: the report compares both arms'
          )
        }
        const samples = loadVerifierSamples(deps.root)
        const report = loadVerifierReport(deps.root, samples, loadVerifierProbes(deps.root), {
          labels: command.labels,
        })
        const markdown = renderVerifierReport(report)
        if (command.out === '-') {
          stdout(markdown.trimEnd())
          return 0
        }
        const out = command.out === null ? verifierReportFile(deps.root) : path.resolve(command.out)
        writeTextAtomic(out, markdown)
        stdout(`report: wrote ${relative(deps.root, out)}`)
        return 0
      }
      case 'samples-verifier': {
        const generated = generateVerifierSamples({
          root: deps.root,
          version: command.version,
          sourcePath: path.resolve(command.source),
          created: (deps.now?.() ?? new Date()).toISOString(),
          outDir: path.resolve(command.out),
        })
        stdout(
          `samples: wrote verifier v${generated.version} to ${path.resolve(command.out)} — ` +
            `${generated.counts.identityPairs} identity + ${generated.counts.selfPairs} self-pair ` +
            `controls (${generated.counts.pairs} frozen pending pairs)`
        )
        for (const file of generated.files) {
          stdout(
            `  ${file.fileName.padEnd(24)} ${String(file.bytes).padStart(8)} bytes  ${file.sha256}`
          )
        }
        stdout(
          'next: commit the samples; run both arms once at this version, then report --task verifier'
        )
        return 0
      }
      case 'samples-decision': {
        const probes =
          command.probes === null ? undefined : loadProbeFile(path.resolve(command.probes))
        const notes =
          command.notes === null ? undefined : loadNotesFile(path.resolve(command.notes))
        const generated = generateDecisionSamples({
          root: deps.root,
          version: command.version,
          seed: command.seed,
          source: command.source,
          outDir: path.resolve(command.out),
          force: command.force,
          ...(probes === undefined ? {} : { probes }),
          ...(notes === undefined ? {} : { notes }),
          ...(deps.now ? { created: deps.now().toISOString() } : {}),
        })
        stdout(
          `samples: wrote decision v${generated.version} to ${path.resolve(command.out)} — ` +
            `${generated.counts.names} names over ${Object.keys(generated.strata).length} strata, ` +
            `${generated.counts.goldItems} gold items (+${generated.counts.goldExcluded} excluded)`
        )
        for (const file of generated.files) {
          stdout(
            `  ${file.fileName.padEnd(24)} ${String(file.bytes).padStart(8)} bytes  ${file.sha256}`
          )
        }
        stdout(
          'next: commit the samples; a run is one call set per model, then report --task decision'
        )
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
