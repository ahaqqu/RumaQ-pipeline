#!/usr/bin/env bash
# scripts/v2-recanonicalize-products.sh — OD1=A Product Re-Canonicalization Helper
# (ahaqqu/RumaQ#932 / RumaQ-pipeline#256).
#
# Modes:
#   --plan (default, --dry-run unless --confirm-paid) -> writes reviewable JSON/MD diff
#   --apply --diff=<path>                            -> PATCH /api/admin/products/:productId (0 LLM calls, never writes DB directly)
#
# Enforces D4 off-git output hygiene on --out-dir, hard-refuses --publish,
# and never reads or prints .env files or credentials.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

usage() {
  cat <<'USAGE'
Usage: scripts/v2-recanonicalize-products.sh [options]

OD1=A Product Re-Canonicalization Plan/Diff & Audited Admin PATCH Helper.

Modes:
  --plan                  Generate reviewable JSON/MD diff (default: --dry-run unless --confirm-paid)
  --apply                 Apply reviewed diff JSON via PATCH /api/admin/products/:productId (0 LLM calls)

Options:
  --dry-run               Preview plan or PATCH requests without LLM spend or HTTP mutations
  --confirm-paid          Permit paid Canonicalizer LLM calls in --plan mode
  --input=<path>          Exported products JSON for --plan
  --diff=<path>           Reviewed recanonicalize-diff.json for --apply
  --out-dir=<dir>         Off-git diff out dir (default: ${RUMAQ_PILOT_OUT_DIR:-$HOME/.local/share/rumaq-gold/recanonicalize-products})
  --base-url=<url>        Admin API base URL for --apply (default: ${RUMAQ_API_URL:-http://127.0.0.1:8787})
  --max-calls=<n>         Hard AI call cap in --plan (default: 20)
  --max-spend-usd=<n>     Hard USD cap in --plan (default: 0.25)
  --batch-size=<n>        Canonicalizer batch size 1..50 (default: 25)
  -h, --help              Show this help text and exit

Refused:
  --publish / --publish=* Hard-refused (exit 2).
  Any --out-dir inside a git working tree is refused (exit 2) by D4 hygiene.
USAGE
}

die() {
  local code=$1
  shift
  printf '[v2-recanonicalize-products] %s\n' "$*" >&2
  exit "$code"
}

resolve_path() {
  local target=$1
  if command -v realpath >/dev/null 2>&1 && realpath -m -- / >/dev/null 2>&1; then
    realpath -m -- "$target"
  elif command -v python3 >/dev/null 2>&1; then
    python3 -c 'import os, sys; print(os.path.realpath(sys.argv[1]))' "$target"
  else
    die 2 "cannot resolve path '$target': neither realpath -m nor python3 is available"
  fi
}

OUT_DIR="${RUMAQ_PILOT_OUT_DIR:-$HOME/.local/share/rumaq-gold/recanonicalize-products}"
DRY_RUN_FLAG=0
CONFIRM_PAID_FLAG=0
APPLY_FLAG=0
PASS_ARGS=()

while [ "$#" -gt 0 ]; do
  case "$1" in
    -h | --help)
      usage
      exit 0
      ;;
    --publish | --publish=*)
      die 2 "refused: --publish is forbidden"
      ;;
    --plan)
      PASS_ARGS+=("$1")
      ;;
    --apply)
      APPLY_FLAG=1
      PASS_ARGS+=("$1")
      ;;
    --dry-run)
      DRY_RUN_FLAG=1
      PASS_ARGS+=("$1")
      ;;
    --confirm-paid)
      CONFIRM_PAID_FLAG=1
      PASS_ARGS+=("$1")
      ;;
    --out-dir=*)
      OUT_DIR="${1#--out-dir=}"
      PASS_ARGS+=("$1")
      ;;
    --input=* | --diff=* | --base-url=* | --max-calls=* | --max-spend-usd=* | --batch-size=*)
      PASS_ARGS+=("$1")
      ;;
    *)
      die 2 "unknown flag or argument '$1' (see --help)"
      ;;
  esac
  shift
done

if [ "$DRY_RUN_FLAG" -eq 1 ] && [ "$CONFIRM_PAID_FLAG" -eq 1 ]; then
  die 2 "cannot combine --dry-run and --confirm-paid"
fi

if [ "$APPLY_FLAG" -eq 0 ]; then
  [ -n "$OUT_DIR" ] || die 2 "--out-dir must not be empty"
  case "$OUT_DIR" in
    *$'\n'* | *$'\r'*)
      die 2 "--out-dir must not contain newline characters"
      ;;
  esac

  command -v git >/dev/null 2>&1 || die 2 "git is required to enforce the D4 off-git guard"
  RESOLVED_OUT="$(resolve_path "$OUT_DIR")"
  if [ -e "$RESOLVED_OUT" ] && [ ! -d "$RESOLVED_OUT" ]; then
    die 2 "--out-dir exists and is not a directory: $RESOLVED_OUT"
  fi
  CHECK_DIR="$RESOLVED_OUT"
  while [ ! -d "$CHECK_DIR" ]; do
    PARENT_DIR="$(dirname "$CHECK_DIR")"
    [ "$PARENT_DIR" != "$CHECK_DIR" ] || break
    CHECK_DIR="$PARENT_DIR"
  done
  if [ -d "$CHECK_DIR" ] && git -C "$CHECK_DIR" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    die 2 "refused by D4 public-repo hygiene guard: --out-dir ($RESOLVED_OUT) must be outside any git repository"
  fi
fi

command -v bun >/dev/null 2>&1 || die 2 "bun is required to run recanonicalize-products"
exec bun "$ROOT_DIR/groceries/scraper/src/pilot/recanonicalize-products.ts" "${PASS_ARGS[@]}"
