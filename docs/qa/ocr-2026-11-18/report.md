# OCR QA Report — scraped-items correctness audit (2026-11-18)

**Task**: [RumaQ-pipeline#160](https://github.com/ahaqqu/RumaQ-pipeline/issues/160) — "check and analyze last 3 brochures (or ≥10 items) per supermarket; check all metadata fields; OCR with the auditor's own vision, compare, judge; details + recommendations for wrong items."

**Auditor**: the manager agent's own vision (GLM), independent of the pipeline's OCR (google/gemini-3.8-flash per outbox records).
**Evidence sources**: VPS `/var/lib/rumaq-scraper/` (per-store brochure images, run outboxes `run-2026-11-16*.jsonl` + `run-2026-11-17*.jsonl`, `state.json` processed-hashes, `canonical-index.json` (3,135 products), `catalog.json` (3,766 entries), `rejected-items.log` (523 rows)), plus live-site replays (Lotte order-site action POST; astronauts.id / tiptop.co.id / alfagift.id HTML).

**Method note (important for judging disputes)**: full-page brochure renders at ~700px are NOT reliable for digit-level reads — several of the auditor's first-pass full-page reads were wrong and were corrected by cropping the block at native resolution (2,481×3,508 source images) before being reported. Every price disagreement below was resolved by crop, not by the full-page read.

---

## Executive summary

| Store | Latest brochures/items checked | Items verified | Extraction verdict | Headline findings |
| --- | --- | --- | --- | --- |
| superindo | PROMO WEB 16 NOV — FRESH (19 items) + P2 (27 items) | 46/46 names+prices+originals+chips+limits | **PASS (excellent)** | F4 dated promo chips, F5 carton price basis |
| indomaret | PalingMurah-12Nov-2 page 03 | 1/1 (page genuinely holds one product) | **PASS** | — |
| yogya | Yomart Leaflet_46 p1 (21 blocks) + p2 (16 blocks) + IGS_HH sample | 14/16 p1 bound correctly; 3/4 p2 priced blocks | **PASS with 4 misses** | F6 banner_like misjudgments, F7 provisional-stall, F3 BOGO-no-price |
| hypermart | PROMISE JAWA-1 (16 blocks) + reject scan over JAWA-1…11 | 12/16 bound correctly (crop-verified) | **PASS with 4 miss classes** | F4 3-tier PROMISE pricing, F6 "*selected item" banners, F8 duplicate-day reprocessing |
| hari-hari | — | 0 items **ever** | **FAIL (store dead)** | F1: X profile 403 every night |
| lotte-grosir | harga-spesial page 1 (20 items) + total (790) | 20/20 **byte-exact vs live replay** | **PASS (best in report)** | bblm tier rows correctly rejected |
| alfamart | Murah-Banget page (39 items) + corpus-wide checks | names verbatim on live page; 2,259 items sanity-checked | **PASS with metadata gap** | F2: 1,777 Diskon-% chips with NO originalPrice |
| astro | 5 category pages (244 items) | 4/5 sampled prices verbatim in live HTML | **PASS with metadata gap** | F2 (59 chips), Sumo 5kg price unconfirmed |

**Overall**: the extraction pipeline is in good shape — every disagreement I could prove was either (a) the brochure's own internal inconsistency, (b) a deliberate, correct reject, or (c) one of the specific miss classes below. Nothing I verified was mis-priced where a price was bound. The two things that need owner/engineering decisions are **hari-hari being completely dead** (F1) and **the promo-semantics family** (F3/F4/F5 — directly feeding [RumaQ#717](https://github.com/ahaqqu/RumaQ/issues/717)).

---

## Per-store detail

### 1. superindo — PROMO WEB 16 NOV (FRESH + P2), 46 items — PASS (excellent)

Both 16-NOV brochure pages were extracted on the 11-16/11-17 runs; all 46 items are stranded in the un-retired outboxes ([#158](https://github.com/ahaqqu/RumaQ-pipeline/issues/158)) and not yet published — the comparison below is outbox-vs-image.

**Verified field-by-field (my vision vs outbox), all 46 items**: name verbatim, price, originalPrice (struck), promo chips, purchase-limit chips (`maks. N pck/pch/btl/klg/bag/krt`), period. Every check matched. Examples crop-verified: DAGING RENDANG SPESIAL (struck 17.590 → 15.590, "Harga Promo 16, 18 & 19 NOV 15.990"), CUMI FRESH (12.990 → 11.790 + "JATENG Rp 8.990 & JATIM Rp 9.690"), ANGGUR SHINE MUSCAT (59.900 → 27.800, DISKON 50%).

Recommendations: none for extraction quality.

Two semantic observations (extraction faithful; decision needed, → #717):

- **F4 — dated promo chips**: chips like `HARGA PROMO 16, 18,19 NOV 44.900` encode a price that applies on specific dates (with the 17th excluded — the "PROMO 1 HARI 17 NOVEMBER" page carries a different price). Today these ride `promo[]` as free text; the item's `price` is the page-date price. Owner decision needed: map these to period/price tiers or keep as text.
- **F5 — price-basis mismatch on bulk deals**: INDOMIE MI INSTANT SOTO MIE 69GR has `price=111900` — that is the **karton** price (`maks. 4 krt`); `unit=69 GR` is the pack size. Same pattern on BAYGON (`price=25900` is the "Beli 2 harga satuan" conditional price). The stored pair (price, unit) implies Rp111.900 per 69 g pack, which is wrong if consumed naively. Recommendation: carry a price-basis (unit the price applies to) or normalize to per-pack with a bulk-price promo entry.

### 2. indomaret — PalingMurah-12Nov-2 page 03 — PASS

The "1 item from a full page" anomaly **dissolves on inspection**: the flyer page genuinely contains exactly one product (SUN KARA Santan Kelapa Cair 65ml tpk). Extraction is 100% faithful: name verbatim, unit `65ml`, price 4.600 / struck 5.800, promo `['MAKIN HEMAT','HARGA SPESIAL']`, period `14 – 18 NOVEMBER 2026`. The page's payment-method cashback footers (Indodana/ShopeePay/GoPay, min-spend conditions) were **correctly excluded** from the item.

Observation: this image was downloaded on both 11-16 and 11-17 but only the 11-17 run emitted its item (no indomaret outbox exists for 11-16). That is the at-least-once replay doing its job; no data loss, but it means the 11-16 run silently extracted nothing for this store. Worth one `status.json`-level warning when a store downloads images but emits no items.

### 3. yogya (Yomart) — Leaflet_46 p1+p2 + IGS_HH — PASS with 4 misses

Yomart's leaflet has a **three-layer price layout**: yellow = MyYOGYA app price, red = regular promo price, green struck = normal price. The pipeline consistently binds the **red** price (verified: Hilo 39.500, Tiga Sapi 13.100, Indomilk pouch 16.500, Anlene 99.900, Sun Bubur 7.200, Dancow 10.000) — correct choice. On Ensure (MyYOGYA 57.500 + struck 64.100 only, no red price) it correctly took 57.500. Crop-verified against `catalog.json` sightings.

**Captured correctly (examples)**: DANCOW Full Cream 780g (BELI 1 POTONGAN 10.000), TIGA SAPI 13.100/13.600, CRYSTALLINE 5.000, KAPAL API Special Mix 17.600, BOTAN 43.400, BOGASARI 11.300, RIZKI 18.200, SARI MURNI 40.700, SUNCO 43.400, CHIKI Twist 5.900, BANGO BIA 17.900.

**Misses (the actual findings)**:

- **F7 — provisional-stall**: MERAH PUTIH Pouch 1.8Lt (red 37.400 / struck 39.900) was OCR-emitted and created canonical entry `merah-putih-pouch-1-8lt--merah-putih--1-8lt` (status `provisional`, size parsed 1800 ml correctly) but never reached `catalog.json`. Same pattern for Promina Baby Crunchies (BELI 2Pcs 16.300). These items are neither published nor rejected — they sit at the match stage. Recommendation: confirm they are visible in RumaQ's admin review queue; if not, the matcher dropped a provisional item — trace and fix.
- **F6 — banner_like misjudgment**: Leaflet_46 p1 rejected `TANGO Wafer All Variant 110g` (BELI 2Pcs 10.900/11.500 — a priced dual-variant block) and `INDOFOOD Bumbu Racik SPC All Variant` as `banner_like`. Priced blocks lost to the banner classifier.
- **F3 — BOGO blocks have no price at all**: Leaflet_46 p2 rows 2–4 are pure "BELI 1/2 GRATIS 1" blocks (ETIRA, COCO DEE, FRESTEA, CLEO, PADIMAS, HELLO PANDA, GERY, CHOCOLATOS, MABELL ×2, PORTOS, AICE — 12 items). The pipeline rejected all of them `price_missing` — **correct by design** (there is genuinely no price on the page), but that means buy-1-get-1 promos never reach RumaQ at all. This is exactly the class a promo view ([#717](https://github.com/ahaqqu/RumaQ/issues/717)) could host if the owner wants promo-only items.
- IGS_HH pages ("Harga Heran" Instagram graphics, period 13–15 Nov) are marketing collages with no per-item prices — banner/price_missing rejects are correct. One IGS page carries electronics (SAMSUNG/LG/SHARP TVs, 7.9M etc.) — rejected `price_invalid` by the price ceiling. Both behaviors are correct; the ceiling is doing its job.

Counts: yogya has 668 catalog entries; 271 reject rows (199 `price_missing`, 43 `banner_like`, rest `price_invalid`).

### 4. hypermart — PROMISE JAWA leaflet — PASS with 4 miss classes

PROMISE layout: yellow struck normal price → red promo price → blue payment-program price (labels vary: **OVO**, **hiCard**, **redivo**). The pipeline binds the red promo price. Crop-verified hits: AJINOMOTO gyoza 99.900, KANZLER Chi wings 48.900 (unit 400gr — the leaflet itself says 400gr), V-SOY 26.900, FORTUNE/SOVIA/GRANDICO/TROPICAL 40.500 (with `maks 3 pcs/konsumen/hari` limit chip), HIT 36.990, RINSO Liq 15.490, FRENZY 71.900, MAMA LEMON 18.200, GANTUNGAN 17.900, KESET 7.900 (the leaflet's own typo "LANDRA" is reproduced faithfully — it is the source's spelling), COSMOS iron 179.900, KAPAL API (struck 22.290 → hiCard 20.490), MERRIES (struck 81.590 → red 55.990).

**Miss classes**:

- **F6a — "*selected item" blocks → banner_like**: HEAD & SHOULDERS Shampoo (JAWA-1), LIFEBUOY ×2, LUX, GIV, ZINC (JAWA-3/4/5) all rejected `banner_like`. These are real priced product blocks whose `*selected item` footnote apparently pushes the classifier over the banner threshold. Systematic, repeatable, fixable (treat `*selected item` blocks as products).
- **F6b — silent drop**: BIODE (red 30.900 / redivo 27.900) and KANZLER SINGLES (Sosis 60/65gr) have no catalog registration and no sampled reject row — emitted-then-dropped or matched elsewhere; needs a trace.
- **JAWA-10 pet page — price_missing ×15** (ME-O, SMARTHEART, WHISKAS, PEDIGREE, SHEBA, BOLT, CAT CHOIZE, MARKOTOPS…): an entire page lost to price binding. Worth reading that page layout and fixing the binding rule.
- **F8 — duplicate-day reprocessing**: JAWA-1 was downloaded 11-12 (hash `8fc78cfa`) and again 11-13 under a new hash (`d323ac4e`) — image bytes changed, so the novelty gate re-processed the same leaflet (catalog `appearanceCount` double-counts; wasted OCR spend). Recommendation: add a perceptual/soft hash fallback before re-OCR.

### 5. hari-hari — **FAIL: the store has never produced a single item**

`state.json.processed = []`, all image dirs empty, catalog entries = 0, and every night's run ends with: *"X profile rendered 0 status ids — treated as a blocked day (login wall or interstitial): https://x.com/hariharips (status=403 …)"*.

**F1 (High, operational)**: hari-hari's source is an X/Twitter profile, X returns 403 to the VPS, and the scraper has been politely treating every night as a "blocked day" since inception. No items were ever extracted — the store only consumes run time. `HARIHARI_PROXY_URL` **is already configured** (MANUAL_ACTIONS V) and X still 403s through it, so the per-store proxy's egress is also blocked. **Recommendation (owner decision)**: (a) switch the proxy egress / use a different X-capable egress, or (b) switch the source to Hari-Hari's own site/leaflet host, or (c) retire the store until a working source exists. Doing nothing means it stays a nightly no-op.

### 6. lotte-grosir — harga-spesial — PASS (best evidence in this report)

I replayed the plugin's exact ladder (page GET → chunk GET → shared-chunk key GET → encrypted action POST) against the live site and diffed page 1 against the outbox: **20/20 items byte-exact** — `prod_nm` → name verbatim (including double-space normalization), `sale_prc` → price, `normal_prc` → originalPrice, e.g. BUKRIM 1700/2100, ABC KECAP MANIS 1700/2000, CIPTADENT 3369/3400. Total inventory still 790 items on the live site, matching the run. `memberPrice/promo/period/unit/brand` null is faithful — the order-site payload carries none of those fields. bblm tier rows are rejected via `bblm_tier_pricing` by design ([#25](https://github.com/ahaqqu/RumaQ-pipeline/issues/25) decision).

No extraction findings. The 790 items remain stranded by the [#158](https://github.com/ahaqqu/RumaQ-pipeline/issues/158) publish failure, not by extraction.

### 7. alfamart — 2,259 items over 44 promo pages — PASS with metadata gap

Names are verbatim against the live promo page where verifiable (`Murah-Banget-13-19-November-2026` item names present on the live page). Internal consistency over the whole corpus is good (no price anomalies, no negative deltas, promo chips always `Diskon N%`).

**F2 (Medium, metadata)**: **1,777 `Diskon N%` chips carry no `originalPrice`** — the base price the percentage refers to is lost, so the chip is unverifiable and the discount amount is not computable. (alfagift pages are JS-rendered; if the underlying API exposes the normal price, bind it.) Same gap on astro (59 chips).

Note: unit fields ride inside the name for alfamart ("Pouch 2 L", "Botol 2 L"); that matches the site's own presentation and is consistent, but it means `unit=null` on most alfamart items — fine, just be aware when aggregating by unit.

### 8. astro — 244 items across 5 category pages — PASS with metadata gap

Variant disambiguation works through the `unit` field: "Sumo Merah Fortifikasi Khusus Beras Premium" appears twice — 5kg @94.500 and 3kg @57.000 — correctly two items, not a duplicate. "Fukumi Beras Porang Box 40gr x 7 sachet" carries unit `280gram` (40×7 computed correctly). 4/5 sampled prices appear verbatim in today's live HTML (57000, 201400, 62700, 97900). The fifth (Sumo 5kg @94.500) is **not present in today's HTML** — either the price rotated since the 11-17 run or it was mis-extracted; one more run will disambiguate. Same F2 metadata gap as alfamart.

---

## Cross-cutting findings

| ID | Severity | Area | Finding | Recommendation |
| --- | --- | --- | --- | --- |
| F1 | **High (ops)** | hari-hari | Store dead since inception: X profile 403 every night, 0 items ever, silently "treated as blocked day" | Owner decision: proxy / source switch / retire. Stop paying nightly no-op cost |
| F2 | Medium | alfamart, astro | 1,836 `Diskon N%` chips with no `originalPrice` — base price lost, discount unverifiable | Bind the source's normal price if the API/site exposes it |
| F3 | Medium (decision) | yogya | BOGO ("BELI N GRATIS 1") blocks carry no price → all rejected `price_missing`; promo-only items never reach RumaQ | Owner decision via #717: host promo-only entries in the promo view, or keep rejecting |
| F4 | Medium (decision) | superindo, hypermart, yogya | Multi-tier/dated promo prices (`HARGA PROMO 16,18,19 NOV 44.900`; MyYOGYA yellow tier; PROMISE OVO/hiCard/redivo tiers) ride as free text | #717 tiered-pricing decision; consider structured period-price entries |
| F5 | Medium | superindo | Price-basis mismatch: bulk/carton conditional prices stored against pack-size unit (Indomie karton 111.900 w/ `unit=69 GR`; Baygon Beli-2 price) | Carry an explicit price-basis/normalization |
| F6 | Low-Med | yogya, hypermart | Priced blocks misclassified `banner_like` (dual-variant "BELI 2Pcs" blocks; `*selected item` blocks) | Tune the banner classifier for these two shapes; ~5–7 items/week recoverable |
| F7 | Low-Med | yogya | Provisional-stall: emitted items (MERAH PUTIH 37.400; Promina Crunchies 16.300) reach canonical-index as `provisional` but never surface in catalog/review | Verify they appear in RumaQ's review queue; if not, trace the matcher drop. Also dedupe near-identical canonicals (Anlene 570/560g pair) |
| F8 | Low | hypermart | Same leaflet re-downloaded under a new file hash → re-processed next day (duplicate OCR + double-counted appearances) | Perceptual-hash fallback before re-OCR |
| F9 | Info | all | `catalog.json` lastPrice is cross-store "latest sighting" (a yogya leaflet's 18.600 gets overwritten by another store's 18.900) — makes catalog-vs-image spot checks read as false mismatches | No action; document the semantics (this report's method accounts for it) |
| F10 | Info | superindo | Brochures are internally inconsistent: DISKON-% chips don't match the struck-price math (30/34 chips; e.g. BAWANG MERAH chip 45% vs implied 49%) | Extraction is faithful; treat chip % and price-derived % as separate signals |

## Coverage & limitations

- **Images re-OCR'd by the auditor**: superindo FRESH + P2 (full 46 items), indomaret PalingMurah-2 p03, Yomart Leaflet_46 p1+p2 (37 blocks), IGS_HH-01, hypermart JAWA-1 (16 blocks), plus 8 native-resolution block crops for disputed digits. yogya/hypermart older leaflets (Leaflet_45, Floor_Display, JAWA-2…11) were covered via the reject log + catalog cross-check rather than full re-OCR.
- **Website stores** (astro, tip-top, alfamart) verified against live HTML where the site exposes data statically (astro ✓, tip-top names ✓ but JS-priced, alfagift JS shell → name-level only). tip-top's 6 items could not be price-verified live; names verbatim.
- **The outboxes are the scraped result** for the 11-16/11-17 runs; both runs' publish failed at chunk 9/9 ([#158](https://github.com/ahaqqu/RumaQ-pipeline/issues/158)), so nothing in the stranded outboxes has been published yet — recoverable by replay once the Worker fix ships.
- The auditor's own OCR has resolution limits; every reported disagreement was resolved with native-resolution crops before being recorded (two initial full-page misreads of mine — FORTUNE 46.990→40.500 and KANZLER 600gr→400gr — were corrected by crop and would otherwise have been false findings).

## Where the fixable items land

- Extraction bugs (F6a, F6b, JAWA-10 binding, F8): pipeline PRs, cheap and testable.
- Metadata enrichment (F2): pipeline plugin work per store.
- Decisions for the owner (F1 source, F3/F4/F5 promo semantics): → [#717](https://github.com/ahaqqu/RumaQ/issues/717) + MANUAL_ACTIONS.
- Ops (F1 hari-hari): owner manual action (proxy env or source decision).
