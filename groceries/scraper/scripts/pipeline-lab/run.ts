// `runLab` — the programmatic core of the pipeline lab (issue #161).
//
// This is a COMPOSITION over the real pipeline: it imports `runPipeline`, the
// real config loader and the real clients, and adds only the lab's fences:
//
//   - a fresh state dir under the run's own out dir (never an operator path),
//   - `dryRun: true` passed unconditionally (there is no publish switch),
//   - the guarded `publishFetch` (synthetic 503 for the canonical-index GET,
//     a loud refusal for anything else),
//   - a shared call budget over the four injected AI clients,
//   - the optional candidate OCR prompt via `PipelineOptions.ocrPrompt`,
//   - the artifact write (`run.json`, `payload.json`, `run.log`, `summary.md`).
//
// The tests drive this function with the same fakes the pipeline suite uses,
// so no model call is ever made offline. main.ts is the only caller in
// production, and it reads the exported OPEN_ROUTER_KEY (never .env).

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, writeFileSync } from 'node:fs'
import { copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { Cause, Effect, Exit } from 'effect'

import { createDecisionClient, type DecisionClient } from '../../src/categorize/decision.js'
import { loadConfig } from '../../src/config.js'
import { OCR_PROMPT_HASH, OCR_PROMPT_ID } from '../../src/ocr/vision.js'
import { PipelineFailure, runPipeline, type PipelineStatus } from '../../src/pipeline.js'
import type { BrowserLauncher } from '../../src/fetch/browser.js'
import type { FetchLike } from '../../src/publish/client.js'
import type { renderPdfPages } from '../../src/util/pdf.js'
import { createOpenRouterClient, type ChatClient } from '../../src/util/openrouter.js'
import type { EmbeddingClient } from '../../src/match/embedding.js'
import type { LogFn } from '../../src/util/log.js'

import { DEFAULT_MAX_CALLS, type LabModelOverrides } from './args.js'
import {
  CallBudget,
  createPublishGuard,
  wrapChatClient,
  wrapDecisionClient,
  wrapEmbeddingClient,
} from './guards.js'
import {
  buildRunJson,
  renderSummary,
  type LabFailureSnapshot,
  type LabPayloadSnapshot,
  type LabPromptSnapshot,
  type LabRunJson,
  type LabSeedSnapshot,
} from './report.js'
import { assertSafeLabState, prepareLabPaths, seedState } from './seed.js'

/**
 * The lab's ingest endpoint: a reserved `.invalid` host (RFC 2606), so even a
 * bug that tried to send would fail DNS locally. The placeholder secret is not
 * a credential — no real ingest config is read, and the publish guard answers
 * every call before the transport sees it.
 */
export const LAB_INGEST_URL = 'https://pipeline-lab.invalid/api/internal/ingest/prices'
const LAB_INGEST_SECRET = 'pipeline-lab-not-a-secret'

/** Which env var each `--*-model` flag pins (loadConfig reads them at call time). */
export const MODEL_ENV_VARS: Record<keyof LabModelOverrides, string> = {
  ocr: 'OCR_MODEL',
  verifier: 'OCR_VERIFIER_MODEL',
  embedding: 'EMBEDDING_MODEL',
  decision: 'DECISION_MODEL',
}

/** The candidate prompt, already read by main.ts (text + provenance). */
export interface LabPromptOverride {
  text: string
  /** The path as the operator passed it (recorded verbatim). */
  file: string
  /** `sha256:<full hex>` of the file bytes. */
  sha256: string
}

/** Test seams: the same structural clients the pipeline suite injects. */
export interface LabClientOverrides {
  ocr?: ChatClient
  verify?: ChatClient
  embed?: EmbeddingClient
  decision?: DecisionClient
}

export interface LabRunOptions {
  outDir: string
  /** Repo root, for the production-state guard and the commit stamp. */
  repoRoot: string
  stores?: string[]
  seedFrom?: string
  label?: string
  promptOverride?: LabPromptOverride | null
  models?: LabModelOverrides
  maxCalls?: number
  /** OPEN_ROUTER_KEY value from the exported environment (never logged). */
  apiKey?: string
  clients?: LabClientOverrides
  fetch?: FetchLike
  launcher?: BrowserLauncher
  renderPdf?: typeof renderPdfPages
  sleep?: (ms: number) => Promise<void>
  now?: () => Date
  /** Additional log sink (the CLI tees run.log to stdout). */
  logSink?: (line: string) => void
  /** Commit stamp override (tests pin it; default `git rev-parse HEAD`). */
  commitOverride?: string | null
}

export interface LabRunResult {
  outDir: string
  stateDir: string
  runJson: LabRunJson
  exitCode: 0 | 1 | 2
  summary: string
}

function createLabLog(file: string, sink?: (line: string) => void): LogFn {
  return (message: string) => {
    const line = `${new Date().toISOString()} ${message}`
    // Synchronous append: a lab run writes hundreds of lines, and a crash mid
    // run must leave the log up to the crash, not a buffered prefix.
    appendFileSync(file, `${line}\n`, 'utf8')
    sink?.(line)
  }
}

function sha256Text(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

function promptSnapshot(override: LabPromptOverride | null | undefined): LabPromptSnapshot {
  if (!override) {
    return {
      id: OCR_PROMPT_ID,
      hash: OCR_PROMPT_HASH,
      overrideFile: null,
      overrideSha256: null,
    }
  }
  return {
    id: 'lab-candidate',
    // Same truncated identity production uses, so the two are comparable.
    hash: `sha256:${sha256Text(override.text).slice(0, 16)}`,
    overrideFile: override.file,
    overrideSha256: override.sha256,
  }
}

function applyStorePlaceholder(text: string, storeSlug: string): string {
  // The plan's one template variable, optional: no placeholder means the same
  // candidate text runs for every store (a shared prompt experiment).
  return text.includes('{{store}}') ? text.replaceAll('{{store}}', storeSlug) : text
}

function resolveCommit(repoRoot: string, override: string | null | undefined): string | null {
  if (override !== undefined) return override
  try {
    const commit = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    return commit || null
  } catch {
    return null
  }
}

async function readStatus(stateDir: string): Promise<PipelineStatus | null> {
  try {
    return JSON.parse(await readFile(path.join(stateDir, 'status.json'), 'utf8')) as PipelineStatus
  } catch {
    return null
  }
}

/**
 * Apply `--*-model` overrides to the environment for the duration of `body`.
 * `runPipeline` calls `loadConfig()` itself, so the env is the seam that makes
 * a model override reach every stage; the previous values are restored in a
 * `finally` so a test process is not polluted.
 */
async function withModelEnv<T>(models: LabModelOverrides, body: () => Promise<T>): Promise<T> {
  const previous = new Map<string, string | undefined>()
  for (const [key, envName] of Object.entries(MODEL_ENV_VARS) as [
    keyof LabModelOverrides,
    string,
  ][]) {
    const value = models[key]
    if (value === undefined) continue
    previous.set(envName, process.env[envName])
    process.env[envName] = value
  }
  try {
    return await body()
  } finally {
    for (const [envName, value] of previous) {
      if (value === undefined) delete process.env[envName]
      else process.env[envName] = value
    }
  }
}

/**
 * Force `RUMAQ_OCR_AUDIT=off` for the duration of `body` (issue #161, review
 * finding A2). `runPipeline` builds its shadow OCR when that gate is active,
 * and the shadow deliberately sends the shipped prompt (it is a
 * production-vs-production measurement, not a candidate test). A lab run with
 * a candidate prompt would therefore spend `--max-calls` and OCR cost on a
 * shipped-prompt call and record a candidate-vs-shipped diff that is not a
 * model-variance measurement. The lab always runs one prompt at a time, so the
 * gate is neutralized unconditionally; the previous value is restored in a
 * `finally`, even when the pipeline fails or throws. Production is untouched:
 * this wrapper lives in the lab, not in `runPipeline`.
 */
async function withOcrAuditOff<T>(body: () => Promise<T>): Promise<T> {
  const previous = process.env.RUMAQ_OCR_AUDIT
  process.env.RUMAQ_OCR_AUDIT = 'off'
  try {
    return await body()
  } finally {
    if (previous === undefined) delete process.env.RUMAQ_OCR_AUDIT
    else process.env.RUMAQ_OCR_AUDIT = previous
  }
}

/** Discover the one dry-run payload this fresh state dir must hold. */
async function collectPayload(
  stateDir: string,
  outDir: string
): Promise<{ snapshot: LabPayloadSnapshot | null; problem: string | null }> {
  let files: string[]
  try {
    files = (await readdir(stateDir)).filter((name) => /^payload-.*\.json$/.test(name))
  } catch (cause) {
    return { snapshot: null, problem: `payload directory unreadable: ${String(cause)}` }
  }
  if (files.length === 0) return { snapshot: null, problem: null }
  if (files.length > 1) {
    return {
      snapshot: null,
      problem:
        `state dir holds ${files.length} dry-run payload files (${files.join(', ')}) — ` +
        'a fresh lab state dir must hold exactly one',
    }
  }
  const source = path.join(stateDir, files[0]!)
  let parsed: { items?: { storeSlug?: string }[] }
  try {
    parsed = JSON.parse(await readFile(source, 'utf8')) as typeof parsed
  } catch (cause) {
    return { snapshot: null, problem: `dry-run payload unreadable: ${String(cause)}` }
  }
  await copyFile(source, path.join(outDir, 'payload.json'))
  const byStore: Record<string, number> = {}
  for (const item of parsed.items ?? []) {
    const slug = item.storeSlug ?? 'unknown'
    byStore[slug] = (byStore[slug] ?? 0) + 1
  }
  return {
    snapshot: {
      file: 'payload.json',
      items: parsed.items?.length ?? 0,
      stores: Object.keys(byStore),
      byStore,
    },
    problem: null,
  }
}

/**
 * Run the real pipeline once, isolated and forced dry-run, and write the lab
 * artifacts. Returns the exit code instead of throwing it: a failed pipeline
 * run is a lab result (with a run.json), not a crash.
 */
export async function runLab(options: LabRunOptions): Promise<LabRunResult> {
  const now = options.now ?? (() => new Date())
  const maxCalls = options.maxCalls ?? DEFAULT_MAX_CALLS
  const budget = new CallBudget(maxCalls)
  const guard = createPublishGuard()

  // Fences first: refuse production overlap and a non-fresh out dir before
  // anything is written. One composition, shared with main.ts (finding B1).
  const { outDir, stateDir } = await prepareLabPaths(options.outDir, options.repoRoot)
  await mkdir(outDir, { recursive: true })
  // Defense in depth (finding A1): the fence canonicalized a state dir that
  // did not exist yet, and `mkdir` is the first write. Check again now that
  // `out` exists, so a path swapped between the two is refused before state.
  await assertSafeLabState(stateDir, options.repoRoot)

  const runLogFile = path.join(outDir, 'run.log')
  writeFileSync(runLogFile, '', 'utf8')
  const log = createLabLog(runLogFile, options.logSink)
  log(
    `[lab] pipeline-lab v1 — out=${outDir} state=${stateDir} ` +
      `stores=${options.stores?.join(',') || 'all'} cap=${maxCalls} forced-dry-run`
  )
  log(
    `[lab] publish guard armed: synthetic 503 for the canonical-index GET, refuse everything else`
  )

  const seed = await seedState(stateDir, options.seedFrom)
  const seedSnapshot: LabSeedSnapshot = {
    ...seed,
    canonicalIndexMissing: !seed.files.some((file) => file.name === 'canonical-index.json'),
  }
  if (seed.from === null) {
    log('[lab] seed: cold start (no --seed-from)')
  } else {
    log(
      `[lab] seed: ${seed.files.length} file(s) from ${seed.from}` +
        (seed.missing.length > 0 ? `; missing: ${seed.missing.join(', ')}` : '')
    )
  }
  if (seedSnapshot.canonicalIndexMissing) {
    log(
      '[lab] warning: no canonical-index.json was seeded — the pipeline requires one ' +
        'before matching, so the run is expected to fail at the match stage (production ' +
        'behaviour, not a lab error)'
    )
  }

  const promptOverride = options.promptOverride ?? null
  if (promptOverride) {
    log(
      `[lab] candidate OCR prompt: ${promptOverride.file} (${promptOverride.text.length} chars, ` +
        `${promptOverride.sha256})` +
        (promptOverride.text.includes('{{store}}') ? ' — {{store}} is substituted per store' : '')
    )
  }
  const models = options.models ?? {}
  for (const [key, envName] of Object.entries(MODEL_ENV_VARS) as [
    keyof LabModelOverrides,
    string,
  ][]) {
    if (models[key] !== undefined) log(`[lab] model override: ${envName}=${models[key]}`)
  }
  log(`[lab] label: ${options.label ?? '—'}`)
  // Finding A2: a production-exported RUMAQ_OCR_AUDIT is neutralized for the
  // run (the shadow sends the shipped prompt, which no lab run measures). Say
  // so out loud when it was not already off, so run.log explains the missing
  // audit block instead of hiding it.
  const auditEnv = process.env.RUMAQ_OCR_AUDIT?.trim()
  if (auditEnv !== undefined && auditEnv !== '' && auditEnv.toLowerCase() !== 'off') {
    log(
      `[lab] RUMAQ_OCR_AUDIT='${auditEnv}' forced off for this run — the shadow audit ` +
        'sends the shipped prompt and is not a candidate-prompt measurement'
    )
  }

  const runStart = now().toISOString()
  let status: PipelineStatus | null = null
  let exitCode: 0 | 1 | 2 = 0
  let labFailure: LabFailureSnapshot | null = null

  return await withModelEnv(models, () =>
    withOcrAuditOff(async () => {
      // Read the effective config while the overrides are applied: the
      // embedding model has no status.ai field, so this is its one source.
      const config = loadConfig()
      const clients = options.clients ?? {}
      const sharedChat =
        clients.ocr ??
        clients.verify ??
        createOpenRouterClient({
          apiKey: options.apiKey,
          sleep: options.sleep,
          log,
          // The stage ladders own retries (exactly one wire attempt per
          // ladder attempt), so the budget sees every retry.
          retries: 0,
        })
      const ocrClient = wrapChatClient(clients.ocr ?? sharedChat, budget, 'ocr')
      const verifyClient = wrapChatClient(clients.verify ?? sharedChat, budget, 'verifier')
      const embedClient = wrapEmbeddingClient(
        clients.embed ??
          createOpenRouterClient({ apiKey: options.apiKey, sleep: options.sleep, log, retries: 0 }),
        budget
      )
      const decisionClient = wrapDecisionClient(
        clients.decision ??
          // One attempt per decision so the cap counts every wire call
          // (production retries inside this client, invisibly to a wrapper).
          createDecisionClient({
            apiKey: options.apiKey,
            sleep: options.sleep,
            log,
            retries: 0,
          }),
        budget
      )

      const ocrPrompt =
        promptOverride === null
          ? undefined
          : (slug: string) => applyStorePlaceholder(promptOverride.text, slug)

      const exit = await Effect.runPromiseExit(
        runPipeline({
          stateDir,
          // The lab's whole point: publishing is forced off, unconditionally.
          dryRun: true,
          stores: options.stores,
          ingestUrl: LAB_INGEST_URL,
          ingestSecret: LAB_INGEST_SECRET,
          publishFetch: guard.fetch,
          openRouterApiKey: options.apiKey,
          ocrPrompt,
          ocrClient,
          verifyClient,
          embedClient,
          decisionClient,
          ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
          ...(options.launcher === undefined ? {} : { launcher: options.launcher }),
          ...(options.renderPdf === undefined ? {} : { renderPdf: options.renderPdf }),
          ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
          now,
          log,
        })
      )

      if (Exit.isSuccess(exit)) {
        status = exit.value
        exitCode = 0
      } else {
        const cause = Cause.squash(exit.cause)
        const message = cause instanceof Error ? cause.message : String(cause)
        exitCode = cause instanceof PipelineFailure && cause.exitCode === 2 ? 2 : 1
        log(`[lab] pipeline failed (exit ${exitCode}): ${message}`)
        status = await readStatus(stateDir)
        if (status === null) {
          throw new Error(
            `pipeline-lab: the run failed before status.json existed — no artifacts were ` +
              `written (${message}); see ${runLogFile}`
          )
        }
      }

      // The effective models, from the SAME config/status the run used.
      const prompt = promptSnapshot(promptOverride)
      const configSnapshot = {
        models: {
          ocr: status.ai.ocr.model,
          verifier: status.ai.verifier.model,
          embedding: config.consolidation.embeddingModel,
          decision: status.ai.classifier.model,
        },
        prompt,
        cap: budget.snapshot(),
      }

      // Isolation proof: the guard must have seen only the synthetic index
      // GET, and a run that reached publish must have done so dry.
      let isolationMessage: string | null = null
      try {
        guard.assertClean()
      } catch (cause) {
        isolationMessage = cause instanceof Error ? cause.message : String(cause)
      }
      if (status.publish !== undefined && status.publish.mode !== 'dry-run') {
        isolationMessage =
          `pipeline-lab isolation: the run recorded publish mode "${status.publish.mode}" ` +
          'instead of dry-run'
      }
      if (isolationMessage !== null) {
        log(`[lab] ${isolationMessage}`)
        labFailure = { code: 'isolation', message: isolationMessage }
        if (exitCode === 0) exitCode = 1
      }
      if (exitCode === 0 && status.publish?.mode !== 'dry-run') {
        const message =
          'pipeline-lab artifact check: the run reported success without a dry-run ' +
          `publish block (publish=${JSON.stringify(status.publish ?? null)})`
        log(`[lab] ${message}`)
        labFailure = { code: 'artifact', message }
        exitCode = 1
      }

      const collected = await collectPayload(stateDir, outDir)
      if (collected.problem !== null) {
        log(`[lab] ${collected.problem}`)
        labFailure = { code: 'artifact', message: collected.problem }
        if (exitCode === 0) exitCode = 1
      } else if (collected.snapshot === null && exitCode === 0) {
        const message =
          'pipeline-lab artifact check: the run reported success but wrote no dry-run payload'
        log(`[lab] ${message}`)
        labFailure = { code: 'artifact', message }
        exitCode = 1
      }

      const finishedAt = now().toISOString()
      const runJson = buildRunJson({
        label: options.label ?? null,
        startedAt: runStart,
        finishedAt,
        wallMs: Math.max(0, Date.parse(finishedAt) - Date.parse(runStart)),
        commit: resolveCommit(options.repoRoot, options.commitOverride),
        exitCode,
        labFailure,
        config: configSnapshot,
        seed: seedSnapshot,
        isolation: {
          stateDir,
          dryRun: true,
          publishMode: status.publish?.mode ?? null,
          fetchCalls: guard.calls,
          mutatingCalls: guard.mutatingCalls,
        },
        status,
        payload: collected.snapshot,
      })
      await writeFile(
        path.join(outDir, 'run.json'),
        `${JSON.stringify(runJson, null, 2)}\n`,
        'utf8'
      )
      const summary = renderSummary(runJson)
      await writeFile(path.join(outDir, 'summary.md'), `${summary}\n`, 'utf8')
      log(
        `[lab] artifacts: ${path.join(outDir, 'run.json')}, ` +
          `${path.join(outDir, 'payload.json')}${collected.snapshot ? '' : ' (none)'}, ` +
          `${path.join(outDir, 'summary.md')}`
      )
      log(
        `[lab] done: exit=${exitCode} items=${runJson.derived.items} ` +
          `cost=$${runJson.derived.cost.totalUsd.toFixed(6)} ` +
          `mutatingCalls=${guard.mutatingCalls} publishMode=${runJson.isolation.publishMode ?? '—'}`
      )
      return { outDir, stateDir, runJson, exitCode, summary }
    })
  )
}
