# Decision benchmark report

Generated offline from the committed samples (`benchmarks/decisions/samples/`) and run files (`benchmarks/decisions/runs/`) — never hand-edited. The request is the production categorization prompt (`kategoriQuestion()`), one HTTP attempt per name, no retries.

- Samples **v4** — **500** drawn names (seed `rumaq-decision-v1-20261109`) + **60** hand-labelled gold items (5 excluded: v0.2 taxonomy ambiguity, kept unscored).
- Taxonomy **v0.5** (`sha256:4f13b8f259c138ee1c4d8e2c9b71b3b5e755d108bb20c4cc9bdcec8c1caf1a94`), one choice over the 49 sealed buckets.
- Runs: **6** superseded (3255 calls, **$0.1815** history, `usage.cost`); **0 measured at v4**.
- **Seal note:** Unmeasured by owner decision: v3 re-seals the sample for taxonomy v0.4 (`alat-tulis-kantor`) without re-running the benchmark. The owner's instruction was to test the one changed item, not to re-measure the arms; the three v2 run files under `superseded/v2/` stay frozen measurements at taxonomy v0.3.
- **Seal note:** One-item probe: `probes/2026-11-09-stationery-alat-tulis-kantor.json` records 3 live decisions calls (`perplexity/pplx-decider-v1.2`, $0.000118 total) — `Kertas Hvs A4 75gr` → `alat-tulis-kantor`, `Handuk Kertas 2 ply` → `tissue-towel`, `Tisu Basah Bayi` → `popok-perlengkapan-bayi`.
- **Seal note:** v4 re-seals the same 500-name draw and the same 60 hand labels for taxonomy v0.5, the three criteria-text edges the sealed rules head already answered: `alat-mandi` excludes car shampoo (`sampo mobil`/`sabun mobil`) and `handuk kertas`, and `popok-perlengkapan-bayi` positively names `sabun mandi/sampo bayi`. No rule, bucket, order or gold label moved, so `names.json` is byte-identical to v3. Unmeasured: no arm has been run against v4 because the re-measure is blocked in the working environment (`OPEN_ROUTER_KEY` unset); the v3 probe stays the sample's only live evidence.
- **Gold re-label:** `Kertas Hvs A4 75gr` now expects `alat-tulis-kantor` (previously `lainnya`), recorded in `samples/gold.json`.

> **Unmeasured by decision.** No run exists at samples **v4** (taxonomy **v0.5**): the re-seal was committed without re-measuring the arms. The rows below are frozen measurements at the previous seal — printed as history, not as a result for the committed prompt. A re-seal does not measure anything by itself, and this report does not imply that it did.

> **Superseded evidence.** All 6 committed run(s) were produced at an earlier samples seal (`perplexity/pplx-decider-v1.2` — samples v1, taxonomy v0.2; `perplexity/pplx-decider-flash-v1.2` — samples v1, taxonomy v0.2; `~typesafe/jev-latest` — samples v1, taxonomy v0.2; `perplexity/pplx-decider-flash-v1.2` — samples v2, taxonomy v0.3; `perplexity/pplx-decider-v1.2` — samples v2, taxonomy v0.3; `~typesafe/jev-latest` — samples v2, taxonomy v0.3), while the committed samples are **v4** (taxonomy **v0.5**). Their rows are printed from the **measurement frozen in each run header** (`goldMeasured`, pinned to `goldSha256`); the v1 rows were backfilled from their own records against the v1 gold file when the pin was introduced, and the report never re-scores them against the committed gold — not even after a later re-seal changes the gold bytes. No run at v4 exists, so the selection below is the mechanical rule applied to the old evidence: history, not a current result.

Agreement, calibration and selection below compare the **v2** generation only — the newest committed measurement. The v1 rows ran an earlier prompt and draw; pairing them would score the taxonomy edit as a model disagreement.

## Probe evidence

The decisions endpoint accepts only decider endpoints; these were the probe attempts, recorded in `samples/version.json` so the rejections are evidence, not folklore.

| Model | HTTP | Accepted | Resolved id | Provider message |
| --- | --- | --- | --- | --- |
| `google/gemini-3.8-flash` | 400 | no | — | Model google/gemini-3.8-flash does not exist |
| `perplexity/pplx-decider-flash-latest` | 400 | no | — | Model perplexity/pplx-decider-flash-latest does not exist |
| `perplexity/pplx-decider-flash-v1.2` | 200 | yes | `perplexity/pplx-decider-flash-v1.2-20261016` | — |
| `perplexity/pplx-decider-flash-v1.2-20261016` | 200 | yes | `perplexity/pplx-decider-flash-v1.2-20261016` | — |
| `perplexity/pplx-decider-flash-v1.3` | 400 | no | — | Model perplexity/pplx-decider-flash-v1.3 does not exist |
| `perplexity/pplx-decider-flash-v2` | 400 | no | — | Model perplexity/pplx-decider-flash-v2 does not exist |
| `perplexity/pplx-decider-latest` | 400 | no | — | Model perplexity/pplx-decider-latest does not exist |
| `perplexity/pplx-decider-v1` | 400 | no | — | Model perplexity/pplx-decider-v1 does not exist |
| `perplexity/pplx-decider-v1.2` | 200 | yes | `perplexity/pplx-decider-v1.2-20261016` | — |
| `perplexity/pplx-decider-v1.2-20261016` | 200 | yes | `perplexity/pplx-decider-v1.2-20261016` | — |
| `perplexity/pplx-decider-v1.2.1` | 400 | no | — | Model perplexity/pplx-decider-v1.2.1 does not exist |
| `perplexity/pplx-decider-v1.3` | 400 | no | — | Model perplexity/pplx-decider-v1.3 does not exist |
| `perplexity/pplx-decider-v1.4` | 400 | no | — | Model perplexity/pplx-decider-v1.4 does not exist |
| `perplexity/pplx-decider-v2` | 400 | no | — | Model perplexity/pplx-decider-v2 does not exist |
| `typesafe/jev-1.14-20261014` | 200 | yes | `typesafe/jev-1.14-20261014` | — |
| `typesafe/jev-latest` | 400 | no | — | Model typesafe/jev-latest does not exist |
| `typesafe/jev-router` | 400 | no | — | Model typesafe/jev-router does not exist |
| `~perplexity/pplx-decider-latest` | 200 | yes | `perplexity/pplx-decider-v1.2-20261016` | — |
| `~typesafe/jev-latest` | 200 | yes | `typesafe/jev-1.14-20261014` | — |

## Arms

