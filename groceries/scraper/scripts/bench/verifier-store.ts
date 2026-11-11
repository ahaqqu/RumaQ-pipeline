// The append-only verifier-shadow run store: parse, list, guard and write the
// per-arm files under benchmarks/verifier/runs/.
//
// Invariants (the same contract as the vision/embedding/decision stores):
//   1. a run file is written once; `run` refuses an overwrite without --force,
//      and a forced re-run warns on stderr naming the file it replaces;
//   2. every run in the store shares ONE verifier samples identity (version +
//      manifest hash): a re-frozen sample is refused, not mixed;
//   3. a file is parsed, never cast: a hand-edited or truncated run fails as a
//      `bench:` error naming the offending field, not as a report crash;
//   4. serialization is deterministic (sorted keys, trailing newline, atomic
//      write), so regenerating a report never changes a run file;
//   5. a run's prompt identity is `{ id, hash, version }`, and the version must
//      be the registry's version for that `(arm, hash)` (issue #93). A file
//      written before the field existed is backfilled from the registry on
//      read; a file that carries a different KNOWN version is a hard error.
//
// A run's file identity is its model id (the same rule as the decision store);
// the arm it measured is in the header and is cross-checked against the
// transport, so the two arms cannot be silently confused in one file.

import { existsSync, readdirSync } from 'node:fs'
import path from 'node:path'

import {
  array,
  boolean,
  integer,
  literal,
  minLength,
  minValue,
  nullable,
  number,
  object,
  optional,
  pipe,
  record,
  safeParse,
  string,
  union,
} from 'valibot'

import { verifierRunFile, verifierRunsDir, type VerifierSamples } from './verifier-samples.js'
import {
  verifierPromptIdentity,
  verifierPromptVersion,
  verifierTotals,
  type VerifierRecord,
  type VerifierRun,
} from './verifier.js'
import {
  BenchError,
  errorMessage,
  modelSlug,
  readJson,
  stableJson,
  writeJsonAtomic,
} from './store.js'

const usageRecordSchema = object({
  promptTokens: number(),
  completionTokens: number(),
  cost: nullable(number()),
})

const verdictCountsSchema = object({
  total: pipe(number(), integer(), minValue(0)),
  answered: pipe(number(), integer(), minValue(0)),
  failed: pipe(number(), integer(), minValue(0)),
  yes: pipe(number(), integer(), minValue(0)),
  no: pipe(number(), integer(), minValue(0)),
  unresolved: pipe(number(), integer(), minValue(0)),
})

const verifierRecordSchema = object({
  id: pipe(string(), minLength(1)),
  reviewItemId: pipe(string(), minLength(1)),
  itemName: pipe(string(), minLength(1)),
  entryName: pipe(string(), minLength(1)),
  itemStore: pipe(string(), minLength(1)),
  entryStore: pipe(string(), minLength(1)),
  reason: pipe(string(), minLength(1)),
  matchMethod: pipe(string(), minLength(1)),
  selfPair: boolean(),
  ok: boolean(),
  verdict: nullable(union([literal('yes'), literal('no'), literal('unresolved')])),
  rawResponse: nullable(string()),
  httpStatus: nullable(number()),
  confidence: nullable(number()),
  probabilities: nullable(record(string(), number())),
  latencyMs: number(),
  usage: usageRecordSchema,
  resolvedModel: nullable(string()),
  provider: nullable(string()),
  failure: nullable(
    union([
      literal('auth'),
      literal('bad_request'),
      literal('rate_limited'),
      literal('unavailable'),
      literal('timeout'),
      literal('network'),
      literal('bad_response'),
      literal('fatal'),
    ])
  ),
  error: nullable(string()),
})

const totalsSchema = object({
  calls: pipe(number(), integer(), minValue(0)),
  answered: pipe(number(), integer(), minValue(0)),
  failed: pipe(number(), integer(), minValue(0)),
  coverage: number(),
  verdicts: object({
    yes: pipe(number(), integer(), minValue(0)),
    no: pipe(number(), integer(), minValue(0)),
    unresolved: pipe(number(), integer(), minValue(0)),
  }),
  identity: verdictCountsSchema,
  self: verdictCountsSchema,
  resolvedModels: array(string()),
  providers: array(string()),
  usage: object({
    promptTokens: number(),
    completionTokens: number(),
    cost: number(),
    costMissing: number(),
  }),
  latencyMs: object({
    p50: nullable(number()),
    p95: nullable(number()),
    max: nullable(number()),
  }),
})

