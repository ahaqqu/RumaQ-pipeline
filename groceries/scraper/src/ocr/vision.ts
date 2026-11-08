// Vision OCR — port of haqita scripts/ocr/gemini_client.py + prompts, now on
// OpenRouter's chat-completions wire (one AI access point, owner decision
// 2026-11-08). The prompt text, the parse path, the banner guard and the
// rejection rules are unchanged; only the transport moved.
// The client is injected so tests never touch the network. Failures are typed:
// a rung's failure is an `OpenRouterError` (or `QuotaExhausted`) retried by the
// quota-aware policy, then classified by the model-fallback chain (issue
// #347); only a whole-dead chain surfaces, as `ChainExhaustedError` riding
// per-store isolation.

import { createHash } from 'node:crypto'

import { Data, Effect } from 'effect'

import { deterministicConfig } from './generation.js'
import type { RawOcrItem } from './parse.js'
import { parseOcrJson } from './parse.js'
import type { ModelChainState } from '../util/model-chain.js'
import { withModelFallback } from '../util/model-chain.js'
import {
  createOpenRouterClient,
  isOpenRouterFatal,
  type ChatClient,
  type OpenRouterError,
  type OpenRouterUsage,
} from '../util/openrouter.js'
import { classifyQuotaError, QuotaExhausted, withQuotaPolicy } from '../util/retry.js'

// Ported verbatim from haqita scripts/ocr/prompts/gemini.py — the prompt is
// load-bearing for extraction quality; change it deliberately, not casually.
// Deliberate changes, each cleared by a lab verdict or an issue:
//   - issue #367: one added originalPrice rule below;
//   - OCR prompt lab verdict (docs/OCR-LAB-VERDICT.md §5.2–5.3): the priceText
//     grounding field with its consistency rule, and the member/app-price rule
//     (the one confirmed wrong price in the lab run was an OVO badge read as
//     the shelf price). The verdict's "put the member price in promo" half is
//     deliberately NOT shipped: promo is published as promoLabel and parsed
//     into unitPrice (src/match/promo.ts), so a member price there is a
//     published number — the rule records it in no field instead. The
//     candidate prompt's `priceQty` and its "package size only" unit wording
//     were deliberately NOT adopted — one was a verified wrong claim
//     (Rp 27.900/pc stored as covering 2) and the other nulled printed
//     Pack/Pcs/Ekor units.
const PROMPT_BODY = `Return ONLY a valid JSON array. No explanation. No markdown. Start with [ and end with ].

Each item must follow this exact structure:
{
  "name": "full product name as shown",
  "brand": "brand name if visible, else null",
  "unit": "size as shown (e.g. '85 g', '1.5 L', '6 x 45 ml'), else null",
  "price": <integer in IDR, numbers only, as shown in brochure as per definition in rules below>,
  "priceText": "the printed Rupiah string exactly as printed (e.g. 'Rp 6.550'), or null",
  "promo": <an array of promo texts if shown (e.g. 'MAX 1', 'LOTTE MART Point SPECIAL PRICE', 'Dapat 5 pcs', 'BUY 1 GET 1'), else null>,
  "period": "validity dates if shown, else null"
}

Rules:
- Brochure may show both "original_price" and "discounted_price".
- "discounted_price" usually red font or red background, but not always.
- "original_price" usually black font, but not always.
- If both prices shown, put "discounted_price" in "price" field.
- If only one price is shown, put it in "price" field.
- If an original (strikethrough) price is shown, also emit it as "originalPrice" (integer in IDR, same rule as "price"), else "originalPrice" is null.
- DO NOT include both "original_price" and "discounted_price" in "promo"
- Field "price" MUST be an integer. Indonesian '.' separator: "Rp 8.500" → 8500. Exactly as shown in brochure, do not convert to per-unit price or apply any discount calculation.
- "priceText" MUST quote the printed Rupiah string, digits and separators unchanged. "price" MUST equal that string parsed as Indonesian rupiah (8.500 → 8500). If they disagree, the extraction is wrong: omit the item.
- The shelf price is the NON-member price. A loyalty, app or membership badge (e.g. OVO, "harga member", "harga khusus", app-only price) is NOT the shelf price. When a tile prints both a shelf price and a member/app price, "price" is the shelf price; the member/app price is recorded in NO field — not "price", not "promo", not "originalPrice". When only a member/app price is printed, use it as "price" — do not invent a shelf price.
- Extract EVERY product visible, including small items.`

