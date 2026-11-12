# OCR prompt lab

Measurement tooling for the OCR extraction prompt (manual action I). It
replays **stored brochure pages** through the prompt the pipeline ships today
(`src/ocr/vision.ts`) and, optionally, through a candidate prompt file — then
scores the results without human labels.

- It does **not** change the shipped prompt. The candidate prompt is a file
  under `prompts/`, marked as a proposal, and only the lab reads it.
- It does **not** touch the pipeline, the state directory, or RumaQ. The
  `fetch` command copies pages off the box read-only; `run` only reads local
  files and calls the model through the same OpenRouter chat client the
  pipeline's OCR stage uses (`src/util/openrouter.ts`).
- It never prints, logs, or writes `OPEN_ROUTER_KEY`. Every send — retries
  included — is metered against `--max-calls` **before** it is sent.

## Commands

```bash
# 0 calls: plan a deterministic 20-page sample from a copied state directory
./scripts/ocr-lab.sh sample --pages-dir /path/to/rumaq-scraper-state --pages 20

# 0 calls: copy that sample off the box (read-only ssh/scp)
./scripts/ocr-lab.sh fetch --dest /tmp/ocr-pages --pages 20

# bounded live calls (requires OPEN_ROUTER_KEY in the environment)
OPEN_ROUTER_KEY=... ./scripts/ocr-lab.sh run \
  --plan /tmp/ocr-pages/plan.json \
  --candidate groceries/scraper/scripts/ocr-lab/prompts/candidate-ocr-v2.md \
  --repeats 2 --pinned-pages 10 --pinned-repeats 2 --candidate-pages 10 \
  --max-calls 70 --out /tmp/ocr-lab-run

# 0 calls: see what a resume would send for the interrupted run (no key needed)
./scripts/ocr-lab.sh run --resume --dry-run

# fill only the gaps: successful cells are skipped, recorded failures retried
OPEN_ROUTER_KEY=... ./scripts/ocr-lab.sh run --resume --out /tmp/ocr-lab-run

# same, restricted to one page-id group
OPEN_ROUTER_KEY=... ./scripts/ocr-lab.sh run --resume --out /tmp/ocr-lab-run \
  --only hypermart/JAWA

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
call. If `OPEN_ROUTER_KEY` is unset and there is at least one cell to send,
`run` refuses and prints that hint (a resume with no gaps needs no key). The
wrapper runs Bun with `--no-env-file`, so a `.env` in the working directory is
never loaded; only an exported key is trusted.

## Default call matrix (60 calls at 20 pages, with `--candidate`)

Without `--candidate` the candidate row is omitted and the plan is 50 calls.
The matrix is always printed before any call.

| variant            | prompt                | generation config                                                                               | pages | calls |
| ------------------ | --------------------- | ----------------------------------------------------------------------------------------------- | ----: | ----: |
| `current-r1`       | shipped prompt        | **production**: `deterministicConfig()` = `temperature 0`, `seed 42`                            |    20 |    20 |
| `current-r2`       | shipped prompt        | production (same values — a second sample)                                                      |    20 |    20 |
| `current-pinned`\* | shipped prompt        | same values by default; `--pinned-temperature` / `--seed` / `--pinned-thinking-budget` override |    10 |    10 |
| `candidate`        | candidate prompt file | production values, plus the JSON schema with `--candidate-schema`                               |    10 |    10 |

\* With `--pinned-repeats N` (N ≥ 2) the pinned probe runs N times over ONE
shared page sample and the variants are named `current-pinned-r1` …
`current-pinned-rN`; the default matrix grows to 60 + `pinned-pages × (N−1)`
cells (70 at `--pinned-repeats 2`, hence `--max-calls 70` above).

The default `current-r1`/`current-r2` arms send **exactly the config production
sends** (`deterministicConfig()` in `src/ocr/vision.ts`): before the verdict
follow-up they sent no generation config at all, so every "repeat variance"
number measured provider defaults instead of the production baseline. The
`candidate` row is sampled under the same production values — a response schema
is a format constraint, not a licence to sample at provider defaults.

- `current-r1` vs `current-r2` measures **pure repeat variance** under the
  exact production config (read the `scoped` agreement row when the two arms
  did not run the same pages).
- `current-pinned-r1` vs `current-pinned-r2` (with `--pinned-repeats 2`) is the
  **determinism** measurement: two samples of the same pinned config. Without a
  duplicate this question cannot be answered, which is why the flag exists.
  `current-r1` vs `current-pinned` measures how much variance a _different_
  pinned setting removes — with no overrides the two configs are identical, so
  that row is a second sample of production, not a new probe.
- `current-r1` vs `candidate` measures the proposed prompt (and schema, with
  `--candidate-schema`). It is a **single production-config sample**: compare
  the delta against the `current-r1`/`current-r2` repeat-variance row.
- Budget trimming is printed (`budget: …`) and written to `matrix.json`; the
  tool never silently exceeds `--max-calls`. If the cap cannot cover the repeat
  baseline the run refuses before sending; after the baseline, the candidate
  probe keeps budget before the secondary pinned probe (both trims are printed).
  A pinned repeat multiplies that probe's cells, so the trim reduces the pinned
  **page** count (shared by every repeat) rather than giving each repeat a
  different subset of pages — otherwise the pinned↔pinned pairing would compare
  different pages.
  The cap meters **sends**, retries included — the pre-run print shows the
  worst case (`cells × (1 + --retries)`) and warns when that does not fit, so
  raise `--max-calls` for full retry cover.

## Retries, resume and targeted re-runs

The first live 60-call matrix lost pages to `503 UNAVAILABLE` ("model
experiencing high demand") and `The operation was aborted` at the old 120 s
timeout. Provider flakiness is transport, not a prompt result, so the lab
recovers it instead of losing the matrix:

- **One retry by default** (`--retries 1`) after a 2 s + jitter backoff
  (`--retry-backoff-ms`). Retried classes: `503 UNAVAILABLE`/high demand and
  the other retryable `5xx` (`500`/`502`/`504`), `429` rate limit,
  abort/timeout, and connection resets. **Never retried**: an invalid API
  key/auth error (a dead key cannot recover mid-run), hard daily/billing
  quota, and a deterministic `400` (a bad prompt/schema request).
  `--retries 0` disables the ladder.
- **`--timeout-ms`** (default `180000` = 180 s) is a **per-attempt** abort
  timeout; each retry gets a fresh one. The default was raised from 120 s
  because successful pages in the live run took 40–95 s and the 120 s ceiling
  cut off calls that were still working.
- **Hard quota and auth stop the run early.** A 429 that names a spent day or
  billing cap (as the first live run hit: free tier, 20 requests/day) and an
  invalid key are account-wide and non-retryable — every later send would fail
  the same way. The lab records the failure, stops before spending the rest of
  the matrix, and leaves the remaining cells as gaps for `--resume` once the
  quota window resets or the key is fixed. The run then exits `1` and
  `summary.md` records `stopped early: …` with the number of cells left, so the
  reason outlives the terminal. A cell-specific 400 does not stop the run: the
  next page may still be fine.
- **Every send, retry included, counts against `--max-calls`.** The pre-run
  print states the planned cells and the worst case:
  `calls to send: 16 cell(s) → worst case 32 send(s)`. If the worst case
  exceeds the cap, a warning says so: the cap is a hard stop, so retries
  consume the budget and later cells stay unattempted. Pass a cap ≥ the worst
  case for full retry cover, and rerun with `--resume` to fill anything the
  cap cut off.

  On a `--resume` the cap meters **sends only**: the matrix is reproduced from
  `matrix.json`, so a cap below the pending cell count is allowed and simply
  stops that invocation early (every unsent cell stays a gap). A cap below the
  planned matrix is therefore not a trim on a resume — e.g. `--max-calls 20`
  spends one free-tier day and leaves the rest for the next run.

- **`--resume`** (alias `--skip-existing`) reads the run's `calls.jsonl` and
  skips cells that already **succeeded** (work already paid for). Every
  recorded **failure is re-attempted**: a transient one is the gap a resume
  exists to fill, and a deterministic one (auth, hard quota, 400) is worth
  another send after the key or request is fixed. That is why the failed
  pages of the interrupted run are not lost.

  The pre-run print states exactly how many cells are skipped and how many
  will be sent, so nothing is spent blind. A bare `--resume` targets the
  newest run under `.ocr-lab/` (by `calls.jsonl` mtime) and takes its plan,
  model, candidate prompt and matrix shape from `plan.json`/`matrix.json`;
  the original `--max-calls` is inherited unless you pass one (pass a smaller
  one to bound one invocation's spend — see the cap rule above). Use
  `--resume <dir>` (or `--out <dir>` with `--resume`) for a specific run. A
  resumed matrix must use the same model, candidate prompt text, **shipping
  prompt** and **generation config** — the lab refuses a mismatch rather than
  mixing two runs. `matrix.json` records the shipping prompt's
  `OCR_PROMPT_HASH` (`src/ocr/vision.ts`) at run start, so a resume after a
  prompt edit is refused with both hashes: the `current` arm replays the prompt
  that ships today, and filling an old run's gaps would put two prompts under
  one variant id, leaving every agreement row comparing two prompts. Runs
  written before the field existed record no hash; the lab warns instead of
  refusing (the same posture as resuming a run with no `matrix.json`), and a
  resume keeps the field absent rather than stamping today's hash on a run it
  could not judge — start a new `--out` for the next verdict if the prompt
  moved since. The generation check exists because the `default` arm changed
  meaning (it now sends production's `deterministicConfig()`): filling an old
  run's gaps would put two sampling configs under one variant id, and every
  agreement number for it would be unattributable. Start a new `--out` for the
  next verdict rather than resuming a run created before that change. A fresh
  `run` pointed at a directory that already has recorded calls refuses instead
  of truncating the log.

- **`--only <substr[,substr]>`** restricts the matrix to page ids containing
  the substring (case-insensitive): `--only hypermart/JAWA` matches
  `hypermart/JAWA-10.jpg`, and the full
  `hypermart/20261106/JAWA-10.jpg` also works. Combine it with `--resume` for
  a targeted fill without re-sending the healthy stores.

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
- `priceText` grounding: coverage on valid items (`price_text_missing`) and
  `parseIdrValue(priceText) !== price` mismatches. The pipeline validator now
  **rejects** a mismatching row (`price_text_mismatch`, its own reject bucket
  and its own column in the intrinsic table), so the lab counts the `priceText
  bad` flag on _every_ row that carries a price and a disagreeing quote —
  valid or rejected — instead of only on valid rows, where it would be
  structurally zero. The shipped prompt now asks for `priceText`, so its
  coverage should be 100% and a non-zero mismatch count is a real defect.
- Page-internal price outliers (> 20× the page median) — a cheap digit-error
  smell, not a verdict.
- Median price, item-level across the variant's pages (not the median of page
  medians), so it is comparable to the review's per-store medians.

The pipeline validator still rejects a null price (`price_missing`), so the
candidate's nullable-price proposal will show those tiles as rejects until the
rec-2 parser change lands. The candidate's measurable gains in this harness are
`priceText` grounding, banner handling and schema conformance — not recovering
price-less tiles by itself.

`summary.md` separates **provider failures** (transient transport:
503/UNAVAILABLE, 429, timeout/abort, connection reset), **configuration
failures** (auth, hard quota, deterministic 400, dead model) and **content
failures** (a returned response that is not the expected JSON array). A flaky
provider therefore cannot masquerade as a bad prompt: provider-failed cells
are missing, not zeros, and the per-variant table shows how many cells
returned. Re-score a resumed run with `score --run <dir>` — the summary then
reports the whole run across attempts (retries, gaps, resume counts).

Across runs of the same pages: item-count delta, name-set Jaccard, and
price/unit/originalPrice/promo agreement on **valid** name-matched pairs (both
sides accepted; exact name first, then globally-best token Jaccard ≥ 0.6 — the
same assignment rule as the #367 shadow audit, so the numbers are comparable).
`name pairs` also counts name matches the validator rejected, so a null-vs-null
pair cannot inflate the field percentages.

Each pair is reported twice:

- **`raw`** keeps the left-arm denominator. A page present on one side only is
  charged a 100 % item-count mismatch and 0 Jaccard, so a missing call stays
  visible instead of being averaged away.
- **`scoped`** intersects the page sets and compares only the pages **both**
  arms actually ran; the unshared pages are reported as coverage (`unshared`)
  and are not scored.

This distinction is load-bearing: with a 20-page left arm and a 10-page right
arm the raw row reads exactly `50 %` count delta and half the Jaccard even when
the ten shared pages are identical — a coverage artifact, not a prompt
difference. Read `scoped` for the prompt/config signal; read `raw` only when
both arms ran the same pages (and then the two rows agree).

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

20 pages × 2 repeats + 10 pinned (× `--pinned-repeats`) + 10 candidate = 60
vision calls per review run (70 with `--pinned-repeats 2`). At Flash-tier pricing that is cents, but on the free tier it is a
non-trivial slice of the daily budget — hence the hard cap and `--dry-run`.
Run it monthly, and after any prompt/model change.
