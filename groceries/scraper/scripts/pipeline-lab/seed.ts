// State seeding + path guards for the pipeline lab (issue #161).
//
// The lab's state dir is ALWAYS `<out>/state` (never an operator flag) and a
// run refuses to start when that path is not isolated:
//
//   - it must not be, contain, or live inside a production state dir
//     (`groceries/scraper/state`, `/var/lib/rumaq-scraper`);
//   - `--out` must be new or empty, so a run cannot mix with an earlier one
//     (the "exactly one payload-*.json" artifact rule depends on it);
//   - a `run.lock.json` sidecar naming a LIVE pid in the state dir refuses the
//     run instead of racing another process.
//
// `--seed-from DIR` is the one deliberate read of outside state. It copies an
// ALLOWLIST of global match caches (real copies, never hardlinks, never
// symlinks) and nothing else: no novelty state, no outbox, no status, no
// images, no rejected-items log. Missing allowlisted files are reported and
// skipped — a cold start is the default, and a missing canonical index is the
// production failure (honest), not something the lab papers over.

import { createHash } from 'node:crypto'
import { createReadStream, type Stats } from 'node:fs'
import { copyFile, mkdir, readFile, readdir, realpath, stat } from 'node:fs/promises'
import path from 'node:path'

import { isProcessAlive } from '../../src/util/atomic-temp.js'
import { RUN_LOCK_METADATA_SUFFIX, type RunLockMetadata } from '../../src/run-lock.js'

/**
 * The only files `--seed-from` may copy: the global caches the match and
 * category stages read. Everything else in a state dir is per-store novelty
 * state or run residue and must never be imported into a lab run.
 */
export const SEED_ALLOWLIST = [
  'catalog.json',
  'canonical-index.json',
  'embeddings.json',
  'category-cache.json',
] as const

export type SeedFileName = (typeof SEED_ALLOWLIST)[number]

export interface SeedFileRecord {
  name: SeedFileName
  bytes: number
  sha256: string
}

export interface SeedResult {
  /** Resolved source directory, or null when the run was a cold start. */
  from: string | null
  /** Files actually copied, with sizes and content hashes. */
  files: SeedFileRecord[]
  /** Allowlisted files absent from the source (a cold start for them). */
  missing: SeedFileName[]
}

/** A state/out/seed guard refusal: main.ts prints it and exits 1. */
export class LabSafetyError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'LabSafetyError'
  }
}

/**
 * The state dirs a lab run must never touch. `/var/lib/rumaq-scraper` is the
 * VPS path; the repo-local one is what a laptop run would hit by accident.
 * `repoRoot` is injectable so tests do not depend on the real checkout.
 */
export function protectedStateDirs(repoRoot: string): string[] {
  return [path.join(repoRoot, 'groceries', 'scraper', 'state'), '/var/lib/rumaq-scraper']
}

/** Resolve symlinks when the path exists, else resolve lexically. */
async function canonicalForCompare(target: string): Promise<string> {
  const absolute = path.resolve(target)
  try {
    return await realpath(absolute)
  } catch {
    return absolute
  }
}

/** True when `child` is `parent` or lives under it. */
function isWithin(parent: string, child: string): boolean {
  return child === parent || child.startsWith(parent + path.sep)
}

/**
 * The guard that stops a lab run from touching production state. Throws a
 * `LabSafetyError` naming both paths; resolves the real paths first, so a
 * symlinked `--out` cannot smuggle a production state dir past the check.
 */
export async function assertSafeLabState(stateDir: string, repoRoot: string): Promise<void> {
  const state = await canonicalForCompare(stateDir)
  for (const protectedPath of protectedStateDirs(repoRoot)) {
    const guarded = await canonicalForCompare(protectedPath)
    if (isWithin(guarded, state) || isWithin(state, guarded)) {
      throw new LabSafetyError(
        `refusing state dir ${state}: it overlaps the production state dir ${guarded}. ` +
          'The lab only writes under its own --out directory.'
      )
    }
  }
  const lockPid = await liveRunLockPid(stateDir)
  if (lockPid !== null) {
    throw new LabSafetyError(
      `refusing state dir ${state}: run.lock is held by live pid ${lockPid} — ` +
        'another run may be writing it'
    )
  }
}

