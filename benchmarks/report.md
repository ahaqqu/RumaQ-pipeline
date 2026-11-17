# Model benchmark report

Derived offline from the committed run files in `benchmarks/runs/**` — never hand-edited. `report` makes no model call. Agreement between models is a consistency signal, not truth: there are no human labels here.

- Samples: **v1** — 10 vision pages, 82 embedding items (26 hard), 2,032 canonical entries.
- Runs: **15 vision**, **5 embedding** (samples v1).

## Vision

| Model | Run file | Reasoning | Calls ok | Valid rows | Rejects | Banner rows | Invalid JSON | Cost / page | Cost / 1,000 rows | p50 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `bytedance-seed/seed-1.6-flash` | vision/bytedance-seed-seed-1-6-flash.json | default | 10/10 | 140 | 22 | 9 | 0 | $0.001375 | $0.098220 | 15291 ms |
| `google/gemini-2.5-flash-lite` | vision/google-gemini-2-5-flash-lite.json | default | 10/10 | 105 | 91 | 8 | 0 | $0.000828 | $0.078896 | 6365 ms |
| `google/gemini-2.5-flash` | vision/google-gemini-2-5-flash.json | default | 10/10 | 117 | 63 | 9 | 0 | $0.005025 | $0.429457 | 9856 ms |
| `google/gemini-3.1-flash-lite` | vision/google-gemini-3-1-flash-lite.json | default | 10/10 | 145 | 4 | 2 | 0 | $0.002792 | $0.192529 | 11691 ms |
| `google/gemini-3.5-flash-lite` | vision/google-gemini-3-5-flash-lite.json | default | 10/10 | 142 | 29 | 12 | 0 | $0.005328 | $0.375213 | 6429 ms |
| `google/gemini-3.6-flash` | vision/google-gemini-3-6-flash.json | default | 10/10 | 140 | 21 | 12 | 0 | $0.024343 | $1.738773 | 41523 ms |
| `google/gemini-3.8-flash` | vision/google-gemini-3-8-flash-reasoning-low.json | low | 10/10 | 140 | 23 | 12 | 0 | $0.007710 | $0.550693 | 11080 ms |
| `google/gemini-3.8-flash` | vision/google-gemini-3-8-flash-reasoning-medium.json | medium | 10/10 | 140 | 8 | 8 | 0 | $0.020611 | $1.472229 | 27760 ms |
| `google/gemini-3.8-flash` | vision/google-gemini-3-8-flash.json | default | 10/10 | 140 | 8 | 8 | 0 | $0.020345 | $1.453211 | 27244 ms |
| `inclusionai/ling-3.0-flash-vl` | vision/inclusionai-ling-3-0-flash-vl-reasoning-off.json | off | 9/10 | 119 | 25 | 8 | 0 | $0.002603 | $0.196896 | 32963 ms |
| `inclusionai/ling-3.0-flash-vl` | vision/inclusionai-ling-3-0-flash-vl.json | default | 10/10 | 142 | 40 | 12 | 0 | $0.001809 | $0.127388 | 37850 ms |
| `openai/gpt-5-nano` | vision/openai-gpt-5-nano.json | default | 10/10 | 39 | 2 | 2 | 0 | $0.001505 | $0.386003 | 15982 ms |
| `qwen/qwen3.7-flash` | vision/qwen-qwen3-7-flash.json | default | 10/10 | 135 | 13 | 8 | 0 | $0.001237 | $0.091620 | 58533 ms |
| `stepfun/step-5-preview` | vision/stepfun-step-5-preview.json | default | 5/10 | 34 | 10 | 2 | 0 | $0.024113 | $3.546085 | 108739 ms |
| `z-ai/glm-5.3-flash` | vision/z-ai-glm-5-3-flash.json | default | 9/10 | 89 | 70 | 8 | 0 | $0.002582 | $0.261074 | 19911 ms |

`Reasoning` is the budget the run sent: `default` = the request carried no `reasoning` field (the provider default), `off` = `{ max_tokens: 0 }`, `low`/`medium`/`high` = `{ effort }`. The same model at two budgets is two run files and two rows. A budget the provider refuses never appears here: it is a probe, not a run (`benchmarks/README.md`).

Rejects by reason:

