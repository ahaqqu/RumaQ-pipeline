// The ingest payload builder (contract v2). The schema itself lives in the
// @rumaq/contract workspace package (single shared definition) and is
// re-exported here as the scraper-side import point (docs/plan/
// pipeline-contract.md §4, RumaQ docs). v2 is a clean break: raw source
// strings (`rawName`/`rawBrand`/`rawUnit`) replace v1's canonical-looking
// `name`/`brand`/`unit`, and provenance (`page`, `ocrModel`) rides each
// observation. The pipeline never sends canonical fields.

export {
  ingestPayloadV2Schema,
  ingestItemV2Schema,
  ingestStoreSchema,
  validateIngestV2,
  PIPELINE_CONTRACT_VERSION,
  type IngestPayloadV2,
  type IngestItemV2,
  type IngestStore,
} from '@rumaq/contract'

import { createHash } from 'node:crypto'

import {
  type IngestItemV2,
  type IngestPayloadV2,
  type IngestSize,
  validateIngestV2,
} from '@rumaq/contract'
import type { StoreConfig } from '../config.js'
import { membershipPairState, type ValidatedProduct } from '../ocr/parse.js'
import { parsePeriod, parsePromo, selectDatedPrice } from '../match/promo.js'
import { sizeForPayload } from '../match/normalize.js'
import type { MatchOutcome } from '../match/matcher.js'
import { computeUnitPrice } from '../units/parse.js'
import { unitTotalOf } from './unit-total.js'

/**
 * The contract's per-item string caps (§4.2, `contract/src/index.ts:133-158`).
 * The producer truncates to exactly what the strict schema enforces — the
 * `REJECTED_ITEM_LIMITS` precedent. Nothing else protects the run: an
 * over-cap OCR string would fail `assertPayloadValid` for the WHOLE payload
 * (every store's night), and the staging line it came from would replay that
 * failure on every later run, because the outbox is only retired after a
 * successful publish. The contract does not export these as constants yet —
 * that is a RumaQ-first change; the clamp test fails if a future sync lowers
 * one of them.
 */
export const INGEST_ITEM_CAPS = {
  productKey: 300,
  rawName: 500,
  rawBrand: 200,
  rawUnit: 200,
  promoLabel: 200,
} as const

/**
 * Truncate to at most `max` UTF-16 code units — the unit Valibot's
 * `maxLength` measures, so a clamped value can never fail the schema. The cut
 * lands on a code-point boundary: splitting a surrogate pair would leave a
 * lone surrogate in the payload, which JSON accepts but which every UTF-8
 * encoder (the POST body, the D1 write) replaces with U+FFFD. A 1-unit cap
 * that would fall inside an astral character keeps the unit rather than
 * emptying a required field — unreachable with the current caps (≥200).
 *
 * Exported for the producer-side clamps outside the payload proper (the
 * pipeline's warning lines face the same strict schema and the same
 * whole-report 400 on one over-cap string).
 */
export function clampToCodePoint(value: string, max: number): string {
  const code = value.charCodeAt(max - 1)
  const endsMidPair = code >= 0xd800 && code <= 0xdbff
  const cut = endsMidPair && max > 1 ? max - 1 : max
  return value.slice(0, cut)
}

/**
 * The contract's per-entry warning cap (`contract/src/index.ts` warnings:
 * `maxLength(500)`) — the strict run-report schema refuses ANY over-cap
 * warning whole (HTTP 400), so every producer-side warning line must respect
 * it (see perceptualSkipWarning, boundedWarningLine). One definition: the
 * contract does not export the constant yet, same as INGEST_ITEM_CAPS.
 */
export const WARNING_CAP = 500

/**
 * One bounded warning line composed of a FIXED head, the unbounded middle
 * (typically `String(error)`), and a FIXED tail within WARNING_CAP — the
 * #192 producer-side clamp generalized (issue #130): the tail carries the
 * egress attribution (` [proxy=…]`), so clamping the middle is what keeps
 * the attribution survivable — a whole-line clamp would cut the label off
 * exactly on the nights it matters. The head/tail must be bounded by
 * construction (env-var NAMES, fixed text); the middle absorbs the budget.
 */
export function boundedWarningLine(head: string, middle: string, tail: string): string {
  return (
    head + clampToCodePoint(middle, Math.max(1, WARNING_CAP - head.length - tail.length)) + tail
  )
}