const budgetSchema = object({
  plannedCalls: pipe(number(), integer(), minValue(1)),
  cap: pipe(number(), integer(), minValue(1)),
  calls: pipe(number(), integer(), minValue(0)),
  probeCalls: pipe(number(), integer(), minValue(0)),
  probeCostUsd: number(),
  projectedCostUsd: number(),
  priorSpendUsd: number(),
  limitUsd: number(),
})

const verifierRunSchema = object({
  schema: literal(1),
  task: literal('verifier'),
  arm: union([literal('production-gemini'), literal('decider')]),
  model: pipe(string(), minLength(1)),
  modelSlug: pipe(string(), minLength(1)),
  resolvedModel: nullable(string()),
  provider: nullable(string()),
  samples: object({
    version: pipe(number(), integer(), minValue(1)),
    manifestHash: string(),
  }),
  prompt: object({
    id: pipe(string(), minLength(1)),
    hash: pipe(string(), minLength(1)),
    // Issue #93: every run written by this code carries the resolving version.
    // A pre-#93 file has no such field; the store backfills it from the
    // registry on read, below (the version is not guessed — the registry pins
    // one version per `(arm, id, hash)`).
    version: optional(pipe(number(), integer(), minValue(1))),
  }),
  generation: nullable(object({ temperature: number(), seed: number() })),
  transport: union([literal('chat'), literal('decisions')]),
  endpoint: pipe(string(), minLength(1)),
  attemptsPerCall: literal(1),
  timeoutMs: nullable(number()),
  budget: budgetSchema,
  pairs: object({
    total: pipe(number(), integer(), minValue(1)),
    identity: pipe(number(), integer(), minValue(0)),
    self: pipe(number(), integer(), minValue(0)),
  }),
  startedAt: string(),
  finishedAt: string(),
  records: array(verifierRecordSchema),
  totals: totalsSchema,
})

/**
 * Parse one verifier run file and enforce the invariants the report depends on:
 * the slug is derived from the model, the arm agrees with its transport, every
 * record is a coherent answer or failure, pair ids are unique, and the totals
 * block is exactly what the records aggregate to (a hand edit cannot quietly
 * change a number).
 */
