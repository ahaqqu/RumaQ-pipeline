# RumaQ-pipeline

Private multi-pipeline data-collection monorepo for RumaQ. Public app + ingest
backend live in [ahaqqu/RumaQ](https://github.com/ahaqqu/RumaQ); this repo holds
the pipelines that produce data for it, so anti-scraping posture, per-store
techniques and egress details stay out of the public tree.

## How it works

The pipeline collects current grocery prices from nine stores and publishes
them to RumaQ as one normalized snapshot. It runs nightly and can be triggered
on demand for selected stores; a dry-run produces the snapshot without sending
it.

### From brochure to RumaQ

```mermaid
flowchart LR
    A[Find current brochures] --> B[Download pages<br/>and skip unchanged ones]
    B --> C[OpenRouter vision<br/>extracts product rows]
    C --> D[Validate and match products;<br/>verify uncertain pairs]
    D --> E[Publish one snapshot<br/>to RumaQ]
```

Unchanged pages are skipped by content fingerprint. Fresh pages are read by
vision through OpenRouter, which returns structured product rows. The rows are validated,
matched against a persistent catalogue of products so the same item links
across stores, and published.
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
  pages. It is the primary model in a fallback chain (3.8 → 3.7 → 3.6 → 3.5
  Flash → 3.5 Flash-Lite, all as OpenRouter ids), so a quota, capacity or
  model-retirement problem moves to the next model instead of losing the
  night's run.
- **qwen/qwen3-embedding-8b (embeddings)** compares product names by meaning,
  so the same item is recognised across stores even when the wording differs.
  It was chosen by the committed benchmark (`benchmarks/report.md`): 98.8%
  recall@1 (26/26 hard) against gemini-embedding-001's 76.8% (21/26 hard) at
  ~11× lower cost per scored item. The on-disk cache is keyed by the model
  id, so the switch re-embeds the catalog once; the match cutoff was re-derived
  for the new model's similarity scale (see `benchmarks/README.md`
  §calibration).
- **google/gemini-3.8-flash (verifier)** answers YES/NO on pairs that are too
  close to match automatically but not confident enough to accept, preventing a
  wrong cross-store link. If the verifier is unavailable, the pair goes to
  review instead of being guessed.
- **OpenRouter decisions** (`perplexity/pplx-decider-v1.2` by default) assigns a
  product category to every run's items. The #48 benchmark over 200 real
  catalogue names picked this arm on the owner's "similar quality → cheaper"
  rule: 2.9x cheaper than `~typesafe/jev-latest` (the documented alternative,
  selectable with `DECISION_MODEL`) at 97.5% agreement when both models are
  confident. If the provider is unavailable, the pipeline falls back to fixed
  rules; low-confidence answers and disagreements are flagged for review.
  Category labelling never blocks publishing.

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
- An optional audit re-reads a sample of fresh pages with a second model and
  reports how often the two extractions agree.

### Supermarkets scraped

- **Brochure/vision:** Superindo, Lotte Mart, Hypermart, Indomaret, Yogya
- **Structured catalogue (no OCR):** Alfamart, Astro, Tip Top
- **Hybrid:** Hari-Hari (text posts + catalogue page scans)

## Layout

```
contract/           @rumaq/contract — vendored synced copy of the publish
                    contract, schemas and shared fixtures (public source in
                    RumaQ, pinned by CONTRACT_SOURCE_SHA, CI-checked against
                    the pinned tree byte-for-byte; never edit here)
groceries/scraper/  rumaq-scraper — the grocery price pipeline (moved
                    verbatim from RumaQ scraper/; Effect-TS, Bun, per-store
                    plugins: superindo, lotte-mart, hypermart, indomaret,
                    alfamart, astro, tip-top, hari-hari, yogya)
scripts/            shared deploy/test/style/CI entrypoints
benchmarks/         append-only vision + embedding + decision model benchmark:
                    frozen samples, committed run files, generated report
                    (README inside)
docs/               ARCHITECTURE.md (system architecture), DEPLOY.md (runbook),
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
./scripts/style.sh                         # vp check --fix
./scripts/style.sh --check                 # CI-style check
./scripts/deploy.sh groceries vps --dry-run # build + verify the artifact only
./scripts/deploy.sh groceries vps           # ship to the box (self-check + doctor gated)
```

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

## Deploy

The VPS deploy contract is byte-identical to RumaQ's: same artifact shape
(`dist/index.js`, `dist/agent.js`, `node_modules/playwright-core/`), same
`/srv/vps-incoming/rumaq.tar.gz` upload, same `sudo -n /usr/local/sbin/vps-deploy
rumaq` swap, same self-check + shared doctor gates. Host configuration (units,
timer, sudoers, root-only env) lives in [ahaqqu/vps](https://github.com/ahaqqu/vps)
`rumaq/` — see `docs/DEPLOY.md`.

CI: `.github/workflows/ci.yml` gates PRs (style, tests, artifact invariants,
audit, contract-sync check). It runs for opened, synchronized or
ready-for-review PRs that touch anything but docs — a docs-only PR, or a push
to a draft PR, runs the same gate locally through `./scripts/github/ci.sh`
instead of billing a runner. `.github/workflows/deploy-vps.yml` deploys on
pushes to `main` that touch the pipeline's world (the same path filter as
`scripts/github/needs-deploy.sh`, gated on `vars.VPS_HOST`);
`.github/workflows/contract-drift.yml` files an issue when RumaQ's contract
moves ahead of the vendored copy.

## Contract flow

`contract/` is a vendored, pinned copy of RumaQ's public `contract/` workspace
package — the whole tree, including `contract/fixtures/`. Contract changes are
PR'd in RumaQ first, then synced here with `./scripts/sync-contract.sh <sha>` —
a deliberate PR, never a floating upgrade. The pinned CI gate downloads the
source archive at `CONTRACT_SOURCE_SHA` and compares every file (so a fixture
deleted, added or edited by hand fails); the weekly drift job lists the
added/removed/changed files against RumaQ main.
