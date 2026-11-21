// Lotte Grosir Promosi (www.lottemart.co.id/promosi, issue #204) — the
// re-sourced LOTTE grosir store after order.lottemart.co.id died (#198: the
// domain 301s to corporate; the encrypted server-action ladder is history).
//
// SUPersedes provenance: this slug replaces `lotte-grosir` (the order-site
// wholesale price list, decommissioned 2026-11-19). It stays DORMANT-AS-IS
// (never deleted, never re-pointed) so the dead machinery's history —
// fixtures, check-lotte-order.ts, the AES ladder — stays readable; the old
// snapshots end at their last good publish. The price BASIS differs (owner
// caveat on #198/#204): this source is the Wholesale/Grosir PROMO BROCHURE
// program — retail promo prices printed in grosir units — not the old
// first-party wholesale ordering price list.
//
// Shape (the #204 scoping note + prototype): a PDF-TEXT catalog store —
// yogya-style hub enumeration over plain fetchHtml, but the leaf downloads
// each edition's orig.pdf and parses its embedded TEXT LAYER (InDesign
// output: exact digits, no OCR — deliberately NOT the BrochurePage/OCR
// pipeline, and not the /detailkatalog webp carousel, which demonstrably
// renders 1 of 8 pages). The pure coordinate binder (util/lotte-catalog.ts,
// promoted from the #208 prototype) reconstructs the promo-card grid from
// positioned tokens; this plugin maps the bound cells onto CatalogItem.
//
// Hub grammar (probed 2026-11-21, all fields in the initial server-rendered
// HTML — no JS shell; Imperva Incapsula fronts the host but served every
// plain curl 200):
//   div#promosi-lottegrosir — the site's own grosir section (the format
//     filter tab targets it; the mart editions live in a sibling section and
//     are OUT OF SCOPE — this store is grosir; one shared card, "SBS SUPER
//     BRAND SALE", appears in both sections and is enumerated once from the
//     grosir section)
//   per card: cover img[alt] = title; a span "Periode" + dated-range sibling;
//     a span "Lokasi" + kota list; one anchor to /detailkatalog/{slug}
//     (the human viewer — every item's pageUrl/evidence); one anchor to
//     /media/{mediaId}/{hash}/orig.pdf (the complete artifact)
//
// Edition checkpoint (StoreCheckpoint, issue #204): keyed by the URL's
// mediaId, recording the exact orig.pdf URL (the {hash} path segment is the
// site's content version), the bytes MD5, and the printed EDISI footer
// number (observability). A nightly re-fetches ONLY editions whose URL is
// new or changed — the biweekly "Solusi Belanja" rotation means most nights
// fetch one hub GET and zero PDFs. The blob is committed per run through
// FetchContext.storeCheckpoint, persisted by the pipeline only after the
// run's outbox batches are appended (append-before-remember).
//
// Row mapping (the #204 checklist decisions):
//   - S2 BELI ladders: `price` = the BELI-1/base amount (option (a) — never
//     the quantity-gated headline); each tier amount rides `promoLabels`
//     ("BELI 12: Rp18.000/pc"); per-tier UNITS that differ (S2b, a /karton
//     tier on a /pc item) are typed rejects (`lotte_mixed_unit_tier`) — they
//     would corrupt unit normalization.
//   - S5 member cards: CELL-level inference (checklist (b)) — the card is a
//     member card iff ANY of its price runs carries the NON/MEMBER badge;
//     `price` = the badge-carrying amount (the badge prints on the
//     non-member line), `memberPrice` = the other amount when strictly
//     lower — regardless of which line the badge physically sits on. A badge
//     detached from both amounts (the failure mode the review flagged:
//     decorative Point-SPECIAL-PRICE art, a missed stitch) falls to the
//     base-kind amount as the shelf price, so the member price can never
//     silently become `price`.
//   - S6 HARGA MULAI: typed reject (`lotte_harga_mulai`) — a series
//     qualifier on multi-variant cards, never a flat price (QA-09
//     adjudication; structured representation deferred to RumaQ #717).
//   - S7 multi-buy (/2 produk): typed reject (`lotte_multi_buy`) — the unit
//     is not a real unit.
//   - S8 /100 g: PUBLISH — verified against the unit grammar: unit '100 g'
//     parses to {qty: 100, unit: 'g'} (units/parse.ts) so unitPrice derives
//     the honest per-kg figure; no fractional-unit reject needed.
//   - S1/S3/S4 plain promos: `price` = the emphasized offer,
//     `originalPrice` = the struck reference when it differs.
//   - Units ride the existing unit grammar: '/pc'→'pc', '/karton'→'karton
//     isi 24 pcs' (the pack chip composition — karton-isi handling in
//     publish/unit-total.ts), '/100 g'→'100 g'. A karton price with NO pack
//     chip gains the promoLabel 'harga per karton' so the bulk-basis guard
//     (unit-total.ts rule 3) nulls unit_qty instead of publishing a corrupt
//     per-gram figure on a carton price.
//   - Region/city exception footnotes (S5b/S9: "Luar JABOTABEK-Karawang :
//     Rp77.900/pak", "Member Medan : Rp18.800/pc") are binder-detected notes
//     — warned, never priced.
//   - Low-confidence bindings (block matched but >200pt away) are typed
//     rejects (`lotte_low_confidence`) — a price bound 200pt from its name is
//     almost certainly a misbind.
//
// Evidence: pageUrl = the /detailkatalog/{slug} viewer (human-checkable,
// includes periode/lokasi); NO uploadEvidence (plain tier, URL-only
// evidence — the Tip Top / dead-lotte-grosir precedent). Fetch strategy:
// plain HTTP only — no browser tier, no server actions.