export function parseVerifierRunFile(raw: unknown, filePath: string): VerifierRun {
  const parsed = safeParse(verifierRunSchema, raw)
  if (!parsed.success) {
    const issue = parsed.issues[0]
    const at = issue.path?.map((item) => String(item.key)).join('.') ?? ''
    throw new BenchError(
      `${filePath} is not a schema-1 verifier run: ${at || '(root)'} — ${issue.message}. ` +
        'Fix or restore the file from git; the run store is append-only.'
    )
  }
  const run = parsed.output as VerifierRun
  const derivedSlug = modelSlug(run.model)
  if (derivedSlug !== run.modelSlug) {
    throw new BenchError(
      `${filePath} declares modelSlug "${run.modelSlug}" but model "${run.model}" is ` +
        `"${derivedSlug}"; fix the file or rename it deliberately. The run store is append-only.`
    )
  }
  if (run.arm === 'decider' && run.transport !== 'decisions') {
    throw new BenchError(`${filePath} declares arm "decider" with transport "${run.transport}"`)
  }
  if (run.arm === 'production-gemini' && run.transport !== 'chat') {
    throw new BenchError(
      `${filePath} declares arm "production-gemini" with transport "${run.transport}"`
    )
  }
  if (run.transport === 'chat' && run.generation === null) {
    throw new BenchError(
      `${filePath} is a chat run but records no generation config; the production path pins ` +
        'temperature 0 and seed 42, and a run must record what it sent.'
    )
  }
  if (run.transport === 'decisions' && run.generation !== null) {
    throw new BenchError(
      `${filePath} is a decisions run but records a generation config; the decisions wire has ` +
        'no temperature/seed field, so recording one would imply a pin that was never sent.'
    )
  }
  // A run is evidence of the prompt it was measured with, so a KNOWN
  // historical identity is accepted (the committed shadow run predates #80's
  // price instruction); an unknown one is still refused.
  const expectedPrompt = verifierPromptIdentity(run.arm)
  const knownVersion = verifierPromptVersion(run.arm, run.prompt)
  if (run.prompt.id !== expectedPrompt.id || knownVersion === null) {
    throw new BenchError(
      `${filePath} records prompt ${run.prompt.id} (${run.prompt.hash}), which is not a known ` +
        `${run.arm} prompt identity (current: ${expectedPrompt.id} ${expectedPrompt.hash}). ` +
        'Restore the file or re-run the arm against a prompt this code knows.'
    )
  }
  // Issue #93: the header now records the version TOGETHER with the hash, and
  // the registry pins that hash to exactly one version. A header whose version
  // is a different (also known) version of the same arm is a run relabelled
  // between two legitimate identities — refuse it instead of letting the report
  // quote it as evidence for a prompt nothing was measured with. The schema
  // makes the field optional and the header type requires it, so the parsed
  // output (not the narrowed `VerifierRun`) is what may still lack it.
  const recordedVersion: number | undefined = parsed.output.prompt.version
  if (recordedVersion === undefined) {
    // Written before #93: backfill from the registry. Not a guess — rule 4 of
    // `verifierPromptProblems` (one prompt text, one version) is what makes the
    // answer unique, and the identity was just proven registered.
    run.prompt = { ...run.prompt, version: knownVersion }
  } else if (recordedVersion !== knownVersion) {
    throw new BenchError(
      `${filePath} records the ${run.arm} prompt ${run.prompt.hash} as v${recordedVersion}, ` +
        `but the registry holds ${run.arm} ${run.prompt.hash} as v${knownVersion}. The run header ` +
        'must name the version that was measured with that hash; a relabelled header is a hard ' +
        'error, not a warning. Restore the file from git, or re-run the arm if it is genuinely a ' +
        'new prompt.'
    )
  }
  const seen = new Set<string>()
  for (const record of run.records) {
    if (seen.has(record.id)) {
      throw new BenchError(
        `${filePath} holds pair "${record.id}" more than once; a run asks each frozen pair once`
      )
    }
    seen.add(record.id)
    if (record.ok) {
      if (record.verdict === null || record.failure !== null) {
        throw new BenchError(
          `${filePath} record "${record.id}" is ok but carries no verdict or a failure code`
        )
      }
    } else if (record.verdict !== null || record.failure === null) {
      throw new BenchError(
        `${filePath} record "${record.id}" is failed but carries a verdict or no failure code`
      )
    }
  }
  if (run.records.length !== run.totals.calls || run.budget.calls !== run.records.length) {
    throw new BenchError(
      `${filePath} records ${run.records.length} but totals.calls=${run.totals.calls} / ` +
        `budget.calls=${run.budget.calls}; the file is internally inconsistent.`
    )
  }
  if (run.records.length !== run.pairs.total) {
    throw new BenchError(
      `${filePath} records ${run.records.length} but its pairs.total is ${run.pairs.total}; ` +
        'a run asks every frozen pair exactly once.'
    )
  }
  if (run.records.length > run.budget.cap || run.records.length > run.budget.plannedCalls) {
    throw new BenchError(
      `${filePath} recorded ${run.records.length} calls above its planned/cap budget ` +
        `(${run.budget.plannedCalls}/${run.budget.cap}); a run cannot exceed its cap.`
    )
  }
  const recomputed = verifierTotals(run.records as VerifierRecord[])
  if (stableJson(recomputed) !== stableJson(run.totals)) {
    throw new BenchError(
      `${filePath} totals do not match its records; the report would quote numbers the evidence ` +
        'does not support. Restore the file from git rather than editing it.'
    )
  }
  if (run.totals.identity.total + run.totals.self.total !== run.pairs.total) {
    throw new BenchError(
      `${filePath} pairs split ${run.totals.identity.total}+${run.totals.self.total} does not ` +
        `sum to pairs.total ${run.pairs.total}.`
    )
  }
  return run
}

