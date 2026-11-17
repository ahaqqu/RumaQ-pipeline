#!/usr/bin/env bash
# scripts/test/ci-scope.sh — offline tests for scripts/github/ci-scope.sh.
#
# The classifier decides how much CI a pull request runs (issue #143): a
# docs/markdown-only PR gets the style gate, anything else the full gate. A
# wrong verdict either burns runner minutes or — worse — merges a change past
# the gate that could have caught it, so the policy is itself CI-tested here.
#
# Fixture-driven, no network: every case builds a real git repo in a temp
# dir, commits a base and a head, and drives the real classifier. Coverage:
#
#   docs-only   one nested docs file, a mix of docs/** and *.md across root
#               and subdirectories, a non-markdown file under docs/ (parity
#               with the old docs/**), a rename within docs/, a non-ASCII
#               *.md name (matched literally, not C-quoted), and (the
#               degenerate but harmless empty diff) base == head: the verdict
#               is `docs-only <why>` with a non-empty reason;
#   full        a code file, a mixed docs+code change (named offender is the
#               code file, not the docs one), a workflow edit (the gate
#               protects its own definition), a scripts/ edit, a change
#               under a directory whose name merely contains "docs", and
#               renames whose old path carries code (code → docs/, docs/ →
#               groceries/ — the old path must surface from the diff): all
#               `full <why>`;
#   fail-safe   a zero base SHA (unknown base in some event payloads) is
#               full, mirroring needs-deploy.sh's deploy-to-be-safe;
#   errors      no args, one arg, three args, and a base SHA that is not in
#               history: exit non-zero with NO verdict on stdout — a crashing
#               classifier can never read as a skip (the RumaQ #720 verdict
#               discipline).
#
# Run: ./scripts/test.sh ci-scope (CI runs it from scripts/github/ci.sh).
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SCRIPT="$ROOT_DIR/scripts/github/ci-scope.sh"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/rumaq-ci-scope-test-XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

fail() {
  printf 'FAIL: %s\n' "$*" >&2
  exit 1
}
pass() {
  printf 'ok   %s\n' "$*"
}

# --- fixture -----------------------------------------------------------------
#
# One repo, one base commit; each case branches from the base so its
# base...head diff contains exactly the files the case writes.
git init -q -b main "$WORK/repo"
git -C "$WORK/repo" config user.email ci-scope-test@invalid
git -C "$WORK/repo" config user.name ci-scope-test
git -C "$WORK/repo" config commit.gpgsign false
mkdir -p "$WORK/repo/groceries" "$WORK/repo/docs"
printf 'export const answer = 42\n' >"$WORK/repo/groceries/main.ts"
printf '# docs\n' >"$WORK/repo/docs/keep.md"
printf '# readme\n' >"$WORK/repo/README.md"
git -C "$WORK/repo" add -A
git -C "$WORK/repo" commit -q -m base
BASE="$(git -C "$WORK/repo" rev-parse HEAD)"

# The classifier runs `git diff` in the caller's cwd, like in CI where the
# workflow runs it from the checkout root.
cd "$WORK/repo"

# capture <base> <head> — runs the classifier once; OUT/ERR/ST hold stdout,
# stderr and the exit status. A non-zero exit is not an error of this suite:
# the error contract itself is what the expect_error cases assert.
capture() {
  OUT="$(bash "$SCRIPT" "$1" "$2" 2>"$WORK/stderr.txt")" && ST=0 || ST=$?
  ERR="$(cat "$WORK/stderr.txt")"
}

# expect_verdict <name> <word> <base> <head> — the verdict must be
# "<word> <non-empty reason>" with exit 0.
expect_verdict() {
  local name="$1" word="$2" base="$3" head="$4" re
  re="^$word .+"
  capture "$base" "$head"
  [ "$ST" -eq 0 ] || fail "$name: expected exit 0, got $ST (stderr: $ERR)"
  [[ "$OUT" =~ $re ]] ||
    fail "$name: expected verdict '$word <why>', got: '$OUT'"
  pass "$name"
}

# expect_error <name> <args...> — the error contract: non-zero exit and NO
# verdict on stdout (the workflow fails the job on anything else).
expect_error() {
  local name="$1"
  shift
  OUT="$(bash "$SCRIPT" "$@" 2>"$WORK/stderr.txt")" && ST=0 || ST=$?
  ERR="$(cat "$WORK/stderr.txt")"
  [ "$ST" -ne 0 ] || fail "$name: expected a non-zero exit, got 0 (stdout: '$OUT')"
  [ -z "$OUT" ] || fail "$name: expected no verdict on stdout, got: '$OUT'"
  [ -n "$ERR" ] || fail "$name: expected an explanation on stderr"
  pass "$name"
}

# --- docs-only ---------------------------------------------------------------