/**
 * The typed-failure evidence line's budget (thermos B1 on #202): the run
 * report's copy is `truncateFailureMessage(String(error))` — and
 * `String(TaggedError)` prefixes the tag, `FetchTransport: ` — so a line
 * composed to the full `WARNING_CAP` loses its last characters in the report,
 * exactly the `proxy=` attribution tail the line exists to carry. Every typed
 * failure line the escalation composes budgets against the cap MINUS the tag
 * prefix, and the (unbounded, Playwright-call-log-shaped) head is clamped
 * FIRST, so note and tail survive `String(error)` on the worst-case night.
 * Priority under the budget: tail (attribution) > note (the escalation
 * outcome) > head (the original failure's own words) — the inverse of
 * `boundedWarningLine`, whose head is bounded by construction.
 */
export const FAILURE_TAG_PREFIX = 'FetchTransport: '
export const FAILURE_LINE_CAP = WARNING_CAP - FAILURE_TAG_PREFIX.length

/** Room reserved for the escalation's own error text when the head runs long. */
const FAILURE_DETAIL_RESERVE = 120

/**
 * One bounded typed-failure evidence line: the original failure's head, the
 * escalation's own note, an optional detail (wrapped in brackets), and the
 * fixed attribution tail — within `FAILURE_LINE_CAP`, so the whole line
 * survives `String(error)`'s tag prefix in front of it. Lives beside
 * `boundedWarningLine` (#203): same clamp-concern family, one budget table.
 */
export function boundedFailureLine(
  head: string,
  note: string,
  detail: string,
  tail: string
): string {
  const headRoom = Math.max(
    1,
    FAILURE_LINE_CAP - tail.length - note.length - FAILURE_DETAIL_RESERVE
  )
  const headLine = clampToCodePoint(head, headRoom)
  // ' (' + ')' wrap the detail; the room check keeps both brackets attachable.
  const detailRoom = FAILURE_LINE_CAP - tail.length - note.length - headLine.length - 4
  const detailLine =
    detail.length > 0 && detailRoom > 0 ? ` (${clampToCodePoint(detail, detailRoom)})` : ''
  return `${headLine}${note}${detailLine}${tail}`
}

function clamp(value: string, max: number): string {
  return value.length > max ? clampToCodePoint(value, max) : value
}

/**
 * A derived key longer than the contract cap is truncated with a stable hash
 * suffix: the identity stays deterministic across runs (never a random id)
 * while two distinct long names cannot collapse onto the same key.
 */
function clampProductKey(key: string): string {
  if (key.length <= INGEST_ITEM_CAPS.productKey) return key
  const suffix = `-${createHash('sha1').update(key).digest('hex').slice(0, 12)}`
  return clampToCodePoint(key, INGEST_ITEM_CAPS.productKey - suffix.length) + suffix
}

/**
 * The review-pair URL cap (issue #142's RC3 emission rider, RumaQ #697's
 * contract): `reviewItemPairSchema` caps itemBrochureUrl/itemSourceUrl and
 * their new entryBrochureUrl/entrySourceUrl twins at `maxLength(500)` — and a
 * report that violates ANY pair field is refused whole (HTTP 400), so one
 * long URL would lose every store's night at publish. Truncate-or-null is
 * therefore a HARD emission requirement, applied where the records are
 * built: absent/nullish stays null (the additive-nullish fields), anything
 * longer is clamped to exactly 500 UTF-16 code units (the unit Valibot
 * measures), on a code-point boundary like every other producer clamp. A
 * truncated URL can break as a link — that is the honest failure mode
 * against losing the whole report; the producer's URLs are R2 object URLs
 * and campaign pages (~225 chars worst case), so the clamp is defense, not
 * a normal path.
 */
export const REVIEW_PAIR_URL_MAX = 500

export function capPairUrl(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null
  return clamp(value, REVIEW_PAIR_URL_MAX)
}

/** Stable, URL-safe product key — port of haqita make_product_key. */
export function makeProductKey(name: string, brand: string | null, unit: string | null): string {
  const slug = (value: string | null) =>
    value
      ?.toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') ?? ''
  return `${slug(name)}--${slug(brand)}--${slug(unit)}`
}

