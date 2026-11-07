# Decision bench — Jev vs the Perplexity deciders

**Run:** 2026-11-07T23:20Z · 200 real catalog names × 3 arms · 600 calls · 0
failures · **measured spend $0.0329** of the owner's $0.95 OpenRouter credit.
**Task:** the production categorization question, built from the sealed
taxonomy (`kategoriQuestion()` — same instructions, same 48 bucket texts).
**Raw evidence (local, not committed):**
`.decision-bench/run-2026-11-07T23-20-28-715Z/calls.jsonl` · `report.json` ·
`summary.md`.

## Verdict

| Question                         | Answer                                                                                                                                                                                                                     | Recommendation                                                                                        |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Is quality similar?              | Yes. 89.5 % raw agreement between Jev and `pplx-decider-v1.2`, **97.5 %** when both answered with confidence ≥ 0.60 (153/157 rows).                                                                                        | No measured accuracy edge either way; the 21 disagreements are taxonomy boundary cases, not a winner. |
| Which is cheaper per decision?   | **`pplx-decider-v1.2` — $0.0371 per 1,000** vs Jev **$0.1085** (2.9×). Flash is $0.0187 (5.8× below Jev).                                                                                                                  | Switch the pipeline default to `pplx-decider-v1.2`.                                                   |
| Is flash worth a look?           | No. Cheapest, but 27/200 disagreements with Jev and obvious criteria violations at high confidence (paper → `tissue-towel`, detergent → `popok-perlengkapan-bayi`, nugget → `snack`).                                      | Do not adopt flash as the default.                                                                    |
| Any production-relevant finding? | Car air freshener is claimed by two buckets (`pewangi-ruangan`: "pengharum ruangan & mobil … pewangi mobil"; `otomotif`: "pengharum mobil"); baby shampoo/hair lotion straddle `popok-perlengkapan-bayi` and `alat-mandi`. | Tighten the taxonomy text (follow-up, not this PR).                                                   |

**Recommendation: switch the pipeline's default decision model from
`~typesafe/jev-latest` to `perplexity/pplx-decider-v1.2`.** The measured cost
is 2.9× lower for statistically indistinguishable quality on this sample, with
100 % coverage and p95 latency in the same class (1.3 s vs 0.7 s). Keep Jev as a
documented alternative — it is faster and its confidence is more decisive — and
do not adopt the flash variant.

## 1. What was measured

- **Payload:** the exact `{model, state: [name], questions: {kategori: …}}`
  envelope the OpenRouter migration sends. `instructions` and the 48 per-bucket
  criteria come from `groceries/scraper/src/categorize/taxonomy.ts` — nothing is
  retyped. OpenRouter's alpha decisions endpoint requires `criteria` as a
  record (`400 expected record, received string` on the old string form), so the
  harness re-expresses the sealed `- slug: text` lines as an ordered record; a
  unit test round-trips it back to the exact string `kategoriQuestion()` emits.
- **Endpoint:** `POST https://openrouter.ai/api/alpha/decisions`.
- **Models (resolved):** `~typesafe/jev-latest` → `typesafe/jev-1.14-20261014`;
  `perplexity/pplx-decider-v1.2` → `perplexity/pplx-decider-v1.2-20261016`;
  `perplexity/pplx-decider-flash-v1.2` →
  `perplexity/pplx-decider-flash-v1.2-20261016`.
- **Sample:** `/tmp/catalog-names.txt`, 200 distinct names, sha256
  `cf7afdbed880…ee385`. The file's header line declares `2022`, inconsistent
  with the 200-name sample below it; the harness warns instead of failing on
  that mismatch and runs all 200 names. The source file is not committed: this
  run's `calls.jsonl` preserves all 200 names, and `run` copies its input into
  the run dir as `names.txt` so new runs are self-contained.
- **Transport:** concurrency 4, up to 2 jittered retries on 429/503/network/timeout
  (none were needed — 600/600 on the first attempt), 30 s per-attempt timeout,
  call cap 1200 attempts. Every attempt is metered before it is sent.
- **Cost source:** the API's own `usage.cost` per call, not list prices.

## 2. Results

### Arms

