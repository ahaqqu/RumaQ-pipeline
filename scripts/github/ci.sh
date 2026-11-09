#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/../.." && pwd)"

echo "=== CI: style check ==="
bash "$ROOT_DIR/scripts/style.sh" --check

echo "=== CI: groceries-scraper tests ==="
"$ROOT_DIR/scripts/test.sh" unit groceries-scraper

echo "=== CI: decision bench tests ==="
# Offline: payload builder, report math and the retry/call-cap runner against a
# fake fetch. The bench itself is a manual live run (docs/DECISION-BENCH.md).
"$ROOT_DIR/scripts/test.sh" decision-bench

echo "=== CI: bench tests ==="
# Offline: append-only store guards, CLI parsing, vision request shape/parser
# reuse, embedding batching/top-1 math and report math. Fake clients only.
"$ROOT_DIR/scripts/test.sh" bench

echo "=== CI: bench sample integrity ==="
# Zero network, no key: proves the committed samples match version.json and the
# run store is readable. `run` itself stays a deliberate owner action.
"$ROOT_DIR/scripts/bench.sh" status

echo "=== CI: VPS deploy artifact ==="
# Builds the exact archive deploy/groceries-vps.sh uploads and drives its
# verifier with handcrafted bad tars (symlinks, browsers/, missing bundles,
# oversized, ..): these failures would otherwise surface on the box after
# the upload.
bash "$ROOT_DIR/scripts/test/vps-deploy.sh"

echo "=== CI: audit ==="
bun audit --audit-level=critical

echo "=== CI: contract sync script tests ==="
# Offline: proves the sync/gate scripts catch changed, removed and extra
# fixtures before the real pinned gate downloads anything.
bash "$ROOT_DIR/scripts/test/contract-sync.sh"

echo "=== CI: contract sync check ==="
bash "$ROOT_DIR/scripts/github/check-contract-sync.sh"

echo "=== CI: passed ==="
