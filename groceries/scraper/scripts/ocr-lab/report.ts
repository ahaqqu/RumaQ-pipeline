// Derive the proposed run-report metrics block from what the box keeps today:
// status.json (last run), rejected-items.log (append-only), catalog.json
// (published identities + last prices). Read-only: this module never writes.
//
// The point is the SPEC: the same JSON shape is what the pipeline should carry
// (docs/AI-PROMPT-REVIEW.md §2). Where a number cannot be derived from the
// current state files, it is null — never guessed.

import { normalizeName } from '../../src/match/normalize.js'
import type {
  FailureCode,
  FailureCodeName,
  MetricsReport,
  PromptMetrics,
  QualityMetrics,
  RejectCounts,
  RejectedLogSummary,
  RunMetrics,
  StoreMetrics,
} from './types.js'

type Json = Record<string, unknown>

function asRecord(value: unknown): Json | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Json)
    : null
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

/**
 * Classify a failure message into the monitor vocabulary. The FIRST match wins
 * (publish errors often embed a store message, so the most specific code is
 * checked first). Keep this list aligned with the run-report contract and the
 * `failure.code` enum in docs/AI-PROMPT-REVIEW.md §5.3. `embedding_quota` is
 * the owner-directed fail-before-publish class (implementation tracked
 * separately from this docs/harness PR).
 */
export function classifyFailure(message: string | null | undefined): FailureCode | null {
  if (!message) return null
  // Status error strings are written to disk and printed by `report`; redact
  // credential-shaped query parameters and Gemini API keys as a second line of
  // defence (the run path already sanitizes its own errors).
  const text = message
    .replace(/([?&](?:key|api_key|token)=)[^&\s]+/gi, '$1[redacted]')
    .replace(/\bAIza[0-9A-Za-z_-]{35}\b/g, '[redacted]')
  const code = ((): FailureCodeName => {
    if (/embedding[^.]*quota|quota[^.]*embedding|Embedding quota/i.test(text)) {
      return 'embedding_quota'
    }
    if (/ChainExhausted|all \d+ chain rungs exhausted/i.test(text)) return 'ocr_chain_exhausted'
    if (/quota|429/i.test(text)) return 'ocr_quota'
    if (/BrowserTierRequired|Incapsula|proxy is required/i.test(text)) return 'browser_tier'
    if (/HTTP 401|HTTP 403|rejected credentials/i.test(text)) return 'publish_auth'
    if (/HTTP 413|Oversize|oversize/i.test(text)) return 'publish_oversize'
    if (/HTTP 5\d\d|PublishHttpStatus/i.test(text)) return 'publish_http'
    if (/PublishRejected/i.test(text)) return 'publish_rejected'
    if (/ocr[^.]*timeout|timeout[^.]*ocr|OcrError[^.]*timed out/i.test(text)) {
      return 'ocr_timeout'
    }
    if (/PdfRenderError|ScrapeStructureError|FetchError|FetchTransport|timeout/i.test(text)) {
      return 'fetch_failure'
    }
    return 'store_failure'
  })()
  return { code, message: text }
}

function classifyStatusFailure(status: Json | null): FailureCode | null {
  if (!status) return null
  const stage = asString(status.stage)
  if (stage && stage !== 'done') {
    return { code: 'run_incomplete', message: `run stopped at stage "${stage}"` }
  }
  const stores = asRecord(status.stores) ?? {}
  for (const entry of Object.values(stores)) {
    const record = asRecord(entry)
    const error = record ? asString(record.error) : null
    const failure = classifyFailure(error)
    if (failure) return failure
  }
  return null
}

/** Warning text the pipeline already emits for a zero-card page/campaign. */
const EMPTY_PAGE_RE = /0 (?:product cards|promo campaigns|items)/i