| Model | Run file | Samples | Taxonomy | Draw overlap | Baseline | Resolved id | Calls ok | Coverage | Gold accuracy | Cost / 1,000 | p50 | p95 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `perplexity/pplx-decider-v1.2` | `superseded/v1/perplexity-pplx-decider-v1-2.json` | v1 (superseded) | v0.2 (superseded) | 494/500 | yes | `perplexity/pplx-decider-v1.2-20261016` | 544/544 | 100.0% | 100.0% (60/60; 95% CI 94.0–100.0%) | $0.0373 | 851 ms | 1398 ms |
| `perplexity/pplx-decider-flash-v1.2` | `superseded/v1/perplexity-pplx-decider-flash-v1-2.json` | v1 (superseded) | v0.2 (superseded) | 494/500 | — | `perplexity/pplx-decider-flash-v1.2-20261016` | 544/544 | 100.0% | 98.3% (59/60; 95% CI 91.1–99.7%) | $0.0187 | 512 ms | 595 ms |
| `~typesafe/jev-latest` | `superseded/v1/typesafe-jev-latest.json` | v1 (superseded) | v0.2 (superseded) | 494/500 | — | `typesafe/jev-1.14-20261014` | 544/544 | 100.0% | 98.3% (59/60; 95% CI 91.1–99.7%) | $0.1085 | 445 ms | 519 ms |
| `perplexity/pplx-decider-flash-v1.2` | `superseded/v2/perplexity-pplx-decider-flash-v1-2.json` | v2 (superseded) | v0.3 (superseded) | 500/500 | — | `perplexity/pplx-decider-flash-v1.2-20261016` | 541/541 | 100.0% | 98.3% (59/60; 95% CI 91.1–99.7%) | $0.0194 | 528 ms | 619 ms |
| `perplexity/pplx-decider-v1.2` | `superseded/v2/perplexity-pplx-decider-v1-2.json` | v2 (superseded) | v0.3 (superseded) | 500/500 | — | `perplexity/pplx-decider-v1.2-20261016` | 541/541 | 100.0% | 100.0% (60/60; 95% CI 94.0–100.0%) | $0.0386 | 773 ms | 1135 ms |
| `~typesafe/jev-latest` | `superseded/v2/typesafe-jev-latest.json` | v2 (superseded) | v0.3 (superseded) | 500/500 | — | `typesafe/jev-1.14-20261014` | 541/541 | 100.0% | 98.3% (59/60; 95% CI 91.1–99.7%) | $0.1118 | 443 ms | 517 ms |

`Draw overlap` is how many of the run’s answered sample names are also in the committed v4 draw. A taxonomy edit can move names between the draw's strata, so a superseded run may cover a slightly different 500 names; coverage and agreement describe the draw it actually called.

**Superseded provenance.** `superseded/v1/perplexity-pplx-decider-v1-2.json` pinned gold `f8e2bba4d414624e0cce33f49a8f3820840c8644b3880585b370495309583eda` (different bytes from the committed gold); `superseded/v1/perplexity-pplx-decider-flash-v1-2.json` pinned gold `f8e2bba4d414624e0cce33f49a8f3820840c8644b3880585b370495309583eda` (different bytes from the committed gold); `superseded/v1/typesafe-jev-latest.json` pinned gold `f8e2bba4d414624e0cce33f49a8f3820840c8644b3880585b370495309583eda` (different bytes from the committed gold); `superseded/v2/perplexity-pplx-decider-flash-v1-2.json` pinned gold `fb6acadce995a75cc749510f9dda66d772c7c0c613c274ab2c70ee33006ccd66` (different bytes from the committed gold); `superseded/v2/perplexity-pplx-decider-v1-2.json` pinned gold `fb6acadce995a75cc749510f9dda66d772c7c0c613c274ab2c70ee33006ccd66` (different bytes from the committed gold); `superseded/v2/typesafe-jev-latest.json` pinned gold `fb6acadce995a75cc749510f9dda66d772c7c0c613c274ab2c70ee33006ccd66` (different bytes from the committed gold). A superseded row prints the accuracy frozen at measurement time, never a re-score against a later gold file. The gold pin is why: a later re-seal can move `gold.json` bytes — a re-quoted rationale, or a deliberate re-label listed above — and an old row keeps the measurement it actually made.

**Provider routing:** `perplexity/pplx-decider-v1.2` (samples v1) was answered by Perplexity (501), Makora (43); `perplexity/pplx-decider-v1.2` (samples v2) was answered by Perplexity (473), Makora (68). Cost and latency are a blend of those routes; the run header can name only one provider, so the split is printed here.

Gold accuracy is `correct / answered gold items`, with a 95% Wilson binomial interval; p50/p95 cover answered calls only. A failed call is never scored as wrong and never enters the latency sample, so read Coverage beside accuracy: an arm that skips its hard items cannot earn credit for them. 60 gold items make the interval wide: read overlapping intervals as "not separated by this sample", not as a tie on quality.

## Selection

**This recommendation rests on superseded evidence.** Every committed run predates the committed samples (v4 / taxonomy v0.5); the rule below is applied to the committed numbers exactly as it was before, but re-run the arms at v4 before treating the pick as current.

**Recommendation: `perplexity/pplx-decider-flash-v1.2`.** perplexity/pplx-decider-flash-v1.2 is recommended: its gold accuracy (95% CI 91.1–99.7%) overlaps the best arm's interval (`perplexity/pplx-decider-v1.2`: 100.0%, 95% CI 94.0–100.0%), and it is the cheapest of those arms.

Cheapest committed arm (history): `perplexity/pplx-decider-flash-v1.2` at $0.0194 per 1,000 decisions; best committed gold accuracy (history): `perplexity/pplx-decider-v1.2`.

**Production default:** `perplexity/pplx-decider-v1.2` stays the default. This report supplies evidence for the owner's call; it does not switch the default by itself.

The rule is mechanical: the recommended arm is the cheapest among the arms whose 95% gold accuracy interval overlaps the best arm's. That is "if quality is similar, choose the cheaper" made explicit. If no other arm overlaps, the best-accuracy arm is the pick; an arm that did not answer every gold item is never eligible (its accuracy would be measured over the answers it chose to give).

## Agreement matrix (raw)

| Arm | pplx-decider-flash-v1.2 | pplx-decider-v1.2 | jev-latest |
| --- | --- | --- | --- |
| pplx-decider-flash-v1.2 | — | 388/500 (77.6%) | 409/500 (81.8%) |
| pplx-decider-v1.2 | 388/500 (77.6%) | — | 429/500 (85.8%) |
| jev-latest | 409/500 (81.8%) | 429/500 (85.8%) | — |

Cells are `agree/both (percent)` over the 500-name draw, matched by source entry id. A failed call or a missing answer is not a disagreement: it leaves the denominator.

## Agreement matrix (both confidence ≥ 0.60)

| Arm | pplx-decider-flash-v1.2 | pplx-decider-v1.2 | jev-latest |
| --- | --- | --- | --- |
| pplx-decider-flash-v1.2 | — | 340/364 (93.4%) | 354/372 (95.2%) |
| pplx-decider-v1.2 | 340/364 (93.4%) | — | 372/385 (96.6%) |
| jev-latest | 354/372 (95.2%) | 372/385 (96.6%) | — |

