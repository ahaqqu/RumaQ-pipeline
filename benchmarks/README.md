# Model benchmark — vision + embedding (append-only)

**Status: framework + frozen v1 samples + the first 5 vision and 5 embedding
runs committed.** Building the framework made no live model call; the runs were
executed afterwards (by the owner, with the exported key) and are committed as
the evidence. Every test in the suite uses a fake client/fetch, and `status`
makes no request.

The point of the design is **additive runs**: adding a model later costs exactly
one run plus one re-report. Old models' run files are never rewritten, and the
report is derived offline from the committed files.

## What is measured

- **Vision** — the 10 frozen brochure pages are replayed through the
  **production OCR path**: the prompt table (`getPrompt` in
  `src/ocr/vision.ts`), the generation config (`temperature 0`, `seed 42`), the
  reply parser (`parseOcrJson`) and the validator (`validateProduct`). The bench
  makes **one HTTP attempt per page** through the production OpenRouter client
  with `retries: 0`, so a call is a call and its latency/cost are attributable.
- **Embedding** — the 82 frozen catalog name variants and the 2,032 canonical
  names are embedded in **batches of 100** through the production
  `/embeddings` client, then each variant's **top-1** pick over the canonical
  set is scored by cosine similarity (the production `cosineSimilarity`).
  Vectors are never written to disk. Each item keeps the top-1 score, the score
  of its **true** canonical entry and its best **wrong** entry — the
  positive/negative pair [`report`](#cosine-cutoff-calibration-why-the-threshold-in-src-configts-is-what-it-is)
  turns into the cosine-cutoff sweep that justifies the production threshold.

Run files keep the validator's **valid name + price pairs** per page so the
report can compute name/price agreement offline when a baseline is added later
(never the raw model reply, never image bytes, never vectors).

## Layout

```
benchmarks/
  README.md                    this file
  samples/version.json         manifest: version, counts, file hashes, created, sources
  samples/vision-pages.json    10 pages {id, store, period, filename, sha256}
  samples/embedding-items.json 82 real variants {id, text, entryId, hard}
  samples/embedding-entries.json 2,032 canonical products {id, name}
  runs/vision/<model-slug>.json   one committed file per model run
  runs/embedding/<model-slug>.json
  report.md                    generated offline; never hand-edited
scripts/bench.sh               run | report | status | samples
groceries/scraper/scripts/bench/ TypeScript implementation + offline tests
                               (next to the OCR lab, same workspace deps)
```

`<model-slug>` is the model id lower-cased with every non-alphanumeric run
collapsed to a dash: `google/gemini-3.8-flash` →
`google-gemini-3-8-flash`. Two different ids with the same slug are refused
(slug collision), never silently overwritten.

## Invariants

1. **Append-only run store.** A run file is written once. `run` refuses to
   overwrite an existing model file unless `--force`, and a forced re-run
   **prints a warning on stderr** naming the file and the samples version it
   replaces — the destructive path is never silent. `--force` is for a
   deliberate redo of the _same_ model at the _same_ samples version, and even
   then the previous bytes remain in git history.
2. **One samples version per task store.** A new run is refused when the
   committed runs for that task were produced at a different
   `samples/version.json` version — a mixed store cannot be compared. The
   report refuses a mixed store too.
3. **The samples are frozen by hash.** `samples/version.json` carries a SHA-256
   for each sample file; every command verifies them before doing anything.
   Editing a sample file without deliberately regenerating it fails the load.
4. **Deterministic files.** Run JSON is serialized with sorted object keys at
   every depth, fixed array order and a trailing newline, written atomically
   (temp + rename). `report` uses no clock, so two renders of the same run
   files are byte-identical.
5. **One attempt per call.** The bench client is built with `retries: 0`; a
   call count equals a page/batch count. A transient failure is evidence (a
   failed page/call), not something the bench retries silently.
6. **No secrets, images or vectors in the repo.** The run reads
   `OPEN_ROUTER_KEY` from the caller's exported environment only (the wrapper
   runs Bun with `--no-env-file`), never prints it, and records neither API keys
   nor image bytes nor embedding vectors.
7. **The report is derived.** `report.md` is generated from
   `benchmarks/runs/**`; hand edits are lost on the next `report` and are not
   part of the evidence.

## Samples: what is frozen, and the honest shortfall

| File                             |   Bytes | Content                                                                   |
| -------------------------------- | ------: | ------------------------------------------------------------------------- |
| `samples/vision-pages.json`      |   2,103 | 10 pages across 4 stores (hypermart 3, indomaret 2, superindo 2, yogya 3) |
| `samples/embedding-items.json`   |  13,499 | 82 real variants; 26 marked `hard`                                        |
| `samples/embedding-entries.json` | 205,762 | 2,032 canonical products `{id, name}`                                     |
| `samples/version.json`           |     682 | v1 manifest + hashes + source snapshot provenance                         |

