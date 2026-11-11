# Verifier shadow report

Generated offline from the frozen sample (`benchmarks/verifier/samples/`) and the committed run files (`benchmarks/verifier/runs/`) — never hand-edited. Two arms answer the same question over the same pairs: the production verifier prompt on `google/gemini-3.8-flash` (the production code path) and `perplexity/pplx-decider-v1.2` through the decisions API.

- Samples **v1** — **344** frozen pending pairs, manifest `sha256:121920cfed63b4dd6e16ea930371ead5f87b9dc6f94335556d6f316538a10171`, pairs `sha256:a4a2dcc3cb6825d75a9c3391ae67cd054ad29187ccc567242cc7fffe2f562857`, created `2026-11-09T21:30:00.000Z`, from `match_review_items` (status `pending`, snapshot 2026-11-09).
- Frozen set: **28** identity pairs (item key ≠ entry key) + **316** self-pair controls (the queue's taxonomy flags, issue #373). By reason: price_ratio 39, taxonomy 305. By match method: ai 305, embedding 12, exact 27.
- **Labels: 28 owner labels** in `labels/2026-11-11.json` (27 different, 1 same; owner, 2026-11-11), one per frozen identity pair. `match_review_items` still holds 344 pending / 0 decided rows and `review_ai_verdicts` 10 model-produced row(s): the file labels are human decisions, not DB-resolved rows.
- Runs: **2** committed, each exactly once; measured spend **$0.2050** from the providers' `usage.cost`.

> **Accuracy on the labelled identity set; agreement elsewhere.** All 28 identity pairs now have an owner label, so the arms are scored right/wrong on the identity question, with the self-pair controls scored `same` by construction. The zero-DB-label caveat still holds: `match_review_items` has 0 decided rows, so these labels come from the committed label file, not the database. The committed `production-gemini` run is prompt v1; the shipped prompt v2 was measured by the #80 probe.

## Arms

| Arm | Model | Prompt | Run file | Resolved id | Calls ok | Yes | No | Unresolved | Identity yes/no/unresolved | Self-pair yes/no/unresolved | Cost / 1,000 | p50 | p95 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `production-gemini` | `google/gemini-3.8-flash` | v1 | `runs/google-gemini-3-8-flash.json` | `google/gemini-3.8-flash` | 344/344 | 311 | 33 | 0 | 1 / 27 / 0 | 310 / 6 / 0 | $0.5916 | 2557 ms | 8171 ms |
| `decider` | `perplexity/pplx-decider-v1.2` | v1 | `runs/perplexity-pplx-decider-v1-2.json` | `perplexity/pplx-decider-v1.2-20261016` | 344/344 | 318 | 26 | 0 | 2 / 26 / 0 | 316 / 0 / 0 | $0.0043 | 686 ms | 1194 ms |

`Identity`/`Self-pair` split the frozen set by the manifest rule (same product key on both sides = a classification control, not a pair-identity question). Cost is the measured `usage.cost` divided by answered pairs, so a failed call never makes an arm look cheaper. p50/p95 cover answered calls only.

## Agreement

| Set | Pairs | Comparable | Agree | Rate (95% Wilson interval) | Missing |
| --- | --- | --- | --- | --- | --- |
| Identity pairs | 28 | 28 | 27 | 96.4% (82.3–99.4%) | 0 |
| Self-pair controls | 316 | 316 | 310 | 98.1% (95.9–99.1%) | 0 |
| All frozen pairs | 344 | 344 | 337 | 98.0% (95.9–99.0%) | 0 |

`Comparable` means at least two arms gave a yes/no verdict on the pair; a pair with a failed call, an unparseable (`unresolved`) reply, or a store with fewer than two committed arms is a missing observation (`Missing`), never a disagreement and never an agreement. `Rate` is `Agree / Comparable` and says nothing about correctness; the bracketed range is its 95% Wilson interval.

**Sample size.** The identity set is 28 pairs. 27/28 has a 95% Wilson interval of 82.3–99.4%, so read the rate as "no large disagreement on this sample", not as a precise probability. The self-pair controls are larger but trivial by construction; a pooled headline would describe the controls, not the identity question.

Cross-tab over the comparable identity pairs (rows: `production-gemini`, columns: `decider`):

| | `decider` yes | `decider` no |
| --- | --- | --- |
| `production-gemini` yes | 1 | 0 |
| `production-gemini` no | 1 | 26 |

The diagonal is agreement; the off-diagonal cells are the disagreement set. Numbers are counts of pairs, not rates.

## Accuracy

The owner labelled all 28 frozen identity pairs (27 `different`, 1 `same`) in `labels/2026-11-11.json` (owner, 2026-11-11), pinned to the pairs `sha256:a4a2dcc3cb6825d75a9c3391ae67cd054ad29187ccc567242cc7fffe2f562857`. A label answers the same question the arms were asked: `same` means the arm's `yes` is correct and its `no` is wrong; `different` means the reverse. Self-pair controls carry the same product key on both sides, so their label is `same` by construction; they are still scored, because the production prompt's price anchoring shows up there as wrong `no`s.

Owner's label note: Owner reviewed all 28 identity pairs and agreed with the manager draft; p330 is different because astro did not capture the item's size/pack (tracked separately).

| Arm | Prompt | Identity | Self-pair controls | All labelled pairs | Unresolved |
| --- | --- | --- | --- | --- | --- |
| `production-gemini` | v1 | 28/28 (100.0%) | 310/316 (98.1%) | 338/344 (98.3%) | 0 |
| `decider` | v1 | 27/28 (96.4%) | 316/316 (100.0%) | 343/344 (99.7%) | 0 |

`Correct/Scored` counts pairs the arm answered yes/no. A failed call or an unparseable (`unresolved`) reply is `Unresolved` — no answer, never scored as wrong, so a broken batch cannot move an accuracy rate. The percentage is **correctness**, not agreement.

**The identity rates are not a ranking.** The identity set is 28 pairs: 28/28 (100.0%) has a 95% Wilson interval of 87.9%–100.0% and 27/28 (96.4%) one of 82.3%–99.4%. The totals differ on the self-pair controls, where the committed arm is prompt v1. A one-pair difference does not rank the arms.

**The committed `production-gemini` run is prompt v1** (`sha256:9ce5ddc4242fc941185c2e4dbe262d5d0ee69d7b5e94f19bd52b7f711b17f235`); production ships prompt v2 (`sha256:01274416be4f0f03241df30a4cec72290297750f34c1001d5c691e908fb5baae`). The committed run predates the prompt it is meant to represent; the #80 probe measured the instruction that became the shipped prompt.

The #80 probe measured the v2 price-instruction variant, not a shadow run: its `price-instructed` variant is byte-identical to the shipped v2 template and is scored against the same labels here.

| Arm | Prompt | Identity | Self-pair controls | All labelled pairs | Unresolved |
| --- | --- | --- | --- | --- | --- |
| `production-gemini` | **v2** (`price-instructed`, #80 probe) | 28/28 (100.0%) | 31/31 (100.0%) | 59/59 (100.0%) | 0 |

Probe `probes/2026-11-09-price-anchoring.json`, measured 2026-11-09T15:01:59.757Z against `google/gemini-3.8-flash` (resolved `google/gemini-3.8-flash`): 59 of the 344 frozen pairs (all 28 identity pairs + 31 controls). It is a subset, so its row is not a full-arm rate. It re-ran 6 of the committed run's misses and answered every one correctly; the other 285 frozen pairs were not re-measured, so this is a subset fix, not a full-arm total.

### Misses (7)

| Arm | Pair | Set | Label | Answered | Owner note |
| --- | --- | --- | --- | --- | --- |
| `production-gemini` | p047 · Cap Kaki Tiga Larutan Penyegar Leci Kaleng 320 ml (Rp 6.500) — alfamart ↔ Cap Kaki Tiga Larutan Penyegar Leci Kaleng 320 ml (Rp 20.900) — alfamart | self-pair control | same | no | — |
| `production-gemini` | p206 · Rhino Stiker Doodle DIY Mainan Anak Assorted (Rp 39.900) — alfamart ↔ Rhino Stiker Doodle DIY Mainan Anak Assorted (Rp 126.000) — alfamart | self-pair control | same | no | — |
| `production-gemini` | p286 · vidoran Xmart 1+ Susu Pertumbuhan Anak 1-3 Tahun Madu 125 g (Rp 10.400) — alfamart ↔ vidoran Xmart 1+ Susu Pertumbuhan Anak 1-3 Tahun Madu 125 g (Rp 45.900) — alfamart | self-pair control | same | no | — |
| `production-gemini` | p327 · Indomie Mi Instan Goreng Jumbo 129 g (Rp 127.000) — alfamart ↔ Indomie Mi Instan Goreng Jumbo 129 g (Rp 4.400) — alfamart | self-pair control | same | no | — |
| `production-gemini` | p329 · ABC Minuman Kopi Susu 180 ml (Rp 127.000) — alfamart ↔ ABC Minuman Kopi Susu 180 ml (Rp 3.500) — alfamart | self-pair control | same | no | — |
| `production-gemini` | p333 · Shinzu'i Skin Lightening Sabun Mandi Batang Matsu 80 g (Rp 59.000) — alfamart ↔ Shinzu'i Skin Lightening Sabun Mandi Batang Matsu 80 g (Rp 6.000) — alfamart | self-pair control | same | no | — |
| `decider` | p330 · Fitmee Beras Porang (Rp 62.700) — astro ↔ Fitmee Beras Porang (Rp 206.100) — astro | identity | different | yes | item size not captured, entry 1 kg, 3.3x same-store price gap; different pack. Owner note: name alone would be same — suspect astro unit/pack extraction missing. |

A miss is a yes/no answer against the label; unresolved pairs are not listed. The self-pair misses are the v1 price-anchoring signal (identical names, units and product keys; only the price differs), not identity disagreements.

## Disagreements (1 identity · 6 self-pair control)

### Identity pairs — the shadow result

| # | Pair (item ↔ entry) | Set | Reason | Method | production-gemini | decider |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | Fitmee Beras Porang (Rp 62.700, unit not captured) — astro ↔ Fitmee Beras Porang (Rp 206.100, 1kg) — astro | identity | price_ratio | exact | no | yes |

### Self-pair controls — a price-anchoring signal, not a verdict

These rows carry the SAME product key (and the same name) on both sides, so the answer is "same" by construction; production flags them because the category answer was uncertain, not because the pair is ambiguous. A split here means the arm that says "different" is reacting to the store names or the prices the production prompt includes, since the decider question carries neither.

| # | Pair (item ↔ entry) | Set | Reason | Method | production-gemini | decider |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | Cap Kaki Tiga Larutan Penyegar Leci Kaleng 320 ml (Rp 6.500, unit not captured) — alfamart ↔ Cap Kaki Tiga Larutan Penyegar Leci Kaleng 320 ml (Rp 20.900, unit not captured) — alfamart | self-pair control | price_ratio | exact | no | yes |
| 2 | Rhino Stiker Doodle DIY Mainan Anak Assorted (Rp 39.900, unit not captured) — alfamart ↔ Rhino Stiker Doodle DIY Mainan Anak Assorted (Rp 126.000, unit not captured) — alfamart | self-pair control | price_ratio | exact | no | yes |
| 3 | vidoran Xmart 1+ Susu Pertumbuhan Anak 1-3 Tahun Madu 125 g (Rp 10.400, unit not captured) — alfamart ↔ vidoran Xmart 1+ Susu Pertumbuhan Anak 1-3 Tahun Madu 125 g (Rp 45.900, unit not captured) — alfamart | self-pair control | price_ratio | exact | no | yes |
| 4 | Indomie Mi Instan Goreng Jumbo 129 g (Rp 127.000, unit not captured) — alfamart ↔ Indomie Mi Instan Goreng Jumbo 129 g (Rp 4.400, unit not captured) — alfamart | self-pair control | price_ratio | exact | no | yes |
| 5 | ABC Minuman Kopi Susu 180 ml (Rp 127.000, unit not captured) — alfamart ↔ ABC Minuman Kopi Susu 180 ml (Rp 3.500, unit not captured) — alfamart | self-pair control | price_ratio | exact | no | yes |
| 6 | Shinzu'i Skin Lightening Sabun Mandi Batang Matsu 80 g (Rp 59.000, unit not captured) — alfamart ↔ Shinzu'i Skin Lightening Sabun Mandi Batang Matsu 80 g (Rp 6.000, unit not captured) — alfamart | self-pair control | price_ratio | exact | no | yes |

In all 6 split(s) the "no" comes from `production-gemini` — the only arm whose prompt includes prices and stores. The names, units and product keys are identical, so the price is the only differing input. Read these as a price-anchoring signal in the production prompt, not as identity disagreements.

## Cost and latency

| Arm | Measured cost | Cost / 1,000 pairs | Cost / 1,000 identity pairs | p50 | p95 | max |
| --- | --- | --- | --- | --- | --- | --- |
| `production-gemini` | $0.2035 | $0.5916 | $0.6210 | 2557 ms | 8171 ms | 19112 ms |
| `decider` | $0.0015 | $0.0043 | $0.0043 | 686 ms | 1194 ms | 1812 ms |

## Recommendation

**Keep `production-gemini` on prompt v2 (owner decision, #88). The labelled identity rates are 28/28 (100.0%) for the production arm and 27/28 (96.4%) for the decider; the production arm has the higher labelled identity rate on this sample.**

- decider costs $0.0043 per 1,000 answered pairs; production-gemini costs $0.5916 (138.9x). Cost is not the deciding evidence here.
- production-gemini (google/gemini-3.8-flash) answered 344/344 pairs (100.0%): yes 311, no 33, unresolved 0.
- decider (perplexity/pplx-decider-v1.2) answered 344/344 pairs (100.0%): yes 318, no 26, unresolved 0.
- The owner labelled all 28 frozen identity pairs (27 different, 1 same) in `labels/2026-11-11.json` (owner, 2026-11-11). These are committed owner labels, not `match_review_items` rows: the table still holds 0 decided rows, so the zero-DB-label caveat stands.
- Scored yes=same / no=different: `production-gemini` (prompt v1) is 28/28 identity, 310/316 self-pair controls and 338/344 total; `decider` is 27/28 identity, 316/316 controls and 343/344 total.
- `production-gemini` misses: 0 identity, 6 self-pair control(s) (p047, p206, p286, p327, p329, p333).
- `decider` misses: 1 identity (p330), 0 self-pair control(s).
- The committed `production-gemini` run is prompt v1 (`sha256:9ce5ddc4242fc941185c2e4dbe262d5d0ee69d7b5e94f19bd52b7f711b17f235`), not the shipped prompt v2 (`sha256:01274416be4f0f03241df30a4cec72290297750f34c1001d5c691e908fb5baae`). The #80 probe measured the v2 price-instruction variant, not this run: over its 59 labelled pairs it scored 59/59 (identity 28/28, controls 31/31). The probe re-ran 6 of the committed run's misses and answered every one correctly; the other 285 frozen pairs were not re-measured, so this is a subset fix, not a full-arm total.
- Decision: keep `production-gemini` on prompt v2. The labelled identity rates are 28/28 (100.0%) for the incumbent and 27/28 (96.4%) for the decider; the production arm leads the labelled identity rate on this sample. The decider is cheaper, but cost is not the deciding evidence: the production arm holds the asymmetric risk (a false yes creates a wrong link).
- The identity set is 28 pairs: 28/28 (100.0%) has a 95% Wilson interval of 87.9%–100.0% and 27/28 (96.4%) one of 82.3%–99.4%. A one-pair difference does not rank the arms. The totals differ on the self-pair controls, where the measured arm is prompt v1 and the shipped prompt is v2. That is why the revisit trigger is a larger labelled identity sample, not a switch.

### Revisit triggers

- When the astro missing-size fix (#108) lands: re-check the identity miss(es) p330 with the size/pack captured. p330 was labelled `different` because astro did not capture the item's size, not because the products are visibly different.
- When a larger labelled identity sample exists: 28 labelled pairs cannot rank a one-pair difference (the intervals overlap); label a new frozen version before claiming a ranking. This is the revisit trigger the owner named for #88.
- If a later production prompt ships (v3+): re-run both arms and re-score; a run at an earlier prompt is not evidence for a later prompt.
- If the decider beats the production arm on the identity set of a larger labelled sample: revisit the decision, not the total-pair arithmetic.

## Question-shape probe

Live probe `decider-question` on 2026-11-09T14:18:07.238Z against `perplexity/pplx-decider-v1.2` (resolved `perplexity/pplx-decider-v1.2-20261016`) — 3 call(s), measured cost $0.000008.

| Question type sent | HTTP | Accepted | Provider message |
| --- | --- | --- | --- |
| `single_choice` | 400 | no | [ { "code": "invalid_union", "errors": [], "note": "No matching discriminator", "discriminator": "type", "options": [ "noul", "choice", "score", "box" ], "path": [ "questions", "verdict", "type" ], "message": "Invalid discriminator value. Expected 'noul' \| 'choice' \| 'score' \| 'box'" } ] |
| `choice` | 200 | yes | — |
| `choice` | 200 | yes | — |

The decisions API accepts `choice` for one-of-two questions; `single_choice` is not a valid discriminator value (the error names the accepted set). The decider arm therefore sends `choice` with exactly the two criteria below — a single-choice question in the wire's own vocabulary.

The two criteria the committed decider run was measured against (`bench.verifier.sama_question`, `sha256:e8d3a2227ca954edc48f265b81f07fc7ae91544eca6f23ae9238e24b0cd64751`, recorded in the run header):

| Slug | Criterion |
| --- | --- |
| `sama` | Same brand, same variant, and the same (or very close) size. OCR spelling typos do not make products different. |
| `beda` | Different brand, different variant, or a clearly different size (e.g. 85 g vs 250 g). Different pack sizes are different even when the per-unit price is similar. |

## Frozen sample

Read-only from D1 `match_review_items`; every row in `benchmarks/verifier/samples/pairs.json` is the contract pair verbatim plus the review columns. The query is the snapshot's provenance and is recorded in `samples/version.json` too:

```sql
SELECT id, item_product_key, entry_product_key, pair_data, reason, match_method, confidence, run_started_at, first_flagged_at, last_flagged_at, flag_count FROM match_review_items WHERE status = 'pending' ORDER BY last_flagged_at DESC, id ASC;
SELECT COUNT(*) AS decided FROM match_review_items WHERE status <> 'pending';
SELECT COUNT(*) AS ai_verdicts FROM review_ai_verdicts
```

The pairs file is frozen by SHA-256; every run verifies the committed pairs before the first paid call, and the report refuses a run whose sample manifest or pair split differs.
