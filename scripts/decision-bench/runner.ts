// The call runner: one POST per (model, name) to OpenRouter's alpha decisions
// endpoint, fail-soft, with jittered retries only on the transient failures
// (429/5xx/transport/timeout). Every attempt is metered against a call cap
// BEFORE it is sent, so a retry storm cannot spend past `--max-calls`.
//
// The fetch, clock, sleep and random source are all injected: the runner's
// retry and record behaviour is unit-tested against a fake fetch with no live
// call anywhere in the suite.

import { buildPayload, parseDecisionResponse } from './payload.js'
import { RETRYABLE_FAILURES, type Arm, type CallRecord, type FailureCode } from './types.js'

export const DECISIONS_URL = 'https://openrouter.ai/api/alpha/decisions'

export const DEFAULT_TIMEOUT_MS = 30_000
export const DEFAULT_RETRIES = 2
export const DEFAULT_BACKOFF_MS = 500
export const DEFAULT_JITTER_MS = 250
export const DEFAULT_CONCURRENCY = 4

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>

/** The hard call cap shared by every task of a run (retries included). */
export interface AttemptBudget {
  max: number
  used: number
}

export function createBudget(max: number): AttemptBudget {
  return { max, used: 0 }
}

/** Charge one attempt to the budget; false means the task must not call. */
function takeAttempt(budget: AttemptBudget | undefined): boolean {
  if (!budget) return true
  if (budget.used >= budget.max) return false
  budget.used += 1
  return true
}

/** Map a non-2xx status onto the failure vocabulary. */
export function classifyStatus(status: number): FailureCode {
  if (status === 401 || status === 403) return 'auth'
  if (status === 429) return 'rate_limited'
  if (status >= 500 && status <= 599) return 'unavailable'
  if (status >= 400 && status <= 499) return 'bad_request'
  return 'fatal'
}

export function isRetryable(code: FailureCode): boolean {
  return RETRYABLE_FAILURES.has(code)
}