`embedding-entries.json` is **~201 KB**, above the ~150 KB target. It is one
`{id,name}` object per line so it stays reviewable in git, and it cannot shrink
below that without dropping the contract ids or names the task needs. Flagged
rather than hidden.

**The embedding sample is small because the catalog is small in aliases.** The
canonical catalogue has 2,032 entries, but only **82 observed spellings differ
from their canonical name** — across **61 canonical entries**. That is the real
alias surface the pipeline has seen; the sample is not padded with synthetic
variants. 26 of the 82 are `hard` (31.7%): a variant is `hard` when its
lower-cased alphanumeric token set has **Jaccard similarity < 0.7** against the
canonical name (e.g. `SunCo Minyak Goreng Pouch 2 L` vs
`Sunco Minyak Goreng Pouch` = 0.667). This rule is defined once, in
`groceries/scraper/scripts/bench/text.ts`, and the frozen flags are generated, never hand-set.

Consequences to keep in mind when reading recall:

- 82 items give a wide confidence interval; a 1-item change moves recall by
  1.2 points, and the 26-item hard slice by 3.8 points.
- The sample covers exactly the aliases seen at snapshot time. It does **not**
  estimate recall for aliases the pipeline has never observed.
- The vision sample is 10 pages, not a full brochure set: it measures
  per-page extraction consistency and rejects, not nightly coverage.

