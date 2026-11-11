// Retry, resume and cap metering for the OCR prompt lab's call matrix.
//
// Nothing here touches the SDK, the network, a clock or the filesystem: the
// model call is injected (`send`), `sleep`/`jitter`/`now` are injectable, and
// calls.jsonl parsing works on text. That is deliberate — it lets the
// fake-client tests drive the real retry, resume and hard-cap paths without a
// live model call, an API key or a 40-second wait.
//
// Policy (manual action I's first live run hit provider flakiness):
//   - retry ONLY the transient provider classes — 503 UNAVAILABLE/high demand
//     (and the other retryable 5xx: 500/502/504), 429 rate limits, the
//     abort/timeout class and connection resets;
//   - never retry an auth error (a dead key never recovers inside a run) or a
//     deterministic 400 (a bad prompt/schema request), nor a hard quota;
//   - ONE retry by default with a short 2 s + jitter backoff;
//   - every send, retry included, is metered against --max-calls.

import {
  classifyQuotaError,
  errorStatus,
  isModelFatalError,
  isPermanentClientStatus,
} from '../../src/util/retry.js'
import type { CallFailureKind, CallRecord, GenerationConfig, LabRunPlan, PageRef } from './types.js'
import { pinnedRepeatOf, type PlannedVariant } from './matrix.js'

/** Extra sends after the first; the lab's default is one retry. */
export const DEFAULT_RETRIES = 1
/** Base backoff before a retry; jitter adds 0–50% on top of it. */
export const DEFAULT_RETRY_BACKOFF_MS = 2_000
/**
 * Per-attempt abort timeout. 180 s, not 120 s: the first live matrix aborted
 * calls at 120 s while successful pages took 40–95 s.
 */
export const DEFAULT_TIMEOUT_MS = 180_000
/** A longer ladder belongs in the pipeline (with quota policy), not the lab. */
export const MAX_RETRIES = 5

/** Failure classes worth another send. `quota`/`auth`/`bad_request` are not. */
const TRANSIENT_KINDS: readonly CallFailureKind[] = [
  'unavailable',
  'rate_limit',
  'timeout',
  'network',
]

export function isTransientKind(kind: CallFailureKind): boolean {
  return TRANSIENT_KINDS.includes(kind)
}

export interface ClassifiedFailure {
  kind: CallFailureKind
  /** True only for the four transient classes above. */
  retryable: boolean
  /** Redacted, human-readable error text (never contains credentials). */
  message: string
}

/** Redact credential-shaped query params and Gemini keys from any error text. */
export function sanitizeError(cause: unknown): string {
  return redact(errorTextOf(cause))
}

function redact(text: string): string {
  return text
    .replace(/([?&](?:key|api_key|token)=)[^&\s]+/gi, '$1[redacted]')
    .replace(/\bAIza[0-9A-Za-z_-]{35}\b/g, '[redacted]')
    .slice(0, 1000)
}

/**
 * Flatten a thrown value into matchable text. The SDK's ApiError often hides
 * the status in the JSON body rather than on the object, so the numeric
 * `status` is appended when the message does not already spell it out; one
 * nested `cause` is followed because `Effect`/SDK wrappers can re-wrap errors.
 */
function errorTextOf(cause: unknown, depth = 0): string {
  const message = cause instanceof Error ? cause.message : String(cause)
  const status = errorStatus(cause)
  let text =
    status !== undefined && !new RegExp(`\\b${status}\\b`).test(message)
      ? `${message} (status ${status})`
      : message
  if (depth < 2 && cause !== null && typeof cause === 'object') {
    const nested = (cause as { cause?: unknown }).cause
    if (nested !== undefined && nested !== cause) {
      text += ` <- ${errorTextOf(nested, depth + 1)}`
    }
  }
  return text
}

