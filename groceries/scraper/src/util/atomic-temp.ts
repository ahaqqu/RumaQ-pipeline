// The atomic-write temp shape and its stale sweep (issue #91).
//
// Every atomic replace in the pipeline writes `<target>.tmp-<pid>-<ts>` in the
// target's directory and renames it over the target, so a crash can never leave
// a truncated file. A crash (SIGKILL, OOM-kill, power loss) between the write
// and the rename leaves the TEMP behind instead: one inode per crash, unbounded
// across crashes, and nothing swept them — `pruneRunLogs` owns run logs and
// their handshake markers only, and the embedding cache reaped its own temp on
// load.
//
// This module is the one home for that name, so a writer and the sweep over its
// siblings cannot drift apart. The sweep lives WITH the writers (they call it
// before writing their own target), never as a global state-dir scan:
//
//   delete `<target>.tmp-<pid>-<ts>` only when
//     1. it is a temp of the SAME target the caller is about to write — the
//        caller's own directory entry, not a directory-wide sweep;
//     2. its mtime is older than STALE_ATOMIC_TEMP_MS (a save is sub-second,
//        so a young temp may belong to a write still in flight); and
//     3. the writer's pid (from the name) is GONE.
//
// Rule 3 is the safety property: a live writer may be between the write and the
// rename, and deleting its temp would make that rename fail with ENOENT. A pid
// that cannot be checked counts as alive, and an entry this module cannot
// attribute to a writer (a hand-made `state.json.tmp-backup`, a directory, a
// symlink) is never touched — the entry is inspected with `lstat`, so a link is
// never followed even to ask whether its target is a file. The price is one
// bounded false negative: a temp whose dead writer's pid was recycled by an
// unrelated process survives — one inode per crash, where the leak was
// unbounded.
//
// Node builtins only: `run-lock.ts` shares this with the agent bundle and the
// CLI, which must not pull the pipeline's Effect graph in.

import { lstat, readdir, rm } from 'node:fs/promises'
import path from 'node:path'

/** Separator between a target and its atomic-write temp: `<target>.tmp-…`. */
const ATOMIC_TEMP_INFIX = '.tmp-'

/** The temp tail: `<pid>-<ts>`, both decimal. */
const ATOMIC_TEMP_TAIL = /^(\d+)-(\d+)$/u

/**
 * A temp must be at least this old to be reaped. Ten minutes is far longer than
 * any save (sub-second) yet short enough that a crash's orphan is gone the next
 * time that state file is written. It matches the embedding cache's load-time
 * bound so the two sweeps cannot disagree about "old".
 */
export const STALE_ATOMIC_TEMP_MS = 10 * 60 * 1000

/** `<target>.tmp-<pid>-<ts>` — the file an atomic writer renames onto `target`. */
export function atomicTempPath(
  target: string,
  pid: number = process.pid,
  ts: number = Date.now()
): string {
  return `${target}${ATOMIC_TEMP_INFIX}${pid}-${ts}`
}

/**
 * The writer pid a directory entry names, or null when the entry is not an
 * atomic temp of `target`. `base` is the target's own file name (the caller
 * already has it, so the sweep does not recompute it per entry).
 */
function atomicTempOwnerPid(base: string, name: string): number | null {
  const prefix = `${base}${ATOMIC_TEMP_INFIX}`
  if (!name.startsWith(prefix)) return null
  const tail = ATOMIC_TEMP_TAIL.exec(name.slice(prefix.length))
  return tail === null ? null : Number(tail[1])
}

/**
 * True when `pid` exists and we may signal it. `EPERM` means a process exists
 * under another uid — alive for our purposes.
 *
 * It lives here (moved from run-lock.ts, issue #91) because the temp sweep
 * needs the same answer; `run-lock.ts` imports it, so there is one liveness
 * implementation in the process.
 */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (cause) {
    return (cause as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function writerAlive(pid: number, isAlive: (pid: number) => boolean): boolean {
  try {
    return isAlive(pid)
  } catch {
    return true // "cannot tell" is alive: never delete on a guess
  }
}

export interface PruneStaleAtomicTempsOptions {
  /** Temps younger than this are kept (default `STALE_ATOMIC_TEMP_MS`). */
  olderThanMs?: number
  /** Clock seam, epoch ms (tests pin it); production is `Date.now()`. */
  now?: number
  /** Liveness seam (tests fake pids); production is `process.kill(pid, 0)`. */
  isAlive?: (pid: number) => boolean
}

/**
 * Remove the stale atomic-write temps of `target` and return the paths removed.
 * Best-effort by design: a temp this sweep cannot inspect or remove is never a
 * reason to fail the write that called it (the caller is mid-save), and a
 * missing or unreadable directory is simply nothing to sweep.
 */
export async function pruneStaleAtomicTemps(
  target: string,
  options: PruneStaleAtomicTempsOptions = {}
): Promise<string[]> {
  const cutoff = (options.now ?? Date.now()) - (options.olderThanMs ?? STALE_ATOMIC_TEMP_MS)
  const isAlive = options.isAlive ?? isProcessAlive
  const dir = path.dirname(target)
  const base = path.basename(target)
  let names: string[]
  try {
    names = await readdir(dir)
  } catch {
    return [] // no state dir yet (or unreadable): nothing to sweep
  }
  const removed: string[] = []
  for (const name of names.sort()) {
    const pid = atomicTempOwnerPid(base, name)
    if (pid === null) continue
    const candidate = path.join(dir, name)
    try {
      // `lstat`, not `stat`: the entry is inspected as itself, so a symlink
      // named like a temp is not followed (its target's file-ness must never
      // decide) and never removed. Only a REGULAR file the writers can have
      // created is a candidate.
      const info = await lstat(candidate)
      // A young temp may belong to a save still in flight; a non-file entry is
      // not ours to remove whatever it is called.
      if (!info.isFile() || info.mtimeMs > cutoff) continue
      // Liveness LAST: it is the safety check, and only candidates that
      // already passed the age filter need to be asked about.
      if (writerAlive(pid, isAlive)) continue
      await rm(candidate, { force: true })
      removed.push(candidate)
    } catch {
      // An orphan we cannot remove is not worth a failed save.
    }
  }
  return removed
}
