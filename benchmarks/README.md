# Model benchmark — vision + embedding + decision + verifier shadow (append-only)

**Status: framework + frozen v1 vision/embedding samples + the 10 committed page
images + 15 vision and 5 embedding runs, plus decision samples **v3** (taxonomy
v0.4) that are **unmeasured by owner decision**: the last measurement is v2 (3
arms, 500-name draw + 60 hand-labelled gold items, 3 × 541 = **1,623 calls,
$0.0919**), kept as frozen history under `decisions/superseded/v2/` with the v1
generation (1,632 calls, $0.0895) under `decisions/superseded/v1/`. A 3-call,
$0.000118 probe is the only live evidence for v3. The **verifier shadow** is a
separate, additive store (`verifier/`): 344 frozen pending review pairs, two
arms measured once each, the owner's 28 identity-pair labels scoring accuracy on
the signal-bearing set, and the keep-gemini-v2 decision — see
[docs/VERIFIER-SHADOW.md](../docs/VERIFIER-SHADOW.md).** Building the framework
and committing the pages made no live model call; the runs were executed
afterwards (with the exported key) and are committed as the evidence. Every test in the
suite uses a fake client/fetch, and `status` makes no request. Three of the
vision runs are the production model at three reasoning budgets (`default`,
`low`, `medium`) — the cost lever this benchmark exists to measure.

The point of the design is **additive runs**: adding a model later costs exactly
one run plus one re-report. Old models' run files are not re-run; the one
documented additive migration (the v2 gold-provenance backfill) is recorded under
Invariants, and the report is derived offline from the committed files.

