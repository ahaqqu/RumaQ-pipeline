// Run-lock metadata and the stale-holder breaker (issue #54).
//
// The shared `run.lock` is what keeps the nightly and an on-demand run from
// overlapping. Until #54 it was an opaque flock: when the 2026-11-08 nightly
// looped on a browser fetch for 12 h, the lock had no owner information at
// all — the next manual run waited 30 min for nothing and the next nightly
// (`flock -n`) exited silently, scraping no store. This module gives the lock
// a visible owner and a bounded life:
//
//   1. The holder (the pipeline process, wrapped by `flock`) writes
//      `<lock>.json` with its pid, start time, RUN_DEADLINE_MS and a lease.
//      The lease starts at start+deadline and is extended once when fetching
//      ends — the run deadline, or simply the last store finishing — so the
//      legitimate match/publish phase is not mistaken for a hung holder (a
//      wedged publish is still reaped later).
//   2. `breakStaleRunLock` is the acquire-path check: a LIVE holder inside
//      its lease still blocks exactly as before. A holder past its lease is
//      signalled (SIGTERM, then SIGKILL after a grace window) and the lock is
//      re-probed until `flock -n` can take it — the "retry the lock" half of
//      the breaker.
//   3. The agent runs the same check on every poll and immediately before it
//      spawns an on-demand run, so a stale holder cannot make the nightly's
//      outer `flock -n` skip silently: by the next schedule the stale holder
//      is gone.
//
// Safety posture: the kernel lock, not the sidecar, decides whether anyone is
// holding it. The probe runs first — a free lock only clears stale metadata
// (which also makes a pid reused by an unrelated process harmless). A held
// lock with no sidecar (a pre-#54 holder) or a dead sidecar owner is resolved
// to the actual fd owner via /proc and signalled only when that process is
// past its lease. That fd owner must be the kernel's flock owner
// (/proc/locks) or the process flock exec'd — a bystander that merely opened
// the lock file is never signalled — and a sidecar pid is only signalled
// after /proc confirms it started when the sidecar says it did, so a pid
// recycled by an unrelated process is never signalled either. A holder that
// cannot be identified or verified is reported as `held-unknown` and never
// signalled. The sidecar itself is written by the CLI only when it can prove
// it inherited the flock fd (when the fds cannot be inspected at all it
// writes best-effort; the pid it names is still identity-checked).
//
// The module is deliberately dependency-free (node builtins only): the agent
// bundle, the CLI and unit tests all share it without pulling the pipeline's
// Effect graph in.

