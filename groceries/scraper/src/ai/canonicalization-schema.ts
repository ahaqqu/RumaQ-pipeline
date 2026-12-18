import * as v from 'valibot'

import type {
  CanonicalizationInputItem,
  CanonicalizedItemDraft,
  CanonicalPackLabel,
  CanonicalSizeUnit,
  SuggestedSplitSku,
} from './ports.js'

export const CANONICALIZATION_PROMPT_VERSION = 'sku-canonicalize-v1'
export const CANONICALIZATION_SCHEMA_VERSION = 'sku-canonicalize-v1'

export const CANONICAL_PACK_LABELS = [
  'Bag',
  'Pouch',
  'Botol',
  'Box',
  'Kaleng',
  'Pack',
  'Sachet',
  'Cup',
  'Tub',
  'Toples',
  'Karton',
  'Tepak',
] as const satisfies readonly CanonicalPackLabel[]

export const CANONICAL_SIZE_UNITS = [
  'g',
  'ml',
  'pcs',
] as const satisfies readonly CanonicalSizeUnit[]

export const canonicalPackLabelSchema = v.picklist(CANONICAL_PACK_LABELS)
export const canonicalSizeUnitSchema = v.picklist(CANONICAL_SIZE_UNITS)

const nonEmptyTrimmedText = (maxLength: number) =>
  v.pipe(
    v.string(),
    v.transform((s) => s.trim()),
    v.minLength(1),
    v.maxLength(maxLength)
  )

const optionalTrimmedText = (maxLength: number) =>
  v.nullable(
    v.pipe(
      v.string(),
      v.transform((s) => {
        const trimmed = s.trim()
        return trimmed.length > 0 ? trimmed : null
      }),
      v.nullable(v.pipe(v.string(), v.maxLength(maxLength)))
    )
  )

function formatCleanDecimal(value: number): string {
  return String(Number(value.toFixed(6)))
}

/**
 * Deterministically formats `(sizeValue, sizeUnit, packCount)` into a canonical
 * display label (`"52 pcs"`, `"2 L"`, `"1.5 L"`, `"540 g"`, `"6 × 200 ml"`),
 * matching `server/src/domain/matching.ts` and `docs/CANONICAL_SKU_STANDARD.md`.
 */
export function formatCanonicalSizeLabel(
  sizeValue: number | null | undefined,
  sizeUnit: CanonicalSizeUnit | null | undefined,
  packCount: number | null | undefined = 1
): string | null {
  if (
    sizeValue === null ||
    sizeValue === undefined ||
    sizeUnit === null ||
    sizeUnit === undefined
  ) {
    return null
  }
  if (!Number.isFinite(sizeValue) || sizeValue <= 0) {
    return null
  }
  const resolvedPackCount = packCount ?? 1
  if (!Number.isInteger(resolvedPackCount) || resolvedPackCount < 1) {
    return null
  }

  let perPackDisplay: string
  switch (sizeUnit) {
    case 'g':
      perPackDisplay =
        sizeValue >= 1000
          ? `${formatCleanDecimal(sizeValue / 1000)} kg`
          : `${formatCleanDecimal(sizeValue)} g`
      break
    case 'ml':
      perPackDisplay =
        sizeValue >= 1000
          ? `${formatCleanDecimal(sizeValue / 1000)} L`
          : `${formatCleanDecimal(sizeValue)} ml`
      break
    case 'pcs':
      perPackDisplay = `${formatCleanDecimal(sizeValue)} pcs`
      break
  }

  return resolvedPackCount > 1 ? `${resolvedPackCount} × ${perPackDisplay}` : perPackDisplay
}

/**
 * Belt-and-suspenders guard that strips accidental leading `brand` duplication
 * from `name` (case-insensitive) while preserving `name` if stripping would empty it.
 */