The vision sample's 10 page images are **committed bytes** under
`benchmarks/samples/vision/` — they are the sample itself, not a cache — so a
fresh clone verifies and replays the benchmark with no lab fetch, no network
and no `$TMPDIR`. See [Reproducibility contract](#reproducibility-contract) for
why, and for the growth policy that keeps this honest.

## What is measured

- **Vision** — the 10 frozen brochure pages are replayed through the
  **production OCR path**: the prompt table (`getPrompt` in
  `src/ocr/vision.ts`), the generation config (`temperature 0`, `seed 42`), the
  reply parser (`parseOcrJson`) and the validator (`validateProduct`). The bench
  makes **one HTTP attempt per page** through the production OpenRouter client
  with `retries: 0`, so a call is a call and its latency/cost are attributable.
  `--reasoning off|low|medium|high` additionally bounds the model's thinking
  budget (`{ max_tokens: 0 }` / `{ effort }` on the wire); without the flag the
  request carries no `reasoning` field at all, exactly as every earlier run did.
- **Embedding** — the 82 frozen catalog name variants and the 2,032 canonical
  names are embedded in **batches of 100** through the production
  `/embeddings` client, then each variant's **top-1** pick over the canonical
  set is scored by cosine similarity (the production `cosineSimilarity`).
  Vectors are never written to disk. Each item keeps the top-1 score, the score
  of its **true** canonical entry and its best **wrong** entry — the
  positive/negative pair [`report`](#cosine-cutoff-calibration-why-the-threshold-in-src-configts-is-what-it-is)
  turns into the cosine-cutoff sweep that justifies the production threshold.
- **Decision** — one POST per name to OpenRouter's alpha **decisions** endpoint,
  with the byte-identical production body (`state: [name]`, `model`,
  `questions: kategoriQuestion()` — the sealed 49-bucket taxonomy is imported,
  never retyped). Every run covers the frozen **500-name draw** (agreement) and
  the **60-item hand-labelled gold set** (absolute accuracy), deduplicated by
  catalog entry id. The report measures gold accuracy with a 95% Wilson
  interval, cost per 1,000 decisions, p50/p95 latency, coverage, pairwise
  agreement raw and at confidence ≥ 0.60, the confidence-calibration gap, and
  the disagreement list. One attempt per name: a call is a call.
- **Verifier shadow** — two arms answer ONE question per borderline pair, _are
  these two listings the same product?_ over the frozen pending
  `match_review_items` rows: `production-gemini` replays the production
  verifier prompt (`buildVerifyPrompt` in `src/ocr/verify.ts`, imported) through
  the production chat path with `temperature 0` / `seed 42`, and `decider` asks
  the same rules through the decisions API as one two-criteria `choice`
  question with the two product names in `state`. The derived verdict is
  `yes` / `no` / `unresolved`. The owner labelled all 28 identity pairs
  (`verifier/labels/<date>.json`, pinned to the sample), so the report scores
  **accuracy** on the identity set and on the self-pair controls (labelled
  `same` by construction) while the wider queue remains an **agreement**
  measurement (`match_review_items` still has zero decided rows). The committed
  gemini run is prompt v1; the shipped v2 is measured by the #80 probe. The
  report's recommendation is the owner's **keep production-gemini v2** decision
  with its revisit triggers. The run measures its
  first 10 calls, projects the full-arm cost and refuses to continue above the
  budget (default $0.60); `--max-calls` may not truncate the frozen plan —
  a cap below it is refused before any call. A **variant probe**
  (`probe --task verifier`) runs three variants of the pinned pre-#80 production
  prompt — baseline, price-stripped, price-instructed — over 11 gapped controls
  - the 28 identity pairs + 20 seeded equal-price controls (177 calls), writes
    `verifier/probes/<date>-price-anchoring.json` and a generated note beside it;
    see [docs/VERIFIER-PRICE-ANCHORING.md](../docs/VERIFIER-PRICE-ANCHORING.md).

Run files keep the validator's **valid name + price pairs** per page so the
report can compute name/price agreement offline when a baseline is added later,
and (vision schema 2) the **raw reply text** of every page, so a parser or
prompt change can be re-scored offline instead of re-spent. Decision run headers
also pin the **gold file sha256** they were measured against and freeze the
`goldMeasured` counts, so a later gold re-seal cannot re-score an archived row.
Run files never contain image bytes, embedding vectors or a key.

## Layout

```
benchmarks/
  README.md                    this file
  samples/version.json         manifest: version, counts, file hashes, created, sources
  samples/vision-pages.json    10 pages {id, store, period, filename, path, bytes, sha256}
  samples/vision/<store>/<period>/<filename>
                               the 10 committed page images — the sample bytes
  samples/embedding-items.json 82 real variants {id, text, entryId, hard}
  samples/embedding-entries.json 2,032 canonical products {id, name}
  runs/vision/<model-slug>.json   one committed file per model run
  runs/vision/<model-slug>-reasoning-<setting>.json  one per reasoning budget
  runs/embedding/<model-slug>.json
  probes/<date>-<topic>.json      a deliberate live VISION-route probe: the exact
                               request shape, every raw transcript, per-page
                               cost/latency and the scoring rule (e.g. the
                               mistral-ocr engine, docs/OCR-ROUTE-BENCH.md)
  decisions/samples/version.json  decision manifest (v3): version, seed, draw rule,
                               taxonomy version/hash, file hashes, model-id
                               probe evidence, seal notes (why/what is measured)
  decisions/samples/names.json   500 drawn {id, name, sourceEntryId}
  decisions/samples/gold.json    60 hand-labelled items (name, expected slug,
                               taxonomy-quoting rationale, previousExpected
                               when a label moved) + the five v0.2
                               taxonomy-ambiguity exclusions (kept unscored)
  decisions/probes/<date>-<topic>.json  raw request/response of a deliberate live
                               probe (v0.4: the 3-call stationery check)
  decisions/runs/<model-slug>.json  one committed decision arm (active store; empty
                               while the committed samples are unmeasured)
  decisions/superseded/v<n>/<model-slug>.json
                               an earlier samples generation, kept as read-only
                               history the report prints superseded; its sample
                               manifest sits beside it at v<n>/samples/version.json
  decisions/report.md          generated offline; never hand-edited
  verifier/samples/version.json  verifier manifest: source table + EXACT query,
                               snapshot date, identity/self-pair counts, pairs
                               hash, the identity-pair rule
  verifier/samples/pairs.json    every frozen pending row: review columns plus
                               the contract pair verbatim
  verifier/probes/<date>-<topic>.json  a deliberate live probe's raw evidence: the
                               decisions question-type check, or the price-
                               anchoring variant probe (all 177 prompts, raw
                               responses, verdicts, costs, selection, spend gate)
  verifier/probes/<date>-<topic>.md    a generated note for a variant probe;
                               derived from the JSON, never hand-edited
  verifier/labels/<date>.json  the owner's verdict for every identity pair
                               (`same`/`different`, with notes), pinned to the
                               sample it was decided on; never a DB decided row
  verifier/runs/<model-slug>.json  one committed arm run (raw response, verdict,
                               latency, tokens, cost per pair)
  verifier/report.md           generated offline; never hand-edited
  report.md                    generated offline; never hand-edited
scripts/bench.sh               run | report | status | samples
groceries/scraper/scripts/bench/ TypeScript implementation + offline tests
                               (next to the OCR lab, same workspace deps)
```

`<model-slug>` is the model id lower-cased with every non-alphanumeric run
collapsed to a dash: `google/gemini-3.8-flash` →
`google-gemini-3-8-flash`. Two different ids with the same slug are refused
(slug collision), never silently overwritten.

A run's file identity is the model **plus its reasoning budget**: the same model
with `--reasoning off` writes
`google-gemini-3-8-flash-reasoning-off.json`, next to the default run's
`google-gemini-3-8-flash.json`. That is what lets one model appear several
times in the report without any run overwriting another, and the run file
records the budget it sent (`reasoning`, absent for the default) so the report
never has to guess from the file name.

## Engine probes (evidence, not runs)

A route that is not the production OCR path — a dedicated OCR engine that
returns a transcript instead of rows, a provider feature that has to be seen
once before it is believed — cannot be a vision run: the runner sends one image
to one chat model and scores the rows that come back. Such a route is probed
instead, and the evidence is committed under `probes/<date>-<topic>.json`: the
exact request shape, every raw response (transcripts included), per-page cost
and latency, the scoring rule, and the frozen sample it scored against. A probe
is a one-off observation, never a row in `report.md` and never a claim that a
route was benchmarked end to end. The first one is
`probes/2026-11-17-mistral-ocr-engine.json`, read in
[docs/OCR-ROUTE-BENCH.md](../docs/OCR-ROUTE-BENCH.md).

## Decision samples (v3, unmeasured)

The committed decision sample is **v3**: the same schema and the same 500-name
draw rule, re-sealed at taxonomy **v0.4**, which added the
`alat-tulis-kantor` stationery bucket (49 buckets) and removed the v0.3
`BUKAN kertas HVS…` negation from `tissue-towel` plus the stationery claim from
`lainnya`. **v3 is unmeasured by owner decision** — the owner asked for the one
changed item to be tested, not the benchmark re-run — so `decisions/runs/` is
empty and every committed arm row is history. The 3-call stationery probe under
`decisions/probes/` is the only live evidence; a v3 run would be 541 calls per
arm (the v3 draw is name-identical to v2's 500).

Re-sealing re-derives `names.json` from the documented rule and it came out
500/500 identical to the v2 draw: the two `Kertas Hvs` SKUs moved from `lainnya`
to `alat-tulis-kantor` together, the stratum count stayed 48, and the
largest-remainder allocation landed on the same names. Exactly one gold label
moved — g046 `Kertas Hvs A4 75gr` now expects `alat-tulis-kantor`, with
`previousExpected: "lainnya"` recording the old expectation — and the other 59
ids and slugs are unchanged; the five `excluded` rows stay unscored so the
anchor does not move.

The three v2 run files and the three v1 run files are **kept, not deleted**:
they live under `decisions/superseded/v2/` and `superseded/v1/` with their
records, totals and answers unchanged, and each generation's sample manifest at
`superseded/v<n>/samples/version.json` (the loader verifies the manifest bytes
against each run's `samples.manifestHash` and its `hashes.gold` against
`goldSha256`). The report reads each run's own sample seal and prints its row
marked `v2 (superseded)` / `v1 (superseded)` with the draw overlap (500/500 and
494/500), using the accuracy frozen in each run header rather than re-scoring it
against the v3 gold bytes. It also prints the seal notes verbatim, the gold
re-label and an "Unmeasured by decision" callout. The archive is read-only
history — `run` never writes there, and moving a generation in is a deliberate
PR action. See
[DECISION-BENCH.md](../docs/DECISION-BENCH.md#sample-v3-the-stationery-bucket-unmeasured-by-decision)
for what moved and why.

The decision draw is reproducible from the committed
`benchmarks/samples/embedding-entries.json` alone: stratum =
`classifyByRules(name) ?? "unmatched"` (the sealed rules head, not a model), one
name per non-empty stratum, the remaining 452 allocated in proportion to
stratum size by largest remainder, and within a stratum ascending
`sha256("<seed>:<sourceEntryId>")`. The seed and the rule are sealed in
`decisions/samples/version.json`; `loadDecisionSamples` re-runs the draw and
refuses a `names.json` that does not match it byte for byte. The same manifest
records `sourceSha256` (the catalog snapshot) and the taxonomy version/hash
(the exact `kategoriQuestion()` prompt identity).

The gold set is **hand-labelled from the sealed taxonomy text**, never from a
model's answers: each item carries the expected slug and a one-line rationale
quoting the bucket description it rests on, plus `previousExpected` when a
deliberate re-label moved it. The names the v0.2 taxonomy text could not decide
(car air freshener was claimed by both `pewangi-ruangan` and `otomotif`; baby
soap/shampoo straddled `popok-perlengkapan-bayi` and `alat-mandi`; a hair lotion
fits neither bucket text cleanly) are listed in `excluded` and are **not
scored** — v0.3 resolves four of them, but they stay unscored at v3 too. Exactly
one label moved at v0.4: g046 `Kertas Hvs A4 75gr` now expects
`alat-tulis-kantor`, with `previousExpected: "lainnya"`. The other 59 ids and
`expected` slugs are unchanged since v1. The `gold.json` bytes moved at the v2
re-seal (one rationale re-quoted) and at v3 (the re-label), so every run pins the
gold file it was measured against and archived accuracy is printed frozen
instead of re-scored. Two sealed buckets (`alas-kaki`, `cocok-tanam`) have no
unambiguous catalog entry in the frozen source and are therefore not represented
rather than padded with a synthetic name; `lainnya` has no scored item at v3
because its only anchor moved to `alat-tulis-kantor`. A new taxonomy version or a
changed gold set is a new samples version; scoring inputs are never edited in
place.

## Invariants

1. **Append-only run store.** A run file is written once. `run` refuses to
   overwrite an existing file for the same model AND reasoning setting unless
   `--force` (another reasoning setting is a different file, not an overwrite),
   and a forced re-run
   **prints a warning on stderr** naming the file and the samples version it
   replaces — the destructive path is never silent. `--force` is for a
   deliberate redo of the _same_ model at the _same_ samples version, and even
   then the previous bytes remain in git history. The single documented in-place
   change is the v2 gold-provenance backfill (PR #71): `goldSha256` and
   `goldMeasured` were added to the six committed decision run files without
   touching records, totals or answers. Run identity is therefore semantic — the
   records/totals/answers payload, verified by a canonical-subset hash — not the
   file's sha256. Any future migration must be recorded here the same way.
2. **One samples version per ACTIVE task store; older generations are archived.**
   A new run is refused when the active runs for that task were produced at a
   different `samples/version.json` version — a mixed active store cannot be
   compared. The decision task's active store is `benchmarks/decisions/runs/` at
   `benchmarks/decisions/samples/version.json`. An earlier generation is kept
   under `benchmarks/decisions/superseded/v<n>/`, still in git and still read by
   the report, which prints it marked `superseded` with the draw overlap and
   never ranks it against the current arms. `run` never writes to the archive.
   The archive is also allowed to be the _only_ evidence: at v3 every committed
   row is superseded and `runs/` is empty, which the report states as
   "unmeasured by decision" rather than treating as stale data to hide.
3. **The samples are frozen by hash.** `samples/version.json` carries a SHA-256
   for each sample file and the seal notes verbatim; every command verifies them
   before doing anything. Editing a sample file without deliberately regenerating
   it fails the load.
4. **Deterministic files.** Run JSON is serialized with sorted object keys at
   every depth, fixed array order and a trailing newline, written atomically
   (temp + rename). `report` uses no clock, so two renders of the same run
   files are byte-identical.
5. **One attempt per call.** The bench client is built with `retries: 0`; a
   call count equals a page/batch/name count. A transient failure is evidence
   (a failed page/batch/name), not something the bench retries silently.
6. **No secrets or vectors in a run file; the page bytes are the sample.** The
   run reads `OPEN_ROUTER_KEY` from the caller's exported environment only (the
   wrapper runs Bun with `--no-env-file`), never prints it, and records neither
   API keys nor embedding vectors. The vision page images ARE the frozen sample
   and are committed byte-for-byte under `benchmarks/samples/vision/`; a run
   verifies their size and SHA-256 against `vision-pages.json` before the first
   call. A run file records the raw reply text (schema 2), never image bytes.
7. **The report is derived.** `report.md` is generated from
   `benchmarks/runs/**`; hand edits are lost on the next `report` and are not
   part of the evidence.

## Samples: what is frozen, and the honest shortfall

| File                             |      Bytes | Content                                                                   |
| -------------------------------- | ---------: | ------------------------------------------------------------------------- |
| `samples/vision-pages.json`      |      3,237 | 10 pages across 4 stores (hypermart 3, indomaret 2, superindo 2, yogya 3) |
| `samples/vision/**` (10 images)  | 18,868,172 | the committed brochure pages; the vision sample bytes themselves          |
| `samples/embedding-items.json`   |     13,499 | 82 real variants; 26 marked `hard`                                        |
| `samples/embedding-entries.json` |    205,762 | 2,032 canonical products `{id, name}`                                     |
| `samples/version.json`           |        682 | v1 manifest + hashes + source snapshot provenance                         |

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

## Reproducibility contract

The benchmark is only evidence if the exact inputs can be recovered. For the
vision task the inputs are image bytes, and image bytes do not survive a URL:
a publisher can rotate a brochure, recompress a JPEG, or let a signed URL
expire, and `sha256` then describes a file nobody can obtain. This repository
therefore commits the pages.

**What is committed.** The 10 page images of v1, byte-for-byte, at
`benchmarks/samples/vision/<store>/<period>/<filename>` (18,868,172 bytes /
18.0 MiB), plus their identity in `samples/vision-pages.json`: the four plan
fields, the repo-relative `path`, the byte size, and the SHA-256. `version.json`
hashes that manifest like every other sample file. No re-encode, resize or
metadata strip happened on the way in — the committed bytes are the fetched
bytes.

**Why the bytes are the sample.** Every run verifies each page's size and
SHA-256 against the manifest before the first paid call, so a run either used
the committed bytes or did not run. `./scripts/bench.sh status` and
`run --task vision --dry-run` perform the same verification offline, which is
what a reviewer or a fresh clone can check without a key. The default pages
root is the repository (`page.path`); `--pages-dir <dir>` still overrides it
with an OCR-lab checkout (`<dir>/<store>/images/<period>/<filename>`) so the lab
flow keeps working. A mismatch fails loudly with the expected and actual
digests; it never falls back to a fetch.

**v1 was amended in place, not renumbered.** Adding `path`/`bytes` changes the
manifest bytes but not the sample identity: the same 10 pages, the same
SHA-256s, the same 82 items and 2,032 entries. `version.json` therefore stays at
**1** and its `hashes.visionPages` was re-sealed. A v2 would have made the run
store refuse all 10 committed v1 runs (and required re-spending to rebuild it)
for a change that scores exactly the same inputs. The `samples.manifestHash`
recorded in those runs is the pre-amendment manifest, which is honest
provenance and remains in git history at the commit that produced the runs.
Schema-1 run files still parse; see [Raw reply capture](#raw-reply-capture-run-schema-2).

**Growth policy and size.** v1 adds 18,868,172 bytes of images. A full
(`--no-local`, all-branch) bare clone's pack grows from **3.6 MiB to 21.2 MiB**
(measured at this head by deleting this branch's ref from the clone and
re-packing; the images are already compressed, so almost all of the 17.6 MiB
delta is the sample — the earlier ~24 MB estimate was an upper bound). That is acceptable for one frozen 10-page sample, and it is the
reason the pages are committed rather than fetched. **Revisit the decision when the sample set grows
much larger** (for example hundreds of pages, many sample versions, or
~100 MB+ of images): the alternatives then are a content-addressed archive
outside git or Git LFS, decided in a PR that states the new trade-off — not a
silent switch back to fetching. Per-version page sets never grow inside a
committed version: a new version gets a new directory (see
[Adding pages to a future version](#adding-pages-to-a-future-version)).

## Raw reply capture (run schema 2)

A vision run file now records `pages[].rawReply`: the provider's reply text
exactly as returned, ≈20 KB per page (≈200 KB per 10-page run; the lab replies
for this sample are 2–10 KB). A reply over the store's ceiling
(`RAW_REPLY_MAX_BYTES`, 64 KiB) is recorded as a failed page and its text is
**not** stored — truncating it would silently break the offline re-scoring this
capture exists for, and the run store is committed forever. `null` means no
reply text arrived (the call failed) or the reply was over the cap; `""` means a
paid empty reply, which production counts as a failed call. The field is
additive and versioned: new runs declare `schema: 2`, and the parser still
accepts `schema: 1` files, which must not carry the field. The report ignores
it.

This exists so a future parser, validator or prompt change can be re-scored
against the same replies offline — `pages[].rawReply` goes back through
`parseOcrJson` / `validateProduct` with no model call and no spend. It is
**not** a substitute for re-running when the _prompt_ changes: the reply is what
the old prompt produced, which is exactly what makes the comparison honest.

**Existing runs predate it and cannot be backfilled.** The runs committed
before this change — 10 when this was written, 15 once the five vision runs
landing in the companion store PR are counted — are schema 1. Their replies were
never written down; reconstructing them would mean re-spending those calls,
which this PR deliberately does not do. They remain valid, comparable evidence
with a permanent gap: their parser/prompt results cannot be re-scored offline.

## Running the benchmark later (exact sequence)

Prerequisite for a live run: `OPEN_ROUTER_KEY` exported in the calling shell —
the scripts never read a `.env` file and never print the key. Nothing else is
fetched: the vision pages are in the repository.

```bash
# 0 calls, 0 network: verify the sample bytes + the run store (no key needed)
./scripts/bench.sh status

# 0 calls, 0 network: verify every page and print the plan before spending
./scripts/bench.sh run --task vision --model google/gemini-3.8-flash --dry-run
./scripts/bench.sh run --task embedding --model qwen/qwen3-embedding-8b --dry-run
```

`status` and the vision dry run verify all 10 committed pages (size + sha256)
against `vision-pages.json`; either fails loudly if a byte changed or a file is
missing. To use a lab checkout instead, add `--pages-dir /tmp/ocr-pages` (the
same hash check applies).

### Vision — 5 models × 10 pages = 50 calls

These are the five models in the first committed comparison set: the production
model (the report's baseline) plus four cheap flash/nano models from other
providers. Adding a candidate later costs one run and one re-report, exactly
like any other model.

| Role             | OpenRouter id              |
| ---------------- | -------------------------- |
| Production model | `google/gemini-3.8-flash`  |
| OpenAI small     | `openai/gpt-5-nano`        |
| ByteDance small  | `bytedance/seed-1.6-flash` |
| Qwen flash       | `qwen/qwen3.7-flash`       |
| Z.ai flash       | `z-ai/glm-5.3-flash`       |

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

### The reasoning budget — the same model, less thinking

Cost on a vision page is dominated by **completion tokens**, and most of those
are the provider's reasoning tokens, not the JSON answer. The lever is the
request's `reasoning` field, which OpenRouter normalises across providers:

| `--reasoning` | Wire body              | Meaning                           |
| ------------- | ---------------------- | --------------------------------- |
| _(omitted)_   | no `reasoning` key     | the provider's own default budget |
| `off`         | `{ max_tokens: 0 }`    | do not reason                     |
| `low`         | `{ effort: "low" }`    | a bounded thinking budget         |
| `medium`      | `{ effort: "medium" }` | …                                 |
| `high`        | `{ effort: "high" }`   | …                                 |

```bash
# 20 calls: the production model with reasoning disabled, then bounded low.
./scripts/bench.sh run --task vision --model google/gemini-3.8-flash --reasoning off
./scripts/bench.sh run --task vision --model google/gemini-3.8-flash --reasoning low
```

Each setting is its OWN run file (see [Layout](#layout)); the report lists every
setting as a row and compares each against the default run. Nothing about the
prompt, the parser or the validator changes, so the rows are directly
comparable: a cheaper budget that mangles the output is visible as coverage
dropping, not hidden behind a cheaper price.

**What the measured budgets actually do** — the three committed 3.8-flash runs:

- **`low`** — $0.007710/page (**−62.1%**) and the same 140 valid rows, but the
  product **names** lose the brand and the pack size: `PRISTINE Water 400 ml` →
  `Water`, `NUTELLA Spread 680 gr` → `Spread`, `ROMA Malkist abon, cracker 126
  gr` → `Malkist abon, cracker`. All 30 of the default's rows that the report's
  0.85 name pairing drops have a `low` row on the same page **with the same
  price** whose words are a subset of the default's. So `78.6% covered` is name
  fidelity, not 30 missed promotions — and brand + pack size is exactly what the
  product matcher keys on, which is what makes the saving not free. The same 10
  pages also carry 11 `price_missing` rejects against the default's 0.
- **`medium`** — $0.020611/page (**+1.3%**) and the same rows at the same prices
  (the price set is identical on all 10 pages; the names differ only in
  spacing). That +1.3% hides per-page completion-token swings from −33% to
  +86%, so it is request-to-request noise, not a price difference: on this model
  the default budget already behaves like `medium`, so `medium` changes nothing
  and cannot save anything.
- **`off`** — no run file exists: the provider refuses it (below).

Read together: the only budget that changes the answer is `low`, it buys its
62% with the product names, and the report's coverage column is what shows it.

`off` is **refused by the provider for this model**, and it is recorded here as
a **probe, not a run**. The evidence is a **2-call probe on 2026-11-09** against
`google/gemini-3.8-flash` — **no page calls**, so no run file, no row in the
report. Both calls sent a body identical to a page request except for the
budget:

- `reasoning: { effort: "low" }` → **200**: the field shape is accepted;
- `reasoning: { max_tokens: 0 }` →
  `HTTP 400 {"error":{"message":"Reasoning is mandatory for this endpoint and cannot be disabled.","code":400}}`.

It is the _disable_ that this endpoint forbids, not the field. No run file can
exist for it — every page would 400 and `run` writes nothing when every page
fails — so the lever here is the effort level, not on/off. The flag still maps
`off` to `{ max_tokens: 0 }`: a future model that allows it needs no code change.
Do not read the missing `off` row as "reasoning off is as expensive as default".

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

Old run files are not re-run; the only in-place change is the recorded
provenance backfill (Invariant 1). The report recomputes every table and every
pairwise agreement from the committed evidence. That is the entire workflow.

## How to read the report

**Vision table** — the run file, the `Reasoning` budget it sent (`default` = no
`reasoning` field), calls ok (billable replies / attempts), valid rows (passed
the production validator), rejects by reason (the validator's own buckets, with
`banner_like` surfaced separately as banner rows), invalid JSON (paid replies
whose text carries no parseable array — an **empty** reply is a _failed call_,
exactly as in production, never invalid JSON), cost/page, cost per 1,000 valid
rows, p50 latency. Costs are the provider's `usage.cost`; unpriced calls are
counted, never estimated. `cost/page` divides by **successful** pages, so a call
that failed does not make a model look cheaper. The same model at two budgets is
two rows; when `--baseline` names a model id (not a run slug) it selects that
model's **default** run, never a variant whose file name happens to sort
first.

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
# Read-only copies of the box's catalogue state (in the private repo's checkout;
# never commit them and never point a script at a .env file).
#   catalog.json and canonical-index.json from the box's scraper state dir

# 0 calls: the same deterministic 10-page lab plan, images fetched locally.
./scripts/ocr-lab.sh fetch --dest /tmp/ocr-pages --pages 10

# Verifier shadow: both arms over the frozen queue, then the offline report.
./scripts/bench.sh run --task verifier --arm production-gemini \
  --model google/gemini-3.8-flash
./scripts/bench.sh run --task verifier --arm decider \
  --model perplexity/pplx-decider-v1.2
./scripts/bench.sh report --task verifier

# Price-anchoring variant probe (issue #80): plan first, then 177 calls.
./scripts/bench.sh probe --task verifier --dry-run
./scripts/bench.sh probe --task verifier --budget-usd 0.17

# Writes the three sample files + version.json at v2 (refuses to redefine v1).
./scripts/bench.sh samples --version 2 \
  --catalog /tmp/catalog.json \
  --canonical /tmp/canonical-index.json \
  --pages-dir /tmp/ocr-pages
```

`bench.sh samples` refuses to regenerate an existing version number: an
append-only store cannot have v1 mean two sample sets. A v2 must also be a
**new page directory**, never an edit of v1 (see the next section). After a v2:

1. Move the old decision run files to `benchmarks/decisions/superseded/v1/`
   (`git mv`, no rewrite) in the PR that ships v2: the active store must be
   empty or at v2 before a run is allowed, and the archive keeps the old evidence
   in the tree so the report can still print it. For a new vision/embedding page
   set, archive the previous runs per that task's convention.
2. Re-run every model at v2 (one run each), then `report`.
3. Do not mix generations inside `runs/`: the active store refuses it. The
   report reads `runs/` plus the archive and ranks only the current generation.

### Adding pages to a future version

The page set is frozen **per `version.json` version**. Adding or replacing a
page means a new samples version, a new manifest, and a new page directory —
never editing v1 in place, which would silently change bytes a committed run
already recorded.

1. Fetch the new 10-page set: `./scripts/ocr-lab.sh fetch --dest /tmp/ocr-pages-v2 --pages 10`.
2. Generate the v2 manifest with `./scripts/bench.sh samples --version 2 …` as
   above. Every page's `path` is written as
   `benchmarks/samples/vision/v2/<store>/<period>/<filename>`, so v1's paths are
   untouched.
3. Copy the images byte-for-byte to those exact paths (no re-encode, resize or
   metadata strip):
   ```bash
   jq -r '.[] | "\(.path)\t\(.store)/images/\(.period)/\(.filename)"' \
     benchmarks/samples/vision-pages.json |
   while IFS=$'\t' read -r path source; do
     mkdir -p "$(dirname "$path")"
     cp "/tmp/ocr-pages-v2/$source" "$path"
   done
   ```
4. `./scripts/bench.sh status` must print `10/10 verified` for the new
   version, and the committed-samples test recomputes every size and SHA-256
   from the files. Commit the images, the samples and the archived runs in one
   PR.
5. The generator refuses `--version 1` forever: v1 is sealed. If a new page is
   needed _without_ changing the scored set, it belongs in a later version, not
   in v1.

## Tests and gates

```bash
./scripts/test.sh bench          # 336 offline tests, fake clients only
./scripts/bench.sh status        # samples integrity + store inventory, no key
./scripts/style.sh --check       # formatting, lint, type-check
./scripts/github/ci.sh           # the full CI sequence, offline model-wise
```

CI runs the bench tests, `status`, a **fresh-clone proof** that repeats
`status` + `run --task vision --dry-run` + `run --task verifier --dry-run` with
an empty `$TMPDIR` and `OPEN_ROUTER_KEY` unset (then asserts the temp dir stayed
empty), and a **report-freshness check** that renders the verifier report offline
and requires it to equal the committed `report.md` byte for byte. It never runs a
model; `run` is a deliberate owner action. The unit suite includes
`fresh-clone.test.ts`, which runs the same two commands against the real
committed sample set with the key probe set to throw.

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
- **The vision pages are committed, and that is deliberate.** The 10 images
  (~18 MiB) live under `benchmarks/samples/vision/` and are verified by size and
  SHA-256 before the first paid call, so a stale or edited copy fails instead of
  silently changing the benchmark. `--pages-dir` still reads an OCR-lab
  checkout. See [Reproducibility contract](#reproducibility-contract) for the
  growth policy (revisit when the set grows much larger).
- **Raw replies only start at schema 2.** Runs committed before the capture
  existed have no `pages[].rawReply` and cannot be re-scored offline without
  re-spending; new runs carry it. The report does not depend on it.
- **Costs move.** Values are the provider's `usage.cost` at run time, not list
  prices; re-running later can change them. The embedding cost includes the
  canonical side and is dominated by it.
- **One attempt, no retries.** A 429/5xx/timeout is a failed page/batch and is
  reported as such. This is deliberate: a benchmark should not hide a flaky
  model behind retries.
- **Rollback is trivial.** This framework is additive; reverting the PR (or
  deleting a run file and re-running `report`) restores the previous state. Old
  evidence remains in git history.