import { spawn } from 'node:child_process'
import { existsSync, readFileSync, unlinkSync } from 'node:fs'
import {
  mkdir,
  readFile,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { atomicTempPath, isProcessAlive, pruneStaleAtomicTemps } from './util/atomic-temp.js'
import type { LogFn } from './util/log.js'

/** The sidecar suffix appended to the flock path (`run.lock` → `run.lock.json`). */
export const RUN_LOCK_METADATA_SUFFIX = '.json'

/** The default flock binary — the same one the units and the agent use. */
export const DEFAULT_FLOCK_PATH = '/usr/bin/flock'

/**
 * How far a `/proc/<pid>/stat` start estimate may differ from the sidecar's
 * `startedAtMs` and still describe the SAME process: the sidecar is written a
 * few hundred ms after the process starts (bun boot + imports), so a real
 * holder's estimate is slightly EARLIER than the sidecar.
 *
 * The bound also rules out a recycled pid: a sidecar only becomes stale at
 * `startedAtMs + runDeadlineMs`, so the owner was alive for minutes; a pid
 * reused by an unrelated process therefore restarted minutes later — far
 * outside this window. A pid that cannot be read at all is "unknown", which
 * is never signalled.
 */
export const HOLDER_START_TOLERANCE_MS = 15_000

export interface RunLockMetadata {
  /** The holder (pipeline) pid — the process the breaker signals. */
  pid: number
  /** ISO start time, for the operator reading status/journal. */
  startedAt: string
  /** Epoch ms of `startedAt` — the staleness arithmetic (clock-drift-free). */
  startedAtMs: number
  /** The holder's own RUN_DEADLINE_MS, recorded so the sidecar explains itself. */
  runDeadlineMs: number
  /**
   * When the holder's lease expires. Starts at `startedAtMs + runDeadlineMs`;
   * the pipeline refreshes it (+POST_DEADLINE_HEADROOM_MS) when it stops
   * fetching and enters match/publish, so a legitimate post-deadline phase is
   * not mistaken for a hung holder. The breaker's stale test is
   * `now >= leaseUntilMs`, never a bare wall-clock age.
   */
  leaseUntilMs: number
  /** `nightly` / `scoped` / `manual` — how this holder was started. */
  mode: string
  /** The box hostname, to make a copied state dir obvious. */
  host: string
}

/** `<lockPath>.json` — the sidecar the breaker reads. */
export function lockMetadataPath(lockPath: string): string {
  return `${lockPath}${RUN_LOCK_METADATA_SUFFIX}`
}

function metadataNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

/**
 * Read the sidecar. Missing, unreadable, corrupt or wrong-shaped metadata all
 * return null: "unknown owner" is a safe state (never kill), never an error
 * that could wedge the agent loop.
 */
export async function readRunLockMetadata(lockPath: string): Promise<RunLockMetadata | null> {
  try {
    const raw = await readFile(lockMetadataPath(lockPath), 'utf8')
    const parsed = JSON.parse(raw) as Partial<RunLockMetadata>
    if (!metadataNumber(parsed.pid) || !Number.isInteger(parsed.pid)) return null
    if (!metadataNumber(parsed.startedAtMs)) return null
    return {
      pid: parsed.pid,
      startedAt:
        typeof parsed.startedAt === 'string' && parsed.startedAt.length > 0
          ? parsed.startedAt
          : new Date(parsed.startedAtMs).toISOString(),
      startedAtMs: parsed.startedAtMs,
      runDeadlineMs: metadataNumber(parsed.runDeadlineMs) ? parsed.runDeadlineMs : 0,
      // Older sidecars have no lease: derive the same start+deadline lease
      // the writer would have used (a 0 deadline falls back to the caller's
      // threshold at evaluation time).
      leaseUntilMs: metadataNumber(parsed.leaseUntilMs)
        ? parsed.leaseUntilMs
        : metadataNumber(parsed.runDeadlineMs)
          ? parsed.startedAtMs + parsed.runDeadlineMs
          : 0,
      mode: typeof parsed.mode === 'string' ? parsed.mode : 'unknown',
      host: typeof parsed.host === 'string' ? parsed.host : 'unknown',
    }
  } catch {
    return null
  }
}

/** Atomically replace the sidecar (temp write + rename on the same dir). */
export async function writeRunLockMetadata(
  lockPath: string,
  metadata: RunLockMetadata
): Promise<void> {
  const target = lockMetadataPath(lockPath)
  await mkdir(path.dirname(target), { recursive: true })
  // Issue #91: a crash between the temp write and the rename used to leave one
  // `<sidecar>.tmp-<pid>-<ts>` inode per crash, and nothing swept it. Sweep the
  // sidecar's own stale temps first — a live writer's is kept.
  await pruneStaleAtomicTemps(target)
  const temp = atomicTempPath(target)
  try {
    await writeFile(temp, JSON.stringify(metadata, null, 2) + '\n', 'utf8')
    await rename(temp, target)
  } catch (cause) {
    await rm(temp, { force: true }).catch(() => undefined)
    throw cause
  }
}

/**
 * Extend the current holder's lease (best effort, only when `pid` still owns
 * the sidecar). The pipeline calls this once when fetching ends: match/publish
 * legitimately continue past the fetch budget, and the breaker must not kill
 * that work. A wedged post-fetch phase is still reaped after the headroom.
 *
 * Monotonic by construction (`max(existing, now + headroom)`): a run that
 * finishes fetching EARLY must never end up with a lease shorter than the
 * `startedAt + runDeadlineMs` it started with — shortening it would make the
 * breaker reap a healthy run sooner than the run's own deadline promises.
 */
export async function extendRunLockLease(
  lockPath: string,
  pid: number,
  headroomMs: number,
  now: () => number = Date.now
): Promise<boolean> {
  const metadata = await readRunLockMetadata(lockPath)
  if (metadata === null || metadata.pid !== pid) return false
  try {
    await writeRunLockMetadata(lockPath, {
      ...metadata,
      leaseUntilMs: Math.max(metadata.leaseUntilMs, now() + headroomMs),
    })
    return true
  } catch {
    return false
  }
}

/**
 * Remove the sidecar only when it still names `pid` — a successor that has
 * already overwritten it must never lose its metadata to a late cleanup from
 * the previous holder.
 */
export async function clearRunLockMetadata(lockPath: string, pid?: number): Promise<void> {
  if (pid !== undefined) {
    const current = await readRunLockMetadata(lockPath)
    if (current && current.pid !== pid) return
  }
  await rm(lockMetadataPath(lockPath), { force: true })
}

/** Synchronous variant for process `exit`/signal handlers. */
export function clearRunLockMetadataSync(lockPath: string, pid?: number): void {
  const target = lockMetadataPath(lockPath)
  try {
    if (pid !== undefined && existsSync(target)) {
      const current = JSON.parse(readFileSync(target, 'utf8')) as Partial<RunLockMetadata>
      if (typeof current.pid === 'number' && current.pid !== pid) return
    }
    unlinkSync(target)
  } catch {
    // Missing/sidecar raced away — nothing to clean.
  }
}

/**
 * A process that actually holds the lock's file descriptor, with its start
 * time — the migration path for a pre-#54 holder (or a successor caught in
 * its metadata-write window). `startedAtMs` is an estimate on Linux (from
 * /proc/<pid>/stat + /proc/uptime) and null when unreadable; null means "do
 * not treat as stale".
 */
export interface LockHolder {
  pid: number
  startedAtMs: number | null
}

/** Injectable seam for holder discovery (tests fake it; production reads /proc). */
export type LockHolderFinder = (lockPath: string) => Promise<LockHolder | null>

/** The two `/proc/<pid>/stat` fields the holder checks need. */
interface ProcStat {
  /** Field 4 — the parent pid (flock's child has flock as its ppid). */
  ppid: number
  /** Field 22 — starttime in USER_HZ ticks since boot. */
  startTicks: number
}

/**
 * Parse `/proc/<pid>/stat`. `comm` (field 2) may contain spaces and parens, so
 * parsing starts after the LAST ')'.
 */
async function readProcStat(pid: number): Promise<ProcStat | null> {
  try {
    const stat = await readFile(`/proc/${pid}/stat`, 'utf8')
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
    // fields[0] is field 3 (state): ppid is field 4, starttime field 22.
    const ppid = Number(fields[1])
    const startTicks = Number(fields[19])
    if (!Number.isInteger(ppid) || !Number.isFinite(startTicks)) return null
    return { ppid, startTicks }
  } catch {
    return null
  }
}

/**
 * Linux process-start epoch estimate. USER_HZ is 100 on Linux/x86-64/Debian —
 * the box this runs on. An unreadable stat is null ("age unknown"), never 0.
 * Exported as the injectable identity seam the breaker uses before signalling.
 */
export async function processStartMs(pid: number): Promise<number | null> {
  try {
    const stat = await readProcStat(pid)
    if (stat === null) return null
    const uptime = Number((await readFile('/proc/uptime', 'utf8')).split(' ')[0])
    if (!Number.isFinite(uptime)) return null
    const ageSeconds = Math.max(0, uptime - stat.startTicks / 100)
    return Date.now() - ageSeconds * 1000
  } catch {
    return null
  }
}

/**
 * The parent pid of `pid` — the one /proc fact the agent's run-start anchor
 * (issue #136) needs: the sidecar names the run holder, and that holder's
 * parent is the flock wrapper the agent spawned (see readProcStat: "flock's
 * child has flock as its ppid"). Null when unreadable (non-Linux, hidepid, a
 * vanished pid): the caller must then not anchor on the sidecar.
 */
export async function processParentPid(pid: number): Promise<number | null> {
  return (await readProcStat(pid))?.ppid ?? null
}

/** Injectable process-start seam (tests fake pids; production reads /proc). */
export type ProcessStartReader = (pid: number) => Promise<number | null>

/**
 * The kernel's own answer to "who holds the flock on this inode": a `FLOCK`
 * row in `/proc/locks`. `known: false` means the table could not be read
 * (non-Linux, unreadable /proc) — the caller then falls back to the fd match;
 * `known: true, pid: null` means the kernel reports NO flock, so no process
 * may be signalled as its holder.
 */
export interface FlockOwner {
  known: boolean
  pid: number | null
}

/** `st_dev` in the `%02x:%02x` form /proc/locks prints. */
function deviceKey(dev: number): string {
  const major = (dev >> 8) & 0xfff
  const minor = (dev & 0xff) | ((dev >> 12) & 0xfff00)
  return `${major.toString(16).padStart(2, '0')}:${minor.toString(16).padStart(2, '0')}`
}

/**
 * Find the pid holding the FLOCK on `device:inode` in `/proc/locks` contents.
 * A row looks like
 *
 *   1: FLOCK  ADVISORY  WRITE 2280781 fe:04:530561 0 EOF
 *
 * and a `->` row is a BLOCKED waiter (the probe's own `flock -n`, a queued
 * run), never the owner. Exported for the parser tests.
 */
export function parseFlockOwnerPid(contents: string, device: string, inode: number): number | null {
  const suffix = ` ${device}:${inode} `
  for (const line of contents.split('\n')) {
    if (!line.includes('FLOCK') || line.includes('->') || !line.includes(suffix)) continue
    // id: type mode access pid dev:inode start end
    const pid = Number(line.trim().split(/\s+/)[4])
    if (Number.isInteger(pid) && pid > 0) return pid
  }
  return null
}

/** Read the flock owner for `lockPath` from /proc/locks (see FlockOwner). */
export async function findFlockOwner(lockPath: string): Promise<FlockOwner> {
  if (process.platform !== 'linux') return { known: false, pid: null }
  let dev: number
  let ino: number
  try {
    const info = await stat(lockPath)
    dev = info.dev
    ino = info.ino
  } catch {
    // No lock file: flock cannot have created a lock on it.
    return { known: true, pid: null }
  }
  let contents: string
  try {
    contents = await readFile('/proc/locks', 'utf8')
  } catch {
    return { known: false, pid: null }
  }
  return { known: true, pid: parseFlockOwnerPid(contents, deviceKey(dev), ino) }
}

/** One process whose fd points at the lock file, with what the checks need. */
interface FdHolderCandidate {
  pid: number
  ppid: number | null
  argv0: string
}

/**
 * Pick the process to treat as the lock's holder from the fd candidates.
 *
 * Path matching alone does NOT prove ownership: any reader (`less run.lock`,
 * an ops `tail -f`, a backup script) shows the same fd symlink. So when the
 * kernel's flock owner is known, only that pid and its direct child (the
 * process `flock <file> <cmd>` exec'd) are eligible — the fd owner that is
 * NOT related to the flock is a bystander and is never signalled. The exec'd
 * child is preferred over the `flock` wrapper: killing only the wrapper would
 * leave the inherited fd (and the lock) alive in the child.
 */
export function selectFdHolder(
  candidates: readonly FdHolderCandidate[],
  owner: FlockOwner
): FdHolderCandidate | null {
  const isFlock = (candidate: FdHolderCandidate): boolean => /(^|\/)flock$/.test(candidate.argv0)
  if (owner.known && owner.pid === null) return null
  const eligible =
    owner.pid === null
      ? candidates
      : candidates.filter(
          (candidate) => candidate.pid === owner.pid || candidate.ppid === owner.pid
        )
  if (eligible.length === 0) return null
  // Without a kernel owner (unreadable /proc/locks) the fd scan is blind to
  // who a reader is; still prefer the process a `flock` candidate exec'd over
  // an arbitrary fd owner, so a bystander reader is never the first pick.
  const flockPids = new Set(eligible.filter(isFlock).map((candidate) => candidate.pid))
  const execChild = eligible.find(
    (candidate) => candidate.ppid !== null && flockPids.has(candidate.ppid)
  )
  return execChild ?? eligible.find((candidate) => !isFlock(candidate)) ?? eligible[0]!
}

/**
 * Find the process holding `lockPath`'s flock without a sidecar. Linux-only:
 * scans /proc/<pid>/fd for a symlink to the resolved lock path, then keeps
 * only the candidates related to the kernel's flock owner (selectFdHolder).
 *
 * Returns null when the holder cannot be identified (non-Linux, hidepid,
 * a vanished pid, a bystander fd): the caller then never kills.
 */
export async function findLockHolder(
  lockPath: string,
  flockOwner: (lockPath: string) => Promise<FlockOwner> = findFlockOwner
): Promise<LockHolder | null> {
  if (process.platform !== 'linux') return null
  let resolved: string
  try {
    resolved = await realpath(lockPath)
  } catch {
    resolved = path.resolve(lockPath)
  }
  let entries: string[]
  try {
    entries = await readdir('/proc')
  } catch {
    return null
  }
  const candidates: FdHolderCandidate[] = []
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue
    const pid = Number(entry)
    if (pid === process.pid) continue
    let fds: string[]
    try {
      fds = await readdir(`/proc/${pid}/fd`)
    } catch {
      continue
    }
    let holds = false
    for (const fd of fds) {
      const target = await readlink(`/proc/${pid}/fd/${fd}`).catch(() => null)
      if (target === resolved) {
        holds = true
        break
      }
    }
    if (!holds) continue
    const argv0 =
      (await readFile(`/proc/${pid}/cmdline`, 'utf8').catch(() => '')).split('\0')[0] ?? ''
    candidates.push({ pid, ppid: (await readProcStat(pid))?.ppid ?? null, argv0 })
  }
  const winner = selectFdHolder(candidates, await flockOwner(lockPath))
  if (winner === null) return null
  return { pid: winner.pid, startedAtMs: await processStartMs(winner.pid) }
}

