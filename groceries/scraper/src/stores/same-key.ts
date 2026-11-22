// One sighting per product key per scrape (issue #142) — the post-parse
// resolution policy a catalogue plugin runs over its emitted items. The
// phantom-sighting shapes behind RumaQ #691's review-card noise produce two
// cards that normalize to ONE payload product key (the card name through the
// live key derivation — naming/live-key.ts; these null-brand/unit items
// publish under it): the ingest upsert's (product, source, observed_date)
// conflict key canonicalizes one sighting while the matcher paired the other,
// so the plugin must emit exactly ONE.
//
// The policy, deterministic at every branch:
//   - first sighting of a key wins its slot (page-local until the page's
//     evidence settle converts it to a run index);
//   - equal price: the first sighting stays, the duplicate is counted — a
//     crop-less survivor may adopt the duplicate's own crop (the price
//     agrees, so the deal is identical and the crop's identity was bound to
//     this same product key);
//   - DISAGREEING prices are the grammar defect the #691 pairs proved (a
//     neighbour's price riding a sighting): the LOWEST price (the actual
//     customer-facing promo) wins deterministically wherever it appears, the
//     higher sighting is tombstoned and never published (its crop never
//     rides the survivor — that is the misbind vector), and every conflict
//     rides the typed warning channel with both prices — never silently, and
//     never papered over. Ties break first-sighting.
//
// Crop identity (issue #142 scope 4): one crop identity serves exactly one
// product key per scrape (bindEvidenceIdentity). A conflict drops the
// EVIDENCE (never the price) and warns — the item falls back to the campaign
// URL — so a shared crop file across two product keys becomes impossible at
// parse time.
//
// The resolution is one object per store scrape: the plugin admits each
// card's item into its page list, re-points the slots after each page's
// evidence settle, warns the typed summary once, and filters the tombstoned
// run indices before returning.

import { buildBrandVocabulary } from '../match/gates.js'
import { deriveLiveProductKey } from '../naming/live-key.js'
import { bindEvidenceIdentity } from './evidence.js'
import type { CatalogItem, ItemEvidence } from './types.js'

/** The card facts the resolution keys on — a plugin's card type fits structurally. */
export interface SameKeyCard {
  name: string
  price: number
}

type SameKeySlot = { kind: 'page'; ref: CatalogItem } | { kind: 'run'; index: number }

type SameKeySighting = {
  slot: SameKeySlot
  price: number
  name: string
  hasEvidence: boolean
}

export interface SameKeyResolution {
  /**
   * Resolve one parsed card's item against the sighting already admitted for
   * its product key. Pushes the surviving item into `pageItems`, splices or
   * tombstones the loser, and adopts evidence per the rules above. `evidence`
   * is the card's own crop (null when the capture skipped or was dropped).
   */
  admit(
    item: CatalogItem,
    card: SameKeyCard,
    evidence: ItemEvidence | null,
    pageItems: CatalogItem[]
  ): void
  /**
   * After a page's evidence settle: the settle returns index-aligned items
   * (new objects — the bytes are released), so every sighting still tracked
   * as a page slot becomes a run index for the rest of the scrape.
   */
  remapSettled(pageItems: readonly CatalogItem[], settledBase: number): void
  /** The typed summary — counts plus the bounded per-conflict detail. */
  warnSummary(): void
  /** The run's items without the tombstoned same-key losers. */
  withoutDropped(items: readonly CatalogItem[]): CatalogItem[]
}

