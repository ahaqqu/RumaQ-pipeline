// Artifact derivation for the pipeline lab (issue #161).
//
// `buildRunJson` turns the run's REAL outputs — `PipelineStatus` (the same
// object status.json carries) plus the dry-run payload the pipeline wrote —
// into the machine-readable run record, and `renderSummary` renders the human
// summary from that record alone. `inspect` re-renders a summary from an
// existing run.json, so both paths share one renderer and never recompute
// against live data.

import type { PipelineStatus } from '../../src/pipeline.js'
import type { CallBudgetSnapshot, GuardedFetchCall } from './guards.js'
import type { SeedResult } from './seed.js'

/** Bumped when the run.json shape changes incompatibly. `inspect` refuses others. */
export const LAB_VERSION = 1

export interface LabPromptSnapshot {
  /** The shipped prompt id, or `lab-candidate` for an override. */
  id: string
  /** `sha256:<16 hex>` of the text actually sent (template for an override). */
  hash: string
  /** The candidate file as passed, verbatim; null for the shipped prompt. */
  overrideFile: string | null
  /** `sha256:<full 64 hex>` of the candidate file bytes; null for shipped. */
  overrideSha256: string | null
}

export interface LabConfigSnapshot {
  /** The effective ids, read from status.ai where it records them. */
  models: { ocr: string; verifier: string; embedding: string; decision: string }
  prompt: LabPromptSnapshot
  cap: CallBudgetSnapshot
}

export interface LabSeedSnapshot extends SeedResult {
  /** True when the source lacked canonical-index.json — the match stage will fail. */
  canonicalIndexMissing: boolean
}

export interface LabIsolationSnapshot {
  stateDir: string
  dryRun: true
  /** `status.publish.mode`, or null when the run failed before publish. */
  publishMode: string | null
  /** Every publish-guard call the run attempted, in order. */
  fetchCalls: GuardedFetchCall[]
  /** Non-GET publish calls (must be 0). */
  mutatingCalls: number
}

export interface LabPayloadSnapshot {
  /** The copy beside run.json (`payload.json`), or null when none was written. */
  file: string | null
  items: number
  stores: string[]
  byStore: Record<string, number>
}

export interface LabFailureSnapshot {
  /** status.failure.code, or the lab's own `isolation` / `artifact` code. */
  code: string
  message: string
}

export interface LabDerived {
  items: number
  rejects: number
  reviewItems: number
  match: { exact: number; embedding: number; ai: number; solo: number }
  /** Items per page OCR'd, over the stores that actually OCR'd (0 = n/a). */
  itemsPerPage: number
  timing: {
    fetchMs: number
    ocrMs: number
    uploadMs: number
    matchMs: number
    taxonomyMs: number
    publishMs: number
    sleepMs: number
    totalMs: number
  }
  cost: {
    totalUsd: number
    byStage: { ocr: number; verifier: number; embedding: number; decision: number }
    perItemUsd: number
    per1000ItemsUsd: number
    costMissing: number
  }
}

export interface LabRunJson {
  labVersion: typeof LAB_VERSION
  label: string | null
  startedAt: string
  finishedAt: string
  wallMs: number
  /** `git rev-parse HEAD` of the implementing checkout, or null outside git. */
  commit: string | null
  /** The pipeline's exit code: 0 success, 1 failure, 2 quota abort. */
  exitCode: 0 | 1 | 2
  /** The run's failure (the pipeline's own, or a lab guard/artifact failure). */
  failure: LabFailureSnapshot | null
  /** The effective store scope (the run's status map), in config order. */
  stores: string[]
  config: LabConfigSnapshot
  seed: LabSeedSnapshot
  isolation: LabIsolationSnapshot
  /** The full PipelineStatus, exactly as status.json carries it. */
  status: PipelineStatus
  payload: LabPayloadSnapshot | null
  derived: LabDerived
}

export interface BuildRunJsonInput {
  label: string | null
  startedAt: string
  finishedAt: string
  wallMs: number
  commit: string | null
  exitCode: 0 | 1 | 2
  /** A lab-detected failure that is not the pipeline's own (isolation/artifact). */
  labFailure: LabFailureSnapshot | null
  config: LabConfigSnapshot
  seed: LabSeedSnapshot
  isolation: LabIsolationSnapshot
  status: PipelineStatus
  payload: LabPayloadSnapshot | null
}

