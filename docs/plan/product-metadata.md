# Product Metadata — Audit and Target Model

> Status: **audit/design; no production data changes.** Snapshot: production catalog
> 2026-11-04 (2,056 entries). The contract decisions are recorded in
> [ahaqqu/RumaQ#424](https://github.com/ahaqqu/RumaQ/pull/424); existing data is test
> data and will be reset, not migrated. Related: `ahaqqu/RumaQ-pipeline#21`
> (identity/naming), `ahaqqu/RumaQ#423` (admin rename), `ahaqqu/RumaQ-pipeline#22`
> (Jev benchmark).

## 1. Purpose

The goal is a normalized, standardized **product metadata model** — not only a naming
rule. A product needs a stable identity and a small set of typed attributes, while every
price observation keeps its raw source evidence.

The model must answer:

- What is this product? (`id`, `productKey`, `canonicalName`, `brand`, `productType`,
  `variant`, `size`, `description`, `category`)
- Which source names refer to it? (`aliases` with store, date, and approval status)
- How sure are we? (`status`, field provenance)
- What did the retailer actually say? (raw observation fields, price, promo, source URL)

## 2. What we have today

### 2.1 Pipeline catalog

`CatalogEntry` currently carries only:

| Field                                                  | Meaning                              | Gap                                                         |
| ------------------------------------------------------ | ------------------------------------ | ----------------------------------------------------------- |
| `productKey`                                           | slug `name--brand--unit`             | derived from mutable raw name; not a stable ID              |
| `name`                                                 | first raw OCR name                   | never promoted/enriched; no canonical name                  |
| `brand`                                                | first sighting's brand or null       | 48.1% null; never enriched                                  |
| `unit`                                                 | first sighting's unit string or null | 42.9% null; not decomposed                                  |
| `firstSeenAt` / `lastSeenAt`                           | timestamps                           | useful; keep                                                |
| `appearanceCount`, `storesFound`                       | occurrence/store evidence            | useful; keep                                                |
| `nameVariants`                                         | up to 10 raw names                   | **not a clean alias list**; capped; polluted by over-merges |
| `lastStoreSlug`, `lastPrice`, `lastEffectiveUnitPrice` | last price anchor                    | price is observation data, not product metadata             |

There is no `id`, `productType`, `variant`, full structured `size`, `description`, `category`,
`status`, or `metadataVersion`. The first sighting wins for `name`, `brand`, and `unit`;
later sightings only update price/store/variants. A product founded by a store with no
brand/unit stays incomplete even when a richer store sees it later.

### 2.2 Ingest contract

The ingest item carries `productKey`, `name`, `brand`, `unit`, `category`, `storeSlug`,
`price`, `originalPrice`, `effectiveUnitPrice`, the normalized `unitQty` / `unitQtyUnit` /
`unitPrice` triple, promo/period fields, `taxoVersion`, and source/brochure evidence
(`brochureUrl`, `sourceUrl`). It does not carry a stable `id`, `productType`, `variant`, a
full structured size (pack count, packaging, total quantity), `description`, aliases, or
product status.

### 2.3 Public database

`price_products` has `id` (UUID), `product_key`, `name`, `brand`, `unit`, `category`,
`first_seen_at`, `last_seen_at`. `price_observations` carries price,
`effective_unit_price`, `unit_qty` / `unit_qty_unit` / `unit_price`, promo fields, valid
dates, `match_method`, `match_confidence`, `brochure_url`, `source_url`, `taxo_version`,
and `scraped_at`. Observations are the right home for price/promo/source evidence;
products lack canonical metadata and field provenance.

### 2.4 Missing everywhere

Stable cross-repo ID, canonical name, product type, variant, full structured size (pack
count/packaging/total; the observation carries base quantity/unit only), neutral generated
description, verified aliases, product status, metadata version, and field-level
provenance.

## 3. Audit findings

### 3.1 Coverage (production catalog, 2,056 entries)

| Metric                                     | Count | Share |
| ------------------------------------------ | ----: | ----: |
| No brand                                   |   988 | 48.1% |
| No unit                                    |   882 | 42.9% |
| `nameVariants` > 1                         |   453 | 22.0% |
| `nameVariants` capped at 10                |     3 |  0.1% |
| All-caps-ish names                         |   681 | 33.1% |
| Retailer abbreviations (`tpk`/`pch`/`pck`) |   645 | 31.4% |
| Single-store entries                       | 1,918 | 93.3% |
| Seen once                                  |   804 | 39.1% |

All 2,056 `productKey`s use the three-part `name--brand--unit` shape. An entry with no
brand produces keys like `ikan-shisamo-pck-150gr----150-g`; the empty segment is part of
the identity.

### 3.2 Per-store metadata (by `lastStoreSlug`; entry-level fields)

| Store     | Entries | No brand | No unit |
| --------- | ------: | -------: | ------: |
| Alfamart  |     830 |    93.5% |   93.7% |
| Superindo |     568 |    12.1% |    8.6% |
| Indomaret |     312 |     2.6% |    8.3% |
| Hypermart |     234 |    12.8% |   10.3% |
| Astro     |     110 |    93.6% |    4.5% |
| Tip Top   |       2 |     100% |      0% |

The table is a proxy: `brand` and `unit` are entry-level and frozen at first sighting, so
this is not a clean per-store extraction score. It does show the dominant gap: entries last seen at
Alfamart are almost entirely missing brand and unit, and they are the largest group in
the catalog. A product first founded there does not later inherit better metadata from
Superindo/Indomaret.

### 3.3 Units

1,174 entries have a unit; 882 do not.

- 1,003 of the 1,174 are parseable numeric units.
- 171 are not parseable by the current numeric parser.
- 53 are pack-style (`N x M`).

Common forms are inconsistent: `100 g`, `100gr`, `1kg`, `250gram`, `100ML`, `10's`,
`1pcs`, `450-550gram`, `pck`, `tpk`. A structured size cannot be derived reliably from the
current string alone; ranges and pack counts need explicit handling.

### 3.4 Names and aliases

- 33.1% are all-caps-ish; 31.4% carry retailer abbreviations.
- 22.0% have more than one recorded variant; only 3 are capped at 10, so the full raw
  history is not in the catalog.
- `nameVariants` is polluted by over-merges. Examples from the live catalog:
  - `FILMA MINYAK GORENG PCH 2L` includes `Sania Minyak Goreng Pouch` and
    `Sunco Minyak Goreng Botol` — different brands.
  - `Ayam Broiler 10 Potong Astro Farm 1kg` includes wings, breast, heart, and backbone —
    different cuts.
  - `Whiskas ... Adult Tuna 1.2 kg` includes kitten, wet, dry, and 80 g — different
    products.
  - `SGM Eksplor 1+ ...` includes 600 g / 900 g / 1.5 kg and ISOPRO SOY.
  - `Bundle Beras Setra Ramos ...` entries have different bundle contents.

These are not aliases; they are wrong merges. Likely causes: null brand/unit makes the
gates lenient, and a verifier `null` (quota/503) attaches and flags rather than
withholding. Using `nameVariants` as the alias set would amplify the error.

Conversely, 12 normalized names appear under different keys — under-merges caused by
first-name/OCR variance. The catalog has both problems.

### 3.5 Missing metadata

There is no `description` field anywhere; no explicit `productType` or `variant`; no
full structured size; no verified aliases; no product-level `status`; no `metadataVersion`;
and no field-level provenance saying which observation supplied a canonical value. The
public `category` is nullable and is not carried in the pipeline catalog.

## 4. Target model

### 4.1 Canonical product

```ts
export interface CanonicalProduct {
  id: string // stable UUID; never changes on rename
  productKey: string // frozen URL/legacy slug; not the identity
  canonicalName: string // display name from the standard
  brand: string | null
  productType: string | null // controlled vocabulary, e.g. "Minyak Goreng"
  variant: string | null // e.g. "Full Cream", "Aceh", "Madu"
  size: ProductSize | null
  description: string | null // neutral generated descriptor, not marketing copy
  category: string | null // taxonomy slug, e.g. "minyak-goreng"
  categoryVersion: string | null
  aliases: ProductAlias[] // verified source names
  status: 'canonical' | 'provisional' | 'needs_review'
  metadataVersion: number
  firstSeenAt: string
  lastSeenAt: string
}
```

`productType` is the product field ("what kind of product", e.g. `Minyak Goreng`);
`category` is the taxonomy bucket and may be broader. They are separate fields.

### 4.2 Size

```ts
export interface ProductSize {
  quantity: number | null // per pack, in `unit`
  unit: 'g' | 'ml' | 'pcs' | null // canonical base unit
  packCount: number | null // e.g. 5 for "5 x 90 g"
  totalQuantity: number | null // quantity * packCount when both are known
  packaging: string | null // "pouch", "botol", "kotak" only when it disambiguates
  quantityMin: number | null // for ranges such as "450-550 g"
  quantityMax: number | null
}
```

Rules:

- Normalize to base units: `kg` → `1000 g`, `L` → `1000 ml`, `pcs` for count.
- `N x M unit` → `packCount=N`, `quantity=M`, `totalQuantity=N*M`.
- `10's`, `1pcs` → pcs.
- `pck`/`tpk` are packaging/pack hints, not units.
- Ranges are stored as `quantityMin`/`quantityMax`; do not guess a midpoint.
- If size cannot be parsed, keep `size: null` and set `status: 'provisional'` or
  `'needs_review'`.

### 4.3 Alias

```ts
export interface ProductAlias {
  name: string // raw source name, verbatim
  storeSlug: string
  firstSeenAt: string
  lastSeenAt: string
  source: 'ocr' | 'catalog' | 'admin'
  status: 'candidate' | 'approved' | 'rejected'
}
```

Only `approved` aliases feed matching and public display. A raw variant starts as
`candidate`; the audit/merge step decides. Retain all approved aliases; do not cap the
evidence list just for display.

### 4.4 Price observation

Price and promo remain observation-level, not product-level:

```ts
export interface PriceObservation {
  productId: string
  storeSlug: string
  rawName: string
  rawBrand: string | null
  rawUnit: string | null
  price: number
  originalPrice: number | null
  unitQty: number | null // quantity in the base unit
  unitQtyUnit: 'g' | 'ml' | 'pcs' | null
  unitPrice: number | null // listed price per display unit
  promo: {
    type: string | null
    label: string | null
    validFrom: string | null
    validUntil: string | null
    effectiveUnitPrice: number | null
  }
  observedDate: string
  sourceUrl: string | null
  brochureUrl: string | null
  page: number | null
  matchMethod: 'exact' | 'embedding' | 'ai' | 'solo'
  matchConfidence: number
  matchStatus: 'confirmed' | 'unverified' | 'rejected'
  ocrModel: string | null
}
```

This preserves the truth of what the retailer said while the canonical product is curated
separately.

For example, `FILMA MINYAK GORENG PCH 2L` becomes:

```json
{
  "id": "0b6f6f0e-6e0e-4f0e-9a0e-000000000001",
  "productKey": "filma-minyak-goreng-pch-2l--filma--2-l",
  "canonicalName": "Filma Minyak Goreng Pouch 2 L",
  "brand": "Filma",
  "productType": "Minyak Goreng",
  "variant": null,
  "size": {
    "quantity": 2000,
    "unit": "ml",
    "packCount": 1,
    "totalQuantity": 2000,
    "packaging": "Pouch",
    "quantityMin": null,
    "quantityMax": null
  },
  "description": "Filma Minyak Goreng 2 L",
  "category": "minyak-goreng",
  "categoryVersion": "v0.2",
  "aliases": [
    {
      "name": "FILMA MINYAK GORENG PCH 2L",
      "storeSlug": "alfamart",
      "firstSeenAt": "2026-10-26T00:00:00Z",
      "lastSeenAt": "2026-11-04T00:00:00Z",
      "source": "ocr",
      "status": "approved"
    }
  ],
  "status": "canonical",
  "metadataVersion": 1,
  "firstSeenAt": "2026-10-26T00:00:00Z",
  "lastSeenAt": "2026-11-04T00:00:00Z"
}
```

The exact timestamps are illustrative; the point is the separation between identity,
curated fields, aliases, and raw observations.

## 5. Normalization rules

### 5.1 Canonical name

Default pattern: `{Brand} {ProductType} {Variant} {Size} [{Packaging}]`

- Brand as sold; preserve official spelling and casing.
- Product type in Indonesian, title-cased (`Minyak Goreng`, `Susu UHT`, `Mi Instan
  Goreng`, `Beras`).
- Variant/flavor after the product type (`Full Cream`, `Aceh`, `Madu`).
- Size normalized: `90 g`, `1 L`, `5 x 90 g`.
- Packaging only when it disambiguates (`Pouch`, `Botol`, `Kotak`).
- No store name, price, promo claim, or retailer abbreviation in the canonical name.
- The default pattern is not a grammar. Name order follows the conventional Indonesian
  display: brand-first for manufactured products, type-first for commodity brands such as
  `Beras Ramos`. The structured fields still record `brand=Ramos`, `productType=Beras`.
- Keep the raw source name as an alias.

Examples:

| Source                                     | Canonical                            |
| ------------------------------------------ | ------------------------------------ |
| `FILMA MINYAK GORENG PCH 2L`               | `Filma Minyak Goreng Pouch 2 L`      |
| `Ultra Milk Susu UHT Full Cream Kotak 1 L` | `Ultra Milk Susu UHT Full Cream 1 L` |
| `Indomie Mi Instan Goreng Aceh 90 g`       | `Indomie Mi Instan Goreng Aceh 90 g` |
| `Beras Ramos 5kg`                          | `Beras Ramos 5 kg`                   |
| `Sedaap Mi Instan Goreng isi 5 x 90 g`     | `Sedaap Mi Instan Goreng 5 x 90 g`   |

### 5.2 Description

`description` is a neutral one-line descriptor generated from the canonical fields. It
follows the same word order as `canonicalName`, omits packaging unless it disambiguates,
and contains no marketing or promo copy.

Examples: `Filma Minyak Goreng 2 L`; `Indomie Mi Instan Goreng Aceh 90 g`;
`Beras Ramos 5 kg`.

It is not scraped marketing copy, not a promo sentence, and not an AI invention. If the
fields are incomplete, omit the unknown parts and keep the product `provisional`; do not
fill gaps with guesses. The exact generated template remains an open decision.

### 5.3 Status

- `canonical` — brand, product type, and size present and validated; name standard applied.
- `provisional` — one or more core fields missing; safe to store but excluded from strong
  comparisons/rankings.
- `needs_review` — ambiguous type/variant/size or a suspected over-merge.

The public product should expose this status; unverified observations should not silently
look like confirmed price comparisons.

### 5.4 Identity

- `id` is the identity. It is generated once and never changes on rename, merge, or split.
- `productKey` is a frozen slug for URLs/backward compatibility; it is not derived again
  from a new name.
- Existing products keep their current key; the migration maps key → id.
- A rename changes `canonicalName` and adds an alias; it never changes `id`/`productKey`.

## 6. Current → target mapping

| Concept      | Current                                                                           | Target                                                    |
| ------------ | --------------------------------------------------------------------------------- | --------------------------------------------------------- |
| Identity     | public UUID; pipeline only productKey                                             | stable `id` shared across repos; `productKey` legacy slug |
| Name         | first raw OCR name                                                                | `canonicalName` + verified aliases                        |
| Brand        | optional, frozen; 48.1% null                                                      | normalized `brand`; missing → provisional                 |
| Product type | embedded in name                                                                  | controlled `productType`                                  |
| Variant      | embedded in name                                                                  | explicit `variant`                                        |
| Size         | free `unit`; contract has `unitQty`/`unitQtyUnit`; catalog drops them; 42.9% null | full `ProductSize`                                        |
| Description  | absent                                                                            | neutral generated descriptor                              |
| Category     | public nullable; not in catalog                                                   | `category` + `categoryVersion`                            |
| Aliases      | `nameVariants`, polluted                                                          | `ProductAlias[]` with approval status                     |
| Status       | observation match method only                                                     | product `status` + observation `matchStatus`              |
| Provenance   | observation URLs/dates                                                            | per-observation raw fields + canonical field provenance   |
| Price/promo  | catalog last price; observation fields                                            | observation-level only                                    |
| Version      | absent                                                                            | `metadataVersion` + naming/taxonomy version               |

## 7. Rollout plan (clean reset, no data migration)

Existing price data is test data: it is discarded, not migrated. The 453-variant
classification remains audit evidence, not a migration prerequisite. The target model is
introduced for new data.

### Phase 0 — Contract and backend registry (RumaQ)

- Define contract v2: raw observation fields, canonical index, receipt, shared fixtures.
- Add backend canonical fields, aliases, status, metadata version, and the index endpoint.
- Add admin alias approval (rename UI is `ahaqqu/RumaQ#423`).
- Deploy Worker-first; no pipeline v2 traffic yet.

### Phase 1 — Pipeline v2

- Sync the contract v2 SHA and fixtures.
- Replace v1 `name`/`brand`/`unit` with `rawName`/`rawBrand`/`rawUnit`.
- Fetch/validate/cache the canonical index before matching; fail closed after 48 hours.
- Validate the ingest receipt and cache `productKey` → `productId`.
- Match on canonical names + approved aliases; include provisional products with a flag;
  do not use candidate aliases for matching.
- Send category as the existing taxonomy proposal; no canonical writes.

### Phase 2 — Clean reset and first run

- Reset the price domain only: products, observations, aliases, reviews, backfill, and
  run history; keep sources, users, and app tables.
- Reset the pipeline catalog and outbox.
- Run the first v2 scrape; verify receipt IDs, index version, and alias approval.
- No backfill, no dual-write, no v1 compatibility.

### Phase 3 — Normalization for new data

- Derive product type/variant/size from new observations; generate descriptions.
- Use AI only for ambiguous new products; human approves; no historical backfill.
- Measure coverage and accuracy on the new data.

### Phase 4 — Admin and verifier

- Rename/merge/split with stable IDs; apply review verdicts; audit and revert.
- Keep the verifier as the ambiguity safety net; benchmark Jev; cache verdicts.
- Harden gates for missing brand/unit; measure over-merge/duplicate/wrong-link rates.

## 8. Verification

| Area              | Metric                                                                  |
| ----------------- | ----------------------------------------------------------------------- |
| Identity          | 100% of products have an `id`; rename never changes it                  |
| Metadata coverage | brand/unit/type/size coverage by store; size parse rate                 |
| Canonical names   | canonical-name coverage; alias approval rate                            |
| Accuracy          | over-merge rate, duplicate rate, wrong-link rate, review rate           |
| Truthfulness      | `status` distribution; field provenance coverage; raw evidence retained |
| Consistency       | canonical name uniqueness; key stability; metadata version coverage     |
| Reset             | clean price domain, first-run receipt/index, no v1 data                 |
| Contract          | fixtures pass in both repos; drift check green; no duplicated types     |
| Index freshness   | `indexVersion` monotonic; cache ≤ 48 h; fail closed on stale/missing    |

## 9. Contract decisions (resolved)

Recorded in [ahaqqu/RumaQ#424](https://github.com/ahaqqu/RumaQ/pull/424):

- RumaQ backend owns canonical IDs, names, brands, types, variants, sizes, descriptions,
  status, and approved aliases.
- The pipeline only writes raw observations, category proposals, and candidate aliases;
  it pulls a read-only canonical index and receives an ingest receipt.
- `productKey` is frozen; `id` is the identity. `metadataVersion` tracks canonical edits.
- `productType` is separate from the existing 48-bucket `category`; category remains a
  pipeline proposal with backend null-fill.
- Aliases are admin-only; only approved aliases enter the index and matching.
- Provisional products are in the index and matchable with a visible flag; `needs_review`
  products are not matchable until resolved.
- Ranges use `quantityMin`/`quantityMax`; no guessed midpoint.
- Contract v2 is a clean break; no v1 compatibility; the existing data is reset, not
  migrated.