/**
 * Classify one failed generateContent call. The abort check comes first
 * because the lab's own AbortController timeout surfaces as an AbortError
 * whose message ("The operation was aborted") carries no status; auth comes
 * before the generic 400 because Google reports an invalid key as
 * 400 INVALID_ARGUMENT / API_KEY_INVALID, and retrying it would burn quota.
 */
export function classifyProviderError(cause: unknown): ClassifiedFailure {
  const text = errorTextOf(cause)
  const lower = text.toLowerCase()
  const status = errorStatus(cause)
  const name = cause instanceof Error ? cause.name : ''
  const kind = ((): CallFailureKind => {
    if (
      name === 'AbortError' ||
      /\babort(?:ed)?\b|timed? ?out|timeout|deadline exceeded|ETIMEDOUT/i.test(text)
    ) {
      return 'timeout'
    }
    // A spent day/month/billing cap cannot recover inside a lab run; matching
    // it before the generic 429 keeps the retry from spending two calls.
    if (classifyQuotaError(cause)) return 'quota'
    if (
      /\b(?:401|403)\b|UNAUTHENTICATED|PERMISSION_DENIED|API_KEY_INVALID|api key (?:not valid|invalid|expired|missing|revoked)|invalid api key/i.test(
        text
      )
    ) {
      return 'auth'
    }
    if (isModelFatalError(cause)) return 'fatal'
    if (status === 503 || status === 500 || status === 502 || status === 504) return 'unavailable'
    if (status === 429) return 'rate_limit'
    if (status === 408) return 'timeout'
    if (status === 401 || status === 403) return 'auth'
    if (status === 404) return 'fatal'
    if (
      /\b50[0234]\b|UNAVAILABLE|high demand|overloaded|service unavailable|internal error|backend error/i.test(
        text
      )
    ) {
      return 'unavailable'
    }
    if (/\b429\b|RESOURCE_EXHAUSTED|rate limit|too many requests/i.test(lower)) return 'rate_limit'
    if (
      /\b(?:ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EPIPE|ENETUNREACH|EHOSTUNREACH)\b|socket hang up|fetch failed|network error|connection reset/i.test(
        text
      )
    ) {
      return 'network'
    }
    if (status !== undefined && isPermanentClientStatus(status)) return 'bad_request'
    if (/\b400\b|INVALID_ARGUMENT|invalid json|failed to parse/i.test(text)) return 'bad_request'
    return 'fatal'
  })()
  return { kind, retryable: isTransientKind(kind), message: redact(text) }
}

/**
 * The wait before a retry: base 2 s plus 0–50% jitter, so a provider blip
 * never turns the matrix into a synchronized retry herd. Injectable for
 * deterministic tests.
 */
export function retryDelayMs(backoffMs: number, jitter: () => number = Math.random): number {
  const base = Math.max(0, Math.trunc(backoffMs))
  const unit = Math.max(0, Math.min(1, jitter()))
  return base + Math.floor(base * 0.5 * unit)
}

/** One planned cell; its id matches what earlier runs wrote to calls.jsonl. */
export interface RunCell {
  id: string
  variantId: string
  store: string
  period: string
  filename: string
  /** Local image path — not recorded in calls.jsonl. */
  pagePath: string
  model: string
  promptHash: string
  generation: GenerationConfig
}

/**
 * Stable cell id. Deliberately the same `<variant>__<store>__<period>__<file
 * without extension>` string the first live run wrote, so `--resume` can match
 * its calls.jsonl without a migration.
 */
export function cellId(
  variantId: string,
  page: Pick<PageRef, 'store' | 'period' | 'filename'>
): string {
  return `${variantId}__${page.store}__${page.period}__${page.filename.replace(/\.[^.]+$/, '')}`
}

export interface SendResult {
  text: string
  latencyMs: number
  usage?: unknown
}

export interface RetryEvent {
  cell: RunCell
  failure: ClassifiedFailure
  /** The attempt that just failed (1-based). */
  attempt: number
  /** Total attempts allowed for the cell (retries + 1). */
  maxAttempts: number
  delayMs: number
  /** Sends metered so far in this invocation, including this failed one. */
  sent: number
}

