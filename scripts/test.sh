#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
SUITE="${1:-unit}"
shift || true

case "$SUITE" in
  unit)
    # Optional pipeline selector: `test.sh unit [groceries-scraper] [args...]`.
    if [[ "${1:-}" == "groceries-scraper" ]]; then
      shift
    fi
    cd "$ROOT_DIR" && exec bunx vp test --project groceries-scraper "$@"
    ;;
  decision-bench)
    # Offline unit tests for scripts/decision-bench/: the payload builder, the
    # report math and the retry/call-cap runner. Fake fetch only — no live
    # calls, no key required.
    cd "$ROOT_DIR" && exec bunx vp test --project decision-bench "$@"
    ;;
  bench)
    # Offline unit tests for groceries/scraper/scripts/bench/: the append-only store guards, CLI
    # parsing, vision request shape/parser reuse, embedding math and the report
    # math. Fake clients only — no live calls, no key required.
    cd "$ROOT_DIR" && exec bunx vp test --project bench "$@"
    ;;
  deploy-artifact)
    # Builds the exact archive deploy/groceries-vps.sh uploads and drives its
    # verifier with handcrafted bad tars (symlinks, browsers/, missing
    # bundles, oversized, ..): these failures would otherwise surface on the
    # box after the upload.
    exec bash "$ROOT_DIR/scripts/test/vps-deploy.sh" "$@"
    ;;
  contract-sync)
    # Offline tests for the vendored-contract sync and CI gate: fixtures are
    # vendored byte-for-byte, deleted fixtures disappear, and both gate modes
    # catch changed/removed/extra fixtures without touching GitHub.
    exec bash "$ROOT_DIR/scripts/test/contract-sync.sh" "$@"
    ;;
  *)
    echo "Usage: $0 [unit [groceries-scraper]|decision-bench|bench|deploy-artifact|contract-sync]"
    exit 1
    ;;
esac
