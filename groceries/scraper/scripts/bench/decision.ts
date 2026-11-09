// The decision task: the production categorization request, one call per name,
// and the raw run shape the report scores offline.
//
// The request body is built by `decisionBody()` and is BYTE-IDENTICAL to what
// production sends (`groceries/scraper/src/categorize/decision.ts`): the same
// `{ state: [name], model, questions: kategoriQuestion() }` envelope, the same
// key order, and the sealed taxonomy question imported from production — no
// prompt text is retyped here. A test drives the production client with a fake
// fetch and compares its `body` to this builder's output character for
// character.
//
// One attempt per call, exactly like the vision/embedding tasks: a transient
// failure is evidence (one failed row), never something the bench retries.
// Costs, tokens and latency are recorded as measured; raw response bodies are
// kept so a parser change can be re-scored offline without re-spending.

import { kategoriQuestion } from '../../src/categorize/taxonomy.js'
import {
  decisionModelSlug,
  type DecisionGoldItem,
  type DecisionNameSample,
  type DecisionSamples,
} from './decision-samples.js'
import type { DecisionRun } from './decision-store.js'
import type { UsageRecord } from './types.js'

/** The alpha decisions endpoint production calls. */
export const DECISION_URL = 'https://openrouter.ai/api/alpha/decisions'

/** One HTTP attempt per name — a call is a call. */
export const DECISION_ATTEMPTS = 1

/** Per-attempt timeout. Production's sealed client uses 10 s. */
export const DECISION_TIMEOUT_MS = 30_000

/** A 200 whose body is larger than this is not a plausible decisions reply. */
export const RAW_RESPONSE_MAX_BYTES = 64 * 1024

/**
 * The exact request body production sends. Key order matters for the
 * byte-identical test: `{ state, model, questions }`, with `criteria` a record
 * keyed by the allowed choice (production's taxonomy shape since the OpenRouter
 * migration).
 */
export function decisionBody(name: string, model: string): string {
  return JSON.stringify({ state: [name], model, questions: kategoriQuestion() })
}

/** The body as an object, for dry-run display and tests. */
export function decisionPayload(name: string, model: string): unknown {
  return { state: [name], model, questions: kategoriQuestion() }
}

export type DecisionFailure =
  | 'auth'
  | 'bad_request'
  | 'rate_limited'
  | 'unavailable'
  | 'timeout'
  | 'network'
  | 'bad_response'
  | 'fatal'

/** Which set an observation belongs to; both when a gold name is in the draw. */
export type DecisionSet = 'sample' | 'gold'

/** One planned call: the union of the 500-name draw and the gold set. */
export interface DecisionTask {
  /** `n…` when the entry is in the draw, else `g…`. */
  id: string
  /** Gold id when the entry is also a gold item. */
  goldId: string | null
  name: string
  sourceEntryId: string
  sets: DecisionSet[]
}

/**
 * Plan the run: every sample entry plus every gold entry, deduplicated by source
 * entry id (a gold item that happens to be in the 500-name draw is ONE call, and
 * its record counts in both views). Sample order first, then gold-only items.
 */
export function planDecisionTasks(
  names: readonly DecisionNameSample[],
  gold: readonly DecisionGoldItem[]
): DecisionTask[] {
  const tasks: DecisionTask[] = []
  const byEntry = new Map<string, DecisionTask>()
  for (const item of names) {
    const task: DecisionTask = {
      id: item.id,
      goldId: null,
      name: item.name,
      sourceEntryId: item.sourceEntryId,
      sets: ['sample'],
    }
    tasks.push(task)
    byEntry.set(item.sourceEntryId, task)
  }
  for (const item of gold) {
    const existing = byEntry.get(item.sourceEntryId)
    if (existing) {
      existing.goldId = item.id
      existing.sets = ['gold', 'sample']
      continue
    }
    const task: DecisionTask = {
      id: item.id,
      goldId: item.id,
      name: item.name,
      sourceEntryId: item.sourceEntryId,
      sets: ['gold'],
    }
    tasks.push(task)
    byEntry.set(item.sourceEntryId, task)
  }
  return tasks
}

