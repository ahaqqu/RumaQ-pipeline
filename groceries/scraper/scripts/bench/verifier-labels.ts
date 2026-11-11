// The owner's committed labels for the frozen verifier identity pairs.
//
// `match_review_items` still holds ZERO decided rows, so these are not database
// labels: they are human verdicts committed as evidence beside the sample
// (issue #88). A label file pins the sample it was decided against and must
// cover every frozen identity pair exactly once. The loader refuses a file that
// names unknown pairs, leaves an identity pair out, or pins another sample's
// bytes — a partial file scored as a smaller sample would print a rate over a
// subset nobody chose, and a label from other pair bytes would score an arm
// against a question it was never asked.
//
// Self-pair controls are NOT in the file: they carry the same product key on
// both sides, so their label is `same` by construction. The report derives that
// and scores them too, because the production prompt's price anchoring shows up
// there as wrong `no` answers.

import { existsSync, readdirSync } from 'node:fs'
import path from 'node:path'

import { BenchError, errorMessage, readJson } from './store.js'
import { isSelfPair, verifierLabelsDir, type VerifierSamples } from './verifier-samples.js'

/** The two verdicts a label can carry: the answer to "same product?" */
export type VerifierLabelVerdict = 'same' | 'different'

export const VERIFIER_LABEL_VERDICTS: readonly VerifierLabelVerdict[] = ['same', 'different']

export function isVerifierLabelVerdict(value: string): value is VerifierLabelVerdict {
  return (VERIFIER_LABEL_VERDICTS as readonly string[]).includes(value)
}

/** One human verdict for one frozen identity pair. */
export interface VerifierLabel {
  id: string
  verdict: VerifierLabelVerdict
  /** The owner's reason, when recorded; never required to score. */
  note: string | null
}

/** A committed label file, validated against the frozen sample. */
export interface VerifierLabelSet {
  /** Repo-relative display path, e.g. `labels/2026-11-11.json`. */
  file: string
  /** The sample path the file records, when it names one. */
  sample: string | null
  /**
   * The pin the labels were decided against. The committed file records the
   * pairs hash (the bytes the labels attach to); a manifest hash (`version.json`)
   * is also accepted because it pins the same pairs through `hashes.pairs`.
   */
  sampleManifestSha256: string
  decidedBy: string
  decidedAt: string
  /** The identity-pair count the file claims; checked against the sample. */
  identityPairs: number
  notes: string | null
  labels: VerifierLabel[]
}

export interface LoadVerifierLabelsOptions {
  /**
   * Explicit label file (`--labels <file>`). Relative paths resolve against the
   * caller's working directory, like every other path flag in the bench.
   * Default: the newest `*.json` in `benchmarks/verifier/labels/`.
   */
  file?: string | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requireString(value: unknown, what: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new BenchError(`verifier labels: ${what} must be a non-empty string`)
  }
  return value
}

function optionalString(value: unknown, what: string): string | null {
  if (value === undefined || value === null) return null
  return requireString(value, what)
}

function requireInteger(value: unknown, what: string, min = 0): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min) {
    throw new BenchError(`verifier labels: ${what} must be an integer >= ${min}`)
  }
  return value
}

/** Where a label file sits, relative to the repo when possible (renderer input). */
function displayPath(root: string, filePath: string): string {
  const labelsDir = verifierLabelsDir(root)
  const insideLabels = path.relative(labelsDir, filePath)
  if (insideLabels !== '' && !insideLabels.startsWith('..') && !path.isAbsolute(insideLabels)) {
    return path.posix.join('labels', insideLabels.split(path.sep).join('/'))
  }
  const insideRoot = path.relative(root, filePath)
  if (insideRoot !== '' && !insideRoot.startsWith('..') && !path.isAbsolute(insideRoot)) {
    return insideRoot.split(path.sep).join('/')
  }
  return filePath
}

/**
 * Parse and validate one label file against the frozen sample. Pure: the
 * caller supplies the bytes (tests exercise every refusal without a repo).
 *
 * Refusals: a malformed pin, a verdict outside `same|different`, a duplicate
 * id, a pair the sample does not hold (or a self-pair control), an unlabelled
 * identity pair, and a pin that is neither the committed manifest hash nor the
 * pairs hash.
 */
