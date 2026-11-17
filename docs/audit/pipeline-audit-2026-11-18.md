# Pipeline audit — accuracy, speed and cost — 2026-11-18

Status: docs-only PR. Scope: the grocery scraper in `RumaQ-pipeline` as run in production
on 2026-11-09…17, plus the lab merged in #165 (#161). The independent per-item OCR evidence is in
`docs/reports/ocr-qa-2026-11-18.md` (PR #166, intentionally unmerged); this report uses that sample
for correctness and adds the run-level speed/cost/process analysis. It does not repeat the
architecture review in `docs/audit/code-20261115/audit-2026-11-15-groceries-scraper.md`; that
report is context, and the findings here are the accuracy/speed/cost/process delta.

## Method and evidence classes

- **Production truth (live):** Cloudflare D1 `rumaq` (`price_observations`, `price_products`,
  `price_sources`, `price_runs`) read-only; `/var/lib/rumaq-scraper/status.json`; journald for the
  last 10 days; VPS state images for the sampled pages. Query/commands in §Reproduction.
- **Independent sample:** 12 brochure pages / 212 published observations + 13 confirmed-missing
  priced tiles (Superindo, Hypermart, Indomaret, Yogya), plus 40 catalogue rows. Read from the
  source images/pages, not from the pipeline's OCR. Per-row evidence: PR #166.
- **Speed/cost:** `status.json` stage spans, `price_runs` start/finish, the pipeline's `[usage]`
  journal lines (provider-reported cost, `costMissing: 0`), and run-report match/publish stats.
- **Lab:** `scripts/pipeline-lab.sh` (#161, merged in #165). A live paid run is an owner step (no
  `OPEN_ROUTER_KEY` in this session); the lab's dry-run, guards and artifacts are verified, and the
  audit uses the production artifacts for the numbers below.
- **Limits:** `originalPrice` is not persisted, so strikethrough accuracy cannot be measured from
  D1. Accepted-item counts for failed publishes are not receipt-backed. The OCR sample is a sample,
  not a census. Timing spans overlap `sleepMs` (the pipeline documents this), so stage times are not
  a partition.

## Coverage — every store with rows

| Store        | Path             |         Latest-day rows | Independent sample |                              Verifiable sample |
| ------------ | ---------------- | ----------------------: | -----------------: | ---------------------------------------------: |
| superindo    | brochure OCR     |              27 (11-17) |       64 (3 pages) |                                             64 |
| hypermart    | brochure OCR     |              32 (11-13) |       60 (3 pages) |                                             60 |
| indomaret    | brochure OCR     | 1 (11-17; 323 on 11-12) |       62 (3 pages) |                                             62 |
| yogya        | brochure OCR     |              54 (11-13) |       26 (3 pages) |                                             26 |
| alfamart     | catalogue        |             957 (11-17) |                 10 |                                             10 |
| astro        | catalogue        |              99 (11-17) |                 10 |                                             10 |
| lotte-grosir | catalogue        |             600 (11-17) |                 10 |                       2 (8 pages unverifiable) |
| tip-top      | catalogue        |               3 (11-17) |                 10 |                             7 (3 unverifiable) |
| hari-hari    | hybrid / no data |                       0 |                  0 |         0 — zero observations, `pagesFound: 0` |
| lotte-mart   | dormant          |                       0 |                  0 | 0 — absent from `SCRAPE_STORE_SLUGS` by design |

Total independent sample: 212 brochure rows + 40 catalogue rows; 241 verifiable. The per-row
evidence is PR #166. A zero-row store is reported as a coverage gap, not as a pass (QA-08).

## Baseline — the last ten days of production runs

Full-nightly runs unless marked; `items` is accepted items on success, staged items on failure.
Cost is the provider-reported AI total (OCR + verifier + embedding + decision).

| Run (UTC)        |     Wall | Outcome    |        Items | AI cost | Note                                 |
| ---------------- | -------: | ---------- | -----------: | ------: | ------------------------------------ |
| 2026-11-17 13:00 | 33.2 min | **exit 1** | 3,346 staged | $0.2709 | publish chunk 9/9 Worker 500         |
| 2026-11-16 13:00 | 17.7 min | **exit 1** | 1,255 staged | $0.0903 | embedding 403: key monthly $5 cap    |
| 2026-11-15 18:30 |  0.2 min | success    |            0 | $0.0000 | empty scoped run                     |
| 2026-11-15 13:00 | 17.5 min | success    |        1,237 | $0.0177 | warm/no-OCR night                    |
| 2026-11-14 13:00 | 14.7 min | success    |        1,118 | $0.0120 | warm/no-OCR night                    |
| 2026-11-13 13:00 | 30.9 min | success    |        1,214 | $0.5199 | 20 OCR calls                         |
| 2026-11-12 13:00 | 70.6 min | success    |        1,757 | $1.5472 | 58 OCR calls (full re-OCR)           |
| 2026-11-11 13:00 | 22.5 min | success    |        1,289 | $0.1157 | 2 OCR calls                          |
| 2026-11-11 01:50 | 10.1 min | **exit 1** |            0 |       — | alfamart fetch timeout (on-demand)   |
| 2026-11-10 13:00 | 18.4 min | success    |        1,202 | $0.0471 |                                      |
| 2026-11-09 13:00 | 20.5 min | **exit 1** |        1,697 | $0.0094 | lotte-mart blocked; partial publish  |
| 2026-11-09 07:08 | 43.5 min | **exit 1** |        7,915 |       — | yogya store timeout; partial publish |

Two facts stand out before any deep finding: the nightly's wall time varies by **5×** (14.7–70.6 min)
and its AI cost by **129×** ($0.0120–$1.5472) with the same nominal job. Both are driven by how many
pages are freshly OCR'd, not by item volume. The last two scheduled runs both failed after paying
for AI work: one at match (quota), one at the last publish chunk.

## Verdict

- **Accurate?** Not end to end. The printed amount is right for 207/212 sampled rows (97.6%), but
  34/212 rows have a wrong or missing validity period, 26/212 brochure rows (and 6/29 verifiable
  catalogue rows) link to the wrong canonical identity, ~13/225 priced tiles have no row at all,
  and `originalPrice` is extracted but never persisted. "Mostly right price, materially wrong
  metadata/identity in a large minority" is the honest summary.
- **Fast?** It is a 14.7–70.6 min nightly whose two dominant stages are fetch (712 s) and match (633 s)
  on the last run; match is almost entirely a **sequential verifier sweep** (136 calls, 11
  AI-verified links). Publish starts only after every store, match and taxonomy finish, so
  time-to-first-data is the end of the run, not per store.
- **Cheap?** At $0.01–$1.55/run it is cheap in absolute terms, and $0.011–$0.88 per 1,000
  successful items is defensible for fresh OCR. But the cost is volatile, OCR-dominated (48% of the
  last run; 92% of the 2026-11-12 run), has no budget preflight (the $5 monthly key cap was hit
  _after_ OCR spend), and a last-chunk publish failure wastes the entire run while the next run
  replays all items through match/classification again.
- **Process?** The fail-closed, per-store isolation, status-on-every-exit and contract validation are
  good. The missing piece is a **ground-truth accuracy loop**: the shadow audit measures model
  agreement, not correctness; no monitor caught the 2020 periods, the 12% wrong matches or the
  silent page omissions in this sample.

## Findings at a glance

Root cause, recommendation and verification are in each finding section; this table is the index.

| ID  | Finding                                     | Area              | Severity       | Evidence                                                                  | Expected impact                                         | Effort            | Risk                                    |
| --- | ------------------------------------------- | ----------------- | -------------- | ------------------------------------------------------------------------- | ------------------------------------------------------- | ----------------- | --------------------------------------- |
| A1  | Wrong/missing validity periods              | accuracy          | High (data)    | 34/212 rows; QA-02/03, PR #166                                            | 28 live promos look expired; 6 undated                  | M                 | Low — pure parser + table tests         |
| A2  | Wrong canonical identity                    | accuracy          | High (data)    | 26/212 brochure + 6/29 catalogue; QA-06/10                                | Wrong brand/variant/size shown; 74% provisional payload | M–L               | Medium — gates may reduce matches       |
| A3  | Silent recall loss on dense pages           | accuracy          | Medium (data)  | 13/225 visible tiles; QA-05                                               | 5.8% of priced tiles absent, invisible                  | M                 | Medium — second pass costs OCR          |
| A4  | `originalPrice` extracted but not persisted | accuracy/contract | Medium (data)  | contract/src/index.ts:84,187; backend/src/lib/ingest-v2.ts:434-456; QA-07 | Discount/original price unverifiable                    | S–M               | Low — additive backend field or removal |
| P1  | Sequential verifier sweep                   | speed             | High (speed)   | 633 s match; 136 calls; `src/ocr/verify.ts:425`                           | ~9.5 min for 0.3% of items                              | M                 | Medium — provider 429/503               |
| P2  | Serial fetch, end-of-run publish            | speed             | Medium (speed) | 11-17 status: fetch 712 s; alfamart 368 s + upload 146 s                  | 36% of run; one slow store delays all                   | M–L               | Medium — egress/browser contention      |
| P3  | Last-chunk publish failure wastes the run   | speed/cost        | High (money)   | 2026-11-17 chunk 9/9 500; #158                                            | Full run cost/time lost; replay rework                  | S–M (#159 resume) | Low — idempotent ingest exists          |
| C1  | Cost is volatile and OCR-dominated          | cost              | Medium (money) | $0.012–$1.5472/run; OCR 48–92%                                            | Cost planning/regression risk                           | M                 | Low — measure model/prompt trade        |
| C2  | No quota/budget preflight                   | cost/reliability  | High (money)   | 2026-11-16 key cap 403 at match; $0.0903 spent                            | Mid-run failure after OCR spend                         | S–M               | Low — read-only key check/ledger        |
| C3  | No per-store/per-page cost attribution      | observability     | Medium (ops)   | run-level `ai.usage`; store timing only                                   | Cannot target optimization                              | S                 | Low — existing `onUsage` hook           |
| X1  | No ground-truth accuracy loop               | process           | High (data)    | shadow audit 2 samples/0 diffs; #166 findings missed                      | Regressions invisible                                   | M                 | Low — reuse #166 method                 |
| X2  | Taxonomy review load untriaged              | process           | Medium (ops)   | 443 disagreements + 189 low-confidence/run                                | 632 flags/run; no closure signal                        | S–M               | Low — sample/tune                       |
| X3  | No run trend/SLO; status overwritten        | process           | Medium (ops)   | status.json one run; per-store timing only                                | Slow/cost regressions unnoticed                         | S                 | Low — persist + alert                   |

## Accuracy findings

These summarize the independent sample; the row-level evidence, IDs and fix directions are in PR
#166 and are not duplicated here.

### A1 — 16% of sampled rows publish a wrong or missing validity period (High, data correctness)

28 Hypermart rows from the 2026-11-12 JAWA-7 page carry `2020-11-13…2020-11-19` while the page
header says **13-19 November 2026**; six Superindo rows have `valid_from/valid_until = NULL` although
the tile prints the dates. Root: `parsePeriod` (`src/match/promo.ts:159`) accepts any four-digit year and there is no page-level
fallback; a year-less date followed by a price fails to parse. Impact: 28 live promos look expired to
every consumer that filters on validity; 6 promos look undated. Recommendation: bound the year
against `observed_date`, parse year-less ranges with the observation year, strip trailing prices,
and fall back to the page campaign period. This is a pure-function change with table tests
(`src/match/promo.ts`, `src/publish/payload.ts`).

### A2 — 12% of sampled brochure rows and 21% of verifiable catalogue rows have the wrong identity (High, data correctness)

26/212 brochure rows link to a different brand, variant, size, pack form or store brand; 6/29
verifiable catalogue rows do too. Examples: `Indomaret Air Mineral` → **Alfamart** Air Mineral;
`My Baby Minyak Telon` → **Cap Lang**; `Diamond UHT 1L` → Indomilk 950 ml; `So Good Spicy Wings` →
Crispy Nugget; `Rinso Liquid` → Powder; `Karaboga Tepung` → **MILA** (while the same raw name matched
Karaboga correctly the day before). Embedding confidence overlaps (0.80–0.96), so a score cutoff is
not the gate. Impact: wrong brand/size shown to a buyer, and the 2,485 provisional matches (74% of
the last payload) carry most of this risk. Recommendation: hard gates on pack count/form, variant
tokens, origin and store brand; make cross-store-brand links impossible; keep multi-variant families
in review; add the sampled links as regression fixtures; add a same-name/different-day determinism
check.

### A3 — Silent recall loss on dense pages (Medium, coverage)

13 priced tiles have no observation anywhere for the store/date (~5.8% of ~225 visible tiles),
concentrated on dense pages (Mamy Poko sizes, Hypermart grids, Yogya multi-variant rows). `itemsRejected`
is 0 for every affected store, so a 21/26 page looks as healthy as a full extraction. There is no
`tilesVisible` counter. Recommendation: count printed price strings per page, record
`tilesVisible`/`tilesExtracted`, run a density-triggered second pass (or per-grid-cell extraction),
and add a dropped-tile reject class so the shortfall is visible in the monitor.

### A4 — `originalPrice` is paid for and discarded (Medium, contract/process)

The contract has `originalPrice` (`contract/src/index.ts:84,187`), the OCR prompt asks for it, and
RumaQ has no column or ingest write for it (`backend/src/lib/ingest-v2.ts:434-456`). Every strikethrough price in the sample is therefore unverifiable in D1, and the
"discount vs original" accuracy cannot be measured. Recommendation: persist it (additive RumaQ
migration + ingest upsert) or remove it from the contract and prompt. Owner/backend decision; don't
keep paying to extract a field that is thrown away.

## Speed findings

### P1 — The match stage is a sequential verifier sweep (High, speed)

Last run: `matchMs = 633 s` (32% of the run). The pipeline made **136 verifier calls for 11
AI-verified links**; the verifier loop is sequential (`for (const pair of pairs)` in
`src/ocr/verify.ts:425`), and the journal shows match work from 13:18:14 to 13:28:46 — 4.7 s per call.
That is ~9.5 min to resolve 0.3% of items, while 1,994 exact + 702 embedding matches took the
remaining seconds. Recommendation: measure bounded concurrency (2–4) on the verifier with the same
agreement on a saved pair set, keeping the existing saturation/quota/breaker semantics; separately
reduce the 136 pairs with better gates so the sweep is smaller. Do not parallelize blindly: the
provider's 429/503 behaviour is the constraint that made the sweep sequential. Both the time saved
and the agreement must be measured before changing the default.

### P2 — Fetch is serial and dominates the night; publish waits for everything (Medium, speed)

Last run: fetch 712 s (36%), of which alfamart fetch 368 s + upload 146 s = 514 s for 1,149 items;
indomaret fetch 232 s for one fresh page; superindo OCR 202 s for one page. Stores run sequentially
and publish is one end-of-run bulk, so one slow store delays all data. Recommendation: profile the
per-store fetch legs and overlap independent work (e.g. OCR/upload of store N with fetch of store
N+1) only where the egress/browser/CPU budgets allow; the larger structural win is per-store
match+publish (`#159`), which also bounds the blast radius of a publish failure. Measure both before
changing the schedule.

### P3 — A last-chunk publish failure costs the whole run (High, speed + cost)

2026-11-17: 33.2 min and $0.2709 spent; publish posted 8 chunks and failed chunk 9/9 with a Worker
500 after three attempts, then exited 1. The outbox retained all of the run's pages (3,346 items), so
the next run replays every item through match and classification again; the first eight chunks were
already accepted but there is no receipt/resume position. Impact: a failure at the last 4% of the
payload turns a successful night into a failed run and multiplies the next night's AI work.
Recommendation: incremental/per-store publish (`#159`), or persist the built payload + the last
accepted chunk and resume publish without rebuilding/matching; keep the ingest idempotent and
record the receipt. This is the single largest avoidable cost/time multiplier found.

## Cost findings

### C1 — Absolute cost is low but volatile; OCR is the lever (Medium, cost)

Last run $0.2709: OCR $0.1295 (47.8%; 4 calls, 2 of them shadow samples), verifier $0.0990
(36.6%), decision $0.0422 (15.6%), embedding $0.0002 (0.06%). On the full re-OCR night (2026-11-12) $1.5472 was **91.7% OCR**. Per
successful 1,000 items the range is $0.011 (warm night) to $0.88 (full re-OCR); the median of the
successful nights is ~$0.04/1k. The verifier costs $0.00073/call and $0.009 per AI-verified link;
the decision costs $0.000019 per classified item. Recommendation: optimize fresh-page OCR first
(model/prompt/image size/duplicate crops) and measure the accuracy trade; do not cut the verifier
without measuring the wrong-link rate it prevents; keep the decision model — it is not the cost
problem.

### C2 — No budget/quota preflight; the cap is discovered mid-run (High, cost/reliability)

2026-11-16: the embedding call returned **HTTP 403 "Key limit exceeded (monthly limit) … $5.01 of
$5.00 used"** after two OCR calls and 17.7 min; the run aborted at match with $0.0903 spent and
nothing published. The pipeline had no way to know the monthly cap was exhausted before spending.
Recommendation: preflight the key's remaining limit (OpenRouter key endpoint) or keep a local
monthly ledger; if insufficient for the planned scope, fail before fetch/OCR or reduce the scope
explicitly; alert at 80%. A hard cap that is only discovered by a failing AI call is a cost and
reliability bug.

### C3 — Cost is run-level only; you cannot see which store/page drives it (Medium, observability)

`status.ai.usage` is one accumulator for the whole run. Per-store entries carry timing and audit
health but no tokens/cost, and OCR calls are not attributed to a page. The audit can say OCR is 48%
of the last run but not **which** page absorbed the 202 s Superindo OCR leg (primary + shadow). Recommendation: record
per-store (and per-OCR-page) calls/tokens/cost from the existing `onUsage` hook; expose it in
status/run report and the lab. This is a prerequisite for any cost optimization.

## Process findings

### X1 — No ground-truth accuracy loop; the shadow audit is not correctness (High, process)

`monitoring.audit` sampled 2 pages with 0 diffs on the last run. That measures agreement between
the primary and a shadow read — not agreement with the source. The 2020 periods, 12% wrong matches
and silent omissions in #166 produced **no** monitor signal; the only way they were found was an
independent re-read. Recommendation: run an independent ground-truth sample on a schedule (the #166
method is reproducible), keep the known-bad links/pages as fixtures, and track field accuracy /
coverage as first-class metrics. Do not treat shadow agreement as an accuracy SLO.

### X2 — Taxonomy disagreement/review volume is high and has no visible closure (Medium, process)

Last run: 2,183 names classified, 1,105 cache hits (50.6%), 443 rules-vs-model disagreements, 189
low-confidence, 1,078 model calls. The cost is negligible ($0.042) but 632 flags per run (29% of
names) is a human-review load; there is no evidence in the artifacts that the queue is triaged or
that its disposition feeds back into rules/prompt. Recommendation: measure the review queue's
age/closure, sample the flagged names, and tune the rules head or the prompt where the disagreement
is systematic; keep the cost focus on OCR.

### X3 — No run trend/SLO for speed or cost; status is overwritten (Medium, process)

`status.json` holds one run; `price_runs` has cost (`ai_usage`) and per-store timing JSON, but not
the run-level match/taxonomy/publish spans, and there is no dashboard/alert for "nightly got 2× slower", "cost per 1k doubled", or "failure
rate over the last 7 nights". Recommendation: persist the stage timing/cost per run (the lab
`run.json` already does this for experiments) and add trend/SLO alerts (p50/p95 duration, cost per
1k, success rate, coverage). The audit's baseline table is currently assembled by hand from
journald, which is itself a symptom.

