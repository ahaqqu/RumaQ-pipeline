#!/usr/bin/env bash
# scripts/github/check-contract-sync.sh — the vendored contract's two gates.
#
# Mode "pinned" (default, runs in every CI build): fetch the complete
# contract/ tree at the SHA pinned in contract/CONTRACT_SOURCE_SHA and compare
# it byte-for-byte with the vendored tree, fixtures included. Fails on manual
# vendored edits, on a fixture missing here, and on an unexpected extra file —
# contract edits happen in ahaqqu/RumaQ only, then land here via
# scripts/sync-contract.sh.
#
# Mode "drift" (weekly scheduled job + workflow_dispatch): compare the vendored
# contract against ahaqqu/RumaQ main and list every added/removed/changed file
# (fixtures included). On drift, open or update a GitHub issue
# "Contract drift: ahaqqu/RumaQ@<sha>" (needs GH_TOKEN; never auto-merges or
# auto-syncs anything).
#
# Both modes fetch one source archive from codeload.github.com instead of
# enumerating files through the REST API: a source archive is not part of the
# unauthenticated API rate limit, and it is the *complete* pinned tree, so a
# fixture added or deleted upstream cannot hide behind a stale manifest. The
# transfer is bounded (10 s connect / 120 s total, 2 retries) and the drift
# job's own timeout stays at 10 minutes. Archive members are validated before
# extraction (one top-level directory, no absolute or traversing entry), and a
# symlinked contract file is refused rather than skipped.
#
# Usage:
#   ./scripts/github/check-contract-sync.sh [pinned|drift]
#
# RUMAQ_URL / RUMAQ_ARCHIVE_BASE exist so scripts/test/contract-sync.sh can
# point both modes at a local git repo and local archives; production never
# sets them.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
CONTRACT_DIR="$ROOT_DIR/contract"
SHA_FILE="$CONTRACT_DIR/CONTRACT_SOURCE_SHA"
MODE="${1:-pinned}"
RUMAQ_REPO="ahaqqu/RumaQ"
RUMAQ_URL="${RUMAQ_URL:-https://github.com/${RUMAQ_REPO}.git}"
ARCHIVE_BASE="${RUMAQ_ARCHIVE_BASE:-https://codeload.github.com/${RUMAQ_REPO}/tar.gz}"

die() { printf 'check-contract-sync: %s\n' "$*" >&2; exit 1; }

pinned_sha() {
  [ -f "$SHA_FILE" ] || die "contract/CONTRACT_SOURCE_SHA is missing"
  # First non-comment, non-empty line is the pinned full SHA.
  local sha
  sha="$(awk '!/^[[:space:]]*(#|$)/ { print; exit }' "$SHA_FILE")"
  [[ $sha =~ ^[0-9a-f]{40}$ ]] ||
    die "contract/CONTRACT_SOURCE_SHA must carry the full 40-hex commit SHA, got '$sha'"
  printf '%s\n' "$sha"
}

