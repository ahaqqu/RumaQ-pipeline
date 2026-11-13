#!/usr/bin/env bash
# OCR prompt lab — the one command surface for the owner review (manual action
# I). Everything lives in groceries/scraper/scripts/ocr-lab/; this wrapper only
# locates the repo and hands off to bun, so `./scripts/ocr-lab.sh help` works
# from any directory.
#
# Live runs read OPEN_ROUTER_KEY from the caller's environment. This script
# never reads an env file, never echoes the key, and spends nothing unless the
# `run` command is invoked without --dry-run.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
# --no-env-file is deliberate: Bun would otherwise auto-load .env and could
# turn a dry-run inspection into a live call. Only the caller's exported
# environment is trusted.
exec bun --no-env-file "$ROOT_DIR/groceries/scraper/scripts/ocr-lab/main.ts" "$@"
