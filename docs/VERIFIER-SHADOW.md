# Verifier shadow — gemini-3.8-flash vs pplx-decider-v1.2

**Run:** 2026-11-09 · 344 frozen pending review pairs × 2 arms (**688 calls, 0
failed**) + a 3-call question-shape probe · **measured spend $0.2050** from the
providers' `usage.cost` · issue **#77**.
**Labels:** 2026-11-11 · the owner labelled all **28 identity pairs** (27
`different`, 1 `same`) · issue **#88** (the decision PR for this question).

> **Accuracy on the labelled identity set; agreement beyond it.** The committed
> owner labels let the report score both arms right/wrong on the 28 identity
> pairs (and on the self-pair controls, labelled `same` by construction).
> `match_review_items` still has **zero decided rows**, so these are committed
> human labels, not DB labels; the wider queue remains an agreement measurement.
> **Decision: keep production-gemini, now on prompt v2** — see
> [Accuracy against the owner labels](#accuracy-against-the-owner-labels) and
> [Decision](#decision-keep-production-gemini-v2).
> **Evidence (committed):**
> [`benchmarks/verifier/samples/`](../benchmarks/verifier/samples/) (the frozen
> queue + manifest with the exact D1 query) ·
> [`benchmarks/verifier/labels/`](../benchmarks/verifier/labels/) (the owner's 28
> identity-pair verdicts, pinned to the sample) ·
> [`benchmarks/verifier/runs/`](../benchmarks/verifier/runs/) (one run per arm,
> every raw response, verdict, latency, tokens and cost) ·
> [`benchmarks/verifier/probes/`](../benchmarks/verifier/probes/) (the
> `single_choice` rejection and the price-anchoring probe, raw) ·
> [`report.md`](../benchmarks/verifier/report.md) (generated offline, never
> hand-edited).

## What the queue actually holds

The issue described the verifier band as taxonomy flags; the frozen snapshot
splits it in two, and the split matters for how the result must be read:

| Set                                       | Pairs   | Reason                       | Match method           | Is it a pair-identity question?                                                               |
| ----------------------------------------- | ------- | ---------------------------- | ---------------------- | --------------------------------------------------------------------------------------------- |
| Identity pairs (item key ≠ entry key)     | **28**  | price_ratio 28               | exact 16, embedding 12 | **yes** — the shadow result                                                                   |
| Self-pair controls (item key = entry key) | **316** | taxonomy 305, price_ratio 11 | ai 305, exact 11       | **no** — same product by construction; production flagged the _category_ answer, not the pair |

The two arms answer the same question on all 344 rows, so the self-pairs are a
free **price-anchoring control**: the product key, name and unit are identical,
and the decider question shows no price at all. A split there cannot be an
identity disagreement — only the production prompt's price/store lines differ.

## The two arms

- **`production-gemini`** — replays the **production code path**, not a copy:
  the prompt is `buildVerifyPrompt()` imported from `src/ocr/verify.ts`, the
  reply is parsed by the exported `parseVerifyAnswer()`, and the call goes
  through the production OpenRouter client with `temperature 0` / `seed 42`
  (`deterministicConfig()`), **one attempt per pair** (`retries: 0`). The run
  header records the prompt template's identity — `id`, `sha256` and the
  resolving `version`, imported from the production constants beside the
  template rather than re-derived here — so a production prompt edit makes the
  stored run visibly stale. The same constants are what the run report emits as
  `ai.verifierPrompt` (pipeline #83), so a shadow run and a live night name the
  same prompt version + hash. The version is part of the file, not a label
  resolved from the hash at read time (pipeline #93): the store refuses a header
  whose version disagrees with the registry's version for that `(arm, hash)`, so
  a run cannot be relabelled between two known identities, and runs written
  before the field existed are backfilled from the registry on read.
- **`decider`** — `perplexity/pplx-decider-v1.2` through OpenRouter's alpha
  **decisions** endpoint: `state` = the two product names (brand and unit folded
  in only when the name does not already contain them), one question with two
  criteria, `sama` (same product, same variant, same pack size) and `beda`
  (different product, variant or pack size). The criteria quote the production
  verifier's rules; the decider never sees prices or stores.
- **Question shape.** The decisions API rejects `single_choice` with HTTP 400
  (`invalid_union`; accepted discriminators `noul | choice | score | box`), so
  the arm sends `choice` with exactly the two criteria. The probe is committed
  raw: [`probes/2026-11-09-decider-question.json`](../benchmarks/verifier/probes/2026-11-09-decider-question.json),
  3 calls, $0.000008.

A verdict is `yes` when the model says the same product, `no` when it says
different, and `unresolved` when the reply is unparseable (a paid reply, not a
failed call). Failed calls are recorded with their failure code and are never
counted as a verdict.

## Measured

| Arm                 | Model (resolved)                        | Calls ok | Yes | No  | Unresolved | Identity yes/no | Self-pair yes/no | Cost        | Cost / 1,000 pairs | p50     | p95     |
| ------------------- | --------------------------------------- | -------- | --- | --- | ---------- | --------------- | ---------------- | ----------- | ------------------ | ------- | ------- |
| `production-gemini` | `google/gemini-3.8-flash`               | 344/344  | 311 | 33  | 0          | 1 / 27          | 310 / 6          | **$0.2035** | $0.5916            | 2557 ms | 8171 ms |
| `decider`           | `perplexity/pplx-decider-v1.2-20261016` | 344/344  | 318 | 26  | 0          | 2 / 26          | 316 / 0          | **$0.0015** | $0.0043            | 686 ms  | 1194 ms |

Total measured spend **$0.204974** across the two arms; including the 3-call
probe ($0.000008) the task spent **$0.204982**. The decider is **138.9× cheaper**
and ~3.7× faster at p50.

**Spend gate.** The run measures its first 10 priced calls before committing the
arm: gemini's first 10 cost $0.005380 → **$0.000538/call**, projected $0.1851 for
344; the decider's first 10 cost $0.000042 → **$0.0000042/call**, projected
$0.0014. Both projections plus the $0.2035 already committed stayed under the
$0.60 limit, so the run continued (final actual: $0.2035 and $0.0015). The
`--budget-usd` gate aborts with no run file if the projection trips, and
`--max-calls` cannot truncate the frozen 344-call plan: a cap below it is refused
before any call, so a run always covers every frozen pair. Call budget: 344
gemini + 344 decider (one per frozen pair) + the 3-call probe = 691 calls; the
bench's only ceiling is the plan — the production verifier's own
`RUMAQ_VERIFIER_MAX_CALLS` (400) does not apply to this harness.

## Agreement

| Set                | Pairs | Comparable | Agree | Rate                             |
| ------------------ | ----- | ---------- | ----- | -------------------------------- |
| Identity pairs     | 28    | 28         | 27    | **96.4 %** (95 % CI 82.3–99.4 %) |
| Self-pair controls | 316   | 316        | 310   | **98.1 %** (95.9–99.1 %)         |
| All frozen pairs   | 344   | 344        | 337   | 98.0 % (95.9–99.0 %)             |

Cross-tab on the identity pairs (rows `production-gemini`, columns `decider`):

|                | decider yes | decider no |
| -------------- | ----------- | ---------- |
| **gemini yes** | 1           | 0          |
| **gemini no**  | **1**       | 26         |

So 26 pairs were called different by both arms, one same by both, and exactly
one is split. The 26 agreed-no rows are what the queue mostly is: the same
normalised name (or a near match) at a 3.1–33.9× effective-unit-price gap (25 of
the 26 are 3.1–7.6×) — the kind of pack-size or price-data mismatch the matcher
could not resolve, which both models catch.

## Accuracy against the owner labels

On 2026-11-11 the owner labelled all **28 identity pairs** in
[`labels/2026-11-11.json`](../benchmarks/verifier/labels/2026-11-11.json): **27
`different`, 1 `same`** (p331 — same product and size, keys differing only by the
`100gr` vs `100g` spelling). The file is pinned to the frozen pairs
(`sha256:a4a2dcc3…`, the `pairs.json` bytes; `version.json`'s manifest hash is
also accepted); the report refuses a label file that pins other bytes,
names an unknown pair, or leaves an identity pair out. `match_review_items` still
holds **0 decided rows**, so these are committed owner labels, not DB labels.

A label answers the same question the arms were asked: `same` means the arm's
`yes` is correct, `different` means its `no` is. Self-pair controls are labelled
`same` by construction (identical product key on both sides), so they are scored
too — that is where v1's price anchoring becomes an error count.

| Arm                 | Prompt | Identity  | Self-pair controls | All labelled | Misses                                          |
| ------------------- | ------ | --------- | ------------------ | ------------ | ----------------------------------------------- |
| `production-gemini` | v1     | **28/28** | 310/316            | 338/344      | 6 self-pair: p047, p206, p286, p327, p329, p333 |
| `decider`           | v1     | **27/28** | 316/316            | 343/344      | 1 identity: p330                                |

Read the one-pair identity gap as "no measured difference", not a ranking:
28/28 has a 95 % Wilson interval of 87.9–100 % and 27/28 one of 82.3–99.4 %.
The decider's higher total is arithmetic from the six v1 self-pair errors, not
from better identity judgement.

**The committed gemini run is prompt v1** (`sha256:9ce5ddc4…`), the pre-#80
prompt. Production ships **v2** (`sha256:01274416…`), which adds the price
instruction. v2 was measured by the #80 probe, not by a shadow run: its
`price-instructed` variant is byte-identical to the shipped v2 template and,
scored against the same labels on its 59-pair selection, answers **59/59**
correctly — **28/28 identity, 31/31 controls** — including all six pairs the v1
run missed. Full probe result:
[VERIFIER-PRICE-ANCHORING.md](VERIFIER-PRICE-ANCHORING.md).

The one identity miss is **p330** (_Fitmee Beras Porang_, astro): the owner
labelled it `different` because astro did not capture the item's size/pack (entry
`1 kg`, item unit missing, 3.3× same-store price gap), not because the products
are visibly different. That extraction gap is tracked separately as #108.

## The disagreement list — the labelled set

### Identity pairs (1)

| Pair                                                                                                                                               | Why it splits                                                                                                                                                                                                                                                                                                                                 |
| -------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Fitmee Beras Porang** (astro) — `Rp 62.700`, unit not captured ↔ **Fitmee Beras Porang** (astro) — `Rp 206.100`, `1kg`, exact match, price_ratio | The names are identical and the store is the same; the item price is 3.29× lower and its unit is missing. Gemini says **no** (reads the unit gap and the price as a different pack), the decider says **yes** (identical names). The owner labelled it **`different`** (#108: astro's missing size/pack), so gemini's answer is correct here. |

That is the entire identity disagreement set, and it is now labelled. The wider
agreement numbers above are still agreement, not accuracy: they cover the whole
344-pair queue, which remains unlabelled.

### Self-pair controls (6) — the price-anchoring finding

Six identical-key, identical-name, identical-unit pairs are called **different**
by gemini and **same** by the decider: Cap Kaki Tiga (3.2× price gap), Rhino
Stiker (3.2×), vidoran Xmart (4.4×), Indomie Goreng Jumbo (**28.9×**), ABC Kopi
Susu (**36.3×**), Shinzu'i Sabun (9.8×). The other 310 controls are `yes/yes`.

The association is directional, not a threshold: 305 of the 316 controls have
effectively equal prices on both sides and **all 305 are `yes/yes`**; the 11
controls with a real price gap hold **every** split, but 5 of those 11 are still
`yes/yes` (gaps 3.1–4.4×) while the 6 splits span 3.0–36.3×. So a price gap is
necessary for the production arm's `no` on a control, but not sufficient — the
prompt weighs more than the price line, even if that line can clearly dominate.

Because these rows are the same product **by construction**, the production
arm's `no` is wrong on all six — and price is the only input it sees that the
decider does not. The production prompt prints price and store lines; the
control suggests that line can dominate identity when the price is bad. The
practical follow-up is a prompt change (drop the price, or tell the verifier that
prices are unreliable and only pack size/brand decide identity), then re-run
these 6 rows as a ~$0.0036 regression. That is a production-prompt change and
therefore out of this PR's scope; this run only supplies the evidence.

**Follow-up (issue #80, done):** the price-anchoring probe measured both fixes
over 59 frozen pairs (11 gapped controls + 28 identity pairs + 20 equal-price
controls, 177 calls, $0.130414). Both the instruction and removing the price
data turned every gapped NO into YES with no equal-price regression; the
instruction — now the production prompt (v2) — left all identity verdicts
unchanged, while stripping the data flipped two of them (single calls on a
best-effort seed; the probe's limits are stated in that document). Full result:
[docs/VERIFIER-PRICE-ANCHORING.md](VERIFIER-PRICE-ANCHORING.md). **This shadow
run is prompt v1**; the bench store keeps it as a known historical prompt
identity, and its numbers are unchanged.

## Decision: keep production-gemini v2

**Keep `google/gemini-3.8-flash` with prompt v2 as the production verifier.**
The owner made this decision for #88 after labelling the 28 identity pairs:

- **The only signal-bearing set favours the incumbent.** On the 28 identity
  pairs gemini is **28/28** and the decider **27/28**. The decider's higher
  total (343/344 vs 338/344) is arithmetic from six self-pair controls where the
  committed v1 prompt answered `no` to identical products; v2 fixes exactly
  those errors (the #80 probe answered all six correctly, 59/59 overall).
- **The one-pair identity gap is not a ranking.** 28/28 has a 95 % Wilson
  interval of 87.9–100 % and 27/28 one of 82.3–99.4 %; the two overlap. A switch
  would trade a measured identity behaviour for an unmeasured one.
- **The incumbent keeps the safer error.** A false `yes` creates a wrong
  cross-store link; the decider's only identity miss is exactly that kind of
  error (p330, where astro's missing size/pack made two different packs look
  same).
- **Cost is not the deciding evidence.** The decider is 138.9× cheaper, but it
  buys no measured identity quality. It stays a viable candidate for a later
  revisit, not a switch on this sample.

The report renders this as the `keep` recommendation with the label-derived
reasons and the revisit triggers. `./scripts/bench.sh report --task verifier`
reproduces it offline (`--labels <file>` scores a different label file; the
default is the newest under `benchmarks/verifier/labels/`).

### Revisit triggers

- **After #108 (astro missing size) lands.** Re-check p330 and the identity set
  once astro captures the item's size/pack; the label itself is not expected to
  change, but the question it tests does.
- **With a larger labelled identity sample.** The 28-pair set cannot rank a
  one-pair difference (the intervals overlap). Label a new frozen version before
  claiming a ranking — this is the owner's named trigger for #88.
- **If a later production prompt ships (v3+).** Re-run both arms and re-score; a
  v1 run is not evidence for a later prompt.
- **If the decider beats the production arm on the identity set of a larger
  labelled sample.** Revisit the decision, not the total-pair arithmetic.

## What this does not say

- It does not measure accuracy on the wider queue: the 28 identity pairs are
  labelled, but `match_review_items` still has 0 decided rows and the other 316
  pairs are self-pair controls. Agreement on the whole sample is still agreement.
- It does not generalise from the self-pair controls to the production question.
  The controls are trivially "same" by construction; their value is the
  price-anchoring signal and the v1 miss list, not an accuracy rate for identity.
- It does not compare providers. The decider was served by Perplexity and Makora
  across the run; each record keeps its own `provider` and `resolvedModel`.
- It does not pin v2's identity accuracy beyond the #80 probe's 59-pair
  selection. v2 has not been run over the full 344-pair queue; the probe is
  strong evidence for the instruction and a subset measurement, not a full-arm
  replay.
- The 28-pair accuracy set is small: 28/28 has a 95 % Wilson interval of
  87.9–100 %, printed beside the count in
  [`report.md`](../benchmarks/verifier/report.md). Treat the one-pair gap as
  "no measured difference", not as a precise ranking.

## Reproduce

```bash
# OPEN_ROUTER_KEY must be in the environment; never echo it or commit it.
export OPEN_ROUTER_KEY=...   # from your own secret store
./scripts/bench.sh run --task verifier --arm production-gemini \
  --model google/gemini-3.8-flash
./scripts/bench.sh run --task verifier --arm decider \
  --model perplexity/pplx-decider-v1.2

./scripts/bench.sh report --task verifier   # offline, no key
./scripts/bench.sh report --task verifier --labels <file>
                                            # score another committed label file
./scripts/bench.sh status                   # sample integrity + run inventory
./scripts/test.sh bench                     # offline tests, fake clients only
```

`status` prints the frozen sample, the DB decided-row counts, the committed
owner label file, the probes and runs, and whether `report.md` is stale against
the run and label files. Both
arms were run once; a second run needs `--force`, which warns on stderr. The
report loads the owner labels by default from the newest
`benchmarks/verifier/labels/*.json`; a file that pins other sample bytes, names an
unknown pair or leaves an identity pair unlabelled is refused (exit 1) instead of
being scored.