The confident view only counts rows where BOTH arms answered at or above the floor — a low-confidence abstention is not a disagreement worth scoring.

## Gold misses

The absolute anchor is only useful if its misses are visible. These are the hand-labelled items an arm got wrong, most confident first. A single confident miss on a taxonomy edge is a real failure mode even when the headline accuracy is high.

Per-item misses are not reprinted for these rows: each was measured against a gold file whose bytes are not the committed ones, so scoring its answers against the committed labels would silently rewrite history. The frozen accuracy above is the measurement; the committed labels (one re-labelled at v0.4) are not applied retroactively.

## Is confidence calibrated?

Calibration is measured on the gold answers only (accuracy is known there). `ECE` is the count-weighted gap between stated confidence and observed accuracy; ≤ 0.10 is reported as calibrated. A well-ranked but over-confident model can be useful and still fail this check — the point is to know which it is.

Calibration is not measurable for these rows: it needs per-answer correctness, and their gold pins are not the committed gold bytes. The report will not re-score them against later labels, so there is no per-answer data to bucket here — the frozen accuracy above is the evidence, not a reconstructed calibration.

### pplx-decider-flash-v1.2 — perplexity/pplx-decider-flash-v1.2

| Confidence | Answers | Correct | Accuracy | Mean stated |
| --- | --- | --- | --- | --- |
| < 0.50 | 0 | 0 | — | — |
| 0.50–0.60 | 0 | 0 | — | — |
| 0.60–0.80 | 0 | 0 | — | — |
| 0.80–0.95 | 0 | 0 | — | — |
| 0.95–0.99 | 0 | 0 | — | — |
| ≥ 0.99 | 0 | 0 | — | — |

No answered gold items: calibration is not measurable.

### pplx-decider-v1.2 — perplexity/pplx-decider-v1.2

| Confidence | Answers | Correct | Accuracy | Mean stated |
| --- | --- | --- | --- | --- |
| < 0.50 | 0 | 0 | — | — |
| 0.50–0.60 | 0 | 0 | — | — |
| 0.60–0.80 | 0 | 0 | — | — |
| 0.80–0.95 | 0 | 0 | — | — |
| 0.95–0.99 | 0 | 0 | — | — |
| ≥ 0.99 | 0 | 0 | — | — |

No answered gold items: calibration is not measurable.

### jev-latest — ~typesafe/jev-latest

| Confidence | Answers | Correct | Accuracy | Mean stated |
| --- | --- | --- | --- | --- |
| < 0.50 | 0 | 0 | — | — |
| 0.50–0.60 | 0 | 0 | — | — |
| 0.60–0.80 | 0 | 0 | — | — |
| 0.80–0.95 | 0 | 0 | — | — |
| 0.95–0.99 | 0 | 0 | — | — |
| ≥ 0.99 | 0 | 0 | — | — |

No answered gold items: calibration is not measurable.

## Where the arms disagree

### pplx-decider-flash-v1.2 ↔ pplx-decider-v1.2 — 112/500 rows