import * as cheerio from 'cheerio'
import { Effect } from 'effect'

import type { StoreConfig } from '../config.js'
import { sniffSentinelChallengeVerdict } from '../fetch/challenge.js'
import {
  AntiBotChallenge,
  MaxPagesExceeded,
  ScrapeStructureError,
  type FetchError,
} from '../fetch/errors.js'
import { md5Hash } from '../fetch/state.js'
import { parseCatalogPage, type CatalogCell, type CatalogToken } from '../util/lotte-catalog.js'
import { extractPdfText } from '../util/pdf-text.js'
import type { CatalogItem, CatalogStorePlugin, FetchContext } from './types.js'

export const HUB_URL = 'https://www.lottemart.co.id/promosi'

// Scraped anchors are external input: only the retailer's own host is
// followed for the leaf downloads, and only its own URL grammars are read.
const LOTTE_HOST_SUFFIX = 'lottemart.co.id'
const DETAIL_PATH = '/detailkatalog/'
/** orig.pdf URL grammar: /media/{mediaId}/{hash}/orig.pdf — mediaId is the checkpoint key. */
const ORIG_PDF_RE = /^\/media\/(\d+)\/[0-9a-f]+\/orig\.pdf$/

export function isAllowedLotteUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase()
    return host === LOTTE_HOST_SUFFIX || host.endsWith(`.${LOTTE_HOST_SUFFIX}`)
  } catch {
    return false
  }
}

export function isDetailCatalogUrl(url: string): boolean {
  try {
    const parsed = new URL(url)
    return (
      (parsed.hostname.toLowerCase().endsWith(`.${LOTTE_HOST_SUFFIX}`) ||
        parsed.hostname.toLowerCase() === LOTTE_HOST_SUFFIX) &&
      parsed.pathname.startsWith(DETAIL_PATH)
    )
  } catch {
    return false
  }
}

/** The mediaId an orig.pdf URL carries, or null when the URL is off-grammar. */
export function origPdfMediaId(url: string): string | null {
  try {
    const match = ORIG_PDF_RE.exec(new URL(url).pathname)
    return match ? match[1]! : null
  } catch {
    return null
  }
}

/** The {slug} of a /detailkatalog/{slug} viewer URL, or null when off-grammar. */
export function detailSlug(url: string): string | null {
  try {
    const pathname = new URL(url).pathname
    if (!pathname.startsWith(DETAIL_PATH)) return null
    const slug = pathname.slice(DETAIL_PATH.length)
    return /^[a-z0-9-]+$/.test(slug) ? slug : null
  } catch {
    return null
  }
}