/**
 * True when THIS process already holds the lock's fd — i.e. it was started
 * under the unit's/agent's `flock` wrapper (flock passes the fd to the
 * command it execs). `false` is a positive "not under the shared lock";
 * `null` means "cannot tell" (non-Linux, unreadable /proc).
 *
 * The CLI uses this before writing its sidecar: a direct `bun dist/index.js`
 * run that was NOT wrapped in flock must not overwrite the real holder's
 * metadata (the agent's breaker would then signal the wrong pid).
 */
export async function processHoldsLockFile(lockPath: string): Promise<boolean | null> {
  if (process.platform !== 'linux') return null
  let resolved: string
  try {
    resolved = await realpath(lockPath)
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return false
    return null
  }
  try {
    const fds = await readdir('/proc/self/fd')
    for (const fd of fds) {
      const target = await readlink(`/proc/self/fd/${fd}`).catch(() => null)
      if (target === resolved) return true
    }
    return false
  } catch {
    return null
  }
}

/**
 * The kernel's view of the lock after the metadata check. Async because the
 * probe is a real `flock -n` child in production; tests inject a pure fake.
 */
export type LockProbe = (lockPath: string) => Promise<boolean>

/**
 * `flock -n <lock> true` — exit 0 means the lock is free right now, 1 means a
 * live process holds it. This is the same operation the nightly's outer
 * `flock -n` performs, so "the breaker succeeded" means the nightly's next
 * invocation will not skip.
 */
