// The verifier-shadow task: ask the SAME pair question of two arms, off the
// production path, with no effect on any match.
//
//   production-gemini — the real verifier prompt through the production chat
//     path: the text is `buildVerifyPrompt` (src/ocr/verify.ts, imported, never
//     retyped), the generation config is `deterministicConfig()` (temperature 0,
//     seed 42), and the reply is parsed by the production `parseVerifyAnswer`.
//     This is the arm production runs today. One HTTP attempt per pair, no
//     retries (the client is built with `retries: 0`): a call is a call.
//
//   decider — `perplexity/pplx-decider-v1.2` through the decisions API, with
//     the verifier's own rules as the criteria of ONE `choice` question and the
//     two product names in `state`. The API rejects `single_choice` (the
//     discriminator accepts only noul|choice|score|box — measured, see
//     benchmarks/verifier/probes/); `choice` with exactly two criteria IS the
//     single-choice question. The decider also returns `probabilities`, which
//     the run keeps: a probability can make the accept/review boundary a number
//     instead of a hard YES/NO.
//
// Every record keeps the pair id, the raw response (credential-free), the
// derived verdict (yes/no/unresolved), latency, tokens and cost. A run is one
// arm over the frozen sample: the write guard and the atomic write live in
// verifier-store.ts.
//
// Spend control is a first-class part of the run (issue #77 budget):
//   - the plan (one call per frozen pair) is the hard CALL CAP; `--max-calls`
//     may only lower it, and a plan above the cap is refused before any call;
//   - after the first VERIFIER_PROBE_CALLS calls, the run projects the full-arm
//     cost from the measured per-call cost and refuses to continue when
//     prior committed verifier spend + the projection exceeds the budget
//     (default $0.60). The measurement is recorded in the run header.
//
// Nothing here imports a store module: the caller (main.ts) owns the store
// guards, exactly like the decision task.

import { Effect } from 'effect'

import { deterministicConfig } from '../../src/ocr/generation.js'
import {
  buildVerifyPrompt,
  parseVerifyAnswer,
  VERIFIER_PROMPT_HASH,
  VERIFIER_PROMPT_ID,
  VERIFIER_PROMPT_VERSION,
} from '../../src/ocr/verify.js'
import { DEFAULT_OPENROUTER_BASE_URL, type ChatClient } from '../../src/util/openrouter.js'
import { sanitizeError, type FetchLike } from './decision.js'
import {
  isSelfPair,
  type VerifierPairData,
  type VerifierSamplePair,
  type VerifierSamples,
} from './verifier-samples.js'
import { BenchError, errorMessage, modelSlug, sha256 } from './store.js'
import { percentile, usageTotals } from './text.js'
import type { UsageRecord, UsageTotals } from './types.js'

/** The two arms the shadow compares. */
export const VERIFIER_ARMS = ['production-gemini', 'decider'] as const
export type VerifierArm = (typeof VERIFIER_ARMS)[number]

export function isVerifierArm(value: string): value is VerifierArm {
  return (VERIFIER_ARMS as readonly string[]).includes(value)
}

/** Each arm's production model; `--model` overrides it explicitly. */
export const DEFAULT_VERIFIER_MODELS: Record<VerifierArm, string> = {
  'production-gemini': 'google/gemini-3.8-flash',
  decider: 'perplexity/pplx-decider-v1.2',
}

export function defaultVerifierModel(arm: VerifierArm): string {
  return DEFAULT_VERIFIER_MODELS[arm]
}

/** One HTTP attempt per pair — a call is a call. */
export const VERIFIER_ATTEMPTS_PER_CALL = 1

/** Per-attempt timeout for the decisions wire (production's sealed client uses 10 s). */
export const VERIFIER_DECISION_TIMEOUT_MS = 30_000

/** The decisions endpoint the decider arm POSTs to. */
export const VERIFIER_DECISIONS_URL = 'https://openrouter.ai/api/alpha/decisions'

/** The chat endpoint the production arm's client targets (its documented base). */
export const VERIFIER_CHAT_URL = `${DEFAULT_OPENROUTER_BASE_URL}/chat/completions`

/** In-flight calls. Files stay deterministic: records are stored in sample order. */
export const VERIFIER_CONCURRENCY = 4

/** Measure this many calls, then project the full arm before spending more. */
export const VERIFIER_PROBE_CALLS = 10

/**
 * The task budget (issue #77 acceptance: total spend <= $0.60). The gate checks
 * `prior committed verifier spend + this arm's projection` against it, so the
 * two arms together cannot exceed it by construction.
 */
export const VERIFIER_COST_LIMIT_USD = 0.6

/** A 200 whose body is larger than this is not a plausible verifier reply. */
export const VERIFIER_RAW_RESPONSE_MAX_BYTES = 64 * 1024

/** `sama` = same product; `beda` = different product. */
export const VERIFIER_CHOICES = ['sama', 'beda'] as const
export type VerifierChoice = (typeof VERIFIER_CHOICES)[number]

export function isVerifierChoice(value: string): value is VerifierChoice {
  return (VERIFIER_CHOICES as readonly string[]).includes(value)
}

/** The decisions question key; the answer rides `answers.verdict`. */
export const VERIFIER_QUESTION_KEY = 'verdict'

