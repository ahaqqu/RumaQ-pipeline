// Safety guards for the pipeline lab (issue #161).
//
// Two independent fences prove a lab run never leaves the box:
//
//   1. `createPublishGuard()` — the ONLY fetch the pipeline may use for its
//      publish-side traffic. A dry run already skips brochure PUTs and the run
//      report, so the only expected call is the §6.3 canonical-index GET. That
//      GET is answered with a synthetic 503, which makes the pipeline take its
//      production cache-fallback path against the seeded snapshot instead of
//      contacting the real ingest host. ANY other call — a POST/PUT/PATCH/
//      DELETE, or even a GET to another route — is recorded and refused with a
//      `LabIsolationError`, so a future pipeline change cannot quietly start
//      publishing from the lab. `assertClean()` is the after-the-fact proof
//      recorded in run.json (`mutatingCalls` must be 0).
//
//   2. `CallBudget` + client wrappers — a shared counter over the four AI
//      stages. Every client invocation is metered INSIDE the Effect, so a
//      retry is metered too; past the cap the wrapper fails with the stage's
//      own typed error (a non-retryable `OpenRouterError` / `DecisionError`),
//      which makes the pipeline fail through its normal path instead of the
//      lab inventing a new one. `snapshot()` is what run.json records.

import { Effect } from 'effect'

import type { DecisionAnswer, DecisionClient } from '../../src/categorize/decision.js'
import { DecisionError } from '../../src/categorize/decision.js'
import type { FetchLike } from '../../src/publish/client.js'
import {
  OpenRouterError,
  type ChatClient,
  type ChatRequest,
  type ChatResult,
  type EmbeddingsClient,
  type EmbedRequest,
  type EmbedResult,
} from '../../src/util/openrouter.js'

/** The relative route the pipeline GETs for the canonical index (§6.3). */
export const CANONICAL_INDEX_PATH = '/api/internal/canonical-index'

/** A publish-side call the lab refuses to make. */
export class LabIsolationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'LabIsolationError'
  }
}

/** One fetch the guarded publish client saw, recorded in run.json. */
export interface GuardedFetchCall {
  method: string
  url: string
}

export interface PublishGuard {
  /** Pass as `PipelineOptions.publishFetch`. */
  fetch: FetchLike
  /** Every call attempted through the guard, in order. */
  calls: GuardedFetchCall[]
  /** Calls whose method is not GET (must stay 0). */
  mutatingCalls: number
  /** Throws `LabIsolationError` when any call was not the allowed index GET. */
  assertClean: () => void
}

function isCanonicalIndexUrl(url: string): boolean {
  try {
    return new URL(url).pathname.endsWith(CANONICAL_INDEX_PATH)
  } catch {
    return false
  }
}

function syntheticIndexUnavailable(): Response {
  // 503 (not a 4xx) is deliberate: it is the retryable class, so the pipeline
  // exercises the same retry-then-cache-fallback path a real ingest outage
  // takes. No body is read when `ok` is false.
  return new Response(JSON.stringify({ error: 'pipeline-lab: synthetic canonical-index 503' }), {
    status: 503,
    headers: { 'content-type': 'application/json' },
  })
}

/**
 * The guarded `publishFetch`. Every call is recorded; only the canonical-index
 * GET is answered (synthetically), everything else throws.
 */
export function createPublishGuard(): PublishGuard {
  const calls: GuardedFetchCall[] = []
  let mutatingCalls = 0
  const fetch: FetchLike = async (url, init) => {
    const method = (init?.method ?? 'GET').toUpperCase()
    calls.push({ method, url })
    if (method === 'GET' && isCanonicalIndexUrl(url)) return syntheticIndexUnavailable()
    if (method !== 'GET') mutatingCalls += 1
    throw new LabIsolationError(
      `pipeline-lab isolation: refused ${method} ${url} — a lab run may only GET ` +
        `${CANONICAL_INDEX_PATH} (synthetic 503); publishing is forced off`
    )
  }
  return {
    fetch,
    calls,
    get mutatingCalls() {
      return mutatingCalls
    },
    assertClean() {
      const violations = calls.filter(
        (call) => !(call.method === 'GET' && isCanonicalIndexUrl(call.url))
      )
      if (violations.length === 0) return
      throw new LabIsolationError(
        `pipeline-lab isolation: ${violations.length} refused publish call(s) reached the ` +
          `guard (${violations.map((call) => `${call.method} ${call.url}`).join(', ')})`
      )
    },
  }
}

