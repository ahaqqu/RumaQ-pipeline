#!/usr/bin/env bash
# scripts/github/check-contract-sync.sh — the vendored contracts' two gates.
#
# Checks BOTH vendored contract trees:
#   - legacy v1: contract/    (upstream RumaQ:contract/)
#   - v2:        contract-v2/ (upstream RumaQ:server/src/contract/, minus *.test.ts)
#
# Mode "pinned" (default, runs in every CI build): fetch each pinned tree at
# the SHA recorded in <dir>/CONTRACT_SOURCE_SHA and compare it byte-for-byte
# with the vendored tree, fixtures included. Fails on manual vendored edits,
# missing files, extra files (including *.test.ts in contract-v2/), or symlinks.
#
# Mode "drift" (weekly scheduled job + workflow_dispatch): compare both vendored
# contracts against ahaqqu/RumaQ main and list every added/removed/changed file
# (fixtures included). On drift, open or update a GitHub issue
# "Contract drift: ahaqqu/RumaQ@<sha>" (needs GH_TOKEN; never auto-merges or
# auto-syncs anything).
#
# Both modes fetch one source archive per unique ref from codeload.github.com
# instead of enumerating files through the REST API. Archive members are
# validated before extraction (one top-level directory, no absolute or
# traversing entry), and symlinked contract files are refused rather than skipped.
#
# Usage:
#   ./scripts/github/check-contract-sync.sh [pinned|drift]
#
# RUMAQ_URL / RUMAQ_ARCHIVE_BASE exist so scripts/test/contract-sync.sh can
# point both modes at a local git repo and local archives; production never
# sets them.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
MODE="${1:-pinned}"
RUMAQ_REPO="ahaqqu/RumaQ"
RUMAQ_URL="${RUMAQ_URL:-https://github.com/${RUMAQ_REPO}.git}"
ARCHIVE_BASE="${RUMAQ_ARCHIVE_BASE:-https://codeload.github.com/${RUMAQ_REPO}/tar.gz}"

die() { printf 'check-contract-sync: %s\n' "$*" >&2; exit 1; }

pinned_sha() {
  local local_dir="$1"
  local sha_file="$ROOT_DIR/$local_dir/CONTRACT_SOURCE_SHA"
  [ ! -L "$ROOT_DIR/$local_dir" ] || die "${local_dir}/ must not be a symbolic link"
  [ -f "$sha_file" ] || die "${local_dir}/CONTRACT_SOURCE_SHA is missing"
  # First non-comment, non-empty line is the pinned full SHA.
  local sha
  sha="$(awk '!/^[[:space:]]*(#|$)/ { print; exit }' "$sha_file")"
  [[ $sha =~ ^[0-9a-f]{40}$ ]] ||
    die "${local_dir}/CONTRACT_SOURCE_SHA must carry the full 40-hex commit SHA, got '$sha'"
  printf '%s\n' "$sha"
}

# fetch_upstream_archive <ref> <work-dir> — download and unpack the source
# archive for <ref>, then echo the unpacked top-level directory path.
fetch_upstream_archive() {
  local ref="$1" work="$2"
  local archive="$work/upstream.tar.gz" list="$work/archive.list"
  local root entry
  mkdir -p "$work"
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
  printf '%s\n' "$work/$root"
}

# resolve_upstream_target <repo-root> <ref> <subpath> — verify <subpath> exists
# and contains no symlinks, then echo its path.
resolve_upstream_target() {
  local repo_root="$1" ref="$2" subpath="$3"
  local upstream="$repo_root/$subpath"
  local link
  [ -d "$upstream" ] || die "${RUMAQ_REPO}@${ref} has no ${subpath}/ directory"
  # git records a symlink as a blob holding its target, so vendoring one would
  # silently turn it into a text file while compare loops skip symlinks. Refuse
  # any symlink outright.
  link="$(find "$upstream" -type l -print -quit)"
  [ -z "$link" ] ||
    die "${RUMAQ_REPO}@${ref} ${subpath}/ contains a symbolic link: ${link#"$upstream"/}"
  printf '%s\n' "$upstream"
}

