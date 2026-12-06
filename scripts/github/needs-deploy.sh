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
      'contract-v2'
      'package.json'
      'bun.lock'
      'scripts/'
    )
    # --no-renames keeps the changed set exact (ci-scope.sh parity, #171).
    # Default rename detection collapses a rename to one line holding only
    # the NEW path. The pathspecs here already keep the verdict rename-safe —
    # a rename out of the deploy paths surfaces as the old path's deletion
    # and a rename within them still prints a line — but with the flag every
    # rename is an explicit delete+add pair, so the verdict never depends on
    # git's rename pairing (and stays honest if it ever starts reading names).
    changed=$(git diff --name-only --no-renames "$BASE" "$HEAD" -- "${VPS_DEPLOY_PATHSPECS[@]}")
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