/**
 * The unit strings a product key's last segment can be read back as.
 * `makeProductKey` collapses every non-alphanumeric run to '-', so the plain
 * reading is the segment with '-' → ' '; a digit-hyphen-digit run also gets a
 * decimal reading, because "1-5-l" is "1,5 L" (the slug flattened the comma),
 * while a range keeps its plain form ("450-550gram" → "450 550gram" → the
 * parser's trailing bound, the same reading the raw unit gives). Both readings
 * are only returned when they differ. No segments → no readings.
 */
function keyUnitReadings(productKey: string): string[] {
  const cut = productKey.lastIndexOf('--')
  if (cut < 0) return []
  const segment = productKey.slice(cut + 2)
  const plain = segment.replace(/-/g, ' ')
  const decimal = segment.replace(/(?<=\d)-(?=\d)/g, ',').replace(/-/g, ' ')
  return plain === decimal ? [plain] : [plain, decimal]
}

/**
 * True when the size identity encoded in a matched product key's unit segment
 * is exactly `size` (review A1). The key is the identity ingest writes the
 * tuple under, and the sighting's structured unit can disagree with it inside
 * the gates' tolerance ("900 ml" pairs with the 1 L key at 10%) or be
 * unreadable (#119: "400 s" pairs with a "220-s" key). Sending that tuple
 * would let ingest's first fill persist a size contradicting the key — the
 * 1 L product would then lose its exact-size tier. So a matched-key item
 * carries a size only when the keyed segment parses to the same tuple; on a
 * disagreement the field is omitted (ingest is a no-op), never guessed. The
 * comparison goes through `sizeForPayload` — same parser, same guards — so the
 * two sides are read identically. Item-derived keys (a new/solo entry) have no
 * separate identity to contradict and always emit.
 */
function keyedSizeMatches(productKey: string, size: IngestSize): boolean {
  return keyUnitReadings(productKey).some((reading) => {
    const keyed = sizeForPayload(reading)
    return (
      keyed !== undefined &&
      keyed.quantity === size.quantity &&
      keyed.unit === size.unit &&
      (keyed.packCount ?? 1) === (size.packCount ?? 1)
    )
  })
}

export { parsePeriod }

/**
 * The page-level campaign period (QA-03 of the 2026-11-18 OCR QA, issue
 * #160): the validity window the brochure page prints in its header ("Promo
 * periode 13-19 November 2026", "Berlaku 16-19 NOV 2026") and the OCR model
 * copies onto most of the page's tiles. The header is inside the page image —
 * there is no DOM text to read — so the campaign period is derived per page
 * as the window the page's own tiles agree on: every tile whose period text
 * parses (with the same observation-anchored rules the payload applies) votes
 * for its corrected (from, until) pair, and the pair repeated on at least two
 * tiles wins. A single occurrence is one tile's own window, not a page-level
 * fact — no fallback comes from it.
 *
 * The returned string is the winning tile's RAW period text, so the fallback
 * goes through parsePeriod exactly like tile text (same bound, same strip).
 * A tie keeps the first-encountered text (Map insertion order) —
 * deterministic. Tiles whose period yields nothing inherit the winner in
 * buildPayload; tiles that parsed a date keep their own.
 */
export function deriveCampaignPeriod(
  products: readonly ValidatedProduct[],
  observedDate: string
): string | null {
  const tally = new Map<string, { count: number; raw: string }>()
  for (const product of products) {
    if (!product.period) continue
    const [from, until] = parsePeriod(product.period, { observedDate })
    if (!from && !until) continue
    const key = `${from ?? ''}..${until ?? ''}`
    const seen = tally.get(key)
    if (seen) seen.count += 1
    else tally.set(key, { count: 1, raw: product.period })
  }
  let winner: { count: number; raw: string } | null = null
  for (const candidate of tally.values()) {
    if (candidate.count < 2) continue
    if (winner === null || candidate.count > winner.count) winner = candidate
  }
  return winner?.raw ?? null
}

