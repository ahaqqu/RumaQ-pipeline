// Astro (astronauts.id) — quick-commerce catalog store, the first plugin for
// the catalog capability (docs/plan/haqita-integration.md §6): structured
// items straight off the category page, no brochure images and no vision OCR.
//
// How the listing works (probed 2026-10-28): each category page
// server-renders page 0 (30 items) and embeds the inventory API response as
// raw JSON inside the Next.js flight stream
// (self.__next_f.push([1,"..."])). The client's own XHRs are useless to us —
// api.astronauts.id gates every direct call behind an app-version check
// (error_code EC1001, "Aplikasi kamu perlu di-update dulu") plus a device
// fingerprint header, but the SSR route needs neither. So the plugin is a
// Tier-1 plain fetch of the category pages, then a JSON extraction.
//
// Promo mechanics visible per product:
// - inventory discount: product_discount_price (post-discount) +
//   product_discount_percentage, quota-limited (product_discount_stock,
//   product_discount_daily_quota);
// - tier discount: inventory_discount_tier_label ("Beli 2 Disc.4%" with the
//   per-unit final_price at that qty);
// - voucher_labels exist but are empty on category listings in practice.
//
// Mapping: price = post-discount price (same convention as the OCR prompt —
// the listed price is what the customer pays), promo labels go through
// parsePromo ("Diskon 8%" → discount_pct, effective = the discounted price).
// Tier labels are preserved as promo text only: they are conditional on
// buying N units. The observed "Disc.%" phrasing matches no parsePromo
// pattern, so they stay `single` (no effective unit price) — a tier label
// phrased like a standard promo ("Beli 2 Gratis 1") would claim its math,
// exactly like the OCR path's conditional brochure promos.
//
// Unit = `product_grammation_label`; a variant SKU leaves that label blank and
// keeps the size in the selected variant name, resolved by `variantIds`
// (issue #108; see resolveUnit/variantUnit).

import { Effect } from 'effect'

import type { StoreConfig } from '../config.js'
import { MaxPagesExceeded, type FetchError } from '../fetch/errors.js'
import { parseUnit } from '../units/parse.js'
import type { CatalogItem, CatalogStorePlugin, FetchContext } from './types.js'

// One page per RumaQ v1 staple: beras (local + import), minyak goreng,
// daging ayam (cut parts + whole bird). The listing server-renders only page
// 0 (30 items) — deeper pages would need the version-gated API — so 30 per
// category is the v1 coverage. Overridable without a redeploy via
// ASTRO_CATEGORY_PAGES (see resolveCategoryPages).
const DEFAULT_CATEGORY_PAGES = [
  'https://www.astronauts.id/c/kebutuhan-pokok-2721/beras-lokal-5858',
  'https://www.astronauts.id/c/kebutuhan-pokok-2721/beras-import-5859',
  'https://www.astronauts.id/c/kebutuhan-pokok-2721/minyak-goreng-25060',
  'https://www.astronauts.id/c/ayam-unggas-7179/ayam-parting-7181',
  'https://www.astronauts.id/c/ayam-unggas-7179/ayam-utuh-7182',
]

// The parent category segment is part of the page path (/c/beras-lokal-5858
// 404s), so the override takes full URLs, comma-separated — the same
// full-URL override shape as Lotte's LOTTE_URL. Scraped-target discipline
// still applies: only astronauts.id hosts are accepted, and an override
// with no valid entries falls back to the defaults instead of silently
// scraping nothing.
const CATEGORY_PAGES_ENV = 'ASTRO_CATEGORY_PAGES'
const CATEGORY_HOST_SUFFIX = 'astronauts.id'

export function isAllowedCategoryUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase()
    return host === CATEGORY_HOST_SUFFIX || host.endsWith(`.${CATEGORY_HOST_SUFFIX}`)
  } catch {
    return false
  }
}

export function resolveCategoryPages(
  env: string | undefined = process.env[CATEGORY_PAGES_ENV]
): string[] {
  const parsed = (env ?? '')
    .split(',')
    .map((url) => url.trim())
    .filter((url) => url.length > 0 && isAllowedCategoryUrl(url))
  const unique = [...new Set(parsed)]
  return unique.length > 0 ? unique : DEFAULT_CATEGORY_PAGES
}

export interface AstroTierLabel {
  label?: string
  qty?: number
  final_price?: number
}

