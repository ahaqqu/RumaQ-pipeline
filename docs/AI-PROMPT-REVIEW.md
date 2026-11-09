# AI prompt review — OCR extraction (manual action I)

**Date:** 2026-11-07 · **Scope:** the two prompts the pipeline owns — the Gemini
vision OCR prompt (`groceries/scraper/src/ocr/gemini.ts`) and the match verifier
(`groceries/scraper/src/ocr/verify.ts`). The categorization client asks a
structured question (no prose prompt), so it is out of scope for prompt quality
but its telemetry is covered in §5.
**Method:** read-only inspection of the VPS state plus one visual pass over four
stored brochure pages. **0 model calls were made** (no `GEMINI_API_KEY` was in
scope; see §10). No prompt was changed; the candidate prompt in
`groceries/scraper/scripts/ocr-lab/prompts/` is a proposal read only by the lab.

> **Postscript — the vision fallback chain is retired.** This review recommends
> keeping the chain (item 5) because the free tier's quota failures made
> failover the cheaper loss. Every call is paid now and the owner's standing
> rule is fail closed rather than degrade, so the pipeline runs ONE vision
> model with retries on the same id; the 2026-11-07 `rung advanced` evidence
> below is therefore history, not current behaviour. The telemetry vocabulary
> survives — `modelsUsed` (now a one-id list per store), the per-stage usage
> counters, and `ocr_chain_exhausted`, which now means "the vision model spent
> its retry ladder" (`VisionModelError`) — but the chain field did not: the
> `chain` entry in §5.3's block, the multi-rung `modelsUsed` samples and the
> `modelsUsed.length > 1` alert are the historical shape, not the current one.
> See README §"Which models are used, and why".

---

## 1. TL;DR

1. **The prompt is materially wrong in two places, not merely lossy.**
   - **Identity:** section headers / multi-variant banners are extracted as
     products. In the one run we can reconstruct, **41 of 1,004 OCR-store
     catalog rows (4.1%) match the banner-name regex** (a smell, not proof of a
     wrong row) such as `All Variant 380g`, `PediaSure All Variant`, `Thai Body
     wash all variants`. One PediaSure banner became **three** catalog products
     at the same price. Validation does not reject these — they publish.
   - **Price contract:** the prompt demands an integer price for every item and
     has no legal way to say "this promo tile shows no Rupiah price". The model
     therefore emits `0` on some pages and `null` on others for the _same_
     structural situation. **28 of the 28 `price_invalid` rejects are literal
     zero**, all on three discount-only/`beli N gratis 1` pages.
2. **We found no evidence of digit misreads in the OCR path.** The high side
   of the journal's extreme price ratios (e.g. Rp 552,000 for 2 L cooking oil)
   resolves to the **Alfamart DOM/catalog path**, not to OCR — verified by
   `lastStoreSlug` in `catalog.json`. `catalog.json` keeps only the last
   sighting, so the paired low-side values cannot always be re-derived. Do not
   blame the prompt for those.
3. **Most rejections are lossy, not wrong:** 171 of 200 rejects are
   `price_missing`. The inspected page JAWA-4 (25 rejects) shows the
   multi-buy/absent-price structure directly; the remaining price_missing
   attribution is inferred from the log names and page mix, not checked page by
   page. The model abstains; the promo parser could have interpreted a printed
   total if the prompt/API had a field for it. On one page alone that lost
   **25 real products**.
4. **Monitoring cannot see any of this continuously.** The #367 shadow audit
   ran **42 samples in 14 days and all 42 failed** (503/timeout) → **zero
   diffs**. `status.json` holds only the last run and was overwritten five times
   by Alfamart-only runs after the evidence run. The run report carries only the
   first 10 reject reasons and no prompt hash or generation config (the
   per-store `modelsUsed` set is the only model identity).
5. **The harness is shipped and ready**, but not run live here: deterministic
   20-page sample across 4 stores, 60-call matrix (2× current repeats, 10 pinned
   `temperature 0`+`seed`, 10 candidate — with `--candidate`; 50 calls without),
   label-free scoring and an optional 20-item owner sheet. One command for the owner (§6).
6. **Production sends no generation config at all.** SDK 1.52.0 supports
   `temperature`, `topP`, `topK`, `seed`, `responseMimeType`,
   `responseSchema`/`responseJsonSchema`, `thinkingConfig`; none is used. The
   OCR chain advanced **10 times in 14 days**, twice inside one nightly — pages
   in the same run were OCR'd by different models. Non-determinism is therefore
   certain; it is simply unmeasured.

---

## 2. Evidence base

### 2.1 Runs read