/** One dated catalog card from the hub's grosir section. */
export interface PromosiCard {
  /** Cover image alt text — the edition title as printed. */
  title: string
  /** The Periode range, verbatim ("17 November 2026 - 30 November 2026"). */
  periode: string | null
  /** The Lokasi kota list, verbatim ("Kota Serang" / "Semua toko"). */
  lokasi: string | null
  /** The /detailkatalog/{slug} viewer URL — the item pageUrl. */
  detailUrl: string
  /** The /media/{mediaId}/{hash}/orig.pdf download URL. */
  pdfUrl: string
  /** The mediaId segment of the PDF URL — the edition checkpoint key. */
  mediaId: string
}

/** The edition id: the /detailkatalog slug of the card's viewer URL. */
function editionSlug(card: PromosiCard): string {
  return detailSlug(card.detailUrl) ?? card.mediaId
}

export interface ParsedPromosiHub {
  cards: PromosiCard[]
  /** Cards dropped for missing the PDF anchor (template anomalies), by title. */
  skipped: string[]
}

/**
 * The grosir catalog cards from the hub's #promosi-lottegrosir section, in
 * DOM order. Anchored on the site's own structures: the section id (the
 * format-filter tab's target), the Periode/Lokasi label spans, and the two
 * URL grammars (/detailkatalog/{slug}, /media/{id}/{hash}/orig.pdf). Cards
 * missing the orig.pdf anchor are dropped and reported — never half-parsed.
 */
export function parsePromosiCards(html: string): ParsedPromosiHub {
  const $ = cheerio.load(html)
  const section = $('#promosi-lottegrosir')
  const cards: PromosiCard[] = []
  const skipped: string[] = []
  // The labeled-value reader for one card ("Periode"/"Lokasi" span +
  // sibling value element): label TEXT is the anchor, not a class name.
  const labeledValue = (card: ReturnType<typeof $>, label: string): string | null => {
    for (const element of card.find('span').toArray()) {
      const span = $(element)
      if (span.text().trim() !== label) continue
      const siblingText = span.next().text().replace(/\s+/g, ' ').trim()
      if (siblingText.length === 0) continue
      return siblingText
    }
    return null
  }
  section.find('.card').each((_, element) => {
    const card = $(element)
    const title = (card.find('img').first().attr('alt') ?? '').trim()
    let detailUrl: string | null = null
    let pdfUrl: string | null = null
    card.find('a').each((_, anchor) => {
      const raw = $(anchor).attr('data-src') ?? $(anchor).attr('href')
      if (!raw) return
      try {
        const resolved = new URL(raw, HUB_URL)
        const url = resolved.toString()
        if (!isAllowedLotteUrl(url)) return
        if (detailUrl === null && isDetailCatalogUrl(url)) detailUrl = url
        if (pdfUrl === null && origPdfMediaId(url) !== null) pdfUrl = url
      } catch {
        return
      }
    })
    if (title.length === 0 || detailUrl === null || pdfUrl === null) {
      if (title.length > 0) skipped.push(title)
      return
    }
    cards.push({
      title,
      periode: labeledValue(card, 'Periode'),
      lokasi: labeledValue(card, 'Lokasi'),
      detailUrl: detailUrl!,
      pdfUrl: pdfUrl!,
      mediaId: origPdfMediaId(pdfUrl)!,
    })
  })
  return { cards, skipped }
}

/**
 * The printed EDISI footer number ("EDISI 24") from one page's tokens — best
 * effort. Two printed shapes, both read: the merged single token
 * ("EDISI 24" — pdfjs's space-insertion), and the real editions' split pair
 * ("EDISI" and the number as separate tokens on the footer band, category
 * text interleaved in the emit order — jabodetabek p1: EDISI@y33.4x8.4 and
 * 24@y29.8x31.4), matched by line band (Δy ≤ 4pt) and x-adjacency (≤40pt).
 */