export interface CellOutcome {
  cell: RunCell
  record: CallRecord
  /** Present only when the call succeeded (main writes it to raw/). */
  text?: string
}

export interface ExecuteOptions {
  cells: readonly RunCell[]
  send: (cell: RunCell) => Promise<SendResult>
  /** Hard stop on SENDS (retries included), not cells. */
  maxCalls: number
  retries: number
  backoffMs?: number
  jitter?: () => number
  sleep?: (ms: number) => Promise<void>
  now?: () => Date
  onRetry?: (event: RetryEvent) => void
  onOutcome?: (outcome: CellOutcome) => void
}

export interface ExecuteResult {
  outcomes: CellOutcome[]
  /** Sends made (primary attempts + retries) — what --max-calls meters. */
  sent: number
  retries: number
  /** Cells not attempted (cap reached or a run-level account failure). */
  notAttempted: RunCell[]
  stoppedByCap: boolean
  /**
   * A non-retryable account failure that makes every later send pointless:
   * hard quota (wait for the window) or auth (fix the key). The run stops so
   * a spent daily limit cannot burn the remaining cells one 429 at a time.
   */
  stoppedByKind: 'quota' | 'auth' | null
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))

function clampRetries(retries: number): number {
  if (!Number.isFinite(retries)) return DEFAULT_RETRIES
  return Math.max(0, Math.min(MAX_RETRIES, Math.trunc(retries)))
}

/**
 * Run the pending cells under the call cap, retrying only transient provider
 * failures. A retry is attempted only when the cap still has room: the cap is
 * a hard stop on sends, so a flaky provider can never push the run past the
 * operator's budget.
 */
export async function executeCells(options: ExecuteOptions): Promise<ExecuteResult> {
  const maxCalls = Math.max(0, Math.trunc(options.maxCalls))
  const retries = clampRetries(options.retries)
  const backoffMs = Math.max(0, Math.trunc(options.backoffMs ?? DEFAULT_RETRY_BACKOFF_MS))
  const jitter = options.jitter ?? Math.random
  const sleep = options.sleep ?? defaultSleep
  const now = options.now ?? (() => new Date())
  const outcomes: CellOutcome[] = []
  let sent = 0
  let retriesUsed = 0
  let notAttempted: RunCell[] = []
  let stoppedByCap = false
  let stoppedByKind: 'quota' | 'auth' | null = null

  for (let index = 0; index < options.cells.length; index++) {
    const cell = options.cells[index]!
    if (sent >= maxCalls) {
      notAttempted = options.cells.slice(index)
      stoppedByCap = true
      break
    }
    const startedAt = now().toISOString()
    let attempt = 0
    let outcome: CellOutcome | undefined
    while (outcome === undefined) {
      sent += 1
      attempt += 1
      const attemptStart = now().getTime()
      try {
        const result = await options.send(cell)
        const record = buildRecord(cell, {
          ok: true,
          attempts: attempt,
          startedAt,
          latencyMs: result.latencyMs,
          usage: result.usage,
        })
        outcome = { cell, record, text: result.text }
      } catch (cause) {
        const failure = classifyProviderError(cause)
        const canRetry = failure.retryable && attempt <= retries && sent < maxCalls
        if (canRetry) {
          retriesUsed += 1
          const delayMs = retryDelayMs(backoffMs, jitter)
          options.onRetry?.({
            cell,
            failure,
            attempt,
            maxAttempts: retries + 1,
            delayMs,
            sent,
          })
          await sleep(delayMs)
          continue
        }
        const record = buildRecord(cell, {
          ok: false,
          attempts: attempt,
          startedAt,
          latencyMs: now().getTime() - attemptStart,
          error: failure.message,
          errorClass: failure.kind,
        })
        outcome = { cell, record }
      }
    }
    outcomes.push(outcome)
    options.onOutcome?.(outcome)
    const errorClass = outcome.record.errorClass
    if (errorClass === 'quota' || errorClass === 'auth') {
      // Every later call would fail the same way; keep the remaining cells as
      // gaps for a resume after the quota window resets / the key is fixed.
      stoppedByKind = errorClass
      notAttempted = options.cells.slice(index + 1)
      break
    }
  }
  return { outcomes, sent, retries: retriesUsed, notAttempted, stoppedByCap, stoppedByKind }
}

