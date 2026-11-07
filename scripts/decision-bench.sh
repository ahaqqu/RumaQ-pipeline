#!/usr/bin/env bash
# Decision bench — measure Jev against the Perplexity decider arms on the
# pipeline's real 48-bucket categorization task. Everything lives in
# scripts/decision-bench/; this wrapper only locates the repo, changes into it
# (so `.decision-bench/run-*` lands in the repo and is gitignored) and hands off
# to bun.
#
# Live runs read OPEN_ROUTER_KEY from the caller's environment. This script
# never reads an env file, never echoes the key, and spends nothing unless the
# `run` command is invoked (a call cap meters every attempt, retries included).
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT_DIR"
# --no-env-file is deliberate: Bun would otherwise auto-load .env and could turn
# a dry-run inspection into a live call. Only the caller's exported environment
# is trusted.
exec bun --no-env-file "$ROOT_DIR/scripts/decision-bench/main.ts" "$@"