/**
 * The decider arm's question: the verifier's own rules, as criteria for ONE
 * `choice` question. The two criteria are the only allowed answers.
 *
 * `single_choice` is NOT a valid decisions question type — the API's
 * discriminator accepts `noul | choice | score | box` and returns a 400
 * otherwise (measured; `probes/`). `choice` with two criteria is the
 * single-choice question, and its answer carries the probability map.
 */
export function verifierQuestion(): {
  verdict: { type: 'choice'; instructions: string; criteria: Record<string, string> }
} {
  return {
    verdict: {
      type: 'choice',
      instructions:
        'Decide whether the two grocery product listings below refer to the SAME physical product. ' +
        'Choose exactly one criterion slug: "sama" (same product) or "beda" (different product).',
      criteria: {
        sama: 'Same brand, same variant, and the same (or very close) size. OCR spelling typos do not make products different.',
        beda: 'Different brand, different variant, or a clearly different size (e.g. 85 g vs 250 g). Different pack sizes are different even when the per-unit price is similar.',
      },
    },
  }
}

/** The decider request body, in production's key order (`state`, `model`, `questions`). */
export function verifierDecisionBody(pair: VerifierPairData, model: string): string {
  return JSON.stringify({
    state: [
      deciderState(pair.itemName, pair.itemBrand, pair.itemUnit),
      deciderState(pair.entryName, pair.entryBrand, pair.entryUnit),
    ],
    model,
    questions: verifierQuestion(),
  })
}

/** `true` when `needle` is already part of `haystack`, ignoring case and whitespace. */
function containsLoose(haystack: string, needle: string): boolean {
  const fold = (text: string): string => text.toLowerCase().replace(/\s+/g, '')
  return fold(haystack).includes(fold(needle))
}

/**
 * One `state` entry: the product name, with the brand and the unit when the
 * frozen pair carries them and the name does not already spell them out. The
 * verifier prompt sees brand/unit as separate fields; the decider gets one
 * string per product, so the fields are folded in — never dropped, never
 * duplicated.
 */
export function deciderState(name: string, brand: string | null, unit: string | null): string {
  let text = name.trim()
  if (brand !== null && brand.trim().length > 0 && !containsLoose(text, brand)) {
    text = `${brand.trim()} ${text}`
  }
  if (unit !== null && unit.trim().length > 0 && !containsLoose(text, unit)) {
    text = `${text} (${unit.trim()})`
  }
  return text
}

/** The production prompt for one frozen pair (the production builder, not a copy). */
export function verifierPairPrompt(pair: VerifierPairData): string {
  return buildVerifyPrompt({
    storeA: pair.itemStore,
    nameA: pair.itemName,
    unitA: pair.itemUnit,
    priceA: pair.itemPrice,
    storeB: pair.entryStore,
    nameB: pair.entryName,
    unitB: pair.entryUnit,
    priceB: pair.entryPrice,
  })
}

/**
 * The current production identity is NOT redefined here (pipeline #83): the
 * bench imports `VERIFIER_PROMPT_VERSION` / `VERIFIER_PROMPT_ID` /
 * `VERIFIER_PROMPT_HASH` from the prompt it describes, so the shadow and the
 * run report can never name different prompts. Kept re-exported so this
 * module's surface still answers "the current production version" by the
 * production name instead of growing a second one.
 */
export { VERIFIER_PROMPT_VERSION }

/**
 * The bench-local decider question's version — the mirror of production's
 * `VERIFIER_PROMPT_VERSION` for the one prompt that exists only here. It is a
 * literal with the same append-only rule: change the question text, bump this,
 * and APPEND the new identity to `VERIFIER_PROMPT_HISTORY` (issue #93 records
 * it in the run header, so a stored run and the registry must agree).
 */
export const VERIFIER_DECIDER_PROMPT_VERSION = 1

/**
 * Every prompt identity this bench recognises, newest last. A run file is
 * append-only evidence: it keeps the identity it was measured with, and the
 * store accepts a HISTORICAL identity instead of calling the run corrupt.
 *
 * Every hash is a LITERAL, pinned at the version it was measured with — never
 * re-derived from today's prompt text. A computed entry would vanish the moment
 * the next prompt edit landed, and the committed run files measured against it
 * would then be rejected as corrupt; `assertVerifierPromptHistory()` refuses to
 * boot when the current prompts are not registered, so a prompt edit must
 * APPEND an entry (never rewrite one) to use the bench again.
 */
export interface VerifierPromptHistoryEntry {
  version: number
  arm: VerifierArm
  id: string
  hash: string
  note: string
}

