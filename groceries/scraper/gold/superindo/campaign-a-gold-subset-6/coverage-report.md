# Gold Corpus Coverage Report — `superindo-campaign-a-gold-subset-6`

- **Store Code:** `superindo-jabodetabek-palembang`
- **Labeling Guide:** `v1.1`
- **Manifest SHA-256:** `1a3c5f90cd70bdad41bc82badbbe1a0c6b86ce9c8abd3b2818913ef743672a30`

## Anti-Contamination Attestation

| Metric                     | Value                     |
| -------------------------- | ------------------------- |
| `provenance`               | `ai_draft_human_verified` |
| `ocrCallsUsed`             | `6`                       |
| `paidSpendUsd`             | `0.958373`                |
| `gateC2Signed`             | `false`                   |
| `zeroAiAssistanceAttested` | `false`                   |

## Corpus Totals

| Metric                   | Count |
| ------------------------ | ----: |
| Hubs                     |     2 |
| Pages                    |     6 |
| Adjudicated pages        |     6 |
| Pending pages            |     0 |
| Total regions            |   195 |
| Priced tiles             |   163 |
| No-price regions         |    31 |
| Deliberate omissions     |     1 |
| Adjudication log entries |     2 |

## Per-Hub Breakdown

| Hub                   | Pages | Adjudicated | Priced Tiles | No-Price Regions | Deliberate Omissions |
| --------------------- | ----: | ----------: | -----------: | ---------------: | -------------------: |
| `katalog-super-hemat` |     4 |           4 |          102 |               21 |                    1 |
| `promo-koran`         |     2 |           2 |           61 |               10 |                    0 |

## Disposition × Identity Matrix (`priced_tile`)

| Disposition   | `new_product_requires_approval` | `attach_existing_approved` | `ambiguous_requires_review` | `multi_variant_quarantine` | `not_applicable` | Total |
| ------------- | ------------------------------: | -------------------------: | --------------------------: | -------------------------: | ---------------: | ----: |
| `accepted`    |                               0 |                          0 |                          98 |                          0 |                0 |    98 |
| `rejected`    |                               0 |                          0 |                           0 |                          0 |                0 |     0 |
| `blocker`     |                               0 |                          0 |                           0 |                          0 |                0 |     0 |
| `quarantined` |                               0 |                          0 |                          33 |                         32 |                0 |    65 |

## Special Conditions (`priced_tile`)

| Condition       | Count |
| --------------- | ----: |
| `memberPrice`   |    20 |
| `originalPrice` |   156 |
| `multiBuy`      |    15 |
| `quantityLimit` |    50 |
| `per100g`       |    34 |

## Deliberate Omissions by Code

| Omission Code                    | Count |
| -------------------------------- | ----: |
| `percent_discount_only_no_price` |     0 |
| `harga_mulai_multi_sku`          |     1 |
| `bundle_without_unit_clarity`    |     0 |
| `non_grocery_service`            |     0 |
| `out_of_region_callout`          |     0 |
| `illegible_source_print`         |     0 |

## Page Accounting

| Page | Hub                   | Type           | Status        | Priced Tiles | No-Price | Omissions | Evidence SHA-256 (prefix) |
| ---: | --------------------- | -------------- | ------------- | -----------: | -------: | --------: | ------------------------- |
|    2 | `katalog-super-hemat` | `product_grid` | `adjudicated` |           25 |        5 |         0 | `5be71c821b85`            |
|    3 | `katalog-super-hemat` | `product_grid` | `adjudicated` |           25 |        4 |         0 | `b52121c1c3bb`            |
|    6 | `katalog-super-hemat` | `product_grid` | `adjudicated` |           25 |        3 |         0 | `1e64363ba01e`            |
|    8 | `katalog-super-hemat` | `promo_koran`  | `adjudicated` |           27 |        9 |         1 | `d29f520f5934`            |
|   12 | `promo-koran`         | `promo_koran`  | `adjudicated` |           16 |        4 |         0 | `58ab8ea343c1`            |
|   13 | `promo-koran`         | `promo_koran`  | `adjudicated` |           45 |        6 |         0 | `feaddcb1fa27`            |
