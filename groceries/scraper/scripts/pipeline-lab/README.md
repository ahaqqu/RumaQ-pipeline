# Pipeline lab (issue #161)

One command runs the **real** grocery pipeline end to end — discovery, fetch,
OCR, validation, matching, classification, payload build — in a throwaway state
directory with **publishing forced off**, and writes a machine-readable record
of what it saw, what it cost and what it would have published.

The lab imports `runPipeline` and the production modules; it never copies stage
logic. A change to the real pipeline changes the next lab run automatically.

It is not a prompt scorer (that is `scripts/ocr-lab.sh`, which compares prompt
variants on stored pages) and it never publishes.

```sh
./scripts/pipeline-lab.sh run --dry-run              # plan only: no key, no network, no writes
./scripts/pipeline-lab.sh run --stores=tip-top --seed-from=/path/to/state
./scripts/pipeline-lab.sh inspect .pipeline-lab/run-2026-11-18T01-02-03-456Z
```

## Quick start

```sh
# 1. See what would happen, without a key or a single write.
./scripts/pipeline-lab.sh run --dry-run

# 2. Run the real thing. A live run needs the key EXPORTED (never .env):
export OPEN_ROUTER_KEY=...            # the shell already owns this; the wrapper uses --no-env-file
./scripts/pipeline-lab.sh run \
  --stores=superindo \
  --seed-from=/path/to/a/copied/state \
  --max-calls=200

# 3. Read the artifacts.
ls .pipeline-lab/run-*/
./scripts/pipeline-lab.sh inspect .pipeline-lab/run-<timestamp>
```

A run needs two inputs beyond the key:

- **`--seed-from` with a `canonical-index.json`.** The pipeline fetches the
  canonical index on every run and falls back to a cached snapshot only when it
  is at most 48 h old. The lab's guard answers that fetch with a synthetic 503,
  so a fresh lab state dir has nothing to fall back to unless the seed supplies
  the snapshot — the run then fails at the match stage with the production error
  (`canonical index unavailable — no cached snapshot exists`). That failure is
  honest, not a lab bug: the production pipeline needs an index.
- **Bound the scope and the spend.** `--stores` narrows the run; `--max-calls`
  caps AI calls. A full nightly makes roughly 1,200 decision calls (one per
  distinct product name) plus OCR/verifier/embedding calls, so the default cap
  of 500 protects against a mistake rather than covering a full run; raise it
  deliberately. A full live run was measured at roughly $0.27 and ~30 minutes.

## Flags

| Flag                   | Meaning                                                                                               |
| ---------------------- | ----------------------------------------------------------------------------------------------------- |
| `--stores=SLUG,SLUG`   | Store scope passed to `runPipeline` (default: every configured store).                                |
| `--seed-from=DIR`      | Copy **only** the four global match caches from `DIR` (see below).                                    |
| `--out=DIR`            | Run directory (default `.pipeline-lab/run-<UTC timestamp>`); must be new or empty.                    |
| `--prompt-file=FILE`   | Candidate OCR prompt (UTF-8, non-empty). `{{store}}` is replaced with each store's slug when present. |
| `--model=ID`           | `OCR_MODEL` for this run.                                                                             |
| `--verifier-model=ID`  | `OCR_VERIFIER_MODEL` for this run.                                                                    |
| `--embedding-model=ID` | `EMBEDDING_MODEL` for this run.                                                                       |
| `--decision-model=ID`  | `DECISION_MODEL` for this run.                                                                        |
| `--max-calls=N`        | Hard AI-call cap across OCR, verifier, embedding and decision (default 500).                          |
| `--label=TEXT`         | Free text recorded in the artifacts (max 200 chars).                                                  |
| `--dry-run`            | Resolve and print the plan; no network, no key read, no files written.                                |

There is deliberately **no** `--publish`, `--live`, `--state-dir` or
`--no-seed`:

- publishing is forced off in code (`dryRun: true` is passed unconditionally);
- the state dir is always `<out>/state`, so a mistyped path cannot aim a run at
  production state;
- a cold start is the default — nothing is seeded unless `--seed-from` is given.

## Artifacts

`<out>/` holds four files (plus `state/`):

