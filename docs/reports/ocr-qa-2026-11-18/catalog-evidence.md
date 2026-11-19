# Catalog-store evidence — RumaQ-pipeline issue #160

Read-only evidence collection for the CATALOG (structured, no-OCR) stores. No repository or production state was changed.

## 1. Method, sample and SQL

- **Source of truth:** production Cloudflare D1 `rumaq`, remote; tables `price_observations o`, `price_products p`, `price_sources s`.
- **Sample:** latest 10 observations per store, ranked by `observed_date DESC, scraped_at DESC, id`; fewer than 10 means all. **40 rows** total: astro 10, alfamart 10, lotte-grosir 10, tip-top 10.
- **Dates:** astro/alfamart/lotte-grosir samples are all `observed_date = 2026-11-17`; tip-top spans 2026-11-15 → 2026-11-17 (only 3 rows exist for 11-17).
- **Verification:** live fetch of the `source_url` pages (`curl -L --max-time 30 -A "Mozilla/5.0"`). Astro and Tip Top were readable from static HTML; each Alfamart campaign URL was rendered once in the already-installed Chromium via `playwright-core`; Lotte was checked with the root page plus `?page=3` and `?page=15` (remaining Lotte page URLs were not separately fetched because pagination was not honoured and subsequent requests were geo-blocked). No retry loops. Product name, price, promo badge/strikethrough, unit and campaign period were read from the returned page.
- **Not used:** RumaQ `/api/brochures/...` R2 evidence URLs (auth-gated) and any `.env`/secret material.
- **Structured-row check:** all 40 rows have `ocr_model = NULL` and `page = NULL`, confirming these are structured catalog rows, not OCR rows.
- **Verdict rule used here:** `match` = published name/price/unit/promo reconcile with the live source (missing ancillary fields are listed as flags); `mismatch` = a published identity or value contradicts the source, or the canonical product is the wrong brand/variant/pack; `unverifiable` = the live page cannot reproduce the row (page parameter ignored, campaign rotated, empty page, geo-block).

```sql
WITH r AS (
  SELECT o.*, s.slug AS store,
         ROW_NUMBER() OVER (PARTITION BY s.slug ORDER BY o.observed_date DESC, o.scraped_at DESC, o.id) AS rn
  FROM price_observations o
  JOIN price_sources s ON s.id = o.source_id
  WHERE s.slug IN ('astro','alfamart','lotte-grosir','tip-top')
)
SELECT r.rn, r.store, r.id AS observation_id, r.product_id, r.observed_date, r.scraped_at,
       r.raw_name, r.raw_brand, r.raw_unit,
       r.price, r.member_price, r.effective_unit_price, r.unit_qty, r.unit_qty_unit, r.unit_price,
       r.promo_type, r.promo_label, r.valid_from, r.valid_until,
       r.match_method, r.match_confidence,
       r.brochure_url, r.source_url, r.page, r.ocr_model,
       p.name AS product_name, p.brand AS product_brand, p.unit AS product_unit,
       p.product_key, p.category
FROM r JOIN price_products p ON p.id = r.product_id
WHERE r.rn <= 10
ORDER BY r.store, r.rn
```

### Sample outcome

| Store | Rows | match | mismatch | unverifiable | Unique `source_url` in sample | Page type |
|---|---:|---:|---:|---:|---:|---|
| astro | 10 | 9 | 1 | 0 | 4 | Category listing (server-rendered) |
| alfamart | 10 | 9 | 1 | 0 | 8 | Campaign landing page (Nuxt JS) |
| lotte-grosir | 10 | 0 | 2 | 8 | 9 | Paginated wholesale promo page (Next.js) |
| tip-top | 10 | 5 | 2 | 3 | 2 | Campaign page (static HTML) |
| **total** | **40** | **23** | **6** | **11** | — | — |

The 6 mismatches are all identity/variant errors (wrong canonical brand, flavour or pack); no verified price or size value contradicts its source page. Separately, 10/10 Alfamart rows publish NULL `valid_from`/`valid_until` although the campaign page states the period.

