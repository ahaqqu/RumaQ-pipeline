#!/usr/bin/env bash
set -euo pipefail

# ============================================================
# ci-scope.sh — decide how much of the CI gate a change needs
# ============================================================
# Used by .github/workflows/ci.yml to size the pull-request gate. A
# docs/markdown-only PR cannot break the scraper, the deploy artifact or the
# vendored contract, but it CAN break `vp check`: #134 merged docs-only with
# no gate at all (the old `paths-ignore` trigger) and left main red on style,
# which #143 closes. So:
#
#   docs-only — every changed path is under docs/ or ends in .md: the change
#               runs scripts/style.sh --check and nothing else;
#   full      — anything else (code, workflows, scripts, contract, lockfile,
#               …) runs the whole scripts/github/ci.sh gate.
#
# Verdict contract (same discipline as RumaQ PR #720): the verdict is
#   "docs-only <why>"  or  "full <why>"
# on stdout, exit 0. An error — bad usage, a git failure, a base SHA that is
# not in history — prints NOTHING on stdout, explains on stderr and exits
# non-zero, and the workflow fails the job on any stdout that is not the two
# verdict words. A crashing classifier can therefore never read as a skip:
# every unknown lands on the full gate or on a red job.
#
# The docs-only set mirrors the old trigger filter (docs/** and **.md) one
# branch at a time: `docs/*` and `*.md` in a `case` glob span `/`, so nested
# paths (docs/a/b.md, sub/README.md) classify as docs-only too.
#
# Usage:
#   ci-scope.sh <base_sha> <head_sha>
#
# Prints "docs-only <why>" or "full <why>".
# ============================================================

die() { printf 'ci-scope: %s\n' "$*" >&2; exit 1; }

[ $# -eq 2 ] || die "usage: ci-scope.sh <base_sha> <head_sha>"
BASE=$1
HEAD=$2

# A zero base SHA means the base is unknown (fresh branch edge in some event
# payloads) — the changed set cannot be proven docs-only, so run everything,
# mirroring needs-deploy.sh's deploy-to-be-safe.
if [[ $BASE =~ ^0+$ ]]; then
  echo "full the base SHA is $BASE, so the changed set cannot be proven docs-only"
  exit 0
fi

# Three-dot: the diff from the merge base of <base> and <head> to <head> —
# the PR's own changes, excluding anything main gained meanwhile. Two flags
# keep the name list honest:
#   --no-renames — default rename detection collapses a rename to one line
#   holding only the NEW path, so `git mv code.ts docs/moved.ts` would drop
#   code.ts from the diff and classify a code deletion as docs-only. With the
#   flag every rename is an explicit delete+add pair and both paths are
#   classified.
#   -c core.quotePath=false — non-ASCII names (café.md) are matched
#   literally, parity with the old paths-ignore. Names with newlines, quotes
#   or other control characters are still C-quoted into one token, which
#   fails the docs globs and lands on the full gate — the safe direction.
changed="$(git -c core.quotePath=false diff --name-only --no-renames "${BASE}...${HEAD}")" ||
  die "git diff ${BASE}...${HEAD} failed — the changed set cannot be classified"

total=0
offender=''
while IFS= read -r path; do
  [ -n "$path" ] || continue
  total=$((total + 1))
  case "$path" in
    docs/* | *.md) ;;
    *)
      offender=$path
      break
      ;;
  esac
done <<<"$changed"

if [ -n "$offender" ]; then
  echo "full '$offender' is outside docs/ and *.md"
else
  echo "docs-only ${total} changed file(s), all under docs/ or *.md"
fi