| Arm                      | Model                                | Answered | Coverage | Mean conf | p50    | p95     | Total cost | **Cost / 1,000** |
| ------------------------ | ------------------------------------ | -------- | -------- | --------- | ------ | ------- | ---------- | ---------------- |
| Jev                      | `~typesafe/jev-latest`               | 200/200  | 100.0 %  | 0.867     | 651 ms | 730 ms  | $0.0217    | **$0.1085**      |
| Perplexity decider       | `perplexity/pplx-decider-v1.2`       | 200/200  | 100.0 %  | 0.838     | 934 ms | 1311 ms | $0.0074    | **$0.0371**      |
| Perplexity decider flash | `perplexity/pplx-decider-flash-v1.2` | 200/200  | 100.0 %  | 0.803     | 729 ms | 758 ms  | $0.0037    | **$0.0187**      |

### Agreement (choice equality, rows both arms answered, matched by name)

| Pair                                  | Both answered | Agree | Agreement | Both ≥ 0.60 | Agree | Agreement |
| ------------------------------------- | ------------- | ----- | --------- | ----------- | ----- | --------- |
| Jev ↔ Perplexity decider              | 200           | 179   | 89.5 %    | 157         | 153   | 97.5 %    |
| Jev ↔ Perplexity decider flash        | 200           | 173   | 86.5 %    | 159         | 150   | 94.3 %    |
| Perplexity decider ↔ Perplexity flash | 200           | 167   | 83.5 %    | 155         | 146   | 94.2 %    |

The confident view only counts rows where **both** arms answered with confidence
≥ 0.60 — a low-confidence abstention is not a disagreement worth scoring. On the
157 rows where both Jev and `pplx-decider-v1.2` were sure, they matched 97.5 % of
the time.

### Confidence distribution (answered calls)

| Arm                      | < 0.50 | 0.50–0.60 | 0.60–0.80 | 0.80–0.95 | 0.95–0.99 | ≥ 0.99 | Mean  | Median |
| ------------------------ | ------ | --------- | --------- | --------- | --------- | ------ | ----- | ------ |
| Jev                      | 20     | 8         | 20        | 29        | 20        | 103    | 0.867 | 0.990  |
| Perplexity decider       | 21     | 12        | 25        | 35        | 71        | 36     | 0.838 | 0.957  |
| Perplexity decider flash | 25     | 4         | 38        | 82        | 51        | 0      | 0.803 | 0.884  |

Jev is the most decisive — 103/200 answers at ≥ 0.99 — while flash never reaches
0.99. At the pipeline's review threshold (`TAXONOMY_LOW_CONFIDENCE = 0.5`,
`classify.ts:23`) the low-confidence volume is nearly identical: 20 / 21 / 25
rows. Confidence is not accuracy: Jev's clearest error on this sample
(`BABY HAPPY Pants` → `pakaian`, diapers) came at 0.93.

### Choice spread

| Arm                      | Distinct buckets | Top buckets                                       |
| ------------------------ | ---------------- | ------------------------------------------------- |
| Jev                      | 43 / 48          | snack 18, kosmetik 12, alat-mandi 12              |
| Perplexity decider       | 43 / 48          | snack 18, susu-uht 13, popok-perlengkapan-bayi 12 |
| Perplexity decider flash | 41 / 48          | snack 20, alat-mandi 14, parfum-deodoran 11       |

No arm chose `alas-kaki`, `cocok-tanam`, `pakaian-dalam` or `pembalut`; those
four buckets are unexercised here. `makanan-siap-saji` was chosen once (pplx:
`BEEF DAGING OSENG`, 0.392) and `pakaian` only by Jev (`BABY HAPPY Pants`), so
the per-arm 43 / 43 / 41 distinct-bucket counts reflect the sample, not model
conservatism. `lainnya` counts are close: 7 / 5 / 5.

## 3. Cost per 1,000 decisions — the measured numbers

| Arm                      | Mean cost / call | **Cost / 1,000 decisions** | Cost for this 200-name run | Relative to Jev | Credit runway (200 decisions/night) |
| ------------------------ | ---------------- | -------------------------- | -------------------------- | --------------- | ----------------------------------- |
| Jev                      | $0.0001085       | **$0.1085**                | $0.02170                   | 1.00×           | ~43 nights on $0.95                 |
| Perplexity decider       | $0.0000371       | **$0.0371**                | $0.00742                   | 0.34×           | ~128 nights                         |
| Perplexity decider flash | $0.0000187       | **$0.0187**                | $0.00375                   | 0.17×           | ~253 nights                         |