/** All committed verifier runs in file-name order (= model-slug order). */
export function listVerifierRuns(root: string): VerifierRun[] {
  const dir = verifierRunsDir(root)
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return []
    throw new BenchError(`cannot list ${dir}: ${errorMessage(error)}`)
  }
  const runs: VerifierRun[] = []
  for (const name of names.filter((entry) => entry.endsWith('.json')).sort()) {
    const filePath = path.join(dir, name)
    const run = parseVerifierRunFile(readJson<unknown>(filePath), filePath)
    const expectedSlug = name.slice(0, -'.json'.length)
    if (run.modelSlug !== expectedSlug) {
      throw new BenchError(
        `${filePath} declares modelSlug "${run.modelSlug}"; the file name must match`
      )
    }
    runs.push(run)
  }
  const versions = [...new Set(runs.map((run) => run.samples.version))].sort((a, b) => a - b)
  if (versions.length > 1) {
    throw new BenchError(
      `verifier run store mixes samples versions ${versions.join(', ')}; the report would compare ` +
        'incompatible runs. Archive the old set and re-run both arms.'
    )
  }
  const manifests = [...new Set(runs.map((run) => run.samples.manifestHash))].sort()
  if (manifests.length > 1) {
    throw new BenchError(
      `verifier run store mixes samples manifests (${manifests.join(', ')}); the runs were ` +
        'produced against different sample bytes. Archive the old set and re-run both arms.'
    )
  }
  return runs
}

/** Committed verifier spend, from the runs' own measured `usage.cost`. */
export function verifierCommittedSpend(root: string): number {
  return listVerifierRuns(root).reduce((sum, run) => sum + run.totals.usage.cost, 0)
}

export interface VerifierAppendableTarget {
  filePath: string
  overwritten: boolean
  previousSamplesVersion: number | null
}

/**
 * The write guard, in the same order as the other tasks:
 *   1. samples identity: a new run must match every committed verifier run
 *      (version AND manifest hash — a version is not an identity);
 *   2. overwrite: an existing file for this model is refused without --force
 *      (a dry run is allowed to PLAN the overwrite);
 *   3. slug collision: two model ids with one file slug.
 * A failed guard makes no call and writes nothing.
 */
export function assertVerifierAppendable(
  root: string,
  model: string,
  samples: VerifierSamples,
  force: boolean,
  options: { dryRun?: boolean } = {}
): VerifierAppendableTarget {
  const existing = listVerifierRuns(root)
  const storeVersion = existing[0]?.samples.version
  if (storeVersion !== undefined && storeVersion !== samples.version) {
    throw new BenchError(
      `verifier run store is at samples v${storeVersion} but samples/version.json is ` +
        `v${samples.version}. A new run would be incomparable with the committed runs; archive ` +
        'or remove the old run set first.'
    )
  }
  const storeManifest = existing[0]?.samples.manifestHash
  if (storeManifest !== undefined && storeManifest !== samples.manifestHash) {
    throw new BenchError(
      `verifier run store was produced against samples manifest ${storeManifest}, but ` +
        `samples/version.json is ${samples.manifestHash}. The samples were re-frozen: a new run ` +
        'would cover different pairs than the committed runs. Restore the committed samples, or ' +
        'archive the old runs and re-run both arms.'
    )
  }
  const filePath = verifierRunFile(root, modelSlug(model))
  const overwritten = existsSync(filePath)
  let previousSamplesVersion: number | null = null
  if (overwritten) {
    const previous = parseVerifierRunFile(readJson<unknown>(filePath), filePath)
    previousSamplesVersion = previous.samples.version
    if (previous.model !== model) {
      throw new BenchError(
        `model slug collision: "${model}" and "${previous.model}" both map to ${filePath}; ` +
          'rename one run file deliberately before running.'
      )
    }
    if (!force && options.dryRun !== true) {
      throw new BenchError(
        `refusing to overwrite ${path.relative(root, filePath)} (model "${model}" already ran at ` +
          `samples v${previous.samples.version}); pass --force to re-run it.`
      )
    }
  }
  return { filePath, overwritten, previousSamplesVersion }
}

/** Write one run atomically with deterministic serialization. */
export function writeVerifierRun(root: string, run: VerifierRun): string {
  const filePath = verifierRunFile(root, run.modelSlug)
  writeJsonAtomic(filePath, run)
  return filePath
}