| File           | What it is                                                                                                                                                         |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `run.json`     | The machine-readable run record: full `PipelineStatus`, derived totals/timing/cost, effective config and prompt identity, seed provenance and the isolation proof. |
| `payload.json` | A copy of the real dry-run payload the pipeline wrote (the exact object that would have been POSTed).                                                              |
| `run.log`      | Every `runPipeline` log line plus the lab lifecycle, ISO-timestamped.                                                                                              |
| `summary.md`   | The human report rendered from `run.json` alone.                                                                                                                   |

`run.json` (labVersion 1) is shaped as:

```jsonc
{
  "labVersion": 1,
  "label": "candidate prompt v2",
  "startedAt": "...",
  "finishedAt": "...",
  "wallMs": 0,
  "commit": "<git rev-parse HEAD>",
  "exitCode": 0,
  "failure": null, // { code, message } on a failed run
  "stores": ["superindo"],
  "config": {
    "models": { "ocr": "...", "verifier": "...", "embedding": "...", "decision": "..." },
    "prompt": {
      "id": "ocr-brochure-v2",
      "hash": "sha256:...",
      "overrideFile": null,
      "overrideSha256": null,
    },
    "cap": { "maxCalls": 500, "used": 42, "byStage": { "ocr": 12 } },
  },
  "seed": {
    "from": "...",
    "files": [{ "name": "canonical-index.json", "bytes": 0, "sha256": "..." }],
    "missing": [],
    "canonicalIndexMissing": false,
  },
  "isolation": {
    "stateDir": "...",
    "dryRun": true,
    "publishMode": "dry-run",
    "fetchCalls": [{ "method": "GET", "url": "..." }],
    "mutatingCalls": 0,
  },
  "status": {/* the full PipelineStatus, exactly as status.json carries it */},
  "payload": { "file": "payload.json", "items": 0, "stores": [], "byStore": {} },
  "derived": {
    "items": 0,
    "rejects": 0,
    "reviewItems": 0,
    "match": { "exact": 0, "embedding": 0, "ai": 0, "solo": 0 },
    "itemsPerPage": 0,
    "timing": {
      "fetchMs": 0,
      "ocrMs": 0,
      "uploadMs": 0,
      "matchMs": 0,
      "taxonomyMs": 0,
      "publishMs": 0,
      "sleepMs": 0,
      "totalMs": 0,
    },
    "cost": {
      "totalUsd": 0,
      "byStage": { "ocr": 0, "verifier": 0, "embedding": 0, "decision": 0 },
      "perItemUsd": 0,
      "per1000ItemsUsd": 0,
      "costMissing": 0,
    },
  },
}
```

Notes on the derived numbers:

- **cost** is the provider's own `usage.cost` per billable reply, summed per
  stage (the same accumulator status.json records). `costMissing` counts
  replies that reported no cost, so the total is a floor when it is non-zero.
- **itemsPerPage** divides the items of the stores that actually OCR'd by their
  OCR'd pages; catalogue stores have no page and are excluded rather than
  divided by a brochure store's denominator.
- **wallMs** is the pipeline invocation's wall clock; `totalMs` is the
  pipeline's own stage clock — the two differ by Effect startup/teardown.
- The **prompt identity** is the lab's: an override records `id:
  "lab-candidate"` plus the template's hash and the file's sha256. The
  pipeline's own `status.ai` block keeps recording the SHIPPED prompt identity:
  the production change for this lab is a pure seam, and pretending status.json
  knows about candidate prompts would be a second, drifting truth.

`inspect` re-renders `summary.md` from an existing `run.json` and prints it; it
does not rerun, refetch or recompute anything. A `run.json` with a different
`labVersion` is refused (regenerate the run instead).

## Safety guarantees

The lab is built so a mistake costs a run, not production data:

1. **Publishing is forced off.** `runPipeline({ dryRun: true })` is passed
   unconditionally. There is no flag, env var or config that can publish. After
   every run the lab asserts `status.publish.mode === "dry-run"` when publish
   was reached.
2. **Every publish-side fetch is guarded.** The guarded `publishFetch` records
   `{method,url}` for every call and:
   - answers the canonical-index `GET` with a **synthetic 503**, so the pipeline
     takes its production cache-fallback path and never contacts the real
     ingest host;
   - throws a `LabIsolationError` on any POST/PUT/PATCH/DELETE (ingest, run
     report, R2/brochure upload) — and on any GET to another route.
     `run.json.isolation.mutatingCalls` must be 0; the lab fails itself if it is
     not. The lab's ingest endpoint is `https://pipeline-lab.invalid/...` (a
     reserved `.invalid` host) with a placeholder secret, so it never even reads
     the box's real ingest configuration.
