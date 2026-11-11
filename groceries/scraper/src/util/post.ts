// Authenticated JSON POST with bounded retries — the one place both the agent
// and the run's own reporter talk to the Worker's internal scrape routes.
//
// It lives in `util/` because the agent bundle (`dist/agent.js`) and the run
// bundle (`dist/index.js`) each ship their own copy of this code: the run must
// be able to post its own `finish` even when the agent that spawned it is gone
// (issue #56), so the two must not grow separate retry semantics.
//
// Posture: a failed POST is `false`, never a throw. These are telemetry paths;
// a Worker outage must not take the run (or the agent loop) down with it.

import type { LogFn } from './log.js'

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>

export interface PostJsonOptions {
  fetch: FetchLike
  url: string
  secret: string
  body: unknown
  /** Per-attempt timeout. */
  timeoutMs?: number
  /** Total attempts (default 3). */
  attempts?: number
  /** Sleep between attempts (default the 1 s/2 s backoff); tests inject a no-op. */
  sleep?: (ms: number) => Promise<void>
  /** Log prefix — `agent` for the poller, `scraper` for the run's reporter. */
  tag?: string
  log: LogFn
}

/**
 * The scrape POST policy: 30 s per attempt and 3 attempts with the 1 s/2 s
 * backoff between them (the agent's events batches). The run's rescue tail
 * deliberately reuses this pair (issue #111 A3): it fires exactly when the
 * network is degraded, so it must not be the weakest request in the handshake.
 */
export const POST_TIMEOUT_MS = 30_000
export const POST_ATTEMPTS = 3

/**
 * POST JSON with a couple of retries; resolves false when every attempt fails.
 * A 4xx (other than 429) can never succeed on retry, so it gives up at once —
 * retrying a rejected bearer secret only delays the agent's next poll.
 */
export async function postJson(options: PostJsonOptions): Promise<boolean> {
  const attempts = Math.max(1, options.attempts ?? POST_ATTEMPTS)
  const timeoutMs = options.timeoutMs ?? POST_TIMEOUT_MS
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const tag = options.tag ?? 'agent'
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const res = await options.fetch(options.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${options.secret}` },
        body: JSON.stringify(options.body),
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (res.ok) return true
      if (res.status >= 400 && res.status < 500 && res.status !== 429) {
        options.log(`[${tag}] POST ${options.url} → HTTP ${res.status} (non-retryable)`)
        return false
      }
      options.log(`[${tag}] POST ${options.url} → HTTP ${res.status} (attempt ${attempt + 1})`)
    } catch (cause) {
      options.log(`[${tag}] POST ${options.url} failed (attempt ${attempt + 1}): ${String(cause)}`)
    }
    if (attempt + 1 < attempts) {
      await sleep(1000 * (attempt + 1))
    }
  }
  return false
}
