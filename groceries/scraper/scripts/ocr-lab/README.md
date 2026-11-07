# OCR prompt lab

Measurement tooling for the OCR extraction prompt (manual action I). It
replays **stored brochure pages** through the prompt the pipeline ships today
(`src/ocr/gemini.ts`) and, optionally, through a candidate prompt file — then
scores the results without human labels.

- It does **not** change the shipped prompt. The candidate prompt is a file
  under `prompts/`, marked as a proposal, and only the lab reads it.
- It does **not** touch the pipeline, the state directory, or RumaQ. The
  `fetch` command copies pages off the box read-only; `run` only reads local
  files and calls Gemini.
- It never prints, logs, or writes `GEMINI_API_KEY`. Every call is metered
  against `--max-calls` **before** it is sent.

## Commands

```bash
# 0 calls: plan a deterministic 20-page sample from a copied state directory
./scripts/ocr-lab.sh sample --pages-dir /path/to/rumaq-scraper-state --pages 20

# 0 calls: copy that sample off the box (read-only ssh/scp)
./scripts/ocr-lab.sh fetch --dest /tmp/ocr-pages --pages 20

# bounded live calls (requires GEMINI_API_KEY in the environment)
GEMINI_API_KEY=... ./scripts/ocr-lab.sh run \
  --plan /tmp/ocr-pages/plan.json \
  --candidate groceries/scraper/scripts/ocr-lab/prompts/candidate-ocr-v2.md \
  --repeats 2 --pinned-pages 10 --candidate-pages 10 --max-calls 60 \
  --out /tmp/ocr-lab-run

# 0 calls: re-score a saved run (no key needed)
./scripts/ocr-lab.sh score --run /tmp/ocr-lab-run

# 0 calls: derive the proposed run-report metrics block from box state
./scripts/ocr-lab.sh report \
  --status /tmp/rumaq-evidence/status.json \
  --rejected-log /tmp/rumaq-evidence/rejected-items.log \
  --catalog /tmp/rumaq-evidence/catalog.json \
  --since 2026-11-06T21:30:00Z --markdown
```

`run --dry-run` prints the exact call matrix and exits without a key or a
call. If `GEMINI_API_KEY` is unset, `run` refuses and prints that hint. The
wrapper runs Bun with `--no-env-file`, so a `.env` in the working directory is
never loaded; only an exported key is trusted.

## Default call matrix (60 calls at 20 pages, with `--candidate`)

Without `--candidate` the candidate row is omitted and the plan is 50 calls.
The matrix is always printed before any call.

| variant          | prompt                | generation config                                        | pages | calls |
| ---------------- | --------------------- | -------------------------------------------------------- | ----: | ----: |
| `current-r1`     | shipped prompt        | production (none)                                        |    20 |    20 |
| `current-r2`     | shipped prompt        | production (none)                                        |    20 |    20 |
| `current-pinned` | shipped prompt        | `temperature 0`, `seed 42` (+ optional `thinkingConfig`) |    10 |    10 |
| `candidate`      | candidate prompt file | production, or JSON schema with `--candidate-schema`     |    10 |    10 |

- `current-r1` vs `current-r2` measures **pure non-determinism** under the
  exact production config.
- `current-r1` vs `current-pinned` measures how much of that variance a
  deterministic setting removes.
- `current-r1` vs `candidate` measures the proposed prompt (and schema, with
  `--candidate-schema`). It is a **single production-config sample**: compare
  the delta against the `current-r1`/`current-r2` repeat-variance row, and treat
  it as directional, not as a pinned measurement.
- Budget trimming is printed (`budget: …`) and written to `matrix.json`; the
  tool never silently exceeds `--max-calls`. If the cap cannot cover the repeat
  baseline the run refuses before sending; after the baseline, the candidate
  probe keeps budget before the secondary pinned probe (both trims are printed).

## What is scored (no labels)

Per page × variant:

- JSON validity and the pipeline's own `validateProduct` — the lab never invents
  a second validator. `--candidate-schema` is a **generation-time** constraint
  (Gemini `responseJsonSchema`), not re-validated by the scorer; both variants
  are scored by the same `parseOcrJson` + `validateProduct` path.
- Raw vs valid item counts; rejection histogram (`price_missing`,
  `price_invalid`, `name_too_short`, other) using the pipeline's own
  `validateProduct`.
- `unit_missing`, `brand_missing`, `promo_missing`, duplicate names,
  unit strings the repo's `parseUnit` cannot normalise.
- Banner-like names (`All Variant`, `selected item`, `diskon`, `gratis`,
  `beli N`) — the "header row extracted as a product" smell, split into
  **published** (comparable to the review's 4.1%) and **rejected** (the 34).
- `priceText` grounding for valid items: coverage and `parseIdrValue(priceText)
  !== price` mismatches (recommendation 6). The current prompt emits no
  `priceText`, so its coverage is 0%; the candidate is the measured side.
- Page-internal price outliers (> 20× the page median) — a cheap digit-error
  smell, not a verdict.
- Median price, item-level across the variant's pages (not the median of page
  medians), so it is comparable to the review's per-store medians.

The pipeline validator still rejects a null price (`price_missing`), so the
candidate's nullable-price proposal will show those tiles as rejects until the
rec-2 parser change lands. The candidate's measurable gains in this harness are
`priceText` grounding, banner handling and schema conformance — not recovering
price-less tiles by itself.

Across runs of the same pages: item-count delta, name-set Jaccard, and
price/unit/originalPrice/promo agreement on **valid** name-matched pairs (both
sides accepted; exact name first, then globally-best token Jaccard ≥ 0.6 — the
same assignment rule as the #367 shadow audit, so the numbers are comparable).
`name pairs` also counts name matches the validator rejected, so a null-vs-null
pair cannot inflate the field percentages.

## Owner spot-check sheet

`run` writes `spot-check.csv` with `--spot 20` (default) rows (`score` refreshes
it when re-scoring), stratified
across stores and biased toward the auto-flagged items (rejects first, then
banner-like, then unit problems). Columns:

`item_id, store, page_image, page_url, prompt, name, unit, price, price_text,
original_price, promo, auto_flags, verdict(right/wrong/partial),
error_type(price/name/unit/false_item/missed_item), note`

`page_url` points at the RumaQ brochure route
(`/api/brochures/<store>/<date>/<file>`). The route's date segment is the
**run date**, while a stored page sits under its **period** directory, so for
historical pages pass `--brochure-date YYYYMMDD` (the run date from the run
report); otherwise open `page_image` on the box. The sheet is optional: fill
it in only if a human second opinion is wanted. Spreadsheet-formula leaders at
the start of a model-generated cell are prefixed with `'` by the CSV writer.

## Why the sample is small

20 pages × 2 repeats + 10 pinned + 10 candidate = 60 vision calls per review
run. At Flash-tier pricing that is cents, but on the free tier it is a
non-trivial slice of the daily budget — hence the hard cap and `--dry-run`.
Run it monthly, and after any prompt/model change.
