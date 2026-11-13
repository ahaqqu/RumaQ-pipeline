// Generation config per lab variant. Split out of main.ts so the "what does
// the default arm actually send" contract is unit-testable without executing
// the CLI entrypoint.
//
// OCR prompt lab verdict §2 (docs/OCR-LAB-VERDICT.md): production OCR sends
// `deterministicConfig()` = `{temperature 0, seed 42}` on every call
// (src/ocr/vision.ts), but the lab's `default` arm sent NO generation config.
// Every "repeat variance" number was therefore a measurement of provider
// defaults — a config production does not use — and the candidate was never
// sampled under the production config at all. The fix is structural: the
// default arm is built from the SAME production builder, so the two cannot
// drift again.

import { deterministicConfig } from '../../src/ocr/generation.js'

import { ITEM_JSON_SCHEMA } from './prompt.js'
import type { ConfigKind, GenerationConfig } from './types.js'

/**
 * The SDK-shaped config slice the lab records and sends (fields map onto the
 * OpenRouter `ChatRequest` in main.ts's callOnce). Kept here — not imported
 * from any SDK — so this module stays pure and testable offline.
 */
export interface LabSdkConfig {
  temperature?: number
  seed?: number
  thinkingConfig?: { thinkingBudget: number }
  responseMimeType?: string
  responseJsonSchema?: object
}

/** Per-run overrides; every field is optional and defaults to a pinned value. */
export interface GenerationOverrides {
  /** Only the `pinned` arm honours this (`--pinned-temperature`). */
  temperature?: number
  /** Only the `pinned` arm honours this (`--seed`). */
  seed?: number
  /** Only the `pinned` arm honours this (`--pinned-thinking-budget`). */
  thinkingBudget?: number
}

export interface ResolvedGeneration {
  /** What calls.jsonl records (no transport-only fields). */
  generation: GenerationConfig
  /** What the SDK call carries. */
  sdk: LabSdkConfig
}

/**
 * Resolve the recorded + sent generation config for one variant.
 *
 *   - `default` (current-r1/r2): exactly production's `deterministicConfig()`.
 *   - `pinned` (current-pinned*): temperature/seed/thinking, defaulting to the
 *     production values; the flag overrides exist to probe a DIFFERENT config.
 *   - `candidate` (schema arm): the production sampling values PLUS the
 *     response schema. A schema is a format constraint, not a licence to
 *     sample at provider defaults — the verdict's whole point was that the
 *     candidate must be measured under the config production actually uses.
 */
export function generationConfigFor(
  config: ConfigKind,
  overrides: GenerationOverrides = {}
): ResolvedGeneration {
  if (config === 'pinned') {
    // Defaults come from production's own builder, so "pinned" means "the
    // production values" unless the operator deliberately probes another set.
    const production = deterministicConfig()
    const temperature = overrides.temperature ?? production.temperature
    const seed = overrides.seed ?? production.seed
    const thinking = overrides.thinkingBudget
    const generation: GenerationConfig = {
      temperature,
      seed,
      ...(thinking !== undefined ? { thinkingBudget: thinking } : {}),
    }
    const sdk: LabSdkConfig = {
      temperature,
      seed,
      ...(thinking !== undefined ? { thinkingConfig: { thinkingBudget: thinking } } : {}),
    }
    return { generation, sdk }
  }
  if (config === 'candidate') {
    const production = deterministicConfig()
    return {
      generation: { ...production, responseMimeType: 'application/json', responseSchema: true },
      sdk: {
        ...production,
        responseMimeType: 'application/json',
        responseJsonSchema: ITEM_JSON_SCHEMA,
      },
    }
  }
  const production = deterministicConfig()
  return { generation: { ...production }, sdk: { ...production } }
}