export function defaultLockProbe(flockPath: string = DEFAULT_FLOCK_PATH): LockProbe {
  return (lockPath: string) =>
    new Promise<boolean>((resolve) => {
      const child = spawn(flockPath, ['-n', lockPath, 'true'], { stdio: 'ignore' })
      // A missing/broken flock binary is "unknown" — treat it as held so a
      // caller never assumes a lock it could not prove is free.
      child.on('error', () => resolve(false))
      child.on('close', (code) => resolve(code === 0))
    })
}

/** Injectable seams for the breaker (production defaults; tests fake them). */
export interface StaleLockOptions {
  /** A holder older than this may be signalled (the run's RUN_DEADLINE_MS). */
  staleAfterMs: number
  flockPath?: string
  probe?: LockProbe
  now?: () => number
  /** Process liveness seam (tests fake pids). */
  isAlive?: (pid: number) => boolean
  /** Signal seam (tests record the signals). */
  kill?: (pid: number, signal: NodeJS.Signals) => void
  /** Sleep seam (tests never wait out a real grace window). */
  sleep?: (ms: number) => Promise<void>
  /** Wait after SIGTERM before escalating to SIGKILL. */
  termGraceMs?: number
  /** Wait after SIGKILL (or after an already-dead holder) for the lock. */
  releaseWaitMs?: number
  /** Poll interval while waiting for the lock. */
  pollMs?: number
  /** Wait for a successor's metadata before declaring an unknown holder. */
  recheckMs?: number
  /** Holder discovery seam (production reads /proc; tests inject a fake). */
  findHolder?: LockHolderFinder
  /** Process-start seam — the identity check before any signal. */
  processStart?: ProcessStartReader
  log?: LogFn
}