### Systemic field gaps in the 40-row sample

| Field | Rows lacking it | Stores |
|---|---:|---|
| `raw_brand` NULL | 40/40 | all |
| canonical `p.brand` NULL | 38/40 | astro 10, alfamart 10, lotte-grosir 10, tip-top 8 |
| canonical `p.unit` NULL | 23/40 | alfamart 10, lotte-grosir 10, tip-top 3 |
| `valid_from`/`valid_until` NULL | 30/40 | astro 10, alfamart 10, lotte-grosir 10 |
| `raw_unit` NULL | 23/40 | alfamart 10, lotte-grosir 10, tip-top 3 |
| `member_price` NULL | 40/40 | no member prices in this sample (not necessarily an error) |

## 2.1 Astro — 10 rows

10 latest rows, all `observed_date=2026-11-17`. `source_url` is a **category listing page** (e.g. `/c/kebutuhan-pokok-2721/beras-lokal-5858`), server-rendered with current price, badge % and strikethrough where present. No campaign validity dates exist on the page, so NULL `valid_from`/`valid_until` is expected for this source type.

| # | Raw name / brand / unit (D1) | Published price (member) | Source check (URL + snippet) | Verdict | Reason / flags |
|---:|---|---|---|---|---|
| 1 | **Dada Ayam Boneless Astro Farm**<br>brand: `NULL` · unit: `450-550gram` | Rp 34.900 | <https://www.astronauts.id/c/ayam-unggas-7179/ayam-parting-7181><br>Card: Rp34.900 — "Dada Ayam Boneless Astro Farm" — 450-550gram (no badge/strikethrough) | **match** | Price and 450-550gram unit match the category card; canonical name identical.<br>flags: `brand_missing` |
| 2 | **Tropicana Slim Beras Porang Instan**<br>brand: `NULL` · unit: `1000gram` | Rp 213.800 | <https://www.astronauts.id/c/kebutuhan-pokok-2721/beras-lokal-5858><br>Card: 6% badge, Rp225.800 struck → Rp213.800 — "Tropicana Slim Beras Porang Instan" — 1000gram | **match** | Price, 1000gram and Diskon 6% match; canonical drops "Instan" but is the same 1 kg line.<br>flags: `brand_missing`, `canonical_variant` |
| 3 | **Sayap Ayam Middle Wing Astro Farm**<br>brand: `NULL` · unit: `450-550gram` | Rp 28.500 | <https://www.astronauts.id/c/ayam-unggas-7179/ayam-parting-7181><br>Card: Rp28.500 — "Sayap Ayam Middle Wing Astro Farm" — 450-550gram | **match** | Price and unit match; canonical name identical.<br>flags: `brand_missing` |
| 4 | **Beeru Beras Porang Hitam Box 7 sachets x 40gr**<br>brand: `NULL` · unit: `280gram` | Rp 46.200 | <https://www.astronauts.id/c/kebutuhan-pokok-2721/beras-import-5859><br>Card: 32% badge, Rp67.800 struck → Rp46.200 — "Beeru Beras Porang Hitam Box 7 sachets x 40gr" — 280gram | **match** | Price, 280gram and Diskon 32% match; canonical name identical.<br>flags: `brand_missing` |
| 5 | **Putri Koki Hijau Beras Khusus**<br>brand: `NULL` · unit: `5kg` | Rp 97.900 | <https://www.astronauts.id/c/kebutuhan-pokok-2721/beras-lokal-5858><br>Card: Rp97.900 — "Putri Koki Hijau Beras Khusus" — 5kg | **match** | Price and 5kg unit match; canonical name identical.<br>flags: `brand_missing` |
| 6 | **Tropical Minyak Goreng Botol**<br>brand: `NULL` · unit: `2liter` | Rp 48.000 | <https://www.astronauts.id/c/kebutuhan-pokok-2721/minyak-goreng-25060><br>Card: Rp48.000 — "Tropical Minyak Goreng Botol" — 2liter | **match** | Price and 2liter unit match; canonical name identical.<br>flags: `brand_missing` |
| 7 | **Tropicana Slim Beras Porang Instan Golden Ube 7 sachets**<br>brand: `NULL` · unit: `280gram` | Rp 83.900 | <https://www.astronauts.id/c/kebutuhan-pokok-2721/beras-lokal-5858><br>Card: 4% badge, Rp87.300 struck → Rp83.900 — "Tropicana Slim Beras Porang Instan Golden Ube 7 sachets" — 280gram | **match** | Price, 280gram and Diskon 4% match; canonical name identical.<br>flags: `brand_missing` |
| 8 | **Beeru Beras Porang 7 sachets x 40gr**<br>brand: `NULL` · unit: `1pcs` | Rp 62.500 | <https://www.astronauts.id/c/kebutuhan-pokok-2721/beras-import-5859><br>Card: 5% badge, Rp65.700 struck → Rp62.500 — "Beeru Beras Porang 7 sachets x 40gr" — 1pcs | **match** | Price and Diskon 5% match; source itself labels the pack "1pcs" (size only in the name).<br>flags: `brand_missing`, `unit_odd` |
| 9 | **Bimoli Special Minyak Goreng Pouch**<br>brand: `NULL` · unit: `2liter` | Rp 48.000 | <https://www.astronauts.id/c/kebutuhan-pokok-2721/minyak-goreng-25060><br>Card: Rp48.000 — "Bimoli Special Minyak Goreng Pouch" (2 liter card; no unit line) | **mismatch** | Price/size match the Special card, but canonical is the non-Special "Bimoli Minyak Goreng Pouch" (different variant).<br>flags: `wrong_canonical`, `brand_missing` |
| 10 | **Sania Royale Pure Soya Oil Botol**<br>brand: `NULL` · unit: `1liter` | Rp 53.500 | <https://www.astronauts.id/c/kebutuhan-pokok-2721/minyak-goreng-25060><br>Card: Rp53.500 — "Sania Royale Pure Soya Oil Botol" — 1liter | **match** | Price and 1liter unit match; canonical name identical.<br>flags: `brand_missing` |