export function parseVerifierLabelSet(
  raw: unknown,
  what: string,
  samples: VerifierSamples
): VerifierLabelSet {
  if (!isRecord(raw)) throw new BenchError(`verifier labels: ${what} must be a JSON object`)
  const pin = requireString(raw.sampleManifestSha256, `${what} sampleManifestSha256`)
  if (!/^sha256:[0-9a-f]{64}$/.test(pin)) {
    throw new BenchError(
      `verifier labels: ${what} sampleManifestSha256 must be "sha256:" + 64 lowercase hex, got "${pin}"`
    )
  }
  const accepted = new Set([`sha256:${samples.manifestHash}`, `sha256:${samples.pairsHash}`])
  if (!accepted.has(pin)) {
    throw new BenchError(
      `verifier labels: ${what} pins ${pin}, but the frozen sample is manifest ` +
        `sha256:${samples.manifestHash} and pairs sha256:${samples.pairsHash}. The labels were ` +
        'decided against other sample bytes; they cannot score these pairs. Restore the sample or ' +
        'commit labels decided on this one.'
    )
  }
  const decidedBy = requireString(raw.decidedBy, `${what} decidedBy`)
  const decidedAt = requireString(raw.decidedAt, `${what} decidedAt`)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(decidedAt)) {
    throw new BenchError(
      `verifier labels: ${what} decidedAt must be an ISO date (YYYY-MM-DD), got "${decidedAt}"`
    )
  }
  const identityPairs = requireInteger(raw.identityPairs, `${what} identityPairs`, 1)
  if (identityPairs !== samples.counts.identityPairs) {
    throw new BenchError(
      `verifier labels: ${what} declares ${identityPairs} identity pair(s), but the frozen sample ` +
        `holds ${samples.counts.identityPairs}. A label file must cover the committed identity set.`
    )
  }
  if (!Array.isArray(raw.labels)) {
    throw new BenchError(`verifier labels: ${what} labels must be an array`)
  }
  if (raw.labels.length !== identityPairs) {
    throw new BenchError(
      `verifier labels: ${what} holds ${raw.labels.length} label(s) but declares ` +
        `${identityPairs} identity pair(s); every frozen identity pair needs exactly one label.`
    )
  }
  const identityIds = new Set(
    samples.pairs.filter((pair) => !isSelfPair(pair.pair)).map((pair) => pair.id)
  )
  const seen = new Set<string>()
  const labels = raw.labels.map((entry, index) => {
    if (!isRecord(entry)) {
      throw new BenchError(`verifier labels: ${what} labels[${index}] must be an object`)
    }
    const id = requireString(entry.id, `${what} labels[${index}].id`)
    if (seen.has(id)) {
      throw new BenchError(`verifier labels: ${what} labels pair "${id}" more than once`)
    }
    seen.add(id)
    if (!identityIds.has(id)) {
      const frozen = samples.pairs.find((pair) => pair.id === id)
      throw new BenchError(
        frozen === undefined
          ? `verifier labels: ${what} labels pair "${id}", which the frozen sample does not hold. ` +
              'A label must name a frozen identity pair.'
          : `verifier labels: ${what} labels pair "${id}", but it is a self-pair control (same ` +
              'product key on both sides); its verdict is `same` by construction and is not labelled.'
      )
    }
    const verdict = requireString(entry.verdict, `${what} labels[${index}].verdict`)
    if (!isVerifierLabelVerdict(verdict)) {
      throw new BenchError(
        `verifier labels: ${what} labels[${index}].verdict must be "same" or "different", ` +
          `got "${verdict}"`
      )
    }
    return {
      id,
      verdict,
      note: optionalString(entry.note, `${what} labels[${index}].note`),
    }
  })
  const missing = [...identityIds].filter((id) => !seen.has(id)).sort()
  if (missing.length > 0) {
    throw new BenchError(
      `verifier labels: ${what} leaves ${missing.length} identity pair(s) unlabelled ` +
        `(${missing.slice(0, 5).join(', ')}${missing.length > 5 ? ', …' : ''}). Every frozen ` +
        'identity pair needs a verdict; a partial file is not scored as a smaller sample.'
    )
  }
  return {
    file: what,
    sample: optionalString(raw.sample, `${what} sample`),
    sampleManifestSha256: pin,
    decidedBy,
    decidedAt,
    identityPairs,
    notes: optionalString(raw.notes, `${what} notes`),
    labels,
  }
}

/**
 * Load the committed labels, or null when none exist (the report then keeps the
 * "needs labels first" recommendation). An explicit file must exist: a typo in
 * `--labels` is a usage error, not a silent no-label report.
 */
export function loadVerifierLabels(
  root: string,
  samples: VerifierSamples,
  options: LoadVerifierLabelsOptions = {}
): VerifierLabelSet | null {
  const override = options.file ?? null
  if (override !== null) {
    const filePath = path.resolve(override)
    if (!existsSync(filePath)) {
      throw new BenchError(`verifier labels: ${override} does not exist`)
    }
    return parseVerifierLabelSet(readJson<unknown>(filePath), displayPath(root, filePath), samples)
  }
  const dir = verifierLabelsDir(root)
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw new BenchError(`cannot list ${dir}: ${errorMessage(error)}`)
  }
  const files = names.filter((name) => name.endsWith('.json')).sort()
  const newest = files.at(-1)
  if (newest === undefined) return null
  return parseVerifierLabelSet(
    readJson<unknown>(path.join(dir, newest)),
    `labels/${newest}`,
    samples
  )
}

/** The labels keyed by pair id, for scoring. */
export function verifierLabelMap(labelSet: VerifierLabelSet): Map<string, VerifierLabel> {
  return new Map(labelSet.labels.map((label) => [label.id, label]))
}
