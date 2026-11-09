// The append-only decision run store: parse, list, guard and write the committed
// per-model files under benchmarks/decisions/runs/.
//
// Invariants (same contract as the vision/embedding store):
//   1. a run file is written once; `run` refuses an overwrite without --force,
//      and a forced re-run warns on stderr naming the file it replaces. The one
//      documented in-place change is the v2 gold-provenance backfill (PR #71):
//      the records/totals/answers payload is unchanged (verified by a
//      canonical-subset hash), so run identity is semantic, not the file sha256;
//   2. every run in the ACTIVE store (`runs/`) shares ONE decision samples
//      identity (version + manifest hash): a re-sealed generation is refused,
//      not mixed. An earlier generation is kept under `superseded/v<n>/`,
//      read-only history the report prints marked superseded;
//   3. a file is parsed, never cast: a hand-edited or truncated run fails as a
//      `bench:` error naming the offending field, not as a report crash;
//   4. serialization is deterministic (sorted keys, trailing newline, atomic
//      write), so regenerating a report never changes a run file.

import { existsSync, readFileSync, readdirSync } from 'node:fs'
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
  pipe,
  record,
  safeParse,
  string,
  union,
} from 'valibot'

import {
  decisionModelSlug,
  decisionRunFile,
  decisionRunsDir,
  decisionSupersededDir,
  type DecisionSamples,
} from './decision-samples.js'
import { decisionTotals, type DecisionRecord, type DecisionTotals } from './decision.js'
import { BenchError, errorMessage, readJson, sha256, stableJson, writeJsonAtomic } from './store.js'

/** The run file header every consumer relies on. */
export interface DecisionRunHeader {
  schema: 1
  task: 'decision'
  /** The OpenRouter id sent, verbatim. */
  model: string
  modelSlug: string
  /**
   * The lexicographically first distinct provider-resolved id seen (null when no
   * call was answered). `totals.resolvedModels` holds every distinct one: a
   * provider that rotates builds mid-run shows up there, not here.
   */
  resolvedModel: string | null
  /** Same ordering rule for the serving provider; records keep the per-call value. */
  provider: string | null
  /**
   * SHA-256 (hex) of the committed `gold.json` the run was measured against,
   * recorded at write time. The key is required even when `null`: a file that
   * omits it is refused, so a restored pre-pin row must be explicitly nulled
   * (not left absent). The report refuses to print an archived or current row
   * without the pin.
   */
  goldSha256: string | null
  /**
   * The gold outcome frozen at measurement time: planned items, answered items
   * and correct answers under the gold file pinned above. A superseded row is
   * printed from this block, never re-scored against a later gold file.
   */
  goldMeasured: { items: number; answered: number; correct: number } | null
  samples: { version: number; manifestHash: string }
  taxonomy: { version: string; hash: string }
  endpoint: string
  /** One HTTP attempt per name; a call is a call. */
  attemptsPerCall: 1
  timeoutMs: number
  /** What the run was allowed to spend and what it did (calls, not tokens). */
  budget: { plannedCalls: number; cap: number; calls: number }
  /** The sets every record joins (sample = agreement, gold = accuracy). */
  sets: { sampleNames: number; goldItems: number }
  startedAt: string
  finishedAt: string
}

export interface DecisionRun extends DecisionRunHeader {
  records: DecisionRecord[]
  totals: DecisionTotals
}

const usageRecordSchema = object({
  promptTokens: number(),
  completionTokens: number(),
  cost: nullable(number()),
})

const decisionRecordSchema = object({
  id: pipe(string(), minLength(1)),
  goldId: nullable(string()),
  name: pipe(string(), minLength(1)),
  sourceEntryId: pipe(string(), minLength(1)),
  sets: pipe(array(union([literal('sample'), literal('gold')])), minLength(1)),
  ok: boolean(),
  choice: nullable(string()),
  confidence: nullable(number()),
  probabilities: nullable(record(string(), number())),
  latencyMs: number(),
  usage: usageRecordSchema,
  rawResponse: nullable(string()),
  httpStatus: nullable(number()),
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
  calls: number(),
  answered: number(),
  failed: number(),
  coverage: number(),
  sampleNames: number(),
  sampleAnswered: number(),
  goldItems: number(),
  goldAnswered: number(),
  resolvedModels: array(string()),
  usage: object({
    promptTokens: number(),
    completionTokens: number(),
    cost: number(),
    costMissing: number(),
  }),
  latencyMs: object({ p50: nullable(number()), max: nullable(number()) }),
})

