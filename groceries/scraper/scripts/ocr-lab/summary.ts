// Run-summary and spot-check rendering for the OCR prompt lab.
//
// Split out of main.ts so the summary is unit-testable without importing the
// CLI entrypoint (which executes `main()` and can spend quota). The one rule
// this file exists to enforce: a provider-side failure must never read as a
// prompt-quality signal, so transport failures, configuration failures and
// content failures are counted in separate columns.

import { pageKey } from './sample.js'
import { aggregateVariant, compareScores, variantOf } from './score.js'
import { isTransientKind, tallyFailures, type FailureTally, type RunMatrixFile } from './runner.js'
import type {
  Agreement,
  CallFailureKind,
  CallRecord,
  LabRunPlan,
  PageScore,
  SpotCheckRow,
} from './types.js'

export interface RunSummaryInput {
  plan: LabRunPlan
  matrix: RunMatrixFile
  /** One record per cell (`effectiveRecords`), not one per send. */
  records: readonly CallRecord[]
  scores: readonly PageScore[]
  /** Sends across the whole run directory (retries included). */
  sent: number
  /** Retries across the whole run directory. */
  retries: number
  runDir: string
  /** Successful records whose raw text is missing on disk (unscorable). */
  missingRaw?: number
}

function pct(value: number): string {
  return `${(100 * value).toFixed(1)}%`
}

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0)
}

const PROVIDER_KINDS: readonly CallFailureKind[] = [
  'unavailable',
  'rate_limit',
  'timeout',
  'network',
]
const CONFIG_KINDS: readonly CallFailureKind[] = ['auth', 'quota', 'bad_request', 'fatal']

interface OutcomeRow {
  variantId: string
  planned: number
  attempted: number
  ok: number
  provider: number
  config: number
  invalidJson: number
  notAttempted: number
}

function outcomeRows(input: RunSummaryInput): OutcomeRow[] {
  const ids: string[] = input.matrix.variants.map((variant) => variant.id)
  const plannedById = new Map(input.matrix.variants.map((variant) => [variant.id, variant.pages]))
  for (const record of input.records) {
    if (!ids.includes(record.variantId)) {
      ids.push(record.variantId)
      plannedById.set(record.variantId, 0)
    }
  }
  return ids.map((variantId) => {
    const cells = input.records.filter((record) => record.variantId === variantId)
    const variantTally = tallyFailures(cells)
    const planned = plannedById.get(variantId) ?? 0
    return {
      variantId,
      planned,
      attempted: cells.length,
      ok: cells.filter((record) => record.ok).length,
      provider: variantTally.provider,
      config: variantTally.config,
      invalidJson: input.scores.filter((score) => score.variantId === variantId && !score.jsonOk)
        .length,
      notAttempted: Math.max(0, planned - cells.length),
    }
  })
}

function kindBreakdown(tally: FailureTally, kinds: readonly CallFailureKind[]): string {
  return kinds
    .map((kind) => {
      const count = isTransientKind(kind)
        ? (tally.providerByKind[kind] ?? 0)
        : (tally.configByKind[kind] ?? 0)
      return `${kind} ${count}`
    })
    .join(', ')
}

/**
 * Render summary.md. Deliberately separates:
 *   - provider-side failures (transient transport: 503/429/timeout/reset) —
 *     a flaky provider, worth `--resume`, never a prompt defect;
 *   - configuration failures (auth, hard quota, deterministic 400, dead
 *     model) — an operator fix, not transport noise;
 *   - content failures (a returned response that is not the expected JSON
 *     array) — that IS prompt/model output quality.
 */