| Model | Reasoning | name_too_short | price_missing | price_invalid | banner_like | price_text_mismatch | bblm_tier_pricing | other |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `bytedance-seed/seed-1.6-flash` | default | 0 | 10 | 0 | 9 | 3 | 0 | 0 |
| `google/gemini-2.5-flash-lite` | default | 0 | 19 | 21 | 8 | 43 | 0 | 0 |
| `google/gemini-2.5-flash` | default | 0 | 31 | 0 | 9 | 23 | 0 | 0 |
| `google/gemini-3.1-flash-lite` | default | 0 | 2 | 0 | 2 | 0 | 0 | 0 |
| `google/gemini-3.5-flash-lite` | default | 0 | 17 | 0 | 12 | 0 | 0 | 0 |
| `google/gemini-3.6-flash` | default | 0 | 9 | 0 | 12 | 0 | 0 | 0 |
| `google/gemini-3.8-flash` | low | 0 | 11 | 0 | 12 | 0 | 0 | 0 |
| `google/gemini-3.8-flash` | medium | 0 | 0 | 0 | 8 | 0 | 0 | 0 |
| `google/gemini-3.8-flash` | default | 0 | 0 | 0 | 8 | 0 | 0 | 0 |
| `inclusionai/ling-3.0-flash-vl` | off | 0 | 17 | 0 | 8 | 0 | 0 | 0 |
| `inclusionai/ling-3.0-flash-vl` | default | 0 | 28 | 0 | 12 | 0 | 0 | 0 |
| `openai/gpt-5-nano` | default | 0 | 0 | 0 | 2 | 0 | 0 | 0 |
| `qwen/qwen3.7-flash` | default | 0 | 0 | 0 | 8 | 5 | 0 | 0 |
| `stepfun/step-5-preview` | default | 0 | 8 | 0 | 2 | 0 | 0 | 0 |
| `z-ai/glm-5.3-flash` | default | 23 | 21 | 0 | 8 | 18 | 0 | 0 |

## Embedding

| Model | Run file | Calls ok | Recall@1 | Recall@1 (hard) | Correct | Hard correct | Cost | Cost / 1,000 items | p50 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `baai/bge-m3` | embedding/baai-bge-m3.json | 22/22 | 76.8% | 65.4% | 63/82 | 17/26 | $0.000322 | $0.003932 | 2031 ms |
| `google/gemini-embedding-001` | embedding/google-gemini-embedding-001.json | 22/22 | 76.8% | 80.8% | 63/82 | 21/26 | $0.004505 | $0.054942 | 7948 ms |
| `intfloat/multilingual-e5-large` | embedding/intfloat-multilingual-e5-large.json | 22/22 | 76.8% | 65.4% | 63/82 | 17/26 | $0.000322 | $0.003932 | 3039 ms |
| `openai/text-embedding-3-small` | embedding/openai-text-embedding-3-small.json | 22/22 | 93.9% | 96.2% | 77/82 | 25/26 | $0.000634 | $0.007726 | 2919 ms |
| `qwen/qwen3-embedding-8b` | embedding/qwen-qwen3-embedding-8b.json | 22/22 | 98.8% | 100.0% | 81/82 | 26/26 | $0.000410 | $0.004997 | 5341 ms |

`Cost / 1,000 items` includes embedding the full canonical side (2,032 entries); it is the cost of scoring, not a marginal per-item price.

### Cosine-cutoff calibration

Production matches on a cosine **cutoff**, not on the argmax recall is scored against, and similarity scales differ between models — so the cutoff is re-derived from the committed items, never assumed. The two spreads are the positive side (item → its true canonical entry, the frozen label) and the negative side (item → its best wrong entry; a duplicate canonical name is the same product name under another id and is excluded). The sweep then applies each cutoff to the matcher's actual decision: an item is auto-matched to its top-1 when that score clears the cutoff, so `Correct`/`Wrong` count the decisions the embedding stage would make and `Below cutoff` counts the items the verifier band (or, below its floor, a new entry) would receive. `Precision` is `correct / matched` — the share of its own decisions the stage gets right — not a per-candidate score, because the matcher commits to the best candidate. The candidate gates (unit, brand, token) are not applied here: the bench ranks against the whole catalogue, so this is the embedding stage's own view, not a full-pipeline prediction.

| Model | Positive min / p50 / max | Negative p50 / max | Items |
| --- | --- | --- | --- |
| `qwen/qwen3-embedding-8b` | 0.804 / 0.990 / 0.997 | 0.954 / 0.983 | 82 |

| Model | Cutoff | Correct | Wrong | Below cutoff | Matched | Recall | Precision |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `qwen/qwen3-embedding-8b` | 0.70 | 81 | 1 | 0 | 82 | 98.8% | 98.8% |
| `qwen/qwen3-embedding-8b` | 0.75 | 81 | 1 | 0 | 82 | 98.8% | 98.8% |
| `qwen/qwen3-embedding-8b` | 0.80 | 81 | 1 | 0 | 82 | 98.8% | 98.8% |
| `qwen/qwen3-embedding-8b` | 0.85 | 80 | 1 | 1 | 81 | 97.6% | 98.8% |
| `qwen/qwen3-embedding-8b` | 0.90 | 79 | 1 | 2 | 80 | 96.3% | 98.8% |