const PROMPT_HISTORY_ENTRIES: readonly VerifierPromptHistoryEntry[] = [
  {
    version: 1,
    arm: 'production-gemini',
    id: 'ocr.verifier.ai_prompt_template',
    hash: 'sha256:9ce5ddc4242fc941185c2e4dbe262d5d0ee69d7b5e94f19bd52b7f711b17f235',
    note: 'pre-#80 prompt; measured by the committed shadow run',
  },
  {
    version: 1,
    arm: 'decider',
    id: 'bench.verifier.sama_question',
    hash: 'sha256:e8d3a2227ca954edc48f265b81f07fc7ae91544eca6f23ae9238e24b0cd64751',
    note: 'the two-criteria `choice` question; unchanged since the shadow run',
  },
  {
    // Literal on purpose (pipeline #83): this entry records v2 as it was
    // MEASURED. Writing `VERIFIER_PROMPT_VERSION`/`VERIFIER_PROMPT_HASH` here
    // would silently relabel v2 as whatever version ships next, and the
    // committed v2 run files would then read as v3. The production constants
    // are asserted equal to this entry today by `assertVerifierPromptHistory()`
    // (module load) — a bump that forgets an appended entry throws there.
    version: 2,
    arm: 'production-gemini',
    id: 'ocr.verifier.ai_prompt_template',
    hash: 'sha256:01274416be4f0f03241df30a4cec72290297750f34c1001d5c691e908fb5baae',
    note: 'adds the price instruction (#80)',
  },
]

/**
 * `PROMPT_HISTORY_ENTRIES`, frozen (issue #93): the array and every entry are
 * `Object.freeze`d, so append-only is true at runtime and not only a review
 * convention — nothing can rewrite the entry a committed run resolves through.
 * Append to the literal above; never rewrite an existing entry.
 */
export const VERIFIER_PROMPT_HISTORY: readonly VerifierPromptHistoryEntry[] = Object.freeze(
  PROMPT_HISTORY_ENTRIES.map((entry) => Object.freeze(entry))
)

/**
 * The prompt identities this build sends, each with the version it records in
 * the run header (production's `VERIFIER_PROMPT_VERSION`; the bench-local
 * decider's own literal, issue #93). Read through `verifierPromptIdentity`, so
 * the registry is checked against the SAME values the run header records — not
 * against a second copy.
 */
function currentPrompts(): {
  arm: VerifierArm
  version: number
  id: string
  hash: string
}[] {
  return VERIFIER_ARMS.map((arm) => ({ arm, ...verifierPromptIdentity(arm) }))
}

/**
 * Every reason `history` cannot boot for `current` — empty when it can.
 *
 * Pure and data-in on purpose: the module-load guard below is only ever seen
 * PASSING, so a rule that lives inside it is never exercised by a test, and a
 * later refactor can delete it with the whole suite green. Taking the history
 * and the current prompts as parameters lets the rules be tested as data.
 *
 * The rules:
 * 1. every hash is a literal `sha256:` + 64 lowercase hex;
 * 2. every prompt this build sends is registered for its arm;
 * 3. each current identity's `(version, hash)` pair is the one registered — a
 *    version bumped alone, or a historical hash re-versioned, is refused
 *    (pipeline #83; #93 makes this pair what the run header stores);
 * 4. one version names exactly ONE prompt text, and one text has one version.
 *    Rule 3 alone does not close the mirror hole: changing the prompt text and
 *    its hash while appending the entry under the SAME version passes every
 *    other check, and two different prompts would then report as the same
 *    version — the misattribution this registry exists to prevent.
 */
export function verifierPromptProblems(
  history: readonly VerifierPromptHistoryEntry[],
  current: readonly { arm: VerifierArm; version: number; id: string; hash: string }[]
): string[] {
  const problems: string[] = []
  for (const entry of history) {
    if (!/^sha256:[0-9a-f]{64}$/u.test(entry.hash)) {
      problems.push(
        `verifier: VERIFIER_PROMPT_HISTORY holds a malformed hash for ${entry.arm} v${entry.version} ` +
          `(${entry.hash}); every entry is a literal sha256 of the exact prompt text.`
      )
    }
  }
  const hashByVersion = new Map<string, string>()
  const versionByHash = new Map<string, number>()
  for (const entry of history) {
    const byVersion = `${entry.arm} v${entry.version}`
    const byHash = `${entry.arm} ${entry.id} ${entry.hash}`
    const versionHash = hashByVersion.get(byVersion)
    if (versionHash !== undefined && versionHash !== entry.hash) {
      problems.push(
        `verifier: VERIFIER_PROMPT_HISTORY registers ${byVersion} with two prompts ` +
          `(${versionHash} and ${entry.hash}); a version must name one prompt text — bump the ` +
          'version and append the new pair.'
      )
    } else {
      hashByVersion.set(byVersion, entry.hash)
    }
    const hashVersion = versionByHash.get(byHash)
    if (hashVersion !== undefined && hashVersion !== entry.version) {
      problems.push(
        `verifier: VERIFIER_PROMPT_HISTORY registers ${entry.id} ${entry.hash} as v${hashVersion} ` +
          `and v${entry.version}; a prompt text has ONE version — the store resolves a run's ` +
          `version by its hash, so one text under two versions reads two ways. Change the text ` +
          `(a new prompt is a new hash) or point production's version back at v${hashVersion}.`
      )
    } else {
      versionByHash.set(byHash, entry.version)
    }
  }
  for (const prompt of current) {
    const registered = history.find(
      (entry) => entry.arm === prompt.arm && entry.id === prompt.id && entry.hash === prompt.hash
    )
    if (!registered) {
      problems.push(
        `verifier: the current ${prompt.arm} prompt (${prompt.id} ${prompt.hash}) is not in ` +
          'VERIFIER_PROMPT_HISTORY. Append its identity as a new literal entry — never rewrite an ' +
          'existing one — so the runs already measured against it stay readable.'
      )
      continue
    }
    // Every arm has a version to agree with (production's constant or the
    // bench-local literal): the run header stores the version and the hash
    // together, so both must be the measured pair.
    if (prompt.version !== registered.version) {
      problems.push(
        `verifier: the current ${prompt.arm} identity is v${prompt.version} ${prompt.hash}, but ` +
          `VERIFIER_PROMPT_HISTORY records that hash as v${registered.version}. The run header ` +
          'and the run report send the version and the hash together; bump both, and append the ' +
          'new pair rather than editing an existing entry.'
      )
    }
  }
  return problems
}

