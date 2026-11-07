// Explicit generation configuration for every Gemini call the pipeline makes
// (docs/AI-PROMPT-REVIEW.md §7.1, recommendation 5). Production sent NO
// generation config: Gemini's defaults (temperature 1.0, no seed, dynamic
// thinking) applied, so repeated runs were sampled, not compared, and the
// report carried no way to attribute a quality change to a config change.
//
// Pinning temperature 0 + a fixed seed makes a page's extraction repeatable
// enough to measure (the Gemini `seed` is best-effort by the provider's own
// documentation — it narrows sampling variance, it does not guarantee
// determinism) and makes the effective config recordable in status.json, so a
// run is reproducible on paper even when it is not bit-for-bit reproducible
// on the wire.
//
// NO PROMPT TEXT CHANGES ride this module — only the call parameters. Prompt
// text changes are gated on the manual live lab (I2 in docs/AI-PROMPT-REVIEW.md).

/**
 * The generation parameters a call site sends. A structural subset of the
 * SDK's GenerateContentConfig, deliberately narrow: this module is the ONE
 * place the values live, so the config recorded in status.json and the config
 * on the wire cannot drift apart.
 */
export interface GenerationConfig {
  temperature: number
  seed: number
}

/** Low-temperature sampling — the extraction/verifier answer is not creative. */
export const DETERMINISTIC_TEMPERATURE = 0

/**
 * Fixed seed (best-effort at the provider). A single value for every stage:
 * the point is reproducibility across nights, not per-stage variety.
 */
export const DETERMINISTIC_SEED = 42

/**
 * A FRESH object per call: the client (or a test double) must never be able
 * to mutate the config one caller sends and change what another records.
 */
export function deterministicConfig(): GenerationConfig {
  return { temperature: DETERMINISTIC_TEMPERATURE, seed: DETERMINISTIC_SEED }
}

/**
 * Whether calls send a structured-output schema. False today: structured
 * output is recommendation 1 of the review, a prompt-adjacent change gated on
 * the live lab, so this PR pins sampling only. Recorded in status.json so the
 * report never implies a schema was used when none was.
 */
export const RESPONSE_SCHEMA_USED = false