Both gaps are addressed by design: when aliases accumulate, regenerate a v2 (see
[Upgrading the samples](#upgrading-the-samples-v2)) and re-run every model. Do
not pad the current version.

## Running the benchmark later (exact sequence)

Prerequisite: `OPEN_ROUTER_KEY` exported in the calling shell — the scripts
never read a `.env` file and never print the key. The image fetch is a read-only
copy off the box; images are never committed.

```bash
# 0 calls: verify the frozen samples + the run store (no key needed)
./scripts/bench.sh status

# 0 calls: fetch the 10 pages the vision runs read (read-only ssh/scp)
./scripts/ocr-lab.sh fetch --dest /tmp/ocr-pages --pages 10

# 0 calls: print the plan before spending (call counts, output path, no key read)
./scripts/bench.sh run --task vision --model google/gemini-3.8-flash --dry-run
./scripts/bench.sh run --task embedding --model qwen/qwen3-embedding-8b --dry-run
```

### Vision — 5 models × 10 pages = 50 calls

These are the five models in the first committed comparison set: the production
head (the report's baseline) plus four cheap flash/nano models from other
providers. Adding a `DEFAULT_VISION_MODEL_CHAIN` rung later costs one run and
one re-report, exactly like any other model.

| Role            | OpenRouter id              |
| --------------- | -------------------------- |
| Production head | `google/gemini-3.8-flash`  |
| OpenAI small    | `openai/gpt-5-nano`        |
| ByteDance small | `bytedance/seed-1.6-flash` |
| Qwen flash      | `qwen/qwen3.7-flash`       |
| Z.ai flash      | `z-ai/glm-5.3-flash`       |

```bash
for model in \
  google/gemini-3.8-flash \
  openai/gpt-5-nano \
  bytedance/seed-1.6-flash \
  qwen/qwen3.7-flash \
  z-ai/glm-5.3-flash; do
  ./scripts/bench.sh run --task vision --model "$model"
done
```

### Embedding — 5 models × 22 batches = 110 calls

2,104 distinct texts (82 items + 2,032 entries, deduplicated) at batch size 100.
The first row is the production model; the rest are the candidate comparison set
in the first committed batch.

| Role                | OpenRouter id                    |
| ------------------- | -------------------------------- |
| Production          | `qwen/qwen3-embedding-8b`        |
| Previous production | `google/gemini-embedding-001`    |
| OpenAI small        | `openai/text-embedding-3-small`  |
| BAAI open-weight    | `baai/bge-m3`                    |
| Microsoft E5        | `intfloat/multilingual-e5-large` |

```bash
for model in \
  qwen/qwen3-embedding-8b \
  google/gemini-embedding-001 \
  openai/text-embedding-3-small \
  baai/bge-m3 \
  intfloat/multilingual-e5-large; do
  ./scripts/bench.sh run --task embedding --model "$model"
done
```

A wrong/retired id fails that run cleanly with the provider's 404 and writes
**no** file; fix the id and re-run only that model. A provider-side 429 is a
failed batch and therefore no file (never lower the batch size to paper over
it); retry that model later.

### Report — 0 calls

```bash
# One id per task: the first matching model becomes that task's baseline.
./scripts/bench.sh report \
  --baseline google/gemini-3.8-flash,google/gemini-embedding-001

git add benchmarks/runs benchmarks/report.md
```

The command sequence above is deliberately loop-shaped: each iteration writes
one file, and a second invocation of the same model is refused until `--force`.
160 model calls total (50 vision + 110 embedding), each exactly one HTTP
attempt; measured spend is printed by every run and reported from the
provider's own `usage.cost`.

## Adding a model later — the design goal

```bash
./scripts/bench.sh run --task vision --model <new-model-id>
./scripts/bench.sh report --baseline google/gemini-3.8-flash,google/gemini-embedding-001
git add benchmarks/runs/vision/<new-model-slug>.json benchmarks/report.md
```

Old run files are not touched or re-run; the report recomputes every table and
every pairwise agreement from the committed evidence. That is the entire
workflow.

## How to read the report

**Vision table** — calls ok (billable replies / attempts), valid rows (passed
the production validator), rejects by reason (the validator's own buckets, with
`banner_like` surfaced separately as banner rows), invalid JSON (paid replies
whose text carries no parseable array — an **empty** reply is a _failed call_,
exactly as in production, never invalid JSON), cost/page, cost per 1,000 valid
rows, p50 latency. Costs are the provider's `usage.cost`; unpriced calls are
counted, never estimated. `cost/page` divides by **successful** pages, so a call
that failed does not make a model look cheaper.

**Embedding table** — calls ok, recall@1 (top-1 = the item's canonical entry),
recall@1 on the 26-item hard slice, cost, cost per 1,000 items, p50 latency.
The cost numerator includes embedding the canonical side; it is the cost of
scoring 1,000 items against this catalogue, not a marginal per-item price.

**Cosine-cutoff calibration** — the measured positive/negative spread and the
0.70/0.75/0.80/0.85/0.90 sweep; see
[its section](#cosine-cutoff-calibration-why-the-threshold-in-src-configts-is-what-it-is)
below for how to read it.

**Agreement vs the baseline** —

- Vision: every row is paired on the same page after normalising the name
  (**one** documented function, `normalizeAgreementName`: NFKD + combining-mark
  removal, lower-case, every non-alphanumeric run → one space, whitespace
  collapsed). A baseline row takes the model row with the highest normalised-
  string similarity — Ratcliff/Obershelp, the `difflib.SequenceMatcher.ratio()`
  rule — at or above **0.85**. Pairing is one-to-one best-first (similarity
  DESC, then baseline row order, then model row order), so it is deterministic.
  A one-character OCR difference survives only when the rest of the name is long
  enough to absorb it: `AUTAN Borol` vs `AUTAN Botol` is 0.909 and the real rows
  `… siwak lime/sereh jeruk nipis 600ml` vs `… siwak lime/serah jeruk 600ml`
  are 0.926, while a bare `serah` vs `sereh` is 0.800 and does **not** pair.
  The table reports **baseline rows covered**
  (matched / baseline rows on the compared pages), **price agreement** on
  matched pairs only (the denominator is matched pairs, never all rows), and
  **extra rows** (model rows with no baseline counterpart). Raw-name equality
  is deliberately gone: it scored 0.16–0.29 on models whose rows are actually
  near-identical, which measured spelling noise, not the model.
- Embedding: fraction of items where both models pick the same top-1 entry.
- A failed call or unparseable reply is a **missing observation**, not a
  disagreement; it is excluded from the vision coverage/price denominators and
  already shows in the model table.
- The default baseline is the first run in file-name order per task; the
  report always names the baseline it used. The committed report was rendered
  with `--baseline google/gemini-3.8-flash,google/gemini-embedding-001`, the
  production models; re-render with the same ids to reproduce it byte-for-byte.

## Cosine-cutoff calibration (why the threshold in `src/config.ts` is what it is)

The embedding table scores the **argmax**; production matches on a cosine
**cutoff** (`EMBEDDING_AUTO_MATCH` in `groceries/scraper/src/config.ts`). Those
are different questions, and similarity scales differ between models, so a
cutoff cannot be copied from one model to the next. The run file therefore
keeps, per item, the top-1 score (`top1Similarity`), the score of the item's
true canonical entry (`trueSimilarity`) and the best score over a wrong entry
whose name differs from it (`runnerUpSimilarity`) — a duplicate canonical name
is the same product under another id and is excluded, it cannot discriminate.
`./scripts/bench.sh report` derives, for every run that carries those fields:

- the measured spread — positive min / p50 / max and negative p50 / max;
- a sweep at **0.70 / 0.75 / 0.80 / 0.85 / 0.90**: how many items the embedding
  stage would auto-match at that cutoff, how many of those are right, how many
  fall to the verifier band, and the resulting recall/precision.

The sweep is deterministic (frozen items, fixed cutoff list, no clock), so the
same run files always render the same table — that table is the justification
for the constant in code. A model change means re-running that model and
reading a new sweep; never edit the constant to match an assumption.

**Read the sweep as an item decision, not a candidate score.** The matcher
commits to its best candidate, so `Precision` is `correct / matched` over the
decisions the stage would make, and `Below cutoff` is the verifier's share (the
candidate gates — unit, brand, token — are not applied here, so the sweep is
the embedding stage's own view, not a full-pipeline prediction):
candidates in `[EMBEDDING_AMBIGUOUS_LOW, EMBEDDING_AUTO_MATCH)` go to the AI
verifier, and only below that floor does the item found or attach by the
existing path. A wrong candidate that never outranks the true entry cannot win
— which is why the raw negative spread, though high, is not by itself the
false-positive rate.

The committed `qwen/qwen3-embedding-8b` calibration (82 items, 2,032 entries)
is in `report.md`. Its spreads overlap (positives 0.804–0.997, p50 0.990; best
wrong 0.765–0.983, p50 0.954), so the cutoff is **not** a precision lever for
this model — the matcher is right 81/82 at every swept cutoff. What the cutoff
decides is how many items the embedding stage settles on its own; 0.80 is the
highest cutoff at or below every measured positive, and it keeps all 82 in the
auto band.

> The qwen run file was re-executed with this bench version (same samples
> version, `--force`) to add the calibration fields; the previous bytes remain
> in git history. Embedding inference is not bit-reproducible: one near-tie
> (0.012 margin) flipped between the two runs, so the committed recall moved
> from 80/82 to 81/82. Read one run as one observation, not an exact replay.

## Upgrading the samples (v2)

When aliases accumulate, or the vision page set changes, regenerate deliberately:

```bash
# Read-only copies of the box's catalogue state (no secrets).
scp rumaq-vps:/var/lib/rumaq-scraper/catalog.json /tmp/catalog.json
scp rumaq-vps:/var/lib/rumaq-scraper/canonical-index.json /tmp/canonical-index.json

# 0 calls: the same deterministic 10-page lab plan, images fetched locally.
./scripts/ocr-lab.sh fetch --dest /tmp/ocr-pages --pages 10

# Writes the three sample files + version.json at v2 (refuses to redefine v1).
./scripts/bench.sh samples --version 2 \
  --catalog /tmp/catalog.json \
  --canonical /tmp/canonical-index.json \
  --pages-dir /tmp/ocr-pages
```

`bench.sh samples` refuses to regenerate an existing version number: an
append-only store cannot have v1 mean two sample sets. After a v2:

1. Archive the v1 run files in the PR that ships v2 (`git rm`), because they
   are not comparable with v2 and the store refuses a mixed set. They remain in
   git history at the commit that added them.
2. Re-run every model at v2 (one run each), then `report`.
3. Do not mix v1 and v2 runs in one report — the report refuses.

## Tests and gates

```bash
./scripts/test.sh bench          # 120 offline tests, fake clients only
./scripts/bench.sh status        # samples integrity + store inventory, no key
./scripts/style.sh --check       # formatting, lint, type-check
./scripts/github/ci.sh           # the full CI sequence, offline model-wise
```

CI runs the bench tests and `status`; it never runs a model. `run` is a
deliberate owner action.

## Caveats

- **Agreement is not truth.** Two models can agree and both be wrong. No human
  labels exist here: vision quality is bounded by the production validator's
  rules (rejects, banner guard, price/quote self-consistency), and embedding
  recall uses the frozen variant→canonical pairing as its only label. Vision
  rows are paired after normalising case, accents, punctuation and spacing, so a
  shared OCR error reads as agreement — read coverage and extra rows alongside
  price agreement, and treat the threshold (0.85) as a consistency filter, not
  a correctness proof.
- **The sample is small and alias-shaped** — 82 aliases (26 hard) on 2,032
  canonical names, 10 pages on 4 stores. Treat differences under a few points
  as noise, not a ranking.
- **The vision run needs the local pages.** Images are fetched at run time with
  `./scripts/ocr-lab.sh fetch --dest /tmp/ocr-pages --pages 10` (never
  committed); each image's SHA-256 is checked against the frozen sample before
  it is sent, so a stale copy fails instead of silently changing the benchmark.
- **Costs move.** Values are the provider's `usage.cost` at run time, not list
  prices; re-running later can change them. The embedding cost includes the
  canonical side and is dominated by it.
- **One attempt, no retries.** A 429/5xx/timeout is a failed page/batch and is
  reported as such. This is deliberate: a benchmark should not hide a flaky
  model behind retries.
- **Rollback is trivial.** This framework is additive; reverting the PR (or
  deleting a run file and re-running `report`) restores the previous state. Old
  evidence remains in git history.