/**
 * One selectable value of a variant dimension (live shape: `id` 202,
 * `name` "280 gram", dimension name "Gramasi"). The payload carries more
 * flags; only the identity and display name are read.
 */
export interface AstroVariant {
  id?: number
  name?: string
  master_variant_name?: string
}

/** A variant dimension group (`masterVariantId` 4 = "Gramasi"). */
export interface AstroVariantGroup {
  masterVariantId?: number
  variants?: AstroVariant[]
}

/**
 * The product fields the plugin consumes; the API response has more. The
 * flight text is only ever cast to this shape (`JSON.parse … as AstroProduct`),
 * so toCatalogItem re-checks every free-form field at runtime — a malformed
 * value skips the item, it never throws.
 *
 * Variant SKUs (issue #108) leave `product_grammation_label` empty and carry
 * the display size in the selected variant name instead: `variantIds` selects
 * the combination, and `masterVariantVariants` holds every selectable value
 * per dimension.
 */
export interface AstroProduct {
  product_id: number
  product_name?: string
  /** Observed as strings; a number is tolerated (parseInt coerces). */
  product_price?: string | number
  product_discount_price?: string | number
  product_discount_percentage?: string
  product_grammation_label?: string
  /**
   * QA-11(b) (2026-11-18 OCR QA, issue #160): the listing's only brand datum
   * — verified on the live flight 2026-11-20 (30/30 products carry a numeric
   * brandId and NO brand-name key exists anywhere in the product objects).
   * An opaque id is not a brand field: it is never published as rawBrand, and
   * the name string is never mined for one (the matcher's brand gates need a
   * brand the SOURCE asserted). Acknowledged here so the next probe starts
   * from this fact instead of re-deriving it.
   */
  brandId?: number
  variantIds?: number[]
  masterVariantVariants?: AstroVariantGroup[]
  inventory_discount_tier_label?: AstroTierLabel[]
}

/**
 * Join the RSC flight stream back into one text: every
 * self.__next_f.push([1,"..."]) literal is a JS string; JSON.parse of the
 * literal undoes the escaping exactly.
 */
export function extractFlightChunks(html: string): string {
  const literal = /self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)/g
  let joined = ''
  let match: RegExpExecArray | null
  while ((match = literal.exec(html))) {
    try {
      joined += JSON.parse(match[1]!) as string
    } catch {
      // A truncated push literal must not kill the rest of the stream.
    }
  }
  return joined
}

/**
 * Extract the inventory product objects from the flight text. Objects are
 * located structurally, not by a first-key anchor: the API's key order
 * varies between responses, so the only stable fact is that every product
 * object is the innermost {...} enclosing a variantRelativeProductIds key.
 * One string-aware scan records each brace's matching close, then each key
 * occurrence is resolved to its innermost enclosing object and parsed.
 */
export function parseProductObjects(flight: string): AstroProduct[] {
  const KEY = 'variantRelativeProductIds'

  // Occurrences of the key as a JSON key — the full quoted string, followed
  // by a colon. A mention inside a string value is prose, not a key: it must
  // not resolve to its enclosing object (a product-field mention would
  // double-parse it; the state machine below cannot tell a key string from a
  // value string).
  const occurrences: number[] = []
  let searchFrom = 0
  while (true) {
    const at = flight.indexOf(KEY, searchFrom)
    if (at < 0) break
    searchFrom = at + KEY.length
    if (flight[at - 1] !== '"') continue
    let after = at + KEY.length
    if (flight[after] !== '"') continue
    after++
    while (after < flight.length && /\s/.test(flight[after]!)) after++
    if (flight[after] === ':') occurrences.push(at)
  }
  if (occurrences.length === 0) return []

  // Single scan: stack of open-brace positions, close position per open.
  const openBraces: number[] = []
  const closeOf = new Map<number, number>()
  const innermostOf = new Map<number, number>() // key occurrence -> enclosing open brace
  let inString = false
  let escaped = false
  let occPtr = 0
  for (let i = 0; i < flight.length; i++) {
    // Record the enclosing object for every key occurrence the scan passes.
    while (occPtr < occurrences.length && i >= occurrences[occPtr]!) {
      const innermost = openBraces[openBraces.length - 1]
      if (innermost !== undefined) innermostOf.set(occurrences[occPtr]!, innermost)
      occPtr++
    }
    const char = flight[i]
    if (inString) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') inString = true
    else if (char === '{') openBraces.push(i)
    else if (char === '}') {
      const open = openBraces.pop()
      if (open !== undefined) closeOf.set(open, i + 1)
    }
  }

  const products: AstroProduct[] = []
  for (const occurrence of occurrences) {
    const open = innermostOf.get(occurrence)
    const end = open !== undefined ? closeOf.get(open) : undefined
    if (open === undefined || end === undefined) continue // truncated — skip
    try {
      const product = JSON.parse(flight.slice(open, end)) as AstroProduct
      if (typeof product.product_id === 'number') products.push(product)
    } catch {
      // A shape this parser doesn't understand is skipped, not fatal —
      // the other pages' items still publish.
    }
  }
  return products
}