export function stripLeadingBrandFromName(name: string, brand: string | null): string {
  const trimmedName = name.trim()
  if (!brand) return trimmedName
  const trimmedBrand = brand.trim()
  if (!trimmedBrand) return trimmedName

  const lowerName = trimmedName.toLowerCase()
  const lowerBrand = trimmedBrand.toLowerCase()
  if (!lowerName.startsWith(lowerBrand)) return trimmedName

  const remainder = trimmedName.slice(trimmedBrand.length)
  if (remainder.length === 0) return trimmedName
  if (!/^[\s\-–—:/]/.test(remainder)) return trimmedName

  const cleaned = remainder.replace(/^[\s\-–—:/]+/, '').trim()
  return cleaned.length > 0 ? cleaned : trimmedName
}

const suggestedSplitSkuRawSchema = v.pipe(
  v.strictObject({
    brand: optionalTrimmedText(200),
    name: nonEmptyTrimmedText(300),
    variant: optionalTrimmedText(200),
    sizeValue: v.nullable(v.pipe(v.number(), v.finite(), v.gtValue(0))),
    sizeUnit: v.nullable(canonicalSizeUnitSchema),
    packCount: v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(10000)),
    packLabel: v.nullable(canonicalPackLabelSchema),
    form: optionalTrimmedText(100),
    shelfPriceIdr: v.nullable(v.pipe(v.number(), v.integer(), v.minValue(0))),
    memberPriceIdr: v.nullable(v.pipe(v.number(), v.integer(), v.minValue(0))),
  }),
  v.check(
    (sku) => (sku.sizeValue === null) === (sku.sizeUnit === null),
    'suggestedSplitSkus entry sizeValue and sizeUnit must be both null or both non-null'
  )
)

const canonicalizedItemRawSchema = v.pipe(
  v.strictObject({
    extractionItemId: v.pipe(v.string(), v.trim(), v.minLength(1)),
    brand: optionalTrimmedText(200),
    name: nonEmptyTrimmedText(300),
    variant: optionalTrimmedText(200),
    sizeValue: v.nullable(v.pipe(v.number(), v.finite(), v.gtValue(0))),
    sizeUnit: v.nullable(canonicalSizeUnitSchema),
    packCount: v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(10000)),
    packLabel: v.nullable(canonicalPackLabelSchema),
    form: optionalTrimmedText(100),
    isMultiSizeBundle: v.boolean(),
    suggestedSplitSkus: v.pipe(v.array(suggestedSplitSkuRawSchema), v.maxLength(20)),
    notes: optionalTrimmedText(500),
  }),
  v.check(
    (item) => (item.sizeValue === null) === (item.sizeUnit === null),
    'sizeValue and sizeUnit must be both null or both non-null'
  ),
  v.check(
    (item) =>
      !item.isMultiSizeBundle ||
      item.suggestedSplitSkus.length === 0 ||
      item.suggestedSplitSkus.length >= 2,
    'suggestedSplitSkus must have 0 or >= 2 entries when isMultiSizeBundle is true'
  ),
  v.check(
    (item) => item.isMultiSizeBundle || item.suggestedSplitSkus.length === 0,
    'suggestedSplitSkus must be empty when isMultiSizeBundle is false'
  )
)

export const canonicalizationResponseSchema = v.strictObject({
  items: v.array(canonicalizedItemRawSchema),
})

export type CanonicalizationRawResponse = v.InferOutput<typeof canonicalizationResponseSchema>

function sanitizeSplitSku(
  raw: v.InferOutput<typeof suggestedSplitSkuRawSchema>
): SuggestedSplitSku {
  return {
    brand: raw.brand,
    name: stripLeadingBrandFromName(raw.name, raw.brand),
    variant: raw.variant,
    sizeValue: raw.sizeValue,
    sizeUnit: raw.sizeUnit,
    packCount: raw.packCount,
    packLabel: raw.packLabel,
    form: raw.form,
    shelfPriceIdr: raw.shelfPriceIdr,
    memberPriceIdr: raw.memberPriceIdr,
  }
}

export type CanonicalizationValidationResult =
  | { ok: true; items: CanonicalizedItemDraft[] }
  | { ok: false; reason: string }

/**
 * Validates raw decoded JSON from a CanonicalizationProvider against the schema,
 * enforces exact 1:1 `extractionItemId` coverage against `expectedItemIds`,
 * strips accidental leading brand duplication from `name`, and deterministically
 * computes `sizeLabel` via `formatCanonicalSizeLabel`.
 */