## Agreement

### Vision

Baseline: `google/gemini-3.8-flash` — run `vision/google-gemini-3-8-flash.json`, reasoning `default`.

Rows are paired on the same page after normalising the name (NFKD, lower-case, every non-alphanumeric run → a space, whitespace collapsed): a baseline row takes the model row with the highest normalised-string similarity (Ratcliff/Obershelp, the `difflib.SequenceMatcher.ratio()` rule) at or above **0.85**; pairing is one-to-one, best similarity first, ties broken by row order. `Baseline rows covered` is matched baseline rows over the baseline rows on the compared pages. `Price agreement` is the share of matched pairs whose validated price is equal — the denominator is matched pairs, never all rows. `Extra rows` are model rows with no baseline counterpart. A page a model failed or left unparseable is a missing observation, not a miss: it is excluded here and shown in the model table above. **`Baseline rows covered` is name agreement, not provenance**: a run that drops the brand or the pack size from a product name scores as uncovered even when it returns the same promotion at the same price, so read it as name fidelity next to the price column, never as a count of missed promotions.

| Model | Reasoning | Pages compared | Baseline rows covered | Price agreement | Extra rows |
| --- | --- | --- | --- | --- | --- |
| `bytedance-seed/seed-1.6-flash` | default | 10 | 87/140 (62.1%) | 98.9% (86/87) | 53 |
| `google/gemini-2.5-flash-lite` | default | 10 | 68/140 (48.6%) | 94.1% (64/68) | 37 |
| `google/gemini-2.5-flash` | default | 10 | 68/140 (48.6%) | 97.1% (66/68) | 49 |
| `google/gemini-3.1-flash-lite` | default | 10 | 60/140 (42.9%) | 100.0% (60/60) | 85 |
| `google/gemini-3.5-flash-lite` | default | 10 | 107/140 (76.4%) | 91.6% (98/107) | 35 |
| `google/gemini-3.6-flash` | default | 10 | 138/140 (98.6%) | 99.3% (137/138) | 2 |
| `google/gemini-3.8-flash` | low | 10 | 110/140 (78.6%) | 99.1% (109/110) | 30 |
| `google/gemini-3.8-flash` | medium | 10 | 140/140 (100.0%) | 100.0% (140/140) | 0 |
| `inclusionai/ling-3.0-flash-vl` | off | 9 | 105/117 (89.7%) | 99.0% (104/105) | 14 |
| `inclusionai/ling-3.0-flash-vl` | default | 10 | 127/140 (90.7%) | 99.2% (126/127) | 15 |
| `openai/gpt-5-nano` | default | 10 | 27/140 (19.3%) | 100.0% (27/27) | 12 |
| `qwen/qwen3.7-flash` | default | 10 | 117/140 (83.6%) | 99.1% (116/117) | 18 |
| `stepfun/step-5-preview` | default | 5 | 28/34 (82.4%) | 100.0% (28/28) | 6 |
| `z-ai/glm-5.3-flash` | default | 9 | 76/117 (65.0%) | 97.4% (74/76) | 13 |

### Embedding

Baseline: `google/gemini-embedding-001`.

| Model | Items compared | Top-1 agreement |
| --- | --- | --- |
| `baai/bge-m3` | 82 | 85.4% |
| `intfloat/multilingual-e5-large` | 82 | 85.4% |
| `openai/text-embedding-3-small` | 82 | 76.8% |
| `qwen/qwen3-embedding-8b` | 82 | 75.6% |

> 6 call(s) carried no `usage.cost`; cost totals exclude them — never estimated.

## Caveats

- **Agreement is not truth.** Two models can agree and both be wrong; the numbers compare models with each other, not against the brochure. Vision pairing erases spelling, punctuation and accent differences by design, so a shared OCR error reads as agreement — coverage (how much the model returned) is the check that keeps a short reply from looking good.
- **No human labels.** Vision rows are scored by the production validator (rejects, banner guard, price/quote consistency); embedding recall uses the frozen variant→canonical pairing as its only label.
- **The vision pages are committed.** The 10 images live under `benchmarks/samples/vision/` and each is verified (size + SHA-256) before it is sent; `--pages-dir` can read an OCR-lab checkout instead, with the same check.
- **Raw replies start at run schema 2.** Runs committed before the capture have no `pages[].rawReply`, so their parser/prompt results cannot be re-scored offline without re-spending those calls; they remain valid, comparable evidence.
- **Costs are provider-reported** (`usage.cost`), measured when the run executed; a re-run on another day can move them. The embedding cost includes the canonical side.