const PROMPTS: Record<string, string> = {
  superindo: `Extract all product promotions from this Superindo supermarket brochure image.\n\n${PROMPT_BODY}`,
  'lotte-mart': `Extract all product promotions from this Lotte Mart supermarket brochure image.\n\n${PROMPT_BODY}`,
  hypermart: `Extract all product promotions from this Hypermart supermarket brochure image.\n\n${PROMPT_BODY}`,
  indomaret: `Extract all product promotions from this Indomaret supermarket brochure image.\n\n${PROMPT_BODY}`,
  // Hari-Hari's OCR half (issue #375): its media pages are the store's own
  // PAS catalog page scans off the official X account — the same brochure
  // semantics as every other store's pages.
  'hari-hari': `Extract all product promotions from this Hari Hari supermarket brochure image.\n\n${PROMPT_BODY}`,
  // Yogya (issue #375): the digital-catalogue page scans off the group's own
  // CDN — the same brochure semantics as every other store's pages.
  yogya: `Extract all product promotions from this Yogya supermarket brochure image.\n\n${PROMPT_BODY}`,
}

/**
 * Prompt identity for the run's config fingerprint (docs/AI-PROMPT-REVIEW.md
 * §5.3): a stable id for the shared, load-bearing prompt BODY plus its
 * truncated SHA-256. The per-store intro sentence ("… Superindo supermarket
 * brochure …") is structural, not load-bearing, so it is deliberately not
 * part of the hash — one hash covers every OCR store's prompt version.
 * The hash is computed from the text that is actually sent, so a prompt edit
 * moves it without a second place to remember.
 */
export const OCR_PROMPT_ID = 'ocr-brochure-v1'
export const OCR_PROMPT_HASH = `sha256:${createHash('sha256')
  .update(PROMPT_BODY)
  .digest('hex')
  .slice(0, 16)}`

export function getPrompt(storeSlug: string): string {
  const prompt = PROMPTS[storeSlug]
  // The prompt table and the store registry live in the same package — a
  // missing prompt is a programming error, not a runtime condition.
  if (!prompt) throw new Error(`No OCR prompt registered for store "${storeSlug}"`)
  return prompt
}

/**
 * The vision surface as this stage needs it: one chat call. The production
 * client is `util/openrouter.ts`; tests inject a structural double so no test
 * ever touches the network.
 */
export type VisionClient = ChatClient

export class OcrError extends Data.TaggedError('OcrError')<{
  message: string
}> {}

/**
 * Every rung of the store's model chain is dead (issue #347, design C1). NOT
 * a quota error: it rides per-store isolation (exit 1, run continues, monitor
 * red) instead of the run-aborting QuotaExhausted path — "run continues,
 * monitor red" is the owner's binding semantics. Later OCR calls short-circuit
 * to this with zero network calls once the chain state reports exhausted.
 */
export class ChainExhaustedError extends Data.TaggedError('ChainExhaustedError')<{
  message: string
}> {}

function chainExhaustedError(state: ModelChainState): ChainExhaustedError {
  return new ChainExhaustedError({
    message:
      `all ${state.chain.length} chain rungs exhausted — ` +
      state.deaths.map((death) => `${death.model} (${death.reason})`).join('; '),
  })
}

export interface OcrOptions {
  apiKey?: string
  /** A single pinned id, or the per-run chain state (rungs read per call). */
  model: string | ModelChainState
  storeSlug: string
  /** Extra attempts after the first (quota-aware policy). */
  retries?: number
  client?: VisionClient
  sleep?: (ms: number) => Promise<void>
  log?: (message: string) => void
  /**
   * Usage accounting (owner decision 2026-11-08): called once per billable
   * reply with the provider's token counts and its own `usage.cost`, so the
   * run can answer "what did tonight cost" per stage. Absent in tests that
   * do not care; a failure later in the run never loses counts already
   * recorded because the accumulator lives on the run's status object.
   */
  onUsage?: (usage: OpenRouterUsage) => void
}