/** One parsed answer from a 200 reply. */
export interface DecisionAnswer {
  choice: string
  confidence: number
  probabilities: Record<string, number> | null
  resolvedModel: string | null
  provider: string | null
  cost: number | null
  promptTokens: number | null
  completionTokens: number | null
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function probabilitiesOf(value: unknown): Record<string, number> | null {
  const record = asRecord(value)
  if (!record) return null
  const out: Record<string, number> = {}
  for (const [key, raw] of Object.entries(record)) {
    const number = asNumber(raw)
    if (number !== null) out[key] = number
  }
  return Object.keys(out).length > 0 ? out : null
}

/**
 * Parse a decisions body: `answers.kategori.{choice,confidence,probabilities}`
 * plus `usage`, `model` (resolved) and `provider`. A missing choice/confidence
 * is a typed error (the call was paid for but produced no answer); missing usage
 * is tolerated and recorded as null, never estimated.
 */
export function parseDecisionBody(body: unknown): DecisionAnswer {
  const root = asRecord(body)
  const answer = asRecord(asRecord(root?.answers)?.kategori)
  const choice = asString(answer?.choice)
  const confidence = asNumber(answer?.confidence)
  if (!choice || confidence === null) {
    throw new Error(
      `decisions response has no kategori choice/confidence: ${JSON.stringify(body).slice(0, 200)}`
    )
  }
  const usage = asRecord(root?.usage)
  return {
    choice,
    confidence,
    probabilities: probabilitiesOf(answer?.probabilities),
    resolvedModel: asString(root?.model),
    provider: asString(root?.provider),
    cost: asNumber(usage?.cost),
    promptTokens: asNumber(usage?.input_tokens),
    completionTokens: asNumber(usage?.output_tokens),
  }
}

/** One committed observation: a paid answer or a failed call, never both. */
export interface DecisionRecord {
  id: string
  goldId: string | null
  name: string
  sourceEntryId: string
  sets: DecisionSet[]
  ok: boolean
  choice: string | null
  confidence: number | null
  probabilities: Record<string, number> | null
  latencyMs: number
  usage: UsageRecord
  /** The provider's reply body exactly as returned; null when none arrived. */
  rawResponse: string | null
  httpStatus: number | null
  resolvedModel: string | null
  provider: string | null
  failure: DecisionFailure | null
  error: string | null
}

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>

export interface DecisionCallOptions {
  task: DecisionTask
  model: string
  apiKey: string
  fetch?: FetchLike
  /** Injectable clock for deterministic tests. */
  clock?: () => number
  timeoutMs?: number
  url?: string
}

/** Redact credential-shaped text before it is stored in a committed file. */
export function sanitizeError(message: string, max = 300): string {
  return message
    .replace(/\bsk-or-[A-Za-z0-9_-]+/g, '[redacted]')
    .replace(/\bBearer\s+[^\s"']+/gi, 'Bearer [redacted]')
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
}

function classifyStatus(status: number): DecisionFailure {
  if (status === 401 || status === 403) return 'auth'
  if (status === 429) return 'rate_limited'
  if (status >= 500 && status <= 599) return 'unavailable'
  if (status >= 400 && status <= 499) return 'bad_request'
  return 'fatal'
}

function failureRecord(
  task: DecisionTask,
  failure: DecisionFailure,
  fields: {
    latencyMs: number
    httpStatus: number | null
    rawResponse: string | null
    error: string
  }
): DecisionRecord {
  return {
    id: task.id,
    goldId: task.goldId,
    name: task.name,
    sourceEntryId: task.sourceEntryId,
    sets: task.sets,
    ok: false,
    choice: null,
    confidence: null,
    probabilities: null,
    latencyMs: fields.latencyMs,
    usage: { promptTokens: 0, completionTokens: 0, cost: null },
    rawResponse: fields.rawResponse,
    httpStatus: fields.httpStatus,
    resolvedModel: null,
    provider: null,
    failure,
    error: fields.error,
  }
}

/**
 * Make ONE decision call. Never throws for expected conditions: every failure
 * resolves to `ok: false` with a typed `failure`, so one bad name cannot sink a
 * run and the row is preserved as evidence.
 */
export async function callDecision(options: DecisionCallOptions): Promise<DecisionRecord> {
  const { task, model, apiKey } = options
  const fetchFn = options.fetch ?? fetch
  const clock = options.clock ?? Date.now
  const timeoutMs = options.timeoutMs ?? DECISION_TIMEOUT_MS
  const url = options.url ?? DECISION_URL
  const body = decisionBody(task.name, model)
  const start = clock()

  let response: Response
  try {
    response = await fetchFn(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error: unknown) {
    const name = error instanceof Error ? error.name : ''
    const failure: DecisionFailure =
      name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'network'
    return failureRecord(task, failure, {
      latencyMs: clock() - start,
      httpStatus: null,
      rawResponse: null,
      error: sanitizeError(error instanceof Error ? error.message : String(error)),
    })
  }

  const latencyMs = clock() - start
  let text = ''
  try {
    text = await response.text()
  } catch {
    text = ''
  }
  const rawResponse =
    text.length > 0 && Buffer.byteLength(text, 'utf8') <= RAW_RESPONSE_MAX_BYTES ? text : null

  if (!response.ok) {
    return failureRecord(task, classifyStatus(response.status), {
      latencyMs,
      httpStatus: response.status,
      rawResponse,
      error: `HTTP ${response.status}${text ? `: ${sanitizeError(text)}` : ''}`,
    })
  }
  if (text.length === 0) {
    return failureRecord(task, 'bad_response', {
      latencyMs,
      httpStatus: response.status,
      rawResponse: '',
      error: 'HTTP 200 with an empty body (a paid reply with no answer)',
    })
  }
  if (rawResponse === null) {
    return failureRecord(task, 'bad_response', {
      latencyMs,
      httpStatus: response.status,
      rawResponse: null,
      error: `reply body exceeds the ${RAW_RESPONSE_MAX_BYTES}-byte capture cap; not stored`,
    })
  }

  let parsed: DecisionAnswer
  try {
    parsed = parseDecisionBody(JSON.parse(text))
  } catch (error: unknown) {
    return failureRecord(task, 'bad_response', {
      latencyMs,
      httpStatus: response.status,
      rawResponse,
      error: sanitizeError(error instanceof Error ? error.message : String(error)),
    })
  }

  return {
    id: task.id,
    goldId: task.goldId,
    name: task.name,
    sourceEntryId: task.sourceEntryId,
    sets: task.sets,
    ok: true,
    choice: parsed.choice,
    confidence: parsed.confidence,
    probabilities: parsed.probabilities,
    latencyMs,
    usage: {
      promptTokens: parsed.promptTokens ?? 0,
      completionTokens: parsed.completionTokens ?? 0,
      cost: parsed.cost,
    },
    rawResponse,
    httpStatus: response.status,
    resolvedModel: parsed.resolvedModel,
    provider: parsed.provider,
    failure: null,
    error: null,
  }
}

export interface DecisionTotals {
  calls: number
  answered: number
  failed: number
  coverage: number
  sampleNames: number
  sampleAnswered: number
  goldItems: number
  goldAnswered: number
  /** Distinct provider-resolved model ids seen across the answered calls. */
  resolvedModels: string[]
  usage: {
    promptTokens: number
    completionTokens: number
    cost: number
    /** Answered calls whose body carried no `usage.cost` (never estimated). */
    costMissing: number
  }
  latencyMs: { p50: number | null; max: number | null }
}

function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const rank = Math.ceil(p * sorted.length)
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))]!
}

