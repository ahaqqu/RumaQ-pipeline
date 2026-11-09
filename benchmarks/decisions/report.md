# Decision benchmark report

Generated offline from the committed samples (`benchmarks/decisions/samples/`) and run files (`benchmarks/decisions/runs/`) — never hand-edited. The request is the production categorization prompt (`kategoriQuestion()`), one HTTP attempt per name, no retries.

- Samples **v2** — **500** drawn names (seed `rumaq-decision-v1-20261109`) + **60** hand-labelled gold items (5 excluded: v0.2 taxonomy ambiguity, kept unscored).
- Taxonomy **v0.3** (`sha256:85eae6c65662fc2eec3d2b38670f0b97d377999f8c10ed1eb377243b6025650b`), one choice over the 48 sealed buckets.
- Runs: **3**, calls: **1632**, measured spend: **$0.0895** (`usage.cost`).

> **Superseded evidence.** All 3 committed run(s) were produced at an earlier samples seal (`perplexity/pplx-decider-v1.2` — samples v1, taxonomy v0.2; `perplexity/pplx-decider-flash-v1.2` — samples v1, taxonomy v0.2; `~typesafe/jev-latest` — samples v1, taxonomy v0.2), while the committed samples are **v2** (taxonomy **v0.3**). Their numbers below are the committed measured numbers, reproduced unchanged: nothing is re-estimated, no arm is re-scored, and no old run file is touched. No run at v2 exists yet — the v2 re-run of these arms is a separate follow-up, so the selection below is the mechanical rule applied to the old evidence: history, not a current result.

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
| `perplexity/pplx-decider-v1.2` | `runs/perplexity-pplx-decider-v1-2.json` | v1 (superseded) | v0.2 (superseded) | 496/500 | yes | `perplexity/pplx-decider-v1.2-20261016` | 544/544 | 100.0% | 100.0% (60/60; 95% CI 94.0–100.0%) | $0.0373 | 851 ms | 1398 ms |
| `perplexity/pplx-decider-flash-v1.2` | `runs/perplexity-pplx-decider-flash-v1-2.json` | v1 (superseded) | v0.2 (superseded) | 496/500 | — | `perplexity/pplx-decider-flash-v1.2-20261016` | 544/544 | 100.0% | 98.3% (59/60; 95% CI 91.1–99.7%) | $0.0187 | 512 ms | 595 ms |
| `~typesafe/jev-latest` | `runs/typesafe-jev-latest.json` | v1 (superseded) | v0.2 (superseded) | 496/500 | — | `typesafe/jev-1.14-20261014` | 544/544 | 100.0% | 98.3% (59/60; 95% CI 91.1–99.7%) | $0.1085 | 445 ms | 519 ms |

`Draw overlap` is how many of the run’s answered sample names are also in the committed v2 draw. A taxonomy edit can move names between the draw's strata, so a superseded run may cover a slightly different 500 names; coverage and agreement describe the draw it actually called, while gold accuracy is unaffected because the gold labels are the same ones.

**Provider routing:** `perplexity/pplx-decider-v1.2` was answered by Perplexity (501), Makora (43). Cost and latency are a blend of those routes; the run header can name only one provider, so the split is printed here.

Gold accuracy is `correct / answered gold items`, with a 95% Wilson binomial interval; p50/p95 cover answered calls only. A failed call is never scored as wrong and never enters the latency sample, so read Coverage beside accuracy: an arm that skips its hard items cannot earn credit for them. 60 gold items make the interval wide: read overlapping intervals as "not separated by this sample", not as a tie on quality.

## Selection

**This recommendation rests on superseded evidence.** Every committed run predates the committed samples (v2 / taxonomy v0.3); the rule below is applied to the committed numbers exactly as it was before, but re-run the arms at v2 before treating the pick as current.

**Recommendation: `perplexity/pplx-decider-flash-v1.2`.** perplexity/pplx-decider-flash-v1.2 is recommended: its gold accuracy (95% CI 91.1–99.7%) overlaps the best arm's interval (`perplexity/pplx-decider-v1.2`: 100.0%, 95% CI 94.0–100.0%), and it is the cheapest of those arms. Risk: the cheaper pick missed 1 gold item(s) the more accurate arm answered correctly (e.g. "Kertas Hvs A4 75gr" → tissue-towel at 0.83; the hand label is lainnya — v0.3 lists paper/stationery positively ("Tidak cocok dengan kategori mana pun di atas; kertas HVS/kertas printer dan alat tulis/stationery … masuk di sini"), and tissue-towel excludes it ("BUKAN kertas HVS/kertas printer/alat tulis (lainnya)")); if that edge matters operationally, the more accurate arm is the safer default.

Cheapest measured arm: `perplexity/pplx-decider-flash-v1.2` at $0.0187 per 1,000 decisions; best measured gold accuracy: `perplexity/pplx-decider-v1.2`.

**Production default:** `perplexity/pplx-decider-v1.2` stays the default. This report supplies evidence for the owner's call; it does not switch the default by itself.

The rule is mechanical: the recommended arm is the cheapest among the arms whose 95% gold accuracy interval overlaps the best arm's. That is "if quality is similar, choose the cheaper" made explicit. If no other arm overlaps, the best-accuracy arm is the pick; an arm that did not answer every gold item is never eligible (its accuracy would be measured over the answers it chose to give).

## Agreement matrix (raw)

| Arm | pplx-decider-v1.2 | pplx-decider-flash-v1.2 | jev-latest |
| --- | --- | --- | --- |
| pplx-decider-v1.2 | — | 396/500 (79.2%) | 417/500 (83.4%) |
| pplx-decider-flash-v1.2 | 396/500 (79.2%) | — | 408/500 (81.6%) |
| jev-latest | 417/500 (83.4%) | 408/500 (81.6%) | — |

Cells are `agree/both (percent)` over the 500-name draw, matched by source entry id. A failed call or a missing answer is not a disagreement: it leaves the denominator.

## Agreement matrix (both confidence ≥ 0.60)

