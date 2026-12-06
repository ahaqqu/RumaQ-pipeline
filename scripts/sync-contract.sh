#!/usr/bin/env bash
# scripts/sync-contract.sh — re-vendor the publish contracts from ahaqqu/RumaQ.
#
# The pipeline runs against pinned, vendored copies of the contracts:
#   - legacy v1 contract: contract/ (from RumaQ:contract/)
#   - v2 internal contract: contract-v2/ (from RumaQ:server/src/contract/, excluding *.test.ts)
#
# Contract changes are PR'd in RumaQ first; once merged, run this script with
# the merge SHA and open a pipeline PR — never edit contract/ or contract-v2/
# directly (the CI contract gate refuses manual vendored edits).
#
# Usage:
#   ./scripts/sync-contract.sh [--v1|--v2|--all] [rumaq-git-sha]
#     --v1 (default): mirror RumaQ:contract/ -> contract/
#     --v2:           mirror RumaQ:server/src/contract/ (minus *.test.ts) -> contract-v2/
#     --all:          mirror both contract/ and contract-v2/ from the same SHA
#     default SHA:    origin/main HEAD of ahaqqu/RumaQ (fetched fresh)
#     with SHA:       fetched by full SHA (or resolved from RumaQ main history
#                     when abbreviated) and verified before anything is written.
#
# Files are staged in a temp dir and swapped atomically once the complete
# extraction succeeds, so a failure never truncates or partially replaces a
# vendored file. Files deleted upstream disappear here too.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
RUMAQ_URL="${RUMAQ_URL:-https://github.com/ahaqqu/RumaQ.git}"

die() { printf 'sync-contract: %s\n' "$*" >&2; exit 1; }

usage() {
  awk 'NR == 1 { next } /^#/ { sub(/^# ?/, ""); print; next } { exit }' "$0"
}

TARGET_MODE="v1"
SHA=""
MODE_SET=0

while (($# > 0)); do
  case "$1" in
    --v1)
      [ "$MODE_SET" -eq 0 ] || die "specify at most one of --v1, --v2, --all"
      TARGET_MODE="v1"
      MODE_SET=1
      ;;
    --v2)
      [ "$MODE_SET" -eq 0 ] || die "specify at most one of --v1, --v2, --all"
      TARGET_MODE="v2"
      MODE_SET=1
      ;;
    --all)
      [ "$MODE_SET" -eq 0 ] || die "specify at most one of --v1, --v2, --all"
      TARGET_MODE="all"
      MODE_SET=1
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    -*)
      die "unknown option '$1' (usage: $0 [--v1|--v2|--all] [rumaq-git-sha])"
      ;;
    *)
      [ -z "$SHA" ] || die "unexpected extra argument '$1'"
      SHA="$1"
      ;;
  esac
  shift
done

# Fetch RumaQ main history (the default path, and how abbreviated SHAs are
# resolved — GitHub refuses fetching an abbreviation directly).
fetch_rumaq_main() {
  git -C "$ROOT_DIR" fetch "$RUMAQ_URL" main:refs/remotes/rumaq-upstream/main 2>/dev/null ||
    git -C "$ROOT_DIR" fetch "$RUMAQ_URL" main
}

if [[ -z $SHA ]]; then
  echo "==> Fetching ahaqqu/RumaQ origin/main"
  fetch_rumaq_main
  SHA="$(git -C "$ROOT_DIR" rev-parse FETCH_HEAD)"