export function renderRunSummary(input: RunSummaryInput): string {
  const lines: string[] = []
  const ids = [
    ...new Set([
      ...input.matrix.variants.map((variant) => variant.id),
      ...input.records.map((record) => record.variantId),
    ]),
  ]
  const attempted = input.records.length
  const ok = input.records.filter((record) => record.ok).length
  const tally = tallyFailures(input.records)
  const invalidJson = input.scores.filter((score) => !score.jsonOk).length
  const planned = input.matrix.totalCalls ?? attempted
  const notAttempted = Math.max(0, planned - attempted)
  const missingRaw = input.missingRaw ?? 0
  const lastRun = input.matrix.lastRun
  const rows = outcomeRows(input)

  lines.push('# OCR prompt lab — run summary')
  lines.push('')
  lines.push(`- model: \`${input.matrix.model}\``)
  lines.push(`- plan: ${input.plan.pages.length} page(s) (period ${input.plan.period})`)
  lines.push(
    `- matrix: ${input.matrix.variants.map((variant) => `${variant.id}=${variant.pages}`).join(', ')} ` +
      `→ ${planned} cell(s)`
  )
  lines.push(
    `- model calls: ${input.sent} send(s) for ${attempted} cell(s) (retries: ${input.retries})`
  )
  lines.push(
    `- transport: ${ok} returned, ${tally.provider} provider-side failure(s), ` +
      `${tally.config} configuration failure(s)`
  )
  lines.push(
    `- content: ${invalidJson} response(s) were not valid JSON ` +
      `(prompt/model output, not transport)`
  )
  lines.push(
    notAttempted > 0
      ? `- not attempted: ${notAttempted} cell(s) — no recorded call (rerun with \`--resume\` to fill)`
      : '- not attempted: 0 cell(s)'
  )
  if (lastRun?.stoppedByKind) {
    // A gap count alone reads like a bug or a cap; name the account-side stop
    // that caused it so the operator knows to wait or fix the key.
    const why =
      lastRun.stoppedByKind === 'quota'
        ? 'hard provider quota exhausted'
        : 'authentication failed (check the key)'
    lines.push(
      `- stopped early: ${why} — ${lastRun.notAttempted ?? notAttempted} cell(s) left unsent as ` +
        'gaps; rerun with `--resume` after the quota window resets / the key is fixed'
    )
  }
  if (missingRaw > 0) {
    lines.push(`- missing raw text: ${missingRaw} successful response(s) could not be re-read`)
  }
  if (input.matrix.retries !== undefined) {
    lines.push(
      `- retry policy: up to ${input.matrix.retries} retry/cell, ` +
        `${input.matrix.retryBackoffMs ?? 0} ms + jitter; ` +
        `per-attempt timeout: ${input.matrix.timeoutMs ?? 'n/a'} ms`
    )
  }
  if (lastRun) {
    const parts = [`${lastRun.sent} send(s), ${lastRun.retries} retry(s)`]
    if (lastRun.only.length > 0) parts.push(`only: ${lastRun.only.join(', ')}`)
    if (lastRun.resume) {
      parts.push(
        `resume skipped ${lastRun.resume.skippedSucceeded} succeeded, ` +
          `re-attempted ${lastRun.resume.retriedTransient} transient + ` +
          `${lastRun.resume.retriedTerminal} deterministic, ` +
          `${lastRun.resume.newCells} new`
      )
    }
    lines.push(`- last invocation (${lastRun.at}): ${parts.join('; ')}`)
  }
  lines.push(`- candidate prompt: ${input.matrix.candidate ?? 'none (current prompt only)'}`)
  lines.push(`- generated: ${new Date().toISOString()}`)
  lines.push('')
  lines.push(
    'No human labels: these metrics detect structural errors (invalid JSON, price-less promos, banner rows) and instability (repeat/config/prompt disagreement). They do not prove a price is factually correct.'
  )
  lines.push('')
  lines.push('## Intrinsic scores')
  lines.push('')
  lines.push(
    '| variant | pages | JSON ok | raw items | valid | rejected | price_missing | price_invalid | name_short | unit_missing | banner_like | banner_like_rej | priceText missing | priceText bad | dup names | unit unparsable | price outliers | median price |'
  )
  lines.push(
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |'
  )
  for (const id of ids) {
    const aggregate = aggregateVariant(variantOf(input.scores, id))
    // Every reject bucket counts, including banner_like (the pipeline's
    // validator now uses it; summing the four original buckets undercounted).
    const rejected = sum(Object.values(aggregate.rejects))
    lines.push(
      `| ${id} | ${aggregate.pages} | ${aggregate.jsonOk} | ${aggregate.rawItems} | ` +
        `${aggregate.validItems} | ${rejected} | ` +
        `${aggregate.rejects.price_missing} | ${aggregate.rejects.price_invalid} | ${aggregate.rejects.name_too_short} | ` +
        `${aggregate.unitMissing} | ${aggregate.bannerLike} | ${aggregate.bannerLikeRejected} | ` +
        `${aggregate.priceTextMissing} | ${aggregate.priceTextMismatch} | ${aggregate.duplicateNames} | ` +
        `${aggregate.unitUnparsable} | ${aggregate.priceOutliers} | ${aggregate.medianPrice ?? 'n/a'} |`
    )
  }
  lines.push('')
  lines.push('## Provider vs content failures')
  lines.push('')
  lines.push(
    '| variant | planned | attempted | returned | provider | config | invalid JSON | not attempted |'
  )
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |')
  for (const row of rows) {
    lines.push(
      `| ${row.variantId} | ${row.planned} | ${row.attempted} | ${row.ok} | ` +
        `${row.provider} | ${row.config} | ${row.invalidJson} | ${row.notAttempted} |`
    )
  }
  lines.push('')
  lines.push(`Provider-side (transient, retryable): ${kindBreakdown(tally, PROVIDER_KINDS)}`)
  lines.push(
    `Configuration (not retryable; fix the key/model/request first): ${kindBreakdown(tally, CONFIG_KINDS)}`
  )
  lines.push('')
  lines.push(
    'A provider-side failure (503 UNAVAILABLE/high demand, 429 rate limit, timeout/abort, connection reset) is transport, not prompt quality: rerun with `--resume` to fill those cells. Configuration failures need an operator fix before the calls can succeed. Content failures are returned responses that do not parse as the expected JSON array — those are prompt/model output quality. Compare the intrinsic and agreement numbers only over pages that returned, and read provider-failed cells as missing, never as zeros.'
  )
  lines.push('')
  lines.push('## Agreement (same pages, different runs)')
  lines.push('')
  lines.push(
    '| left | right | valid pairs | name pairs | count delta | name Jaccard | price agree | unit agree | originalPrice agree | promo agree |'
  )
  lines.push('| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |')
  const pairs: { left: string; right: string }[] = []
  if (ids.includes('current-r1') && ids.includes('current-r2')) {
    pairs.push({ left: 'current-r1', right: 'current-r2' })
  }
  if (ids.includes('current-r1') && ids.includes('current-pinned')) {
    pairs.push({ left: 'current-r1', right: 'current-pinned' })
  }
  if (ids.includes('current-r1') && ids.includes('candidate')) {
    pairs.push({ left: 'current-r1', right: 'candidate' })
  }
  const agreements: {
    pair: { left: string; right: string }
    agreement: Agreement
    comparable: boolean
  }[] = pairs.map((pair) => {
    const leftScores = variantOf(input.scores, pair.left)
    const rightScores = variantOf(input.scores, pair.right)
    return {
      pair,
      // One arm returning nothing means there is no agreement measurement at
      // all: render n/a, never a fabricated "100% count delta / 0% Jaccard"
      // row that reads like a prompt disagreement. (On a partially returned
      // arm the lab's existing conservative rule still counts a one-sided
      // page as a full count mismatch; the provider table above shows why.)
      comparable: leftScores.length > 0 && rightScores.length > 0,
      agreement: compareScores(leftScores, rightScores, pair),
    }
  })
  for (const { pair, agreement, comparable } of agreements) {
    if (!comparable) {
      lines.push(`| ${pair.left} | ${pair.right} | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a |`)
      continue
    }
    lines.push(
      `| ${pair.left} | ${pair.right} | ${agreement.matchedPairs} | ${agreement.namePairs} | ` +
        `${pct(agreement.countDelta)} | ${pct(agreement.nameJaccard)} | ${pct(agreement.priceAgree)} | ` +
        `${pct(agreement.unitAgree)} | ${pct(agreement.originalAgree)} | ${pct(agreement.promoAgree)} |`
    )
  }
  if (agreements.some(({ comparable }) => !comparable)) {
    lines.push('')
    lines.push(
      '`n/a` = one arm returned no pages (provider failure or a gap); rerun with `--resume` to fill it. A flaky provider is missing data, not a prompt disagreement.'
    )
  }
  lines.push('')
  lines.push('`current-r1` vs `current-r2` is pure repeat variance (production config);')
  lines.push('`current-pinned` is temperature 0 + seed; `candidate` is the proposed prompt.')
  lines.push(
    'Field agreement uses valid pairs on both sides; `name pairs` also counts pairs the validator rejected. ' +
      'The candidate is one production-config sample, so compare its delta against the repeat-variance row.'
  )
  lines.push('')
  lines.push('## Files')
  lines.push('')
  lines.push(`- raw responses: \`${input.runDir}/raw/\``)
  lines.push(`- call log: \`${input.runDir}/calls.jsonl\``)
  lines.push(`- scores: \`${input.runDir}/scores.json\``)
  lines.push(
    `- owner spot-check: \`${input.runDir}/spot-check.csv\` (fill verdict/error_type/note)`
  )
  return lines.join('\n') + '\n'
}