export function createSameKeyResolution(input: {
  /** The store's display name for the typed warnings (evidence.ts's convention). */
  storeName: string
  warn: (message: string) => void
  /** The run's item list — run-level slots index into it as pages settle. */
  items: CatalogItem[]
}): SameKeyResolution {
  const { storeName, warn, items } = input
  const slots = new Map<string, SameKeySighting>()
  const droppedRun = new Set<number>()
  let duplicates = 0
  const conflicts: { name: string; kept: number; dropped: number }[] = []
  // Issue #142 scope 4: one crop identity serves exactly one product key per
  // scrape (bindEvidenceIdentity). A conflict drops the EVIDENCE (never the
  // price) and warns — the item falls back to the campaign URL.
  const evidenceIdentities = new Map<string, string>()
  let evidenceIdentityConflicts = 0
  // The grouping key is the card name through the LIVE key derivation (the
  // naming key switch): what a null-brand/unit item publishes when it founds
  // solo. The store's own display name seeds the brand vocabulary — the same
  // source the matcher's per-sweep vocabulary carries — so a card name
  // derives the SAME key here as it does in the matcher (vocabulary
  // consistency, not twin fusion: a store-prefixed card and its bare twin
  // still key apart, since the store word stays in the name segment).
  const cardVocab = buildBrandVocabulary([], [], [storeName])
  const cardProductKey = (name: string): string =>
    deriveLiveProductKey({ rawName: name }, cardVocab)

  const push = (item: CatalogItem, bound: ItemEvidence | null, pageItems: CatalogItem[]) => {
    const published = bound ? { ...item, evidence: bound } : item
    pageItems.push(published)
    return published
  }

  const slotOf = (published: CatalogItem): SameKeySlot => ({ kind: 'page', ref: published })

  return {
    admit(item, card, evidence, pageItems) {
      const productKey = cardProductKey(card.name)
      // A crop binds to exactly the product whose anchor yielded it — an
      // identity already owned by another product key must not serve a second
      // one (the #691 shared-crop-file artifact). The evidence drops; the
      // price data stays.
      let bound: ItemEvidence | null = evidence
      if (
        evidence &&
        bindEvidenceIdentity(evidenceIdentities, evidence.key, productKey) === 'conflict'
      ) {
        bound = null
        evidenceIdentityConflicts += 1
        warn(
          `${storeName}: card crop "${evidence.key}" is already bound to another product ` +
            'key — evidence dropped, the item keeps its page URL ' +
            '(issue #142 crop-to-key binding)'
        )
      }
      const existing = slots.get(productKey)
      if (!existing) {
        const published = push(item, bound, pageItems)
        slots.set(productKey, {
          slot: slotOf(published),
          price: card.price,
          name: card.name,
          hasEvidence: bound !== null,
        })
        return
      }
      if (existing.price === card.price) {
        // The same product at the same deal: the first sighting stays
        // (deterministic), the duplicate is counted. A crop-less survivor may
        // adopt the duplicate's own crop — the price agrees, so the deal is
        // identical and the crop's identity was bound to this same product
        // key above. A settled survivor is copied forward (tombstoned) so its
        // page's shortfall measure and settle are not re-run for it.
        duplicates += 1
        if (!existing.hasEvidence && bound !== null) {
          const base =
            existing.slot.kind === 'page' ? existing.slot.ref : items[existing.slot.index]!
          const adopted: CatalogItem = { ...base, evidence: bound }
          if (existing.slot.kind === 'page') {
            pageItems[pageItems.indexOf(existing.slot.ref)] = adopted
          } else {
            droppedRun.add(existing.slot.index)
            pageItems.push(adopted)
          }
          slots.set(productKey, {
            slot: slotOf(adopted),
            price: existing.price,
            name: existing.name,
            hasEvidence: true,
          })
        }
        return
      }
      // Disagreeing prices for one product key: the grammar defect the #691
      // pairs proved (a neighbour's price riding a sighting). Deterministic
      // winner: the LOWEST price — what the customer actually pays at the
      // campaign; the higher value is by definition not the promo the
      // customer-facing card sells. The winner keeps its OWN item and its OWN
      // crop (the loser's crop never rides it — that is the misbind vector),
      // and the conflict is warned + counted in warnSummary.
      conflicts.push({
        name: card.name,
        kept: Math.min(existing.price, card.price),
        dropped: Math.max(existing.price, card.price),
      })
      if (card.price >= existing.price) return
      if (existing.slot.kind === 'run') droppedRun.add(existing.slot.index)
      else pageItems.splice(pageItems.indexOf(existing.slot.ref), 1)
      const published = push(item, bound, pageItems)
      slots.set(productKey, {
        slot: slotOf(published),
        price: card.price,
        name: card.name,
        hasEvidence: bound !== null,
      })
    },
    remapSettled(pageItems, settledBase) {
      for (const sighting of slots.values()) {
        if (sighting.slot.kind !== 'page') continue
        const at = pageItems.indexOf(sighting.slot.ref)
        sighting.slot = { kind: 'run', index: settledBase + at }
      }
    },
    warnSummary() {
      // The typed same-key summary — the operator's (and the run report's,
      // via the existing per-store warnings) view of the phantom pressure this
      // scrape saw. Zero-count segments are omitted so a clean read never
      // mentions defects it did not see; the per-conflict detail is bounded so
      // a poisoned page cannot flood the journal.
      if (duplicates > 0 || conflicts.length > 0 || evidenceIdentityConflicts > 0) {
        const parts: string[] = []
        if (duplicates > 0) parts.push(`${duplicates} duplicate sighting(s) deduped`)
        if (conflicts.length > 0) {
          parts.push(`${conflicts.length} price conflict(s) resolved to the lowest price`)
        }
        if (evidenceIdentityConflicts > 0) {
          parts.push(`${evidenceIdentityConflicts} crop(s) unbound from a second product key`)
        }
        warn(`${storeName} same-key resolution: ${parts.join(', ')} (issue #142)`)
        for (const conflict of conflicts.slice(0, 5)) {
          warn(
            `${storeName} same-key resolution: "${conflict.name}" sighted at ${conflict.dropped} ` +
              `and ${conflict.kept} in one scrape — kept ${conflict.kept} (lowest, the ` +
              'customer-facing promo); the higher sighting is a card-grammar defect ' +
              '(issue #142)'
          )
        }
        if (conflicts.length > 5) {
          warn(
            `${storeName} same-key resolution: +${conflicts.length - 5} more price ` +
              'conflict(s) resolved to the lowest price (issue #142)'
          )
        }
      }
    },
    withoutDropped(runItems) {
      // A same-key loser settled on an earlier page is tombstoned, never
      // published — the deterministic survivor is the one sighting that
      // leaves the plugin.
      return runItems.filter((_, index) => !droppedRun.has(index))
    },
  }
}
