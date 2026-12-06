#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
exec bun --no-env-file "$ROOT_DIR/groceries/scraper/gold/verify.ts" "$@"