/**
 * Fail loudly when a prompt this code sends is not in the history. Called at
 * module load: the bench will not start (and CI will not pass) after a prompt
 * edit that forgot to append its identity, which is what keeps an old run file
 * readable instead of silently re-labelling it.
 *
 * Pipeline #83 adds the second half of that guard: the run report sends a
 * VERSION and a HASH together, so the current `(version, hash)` pair — not just
 * the hash — must be exactly the production-gemini entry. Without it a version
 * bumped alone would make every run report attribute v2's prompt to a version
 * nothing was ever measured at, and the bench would still call the run valid.
 * `verifierPromptProblems()` holds the rules and is tested directly.
 */
export function assertVerifierPromptHistory(): void {
  const [problem] = verifierPromptProblems(VERIFIER_PROMPT_HISTORY, currentPrompts())
  if (problem !== undefined) throw new BenchError(problem)
}

assertVerifierPromptHistory()

/**
 * The prompt identity each arm sends, recorded in the run header as
 * `{ id, hash, version }` (issue #93: the version is part of the artifact, not
 * resolved from the hash at read time, so a header relabelled between two KNOWN
 * identities is refused by the store). The bench's store format keeps the
 * `sha256:` display prefix; the run report strips it because the contract's
 * field is bare hex.
 *
 * `production-gemini` reads production's constants — the same ones the run
 * report emits — so a shadow run and a live run of the same build name the
 * same prompt. `decider` stays bench-local: it is not a production prompt.
 */
export function verifierPromptIdentity(arm: VerifierArm): {
  id: string
  hash: string
  version: number
} {
  if (arm === 'decider') {
    return {
      id: 'bench.verifier.sama_question',
      hash: `sha256:${sha256(JSON.stringify(verifierQuestion()))}`,
      version: VERIFIER_DECIDER_PROMPT_VERSION,
    }
  }
  return {
    id: VERIFIER_PROMPT_ID,
    hash: `sha256:${VERIFIER_PROMPT_HASH}`,
    version: VERIFIER_PROMPT_VERSION,
  }
}

/**
 * The known version of a recorded prompt identity, or null when it is unknown.
 * The store compares a run header's own `version` against this (issue #93); it
 * is also how a pre-#93 file, which recorded only `{ id, hash }`, gets its
 * version back on read.
 */
export function verifierPromptVersion(
  arm: VerifierArm,
  prompt: { id: string; hash: string }
): number | null {
  for (const entry of VERIFIER_PROMPT_HISTORY) {
    if (entry.arm === arm && entry.id === prompt.id && entry.hash === prompt.hash) {
      return entry.version
    }
  }
  return null
}

export type VerifierVerdict = 'yes' | 'no' | 'unresolved'

export type VerifierFailure =
  | 'auth'
  | 'bad_request'
  | 'rate_limited'
  | 'unavailable'
  | 'timeout'
  | 'network'
  | 'bad_response'
  | 'fatal'

/** One committed observation: a paid answer or a failed call, never both. */
export interface VerifierRecord {
  /** The frozen sample pair id (`p001`…). */
  id: string
  reviewItemId: string
  itemName: string
  entryName: string
  itemStore: string
  entryStore: string
  reason: string
  matchMethod: string
  /** Same product key on both sides: a taxonomy control, not an identity pair. */
  selfPair: boolean
  ok: boolean
  /** Derived verdict; null only for a failed call (no paid reply arrived). */
  verdict: VerifierVerdict | null
  /** The provider's reply exactly as returned; null when none arrived or over cap. */
  rawResponse: string | null
  httpStatus: number | null
  /** Decider confidence (null for the chat arm: the prompt asks for one word). */
  confidence: number | null
  /** Decider probability map over the criteria slugs (null for the chat arm). */
  probabilities: Record<string, number> | null
  latencyMs: number
  usage: UsageRecord
  resolvedModel: string | null
  provider: string | null
  failure: VerifierFailure | null
  error: string | null
}

function zeroUsage(): UsageRecord {
  return { promptTokens: 0, completionTokens: 0, cost: null }
}

function recordBase(
  row: VerifierSamplePair
): Pick<
  VerifierRecord,
  | 'id'
  | 'reviewItemId'
  | 'itemName'
  | 'entryName'
  | 'itemStore'
  | 'entryStore'
  | 'reason'
  | 'matchMethod'
  | 'selfPair'
> {
  return {
    id: row.id,
    reviewItemId: row.reviewItemId,
    itemName: row.pair.itemName,
    entryName: row.pair.entryName,
    itemStore: row.pair.itemStore,
    entryStore: row.pair.entryStore,
    reason: row.reason,
    matchMethod: row.matchMethod,
    selfPair: isSelfPair(row.pair),
  }
}