## 2.2 Alfamart — 10 rows

10 latest rows, all `observed_date=2026-11-17`. `source_url` is an **Alfagift campaign landing page** (e.g. `Tebus-Murah-Cap-Lang-1-30-November-2026`). Static HTML is only a Nuxt shell; each page was rendered once headlessly. Cards expose original price, promo price and period in the page title/body.

| # | Raw name / brand / unit (D1) | Published price (member) | Source check (URL + snippet) | Verdict | Reason / flags |
|---:|---|---|---|---|---|
| 1 | **Cap Lang Minyak Telon Lang 150 ml**<br>brand: `NULL` · unit: `NULL` | Rp 37.500 | <https://alfagift.id/promo/Tebus-Murah-Cap-Lang-1-30-November-2026><br>Campaign "Tebus Murah Cap Lang 1-30 November 2026"; card 29% badge, Rp53.100 struck → Rp37.500 | **match** | Promo price and Diskon 29% match; valid_from/valid_until NULL although campaign period is 1-30 Nov 2026.<br>flags: `validity_missing`, `brand_missing`, `unit_missing`, `js_rendered` |
| 2 | **Alamii Snack Anak Yogurt Stroberi Puffs 25 g**<br>brand: `NULL` · unit: `NULL` | Rp 18.500 | <https://alfagift.id/promo/Little-Food-Adventures-1-30-November-2026><br>Campaign "Little Food Adventures 1-30 November 2026"; card 12% badge, Rp21.000 struck → Rp18.500 | **match** | Promo price and Diskon 12% match; valid dates NULL despite 1-30 Nov period.<br>flags: `validity_missing`, `brand_missing`, `unit_missing`, `js_rendered` |
| 3 | **Indomie Mi Instan Goreng Jumbo 129 g**<br>brand: `NULL` · unit: `NULL` | Rp 4.200 | <https://alfagift.id/promo/BKUA-1-November---15-Desember-2026><br>Campaign "BKUA 1 November - 15 Desember 2026"; card 5% badge, Rp4.400 struck → Rp4.200 | **match** | Promo price and Diskon 5% match; valid dates NULL despite 1 Nov-15 Dec period.<br>flags: `validity_missing`, `brand_missing`, `unit_missing`, `js_rendered` |
| 4 | **Floaty Snack Bantal Rasa Terserah 60 g**<br>brand: `NULL` · unit: `NULL` | Rp 10.000 | <https://alfagift.id/promo/Waktunya-Teman-Ngemil-1-30-November><br>Campaign "Waktunya Teman Ngemil 1-30 November"; card single price Rp10.000, no badge | **match** | Price matches and no promo is claimed; valid dates NULL despite 1-30 Nov period.<br>flags: `validity_missing`, `brand_missing`, `unit_missing`, `js_rendered` |
| 5 | **Dextone Instant Glue Universal Lem Tetes Sepatu 20 g**<br>brand: `NULL` · unit: `NULL` | Rp 32.900 | <https://alfagift.id/promo/Stow-&-Tell-1-30-November><br>Campaign "Stow & Tell 1-30 November"; card 42% badge, Rp56.800 struck → Rp32.900 | **match** | Promo price and Diskon 42% match; valid dates NULL despite 1-30 Nov period.<br>flags: `validity_missing`, `brand_missing`, `unit_missing`, `js_rendered` |
| 6 | **Omo Crunch It Camilan Anak Cokelat Pouch 25 g**<br>brand: `NULL` · unit: `NULL` | Rp 19.500 | <https://alfagift.id/promo/Little-Food-Adventures-1-30-November-2026><br>Campaign "Little Food Adventures 1-30 November 2026"; card 9% badge, Rp21.500 struck → Rp19.500 | **match** | Promo price and Diskon 9% match; valid dates NULL despite 1-30 Nov period.<br>flags: `validity_missing`, `brand_missing`, `unit_missing`, `js_rendered` |
| 7 | **Disney Princess Sisir Assorted**<br>brand: `NULL` · unit: `NULL` | Rp 19.900 | <https://alfagift.id/promo/Mandiri-VA-Bonus-A-Poin-16-30-November><br>Campaign "Mandiri VA Bonus A-Poin 16-30 November"; card 43% badge, Rp34.900 struck → Rp19.900 | **match** | Promo price and Diskon 43% match; valid dates NULL despite 16-30 Nov period.<br>flags: `validity_missing`, `brand_missing`, `unit_missing`, `js_rendered` |
| 8 | **Aqua Air Mineral Galon (Isi Ulang) 19 L**<br>brand: `NULL` · unit: `NULL` | Rp 25.000 | <https://alfagift.id/promo/Cashback-Lagi-1-30-November-2026><br>Campaign "Cashback Lagi 1-30 November 2026"; card single price Rp25.000, no badge | **match** | Price matches and no promo is claimed; valid dates NULL despite 1-30 Nov period.<br>flags: `validity_missing`, `brand_missing`, `unit_missing`, `js_rendered` |
| 9 | **Hannochs Alfa Lampu Bohlam LED Multipack 6 Watt**<br>brand: `NULL` · unit: `NULL` | Rp 48.900 | <https://alfagift.id/promo/Stow-&-Tell-1-30-November><br>Campaign "Stow & Tell 1-30 November"; card 41% badge, Rp83.000 struck → Rp48.900 | **match** | Promo price and Diskon 41% match; valid dates NULL despite 1-30 Nov period.<br>flags: `validity_missing`, `brand_missing`, `unit_missing`, `js_rendered` |
| 10 | **Lux Botanicals Sabun Mandi Cair Bright Bluebell 580 ml**<br>brand: `NULL` · unit: `NULL` | Rp 36.900 | <https://alfagift.id/promo/Warehouse-Big-Sale-1-30-November-2026><br>Campaign "Warehouse Big Sale 1-30 November 2026"; card 41% badge, Rp62.900 struck → Rp36.900 for "Lux Botanicals Sabun Mandi Cair Bright Bluebell 580 ml" | **mismatch** | Price/size match, but canonical is "Lux Botanicals Sabun Mandi Cair Soft Rose 580 ml" (wrong variant, embedding 0.9036).<br>flags: `wrong_canonical`, `validity_missing`, `brand_missing`, `unit_missing`, `js_rendered` |