/** Redact credential-shaped text before an error is logged or written. */
export function sanitizeError(message: string): string {
  return message
    .replace(/\bsk-or-[A-Za-z0-9_-]+/g, '[redacted]')
    .replace(/\bBearer\s+[^\s"']+/gi, 'Bearer [redacted]')
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, '[redacted]')
    .slice(0, 300)
}

/** Exponential backoff with jitter, capped so a bad night cannot stall long. */
export function retryDelayMs(
  attempt: number,
  backoffMs: number,
  jitterMs: number,
  random: () => number
): number {
  const base = Math.min(backoffMs * 2 ** (attempt - 1), 8_000)
  return base + Math.floor(random() * jitterMs)
}

function timeoutFailure(error: unknown): FailureCode {
  const name = error instanceof Error ? error.name : ''
  return name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'network'
}

export interface CallOptions {
  arm: Arm
  name: string
  apiKey: string
  url?: string
  fetch?: FetchLike
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  timeoutMs?: number
  retries?: number
  backoffMs?: number
  jitterMs?: number
  random?: () => number
  budget?: AttemptBudget
  /** Injectable timestamp — keeps tests deterministic. */
  startedAt?: string
}

/**
 * Make one decision call, retrying transient failures up to `retries` extra
 * times. Never throws for expected conditions: every failed attempt resolves to
 * a `CallRecord` with `ok: false` and a `failure` code, so one bad call cannot
 * sink a run.
 */
export async function callDecision(options: CallOptions): Promise<CallRecord> {
  const fetchFn = options.fetch ?? fetch
  const sleep = options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)))
  const now = options.now ?? Date.now
  const url = options.url ?? DECISIONS_URL
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const retries = options.retries ?? DEFAULT_RETRIES
  const backoffMs = options.backoffMs ?? DEFAULT_BACKOFF_MS
  const jitterMs = options.jitterMs ?? DEFAULT_JITTER_MS
  const random = options.random ?? Math.random
  const startedAt = options.startedAt ?? new Date().toISOString()
  const payload = buildPayload(options.name, options.arm.model)
  const body = JSON.stringify(payload)

  const base = {
    ts: startedAt,
    arm: options.arm.id,
    label: options.arm.label,
    model: options.arm.model,
    name: options.name,
  }

  let attempts = 0
  for (let attempt = 1; attempt <= retries + 1; attempt++) {
    if (!takeAttempt(options.budget)) {
      return failureRecord(
        base,
        attempts,
        null,
        'budget',
        `call cap ${options.budget?.max} reached`
      )
    }
    attempts = attempt
    const start = now()
    let response: Response
    try {
      response = await fetchFn(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${options.apiKey}`,
        },
        body,
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (error: unknown) {
      const code = timeoutFailure(error)
      const latency = now() - start
      if (isRetryable(code) && attempt <= retries) {
        await sleep(retryDelayMs(attempt, backoffMs, jitterMs, random))
        continue
      }
      return failureRecord(
        base,
        attempts,
        null,
        code,
        sanitizeError(error instanceof Error ? error.message : String(error)),
        latency
      )
    }

    const latency = now() - start
    if (!response.ok) {
      const code = classifyStatus(response.status)
      let detail = ''
      try {
        detail = sanitizeError((await response.text()).slice(0, 300))
      } catch {
        detail = ''
      }
      if (isRetryable(code) && attempt <= retries) {
        await sleep(retryDelayMs(attempt, backoffMs, jitterMs, random))
        continue
      }
      return failureRecord(
        base,
        attempts,
        response.status,
        code,
        `HTTP ${response.status}${detail ? `: ${detail}` : ''}`,
        latency
      )
    }

    let parsed: ReturnType<typeof parseDecisionResponse>
    try {
      parsed = parseDecisionResponse(await response.json())
    } catch (error: unknown) {
      return failureRecord(
        base,
        attempts,
        response.status,
        'bad_response',
        sanitizeError(error instanceof Error ? error.message : String(error)),
        latency
      )
    }

    return {
      ...base,
      ok: true,
      choice: parsed.choice,
      confidence: parsed.confidence,
      probabilities: parsed.probabilities,
      cost_usd: parsed.costUsd,
      input_tokens: parsed.inputTokens,
      output_tokens: parsed.outputTokens,
      latency_ms: latency,
      attempts,
      http_status: response.status,
      resolved_model: parsed.resolvedModel,
      provider: parsed.provider,
      failure: null,
      error: null,
    }
  }

  // Unreachable: the loop always returns. Kept for exhaustiveness.
  return failureRecord(base, attempts, null, 'fatal', 'no attempt produced a record')
}

function failureRecord(
  base: Pick<CallRecord, 'ts' | 'arm' | 'label' | 'model' | 'name'>,
  attempts: number,
  httpStatus: number | null,
  failure: FailureCode,
  error: string,
  latencyMs = 0
): CallRecord {
  return {
    ...base,
    ok: false,
    choice: null,
    confidence: null,
    probabilities: null,
    cost_usd: null,
    input_tokens: null,
    output_tokens: null,
    latency_ms: latencyMs,
    attempts,
    http_status: httpStatus,
    resolved_model: null,
    provider: null,
    failure,
    error,
  }
}

export interface BenchOptions extends Omit<CallOptions, 'arm' | 'name'> {
  arms: readonly Arm[]
  names: readonly string[]
  concurrency?: number
  onRecord?: (record: CallRecord) => void
  log?: (message: string) => void
}

/**
 * Run every (name × arm) cell with a small worker pool. Tasks are ordered
 * name-major (all arms for one name before the next name), so an interrupted
 * run still has balanced coverage across arms rather than one complete arm.
 */
export async function runBench(options: BenchOptions): Promise<CallRecord[]> {
  const { arms, names, concurrency, onRecord, log, ...callOptions } = options
  const tasks = names.flatMap((name) => arms.map((arm) => ({ name, arm })))
  const records: CallRecord[] = []
  const workers = Math.max(1, Math.min(concurrency ?? DEFAULT_CONCURRENCY, tasks.length))
  let next = 0

  const runWorker = async (): Promise<void> => {
    while (true) {
      const index = next
      next += 1
      const task = tasks[index]
      if (!task) return
      const record = await callDecision({ ...callOptions, arm: task.arm, name: task.name })
      records.push(record)
      onRecord?.(record)
      log?.(
        `${records.length}/${tasks.length} ${record.arm} ${
          record.ok
            ? `${record.choice} (${record.confidence?.toFixed(3)})`
            : `FAILED ${record.failure}`
        } ${record.latency_ms} ms`
      )
    }
  }

  await Promise.all(Array.from({ length: workers }, () => runWorker()))
  return records
}