export type StaleLockResult =
  | { action: 'none'; reason: 'lock-free' | 'no-metadata' | 'holder-unknown' }
  | { action: 'cleared'; reason: 'lock-free'; pid: number }
  | { action: 'held'; pid: number; ageMs: number }
  | { action: 'taken-over'; pid: number; ageMs: number; killed: boolean }
  | { action: 'failed'; pid?: number; reason: string }

const DEFAULT_TERM_GRACE_MS = 5_000
const DEFAULT_RELEASE_WAIT_MS = 5_000
const DEFAULT_POLL_MS = 100
const DEFAULT_RECHECK_MS = 100

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * The stale-lock breaker. Reads the holder sidecar, probes the kernel lock,
 * and:
 *   - returns `held` for a live holder younger than `staleAfterMs` (the
 *     normal case: nothing changes);
 *   - clears the sidecar when the kernel lock is already free;
 *   - signals an old holder (SIGTERM → wait → SIGKILL) and waits for the
 *     kernel lock to become free, returning `taken-over`;
 *   - leaves an unidentifiable holder alone (`none`/`held-unknown`).
 *
 * Never throws for an expected lock/journal condition; the agent loop must
 * keep running whatever the lock state is.
 */
export async function breakStaleRunLock(
  lockPath: string,
  options: StaleLockOptions
): Promise<StaleLockResult> {
  const log = options.log ?? (() => {})
  const now = options.now ?? Date.now
  const isAlive = options.isAlive ?? isProcessAlive
  const sleep = options.sleep ?? defaultSleep
  const probe = options.probe ?? defaultLockProbe(options.flockPath)
  const termGraceMs = options.termGraceMs ?? DEFAULT_TERM_GRACE_MS
  const releaseWaitMs = options.releaseWaitMs ?? DEFAULT_RELEASE_WAIT_MS
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS
  const recheckMs = options.recheckMs ?? DEFAULT_RECHECK_MS

  // Wait deadlines run on the wall clock, not the injectable `now` seam:
  // tests pin `now` to make staleness deterministic, and a pinned clock would
  // otherwise turn this loop into a forever-wait.
  const waitFree = async (waitMs: number): Promise<boolean> => {
    const startedAt = Date.now()
    for (;;) {
      if (await probe(lockPath)) return true
      if (Date.now() - startedAt >= waitMs) return false
      await sleep(pollMs)
    }
  }

  const findHolder = options.findHolder ?? findLockHolder
  const processStart = options.processStart ?? processStartMs

  /**
   * Does `/proc` say `pid` started at `startedAtMs`? The only identity proof
   * this module accepts before signalling: a pid alone is not enough, because
   * the sidecar's owner may have exited and its pid been recycled by an
   * unrelated process. `false` (unreadable, vanished, or a different start)
   * means "cannot confirm" and is never signalled.
   */
  const startMatches = async (pid: number, startedAtMs: number): Promise<boolean> => {
    const started = await processStart(pid).catch(() => null)
    return started !== null && Math.abs(started - startedAtMs) <= HOLDER_START_TOLERANCE_MS
  }

  /**
   * Identify the holder and its age. The fast path is the sidecar: a live,
   * young pid is the normal case and costs no /proc scan. When the sidecar is
   * missing, dead, or past the deadline, the fd owner is resolved from /proc
   * — that is how a pre-#54 holder (no sidecar) or a successor still in its
   * metadata-write window is identified without guessing.
   *
   * Every attributed holder carries `startedAtMs` so the identity can be
   * re-verified before a signal, and a holder whose identity cannot be
   * verified resolves to null ("unknown" — never signalled).
   */
  const resolveHolder = async (
    metadata: RunLockMetadata | null
  ): Promise<{
    pid: number
    startedAtMs: number
    ageMs: number
    expired: boolean
    mode: string
    source: 'metadata' | 'fd'
  } | null> => {
    if (metadata !== null) {
      const ageMs = Math.max(0, now() - metadata.startedAtMs)
      const leaseUntilMs =
        metadata.leaseUntilMs > 0
          ? metadata.leaseUntilMs
          : metadata.startedAtMs + options.staleAfterMs
      if (isAlive(metadata.pid) && now() < leaseUntilMs) {
        return {
          pid: metadata.pid,
          startedAtMs: metadata.startedAtMs,
          ageMs,
          expired: false,
          mode: metadata.mode,
          source: 'metadata',
        }
      }
    }
    const found = await findHolder(lockPath).catch(() => null)
    if (found !== null && found.startedAtMs !== null) {
      return {
        pid: found.pid,
        startedAtMs: found.startedAtMs,
        ageMs: Math.max(0, now() - found.startedAtMs),
        // A pre-#54/fd-only holder has no lease; the configured run deadline
        // is the only bound, so it is stale exactly like a sidecarless run.
        expired: now() >= found.startedAtMs + options.staleAfterMs,
        mode: metadata?.pid === found.pid ? metadata.mode : 'holder without matching metadata',
        source: 'fd',
      }
    }
    if (metadata !== null && isAlive(metadata.pid)) {
      // The sidecar is past its lease and the fd owner could not be
      // attributed. The pid being alive proves nothing — it may have been
      // recycled — so it may only be signalled when /proc confirms the SAME
      // process start. This is the pid-reuse guard the whole breaker needs:
      // without it, a stale sidecar plus an unrelated process on that pid is
      // a SIGKILL of innocent work.
      if (!(await startMatches(metadata.pid, metadata.startedAtMs))) {
        log(
          `[lock] sidecar pid ${metadata.pid} is alive but its start time does not match ` +
            'the recorded start — treating the holder as unknown (not signalling)'
        )
        return null
      }
      return {
        pid: metadata.pid,
        startedAtMs: metadata.startedAtMs,
        ageMs: Math.max(0, now() - metadata.startedAtMs),
        expired: true,
        mode: metadata.mode,
        source: 'metadata',
      }
    }
    return null
  }

  // One evaluation pass. A successor's metadata can appear between the probe
  // and the metadata read (or between a dead holder's exit and its metadata),
  // so an unidentifiable held lock is re-checked once.
  const evaluate = async (attempt: number): Promise<StaleLockResult> => {
    const metadata = await readRunLockMetadata(lockPath)
    // No lock file means no kernel lock can be held (flock creates the file
    // when it acquires). Skipping the probe here keeps the agent's 15s sweep
    // and the tests free of a `flock` spawn while the box is idle; a stray
    // sidecar left by a deleted lock file is cleared below.
    const lockExists = await stat(lockPath).then(
      () => true,
      () => false
    )
    if (!lockExists) {
      if (metadata !== null) {
        await clearRunLockMetadata(lockPath, metadata.pid).catch(() => undefined)
        return { action: 'cleared', reason: 'lock-free', pid: metadata.pid }
      }
      return { action: 'none', reason: 'lock-free' }
    }
    if (await probe(lockPath)) {
      // Kernel lock free: any sidecar is stale by definition. Clearing it is
      // safe even if the pid now belongs to an unrelated process.
      if (metadata === null) return { action: 'none', reason: 'lock-free' }
      await clearRunLockMetadata(lockPath, metadata.pid).catch(() => undefined)
      return { action: 'cleared', reason: 'lock-free', pid: metadata.pid }
    }

    const holder = await resolveHolder(metadata)
    if (holder === null) {
      // A held lock we cannot attribute: never signal. One re-check covers a
      // successor that acquired the fd but has not written its sidecar yet.
      if (attempt > 0) return { action: 'none', reason: 'holder-unknown' }
      await sleep(recheckMs)
      return evaluate(attempt + 1)
    }
    // Live and inside its lease: the normal case, unchanged.
    if (!holder.expired) {
      return { action: 'held', pid: holder.pid, ageMs: holder.ageMs }
    }

    // Live holder past its run deadline: the incident shape. Signal it, then
    // retry the lock until the kernel reports it free.
    const kill =
      options.kill ?? ((pid: number, signal: NodeJS.Signals) => process.kill(pid, signal))
    const seconds = Math.round(holder.ageMs / 1000)
    log(
      `[lock] holder pid ${holder.pid} (${holder.mode}) has run ${seconds}s — past ` +
        `RUN_DEADLINE_MS (${Math.round(options.staleAfterMs / 1000)}s); taking over the lock`
    )
    let killed = false
    try {
      kill(holder.pid, 'SIGTERM')
      killed = true
    } catch (cause) {
      // ESRCH means it exited between the liveness check and the signal —
      // fall through to the lock probe; anything else (EPERM) is a failure
      // the caller must see, not a silent skip.
      if ((cause as NodeJS.ErrnoException).code !== 'ESRCH') {
        log(`[lock] could not signal stale holder ${holder.pid}: ${String(cause)}`)
        return { action: 'failed', pid: holder.pid, reason: `signal failed: ${String(cause)}` }
      }
    }
    if (!(await waitFree(termGraceMs))) {
      // Re-verify the identity before the escalation: the pid may have exited
      // inside the grace window and been recycled by an unrelated process.
      // A pid we cannot confirm is never SIGKILLed.
      if (killed && (await startMatches(holder.pid, holder.startedAtMs))) {
        log(`[lock] stale holder ${holder.pid} ignored SIGTERM for ${termGraceMs}ms — SIGKILL`)
        try {
          kill(holder.pid, 'SIGKILL')
        } catch (cause) {
          if ((cause as NodeJS.ErrnoException).code !== 'ESRCH') {
            log(`[lock] SIGKILL failed for ${holder.pid}: ${String(cause)}`)
          }
        }
      } else if (killed) {
        log(
          `[lock] pid ${holder.pid} is no longer the process we attributed the lock to — ` +
            'not escalating to SIGKILL'
        )
      }
      if (!(await waitFree(releaseWaitMs))) {
        return {
          action: 'failed',
          pid: holder.pid,
          reason: 'lock still held after SIGTERM/SIGKILL',
        }
      }
    }
    // Clear only metadata that is ours (or already ownerless/dead) — a
    // successor that wrote a fresh sidecar after our probe keeps it.
    const current = await readRunLockMetadata(lockPath)
    if (current === null || current.pid === holder.pid || !isAlive(current.pid)) {
      await clearRunLockMetadata(lockPath).catch(() => undefined)
    }
    log(
      `[lock] took over run.lock from pid ${holder.pid} after ${seconds}s — ` +
        'the stale holder no longer blocks the run'
    )
    return { action: 'taken-over', pid: holder.pid, ageMs: holder.ageMs, killed }
  }

  return evaluate(0)
}