# fetch_upstream_contract <ref> <work-dir> — download and unpack the source
# archive for <ref>, then echo the path of its contract/ directory. The whole
# archive is unpacked because listing is the only way to prove the pinned tree
# has no file the vendored copy is missing; contract/ itself is ~40 KB.
fetch_upstream_contract() {
  local ref="$1" work="$2"
  local archive="$work/upstream.tar.gz" list="$work/archive.list"
  local root entry upstream link
  echo "==> Fetching ${RUMAQ_REPO}@${ref} source archive" >&2
  curl -fsSL --connect-timeout 10 --max-time 120 --retry 2 --retry-delay 1 \
    "${ARCHIVE_BASE}/${ref}" -o "$archive" ||
    die "could not fetch the source archive for ${RUMAQ_REPO}@${ref}"
  [ -s "$archive" ] || die "the source archive for ${RUMAQ_REPO}@${ref} is empty"
  tar -tzf "$archive" > "$list" 2>/dev/null ||
    die "the source archive for ${RUMAQ_REPO}@${ref} is not a readable tar.gz"

  # GitHub's archive has one top-level directory ("RumaQ-<ref>"). Refuse an
  # absolute or traversing member before unpacking anything.
  root="$(sed -n '1s|/.*||p' "$list")"
  [ -n "$root" ] || die "the source archive for ${RUMAQ_REPO}@${ref} is empty"
  while IFS= read -r entry; do
    case "/$entry/" in
      */../* | */./*) die "refusing traversing archive entry '$entry'" ;;
    esac
    [[ $entry == "$root" || $entry == "$root/"* ]] ||
      die "refusing archive entry '$entry' outside '$root/'"
  done < "$list"

  tar -xzf "$archive" -C "$work" --no-same-owner ||
    die "could not extract the source archive for ${RUMAQ_REPO}@${ref}"
  upstream="$work/$root/contract"
  [ -d "$upstream" ] || die "${RUMAQ_REPO}@${ref} has no contract/ directory"
  # git records a symlink as a blob holding its target, so vendoring one would
  # silently turn it into a text file — while both compare loops below skip it
  # (`find -type f` does not match symlinks and `-f` follows them), which would
  # let a symlinked contract file pass the gate. Refuse one outright.
  link="$(find "$upstream" -type l -print -quit)"
  [ -z "$link" ] ||
    die "${RUMAQ_REPO}@${ref} contract/ contains a symbolic link: ${link#"$upstream"/}"
  printf '%s\n' "$upstream"
}

# collect_drift <upstream-contract-dir> <upstream-only-label> <vendored-only-label> <out>
# Writes one "<LABEL>: contract/<rel>" line per differing file. CONTRACT_SOURCE_SHA
# is pipeline metadata, not part of the upstream contract, so it is skipped on
# both sides (sync-contract.sh writes its own, so comparing it could never pass).
#
# The vendored side is git's view of contract/ (tracked files plus untracked
# files that are not ignored): bun's contract/node_modules link is ignored and
# must not masquerade as an extra fixture, while a hand-added fixture — even
# before `git add` — is still caught.
collect_drift() {
  local upstream="$1" upstream_only="$2" vendored_only="$3" out="$4"
  local path file rel
  git -C "$ROOT_DIR" rev-parse --is-inside-work-tree >/dev/null 2>&1 ||
    die "check-contract-sync needs a git checkout to enumerate the vendored contract"
  : > "$out"
  while IFS= read -r -d '' file; do
    rel="${file#"$upstream"/}"
    if [ "$rel" = "CONTRACT_SOURCE_SHA" ]; then
      continue
    fi
    if [ -L "$CONTRACT_DIR/$rel" ]; then
      printf 'NOT-A-FILE: contract/%s\n' "$rel" >> "$out"
    elif [ ! -f "$CONTRACT_DIR/$rel" ]; then
      printf '%s: contract/%s\n' "$upstream_only" "$rel" >> "$out"
    elif ! cmp -s "$file" "$CONTRACT_DIR/$rel"; then
      printf 'CHANGED: contract/%s\n' "$rel" >> "$out"
    fi
  done < <(find "$upstream" -type f -print0 | sort -z)
  while IFS= read -r -d '' path; do
    rel="${path#contract/}"
    if [ "$rel" = "CONTRACT_SOURCE_SHA" ]; then
      continue
    fi
    file="$CONTRACT_DIR/$rel"
    if [ -L "$file" ]; then
      printf 'NOT-A-FILE: contract/%s\n' "$rel" >> "$out"
    elif [ ! -f "$file" ]; then
      # A tracked file deleted in the working tree is reported by the upstream
      # loop when upstream still has it; a file upstream no longer has is a
      # staged deletion the sync would mirror, so it is not drift.
      continue
    elif [ ! -f "$upstream/$rel" ]; then
      printf '%s: contract/%s\n' "$vendored_only" "$rel" >> "$out"
    fi
  done < <(
    {
      git -C "$ROOT_DIR" ls-files -z -- contract/
      git -C "$ROOT_DIR" ls-files -z --others --exclude-standard -- contract/
    } | sort -zu
  )
  # A vendored symlink is reported by both loops; keep one line per path.
  sort -u -o "$out" "$out"
}

# main_sha — best-effort HEAD SHA of RumaQ main for the drift issue title.
# Bounded like the archive fetch; a failed lookup still reports the drift with
# "main" as the reference instead of losing the issue.
main_sha() {
  local sha=""
  if command -v timeout >/dev/null 2>&1; then
    sha="$(timeout 30 git ls-remote --exit-code "$RUMAQ_URL" refs/heads/main 2>/dev/null | cut -f1)" || true
  else
    sha="$(git ls-remote --exit-code "$RUMAQ_URL" refs/heads/main 2>/dev/null | cut -f1)" || true
  fi
  printf '%s\n' "${sha:-main}"
}

case "$MODE" in
  pinned)
    SHA="$(pinned_sha)"
    WORK="$(mktemp -d)"
    trap 'rm -rf "$WORK"' EXIT
    echo "Checking the vendored contract against pinned ${RUMAQ_REPO}@${SHA}"
    UPSTREAM="$(fetch_upstream_contract "$SHA" "$WORK")"
    DRIFT="$WORK/drift.txt"
    collect_drift "$UPSTREAM" MISSING EXTRA "$DRIFT"
    if [ -s "$DRIFT" ]; then
      echo "contract/ differs from ${RUMAQ_REPO}@${SHA}:" >&2
      sed 's/^/  /' "$DRIFT" >&2
      die "never edit contract/ directly; run ./scripts/sync-contract.sh ${SHA}"
    fi
    FIXTURES=0
    if [ -d "$CONTRACT_DIR/fixtures" ]; then
      FIXTURES="$(find "$CONTRACT_DIR/fixtures" -type f | wc -l | tr -d ' ')"
    fi
    echo "Vendored contract matches ${RUMAQ_REPO}@${SHA} (including ${FIXTURES} fixture file(s))."
    ;;

  drift)
    PINNED="$(pinned_sha)"
    WORK="$(mktemp -d)"
    trap 'rm -rf "$WORK"' EXIT
    echo "Checking the vendored contract against ${RUMAQ_REPO} main (pinned here at ${PINNED})"
    UPSTREAM="$(fetch_upstream_contract main "$WORK")"
    DRIFT="$WORK/drift.txt"
    collect_drift "$UPSTREAM" ADDED REMOVED "$DRIFT"
    if [ ! -s "$DRIFT" ]; then
      echo "No contract drift: vendored copy matches ${RUMAQ_REPO} main."
      exit 0
    fi
    echo "Contract drift against ${RUMAQ_REPO} main:"
    cat "$DRIFT"
    HEAD_SHA="$(main_sha)"
    TITLE="Contract drift: ${RUMAQ_REPO}@${HEAD_SHA}"
    FILES="$(sed 's/^/- /' "$DRIFT")"
    BODY="The vendored contract/ no longer matches \`${RUMAQ_REPO}\` main (${HEAD_SHA}).
Pinned here at \`${PINNED}\`.

Drifted files:
${FILES}

Run \`./scripts/sync-contract.sh ${HEAD_SHA}\`, review the diff, run the suite, and open a PR."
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