function failedRecord(
  row: VerifierSamplePair,
  failure: VerifierFailure,
  fields: {
    latencyMs: number
    httpStatus?: number | null
    rawResponse?: string | null
    error: string
  }
): VerifierRecord {
  return {
    ...recordBase(row),
    ok: false,
    verdict: null,
    rawResponse: fields.rawResponse ?? null,
    httpStatus: fields.httpStatus ?? null,
    confidence: null,
    probabilities: null,
    latencyMs: fields.latencyMs,
    usage: zeroUsage(),
    resolvedModel: null,
    provider: null,
    failure,
    error: fields.error,
  }
}

function classifyStatus(status: number): VerifierFailure {
  if (status === 401 || status === 403) return 'auth'
  if (status === 429) return 'rate_limited'
  if (status >= 500 && status <= 599) return 'unavailable'
  if (status >= 400 && status <= 499) return 'bad_request'
  return 'fatal'
}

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

/** One parsed decisions answer (the `verdict` question). */
export interface DeciderAnswer {
  choice: VerifierChoice
  confidence: number
  probabilities: Record<string, number> | null
  resolvedModel: string | null
  provider: string | null
  cost: number | null
  promptTokens: number | null
  completionTokens: number | null
}

/**
 * Parse a decisions body: `answers.verdict.{choice,confidence,probabilities}`
 * plus `usage`, `model` (resolved) and `provider`. A missing choice/confidence
 * or a choice outside `sama|beda` is a typed error (the call was paid for but
 * produced no usable answer); missing usage is tolerated and recorded as null,
 * never estimated.
 */
export function parseVerifierDecisionBody(body: unknown): DeciderAnswer {
  const root = asRecord(body)
  const answer = asRecord(asRecord(root?.answers)?.[VERIFIER_QUESTION_KEY])
  const choice = asString(answer?.choice)
  const confidence = asNumber(answer?.confidence)
  if (!choice || confidence === null) {
    throw new Error(
      `decisions response has no ${VERIFIER_QUESTION_KEY} choice/confidence: ` +
        `${JSON.stringify(body).slice(0, 200)}`
    )
  }
  if (!isVerifierChoice(choice)) {
    throw new Error(
      `decisions response chose "${choice}", outside the question's criteria ` +
        `(${VERIFIER_CHOICES.join('|')}): ${JSON.stringify(body).slice(0, 200)}`
    )
  }
  const usage = asRecord(root?.usage)
  return {
    choice,
    confidence,
    probabilities: probabilitiesOf(answer?.probabilities),
    resolvedModel: asString(root?.model),
    provider: asString(root?.provider),
    cost: asNumber(usage?.cost),
    promptTokens: asNumber(usage?.input_tokens),
    completionTokens: asNumber(usage?.output_tokens),
  }
}

export interface VerifierCallOptions {
  row: VerifierSamplePair
  model: string
  apiKey: string
  fetch: FetchLike
  clock: () => number
  timeoutMs: number
  url: string
}

/**
 * Make ONE decider call. Never throws for expected conditions: every failure
 * resolves to `ok: false` with a typed `failure`, so one bad pair cannot sink a
 * run and the row is preserved as evidence.
 */
export async function callDecider(options: VerifierCallOptions): Promise<VerifierRecord> {
  const { row, model, apiKey, fetch: fetchFn, clock } = options
  const body = verifierDecisionBody(row.pair, model)
  const start = clock()
  let response: Response
  try {
    response = await fetchFn(options.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body,
      signal: AbortSignal.timeout(options.timeoutMs),
    })
  } catch (error: unknown) {
    const name = error instanceof Error ? error.name : ''
    return failedRecord(
      row,
      name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'network',
      {
        latencyMs: Math.max(0, Math.round(clock() - start)),
        error: sanitizeError(error instanceof Error ? error.message : String(error)),
      }
    )
  }
  const latencyMs = Math.max(0, Math.round(clock() - start))
  let text = ''
  try {
    text = await response.text()
  } catch {
    text = ''
  }
  const rawResponse =
    text.length > 0 && Buffer.byteLength(text, 'utf8') <= VERIFIER_RAW_RESPONSE_MAX_BYTES
      ? text
      : null

  if (!response.ok) {
    return failedRecord(row, classifyStatus(response.status), {
      latencyMs,
      httpStatus: response.status,
      rawResponse,
      error: `HTTP ${response.status}${text ? `: ${sanitizeError(text)}` : ''}`,
    })
  }
  if (text.length === 0) {
    return failedRecord(row, 'bad_response', {
      latencyMs,
      httpStatus: response.status,
      rawResponse: '',
      error: 'HTTP 200 with an empty body (a paid reply with no answer)',
    })
  }
  if (rawResponse === null) {
    return failedRecord(row, 'bad_response', {
      latencyMs,
      httpStatus: response.status,
      error: `reply body exceeds the ${VERIFIER_RAW_RESPONSE_MAX_BYTES}-byte capture cap; not stored`,
    })
  }

  let parsed: DeciderAnswer
  try {
    parsed = parseVerifierDecisionBody(JSON.parse(text))
  } catch (error: unknown) {
    return failedRecord(row, 'bad_response', {
      latencyMs,
      httpStatus: response.status,
      rawResponse,
      error: sanitizeError(errorMessage(error)),
    })
  }
  return {
    ...recordBase(row),
    ok: true,
    verdict: parsed.choice === 'sama' ? 'yes' : 'no',
    rawResponse,
    httpStatus: response.status,
    confidence: parsed.confidence,
    probabilities: parsed.probabilities,
    latencyMs,
    usage: {
      promptTokens: parsed.promptTokens ?? 0,
      completionTokens: parsed.completionTokens ?? 0,
      cost: parsed.cost,
    },
    resolvedModel: parsed.resolvedModel,
    provider: parsed.provider,
    failure: null,
    error: null,
  }
}

