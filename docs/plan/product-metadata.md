# Product Metadata — Live-Catalog Audit (evidence for #21)

> **Status: audit/evidence, not a plan of record.** This document records what the live
> catalog actually contains and where it is wrong. It does not define the pipeline↔RumaQ
> boundary, the target product model, or a migration; those decisions are settled in
> RumaQ and are not reopened here.
>
> - **Canonical boundary and target model:** [ahaqqu/RumaQ#424](https://github.com/ahaqqu/RumaQ/pull/424)
>   — [`docs/plan/pipeline-contract.md`](https://github.com/ahaqqu/RumaQ/blob/main/docs/plan/pipeline-contract.md).
> - **Product-level explanation of that contract:**
>   [`docs/PRODUCT_METADATA.md`](https://github.com/ahaqqu/RumaQ/blob/main/docs/PRODUCT_METADATA.md).
> - **Executable schemas:** [ahaqqu/RumaQ#453](https://github.com/ahaqqu/RumaQ/pull/453) —
>   [`contract/src/index.ts`](https://github.com/ahaqqu/RumaQ/blob/main/contract/src/index.ts),
>   vendored under [`contract/`](../../contract/) at the SHA recorded in
>   [`CONTRACT_SOURCE_SHA`](../../contract/CONTRACT_SOURCE_SHA) (the pin may trail RumaQ
>   `main`; it advances only through `./scripts/sync-contract.sh`).
> - **This document's unique value:** the live-catalog audit — coverage, per-store gaps,
>   unit formats, name patterns, alias pollution, and first-sighting freeze evidence —
>   feeding [ahaqqu/RumaQ-pipeline#21](https://github.com/ahaqqu/RumaQ-pipeline/issues/21).
> - **Snapshot:** production catalog 2026-11-04, 2,056 entries — the v1 pipeline's own
>   output as measured on that date. The catalog has since evolved rather than being
>   replaced wholesale (contract v2, the qwen embedding switch, taxonomy v0.4); as of
>   2026-11-09 the canonical catalog holds ~2,032 products. Every number here therefore
>   measures v1 behaviour — a dated baseline for #21, not today's counts.
> - Related: [#21](https://github.com/ahaqqu/RumaQ-pipeline/issues/21) (identity/naming),
>   [RumaQ#423](https://github.com/ahaqqu/RumaQ/issues/423) (admin rename, shipped),
>   [#22](https://github.com/ahaqqu/RumaQ-pipeline/issues/22) (verifier: Jev vs Gemini).

## 1. Purpose

This is the evidence base for [ahaqqu/RumaQ-pipeline#21](https://github.com/ahaqqu/RumaQ-pipeline/issues/21):
an audit of the metadata the pipeline actually produced, measured on the live catalog
rather than reasoned from the schema. It answers four questions:

- how much of the catalog has brand and unit at all, and which store's output it came
  from;
- which name shapes the pipeline produces (casing, retailer abbreviations, ranges, pack
  counts);
- how reliable the catalog's own identity is — both over-merges and under-merges;
- how much of the gap is the first-sighting freeze rather than extraction.

Ownership, the v2 payload, the receipt, the canonical index, alias approval, status
semantics, and the reset/rollout sequence are settled in the RumaQ contract. §4 maps each
finding to the field or rule that settles it; §5 lists what the evidence leaves to this
side.

## 2. Metadata inventory by layer

### 2.1 Pipeline catalog

A `CatalogEntry` carries only:

| Field                                                  | Meaning                              | Consequence at snapshot                                        |
| ------------------------------------------------------ | ------------------------------------ | -------------------------------------------------------------- |
| `productKey`                                           | slug `name--brand--unit`             | derived from a mutable raw name; not a stable ID               |
| `name`                                                 | first raw OCR name                   | never promoted or enriched; no canonical name                  |
| `brand`                                                | first sighting's brand or null       | 48.1% null; never enriched                                     |
| `unit`                                                 | first sighting's unit string or null | 42.9% null; never decomposed                                   |
| `firstSeenAt` / `lastSeenAt`                           | timestamps                           | useful; kept as evidence                                       |
| `appearanceCount`, `storesFound`                       | occurrence/store evidence            | useful; kept as evidence                                       |
| `nameVariants`                                         | up to 10 raw names                   | not a clean alias list; capped; polluted by over-merges (§3.4) |
| `lastStoreSlug`, `lastPrice`, `lastEffectiveUnitPrice` | last price anchor                    | price is observation data, not product metadata                |

The catalog has no `id`, `productType`, `variant`, full structured `size`, `description`,
`category`, `status`, or `metadataVersion`.

### 2.2 Ingest contract (v1 item, at snapshot)

The item carried `productKey`, `name`, `brand`, `unit`, `category`, `storeSlug`, `price`,
`originalPrice`, `effectiveUnitPrice`, the normalized `unitQty` / `unitQtyUnit` /
`unitPrice` triple, promo/period fields, `taxoVersion`, and source/brochure evidence
(`brochureUrl`, `sourceUrl`). It did not carry a stable `id`, `productType`, `variant`, a
full structured size (pack count, packaging, total quantity), `description`, aliases, or
product status.

The v2 ingest shape renames the raw fields and adds the receipt and canonical index. That
shape is the RumaQ contract's decision and is not restated here.

### 2.3 Public database (v1 schema, at snapshot)

`price_products` had `id` (UUID), `product_key`, `name`, `brand`, `unit`, `category`,
`first_seen_at`, `last_seen_at`. `price_observations` carried price,
`effective_unit_price`, `unit_qty` / `unit_qty_unit` / `unit_price`, promo fields, valid
dates, `match_method`, `match_confidence`, `brochure_url`, `source_url`, `taxo_version`,
and `scraped_at`. Observations were already the right home for price/promo/source
evidence; products lacked canonical metadata and field provenance.

## 3. Audit findings

All figures in this section are the 2026-11-04 v1 snapshot (2,056 entries); they are a
dated baseline, not today's counts.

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

The table is a proxy for per-store extraction quality: `brand` and `unit` are entry-level
and frozen at first sighting (see 3.5), so an entry last seen at Alfamart may have been
founded elsewhere. It still shows the dominant gap: entries last seen at Alfamart are
almost entirely missing brand and unit, and they are the largest group in the catalog
(830 of 2,056 entries, 40.4%). A product first founded there does not later inherit
better metadata from Superindo/Indomaret.

### 3.3 Units

1,174 entries have a unit; 882 do not.

- 1,003 of the 1,174 are parseable numeric units.
- 171 are not parseable by the current numeric parser.
- 53 are pack-style (`N x M`).

Common forms are inconsistent: `100 g`, `100gr`, `1kg`, `250gram`, `100ML`, `10's`,
`1pcs`, `450-550gram`, `pck`, `tpk`. A structured size cannot be derived reliably from
the current string alone; ranges and pack counts need explicit handling.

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

### 3.5 First-sighting freeze

In the v1 catalog measured here, the entry was created once and enriched never: `name`,
`brand`, and `unit` were written from the first sighting, and later sightings only updated
price, store, and `nameVariants`. Two consequences are visible in the numbers:

- a product founded by a store with no brand or unit stays incomplete even when a richer
  store sees it later — the Alfamart group in 3.2 never inherits Superindo's or
  Indomaret's brand/unit;
- because the fields are entry-level, the per-store table is only a proxy for the store
  whose sighting founded an entry, and that store is not recorded.

The freeze is why "48.1% no brand" and "42.9% no unit" are not just extraction misses:
they are sticky, and no later evidence could repair the entry in this snapshot. v2 keeps
`rawName`/`rawBrand`/`rawUnit` on every observation and moves the canonical values to the
backend, so this is a property of the v1 baseline, not a ceiling on today's catalog.

### 3.6 Missing everywhere

There was no `description` field anywhere; no explicit `productType` or `variant`; no
full structured size; no verified aliases; no product-level `status`; no
`metadataVersion`; and no field-level provenance saying which observation supplied a
canonical value. The public `category` is nullable and is not carried in the pipeline
catalog.

## 4. Audit finding → RumaQ contract field

Each finding is answered by an already-settled field or rule in the RumaQ contract. This
table is a pointer for #21, not a proposal: the contract wins.

| Audit finding (2026-11-04 v1 snapshot)                                                                                                                                                            | Where the RumaQ contract answers it                                                                                                                                                  |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `name` is the first raw OCR sighting, never promoted; 681 entries (33.1%) all-caps-ish, 645 (31.4%) with retailer abbreviations                                                                   | `canonicalName` is backend/admin-owned; the raw name stays evidence as `rawName` and becomes a candidate alias. The rename path shipped under RumaQ#423.                             |
| `brand` is frozen at first sighting; 988 entries (48.1%) have none                                                                                                                                | `brand` belongs to the canonical product; missing metadata surfaces as product `status`, not as a confirmed product with a silent hole                                               |
| `unit` frozen; 882 entries (42.9%) have none, 171 strings the numeric parser cannot read, 53 are pack-style                                                                                       | `rawUnit` stays raw on the observation; the canonical side carries structured `size`; `unitQty`/`unitQtyUnit` carry the normalized observation quantity                              |
| Ranges (`450-550gram`) and pack counts (`N x M`) cannot be expressed as one unit string                                                                                                           | `size.quantityMin` / `quantityMax` for ranges; `size.packCount` and `size.totalQuantity` for packs (midpoint is never guessed)                                                       |
| `nameVariants` over-merges: 453 entries (22.0%) carry more than one name — FILMA with Sania/Sunco, Ayam Broiler cuts, Whiskas kitten/dry/wet/80 g, SGM 600 g/900 g/1.5 kg + ISOPRO, Beras bundles | Aliases from observations are candidates only and are admin-approved before use; no auto-merge on name/alias; only approved aliases enter the index                                  |
| 12 normalized names sit under different `productKey`s (under-merge from first-name/OCR variance)                                                                                                  | `productKey` is the frozen join key; a new key creates a provisional product, an alias collision becomes an admin review item, and identity/merge decisions stay backend/admin-owned |
| No stable identity: `productKey` is derived from the mutable raw name                                                                                                                             | `id` (backend UUID) is the identity; the ingest receipt maps `productKey → productId`; `productKey` is frozen                                                                        |
| No product `status`, no `metadataVersion`, no field provenance                                                                                                                                    | `status` (`canonical`/`provisional`/`needs_review`) and `metadataVersion` on the product; per-observation raw fields + `matchMethod`/`matchConfidence` retain the evidence           |
| Price lives on the catalog entry as a last-price anchor                                                                                                                                           | Price/promo are observation fields; the contract's ownership table keeps them out of canonical metadata                                                                              |
| No `description`; no explicit `productType`/`variant` (both embedded in the name); `category` nullable and absent from the catalog                                                                | `description`, `productType`, and `variant` are backend/admin-owned; `category` stays a pipeline proposal with `taxoVersion` and backend null-fill                                   |
| `nameVariants` is capped at 10; only 3 entries reached the cap, so the local catalog does not hold the full raw history                                                                           | Raw names are retained per observation in the v2 stream, not only in the capped local list                                                                                           |
| 1,918 entries (93.3%) are single-store; 804 (39.1%) were seen once                                                                                                                                | Alias evidence is per store (`storeSlug` on the alias) and a first observation creates a provisional product — single-store entries are expected, not modelled around                |

## 5. What the evidence leaves open (this side, #21)

Settled in RumaQ and not reopened here: ownership, the v2 payload, the receipt, the
canonical index and its freshness, alias approval, status semantics, range/pack handling,
and the reset/rollout sequence. Everything below is pipeline work that the audit measures
but does not decide.

- **Over-merge classification.** The method for splitting the 453 multi-variant entries
  into same-product vs different-product is documented above; the actual split list is
  future work for #21 plus admin review.
- **Unit parser coverage.** The 171 unreadable and 53 pack-style strings are parser work
  feeding `unitQty`/`unitQtyUnit`; ranges need the min/max path.
- **Extraction quality per store.** Alfamart's near-total brand/unit loss (93.5% / 93.7%)
  is an extraction problem, not a naming problem, and it dominates the catalog
  (830 of 2,056 entries).
- **Normalization quality.** Whether AI-assisted naming (#21) handles the 22.0%
  multi-variant and 31.4% abbreviation load without adding new merges — measured, not
  decided here.
- **Review throughput.** 453 multi-variant entries plus 12 under-merged names is the
  alias/merge backlog this audit implies for admin review. RumaQ#423 shipped rename only;
  merge/split remains a separate follow-up.

## 6. Baseline numbers to re-measure

| Metric                                   | v1 baseline (2026-11-04) |
| ---------------------------------------- | -----------------------: |
| Brand coverage                           |                    51.9% |
| Unit coverage                            |                    57.1% |
| Unit strings the numeric parser reads    |              1,003/1,174 |
| Entries with more than one recorded name |                    22.0% |
| Entries with retailer abbreviations      |                    31.4% |
| Entries with all-caps-ish names          |                    33.1% |
| Single-store entries                     |                    93.3% |
| Seen-once entries                        |                    39.1% |
| Normalized names under more than one key |                       12 |

Re-measure the same set against v2-era output (contract v2, qwen embeddings, taxonomy
v0.4); these are the before/after numbers for #21. The contract's own acceptance criteria
are checked in RumaQ and are not duplicated here.

## 7. Related

- [ahaqqu/RumaQ-pipeline#21](https://github.com/ahaqqu/RumaQ-pipeline/issues/21) — product
  identity: canonical naming standard + AI-assisted normalization (this document is its
  evidence base).
- [ahaqqu/RumaQ#423](https://github.com/ahaqqu/RumaQ/issues/423) — admin rename with
  stable identity, aliases, and audit (shipped).
- [ahaqqu/RumaQ-pipeline#22](https://github.com/ahaqqu/RumaQ-pipeline/issues/22) — verifier
  benchmark (Jev vs Gemini), the ambiguity safety net for matching. The committed
  [decision benchmark](https://github.com/ahaqqu/RumaQ-pipeline/blob/main/benchmarks/decisions/report.md)
  measures Jev as the category decider — a different task.
- [ahaqqu/RumaQ#424](https://github.com/ahaqqu/RumaQ/pull/424) —
  [`docs/plan/pipeline-contract.md`](https://github.com/ahaqqu/RumaQ/blob/main/docs/plan/pipeline-contract.md),
  the canonical boundary and target model.
- [`docs/PRODUCT_METADATA.md`](https://github.com/ahaqqu/RumaQ/blob/main/docs/PRODUCT_METADATA.md)
  — the product-level explanation of that contract.
- [ahaqqu/RumaQ#453](https://github.com/ahaqqu/RumaQ/pull/453) —
  [`contract/src/index.ts`](https://github.com/ahaqqu/RumaQ/blob/main/contract/src/index.ts),
  the executable schemas; this repo vendors the contract under `contract/` at a pinned SHA.
