#!/usr/bin/env bash
# Model benchmark — the append-only vision + embedding framework.
#
#   ./scripts/bench.sh run    --task vision|embedding|decision --model <id> [--force] [--dry-run]
#   ./scripts/bench.sh report [--task decision] [--baseline <id>[,<id>]] [--out <file|->]
#   ./scripts/bench.sh status
#   ./scripts/bench.sh samples --version <n> --catalog <catalog.json> \
#                              --canonical <canonical-index.json> [--pages-dir <dir>]
#   ./scripts/bench.sh samples --task decision --version <n> [--seed <s>] [--probes <f>] [--force]
#
# Everything lives in groceries/scraper/scripts/bench/ (TypeScript, tested
# offline) and
# benchmarks/ (frozen samples + committed run files). This wrapper only locates
# the repo and hands off to bun so `./scripts/bench.sh ...` works from anywhere.
#
# Live runs read OPEN_ROUTER_KEY from the CALLER's environment. --no-env-file is
# deliberate: Bun would otherwise auto-load .env and could turn a dry-run
# inspection into a live call. This script never reads an env file, never
# echoes the key, and spends nothing unless `run` is invoked without --dry-run.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT_DIR"
exec bun --no-env-file "$ROOT_DIR/groceries/scraper/scripts/bench/entry.ts" "$@"