function qualityFromCatalog(catalog: unknown, store: string): QualityMetrics {
  const empty: QualityMetrics = {
    source: 'none',
    items: 0,
    unitMissing: 0,
    brandMissing: 0,
    promoMissing: null,
    duplicateNameRate: 0,
    medianPrice: null,
  }
  const root = asRecord(catalog)
  if (!root) return empty
  const entriesRoot = root.entries
  const entries: Json[] = Array.isArray(entriesRoot)
    ? entriesRoot.map(asRecord).filter((e): e is Json => e !== null)
    : Object.values(asRecord(entriesRoot) ?? {})
        .map(asRecord)
        .filter((e): e is Json => e !== null)
  const list = entries.filter((entry) => asString(entry.lastStoreSlug) === store)
  if (list.length === 0) return empty
  let unitMissing = 0
  let brandMissing = 0
  const prices: number[] = []
  const nameSeen = new Map<string, number>()
  for (const entry of list) {
    if (!asString(entry.unit)) unitMissing += 1
    if (!asString(entry.brand)) brandMissing += 1
    const price = asNumber(entry.lastPrice)
    if (price !== null) prices.push(price)
    // Duplicate identity must use the same normalized key as the review
    // (unit-agnostic), otherwise the report's rate is not comparable to the
    // 22-entry / 2.2% figure. Rate = share of rows that belong to a duplicate
    // group, not the number of extra rows.
    const name = normalizeName(asString(entry.name) ?? '')
    if (name.length > 0) nameSeen.set(name, (nameSeen.get(name) ?? 0) + 1)
  }
  let duplicateEntries = 0
  for (const count of nameSeen.values()) if (count > 1) duplicateEntries += count
  prices.sort((a, b) => a - b)
  return {
    source: 'catalog-last-sighting',
    items: list.length,
    unitMissing,
    brandMissing,
    promoMissing: null,
    duplicateNameRate: list.length === 0 ? 0 : duplicateEntries / list.length,
    medianPrice: prices.length === 0 ? null : prices[Math.floor(prices.length / 2)]!,
  }
}

function rejectsFromStatusEntry(entry: Json): { rejects: RejectCounts; total: number } {
  const rejects: RejectCounts = {
    price_missing: 0,
    price_invalid: 0,
    name_too_short: 0,
    other: 0,
  }
  let total = asNumber(entry.itemsRejected) ?? 0
  const rejectedItems = asArray(entry.rejectedItems)
  for (const raw of rejectedItems) {
    const record = asRecord(raw)
    const reason = asString(record?.reason) ?? ''
    if (reason.startsWith('price_invalid')) rejects.price_invalid += 1
    else if (reason === 'price_missing') rejects.price_missing += 1
    else if (reason === 'name_too_short') rejects.name_too_short += 1
    else rejects.other += 1
  }
  // status.json carries only the first REJECTED_ITEMS_CAP reasons; the true
  // count stays in itemsRejected. If the sample is short, leave the histogram
  // as the sampled floor and let the log fill it where available.
  const sampled =
    rejects.price_missing + rejects.price_invalid + rejects.name_too_short + rejects.other
  if (total < sampled) total = sampled
  return { rejects, total }
}

export function parseRejectedLog(
  text: string | null,
  options: { path?: string | null; since?: string | null; until?: string | null } = {}
): RejectedLogSummary {
  const summary: RejectedLogSummary = {
    path: options.path ?? null,
    lines: 0,
    from: null,
    to: null,
    byStore: {},
    byReason: {},
    topPages: [],
  }
  if (!text) return summary
  const pageCounts = new Map<string, number>()
  for (const line of text.split('\n')) {
    if (line.trim().length === 0) continue
    const [timestamp, store, source, , reason = ''] = line.split('\t')
    if (!timestamp || !store) continue
    if (options.since && timestamp < options.since) continue
    if (options.until && timestamp > options.until) continue
    summary.lines += 1
    if (!summary.from || timestamp < summary.from) summary.from = timestamp
    if (!summary.to || timestamp > summary.to) summary.to = timestamp
    summary.byStore[store] = (summary.byStore[store] ?? 0) + 1
    const bucket = reason.split(':')[0]!.trim() || 'unknown'
    summary.byReason[bucket] = (summary.byReason[bucket] ?? 0) + 1
    const page = `${store}/${source ?? '?'}`
    pageCounts.set(page, (pageCounts.get(page) ?? 0) + 1)
  }
  summary.topPages = [...pageCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([page, count]) => ({ page, count }))
  return summary
}