| Arm | pplx-decider-v1.2 | pplx-decider-flash-v1.2 | jev-latest |
| --- | --- | --- | --- |
| pplx-decider-v1.2 | — | 340/359 (94.7%) | 367/382 (96.1%) |
| pplx-decider-flash-v1.2 | 340/359 (94.7%) | — | 360/376 (95.7%) |
| jev-latest | 367/382 (96.1%) | 360/376 (95.7%) | — |

The confident view only counts rows where BOTH arms answered at or above the floor — a low-confidence abstention is not a disagreement worth scoring.

## Gold misses

The absolute anchor is only useful if its misses are visible. These are the hand-labelled items an arm got wrong, most confident first. A single confident miss on a taxonomy edge is a real failure mode even when the headline accuracy is high.

### pplx-decider-flash-v1.2 — 1 miss(es)

| Name | Expected | Answered | Confidence | Taxonomy rationale |
| --- | --- | --- | --- | --- |
| Kertas Hvs A4 75gr | lainnya | tissue-towel | 0.830 | lainnya: v0.3 lists paper/stationery positively ("Tidak cocok dengan kategori mana pun di atas; kertas HVS/kertas printer dan alat tulis/stationery … masuk di sini"), and tissue-towel excludes it ("BUKAN kertas HVS/kertas printer/alat tulis (lainnya)") |

### jev-latest — 1 miss(es)

| Name | Expected | Answered | Confidence | Taxonomy rationale |
| --- | --- | --- | --- | --- |
| Carrera Sampo Mobil 800 ml | otomotif | alat-mandi | 0.520 | otomotif: "Perawatan mobil & motor: car shampoo, ..." |

## Is confidence calibrated?

Calibration is measured on the gold answers only (accuracy is known there). `ECE` is the count-weighted gap between stated confidence and observed accuracy; ≤ 0.10 is reported as calibrated. A well-ranked but over-confident model can be useful and still fail this check — the point is to know which it is.

### pplx-decider-v1.2 — perplexity/pplx-decider-v1.2

| Confidence | Answers | Correct | Accuracy | Mean stated |
| --- | --- | --- | --- | --- |
| < 0.50 | 0 | 0 | — | — |
| 0.50–0.60 | 2 | 2 | 100.0% | 0.544 |
| 0.60–0.80 | 1 | 1 | 100.0% | 0.605 |
| 0.80–0.95 | 7 | 7 | 100.0% | 0.895 |
| 0.95–0.99 | 31 | 31 | 100.0% | 0.978 |
| ≥ 0.99 | 19 | 19 | 100.0% | 0.993 |

ECE **0.048** over 60 gold answer(s) — **confidence is calibrated** at the 0.10 tolerance.

### pplx-decider-flash-v1.2 — perplexity/pplx-decider-flash-v1.2

| Confidence | Answers | Correct | Accuracy | Mean stated |
| --- | --- | --- | --- | --- |
| < 0.50 | 0 | 0 | — | — |
| 0.50–0.60 | 0 | 0 | — | — |
| 0.60–0.80 | 3 | 3 | 100.0% | 0.697 |
| 0.80–0.95 | 35 | 34 | 97.1% | 0.902 |
| 0.95–0.99 | 21 | 21 | 100.0% | 0.968 |
| ≥ 0.99 | 1 | 1 | 100.0% | 0.991 |

ECE **0.067** over 60 gold answer(s) — **confidence is calibrated** at the 0.10 tolerance.

### jev-latest — ~typesafe/jev-latest

| Confidence | Answers | Correct | Accuracy | Mean stated |
| --- | --- | --- | --- | --- |
| < 0.50 | 0 | 0 | — | — |
| 0.50–0.60 | 1 | 0 | 0.0% | 0.520 |
| 0.60–0.80 | 3 | 3 | 100.0% | 0.717 |
| 0.80–0.95 | 8 | 8 | 100.0% | 0.902 |
| 0.95–0.99 | 5 | 5 | 100.0% | 0.976 |
| ≥ 0.99 | 43 | 43 | 100.0% | 0.999 |

ECE **0.038** over 60 gold answer(s) — **confidence is calibrated** at the 0.10 tolerance.

## Where the arms disagree

### pplx-decider-v1.2 ↔ pplx-decider-flash-v1.2 — 104/500 rows

