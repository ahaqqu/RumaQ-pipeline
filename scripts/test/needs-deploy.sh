#!/usr/bin/env bash
# scripts/test/needs-deploy.sh — offline tests for scripts/github/needs-deploy.sh.
#
# The gate decides whether a push to main ships the groceries scraper to the
# VPS; a wrong verdict either burns a deploy or — worse — silently skips one
# that the box needed. That policy is CI-tested here (issue #171 hardens its
# diff), and since #173 it is the deploy's only reachable gate: the workflow
# no longer pre-filters pushes with a paths list.
#
# Fixture-driven, no network: every case builds on a real git repo in a temp
# dir, commits a base and a head, and drives the real gate. Coverage:
#
#   true     one change on each deploy path (groceries/, contract/,
#            package.json, bun.lock, scripts/ — each case also pins its own
#            pathspec: dropping one from the gate flips its case to false),
#            a new file under groceries/, renames out of the deploy paths
#            into docs/ (the #171 scenario — the deletion must surface from
#            the diff), a rename into them, a rename within them, and a
#            docs+rename mix (the mixed-push check — the only gate since #173
#            dropped the workflow's push filter);
#   false    a docs-only PR, a rename within docs/, a push that only edits a
#            GitHub workflow file (every main push reaches the verdict now —
#            #173 — so box-irrelevant files must stay false), and the
#            degenerate empty diff (base == head);
#   fail-safe  a zero base SHA (unknown previous head of main) is true —
#            deploy to be safe;
#   errors   no args, a base without a head, an unknown target, and a base
#            SHA that is not in history: exit non-zero with NO verdict on
#            stdout — a crashing gate can never read as a skip;
#   the diff itself  the #171 red-proof: the suite runs the gate under a
#            PATH shim `git` that records argv, and asserts the diff carries
#            --name-only --no-renames and the deploy pathspecs. Dropping
#            --no-renames fails this case. The verdict itself is provably
#            rename-invariant with these pathspecs — pathspec limiting runs
#            before rename pairing, so a rename out of the deploy paths
#            surfaces as the old path's deletion and a rename within them
#            still prints a line, and `[[ -n $changed ]]` cannot flip — so
#            the flag is ci-scope parity and defense-in-depth, and this pin
#            keeps it from silently disappearing.
#
# Run: ./scripts/test.sh needs-deploy (CI runs it from scripts/github/ci.sh).
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SCRIPT="$ROOT_DIR/scripts/github/needs-deploy.sh"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/rumaq-needs-deploy-test-XXXXXX")"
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
# base..head diff contains exactly the files the case touches.
git init -q -b main "$WORK/repo"
git -C "$WORK/repo" config user.email needs-deploy-test@invalid
git -C "$WORK/repo" config user.name needs-deploy-test
git -C "$WORK/repo" config commit.gpgsign false
mkdir -p "$WORK/repo/groceries" "$WORK/repo/contract" "$WORK/repo/contract-v2" \
  "$WORK/repo/scripts" "$WORK/repo/docs" "$WORK/repo/.github/workflows"
printf 'export const scrape = () => []\n' >"$WORK/repo/groceries/main.ts"
printf 'export const contract = true\n' >"$WORK/repo/contract/index.ts"
printf 'export const contractV2 = true\n' >"$WORK/repo/contract-v2/index.ts"
printf '{ "name": "rumaq-pipeline" }\n' >"$WORK/repo/package.json"
printf 'lockfile\n' >"$WORK/repo/bun.lock"
printf '#!/usr/bin/env bash\n' >"$WORK/repo/scripts/tool.sh"
printf '# docs\n' >"$WORK/repo/docs/keep.md"
printf '# readme\n' >"$WORK/repo/README.md"
printf 'name: CI\n' >"$WORK/repo/.github/workflows/ci.yml"
git -C "$WORK/repo" add -A
git -C "$WORK/repo" commit -q -m base
BASE="$(git -C "$WORK/repo" rev-parse HEAD)"

# The gate runs `git diff` in the caller's cwd, like in CI where the workflow
# runs it from the checkout root.
cd "$WORK/repo"