/** Aggregate the records into the run's totals block (no estimation). */
export function decisionTotals(
  records: readonly DecisionRecord[],
  planned: { sampleNames: number; goldItems: number }
): DecisionTotals {
  const answered = records.filter((record) => record.ok)
  const priced = answered.filter((record) => record.usage.cost !== null)
  const latencies = answered.map((record) => record.latencyMs)
  return {
    calls: records.length,
    answered: answered.length,
    failed: records.length - answered.length,
    coverage: records.length > 0 ? answered.length / records.length : 0,
    sampleNames: planned.sampleNames,
    sampleAnswered: answered.filter((record) => record.sets.includes('sample')).length,
    goldItems: planned.goldItems,
    goldAnswered: answered.filter((record) => record.sets.includes('gold')).length,
    resolvedModels: [
      ...new Set(
        answered
          .map((record) => record.resolvedModel)
          .filter((value): value is string => typeof value === 'string' && value.length > 0)
      ),
    ].sort(),
    usage: {
      promptTokens: answered.reduce((sum, record) => sum + record.usage.promptTokens, 0),
      completionTokens: answered.reduce((sum, record) => sum + record.usage.completionTokens, 0),
      cost: records.reduce((sum, record) => sum + (record.usage.cost ?? 0), 0),
      costMissing: answered.length - priced.length,
    },
    latencyMs: { p50: percentile(latencies, 0.5), max: percentile(latencies, 1) },
  }
}