export interface SpotCheckOptions {
  count: number
  baseUrl: string
  brochureDate?: string
  plan: LabRunPlan
  scores: readonly PageScore[]
}

function csvCell(value: string): string {
  // Model/brochure text can start with a spreadsheet formula leader. Prefix an
  // apostrophe so opening spot-check.csv in Excel/Sheets cannot execute it.
  const safe = /^[=+@-]/.test(value) ? `'${value}` : value
  return /[",\n\r\t]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe
}

export function renderSpotCheck(input: SpotCheckOptions): string {
  const count = Math.max(1, Math.min(40, Math.trunc(input.count)))
  const base = input.baseUrl
  const brochureDate = input.brochureDate
  interface Candidate {
    priority: number
    score: PageScore
    itemIndex: number
  }
  const candidates: Candidate[] = []
  for (const score of input.scores) {
    score.items.forEach((item, itemIndex) => {
      if (item.name.trim().length === 0) return
      let priority = 4
      if (!item.valid) priority = 1
      else if (item.flags.includes('banner_like')) priority = 2
      else if (item.flags.includes('unit_missing') || item.flags.includes('unit_unparsable')) {
        priority = 3
      }
      candidates.push({ priority, score, itemIndex })
    })
  }
  candidates.sort(
    (a, b) =>
      a.priority - b.priority ||
      a.score.store.localeCompare(b.score.store) ||
      a.score.filename.localeCompare(b.score.filename) ||
      a.itemIndex - b.itemIndex
  )
  const perStore = Math.max(
    1,
    Math.ceil(
      count / Math.max(1, new Set(candidates.map((candidate) => candidate.score.store)).size)
    )
  )
  const chosen: Candidate[] = []
  const used = new Set<string>()
  for (const candidate of candidates) {
    if (chosen.length >= count) break
    const storeCount = chosen.filter(
      (picked) => picked.score.store === candidate.score.store
    ).length
    if (storeCount >= perStore) continue
    const key = `${pageKey(candidate.score)}#${candidate.itemIndex}`
    if (used.has(key)) continue
    used.add(key)
    chosen.push(candidate)
  }
  for (const candidate of candidates) {
    if (chosen.length >= count) break
    const key = `${pageKey(candidate.score)}#${candidate.itemIndex}`
    if (used.has(key)) continue
    used.add(key)
    chosen.push(candidate)
  }
  const rows: SpotCheckRow[] = chosen.map((candidate, index) => {
    const item = candidate.score.items[candidate.itemIndex]!
    const page = input.plan.pages.find(
      (entry) =>
        entry.store === candidate.score.store &&
        entry.period === candidate.score.period &&
        entry.filename === candidate.score.filename
    )
    const date = brochureDate ?? candidate.score.period
    const pageUrl = page
      ? `${base.replace(/\/$/, '')}/api/brochures/${page.store}/${date}/${page.filename}`
      : ''
    return {
      itemId: `S${String(index + 1).padStart(2, '0')}`,
      store: candidate.score.store,
      pageImage: page?.path ?? '',
      pageUrl,
      prompt: 'current',
      name: item.name,
      unit: item.unit ?? '',
      price: item.rawPrice || (item.price === null ? '' : String(item.price)),
      priceText: item.priceText,
      originalPrice: item.originalPrice === null ? '' : String(item.originalPrice),
      promo: item.promo?.join('; ') ?? '',
      autoFlags: item.flags.join('; '),
      verdict: '',
      errorType: '',
      note: '',
    }
  })
  const header = [
    'item_id',
    'store',
    'page_image',
    'page_url',
    'prompt',
    'name',
    'unit',
    'price',
    'price_text',
    'original_price',
    'promo',
    'auto_flags',
    'verdict(right/wrong/partial)',
    'error_type(price/name/unit/false_item/missed_item)',
    'note',
  ]
  const lines = [header.join(',')]
  for (const row of rows) {
    lines.push(
      [
        row.itemId,
        row.store,
        row.pageImage,
        row.pageUrl,
        row.prompt,
        row.name,
        row.unit,
        row.price,
        row.priceText,
        row.originalPrice,
        row.promo,
        row.autoFlags,
        row.verdict,
        row.errorType,
        row.note,
      ]
        .map((value) => csvCell(String(value)))
        .join(',')
    )
  }
  return lines.join('\n') + '\n'
}