# capture <base> <head> — runs the gate once; OUT/ERR/ST hold stdout, stderr
# and the exit status. A non-zero exit is not an error of this suite: the
# error contract itself is what the expect_error cases assert.
capture() {
  OUT="$(bash "$SCRIPT" "$1" "$2" 2>"$WORK/stderr.txt")" && ST=0 || ST=$?
  ERR="$(cat "$WORK/stderr.txt")"
}

# expect_true <name> <base> <head> / expect_false <name> <base> <head> — the
# verdict must be exactly the word with exit 0: the workflow matches the
# output string, so anything else on stdout is a bug.
expect_true() {
  local name="$1" base="$2" head="$3"
  capture "$base" "$head"
  [ "$ST" -eq 0 ] || fail "$name: expected exit 0, got $ST (stderr: $ERR)"
  [ "$OUT" = "true" ] || fail "$name: expected verdict 'true', got: '$OUT'"
  pass "$name"
}
expect_false() {
  local name="$1" base="$2" head="$3"
  capture "$base" "$head"
  [ "$ST" -eq 0 ] || fail "$name: expected exit 0, got $ST (stderr: $ERR)"
  [ "$OUT" = "false" ] || fail "$name: expected verdict 'false', got: '$OUT'"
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

# --- true: the deploy-decision paths ------------------------------------------

git checkout -q -B c-groceries "$BASE"
printf 'export const scrape = () => [1]\n' >groceries/main.ts
git add -A
git commit -q -m groceries
expect_true "a groceries change is true" "$BASE" "$(git rev-parse HEAD)"

git checkout -q -B c-groceries-new "$BASE"
printf 'export const extra = 1\n' >groceries/extra.ts
git add -A
git commit -q -m groceries-new
expect_true "a new file under groceries/ is true" "$BASE" "$(git rev-parse HEAD)"

git checkout -q -B c-contract "$BASE"
printf 'export const contract = "v2"\n' >contract/index.ts
git add -A
git commit -q -m contract
expect_true "a contract change is true" "$BASE" "$(git rev-parse HEAD)"

git checkout -q -B c-contract-v2 "$BASE"
printf 'export const contractV2 = "updated"\n' >contract-v2/index.ts
git add -A
git commit -q -m contract-v2
expect_true "a contract-v2 change is true" "$BASE" "$(git rev-parse HEAD)"

git checkout -q -B c-package-json "$BASE"
printf '{ "name": "rumaq-pipeline", "x": 1 }\n' >package.json
git add -A
git commit -q -m package-json
expect_true "a package.json change is true" "$BASE" "$(git rev-parse HEAD)"

git checkout -q -B c-bun-lock "$BASE"
printf 'lockfile v2\n' >bun.lock
git add -A
git commit -q -m bun-lock
expect_true "a bun.lock change is true" "$BASE" "$(git rev-parse HEAD)"

git checkout -q -B c-scripts "$BASE"
printf '#!/usr/bin/env bash\necho hi\n' >scripts/tool.sh
git add -A
git commit -q -m scripts
expect_true "a scripts/ change is true" "$BASE" "$(git rev-parse HEAD)"

# --- true: the rename shapes (#171) --------------------------------------------

git checkout -q -B c-rename-out-groceries "$BASE"
git mv groceries/main.ts docs/moved-from-code.ts
git commit -q -m rename-out-groceries
expect_true "a rename out of groceries/ into docs/ is true — the deletion must surface from the diff (#171)" \
  "$BASE" "$(git rev-parse HEAD)"

git checkout -q -B c-rename-out-scripts "$BASE"
git mv scripts/tool.sh docs/moved.sh
git commit -q -m rename-out-scripts
expect_true "a rename out of scripts/ into docs/ is true — the deletion must surface from the diff" \
  "$BASE" "$(git rev-parse HEAD)"

git checkout -q -B c-rename-into-groceries "$BASE"
git mv docs/keep.md groceries/renamed.ts
git commit -q -m rename-into-groceries
expect_true "a rename from docs/ into groceries/ is true" \
  "$BASE" "$(git rev-parse HEAD)"

git checkout -q -B c-rename-within-groceries "$BASE"
git mv groceries/main.ts groceries/renamed.ts
git commit -q -m rename-within-groceries
expect_true "a rename within groceries/ is true" \
  "$BASE" "$(git rev-parse HEAD)"

git checkout -q -B c-mixed-docs-rename "$BASE"
printf '# docs v2\n' >docs/keep.md
git mv groceries/main.ts docs/moved-from-code.ts
git add -A
git commit -q -m mixed-docs-rename
expect_true "a docs edit mixed with a rename out of groceries/ is true (the mixed-push check — the pipeline half deploys, the only gate since #173)" \
  "$BASE" "$(git rev-parse HEAD)"

# --- false: the box cannot care -------------------------------------------------

git checkout -q -B c-docs "$BASE"
printf '# docs v2\n' >docs/keep.md
printf '# readme v2\n' >README.md
git add -A
git commit -q -m docs
expect_false "a docs-only PR is false" "$BASE" "$(git rev-parse HEAD)"

git checkout -q -B c-rename-within-docs "$BASE"
git mv docs/keep.md docs/renamed.md
git commit -q -m rename-within-docs
expect_false "a rename within docs/ is false" "$BASE" "$(git rev-parse HEAD)"

# #173: the workflow no longer pre-filters pushes, so every main push —
# including one that only edits a GitHub workflow file (ci.yml here; editing
# deploy-vps.yml itself is the same class) — reaches this verdict and relies
# on "false" to skip the deploy steps. The pathspecs must never sweep .github/.
git checkout -q -B c-other-workflow "$BASE"
printf 'name: CI v2\n' >.github/workflows/ci.yml
git add -A
git commit -q -m other-workflow
expect_false "a push that only edits a GitHub workflow file is false (#173: every main push reaches the verdict)" \
  "$BASE" "$(git rev-parse HEAD)"

expect_false "an empty diff (base == head) is false" "$BASE" "$BASE"

# --- fail-safe ------------------------------------------------------------------

expect_true "a zero base SHA is true (the previous head of main is unknown — deploy to be safe)" \
  "0000000000000000000000000000000000000000" "$BASE"

# --- errors ---------------------------------------------------------------------

expect_error "no args"
expect_error "a base without a head" "$BASE"
expect_error "an unknown target" "$BASE" "$BASE" app
expect_error "a base SHA that is not in history" \
  "0000000000000000000000000000000000000001" "$BASE"

# --- the diff itself (#171 red-proof) -------------------------------------------
#
# A PATH shim that records every git invocation's argv, then defers to the
# real binary: the pin observes what the gate actually asks git to do, so
# dropping --no-renames from the diff fails this case even though the verdict
# cannot flip (see the header).
REAL_GIT="$(command -v git)"
mkdir -p "$WORK/bin"
cat >"$WORK/bin/git" <<SHIM
#!/usr/bin/env bash
printf '%s\n' "\$*" >>"$WORK/git-argv.log"
exec "$REAL_GIT" "\$@"
SHIM
chmod 755 "$WORK/bin/git"

git checkout -q -B c-argv-pin "$BASE"
printf 'export const scrape = () => [2]\n' >groceries/main.ts
git add -A
git commit -q -m argv-pin
HEAD_SHA="$(git rev-parse HEAD)"

PATH="$WORK/bin:$PATH" OUT="$(bash "$SCRIPT" "$BASE" "$HEAD_SHA" 2>"$WORK/stderr.txt")" &&
  ST=0 || ST=$?
[ "$ST" -eq 0 ] || fail "the shimmed run: expected exit 0, got $ST"
[ "$OUT" = "true" ] || fail "the shimmed run: expected verdict 'true', got: '$OUT'"

DIFF_ARGV="$(grep -m1 '^diff ' "$WORK/git-argv.log" || true)"
[ -n "$DIFF_ARGV" ] ||
  fail "the gate never ran git diff (argv log: $(cat "$WORK/git-argv.log" 2>/dev/null || echo empty))"
[[ "$DIFF_ARGV" == *' --name-only '* ]] ||
  fail "the gate's diff must be --name-only, got: '$DIFF_ARGV'"
[[ "$DIFF_ARGV" == *' --no-renames '* ]] ||
  fail "the gate's diff dropped --no-renames (#171): a rename could collapse the changed set, got: '$DIFF_ARGV'"
[[ "$DIFF_ARGV" == *' -- groceries contract contract-v2 package.json bun.lock scripts/' ]] ||
  fail "the gate's diff lost the deploy pathspecs, got: '$DIFF_ARGV'"
pass "the diff carries --name-only --no-renames and the deploy pathspecs (drop the flag and this fails)"

printf 'needs-deploy: all cases green\n'