export interface VerifierChatCallOptions {
  row: VerifierSamplePair
  model: string
  client: ChatClient
  clock: () => number
  /**
   * Exact prompt text; omitted = the production prompt for `row.pair`. The
   * price-anchoring probe (issue #80) renders one variant of the SAME
   * production prompt and sends it down this identical call path, so a variant
   * differs only in the prompt bytes, never in the transport or the parser.
   */
  prompt?: string
}

/**
 * Make ONE production-prompt call. The request is byte-for-byte the production
 * verifier's: the same prompt builder, the same `deterministicConfig()`, no
 * `reasoning` field. An empty reply is a PAID reply with no answer and is
 * recorded as `unresolved` (exactly how production's parser treats it), not as
 * a failed call.
 */
export async function callProductionGemini(
  options: VerifierChatCallOptions
): Promise<VerifierRecord> {
  const { row, model, client, clock } = options
  const prompt = options.prompt ?? verifierPairPrompt(row.pair)
  const start = clock()
  try {
    const result = await Effect.runPromise(
      client.chat({
        model,
        text: prompt,
        ...deterministicConfig(),
      })
    )
    const latencyMs = Math.max(0, Math.round(clock() - start))
    const replyBytes = Buffer.byteLength(result.text, 'utf8')
    if (replyBytes > VERIFIER_RAW_RESPONSE_MAX_BYTES) {
      return {
        ...recordBase(row),
        ok: false,
        verdict: null,
        rawResponse: null,
        httpStatus: null,
        confidence: null,
        probabilities: null,
        latencyMs,
        usage: { ...result.usage },
        resolvedModel: result.model,
        provider: null,
        failure: 'bad_response',
        error:
          `reply is ${replyBytes} bytes, over the ${VERIFIER_RAW_RESPONSE_MAX_BYTES}-byte ` +
          'raw-response cap; not stored',
      }
    }
    const answer = parseVerifyAnswer(result.text)
    return {
      ...recordBase(row),
      ok: true,
      verdict: answer === 'YES' ? 'yes' : answer === 'NO' ? 'no' : 'unresolved',
      rawResponse: result.text,
      httpStatus: null,
      confidence: null,
      probabilities: null,
      latencyMs,
      usage: { ...result.usage },
      resolvedModel: result.model,
      provider: null,
      failure: null,
      error: null,
    }
  } catch (error: unknown) {
    return failedRecord(row, 'fatal', {
      latencyMs: Math.max(0, Math.round(clock() - start)),
      error: sanitizeError(error instanceof Error ? error.message : String(error)),
    })
  }
}

/** Counts every report needs, split by the identity/self-pair rule. */
export interface VerdictCounts {
  total: number
  answered: number
  failed: number
  yes: number
  no: number
  unresolved: number
}

export interface VerifierTotals {
  calls: number
  answered: number
  failed: number
  coverage: number
  verdicts: { yes: number; no: number; unresolved: number }
  identity: VerdictCounts
  self: VerdictCounts
  resolvedModels: string[]
  providers: string[]
  usage: UsageTotals
  latencyMs: { p50: number | null; p95: number | null; max: number | null }
}

function countRecord(records: readonly VerifierRecord[]): VerdictCounts {
  const counts: VerdictCounts = {
    total: records.length,
    answered: 0,
    failed: 0,
    yes: 0,
    no: 0,
    unresolved: 0,
  }
  for (const record of records) {
    if (!record.ok) {
      counts.failed += 1
      continue
    }
    counts.answered += 1
    if (record.verdict === 'yes') counts.yes += 1
    else if (record.verdict === 'no') counts.no += 1
    else counts.unresolved += 1
  }
  return counts
}

/** Aggregate the records into the run's totals block (no estimation). */
export function verifierTotals(records: readonly VerifierRecord[]): VerifierTotals {
  const answered = records.filter((record) => record.ok)
  const identity = countRecord(records.filter((record) => !record.selfPair))
  const self = countRecord(records.filter((record) => record.selfPair))
  const verdicts = countRecord(records)
  const latencies = answered.map((record) => record.latencyMs)
  return {
    calls: records.length,
    answered: answered.length,
    failed: records.length - answered.length,
    coverage: records.length > 0 ? answered.length / records.length : 0,
    verdicts: { yes: verdicts.yes, no: verdicts.no, unresolved: verdicts.unresolved },
    identity,
    self,
    resolvedModels: [
      ...new Set(
        answered
          .map((record) => record.resolvedModel)
          .filter((value): value is string => typeof value === 'string' && value.length > 0)
      ),
    ].sort(),
    providers: [
      ...new Set(
        answered
          .map((record) => record.provider)
          .filter((value): value is string => typeof value === 'string' && value.length > 0)
      ),
    ].sort(),
    usage: usageTotals(answered.map((record) => record.usage)),
    latencyMs: {
      p50: percentile(latencies, 0.5),
      p95: percentile(latencies, 0.95),
      max: latencies.length === 0 ? null : Math.max(...latencies),
    },
  }
}