/** The pid named by a `run.lock.json` sidecar when that process is alive. */
export async function liveRunLockPid(stateDir: string): Promise<number | null> {
  const sidecar = path.join(stateDir, `run.lock${RUN_LOCK_METADATA_SUFFIX}`)
  let raw: string
  try {
    raw = await readFile(sidecar, 'utf8')
  } catch {
    return null
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  const pid = (parsed as Partial<RunLockMetadata> | null)?.pid
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return null
  return isProcessAlive(pid) ? pid : null
}

/**
 * `--out` must be new or empty: a reused directory would mix two runs' state
 * and could carry a stale `payload-*.json` into this run's artifacts.
 */
export async function assertOutDirFresh(outDir: string): Promise<void> {
  let entries: string[]
  try {
    const info = await stat(outDir)
    if (!info.isDirectory()) {
      throw new LabSafetyError(`--out ${path.resolve(outDir)} exists and is not a directory`)
    }
    entries = await readdir(outDir)
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException)?.code === 'ENOENT') return
    throw cause
  }
  if (entries.length > 0) {
    throw new LabSafetyError(
      `--out ${path.resolve(outDir)} is not empty (${entries.length} entr${
        entries.length === 1 ? 'y' : 'ies'
      }) — every lab run needs a fresh directory so artifacts cannot mix; ` +
        'pass a new --out (or the default timestamped one)'
    )
  }
}

async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer)
  return hash.digest('hex')
}

export interface SeedPreview {
  from: string
  /** Allowlisted files present in the source (would be copied). */
  present: SeedFileName[]
  /** Allowlisted files absent from the source (skipped, logged). */
  missing: SeedFileName[]
}

/**
 * Read-only preview for `run --dry-run`: says what WOULD be copied without
 * writing anything. Also validates the source directory and the "not the lab
 * state dir itself" rule, so a plan run catches a bad `--seed-from`.
 */
export async function previewSeed(seedFrom: string, stateDir: string): Promise<SeedPreview> {
  const source = await canonicalForCompare(seedFrom)
  const state = await canonicalForCompare(stateDir)
  if (source === state) {
    throw new LabSafetyError(`--seed-from must not be the lab state dir itself (${source})`)
  }
  let info: Stats
  try {
    info = await stat(source)
  } catch (cause) {
    throw new LabSafetyError(`--seed-from ${source} is not readable: ${String(cause)}`)
  }
  if (!info.isDirectory()) throw new LabSafetyError(`--seed-from ${source} is not a directory`)
  const present: SeedFileName[] = []
  const missing: SeedFileName[] = []
  for (const name of SEED_ALLOWLIST) {
    try {
      const file = await stat(path.join(source, name))
      if (file.isFile()) present.push(name)
      else missing.push(name)
    } catch {
      missing.push(name)
    }
  }
  return { from: source, present, missing }
}

/**
 * Copy the allowlist from `seedFrom` into the fresh lab state. `seedFrom`
 * itself is only read: the source may be a production state dir, which is the
 * point (the owner explicitly names it), but nothing outside the allowlist is
 * ever read.
 */
export async function seedState(stateDir: string, seedFrom?: string): Promise<SeedResult> {
  if (seedFrom === undefined) return { from: null, files: [], missing: [] }
  const source = await canonicalForCompare(seedFrom)
  const state = await canonicalForCompare(stateDir)
  if (source === state) {
    throw new LabSafetyError(`--seed-from must not be the lab state dir itself (${source})`)
  }
  let info: Stats
  try {
    info = await stat(source)
  } catch (cause) {
    throw new LabSafetyError(`--seed-from ${source} is not readable: ${String(cause)}`)
  }
  if (!info.isDirectory()) throw new LabSafetyError(`--seed-from ${source} is not a directory`)

  await mkdir(stateDir, { recursive: true })
  const files: SeedFileRecord[] = []
  const missing: SeedFileName[] = []
  for (const name of SEED_ALLOWLIST) {
    const sourceFile = path.join(source, name)
    let sourceInfo: Stats
    try {
      sourceInfo = await stat(sourceFile)
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException)?.code === 'ENOENT') {
        missing.push(name)
        continue
      }
      throw new LabSafetyError(`seed ${name} is not readable: ${String(cause)}`)
    }
    if (!sourceInfo.isFile()) {
      missing.push(name)
      continue
    }
    // copyFile is a real copy (never a hardlink/symlink): an in-place rewrite
    // in the lab run must not reach the source state.
    await copyFile(sourceFile, path.join(stateDir, name))
    files.push({ name, bytes: sourceInfo.size, sha256: await sha256File(sourceFile) })
  }
  return { from: source, files, missing }
}