| Name | pplx-decider-flash-v1.2 | pplx-decider-v1.2 |
| --- | --- | --- |
| Cussons Baby Deep Moisture Sampo & Sabun Mandi Bayi Refill 375 ml | alat-mandi (0.959) | popok-perlengkapan-bayi (0.971) |
| Cussons Baby Mild & Gentle Sabun Mandi & Sampo Bayi Refill 375 ml | alat-mandi (0.959) | popok-perlengkapan-bayi (0.971) |
| Pure Baby Happy Time Sampo & Sabun Mandi Bayi Pump 350 ml | alat-mandi (0.955) | popok-perlengkapan-bayi (0.975) |
| Johnson's Baby Sabun Mandi & Sampo Bayi Aloe Vera & Panthenol 375 ml | alat-mandi (0.946) | popok-perlengkapan-bayi (0.980) |
| Johnson's Baby Sabun Mandi & Sampo Bayi Pump 500 ml | alat-mandi (0.944) | popok-perlengkapan-bayi (0.978) |
| Cessa Sabun & Sampo Bayi Refill 750 ml | alat-mandi (0.903) | popok-perlengkapan-bayi (0.948) |
| Disney Tritan Toy Story Buzz, Lotso Hang Ba 720 | mainan (0.893) | alat-makan (0.926) |
| 365 PREMIUM LYOCELL TOWEL 60X120 CM, 365 PREMIUM LYOCELL TOWEL PCK 70X135 | tissue-towel (0.886) | alat-mandi (0.846) |
| Makarizo Hair Energy Vitaglitz Serum Rambut Aloe Melon 6 pcs | kosmetik (0.804) | alat-mandi (0.838) |
| Garnier Creme Riche Pewarna Rambut 6.64 Merah Berry 55 ml | kosmetik (0.800) | alat-mandi (0.796) |
| Gasol Tepung Organik Kacang Hijau 200 g | kacang-bijian (0.778) | tepung-bahan-kue (0.848) |
| Baso sapi besar | sapi-beef (0.753) | makanan-beku (0.917) |
| Garnier Express Cream Pewarna Rambut 01 Hitam Alami 20 g | kosmetik (0.878) | alat-mandi (0.751) |
| Kodomo Sabun Mandi Anak Foam Jeruk 250 ml | alat-mandi (0.947) | popok-perlengkapan-bayi (0.736) |
| Cream Carbonara 80g / Meaty Bolognese 76g / Aglio Olio 75g / Goreng 79g | saus-kecap (0.763) | mi-instan-pasta (0.730) |
| Frisian Flag Krimer Kental Manis Cokelat 535 g | snack (0.724) | susu-uht (0.952) |
| B&B Sabun Mandi & Sampo Anak Cuddle 240 + 60 ml | alat-mandi (0.950) | popok-perlengkapan-bayi (0.721) |
| Softies Masker Medis Duckshape 3 Ply 5 pcs | popok-perlengkapan-bayi (0.796) | suplemen-herbal-obat (0.707) |
| Miracle Intensive Bond Repair Mask 12ml | kosmetik (0.848) | alat-mandi (0.691) |
| Gillette Mach3 Fresh Alat Cukur 1 pcs | perawatan-mulut (0.790) | alat-mandi (0.670) |
| CBD Collagen Repair Serum Oil untuk Rambut Rusak 100 ml | kosmetik (0.842) | alat-mandi (0.661) |
| LIFREE Pants Extra Serap M5, L4, XL3 | pakaian (0.656) | popok-perlengkapan-bayi (0.943) |
| Garnier Ultra Color Pewarna Rambut 7.3 Golden Brown 30 g | kosmetik (0.648) | alat-mandi (0.798) |
| Gillette Vector Mata Pisau Cukur Refill 2 pcs | perawatan-mulut (0.812) | alat-mandi (0.617) |
| 365 HAND WASH STRAWBERRY, LEMON, APPLE PCH 375ML | cuci-piring (0.574) | alat-mandi (0.829) |
| FROZEN Ikan Salmon Fillet | ikan-seafood (0.570) | makanan-beku (0.846) |
| SUMBER AYU Ramuan Manjakani With Whitening | kosmetik (0.728) | alat-mandi (0.569) |
| 16cm SAUCE PAN | alat-makan (0.670) | perlengkapan-rumah (0.567) |
| FRISIAN FLAG SUSU UHT NUTRIBRAIN OMEGA TPK 110ML, KARTON ISI : 36 TPK | susu-formula (0.558) | susu-uht (0.959) |
| Ellips Vitamin Rambut Smooth & Silky 6 pcs | suplemen-herbal-obat (0.778) | alat-mandi (0.549) |
| Cap Lang Minyak Kayu Putih Bayi Plus Chamomile 60 ml | popok-perlengkapan-bayi (0.806) | suplemen-herbal-obat (0.546) |
| Swallow Kamper Lemari Anti Bau Putih 300 g | cuci-baju (0.550) | pewangi-ruangan (0.544) |
| NATURALLY FRESH MANGGA KIOJAY | buah (0.930) | minuman-lain (0.540) |
| ROYAL SAUSAGE DAEGU ORIGINAL, JEJU CHEEZY, NAMI FREAKIN HOT 55GR | makanan-beku (0.535) | snack (0.583) |
| Schick Quattro Titanium Kit Alat Cukur Pria Kit 1 pcs + 2 Refill | perawatan-mulut (0.532) | alat-mandi (0.531) |
| Saringan Minyak 12 | minyak-goreng (0.527) | perlengkapan-rumah (0.678) |
| Me-O Creamy Treats Salmon, Bonito, Kitten Chicken Liver, Tuna Goatsmilk 30gr | makanan-bayi (0.512) | makanan-hewan (0.985) |
| Pie Bis | roti-bakery-cake (0.550) | snack (0.503) |
| Betadine Gentle Protection Pembersih Kewanitaan Foam Immortelle 100 ml | alat-mandi (0.605) | suplemen-herbal-obat (0.501) |
| Payung lipat 3 MIAO 26313 | perlengkapan-rumah (0.497) | lainnya (0.575) |
| ADEM SARI HEALTHY DRINK CHING KU SENSACOOLS, HEALTY DRINK HERBAL LEMON KLG 310GR | teh-kopi (0.492) | minuman-lain (0.557) |
| Ensure Gold Minuman Serbuk Vanila & Cokelat Klg 800gr, maks. 4 klg | teh-kopi (0.490) | susu-uht (0.664) |
| 365 SERBET KOTAK BESAR PCS 60X60CM, CEMPAL MITTEN PSG, SERBET GANTUNG PCS, SERBET MAKAN PCK 50X50CM, LAP SERBAGUNA 3'S | tissue-towel (0.602) | perlengkapan-rumah (0.484) |
| SEDAAP Soto Isi 5x75g/ Ayam Bawang 5x71g pck | makanan-siap-saji (0.482) | bumbu-bahan-masak (0.848) |
| Muffin bar l | roti-bakery-cake (0.856) | snack (0.468) |
| HATI SAPI | ayam-unggas (0.463) | sapi-beef (0.969) |
| Kahf Volumized Suave Hair Powder Penata Rambut Pria 10 g | alat-mandi (0.506) | kosmetik (0.461) |
| 365 PERALATAN MENCUCI PAKAIAN PCS | cuci-baju (0.664) | perlengkapan-rumah (0.451) |
| Gembok Stainless 30mm Panjang, Pendek | perlengkapan-rumah (0.450) | lainnya (0.572) |
| Disney Princess Sisir Assorted | perawatan-mulut (0.442) | mainan (0.535) |
| Ekonomi Sabun Krim Serbaguna Fresh Citrus 380 g | alat-mandi (0.872) | cuci-piring (0.435) |
| Carrera Sampo Mobil 800 ml | alat-mandi (0.431) | otomotif (0.883) |
| CONFIDENCE Pants Daily Fresh M9, L8 | pakaian (0.422) | popok-perlengkapan-bayi (0.436) |
| Ellips Vitamin Rambut Hair Treatment 6 pcs | suplemen-herbal-obat (0.421) | alat-mandi (0.698) |
| Lumpia ikan | ikan-seafood (0.682) | makanan-beku (0.420) |
| DAGING SEMUR | sapi-beef (0.856) | makanan-siap-saji (0.416) |
| Cimory Minuman Yogurt Stroberi 240 ml | susu-uht (0.413) | keju-yogurt (0.737) |
| SEDAAP Goreng Chef Devina, Ayam Krispi, Korean Spicy Chicken, Salero Padang, Ayam Bakar Limau, Cheese Buldak | snack (0.491) | tepung-bahan-kue (0.412) |
| Active Dino, Polca Sweet, Club Soccer, Ballet Mermaid Bottle 530ml | popok-perlengkapan-bayi (0.767) | minuman-lain (0.400) |
| CUSSONS Cream Mild Gentle, Soft Smooth, Nourish Care, Fresh Nourish | kosmetik (0.396) | popok-perlengkapan-bayi (0.443) |
| Selimut DWS Single Polos Emboss 150x200 700g | tissue-towel (0.394) | perlengkapan-rumah (0.504) |
| GATSBY Styling Pomade Supreme Grease, Perfect Rise | kosmetik (0.386) | alat-mandi (0.611) |
| BenFarm Spicy Wings Ayam 400 g | snack (0.545) | ayam-unggas (0.386) |
| Ekonomi Sabun Krim Serbaguna Anti Noda Clean & Fresh 380 g | alat-mandi (0.709) | cuci-piring (0.382) |
| Pureats Snack Yogurt Anak Smoothie Melts Rasa Pisang Nanas 18 g | snack (0.378) | makanan-bayi (0.502) |
| Sweety Silver Pants SJ M60 | pakaian (0.597) | popok-perlengkapan-bayi (0.373) |
| Cair Pink, White 750ml | minuman-lain (0.661) | cuci-baju (0.372) |
| Swallow Kamper Bola Kamar Mandi Warna Wangi Bunga 3 pcs | alat-mandi (0.372) | pewangi-ruangan (0.585) |
| Cap Badak Botol 500ml | minuman-lain (0.370) | suplemen-herbal-obat (0.759) |
| Oikos Tabung Gas Mini Portabel 235 g | susu-uht (0.363) | lainnya (0.516) |
| Tropicana Slim Beras Porang Instan Nasi Goreng Box | beras (0.357) | makanan-siap-saji (0.543) |
| Saltera Garam halus | saus-kecap (0.345) | bumbu-bahan-masak (0.986) |
| California Comforter Lite 150x190 | tissue-towel (0.341) | perlengkapan-rumah (0.453) |
| Dee-dee Sampo Anak Apple Refill 200 ml | minuman-lain (0.336) | alat-mandi (0.527) |
| 1pc ULTRA Teh Kotak 300ml + 1pc YOGYA BAKERY Roti Bakar 1 Rasa | teh-kopi (0.464) | roti-bakery-cake (0.335) |
| Cream | keju-yogurt (0.442) | susu-uht (0.335) |
| Karbol Pine, Sereh Lemon Ref 700ml | minuman-lain (0.334) | pembersih-rumah (0.981) |
| Merbabu Ketan Putih | beras (0.334) | roti-bakery-cake (0.511) |
| SERENA Rodeo long Vanilla 138g | parfum-deodoran (0.443) | snack (0.333) |
| NOURI BENTO | makanan-siap-saji (0.623) | makanan-bayi (0.331) |
| Nyemek Jogja rasa rendang Banghdes'e kari 84gr | makanan-siap-saji (0.316) | snack (0.793) |
| Schick Silk Effects Plus Alat Cukur Wanita Original | kosmetik (0.305) | alat-mandi (0.581) |
| Perf Boost Himalayan, Casablanca, Japanese Peach 650ml | parfum-deodoran (0.839) | pewangi-ruangan (0.301) |
| Mr Ishii Konnyaku Grain Shirataki Basah | snack (0.297) | mi-instan-pasta (0.663) |
| MW Multi Prot Healthy Bright, Natural Greentea, Multi Protect Zero 250ml | teh-kopi (0.295) | susu-uht (0.562) |
| Selai Coklat 150gr | saus-kecap (0.285) | snack (0.372) |
| Shabu set sukiyaki, tom yum | makanan-siap-saji (0.365) | bumbu-bahan-masak (0.283) |
| 365 CHICKEN EGG ROLL PCK 350GR | roti-bakery-cake (0.273) | makanan-beku (0.485) |
| Loka Bottle 1050ml | minuman-lain (0.272) | alat-makan (0.763) |
| SKIPPY JAM CREAMY PEANUT BUTTER, PEANUT BUTTER SUPER CHUNK BTL 340GR | kacang-bijian (0.264) | saus-kecap (0.323) |
| Grandville Abon Sapi Anak Pedas 90 g | snack (0.263) | sapi-beef (0.635) |
| Colorfun Donut Hand BA 820ml | minuman-lain (0.259) | alat-mandi (0.347) |
| YOA Cotton Bud | tissue-towel (0.610) | lainnya (0.238) |
| Cereal Koko Crunch / Double Choco / Milo / Honeystar / Trix | snack (0.238) | kacang-bijian (0.406) |
| WHITE BOTOL | popok-perlengkapan-bayi (0.745) | minuman-lain (0.235) |
| Disney Princess Jepit Rambut Anak D100S2 Assorted | mainan (0.232) | lainnya (0.486) |
| SUPERSOL Karbol Pine, Sereh, Floral Mint 720gr | pewangi-ruangan (0.218) | pembersih-rumah (0.956) |
| Aibon Lem Tube 40gr | alat-mandi (0.329) | pembersih-rumah (0.216) |
| Backpack Fancy, Cocoly, Serut Fancy Mix Colour | pakaian (0.393) | snack (0.212) |
| KONGKEE Udang | ikan-seafood (0.536) | makanan-beku (0.205) |
| Bio dw jeruk nipis pch | buah (0.560) | minuman-lain (0.204) |
| Selection facial cotton 35/50gr, special tipis 17's | tissue-towel (0.401) | pembalut (0.201) |
| CINCAU MANIS JERUK PCS | ayam-unggas (0.199) | minuman-lain (0.397) |
| Hdk Polos Spr Premium Soflon 70x140 | pakaian (0.824) | pembalut (0.193) |
| Jas Hujan Ponco | cuci-baju (0.166) | pakaian (0.917) |
| Black Shine 450ml | minuman-lain (0.157) | pembersih-rumah (0.205) |
| Malkist pouch | snack (0.248) | perlengkapan-rumah (0.142) |
| Serbet Kain 301 | cuci-baju (0.553) | perlengkapan-rumah (0.140) |
| Kenmaster Gembok Panjang BL50L 50 mm | perlengkapan-rumah (0.127) | lainnya (0.677) |
| PP Lime Pouch 610gr | minuman-lain (0.449) | buah (0.127) |
| REGAL MARIE PCK | roti-bakery-cake (0.122) | snack (0.942) |
| 109D Mix Color | parfum-deodoran (0.077) | lainnya (0.621) |

