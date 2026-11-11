// `deadPid()` — a pid that certainly belongs to no process.
//
// Issue #91's sweep reaps a leftover atomic-write temp only when the writer is
// gone, and the writer call sites (`writeFileAtomic`, `writeRunLockMetadata`)
// take no liveness seam: the test must present a REAL dead pid, or it would
// only prove that a fake seam is consulted. A child that exits immediately is
// the honest source — the kernel handed that pid out and then reclaimed it, so
// `process.kill(pid, 0)` raises ESRCH.

import { spawnSync } from 'node:child_process'

/**
 * A pid whose process has already exited. Pid reuse between the child's exit
 * and the assertion is theoretically possible and practically impossible
 * (Linux allocates pids round-robin up to `pid_max`); if it ever happened, the
 * test would fail loudly — the sweep only ever deletes a temp it believes is
 * orphaned, so a reused pid makes it keep a file, never lose one.
 */
export function deadPid(): number {
  const child = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' })
  if (child.pid === undefined) {
    throw new Error(`could not spawn a child process to obtain a dead pid: ${String(child.error)}`)
  }
  return child.pid
}