export interface ImageProducts {
  storeSlug: string
  /**
   * The evidence URL this batch's observations publish — the one URL every
   * item falls back to when it carries no evidence of its own. A live
   * brochure batch names its uploaded R2 object (issue #293,
   * `/api/brochures/{store}/{date}/{file}`); a catalogue batch and a dry-run
   * brochure batch (issue #32) name their source page instead. It is what the
   * outbox line records, so a replay re-emits exactly what the run would have
   * published.
   */
  brochureUrl: string | null
  /**
   * The retailer campaign/listing page the items were extracted from
   * (issue #380): a brochure store's campaign page, a catalog store's
   * listing page — the same string rejectedItems already emit as `source`.
   * Rides the outbox line so a replayed batch keeps it, and lands on the
   * payload items (`sourceUrl`) and the review pairs (`itemSourceUrl`).
   * Legacy outbox lines predate the field and replay as null — no backfill.
   */
  sourceUrl?: string | null
  /**
   * Contract v2 provenance (§4.2): the source page's 1-based position in the
   * store's discovered page list (the OCR batch is one page), and the OCR
   * model that actually read it. Both ride the outbox line so a replay keeps
   * them; catalog batches carry no OCR and leave both null/unset, and legacy
   * outbox lines replay as null (no backfill).
   */
  page?: number | null
  ocrModel?: string | null
  /**
   * Per-item evidence URLs (issue #29), aligned index-for-index with
   * `products`: the `/api/brochures/…` object URL of that item's cropped card
   * screenshot, or null when the capture was skipped/failed (the batch URL
   * below is then the fallback). Only catalogue batches set it — brochure
   * batches share one page image and leave it unset. It rides the outbox line
   * so a replay re-emits the SAME URL without re-uploading.
   */
  itemBrochureUrls?: (string | null)[]
  products: ValidatedProduct[]
  /**
   * ISO scrapedAt of the run that extracted these items. Outbox lines carry
   * it so a cross-day replay keeps the original observed date — the ingest
   * upsert's conflict key includes observed_date, so replaying with the
   * replay day's date would insert duplicate observation rows. Current-run
   * batches leave it unset and buildPayload falls back to the run's
   * scrapedAt; legacy outbox lines without the field do the same.
   */
  scrapedAt?: string
}

/**
 * Build the v2 ingest payload. Promo math (effectiveUnitPrice/promoType) is
 * the ported promo parser; identity fields come from the matcher's outcome
 * for each product — the resolved product key when matched, the item's own
 * key when it founded an entry (matchMethod 'solo': no cross-store identity
 * claim is being made, so its confidence is trivially 1.0). Unit
 * normalization (unitQty/unitQtyUnit/unitPrice, issue #368 phase A) rides
 * the validated item: derived here from the listed price via the pure unit
 * parser, null when not normalizable — never a validation failure.
 *
 * v2 field mapping (§4.2):
 *   - `rawName`/`rawBrand`/`rawUnit` are the source strings verbatim; the
 *     backend derives a provisional canonical identity and never trusts them
 *     as canonical.
 *   - `observedDate` is the UTC date of the run's single `scrapedAt` unless
 *     the batch carries its own extraction timestamp (an outbox replay keeps
 *     the extraction day — the upsert's conflict key includes it).
 *   - `page`/`ocrModel` are the batch's provenance, null when the source
 *     cannot supply them (catalog sources have no OCR).
 * Taxonomy (issue #373): every run passes the classification of each item, so
 * `category` + `taxoVersion` ride as proposals — both null when the item's
 * name has no answer (a backend null-fill proposal, never a canonical write).
 */
