// Run-report client (haqita-integration.md §7.1): POST one report per
// finished live run — including failed runs, which are exactly the ones the
// admin scraping monitor exists to surface. Reporting is strictly best-effort:
// a monitor outage must never affect the pipeline's own exit code, so every
// failure here is logged and swallowed by the caller (Effect.ignore).

import type { IngestReceiptProduct, RunReport } from '@rumaq/contract'
import { Data, Effect } from 'effect'

import { publishRetryDefaults, withRetries } from '../util/retry.js'

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>

export class RunReportError extends Data.TaggedError('RunReportError')<{
  message: string
}> {}

export interface RunReportOptions {
  /** Full ingest endpoint URL (…/api/internal/ingest/prices); the runs
   * endpoint is derived from it unless RUMAQ_INGEST_RUNS_URL is set. */
  ingestUrl?: string
  ingestSecret?: string
  /** Override for the derived runs endpoint URL. */
  runsUrl?: string
  fetch?: FetchLike
  retries?: number
  backoffMs?: number
  /** Per-attempt timeout — short, because this POST must never stall a run. */
  timeoutMs?: number
  sleep?: (ms: number) => Promise<void>
  log?: (message: string) => void
}

export const DEFAULT_RUN_REPORT_TIMEOUT_MS = 15_000

/** /api/internal/ingest/prices → /api/internal/ingest/runs */
export function deriveRunsUrl(ingestUrl: string): string {
  return ingestUrl.replace(/\/prices$/, '/runs')
}

/** The publish outcome the report's receipt fields are derived from (§5). */
export interface PublishedReceipt {
  products?: readonly IngestReceiptProduct[]
  indexVersion?: number
}

/**
 * Issue #463: the run report's top-level receipt fields — the canonical index
 * version the run published at and the bounded `{created, existing}` product
 * summary. Counts only: the productKey → productId map stays in status.json
 * (§5), the monitor needs the shape of the outcome, not the identities. Both
 * counts are read off the same statuses the receipt carries, so
 * created + existing === receipt.products.length by construction.
 *
 * A v1/legacy publish has no receipt — a dry-run, or a POST that never
 * reached the backend — and then the fields are OMITTED, never sent as
 * null/zero: the contract's fields are additive-nullish (#463) and the
 * monitor reads absence as "no receipt". Spread the result into the report
 * literal; absent keys never reach the JSON body.
 */
export function receiptReportFields(
  publish: PublishedReceipt | null | undefined
): Pick<RunReport, 'indexVersion' | 'products'> {
  if (!publish) return {}
  const fields: Pick<RunReport, 'indexVersion' | 'products'> = {}
  if (publish.indexVersion !== undefined) fields.indexVersion = publish.indexVersion
  if (publish.products) {
    let created = 0
    let existing = 0
    for (const product of publish.products) {
      if (product.status === 'created') created += 1
      else existing += 1
    }
    fields.products = { created, existing }
  }
  return fields
}

function resolveConfig(options: RunReportOptions): { url: string; secret: string } | null {
  const secret = options.ingestSecret ?? process.env.RUMAQ_INGEST_SECRET
  const ingestUrl = options.ingestUrl ?? process.env.RUMAQ_INGEST_URL
  const url =
    options.runsUrl ??
    process.env.RUMAQ_INGEST_RUNS_URL ??
    (ingestUrl ? deriveRunsUrl(ingestUrl) : undefined)
  if (!url || !secret) return null
  return { url, secret }
}

export function postRunReport(
  report: RunReport,
  options: RunReportOptions
): Effect.Effect<void, RunReportError> {
  return Effect.suspend(() => {
    const config = resolveConfig(options)
    if (!config) {
      // Unconfigured monitor reporting is a no-op, not an error — local and
      // manual runs have nothing to report to.
      return Effect.void
    }
    const fetchFn = options.fetch ?? fetch
    // Deliberate deviation from the shared publish ladder (audit T1): ONE
    // extra attempt, not three — reporting is strictly best-effort (a monitor
    // outage must never stall a run), and the two-call behavior is pinned by
    // test/publish/runs.test.ts. The 5s backoff base stays shared.
    const { retries, backoffMs } = publishRetryDefaults(options, { retries: 1 })
    const timeoutMs = options.timeoutMs ?? DEFAULT_RUN_REPORT_TIMEOUT_MS
    const sleep =
      options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)))
    const log = options.log ?? (() => {})

    return withRetries(
      Effect.tryPromise({
        try: () =>
          fetchFn(config.url, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${config.secret}`,
            },
            body: JSON.stringify(report),
            signal: AbortSignal.timeout(timeoutMs),
          }),
        catch: (cause: unknown) =>
          new RunReportError({ message: `Run report POST failed: ${String(cause)}` }),
      }).pipe(
        Effect.flatMap((response) =>
          response.ok
            ? Effect.void
            : Effect.fail(
                new RunReportError({
                  message: `Run report endpoint returned HTTP ${response.status}`,
                })
              )
        )
      ),
      {
        retries,
        backoffMs,
        sleep,
        log,
        context: 'run-report',
      }
    ).pipe(
      Effect.map(() => {}),
      Effect.tap(() => Effect.sync(() => log('[run-report] reported run outcome')))
    )
  })
}
