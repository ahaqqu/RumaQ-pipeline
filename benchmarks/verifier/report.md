# Verifier shadow report

Generated offline from the frozen sample (`benchmarks/verifier/samples/`) and the committed run files (`benchmarks/verifier/runs/`) — never hand-edited. Two arms answer the same question over the same pairs: the production verifier prompt on `google/gemini-3.8-flash` (the production code path) and `perplexity/pplx-decider-v1.2` through the decisions API.

- Samples **v1** — **344** frozen pending pairs, manifest `sha256:121920cfed63b4dd6e16ea930371ead5f87b9dc6f94335556d6f316538a10171`, created `2026-11-09T21:30:00.000Z`, from `match_review_items` (status `pending`, snapshot 2026-11-09).
- Frozen set: **28** identity pairs (item key ≠ entry key) + **316** self-pair controls (the queue's taxonomy flags, issue #373). By reason: price_ratio 39, taxonomy 305. By match method: ai 305, embedding 12, exact 27.
- **Labels: 0 decided rows.** `match_review_items` holds 344 pending / 0 decided; `review_ai_verdicts` holds 10 model-produced row(s), which are not labels either.
- Runs: **2** committed, each exactly once; measured spend **$0.2050** from the providers' `usage.cost`.

> **Agreement, not accuracy.** There are zero resolved pairs to serve as ground truth, so this report measures where the two models AGREE, not which one is right. A pair both arms call "yes" can still be a wrong cross-store link; a pair they split on is an unknown. The disagreement list below is the batch a human should adjudicate first — adjudicating it creates the first labels this task has ever had.

## Arms

| Arm | Model | Run file | Resolved id | Calls ok | Yes | No | Unresolved | Identity yes/no/unresolved | Self-pair yes/no/unresolved | Cost / 1,000 | p50 | p95 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `production-gemini` | `google/gemini-3.8-flash` | `runs/google-gemini-3-8-flash.json` | `google/gemini-3.8-flash` | 344/344 | 311 | 33 | 0 | 1 / 27 / 0 | 310 / 6 / 0 | $0.5916 | 2557 ms | 8171 ms |
| `decider` | `perplexity/pplx-decider-v1.2` | `runs/perplexity-pplx-decider-v1-2.json` | `perplexity/pplx-decider-v1.2-20261016` | 344/344 | 318 | 26 | 0 | 2 / 26 / 0 | 316 / 0 / 0 | $0.0043 | 686 ms | 1194 ms |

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

**Needs labels first. The arms disagree on 1 of 28 comparable identity pairs; without a human verdict on those, neither "switch" nor "keep" is evidence-based.**

- decider costs $0.0043 per 1,000 answered pairs; production-gemini costs $0.5916 (138.9x). Cost is not the deciding evidence here.
- production-gemini (google/gemini-3.8-flash) answered 344/344 pairs (100.0%): yes 311, no 33, unresolved 0.
- decider (perplexity/pplx-decider-v1.2) answered 344/344 pairs (100.0%): yes 318, no 26, unresolved 0.
- On the 28 identity pairs the arms are comparable on 28, agree on 27 (96.4%).
- The identity set is small: 27/28 has a 95% Wilson interval of 82.3–99.4%, so this sample bounds the disagreement; it does not pin an agreement rate. Treat it as "no large disagreement", not as a precise number.
- On the 316 self-pair controls (identical product key on both sides) they agree on 310/316 (98.1%).
- This report has ZERO human labels: match_review_items holds 0 decided rows and review_ai_verdicts holds only model-produced rows. Agreement between the arms is not accuracy, and a pair both arms call "yes" can still be wrong.
- 1 identity pair(s) disagree. That set — not the agreed majority — is the only evidence that can separate the arms, and settling it needs a human verdict per pair.

## What would settle the disagreement set

The first label batch is the 1 identity pair(s) in the table above. Each needs one human verdict — same product or not — with the brochure evidence the review card already links. At an assumed 1–2 minutes per pair that is 1–2 minutes of human review and **$0.00 of model spend**: a label is a human decision, not a call.

Once those pairs are labelled, both arms can be scored for ACCURACY on that batch — the first real benchmark this task has had — and the report can then say whether a switch changes right/wrong outcomes, not just agreement. A wider accuracy claim needs a labelled sample larger than the disagreement set; at the measured cost a 1,000-pair labelled sample would cost $0.5959 per full two-arm re-run.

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