export function buildPayload(input: {
  stores: StoreConfig[]
  images: ImageProducts[]
  scrapedAt: string
  /** Matcher outcome per product object (identity-keyed). */
  outcomes?: Map<ValidatedProduct, MatchOutcome>
  /**
   * Classification per product object (identity-keyed). The pipeline always
   * passes it; an absent entry publishes category/taxoVersion as null.
   */
  categories?: Map<ValidatedProduct, { category: string; taxoVersion: string }>
}): IngestPayloadV2 {
  const items: IngestItemV2[] = []
  for (const image of input.images) {
    // Per-batch observed date: replayed batches keep the date of the run
    // that OCR'd them (the upsert conflict key includes observed_date), so
    // a cross-day replay hits the same row instead of inserting duplicates.
    const observedDate = (image.scrapedAt ?? input.scrapedAt).slice(0, 10)
    // QA-02/QA-03 (2026-11-18 OCR QA): the page-level campaign period rides
    // down as the explicit fallback for EVERY tile on this page — a tile
    // whose own promo text yields no period inherits it, and every tile's
    // printed year faces the observation-anchored plausibility bound (the 28
    // Hypermart rows that published a 2020 period under a 2026 header never
    // publish again). The page's raw period text is retained for debugging on
    // the outbox line (this same product list is serialized verbatim into
    // run-<scrapedAt>.jsonl), pipeline-internal only — the publish contract
    // is unchanged.
    const campaignPeriod = deriveCampaignPeriod(image.products, observedDate)
    for (const [index, product] of image.products.entries()) {
      // QA-01 (2026-11-18 OCR QA, issue #160): select the tile's price by the
      // observation date. A tile whose text carries date-qualified price
      // branches (a "PROMO 1 HARI" flash price, dated "HARGA PROMO …" prices)
      // publishes the branch covering `observedDate`; when none covers it
      // publishes the campaign branch price WITH its period attached — never
      // a past/future one-day price under today's date. Branch dates parse
      // through the same period seam as everything else (match/promo.ts).
      // The off-day shape was already rejected at validation; this guard is
      // the payload-level assertion for rows that bypass it (outbox lines
      // staged by older runs replay without re-validation).
      const selection = selectDatedPrice({
        promo: product.promo,
        period: product.period,
        price: product.price,
        observedDate,
      })
      // QA-04 payload assertion: a membership badge on the tile requires the
      // shelf/member pair — a row that printed two prices (shelf + member) and
      // left memberPrice null fails the assertion instead of publishing the
      // member number as the shelf price. Fresh rows never reach here (the
      // validation reject `member_pair_missing` drops them before staging);
      // this is the same replay guard as above.
      if (selection.offDay || membershipPairState(product) === 'pair_missing') continue
      const price = selection.price
      const [validFrom, validUntil] =
        selection.period ??
        parsePeriod(product.period, {
          observedDate,
          campaignPeriod,
        })
      const promo = parsePromo(product.promo, price)
      const outcome = input.outcomes?.get(product)
      // C-3 (2026-11-18 OCR QA, issue #160): unit_qty is the TOTAL quantity
      // the price buys. The canonical parse alone reads the BONUS SLICE of an
      // X+Y pack ("70+5g bag" → 5 g) and a per-pack size on a carton-priced
      // row, so unit_price came out garbage for every such pack; the seam
      // rebases it on the parsed total (or nulls it when none can be parsed
      // confidently — a missing unit price beats a corrupt one). Precedence
      // is field-first, name-fallback (the canonical parser's own): the
      // split is read from the structured unit field when it carries one,
      // and from the name only when the field proves no mass/volume size —
      // so a clean unit-field parse is never replaced by a name-borne token,
      // and the path without a bonus/karton shape stays byte-identical (the
      // canonical parse passes through untouched). The applied split rides
      // the monitoring block (status-only), never the payload contract.
      const { parsed: parsedUnit } = unitTotalOf(product.unit, product.name, product.promo)
      // pipeline #116: the structured unit's identity tuple for ingest's size
      // write. Same parser pair as the index item evidence; undefined when the
      // unit proves no size (the field is then omitted). A MATCHED key is the
      // identity the backend stores the tuple under, so the tuple must agree
      // with the key's unit segment (review A1): a tolerance-tier pair like
      // "900 ml" ↔ "…--1-l" must not make 900 ml the identity of the 1 L
      // product. An item-derived key (solo/new entry) has no separate identity
      // to contradict and always carries its own tuple.
      const size = sizeForPayload(product.unit)
      const matchedKey =
        outcome !== undefined && outcome.matchMethod !== 'solo' ? outcome.productKey : null
      const payloadSize =
        size === undefined || (matchedKey !== null && !keyedSizeMatches(matchedKey, size))
          ? undefined
          : size
      const taxonomy = input.categories?.get(product)
      items.push({
        // The key is derived from the FULL source strings (identity), then
        // clamped for the wire — truncating the inputs first would let two
        // different products share the first N characters of their key.
        productKey: clampProductKey(
          outcome?.productKey ?? makeProductKey(product.name, product.brand, product.unit)
        ),
        // v2 raw fields — the source's own strings, never canonical values,
        // clamped to the contract caps so one bad OCR string cannot fail the
        // whole run (see INGEST_ITEM_CAPS).
        rawName: clamp(product.name, INGEST_ITEM_CAPS.rawName),
        rawBrand: product.brand ? clamp(product.brand, INGEST_ITEM_CAPS.rawBrand) : null,
        rawUnit: product.unit ? clamp(product.unit, INGEST_ITEM_CAPS.rawUnit) : null,
        category: taxonomy?.category ?? null,
        taxoVersion: taxonomy?.taxoVersion ?? null,
        storeSlug: image.storeSlug,
        // QA-01: the observation-selected price (the emitted price, or the
        // date-qualified branch's price when one covers the observation day).
        price,
        // Issue #627 (part 2): the printed member/app price rides the payload
        // additively (null when the tile printed none). `price` stays the
        // shelf price; the backend compares on the lower of the two, so this
        // is measurement data, not a price substitution. A legacy outbox line
        // predates the field and replays as explicit null (the payload
        // convention), never `undefined`.
        memberPrice: product.memberPrice ?? null,
        // Issue #367: the sanitized strikethrough/original price rides the
        // payload additively (null when the source showed none) — measurement
        // data; the backend stores nothing for it yet (phase 2 decision).
        originalPrice: product.originalPrice,
        effectiveUnitPrice: promo.promoType === 'single' ? null : promo.effectiveUnitPrice,
        unitQty: parsedUnit?.qty ?? null,
        unitQtyUnit: parsedUnit?.unit ?? null,
        unitPrice: parsedUnit ? computeUnitPrice(price, parsedUnit) : null,
        // pipeline #116 (contract §4.2): the identity slice of the product's
        // size, so ingest can write `price_products.size_*` on creation or
        // first sight. Sent only when the structured unit proves a tuple that
        // the matched key agrees with — never derived from the name, which
        // would let a name-borne size (Alfamart) contradict its sizeless key
        // (design §2.4). `unitQty` above stays the listed total
        // ("6 x 200 ml" → 1200 ml); this tuple is the per-pack identity
        // (200 ml × 6).
        ...(payloadSize === undefined ? {} : { size: payloadSize }),
        promoType: promo.promoType === 'single' ? null : promo.promoType,
        promoLabel: product.promo
          ? clamp(product.promo.join('; '), INGEST_ITEM_CAPS.promoLabel)
          : null,
        validFrom,
        validUntil,
        observedDate,
        matchMethod: outcome?.matchMethod ?? 'solo',
        matchConfidence: outcome?.matchConfidence ?? 1.0,
        // Issue #293 repoint: brochure-store items reference the R2-backed
        // same-origin object URL. Issue #29: a catalogue item that captured a
        // card crop references ITS crop; an item without evidence (or a
        // legacy batch without the per-item list) keeps the batch URL exactly
        // as before.
        brochureUrl: image.itemBrochureUrls?.[index] ?? image.brochureUrl,
        // Issue #380: the retailer campaign/listing page, distinct from the
        // R2 object URL above so the review card can offer both the page
        // image and the retailer page. Null (not undefined) per the payload
        // convention — explicit nulls for absent values.
        sourceUrl: image.sourceUrl ?? null,
        page: image.page ?? null,
        ocrModel: image.ocrModel ?? null,
      })
    }
  }

  const storeSlugsInUse = new Set(items.map((item) => item.storeSlug))
  return {
    schemaVersion: 2,
    scrapedAt: input.scrapedAt,
    stores: input.stores
      .filter((store) => storeSlugsInUse.has(store.slug))
      .map((store) => ({
        slug: store.slug,
        name: store.name,
        region: store.region,
        website: store.website ?? null,
        // Issue #25 (owner X4): the brand family rides the wire for stores
        // that declare one (lotte-grosir/lotte-mart: 'lotte'); every other
        // store emits explicit null per the payload convention. A browsing
        // key for a future grouping UI — zero gates consume it.
        family: store.family ?? null,
      })),
    items,
  }
}

/**
 * Validate a built payload with the vendored contract before any POST: the
 * strict schema AND the semantic store-declaration rule (`validateIngestV2`,
 * §4.3 — every item's store must be declared; v2 does not skip items). A
 * contract violation is a pipeline bug and must fail the run here, not
 * surface as an ingest rejection (or bad D1 data) in the Worker.
 *
 * `unknown` is the parameter type on purpose: the boundary is untrusted
 * input (including fixtures), and there is no `any` cast anywhere.
 */
export function assertPayloadValid(payload: unknown): asserts payload is IngestPayloadV2 {
  const result = validateIngestV2(payload)
  if (!result.success) {
    throw new Error(
      `Ingest v2 payload failed validation: ${result.issues
        .map((issue) => `${issue.path.map((p) => String(p)).join('.')}: ${issue.message}`)
        .join('; ')}`
    )
  }
}