# collect_drift <local-dir> <upstream-dir> <exclude-tests> <upstream-only-label> <vendored-only-label> <out>
# Writes one "<LABEL>: <local-dir>/<rel>" line per differing file.
# CONTRACT_SOURCE_SHA is pipeline metadata and is skipped on both sides.
# When <exclude-tests> is "true", upstream *.test.ts files are skipped while any
# vendored *.test.ts file is flagged as <vendored-only-label>.
collect_drift() {
  local local_dir="$1" upstream="$2" exclude_tests="$3"
  local upstream_only="$4" vendored_only="$5" out="$6"
  local vendored_dir="$ROOT_DIR/$local_dir"
  local path file rel
  git -C "$ROOT_DIR" rev-parse --is-inside-work-tree >/dev/null 2>&1 ||
    die "check-contract-sync needs a git checkout to enumerate the vendored contract"
  : > "$out"
  while IFS= read -r -d '' file; do
    rel="${file#"$upstream"/}"
    if [ "$rel" = "CONTRACT_SOURCE_SHA" ]; then
      continue
    fi
    if [ "$exclude_tests" = "true" ] && [[ $rel == *.test.ts ]]; then
      continue
    fi
    if [ -L "$vendored_dir/$rel" ]; then
      printf 'NOT-A-FILE: %s/%s\n' "$local_dir" "$rel" >> "$out"
    elif [ ! -f "$vendored_dir/$rel" ]; then
      printf '%s: %s/%s\n' "$upstream_only" "$local_dir" "$rel" >> "$out"
    elif ! cmp -s "$file" "$vendored_dir/$rel"; then
      printf 'CHANGED: %s/%s\n' "$local_dir" "$rel" >> "$out"
    fi
  done < <(find "$upstream" -type f -print0 | sort -z)
  while IFS= read -r -d '' path; do
    rel="${path#"$local_dir"/}"
    if [ "$rel" = "CONTRACT_SOURCE_SHA" ]; then
      continue
    fi
    file="$vendored_dir/$rel"
    if [ -L "$file" ]; then
      printf 'NOT-A-FILE: %s/%s\n' "$local_dir" "$rel" >> "$out"
    elif [ ! -f "$file" ]; then
      # A tracked file deleted in the working tree is reported by the upstream
      # loop when upstream still has it; a file upstream no longer has is a
      # staged deletion the sync would mirror, so it is not drift.
      continue
    elif [ ! -f "$upstream/$rel" ] || { [ "$exclude_tests" = "true" ] && [[ $rel == *.test.ts ]]; }; then
      printf '%s: %s/%s\n' "$vendored_only" "$local_dir" "$rel" >> "$out"
    fi
  done < <(
    {
      git -C "$ROOT_DIR" ls-files -z -- "$local_dir/"
      git -C "$ROOT_DIR" ls-files -z --others --exclude-standard -- "$local_dir/"
    } | sort -zu
  )
  # A vendored symlink is reported by both loops; keep one line per path.
  sort -u -o "$out" "$out"
}

count_fixtures() {
  local dir="$1/fixtures"
  if [ -d "$dir" ]; then
    find "$dir" -type f | wc -l | tr -d ' '
  else
    printf '0\n'
  fi
}