export function sanitizeAndValidateCanonicalizationPayload(
  rawJson: unknown,
  expectedItemIds: readonly string[]
): CanonicalizationValidationResult {
  const parsed = v.safeParse(canonicalizationResponseSchema, rawJson)
  if (!parsed.success) {
    const issueText = parsed.issues
      .map((issue) => {
        const issuePath =
          issue.path && issue.path.length > 0
            ? issue.path.map((seg) => String(seg.key)).join('.')
            : '<root>'
        return `${issuePath}: ${issue.message}`
      })
      .join('; ')
    return { ok: false, reason: `Canonicalization payload failed schema validation: ${issueText}` }
  }

  const expectedSet = new Set(expectedItemIds)
  if (expectedSet.size !== expectedItemIds.length) {
    return { ok: false, reason: 'Duplicate extractionItemId in canonicalization input batch' }
  }

  const byId = new Map<string, CanonicalizedItemDraft>()
  for (const rawItem of parsed.output.items) {
    if (!expectedSet.has(rawItem.extractionItemId)) {
      return {
        ok: false,
        reason: `Canonicalization output contained unexpected extractionItemId "${rawItem.extractionItemId}"`,
      }
    }
    if (byId.has(rawItem.extractionItemId)) {
      return {
        ok: false,
        reason: `Canonicalization output contained duplicate extractionItemId "${rawItem.extractionItemId}"`,
      }
    }

    const sanitizedName = stripLeadingBrandFromName(rawItem.name, rawItem.brand)
    const sizeLabel = formatCanonicalSizeLabel(
      rawItem.sizeValue,
      rawItem.sizeUnit,
      rawItem.packCount
    )

    byId.set(rawItem.extractionItemId, {
      extractionItemId: rawItem.extractionItemId,
      brand: rawItem.brand,
      name: sanitizedName,
      variant: rawItem.variant,
      sizeValue: rawItem.sizeValue,
      sizeUnit: rawItem.sizeUnit,
      packCount: rawItem.packCount,
      sizeLabel,
      packLabel: rawItem.packLabel,
      form: rawItem.form,
      isMultiSizeBundle: rawItem.isMultiSizeBundle,
      suggestedSplitSkus: rawItem.suggestedSplitSkus.map(sanitizeSplitSku),
      notes: rawItem.notes,
    })
  }

  const missingIds = expectedItemIds.filter((id) => !byId.has(id))
  if (missingIds.length > 0) {
    return {
      ok: false,
      reason: `Canonicalization output missing ${missingIds.length} extractionItemId(s): ${missingIds.slice(0, 5).join(', ')}`,
    }
  }

  return {
    ok: true,
    items: expectedItemIds.map((id) => byId.get(id)!),
  }
}

const SUGGESTED_SPLIT_SKU_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: [
    'brand',
    'name',
    'variant',
    'sizeValue',
    'sizeUnit',
    'packCount',
    'packLabel',
    'form',
    'shelfPriceIdr',
    'memberPriceIdr',
  ],
  properties: {
    brand: { type: ['string', 'null'] },
    name: { type: 'string' },
    variant: { type: ['string', 'null'] },
    sizeValue: { type: ['number', 'null'] },
    sizeUnit: {
      anyOf: [{ type: 'string', enum: [...CANONICAL_SIZE_UNITS] }, { type: 'null' }],
    },
    packCount: { type: 'integer', minimum: 1 },
    packLabel: {
      anyOf: [{ type: 'string', enum: [...CANONICAL_PACK_LABELS] }, { type: 'null' }],
    },
    form: { type: ['string', 'null'] },
    shelfPriceIdr: { type: ['integer', 'null'] },
    memberPriceIdr: { type: ['integer', 'null'] },
  },
}

