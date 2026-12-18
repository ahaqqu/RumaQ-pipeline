#!/usr/bin/env bash
# scripts/v2-canonicalizer-benchmark.sh — OD4=A Campaign A Canonicalizer & Multimodal
# Decision Benchmark wrapper (ahaqqu/RumaQ#932 / RumaQ-pipeline#256).
#
# Defaults to --dry-run ($0 spend) unless --confirm-paid is explicitly passed.
# Enforces D4 off-git output hygiene on --out-dir, hard-refuses --publish,
# and never reads or prints .env files or GEMINI_API_KEY.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

usage() {
  cat <<'USAGE'
Usage: scripts/v2-canonicalizer-benchmark.sh [options]

OD4=A Campaign A Canonicalizer & Multimodal Decision Benchmark (36-item corpus).

Modes (default: --dry-run):
  --dry-run               Validate corpus & frozen pages; print plan (DEFAULT, $0 spend)
  --confirm-paid          Permit live AI calls under BudgetGuard caps

Options:
  --corpus=<path>         Path to exported Campaign A benchmark corpus JSON
  --freeze-dir=<dir>      Off-git freeze dir (default: ${RUMAQ_GOLD_FREEZE_DIR:-$HOME/.local/share/rumaq-gold/superindo-campaign-a})
  --out-dir=<dir>         Off-git benchmark out dir (default: ${RUMAQ_PILOT_OUT_DIR:-$HOME/.local/share/rumaq-gold/canonicalizer-benchmark})
  --max-spend-usd=<n>     Hard USD spend cap (default: 0.50)
  --max-calls=<n>         Hard AI call cap (default: 60)
  --batch-size=<n>        Canonicalizer batch size 1..50 (default: 18)
  --arms=<A,B,C>          Comma-separated arms to execute (default: A,B,C)
  -h, --help              Show this help text and exit

Refused:
  --publish / --publish=* Hard-refused (exit 2): benchmark never publishes.
  Any --out-dir inside a git working tree is refused (exit 2) by D4 hygiene.
USAGE
}

die() {
  local code=$1
  shift
  printf '[v2-canonicalizer-benchmark] %s\n' "$*" >&2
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

OUT_DIR="${RUMAQ_PILOT_OUT_DIR:-$HOME/.local/share/rumaq-gold/canonicalizer-benchmark}"
DRY_RUN_FLAG=0
CONFIRM_PAID_FLAG=0
PASS_ARGS=()

while [ "$#" -gt 0 ]; do
  case "$1" in
    -h | --help)
      usage
      exit 0
      ;;
    --publish | --publish=*)
      die 2 "refused: benchmark never publishes (--publish is forbidden)"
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
    --corpus=* | --freeze-dir=* | --max-spend-usd=* | --max-calls=* | --batch-size=* | --arms=*)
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

[ -n "$OUT_DIR" ] || die 2 "--out-dir must not be empty"
case "$OUT_DIR" in
  *$'\n'* | *$'\r'*)
    die 2 "--out-dir must not contain newline characters"
    ;;
esac

# --- D4 public-repo hygiene guard on --out-dir (fail closed) ------------------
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

command -v bun >/dev/null 2>&1 || die 2 "bun is required to run canonicalizer-benchmark"
exec bun "$ROOT_DIR/groceries/scraper/src/pilot/canonicalizer-benchmark.ts" "${PASS_ARGS[@]}"
