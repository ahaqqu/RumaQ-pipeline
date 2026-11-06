#!/usr/bin/env bash
# scripts/sync-contract.sh — re-vendor the publish contract from ahaqqu/RumaQ.
#
# The pipeline runs against a pinned, vendored copy of the public contract
# (contract/CONTRACT_SOURCE_SHA). Contract changes are PR'd in RumaQ first;
# once merged, run this script with the merge SHA and open a pipeline PR —
# never edit contract/ directly (the CI contract gate refuses manual vendored
# edits).
#
# Usage:
#   ./scripts/sync-contract.sh [rumaq-git-sha]
#     default: origin/main HEAD of ahaqqu/RumaQ (fetched fresh)
#     with SHA: fetched by full SHA (or resolved from RumaQ main history when
#       abbreviated) and verified to exist before anything is written.
#
# The whole contract/ tree is mirrored verbatim — package.json, tsconfig.json,
# src/index.ts and contract/fixtures/** today, plus any file a later contract
# revision adds. Files are staged in a temp dir and contract/ is only swapped
# once the complete extraction succeeded, so a failure never truncates or
# partially replaces a vendored file. Fixtures deleted upstream disappear here
# too (the swap replaces the tree; no stale fixture can linger).
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
CONTRACT_DIR="$ROOT_DIR/contract"
RUMAQ_URL="${RUMAQ_URL:-https://github.com/ahaqqu/RumaQ.git}"
# Files the pipeline imports; a contract revision missing any of them is not
# vendorable, and this check runs before contract/ is touched.
REQUIRED_FILES=(package.json tsconfig.json src/index.ts)

die() { printf 'sync-contract: %s\n' "$*" >&2; exit 1; }

# Fetch RumaQ main history (the default path, and how abbreviated SHAs are
# resolved — GitHub refuses fetching an abbreviation directly).
fetch_rumaq_main() {
  git -C "$ROOT_DIR" fetch "$RUMAQ_URL" main:refs/remotes/rumaq-upstream/main 2>/dev/null ||
    git -C "$ROOT_DIR" fetch "$RUMAQ_URL" main
}

SHA="${1:-}"
if [[ -z $SHA ]]; then
  echo "==> Fetching ahaqqu/RumaQ origin/main"
  fetch_rumaq_main
  SHA="$(git -C "$ROOT_DIR" rev-parse FETCH_HEAD)"
else
  SHA="${SHA,,}"
  if [[ ! $SHA =~ ^[0-9a-f]{4,40}$ ]]; then
    die "'$1' is not a git SHA — pass a commit SHA of ahaqqu/RumaQ (full 40-hex)"
  fi
  if (( ${#SHA} == 40 )); then
    # This repo does not carry RumaQ's objects: fetch the commit by full SHA
    # (works against GitHub for reachable commits) before resolving it.
    echo "==> Fetching ahaqqu/RumaQ@$SHA"
    if ! git -C "$ROOT_DIR" fetch "$RUMAQ_URL" "$SHA"; then
      die "could not fetch '$SHA' from $RUMAQ_URL (unknown or unreachable commit) — contract/ untouched"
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
  die "commit '$SHA' not found in ahaqqu/RumaQ after fetch — contract/ untouched"
SHA="$RESOLVED"
echo "==> Vendoring contract/ from ahaqqu/RumaQ@$SHA"

# Extract everything into a temp dir next to the repo first (same filesystem,
# so the final swap is a plain rename); contract/ is only mutated once the
# whole extraction succeeded.
STAGE_DIR="$(mktemp -d "$ROOT_DIR/.sync-contract.XXXXXX")"
STAGE_CONTRACT="$STAGE_DIR/contract"
trap 'rm -rf "$STAGE_DIR"' EXIT
mkdir -p "$STAGE_CONTRACT"

# Every file at the pinned commit under contract/, NUL-separated so an unusual
# filename cannot split an entry. -r means files only (a bare tree entry such
# as contract/fixtures would otherwise be read as a blob).
PATHS=()
while IFS= read -r -d '' path; do
  PATHS+=("$path")
done < <(git -C "$ROOT_DIR" ls-tree -r --name-only -z "$SHA" -- contract/)
(( ${#PATHS[@]} > 0 )) ||
  die "ahaqqu/RumaQ@$SHA has no contract/ tree — contract/ untouched"

for path in "${PATHS[@]}"; do
  [[ $path == contract/* ]] || die "unexpected path '$path' under contract/ — contract/ untouched"
  rel="${path#contract/}"
  # Defense in depth: git normalises tree paths, so '..' or an absolute path
  # here would mean the object stream is not what ls-tree reports.
  case "/$rel/" in
    */../* | */./*) die "refusing suspicious path '$path' — contract/ untouched" ;;
  esac
  mkdir -p "$STAGE_CONTRACT/$(dirname "$rel")"
  git -C "$ROOT_DIR" cat-file blob "$SHA:$path" > "$STAGE_CONTRACT/$rel" ||
    die "could not extract $path from ahaqqu/RumaQ@$SHA — contract/ untouched"
done

for f in "${REQUIRED_FILES[@]}"; do
  [[ -s "$STAGE_CONTRACT/$f" ]] ||
    die "ahaqqu/RumaQ@$SHA has no non-empty contract/$f — contract/ untouched"
done

printf '%s\n' "$SHA" > "$STAGE_CONTRACT/CONTRACT_SOURCE_SHA"
cat >> "$STAGE_CONTRACT/CONTRACT_SOURCE_SHA" <<'EOF'
# Vendored verbatim from ahaqqu/RumaQ contract/ at the SHA above (first line)
# via ./scripts/sync-contract.sh. Never edit contract/ directly — the CI
# check-contract-sync job compares this tree byte-for-byte with the pinned SHA.
EOF

# Swap the complete staged tree in. Moving the old tree aside first keeps the
# failure window to two renames on the same filesystem; if the second rename
# fails the old tree is restored instead of leaving contract/ missing.
OLD_CONTRACT="$STAGE_DIR/previous-contract"
if [ -e "$CONTRACT_DIR" ]; then
  mv "$CONTRACT_DIR" "$OLD_CONTRACT" ||
    die "could not move contract/ aside — contract/ untouched"
fi
if ! mv "$STAGE_CONTRACT" "$CONTRACT_DIR"; then
  if [ -e "$OLD_CONTRACT" ]; then
    mv "$OLD_CONTRACT" "$CONTRACT_DIR"
  fi
  die "could not move the staged contract/ into place — previous contract/ restored"
fi

# Bun symlinks the workspace's dependencies into contract/node_modules; that
# install artifact is git-ignored and not part of the vendored contract, so
# carry it over rather than forcing a bun install after every sync.
if [ -d "$OLD_CONTRACT/node_modules" ] && [ ! -e "$CONTRACT_DIR/node_modules" ]; then
  mv "$OLD_CONTRACT/node_modules" "$CONTRACT_DIR/node_modules" ||
    echo "==> Warning: could not preserve contract/node_modules; re-run bun install."
fi

FIXTURES=0
if [ -d "$CONTRACT_DIR/fixtures" ]; then
  FIXTURES="$(find "$CONTRACT_DIR/fixtures" -type f | wc -l | tr -d ' ')"
fi
echo "==> Vendored files diff (${FIXTURES} fixture(s)):"
git -C "$ROOT_DIR" --no-pager diff --stat -- contract/
echo "==> Done. Review the diff, run ./scripts/test.sh unit groceries-scraper, then open a PR."