export interface RunDecisionOptions {
  samples: DecisionSamples
  model: string
  apiKey: string
  timeoutMs?: number
  /** In-flight calls. Files stay deterministic: records are stored in task order. */
  concurrency?: number
  fetch?: FetchLike
  clock?: () => number
  now?: () => Date
  onRecord?: (record: DecisionRecord, done: number, total: number) => void
  log?: (message: string) => void
}

/**
 * Execute one bounded decision run: every sample name and every gold item, once
 * each, one HTTP attempt per name. A small worker pool keeps wall time sane
 * (~560 calls), while the returned `records` array is assembled in TASK order, so
 * the committed file does not depend on completion order. A failed call is a row
 * and the run continues; nothing is retried.
 */
export async function runDecision(options: RunDecisionOptions): Promise<DecisionRun> {
  const { samples, model, apiKey } = options
  const tasks = planDecisionTasks(samples.names, samples.gold.items)
  const concurrency = Math.max(1, Math.min(options.concurrency ?? 4, tasks.length))
  const now = options.now ?? (() => new Date())
  const startedAt = now().toISOString()
  const results: Array<DecisionRecord | undefined> = new Array(tasks.length)
  let done = 0
  let next = 0

  const worker = async (): Promise<void> => {
    while (true) {
      const index = next
      next += 1
      const task = tasks[index]
      if (!task) return
      const record = await callDecision({
        task,
        model,
        apiKey,
        ...(options.fetch ? { fetch: options.fetch } : {}),
        ...(options.clock ? { clock: options.clock } : {}),
        ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
      })
      results[index] = record
      done += 1
      options.onRecord?.(record, done, tasks.length)
      options.log?.(
        `${done}/${tasks.length} ${record.id} ${record.name} → ` +
          (record.ok
            ? `${record.choice} (${record.confidence?.toFixed(3)})`
            : `FAILED ${record.failure}`)
      )
    }
  }
  await Promise.all(Array.from({ length: concurrency }, () => worker()))

  const records: DecisionRecord[] = []
  for (const [index, record] of results.entries()) {
    if (!record) {
      throw new Error(
        `decision run did not produce a record for task ${index} (${tasks[index]?.name ?? '?'})`
      )
    }
    records.push(record)
  }
  const answered = records.filter((record) => record.ok)
  const providers = [
    ...new Set(
      answered
        .map((record) => record.provider)
        .filter((value): value is string => typeof value === 'string' && value.length > 0)
    ),
  ].sort()
  const totals = decisionTotals(records, {
    sampleNames: samples.names.length,
    goldItems: samples.gold.items.length,
  })
  // Freeze the gold outcome with the run. A later re-seal may change the gold
  // file; the archived row must keep the number it was measured at rather than
  // be silently re-scored against the new labels.
  const goldByEntry = new Map(
    samples.gold.items.map((item) => [item.sourceEntryId, item.expected] as const)
  )
  const goldAnswers = answered.filter((record) => record.sets.includes('gold'))
  const goldCorrect = goldAnswers.filter(
    (record) => goldByEntry.get(record.sourceEntryId) === record.choice
  ).length
  const run: DecisionRun = {
    schema: 1,
    task: 'decision',
    model,
    modelSlug: decisionModelSlug(model),
    resolvedModel: totals.resolvedModels[0] ?? null,
    provider: providers[0] ?? null,
    goldSha256: samples.goldSha256,
    goldMeasured: {
      items: samples.gold.items.length,
      answered: goldAnswers.length,
      correct: goldCorrect,
    },
    samples: { version: samples.version, manifestHash: samples.manifestHash },
    taxonomy: { version: samples.taxonomy.version, hash: samples.taxonomy.hash },
    endpoint: DECISION_URL,
    attemptsPerCall: DECISION_ATTEMPTS,
    timeoutMs: options.timeoutMs ?? DECISION_TIMEOUT_MS,
    budget: { plannedCalls: tasks.length, cap: tasks.length, calls: records.length },
    sets: { sampleNames: samples.names.length, goldItems: samples.gold.items.length },
    startedAt,
    finishedAt: now().toISOString(),
    records,
    totals,
  }
  return run
}