export interface HoldRunLockOptions {
  lockPath: string
  runDeadlineMs: number
  mode: string
  now?: () => Date
  host?: string
  log?: LogFn
  /**
   * Seam proving this process holds the flock fd (production reads
   * /proc/self/fd). `false` means the run is not under the shared lock, so
   * no sidecar is written; `null` (unknown) still writes best-effort.
   */
  holdsLock?: (lockPath: string) => Promise<boolean | null>
  /**
   * What to do after a terminating signal cleaned the sidecar. The default is
   * to exit at once (SIGTERM → 143, SIGINT → 130) — correct for a run nobody
   * is watching. The queue-driven run (issue #56) overrides it to post its own
   * `finish` first: a SIGTERM is the last chance to leave a terminal
   * `scrape_commands` row instead of a `running` one for the 2 h stale sweep.
   * The caller owns the exit in that case.
   */
  onSignal?: (signal: 'SIGTERM' | 'SIGINT') => void
}

export interface RunLockHandle {
  /** Remove the sidecar (only if it still names this pid) and detach handlers. */
  release: () => void
  metadataPath: string
}

/**
 * Write this process's sidecar and keep it until the process exits. The
 * pipeline CLI calls this at startup, before any scraping: the pid it writes
 * is the process the agent's breaker will signal if the run outlives
 * RUN_DEADLINE_MS.
 *
 * Metadata is best-effort observability — a read-only state dir logs and
 * continues rather than failing a run that would otherwise scrape. Signal
 * handlers make a SIGTERM (the agent's breaker or systemd) clean the sidecar
 * before exiting; SIGKILL leaves it for the next run's `lock-free` sweep.
 * `onSignal` lets a caller take over the exit (issue #56: the run posts its
 * own `finish`, then exits) while still getting the cleanup.
 */