/** Post-discount price as an integer, or null when the field is unusable. */
function toRupiah(raw: string | number | undefined): number | null {
  if (!raw) return null
  const value = Number.parseInt(String(raw), 10)
  return Number.isFinite(value) && value > 0 ? value : null
}

/**
 * Variant-derived label style: "280 gram" → "280gram". Only variant names go
 * through this; `product_grammation_label` stays verbatim (trimmed) because
 * `CatalogItem.unit` is published as `rawUnit`, and the backend stores that as
 * the source string (it trims, it does not lowercase). There is no upstream
 * label for a variant SKU, so normalising its metadata is safe.
 */
function normalizeUnitLabel(value: string): string {
  return value.toLowerCase().replace(/\s+/g, '')
}

// Variant dimensions that carry the package size (plus a name that is itself a
// size, see isSizeVariant). A value from any other dimension — Rasa, Warna —
// is not a unit, even when it is the only selected variant.
const SIZE_DIMENSION_RE = /gramasi|volume|isi|berat|ukuran/i

interface SelectedVariant {
  name: string
  dimension: string
  isSize: boolean
}

/** A selected variant is a size when its dimension says so or its name parses. */
function isSizeVariant(name: string, dimension: string): boolean {
  return SIZE_DIMENSION_RE.test(dimension) || parseUnit(null, name) !== null
}

/**
 * Resolve a variant SKU's display size from its selected variant (issue #108).
 *
 * The listing leaves `product_grammation_label` empty on variant SKUs and puts
 * the size in `masterVariantVariants[].variants[].name`; `variantIds` joins the
 * listing to exactly the selected value(s). Never take `variants[0]`: it is
 * the wrong size for 7 of the 32 live blank-label products.
 *
 * Deterministic rule:
 *   1. every selected id must resolve to a named variant — a partial or
 *      conflicting selection is malformed and yields null;
 *   2. only selected values that are size evidence (a size dimension, or a
 *      name the canonical parser reads as a size) compete — a lone
 *      `Rasa: Original` never becomes the unit;
 *   3. exactly one distinct size name wins; none or several → null.
 *
 * Only the selected ids are parsed; unrelated variants in the payload are
 * skipped. Malformed metadata (non-array lists, non-numeric ids, non-string or
 * blank names) yields null and never throws: the flight text is cast, not
 * validated.
 */
function variantUnit(product: AstroProduct): string | null {
  const rawIds = product.variantIds
  if (!Array.isArray(rawIds) || rawIds.length === 0) return null
  if (!rawIds.every((id): id is number => typeof id === 'number' && Number.isFinite(id))) {
    return null
  }
  const selectedIds = new Set(rawIds)

  const groups = Array.isArray(product.masterVariantVariants) ? product.masterVariantVariants : []
  const byId = new Map<number, SelectedVariant>()
  const conflicted = new Set<number>()
  for (const group of groups) {
    if (group === null || typeof group !== 'object') continue
    const variants = Array.isArray(group.variants) ? group.variants : []
    for (const variant of variants) {
      if (variant === null || typeof variant !== 'object') continue
      if (typeof variant.id !== 'number' || !Number.isFinite(variant.id)) continue
      if (!selectedIds.has(variant.id)) continue
      if (typeof variant.name !== 'string') {
        conflicted.add(variant.id)
        continue
      }
      const name = normalizeUnitLabel(variant.name)
      if (name.length === 0) {
        conflicted.add(variant.id)
        continue
      }
      const dimension =
        typeof variant.master_variant_name === 'string' ? variant.master_variant_name : ''
      const candidate = { name, dimension, isSize: isSizeVariant(name, dimension) }
      const previous = byId.get(variant.id)
      if (previous === undefined) byId.set(variant.id, candidate)
      // The same id with two different values cannot identify a variant.
      else if (
        previous.name !== candidate.name ||
        previous.dimension !== candidate.dimension ||
        previous.isSize !== candidate.isSize
      ) {
        conflicted.add(variant.id)
      }
    }
  }

  const selected: SelectedVariant[] = []
  for (const id of selectedIds) {
    if (conflicted.has(id)) return null
    const variant = byId.get(id)
    if (variant === undefined) return null
    selected.push(variant)
  }

  const sizeVariants = selected.filter((variant) => variant.isSize)
  if (sizeVariants.length === 0) return null
  const names = new Set(sizeVariants.map((variant) => variant.name))
  return names.size === 1 ? sizeVariants[0]!.name : null
}