function buildRecord(
  cell: RunCell,
  outcome: {
    ok: boolean
    attempts: number
    startedAt: string
    latencyMs: number
    usage?: unknown
    error?: string
    errorClass?: CallFailureKind
  }
): CallRecord {
  const record: CallRecord = {
    id: cell.id,
    variantId: cell.variantId,
    store: cell.store,
    period: cell.period,
    filename: cell.filename,
    model: cell.model,
    promptHash: cell.promptHash,
    generation: cell.generation,
    startedAt: outcome.startedAt,
    latencyMs: outcome.latencyMs,
    ok: outcome.ok,
    attempts: outcome.attempts,
  }
  if (outcome.error !== undefined) {
    record.error = outcome.error
    // ok:false always carries a class; keep the field typed tightly.
    if (outcome.errorClass !== undefined) record.errorClass = outcome.errorClass
  }
  if (outcome.usage !== undefined) record.usage = outcome.usage
  return record
}

export interface ParsedCallLog {
  records: CallRecord[]
  /** Lines a crashed append left truncated; skipped, never fatal. */
  skippedLines: number
}

/**
 * Parse calls.jsonl tolerantly. A live run appends one line per cell, so a
 * kill mid-write can leave a partial last line — that is exactly the state a
 * resume must survive, not choke on.
 */
export function parseCallLog(text: string): ParsedCallLog {
  const records: CallRecord[] = []
  let skippedLines = 0
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    try {
      const value = JSON.parse(trimmed) as unknown
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        skippedLines += 1
        continue
      }
      const record = value as Partial<CallRecord>
      if (typeof record.id !== 'string' || typeof record.ok !== 'boolean') {
        skippedLines += 1
        continue
      }
      records.push(record as CallRecord)
    } catch {
      skippedLines += 1
    }
  }
  return { records, skippedLines }
}

/** The id a record belongs to; tolerates pre-existing ids or reconstructs one. */
export function cellKeyOf(
  record: Pick<CallRecord, 'id' | 'variantId' | 'store' | 'period' | 'filename'>
): string {
  return record.id && record.id.length > 0 ? record.id : cellId(record.variantId, record)
}

/** Classification of a recorded failure, classifying legacy rows on the fly. */
export function failureKindOf(record: CallRecord): CallFailureKind | null {
  if (record.ok) return null
  if (record.errorClass) return record.errorClass
  return classifyProviderError(record.error ?? '').kind
}

export interface ResumeState {
  succeeded: Set<string>
  /** Failed on a transient class — a rerun is expected to fill these. */
  transient: Set<string>
  /** Failed on auth/quota/400 — deterministic unless the key/request is fixed. */
  terminal: Set<string>
}

/**
 * Build the resume state from every recorded cell. Last record wins: a cell
 * that failed transiently and later succeeded is simply succeeded.
 */
export function buildResumeState(records: readonly CallRecord[]): ResumeState {
  const status = new Map<string, 'succeeded' | 'transient' | 'terminal'>()
  for (const record of records) {
    const key = cellKeyOf(record)
    if (record.ok) {
      status.set(key, 'succeeded')
      continue
    }
    const kind = failureKindOf(record)
    status.set(key, kind !== null && isTransientKind(kind) ? 'transient' : 'terminal')
  }
  const succeeded = new Set<string>()
  const transient = new Set<string>()
  const terminal = new Set<string>()
  for (const [key, value] of status) {
    if (value === 'succeeded') succeeded.add(key)
    else if (value === 'transient') transient.add(key)
    else terminal.add(key)
  }
  return { succeeded, transient, terminal }
}