Sorted by the lower of the two confidences, descending: the top rows are where both arms were sure and still split.

### pplx-decider-flash-v1.2 ↔ jev-latest — 91/500 rows

| Name | pplx-decider-flash-v1.2 | jev-latest |
| --- | --- | --- |
| Pure Baby Happy Time Sampo & Sabun Mandi Bayi Pump 350 ml | alat-mandi (0.955) | popok-perlengkapan-bayi (0.960) |
| Johnson's Baby Sabun Mandi & Sampo Bayi Pump 500 ml | alat-mandi (0.944) | popok-perlengkapan-bayi (0.950) |
| Johnson's Baby Sabun Mandi & Sampo Bayi Aloe Vera & Panthenol 375 ml | alat-mandi (0.946) | popok-perlengkapan-bayi (0.940) |
| Cussons Baby Deep Moisture Sampo & Sabun Mandi Bayi Refill 375 ml | alat-mandi (0.959) | popok-perlengkapan-bayi (0.920) |
| Cussons Baby Mild & Gentle Sabun Mandi & Sampo Bayi Refill 375 ml | alat-mandi (0.959) | popok-perlengkapan-bayi (0.920) |
| Kodomo Sabun Mandi Anak Foam Jeruk 250 ml | alat-mandi (0.947) | popok-perlengkapan-bayi (0.920) |
| Cessa Sabun & Sampo Bayi Refill 750 ml | alat-mandi (0.903) | popok-perlengkapan-bayi (0.920) |
| B&B Sabun Mandi & Sampo Anak Cuddle 240 + 60 ml | alat-mandi (0.950) | popok-perlengkapan-bayi (0.900) |
| 365 PREMIUM LYOCELL TOWEL 60X120 CM, 365 PREMIUM LYOCELL TOWEL PCK 70X135 | tissue-towel (0.886) | alat-mandi (0.970) |
| Kodomo Sampo Anak Foam Strawberry 250 ml | alat-mandi (0.904) | popok-perlengkapan-bayi (0.770) |
| Baso sapi besar | sapi-beef (0.753) | makanan-beku (0.860) |
| Gasol Tepung Organik Kacang Hijau 200 g | kacang-bijian (0.778) | tepung-bahan-kue (0.750) |
| Frisian Flag Krimer Kental Manis Cokelat 535 g | snack (0.724) | susu-uht (1.000) |
| SUMBER AYU Ramuan Manjakani With Whitening | kosmetik (0.728) | suplemen-herbal-obat (0.680) |
| Lee Kum Kee Minyak Wijen Murni 207 ml | minyak-goreng (0.847) | bumbu-bahan-masak (0.660) |
| Softies Masker Medis Duckshape 3 Ply 5 pcs | popok-perlengkapan-bayi (0.796) | lainnya (0.650) |
| Cap Lang Minyak Kayu Putih Bayi Plus Chamomile 60 ml | popok-perlengkapan-bayi (0.806) | suplemen-herbal-obat (0.630) |
| Fiesta Spicy Wing Pck 400gr | snack (0.668) | makanan-beku (0.600) |
| DAGING SEMUR | sapi-beef (0.856) | makanan-siap-saji (0.590) |
| 365 HAND WASH STRAWBERRY, LEMON, APPLE PCH 375ML | cuci-piring (0.574) | alat-mandi (0.840) |
| FROZEN Ikan Salmon Fillet | ikan-seafood (0.570) | makanan-beku (0.730) |
| Hair Lotion Candlenut Celery 100ml | alat-mandi (0.869) | kosmetik (0.570) |
| Lumpia ikan | ikan-seafood (0.682) | makanan-beku (0.570) |
| FRISIAN FLAG SUSU UHT NUTRIBRAIN OMEGA TPK 110ML, KARTON ISI : 36 TPK | susu-formula (0.558) | susu-uht (0.620) |
| Swallow Kamper Lemari Anti Bau Putih 300 g | cuci-baju (0.550) | pewangi-ruangan (0.770) |
| 365 SERBET KOTAK BESAR PCS 60X60CM, CEMPAL MITTEN PSG, SERBET GANTUNG PCS, SERBET MAKAN PCK 50X50CM, LAP SERBAGUNA 3'S | tissue-towel (0.602) | perlengkapan-rumah (0.550) |
| BenFarm Spicy Wings Ayam 400 g | snack (0.545) | ayam-unggas (0.590) |
| Betadine Gentle Protection Pembersih Kewanitaan Foam Immortelle 100 ml | alat-mandi (0.605) | suplemen-herbal-obat (0.540) |
| Miracle Intensive Bond Repair Mask 12ml | kosmetik (0.848) | alat-mandi (0.540) |
| Gillette Vector Mata Pisau Cukur Refill 2 pcs | perawatan-mulut (0.812) | lainnya (0.530) |
| Saringan Minyak 12 | minyak-goreng (0.527) | perlengkapan-rumah (0.560) |
| Me-O Creamy Treats Salmon, Bonito, Kitten Chicken Liver, Tuna Goatsmilk 30gr | makanan-bayi (0.512) | makanan-hewan (0.980) |
| Kahf Volumized Suave Hair Powder Penata Rambut Pria 10 g | alat-mandi (0.506) | kosmetik (0.900) |
| Payung lipat 3 MIAO 26313 | perlengkapan-rumah (0.497) | lainnya (0.620) |
| ADEM SARI HEALTHY DRINK CHING KU SENSACOOLS, HEALTY DRINK HERBAL LEMON KLG 310GR | teh-kopi (0.492) | minuman-lain (0.530) |
| SANDWICH 3IN1 5 FRESH PACK | roti-bakery-cake (0.606) | makanan-siap-saji (0.490) |
| HATI SAPI | ayam-unggas (0.463) | sapi-beef (0.960) |
| Dry Care Pants SJ XL36, XXL34 | popok-perlengkapan-bayi (0.456) | pakaian (0.630) |
| Gembok Stainless 30mm Panjang, Pendek | perlengkapan-rumah (0.450) | lainnya (0.670) |
| Gillette Mach3 Fresh Alat Cukur 1 pcs | perawatan-mulut (0.790) | lainnya (0.450) |
| SEDAAP Goreng Chef Devina, Ayam Krispi, Korean Spicy Chicken, Salero Padang, Ayam Bakar Limau, Cheese Buldak | snack (0.491) | makanan-siap-saji (0.450) |
| Fresh99 PP Mix Berry Refill 575ml | minuman-lain (0.507) | cuci-baju (0.440) |
| 16cm SAUCE PAN | alat-makan (0.670) | perlengkapan-rumah (0.430) |
| Schick Quattro Titanium Kit Alat Cukur Pria Kit 1 pcs + 2 Refill | perawatan-mulut (0.532) | lainnya (0.430) |
| Electrik Water Pump Sw_Cq04 | elektronik (0.426) | lainnya (0.440) |
| Cimory Minuman Yogurt Stroberi 240 ml | susu-uht (0.413) | keju-yogurt (0.670) |
| Cream Carbonara 80g / Meaty Bolognese 76g / Aglio Olio 75g / Goreng 79g | saus-kecap (0.763) | mi-instan-pasta (0.410) |
| KONGKEE Udang | ikan-seafood (0.536) | snack (0.410) |
| Perf Boost Himalayan, Casablanca, Japanese Peach 650ml | parfum-deodoran (0.839) | cuci-baju (0.410) |
| Selection facial cotton 35/50gr, special tipis 17's | tissue-towel (0.401) | lainnya (0.670) |
| Makarizo Hair Energy Scentsations Parfum Rambut Morning Dew 100 ml | alat-mandi (0.725) | parfum-deodoran (0.400) |
| CUSSONS Cream Mild Gentle, Soft Smooth, Nourish Care, Fresh Nourish | kosmetik (0.396) | alat-mandi (0.420) |
| Selimut DWS Single Polos Emboss 150x200 700g | tissue-towel (0.394) | perlengkapan-rumah (0.700) |
| Backpack Fancy, Cocoly, Serut Fancy Mix Colour | pakaian (0.393) | lainnya (0.510) |
| KHONG GUAN Assorted Red 300g | snack (0.492) | kacang-bijian (0.380) |
| YOA Cotton Bud | tissue-towel (0.610) | lainnya (0.380) |
| Pureats Snack Yogurt Anak Smoothie Melts Rasa Pisang Nanas 18 g | snack (0.378) | keju-yogurt (0.570) |
| IKAN KUEK LILIN | ikan-seafood (0.504) | roti-bakery-cake (0.370) |
| Cap Badak Botol 500ml | minuman-lain (0.370) | popok-perlengkapan-bayi (0.540) |
| Oikos Tabung Gas Mini Portabel 235 g | susu-uht (0.363) | lainnya (0.680) |
| Tropicana Slim Beras Porang Instan Nasi Goreng Box | beras (0.357) | makanan-siap-saji (0.880) |
| Saltera Garam halus | saus-kecap (0.345) | bumbu-bahan-masak (1.000) |
| California Comforter Lite 150x190 | tissue-towel (0.341) | perlengkapan-rumah (0.630) |
| Shabu set sukiyaki, tom yum | makanan-siap-saji (0.365) | bumbu-bahan-masak (0.340) |
| Karbol Pine, Sereh Lemon Ref 700ml | minuman-lain (0.334) | pembersih-rumah (0.960) |
| Merbabu Ketan Putih | beras (0.334) | roti-bakery-cake (0.490) |
| Active Dino, Polca Sweet, Club Soccer, Ballet Mermaid Bottle 530ml | popok-perlengkapan-bayi (0.767) | alat-makan (0.320) |
| Nyemek Jogja rasa rendang Banghdes'e kari 84gr | makanan-siap-saji (0.316) | snack (0.670) |
| Cleo Air Murni 1 L | minuman-lain (0.448) | susu-uht (0.310) |
| Mr Ishii Konnyaku Grain Shirataki Basah | snack (0.297) | mi-instan-pasta (0.820) |
| MW Multi Prot Healthy Bright, Natural Greentea, Multi Protect Zero 250ml | teh-kopi (0.295) | minuman-lain (0.410) |
| Selai Coklat 150gr | saus-kecap (0.285) | snack (0.330) |
| 365 CHICKEN EGG ROLL PCK 350GR | roti-bakery-cake (0.273) | makanan-beku (0.660) |
| Disney Princess Sisir Assorted | perawatan-mulut (0.442) | mainan (0.260) |
| SERENA Rodeo long Vanilla 138g | parfum-deodoran (0.443) | snack (0.260) |
| PROCAL Gold 400gr | suplemen-herbal-obat (0.760) | tepung-bahan-kue (0.240) |
| Disney Princess Jepit Rambut Anak D100S2 Assorted | mainan (0.232) | lainnya (0.580) |
| Dee-dee Sampo Anak Apple Refill 200 ml | minuman-lain (0.336) | pewangi-ruangan (0.230) |
| SG Flip W PG Box | popok-perlengkapan-bayi (0.224) | susu-formula (0.850) |
| SUPERSOL Karbol Pine, Sereh, Floral Mint 720gr | pewangi-ruangan (0.218) | pembersih-rumah (0.960) |
| Cair Pink, White 750ml | minuman-lain (0.661) | cuci-baju (0.210) |
| CINCAU MANIS JERUK PCS | ayam-unggas (0.199) | snack (0.460) |
| Serbet Kain 301 | cuci-baju (0.553) | lainnya (0.170) |
| Jas Hujan Ponco | cuci-baju (0.166) | pakaian (0.900) |
| Black Shine 450ml | minuman-lain (0.157) | otomotif (0.400) |
| Colorfun Donut Hand BA 820ml | minuman-lain (0.259) | lainnya (0.130) |
| PP Lime Pouch 610gr | minuman-lain (0.449) | pembersih-rumah (0.130) |
| Kenmaster Gembok Panjang BL50L 50 mm | perlengkapan-rumah (0.127) | lainnya (0.780) |
| REGAL MARIE PCK | roti-bakery-cake (0.122) | snack (0.150) |
| Aibon Lem Tube 40gr | alat-mandi (0.329) | snack (0.090) |
| 109D Mix Color | parfum-deodoran (0.077) | lainnya (0.470) |

