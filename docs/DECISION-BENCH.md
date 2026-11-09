# Decision benchmark — the measured decider selection

**Run:** 2026-11-09 · 500-name frozen draw + 60 hand-labelled gold items × 3
arms · **1,632 arm calls + 19 probe calls = 1,651 calls** · 0 failed arm calls ·
**measured spend $0.0895** on the arm calls (reproduced from the committed
`usage.cost`; the 19 probe calls are recorded but not cost-captured) of the
owner's $0.95 OpenRouter credit.

> **These numbers are samples v1 / taxonomy v0.2 evidence, kept as superseded
> history.** The committed sample is now **v2** (taxonomy **v0.3**, which resolves
> the three boundary conflicts the v1 gold set worked around). Every number in
> this document — and in the generated report — is the committed v1 measurement,
> reproduced unchanged from the run files; nothing was re-estimated and no run
> was deleted. **The three arms have not been re-run at v2 yet**: that re-run is
> a scheduled follow-up, and until it lands the report prints each arm marked
> `superseded` and says so above the table. See
> [Sample v2](#sample-v2-the-taxonomy-bump-and-what-moved).
> **Task:** the production categorization question, built from the sealed
> taxonomy (`kategoriQuestion()` — same instructions, same 48 bucket texts).
> **Evidence (committed):** [`benchmarks/decisions/samples/`](../benchmarks/decisions/samples/)
> (frozen draw, gold set, probe records) · [`benchmarks/decisions/runs/`](../benchmarks/decisions/runs/)
> (one file per arm, 544 records each) · [`report.md`](../benchmarks/decisions/report.md)
> (generated offline, never hand-edited).

## Verdict

| Question                     | Answer                                                                                                                                                                                                                                                                                                                                                                                                     | Consequence                                                                                                                                              |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Is quality similar?          | On the 60-item gold anchor: `pplx-decider-v1.2` **60/60 (100 %)**, `pplx-decider-flash-v1.2` **59/60 (98.3 %)**, Jev **59/60 (98.3 %)**. The 95 % Wilson intervals overlap (94.0–100 % vs 91.1–99.7 %), so this sample does not separate them. Confident agreement on the 500-name draw is **94.7–96.1 %**.                                                                                                | Not a measurable quality win for any arm; the cost and failure-mode differences decide.                                                                  |
| Which is cheaper?            | **flash $0.0187** per 1,000 decisions, **v1.2 $0.0373**, **Jev $0.1085**. p50 latency: Jev **445 ms**, flash **512 ms**, v1.2 **851 ms**.                                                                                                                                                                                                                                                                  | Flash is half the price of v1.2 and 5.8× cheaper than Jev.                                                                                               |
| Did flash re-earn its place? | Mostly yes on accuracy (59/60), **but the failure that got it rejected is still there**: `Kertas Hvs A4 75gr` → `tissue-towel` at **0.83** confidence. The other 58 answers were correct.                                                                                                                                                                                                                  | It is not "confidently wrong all over"; it has one known confident taxonomy edge, and the catalog holds two such stationery SKUs (about 0.1 % of names). |
| Is Jev worth 5.8× flash?     | No measured accuracy gain, but it is the fastest and its only miss was low-confidence (`Carrera Sampo Mobil` → `alat-mandi` at 0.52, expected `otomotif`). That miss is the taxonomy's own edge: `alat-mandi` names "sampo" and never excludes car shampoo, while `otomotif` names "car shampoo", so 0.52/0.30 is a tie-break, not a confident error — the same conflict that excludes car air fresheners. | Keep it as the latency alternative, not the default on cost.                                                                                             |
| Is confidence usable?        | All three arms are calibrated at the 0.10 ECE tolerance (v1.2 0.048, flash 0.067, Jev 0.038) on 60 answers.                                                                                                                                                                                                                                                                                                | A confidence floor of 0.60 is meaningful; it raises agreement to ~95 %.                                                                                  |

**Report recommendation: `perplexity/pplx-decider-flash-v1.2`.** The rule is
mechanical — the cheapest arm whose 95 % accuracy interval overlaps the best
arm's, and an arm that did not answer every gold item is not eligible at all —
and the report prints the counter-weight in the same breath: flash's
one miss is exactly the paper→tissue confusion at high confidence, so an owner
who values that edge should buy v1.2's extra accuracy for +$0.0186 per 1,000.
**This PR does not change the production default** (`pplx-decider-v1.2` remains
in `src/categorize/decision.ts`); the benchmark supplies the evidence, the
owner makes the call.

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
- **Each v1 run is 544 calls:** the 500-name draw plus the 60 gold items,
  deduplicated by catalog entry id (16 gold items are also in the v1 draw, so
  500 + 60 − 16 = 544; the v2 draw overlaps the gold set by 19, so a v2 run is
  541). Every record keeps choice, confidence, the full 48-way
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
a clear case: `Carrera Sampo Mobil` → `otomotif`, where Jev answered
`alat-mandi` at 0.52. `otomotif` names "car shampoo" exactly, which is why it
stays scored. v0.3 resolves the car-air-freshener half of that family (it now
belongs to `pewangi-ruangan`); the `sampo mobil` half is **not** resolved — no
bucket excludes it — so that label stays an edge and the miss is still printed.
The v2 gold labels are the v1 labels unchanged, which is why the v1 accuracy
numbers above are still directly comparable.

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

The three v1 run files are **kept and never rewritten**. They are evidence of a
real measurement: their numbers cannot be reproduced for v2 without spending
again, but they can be _printed_ — so the report reads each run's own sample
seal from its file header, marks the row `v1 (superseded)`, prints the draw
overlap (`494/500`), and states above the table that the v1 arms have not been
re-run at v2. Old numbers are never silently re-labelled as v2 numbers, and
`report` still refuses a superseded run scored against a different gold set.

**Re-running the three arms at v2 is the follow-up** (owner-scheduled): archive
the v1 files in the PR that measures v2, run each arm once (541 calls each,
≈ $0.03), then re-render the report. Until then `report` renders the superseded
evidence, and `run` refuses a real v2 write into a v1 store — a `--dry-run` plans
it and prints the blocker.

## Measured table

| Model                                | Resolved id                  | Calls ok | Coverage | Gold accuracy                  | Cost / 1,000 | p50    | p95      |
| ------------------------------------ | ---------------------------- | -------- | -------- | ------------------------------ | ------------ | ------ | -------- |
| `perplexity/pplx-decider-v1.2`       | `…v1.2-20261016`             | 544/544  | 100 %    | 100.0 % (60/60; CI 94.0–100 %) | $0.0373      | 851 ms | 1,398 ms |
| `perplexity/pplx-decider-flash-v1.2` | `…flash-v1.2-20261016`       | 544/544  | 100 %    | 98.3 % (59/60; CI 91.1–99.7 %) | $0.0187      | 512 ms | 595 ms   |
| `~typesafe/jev-latest`               | `typesafe/jev-1.14-20261014` | 544/544  | 100 %    | 98.3 % (59/60; CI 91.1–99.7 %) | $0.1085      | 445 ms | 519 ms   |

Raw agreement over the draw: v1.2↔flash **79.2 %**, v1.2↔Jev **83.4 %**,
flash↔Jev **81.6 %**. At confidence ≥ 0.60 on both sides: **94.7 %**, **96.1 %**,
**95.7 %**. The gap between raw and confident agreement is the point: most
disagreements are low-confidence boundary calls, and the report lists every one
by name with both labels and confidences.

Gold misses (all of them):

| Arm   | Name                         | Expected   | Answered       | Confidence |
| ----- | ---------------------------- | ---------- | -------------- | ---------- |
| flash | `Kertas Hvs A4 75gr`         | `lainnya`  | `tissue-towel` | 0.83       |
| Jev   | `Carrera Sampo Mobil 800 ml` | `otomotif` | `alat-mandi`   | 0.52       |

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
are never rewritten. A new arm must use the committed samples **v2** (the store
refuses a different version **or a different manifest hash**, so a re-sealed
version is refused rather than silently mixed) and is compared on the same gold
set and draw. A store holding only **older** runs (today: the three v1 files) is
_superseded_: a real run is refused until those files are archived
(`git rm benchmarks/decisions/runs/*.json`) and every arm is re-run at v2 —
`--dry-run` still plans it and prints that blocker. If
the model id resolves to an id another committed arm already ran, the report
will show a duplicate and the store's slug rule refuses a file collision. If
the provider renames or drops an id, the run records the failure rather than
silently substituting a different model.

## Files and tests

- `groceries/scraper/scripts/bench/decision.ts` — payload builder, one-call
  client, response parser, run planner/executor. The payload is tested
  byte-identical to the production client.
- `decision-samples.ts` — draw, gold validation, manifest sealing/loading,
  probes; refuses edits that do not match the committed hashes.
- `decision-store.ts` — run schema, totals reconciliation, append-only guard,
  samples-version guard, slug collision.
- `decision-report.ts` — gold accuracy + Wilson CI, cost/1,000, p50/p95,
  agreement matrices, calibration buckets/ECE, gold-miss list, selection rule.
- `decision-report-render.ts` — the pure Markdown renderer (byte-stable); split
  from the maths so neither module carries both concerns.
- Offline tests: `decision*.test.ts` under the `bench` project
  (`./scripts/test.sh bench`); fake fetch only, no key, no network.