export interface Ocr {
  /** OCR one brochure page; returns raw items (validate separately). */
  ocrImage(
    imageBytes: Uint8Array,
    mimeType?: string
  ): Effect.Effect<RawOcrItem[], OcrError | ChainExhaustedError | QuotaExhausted | OpenRouterError>
}

export function createOcr(options: OcrOptions): Ocr {
  const prompt = getPrompt(options.storeSlug)

  // The client is built lazily on the first ocrImage call: a run with zero
  // new images makes no OCR calls and must work without OPEN_ROUTER_KEY. The
  // stage's own quota-aware ladder owns retries (server hints, bounded
  // backoff), so the client is constructed with `retries: 0` — exactly one
  // HTTP attempt per ladder attempt, which keeps the accounting honest.
  let client = options.client
  const resolveClient = (): VisionClient => {
    client ??= createOpenRouterClient({
      apiKey: options.apiKey,
      sleep: options.sleep,
      log: options.log,
      retries: 0,
    })
    return client
  }

  return {
    ocrImage(
      imageBytes: Uint8Array,
      mimeType = 'image/jpeg'
    ): Effect.Effect<
      RawOcrItem[],
      OcrError | ChainExhaustedError | QuotaExhausted | OpenRouterError
    > {
      const chainState = typeof options.model === 'string' ? undefined : options.model
      return Effect.gen(function* () {
        // All-dead short-circuit (design C1): once the chain is exhausted,
        // every later page and store fails here with ZERO network calls —
        // "run continues" costs nothing.
        if (chainState?.exhausted) return yield* chainExhaustedError(chainState)
        const activeClient = resolveClient()
        const base64 = Buffer.from(imageBytes).toString('base64')
        const attempt = (model: string) =>
          withQuotaPolicy(
            activeClient
              .chat({
                model,
                // The prompt text is byte-identical to the pre-migration call
                // (test/ocr/vision.test.ts pins the hash).
                text: prompt,
                image: { mimeType, base64 },
                // Issue #373 review item 1: the ONE place the generation
                // parameters are decided. Same builder as the status.ai
                // record, so "what was sent" and "what was reported" are
                // the same values by construction.
                ...deterministicConfig(),
              })
              .pipe(
                // The 402/spent-cap cases become QuotaExhausted (the chain's
                // rung-death vocabulary); everything else stays typed so the
                // ladder and the chain can classify it by status.
                Effect.mapError((error) => classifyQuotaError(error) ?? error)
              ),
            {
              retries: options.retries ?? 2,
              context: 'openrouter_ocr',
              sleep: options.sleep,
              log: options.log,
              // 400/401/402/403 (and every other permanent 4xx) can never
              // succeed on retry — a dead model id must reach the chain
              // immediately instead of burning the ladder.
              isFatal: isOpenRouterFatal,
            }
          )
        const response = yield* withModelFallback(options.model, attempt, options.log).pipe(
          // All rungs died on this call (whatever the causes): map the escaped
          // error to the typed isolation error. Deliberately catches
          // QuotaExhausted too — with the chain, quota death is per-rung and
          // only surfaces once the WHOLE chain is dead, and that is a
          // per-store failure (exit 1), not a run abort (exit 2, design C1).
          Effect.catchIf(
            () => chainState?.exhausted === true,
            () => Effect.fail(chainExhaustedError(chainState!))
          )
        )
        // A billable reply: meter it BEFORE validating the content, so an
        // empty or unparseable page still counts against the night's spend
        // (same rule as the verifier — the call was paid for either way).
        options.onUsage?.(response.usage)
        const text = response.text
        if (!text) return yield* new OcrError({ message: 'OpenRouter OCR returned empty response' })
        return yield* Effect.try({
          try: () => parseOcrJson(text),
          catch: (cause: unknown) =>
            classifyQuotaError(cause) ??
            new OcrError({ message: cause instanceof Error ? cause.message : String(cause) }),
        })
      })
    },
  }
}