| Name | pplx-decider-v1.2 | pplx-decider-flash-v1.2 |
| --- | --- | --- |
| Disney Tritan Toy Story Buzz, Lotso Hang Ba 720 | alat-makan (0.900) | mainan (0.859) |
| 365 PREMIUM LYOCELL TOWEL 60X120 CM, 365 PREMIUM LYOCELL TOWEL PCK 70X135 | alat-mandi (0.819) | tissue-towel (0.873) |
| Gasol Tepung Organik Kacang Hijau 200 g | tepung-bahan-kue (0.812) | kacang-bijian (0.780) |
| Pure Baby Happy Time Sampo & Sabun Mandi Bayi Pump 350 ml | popok-perlengkapan-bayi (0.759) | alat-mandi (0.944) |
| Johnson's Baby Sabun Mandi & Sampo Bayi Aloe Vera & Panthenol 375 ml | popok-perlengkapan-bayi (0.737) | alat-mandi (0.933) |
| Cussons Baby Deep Moisture Sampo & Sabun Mandi Bayi Refill 375 ml | popok-perlengkapan-bayi (0.731) | alat-mandi (0.957) |
| Garnier Creme Riche Pewarna Rambut 6.64 Merah Berry 55 ml | alat-mandi (0.729) | kosmetik (0.782) |
| Cream Carbonara 80g / Meaty Bolognese 76g / Aglio Olio 75g / Goreng 79g | mi-instan-pasta (0.719) | saus-kecap (0.750) |
| Baso sapi besar | makanan-beku (0.953) | sapi-beef (0.714) |
| Garnier Express Cream Pewarna Rambut 01 Hitam Alami 20 g | alat-mandi (0.695) | kosmetik (0.863) |
| Johnson's Baby Sabun Mandi & Sampo Bayi Pump 500 ml | popok-perlengkapan-bayi (0.689) | alat-mandi (0.918) |
| Garnier Express Cream Pewarna Rambut 3 Coklat Kehitaman 20 ml | alat-mandi (0.687) | kosmetik (0.857) |
| Makarizo Hair Energy Vitaglitz Serum Rambut Aloe Melon 6 pcs | alat-mandi (0.683) | kosmetik (0.709) |
| LIFREE Pants Extra Serap M5, L4, XL3 | popok-perlengkapan-bayi (0.929) | pakaian (0.658) |
| Miracle Intensive Bond Repair Mask 12ml | alat-mandi (0.635) | kosmetik (0.849) |
| Cussons Baby Mild & Gentle Sabun Mandi & Sampo Bayi Refill 375 ml | popok-perlengkapan-bayi (0.625) | alat-mandi (0.946) |
| Frisian Flag Krimer Kental Manis Cokelat 535 g | susu-uht (0.958) | snack (0.607) |
| FROZEN Ikan Salmon Fillet | makanan-beku (0.856) | ikan-seafood (0.606) |
| Softies Masker Medis Duckshape 3 Ply 5 pcs | suplemen-herbal-obat (0.601) | popok-perlengkapan-bayi (0.833) |
| Saringan Minyak 12 | perlengkapan-rumah (0.597) | minyak-goreng (0.689) |
| FRISIAN FLAG SUSU UHT NUTRIBRAIN OMEGA TPK 110ML, KARTON ISI : 36 TPK | susu-uht (0.952) | susu-formula (0.596) |
| HATI SAPI | sapi-beef (0.961) | ayam-unggas (0.596) |
| Airpro Pengharum Mobil Sauvignon 10 ml | pewangi-ruangan (0.596) | otomotif (0.833) |
| Garnier Ultra Color Pewarna Rambut 7.3 Golden Brown 30 g | alat-mandi (0.752) | kosmetik (0.593) |
| CBD Collagen Repair Serum Oil untuk Rambut Rusak 100 ml | alat-mandi (0.585) | kosmetik (0.839) |
| Cap Lang Minyak Kayu Putih Bayi Plus Chamomile 60 ml | suplemen-herbal-obat (0.583) | popok-perlengkapan-bayi (0.817) |
| SUMBER AYU Ramuan Manjakani With Whitening | alat-mandi (0.577) | kosmetik (0.712) |
| ROYAL SAUSAGE DAEGU ORIGINAL, JEJU CHEEZY, NAMI FREAKIN HOT 55GR | snack (0.581) | makanan-beku (0.567) |
| STELLA CAR FRESHENER HANG N FLIP JASMINE FLOW, AQUA REFLECTION PCK 9ML | pewangi-ruangan (0.871) | otomotif (0.561) |
| Airpro Viva Life Series Pengharum Mobil Tokyo Sakura 42 g | pewangi-ruangan (0.560) | otomotif (0.812) |
| Cessa Sabun & Sampo Bayi Refill 750 ml | popok-perlengkapan-bayi (0.559) | alat-mandi (0.887) |
| Gillette Vector Mata Pisau Cukur Refill 2 pcs | alat-mandi (0.546) | perawatan-mulut (0.744) |
| Swallow Kamper Lemari Anti Bau Putih 300 g | pewangi-ruangan (0.528) | cuci-baju (0.756) |
| Pie Bis | snack (0.525) | roti-bakery-cake (0.557) |
| Wagon Container 45L Forest Green, Dark Brown | perlengkapan-rumah (0.833) | lainnya (0.524) |
| ADEM SARI HEALTHY DRINK CHING KU SENSACOOLS, HEALTY DRINK HERBAL LEMON KLG 310GR | minuman-lain (0.563) | teh-kopi (0.523) |
| Oikos Tabung Gas Mini Portabel 235 g | lainnya (0.642) | susu-uht (0.515) |
| 365 SERBET KOTAK BESAR PCS 60X60CM, CEMPAL MITTEN PSG, SERBET GANTUNG PCS, SERBET MAKAN PCK 50X50CM, LAP SERBAGUNA 3'S | perlengkapan-rumah (0.511) | tissue-towel (0.612) |
| 365 PERALATAN MENCUCI PAKAIAN PCS | perlengkapan-rumah (0.509) | cuci-baju (0.690) |
| Betadine Gentle Protection Pembersih Kewanitaan Foam Immortelle 100 ml | suplemen-herbal-obat (0.507) | alat-mandi (0.610) |
| 16cm SAUCE PAN | perlengkapan-rumah (0.497) | alat-makan (0.587) |
| Airpro inVent Pengharum Mobil Midnight Breeze 9 ml | pewangi-ruangan (0.486) | otomotif (0.668) |
| SEDAAP Soto Isi 5x75g/ Ayam Bawang 5x71g pck | bumbu-bahan-masak (0.688) | makanan-siap-saji (0.480) |
| Ekonomi Sabun Krim Serbaguna Fresh Citrus 380 g | cuci-piring (0.479) | alat-mandi (0.847) |
| Ensure Gold Minuman Serbuk Vanila & Cokelat Klg 800gr, maks. 4 klg | susu-uht (0.660) | teh-kopi (0.477) |
| Selimut DWS Single Polos Emboss 150x200 700g | perlengkapan-rumah (0.489) | tissue-towel (0.472) |
| CUSSONS Cream Mild Gentle, Soft Smooth, Nourish Care, Fresh Nourish | alat-mandi (0.739) | kosmetik (0.433) |
| Muffin bar l | snack (0.425) | roti-bakery-cake (0.822) |
| Tropicana Slim Beras Porang Instan Nasi Goreng Box | makanan-siap-saji (0.533) | beras (0.421) |
| SEDAAP Goreng Chef Devina, Ayam Krispi, Korean Spicy Chicken, Salero Padang, Ayam Bakar Limau, Cheese Buldak | bumbu-bahan-masak (0.420) | snack (0.444) |
| Kahf Volumized Suave Hair Powder Penata Rambut Pria 10 g | kosmetik (0.419) | alat-mandi (0.499) |
| Me-O Creamy Treats Salmon, Bonito, Kitten Chicken Liver, Tuna Goatsmilk 30gr | makanan-hewan (0.977) | makanan-bayi (0.410) |
| 365 HAND WASH STRAWBERRY, LEMON, APPLE PCH 375ML | alat-mandi (0.795) | cuci-piring (0.407) |
| BenFarm Spicy Wings Ayam 400 g | ayam-unggas (0.396) | snack (0.420) |
| Ellips Vitamin Rambut Smooth & Silky 6 pcs | alat-mandi (0.394) | suplemen-herbal-obat (0.728) |
| VAPE Electric Liq Refill Sakura Blossom, Fruity Fresh 90 Malam | pembasmi-serangga (0.982) | pewangi-ruangan (0.390) |
| Disney Princess Aksesoris Rambut Set Assorted | mainan (0.465) | lainnya (0.388) |
| Cimory Minuman Yogurt Stroberi 240 ml | keju-yogurt (0.706) | susu-uht (0.387) |
| Loka Bottle 1050ml | alat-makan (0.778) | minuman-lain (0.383) |
| CONFIDENCE Pants Daily Fresh M9, L8 | popok-perlengkapan-bayi (0.395) | pakaian (0.379) |
| California Comforter Lite 150x190 | perlengkapan-rumah (0.417) | tissue-towel (0.379) |
| Lumpia ikan | makanan-beku (0.378) | ikan-seafood (0.620) |
| Active Dino, Polca Sweet, Club Soccer, Ballet Mermaid Bottle 530ml | minuman-lain (0.377) | popok-perlengkapan-bayi (0.803) |
| Ekonomi Sabun Krim Serbaguna Anti Noda Clean & Fresh 380 g | cuci-piring (0.365) | alat-mandi (0.687) |
| Gillette Mach3 Fresh Alat Cukur 1 pcs | alat-mandi (0.730) | perawatan-mulut (0.361) |
| Cair Pink, White 750ml | cuci-baju (0.358) | minuman-lain (0.649) |
| GATSBY Styling Pomade Supreme Grease, Perfect Rise | alat-mandi (0.513) | kosmetik (0.358) |
| Pureats Snack Yogurt Anak Smoothie Melts Rasa Pisang Nanas 18 g | makanan-bayi (0.433) | snack (0.355) |
| Sweety Silver Pants SJ M60 | popok-perlengkapan-bayi (0.354) | pakaian (0.631) |
| NOURI BENTO | makanan-bayi (0.351) | makanan-siap-saji (0.613) |
| Disney Princess Jepit Rambut Anak D100S2 Assorted | lainnya (0.567) | mainan (0.349) |
| Schick Silk Effects Plus Alat Cukur Wanita Original | alat-mandi (0.554) | kosmetik (0.341) |
| Schick Quattro Titanium Kit Alat Cukur Pria Kit 1 pcs + 2 Refill | alat-mandi (0.505) | perawatan-mulut (0.336) |
| SERENA Rodeo long Vanilla 138g | pembalut (0.487) | parfum-deodoran (0.335) |
| Cream | susu-uht (0.333) | keju-yogurt (0.532) |
| Dee-dee Sampo Anak Apple Refill 200 ml | alat-mandi (0.960) | minuman-lain (0.322) |
| Karbol Pine, Sereh Lemon Ref 700ml | pembersih-rumah (0.974) | minuman-lain (0.301) |
| Shabu set sukiyaki, tom yum | bumbu-bahan-masak (0.295) | makanan-siap-saji (0.373) |
| 1pc ULTRA Teh Kotak 300ml + 1pc YOGYA BAKERY Roti Bakar 1 Rasa | roti-bakery-cake (0.292) | teh-kopi (0.483) |
| Swallow Kamper Bola Kamar Mandi Warna Wangi Bunga 3 pcs | pewangi-ruangan (0.614) | alat-mandi (0.288) |
| Cereal Koko Crunch / Double Choco / Milo / Honeystar / Trix | kacang-bijian (0.362) | snack (0.281) |
| MW Multi Prot Healthy Bright, Natural Greentea, Multi Protect Zero 250ml | susu-uht (0.482) | teh-kopi (0.265) |
| Mr Ishii Konnyaku Grain Shirataki Basah | mi-instan-pasta (0.682) | snack (0.263) |
| SKIPPY JAM CREAMY PEANUT BUTTER, PEANUT BUTTER SUPER CHUNK BTL 340GR | saus-kecap (0.320) | kacang-bijian (0.258) |
| Cap Badak Botol 500ml | suplemen-herbal-obat (0.624) | minuman-lain (0.258) |
| SUPERSOL Karbol Pine, Sereh, Floral Mint 720gr | pembersih-rumah (0.961) | pewangi-ruangan (0.231) |
| 365 CHICKEN EGG ROLL PCK 350GR | makanan-beku (0.446) | roti-bakery-cake (0.227) |
| KONGKEE Udang | makanan-beku (0.226) | ikan-seafood (0.546) |
| Grandville Abon Sapi Anak Pedas 90 g | sapi-beef (0.566) | snack (0.218) |
| Jas Hujan Ponco | pakaian (0.851) | pewangi-ruangan (0.215) |
| SECTO-PAN | alat-makan (0.214) | roti-bakery-cake (0.235) |
| Selection facial cotton 35/50gr, special tipis 17's | pembalut (0.210) | tissue-towel (0.494) |
| Black Shine 450ml | pembersih-rumah (0.244) | minuman-lain (0.209) |
| Colorfun Donut Hand BA 820ml | alat-mandi (0.287) | minuman-lain (0.208) |
| Backpack Fancy, Cocoly, Serut Fancy Mix Colour | snack (0.199) | cuci-baju (0.271) |
| WHITE BOTOL | minuman-lain (0.196) | popok-perlengkapan-bayi (0.814) |
| Malkist pouch | perlengkapan-rumah (0.188) | snack (0.265) |
| CINCAU MANIS JERUK PCS | minuman-lain (0.454) | ayam-unggas (0.184) |
| Bio dw jeruk nipis pch | minuman-lain (0.177) | buah (0.525) |
| Aibon Lem Tube 40gr | pembersih-rumah (0.176) | alat-mandi (0.314) |
| Hdk Polos Spr Premium Soflon 70x140 | pembalut (0.129) | pakaian (0.772) |
| Serbet Kain 301 | perlengkapan-rumah (0.125) | cuci-baju (0.541) |
| REGAL MARIE PCK | snack (0.916) | roti-bakery-cake (0.106) |
| 109D Mix Color | elektronik (0.154) | parfum-deodoran (0.088) |