/** Log-derived rejects per store (the complete histogram when the log covers the run). */
export function rejectsFromLog(
  text: string | null,
  store: string,
  options: { since?: string | null; until?: string | null } = {}
): { rejects: RejectCounts; total: number } {
  const rejects: RejectCounts = {
    price_missing: 0,
    price_invalid: 0,
    name_too_short: 0,
    other: 0,
  }
  let total = 0
  if (!text) return { rejects, total }
  for (const line of text.split('\n')) {
    if (line.trim().length === 0) continue
    const [timestamp, lineStore, , , reason = ''] = line.split('\t')
    if (!timestamp || lineStore !== store) continue
    if (options.since && timestamp < options.since) continue
    if (options.until && timestamp > options.until) continue
    total += 1
    if (reason.startsWith('price_invalid')) rejects.price_invalid += 1
    else if (reason === 'price_missing') rejects.price_missing += 1
    else if (reason === 'name_too_short') rejects.name_too_short += 1
    else rejects.other += 1
  }
  return { rejects, total }
}

export function buildMetricsReport(input: {
  status: unknown
  prompt: PromptMetrics
  /** Optional row filter; undefined/empty means every store in status. */
  stores?: readonly string[] | null
  rejectedLogText?: string | null
  rejectedLogPath?: string | null
  catalog?: unknown | null
  since?: string | null
  until?: string | null
  now?: Date
}): MetricsReport {
  const status = asRecord(input.status)
  const storesRoot = asRecord(status?.stores) ?? {}
  // Without an explicit window, assume the log only covers this run: otherwise
  // a last-run status silently inherits an older run's rejects for every store
  // name that recurs. The review's explicit `--since` still overrides.
  const since = input.since ?? asString(status?.runStartedAt)
  const until = input.until ?? null
  const log = parseRejectedLog(input.rejectedLogText ?? null, {
    path: input.rejectedLogPath ?? null,
    since,
    until,
  })
  const matchRoot = asRecord(status?.match)
  const match: RunMetrics['match'] = matchRoot
    ? {
        exact: asNumber(matchRoot.exact) ?? 0,
        embedding: asNumber(matchRoot.embedding) ?? 0,
        ai: asNumber(matchRoot.ai) ?? 0,
        solo: asNumber(matchRoot.solo) ?? 0,
        provisional: asNumber(matchRoot.provisionalMatches) ?? 0,
        verifierPairs: asNumber(matchRoot.verifierPairs) ?? 0,
        verifierCalls: asNumber(matchRoot.verifierCalls) ?? 0,
        embeddingsDegraded: matchRoot.embeddingsDegraded === true,
        reviewItems: asNumber(matchRoot.reviewItems) ?? 0,
      }
    : null
  const publishRoot = asRecord(status?.publish)
  const stores: StoreMetrics[] = []
  const storeFilter = input.stores && input.stores.length > 0 ? new Set(input.stores) : null
  for (const [store, raw] of Object.entries(storesRoot)) {
    if (storeFilter && !storeFilter.has(store)) continue
    const entry = asRecord(raw)
    if (!entry) continue
    const warnings = asArray(entry.warnings).map((w) => String(w))
    const fromStatus = rejectsFromStatusEntry(entry)
    const fromLog = rejectsFromLog(input.rejectedLogText ?? null, store, {
      since,
      until,
    })
    // Prefer whichever source carries more reasons. A log that is complete for
    // the run is as large as itemsRejected; a status histogram is capped at 10.
    const statusSampled =
      fromStatus.rejects.price_missing +
      fromStatus.rejects.price_invalid +
      fromStatus.rejects.name_too_short +
      fromStatus.rejects.other
    const useLog = fromLog.total > statusSampled
    const rejects = useLog ? fromLog.rejects : fromStatus.rejects
    const rejectsSampled = useLog ? fromLog.total : statusSampled
    // itemsRejected is authoritative from status; the log may be a superset
    // (the status run is newer than the log's window) or a subset (the status
    // sample is capped at 10). Take the larger, never the smaller.
    const rejectedTotal = Math.max(fromStatus.total, fromLog.total)
    const accepted = asNumber(entry.itemsExtracted) ?? 0
    stores.push({
      store,
      pages: {
        found: asNumber(entry.pagesFound) ?? 0,
        failed: asString(entry.error) ? 1 : 0,
        empty: warnings.filter((w) => EMPTY_PAGE_RE.test(w)).length,
      },
      items: {
        accepted,
        rejected: rejectedTotal,
        rejectRate: accepted + rejectedTotal === 0 ? 0 : rejectedTotal / (accepted + rejectedTotal),
      },
      rejects,
      rejectsSampled,
      quality: qualityFromCatalog(input.catalog ?? null, store),
      provisionalMatches: asNumber(entry.provisionalMatches),
      failure: classifyFailure(asString(entry.error)),
    })
  }
  stores.sort((a, b) => a.store.localeCompare(b.store))
  const runFailure = classifyStatusFailure(status)
  return {
    generatedAt: (input.now ?? new Date()).toISOString(),
    run: {
      startedAt: asString(status?.runStartedAt),
      finishedAt: null,
      stage: asString(status?.stage),
      prompt: input.prompt,
      publish: publishRoot
        ? {
            mode: asString(publishRoot.mode) ?? 'unknown',
            accepted: asNumber(publishRoot.accepted),
            skipped: asNumber(publishRoot.skipped),
          }
        : null,
      match,
      failure: runFailure,
    },
    stores,
    rejectedLog: log,
  }
}