Sorted by the lower of the two confidences, descending: the top rows are where both arms were sure and still split.

### pplx-decider-v1.2 ↔ jev-latest — 71/500 rows

| Name | pplx-decider-v1.2 | jev-latest |
| --- | --- | --- |
| Disney Tritan Toy Story Buzz, Lotso Hang Ba 720 | alat-makan (0.926) | mainan (0.930) |
| Makarizo Hair Energy Vitaglitz Serum Rambut Aloe Melon 6 pcs | alat-mandi (0.838) | kosmetik (0.930) |
| SEDAAP Soto Isi 5x75g/ Ayam Bawang 5x71g pck | bumbu-bahan-masak (0.848) | makanan-siap-saji (0.820) |
| Garnier Ultra Color Pewarna Rambut 7.3 Golden Brown 30 g | alat-mandi (0.798) | kosmetik (0.880) |
| Garnier Creme Riche Pewarna Rambut 6.64 Merah Berry 55 ml | alat-mandi (0.796) | kosmetik (0.870) |
| LIFREE Pants Extra Serap M5, L4, XL3 | popok-perlengkapan-bayi (0.943) | pakaian (0.770) |
| Garnier Express Cream Pewarna Rambut 01 Hitam Alami 20 g | alat-mandi (0.751) | kosmetik (0.880) |
| CBD Collagen Repair Serum Oil untuk Rambut Rusak 100 ml | alat-mandi (0.661) | kosmetik (0.690) |
| Lee Kum Kee Minyak Wijen Murni 207 ml | minyak-goreng (0.777) | bumbu-bahan-masak (0.660) |
| Softies Masker Medis Duckshape 3 Ply 5 pcs | suplemen-herbal-obat (0.707) | lainnya (0.650) |
| Dry Care Pants SJ XL36, XXL34 | popok-perlengkapan-bayi (0.807) | pakaian (0.630) |
| GATSBY Styling Pomade Supreme Grease, Perfect Rise | alat-mandi (0.611) | kosmetik (0.750) |
| Kodomo Sampo Anak Foam Strawberry 250 ml | alat-mandi (0.603) | popok-perlengkapan-bayi (0.770) |
| Hair Lotion Candlenut Celery 100ml | alat-mandi (0.879) | kosmetik (0.570) |
| SUMBER AYU Ramuan Manjakani With Whitening | alat-mandi (0.569) | suplemen-herbal-obat (0.680) |
| Ellips Vitamin Rambut Smooth & Silky 6 pcs | alat-mandi (0.549) | suplemen-herbal-obat (0.860) |
| NATURALLY FRESH MANGGA KIOJAY | minuman-lain (0.540) | buah (1.000) |
| Cap Badak Botol 500ml | suplemen-herbal-obat (0.759) | popok-perlengkapan-bayi (0.540) |
| Ellips Vitamin Rambut Hair Treatment 6 pcs | alat-mandi (0.698) | suplemen-herbal-obat (0.540) |
| Gillette Vector Mata Pisau Cukur Refill 2 pcs | alat-mandi (0.617) | lainnya (0.530) |
| ROYAL SAUSAGE DAEGU ORIGINAL, JEJU CHEEZY, NAMI FREAKIN HOT 55GR | snack (0.583) | makanan-beku (0.530) |
| Pureats Snack Yogurt Anak Smoothie Melts Rasa Pisang Nanas 18 g | makanan-bayi (0.502) | keju-yogurt (0.570) |
| Loka Bottle 1050ml | alat-makan (0.763) | minuman-lain (0.500) |
| Carrera Sampo Mobil 800 ml | otomotif (0.883) | alat-mandi (0.480) |
| Pie Bis | snack (0.503) | roti-bakery-cake (0.470) |
| Muffin bar l | snack (0.468) | roti-bakery-cake (0.700) |
| 365 PERALATAN MENCUCI PAKAIAN PCS | perlengkapan-rumah (0.451) | cuci-baju (0.820) |
| Gillette Mach3 Fresh Alat Cukur 1 pcs | alat-mandi (0.670) | lainnya (0.450) |
| Ensure Gold Minuman Serbuk Vanila & Cokelat Klg 800gr, maks. 4 klg | susu-uht (0.664) | teh-kopi (0.440) |
| Fresh99 PP Mix Berry Refill 575ml | minuman-lain (0.562) | cuci-baju (0.440) |
| CONFIDENCE Pants Daily Fresh M9, L8 | popok-perlengkapan-bayi (0.436) | pakaian (0.520) |
| Ekonomi Sabun Krim Serbaguna Fresh Citrus 380 g | cuci-piring (0.435) | alat-mandi (0.560) |
| Schick Quattro Titanium Kit Alat Cukur Pria Kit 1 pcs + 2 Refill | alat-mandi (0.531) | lainnya (0.430) |
| CUSSONS Cream Mild Gentle, Soft Smooth, Nourish Care, Fresh Nourish | popok-perlengkapan-bayi (0.443) | alat-mandi (0.420) |
| Schick Silk Effects Plus Alat Cukur Wanita Original | alat-mandi (0.581) | kosmetik (0.420) |
| SEDAAP Goreng Chef Devina, Ayam Krispi, Korean Spicy Chicken, Salero Padang, Ayam Bakar Limau, Cheese Buldak | tepung-bahan-kue (0.412) | makanan-siap-saji (0.450) |
| Fiesta Spicy Wing Pck 400gr | snack (0.412) | makanan-beku (0.600) |
| MW Multi Prot Healthy Bright, Natural Greentea, Multi Protect Zero 250ml | susu-uht (0.562) | minuman-lain (0.410) |
| Cereal Koko Crunch / Double Choco / Milo / Honeystar / Trix | kacang-bijian (0.406) | snack (0.430) |
| Makarizo Hair Energy Scentsations Parfum Rambut Morning Dew 100 ml | alat-mandi (0.691) | parfum-deodoran (0.400) |
| CINCAU MANIS JERUK PCS | minuman-lain (0.397) | snack (0.460) |
| Sweety Silver Pants SJ M60 | popok-perlengkapan-bayi (0.373) | pakaian (0.640) |
| Grandville Abon Sapi Anak Pedas 90 g | sapi-beef (0.635) | snack (0.360) |
| Swallow Kamper Bola Kamar Mandi Warna Wangi Bunga 3 pcs | pewangi-ruangan (0.585) | alat-mandi (0.340) |
| 1pc ULTRA Teh Kotak 300ml + 1pc YOGYA BAKERY Roti Bakar 1 Rasa | roti-bakery-cake (0.335) | teh-kopi (0.490) |
| Cream | susu-uht (0.335) | keju-yogurt (0.420) |
| NOURI BENTO | makanan-bayi (0.331) | makanan-siap-saji (0.960) |
| Active Dino, Polca Sweet, Club Soccer, Ballet Mermaid Bottle 530ml | minuman-lain (0.400) | alat-makan (0.320) |
| Electrik Water Pump Sw_Cq04 | elektronik (0.318) | lainnya (0.440) |
| KHONG GUAN Assorted Red 300g | snack (0.316) | kacang-bijian (0.380) |
| Cleo Air Murni 1 L | minuman-lain (0.800) | susu-uht (0.310) |
| SKIPPY JAM CREAMY PEANUT BUTTER, PEANUT BUTTER SUPER CHUNK BTL 340GR | saus-kecap (0.323) | kacang-bijian (0.310) |
| Perf Boost Himalayan, Casablanca, Japanese Peach 650ml | pewangi-ruangan (0.301) | cuci-baju (0.410) |
| IKAN KUEK LILIN | ikan-seafood (0.297) | roti-bakery-cake (0.370) |
| Ekonomi Sabun Krim Serbaguna Anti Noda Clean & Fresh 380 g | cuci-piring (0.382) | alat-mandi (0.270) |
| SG Flip W PG Box | popok-perlengkapan-bayi (0.268) | susu-formula (0.850) |
| SANDWICH 3IN1 5 FRESH PACK | roti-bakery-cake (0.258) | makanan-siap-saji (0.490) |
| PROCAL Gold 400gr | suplemen-herbal-obat (0.244) | tepung-bahan-kue (0.240) |
| WHITE BOTOL | minuman-lain (0.235) | popok-perlengkapan-bayi (0.620) |
| Dee-dee Sampo Anak Apple Refill 200 ml | alat-mandi (0.527) | pewangi-ruangan (0.230) |
| Backpack Fancy, Cocoly, Serut Fancy Mix Colour | snack (0.212) | lainnya (0.510) |
| Black Shine 450ml | pembersih-rumah (0.205) | otomotif (0.400) |
| KONGKEE Udang | makanan-beku (0.205) | snack (0.410) |
| Bio dw jeruk nipis pch | minuman-lain (0.204) | buah (0.220) |
| Selection facial cotton 35/50gr, special tipis 17's | pembalut (0.201) | lainnya (0.670) |
| Hdk Polos Spr Premium Soflon 70x140 | pembalut (0.193) | pakaian (0.560) |
| Malkist pouch | perlengkapan-rumah (0.142) | snack (0.210) |
| Serbet Kain 301 | perlengkapan-rumah (0.140) | lainnya (0.170) |
| Colorfun Donut Hand BA 820ml | alat-mandi (0.347) | lainnya (0.130) |
| PP Lime Pouch 610gr | buah (0.127) | pembersih-rumah (0.130) |
| Aibon Lem Tube 40gr | pembersih-rumah (0.216) | snack (0.090) |