## 2.3 Lotte Grosir — 10 rows

10 latest rows, all `observed_date=2026-11-17`. `source_url` is a **paginated wholesale promo page** (`/promo-detail/harga-spesial?page=N`). The Next.js page does not honour `page=N` on document load: `?page=3` rendered identical content to the root (first 20 price-sorted items) and `?page=15` returned HTTP 500 for the document request while still rendering that first page. Repeated visits were answered with `GEO_RESTRICTED_ACCESS` (`Kode Error: GEO_RESTRICTED_ACCESS`).

| # | Raw name / brand / unit (D1) | Published price (member) | Source check (URL + snippet) | Verdict | Reason / flags |
|---:|---|---|---|---|---|
| 1 | **OKKY JELLY DRINK JAMBU 24X150 ML**<br>brand: `NULL` · unit: `NULL` | Rp 19.900 | <https://order.lottemart.co.id/promo-detail/harga-spesial?page=19><br>?page=3 and root render identical first-page content (price-ascending, 20 items); ?page=15 returned HTTP 500; OKKY not present on the returned page. | **mismatch** | Canonical is BLACKCRN (blackcurrant) vs raw JAMBU (guava); ?page=19 is not reproducible. Rp19.900 for 24×150 ml (≈Rp553/150 ml) is implausibly low.<br>flags: `wrong_canonical`, `source_unverifiable`, `brand_missing`, `unit_missing`, `suspicious_price` |
| 2 | **MY BABY MINYAK TELON PLUS 60 ML/57ML**<br>brand: `NULL` · unit: `NULL` | Rp 14.600 | <https://order.lottemart.co.id/promo-detail/harga-spesial?page=15><br>?page=15 returned HTTP 500 to the browser document request; rendered content is the first page; My Baby not present. | **mismatch** | Canonical is Cap Lang Minyak Telon Lang Plus 60 ml vs raw My Baby Minyak Telon Plus 60/57 ml (wrong brand); price unverifiable.<br>flags: `wrong_canonical`, `source_unverifiable`, `brand_missing`, `unit_missing` |
| 3 | **BAGUS FRESH99 FLOOR CR CITRONLA JRG4.25l**<br>brand: `NULL` · unit: `NULL` | Rp 77.900 | <https://order.lottemart.co.id/promo-detail/harga-spesial?page=36><br>?page=36: not fetched individually; Lotte pagination is not reproducible (?page=3 == root, ?page=15 returned 500), and the sampled product is absent from the returned first page. Repeated visits returned GEO_RESTRICTED_ACCESS. | **unverifiable** | Page parameter is ignored by the live page, so this row cannot be tied to the published URL; no price contradiction observed.<br>flags: `source_unverifiable`, `brand_missing`, `unit_missing` |
| 4 | **KENT MICROFIBER CLOTH PK-30/3S**<br>brand: `NULL` · unit: `NULL` | Rp 17.900 | <https://order.lottemart.co.id/promo-detail/harga-spesial?page=17><br>?page=17: not fetched individually; Lotte pagination is not reproducible (?page=3 == root, ?page=15 returned 500), and the sampled product is absent from the returned first page. Repeated visits returned GEO_RESTRICTED_ACCESS. | **unverifiable** | Page parameter is ignored by the live page, so this row cannot be tied to the published URL; no price contradiction observed.<br>flags: `source_unverifiable`, `brand_missing`, `unit_missing` |
| 5 | **MC.LEWIS MAYONNAISE MANIS 1KG**<br>brand: `NULL` · unit: `NULL` | Rp 22.000 | <https://order.lottemart.co.id/promo-detail/harga-spesial?page=21><br>?page=21: not fetched individually; Lotte pagination is not reproducible (?page=3 == root, ?page=15 returned 500), and the sampled product is absent from the returned first page. Repeated visits returned GEO_RESTRICTED_ACCESS. | **unverifiable** | Page parameter is ignored by the live page, so this row cannot be tied to the published URL; no price contradiction observed.<br>flags: `source_unverifiable`, `brand_missing`, `unit_missing` |
| 6 | **PROMINA BBR CHEEZY CHICK BROCOLI 120GR**<br>brand: `NULL` · unit: `NULL` | Rp 15.200 | <https://order.lottemart.co.id/promo-detail/harga-spesial?page=16><br>?page=16: not fetched individually; Lotte pagination is not reproducible (?page=3 == root, ?page=15 returned 500), and the sampled product is absent from the returned first page. Repeated visits returned GEO_RESTRICTED_ACCESS. | **unverifiable** | Page parameter is ignored by the live page, so this row cannot be tied to the published URL; no price contradiction observed.<br>flags: `source_unverifiable`, `brand_missing`, `unit_missing` |
| 7 | **SIMBA CHOCO CHIPS COKLAT BOX 300gr**<br>brand: `NULL` · unit: `NULL` | Rp 32.300 | <https://order.lottemart.co.id/promo-detail/harga-spesial?page=26><br>?page=26: not fetched individually; Lotte pagination is not reproducible (?page=3 == root, ?page=15 returned 500), and the sampled product is absent from the returned first page. Repeated visits returned GEO_RESTRICTED_ACCESS. | **unverifiable** | Page parameter is ignored by the live page, so this row cannot be tied to the published URL; no price contradiction observed.<br>flags: `source_unverifiable`, `brand_missing`, `unit_missing` |
| 8 | **BAGUS WITHOUT CASE W-3338 2 PC**<br>brand: `NULL` · unit: `NULL` | Rp 25.300 | <https://order.lottemart.co.id/promo-detail/harga-spesial?page=23><br>?page=23: not fetched individually; Lotte pagination is not reproducible (?page=3 == root, ?page=15 returned 500), and the sampled product is absent from the returned first page. Repeated visits returned GEO_RESTRICTED_ACCESS. | **unverifiable** | Page parameter is ignored by the live page, so this row cannot be tied to the published URL; no price contradiction observed.<br>flags: `source_unverifiable`, `brand_missing`, `unit_missing` |
| 9 | **SO KLIN LIQ SOFTERGENT PCH 750ML**<br>brand: `NULL` · unit: `NULL` | Rp 14.500 | <https://order.lottemart.co.id/promo-detail/harga-spesial?page=15><br>?page=15: not fetched individually; Lotte pagination is not reproducible (?page=3 == root, ?page=15 returned 500), and the sampled product is absent from the returned first page. Repeated visits returned GEO_RESTRICTED_ACCESS. | **unverifiable** | Page parameter is ignored by the live page, so this row cannot be tied to the published URL; no price contradiction observed.<br>flags: `source_unverifiable`, `brand_missing`, `unit_missing` |
| 10 | **PRISTINE WATER PH 8.6 600 ML**<br>brand: `NULL` · unit: `NULL` | Rp 4.600 | <https://order.lottemart.co.id/promo-detail/harga-spesial?page=3><br>?page=3 and the root render identical first-page text; visible card is "PRISTINE WATER PH 8.6 400 ML" Rp3.200 (struck Rp3.900), not the 600 ml row. | **unverifiable** | 600 ml variant not visible on the reproducible page; Rp4.600 is plausible vs the 400 ml Rp3.200 but unconfirmed.<br>flags: `source_unverifiable`, `brand_missing`, `unit_missing` |

