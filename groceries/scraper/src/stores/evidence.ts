// Per-item evidence helpers (issue #29) — one implementation of the capture
// policy every catalogue plugin shares: how tightly a page's cards are
// cropped, how a capture's key maps back to a parsed item, and how a shortfall
// is worded on the plugin's warning channel. The capture mechanics themselves
// live in fetch/browser.ts (captureCardShots); this module is the plugin-side
// policy and stays plugin-agnostic so alfamart and hari-hari behave the same.

import {
  DEFAULT_CAPTURE_MAX_BYTES,
  DEFAULT_CAPTURE_MAX_CARDS,
  type CardCapture,
  type CardCaptureOptions,
} from '../fetch/browser.js'
import type { ItemEvidence } from './types.js'

/** The per-crop byte cap a plugin accepts — the upload's bound, one definition. */
export const ITEM_EVIDENCE_MAX_BYTES = DEFAULT_CAPTURE_MAX_BYTES
/** The per-page card cap a plugin asks the browser tier for. */
export const ITEM_EVIDENCE_MAX_CARDS = DEFAULT_CAPTURE_MAX_CARDS

/**
 * The capture spec a catalogue plugin hands `ctx.captureCards`. The bounds
 * are the plugin's own constants, never caller knobs: a page never crops more
 * than ITEM_EVIDENCE_MAX_CARDS cards and a crop never exceeds
 * ITEM_EVIDENCE_MAX_BYTES. `keySelector` is for cards whose identity lives on
 * a descendant anchor (Hari-Hari's tweet card); Alfamart's card IS the
 * product anchor.
 */
export function itemCardCapture(selector: string, keySelector?: string): CardCaptureOptions {
  return {
    selector,
    keySelector,
    keyAttribute: 'href',
    maxCards: ITEM_EVIDENCE_MAX_CARDS,
    maxBytes: ITEM_EVIDENCE_MAX_BYTES,
  }
}

/**
 * The pathname a capture key resolves to (card hrefs arrive absolute or
 * root-relative), or null when the key is not URL-shaped. Plugins compare
 * this against the pathname they parsed from the same anchor, so an absolute
 * href and its root-relative twin match the same item.
 */
export function captureKeyPath(key: string, base: string): string | null {
  try {
    return new URL(key, base).pathname
  } catch {
    return null
  }
}

/**
 * The evidence for one parsed item, found among its page's captures: the
 * first capture whose key matches and whose bytes are within the byte cap.
 * A skipped, keyless, or oversize capture yields null — the item then falls
 * back to the page URL, never to a partial upload.
 */
export function evidenceForCapture(
  captures: readonly CardCapture[] | undefined,
  matches: (key: string) => boolean
): ItemEvidence | null {
  for (const capture of captures ?? []) {
    const key = capture.key
    if (key === null || !capture.bytes || capture.bytes.byteLength === 0) continue
    if (!matches(key)) continue
    if (capture.bytes.byteLength > ITEM_EVIDENCE_MAX_BYTES) continue
    return {
      bytes: capture.bytes,
      contentType: capture.contentType ?? 'image/jpeg',
      // The card's own key travels with its bytes: the upload's object name is
      // derived from it, so two products that share a display name still get
      // their own crop (thermos A1, PR #30).
      key,
    }
  }
  return null
}

/**
 * The one-line shortfall warning for a page's captures, or null when every
 * expected card produced a crop. `expected` is how many items the parse
 * produced; `pageUrl` names the page an operator must look at. Bounded and
 * deterministic: the reasons are tallied, never listed per card.
 */
export function captureShortfallWarning(
  storeName: string,
  pageUrl: string,
  captures: readonly CardCapture[] | undefined,
  expected: number
): string | null {
  if (expected <= 0) return null
  const cards = captures ?? []
  const captured = cards.filter(
    (card) => card.bytes !== undefined && card.bytes.byteLength <= ITEM_EVIDENCE_MAX_BYTES
  ).length
  if (captured >= expected) return null
  const oversize = cards.filter((card) => card.skipped === 'oversize').length
  const failed = cards.filter((card) => card.skipped === 'screenshot-error').length
  // Cards the capture never reached (the per-page cap, a keyless card) show
  // up only in the difference — name that honestly instead of inventing a
  // reason.
  const unreached = Math.max(0, expected - captured - oversize - failed)
  return (
    `${storeName}: captured ${captured}/${expected} item-card crops on ${pageUrl} — ` +
    `${oversize} oversize, ${failed} screenshot error(s), ${unreached} not captured ` +
    '(per-page cap or unreadable card); those items fall back to the page URL'
  )
}

/**
 * The capture note a page-level failure leaves (createBrowserFetcher), worded
 * once so both catalogue plugins warn identically. Null when the capture leg
 * produced cards or was never attempted.
 */
export function captureNoteWarning(
  storeName: string,
  pageUrl: string,
  note: string | undefined
): string | null {
  if (!note) return null
  return (
    `${storeName}: card capture failed on ${pageUrl} (${note}) — ` +
    'items fall back to the page URL'
  )
}