git checkout -q -B c-docs "$BASE"
mkdir -p docs/nested sub
printf '# a\n' >docs/a.md
printf '# nested\n' >docs/nested/b.md
printf '# readme v2\n' >README.md
printf '# subdir readme\n' >sub/README.md
git add -A
git commit -q -m docs
expect_verdict "docs/** and *.md across root, subdirs and nesting are docs-only" \
  docs-only "$BASE" "$(git rev-parse HEAD)"

git checkout -q -B c-md-anywhere "$BASE"
mkdir -p docsify
printf '# generated\n' >docsify/page.md
git add -A
git commit -q -m md-anywhere
expect_verdict "*.md matches anywhere (parity with the old **.md ignore), not just under docs/" \
  docs-only "$BASE" "$(git rev-parse HEAD)"

git checkout -q -B c-docs-non-md "$BASE"
printf 'not markdown\n' >docs/notes.txt
git add -A
git commit -q -m docs-non-md
expect_verdict "a non-markdown file under docs/ is docs-only (parity with the old docs/**)" \
  docs-only "$BASE" "$(git rev-parse HEAD)"

git checkout -q -B c-utf8-md "$BASE"
printf '# utf8\n' >docs/café.md
git add -A
git commit -q -m utf8-md
expect_verdict "a non-ASCII *.md name is matched literally, not C-quoted into full" \
  docs-only "$BASE" "$(git rev-parse HEAD)"

git checkout -q -B c-rename-docs "$BASE"
git mv docs/keep.md docs/renamed.md
git commit -q -m rename-docs
expect_verdict "a rename within docs/ is docs-only" \
  docs-only "$BASE" "$(git rev-parse HEAD)"

git checkout -q -B c-empty "$BASE"
expect_verdict "an empty diff (base == head) classifies docs-only — style is harmless on nothing" \
  docs-only "$BASE" "$BASE"

# --- full --------------------------------------------------------------------

git checkout -q -B c-code "$BASE"
printf 'export const answer = 43\n' >groceries/main.ts
git add -A
git commit -q -m code
capture "$BASE" "$(git rev-parse HEAD)"
re='^full .+'
[[ "$OUT" =~ $re ]] ||
  fail "a code change must be 'full <why>', got: '$OUT'"
[[ "$OUT" == *"groceries/main.ts"* ]] ||
  fail "the full verdict must name the offending path, got: '$OUT'"
pass "a code change is full, naming the offending path"

git checkout -q -B c-mixed "$BASE"
printf '# more docs\n' >>docs/keep.md
printf 'export const also = 7\n' >groceries/extra.ts
git add -A
git commit -q -m mixed
capture "$BASE" "$(git rev-parse HEAD)"
[[ "$OUT" =~ $re ]] ||
  fail "a docs+code change must be 'full <why>', got: '$OUT'"
[[ "$OUT" == *"groceries/extra.ts"* ]] ||
  fail "the full verdict must name the code path, not the docs one, got: '$OUT'"
pass "a mixed docs+code change is full, naming the code path"

git checkout -q -B c-rename-code-into-docs "$BASE"
git mv groceries/main.ts docs/moved-from-code.ts
git commit -q -m rename-code-into-docs
expect_verdict "a rename whose old path is code is full (the deletion must surface from the diff)" \
  full "$BASE" "$(git rev-parse HEAD)"

git checkout -q -B c-rename-md-to-code "$BASE"
git mv docs/keep.md groceries/renamed.ts
git commit -q -m rename-md-to-code
expect_verdict "a rename out of docs into code is full" \
  full "$BASE" "$(git rev-parse HEAD)"

for case_name in c-workflow c-scripts c-lookalike; do
  git checkout -q -B "$case_name" "$BASE"
  case "$case_name" in
    c-workflow)
      mkdir -p .github/workflows
      printf 'on: push\n' >.github/workflows/ci.yml
      ;;
    c-scripts)
      mkdir -p scripts
      printf '#!/usr/bin/env bash\n' >scripts/tool.sh
      ;;
    c-lookalike)
      # A directory whose name merely contains "docs" is not docs/: a .txt
      # under docsify/ matches neither docs/* nor *.md.
      mkdir -p docsify
      printf 'generated\n' >docsify/page.txt
      ;;
  esac
  git add -A
  git commit -q -m "$case_name"
  expect_verdict "$case_name runs the full gate" \
    full "$BASE" "$(git rev-parse HEAD)"
done

# --- fail-safe ---------------------------------------------------------------

expect_verdict "a zero base SHA is full (the changed set cannot be proven docs-only)" \
  full "0000000000000000000000000000000000000000" "$BASE"

# --- errors ------------------------------------------------------------------

expect_error "no args"
expect_error "one arg" "$BASE"
expect_error "three args" "$BASE" "$BASE" "$BASE"
expect_error "a base SHA that is not in history" \
  0000000000000000000000000000000000000001 "$BASE"

printf 'ci-scope: all cases green\n'
