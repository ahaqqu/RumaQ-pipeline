# RumaQ-pipeline

Private multi-pipeline data-collection monorepo for RumaQ. Public app + ingest
backend live in [ahaqqu/RumaQ](https://github.com/ahaqqu/RumaQ); this repo holds
the pipelines that produce data for it, so anti-scraping posture, per-store
techniques and egress details stay out of the public tree.

## How it works

The pipeline collects current grocery prices from ten stores and publishes
them to RumaQ as one normalized snapshot. It runs nightly and can be triggered
on demand for selected stores; a dry-run produces the snapshot without sending
it.

### From brochure to RumaQ

```mermaid
flowchart LR
    A[Find current brochures] --> B[Download pages<br/>and skip unchanged ones]
    B --> C["Page OCR<br/>google/gemini-3.8-flash"]
    C --> D["Validate and match<br/>similarity: qwen/qwen3-embedding-8b<br/>verifier: google/gemini-3.8-flash"]
    D --> E["Categorize<br/>perplexity/pplx-decider-v1.2<br/>(sealed rules fallback)"]
    E --> R{"Flagged or unknown<br/>names"}
    R --> S["Research category<br/>deepseek/deepseek-v4.1-flash (web)"]
    R --> F[Publish one snapshot<br/>to RumaQ]
    S --> F
```

Unchanged pages are skipped by content fingerprint. Fresh pages are read by
`google/gemini-3.8-flash` through OpenRouter, which returns structured product
rows. The rows are validated, matched against a persistent catalogue of
products so the same item links across stores, and published.
Catalogue stores skip the brochure download and OCR steps — their prices
arrive as structured product data — but validation, matching and publishing
are shared. A catalogue store that renders product cards in a browser page
also captures each card as a small cropped screenshot, so the review evidence
shows the item even after the campaign page changes.

### What data is processed

- **Input:** brochure page images, pages rendered from brochure PDFs, or
  structured product cards and category pages, plus the store, campaign and
  observation date.
- **Extracted:** product name, brand, size/unit, selling price, original price
  when shown, promo text and promo period.
- **Derived:** one shared product identity across stores, unit and effective
  unit price, promo type, category, and the source page, brochure page
  image or item-card crop as evidence.

### Which models are used, and why

OpenRouter is the single AI access point: vision OCR and the match verifier
reach Google's models through it, the embedding sweep reaches Qwen's, and
product categories come from its decisions API
(`perplexity/pplx-decider-v1.2` by default, `~typesafe/jev-latest` selectable
with `DECISION_MODEL`), degrading to sealed rules when it is unavailable. One
credential (`OPEN_ROUTER_KEY`) and one usage/credit pool cover every AI call
the run makes.

- **google/gemini-3.8-flash (vision)** extracts product rows from brochure
  pages. It is the only vision model. A retryable failure (429, 5xx, timeout)
  is retried on the same id with backoff; when the retry ladder is spent the
  page, the store and the run fail visibly, and the next nightly re-ingests.
  That is deliberate: every call is paid now, and the owner's rule is to fail
  closed rather than produce less accurate data ("wrong data is hard to fix,
  reingest is easier"). The old 3.8 → 3.7 → 3.6 → 3.5 → 3.5-lite chain was
  written for OpenRouter's free tier, where a 429 meant "try another model or
  lose the night"; on the committed sample its lite rung covered 76.4%
  (107/140) of the 3.8-flash baseline's rows against 98.6% (138/140) even for
  the 3.6 rung ([benchmarks/report.md](benchmarks/report.md) §Agreement), so a
  silent degrade is exactly the failure mode to avoid. Changing the model is a
  deliberate act: `OCR_MODEL` pins one OpenRouter id, and the post-deploy
  self-check fails the deploy when the chat catalogue does not carry it.
- **qwen/qwen3-embedding-8b (embeddings)** compares product names by meaning,
  so the same item is recognised across stores even when the wording differs.
  It was chosen by the committed benchmark
  ([benchmarks/report.md](benchmarks/report.md)): 98.8% recall@1 (81/82; 26/26
  hard) against `google/gemini-embedding-001`'s 76.8% (63/82; 21/26 hard) at
  ~11× lower cost per scored item. The on-disk cache is keyed by the model id,
  so the switch re-embeds the catalog once; the match cutoff was re-derived for
  the new model's similarity scale (see
  [benchmarks/report.md](benchmarks/report.md) §Cosine-cutoff calibration).
- **google/gemini-3.8-flash (verifier)** answers YES/NO on pairs that are too
  close to match automatically but not confident enough to accept, preventing a
  wrong cross-store link. It is one model id (retried on the same id, no
  fallback — `OCR_VERIFIER_MODEL` overrides it), and if it is unavailable the
  pair goes to review instead of being guessed.
- **OpenRouter decisions** (`perplexity/pplx-decider-v1.2` by default) assigns a
  product category to every run's items. The committed decision benchmark
  ([benchmarks/decisions/report.md](benchmarks/decisions/report.md)) draws 500
  real catalogue names plus a 60-item hand-labelled gold set: at samples v2 /
  taxonomy v0.3, v1.2 answered 60/60, the cheaper
  `perplexity/pplx-decider-flash-v1.2` 59/60 (its one miss is the car-shampoo
  edge) and `~typesafe/jev-latest` 59/60 at $0.1118 per 1,000 decisions — 5.8×
  the flash arm's $0.0194 — so the default stays v1.2 on the owner's "similar
  quality → cheaper" rule. The samples are now **v3 / taxonomy v0.4**, which
  gives stationery its own `alat-tulis-kantor` bucket; the arms are deliberately
  **not re-measured** (owner decision), so those rows are frozen history and the
  report says so.
  `DECISION_MODEL` selects another arm. If the provider is unavailable, the
  pipeline falls back to sealed rules; rules-sourced labels are cached as
  upgrade candidates and re-asked on a later run, while low-confidence answers
  and rules disagreements are flagged for review. Category labelling never
  blocks publishing.
- **deepseek/deepseek-v4.1-flash (category research, pipeline #177)** re-asks
  the names the decision pass flagged (low confidence, a rules disagreement)
  or could not answer at all. ONE web-search call per unique name per taxonomy
  version (the answer caches like a classification), capped per run by
  `CATEGORY_RESEARCH_MAX_CALLS` (default 40, first-seen order) with a
  consecutive-failure breaker, on the model's web plugin so the answer is
  grounded in what the product actually is. At confidence ≥ 0.95 the
  researched answer publishes with NO review flag; below it the researched
  category publishes with the flag riding as before. Every failure — a
  timeout, a 429 past the sealed retry, an unparseable reply — leaves the
  first pass's answer untouched: the review queue keeps today's shape, and
  publishing is never blocked. `CATEGORY_RESEARCH_MODEL` selects another id,
  and the pass's spend meters into its own `ai.usage.research` stage.

### How accuracy is protected

- The extraction prompt fixes the output shape and price rules: the
  discounted price wins when two prices are shown, prices are integer rupiah,
  and no discount math is applied.
- Rows with a missing or invalid name or price are rejected and counted,
  never silently dropped. Units are cleaned, and impossible promo dates are
  dropped rather than published.
- Unchanged pages are skipped by content fingerprint, and matching is layered:
  exact name/brand/unit, then name similarity, then unit and price
  plausibility. Only confident candidates match automatically.
- Uncertain pairs get a verifier YES/NO; low-confidence answers, disagreements
  and failed verifications go to a human review queue. An unmatched item
  starts a new product entry instead of being forced onto an existing one.
- The final snapshot is validated before sending, and a retried publish cannot
  create a duplicate observation.
- An optional audit re-reads a sample of fresh pages with a shadow model (the
  same id by default; `RUMAQ_OCR_AUDIT_MODEL` names a different one for a
  cross-model diff) and reports how often the two extractions agree.

### Supermarkets scraped

- **Brochure/vision:** Superindo, Lotte Mart (dormant by default —
  `LOTTE_SOURCE=site` revives), Hypermart, Indomaret, Yogya
- **Structured catalogue (no OCR):** Alfamart, Astro, Tip Top, Lotte Grosir
  (the ordering site's wholesale catalog, `LOTTE_SOURCE=order` default)
- **Hybrid:** Hari-Hari (text posts + catalogue page scans)

## Layout

```
contract/           @rumaq/contract — vendored synced copy of the legacy v1 publish
                    contract, schemas and shared fixtures (public source in
                    RumaQ, pinned by CONTRACT_SOURCE_SHA, CI-checked against
                    the pinned tree byte-for-byte; never edit here)
contract-v2/        @rumaq/contract-v2 — vendored synced copy of RumaQ's v2
                    internal wire contract (server/src/contract/, minus
                    *.test.ts; pinned by CONTRACT_SOURCE_SHA, CI-checked
                    byte-for-byte; never edit here)
groceries/scraper/  rumaq-scraper — the grocery price pipeline (moved
                    verbatim from RumaQ scraper/; Effect-TS, Bun, per-store
                    plugins: superindo, lotte-grosir/lotte-mart (one per
                    LOTTE_SOURCE mode), hypermart, indomaret,
                    alfamart, astro, tip-top, hari-hari, yogya)
scripts/            shared deploy/test/style/CI entrypoints
benchmarks/         append-only vision + embedding + decision model benchmark:
                    frozen samples, committed run files, generated report
                    (README inside)
docs/               ARCHITECTURE.md (system architecture), DEPLOY.md (runbook),
                    TESTING.md (test entrypoints and temp-dir hygiene),
                    DECISION-BENCH.md (decision benchmark and the measured
                    decider selection), plan/ (moved plans)
```

Each future pipeline is one folder under its domain dir (`groceries/<name>/`,
`<domain>/<name>/`) plus a test project in `vite.config.ts` and, if it deploys
to the VPS, its own `scripts/deploy/<name>-vps.sh`. The root carries only
shared CI, shared scripts and the shared `contract/`.

## Commands

```sh
bun install
./scripts/test.sh unit groceries-scraper   # full pipeline test suite
./scripts/test.sh deploy-artifact          # artifact-invariant test
./scripts/test.sh contract-sync            # vendored-contract sync/gate tests
./scripts/test.sh bench                    # offline model-benchmark tests (vision,
                                           # embedding, decision)
./scripts/test.sh tmp-dirs                 # the temp-dir guard's own tests
./scripts/test.sh ci-scope                 # the CI gate scope classifier's tests
./scripts/style.sh                         # vp check --fix
./scripts/style.sh --check                 # CI-style check
./scripts/deploy.sh groceries vps --dry-run # build + verify the artifact only
./scripts/deploy.sh groceries vps           # ship to the box (self-check + doctor gated)
./scripts/pipeline-lab.sh run --dry-run     # plan a real dry-run lab run (no key, no writes)
```

Both entrypoints run everything inside one run-scoped `TMPDIR`, sweep the
`rumaq-*` directories an older killed run left in the temp root, and fail the run
when a state directory survived it (issue #70). Tests create state dirs with
`tempStateDir()`, never with a raw `mkdtemp`. See `docs/TESTING.md`.

The decision benchmark is part of the same append-only model benchmark:
`./scripts/bench.sh run --task decision --model <id>` writes one committed run
file per arm under `benchmarks/decisions/runs/`, and
`./scripts/bench.sh report --task decision` derives the accuracy/agreement
report offline. The frozen 500-name draw, the hand-labelled gold set and the
measured verdict live in `benchmarks/decisions/` and `docs/DECISION-BENCH.md`.

The model benchmark is append-only:
`./scripts/bench.sh run --task vision|embedding --model <id>` writes one
committed run file under `benchmarks/runs/`, and
`./scripts/bench.sh report` derives the Markdown tables offline from those files.
Adding a model is one run + one re-report; old runs are never rewritten. Frozen
samples, invariants and the later run sequence live in `benchmarks/README.md`.

## Pipeline lab

`./scripts/pipeline-lab.sh run` executes the **real** pipeline once — discovery,
fetch, OCR, matching, classification, payload build — against a throwaway state
directory with publishing forced off, then writes `run.json`, `payload.json`,
`run.log` and `summary.md` under `.pipeline-lab/run-<UTC timestamp>/`. It imports
`runPipeline` and the production modules (nothing is copied), so a pipeline
change shows up in the next lab run. Use it to measure items, rejects, match
mix, per-stage time and provider-reported cost, and to try a candidate OCR
prompt (`--prompt-file`) or model ids end to end.

Safety: publishing is forced off and every publish-side fetch is guarded (the
canonical-index GET gets a synthetic 503, anything else fails loudly); the state
dir must be fresh and cannot overlap production state; `--seed-from` copies only
the four global match caches; one shared `--max-calls` cap covers every AI stage.
A live run needs `OPEN_ROUTER_KEY` exported (the wrapper never reads `.env`), and
a seeded `canonical-index.json` — the pipeline requires one before matching.
`--dry-run` needs no key and writes nothing. Full usage, artifacts and limits:
[groceries/scraper/scripts/pipeline-lab/README.md](groceries/scraper/scripts/pipeline-lab/README.md).

## Deploy

The VPS deploy contract is byte-identical to RumaQ's: same artifact shape
(`dist/index.js`, `dist/agent.js`, `node_modules/playwright-core/`), same
`/srv/vps-incoming/rumaq.tar.gz` upload, same `sudo -n /usr/local/sbin/vps-deploy
rumaq` swap, same self-check + shared doctor gates. Host configuration (units,
timer, sudoers, root-only env) lives in [ahaqqu/vps](https://github.com/ahaqqu/vps)
`rumaq/` — see `docs/DEPLOY.md`.

CI: `.github/workflows/ci.yml` gates PRs, sized to the change by
`scripts/github/ci-scope.sh` (verdicts CI-tested by
`./scripts/test.sh ci-scope`): a docs/markdown-only PR runs the style gate only
(`./scripts/style.sh --check` — a docs-only merge can still break `vp check`),
and everything else runs the full gate (style, tests, artifact invariants,
audit, contract-sync check). A push to a draft PR runs nothing on the runner;
the same gate runs locally through `./scripts/github/ci.sh` instead of billing
one. `.github/workflows/deploy-vps.yml` starts on every push to `main` and
deploys on the "true" verdict of `scripts/github/needs-deploy.sh` — the one
deploy-decision gate since #173 dropped the push path filter (gated on
`vars.VPS_HOST`);
`.github/workflows/contract-drift.yml` files an issue when RumaQ's contract
moves ahead of the vendored copy.

Dependabot (`.github/dependabot.yml`) keeps the bun workspace and the workflow
actions current: grouped minor/patch PRs daily, actions weekly, each one through
the same CI gate as any other PR. `valibot` is excluded on purpose — it is the
contract's only dependency, and the contract gate refuses a hand-edited
`contract/package.json`, so a bump arrives here through RumaQ and
`./scripts/sync-contract.sh` instead.

## Contract flow

`contract/` is a vendored, pinned copy of RumaQ's frozen legacy `contract/`
workspace package, and `contract-v2/` is a vendored, pinned copy of RumaQ's v2
`server/src/contract/` package (excluding `*.test.ts`), including
`fixtures/internal/`. Contract changes are PR'd in RumaQ first, then synced here
with `./scripts/sync-contract.sh <sha>` (or `--v2 <sha>` / `--all <sha>`) — a
deliberate PR, never a floating upgrade. The pinned CI gate downloads the source
archive at each `CONTRACT_SOURCE_SHA` and compares every file (so a fixture
deleted, added or edited by hand fails); the weekly drift job lists the
added/removed/changed files against RumaQ main across both packages.