/** JSON Schema passed to Gemini Interactions `response_format` for canonicalization. */
export const CANONICALIZATION_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['items'],
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: [
          'extractionItemId',
          'brand',
          'name',
          'variant',
          'sizeValue',
          'sizeUnit',
          'packCount',
          'packLabel',
          'form',
          'isMultiSizeBundle',
          'suggestedSplitSkus',
          'notes',
        ],
        properties: {
          extractionItemId: { type: 'string' },
          brand: { type: ['string', 'null'] },
          name: { type: 'string' },
          variant: { type: ['string', 'null'] },
          sizeValue: { type: ['number', 'null'] },
          sizeUnit: {
            anyOf: [{ type: 'string', enum: [...CANONICAL_SIZE_UNITS] }, { type: 'null' }],
          },
          packCount: { type: 'integer', minimum: 1 },
          packLabel: {
            anyOf: [{ type: 'string', enum: [...CANONICAL_PACK_LABELS] }, { type: 'null' }],
          },
          form: { type: ['string', 'null'] },
          isMultiSizeBundle: { type: 'boolean' },
          suggestedSplitSkus: {
            type: 'array',
            items: SUGGESTED_SPLIT_SKU_JSON_SCHEMA,
          },
          notes: { type: ['string', 'null'] },
        },
      },
    },
  },
}

