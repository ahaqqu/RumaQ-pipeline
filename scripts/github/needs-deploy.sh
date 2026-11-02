#!/usr/bin/env bash
set -euo pipefail

# ============================================================
# needs-deploy.sh — decide whether a production deploy is needed
# ============================================================
# Used by CI (.github/workflows/deploy-vps.yml) to skip a deploy when a push
# to main only touches files the box cannot care about.
#
# Usage:
#   needs-deploy.sh <base_ref> <head_ref> [target]
#
#   target vps (default) — only the pipelines' world deploys the box: the
#          groceries/ pipelines, the vendored contract/, the workspace
#          manifests and the deploy path itself. Everything else (docs,
#          workflows, AGENTS.md) never reaches /srv/rumaq-scraper.
#
# Prints "true" or "false".
# ============================================================

BASE=${1:?base ref required}
HEAD=${2:?head ref required}
TARGET=${3:-vps}

# A zero base ref means the previous head of main is unknown
# (new branch or force push) — deploy to be safe.
if [[ $BASE =~ ^0+$ ]]; then
  echo "true"
  exit 0
fi

case "$TARGET" in
  vps)
    VPS_DEPLOY_PATHSPECS=(
      'groceries'
      'contract'
      'package.json'
      'bun.lock'
      'scripts/'
    )
    changed=$(git diff --name-only "$BASE" "$HEAD" -- "${VPS_DEPLOY_PATHSPECS[@]}")
    ;;
  *)
    echo "Unknown target: $TARGET (supported: vps)" >&2
    exit 1
    ;;
esac

if [[ -n $changed ]]; then
  echo "true"
else
  echo "false"
fi