Sorted by the lower of the two confidences, descending: the top rows are where both arms were sure and still split.

### pplx-decider-v1.2 ↔ jev-latest — 83/500 rows

| Name | pplx-decider-v1.2 | jev-latest |
| --- | --- | --- |
| Disney Tritan Toy Story Buzz, Lotso Hang Ba 720 | alat-makan (0.900) | mainan (0.930) |
| Garnier Ultra Color Pewarna Rambut 7.3 Golden Brown 30 g | alat-mandi (0.752) | kosmetik (0.860) |
| Johnson's Baby Sabun Mandi & Sampo Bayi Aloe Vera & Panthenol 375 ml | popok-perlengkapan-bayi (0.737) | alat-mandi (0.770) |
| Garnier Creme Riche Pewarna Rambut 6.64 Merah Berry 55 ml | alat-mandi (0.729) | kosmetik (0.860) |
| LIFREE Pants Extra Serap M5, L4, XL3 | popok-perlengkapan-bayi (0.929) | pakaian (0.720) |
| Cussons Baby Deep Moisture Sampo & Sabun Mandi Bayi Refill 375 ml | popok-perlengkapan-bayi (0.731) | alat-mandi (0.700) |
| Garnier Express Cream Pewarna Rambut 01 Hitam Alami 20 g | alat-mandi (0.695) | kosmetik (0.860) |
| Johnson's Baby Sabun Mandi & Sampo Bayi Pump 500 ml | popok-perlengkapan-bayi (0.689) | alat-mandi (0.800) |
| SEDAAP Soto Isi 5x75g/ Ayam Bawang 5x71g pck | bumbu-bahan-masak (0.688) | makanan-siap-saji (0.800) |
| Garnier Express Cream Pewarna Rambut 3 Coklat Kehitaman 20 ml | alat-mandi (0.687) | kosmetik (0.870) |
| Makarizo Hair Energy Vitaglitz Serum Rambut Aloe Melon 6 pcs | alat-mandi (0.683) | kosmetik (0.890) |
| Pure Baby Happy Time Sampo & Sabun Mandi Bayi Pump 350 ml | popok-perlengkapan-bayi (0.759) | alat-mandi (0.670) |
| Cussons Baby Mild & Gentle Sabun Mandi & Sampo Bayi Refill 375 ml | popok-perlengkapan-bayi (0.625) | alat-mandi (0.810) |
| Lee Kum Kee Minyak Wijen Murni 207 ml | minyak-goreng (0.793) | bumbu-bahan-masak (0.620) |
| Softies Masker Medis Duckshape 3 Ply 5 pcs | suplemen-herbal-obat (0.601) | lainnya (0.650) |
| Ellips Vitamin Rambut Hair Treatment 6 pcs | alat-mandi (0.679) | suplemen-herbal-obat (0.590) |
| CBD Collagen Repair Serum Oil untuk Rambut Rusak 100 ml | alat-mandi (0.585) | kosmetik (0.670) |
| ROYAL SAUSAGE DAEGU ORIGINAL, JEJU CHEEZY, NAMI FREAKIN HOT 55GR | snack (0.581) | makanan-beku (0.600) |
| SUMBER AYU Ramuan Manjakani With Whitening | alat-mandi (0.577) | suplemen-herbal-obat (0.660) |
| Cessa Sabun & Sampo Bayi Refill 750 ml | popok-perlengkapan-bayi (0.559) | alat-mandi (0.720) |
| Dry Care Pants SJ XL36, XXL34 | popok-perlengkapan-bayi (0.727) | pakaian (0.550) |
| Gillette Vector Mata Pisau Cukur Refill 2 pcs | alat-mandi (0.546) | lainnya (0.630) |
| Loka Bottle 1050ml | alat-makan (0.778) | minuman-lain (0.540) |
| GATSBY Styling Pomade Supreme Grease, Perfect Rise | alat-mandi (0.513) | kosmetik (0.780) |
| Alamii Snack Anak Puffs Rasa Ayam Jamur 25 g | makanan-bayi (0.702) | snack (0.510) |
| Cap Badak Botol 500ml | suplemen-herbal-obat (0.624) | popok-perlengkapan-bayi (0.510) |
| Hair Lotion Candlenut Celery 100ml | alat-mandi (0.891) | kosmetik (0.510) |
| 365 PERALATAN MENCUCI PAKAIAN PCS | perlengkapan-rumah (0.509) | cuci-baju (0.810) |
| Schick Quattro Titanium Kit Alat Cukur Pria Kit 1 pcs + 2 Refill | alat-mandi (0.505) | lainnya (0.570) |
| Gillette Mach3 Fresh Alat Cukur 1 pcs | alat-mandi (0.730) | lainnya (0.480) |
| Pie Bis | snack (0.525) | roti-bakery-cake (0.480) |
| Ekonomi Sabun Krim Serbaguna Fresh Citrus 380 g | cuci-piring (0.479) | alat-mandi (0.590) |
| Pureats Snack Yogurt Anak Smoothie Melts Rasa Pisang Nanas 18 g | makanan-bayi (0.433) | keju-yogurt (0.530) |
| Muffin bar l | snack (0.425) | roti-bakery-cake (0.660) |
| CINCAU MANIS JERUK PCS | minuman-lain (0.454) | snack (0.420) |
| DAGING SEMUR | sapi-beef (0.415) | makanan-siap-saji (0.540) |
| MW Multi Prot Healthy Bright, Natural Greentea, Multi Protect Zero 250ml | susu-uht (0.482) | minuman-lain (0.400) |
| SEDAAP Goreng Chef Devina, Ayam Krispi, Korean Spicy Chicken, Salero Padang, Ayam Bakar Limau, Cheese Buldak | bumbu-bahan-masak (0.420) | makanan-siap-saji (0.400) |
| Schick Silk Effects Plus Alat Cukur Wanita Original | alat-mandi (0.554) | lainnya (0.400) |
| CONFIDENCE Pants Daily Fresh M9, L8 | popok-perlengkapan-bayi (0.395) | pakaian (0.550) |
| Ellips Vitamin Rambut Smooth & Silky 6 pcs | alat-mandi (0.394) | suplemen-herbal-obat (0.860) |
| Grandville Abon Sapi Anak Pedas 90 g | sapi-beef (0.566) | snack (0.390) |
| Fiesta Spicy Wing Pck 400gr | snack (0.388) | makanan-beku (0.620) |
| Ensure Gold Minuman Serbuk Vanila & Cokelat Klg 800gr, maks. 4 klg | susu-uht (0.660) | teh-kopi (0.380) |
| Active Dino, Polca Sweet, Club Soccer, Ballet Mermaid Bottle 530ml | minuman-lain (0.377) | alat-makan (0.370) |
| Makarizo Hair Energy Scentsations Parfum Rambut Morning Dew 100 ml | alat-mandi (0.665) | parfum-deodoran (0.370) |
| Cereal Koko Crunch / Double Choco / Milo / Honeystar / Trix | kacang-bijian (0.362) | lainnya (0.470) |
| KHONG GUAN Assorted Red 300g | snack (0.357) | kacang-bijian (0.360) |
| Sweety Silver Pants SJ M60 | popok-perlengkapan-bayi (0.354) | pakaian (0.630) |
| NOURI BENTO | makanan-bayi (0.351) | makanan-siap-saji (0.670) |
| Dee-dee Sampo Anak Apple Refill 200 ml | alat-mandi (0.960) | pewangi-ruangan (0.350) |
| Swallow Kamper Bola Kamar Mandi Warna Wangi Bunga 3 pcs | pewangi-ruangan (0.614) | pembersih-rumah (0.350) |
| Selai Coklat 150gr | snack (0.350) | saus-kecap (0.370) |
| Merbabu Ketan Putih | beras (0.330) | roti-bakery-cake (0.520) |
| Fresh99 PP Mix Berry Refill 575ml | minuman-lain (0.321) | pewangi-ruangan (0.490) |
| Ekonomi Sabun Krim Serbaguna Anti Noda Clean & Fresh 380 g | cuci-piring (0.365) | cuci-baju (0.320) |
| IKAN KUEK LILIN | ikan-seafood (0.305) | roti-bakery-cake (0.310) |
| SKIPPY JAM CREAMY PEANUT BUTTER, PEANUT BUTTER SUPER CHUNK BTL 340GR | saus-kecap (0.320) | lainnya (0.300) |
| Electrik Water Pump Sw_Cq04 | elektronik (0.297) | lainnya (0.480) |
| Shabu set sukiyaki, tom yum | bumbu-bahan-masak (0.295) | lainnya (0.380) |
| 1pc ULTRA Teh Kotak 300ml + 1pc YOGYA BAKERY Roti Bakar 1 Rasa | roti-bakery-cake (0.292) | teh-kopi (0.410) |
| Perf Boost Himalayan, Casablanca, Japanese Peach 650ml | parfum-deodoran (0.286) | cuci-baju (0.450) |
| SANDWICH 3IN1 5 FRESH PACK | roti-bakery-cake (0.251) | makanan-siap-saji (0.590) |
| Black Shine 450ml | pembersih-rumah (0.244) | otomotif (0.310) |
| SG Flip W PG Box | popok-perlengkapan-bayi (0.235) | susu-formula (0.890) |
| Cleo Air Murni 1 L | minuman-lain (0.769) | susu-uht (0.230) |
| KONGKEE Udang | makanan-beku (0.226) | mi-instan-pasta (0.420) |
| Cair Pink, White 750ml | cuci-baju (0.358) | susu-uht (0.220) |
| SECTO-PAN | alat-makan (0.214) | suplemen-herbal-obat (0.350) |
| YOA Cotton Bud | tissue-towel (0.214) | lainnya (0.380) |
| SERENA Rodeo long Vanilla 138g | pembalut (0.487) | snack (0.210) |
| Selection facial cotton 35/50gr, special tipis 17's | pembalut (0.210) | lainnya (0.640) |
| PROCAL Gold 400gr | suplemen-herbal-obat (0.209) | tepung-bahan-kue (0.220) |
| Backpack Fancy, Cocoly, Serut Fancy Mix Colour | snack (0.199) | lainnya (0.460) |
| WHITE BOTOL | minuman-lain (0.196) | popok-perlengkapan-bayi (0.520) |
| Malkist pouch | perlengkapan-rumah (0.188) | snack (0.260) |
| Bio dw jeruk nipis pch | minuman-lain (0.177) | buah (0.220) |
| Colorfun Donut Hand BA 820ml | alat-mandi (0.287) | cuci-baju (0.160) |
| 109D Mix Color | elektronik (0.154) | lainnya (0.350) |
| Hdk Polos Spr Premium Soflon 70x140 | pembalut (0.129) | pakaian (0.550) |
| Serbet Kain 301 | perlengkapan-rumah (0.125) | lainnya (0.120) |
| Aibon Lem Tube 40gr | pembersih-rumah (0.176) | lainnya (0.090) |
| PP Lime Pouch 610gr | minuman-lain (0.116) | cuci-baju (0.090) |

