// Issue #537: the run report's TYPED failure projection.
//
// One concern in one place: turning the pipeline's own errors and its
// run-level `PipelineFailure` codes into the contract's closed
// `RunFailureCode` vocabulary, and bounding the human `message` to the cap the
// strict ingest enforces. It lives here rather than inline in pipeline.ts (a
// ~3k-line orchestrator) because it is pure data mapping — no clock, no
// status, no Effect — and because the message cap is a SAFETY guard: an
// over-cap value would 400 the WHOLE report at the strict ingest and the
// monitor would then see nothing at all, so it needs a test of its own rather
// than a scenario inside a full pipeline harness.
//
// The report's free-text `error` is untouched by this module: humans and
// journald still read the sentence (docs/DEPLOY.md).

import {
  RUN_FAILURE_LIMITS,
  type RunFailure,
  type RunFailureCode,
  type RunReportStore,
} from '@rumaq/contract'

import { AntiBotChallenge, BrowserTierRequired } from '../fetch/errors.js'
import { OcrError, VisionModelError } from '../ocr/vision.js'
import type { PipelineFailureCode, PipelineStage } from '../pipeline.js'

/**
 * The store's typed failure as the run report carries it — derived from the
 * contract schema (`RunReportStore['failure']`) rather than mirrored by hand,
 * so the producer cannot drift from the contract it validates against.
 */
export type StoreFailure = NonNullable<RunReportStore['failure']>

/**
 * Build one store's typed failure, truncating the human message to the
 * contract's cap. The message is a nested error string of unbounded length; an
 * over-cap copy would 400 the WHOLE report at the strict ingest and the
 * monitor would then see nothing at all. status.json keeps `error`
 * untruncated — only the report copy is bounded.
 */
export function storeFailure(
  store: string,
  code: RunFailureCode,
  message: string,
  options: { blocked?: boolean } = {}
): StoreFailure {
  return {
    store,
    code,
    message: truncateFailureMessage(message),
    ...(options.blocked ? { blocked: true } : {}),
  }
}

/**
 * The typed code for a store's scrape error. A bot challenge is `blocked`
 * regardless of the proxy configuration — it is an external outcome (the store
 * refuses this egress), not a pipeline bug, and the run must not fail on it
 * (pipeline #75). The vision ladder's failures are `ocr_failed`; everything
 * else is `other` until it earns its own class. The two budget classes never
 * reach here: the store loop's race decides them.
 */
export function scrapeFailureCode(error: unknown): RunFailureCode {
  if (error instanceof BrowserTierRequired || error instanceof AntiBotChallenge) return 'blocked'
  if (error instanceof OcrError || error instanceof VisionModelError) return 'ocr_failed'
  return 'other'
}

/**
 * The run-level report failure a `PipelineFailure` produces, or null when the
 * run-level summary should carry none. `store_failed` is null on purpose: that
 * failure IS the per-store mirror (the report's `failures` array already lists
 * each store), so a synthetic run-level entry would only repeat them. The
 * store-less codes (`embedding_unavailable`, `publish_failed`) are the ones no
 * single store owns.
 *
 * `stage` is the resolved FAILING stage (see `failureStage`), not the last one
 * reached: a generic publish-stage failure must still be typed
 * `publish_failed`, and issue #106's re-attribution only moves store failures
 * (which return null here before the code mapping runs).
 */
export function runLevelFailure(
  failure: { code?: PipelineFailureCode; message: string } | undefined,
  stage: PipelineStage
): RunFailure | null {
  if (!failure) return null
  if (failure.code === 'store_failed') return null
  const code: RunFailureCode =
    failure.code === 'embedding_unavailable' || failure.code === 'embedding_quota'
      ? 'embedding_unavailable'
      : failure.code === 'publish_failed'
        ? 'publish_failed'
        : stage === 'publish'
          ? 'publish_failed'
          : 'other'
  return { store: null, code, message: truncateFailureMessage(failure.message) }
}

/**
 * Issue #106: the stage a run-level failure BELONGS to.
 *
 * The report's `stage` is the monitor's first answer to "where did it fail",
 * so it must name the stage that OWNS the failure — not the last stage the
 * run walked through. The two differ on a store failure: every store failure
 * is recorded inside the scrape loop (a fetch timeout, a run-deadline cut-off,
 * a bot block, a failed OCR page), and match/publish then run over whatever
 * was already staged. A fetch-only night therefore reached publish but did not
 * fail there; issue #106 (QA run #103) saw the monitor blame publish on a run
 * whose only failure was `fetch_timed_out` on alfamart.
 *
 * Every other code fails where the run stopped (an embedding abort in match,
 * `publish_failed` in publish, the run-start guards while still in scrape), so
 * the reached stage is the failing stage. "How far the run got" is not lost:
 * status.json keeps the `match`/`publish` blocks and the per-stage `timing`
 * that recorded the work after the store loop.
 *
 * Since issue #159 one class of store failure is recorded OUTSIDE the scrape
 * loop: the store's own publish phase, which runs at its completion boundary.
 * When every store that reds the night carries a typed `publish_failed`, the
 * stage is `publish` — the scrape re-attribution would blame a fetch that
 * actually succeeded. Any other mix (a scrape failure among them, or the
 * phase's own outbox-load `other`) keeps the #106 answer.
 */
export function failureStage(
  failure: { code?: PipelineFailureCode } | undefined,
  reachedStage: PipelineStage,
  failedStoreCodes?: readonly (RunFailureCode | undefined)[]
): PipelineStage {
  if (failure?.code !== 'store_failed') return reachedStage
  return failedStoreCodes !== undefined &&
    failedStoreCodes.length > 0 &&
    failedStoreCodes.every((code) => code === 'publish_failed')
    ? 'publish'
    : 'scrape'
}

/**
 * Cut a human sentence to the contract's `RUN_FAILURE_LIMITS.message` cap,
 * ending with an ellipsis so a truncated copy can never be mistaken for the
 * whole message. Both copies (per store, run level) go through this one rule.
 */
function truncateFailureMessage(message: string): string {
  const max = RUN_FAILURE_LIMITS.message
  return message.length > max ? `${message.slice(0, max - 1)}…` : message
}
