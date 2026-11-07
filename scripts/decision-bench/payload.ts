// The payload builder and response parser for the decision benchmark. The
// question is NOT retyped here: it is imported from the production taxonomy
// (`kategoriQuestion()`), so the benchmark measures the real 48-bucket task —
// the same `type`, `instructions` and per-bucket criteria text the scraper
// sends.
//
// WIRE-FORM CAVEAT: the OpenRouter decisions endpoint rejects the old
// `questions.kategori.criteria` STRING form (`400 expected record, received
// string`) and requires a slug → text RECORD whose keys ARE the answer
// vocabulary; `state` is an array of names. `criteriaRecord()` accepts both
// taxonomy shapes (string today, record after the migration), so this harness
// keeps measuring whatever the production builder emits — no wording is
// retyped, and a test round-trips the record back to the exact string when the
// builder still returns one.

import { BUCKETS, kategoriQuestion } from '../../groceries/scraper/src/categorize/taxonomy.js'

/** One choice question on the OpenRouter decision wire. */
export interface ChoiceQuestion {
  type: string
  instructions: string
  /** OpenRouter requires the criteria as a record, not the string production sends. */
  criteria: Record<string, string>
}

/** The exact `{state, model, questions}` envelope sent per call. */
export interface DecisionPayload {
  model: string
  /** The decisions wire takes the state as an ARRAY of names. */
  state: string[]
  questions: { kategori: ChoiceQuestion }
}

const CRITERIA_LINE = /^- ([a-z0-9-]+): (.*)$/

/**
 * Normalize the sealed criteria to the record form the endpoint requires.
 * Accepts BOTH taxonomy shapes: the `- slug: text` string the builder returns
 * today, and the record it returns after the OpenRouter migration. Declaration
 * order is preserved in both cases. Throws on an unparseable line, so a future
 * taxonomy edit cannot silently drop a bucket.
 */
export function criteriaRecord(
  criteria: string | Readonly<Record<string, string>>
): Record<string, string> {
  if (typeof criteria !== 'string') {
    const record = { ...criteria }
    const missing = BUCKETS.filter((slug) => !(slug in record))
    if (missing.length > 0) {
      throw new Error(`criteria record is missing buckets: ${missing.join(', ')}`)
    }
    const unknown = Object.keys(record).filter((slug) => !BUCKETS.includes(slug))
    if (unknown.length > 0) {
      throw new Error(`criteria record has unknown buckets: ${unknown.join(', ')}`)
    }
    for (const [slug, text] of Object.entries(record)) {
      if (typeof text !== 'string' || text.length === 0) {
        throw new Error(`criteria record has no text for bucket: ${slug}`)
      }
    }
    return record
  }
  const record: Record<string, string> = {}
  for (const line of criteria.split('\n')) {
    const match = CRITERIA_LINE.exec(line)
    if (!match) {
      throw new Error(`criteria line is not "- slug: text": ${JSON.stringify(line.slice(0, 120))}`)
    }
    const slug = match[1]!
    if (slug in record) {
      throw new Error(`duplicate criteria slug: ${slug}`)
    }
    record[slug] = match[2]!
  }
  const missing = BUCKETS.filter((slug) => !(slug in record))
  if (missing.length > 0) {
    throw new Error(`criteria text is missing buckets: ${missing.join(', ')}`)
  }
  return record
}

/** Serialize a criteria record back to the sealed `- slug: text` form. */
export function serializeCriteria(record: Readonly<Record<string, string>>): string {
  return Object.entries(record)
    .map(([slug, text]) => `- ${slug}: ${text}`)
    .join('\n')
}

/** Build the payload for one product name, reusing the production question. */
export function buildPayload(name: string, model: string): DecisionPayload {
  const question = kategoriQuestion().kategori
  return {
    model,
    state: [name],
    questions: {
      kategori: {
        type: question.type,
        instructions: question.instructions,
        criteria: criteriaRecord(question.criteria),
      },
    },
  }
}

/** The names file as parsed: the sample plus what the header claimed. */
export interface NamesFile {
  names: string[]
  declaredCount: number | null
  warnings: string[]
}

/**
 * Parse a catalog-names sample: an optional first line holding the count, then
 * one product name per line. Blank lines are skipped, CRLF is accepted, and a
 * UTF-8 BOM is stripped. A count mismatch is a warning, never a failure — the
 * sample file's header may describe the whole catalog rather than the sample.
 */
export function parseNames(text: string): NamesFile {
  const lines = text
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  const warnings: string[] = []
  let declaredCount: number | null = null
  if (lines.length > 0 && /^\d+$/.test(lines[0]!)) {
    declaredCount = Number.parseInt(lines[0]!, 10)
    lines.shift()
  }
  if (declaredCount !== null && declaredCount !== lines.length) {
    warnings.push(
      `first line declares ${declaredCount} names but the file holds ${lines.length}; using all ${lines.length}`
    )
  }
  return { names: lines, declaredCount, warnings }
}

/** One parsed answer from the decisions endpoint. */
export interface ParsedAnswer {
  choice: string
  confidence: number
  probabilities: Record<string, number> | null
  resolvedModel: string | null
  provider: string | null
  costUsd: number | null
  inputTokens: number | null
  outputTokens: number | null
}

/** A 200 response that does not carry a usable kategori answer. */
export class BadResponseError extends Error {}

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
 * Parse a 200 body: `answers.kategori.{choice,confidence,probabilities}` plus
 * `usage.{cost,input_tokens,output_tokens}`, `model` (resolved) and `provider`.
 * Missing choice/confidence is a typed bad response; missing usage is tolerated
 * (cost/confidence then record as null rather than guessing).
 */
export function parseDecisionResponse(body: unknown): ParsedAnswer {
  const root = asRecord(body)
  const answer = asRecord(asRecord(root?.answers)?.kategori)
  const choice = asString(answer?.choice)
  const confidence = asNumber(answer?.confidence)
  if (!choice || confidence === null) {
    throw new BadResponseError(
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
    costUsd: asNumber(usage?.cost),
    inputTokens: asNumber(usage?.input_tokens),
    outputTokens: asNumber(usage?.output_tokens),
  }
}