| id     | when (UTC)                          | what                                             | outcome                                                                                                                         | what it gives us                                                             |
| ------ | ----------------------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| R1     | 2026-11-04 13:00–13:29              | nightly, all stores                              | failed: ingest + run-report 401; verifier 503 → 429 quota; **36/36 audit samples failed**                                       | rung drift, 503 storm, audit blind                                           |
| R2     | 2026-11-05 13:00–13:29              | nightly                                          | failed: publish 401 on 3 OCR stores; `superindo` OCR timeout; **2/2 audit samples failed**                                      | OcrError kills a store; audit blind                                          |
| R3     | 2026-11-06 13:00–13:55              | nightly                                          | failed: publish 401 on 4 OCR stores; match `1642 exact, 683 embedding, 15 ai, 42 new, 115 review`; **4/4 audit samples failed** | match baseline with embeddings healthy                                       |
| **R4** | **2026-11-06 21:18–22:05**          | **manual command `df9675bc…`, 8 stores, exit 0** | **published**                                                                                                                   | **the evidence run: `rejected-items.log` + the OCR slice of `catalog.json`** |
| R5     | 2026-11-06 23:33 → 2026-11-07 04:40 | five Alfamart-only commands                      | published                                                                                                                       | last `status.json` (04:30:32Z) and the match snapshot                        |
| —      | 2026-11-07 12:39                    | deploy of PR #40 (unconditional alias/category)  | —                                                                                                                               | category telemetry did not exist during R1–R5                                |

Sources: `/var/lib/rumaq-scraper/status.json`, `rejected-items.log`,
`catalog.json`, `journalctl -u rumaq-scraper`, `journalctl -u
rumaq-scraper-agent`. The published run reports for R4/R5 exist in RumaQ
(`price_runs`, `GET /api/admin/price-runs`) but that route is admin-session
gated and no session was in scope; R1–R3's nightly reports 401'd. This is itself
a finding (§5).

### 2.2 Reconstructing R4

`status.json` was overwritten by R5, so R4's own status is gone. R4 is
reconstructible at catalog granularity (not as the run's `itemsExtracted`
counter) for the OCR stores because:

- all 1,004 OCR-store catalog entries have `firstSeenAt` on 2026-11-06 (the R4
  run), and `lastStoreSlug` records the store — this is catalog granularity,
  not the run's `itemsExtracted` counter;
- `rejected-items.log` was **created at 21:33:50Z** (birth time) and contains
  exactly 200 lines through 21:54:26Z — the hypermart and yogya rejects of R4.
  No superindo/indomaret rejects are in it. This assumes the write path was
  live and the file absent at run start; the birth time alone proves only that
  no reject was written before 21:33:50, so the superindo 0 is an inference from
  run order, not a logged count;
- store order is superindo → lotte → astro → hypermart → indomaret → alfamart →
  tip-top → hari-hari → yogya. The log records zero rejects for the two OCR
  stores in that order, but indomaret ran after the log's birth time while
  superindo ran before it; only indomaret's zero is positively logged.

### 2.3 What the sample pages actually show

Four pages were opened and read, from the same run's periods:

| page                              |                 rejects | what is on the page                                                                                                                   |
| --------------------------------- | ----------------------: | ------------------------------------------------------------------------------------------------------------------------------------- |
| `hypermart/JAWA-4_3e3d532a.jpg`   |                      25 | dense "Beli Banyak Lebih Hemat" page; tiles price **2 or 3 units** ("beli 2 Rp13.300") or give a free unit, not a unit price          |
| `hypermart/JAWA-7_817c37ba.jpg`   |  7 × `price_invalid: 0` | header tiles "BIOKUL All variants / diskon 20%", "Selected item Sosis & bakso Singles / beli 1 gratis 1" — **no Rupiah price at all** |
| `hypermart/JAWA-10_e54cbfd8.jpg`  | 13 × `price_invalid: 0` | "BABY DIAPERS All variants / diskon 50%", "BABY MILK / diskon 25%", "HARPIC / diskon 20%" — discount-only tiles, no price             |
| `yogya/…NASIONAL-16_82cf8dbb.jpg` |  8 × `price_invalid: 0` | "PERFECT Alkaline Water / BELI 2 GRATIS 1", "MIZONE / BELI 2 GRATIS 1", "BROOKFARM / BELI 2 GRATIS 1" — no price                      |

So the `0` values are not digit misreads: they are the model's only way to fill
a field the prompt says must be an integer, on tiles that have no price. The
same situation is encoded as `0` on hypermart and as `null` on yogya pages —
same model family, same week, same prompt.

---

## 3. Quantified findings

### 3.1 Per-store output (R4, OCR stores)

"Accepted" = OCR-store catalog rows first seen in R4 (`catalog.json`
last-sighting; R4's status is gone, so this is not the run's `itemsExtracted`
counter); "rejected" = the R4 log. Reject rates are therefore catalog-row
rates, not per-extracted-item rates.

| store     |  accepted | rejected | reject rate | unit missing | brand missing | unit unparsable* | median price | banner-like accepted |
| --------- | --------: | -------: | ----------: | -----------: | ------------: | ---------------: | -----------: | -------------------: |
| superindo |       287 |        0 |        0.0% |    12 (4.2%) |    52 (18.1%) |       47 (16.4%) |       19,500 |                    0 |
| hypermart |       177 |       75 |       29.8% |   19 (10.7%) |    26 (14.7%) |       43 (24.3%) |       19,900 |                    7 |
| indomaret |        63 |        0 |        0.0% |            0 |             0 |        7 (11.1%) |       15,500 |                    0 |
| yogya     |       477 |      125 |       20.8% |   82 (17.2%) |      4 (0.8%) |      153 (32.1%) |       19,900 |                   34 |
| **total** | **1,004** |  **200** |   **16.6%** |  113 (11.3%) |     82 (8.2%) |      250 (24.9%) |            — |        **41 (4.1%)** |

`*` the unit field _or_ the name has no quantity the repo's `parseUnit` can
normalise — i.e. the item cannot participate in size-aware matching. Counted on
accepted items only.