const decisionRunSchema = object({
  schema: literal(1),
  task: literal('decision'),
  model: pipe(string(), minLength(1)),
  modelSlug: pipe(string(), minLength(1)),
  resolvedModel: nullable(string()),
  provider: nullable(string()),
  goldSha256: nullable(pipe(string(), minLength(1))),
  goldMeasured: nullable(
    object({
      items: pipe(number(), integer(), minValue(0)),
      answered: pipe(number(), integer(), minValue(0)),
      correct: pipe(number(), integer(), minValue(0)),
    })
  ),
  samples: object({
    version: pipe(number(), integer(), minValue(1)),
    manifestHash: string(),
  }),
  taxonomy: object({ version: string(), hash: string() }),
  endpoint: pipe(string(), minLength(1)),
  attemptsPerCall: literal(1),
  timeoutMs: number(),
  budget: object({ plannedCalls: number(), cap: number(), calls: number() }),
  sets: object({ sampleNames: number(), goldItems: number() }),
  startedAt: string(),
  finishedAt: string(),
  records: array(decisionRecordSchema),
  totals: totalsSchema,
})

/**
 * Parse one decision run file and enforce the invariants a report depends on:
 * the slug is derived from the model, every record is a coherent success or
 * failure, entry ids are unique, and the totals block is exactly what the
 * records aggregate to (a hand edit cannot quietly change a number).
 */
export function parseDecisionRunFile(raw: unknown, filePath: string): DecisionRun {
  const parsed = safeParse(decisionRunSchema, raw)
  if (!parsed.success) {
    const issue = parsed.issues[0]
    const at = issue.path?.map((item) => String(item.key)).join('.') ?? ''
    throw new BenchError(
      `${filePath} is not a schema-1 decision run: ${at || '(root)'} — ${issue.message}. ` +
        'Fix or restore the file from git; the run store is append-only.'
    )
  }
  const run = parsed.output
  const derivedSlug = decisionModelSlug(run.model)
  if (derivedSlug !== run.modelSlug) {
    throw new BenchError(
      `${filePath} declares modelSlug "${run.modelSlug}" but model "${run.model}" is ` +
        `"${derivedSlug}"; fix the file or rename it deliberately. The run store is append-only.`
    )
  }
  const seen = new Set<string>()
  for (const record of run.records) {
    if (seen.has(record.sourceEntryId)) {
      throw new BenchError(
        `${filePath} holds entry "${record.sourceEntryId}" more than once; a run calls each name once`
      )
    }
    seen.add(record.sourceEntryId)
    if (record.ok) {
      if (record.choice === null || record.confidence === null || record.failure !== null) {
        throw new BenchError(
          `${filePath} record "${record.id}" is ok but carries no choice/confidence or a failure code`
        )
      }
    } else if (record.choice !== null || record.confidence !== null || record.failure === null) {
      throw new BenchError(
        `${filePath} record "${record.id}" is failed but carries an answer or no failure code`
      )
    }
  }
  if (run.records.length !== run.totals.calls || run.budget.calls !== run.records.length) {
    throw new BenchError(
      `${filePath} records ${run.records.length} but totals.calls=${run.totals.calls} / ` +
        `budget.calls=${run.budget.calls}; the file is internally inconsistent.`
    )
  }
  if (run.records.length > run.budget.cap || run.records.length > run.budget.plannedCalls) {
    throw new BenchError(
      `${filePath} recorded ${run.records.length} calls above its planned/cap budget ` +
        `(${run.budget.plannedCalls}/${run.budget.cap}); a run cannot exceed its cap.`
    )
  }
  const recomputed = decisionTotals(run.records, {
    sampleNames: run.sets.sampleNames,
    goldItems: run.sets.goldItems,
  })
  if (stableJson(recomputed) !== stableJson(run.totals)) {
    throw new BenchError(
      `${filePath} totals do not match its records; the report would quote numbers the evidence ` +
        'does not support. Restore the file from git rather than editing it.'
    )
  }
  // The gold provenance pin and the frozen measurement travel together. When
  // present, the frozen counts must reconcile with the planned/answered gold
  // records: a hand edit cannot quietly change a historical accuracy.
  if ((run.goldSha256 === null) !== (run.goldMeasured === null)) {
    throw new BenchError(
      `${filePath} carries only half the gold provenance (goldSha256/goldMeasured); ` +
        'both or neither must be present.'
    )
  }
  if (run.goldMeasured !== null) {
    const measured = run.goldMeasured
    if (measured.items !== run.sets.goldItems) {
      throw new BenchError(
        `${filePath} froze ${measured.items} gold item(s) but planned ${run.sets.goldItems}; ` +
          'the measurement block does not describe this run.'
      )
    }
    if (measured.answered !== run.totals.goldAnswered) {
      throw new BenchError(
        `${filePath} froze ${measured.answered} answered gold item(s) but its records hold ` +
          `${run.totals.goldAnswered}; the measurement block does not describe this run.`
      )
    }
    if (measured.answered > measured.items || measured.correct > measured.answered) {
      throw new BenchError(
        `${filePath} frozen gold counts are impossible (correct ${measured.correct} of ` +
          `answered ${measured.answered} of items ${measured.items}).`
      )
    }
  }
  return run
}