## 2.4 Tip Top — 10 rows

Latest 10 rows span `observed_date` 2026-11-15 → 2026-11-17 (only 3 rows exist on 11-17). `source_url` is a **campaign page**: `promo-products/katalog` (16-30 Nov 2026) or `promo-products/jsm` (13-15 Nov 2026, now empty). Both are static HTML; katalog is directly verifiable, JSM is not.

| # | Raw name / brand / unit (D1) | Published price (member) | Source check (URL + snippet) | Verdict | Reason / flags |
|---:|---|---|---|---|---|
| 1 | **Greenfields Fresh Milk Low Fat 950ml**<br>brand: `NULL` · unit: `ktk` | Rp 31.175 | <https://www.tiptop.co.id/promo-products/katalog><br>Katalog page: "Promo Katalog Periode 16-30 November 2026"; "Greenfields Fresh Milk Low Fat 950ml Rp. 31.175 Promo Harga /ktk" | **match** | Price, raw_unit ktk and 16-30 Nov validity match; canonical is the TPK variant of the same Greenfields line.<br>flags: — |
| 2 | **Karaboga Tepung Terigu Serbaguna 1kg**<br>brand: `NULL` · unit: `bks` | Rp 9.475 | <https://www.tiptop.co.id/promo-products/katalog><br>Katalog page: "Karaboga Tepung Terigu Serbaguna 1kg Rp. 9.475 Promo Harga/bks" | **mismatch** | Canonical is "MILA TEPUNG TERIGU 1 KG" (wrong brand), while the identical raw name on 11-16 matched Karaboga correctly via solo.<br>flags: `wrong_canonical`, `brand_missing`, `unit_missing` |
| 3 | **Milkow Actigrow Susu Anak 1+ Madu Toples 900gr**<br>brand: `NULL` · unit: `tpls` | Rp 63.975 | <https://www.tiptop.co.id/promo-products/katalog><br>Katalog page: "Milkow Actigrow Susu Anak 1+ Madu Toples 900gr Rp. 63.975 Promo Harga /tpls" | **match** | Price, toples unit and 16-30 Nov validity match; canonical name identical.<br>flags: `brand_missing` |
| 4 | **Milkow Actigrow Susu Anak 1+ Madu Toples 900gr**<br>brand: `NULL` · unit: `tpls` | Rp 63.975 | <https://www.tiptop.co.id/promo-products/katalog><br>Same 16-30 Nov katalog entry as row 3, observed on 2026-11-16 | **match** | Values match, but this is the same product/campaign row re-observed on consecutive dates (11-16 and 11-17).<br>flags: `duplicate_campaign_observation`, `brand_missing` |
| 5 | **Greenfields Fresh Milk Low Fat 950ml**<br>brand: `NULL` · unit: `ktk` | Rp 31.175 | <https://www.tiptop.co.id/promo-products/katalog><br>Same 16-30 Nov katalog entry as row 1, observed on 2026-11-16 | **match** | Values match, but same product/campaign row re-observed on 11-16 and 11-17.<br>flags: `duplicate_campaign_observation` |
| 6 | **Karaboga Tepung Terigu Serbaguna 1kg**<br>brand: `NULL` · unit: `bks` | Rp 9.475 | <https://www.tiptop.co.id/promo-products/katalog><br>Same 16-30 Nov katalog entry as row 2, observed on 2026-11-16 | **match** | Values match and canonical is Karaboga here — inconsistent with row 2 for the identical raw name.<br>flags: `duplicate_campaign_observation`, `brand_missing` |
| 7 | **Belfoods Chicken Nugget Ceria 450gr**<br>brand: `NULL` · unit: `bks` | Rp 35.875 | <https://www.tiptop.co.id/promo-products/katalog><br>Current katalog page is "Periode 16-30 November 2026" and does not list Belfoods; the 1-15 Nov katalog is no longer served. | **unverifiable** | Historical 1-15 Nov campaign content is gone, so price/validity cannot be checked now.<br>flags: `campaign_rotated`, `brand_missing` |
| 8 | **Jeruk Ponkam**<br>brand: `NULL` · unit: `NULL` | Rp 2.750 | <https://www.tiptop.co.id/promo-products/jsm><br>JSM page now renders: "Maaf, Belum ada promo untuk saat ini" (no product list). | **unverifiable** | 13-15 Nov JSM content is no longer served; promo_label holds "/100gr" (unit basis), not a promo label.<br>flags: `source_unverifiable`, `promo_label_field_misuse` |
| 9 | **Ayam Nanas Karkas**<br>brand: `NULL` · unit: `NULL` | Rp 52.400 | <https://www.tiptop.co.id/promo-products/jsm><br>JSM page now renders: "Maaf, Belum ada promo untuk saat ini" (no product list). | **unverifiable** | 13-15 Nov JSM content is no longer served; promo_label holds "/ekor" (unit basis), not a promo label.<br>flags: `source_unverifiable`, `promo_label_field_misuse` |
| 10 | **Udang Vaname AK 70**<br>brand: `NULL` · unit: `NULL` | Rp 8.500 | <https://www.tiptop.co.id/promo-products/jsm><br>JSM page now renders: "Maaf, Belum ada promo untuk saat ini"; row price is per /100gr while canonical is a "PROMO BOX". | **mismatch** | Raw AK 70 is sold /100gr at Rp8.500, but canonical is "UDANG VANAME AK 60-70 PROMO BOX" with unit box — unit/price basis mismatch.<br>flags: `wrong_canonical`, `source_unverifiable`, `promo_label_field_misuse`, `brand_missing` |

