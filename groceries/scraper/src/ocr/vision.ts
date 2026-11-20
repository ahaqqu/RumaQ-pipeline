// Vision OCR — port of haqita scripts/ocr/gemini_client.py + prompts, now on
// OpenRouter's chat-completions wire (one AI access point, owner decision
// 2026-11-08). The prompt text, the parse path, the banner guard and the
// rejection rules are unchanged; only the transport moved.
//
// ONE model id, no fallback chain (the owner's fail-closed rule: a failed
// night is retried, wrong rows are harder to repair than a re-ingest). A
// retryable provider error (429/5xx/timeout — including the body-read timeout
// the client classifies retryable since issue #190, where one such transient
// timeout used to fail a whole superindo store-day) is retried ON THE SAME ID
// with backoff by the quota-aware ladder; each retried page is logged as a
// typed, store-prefixed warning so the night's evidence shows the retry. When
// the ladder is spent the page fails and isolates the store, the run records
// exitCode 1 with a failed report, and the next nightly re-ingests. (The
// nightly TIMER still exits 0 by design — main.ts logs the failure and lets
// tomorrow's run retry; a scoped run is the one whose process exits 1.) A
// permanent 4xx (auth/billing/model-gone) fails fast (retrying cannot change
// it), and quota exhaustion fails immediately. The client is injected so
// tests never touch the network.
//
// Failures stay typed: `VisionModelError` is the per-store code for a vision
// call that spent its ladder (it rides per-store isolation exactly as the
// retired chain-exhausted error did), `QuotaExhausted` is the hard-quota/
// out-of-credit class (still mapped into the same per-store code here — with
// one model a spent cap is this stage's failure, not another rung's), and
// `OcrError` covers an empty/unparseable reply.

import { createHash } from 'node:crypto'

import { Data, Effect } from 'effect'

