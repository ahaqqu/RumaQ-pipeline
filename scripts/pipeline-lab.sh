#!/usr/bin/env bash
# Pipeline lab — one real pipeline run, isolated and forced dry-run (issue
# #161). Everything lives in groceries/scraper/scripts/pipeline-lab/; this
# wrapper only locates the repo and hands off to bun, so
# `./scripts/pipeline-lab.sh help` works from any directory.
#
# A live run reads OPEN_ROUTER_KEY from the caller's exported environment.
# This script never reads an env file, never echoes the key, and spends nothing
# under `--dry-run`. Publishing cannot be enabled: the lab passes
# `dryRun: true` unconditionally and guards every publish-side fetch.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
# --no-env-file is deliberate: Bun would otherwise auto-load .env, and a lab
# run must only trust the caller's exported environment (the same rule as
# scripts/ocr-lab.sh).
exec bun --no-env-file "$ROOT_DIR/groceries/scraper/scripts/pipeline-lab/main.ts" "$@"
