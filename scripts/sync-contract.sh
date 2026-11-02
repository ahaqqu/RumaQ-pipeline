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
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
CONTRACT_DIR="$ROOT_DIR/contract"
FILES=(package.json tsconfig.json src/index.ts)

SHA="${1:-}"
if [[ -z $SHA ]]; then
  echo "==> Fetching ahaqqu/RumaQ origin/main"
  git -C "$ROOT_DIR" fetch \
    https://github.com/ahaqqu/RumaQ.git main:refs/remotes/rumaq-upstream/main 2>/dev/null ||
    git -C "$ROOT_DIR" fetch https://github.com/ahaqqu/RumaQ.git main
  SHA="$(git -C "$ROOT_DIR" rev-parse FETCH_HEAD)"
fi
# Accept short SHAs but record the full one.
SHA="$(git -C "$ROOT_DIR" rev-parse "$SHA")"
echo "==> Vendoring contract/ from ahaqqu/RumaQ@$SHA"

for f in "${FILES[@]}"; do
  git -C "$ROOT_DIR" show "$SHA:contract/$f" > "$CONTRACT_DIR/$f"
done

printf '%s\n' "$SHA" > "$CONTRACT_DIR/CONTRACT_SOURCE_SHA"
cat >> "$CONTRACT_DIR/CONTRACT_SOURCE_SHA" <<'EOF'
# Vendored verbatim from ahaqqu/RumaQ contract/ at the SHA above (first line)
# via ./scripts/sync-contract.sh. Never edit contract/ directly — the CI
# check-contract-sync job diffs this tree against the pinned SHA.
EOF

echo "==> Vendored files diff:"
git -C "$ROOT_DIR" --no-pager diff --stat -- contract/
echo "==> Done. Review the diff, run ./scripts/test.sh unit groceries-scraper, then open a PR."