## 3. Cross-store / source-page limitations

- **Source-page type drives verifiability.** Astro publishes a live category listing with price and discount badge; it reconciles 1:1 with the catalog row but has no campaign dates. Alfamart publishes campaign landing pages whose card prices reconcile, but the campaign period exists only in the page title/body while the catalog row stores NULL dates. Tip Top publishes campaign pages that are static and cheap to check, but the JSM page is emptied after the campaign window. Lotte Grosir publishes a paginated wholesale page whose `page=` parameter is not honoured on load, so a row cannot be reproduced from its own `source_url`.
- **Lotte reproduction failure is not a price observation.** The first rendered page is price-ascending and contains 20 items; rows on pages 15/19/21/36 are not on that page. `?page=15` returned a 500 document response, and subsequent visits were geo-restricted. The closest visible item was `PRISTINE WATER PH 8.6 400 ML` (Rp3.200 struck Rp3.900) — the sampled row is the 600 ml variant, so even that is not a direct confirmation.
- **Static-HTML emptiness is expected for Alfamart.** `curl` returns a 4.4 KB Nuxt shell with no product data; the rendered page contains product cards. Verdicts therefore rely on headless rendering, not on the raw HTTP body. No OCR was involved in any of these 40 rows (`ocr_model` NULL).
- **Date semantics differ.** Astro/lotte-grosir `source_url` targets a live listing with no stated campaign window (NULL validity is structurally correct). Alfamart/tip-top `source_url` targets a dated campaign; NULL validity (alfamart) means the period was not propagated, while tip-top carries the period correctly.
- **Brand/unit metadata is mostly not published.** `raw_brand` is NULL for all 40 rows and canonical `p.brand` is NULL for 38/40. The brand is usually inside `raw_name`; sizes are in `raw_name` for alfamart/lotte-grosir and in `raw_unit` for astro/tip-top. `p.unit` is NULL for all alfamart/lotte-grosir rows.
- **Duplicates are cross-date, not same-day.** No duplicate `(store, observed_date, product_id)` groups exist in the four stores. Tip Top re-observes the same 16-30 Nov katalog items on consecutive days (rows 1/5, 2/6, 3/4 identical), which is daily snapshotting of one campaign, not duplicate publishing within a day.
- **`promo_label` is sometimes a unit basis.** Tip Top JSM rows store `/100gr` and `/ekor` in `promo_label`; these are price bases, not promo labels.
- **Sample limits.** n=10 per store, one snapshot date for three stores, and no member prices in the sample; conclusions are about these 40 rows, not the full 11,467 catalog observations.