/** Human-readable rendering for the owner review + the chat summary. */
export function renderMetricsMarkdown(report: MetricsReport): string {
  const lines: string[] = []
  lines.push('# Run metrics (derived)')
  lines.push('')
  lines.push(`- run started: ${report.run.startedAt ?? 'unknown'}`)
  lines.push(`- stage: ${report.run.stage ?? 'unknown'}`)
  lines.push(
    `- prompt: ${report.run.prompt.model} ${report.run.prompt.promptHash} ` +
      `schema=${report.run.prompt.responseSchema ? 'on' : 'off'} ` +
      `temperature=${report.run.prompt.temperature ?? 'default'} ` +
      `seed=${report.run.prompt.seed ?? 'default'}`
  )
  if (report.run.failure) {
    lines.push(`- failure: **${report.run.failure.code}** — ${report.run.failure.message}`)
  }
  if (report.run.publish) {
    lines.push(
      `- publish: ${report.run.publish.mode} accepted=${report.run.publish.accepted ?? '?'} ` +
        `skipped=${report.run.publish.skipped ?? '?'}`
    )
  }
  if (report.run.match) {
    const m = report.run.match
    lines.push(
      `- match: ${m.exact} exact, ${m.embedding} embedding, ${m.ai} ai, ${m.solo} solo, ` +
        `${m.provisional} provisional, ${m.reviewItems} review` +
        (m.embeddingsDegraded ? ' — embeddings degraded' : '')
    )
  }
  lines.push('')
  lines.push(
    '| store | pages | failed | empty | accepted | rejected | reject sample | price_missing | price_invalid | name_short | unit_missing* | dup_rate* | median_price* | provisional | failure |'
  )
  lines.push(
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |'
  )
  for (const store of report.stores) {
    lines.push(
      `| ${store.store} | ${store.pages.found} | ${store.pages.failed} | ${store.pages.empty} | ` +
        `${store.items.accepted} | ${store.items.rejected} | ${store.rejectsSampled}/${store.items.rejected} | ` +
        `${store.rejects.price_missing} | ${store.rejects.price_invalid} | ${store.rejects.name_too_short} | ` +
        `${store.quality.items === 0 ? 'n/a' : store.quality.unitMissing} | ` +
        `${store.quality.items === 0 ? 'n/a' : (100 * store.quality.duplicateNameRate).toFixed(1) + '%'} | ` +
        `${store.quality.medianPrice ?? 'n/a'} | ` +
        `${store.provisionalMatches ?? 'n/a'} | ${store.failure?.code ?? '—'} |`
    )
  }
  lines.push('')
  lines.push(
    '`*` catalog-derived last-sighting quality (the run itself does not carry these yet — §2 proposes adding them).'
  )
  lines.push(
    '`reject sample` = reasons in the histogram / `itemsRejected`; a smaller numerator is the status 10-row cap, not a complete histogram.'
  )
  lines.push('')
  lines.push(
    `rejected log: ${report.rejectedLog.lines} line(s) ${report.rejectedLog.from ?? '?'} → ${report.rejectedLog.to ?? '?'}` +
      ` | ${Object.entries(report.rejectedLog.byStore)
        .map(([store, n]) => `${store}=${n}`)
        .join(', ')}`
  )
  return lines.join('\n') + '\n'
}