Banner-like = name matches `All Variant(s)`, `selected item`, `diskon`, `gratis`
or `beli N` (a smell detector, not proof: a real product can print "All
Variant"). The 41 banner-like catalog rows are 34 yogya (`All Variant`), 3
hypermart (`All variants`), 4 hypermart (`selected item`).

Duplicate names within a store are low (10 groups / 22 entries across the four
stores, 2.2%), but they miss the banner case by construction: `PediaSure All
Variant`, `All Variant 380g` and `PEDIASURE Coklat, Madu, Vanilla 380gr` are
three catalogue rows for one banner.

### 3.2 Rejection histogram (R4)

| reason           |   count | share | notes                                                                                                   |
| ---------------- | ------: | ----: | ------------------------------------------------------------------------------------------------------- |
| `price_missing`  |     171 | 85.5% | 29 pages; top page 25, then 18, 13, 12; mostly multi-buy/discount-only tiles and 24 `All Variant` names |
| `price_invalid`  |      28 | 14.0% | **all literal `0`**; only 3 pages: JAWA-7 (7), JAWA-10 (13), NAT-16 (8)                                 |
| `name_too_short` |       1 |  0.5% | `Sp`                                                                                                    |
| **total**        | **200** |       | 33 distinct pages produced a reject; top 3 pages = 56 (28%)                                             |

`All Variant` names among the 200: 24 `price_missing` + 10 `price_invalid` = 34.

### 3.3 Accepted-but-wrong output

- `All Variant 380g` — brandless pseudo-product, **published** at Rp 169,900
  (PediaSure 380 g). One banner became three names at one price.
- `PediaSure All Variant` (380 g, 169,900), `PEDIASURE Coklat, Madu, Vanilla
  380gr` (380 g, 169,900), `All Variant 380g` (380 g, 169,900).
- `EVANGELINE EDP All Variant` (100 ml, 36,500), `Coca Cola, Sprite, Fanta 390ml
  All Variant` (3,200), `Whiskas Pouch 80gr All Variant` (6,900), `MIRANDA Hair
  Color Box All Variant` (15,500, **unit null**), `Thai Body wash all variants`
  (1,000 ml, 49,900), `Lifebuoy Shampoo *selected item` (170 ml, 18,900).
- `AYAM Broiler Utuh /Ekor` has unit `Ekor` (a cut, not a size) — unparsable, and
  it publishes.

This is the "materially wrong rather than lossy" class: the price may be real
for one variant, but the **identity** is not a product, it is a banner. It
pollutes the catalog and every downstream match.

### 3.4 Match, category, audit

- **R5 match:** `914 exact, 0 embedding, 0 ai, 129 solo, 905 provisional, 0
  verifier calls, 2 review — embeddings degraded`. 905/1,043 = **86.8%
  provisional**. The status does not record why embeddings degraded. If the
  cause was quota exhaustion — and once the owner-directed fail-closed change
  lands (implementation tracked separately; it is not in this docs/harness PR)
  — this run would not have published. Until then the provisional count is a
  _degraded-mode artefact_, not a normal baseline.
- **R3 match (embeddings healthy):** `1,642 exact, 683 embedding, 15 ai, 42 new,
  115 review`.
- **Category:** no `taxonomy` block in any run read and `taxonomyMs: 0`; the
  feature became unconditional only in PR #40, deployed 2026-11-07 12:39 —
  **0 low-confidence classifications observed, because none were produced**.
- **Audit (#367):** 42 `[audit]` samples in 14 days, **42 failures**, 0
  agreement metrics, 0 diffs. Failures were 503 UNAVAILABLE and client
  timeouts; 36 of the 42 were Indomaret pages in a single run, i.e. an
  `all`-mode audit burned 36 vision calls and produced zero measurement. The
  audit is also structurally blind to replays: it samples only fresh pages, so a
  replayed outbox batch is never re-measured.

### 3.5 What the evidence does _not_ say

- **No digit-misread evidence in OCR.** The high side of the journal's
  dramatic readings (`Air Mineral 600 ml` 127,000; a 2 L cooking oil 552,000;
  `S-26 Promise` 99,500) each resolves to an `alfamart` catalog row — the
  DOM/catalog path, whose price comes from rendered card text. `catalog.json`
  keeps only the last sighting, so the paired low-side values cannot be
  re-derived from it; two pairs as originally quoted also differ in product or
  size (the 552,000 row is Sunco, the 312,000 row is S-26 1.4 kg), so they are
  not same-SKU ratios. The conclusion still holds: the outlier side is the DOM
  path, not an OCR digit misread. The OCR stores show plausible medians
  (15.5k–19.9k); the lab's page-internal 20× outlier check has not been run
  yet.
- **No measured non-determinism yet.** No page was OCR'd twice in the history
  we can read (`state.json` hashes are marked processed; the audit that was
  supposed to diff repeats never succeeded). §7 gives the static risk and §6 the
  measurement.
- **No read of the published run reports.** Admin-gated; see §10.

---

## 4. Verdict: wrong vs lossy

| class                                     | evidence                                                                                                                                                                        | wrong or lossy?                                                                                   |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| A. price field has no "no price" state    | 28 literal zeros, 3 pages visually confirmed discount/multi-buy-only                                                                                                            | **Wrong value** (`0` is not a price) but caught by validation; the _published_ data is unaffected |
| B. multi-buy / bundle price semantics     | 171 `price_missing`; 25 visually confirmed on JAWA-4, the other 146 inferred from the log/page mix; promo parser can divide a total but the prompt never emits one for "beli 2" | **Lossy** — real products dropped                                                                 |
| C. headers/banners extracted as products  | 41 banner-like catalog rows (regex); one banner → 3 products; 34 rejected banner names                                                                                          | **Materially wrong published data** (heuristic, not proof for every row)                          |
| D. inconsistent encoding of the same tile | `0` on hypermart, `null` on yogya, for discount-only tiles                                                                                                                      | **Inconsistent**; makes the two reject reasons incomparable and hides the real cause              |
| E. unit/brand gaps                        | 11.3% unit missing, 24.9% unparsable, 8.2% brand missing                                                                                                                        | **Lossy** for matching, not wrong prices                                                          |
| F. digit misreads                         | none observed in OCR stores                                                                                                                                                     | not evidenced                                                                                     |

**Bottom line:** the prompt is not "mostly fine, just strict". It is correct on
clean price-bearing tiles (superindo/indomaret show 0 rejects) and breaks on
exactly the two structures that dominate promo brochures: multi-buy tiles and
multi-variant banners. The breakage is partly dropped (lossy) and partly
**published** (wrong identity).

---

## 5. Monitoring

### 5.1 Observable today

| signal                                                                                                    | where                                      | covers                                                                        |
| --------------------------------------------------------------------------------------------------------- | ------------------------------------------ | ----------------------------------------------------------------------------- |
| per-store pages found/new/existing/skipped, items accepted, items rejected, error, warnings, `modelsUsed` | `status.json` + run report                 | R5 and earlier, **last run only on the box**                                  |
| first 10 reject reasons                                                                                   | run report / `status.json`                 | a sample, not a histogram                                                     |
| full reject reasons                                                                                       | `rejected-items.log`                       | box only, append-only, **no rotation**, recreated manually (birth 2026-11-06) |
| audit agreement (name/price/original/promo %)                                                             | run report `audit`                         | **zero samples in 14 days**                                                   |
| taxonomy counts (classified/cacheHits/lowConfidence/disagreements)                                        | run report `taxonomy` (after #40)          | not in any observed run                                                       |
| match counts, verifier telemetry, `embeddingsDegraded`                                                    | run report `match`                         | run-level                                                                     |
| per-store `provisionalMatches`                                                                            | contract #463                              | R5 only                                                                       |
| stage timing                                                                                              | `status.json` + report `timing`            | R5                                                                            |
| rung advances, 503s, store failures, audit failures                                                       | journald                                   | manual, not in RumaQ                                                          |
| run history                                                                                               | `price_runs` + `GET /api/admin/price-runs` | admin session required                                                        |

### 5.2 Missing (and why it matters)

1. **Prompt/config identity**: no prompt version, hash, temperature, seed,
   schema flag, thinking budget, or retry count in the report. A quality change
   cannot be attributed to a prompt/model change.
2. **Complete reject histogram**: only the first 10 reject rows ride the report.
   The R4 page-level shape (25/18/13/12/10) is invisible without ssh + log.
3. **Page health**: no `pages_ocr`, `pages_empty`, `pages_failed` per store. An
   OCR page that returns an empty array or fails is only an indirect
   `itemsExtracted` dip.
4. **Output-quality counters**: no unit/brand/promo-missing, banner-like, or
   duplicate-name counts. All are free at validation time (they are already
   parsed) and would make §3.1 a dashboard line instead of this document.
5. **Prompt failure code**: a quota/embedding failure must not look like a quiet
   zero-item night. `exitCode`/`stage` + a free-form `error` string is not a
   stable monitor key.
6. **Audit health**: failed samples are swallowed (by design, audit must never
   fail a store) and the report simply omits `audit` — indistinguishable from
   "audit was off".
7. **Run history on the box**: `status.json` is a single file, overwritten on
   every run (R5 destroyed R4's view). No `run-*.jsonl` exists, so there is no on-box history to diff.
8. **Alerts**: nothing pages the owner on `audit 0/42`, `price_invalid > 0`,
   `unit missing > 15%`, or `0 items published on a successful run`.

### 5.3 Proposed block (additive; contract-first)

Per run:

```json
{
  "failure": { "code": "embedding_quota", "message": "…" },
  "prompt": {
    "id": "ocr-brochure-v1",
    "hash": "sha256:95fab45e88fdba8a",
    "model": "gemini-3.8-flash",
    "temperature": null,
    "topP": null,
    "seed": null,
    "responseSchema": false,
    "thinkingBudget": null,
    "retries": 2
  },
  "publish": { "mode": "published", "accepted": 1004, "skipped": 0 },
  "match": {
    "exact": 914,
    "embedding": 0,
    "ai": 0,
    "solo": 129,
    "provisional": 905,
    "reviewItems": 2,
    "embeddingsDegraded": true
  }
}
```

Values are illustrative (R4/R5); only the shape is the proposal.

Per store:

```json
{
  "pages": { "found": 18, "ocr": 18, "failed": 0, "empty": 0 },
  "items": { "extracted": 252, "accepted": 177, "rejected": 75, "rejectRate": 0.298 },
  "rejects": {
    "price_missing": 0,
    "price_invalid": 0,
    "name_too_short": 0,
    "banner_like": 0,
    "other": 0
  },
  "quality": {
    "unitMissing": 19,
    "brandMissing": 26,
    "promoMissing": 0,
    "unitUnparsable": 43,
    "duplicateNames": 0,
    "medianPrice": 19900
  },
  "modelsUsed": ["gemini-3.8-flash", "gemini-3.7-flash"],
  "provisionalMatches": 0,
  "failure": null
}
```

Derivation notes:

- `pages.ocr` is `newImages` (already recorded); `pages.empty` = pages whose
  model response was an empty array (new counter); `pages.failed` = pages that
  raised (new counter; today only the store-level `error` exists).
- `items.extracted` = accepted + rejected (both already counted) — no new state.
- `rejects.*`: complete counters, replacing the 10-row sample. `banner_like` is
  a validation-time regex flag; it is a counter, **not** a drop, until the owner
  decides the policy.
- `quality.*`: computed once in `appendValidatedBatch` from the already-parsed
  products; zero extra calls. `medianPrice` per store needs the run's prices
  (in memory at that point).
- `failure.code`: stable enum — `embedding_quota`, `ocr_quota`,
  `ocr_chain_exhausted`, `ocr_timeout`, `browser_tier`, `publish_auth`,
  `publish_http`, `publish_oversize`, `publish_rejected`, `fetch_failure`,
  `run_incomplete`, `store_failure` (catch-all). This is what makes the
  owner-directed fail-closed embedding policy visible as a failure instead of a
  zero-item success once that policy lands.
- `prompt.*`: set once from the config used to build the OCR client; `hash`
  from the prompt table (the lab already computes it); `modelsUsed` already
  exists per store — one id since the vision chain retired, so the two-id
  value in the sample above is the historical shape. Per-page model attribution
  would be a `model` field on each OCR call record, not on every item. The
  `report` command hashes the **current** prompt table, so treat its hash as a
  config fingerprint, not as a historical record of the run.

**Contract order.** `runReportSchema` is `strictObject`, so these are additive
only if the RumaQ contract ships first (Worker-first deploy). `status.json` is
pipeline-private and can carry the same block without a contract change — that
is the cheap first step. `price_runs` stores `per_store`/`match_stats` as JSON
blobs, so the per-store block needs **no D1 migration**; a run-level
`failure.code` needs either a new nullable column or a stable `code: message`
prefix in the existing `error` column. Recommendation: add `failure_code` in the
same RumaQ PR that extends the contract.

### 5.4 How it surfaces in RumaQ

- **Run detail:** a "Prompt & model" card (id, hash, model(s), temperature/seed,
  schema, retries) and an "Extraction quality" card (pages, accepted/rejected,
  reject histogram, unit/brand/promo missing, banner-like, duplicate rate,
  median price).
- **Run list:** a failure badge with `failure.code`; a trend of **items
  published per successful run** (the metric that replaces the old
  provisional-count baseline once the fail-closed embedding change lands).
- **Alerts:** `embedding_quota` / `publish_auth` → page the owner;
  `audit.sampled > 0 && audit.failed === audit.sampled` → "audit blind";
  `rejects.price_invalid > 0` or `quality.unitMissing / accepted > 0.15` → warn;
  `status === 'success' && publish.accepted === 0` → page (quiet-zero guard).
  (The former `match.modelsUsed.length > 1` → info "chain drift" alert is
  retired: every store records one vision id now, so it can never fire.)
- **Admin scrape run detail:** no migration for the per-store fields; render the JSON blob.

The `report` command in the lab already emits this shape from today's
`status.json` + log + catalog (see `scripts/ocr-lab.sh report --markdown`), so
the data contract can be reviewed before the pipeline change.

---

## 6. Harness (shipped in this PR)

Location: `groceries/scraper/scripts/ocr-lab/`, entry point
`scripts/ocr-lab.sh`. Read its README for the full reference.

```bash
./scripts/ocr-lab.sh fetch --dest /tmp/ocr-pages --pages 20      # 0 calls, read-only ssh
GEMINI_API_KEY=… ./scripts/ocr-lab.sh run \
  --plan /tmp/ocr-pages/plan.json \
  --candidate groceries/scraper/scripts/ocr-lab/prompts/candidate-ocr-v2.md \
  --repeats 2 --pinned-pages 10 --pinned-repeats 2 --candidate-pages 10 \
  --max-calls 70
./scripts/ocr-lab.sh run --resume --dry-run                      # 0 calls, what a resume sends
GEMINI_API_KEY=… ./scripts/ocr-lab.sh run --resume --only hypermart/JAWA
./scripts/ocr-lab.sh score --run /tmp/ocr-lab-run                # 0 calls, re-score
```

Sample: deterministic, evenly spaced per store, latest period; 20 pages =
5 × superindo / hypermart / indomaret / yogya. The plan generated here includes
three of the pages that produced R4's rejects (JAWA-4, JAWA-7, JAWA-10), so the
run is not a clean-pages-only test.

Default matrix (printed and written to `matrix.json` **before** any call; the
candidate row requires `--candidate`, otherwise the plan is 50 calls):

| variant            | prompt        | generation config                                                | pages | calls |
| ------------------ | ------------- | ---------------------------------------------------------------- | ----: | ----: |
| `current-r1`       | shipped       | production: `deterministicConfig()` = `temperature 0`, `seed 42` |    20 |    20 |
| `current-r2`       | shipped       | production (same values — a second sample)                       |    20 |    20 |
| `current-pinned`\* | shipped       | same values by default; flags override                           |    10 |    10 |
| `candidate`        | proposal file | production values, or plus JSON schema with `--candidate-schema` |    10 |    10 |

\* `--pinned-repeats N` repeats the pinned probe over one shared page sample
(`current-pinned-r1` … `-rN`); that pair is the determinism measurement. The
`production (none)` label this table carried before the verdict was stale:
`default` sent no generation config at all until the #46 follow-up
(`docs/OCR-LAB-VERDICT.md` §2).

Scores without labels: JSON validity; raw/valid counts; reject histogram using
the pipeline's own `validateProduct`; unit/brand/promo missing; banner-like
split into published vs rejected; duplicates; page-internal 20× price outliers;
item-level median price; and `priceText` grounding — coverage on valid rows
(`price_text_missing`, meaningful only for arms whose prompt asks for the field,
so a pre-verdict arm scores 100 % missing by construction) and mismatches on
every row that carries a quote, valid or rejected.
Agreement between runs: item-count delta, name-set Jaccard, and
price/unit/originalPrice/promo agreement on **valid** name-matched pairs (both
sides accepted; exact names first, then globally-best Jaccard ≥ 0.6 — the same
assignment rule as the #367 audit; rejected-pair nulls cannot inflate it). Every
pair is reported `raw` and `scoped`: the raw row keeps the left-arm denominator
(a one-sided page counts as a full mismatch), the scoped row compares only the
pages both arms ran. On unequal page counts the raw delta measures coverage, not
disagreement — see `docs/OCR-LAB-VERDICT.md` §1 and
`docs/OCR-PROMPT.md`. The candidate is one production-config sample, so read
its delta against the `current-r1`/`current-r2` repeat-variance row. The pipeline validator still
rejects a null price, so the candidate's nullable-price proposal shows those
tiles as `price_missing` until recommendation 2's parser change lands; the
candidate's measurable changes here are banner handling and schema conformance —
`priceText` is shipped now (a re-run measures it as a regression guard) and the
candidate's unit wording stays a confirmed regression. The optional `spot-check.csv`
gives the owner 20 stratified items (rejects first, then banner-like, then unit
problems) with `page_image`, `page_url`, and `price_text`; verdict and error
type are blank columns.

The wrapper runs Bun with `--no-env-file`, so a `.env` in the working
directory cannot supply a key behind the operator's back; only an exported
`GEMINI_API_KEY` is trusted. **Verified in this session (0 calls):** `help`;
`fetch --dry-run` against `rumaq-vps` (real 20-page plan, 5 per store); local
`sample` over a copied
directory; `report` over the copied `status.json`/log/catalog; 37 unit tests
for sampling, scoring, agreement, the budget matrix, priceText grounding and
failure classification.
The actual page **copy** is I/O-bound (~2 min for 20 pages over the box uplink);
the local 120 s cap cut the first attempt at 17 pages — rerun with a larger
timeout or run `run` on the box. No page was sent to a model.

**Not measured yet:** repeat variance, pinned-vs-production variance, candidate
gain, and the per-page model effect. That is what the owner's one run buys.

---

## 7. Consistency

### 7.1 Static facts

- The OCR call passes **no generation config**
  (`groceries/scraper/src/ocr/gemini.ts` — `generateContent({ model, contents })`,
  [lines 147–156](../groceries/scraper/src/ocr/gemini.ts#L147-L156) on `main`).
  No `temperature`, `topP`, `seed`, `responseMimeType`, `responseSchema`, or
  `thinkingConfig`.
- SDK `@google/genai` **1.52.0** exposes all of them
  (`GenerateContentConfig`: `temperature`, `topP`, `topK`, `seed`,
  `responseMimeType`, `responseSchema`, `responseJsonSchema`, `thinkingConfig`).
  Structured output is therefore **available to the code today**; whether the
  configured `gemini-3.8-flash` accepts it is a one-call check the first live lab
  run will make.
- Gemini defaults apply: temperature 1.0, no seed, dynamic thinking. Repeated
  calls are sampled, not deterministic.
- The vision chain **advanced 10 times in 14 days**, twice inside the 2026-11-06
  nightly (`3.8 → 3.7 → 3.6`). Pages in one run were therefore OCR'd by
  different models, with no per-page model recorded (only the per-store set).
- Invalid JSON is **not retried**: `withQuotaPolicy` wraps only the
  `generateContent` promise; `parseOcrJson` runs after the model fallback
  ([lines 164–184](../groceries/scraper/src/ocr/gemini.ts#L164-L184)). A
  malformed or empty response becomes an `OcrError` that fails the whole store.
  No `No JSON array` failure was observed in 14 days, but one OCR timeout did
  fail `superindo` on 2026-11-05.
- The shadow audit runs **one** extra call at the chain's second rung with zero
  retries ([audit.ts](../groceries/scraper/src/ocr/audit.ts#L92-L120)); when the
  provider is saturated it fails and the sample is skipped — 42/42 failures.

### 7.2 What the lab will quantify

| comparison                       | answers                                                                                                                                    |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `current-r1` vs `current-r2`     | sampling variance under the exact production config                                                                                        |
| `current-r1` vs `current-pinned` | how much temperature 0 + seed removes (seed is "best effort", not a guarantee; thinking stays dynamic unless `--pinned-thinking-budget 0`) |
| `current-r1` vs `candidate`      | prompt/schema gain on the same pages                                                                                                       |
| `--candidate-schema`             | whether structured output is accepted and whether it removes prose variance                                                                |

Non-determinism cannot be eliminated by seed alone; the fix is schema + low
temperature + a stable model choice, and the lab measures each separately.

---

## 8. Recommendations (ranked)

Owner directive (2026-11-07): **embedding-quota exhaustion must fail the run**
instead of degrading to exact-only. The code change is tracked separately from
this docs/harness PR (the branch and `main` at review time still degrade, so the
rule is not yet in effect here). Consequences once it lands: (a) the "fix the
quota fallback" lever is off the table; (b) **items published per successful
run** replaces provisional counts as the health metric, because a failed night
publishes nothing; (c) prompt accuracy matters _more_ per successful night — a
bad extraction is no longer diluted by a degraded match on the same data; and
(d) `failure.code` must ride the report so a quota night is a visible failure,
not a quiet zero.

|   # | change                                                                                                                                                                                                                                                                           | expected gain                                                                                                                                                           | cost delta                                                                                       | effort                             | risk                                                                                                                               |
| --: | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
|   1 | **Structured output**: `responseMimeType: application/json` + `responseJsonSchema` (array of `{name, brand, unit, price, priceText, priceQty, originalPrice, promo, period}`, nullable price). Keep the fence-stripping parse as a fallback.                                     | Kills prose/parse variance and the store-killing malformed-JSON class; makes `price: null` legal by construction. Consistency ↑↑.                                       | ~0 (same image tokens; output may get shorter)                                                   | S                                  | Low — SDK supports it; confirm the model accepts the schema on the first lab run                                                   |
|   2 | **Fix the price contract**: `price: null` + `priceText` for no-price tiles; for multi-buy tiles emit the **printed total** with a structured `priceQty` (or emit `priceQty`+`price` and let `parsePromo` divide). Extend `match/promo.ts` with a `beli N` (no "gratis") pattern. | Recovers most of the 171 rejects (a 25-item page is ~10% of that page); removes the `0` vs `null` inconsistency; makes "beli 2 Rp13.300" comparable instead of dropped. | 0                                                                                                | S–M (prompt + parser + tests)      | Medium — changes what publishes; gate on the lab + owner spot-check                                                                |
|   3 | **Ban banner rows, then guard**: prompt rule ("headers/`All Variant`/`selected item`/`beli N gratis` are not products") + a validation-time `banner_like` flag that routes to review (do not silently publish).                                                                  | Removes the 41 published pseudo-products (4.1% of OCR-store catalog rows) and the 34 rejected banner names; stops fake catalog identities like `All Variant 380g`.      | 0                                                                                                | S                                  | Low–Medium — a real product can print "All Variant"; review, don't drop                                                            |
|   4 | **Validation + repair retry** instead of "parse failure kills the store": on invalid/empty JSON, one repair call ("return only the JSON array"), then fail the **page** (skip it), not the store.                                                                                | Bounds a page glitch to 1 page instead of up to 40 pages of a store; turns an observed failure mode (OCR timeout already did this once) into a recoverable one.         | +1 call per malformed page (0 observed in 14 days; ≤1%)                                          | S–M                                | Low — bounded attempts, page-level isolation                                                                                       |
|   5 | **Determinism config**: temperature 0, seed, `thinkingBudget: 0` for extraction; record the model per page and the config in the report. Keep the fallback chain but log the rung.                                                                                               | Makes repeat variance measurable and reduces it; removes the 3.8/3.7/3.6 mix inside one run (or at least makes it attributable).                                        | 0                                                                                                | XS (one config object + telemetry) | Low–Medium — seed is best-effort; temp 0 can change recall slightly; a pinned model raises quota-failure exposure (keep the chain) |
|   6 | **Price grounding**: require `priceText` (the quoted "Rp 6.550") and verify `parseIdrValue(priceText) === price`; mismatch → review, never silent.                                                                                                                               | Catches digit/parse errors before publish and builds an evidence trail; today there is no way to audit a published price back to the page string.                       | +a few output tokens                                                                             | S                                  | Low — ambiguous prints go to review                                                                                                |
|   7 | **Unit/brand normalization rules**: require a size token or explicit `unit: null`; strip packaging tokens (`PCK`, `BTL`) from `unit`; normalise `1,8 L` → `1.8 L`; derive brand from the name when the field is absent; count `unit_missing`/`unparsable` per store.             | Attacks the 11.3% unit-missing and 24.9% unparsable rates → better size-aware matching, fewer provisional matches.                                                      | 0                                                                                                | S–M                                | Medium — name/brand edits change product keys (catalog churn); do it with the golden set                                           |
|   8 | **Two-pass self-consistency for flagged pages only**: page-level second call at temp 0 when pass 1 has banner/zero/missing-price or a count outlier; agree → publish, disagree → review.                                                                                         | Precision on the unstable tail (~10–20% of items), without paying for a full second pass.                                                                               | +20–30% OCR calls on flagged pages only (≈ +10–20 calls/night at current volume)                 | M                                  | Medium — quota and latency; bound with the existing verifier budget pattern                                                        |
|   9 | **Prompt versioning + golden-page regression in CI**: 6–10 stored pages as fixtures, recorded/expected invariants (JSON valid, no banner names, no zero prices, count within ±X under pinned config) run offline on every PR.                                                    | Prevents silent prompt regressions; makes prompt review a reviewable diff (the "load-bearing" warning becomes an enforced gate).                                        | 0 runtime; CI seconds; ~5–10 MB fixtures (or downscaled crops)                                   | M                                  | Low — fixture drift; refresh quarterly                                                                                             |
|  10 | **Make the audit trustworthy**: count failed samples, retry once, surface `audit.sampled/failed` in the report, and sample **replay** pages too (not only fresh).                                                                                                                | Restores the only continuous measurement; today 42/42 fail and the report silently omits `audit`, which reads as perfect agreement.                                     | +1 call per sample when healthy (already the design); failed samples stop burning quota silently | S                                  | Low                                                                                                                                |

**Why not "change the model"?** The chain head is a quality pin and the failures
observed were capacity (503/429), not quality. Model choice is a lever for §5
(record it), not for accuracy without measurement.

**Sequencing:** 5 + 1 + 3 are one small PR (config + schema + guard), measurable
immediately by the lab. 2 + 6 + 7 need prompt/parser changes and the owner's
spot-check. 8 and 9 follow only after the first lab run gives a baseline.

---

## 9. Limitations

- **0 live model calls.** No `GEMINI_API_KEY` in this session; the live
  consistency/gain numbers are not measured. The harness is executable and its
  budget/maths are unit-tested.
- **Published run reports unread.** `/api/admin/price-runs` needs an admin
  session; R1–R3's reports 401'd. R4/R5's reports exist but were not read. All
  evidence is from the box's state, which is a reconstruction, not the report.
- **`status.json` is last-run-only.** R4's status was overwritten by five
  Alfamart-only runs; R4 was rebuilt from `catalog.json`, `rejected-items.log`
  and journald. No `run-*.jsonl` exists.
- **Rejection log retention is manual.** Its birth time (2026-11-06 21:33Z)
  shows earlier nights' rejects are gone; the 200-line histogram is complete for
  R4 only.
- **Catalog quality is last-sighting, not run-scoped.** Unit/brand/duplicate
  numbers are computed from the OCR-store slice of `catalog.json`
  (`lastStoreSlug`, `lastSeenAt` 2026-11-06). That is the right slice for R4, but
  the same computation on a live dashboard needs run-scoped counters (§5.3).
- **Four pages were visually inspected**, not all 33 with rejects. The
  zero-price class was confirmed on all three pages that produced it; the
  multi-buy/`price_missing` reading is confirmed on JAWA-4 (25 of the 171);
  the only yogya page opened (NASIONAL-16) is the zero-price class, not
  `price_missing`, so the other 146 `price_missing` rejects are not visually
  attributed.
- **Content-addressed duplicates:** the same page filename can appear under two
  period directories (re-downloaded, not re-OCR'd). The lab samples by filename,
  so replay is equivalent, but page counts per period are not a run count.
- **Model capability:** `gemini-3.8-flash` structured-output support is asserted
  from the SDK, not verified against the provider in this session. The first
  `run --candidate-schema` is the check.
- **Journal-derived counts are not in this PR's evidence bundle.** The 42 audit
  failures, the 36 Indomaret pages and the 10 rung advances come from journald
  in the review session; the catalog/log numbers above are independently
  reproducible. Keep the journal excerpt with the review record.

---

## 10. Reproduction

Read-only (no secrets printed; `.env` never read):

```bash
ssh rumaq-vps 'cat /var/lib/rumaq-scraper/status.json' > /tmp/status.json
ssh rumaq-vps 'cat /var/lib/rumaq-scraper/rejected-items.log' > /tmp/rejected-items.log
ssh rumaq-vps 'cat /var/lib/rumaq-scraper/catalog.json' > /tmp/catalog.json
ssh rumaq-vps 'journalctl -u rumaq-scraper --since "14 days ago" | grep -E "\[audit\]|rung advanced|\[match\]"'
```

Derived metrics (0 calls):

```bash
./scripts/ocr-lab.sh report --status /tmp/status.json \
  --rejected-log /tmp/rejected-items.log --catalog /tmp/catalog.json \
  --since 2026-11-06T21:30:00Z --markdown
```

Lab (0 calls until `run` without `--dry-run`):

```bash
./scripts/ocr-lab.sh fetch --dest /tmp/ocr-pages --pages 20 --dry-run
./scripts/ocr-lab.sh run --plan /tmp/ocr-pages/plan.json --dry-run
```

Evidence files used for this review are the box copies, not checked into the
repo. The four inspected pages are `hypermart/JAWA-4_3e3d532a.jpg`,
`JAWA-7_817c37ba.jpg`, `JAWA-10_e54cbfd8.jpg`,
`yogya/SET-PDF_Template-AI-EDISI-23_2026-NASIONAL-16_82cf8dbb.jpg` under
`/var/lib/rumaq-scraper/<store>/images/20261105|20261106/`.
