#!/usr/bin/env bash
set -euo pipefail

# ============================================================
# RumaQ-pipeline deploy – pipeline-scoped deploy entrypoint
# ============================================================
# Usage:
#   ./scripts/deploy.sh                           # groceries scraper → VPS
#   ./scripts/deploy.sh groceries vps             # explicit pipeline + target
#   ./scripts/deploy.sh groceries vps --dry-run   # build+plan the ship only
# ============================================================

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"

PIPELINE=""
TARGET=""
DRY_RUN=0
for arg in "$@"; do
  case "$arg" in
    --dry-run)
      DRY_RUN=1
      ;;
    *)
      if [[ -z $PIPELINE ]]; then
        PIPELINE="$arg"
      elif [[ -z $TARGET ]]; then
        TARGET="$arg"
      else
        echo "Unknown argument: $arg"
        echo "Usage: $0 [pipeline] [vps] [--dry-run]"
        exit 1
      fi
      ;;
  esac
done

PIPELINE="${PIPELINE:-groceries}"
TARGET="${TARGET:-vps}"

case "$PIPELINE:$TARGET" in
  groceries:vps)
    # Ship the groceries scraper artifact to the box (build -> verify ->
    # upload -> vps-deploy rumaq). Host configuration lives in ahaqqu/vps
    # rumaq/. Configuration via RUMAQ_VPS_* environment variables; see
    # scripts/deploy/groceries-vps.sh.
    if (( DRY_RUN )); then
      exec bash "$ROOT_DIR/scripts/deploy/groceries-vps.sh" --dry-run
    else
      exec bash "$ROOT_DIR/scripts/deploy/groceries-vps.sh"
    fi
    ;;
  *)
    echo "Unknown pipeline/target: '$PIPELINE $TARGET' (supported: groceries vps)"
    exit 1
    ;;
esac