/** The four AI stages the cap covers. */
export type LabCallStage = 'ocr' | 'verifier' | 'embedding' | 'decision'

export interface CallBudgetSnapshot {
  maxCalls: number
  used: number
  byStage: Partial<Record<LabCallStage, number>>
}

/**
 * A shared call counter over the four AI clients. `take()` is the only way to
 * spend a call; it is called when the wrapped effect RUNS, not when it is
 * built, so a retry spends another call.
 */
export class CallBudget {
  readonly maxCalls: number
  private usedCount = 0
  private readonly perStage: Record<LabCallStage, number> = {
    ocr: 0,
    verifier: 0,
    embedding: 0,
    decision: 0,
  }

  constructor(maxCalls: number) {
    if (!Number.isInteger(maxCalls) || maxCalls < 1) {
      throw new Error(`lab call budget must be a positive integer, got ${String(maxCalls)}`)
    }
    this.maxCalls = maxCalls
  }

  /** Spend one call; false when the cap is already reached. */
  take(stage: LabCallStage): boolean {
    if (this.usedCount >= this.maxCalls) return false
    this.usedCount += 1
    this.perStage[stage] += 1
    return true
  }

  used(): number {
    return this.usedCount
  }

  snapshot(): CallBudgetSnapshot {
    return {
      maxCalls: this.maxCalls,
      used: this.usedCount,
      byStage: Object.fromEntries(
        Object.entries(this.perStage).filter(([, count]) => count > 0)
      ) as Partial<Record<LabCallStage, number>>,
    }
  }

  /** The exact refusal text, recorded in the run's failure and the README. */
  deniedMessage(stage: LabCallStage): string {
    return (
      `pipeline-lab call budget exhausted: ${this.usedCount} of ${this.maxCalls} call(s) ` +
      `used (stage ${stage}); raise --max-calls to continue`
    )
  }
}

function deniedOpenRouterError(budget: CallBudget, stage: LabCallStage): OpenRouterError {
  // Non-retryable on purpose: a spent cap must not be retried into another
  // ladder, and the stage's normal fail-closed path is what the lab wants.
  return new OpenRouterError({ message: budget.deniedMessage(stage), retryable: false })
}

/** Wrap an OCR or verifier chat client with the shared budget. */
export function wrapChatClient(
  client: ChatClient,
  budget: CallBudget,
  stage: 'ocr' | 'verifier'
): ChatClient {
  return {
    chat(request: ChatRequest): Effect.Effect<ChatResult, OpenRouterError> {
      return Effect.suspend(() =>
        budget.take(stage)
          ? client.chat(request)
          : Effect.fail(deniedOpenRouterError(budget, stage))
      )
    },
  }
}

/** Wrap the embedding client with the shared budget. */
export function wrapEmbeddingClient(
  client: EmbeddingsClient,
  budget: CallBudget
): EmbeddingsClient {
  return {
    embed(request: EmbedRequest): Effect.Effect<EmbedResult, OpenRouterError> {
      return Effect.suspend(() =>
        budget.take('embedding')
          ? client.embed(request)
          : Effect.fail(deniedOpenRouterError(budget, 'embedding'))
      )
    },
  }
}

/** Wrap the decision client with the shared budget. */
export function wrapDecisionClient(client: DecisionClient, budget: CallBudget): DecisionClient {
  return {
    classify(name: string): Effect.Effect<DecisionAnswer, DecisionError> {
      return Effect.suspend(() =>
        budget.take('decision')
          ? client.classify(name)
          : Effect.fail(new DecisionError({ message: budget.deniedMessage('decision') }))
      )
    },
  }
}
