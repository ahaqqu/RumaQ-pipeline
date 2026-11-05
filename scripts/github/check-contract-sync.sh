#!/usr/bin/env bash
# scripts/github/check-contract-sync.sh — the vendored contract's two gates.
#
# Mode "pinned" (default, runs in every CI build): re-fetch contract/
# {package.json,tsconfig.json,src/index.ts} at the SHA pinned in
# contract/CONTRACT_SOURCE_SHA and diff against the tree. Fails on manual
# vendored edits — contract edits happen in ahaqqu/RumaQ only, then land here
# via scripts/sync-contract.sh.
#
# Mode "drift" (weekly scheduled job + workflow_dispatch): compare the vendored
# contract against RumaQ main HEAD's contract/src/index.ts. On drift, open or
# update a GitHub issue "Contract drift: RumaQ@<sha>" (needs GH_TOKEN; never
# auto-merges or auto-syncs anything).
#
# Usage:
#   ./scripts/github/check-contract-sync.sh [pinned|drift]
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
CONTRACT_DIR="$ROOT_DIR/contract"
SHA_FILE="$CONTRACT_DIR/CONTRACT_SOURCE_SHA"
MODE="${1:-pinned}"
FILES=(package.json tsconfig.json src/index.ts)
RUMAQ_REPO="ahaqqu/RumaQ"

die() { printf 'check-contract-sync: %s\n' "$*" >&2; exit 1; }

pinned_sha() {
  [ -f "$SHA_FILE" ] || die "contract/CONTRACT_SOURCE_SHA is missing"
  # First non-comment, non-empty line is the pinned full SHA.
  grep -vE '^\s*(#|$)' "$SHA_FILE" | head -n1
}

fetch_rumaq_file() {
  local sha="$1" f="$2" out="$3"
  mkdir -p "$(dirname "$out")"
  # Bounded: a stalled connection must fail the gate in ~30 s, never hold the
  # CI job open until its timeout (this script runs in every CI build).
  curl -fsSL --connect-timeout 10 --max-time 30 --retry 2 --retry-delay 1 \
    "https://raw.githubusercontent.com/${RUMAQ_REPO}/${sha}/contract/${f}" -o "$out" ||
    die "could not fetch contract/${f} from ${RUMAQ_REPO}@${sha}"
}

case "$MODE" in
  pinned)
    SHA="$(pinned_sha)"
    WORK="$(mktemp -d)"
    trap 'rm -rf "$WORK"' EXIT
    echo "Checking the vendored contract against pinned ${RUMAQ_REPO}@${SHA}"
    for f in "${FILES[@]}"; do
      fetch_rumaq_file "$SHA" "$f" "$WORK/$f"
      if ! diff -u "$CONTRACT_DIR/$f" "$WORK/$f"; then
        die "contract/${f} differs from ${RUMAQ_REPO}@${SHA} — never edit contract/ directly; run ./scripts/sync-contract.sh ${SHA}"
      fi
    done
    echo "Vendored contract matches ${RUMAQ_REPO}@${SHA}."
    ;;

  drift)
    PINNED="$(pinned_sha)"
    WORK="$(mktemp -d)"
    trap 'rm -rf "$WORK"' EXIT
    echo "Fetching ${RUMAQ_REPO} main HEAD contract state"
    for f in "${FILES[@]}"; do
      fetch_rumaq_file main "$f" "$WORK/main-$f" || true
    done
    DRIFT=0
    for f in "${FILES[@]}"; do
      if [ -s "$WORK/main-$f" ] && ! diff -q "$CONTRACT_DIR/$f" "$WORK/main-$f" >/dev/null; then
        echo "DRIFT: contract/${f} differs from ${RUMAQ_REPO} main"
        DRIFT=1
      fi
    done
    if (( ! DRIFT )); then
      echo "No contract drift: vendored copy matches ${RUMAQ_REPO} main."
      exit 0
    fi
    HEAD_SHA="$(curl -fsSL --connect-timeout 10 --max-time 30 --retry 2 --retry-delay 1 \
      "https://api.github.com/repos/${RUMAQ_REPO}/commits/main" | grep -m1 '"sha"' | cut -d'"' -f4)"
    TITLE="Contract drift: ${RUMAQ_REPO}@${HEAD_SHA}"
    BODY="The vendored contract/ no longer matches \`${RUMAQ_REPO}\` main (${HEAD_SHA}).
Pinned here at \`${PINNED}\`. Run \`./scripts/sync-contract.sh ${HEAD_SHA}\`, review the diff, run the suite, and open a PR."
    if [ -n "${GH_TOKEN:-}" ] && command -v gh >/dev/null 2>&1; then
      export GH_TOKEN
      EXISTING="$(gh issue list --repo "${GITHUB_REPOSITORY:-RumaQ-pipeline}" --state open --search "Contract drift in:title" --json number --jq '.[0].number' || true)"
      if [ -n "$EXISTING" ]; then
        gh issue comment "$EXISTING" --repo "${GITHUB_REPOSITORY:-RumaQ-pipeline}" --body "$BODY"
        echo "Updated contract-drift issue #${EXISTING}"
      else
        gh issue create --repo "${GITHUB_REPOSITORY:-RumaQ-pipeline}" --title "$TITLE" --body "$BODY"
        echo "Opened a contract-drift issue"
      fi
    else
      echo "::error::Contract drift detected and no GH_TOKEN available — ${TITLE}"
      exit 1
    fi
    ;;

  *)
    die "unknown mode: $MODE (usage: $0 [pinned|drift])"
    ;;
esac