/**
 * Unit resolution order (issue #108): the non-blank `product_grammation_label`
 * first (verbatim, trimmed); otherwise the selected variant's normalised name;
 * otherwise null. No product-name fallback, no `product_weight` (gross grams,
 * not the display size), and no slug (a URL artifact, right only 30/32) —
 * none of them is a size source here.
 */
function resolveUnit(product: AstroProduct): string | null {
  const label =
    typeof product.product_grammation_label === 'string'
      ? product.product_grammation_label.trim()
      : ''
  return label.length > 0 ? label : variantUnit(product)
}

export function toCatalogItem(product: AstroProduct, pageUrl: string): CatalogItem | null {
  // Every free-form field is re-checked: the flight text is cast, not
  // validated, so a non-string value here must skip the item — a throw would
  // be an Effect defect, which the pipeline's per-store isolation (typed
  // errors only) does not catch.
  const name = typeof product.product_name === 'string' ? product.product_name.trim() : ''
  const basePrice = toRupiah(product.product_price)
  if (name.length === 0 || basePrice === null) return null

  const discountPrice = toRupiah(product.product_discount_price)
  const price = discountPrice ?? basePrice

  const promoParts: string[] = []
  if (
    discountPrice !== null &&
    product.product_discount_percentage &&
    typeof product.product_discount_percentage === 'string'
  ) {
    promoParts.push(`Diskon ${product.product_discount_percentage.trim()}`)
  }
  const tiers = (product.inventory_discount_tier_label ?? [])
    .filter((tier): tier is AstroTierLabel & { label: string } => typeof tier.label === 'string')
    .sort((a, b) => (a.final_price ?? 0) - (b.final_price ?? 0))
  for (const tier of tiers) promoParts.push(tier.label)

  return {
    name,
    // QA-11(b): null is the honest population — the source provides a
    // numeric brandId only (see AstroProduct), never a brand name.
    brand: null,
    // The structured unit rides whenever the source states one: the
    // grammation label verbatim, or the selected variant's size name
    // (issue #108). This is the QA-11(b) "populate unit where the source
    // provides it" path for astro.
    unit: resolveUnit(product),
    price,
    promoLabels: promoParts.length > 0 ? promoParts : null,
    pageUrl,
  }
}

export function createAstroPlugin(config: StoreConfig): CatalogStorePlugin {
  // Resolved once per plugin build: the env var is read at creation time so
  // tests can stub it per case instead of at module import.
  const categoryPages = resolveCategoryPages()
  return {
    config,
    listItems(ctx: FetchContext): Effect.Effect<CatalogItem[], FetchError> {
      return Effect.gen(function* () {
        const items: CatalogItem[] = []
        const seen = new Set<number>()
        if (categoryPages.length > config.maxPages) {
          // Issue #176 (owner decision): a category list larger than the
          // budget fails typed instead of silently scraping a prefix — the
          // tail categories would vanish from the snapshot while the store
          // looked healthy.
          return yield* new MaxPagesExceeded({
            url: categoryPages[0]!,
            message:
              `astro: the category list holds ${categoryPages.length} pages — ` +
              `maxPages ${config.maxPages}; raise maxPages to cover the tail ` +
              '(issue #176: overflow fails the store, never a truncated publish)',
          })
        }
        for (const url of categoryPages) {
          const html = yield* ctx.fetchHtml(url)
          for (const product of parseProductObjects(extractFlightChunks(html))) {
            // The flight can carry the same product twice (SSR + widget
            // copies); the ingest upsert dedupes anyway, but one item per
            // product keeps the payload clean.
            if (seen.has(product.product_id)) continue
            seen.add(product.product_id)
            const item = toCatalogItem(product, url)
            if (item) items.push(item)
          }
        }
        return items
      })
    },
  }
}