/** All ACTIVE decision runs in file-name order (= model-slug order). */
export function listDecisionRuns(root: string): DecisionRun[] {
  const dir = decisionRunsDir(root)
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return []
    throw new BenchError(`cannot list ${dir}: ${errorMessage(error)}`)
  }
  const runs: DecisionRun[] = []
  for (const name of names.filter((entry) => entry.endsWith('.json')).sort()) {
    const filePath = path.join(dir, name)
    const run = parseDecisionRunFile(readJson<unknown>(filePath), filePath)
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
      `decision run store mixes samples versions ${versions.join(', ')}; the report would compare ` +
        'incompatible runs. Archive the old set and re-run (benchmarks/decisions/README.md).'
    )
  }
  // A version is not an identity: `samples --force` can re-seal v1 with different
  // bytes (new seed or count), and the manifest hash is what pins the draw. Two
  // hashes in one store cannot be compared, even at the same version number.
  const manifests = [...new Set(runs.map((run) => run.samples.manifestHash))].sort()
  if (manifests.length > 1) {
    throw new BenchError(
      `decision run store mixes samples manifests (${manifests.join(', ')}); the runs were ` +
        'produced against different sample bytes. Archive the old set and re-run.'
    )
  }
  return runs
}

/** One archived run plus its decisions-relative path (same base as `runs/`). */
export interface DecisionSupersededRun {
  run: DecisionRun
  /** e.g. `superseded/v1/perplexity-pplx-decider-v1-2.json`. */
  file: string
}

/**
 * The read-only superseded archive: `superseded/v<n>/<model-slug>.json`.
 *
 * This exists because evidence is not garbage: a samples/taxonomy bump must be
 * able to start a new measurement without deleting the old one. The archive is
 * deliberately OUTSIDE the append-only active store, so `run`'s guard (one
 * samples generation) and `--force` (same model at the same generation) keep
 * their meaning; a file is moved here by a deliberate PR, never written by a
 * run. Each file is parsed and cross-checked against its directory: the version
 * in the path must be the version in the header, and the file name must be the
 * model slug. The report refuses an archived run produced at the committed
 * sample: that is active evidence, not history.
 */
export function listSupersededDecisionRuns(root: string): DecisionSupersededRun[] {
  const base = decisionSupersededDir(root)
  let directories: string[]
  try {
    directories = readdirSync(base, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^v\d+$/.test(entry.name))
      .map((entry) => entry.name)
      .sort((left, right) => Number(left.slice(1)) - Number(right.slice(1)))
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return []
    throw new BenchError(`cannot list ${base}: ${errorMessage(error)}`)
  }
  const archived: DecisionSupersededRun[] = []
  for (const directory of directories) {
    const version = Number(directory.slice(1))
    const dir = path.join(base, directory)
    const names = readdirSync(dir)
      .filter((entry) => entry.endsWith('.json'))
      .sort()
    if (names.length === 0) continue
    // The archive carries its own sample manifest, and it is evidence, not
    // decoration: the manifest's bytes must be the runs' manifestHash, and its
    // gold seal must be the gold file those runs pinned. An unpinned row (null)
    // is left to the report to refuse; every pinned row must match the manifest.
    const manifestPath = path.join(dir, 'samples', 'version.json')
    let manifestText: string
    try {
      manifestText = readFileSync(manifestPath, 'utf8')
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      throw new BenchError(
        code === 'ENOENT'
          ? `${manifestPath} is missing; every archived generation must commit the sample ` +
              'manifest that pins its runs (and its gold seal) beside the run files.'
          : `cannot read ${manifestPath}: ${errorMessage(error)}`
      )
    }
    const manifestSha = sha256(manifestText)
    let goldSeal: unknown
    try {
      goldSeal = (JSON.parse(manifestText) as { hashes?: { gold?: unknown } }).hashes?.gold
    } catch (error) {
      throw new BenchError(`${manifestPath} is not JSON: ${errorMessage(error)}`)
    }
    if (typeof goldSeal !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(goldSeal)) {
      throw new BenchError(
        `${manifestPath} has no hashes.gold sha256 seal; the archived generation must pin ` +
          'the gold file its runs were measured against.'
      )
    }
    const manifestGoldSha = goldSeal.slice('sha256:'.length)
    for (const name of names) {
      const filePath = path.join(dir, name)
      const run = parseDecisionRunFile(readJson<unknown>(filePath), filePath)
      if (run.samples.manifestHash !== manifestSha) {
        throw new BenchError(
          `${filePath} records samples manifest ${run.samples.manifestHash}, but ` +
            `${manifestPath} is sha256:${manifestSha}; the archive manifest must pin the run ` +
            'it sits beside.'
        )
      }
      if (run.goldSha256 !== null && run.goldSha256 !== manifestGoldSha) {
        throw new BenchError(
          `${filePath} pins gold ${run.goldSha256}, but ${manifestPath} pins ` +
            `${manifestGoldSha}; the archived gold file is not the one this run was measured ` +
            'against.'
        )
      }
      if (run.samples.version !== version) {
        throw new BenchError(
          `${filePath} declares samples v${run.samples.version}; the archive directory ${directory} ` +
            'is the generation it must belong to. Move it to the matching directory deliberately.'
        )
      }
      const expectedSlug = name.slice(0, -'.json'.length)
      if (run.modelSlug !== expectedSlug) {
        throw new BenchError(
          `${filePath} declares modelSlug "${run.modelSlug}"; the file name must match`
        )
      }
      archived.push({
        run,
        file: path.posix.join('superseded', directory, name),
      })
    }
  }
  return archived
}

