# Decision benchmark — the measured decider selection

**Run:** 2026-11-09 · 500-name frozen draw + 60 hand-labelled gold items × 3
arms · **v2 measured: 1,623 arm calls** (3 × 541, 0 failed) + **v1 kept as
history: 1,632 arm calls** (0 failed) · **v2 measured spend $0.0919** (v1
$0.0895), from the committed `usage.cost`; the 19 probe calls are recorded but
not cost-captured, out of the owner's $0.95 OpenRouter credit.

> **The current numbers are samples v2 / taxonomy v0.3** — 3 arms × 541 calls =
> 1,623 calls, $0.0919, measured on 2026-11-09. The v1 / v0.2 run files are kept
> under
> [`benchmarks/decisions/superseded/v1/`](../benchmarks/decisions/superseded/v1/)
> with their records, totals and answers unchanged; an additive provenance block
> (`goldSha256` + frozen `goldMeasured`) was backfilled from those records, and
> the v1 sample manifest is committed beside them at
> `superseded/v1/samples/version.json`. The report prints each v1 row from the
> frozen measurement with its draw overlap (494/500) and never re-scores or
> ranks it. See
> [Sample v2](#sample-v2-the-taxonomy-bump-and-what-moved).
> **Task:** the production categorization question, built from the sealed
> taxonomy (`kategoriQuestion()` — same instructions, same 48 bucket texts).
> **Evidence (committed):** [`benchmarks/decisions/samples/`](../benchmarks/decisions/samples/)
> (frozen draw, gold set, probe records) · [`benchmarks/decisions/runs/`](../benchmarks/decisions/runs/)
> (one file per arm: 541 records at v2; the v1 544-record files live under
> `superseded/v1/`) · [`report.md`](../benchmarks/decisions/report.md)
> (generated offline, never hand-edited).

## Verdict

| Question                     | Answer                                                                                                                                                                                                                                                                                                                                                          | Consequence                                                                                                               |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Is quality similar?          | On the 60-item gold anchor at v2: `pplx-decider-v1.2` **60/60 (100 %)**, `pplx-decider-flash-v1.2` **59/60 (98.3 %)**, Jev **59/60 (98.3 %)**. The 95 % Wilson intervals overlap (94.0–100 % vs 91.1–99.7 %), so this sample does not separate them. Confident agreement on the 500-name draw is **93.4–96.6 %**.                                               | Not a measurable quality win for any arm; the cost and failure-mode differences decide.                                   |
| Which is cheaper?            | **flash $0.0194** per 1,000 decisions, **v1.2 $0.0386**, **Jev $0.1118**. p50 latency: Jev **443 ms**, flash **528 ms**, v1.2 **773 ms**.                                                                                                                                                                                                                       | Flash is half the price of v1.2 and 5.8× cheaper than Jev.                                                                |
| Did flash re-earn its place? | Accuracy is unchanged at 59/60, **but the miss moved**: v0.3 resolves the paper edge the v1 flash failed (`Kertas Hvs A4 75gr` → `tissue-towel` at 0.83 is gone), and the one remaining miss is `Carrera Sampo Mobil 800 ml` → `alat-mandi` at **0.43**, expected `otomotif`. The other 59 answers were correct.                                                | The old high-confidence paper failure is fixed by the taxonomy; the remaining edge is low-confidence and shared with Jev. |
| Is Jev worth 5.8× flash?     | No measured accuracy gain, but it is the fastest. Its only miss is now the same item as flash's (`Carrera Sampo Mobil` → `alat-mandi` at 0.48, expected `otomotif`). That miss is the taxonomy's own edge: `alat-mandi` names "sampo" and never excludes car shampoo, while `otomotif` names "car shampoo", so 0.48/0.52 is a tie-break, not a confident error. | Keep it as the latency alternative, not the default on cost.                                                              |
| Is confidence usable?        | All three arms are calibrated at the 0.10 ECE tolerance (v1.2 0.046, flash 0.082, Jev 0.022) on 60 answers.                                                                                                                                                                                                                                                     | A confidence floor of 0.60 is meaningful; it raises agreement to ~95 %.                                                   |

**Report recommendation: `perplexity/pplx-decider-flash-v1.2`.** The rule is
mechanical — the cheapest arm whose 95 % accuracy interval overlaps the best
arm's, and an arm that did not answer every gold item is not eligible at all —
and the report prints the counter-weight in the same breath: flash's one miss is
the car-shampoo edge at low confidence (0.43), which v0.3 did not resolve and
Jev misses too, so an owner who wants that edge answered should buy v1.2's extra
accuracy for +$0.0192 per 1,000. **v2 does not contradict keeping the
production default** (`pplx-decider-v1.2` remains in
`src/categorize/decision.ts`): it is still the only arm at 60/60, and no
interval separates it from the cheaper arms. The benchmark supplies the
evidence, the owner makes the call.

The earlier 200-name, agreement-only harness (removed in this PR) had
recommended v1.2 over Jev on cost with 89.5 % raw / 97.5 % confident agreement.
This committed benchmark supersedes it with an absolute gold anchor, committed
raw responses and the same cost conclusion for Jev, while giving flash a
measurable, not anecdotal, 59/60.

## What is measured

- **Payload:** the exact production body — `JSON.stringify({ state: [name],
  model, questions: kategoriQuestion() })`. A test drives the production
  `createDecisionClient` and the bench client against the same fake fetch and
  asserts the two request bodies are byte-identical. The 48 criteria and
  instructions come from `src/categorize/taxonomy.ts`, never retyped.
- **Endpoint:** `POST https://openrouter.ai/api/alpha/decisions`, one attempt
  per call, 30 s timeout, no retries. A failure is recorded as evidence; it is
  never retried silently.
- **Arms (resolved):** `perplexity/pplx-decider-v1.2` →
  `perplexity/pplx-decider-v1.2-20261016`; `perplexity/pplx-decider-flash-v1.2`
  → `perplexity/pplx-decider-flash-v1.2-20261016`; `~typesafe/jev-latest` →
  `typesafe/jev-1.14-20261014`.
- **Each run is one call set:** the 500-name draw plus the 60 gold items,
  deduplicated by catalog entry id. The v2 draw overlaps the gold set by 19, so
  a v2 run is 541 calls; the archived v1 draw overlapped it by 16 and was 544.
  Every record keeps choice, confidence, the full 48-way
  probability map, provider-resolved model id, latency, token/cost usage and
  the raw response body. Run headers keep the sample version + manifest hash,
  the taxonomy version/hash, endpoint, timeout, attempt count and planned/cap
  call counts.

## The sample draw (reproducible from committed bytes)

Source: `benchmarks/samples/embedding-entries.json` (the committed 2,032-entry
catalog snapshot, `sourceSha256: 720d7361…a1d68a`). The draw is re-derived on
every load and **`names.json` must match it byte for byte**:

1. Stratum = `classifyByRules(name) ?? "unmatched"` — the sealed production
   rules head, not a model, so the draw cannot drift with a provider.
2. One name per non-empty stratum (48 strata at v2: v0.3 gives `lainnya` a
   positive stationery claim, so the two `Kertas Hvs` SKUs populate it), then
   the remaining 452 places by largest remainder, proportional to stratum size
   (ties: larger stratum, then codepoint order).
3. Within a stratum, ascending `sha256("<seed>:<sourceEntryId>")`; the seed
   `rumaq-decision-v1-20261109` and the rule are sealed in `version.json`.
4. Output is sorted by (stratum order, name, id) and numbered `n001…n500`.

The result covers every bucket the catalog can populate except `cocok-tanam`,
which has no catalog entry; `lainnya` only became reachable at v2 (see
[Sample v2](#sample-v2-the-taxonomy-bump-and-what-moved)). The gold set reaches
46 of the 48 buckets: `alas-kaki` and `cocok-tanam` are the two without a scored
item (see below). `unmatched` names are kept, not
hidden: a category the rules cannot place is a real name the decider still has
to answer.

## The gold set — why it is small, and what it cannot prove

60 items (`g001…g060`) were labelled by hand from the sealed taxonomy text,
each with the expected slug and a rationale quoting the bucket description it
rests on. The labels are **not** any model's answers — otherwise the benchmark
would measure agreement with itself. Coverage is 46 of the 48 buckets.

The taxonomy itself is ambiguous at some edges, so five names are listed in
`gold.json.excluded` and are **never scored**:

- car air fresheners (`pewangi-ruangan` says "pengharum ruangan & mobil …
  pewangi mobil"; `otomotif` says "pengharum mobil");
- baby soap/shampoo (`popok-perlengkapan-bayi` claims baby bath while
  `alat-mandi` claims soap/shampoo), plus a hair lotion that no bucket names:
  `alat-mandi` covers soap/shampoo and hair-adjacent care,
  `popok-perlengkapan-bayi` covers baby toiletries, and `lainnya` ("does not fit
  any bucket") is arguable too — excluded rather than guessed in either
  direction.

This exclusion is not hiding bad answers: near-identical variants from the same
product families are in the 500-name draw (other Airpro/Stella car fresheners,
the 375 ml Cussons baby washes, a different `Hair Lotion Candlenut Celery`
entry), and their disagreements are visible in the report. The exact excluded
rows are neither scored nor counted anywhere. The exclusion keeps the absolute
number honest about what the taxonomy can actually decide. `alas-kaki` and
`cocok-tanam` have no unambiguous catalog entry and are not padded with a
synthetic name.

**Limits:** 60 answers give a wide interval (a perfect arm still has a 95 %
lower bound of 94.0 %); a single miss moves accuracy by 1.7 points. The gold set
is single-annotator and deliberately stops at taxonomy-ambiguous edges, so it
under-counts exactly the disagreements the agreement matrix exposes. It is an
anchor for "did the arm get the sealed taxonomy right on clear cases", not a
measure of business correctness. One scored label sits on an edge rather than
a clear case: `Carrera Sampo Mobil` → `otomotif`, which the v2 flash and Jev arms
both answer `alat-mandi` (0.43 and 0.48). `otomotif` names "car shampoo"
exactly, which is why it stays scored. v0.3 resolves the car-air-freshener half
of that family (it now belongs to `pewangi-ruangan`); the `sampo mobil` half is
**not** resolved — no bucket excludes it — so that label stays an edge and the
miss is still printed.
The 60 v2 gold ids and `expected` labels are the v1 labels unchanged; the
`gold.json` **bytes** moved at the v2 re-seal (one rationale re-quoted), which is
why each run pins the gold file it was measured against. That pin is also why the
v1 accuracy numbers above are still directly comparable — they are printed from
the frozen v1 measurement, not re-scored against the v2 bytes.

## Sample v2: the taxonomy bump, and what moved

Taxonomy **v0.3** resolves the three boundary conflicts v0.2 carried (car air
freshener → `pewangi-ruangan`, baby bath/shampoo → `popok-perlengkapan-bayi`,
paper → `lainnya`) and adds `BUKAN …` exclusions on the buckets that lost them.
The taxonomy version and the prompt hash are sealed in `samples/version.json`, so
the old seal stopped loading the moment the text moved — that refusal is the
intended behavior, not a bug. The sample was therefore re-sealed as **v2** with
the documented generator:

```sh
./scripts/bench.sh samples --task decision --version 2
```

What moved, and what did not:

- **The manifest and the gold seal moved.** `version.json` is v2 with taxonomy
  `v0.3` and its new prompt hash; `gold.json` records the same taxonomy and was
  re-sealed unchanged (it had to be — `validateGold` refuses labels written
  against another prompt).
- **The 60 gold labels did not move.** No label was re-derived from a model, and
  none was quietly edited to match the new text. Four of the five `excluded`
  rows are now decidable (the bump is exactly what decides them), but they stay
  excluded so the committed 60-item anchor does not move under the runs already
  measured against it; promoting them is a v3 decision, not a silent edit.
- **The draw moved by 6 of 500 names.** `names.json` is re-derived from the
  documented rule, and the rule's stratum is the sealed **rules head**, which
  v0.3 also aligned: three alternatives re-homed with the taxonomy boundaries
  (car fresheners `otomotif → pewangi-ruangan`, the baby washes
  `alat-mandi → popok-perlengkapan-bayi`, `Kertas Hvs` joining `lainnya`), plus
  the two edges the texts already decided but the head contradicted — car
  shampoo now answers `otomotif` (the gold item `Carrera Sampo Mobil 800 ml`
  was hand-labelled there and the head used to say `alat-mandi`) and baby wipes
  now answer `popok-perlengkapan-bayi` (the criteria exclude them from
  `tissue-towel`). No rule moved or reordered. The strata quotas shifted: the
  v2 draw shares **494 of the 500 names the v1 runs called**, `lainnya` gains
  its first seat, `otomotif` grows from one seat to three, and `popok`/`alat-mandi`
  rebalance around the baby-wash and car-shampoo names.
- **Nothing else moved.** Seed, count, catalog, source hash, gold items and the
  schema are identical; the plan is 541 calls instead of 544 because the new
  draw happens to overlap the gold set differently.

The three v1 run files are **kept as evidence**. Their records, totals and
answers are byte-identical to the v1 measurement; the only change is an additive
provenance block backfilled from those records — `goldSha256` (the v1
`gold.json`, `f8e2bba4…`) and `goldMeasured` (items/answered/correct frozen at
measurement time). The report reads each run's own sample seal from its header,
marks the row `v1 (superseded)`, prints the draw overlap (`494/500`), and never
ranks it against the v2 arms. A later gold re-seal cannot silently rewrite the
v1 number: the report prints the frozen value, and if the pinned gold bytes equal
the committed ones it cross-checks the freeze against the records. The archive
commits the v1 sample manifest (`superseded/v1/samples/version.json`, sha
`5ad8ff4e…`) and the gold seal it records (`f8e2bba4…`); `names.json` and
`gold.json` themselves remain in git history. The loader verifies the manifest
hash against each run's `samples.manifestHash` and its gold seal against
`goldSha256`, so the archived pin is self-verifying without pretending the full
sample tree is present.

**The three arms were re-run at v2** (one run each, 541 calls, **$0.0919**,
0 failures). The v1 files were moved — not deleted — to
`benchmarks/decisions/superseded/v1/`, which the report reads as read-only
history; `runs/` now holds the v2 generation and is the only directory `run`
writes to. That split is what lets a samples bump start a new measurement
without destroying the old evidence: the active store keeps its one-generation
guard, while the archive stays in git and on the page.

## Measured table (v2)

| Model                                | Resolved id                  | Calls ok | Coverage | Gold accuracy                  | Cost / 1,000 | p50    | p95      |
| ------------------------------------ | ---------------------------- | -------- | -------- | ------------------------------ | ------------ | ------ | -------- |
| `perplexity/pplx-decider-v1.2`       | `…v1.2-20261016`             | 541/541  | 100 %    | 100.0 % (60/60; CI 94.0–100 %) | $0.0386      | 773 ms | 1,135 ms |
| `perplexity/pplx-decider-flash-v1.2` | `…flash-v1.2-20261016`       | 541/541  | 100 %    | 98.3 % (59/60; CI 91.1–99.7 %) | $0.0194      | 528 ms | 619 ms   |
| `~typesafe/jev-latest`               | `typesafe/jev-1.14-20261014` | 541/541  | 100 %    | 98.3 % (59/60; CI 91.1–99.7 %) | $0.1118      | 443 ms | 517 ms   |

v1 → v2, same arms, same gold labels:

| Arm   | Gold accuracy     | Miss                                                       | Cost / 1,000          | p50              | p95                  |
| ----- | ----------------- | ---------------------------------------------------------- | --------------------- | ---------------- | -------------------- |
| v1.2  | 60/60 → **60/60** | —                                                          | $0.0373 → **$0.0386** | 851 → **773 ms** | 1,398 → **1,135 ms** |
| flash | 59/60 → **59/60** | `Kertas Hvs` (paper) → `Carrera Sampo Mobil` (car shampoo) | $0.0187 → **$0.0194** | 512 → **528 ms** | 595 → **619 ms**     |
| Jev   | 59/60 → **59/60** | `Carrera Sampo Mobil` (unchanged)                          | $0.1085 → **$0.1118** | 445 → **443 ms** | 519 → **517 ms**     |

Raw agreement over the draw at v2: v1.2↔flash **77.6 %** (v1 79.2 %), v1.2↔Jev
**85.8 %** (83.4 %), flash↔Jev **81.8 %** (81.6 %). At confidence ≥ 0.60 on both
sides: **93.4 %** (94.7 %), **96.6 %** (96.1 %), **95.2 %** (95.7 %). The gap
between raw and confident agreement is the point: most disagreements are
low-confidence boundary calls, and the report lists every one by name with both
labels and confidences.

Gold misses at v2 (all of them):

| Arm   | Name                         | Expected   | Answered     | Confidence |
| ----- | ---------------------------- | ---------- | ------------ | ---------- |
| flash | `Carrera Sampo Mobil 800 ml` | `otomotif` | `alat-mandi` | 0.43       |
| Jev   | `Carrera Sampo Mobil 800 ml` | `otomotif` | `alat-mandi` | 0.48       |

## Probes: the endpoint only accepts decider models

19 probe calls (7 accepted, 12 rejected with HTTP 400 "Model … does not exist"),
recorded with status and resolved id in `samples/version.json.probes` and
rendered in the report. Accepted aliases: `pplx-decider-v1.2`,
`pplx-decider-flash-v1.2`, `~typesafe/jev-latest`, their pinned dates and
`~perplexity/pplx-decider-latest` (resolves to v1.2-20261016). The three pinned
ids were probed but not run as extra arms: they resolve to the same models as
the aliases above, and a duplicate arm would not add evidence. `google/gemini-3.8-flash`
and the v1.3/v2/`-latest`/router guesses are rejected — the model namespace is
the provider's, not a free choice.

## Reproduce

```sh
export OPEN_ROUTER_KEY=...               # caller's shell; the bench never reads .env
./scripts/bench.sh status                # verifies both sample sets offline
./scripts/bench.sh run --task decision --model perplexity/pplx-decider-v1.2
./scripts/bench.sh report --task decision
```

`run` refuses an existing arm without `--force`; `--force` prints a warning and
is for a deliberate redo of the same model at the same samples version.
`--dry-run` prints the plan (calls, budget, no key read) and spends nothing.
`report` reads only committed files and is byte-stable: running it twice
produces the same bytes. `status` makes no request.

## Adding a future model

Exactly one run plus one re-report:

```sh
./scripts/bench.sh run --task decision --model <provider/model>   # 541 calls at v2
./scripts/bench.sh report --task decision                          # offline
```

The run file lands at `benchmarks/decisions/runs/<model-slug>.json`; old arms
are not re-run (the one in-place migration is recorded under Invariants). A new
arm must use the committed samples **v2** (the active
store refuses a different version **or a different manifest hash**, so a
re-sealed version is refused rather than silently mixed) and is compared on the
same gold set and draw. An earlier generation belongs in
`benchmarks/decisions/superseded/v<n>/` — read-only history the report prints
marked superseded — never mixed into `runs/`; a store whose active runs are all
older is refused with that remedy, and `--dry-run` prints the blocker. If the
model id resolves to an id another committed arm already ran, the report will
show a duplicate and the store's slug rule refuses a file collision. If the
provider renames or drops an id, the run records the failure rather than
silently substituting a different model.

## Files and tests

- `groceries/scraper/scripts/bench/decision.ts` — payload builder, one-call
  client, response parser, run planner/executor. The payload is tested
  byte-identical to the production client.
- `decision-samples.ts` — draw, gold validation, manifest sealing/loading,
  probes; refuses edits that do not match the committed hashes and exposes the
  gold file's sha256 for the per-run provenance pin.
- `decision-store.ts` — run schema, totals reconciliation, append-only guard,
  samples-version guard, slug collision, read-only superseded archive with its
  manifest/gold-seal verification, and the `goldSha256`/`goldMeasured` provenance
  block reconciliation.
- `decision-report.ts` — gold accuracy + Wilson CI, cost/1,000, p50/p95,
  agreement matrices, calibration buckets/ECE, gold-miss list, selection rule.
- `decision-report-render.ts` — the pure Markdown renderer (byte-stable); split
  from the maths so neither module carries both concerns.
- Offline tests: `decision*.test.ts` under the `bench` project
  (`./scripts/test.sh bench`); fake fetch only, no key, no network.