/** Static canonicalization prompt header (hashed as prompt version metadata). */
export const CANONICALIZATION_PROMPT_INSTRUCTIONS = [
  'You normalize raw Indonesian grocery brochure OCR items into canonical SKU metadata following RumaQ CANONICAL_SKU_STANDARD (v1).',
  '',
  '## 1. Public UI Display Contract & Non-Duplication Rule',
  'The UI renders Title = "{brand} {name}" and Descriptor = "{sizeLabel} · {packLabel} · {variant}".',
  'Therefore NO field may duplicate information owned by another field:',
  "- `name`: Clean Product Line + Product Type ONLY in Title Case. NEVER repeat `brand`, numeric sizes/weights/volumes/counts (`500g`, `2L`, `52's`), packaging (`Pouch`, `Botol`, `PCH`, `BTL`), promo boilerplate (`Harga Spesial`, `Promo`, `Semua Varian`, `Jenis Tertentu`, `*Selected Items`), or price text.",
  '- Expand attested Indonesian retail abbreviations in `name`: `Krp` -> `Kerupuk`, `Shp` -> `Shampoo`, `PG` -> `Pasta Gigi`, `Mny Grg` -> `Minyak Goreng`. Keep official sub-lines (e.g., `Pants Boy & Girl`, `Mi Goreng`, `Kecap Manis`, `Susu UHT`).',
  '- `brand`: Official manufacturer/brand casing (`MamyPoko`, `Indomie`, `Bango`, `Ultra Milk`, `So Klin`, `SunCo`, `3M`, `SGM`). Set `null` ONLY for genuinely unbranded fresh produce/meat/fish/commodities (`Ayam Broiler`, `Bawang Merah`, `Daging Sapi Rendang`). NEVER put retailer/store names (`Super Indo`) unless private-label (`365`).',
  '- `variant`: Flavor, scent, diaper/clothing size tier, shade, or sub-variant in Title Case (`"L"`, `"XL"`, `"XXL"`, `"Original"`, `"Ayam Bawang"`, `"Stroberi"`, `"Semua Varian"`). `null` if none. NEVER put numeric size/count (`52 pcs`) or packaging (`Bag`) here.',
  '- `sizeValue` & `sizeUnit`: Numeric quantity PER SINGLE UNIT/PACK in base unit (`g`, `ml`, or `pcs`). Convert `kg -> g` (x1000) and `L`/`liter`/`ltr -> ml` (x1000). Both MUST be non-null or both `null` (use `null` only for loose/per-100g/variable-weight items).',
  '- `packCount`: Integer >= 1 multipack multiplier (`6 x 200 ml` -> `sizeValue: 200, sizeUnit: "ml", packCount: 6`; single pack -> `1`). Never fold `packCount` into `sizeValue`.',
  `- \`packLabel\`: Closed 12-value Title-Case enum ONLY (${CANONICAL_PACK_LABELS.join(' | ')}) or \`null\` for loose/unpackaged items. Fold raw aliases:`,
  '  - Bag: BAG, Kantung, Kantong',
  '  - Pouch: PCH, Pouch, Refill Pouch',
  '  - Botol: BTL, Botol, Bottle',
  '  - Box: BOX, Kotak, Dus (consumer box)',
  '  - Karton: KTN, Karton, CTN, Carton, Case (wholesale)',
  '  - Kaleng: KLG (ONLY when can, e.g. sardines/milk/spray; NEVER when kg!), Kaleng, Can, Tin',
  '  - Pack: PCK, Pack, BKS, Bungkus',
  '  - Sachet: Sachet, SCT, Renceng (with packCount)',
  '  - Cup: Cup, Gelas',
  '  - Tub: Tub, Ember',
  '  - Toples: Toples, Jar',
  '  - Tepak: TPK, TP, Tetra Pak',
  '- `form`: Optional Title-Case physical/product form when identity-bearing (`"Celana"`, `"Perekat"`, `"Cair"`, `"Bubuk"`, `"Gel"`, `"Fillet"`, `"Utuh"`, `"Iris"`, `"Batang"`), else `null`.',
  '',
  '## 2. Rule S1 — Mandatory Split into Concrete SKUs (`isMultiSizeBundle: true`, `suggestedSplitSkus.length >= 2`)',
  'Flag `isMultiSizeBundle: true` and emit concrete `suggestedSplitSkus` (2..20) whenever ANY hold:',
  '1. Multiple distinct numeric sizes or counts appear on one tile (even at the same promo price): e.g. `"MAMY POKO PANTS BOY & GIRL BAG L52\'S, XL46\'S, XXL38\'S"` at `129900` -> 3 SKUs (`variant: "L", sizeValue: 52`, `"XL", 46`, `"XXL", 38`, all `sizeUnit: "pcs", packCount: 1, packLabel: "Bag", form: "Celana", shelfPriceIdr: 129900`), or `"INDOMIE MI GORENG 85G / SOTO 70G"` -> 2 SKUs, or `"BANGO KECAP MANIS PCH 520ML & BTL 275ML"` -> 2 SKUs.',
  '2. Multiple distinct products or sub-lines bundled on a single tile.',
  '3. `Harga Mulai` / tiered-price tiles: if per-size prices are explicitly printed, populate each SKU `shelfPriceIdr`/`memberPriceIdr`; if ONLY a `"Mulai Rp X"` floor price is printed without individual prices, set `isMultiSizeBundle: true`, `suggestedSplitSkus: []`, and `notes: "harga_mulai_unresolved_variant"` — NEVER invent prices.',
  '',
  '## 3. Rule S2 — Single Same-Size Flavor-Family Rule (`isMultiSizeBundle: false`, `suggestedSplitSkus: []`)',
  'Allowed ONLY when ALL 4 hold: (1) same `brand`, `name`, `packLabel`, `form`; (2) EXACT same `(sizeValue, sizeUnit, packCount)`; (3) EXACT same promo price; (4) brochure frames it as an assortment (`"Semua Varian"`, `"All Variants"`, `"Rasa Tertentu"`, or flavor list at one size). Use `variant: "Semua Varian"` (or listed flavor pair if only 2).',
  '',
  '## 4. Rule S3 — Do-Not-Guess Guard',
  '- NEVER fabricate a size, count, brand, packaging, or price not evidenced in the input OCR item.',
  '- If a tile lists size tiers like `M, L, XL` WITHOUT printed piece counts, set parent `sizeValue: null`, `sizeUnit: null`, `isMultiSizeBundle: true`, emit `suggestedSplitSkus` per variant (`M`, `L`, `XL`) with `sizeValue: null, sizeUnit: null`, and set parent `notes: "missing_counts_verify_brochure"`.',
  '',
  '## 5. Exact Batch Coverage',
  'Return JSON matching the schema with `{ "items": [...] }` containing EXACTLY one output entry for EVERY input `extractionItemId` (no missing, duplicate, or invented IDs).',
].join('\n')

/** Builds the text prompt for a canonicalization batch. */
export function buildCanonicalizationPrompt(items: readonly CanonicalizationInputItem[]): string {
  return `${CANONICALIZATION_PROMPT_INSTRUCTIONS}\n\nInput items (${items.length}):\n${JSON.stringify(items, null, 2)}`
}