export async function holdRunLockMetadata(options: HoldRunLockOptions): Promise<RunLockHandle> {
  const startedAt = (options.now ?? (() => new Date()))()
  const log = options.log ?? (() => {})
  // Only the flock holder owns the sidecar. A direct run without the wrapper
  // refuses to write (and logs), keeping the real holder's metadata intact.
  const holdsLock = await (options.holdsLock ?? processHoldsLockFile)(options.lockPath)
  if (holdsLock === false) {
    log(
      `[lock] ${options.lockPath} is not held by this process (no inherited flock fd) — ` +
        'not writing holder metadata; start the run through the shared flock wrapper'
    )
    const metadataPath = lockMetadataPath(options.lockPath)
    return { release: () => {}, metadataPath }
  }
  const metadata: RunLockMetadata = {
    pid: process.pid,
    startedAt: startedAt.toISOString(),
    startedAtMs: startedAt.getTime(),
    runDeadlineMs: options.runDeadlineMs,
    leaseUntilMs: startedAt.getTime() + options.runDeadlineMs,
    mode: options.mode,
    host: options.host ?? os.hostname(),
  }
  try {
    await writeRunLockMetadata(options.lockPath, metadata)
  } catch (cause) {
    log(
      `[lock] could not write lock metadata ${lockMetadataPath(options.lockPath)}: ${String(cause)}`
    )
  }

  let released = false
  const release = (): void => {
    if (released) return
    released = true
    clearRunLockMetadataSync(options.lockPath, metadata.pid)
    process.removeListener('exit', release)
    process.removeListener('SIGTERM', onTerminate)
    process.removeListener('SIGINT', onInterrupt)
  }
  const onTerminate = (): void => {
    release()
    if (options.onSignal) {
      options.onSignal('SIGTERM')
      return
    }
    process.exit(143)
  }
  const onInterrupt = (): void => {
    release()
    if (options.onSignal) {
      options.onSignal('SIGINT')
      return
    }
    process.exit(130)
  }
  process.once('exit', release)
  process.once('SIGTERM', onTerminate)
  process.once('SIGINT', onInterrupt)
  return { release, metadataPath: lockMetadataPath(options.lockPath) }
}