/** What the run header records about its samples and plan. */
export interface VerifierRunBudget {
  plannedCalls: number
  cap: number
  calls: number
  /** Priced calls the cost probe measured (the first VERIFIER_PROBE_CALLS). */
  probeCalls: number
  /** Measured cost of those calls, from the provider's `usage.cost`. */
  probeCostUsd: number
  /** `probeCostUsd / probeCalls × plannedCalls`. */
  projectedCostUsd: number
  /** Committed verifier spend the gate added to the projection. */
  priorSpendUsd: number
  /** The ceiling the gate compared against. */
  limitUsd: number
}

export interface VerifierRunHeader {
  schema: 1
  task: 'verifier'
  arm: VerifierArm
  model: string
  modelSlug: string
  /** Provider-resolved model build (lexicographically first when it rotates). */
  resolvedModel: string | null
  /** Serving provider (lexicographically first; records keep the per-call value). */
  provider: string | null
  samples: { version: number; manifestHash: string }
  /**
   * The prompt identity the arm sent — `id`, `sha256` and the resolving
   * `version` (issue #93). The version is written with the hash and checked by
   * the store against the registry's `(arm, hash)` entry, so a header that
   * relabels a known prompt with another known version is a hard error.
   */
  prompt: { id: string; hash: string; version: number }
  /**
   * The generation config the chat arm sent. Null for the decisions arm: the
   * decisions wire has no temperature/seed field (the provider's own defaults
   * apply), and recording one would imply a pin that was never sent.
   */
  generation: { temperature: number; seed: number } | null
  transport: 'chat' | 'decisions'
  endpoint: string
  /** One HTTP attempt per call. */
  attemptsPerCall: 1
  /** Bench-owned per-attempt timeout; null when the chat client owns it. */
  timeoutMs: number | null
  budget: VerifierRunBudget
  /** The frozen sample's split, duplicated for the report's sanity checks. */
  pairs: { total: number; identity: number; self: number }
  startedAt: string
  finishedAt: string
  records: VerifierRecord[]
  totals: VerifierTotals
}

export type VerifierRun = VerifierRunHeader

export interface VerifierRunOptions {
  arm: VerifierArm
  model: string
  samples: VerifierSamples
  /** Chat arm: the OpenRouter client (the CLI builds one with `retries: 0`). */
  client?: ChatClient
  /** Decider arm: the key (never stored) and transport. */
  apiKey?: string
  fetch?: FetchLike
  clock?: () => number
  now?: () => Date
  concurrency?: number
  timeoutMs?: number
  /** Hard call cap; may only lower the plan (one call per frozen pair). */
  maxCalls?: number
  /** Task budget; the run refuses to continue when the projection exceeds it. */
  costLimitUsd?: number
  /** Committed verifier spend before this arm (from the existing run files). */
  priorSpendUsd?: number
  onRecord?: (record: VerifierRecord, done: number, total: number) => void
  log?: (message: string) => void
}

function armTransport(arm: VerifierArm): 'chat' | 'decisions' {
  return arm === 'decider' ? 'decisions' : 'chat'
}

/**
 * Execute one bounded arm run: every frozen pair exactly once, one HTTP attempt
 * per pair. A small worker pool keeps wall time sane, while the returned
 * records are assembled in SAMPLE order, so a committed file does not depend on
 * completion order. A failed call is a row and the run continues; nothing is
 * retried.
 */