## What is working

- Fail-closed AI paths, per-store isolation (one store's failure does not abort the others), status
  written on every exit, and provider cost accounting with `costMissing: 0`.
- Canonical-index cache fallback, contract validation before the wire, idempotent ingest upsert,
  novelty/MD5 skipping, and outbox replay after a failed publish.
- Price math: 207/212 sampled rows carry the correct printed amount; unit-price/unit-qty math is
  consistent in the sample; member price < shelf price where both are captured; GWP/bundle effective
  prices are correct.
- The new lab (#161) imports the real `runPipeline`, forces dry-run, and records isolation, seed
  provenance, timing, cost and payload; it is the right surface for the prompt/cost experiments
  above (a live run still needs the owner's key).

## Prioritised recommendations

1. **Fix the identity gates + period parser** (A1/A2): these are the largest data-correctness
   classes and are pure-function/testable; run the sampled 32 links and 34 period rows as fixtures.
2. **Make publish resumable/incremental** (P3/#159): removes the full-run loss on the last chunk and
   the replay rework; this is the biggest cost/time multiplier.
3. **Add a quota preflight and per-store cost attribution** (C2/C3): fail before spend when the cap
   cannot cover the scope, and know which store/page to optimize.
4. **Measure verifier concurrency and reduce pairs** (P1): the 9.5 min sweep is the slowest single
   stage; measure agreement and 429/503 before changing the default.
5. **Add ground-truth QA + recall counters** (X1/A3): count tiles, sample source pages weekly, keep
   fixtures; stop relying on shadow agreement as accuracy.
6. **Add run trend/SLO** (X3): persist timing/cost and alert on regressions; the lab `run.json` is
   the per-experiment record.
7. **Resolve `originalPrice`** (A4): persist or remove; owner/backend decision.

## Reproduction

- Run history: `price_runs` ordered by `run_started_at`; the query used:
  `SELECT run_started_at, finished_at, exit_code, status, stage, json_extract(match_stats,'$.exact') AS exact, json_extract(ai_usage,'$.ocr.cost') AS ocr_cost, json_extract(ai_usage,'$.verifier.cost') AS verifier_cost, json_extract(ai_usage,'$.decision.cost') AS decision_cost, json_extract(ai_usage,'$.embedding.cost') AS embedding_cost FROM price_runs ORDER BY run_started_at DESC LIMIT 12;`
- Timing/cost: `/var/lib/rumaq-scraper/status.json` (`timing`, `ai.usage`) and
  `journalctl -u rumaq-scraper.service --since "10 days ago" | grep -F "[usage]"`.
- Per-item accuracy: `docs/reports/ocr-qa-2026-11-18.md` + `rows.json`/`pages.json` in PR #166;
  source images under `/var/lib/rumaq-scraper/<store>/images/<date>/`.
- Lab: `./scripts/pipeline-lab.sh run --dry-run` (no key) and the artifacts in #165; a live
  run is `./scripts/pipeline-lab.sh run --stores=… --seed-from=… --max-calls=…`.

## Unknowns and blocked checks

- No live paid lab run in this session (no key); speed/cost numbers are production artifacts, not a
  controlled A/B.
- The OCR sample is 12 pages / 212 rows plus 40 catalogue rows; percentages are sample estimates,
  not a census.
- Failed-publish accepted counts are not receipt-backed; the "staged" numbers come from the run
  status/log, not the backend.
- Stage spans overlap `sleepMs`; wall time is the authoritative run duration, and the components
  explain the critical path rather than summing to it.
