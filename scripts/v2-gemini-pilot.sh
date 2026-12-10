#!/usr/bin/env bash
# scripts/v2-gemini-pilot.sh — Phase 4 Gate C2 Gemini micro-pilot & review UI wrapper
# (ahaqqu/RumaQ-pipeline#240, parent ahaqqu/RumaQ#765).
#
# Defaults to --dry-run unless --execute (or --serve-review / --score-verified) is
# explicitly passed. Enforces Decision D4 off-git output hygiene, hard-refuses
# --publish, and never reads or prints .env files or GEMINI_API_KEY.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

usage() {
  cat <<'USAGE'
Usage: scripts/v2-gemini-pilot.sh [options]

Phase 4 Gate C2 Gemini micro-pilot & local side-by-side HTML Verification Studio.

Modes (default: --dry-run):
  --dry-run                    Validate freeze-dir & decision gold; print plan (DEFAULT, $0 spend)
  --execute                    Permit live AI calls for the selected --arm
  --serve-review               Start 127.0.0.1 side-by-side HTML Verification Studio (zero AI)
  --score-verified             Score saved ocr-high/ocr-medium outputs vs adjudicated gold labels

Options:
  --arm=<arm>                  ocr-high | ocr-medium | ocr-both | decision | all (default: all)
  --freeze-dir=<dir>           Off-git freeze dir (default: ${RUMAQ_GOLD_FREEZE_DIR:-$HOME/.local/share/rumaq-gold/superindo-campaign-a})
  --out-dir=<dir>              Off-git pilot out dir (default: ${RUMAQ_PILOT_OUT_DIR:-$HOME/.local/share/rumaq-gold/pilot-run})
  --max-ocr-spend-usd=<n>      Hard OCR spend cap in USD (default: 2.00)
  --max-decision-spend-usd=<n> Hard decision spend cap in USD (default: 0.25)
  --port=<n>                   Port for --serve-review on 127.0.0.1 (default: 4319)
  --subset=<path>              Override gold-subset-6.json path
  --manifest=<path>            Override manifest.json path
  --decision-gold=<path>       Override decision gold.json path
  -h, --help                   Show this help text and exit

Refused:
  --publish / --publish=*      Hard-refused (exit 2): Gate C2 pilot never publishes.
  Any --out-dir inside a git working tree (existing or non-existent subdir) is
  refused (exit 2) by the D4 public-repo hygiene guard.
USAGE
}

die() {
  local code=$1
  shift
  printf '[v2-gemini-pilot] %s\n' "$*" >&2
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

FREEZE_DIR="${RUMAQ_GOLD_FREEZE_DIR:-$HOME/.local/share/rumaq-gold/superindo-campaign-a}"
OUT_DIR="${RUMAQ_PILOT_OUT_DIR:-$HOME/.local/share/rumaq-gold/pilot-run}"
DRY_RUN_FLAG=0
EXECUTE_FLAG=0
SERVE_REVIEW_FLAG=0
SCORE_VERIFIED_FLAG=0
ARM="all"
MAX_OCR_SPEND=""
MAX_DECISION_SPEND=""
PORT=""
SUBSET_PATH=""
MANIFEST_PATH=""
DECISION_GOLD_PATH=""

while [ "$#" -gt 0 ]; do
  case "$1" in
    -h | --help)
      usage
      exit 0
      ;;
    --publish | --publish=*)
      die 2 "refused: Gate C2 pilot never publishes (--publish is forbidden)"
      ;;
    --dry-run)
      DRY_RUN_FLAG=1
      ;;
    --execute)
      EXECUTE_FLAG=1
      ;;
    --serve-review)
      SERVE_REVIEW_FLAG=1
      ;;
    --score-verified)
      SCORE_VERIFIED_FLAG=1
      ;;
    --arm=*)
      ARM="${1#--arm=}"
      ;;
    --freeze-dir=*)
      FREEZE_DIR="${1#--freeze-dir=}"
      ;;
    --out-dir=*)
      OUT_DIR="${1#--out-dir=}"
      ;;
    --max-ocr-spend-usd=*)
      MAX_OCR_SPEND="${1#--max-ocr-spend-usd=}"
      ;;
    --max-decision-spend-usd=*)
      MAX_DECISION_SPEND="${1#--max-decision-spend-usd=}"
      ;;
    --port=*)
      PORT="${1#--port=}"
      ;;
    --subset=*)
      SUBSET_PATH="${1#--subset=}"
      ;;
    --manifest=*)
      MANIFEST_PATH="${1#--manifest=}"
      ;;
    --decision-gold=*)
      DECISION_GOLD_PATH="${1#--decision-gold=}"
      ;;
    *)
      die 2 "unknown flag or argument '$1' (see --help)"
      ;;
  esac
  shift
