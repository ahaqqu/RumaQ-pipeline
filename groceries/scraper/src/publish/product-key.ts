// The product-key module: the key builder and every primitive that reads a
// key back. `makeProductKey` is the ONLY key builder (the naming spec, §4
// rule D1: "extend, do not replace" — the `name--brand--unit` slug shape is
// load-bearing in `keyedAsSized`, `keyUnitReadings`, `keyedSizeMatches` and
// the backend's opaque-frozen-key treatment), `clampProductKey` caps it for
// the wire, and the two keyed-unit readers are the #116 keyed-size authority.
//
// This module exists so both consumers of the key machinery — the payload
// builder (publish/payload.ts) and the naming normalizer (naming/normalize.ts,
// whose D1 composes `makeProductKey` over the derived segments) — import ONE
// definition instead of mirrored copies (issue #207: the normalizer phase
// carried formula-level mirrors of the private payload helpers; the migration
// phase collapses them). publish/payload.ts re-exports everything here, so
// the scraper-side import point is unchanged.

import { createHash } from 'node:crypto'

import type { IngestSize } from '@rumaq/contract'

import { sizeForPayload } from '../match/normalize.js'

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

/** Stable, URL-safe product key — port of haqita make_product_key. */
export function makeProductKey(name: string, brand: string | null, unit: string | null): string {
  return `${slugKeySegment(name)}--${slugKeySegment(brand)}--${slugKeySegment(unit)}`
}

/**
 * The one key slug: lowercase, trim, every non-alphanumeric run to a single
 * `-`, edge dashes trimmed; null/absent collapses to the empty segment.
 * Exported because the naming normalizer slugs its derived keyed-unit segment
 * with the SAME rule before composing the key (D2) — one slug, no mirror.
 */
export function slugKeySegment(value: string | null | undefined): string {
  return (
    value
      ?.toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') ?? ''
  )
}

/**
 * A derived key longer than the contract cap is truncated with a stable hash
 * suffix: the identity stays deterministic across runs (never a random id)
 * while two distinct long names cannot collapse onto the same key.
 */
export function clampProductKey(key: string): string {
  if (key.length <= INGEST_ITEM_CAPS.productKey) return key
  const suffix = `-${createHash('sha1').update(key).digest('hex').slice(0, 12)}`
  return clampToCodePoint(key, INGEST_ITEM_CAPS.productKey - suffix.length) + suffix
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
export function keyUnitReadings(productKey: string): string[] {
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
export function keyedSizeMatches(productKey: string, size: IngestSize): boolean {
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