else
  RAW_SHA="$SHA"
  SHA="${SHA,,}"
  if [[ ! $SHA =~ ^[0-9a-f]{4,40}$ ]]; then
    die "'$RAW_SHA' is not a git SHA — pass a commit SHA of ahaqqu/RumaQ (full 40-hex)"
  fi
  if (( ${#SHA} == 40 )); then
    # This repo does not carry RumaQ's objects: fetch the commit by full SHA
    # (works against GitHub for reachable commits) before resolving it.
    echo "==> Fetching ahaqqu/RumaQ@$SHA"
    if ! git -C "$ROOT_DIR" fetch "$RUMAQ_URL" "$SHA"; then
      die "could not fetch '$SHA' from $RUMAQ_URL (unknown or unreachable commit) — vendored contracts untouched"
    fi
  else
    echo "==> Abbreviated SHA given; fetching ahaqqu/RumaQ main history to resolve it"
    fetch_rumaq_main
  fi
fi

# Prove the object actually resolves in this repo's odb: a bare rev-parse
# accepts any 40-hex string without checking existence, and git show against
# a missing object would clobber the target files.
RESOLVED="$(git -C "$ROOT_DIR" rev-parse --verify --quiet "${SHA}^{commit}")" ||
  die "commit '$SHA' not found in ahaqqu/RumaQ after fetch — vendored contracts untouched"
SHA="$RESOLVED"

ACTIVE_STAGE_DIR=""
ACTIVE_OLD_DIR=""
ACTIVE_TARGET_DIR=""

cleanup() {
  if [ -n "$ACTIVE_OLD_DIR" ] && [ -e "$ACTIVE_OLD_DIR" ] && [ -n "$ACTIVE_TARGET_DIR" ] && [ ! -e "$ACTIVE_TARGET_DIR" ]; then
    mv "$ACTIVE_OLD_DIR" "$ACTIVE_TARGET_DIR" ||
      printf 'sync-contract: could not restore %s from %s\n' "$ACTIVE_TARGET_DIR" "$ACTIVE_OLD_DIR" >&2
  fi
  if [ -n "$ACTIVE_STAGE_DIR" ]; then
    rm -rf "$ACTIVE_STAGE_DIR"
  fi
}
trap cleanup EXIT

sync_one() {
  local mode="$1" sha="$2"
  local target_rel upstream_subpath sync_hint exclude_tests
  local -a required_files

  case "$mode" in
    v1)
      target_rel="contract"
      upstream_subpath="contract"
      required_files=(package.json tsconfig.json src/index.ts)
      exclude_tests=false
      sync_hint=""
      ;;
    v2)
      target_rel="contract-v2"
      upstream_subpath="server/src/contract"
      required_files=(package.json tsconfig.json index.ts wire.ts)
      exclude_tests=true
      sync_hint=" --v2"
      ;;
    *)
      die "internal error: unknown target mode '$mode'"
      ;;
  esac

  local target_dir="$ROOT_DIR/$target_rel"
  local stage_dir extracted stage_target old_target link fixtures

  echo "==> Vendoring ${target_rel}/ from ahaqqu/RumaQ@${sha}"

  stage_dir="$(mktemp -d "$ROOT_DIR/.sync-contract.XXXXXX")"
  stage_target="$stage_dir/target"
  old_target="$stage_dir/previous-target"
  ACTIVE_STAGE_DIR="$stage_dir"
  ACTIVE_OLD_DIR="$old_target"
  ACTIVE_TARGET_DIR="$target_dir"

  git -C "$ROOT_DIR" archive --format=tar "$sha" "$upstream_subpath" | tar -x -C "$stage_dir" ||
    die "could not extract ${upstream_subpath}/ from ahaqqu/RumaQ@${sha} — ${target_rel}/ untouched"
  extracted="$stage_dir/$upstream_subpath"
  [ -d "$extracted" ] ||
    die "ahaqqu/RumaQ@${sha} has no ${upstream_subpath}/ tree — ${target_rel}/ untouched"

  # Refuse symlinks before swapping: git archive stores symlinks verbatim, while
  # downstream tools and the contract gate forbid symlinked contract files.
  link="$(find "$extracted" -type l -print -quit)"
  [ -z "$link" ] ||
    die "ahaqqu/RumaQ@${sha} ${upstream_subpath}/ contains a symbolic link (${link#"$extracted"/}) — ${target_rel}/ untouched"

  if [ "$exclude_tests" = "true" ]; then
    find "$extracted" -type f -name '*.test.ts' -delete
  fi

  mv "$extracted" "$stage_target"

  local f
  for f in "${required_files[@]}"; do
    [[ -s "$stage_target/$f" ]] ||
      die "ahaqqu/RumaQ@${sha} has no non-empty ${upstream_subpath}/$f — ${target_rel}/ untouched"
  done

  printf '%s\n' "$sha" > "$stage_target/CONTRACT_SOURCE_SHA"
  cat >> "$stage_target/CONTRACT_SOURCE_SHA" <<EOF
# Vendored verbatim from ahaqqu/RumaQ ${upstream_subpath}/ at the SHA above (first line)
# via ./scripts/sync-contract.sh${sync_hint}. Never edit ${target_rel}/ directly — the CI
# check-contract-sync job compares this tree byte-for-byte with the pinned SHA.
EOF

  if [ -e "$target_dir" ]; then
    mv "$target_dir" "$old_target" ||
      die "could not move ${target_rel}/ aside — ${target_rel}/ untouched"
  fi
  if ! mv "$stage_target" "$target_dir"; then
    if [ -e "$old_target" ]; then
      mv "$old_target" "$target_dir"
    fi
    die "could not move the staged ${target_rel}/ into place — previous ${target_rel}/ restored"
  fi

  # Bun symlinks the workspace's dependencies into <target>/node_modules; that
  # install artifact is git-ignored and not part of the vendored contract, so
  # carry it over rather than forcing a bun install after every sync.
  if [ -d "$old_target/node_modules" ] && [ ! -e "$target_dir/node_modules" ]; then
    mv "$old_target/node_modules" "$target_dir/node_modules" ||
      echo "==> Warning: could not preserve ${target_rel}/node_modules; re-run bun install."
  fi

  ACTIVE_OLD_DIR=""
  ACTIVE_TARGET_DIR=""
  rm -rf "$stage_dir"
  ACTIVE_STAGE_DIR=""

  fixtures=0
  if [ -d "$target_dir/fixtures" ]; then
    fixtures="$(find "$target_dir/fixtures" -type f | wc -l | tr -d ' ')"
  fi
  echo "==> Vendored files changed in ${target_rel}/ (${fixtures} fixture(s)):"
  git -C "$ROOT_DIR" --no-pager status --short --untracked-files=all -- "$target_rel/"
}

case "$TARGET_MODE" in
  v1)
    sync_one v1 "$SHA"
    ;;
  v2)
    sync_one v2 "$SHA"
    ;;
  all)
    sync_one v1 "$SHA"
    sync_one v2 "$SHA"
    ;;
esac

echo "==> Done. Review the diff, run ./scripts/test.sh contract-sync and ./scripts/test.sh unit groceries-scraper, then open a PR."
