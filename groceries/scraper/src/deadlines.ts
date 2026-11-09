// Run and per-store fetch budgets (issue #54) — the two wall-clock knobs that
// keep one hung store (or one wedged run) from holding the run lock for hours.
//
// They live in their own dependency-free module because three entry points
// need the same values and defaults: the pipeline (its store loop), the
// nightly CLI (the lock metadata it writes) and the Scrape Now agent (the
// stale-lock threshold and its own child kill timer). A second copy of the
// defaults in any of them would drift silently — the exact failure mode #54
// exists to end.
//
// Semantics:
// - STORE_FETCH_TIMEOUT_MS bounds ONE store's whole scrape leg. A store that
//   exceeds it is interrupted (its browser closed, its fetch aborted),
//   recorded as `store timed out` and skipped; the run continues with the
//   remaining stores.
// - RUN_DEADLINE_MS bounds FETCHING for the whole run. Once it is reached,
//   no further store starts; the stores not fetched are recorded as
//   `deadline` skips. Match and publish still run over what is already
//   staged — a partial publish is better than a silent zero (the documented
//   trade-off; see docs/DEPLOY.md).
//
// Both are positive integers in milliseconds. Unset, garbage and ≤0 mean
// "not configured": the shipped default applies. There is deliberately no env
// path to an unlimited budget — an unbounded run is the incident.

/** One store's whole-scrape budget (10 min): a hung navigation/OCR leg dies here. */
export const DEFAULT_STORE_FETCH_TIMEOUT_MS = 10 * 60 * 1000

/** Whole-run fetching budget (90 min): matching and publishing still follow. */
export const DEFAULT_RUN_DEADLINE_MS = 90 * 60 * 1000

/**
 * How long the post-deadline phase (match, taxonomy, publish, report) may
 * take. The pipeline refreshes the lock lease by this much when the run
 * deadline stops fetching, so the stale-lock breaker does not kill a run that
 * is legitimately publishing; the agent's hard child kill uses the same
 * headroom. A wedged publish is still reaped 30 min later.
 */
export const POST_DEADLINE_HEADROOM_MS = 30 * 60 * 1000

/**
 * A positive-integer override with a fallback for the config's non-deadline
 * knobs. The deadline budgets below use the stricter digits-only parse: for a
 * wall-clock budget, a trailing unit (`90m`) must be a typo, not 90 ms.
 */
export function positiveIntEnv(
  name: string,
  fallback: number,
  env: NodeJS.ProcessEnv = process.env
): number {
  const parsed = Number.parseInt(env[name]?.trim() ?? '', 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

/**
 * Strict positive integer for the budgets: digits only. `parseInt` would read
 * `90m` as 90, which for a wall-clock budget means "90 ms" — a typo that
 * would silently skip every store. Anything non-digits falls back to the
 * shipped default instead.
 */
function strictPositiveIntEnv(name: string, fallback: number, env: NodeJS.ProcessEnv): number {
  const raw = env[name]?.trim()
  if (raw === undefined || !/^\d+$/.test(raw)) return fallback
  const parsed = Number(raw)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback
}

export interface RunDeadlines {
  storeFetchTimeoutMs: number
  runDeadlineMs: number
}

/** Resolve both budgets from the environment (the pipeline's config source). */
export function resolveDeadlines(env: NodeJS.ProcessEnv = process.env): RunDeadlines {
  return {
    storeFetchTimeoutMs: strictPositiveIntEnv(
      'STORE_FETCH_TIMEOUT_MS',
      DEFAULT_STORE_FETCH_TIMEOUT_MS,
      env
    ),
    runDeadlineMs: strictPositiveIntEnv('RUN_DEADLINE_MS', DEFAULT_RUN_DEADLINE_MS, env),
  }
}
