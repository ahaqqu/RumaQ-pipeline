#!/usr/bin/env bash
# scripts/sync-contract.sh — re-vendor the publish contract from ahaqqu/RumaQ.
#
# The pipeline runs against a pinned, vendored copy of the public contract
# (contract/CONTRACT_SOURCE_SHA). Contract changes are PR'd in RumaQ first;
# once merged, run this script with the merge SHA and open a pipeline PR —
# never edit contract/ directly (the CI drift check refuses manual vendored
# edits).
#
# Usage:
#   ./scripts/sync-contract.sh [rumaq-git-sha]
#     default: origin/main HEAD of ahaqqu/RumaQ (fetched fresh)
#     with SHA: fetched by full SHA (or resolved from RumaQ main history when
#       abbreviated) and verified to exist before anything is written; files
#       are staged in a temp dir and only moved into contract/ once the whole
#       extraction succeeded, so a failure never truncates a vendored file.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
CONTRACT_DIR="$ROOT_DIR/contract"
FILES=(package.json tsconfig.json src/index.ts)
RUMAQ_URL="https://github.com/ahaqqu/RumaQ.git"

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
# so the final moves are plain renames); contract/ is only mutated once the
# whole extraction succeeded.
STAGE_DIR="$(mktemp -d "$ROOT_DIR/.sync-contract.XXXXXX")"
trap 'rm -rf "$STAGE_DIR"' EXIT

for f in "${FILES[@]}"; do
  mkdir -p "$(dirname "$STAGE_DIR/$f")"
  git -C "$ROOT_DIR" show "$SHA:contract/$f" > "$STAGE_DIR/$f" ||
    die "could not extract contract/$f from ahaqqu/RumaQ@$SHA — contract/ untouched"
  [[ -s "$STAGE_DIR/$f" ]] || die "git show $SHA:contract/$f produced an empty file — contract/ untouched"
done

printf '%s\n' "$SHA" > "$STAGE_DIR/CONTRACT_SOURCE_SHA"
cat >> "$STAGE_DIR/CONTRACT_SOURCE_SHA" <<'EOF'
# Vendored verbatim from ahaqqu/RumaQ contract/ at the SHA above (first line)
# via ./scripts/sync-contract.sh. Never edit contract/ directly — the CI
# check-contract-sync job diffs this tree against the pinned SHA.
EOF

for f in "${FILES[@]}"; do
  mv "$STAGE_DIR/$f" "$CONTRACT_DIR/$f"
done
mv "$STAGE_DIR/CONTRACT_SOURCE_SHA" "$CONTRACT_DIR/CONTRACT_SOURCE_SHA"

echo "==> Vendored files diff:"
git -C "$ROOT_DIR" --no-pager diff --stat -- contract/
echo "==> Done. Review the diff, run ./scripts/test.sh unit groceries-scraper, then open a PR."