export interface ResumeCounts {
  skippedSucceeded: number
  /** Recorded transient failures re-attempted (the recovery case). */
  retriedTransient: number
  /** Recorded deterministic failures re-attempted (worth it after a fix). */
  retriedTerminal: number
  newCells: number
}

export interface PendingSelection extends ResumeCounts {
  pending: RunCell[]
}

/**
 * Which cells a resume should send: everything except recorded successes. A
 * recorded failure is re-attempted — that IS the gap a resume exists to fill,
 * whether it failed on transport or on a key/config the operator may have
 * fixed since; only a success is work already paid for. The failure class is
 * still counted so the pre-run print is explicit about what is being retried.
 */
export function selectPendingCells(
  cells: readonly RunCell[],
  state: ResumeState
): PendingSelection {
  const pending: RunCell[] = []
  let skippedSucceeded = 0
  let retriedTransient = 0
  let retriedTerminal = 0
  for (const cell of cells) {
    if (state.succeeded.has(cell.id)) {
      skippedSucceeded += 1
      continue
    }
    if (state.transient.has(cell.id)) retriedTransient += 1
    else if (state.terminal.has(cell.id)) retriedTerminal += 1
    pending.push(cell)
  }
  return {
    pending,
    skippedSucceeded,
    retriedTransient,
    retriedTerminal,
    newCells: pending.length - retriedTransient - retriedTerminal,
  }
}

export interface EffectiveCalls {
  /** One record per cell (the last one written); chronological order. */
  records: CallRecord[]
  /** True sends across every record, retries included. */
  sent: number
  retries: number
}

/**
 * Collapse calls.jsonl to one record per cell. A resumed run writes a second
 * record for a cell that failed and then succeeded; scoring must count the
 * cell once and meter both sends.
 */
export function effectiveRecords(records: readonly CallRecord[]): EffectiveCalls {
  const byKey = new Map<string, CallRecord>()
  let sent = 0
  let retries = 0
  for (const record of records) {
    const attempts = Math.max(1, Math.trunc(record.attempts ?? 1))
    sent += attempts
    retries += attempts - 1
    const key = cellKeyOf(record)
    byKey.delete(key)
    byKey.set(key, record)
  }
  return { records: [...byKey.values()], sent, retries }
}

export interface FailureTally {
  /** Transient provider-side failures: unavailable/rate_limit/timeout/network. */
  provider: number
  /** Deterministic failures that need an operator fix: auth/quota/400/fatal. */
  config: number
  providerByKind: Partial<Record<CallFailureKind, number>>
  configByKind: Partial<Record<CallFailureKind, number>>
}

/** Split failed cells into provider-side (retryable) and configuration-side. */
export function tallyFailures(records: readonly CallRecord[]): FailureTally {
  const tally: FailureTally = { provider: 0, config: 0, providerByKind: {}, configByKind: {} }
  for (const record of records) {
    const kind = failureKindOf(record)
    if (kind === null) continue
    if (isTransientKind(kind)) {
      tally.provider += 1
      tally.providerByKind[kind] = (tally.providerByKind[kind] ?? 0) + 1
    } else {
      tally.config += 1
      tally.configByKind[kind] = (tally.configByKind[kind] ?? 0) + 1
    }
  }
  return tally
}

/**
 * Restrict pages to those whose id contains one of the substrings. Ids are
 * matched case-insensitively as `<store>/<filename>` and the full
 * `<store>/<period>/<filename>`, so `--only hypermart/JAWA` is enough (the
 * compact period is an implementation detail) but a single page can still be
 * pinned with the full key.
 */
