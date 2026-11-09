// The tracked temp-state-dir registry behind `tempStateDir()`.
//
// Issue #70: every scraper test used to create its state dir with
// `mkdtemp(path.join(tmpdir(), 'rumaq-…-'))` and rely on its own `finally` /
// `afterEach` to remove it. A run that is killed, that times out, or whose
// `beforeAll` throws before the cleanup is registered leaves the directory
// behind — and nothing ever collects it. By 2026-11-09 that was ~14.8k
// directories / ~2.3 GB, which exhausted the `/tmp` tmpfs user quota: writes
// failed with EDQUOT and the laptop could no longer spawn processes.
//
// The fix is layered so no single layer has to be perfect:
//
//   1. the entrypoints (`scripts/test.sh`, `scripts/bench.sh`) point TMPDIR at
//      one run-scoped directory and remove it on EXIT/INT/TERM, so even a
//      killed run leaves at most ONE directory, which the next run sweeps;
//   2. the entrypoints refuse to report a green run while that directory is
//      still non-empty, so a leak is a red build instead of a slow death;
//   3. this registry removes every directory it handed out on the test hooks
//      (see temp-dir.ts) and again on process exit, so a failing suite and a
//      thrown `beforeAll` clean up too;
//   4. the entrypoints sweep `rumaq-*` entries older than a few hours before a
//      run starts, which is what actually reclaims the ones already leaked.
//
// This module deliberately imports nothing from `vite-plus/test`: the exit
// handler has to be exercisable from a plain `bun` child process (see
// temp-dir.test.ts), where the test runner is not loadable at all. The hooks
// live in temp-dir.ts, which is what tests import.

import { mkdtempSync, rmSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

/**
 * Registry state. It hangs off `globalThis` under a registered symbol rather
 * than module scope: the test runner may reset a file's module registry while
 * keeping the process, and a per-process `exit` handler must stay a single
 * listener that still sees every directory (otherwise listeners accumulate to
 * Node's MaxListeners warning and later module instances lose their cleanup).
 */
interface TempDirRegistry {
  /** Directory → creation order. Insertion order alone cannot answer "created
   * after this test started"; the counter survives deletions. */
  live: Map<string, number>
  sequence: number
  exitHandlerInstalled: boolean
}

const REGISTRY_KEY = Symbol.for('rumaq.tempDirRegistry')

function registry(): TempDirRegistry {
  const host = globalThis as unknown as Record<symbol, TempDirRegistry | undefined>
  let state = host[REGISTRY_KEY]
  if (state === undefined) {
    state = { live: new Map(), sequence: 0, exitHandlerInstalled: false }
    host[REGISTRY_KEY] = state
  }
  return state
}

/** Remove one directory, never throwing: cleanup must not mask a test failure. */
function removeQuietly(dir: string): boolean {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
    return true
  } catch {
    // A directory that cannot be removed is left for the entrypoint's
    // empty-TMPDIR assertion (layer 2) and the startup sweep (layer 4).
    return false
  }
}

/**
 * The last synchronous point in the process. Only sync work is allowed here,
 * so this removes directories directly instead of awaiting `rm()` — which is
 * also why a hung or killed suite is the only case it cannot cover.
 */
function installExitHandler(state: TempDirRegistry): void {
  if (state.exitHandlerInstalled) return
  state.exitHandlerInstalled = true
  process.on('exit', () => {
    for (const dir of [...state.live.keys()]) removeQuietly(dir)
    state.live.clear()
  })
}

function register(state: TempDirRegistry, dir: string): string {
  installExitHandler(state)
  state.sequence += 1
  state.live.set(dir, state.sequence)
  return dir
}

/**
 * Create a tracked state dir under `os.tmpdir()` (i.e. the entrypoint's
 * run-scoped TMPDIR when the suite runs through `scripts/test.sh`). The prefix
 * is the full directory prefix, dash included in the original call sites'
 * names: `tempStateDir('rumaq-pipeline')` → `rumaq-pipeline-XXXXXX`.
 */
export async function tempStateDir(prefix: string): Promise<string> {
  const state = registry()
  return register(state, await mkdtemp(path.join(tmpdir(), `${prefix}-`)))
}

/** Synchronous form, for the few call sites that cannot await. */
export function tempStateDirSync(prefix: string): string {
  const state = registry()
  return register(state, mkdtempSync(path.join(tmpdir(), `${prefix}-`)))
}

/**
 * Track a directory some other code created (the benchmark's sample-repo
 * fixture makes its own `mkdtempSync`). Tracking is enough: the hooks and the
 * exit handler own the removal.
 */
export function trackTempDir(dir: string): string {
  return register(registry(), dir)
}

/** The creation counter's current value — the "everything before this is shared" mark. */
export function tempDirMark(): number {
  return registry().sequence
}

/** Remove directories created after `mark`; returns the ones actually removed. */
export function releaseTempDirsSince(mark: number): string[] {
  const state = registry()
  const removed: string[] = []
  for (const [dir, order] of [...state.live.entries()]) {
    if (order <= mark) continue
    state.live.delete(dir)
    if (removeQuietly(dir)) removed.push(dir)
  }
  return removed
}

/** Remove every tracked directory; returns the ones actually removed. */
export function releaseAllTempDirs(): string[] {
  return releaseTempDirsSince(0)
}

/** Directories still tracked — diagnostics for the helper's own tests. */
export function liveTempDirs(): string[] {
  return [...registry().live.keys()]
}