3. **Fresh, isolated state.** The state dir is always `<out>/state`; `--out`
   must be new or empty. The run refuses to start if the state dir equals,
   contains or lives inside `groceries/scraper/state` or
   `/var/lib/rumaq-scraper` (symlinks are resolved first — including through the
   deepest existing ancestor of a `<out>/state` that does not exist yet), or if
   a `run.lock.json` sidecar names a live pid.
4. **The seed allowlist is four files.** `--seed-from` copies only
   `catalog.json`, `canonical-index.json`, `embeddings.json` and
   `category-cache.json`, as real copies (`copyFile`, never hardlinks or
   symlinks), recording each file's size and sha256 in `run.json.seed`. It never
   copies `status.json`, `run.lock*`, the outbox, `runs/`, per-store novelty
   state, images or `rejected-items.log`. A missing allowlisted file is
   reported and skipped.
5. **The call budget is a hard cap.** Every AI client (OCR, verifier,
   embedding, decision) is wrapped by one shared counter. The decision happens
   when the call runs, so retries are counted too. Past the cap the wrapper
   fails with the stage's own typed error (a non-retryable `OpenRouterError` or
   a `DecisionError`), so the run fails through the pipeline's normal path
   (a store failure, an embedding abort, a rules fallback) instead of the lab
   inventing a new failure. `run.json.config.cap` records the limit, the spend
   and the per-stage split. `RUMAQ_OCR_AUDIT` is forced off for the run (and
   restored afterwards): the shadow audit would spend that same budget on the
   shipped prompt and record a candidate-vs-shipped diff that is not a
   model-variance measurement.
6. **The credential is read, never printed.** A live run requires
   `OPEN_ROUTER_KEY` in the exported environment; the wrapper runs
   `bun --no-env-file`, so Bun never loads `.env`. The key is passed to the
   clients, appears in no log line, no run.json field and no error message.
   `--dry-run` never reads it.
7. **No command reporter, agent, lock acquisition or process entrypoint.** The
   lab calls `runPipeline` directly; it never runs `src/main.ts`, never writes a
   run report and never touches a run lock.

## Live run checklist

- [ ] `OPEN_ROUTER_KEY` exported in the shell (the wrapper will not read `.env`).
- [ ] A seed directory with a fresh `canonical-index.json` (≤ 48 h), or accept
      the honest match-stage failure.
- [ ] `--stores` narrowed to what you are measuring.
- [ ] `--max-calls` raised enough for the scope (a full nightly needs > 1,200
      calls; the default 500 is a guard, not a budget).
- [ ] Enough disk for `state/` (it holds the downloaded pages and the payload;
      a full run is bounded by `maxPages` per store, ~40 pages each).
- [ ] Expect roughly $0.27 and ~30 minutes for a full live run.

## Troubleshooting

| Symptom                                                                      | Cause / fix                                                                                |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `canonical index unavailable — no cached snapshot exists` at the match stage | No seeded `canonical-index.json`. Point `--seed-from` at a state dir that has a fresh one. |
| `pipeline-lab call budget exhausted`                                         | `--max-calls` too low for the scope; the message names the stage. Raise it.                |
| `--out ... is not empty`                                                     | Every run needs a fresh directory so the payload/state cannot mix. Use a new `--out`.      |
| `overlaps the production state dir`                                          | The `--out` you chose puts `<out>/state` in/over production state. Choose another path.    |
| `run.lock is held by live pid N`                                             | Another run (or a copied production state dir) is live. Stop it or use another `--out`.    |
| `inspect` refuses the directory                                              | `run.json` is missing, unparsable or from another `labVersion`.                            |

## Relationship to `scripts/ocr-lab.sh`

Both labs share the same OpenRouter transport and the same "exported key only"
rule, but they answer different questions:

- **`ocr-lab`** replays stored pages through the production prompt and a
  candidate prompt and scores agreement — stage-level prompt measurement with
  zero pipeline behaviour involved.
- **`pipeline-lab`** runs the whole pipeline once with a candidate prompt and
  reports the end-to-end result — items, rejects, match mix, timing, cost and
  the actual dry-run payload.

A prompt that wins in `ocr-lab` should still be confirmed end to end here
before it ships.