export function filterPagesByOnly(pages: readonly PageRef[], only: readonly string[]): PageRef[] {
  const needles = only.map((value) => value.trim().toLowerCase()).filter(Boolean)
  if (needles.length === 0) return [...pages]
  return pages.filter((page) => {
    const haystacks = [
      `${page.store}/${page.filename}`,
      `${page.store}/${page.period}/${page.filename}`,
      page.filename,
    ].map((value) => value.toLowerCase())
    return needles.some((needle) => haystacks.some((haystack) => haystack.includes(needle)))
  })
}

/** The identity block `run` writes to matrix.json (and `score` reads back). */
export interface RunMatrixFile {
  generatedAt: string
  model: string
  maxCalls: number
  totalCalls: number
  candidate?: string | null
  candidateHash?: string | null
  candidatePages?: number
  /**
   * `OCR_PROMPT_HASH` of the SHIPPING prompt (`src/ocr/vision.ts`) when the run
   * started (issue #50). The `current` arm sends that prompt, so resuming a run
   * after a prompt edit would mix two prompts in one agreement table; the CLI
   * refuses that. Absent on runs written before the field existed.
   */
  shippingPromptHash?: string
  pinnedPages?: number
  /** Pinned repeats planned by the run (>= 2 is what measures determinism). */
  pinnedRepeats?: number
  dropped?: string[]
  variants: { id: string; prompt: string; config: string; pages: number }[]
  /** Retry/timeout policy of the latest invocation (absent on older runs). */
  retries?: number
  retryBackoffMs?: number
  timeoutMs?: number
  lastRun?: LastRunInfo
}

export interface LastRunInfo {
  at: string
  only: string[]
  resume: ResumeCounts | null
  sent: number
  retries: number
  /**
   * Set when the invocation stopped before covering the matrix because the
   * account cannot continue (hard quota or a dead key). Persisted so the run
   * directory can say WHY cells are missing long after the stderr line is
   * gone; absent on older runs and on runs that simply finished.
   */
  stoppedByKind?: 'quota' | 'auth' | null
  /** Cells this invocation left unsent (a stop or the --max-calls cap). */
  notAttempted?: number
}

/**
 * The `matrix.json` identity block a run writes: the run-wide flags and the
 * planned variants. Extracted from the CLI entrypoint so the identity rules are
 * testable (main.ts runs at import time). `shippingPromptHash` is today's
 * `OCR_PROMPT_HASH`, passed in by the caller so this module stays free of the
 * pipeline's SDK imports.
 */
export function matrixMeta(input: {
  prior: RunMatrixFile | undefined
  current: { totalCalls: number; dropped: string[]; variants: PlannedVariant[] }
  model: string
  maxCalls: number
  candidateFile: string | undefined
  candidateHash: string | null
  retries: number
  retryBackoffMs: number
  timeoutMs: number
  lastRun?: LastRunInfo
  /** `OCR_PROMPT_HASH` of the prompt this build ships (issue #50). */
  shippingPromptHash: string
}): RunMatrixFile {
  const candidatePages =
    input.current.variants.find((variant) => variant.id === 'candidate')?.pages.length ?? 0
  const pinnedVariants = input.current.variants.filter(
    (variant) => pinnedRepeatOf(variant.id) !== null
  )
  const pinnedPages = pinnedVariants[0]?.pages.length ?? 0
  const matrix: RunMatrixFile = {
    generatedAt: input.prior?.generatedAt ?? new Date().toISOString(),
    model: input.model,
    maxCalls: input.maxCalls,
    // A resumed run keeps the original matrix identity: its variants and total
    // describe the whole run, while --only may target a subset this time.
    totalCalls: input.prior?.totalCalls ?? input.current.totalCalls,
    candidate: input.candidateFile ?? null,
    candidateHash: input.candidateHash,
    candidatePages: input.prior?.candidatePages ?? candidatePages,
    pinnedPages: input.prior?.pinnedPages ?? pinnedPages,
    pinnedRepeats: input.prior?.pinnedRepeats ?? Math.max(1, pinnedVariants.length),
    dropped: input.prior?.dropped ?? input.current.dropped,
    retries: input.retries,
    retryBackoffMs: input.retryBackoffMs,
    timeoutMs: input.timeoutMs,
    variants:
      input.prior?.variants ??
      input.current.variants.map((variant) => ({
        id: variant.id,
        prompt: variant.prompt,
        config: variant.config,
        pages: variant.pages.length,
      })),
  }
  // Issue #50: the shipping prompt this run's `current` cells send. A resume
  // keeps whatever the run recorded (the CLI guard proved it matches, or
  // warned that the run predates the field) — re-stamping today's hash would
  // make a mixed run look uniform.
  const shippingPromptHash = input.prior ? input.prior.shippingPromptHash : input.shippingPromptHash
  if (shippingPromptHash !== undefined) matrix.shippingPromptHash = shippingPromptHash
  if (input.lastRun) matrix.lastRun = input.lastRun
  return matrix
}