The gap is not a list-price artifact. Both Perplexity arms tokenize the 48-bucket
prompt at ~1,874 input tokens and bill ~1 output token; Jev bills ~2,583 input
**and ~523 output tokens per call**, which is where its 2.9× cost comes from. The
harness reports `usage.cost` exactly as the API returns it — a rerun on another
day can move these numbers with provider pricing, so re-measure rather than
quoting this table as a constant.

Run total: **$0.0329** for 600 decisions, i.e. 3.5 % of the $0.95 credit.

## 4. Where the arms disagree

`pplx-decider-v1.2` vs Jev: **21/200 rows (10.5 %)**. The most confident
conflicts, with both answers:

| Name                                                     | Jev                  | Perplexity decider v1.2         |
| -------------------------------------------------------- | -------------------- | ------------------------------- |
| BABY HAPPY Pants                                         | pakaian (0.930)      | popok-perlengkapan-bayi (0.852) |
| Johnson's Baby Sampo Bayi Botol 200 ml                   | alat-mandi (0.870)   | popok-perlengkapan-bayi (0.730) |
| Cussons Baby Cuddle Calm Sabun Mandi & Sampo Bayi 375 ml | alat-mandi (0.700)   | popok-perlengkapan-bayi (0.738) |
| Cussons Baby Newborn Sabun Mandi & Sampo Bayi 200 ml     | alat-mandi (0.670)   | popok-perlengkapan-bayi (0.725) |
| Tokai Korek Api Pemantik Gas Lighter GM9                 | lainnya (0.600)      | perlengkapan-rumah (0.596)      |
| Loka Bottle 1050 ml                                      | minuman-lain (0.570) | alat-makan (0.778)              |
| GATSBY Styling Pomade Supreme Grease                     | kosmetik (0.790)     | alat-mandi (0.513)              |
| Gillette Krim Cukur Foam Lemon Lime 175 g                | kosmetik (0.510)     | alat-mandi (0.636)              |
| ZWITSAL Hair Lotion Aloevera                             | alat-mandi (0.500)   | popok-perlengkapan-bayi (0.881) |
| Ayam Negeri Organik Probiotik+Jamu Baby Hona Farm        | ayam-unggas (0.770)  | suplemen-herbal-obat (0.396)    |

_First 10 of 21; the full list is in `report.json`._

**What the disagreements actually are:**

- **Four are the baby-care boundary.** The sealed criteria put `sampo` in
  `alat-mandi` but `baby bath (ZWITSAL)` in `popok-perlengkapan-bayi`; a baby
  shampoo or baby hair lotion satisfies both readings (Johnson's Baby Sampo,
  both Cussons Baby rows, ZWITSAL Hair Lotion). Neither answer is "wrong"
  without a ruling.
- **Three are the kosmetik/alat-mandi boundary** (GATSBY pomade, Gillette
  shaving foam, Hair Lotion Candlenut): skincare vs body care is not defined
  sharply enough.
- **Two are low-confidence pplx slips that Jev gets right** — `Ayam Negeri
  Organik … Jamu` is a chicken (0.396 → `suplemen-herbal-obat`) and `DELIMAX`
  chicken wings are frozen food (0.348 → `snack`); **two are Jev slips pplx gets
  right** — `SOZZIS Sapi` is a sausage (Jev 0.140 → `susu-formula`) and
  `BABY HAPPY Pants` is a diaper (Jev 0.930 → `pakaian`).
- **The rest are ambiguous names or taxonomy gaps** (a gas lighter, a bottle,
  camphor balls, a kids' UHT milk) or banner fragments (`All Variant 380g`,
  `Kids 3+, 1+ vanilla, madu`).
