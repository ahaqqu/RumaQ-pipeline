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
CALLER_PWD="$PWD"
# `--names` is resolved against the CALLER's cwd before the wrapper changes into
# the repo: otherwise `--names sample.txt` would silently look in the repo root
# and report "names file not found" for a file the caller can see. The run dir
# keeps resolving against the repo root so `.decision-bench/` stays there.
ARGS=()
while [ "$#" -gt 0 ]; do
  case "$1" in
    --names)
      if [ "$#" -lt 2 ]; then
        ARGS+=("$1")
        shift
        break
      fi
      ARGS+=(--names "$(realpath -m -- "$2")")
      shift 2
      ;;
    --names=*)
      ARGS+=("--names=$(realpath -m -- "${1#*=}")")
      shift
      ;;
    *)
      ARGS+=("$1")
      shift
      ;;
  esac
done
cd "$ROOT_DIR"
# --no-env-file is deliberate: Bun would otherwise auto-load .env and could turn
# a dry-run inspection into a live call. Only the caller's exported environment
# is trusted.
exec bun --no-env-file "$ROOT_DIR/scripts/decision-bench/main.ts" ${ARGS[@]+"${ARGS[@]}"}