export function extractEdisi(tokens: CatalogToken[]): number | null {
  const edisi = tokens.find((t) => /^EDISI\b/i.test(t.str.trim()))
  if (edisi === undefined) {
    const joined = tokens.map((t) => t.str).join(' ')
    const match = /EDISI\s*[:#]?\s*(\d{1,3})\b/i.exec(joined)
    return match ? Number(match[1]) : null
  }
  // The merged shape: pdfjs's space insertion made "EDISI 24" ONE token.
  const own = /^EDISI\b[\s:#]*(\d{1,3})\b/i.exec(edisi.str.trim())
  if (own !== null) return Number(own[1])
  const end = edisi.x + edisi.width
  let best: { n: number; gap: number } | null = null
  for (const t of tokens) {
    if (t === edisi) continue
    if (Math.abs(t.y - edisi.y) > 4) continue
    const digits = /^(\d{1,3})$/.exec(t.str.trim())
    if (digits === null) continue
    const gap = Math.max(t.x - end, edisi.x - (t.x + t.width))
    if (gap > 40) continue
    if (best === null || gap < best.gap) best = { n: Number(digits[1]), gap }
  }
  return best?.n ?? null
}

// ---- checkpoint blob (plugin-owned shape; pipeline owns the file) ----

export interface LotteEditionRecord {
  /** The /detailkatalog slug — the human edition id. */
  slug: string
  /** The exact orig.pdf URL (mediaId + content hash path segments). */
  url: string
  /** MD5 of the parsed bytes — detects a same-URL content rotation. */
  md5: string
  /** The printed EDISI footer number, null when the page carried none. */
  edisi: number | null
  title: string
  periode: string | null
  /** ISO time the edition was parsed. */
  at: string
}

export interface LotteCatalogCheckpoint {
  /** Keyed by the orig.pdf URL's mediaId. */
  editions: Record<string, LotteEditionRecord>
}

export const EMPTY_LOTTE_CHECKPOINT: LotteCatalogCheckpoint = { editions: {} }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Validate a loaded checkpoint blob. Junk (wrong shape, wrong field types)
 * yields null — the caller starts from EMPTY_LOTTE_CHECKPOINT and re-derives
 * everything (a broken checkpoint costs a re-fetch, never a wrong publish).
 */
export function parseLotteCatalogCheckpoint(raw: unknown): LotteCatalogCheckpoint | null {
  if (!isRecord(raw) || !isRecord(raw.editions)) return null
  const editions: Record<string, LotteEditionRecord> = {}
  for (const [key, value] of Object.entries(raw.editions)) {
    if (!isRecord(value)) return null
    const { slug, url, md5, edisi, title, periode, at } = value
    if (
      typeof slug !== 'string' ||
      typeof url !== 'string' ||
      typeof md5 !== 'string' ||
      typeof title !== 'string' ||
      (typeof periode !== 'string' && periode !== null) ||
      typeof at !== 'string' ||
      (typeof edisi !== 'number' && edisi !== null)
    ) {
      return null
    }
    editions[key] = { slug, url, md5, edisi, title, periode, at }
  }
  return { editions }
}

// ---- cell → CatalogItem mapping ----

/** Bulk containers the pack-size chip composes into an "isi" unit for. */
const BULK_UNIT_WORDS = new Set(['karton', 'jerigen', 'pail', 'zak', 'banded'])

/** Typed reject reasons this store records through FetchContext.recordReject. */
export const LOTTE_REJECT_HARGA_MULAI = 'lotte_harga_mulai'
export const LOTTE_REJECT_MULTI_BUY = 'lotte_multi_buy'
export const LOTTE_REJECT_MIXED_UNIT_TIER = 'lotte_mixed_unit_tier'
export const LOTTE_REJECT_TIER_LADDER = 'lotte_beli_ladder'
export const LOTTE_REJECT_LOW_CONFIDENCE = 'lotte_low_confidence'

const formatIdr = (amount: number): string => amount.toLocaleString('id-ID')

export interface CellMapping {
  /** The mapped item, null when the cell is rejected or price-less. */
  item: CatalogItem | null
  /** Typed reject reason for the WHOLE cell, when rejected. */
  rejectReason: string | null
  /**
   * Observability warnings for mapped rows on unobserved shapes (the #209
   * thermos folds B1/B3/C1): the member grammar's QA-04 rationale assumes
   * the badge rides the non-member line and the pair is complete — a layout
   * drift must warn, never corrupt silently. Fixed strings plus a truncated
   * card name; the plugin bounds the composed line.
   */
  warnings: string[]
}

/** The printed unit word for a price point's unit token ('/karton' → 'karton'). */
function unitWord(unit: string | null): string | null {
  if (unit === null) return null
  return unit.replace(/^\//, '').trim() || null
}

/**
 * One bound promo card → one CatalogItem (or one typed reject). The #204
 * checklist's shape table drives the dispatch; every ambiguity the binder
 * surfaced (same-size ties, >1 amount per run) already rode the page
 * warnings — this mapping never guesses a price basis.
 */
export function mapCatalogCell(
  cell: CatalogCell,
  context: { pageUrl: string; period: string | null }
): CellMapping {
  if (cell.prices.length === 0) return { item: null, rejectReason: null, warnings: [] }
  const namePrefix = `card "${cell.name.slice(0, 60)}"`

  // S6 — HARGA MULAI: a series qualifier over a multi-variant card; the
  // from-price cannot be a flat `price` (checklist item (a), PICKED).
  if (cell.prices.some((p) => p.hargaMulai)) {
    return { item: null, rejectReason: LOTTE_REJECT_HARGA_MULAI, warnings: [] }
  }
  // S7 — multi-buy: "/2 produk" is a bundle mechanic, not a unit.
  if (cell.prices.some((p) => p.multiBuy || (p.unit !== null && /^\/\d+\s+produk/.test(p.unit)))) {
    return { item: null, rejectReason: LOTTE_REJECT_MULTI_BUY, warnings: [] }
  }

  const tiers = cell.prices.filter((p) => p.beliQty !== null && p.beliQty !== 1)
  const beliOne = cell.prices.find((p) => p.beliQty === 1)
  // S5 member signal, computed before the shape dispatch — the ladder branch
  // must warn when a member amount rides a cell it will not publish (C1).
  const isMemberCell = cell.memberMarker || cell.prices.some((p) => p.memberBadge)
  // S2b — a ladder whose tiers print DIFFERENT units (a /karton tier on a
  // /pc item) would corrupt unit normalization: typed reject.
  const ladderUnits = new Set(
    cell.prices.filter((p) => p.beliQty !== null).map((p) => p.unit ?? '')
  )
  if (ladderUnits.size > 1) {
    return { item: null, rejectReason: LOTTE_REJECT_MIXED_UNIT_TIER, warnings: [] }
  }

  let pricePoint = cell.prices[0]!
  const promoLabels: string[] = []
  const warnings: string[] = []
  let originalPrice: number | null = null
  let memberPrice: number | null = null

  if (tiers.length > 0 || beliOne !== undefined) {
    // S2 — BELI ladder: `price` is the BELI-1/base amount (option (a)),
    // each higher tier rides promoLabels. The base is the BELI-1 chip's
    // amount, or the chip-less reference line (SAJIKU: a struck regular
    // price above a "BELI 12" offer). A cell printing ONLY tier prices
    // (every price carries a BELI qty > 1) has no honest flat price: typed
    // reject — publishing the smallest tier would still be a
    // quantity-gated price wearing a flat-price shape.
    const base =
      beliOne ??
      cell.prices.find((p) => p.beliQty === null && p.kind === 'base') ??
      cell.prices.find((p) => p.beliQty === null)
    if (tiers.length > 0 && base === undefined) {
      return { item: null, rejectReason: LOTTE_REJECT_TIER_LADDER, warnings: [] }
    }
    if (base !== undefined) pricePoint = base
    for (const tier of tiers) {
      promoLabels.push(`BELI ${tier.beliQty}: Rp${formatIdr(tier.amount)}${tier.unit ?? ''}`)
    }
    // Thermos fold C1 on #209 (unobserved shape): a member card whose cell
    // also carries BELI chips rides THIS branch, which publishes no
    // memberPrice — the member amount drops silently. Warn so a future
    // layout mixing the grammars is observable, never silent.
    if (isMemberCell) {
      warnings.push(
        `${namePrefix}: member prices ride a BELI ladder cell — ` +
          'no memberPrice is published for this card (unobserved shape, warned not silent)'
      )
    }
  } else if (isMemberCell) {
    // S5 — member card: CELL-level inference (checklist item (b)). The cell
    // is a member card iff ANY of its price runs carries the NON/MEMBER
    // badge OR the binder marked a detached badge (`memberMarker` —
    // decorative art, a missed stitch). The badge-carrying amount is the
    // shelf price (the badge prints on the non-member line) and the member
    // price is the LOWEST other amount (fold B2: a three-price cell can
    // carry a struck reference besides the pair — the first "other" is not
    // necessarily the member amount; member prices are discounts, so the
    // minimum is the member price by the grammar's own semantics) — when
    // strictly lower, per contract #627. A badge detached from BOTH amounts
    // falls to the HIGHEST amount, so the member price can never silently
    // become `price` (the QA-04/QA-07 overstated-discount shape).
    const badgePrice = cell.prices.find((p) => p.memberBadge)
    const maxAmount = Math.max(...cell.prices.map((p) => p.amount))
    pricePoint =
      badgePrice ?? cell.prices.reduce((a, b) => (b.amount > a.amount ? b : a), pricePoint)
    const others = cell.prices.filter((p) => p !== pricePoint)
    const other =
      others.length > 0 ? others.reduce((a, b) => (b.amount < a.amount ? b : a)) : undefined
    if (other && other.amount < pricePoint.amount) memberPrice = other.amount
    // Fold B1: the observed grammar prints the badge on the NON-member
    // (shelf) line. When a badge attaches to the member line, the member
    // amount publishes as the shelf price and the real shelf amount drops
    // silently — the QA-04 rationale breaks. Fail-observant, not fail-closed.
    if (badgePrice !== undefined && badgePrice.amount !== maxAmount) {
      warnings.push(
        `${namePrefix}: member badge on the non-maximum amount — ` +
          'the member price may be publishing as the shelf price (checklist-(b) QA-04 rationale)'
      )
    }
    // Fold B3: a badge with a LONE price maps the member amount into `price`
    // (the contract's sanctioned member-only representation) — but the OCR
    // path flags the identical shape (memberOnlyFlagged); the catalog path
    // must not stay silent.
    if (cell.prices.length === 1) {
      warnings.push(
        `${namePrefix}: member badge with a lone price — publishing the member ` +
          'amount as the shelf price (member-only representation)'
      )
    }
  } else {
    // S1/S3/S4/S8 — plain promo (or a single printed price): the
    // emphasized offer is the price, the small struck reference (when it
    // differs) is originalPrice.
    const offer = cell.prices.find((p) => p.kind === 'offer') ?? pricePoint
    pricePoint = offer
    const reference = cell.prices.find((p) => p !== offer)
    if (reference && reference.amount !== offer.amount) originalPrice = reference.amount
  }

  // Binding quality: a price bound to a name block >200pt away (the binder's
  // BIND_WINDOW report) is almost certainly a misbind — fail loud.
  if (cell.confidence === 'low') {
    return { item: null, rejectReason: LOTTE_REJECT_LOW_CONFIDENCE, warnings }
  }

  const amount = pricePoint.amount
  if (!Number.isFinite(amount) || amount <= 0) {
    return { item: null, rejectReason: 'lotte_price_invalid', warnings }
  }

  // Unit composition — the printed unit word rides the existing unit
  // grammar. A pack chip composes the isi-karton shape for bulk containers;
  // a karton price with NO chip gains the bulk-basis guard label so
  // unit-total.ts nulls unit_qty instead of publishing a per-gram figure on
  // a carton price.
  const printedUnit = unitWord(pricePoint.unit)
  let unit = printedUnit
  if (printedUnit !== null && cell.packSize !== null && BULK_UNIT_WORDS.has(printedUnit)) {
    const chip = cell.packSize
    unit = /^(pcs?|g|ml)$/i.test(chip.unit)
      ? `${printedUnit} isi ${chip.qty} ${chip.unit}`
      : `${printedUnit} isi ${chip.qty}`
  }
  const kartonWithoutChip = printedUnit === 'karton' && cell.packSize === null

  const name = [cell.name, ...cell.sharedNames].join(' / ').trim()
  const labels = [...promoLabels]
  if (kartonWithoutChip) labels.push('harga per karton')

  return {
    item: {
      name,
      brand: null,
      unit,
      price: amount,
      memberPrice,
      originalPrice,
      promoLabels: labels.length > 0 ? labels : null,
      period: context.period,
      pageUrl: context.pageUrl,
    },
    rejectReason: null,
    warnings,
  }
}

// ---- the plugin ----

export function createLotteGrosirPromosiPlugin(config: StoreConfig): CatalogStorePlugin {
  return {
    config,
    listItems(ctx: FetchContext): Effect.Effect<CatalogItem[], FetchError> {
      return Effect.gen(function* () {
        const hub = yield* ctx.fetchHtml(HUB_URL)
        const { cards, skipped } = parsePromosiCards(hub)
        if (cards.length === 0) {
          // A 200 challenge interstitial parses as "valid" HTML with zero
          // cards (the yogya #417 shape) — the sentinel sniff names the
          // challenge instead of wearing the structure verdict.
          const verdict = sniffSentinelChallengeVerdict(
            hub,
            'Lotte /promosi hub',
            'grosir catalog cards'
          )
          if (verdict !== null) {
            return yield* new AntiBotChallenge({ url: HUB_URL, message: verdict.message })
          }
          return yield* new ScrapeStructureError({
            url: HUB_URL,
            message:
              'Lotte /promosi hub showed 0 grosir catalog cards in #promosi-lottegrosir — ' +
              'the site structure changed (issue #204 sentinel: never a silent zero)',
          })
        }
        if (skipped.length > 0) {
          ctx.warn(
            `Lotte /promosi hub: ${skipped.length} card(s) without an orig.pdf anchor skipped: ` +
              `${skipped.slice(0, 3).join(', ')}${skipped.length > 3 ? ', …' : ''}`
          )
        }

        const loaded = ctx.storeCheckpoint ? yield* ctx.storeCheckpoint.load() : null
        const checkpoint = parseLotteCatalogCheckpoint(loaded) ?? EMPTY_LOTTE_CHECKPOINT

        // Novelty: an edition is NEW when its mediaId is unseen or its URL
        // (mediaId + content-hash path) changed — the hub alone decides, no
        // download needed. Known editions are skipped entirely.
        const newCards = cards.filter((card) => {
          const known = checkpoint.editions[card.mediaId]
          return known === undefined || known.url !== card.pdfUrl
        })
        if (newCards.length === 0) return [] // steady state: nothing new since the checkpoint

        if (newCards.length > config.maxPages) {
          return yield* new MaxPagesExceeded({
            url: HUB_URL,
            message:
              `lotte-grosir-promosi: the hub lists ${newCards.length} new grosir edition(s) — ` +
              `maxPages ${config.maxPages}; raise maxPages to cover the tail (issue #176: ` +
              'overflow fails the store, never a truncated publish)',
          })
        }

        const items: CatalogItem[] = []
        const parsedEditions: Record<string, LotteEditionRecord> = {}
        const rejectTally = new Map<string, number>()
        // Same bytes under two slugs (a shared card re-listed) parse once:
        // the second slug records the same content and warns, so the rows
        // publish under ONE edition instead of doubling.
        const md5ToMediaId = new Map<string, string>()

        for (const card of newCards) {
          const document = yield* ctx.fetchDocument(card.pdfUrl)
          const md5 = md5Hash(document.bytes)
          const sameBytes = md5ToMediaId.get(md5)
          if (sameBytes !== undefined) {
            ctx.warn(
              `Lotte edition "${card.title}" (${editionSlug(card)}) carries the same PDF bytes as ` +
                `edition ${sameBytes} — recorded without a second parse`
            )
            parsedEditions[card.mediaId] = {
              slug: editionSlug(card),
              url: card.pdfUrl,
              md5,
              edisi: parsedEditions[sameBytes]?.edisi ?? null,
              title: card.title,
              periode: card.periode,
              at: ctx.runStartedAt,
            }
            continue
          }

          // One edition's whole parse failing is a typed structure failure —
          // a partial edition list would publish silently partial programs.
          const extracted = yield* Effect.tryPromise({
            try: () => extractPdfText(document.bytes),
            catch: (cause) =>
              new ScrapeStructureError({
                url: card.pdfUrl,
                message:
                  `Lotte edition "${card.title}" (${editionSlug(card)}): PDF text extraction failed — ` +
                  `${String(cause instanceof Error ? cause.message : cause).slice(0, 200)}`,
              }),
          })
          md5ToMediaId.set(md5, card.mediaId)
          const edisi = extractEdisi(extracted.pages[0]?.tokens ?? [])

          let editionItems = 0
          let editionRejects = 0
          for (const page of extracted.pages) {
            const parsed = parseCatalogPage(page.tokens)
            for (const warning of parsed.warnings) {
              // Single-line, bounded: the binder's warnings carry card-name
              // fragments; the cap follows the contract's per-warning bound.
              ctx.warn(
                `Lotte ${editionSlug(card)} p${page.pageNumber}: ${warning.slice(0, 300)}`.slice(
                  0,
                  500
                )
              )
            }
            for (const cell of parsed.cells) {
              const { item, rejectReason, warnings } = mapCatalogCell(cell, {
                pageUrl: card.detailUrl,
                period: card.periode,
              })
              for (const warning of warnings) {
                // Mapping warnings name unobserved member-grammar shapes
                // (folds B1/B3/C1) — the same single-line bound as the
                // binder's warnings.
                ctx.warn(
                  `Lotte ${editionSlug(card)} p${page.pageNumber}: ${warning.slice(0, 300)}`.slice(
                    0,
                    500
                  )
                )
              }
              if (rejectReason !== null) {
                rejectTally.set(rejectReason, (rejectTally.get(rejectReason) ?? 0) + 1)
                editionRejects++
                continue
              }
              if (item !== null) {
                items.push(item)
                editionItems++
              }
            }
            // Region/city exceptions are notes, never prices (the binder
            // already kept them out of the price list) — warn so the
            // regional variance is visible, never silently bound.
            const notes = cellNotes(parsed)
            if (notes.length > 0) {
              ctx.warn(
                `Lotte ${editionSlug(card)} p${page.pageNumber} region notes: ${notes
                  .slice(0, 3)
                  .join(' | ')}`
              )
            }
          }
          if (editionItems === 0 && editionRejects === 0 && extracted.pages.length > 0) {
            return yield* new ScrapeStructureError({
              url: card.pdfUrl,
              message:
                `Lotte edition "${card.title}" (${editionSlug(card)}, ${extracted.pages.length} pages, ` +
                `edisi ${edisi ?? '?'}) bound 0 rows — the text layer no longer matches the ` +
                'catalog binder (issue #204 sentinel: never a silent zero)',
            })
          }
          parsedEditions[card.mediaId] = {
            slug: editionSlug(card),
            url: card.pdfUrl,
            md5,
            edisi,
            title: card.title,
            periode: card.periode,
            at: ctx.runStartedAt,
          }
        }

        for (const [reason, count] of rejectTally) {
          ctx.recordReject?.(reason, count)
        }

        // The batches for these editions are staged by the pipeline right
        // after this returns; committing here hands the blob to the
        // pipeline, which persists it only after the outbox append
        // (append-before-remember — stores/types.ts StoreCheckpoint).
        ctx.storeCheckpoint?.commit({
          editions: { ...checkpoint.editions, ...parsedEditions },
        })
        return items
      })
    },
  }
}

/** The region/city exception notes the binder collected across a page's cells. */
function cellNotes(parsed: { cells: CatalogCell[] }): string[] {
  return parsed.cells.flatMap((cell) => cell.regionNotes)
}