- **The car-perfume duplication is not in this pair**: the Airpro rows split
  Jev vs flash and pplx vs flash instead, where `pewangi-ruangan`
  ("pengharum ruangan & mobil … pewangi mobil") and `otomotif` ("… pengharum
  mobil") claim the same products.

Flash's disagreements are a different kind — obvious criteria violations, often
confident: `Kertas Hvs F4 75gr` → `tissue-towel` (0.883; HVS paper is not
tissue), `Soklin det powder 650gr` → `popok-perlengkapan-bayi` (0.790;
detergent), `belfoods Naget Ayam` → `snack` (0.804; the criteria say nugget →
`makanan-beku`), `BAWANG BOMBAY` (onion) → `snack` (0.206), `ROYCO Saus Tiram` →
`minuman-lain` (0.329), `Gillette Krim Cukur` → `perawatan-mulut` (0.923;
shaving foam is not toothpaste). Those are the rows that disqualify flash as the
default despite its 5.8× lower cost.

## 5. Recommendation

1. **Switch the pipeline default to `perplexity/pplx-decider-v1.2`.** Quality is
   statistically indistinguishable on this sample (97.5 % confident agreement),
   cost is 2.9× lower measured, coverage is 100 %, and p95 latency (1.3 s) is
   irrelevant to a nightly categorization pass. On criteria-reading alone, pplx
   produced no high-confidence violation of the flash kind, while Jev produced
   two misses — the high-confidence `BABY HAPPY Pants` → `pakaian` and the
   low-confidence `SOZZIS Sapi` → `susu-formula` (both in §4).
2. **Keep `~typesafe/jev-latest` as the documented alternative.** It is 44 %
   faster at p95 (0.73 s vs 1.31 s) and its confidence is more decisive
   (103/200 at ≥ 0.99), which may matter if the confidence threshold becomes a
   review-queue lever.
3. **Do not adopt `pplx-decider-flash-v1.2`.** The extra 2× saving over pplx buys
   confidently wrong buckets on names the criteria resolve unambiguously.
4. **Do not flip production on this PR.** This bench is evidence, not a
   migration: the model default lives in the OpenRouter migration change, and
   the switch belongs there (or in its own PR) with the owner's sign-off.
5. **Follow-up (taxonomy, not this PR):** resolve the `pengharum mobil`
   duplication, split baby-care explicitly (`popok` vs `alat-mandi`), and add
   missing buckets the sample exposed (jam/spread, hair accessories).

## 6. Reproduce

```bash
# from the repo root, on a machine with the owner env file
set -a; . /home/ahaqqu/Projects/RumaQ/.env; set +a   # provides OPEN_ROUTER_KEY
./scripts/decision-bench.sh run --names /tmp/catalog-names.txt
```

The `/tmp` sample is ephemeral. To rerun later, pass the `names.txt` that `run`
copies into a run dir, or rebuild a one-name-per-line file from `calls.jsonl`
(this historical run predates the copy).

`run` prints the Markdown report and writes `calls.jsonl`, `meta.json`,
`report.json`, `summary.md` and a `names.txt` copy of the input sample under
`.decision-bench/run-<ts>/` (gitignored). It refuses to reuse a run dir that
already holds a non-empty `calls.jsonl`, so evidence is never overwritten.
`./scripts/decision-bench.sh report --run <dir>` re-renders from the JSONL with
**0 calls**. The harness reads `OPEN_ROUTER_KEY` only when a call is made, never
reads an env file itself and never prints the key. Offline tests:
`./scripts/test.sh decision-bench` (47 tests, fake fetch, no key).

## 7. Caveats

- **No human labels.** Agreement is consistency, not accuracy — two models can
  agree and both be wrong. The criteria-reading comments above are judgement
  calls on a handful of rows, not ground truth.
- **Small sample, one run per cell.** 200 names, each called once per arm. No
  repeat variance is measured; a rerun can move an individual row. Treat ±a few
  points on agreement as noise, and re-measure before quoting cost as a constant.
- **The sample is not the catalog.** It is 200 names sampled from production.
  Four buckets were never chosen by any arm (`alas-kaki`, `cocok-tanam`,
  `pakaian-dalam`, `pembalut`), and `makanan-siap-saji` / `pakaian` were chosen
  once each, so treat those six as effectively untested here.
- **Wire-form adaptation.** OpenRouter's endpoint needs `criteria` as a record
  and `state` as an array; the pipeline's `kategoriQuestion()` still emits the
  string form on main. The harness converts without touching wording, and a test
  pins the round-trip — but the benchmark is measuring the endpoint's wire form,
  not the literal bytes of today's typesafe call.
- **Latency is comparable, not controlled.** All three arms shared the same
  concurrency-4 pool; p95 differences reflect provider behaviour under that
  pool, not a latency benchmark.
- **Cost moves with provider pricing.** Every figure comes from `usage.cost` at
  run time; list prices and token accounting can change between runs.
