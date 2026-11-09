// Run-start credential preflight (issue #58).
//
// The 2026-11-09 02:14Z first production run on the OpenRouter bundle spent a
// full fetch (36 brochure pages across Superindo and Yogya) and two OCR calls
// before the provider answered `HTTP 401 Missing Authentication header`: the
// box's root-only `/etc/rumaq/scraper.env` predated the migration and carried
// `GEMINI_API_KEY` but no `OPEN_ROUTER_KEY`. Every stage resolves the key
// lazily, so nothing noticed until the first paid call.
//
// This module is the one place that reads the transport credential up front.
// `runPipeline` calls it BEFORE the store loop (before any fetch, browser
// launch or state write), so a keyless box fails in the first second with the
// typed `missing_credential` failure instead of burning the night's fetch.
//
// It deliberately makes NO network call: a blank key is caught locally, and
// proving the key is ACCEPTED is the deploy self-check's `openrouter-auth`
// probe (`src/selfcheck.ts`, `GET {OPENROUTER_BASE_URL}/key`). Keeping those
// two separate means a credential rotation is verified by the deploy gate,
// while each nightly run pays nothing to re-check it.
//
// Never include the key (or any part of it) in a message or log line.

import { resolveOpenRouterBaseUrl, resolveOpenRouterKey } from './util/openrouter.js'

/** The exact operator-facing reason. Stable: scripts and docs grep it. */
export const MISSING_OPENROUTER_KEY_MESSAGE = 'missing credential: OPEN_ROUTER_KEY'

/** The stable failure code `PipelineFailure` carries (status.json/report). */
export const MISSING_OPENROUTER_KEY_CODE = 'missing_credential' as const

export interface PreflightInput {
  /**
   * Explicit key override (`PipelineOptions.openRouterApiKey`). A blank or
   * whitespace-only override FAILS even if the environment carries a key —
   * that is what lets a test prove the gate without mutating process.env.
   */
  apiKey?: string
  /** Environment source; defaults to `process.env`. Injected in tests. */
  env?: NodeJS.ProcessEnv
}

/**
 * The run's effective OpenRouter transport, as far as the credential can be
 * proven without a network call. Only the non-secret base URL is returned:
 * the key itself never leaves this module.
 */
export interface OpenRouterTransport {
  /** `OPENROUTER_BASE_URL` or the documented default, trailing slashes trimmed. */
  baseUrl: string
}

export type PreflightResult =
  | { ok: true; transport: OpenRouterTransport }
  | {
      ok: false
      /** The stable failure code `PipelineFailure` carries into status.json. */
      code: typeof MISSING_OPENROUTER_KEY_CODE
      message: string
    }

/**
 * Read the OpenRouter transport config and decide whether the run may start.
 *
 * Fails when the effective key is unset, empty, or whitespace-only. The
 * OpenRouter client's own lazy resolver treats the same three states as
 * "unset" (`resolveOpenRouterKey`), so this gate and the wire cannot disagree.
 */
export function preflightOpenRouter(input: PreflightInput = {}): PreflightResult {
  const apiKey = resolveOpenRouterKey(input.apiKey, input.env)
  if (!apiKey) {
    return {
      ok: false,
      code: MISSING_OPENROUTER_KEY_CODE,
      message: MISSING_OPENROUTER_KEY_MESSAGE,
    }
  }
  return {
    ok: true,
    transport: { baseUrl: resolveOpenRouterBaseUrl(undefined, input.env) },
  }
}