const round = (value: number, digits: number): number => {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

const zeroTiming = (): LabDerived['timing'] => ({
  fetchMs: 0,
  ocrMs: 0,
  uploadMs: 0,
  matchMs: 0,
  taxonomyMs: 0,
  publishMs: 0,
  sleepMs: 0,
  totalMs: 0,
})

/** Pure derivation over the run's real outputs; no live data is read. */
export function deriveMetrics(
  status: PipelineStatus,
  payload: LabPayloadSnapshot | null
): LabDerived {
  const stores = Object.keys(status.stores)
  const rejects = stores.reduce((sum, slug) => sum + (status.stores[slug]?.itemsRejected ?? 0), 0)
  // Items per OCR'd page is only meaningful for the stores that actually ran
  // OCR: a catalogue store contributes items but no page, and dividing its
  // items by a brochure store's pages would invent a number.
  let pagesOcr = 0
  let ocrItems = 0
  for (const slug of stores) {
    const entry = status.stores[slug]!
    const pages = entry.pagesOcr ?? 0
    if (pages > 0) {
      pagesOcr += pages
      ocrItems += entry.itemsExtracted
    }
  }
  const usage = status.ai.usage
  const byStage = {
    ocr: usage.ocr.cost,
    verifier: usage.verifier.cost,
    embedding: usage.embedding.cost,
    decision: usage.decision.cost,
  }
  const totalUsd = round(byStage.ocr + byStage.verifier + byStage.embedding + byStage.decision, 6)
  const items = payload?.items ?? 0
  const perItemUsd = items > 0 ? round(totalUsd / items, 6) : 0
  return {
    items,
    rejects,
    reviewItems: status.reviewItems?.length ?? 0,
    match: {
      exact: status.match?.exact ?? 0,
      embedding: status.match?.embedding ?? 0,
      ai: status.match?.ai ?? 0,
      solo: status.match?.solo ?? 0,
    },
    itemsPerPage: pagesOcr > 0 ? round(ocrItems / pagesOcr, 2) : 0,
    timing: status.timing ? { ...zeroTiming(), ...status.timing } : zeroTiming(),
    cost: {
      totalUsd,
      byStage: {
        ocr: round(byStage.ocr, 6),
        verifier: round(byStage.verifier, 6),
        embedding: round(byStage.embedding, 6),
        decision: round(byStage.decision, 6),
      },
      perItemUsd,
      per1000ItemsUsd: round(perItemUsd * 1000, 6),
      costMissing:
        usage.ocr.costMissing +
        usage.verifier.costMissing +
        usage.embedding.costMissing +
        usage.decision.costMissing,
    },
  }
}

export function buildRunJson(input: BuildRunJsonInput): LabRunJson {
  const pipelineFailure = input.status.failure
  const failure: LabFailureSnapshot | null =
    input.labFailure ??
    (pipelineFailure === undefined
      ? null
      : { code: pipelineFailure.code ?? 'pipeline', message: pipelineFailure.message })
  return {
    labVersion: LAB_VERSION,
    label: input.label,
    startedAt: input.startedAt,
    finishedAt: input.finishedAt,
    wallMs: input.wallMs,
    commit: input.commit,
    exitCode: input.exitCode,
    failure,
    stores: Object.keys(input.status.stores),
    config: input.config,
    seed: input.seed,
    isolation: input.isolation,
    status: input.status,
    payload: input.payload,
    derived: deriveMetrics(input.status, input.payload),
  }
}

function mdCell(value: string | number | null | undefined): string {
  if (value === null || value === undefined || value === '') return '—'
  return String(value).replaceAll('|', '\\|')
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)} s`
}

function usd(value: number): string {
  return `$${value.toFixed(6)}`
}

function hashShort(hash: string | null): string {
  if (!hash) return '—'
  return hash.length > 24 ? `${hash.slice(0, 24)}…` : hash
}

/** The path of a recorded fetch URL; a malformed URL renders as-is. */
function urlPath(url: string): string {
  try {
    return new URL(url).pathname
  } catch {
    return url
  }
}

/** Render `summary.md` from a run record; `inspect` uses the same function. */
export function renderSummary(run: LabRunJson): string {
  const lines: string[] = []
  const outcome =
    run.exitCode === 0
      ? 'success'
      : `failed (exit ${run.exitCode})${run.failure ? ` — ${run.failure.code}` : ''}`
  lines.push(`# Pipeline lab run${run.label ? ` — ${run.label}` : ''}`)
  lines.push('')
  lines.push(`- Outcome: **${outcome}**`)
  lines.push(`- Started: ${run.startedAt}`)
  lines.push(`- Finished: ${run.finishedAt} (wall ${seconds(run.wallMs)})`)
  lines.push(`- Commit: ${mdCell(run.commit)}`)
  lines.push(`- Stores in scope: ${run.stores.join(', ') || '—'}`)
  if (run.failure) {
    lines.push(`- Failure: \`${run.failure.code}\` — ${run.failure.message}`)
  }
  lines.push('')

  lines.push('## Isolation')
  lines.push('')
  lines.push('| Guard | Result |')
  lines.push('| --- | --- |')
  lines.push('| Pipeline mode | `dry-run` (forced; no publish switch exists) |')
  lines.push(`| Publish mode recorded | ${mdCell(run.isolation.publishMode)} |`)
  lines.push(`| Mutating publish calls (POST/PUT/PATCH/DELETE) | ${run.isolation.mutatingCalls} |`)
  lines.push(
    `| Publish-guard calls | ${run.isolation.fetchCalls.length} — ` +
      `${run.isolation.fetchCalls.map((call) => `${call.method} ${urlPath(call.url)}`).join(', ') || 'none'} |`
  )
  lines.push(`| Lab state dir | \`${run.isolation.stateDir}\` |`)
  lines.push('')
  lines.push(
    'No ingest POST, no brochure/R2 PUT and no run report was made. The only ' +
      'publish-side call a dry run needs is the canonical-index GET, which the ' +
      'guard answers with a synthetic 503 so the pipeline takes its production ' +
      'cache-fallback path. **Nothing was published.**'
  )
  lines.push('')

  lines.push('## Configuration')
  lines.push('')
  lines.push('| Stage | Model |')
  lines.push('| --- | --- |')
  lines.push(`| OCR | \`${mdCell(run.config.models.ocr)}\` |`)
  lines.push(`| Verifier | \`${mdCell(run.config.models.verifier)}\` |`)
  lines.push(`| Embedding | \`${mdCell(run.config.models.embedding)}\` |`)
  lines.push(`| Decision (category) | \`${mdCell(run.config.models.decision)}\` |`)
  lines.push('')
  lines.push(
    `- OCR prompt: \`${run.config.prompt.id}\` (\`${run.config.prompt.hash}\`)` +
      (run.config.prompt.overrideFile
        ? ` — candidate \`${run.config.prompt.overrideFile}\` (sha256 ${hashShort(run.config.prompt.overrideSha256)})`
        : ' — the shipped production prompt')
  )
  lines.push(
    `- AI call cap: ${run.config.cap.used} of ${run.config.cap.maxCalls} used` +
      (Object.keys(run.config.cap.byStage).length > 0
        ? ` (${Object.entries(run.config.cap.byStage)
            .map(([stage, count]) => `${stage} ${count}`)
            .join(', ')})`
        : '')
  )
  lines.push('')

  lines.push('## Seed')
  lines.push('')
  if (run.seed.from === null) {
    lines.push('Cold start — no `--seed-from` (no global match cache was imported).')
  } else {
    lines.push(`Source: \`${run.seed.from}\` (allowlist only).`)
    lines.push('')
    lines.push('| File | Bytes | SHA-256 |')
    lines.push('| --- | --- | --- |')
    for (const file of run.seed.files) {
      lines.push(`| \`${file.name}\` | ${file.bytes} | \`${hashShort(file.sha256)}\` |`)
    }
    if (run.seed.missing.length > 0) {
      lines.push('')
      lines.push(`Missing (skipped): ${run.seed.missing.map((name) => `\`${name}\``).join(', ')}`)
      if (run.seed.canonicalIndexMissing) {
        lines.push('')
        lines.push(
          '> **No canonical-index.json was seeded.** The pipeline requires a fresh ' +
            'canonical index before matching, so this run fails at the match stage — ' +
            'that is production behaviour, not a lab error.'
        )
      }
    }
  }
  lines.push('')

  lines.push('## Totals')
  lines.push('')
  lines.push('| Metric | Value |')
  lines.push('| --- | --- |')
  lines.push(`| Payload items | ${run.derived.items} |`)
  lines.push(`| Rejected items | ${run.derived.rejects} |`)
  lines.push(`| Items flagged for review | ${run.derived.reviewItems} |`)
  lines.push(`| Items per page OCR'd | ${run.derived.itemsPerPage || '—'} |`)
  lines.push(`| Payload file | ${mdCell(run.payload?.file)} |`)
  lines.push('')

  const match = run.derived.match
  const matched = match.exact + match.embedding + match.ai
  lines.push('## Match mix')
  lines.push('')
  lines.push('| Tier | Items |')
  lines.push('| --- | --- |')
  lines.push(`| Exact (includes canonical-index hits) | ${match.exact} |`)
  lines.push(`| Embedding | ${match.embedding} |`)
  lines.push(`| AI-verified | ${match.ai} |`)
  lines.push(`| Solo / new | ${match.solo} |`)
  lines.push(`| Matched total | ${matched} |`)
  lines.push('')

  lines.push('## Per store')
  lines.push('')
  lines.push('| Store | Pages found | OCR’d | New | Existing | Items | Rejects | Error |')
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |')
  for (const slug of run.stores) {
    const entry = run.status.stores[slug]!
    lines.push(
      `| \`${slug}\` | ${entry.pagesFound} | ${entry.pagesOcr ?? 0} | ${entry.newImages} | ` +
        `${entry.existingImages} | ${entry.itemsExtracted} | ${entry.itemsRejected} | ` +
        `${mdCell(entry.error)} |`
    )
  }
  lines.push('')

  const timing = run.derived.timing
  lines.push('## Timing')
  lines.push('')
  lines.push('| Stage | Time |')
  lines.push('| --- | --- |')
  lines.push(`| Fetch | ${seconds(timing.fetchMs)} |`)
  lines.push(`| OCR | ${seconds(timing.ocrMs)} |`)
  lines.push(`| Upload (skipped on a dry run) | ${seconds(timing.uploadMs)} |`)
  lines.push(`| Match | ${seconds(timing.matchMs)} |`)
  lines.push(`| Taxonomy | ${seconds(timing.taxonomyMs)} |`)
  lines.push(`| Publish | ${seconds(timing.publishMs)} |`)
  lines.push(`| Sleep (overlaps the stages above) | ${seconds(timing.sleepMs)} |`)
  lines.push(`| Total | ${seconds(timing.totalMs)} |`)
  lines.push('')

  const cost = run.derived.cost
  lines.push('## Cost (provider-reported)')
  lines.push('')
  lines.push('| Stage | USD |')
  lines.push('| --- | --- |')
  lines.push(`| OCR | ${usd(cost.byStage.ocr)} |`)
  lines.push(`| Verifier | ${usd(cost.byStage.verifier)} |`)
  lines.push(`| Embedding | ${usd(cost.byStage.embedding)} |`)
  lines.push(`| Decision | ${usd(cost.byStage.decision)} |`)
  lines.push(`| **Total** | **${usd(cost.totalUsd)}** |`)
  lines.push('')
  lines.push(
    `- Per item: ${usd(cost.perItemUsd)}; per 1,000 items: ${usd(cost.per1000ItemsUsd)}` +
      (cost.costMissing > 0
        ? ` — **${cost.costMissing} billable reply(ies) reported no cost**, so the total is a floor`
        : '')
  )
  lines.push('')

  const rejects: string[] = []
  for (const slug of run.stores) {
    for (const reject of run.status.stores[slug]?.rejectedItems ?? []) {
      rejects.push(
        `| \`${slug}\` | ${mdCell(reject.source)} | ${mdCell(reject.name)} | ${mdCell(reject.reason)} |`
      )
    }
  }
  lines.push('## Rejects sample')
  lines.push('')
  if (rejects.length === 0) {
    lines.push('No rejected items were recorded.')
  } else {
    lines.push(
      `The pipeline keeps the first ${rejects.length} rejects per run (10 per store); ` +
        'the full audit trail is `rejected-items.log` in the state dir.'
    )
    lines.push('')
    lines.push('| Store | Source | Name | Reason |')
    lines.push('| --- | --- | --- | --- |')
    lines.push(...rejects.slice(0, 20))
    if (rejects.length > 20) lines.push('')
    if (rejects.length > 20) lines.push(`…and ${rejects.length - 20} more reject(s).`)
  }
  lines.push('')

  if (run.payload && run.payload.stores.length > 0) {
    lines.push('## Payload by store')
    lines.push('')
    lines.push('| Store | Items |')
    lines.push('| --- | --- |')
    for (const [slug, count] of Object.entries(run.payload.byStore)) {
      lines.push(`| \`${slug}\` | ${count} |`)
    }
    lines.push('')
  }

  lines.push('## Run status')
  lines.push('')
  lines.push(`- Stage: \`${run.status.stage}\``)
  lines.push(`- Credential preflight: ${run.status.ai.credentials.ok ? 'present' : 'MISSING'}`)
  lines.push(
    `- Canonical index: ` +
      (run.status.canonicalIndex
        ? `v${run.status.canonicalIndex.indexVersion} via ${run.status.canonicalIndex.source}`
        : 'not loaded')
  )
  lines.push(`- Publish: ${run.status.publish ? `\`${run.status.publish.mode}\`` : 'not reached'}`)
  lines.push('')
  return lines.join('\n')
}