export async function runVerifier(options: VerifierRunOptions): Promise<VerifierRun> {
  const { samples, arm, model } = options
  const plan = samples.pairs
  const plannedCalls = plan.length
  const cap = options.maxCalls ?? plannedCalls
  if (cap < plannedCalls) {
    throw new BenchError(
      `verifier: the frozen sample plans ${plannedCalls} calls but --max-calls is ${cap}. ` +
        'The cap can only bound a run, never truncate it: raise the cap or freeze a smaller ' +
        'sample version.'
    )
  }
  const limitUsd = options.costLimitUsd ?? VERIFIER_COST_LIMIT_USD
  const priorSpendUsd = options.priorSpendUsd ?? 0
  const transport = armTransport(arm)
  const timeoutMs =
    transport === 'decisions' ? (options.timeoutMs ?? VERIFIER_DECISION_TIMEOUT_MS) : null
  const url = transport === 'decisions' ? VERIFIER_DECISIONS_URL : VERIFIER_CHAT_URL
  const fetchFn = options.fetch ?? fetch
  const clock = options.clock ?? (() => performance.now())
  const now = options.now ?? (() => new Date())
  const concurrency = Math.max(
    1,
    Math.min(options.concurrency ?? VERIFIER_CONCURRENCY, plannedCalls)
  )
  const startedAt = now().toISOString()

  if (transport === 'chat' && options.client === undefined) {
    throw new BenchError('verifier: the chat arm needs a client (production path) to call')
  }
  if (transport === 'decisions' && (options.apiKey === undefined || options.apiKey.length === 0)) {
    throw new BenchError('verifier: the decider arm needs OPEN_ROUTER_KEY to call')
  }

  const records: Array<VerifierRecord | undefined> = new Array(plannedCalls)
  const budget: VerifierRunBudget = {
    plannedCalls,
    cap,
    calls: 0,
    probeCalls: 0,
    probeCostUsd: 0,
    projectedCostUsd: 0,
    priorSpendUsd,
    limitUsd,
  }
  let done = 0
  let next = 0
  let probeEvaluated = false
  let gateError: BenchError | null = null

  // The spend gate. Evaluated once, before a worker claims work after the
  // VERIFIER_PROBE_CALLS-th call completed: the measured mean per-call cost is
  // projected over the whole arm and compared with the task budget, including
  // the verifier spend already committed by the other arm. An over-budget
  // projection aborts BEFORE the remaining calls and writes no run file.
  const evaluateProbe = (): void => {
    if (probeEvaluated || done < VERIFIER_PROBE_CALLS) return
    probeEvaluated = true
    const priced: number[] = []
    for (const record of records) {
      if (record?.ok === true && record.usage.cost !== null) priced.push(record.usage.cost)
    }
    budget.probeCalls = priced.length
    budget.probeCostUsd = priced.reduce((sum, cost) => sum + cost, 0)
    const mean = priced.length > 0 ? budget.probeCostUsd / priced.length : 0
    budget.projectedCostUsd = mean * plannedCalls
    const projectedTotal = priorSpendUsd + budget.projectedCostUsd
    if (priced.length > 0 && projectedTotal > limitUsd) {
      gateError = new BenchError(
        `verifier: spend gate tripped — the first ${priced.length} priced call(s) cost ` +
          `$${budget.probeCostUsd.toFixed(6)} (mean $${mean.toFixed(6)}/call), projecting ` +
          `$${budget.projectedCostUsd.toFixed(4)} for ${plannedCalls} calls; with ` +
          `$${priorSpendUsd.toFixed(4)} already committed that is $${projectedTotal.toFixed(4)} ` +
          `against the $${limitUsd.toFixed(2)} budget. No run file written; lower the plan ` +
          '(freeze a smaller sample), raise --budget-usd deliberately, or stop here.'
      )
    }
  }

  const callOne = async (row: VerifierSamplePair): Promise<VerifierRecord> => {
    if (transport === 'decisions') {
      return await callDecider({
        row,
        model,
        apiKey: options.apiKey ?? '',
        fetch: fetchFn,
        clock,
        timeoutMs: options.timeoutMs ?? VERIFIER_DECISION_TIMEOUT_MS,
        url: VERIFIER_DECISIONS_URL,
      })
    }
    return await callProductionGemini({ row, model, client: options.client!, clock })
  }

  const worker = async (): Promise<void> => {
    while (true) {
      evaluateProbe()
      if (gateError !== null) return
      const index = next
      next += 1
      const row = plan[index]
      if (!row) return
      const record = await callOne(row)
      records[index] = record
      done += 1
      budget.calls = done
      options.onRecord?.(record, done, plannedCalls)
      options.log?.(
        `${done}/${plannedCalls} ${record.id} ${record.selfPair ? '[self] ' : ''}` +
          `${record.itemName} ↔ ${record.entryName} → ` +
          (record.ok ? String(record.verdict) : `FAILED ${record.failure}`)
      )
    }
  }
  await Promise.all(Array.from({ length: concurrency }, () => worker()))

  if (gateError !== null) throw gateError

  const committed: VerifierRecord[] = []
  for (const [index, record] of records.entries()) {
    if (!record) {
      throw new BenchError(
        `verifier: the run did not produce a record for ${plan[index]?.id ?? `pair ${index}`}; ` +
          'this is a harness bug, not a model failure. Nothing written.'
      )
    }
    committed.push(record)
  }
  if (committed.every((record) => !record.ok)) {
    throw new BenchError(
      `verifier: every call failed for "${model}" (${committed[0]?.error ?? 'no records'}); ` +
        'no run file written. Check OPEN_ROUTER_KEY and the model id, then retry.'
    )
  }
  const totals = verifierTotals(committed)
  const generation = transport === 'chat' ? deterministicConfig() : null
  return {
    schema: 1,
    task: 'verifier',
    arm,
    model,
    modelSlug: modelSlug(model),
    resolvedModel: totals.resolvedModels[0] ?? null,
    provider: totals.providers[0] ?? null,
    samples: { version: samples.version, manifestHash: samples.manifestHash },
    prompt: verifierPromptIdentity(arm),
    generation,
    transport,
    endpoint: url,
    attemptsPerCall: VERIFIER_ATTEMPTS_PER_CALL,
    timeoutMs,
    budget: { ...budget, calls: committed.length },
    pairs: {
      total: samples.pairs.length,
      identity: samples.counts.identityPairs,
      self: samples.counts.selfPairs,
    },
    startedAt,
    finishedAt: now().toISOString(),
    records: committed,
    totals,
  }
}