done

MODE_COUNT=$((DRY_RUN_FLAG + EXECUTE_FLAG + SERVE_REVIEW_FLAG + SCORE_VERIFIED_FLAG))
if [ "$MODE_COUNT" -gt 1 ]; then
  die 2 "cannot combine mode flags (--dry-run, --execute, --serve-review, --score-verified)"
fi

[ -n "$FREEZE_DIR" ] || die 2 "--freeze-dir must not be empty"
case "$FREEZE_DIR" in
  *$'\n'* | *$'\r'*)
    die 2 "--freeze-dir must not contain newline characters"
    ;;
esac

[ -n "$OUT_DIR" ] || die 2 "--out-dir must not be empty"
case "$OUT_DIR" in
  *$'\n'* | *$'\r'*)
    die 2 "--out-dir must not contain newline characters"
    ;;
esac

# --- D4 public-repo hygiene guard on --out-dir (fail closed) ------------------
command -v git >/dev/null 2>&1 || die 2 "git is required to enforce the D4 off-git guard"

RESOLVED_OUT_DIR="$(resolve_path "$OUT_DIR")" ||
  die 2 "failed to resolve --out-dir '$OUT_DIR'"

[ "$RESOLVED_OUT_DIR" != "/" ] || die 2 "refusing --out-dir=/ as output destination"

if [ -e "$RESOLVED_OUT_DIR" ] && [ ! -d "$RESOLVED_OUT_DIR" ]; then
  die 2 "--out-dir '$RESOLVED_OUT_DIR' exists and is not a directory"
fi

check_dir="$RESOLVED_OUT_DIR"
while [ ! -e "$check_dir" ]; do
  parent_dir="$(dirname -- "$check_dir")"
  [ "$parent_dir" != "$check_dir" ] || break
  check_dir="$parent_dir"
done

[ -d "$check_dir" ] ||
  die 2 "nearest existing ancestor '$check_dir' of '$RESOLVED_OUT_DIR' is not a directory"

inside_wt="$(git -C "$check_dir" rev-parse --is-inside-work-tree 2>/dev/null || true)"
inside_git_dir="$(git -C "$check_dir" rev-parse --is-inside-git-dir 2>/dev/null || true)"
if [ "$inside_wt" = "true" ] || [ "$inside_git_dir" = "true" ]; then
  die 2 "D4 public-repo hygiene guard: refusing --out-dir '$RESOLVED_OUT_DIR' (inside git working tree at '$check_dir')"
fi

command -v bun >/dev/null 2>&1 || die 1 "bun is required to run the pilot CLI"

CLI_ARGS=(
  "--arm=$ARM"
  "--freeze-dir=$FREEZE_DIR"
  "--out-dir=$RESOLVED_OUT_DIR"
)

if [ "$EXECUTE_FLAG" = "1" ]; then
  CLI_ARGS+=("--execute")
elif [ "$SERVE_REVIEW_FLAG" = "1" ]; then
  CLI_ARGS+=("--serve-review")
elif [ "$SCORE_VERIFIED_FLAG" = "1" ]; then
  CLI_ARGS+=("--score-verified")
else
  CLI_ARGS+=("--dry-run")
fi

[ -z "$MAX_OCR_SPEND" ] || CLI_ARGS+=("--max-ocr-spend-usd=$MAX_OCR_SPEND")
[ -z "$MAX_DECISION_SPEND" ] || CLI_ARGS+=("--max-decision-spend-usd=$MAX_DECISION_SPEND")
[ -z "$PORT" ] || CLI_ARGS+=("--port=$PORT")
[ -z "$SUBSET_PATH" ] || CLI_ARGS+=("--subset=$SUBSET_PATH")
[ -z "$MANIFEST_PATH" ] || CLI_ARGS+=("--manifest=$MANIFEST_PATH")
[ -z "$DECISION_GOLD_PATH" ] || CLI_ARGS+=("--decision-gold=$DECISION_GOLD_PATH")

exec bun "$ROOT_DIR/groceries/scraper/src/pilot/cli.ts" "${CLI_ARGS[@]}"
