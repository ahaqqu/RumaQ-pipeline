# Agent Instructions

- When chat to me, always start by "Ryōkai Mas-sama"
- Never ask user to run CLI commands, except shell scripts under `scripts/`.
- Do not read or display the contents of `.env` files. Env values live only in operator-owned files (on the box: root-only `/etc/rumaq/scraper.env`); repositories carry variable names only (`groceries/scraper/env.example`).
- `scripts/deploy.sh` is the single entrypoint for all deployments. Deploy the groceries scraper to the VPS via `./scripts/deploy.sh groceries vps` (run the `--dry-run` variant first when anything in the deploy path changed).
- When an AI or matching input is degraded such that published rows would be approximated (e.g. the embedding quota is exhausted), fail the run before publish instead of degrading — a failed night is retried, while wrong rows are harder to repair than a re-ingest.
- `scripts/test.sh` is the single entrypoint for all tests. Run `./scripts/test.sh unit groceries-scraper` (or `./scripts/test.sh deploy-artifact` for the artifact-invariant test).
- `scripts/style.sh` is the style entrypoint (`vp check`).
- When adding a pipeline, create `groceries/<name>/` (or `<domain>/<name>/`), add its test project to `vite.config.ts`, and never reach into another pipeline's folder.
- When the publish contract must change, PR `contract/src/index.ts` in [ahaqqu/RumaQ](https://github.com/ahaqqu/RumaQ) first; once merged, run `./scripts/sync-contract.sh <sha>` here and open a pipeline PR. Never edit `contract/` directly (the CI drift check refuses manual vendored edits).
- When changing the grocery taxonomy (bucket criteria text, bucket membership, or `TAXO_VERSION`), get the owner's explicit approval in the PR before merging; the taxonomy is owner-approved and sealed, and agents must not merge such a PR on their own.
- When changing host configuration (nginx, units, env path, sudoers), change it in [ahaqqu/vps](https://github.com/ahaqqu/vps) under `rumaq/`; never edit the box directly or add a second bootstrap/apply path here.
- Never commit and push directly to main branch, always use PR, except explicitly asked.
- When creating new shell scripts, add them to `.gitattributes` with `mode=755` — otherwise CI will fail with `Permission denied`.
- Before creating a PR, follow the `pr-creation` skill in the RumaQ repo (`.agents/skills/`).
- When a work unit is orchestrated by the manager, follow `/home/ahaqqu/Projects/RumaQ/.agents/skills/manager/SKILL.md` ([ahaqqu/RumaQ manager skill](https://github.com/ahaqqu/RumaQ/blob/main/.agents/skills/manager/SKILL.md)); this file wins on repo-specific rules.
- Follow `docs/BACKEND_CONVENTIONS.md` in the RumaQ repo for backend coding conventions; this repo has no frontend.
