// Shared shapes for the decision benchmark (Jev vs the Perplexity deciders on
// the sealed 48-bucket categorization task). Pure data only: nothing here
// imports a network module or reads env, so the payload builder, the runner and
// the report math are fully testable offline.

/** One arm of the comparison: a label and the OpenRouter model id it calls. */
export interface Arm {
  /** Short stable id used in records, tables and pair keys. */
  id: string
  /** Human label for the report. */
  label: string
  /** The exact `model` string sent to OpenRouter. */
  model: string
}

/**
 * The default arms. `jev` is the pipeline's production default (the same
 * `jev-latest` the scraper calls, reached through OpenRouter's alpha decisions
 * endpoint); `pplx` and `flash` are the Perplexity decider variants under
 * evaluation. The tilde on the Jev id is OpenRouter's "latest alias" form and
 * is sent verbatim.
 */
export const DEFAULT_ARMS: readonly Arm[] = [
  { id: 'jev', label: 'Jev', model: '~typesafe/jev-latest' },
  { id: 'pplx', label: 'Perplexity decider', model: 'perplexity/pplx-decider-v1.2' },
  {
    id: 'flash',
    label: 'Perplexity decider flash',
    model: 'perplexity/pplx-decider-flash-v1.2',
  },
]

/**
 * Why one call failed. Only `rate_limited`, `unavailable`, `network` and
 * `timeout` are transient (worth a retry); the rest are deterministic for this
 * run — `auth` and `bad_request` are operator mistakes, `bad_response` means a
 * 200 whose body did not carry a kategori answer, `budget` is the call cap
 * stopping a task before it was sent, and `fatal` is an unrecognised status.
 */
export type FailureCode =
  | 'auth'
  | 'bad_request'
  | 'rate_limited'
  | 'unavailable'
  | 'timeout'
  | 'network'
  | 'bad_response'
  | 'budget'
  | 'fatal'

/** The transient failures — the only ones a retry can fix. */
export const RETRYABLE_FAILURES: ReadonlySet<FailureCode> = new Set<FailureCode>([
  'rate_limited',
  'unavailable',
  'network',
  'timeout',
])

/** One decision call, success or failure — one JSONL line per call. */
export interface CallRecord {
  /** ISO timestamp when the call was started. */
  ts: string
  /** Arm id (jev / pplx / flash, or a custom id). */
  arm: string
  /** Arm label, denormalised so a JSONL file is self-describing. */
  label: string
  /** Arm model id, as sent. */
  model: string
  /** The product name — the `state` field of the payload. */
  name: string
  ok: boolean
  choice: string | null
  confidence: number | null
  /** Full choice distribution when the provider returned one. */
  probabilities: Record<string, number> | null
  /** The API's own `usage.cost`, USD. */
  cost_usd: number | null
  input_tokens: number | null
  output_tokens: number | null
  /** Wall time of the attempt that produced this record, ms. */
  latency_ms: number
  /** Attempts spent (1 on the happy path, more with retries). */
  attempts: number
  http_status: number | null
  /** The provider's resolved model id (e.g. typesafe/jev-1.14-20261014). */
  resolved_model: string | null
  provider: string | null
  failure: FailureCode | null
  error: string | null
}

/** What a run is, written to `meta.json` next to the JSONL. */
export interface BenchMeta {
  startedAt: string
  finishedAt: string | null
  namesFile: string
  /** SHA-256 of the names file, so a report proves which fixture it read. */
  namesSha256: string
  namesTotal: number
  namesUnique: number
  /** The count printed on the names file's first line, when there is one. */
  declaredCount: number | null
  warnings: string[]
  arms: Arm[]
  concurrency: number
  retries: number
  maxCalls: number
  endpoint: string
  command: string
}

/** One arm's measured summary. */
export interface ArmReport {
  id: string
  label: string
  model: string
  /** Every distinct resolved model id seen for this arm (version pinning). */
  resolvedModels: string[]
  attempted: number
  answered: number
  failed: number
  coveragePct: number
  failures: Array<{ code: string; count: number }>
  totalCostUsd: number
  /** Answered calls whose response carried no `usage.cost`. */
  unpricedAnswered: number
  /** Measured mean `usage.cost` of a PRICED answered call, USD. */
  meanCostUsd: number | null
  /** Measured cost of 1,000 priced answered decisions, USD. */
  costPerThousandUsd: number | null
  meanConfidence: number | null
  medianConfidence: number | null
  confidenceBuckets: Array<{ label: string; count: number }>
  p50LatencyMs: number | null
  p95LatencyMs: number | null
  distinctChoices: number
  /** The most-chosen buckets, descending. */
  topChoices: Array<{ choice: string; count: number }>
  inputTokens: number | null
  outputTokens: number | null
}

/** One row where two arms picked different buckets. */
export interface Disagreement {
  name: string
  leftChoice: string
  leftConfidence: number
  rightChoice: string
  rightConfidence: number
}

/** Agreement between two arms, overall and restricted to confident answers. */
export interface PairReport {
  left: string
  right: string
  bothAnswered: number
  agree: number
  agreementPct: number | null
  /** Rows where BOTH arms answered with confidence >= CONFIDENCE_FLOOR. */
  confidentBoth: number
  confidentAgree: number
  confidentAgreementPct: number | null
  disagreements: Disagreement[]
}

/** The full structured report — `report.json` and the Markdown share this. */
export interface BenchReport {
  runDir: string
  generatedAt: string
  meta: BenchMeta | null
  names: { total: number; unique: number }
  arms: ArmReport[]
  pairs: PairReport[]
  totalCalls: number
  totalAnswered: number
  totalCostUsd: number
  /** (name, arm) cells that appear more than once in the JSONL. */
  duplicateCells: number
  /** The cheapest arm by measured cost per 1,000 decisions, when computable. */
  cheapest: { id: string; label: string; costPerThousandUsd: number } | null
  /** Cost ratio between the most and least expensive arm per 1,000 decisions. */
  costSpread: number | null
}