Sorted by the lower of the two confidences, descending: the top rows are where both arms were sure and still split.

### pplx-decider-flash-v1.2 ↔ jev-latest — 92/500 rows

| Name | pplx-decider-flash-v1.2 | jev-latest |
| --- | --- | --- |
| 365 PREMIUM LYOCELL TOWEL 60X120 CM, 365 PREMIUM LYOCELL TOWEL PCK 70X135 | tissue-towel (0.873) | alat-mandi (0.970) |
| Airpro Pengharum Mobil Sauvignon 10 ml | otomotif (0.833) | pewangi-ruangan (0.780) |
| Gasol Tepung Organik Kacang Hijau 200 g | kacang-bijian (0.780) | tepung-bahan-kue (0.770) |
| Swallow Kamper Lemari Anti Bau Putih 300 g | cuci-baju (0.756) | pewangi-ruangan (0.810) |
| Cap Lang Minyak Kayu Putih Bayi Plus Chamomile 60 ml | popok-perlengkapan-bayi (0.817) | suplemen-herbal-obat (0.730) |
| Baso sapi besar | sapi-beef (0.714) | makanan-beku (0.870) |
| Airpro Viva Life Series Pengharum Mobil Tokyo Sakura 42 g | otomotif (0.812) | pewangi-ruangan (0.710) |
| Airpro inVent Pengharum Mobil Midnight Breeze 9 ml | otomotif (0.668) | pewangi-ruangan (0.810) |
| SUMBER AYU Ramuan Manjakani With Whitening | kosmetik (0.712) | suplemen-herbal-obat (0.660) |
| Softies Masker Medis Duckshape 3 Ply 5 pcs | popok-perlengkapan-bayi (0.833) | lainnya (0.650) |
| Gillette Vector Mata Pisau Cukur Refill 2 pcs | perawatan-mulut (0.744) | lainnya (0.630) |
| Lumpia ikan | ikan-seafood (0.620) | makanan-beku (0.640) |
| Lee Kum Kee Minyak Wijen Murni 207 ml | minyak-goreng (0.876) | bumbu-bahan-masak (0.620) |
| Miracle Intensive Bond Repair Mask 12ml | kosmetik (0.849) | alat-mandi (0.610) |
| Frisian Flag Krimer Kental Manis Cokelat 535 g | snack (0.607) | susu-uht (1.000) |
| FROZEN Ikan Salmon Fillet | ikan-seafood (0.606) | makanan-beku (0.770) |
| FRISIAN FLAG SUSU UHT NUTRIBRAIN OMEGA TPK 110ML, KARTON ISI : 36 TPK | susu-formula (0.596) | susu-uht (0.660) |
| HATI SAPI | ayam-unggas (0.596) | sapi-beef (0.960) |
| SANDWICH 3IN1 5 FRESH PACK | roti-bakery-cake (0.602) | makanan-siap-saji (0.590) |
| Fiesta Spicy Wing Pck 400gr | snack (0.573) | makanan-beku (0.620) |
| STELLA CAR FRESHENER HANG N FLIP JASMINE FLOW, AQUA REFLECTION PCK 9ML | otomotif (0.561) | pewangi-ruangan (0.980) |
| Dry Care Pants SJ XL36, XXL34 | popok-perlengkapan-bayi (0.675) | pakaian (0.550) |
| DAGING SEMUR | sapi-beef (0.807) | makanan-siap-saji (0.540) |
| Saringan Minyak 12 | minyak-goreng (0.689) | perlengkapan-rumah (0.540) |
| Wagon Container 45L Forest Green, Dark Brown | lainnya (0.524) | perlengkapan-rumah (0.910) |
| Oikos Tabung Gas Mini Portabel 235 g | susu-uht (0.515) | lainnya (0.690) |
| Alamii Snack Anak Puffs Rasa Ayam Jamur 25 g | makanan-bayi (0.696) | snack (0.510) |
| Hair Lotion Candlenut Celery 100ml | alat-mandi (0.917) | kosmetik (0.510) |
| ADEM SARI HEALTHY DRINK CHING KU SENSACOOLS, HEALTY DRINK HERBAL LEMON KLG 310GR | teh-kopi (0.523) | minuman-lain (0.500) |
| Kahf Volumized Suave Hair Powder Penata Rambut Pria 10 g | alat-mandi (0.499) | kosmetik (0.880) |
| Selection facial cotton 35/50gr, special tipis 17's | tissue-towel (0.494) | lainnya (0.640) |
| Betadine Gentle Protection Pembersih Kewanitaan Foam Immortelle 100 ml | alat-mandi (0.610) | suplemen-herbal-obat (0.490) |
| Fresh99 PP Mix Berry Refill 575ml | minuman-lain (0.523) | pewangi-ruangan (0.490) |
| Selimut DWS Single Polos Emboss 150x200 700g | tissue-towel (0.472) | perlengkapan-rumah (0.680) |
| 365 SERBET KOTAK BESAR PCS 60X60CM, CEMPAL MITTEN PSG, SERBET GANTUNG PCS, SERBET MAKAN PCK 50X50CM, LAP SERBAGUNA 3'S | tissue-towel (0.612) | perlengkapan-rumah (0.470) |
| Perf Boost Himalayan, Casablanca, Japanese Peach 650ml | parfum-deodoran (0.814) | cuci-baju (0.450) |
| 16cm SAUCE PAN | alat-makan (0.587) | perlengkapan-rumah (0.440) |
| CUSSONS Cream Mild Gentle, Soft Smooth, Nourish Care, Fresh Nourish | kosmetik (0.433) | alat-mandi (0.490) |
| Tropicana Slim Beras Porang Instan Nasi Goreng Box | beras (0.421) | makanan-siap-saji (0.900) |
| BenFarm Spicy Wings Ayam 400 g | snack (0.420) | ayam-unggas (0.590) |
| Cream Carbonara 80g / Meaty Bolognese 76g / Aglio Olio 75g / Goreng 79g | saus-kecap (0.750) | mi-instan-pasta (0.420) |
| KONGKEE Udang | ikan-seafood (0.546) | mi-instan-pasta (0.420) |
| Me-O Creamy Treats Salmon, Bonito, Kitten Chicken Liver, Tuna Goatsmilk 30gr | makanan-bayi (0.410) | makanan-hewan (0.980) |
| 365 HAND WASH STRAWBERRY, LEMON, APPLE PCH 375ML | cuci-piring (0.407) | alat-mandi (0.900) |
| Cream | keju-yogurt (0.532) | susu-uht (0.400) |
| SEDAAP Goreng Chef Devina, Ayam Krispi, Korean Spicy Chicken, Salero Padang, Ayam Bakar Limau, Cheese Buldak | snack (0.444) | makanan-siap-saji (0.400) |
| SG Flip W PG Box | popok-perlengkapan-bayi (0.399) | susu-formula (0.890) |
| VAPE Electric Liq Refill Sakura Blossom, Fruity Fresh 90 Malam | pewangi-ruangan (0.390) | pembasmi-serangga (0.670) |
| Disney Princess Aksesoris Rambut Set Assorted | lainnya (0.388) | mainan (0.460) |
| Cimory Minuman Yogurt Stroberi 240 ml | susu-uht (0.387) | keju-yogurt (0.680) |
| Ellips Vitamin Rambut Hair Treatment 6 pcs | alat-mandi (0.382) | suplemen-herbal-obat (0.590) |
| YOA Cotton Bud | tissue-towel (0.684) | lainnya (0.380) |
| California Comforter Lite 150x190 | tissue-towel (0.379) | perlengkapan-rumah (0.590) |
| Shabu set sukiyaki, tom yum | makanan-siap-saji (0.373) | lainnya (0.380) |
| Active Dino, Polca Sweet, Club Soccer, Ballet Mermaid Bottle 530ml | popok-perlengkapan-bayi (0.803) | alat-makan (0.370) |
| Makarizo Hair Energy Scentsations Parfum Rambut Morning Dew 100 ml | alat-mandi (0.775) | parfum-deodoran (0.370) |
| Merbabu Ketan Putih | beras (0.364) | roti-bakery-cake (0.520) |
| Gillette Mach3 Fresh Alat Cukur 1 pcs | perawatan-mulut (0.361) | lainnya (0.480) |
| KHONG GUAN Assorted Red 300g | snack (0.450) | kacang-bijian (0.360) |
| Pureats Snack Yogurt Anak Smoothie Melts Rasa Pisang Nanas 18 g | snack (0.355) | keju-yogurt (0.530) |
| Disney Princess Jepit Rambut Anak D100S2 Assorted | mainan (0.349) | lainnya (0.470) |
| Schick Silk Effects Plus Alat Cukur Wanita Original | kosmetik (0.341) | lainnya (0.400) |
| Schick Quattro Titanium Kit Alat Cukur Pria Kit 1 pcs + 2 Refill | perawatan-mulut (0.336) | lainnya (0.570) |
| Dee-dee Sampo Anak Apple Refill 200 ml | minuman-lain (0.322) | pewangi-ruangan (0.350) |
| Electrik Water Pump Sw_Cq04 | elektronik (0.321) | lainnya (0.480) |
| Ekonomi Sabun Krim Serbaguna Anti Noda Clean & Fresh 380 g | alat-mandi (0.687) | cuci-baju (0.320) |
| IKAN KUEK LILIN | ikan-seafood (0.563) | roti-bakery-cake (0.310) |
| Karbol Pine, Sereh Lemon Ref 700ml | minuman-lain (0.301) | pembersih-rumah (0.950) |
| Swallow Kamper Bola Kamar Mandi Warna Wangi Bunga 3 pcs | alat-mandi (0.288) | pembersih-rumah (0.350) |
| Cereal Koko Crunch / Double Choco / Milo / Honeystar / Trix | snack (0.281) | lainnya (0.470) |
| Backpack Fancy, Cocoly, Serut Fancy Mix Colour | cuci-baju (0.271) | lainnya (0.460) |
| MW Multi Prot Healthy Bright, Natural Greentea, Multi Protect Zero 250ml | teh-kopi (0.265) | minuman-lain (0.400) |
| Mr Ishii Konnyaku Grain Shirataki Basah | snack (0.263) | mi-instan-pasta (0.810) |
| SKIPPY JAM CREAMY PEANUT BUTTER, PEANUT BUTTER SUPER CHUNK BTL 340GR | kacang-bijian (0.258) | lainnya (0.300) |
| Cap Badak Botol 500ml | minuman-lain (0.258) | popok-perlengkapan-bayi (0.510) |
| Selai Coklat 150gr | snack (0.246) | saus-kecap (0.370) |
| SECTO-PAN | roti-bakery-cake (0.235) | suplemen-herbal-obat (0.350) |
| SUPERSOL Karbol Pine, Sereh, Floral Mint 720gr | pewangi-ruangan (0.231) | pembersih-rumah (0.950) |
| Cleo Air Murni 1 L | minuman-lain (0.509) | susu-uht (0.230) |
| 365 CHICKEN EGG ROLL PCK 350GR | roti-bakery-cake (0.227) | makanan-beku (0.660) |
| Cair Pink, White 750ml | minuman-lain (0.649) | susu-uht (0.220) |
| PROCAL Gold 400gr | suplemen-herbal-obat (0.720) | tepung-bahan-kue (0.220) |
| Jas Hujan Ponco | pewangi-ruangan (0.215) | pakaian (0.870) |
| SERENA Rodeo long Vanilla 138g | parfum-deodoran (0.335) | snack (0.210) |
| Black Shine 450ml | minuman-lain (0.209) | otomotif (0.310) |
| CINCAU MANIS JERUK PCS | ayam-unggas (0.184) | snack (0.420) |
| Colorfun Donut Hand BA 820ml | minuman-lain (0.208) | cuci-baju (0.160) |
| Serbet Kain 301 | cuci-baju (0.541) | lainnya (0.120) |
| REGAL MARIE PCK | roti-bakery-cake (0.106) | snack (0.150) |
| Aibon Lem Tube 40gr | alat-mandi (0.314) | lainnya (0.090) |
| PP Lime Pouch 610gr | minuman-lain (0.407) | cuci-baju (0.090) |
| 109D Mix Color | parfum-deodoran (0.088) | lainnya (0.350) |

Sorted by the lower of the two confidences, descending: the top rows are where both arms were sure and still split.

## How to read this

- **Accuracy is gold-set accuracy.** The 500-name draw measures agreement, not truth; the hand-labelled gold items are the only absolute anchor. Their rationales quote the taxonomy. The `excluded` entries are the names the v0.2 taxonomy text could not decide: v0.3 resolves four of them, but they stay unscored so this 60-item anchor is byte-for-byte the one every committed run was measured against.
- **Cost is measured.** `usage.cost` from the provider, per answered call, × 1,000; a run that failed calls shows it in coverage, not in a lower price.
- **One attempt per call.** A 429, a 5xx or a timeout is a failed row, never retried. Re-run that model later if the failure rate is material.
- **Adding a model is two commands:** `./scripts/bench.sh run --task decision --model <id>` then `./scripts/bench.sh report --task decision`. No old file is touched.