/** Recover the matrix-shaping flags of an earlier run so resume is reproducible. */
export function matrixSettingsFrom(matrix: RunMatrixFile): {
  repeats: number
  pinnedPages: number
  pinnedRepeats: number
  candidatePages: number
  candidateSchema: boolean
} {
  let repeats = 0
  let pinnedPages = 0
  let pinnedRepeats = 0
  for (const variant of matrix.variants) {
    const match = /^current-r(\d+)$/.exec(variant.id)
    if (match) repeats = Math.max(repeats, Number.parseInt(match[1]!, 10))
    // A pinned variant's planned page count comes from the variants
    // themselves, so a run whose pinned probe was budget-trimmed resumes at
    // the trimmed size. The id protocol itself lives in matrix.ts.
    const pinned = pinnedRepeatOf(variant.id)
    if (pinned !== null) {
      pinnedRepeats = Math.max(pinnedRepeats, pinned)
      pinnedPages = Math.max(pinnedPages, variant.pages)
    }
  }
  return {
    repeats: Math.max(1, repeats),
    pinnedPages: pinnedPages > 0 ? pinnedPages : (matrix.pinnedPages ?? 0),
    pinnedRepeats: Math.max(1, pinnedRepeats),
    candidatePages: matrix.candidatePages ?? 0,
    candidateSchema: matrix.variants.some(
      (variant) => variant.id === 'candidate' && variant.config === 'candidate'
    ),
  }
}

/** Stable page-set fingerprint used to warn when a resume changes the plan. */
export function planPageFingerprint(plan: Pick<LabRunPlan, 'pages'>): string {
  return [...plan.pages]
    .map((page) => `${page.store}/${page.period}/${page.filename}`)
    .sort()
    .join('\n')
}

/**
 * A generation config reduced to a comparable fingerprint: undefined values
 * dropped and keys sorted, so the same config records identically however it
 * was built. `{}` (the pre-fix `default` arm) and `{temperature: 0, seed: 42}`
 * are deliberately different fingerprints.
 */
export function generationFingerprint(generation: CallRecord['generation'] | undefined): string {
  const entries = Object.entries(generation ?? {})
    .filter(([, value]) => value !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return JSON.stringify(Object.fromEntries(entries))
}

/**
 * What each variant actually SENT, from the call log. A resume must reproduce
 * the run's config, not only its cells: the OCR prompt lab verdict §2 changed
 * the `default` arm from provider defaults to production's
 * `deterministicConfig()`, so filling an old run's gaps would mix two sampling
 * configs under one variant id and make every agreement number
 * unattributable. Keyed by variantId (all cells of a variant share the config).
 */
export function recordedGenerations(records: readonly CallRecord[]): Map<string, string> {
  const fingerprints = new Map<string, string>()
  for (const record of records) {
    if (!fingerprints.has(record.variantId)) {
      fingerprints.set(record.variantId, generationFingerprint(record.generation))
    }
  }
  return fingerprints
}
