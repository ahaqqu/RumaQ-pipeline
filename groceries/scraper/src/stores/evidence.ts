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
 * One page's captures indexed by the identity each key resolves to — the one
 * implementation of "which crop belongs to which parsed item". Each caller
 * supplies the resolver that fits its own key shape (Alfamart resolves the
 * `/p/` pathname of an href, Hari-Hari the status id inside a tweet link), so
 * the scan, the byte cap and the first-wins rule exist once instead of per
 * plugin.
 *
 * A capture is indexed only when it carries bytes within the byte cap, a
 * readable key, and an identity the resolver recognises. Skipped (oversize,
 * screenshot-error) and keyless captures leave their item unindexed, so the
 * item falls back to the page URL — never to a partial upload. First capture
 * for an identity wins (the live page ships some cards more than once).
 */
export function indexCaptures<K>(
  captures: readonly CardCapture[] | undefined,
  resolve: (key: string) => K | null
): Map<K, ItemEvidence> {
  const index = new Map<K, ItemEvidence>()
  for (const capture of captures ?? []) {
    const key = capture.key
    if (key === null || !capture.bytes || capture.bytes.byteLength === 0) continue
    // Defense in depth: the capture loop already skips an oversize crop, and
    // the upload boundary refuses one — a plugin never hands the pipeline
    // bytes it would have to refuse.
    if (capture.bytes.byteLength > ITEM_EVIDENCE_MAX_BYTES) continue
    const identity = resolve(key)
    if (identity === null || index.has(identity)) continue
    index.set(identity, {
      bytes: capture.bytes,
      contentType: capture.contentType ?? 'image/jpeg',
      // The card's own key travels with its bytes: the upload's object name is
      // derived from it, so two products that share a display name still get
      // their own crop (thermos A1, PR #30).
      key,
    })
  }
  return index
}

/**
 * How many of a page's parsed items actually carry a crop. This is the honest
 * "captured" measure (thermos A2, PR #30): counting raw capture bytes let a
 * card that never mapped to an item mask the shortfall of one that did, and a
 * capture can map to nothing at all — the capture selector is deliberately
 * broader than the parse grammar (`a[href^="/p/"]` also matches a `/p/` link
 * with no numeric id).
 */
export function capturedItemCount(items: readonly { evidence?: ItemEvidence | null }[]): number {
  return items.filter((item) => item.evidence).length
}

/**
 * The one-line shortfall warning for a page's captures, or null when every
 * parsed item got a crop. `pageUrl` names the page an operator must look at.
 * Bounded and deterministic: the reasons are tallied from the capture side,
 * never listed per card, and the item count is the item side's truth — the
 * two can differ, and the wording says so rather than reconciling them into a
 * number that means nothing.
 */
export function captureShortfallWarning(
  storeName: string,
  pageUrl: string,
  items: readonly { evidence?: ItemEvidence | null }[],
  captures: readonly CardCapture[] | undefined
): string | null {
  const expected = items.length
  if (expected === 0) return null
  const captured = capturedItemCount(items)
  if (captured >= expected) return null
  const cards = captures ?? []
  const oversize = cards.filter((card) => card.skipped === 'oversize').length
  const failed = cards.filter((card) => card.skipped === 'screenshot-error').length
  return (
    `${storeName}: captured ${captured}/${expected} item-card crops on ${pageUrl} — ` +
    `${oversize} oversize, ${failed} screenshot error(s), ${expected - captured} item(s) ` +
    'without a crop (per-page cap or unreadable card); those items fall back to the page URL'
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