# main_sha — best-effort HEAD SHA of RumaQ main for the drift issue title.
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
    SHA_V1="$(pinned_sha contract)"
    SHA_V2="$(pinned_sha contract-v2)"
    WORK="$(mktemp -d)"
    trap 'rm -rf "$WORK"' EXIT

    echo "Checking vendored contracts against pinned ${RUMAQ_REPO} (contract=${SHA_V1}, contract-v2=${SHA_V2})"
    ROOT_V1="$(fetch_upstream_archive "$SHA_V1" "$WORK/ref-${SHA_V1}")"
    if [ "$SHA_V2" = "$SHA_V1" ]; then
      ROOT_V2="$ROOT_V1"
    else
      ROOT_V2="$(fetch_upstream_archive "$SHA_V2" "$WORK/ref-${SHA_V2}")"
    fi

    UPSTREAM_V1="$(resolve_upstream_target "$ROOT_V1" "$SHA_V1" contract)"
    UPSTREAM_V2="$(resolve_upstream_target "$ROOT_V2" "$SHA_V2" server/src/contract)"

    DRIFT_V1="$WORK/drift-v1.txt"
    DRIFT_V2="$WORK/drift-v2.txt"
    collect_drift contract "$UPSTREAM_V1" false MISSING EXTRA "$DRIFT_V1"
    collect_drift contract-v2 "$UPSTREAM_V2" true MISSING EXTRA "$DRIFT_V2"

    FAILED=0
    if [ -s "$DRIFT_V1" ]; then
      echo "contract/ differs from ${RUMAQ_REPO}@${SHA_V1}:" >&2
      sed 's/^/  /' "$DRIFT_V1" >&2
      echo "never edit contract/ directly; run ./scripts/sync-contract.sh ${SHA_V1}" >&2
      FAILED=1
    fi
    if [ -s "$DRIFT_V2" ]; then
      echo "contract-v2/ differs from ${RUMAQ_REPO}@${SHA_V2}:" >&2
      sed 's/^/  /' "$DRIFT_V2" >&2
      echo "never edit contract-v2/ directly; run ./scripts/sync-contract.sh --v2 ${SHA_V2}" >&2
      FAILED=1
    fi
    if [ "$FAILED" -ne 0 ]; then
      die "vendored contract verification failed"
    fi

    FIXTURES_V1="$(count_fixtures "$ROOT_DIR/contract")"
    FIXTURES_V2="$(count_fixtures "$ROOT_DIR/contract-v2")"
    echo "Vendored contract/ matches ${RUMAQ_REPO}@${SHA_V1} (including ${FIXTURES_V1} fixture file(s))."
    echo "Vendored contract-v2/ matches ${RUMAQ_REPO}@${SHA_V2} (including ${FIXTURES_V2} fixture file(s))."
    ;;

  drift)
    PINNED_V1="$(pinned_sha contract)"
    PINNED_V2="$(pinned_sha contract-v2)"
    WORK="$(mktemp -d)"
    trap 'rm -rf "$WORK"' EXIT

    echo "Checking vendored contracts against ${RUMAQ_REPO} main (pinned: contract=${PINNED_V1}, contract-v2=${PINNED_V2})"
    ROOT_MAIN="$(fetch_upstream_archive main "$WORK/ref-main")"
    UPSTREAM_V1="$(resolve_upstream_target "$ROOT_MAIN" main contract)"
    UPSTREAM_V2="$(resolve_upstream_target "$ROOT_MAIN" main server/src/contract)"

    DRIFT_V1="$WORK/drift-v1.txt"
    DRIFT_V2="$WORK/drift-v2.txt"
    DRIFT="$WORK/drift.txt"
    collect_drift contract "$UPSTREAM_V1" false ADDED REMOVED "$DRIFT_V1"
    collect_drift contract-v2 "$UPSTREAM_V2" true ADDED REMOVED "$DRIFT_V2"
    cat "$DRIFT_V1" "$DRIFT_V2" > "$DRIFT"

    if [ ! -s "$DRIFT" ]; then
      echo "No contract drift: vendored contracts match ${RUMAQ_REPO} main."
      exit 0
    fi

    echo "Contract drift against ${RUMAQ_REPO} main:"
    cat "$DRIFT"
    HEAD_SHA="$(main_sha)"
    TITLE="Contract drift: ${RUMAQ_REPO}@${HEAD_SHA}"
    FILES="$(sed 's/^/- /' "$DRIFT")"

    SYNC_CMD="./scripts/sync-contract.sh --all ${HEAD_SHA}"
    if [ -s "$DRIFT_V1" ] && [ ! -s "$DRIFT_V2" ]; then
      SYNC_CMD="./scripts/sync-contract.sh ${HEAD_SHA}"
    elif [ ! -s "$DRIFT_V1" ] && [ -s "$DRIFT_V2" ]; then
      SYNC_CMD="./scripts/sync-contract.sh --v2 ${HEAD_SHA}"
    fi

    BODY="The vendored contracts no longer match \`${RUMAQ_REPO}\` main (${HEAD_SHA}).
Pinned here at \`contract=${PINNED_V1}\`, \`contract-v2=${PINNED_V2}\`.

Drifted files:
${FILES}

Run \`${SYNC_CMD}\`, review the diff, run the suite, and open a PR."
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
