#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/../.." && pwd)"

echo "=== CI: style check ==="
bash "$ROOT_DIR/scripts/style.sh" --check

echo "=== CI: groceries-scraper tests ==="
"$ROOT_DIR/scripts/test.sh" unit groceries-scraper

echo "=== CI: VPS deploy artifact ==="
# Builds the exact archive deploy/groceries-vps.sh uploads and drives its
# verifier with handcrafted bad tars (symlinks, browsers/, missing bundles,
# oversized, ..): these failures would otherwise surface on the box after
# the upload.
bash "$ROOT_DIR/scripts/test/vps-deploy.sh"

echo "=== CI: audit ==="
bun audit --audit-level=critical

echo "=== CI: contract sync check ==="
bash "$ROOT_DIR/scripts/github/check-contract-sync.sh"

echo "=== CI: passed ==="
