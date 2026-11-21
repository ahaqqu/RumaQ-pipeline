// Run and per-store FETCH budgets (issues #54, #64, #104) — the two wall-clock
// knobs that keep one hung store (or one wedged run) from holding the run
// lock for hours.
//
// They live in their own dependency-free module because three entry points
// need the same values and defaults: the pipeline (its store loop), the
// nightly CLI (the lock metadata it writes) and the Scrape Now agent (the
// stale-lock threshold and its own child kill timer). A second copy of the
// defaults in any of them would drift silently — the exact failure mode #54
// exists to end.
//
// Semantics:
// - STORE_FETCH_TIMEOUT_MS bounds ONE store's FETCH leg: browser navigation,
//   the listing scrape, PDF page renders and the candidate-image downloads
//   the novelty pass makes. A fetch that exceeds it is interrupted (its
//   browser closed, its fetch aborted), recorded as `fetch timed out` and
//   skipped; the run continues with the remaining stores.
//   Issue #64: OCR is deliberately OUTSIDE this budget. OCR time scales with
//   the number of new pages, so a store that is busy reading 21 fresh pages
//   is not a hung store — racing the whole scrape leg aborted healthy yogya
//   runs. OCR is bounded by the provider client's per-call timeout and by
//   RUN_DEADLINE_MS instead; the store loop disarms this budget the moment
//   the fetch leg reports done.
//   Issue #104: UPLOAD is outside it too, for the same reason. A catalogue
//   store PUTs each page's item crops while that page is live (issue #31),
//   so those PUTs ride inside the fetch leg — but they are accounted to
//   uploadMs, not fetchMs. The budget therefore measures the store's
//   accounted fetch work (the fetch span in util/timing.ts, which pauses for
//   those PUTs), not raw wall clock from the store's start: on 2026-11-11
//   alfamart's 444.6 s of fetch work plus 155.5 s of evidence PUTs summed to
//   the 600 s budget and killed a store whose fetch work had only reached
//   444.6 s. Upload time now counts against uploadMs and the run deadline,
//   never against the per-store fetch budget.
// - RUN_DEADLINE_MS bounds FETCHING for the whole run, and is the only
//   wall-clock bound on OCR: an in-flight store is interrupted when it is
//   reached, OCR leg included. Once it is reached, no further store starts;
//   the stores not fetched are recorded as `deadline` skips. Match and
//   publish still run over what is already staged — a partial publish is
//   better than a silent zero (the documented trade-off; see
//   docs/DEPLOY.md).
//
// Both are positive integers in milliseconds. Unset, garbage and ≤0 mean
// "not configured": the shipped default applies. There is deliberately no env
// path to an unlimited budget — an unbounded run is the incident.

/**
 * One store's FETCH-leg budget (15 min): a hung navigation/image download
 * dies here. Issue #104 raised this from the #54-era 10 min: a healthy
 * alfamart fetch leg used 568 s (94.6 %) of the old budget, so a modest site
 * slowdown failed the store while it was still fetching. 15 min does not
 * loosen the run's bounding — RUN_DEADLINE_MS still stops fetching for the
 * whole run, and a store whose budget would end past that deadline is cut by
 * the deadline instead (`deadline`, not `fetch timed out`).
 */
export const DEFAULT_STORE_FETCH_TIMEOUT_MS = 15 * 60 * 1000

/** Whole-run fetching budget (90 min): matching and publishing still follow. */
export const DEFAULT_RUN_DEADLINE_MS = 90 * 60 * 1000

/**
 * Issue #104: the fraction of a store's fetch budget at which the run says
 * so. Crossing it is not a failure — the store keeps fetching — but it is
 * the signal an operator gets before the wire, instead of finding out from
 * the `fetch_timed_out` row. Fired once per store (log line + a run-report
 * warning); the pipeline and its tests read this one ratio.
 */
export const FETCH_NEAR_BUDGET_RATIO = 0.8

/**
 * How long the post-deadline phase (match, taxonomy, publish, report) may
 * take. The pipeline refreshes the lock lease by this much when fetching
 * ends — however it ends: every store done, a store's fetch timed out, or
 * the run deadline stopping the loop — so the stale-lock breaker does not
 * kill a run that is legitimately publishing; the agent's hard child kill
 * uses the same headroom. A wedged publish is still reaped 30 min later.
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
 * shipped default instead. Exported for the one other wall-clock budget
 * outside this module's two run knobs (the proxied goto budget,
 * STORE_PROXY_GOTO_TIMEOUT_MS in config.ts) so the strict parse is written
 * once and every wall-clock env override pays the same typo discipline.
 */
export function strictPositiveIntEnv(
  name: string,
  fallback: number,
  env: NodeJS.ProcessEnv
): number {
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