Sorted by the lower of the two confidences, descending: the top rows are where both arms were sure and still split.

## How to read this

- **Accuracy is gold-set accuracy.** The 500-name draw measures agreement, not truth; the hand-labelled gold items are the only absolute anchor. Their rationales quote the taxonomy. The `excluded` entries are the names the v0.2 taxonomy text could not decide: v0.3 resolves four of them, but they stay unscored. The 60 ids and `expected` labels are unchanged since v1; the `gold.json` bytes moved at the v2 re-seal (one rationale re-quoted), so each run pins the gold file it was measured against and archived accuracy is printed frozen instead of re-scored.
- **Cost is measured.** `usage.cost` from the provider, per answered call, × 1,000; a run that failed calls shows it in coverage, not in a lower price.
- **One attempt per call.** A 429, a 5xx or a timeout is a failed row, never retried. Re-run that model later if the failure rate is material.
- **Superseded runs are kept, not deleted.** An earlier samples generation lives under `superseded/v<n>/` as read-only history: the report reads it, prints its own draw overlap, and never uses it for selection or agreement (its sample manifest is committed at `superseded/v<n>/samples/version.json`). `runs/` stays the active append-only store at one samples generation.
- **Adding a model is two commands:** `./scripts/bench.sh run --task decision --model <id>` then `./scripts/bench.sh report --task decision`. The flow never rewrites an existing run.
