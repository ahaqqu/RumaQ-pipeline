# RumaQ-pipeline

Private multi-pipeline data-collection monorepo for RumaQ. Public app + ingest
backend live in [ahaqqu/RumaQ](https://github.com/ahaqqu/RumaQ); this repo holds
the pipelines that produce data for it, so anti-scraping posture, per-store
techniques and egress details stay out of the public tree.

## How it works

One run has three pipeline stages — **scrape → match → publish** — with an
at-least-once outbox between extraction and publish, and an optional taxonomy
pass after matching. The program is one Effect-TS CLI (`dist/index.js`) run by
the nightly systemd timer or on demand by the Scrape Now agent.

```mermaid
sequenceDiagram
    autonumber
    participant P as rumaq-scraper
    participant S as Store source
    participant G as Gemini
    participant W as RumaQ Worker
    participant D as D1 / R2

    P->>P: start: nightly timer or Scrape Now (--stores=…)
    P->>P: replay pending outbox batches
    loop each store — sequential, failure-isolated
        P->>S: fetch pages / items (plain, browser, proxy)
        Note over P,S: store kind: brochure · catalog · hybrid
        S-->>P: brochure pages or catalog items
        opt brochure pages
            P->>P: MD5 novelty gate
            P->>G: OCR fresh pages
            G-->>P: raw items
            P->>P: validate → append outbox
            P->>W: PUT brochure page (live only)
            W->>D: store brochure page
        end
        P->>P: checkpoint store state
    end
    P->>P: match against canonical catalog (gates 0–6)
    P->>P: optional taxonomy pass
    alt live run
        P->>W: POST ingest payload
        W->>D: upsert products + observations
        P->>W: POST run report
        W->>D: record run
    else dry-run
        P->>P: write payload-*.json
    end
    P->>P: write status.json
```

**Scrape.** A store plugin discovers the store's current offers through the
fetch ladder: plain HTTPS with a cookie jar by default, headless Chromium for
challenge-protected sites, and a per-store proxy as the Tier-3 lever. The
plugin then takes one of three shapes: **brochure** (download page images or
render PDF pages), **catalog** (read prices from structured DOM or JSON), or
**hybrid** (both, as Hari-Hari's text tweets plus scanned catalogue pages).
Brochure pages are filtered by an MD5 novelty gate; fresh pages go to Gemini
vision OCR and item validation. A challenged store with no proxy configured is
a green `needsProxy` skip, not a failed run, and store failures are isolated so
one cannot block the others.

**Match.** Every extracted item — including pending outbox batches replayed
from earlier failed runs — resolves against the persistent canonical catalog
with gates 0–6 (exact/brand/token, embeddings, price plausibility, AI
verification). Embedding or verifier outages degrade to fewer matches rather
than failing the run, because the OCR is already paid for. A taxonomy pass
after matching is optional (`RUMAQ_CATEGORY=shadow|on`) and off by default.

**Publish.** The run builds one contract-typed payload, validates it
producer-side, and POSTs it to `/api/internal/ingest/prices` with the bearer
secret; the Worker upserts products and observations into D1. A dry-run (the
default until `RUMAQ_PUBLISH=true`) writes `payload-*.json` to the state dir
instead. Only a successful live publish retires the outbox; brochure pages are
PUT to R2 through the same bearer channel. Every exit writes `status.json`, and
live runs post a run report to `/api/internal/ingest/runs` for the admin
monitor. Nightly failures are soft (exit 0, reported, retried next night);
scoped Scrape Now runs return the pipeline's real exit code.

**Triggers.** The nightly timer (owned by
[ahaqqu/vps](https://github.com/ahaqqu/vps) `rumaq/`) runs the CLI under
`flock run.lock`. Scrape Now goes through the Worker/D1 command queue: the
long-running agent polls every 15 s, claims one command, runs
`dist/index.js --publish --stores=<slugs>` under the same lock, and streams the
child's log back as events.

**State.** `RUMAQ_SCRAPER_STATE_DIR` (default `./state`;
`/var/lib/rumaq-scraper` on the VPS) holds per-store novelty state, the run
outbox, extracted images (pruned after 7 days), `catalog.json`,
`embeddings.json`, `category-cache.json`, and `status.json`.

## Layout

```
contract/           @rumaq/contract — vendored synced copy of the publish
                    contract (public source in RumaQ, pinned by
                    CONTRACT_SOURCE_SHA, CI-checked; never edit here)
groceries/scraper/  rumaq-scraper — the grocery price pipeline (moved
                    verbatim from RumaQ scraper/; Effect-TS, Bun, per-store
                    plugins: superindo, lotte-mart, hypermart, indomaret,
                    alfamart, astro, tip-top, hari-hari, yogya)
scripts/            shared deploy/test/style/CI entrypoints
docs/               ARCHITECTURE.md (scraper sections), DEPLOY.md (runbook),
                    plan/ (moved plans)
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
./scripts/style.sh                         # vp check --fix
./scripts/style.sh --check                 # CI-style check
./scripts/deploy.sh groceries vps --dry-run # build + verify the artifact only
./scripts/deploy.sh groceries vps           # ship to the box (self-check + doctor gated)
```

## Deploy

The VPS deploy contract is byte-identical to RumaQ's: same artifact shape
(`dist/index.js`, `dist/agent.js`, `node_modules/playwright-core/`), same
`/srv/vps-incoming/rumaq.tar.gz` upload, same `sudo -n /usr/local/sbin/vps-deploy
rumaq` swap, same self-check + shared doctor gates. Host configuration (units,
timer, sudoers, root-only env) lives in [ahaqqu/vps](https://github.com/ahaqqu/vps)
`rumaq/` — see `docs/DEPLOY.md`.

CI: `.github/workflows/ci.yml` gates PRs (style, tests, artifact invariants,
audit, contract-sync check); `.github/workflows/deploy-vps.yml` deploys on
pushes to `main` that touch the pipeline's world (gated on `vars.VPS_HOST`);
`.github/workflows/contract-drift.yml` files an issue when RumaQ's contract
moves ahead of the vendored copy.

## Contract flow

`contract/` is a vendored, pinned copy of RumaQ's public `contract/` workspace
package. Contract changes are PR'd in RumaQ first, then synced here with
`./scripts/sync-contract.sh <sha>` — a deliberate PR, never a floating
upgrade.
