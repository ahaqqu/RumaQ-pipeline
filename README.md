# RumaQ-pipeline

Private multi-pipeline data-collection monorepo for RumaQ. Public app + ingest
backend live in [ahaqqu/RumaQ](https://github.com/ahaqqu/RumaQ); this repo holds
the pipelines that produce data for it, so anti-scraping posture, per-store
techniques and egress details stay out of the public tree.

## Layout

```
contract/           @rumaq/contract — vendored synced copy of the publish
                    contract (public source in RumaQ, pinned by
                    CONTRACT_SOURCE_SHA, CI-checked; never edit here)
groceries/scraper/  rumaq-scraper — the grocery price pipeline (moved
                    verbatim from RumaQ scraper/; Effect-TS, Bun, per-store
                    plugins: superindo, lotte-mart, hypermart, indomaret,
                    alfamart, astro)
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