export interface DecisionAppendableTarget {
  filePath: string
  overwritten: boolean
  previousSamplesVersion: number | null
  /**
   * The samples version the committed runs were produced at when it is OLDER
   * than the committed samples (a taxonomy bump re-sealed the sample). Such a
   * store is not comparable with a run at the current version, so a real run is
   * refused until the old set is archived; a dry run plans it and says so.
   */
  supersededStoreVersion: number | null
}

/**
 * The write guard, in the same order as the other tasks:
 *   1. samples version: a new run must match every committed decision run. A
 *      store whose runs are all at an OLDER version is superseded — a real run
 *      is refused with the archive-first remedy, a dry run is allowed to plan
 *      it and prints that it cannot be written yet;
 *   2. overwrite: an existing file for this model is refused without --force
 *      (a dry run is allowed to PLAN the overwrite);
 *   3. slug collision: two model ids with one file slug.
 * A failed guard makes no call and writes nothing.
 */
export function assertDecisionAppendable(
  root: string,
  model: string,
  samples: DecisionSamples,
  force: boolean,
  options: { dryRun?: boolean } = {}
): DecisionAppendableTarget {
  const existing = listDecisionRuns(root)
  const versions = [...new Set(existing.map((run) => run.samples.version))].sort((a, b) => a - b)
  if (versions.length > 1) {
    throw new BenchError(
      `decision run store mixes samples versions ${versions.join(', ')}; resolve the store first.`
    )
  }
  const storeVersion = versions[0]
  const superseded = storeVersion !== undefined && storeVersion < samples.version
  if (superseded) {
    if (options.dryRun !== true) {
      throw new BenchError(
        `decision run store is at samples v${storeVersion}, superseded by v${samples.version}. ` +
          'The runs are historical evidence, not comparable with a new run; archive them ' +
          '(git rm benchmarks/decisions/runs/*.json) and re-run every arm at v2 — the store ' +
          'refuses to mix sample versions.'
      )
    }
  } else if (storeVersion !== undefined && storeVersion !== samples.version) {
    throw new BenchError(
      `decision run store is at samples v${storeVersion} but samples/version.json is v${samples.version}. ` +
        'A new run would be incomparable with the committed runs; archive/remove the old set first.'
    )
  }
  // A version is not an identity: the manifest hash pins the exact bytes. At the
  // SAME version a different hash means the sample was re-sealed underneath the
  // runs — never a planned run. A superseded store is expected to differ.
  const storeManifest = existing[0]?.samples.manifestHash
  if (!superseded && storeManifest !== undefined && storeManifest !== samples.manifestHash) {
    throw new BenchError(
      `decision run store was produced against samples manifest ${storeManifest}, but ` +
        `samples/version.json is ${samples.manifestHash}. The samples were re-sealed at the same ` +
        'version: a new run would cover a different draw than the committed runs. Restore the ' +
        'committed samples, or archive the old runs and re-run every arm.'
    )
  }
  const slug = decisionModelSlug(model)
  const filePath = decisionRunFile(root, slug)
  const overwritten = existsSync(filePath)
  let previousSamplesVersion: number | null = null
  if (overwritten) {
    const previous = parseDecisionRunFile(readJson<unknown>(filePath), filePath)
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
  return {
    filePath,
    overwritten,
    previousSamplesVersion,
    supersededStoreVersion: superseded ? storeVersion : null,
  }
}

/** Write one run atomically with deterministic serialization. */
export function writeDecisionRun(root: string, run: DecisionRun): string {
  const filePath = decisionRunFile(root, run.modelSlug)
  writeJsonAtomic(filePath, run)
  return filePath
}