import { deterministicConfig } from './generation.js'
import type { RawOcrItem } from './parse.js'
import { parseOcrJson } from './parse.js'
import {
  createOpenRouterClient,
  isOpenRouterFatal,
  type ChatClient,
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
//     published number. The candidate prompt's `priceQty` and its "package
//     size only" unit wording were deliberately NOT adopted — one was a
//     verified wrong claim (Rp 27.900/pc stored as covering 2) and the other
//     nulled printed Pack/Pcs/Ekor units.
//   - issue #627 part 2: the member/app price now has its own `memberPrice`
//     field (the contract's additive optional field, Worker-first), so the
//     earlier "record it in NO field" rule is deliberately replaced. It still
//     must NOT go in `promo` (published/parsed) or `originalPrice`; when both
//     prices are printed `price` stays the shelf price and `priceText` quotes
//     the shelf string. `memberPrice` is null when absent, and when only a
//     member price is printed `price` holds it (the contract still requires
//     `price`) with `memberPrice` null — a member-only representation is a
//     later part.
//   - OCR QA 2026-11-18 rec 2 / C-1 (issue #160): `hicard` joins the badge
//     vocabulary. The QA run proved the member-price substitution is
//     badge-specific: every OVO-badged tile emitted the correct shelf/member
//     pair while every HiCard tile (FRENZY, KAPAL API, KANZLER SINGLES)
//     published the member price as the shelf price with memberPrice null.
//     The pipeline side pairs this with the validation/payload pair rules
//     (src/ocr/parse.ts membershipPairState).
const PROMPT_BODY = `Return ONLY a valid JSON array. No explanation. No markdown. Start with [ and end with ].

Each item must follow this exact structure:
{
  "name": "full product name as shown",
  "brand": "brand name if visible, else null",
  "unit": "size as shown (e.g. '85 g', '1.5 L', '6 x 45 ml'), else null",
  "price": <integer in IDR, numbers only, as shown in brochure as per definition in rules below>,
  "priceText": "the printed Rupiah string exactly as printed (e.g. 'Rp 6.550'), or null",
  "memberPrice": <integer in IDR, numbers only, when a member/app price is printed separately from the shelf price, else null>,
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
- When a tile prints both a shelf price and a member/app price, "priceText" MUST quote the shelf price string — never the member/app price.
- The shelf price is the NON-member price. A loyalty, app or membership badge (e.g. OVO, HiCard, "harga member", "harga khusus", app-only price) is NOT the shelf price. When a tile prints both a shelf price and a member/app price, "price" is the shelf price and "memberPrice" is the member/app price (integer in IDR, same rule as "price"); do NOT put the member/app price in "promo", "originalPrice" or "price". When only a member/app price is printed, put it in "price" and set "memberPrice" to null — do not invent a shelf price.
- "memberPrice" is only a price actually printed on the tile: never calculate it from a percentage, a bundle or a discount.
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
export const OCR_PROMPT_ID = 'ocr-brochure-v2'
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
 * The enumeration variant's added rules (OCR QA 2026-11-18, QA-05): the
 * density-triggered SECOND pass for a page whose recall accounting shows a
 * shortfall asks the model to enumerate every priced tile instead of
 * summarizing the page. Appended to the same store prompt (never replacing
 * it), so every other rule — priceText grounding, member-price split — still
 * governs the pass. The PRIMARY prompt is untouched (OCR_PROMPT_ID/Hash pin
 * it); this text rides only the variant.
 */
export const ENUMERATE_RULES = `
DENSE-PAGE ENUMERATION PASS (this page showed a shortfall on the first attempt):
- Enumerate EVERY priced tile visible on the page, one JSON item per tile. Do not stop early; scan the whole page top-to-bottom, left-to-right, including small tiles at the edges.
- Do NOT merge tiles into one item: variants, sizes or pack counts printed as separate tiles are separate items (three size tiles of one brand are three items).
- A tile that prints any Rupiah amount is a priced tile — a selection footnote or a "BELI N" second price does not make it a banner.
- All rules above still apply to every item.`

/**
 * How one OCR call is asked. `standard` (the default, and every existing call
 * site by omission) sends the shipped store prompt byte-for-byte;
 * `enumerate` is the QA-05 second pass's prompt variant — the store prompt
 * plus ENUMERATE_RULES, used once per shortfall page at most.
 */
export type OcrVariant = 'standard' | 'enumerate'

export interface OcrCallOptions {
  variant?: OcrVariant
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
 * The ONE vision model failed after its retry ladder (issue #347's chain is
 * retired). NOT a run-aborting error: it rides per-store isolation (exit 1,
 * run continues, monitor red) instead of the run-aborting QuotaExhausted
 * path — "run continues, monitor red" is the owner's binding semantics, and
 * the next nightly re-ingests. `model` names the id that failed so the status
 * line is self-explanatory when OCR_MODEL was overridden.
 */
export class VisionModelError extends Data.TaggedError('VisionModelError')<{
  message: string
  model: string
}> {}

function visionModelError(model: string, error: unknown): VisionModelError {
  const detail = error instanceof Error ? error.message : String(error)
  return new VisionModelError({
    model,
    message: `vision model ${model} failed (no fallback, fail closed): ${detail}`,
  })
}

export interface OcrOptions {
  apiKey?: string
  /** The single pin, an OpenRouter model id. */
  model: string
  storeSlug: string
  /**
   * Prompt-text override — the pipeline lab's candidate seam (issue #161).
   * Unset is production's only configuration and sends `getPrompt(storeSlug)`
   * byte-for-byte (vision.test.ts pins the hash). The lab passes a candidate
   * prompt so an end-to-end run exercises the real createOcr transport with
   * alternative text; nothing in config/env can set this.
   */
  prompt?: string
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
  /**
   * OCR one brochure page; returns raw items (validate separately). The
   * optional call options carry the prompt variant — unset/`standard` is the
   * shipped prompt, `enumerate` the QA-05 second pass's variant.
   */
  ocrImage(
    imageBytes: Uint8Array,
    mimeType?: string,
    call?: OcrCallOptions
  ): Effect.Effect<RawOcrItem[], OcrError | VisionModelError | QuotaExhausted>
}

export function createOcr(options: OcrOptions): Ocr {
  // Issue #161: the lab's candidate-prompt seam. Production never sets
  // `options.prompt`, so the default here is exactly the shipped table.
  const prompt = options.prompt ?? getPrompt(options.storeSlug)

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
      mimeType = 'image/jpeg',
      call?: OcrCallOptions
    ): Effect.Effect<RawOcrItem[], OcrError | VisionModelError | QuotaExhausted> {
      return Effect.gen(function* () {
        const activeClient = resolveClient()
        const base64 = Buffer.from(imageBytes).toString('base64')
        const model = options.model
        // The QA-05 enumeration variant: the store prompt (or the lab's
        // override) plus the enumerate rules. The standard call sends the
        // effective prompt byte-for-byte, unchanged.
        const promptText = call?.variant === 'enumerate' ? `${prompt}\n${ENUMERATE_RULES}` : prompt
        const response = yield* withQuotaPolicy(
          activeClient
            .chat({
              model,
              // Production sends the shipped prompt byte-for-byte; only the
              // lab's explicit `prompt` override (issue #161) and the QA-05
              // enumeration variant can differ from it.
              text: promptText,
              image: { mimeType, base64 },
              // Issue #373 review item 1: the ONE place the generation
              // parameters are decided. Same builder as the status.ai
              // record, so "what was sent" and "what was reported" are
              // the same values by construction.
              ...deterministicConfig(),
            })
            .pipe(
              // The 402/spent-cap cases become QuotaExhausted; everything else
              // stays typed so the ladder can classify it by status.
              Effect.mapError((error) => classifyQuotaError(error) ?? error)
            ),
          {
            retries: options.retries ?? 2,
            context: 'openrouter_ocr',
            sleep: options.sleep,
            // Issue #190: a retried page must be visible in the night's
            // evidence. The pipeline shares ONE log across stores (no store
            // prefix), so every OCR-ladder retry line is prefixed with the
            // store slug here — a typed, greppable warning that this store's
            // page burned an extra attempt. Error text and waits only; keys
            // never reach a log line.
            log: (message) => options.log?.(`[ocr:${options.storeSlug}] ${message}`),
            // 400/401/402/403 (and every other permanent 4xx) can never
            // succeed on retry — a dead model id fails immediately instead of
            // burning the ladder.
            isFatal: isOpenRouterFatal,
          }
        ).pipe(
          // The ladder is spent: the ONE model failed. Map the escaped error
          // (QuotaExhausted included — a spent cap is this stage's failure
          // now that there is no second rung) to the typed per-store code.
          Effect.mapError((error) => visionModelError(model, error))
        )
        // A billable reply: meter it BEFORE validating the content, so an
        // empty or unparseable page still counts against the night's spend
        // (same rule as the verifier — the call was paid for either way).
        options.onUsage?.(response.usage)
        // A truncated reply is not an answer. `finish_reason=length` means the
        // token budget ran out mid-reply; without this check it reaches the
        // parser as broken JSON, and when the content is empty (a reasoning
        // model that spent the whole budget thinking — see
        // benchmarks/probes/2026-11-17-ling-reasoning-off-length.json) as
        // "empty response". Either way the page fails closed, but the run must
        // be able to tell a truncated paid call from a model that answered
        // nothing, so the failure is named where it happens.
        if (response.finishReason === 'length') {
          return yield* new OcrError({
            message:
              'OpenRouter OCR reply truncated (finish_reason=length after ' +
              `${response.usage.completionTokens} completion tokens)`,
          })
        }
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
