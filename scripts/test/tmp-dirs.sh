#!/usr/bin/env bash
# scripts/test/tmp-dirs.sh — the temp-dir guard's own tests (issue #70).
#
# The bug this prevents: test runs leaked a `/tmp/rumaq-*` state dir whenever a
# run was killed, timed out, or threw in `beforeAll` before its cleanup existed.
# By 2026-11-09 that was ~14.8k directories / ~2.3 GB, and the `/tmp` tmpfs user
# quota (EDQUOT) stopped the laptop writing files and spawning processes.
#
# The fix is layered, so this file tests the layers separately AND the wiring:
#
#   1. `rumaq_tmp_sweep` age filter — an aged `rumaq-*` directory goes, a fresh
#      one stays (a live suite's TMPDIR may never be swept), a non-matching
#      name stays, a non-directory stays, and the age floor holds even when a
#      caller asks for a shorter window;
#   2. `rumaq_tmp_assert_clean` — an empty run scope passes, a leftover fails
#      with the offending path named, RUMAQ_TMP_ALLOW_LEFTOVERS=1 downgrades it;
#   3. `rumaq_tmp_enter_scope` / `rumaq_tmp_leave_scope` — one run-scoped
#      TMPDIR under the base, removed on the way out;
#   4. a SIGKILLed run leaves exactly ONE directory behind, which the sweep
#      reclaims once it is old enough (and leaves alone before that);
#   5. end to end, through the real entrypoints: `scripts/test.sh` and
#      `scripts/bench.sh` sweep an aged leak at startup, report green, and leave
#      the caller's TMPDIR empty.
#
# No network, no model calls. Run: ./scripts/test/tmp-dirs.sh (CI runs it from
# scripts/github/ci.sh; ./scripts/test.sh tmp-dirs also works).
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# shellcheck source=../lib/tmp.sh
. "$ROOT_DIR/scripts/lib/tmp.sh"

WORK="$(mktemp -d "${TMPDIR:-/tmp}/rumaq-tmp-dirs-test-XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

fail() {
  printf 'FAIL: %s\n' "$*" >&2
  exit 1
}

pass() {
  printf 'ok   %s\n' "$*"
}

# --- 1. the sweep's age filter ---------------------------------------------
sweep_root="$WORK/sweep"
mkdir -p "$sweep_root/rumaq-aged" "$sweep_root/rumaq-fresh" "$sweep_root/other-aged"
mkdir -p "$sweep_root/container/rumaq-nested"
printf 'state\n' >"$sweep_root/rumaq-aged/state.json"
printf 'keep\n' >"$sweep_root/other-aged/payload"
printf 'nested\n' >"$sweep_root/container/rumaq-nested/state.json"
printf 'not a directory\n' >"$sweep_root/rumaq-aged-file"
touch -d '4 hours ago' "$sweep_root/rumaq-aged" "$sweep_root/other-aged" \
  "$sweep_root/container" "$sweep_root/container/rumaq-nested" "$sweep_root/rumaq-aged-file"

sweep_out="$(rumaq_tmp_sweep 60 "$sweep_root" 2>&1)" || fail "the sweep exited non-zero"
[ ! -e "$sweep_root/rumaq-aged" ] || fail "an aged rumaq-* directory survived the sweep"
[ -d "$sweep_root/rumaq-fresh" ] || fail "the sweep removed a fresh rumaq-* directory"
[ -d "$sweep_root/other-aged" ] || fail "the sweep removed a directory that does not match rumaq-*"
[ -d "$sweep_root/container/rumaq-nested" ] ||
  fail "the sweep descended below depth 1 (a live scope's nested state would be at risk)"
[ -f "$sweep_root/rumaq-aged-file" ] || fail "the sweep removed a non-directory rumaq-* entry"
case "$sweep_out" in
  *"$sweep_root/rumaq-aged"*) ;;
  *) fail "the sweep did not print the path it removed: $sweep_out" ;;
esac
pass "the sweep removes aged rumaq-* dirs and prints them; fresh, non-matching, nested and non-directory entries stay"

# A caller asking for a window below the floor is clamped: a two-minute-old run
# directory may belong to a suite that is still working.
sweep_out="$(rumaq_tmp_sweep 1 "$sweep_root" 2>&1)" || fail "the clamped sweep exited non-zero"
[ -d "$sweep_root/rumaq-fresh" ] || fail "a sub-floor age window swept a fresh directory"
case "$sweep_out" in
  *"raising the sweep age"*) ;;
  *) fail "the sweep did not report raising a sub-floor age: $sweep_out" ;;
esac
pass "the sweep never goes below the 60-minute floor, so a live run's scope is safe"

mkdir -p "$sweep_root/rumaq-run-0wnsc0pe"
touch -d '4 hours ago' "$sweep_root/rumaq-run-0wnsc0pe"
RUMAQ_TMP_RUN_DIR="$sweep_root/rumaq-run-0wnsc0pe" rumaq_tmp_sweep 60 "$sweep_root" >/dev/null 2>&1 ||
  fail "the sweep exited non-zero on the current-run case"
[ -d "$sweep_root/rumaq-run-0wnsc0pe" ] ||
  fail "the sweep removed the current run's own TMPDIR"
rm -rf "$sweep_root/rumaq-run-0wnsc0pe"
pass "the sweep never removes the current run's own TMPDIR, however old it looks"

# The sweep root can itself be named rumaq-*: a run scope used as the base of a
# nested entrypoint, or a caller's TMPDIR. The root is the boundary, not a
# candidate — `find -mindepth 1` must keep it even when it is old enough.
root_named="$WORK/rumaq-root"
mkdir -p "$root_named/fresh"
touch -d '4 hours ago' "$root_named"
rumaq_tmp_sweep 60 "$root_named" >/dev/null 2>&1 || fail "the sweep exited non-zero on a rumaq-* root"
[ -d "$root_named" ] || fail "the sweep removed the temp root itself"
[ -d "$root_named/fresh" ] || fail "the sweep removed a fresh entry beside a rumaq-* root"
pass "the sweep never removes its own root, even when the root is named like a leak"

# --- 2. the empty-TMPDIR assertion -----------------------------------------
assert_root="$WORK/assert"
mkdir -p "$assert_root"
rumaq_tmp_assert_clean "$assert_root" || fail "the assertion failed an empty run TMPDIR"

mkdir -p "$assert_root/rumaq-pipeline-leaked"
printf 'state\n' >"$assert_root/rumaq-pipeline-leaked/state.json"
set +e
assert_out="$(rumaq_tmp_assert_clean "$assert_root" 2>&1)"
assert_rc=$?
set -e
[ "$assert_rc" -ne 0 ] || fail "the assertion passed a run TMPDIR that still held a state dir"
case "$assert_out" in
  *"rumaq-pipeline-leaked"*) ;;
  *) fail "the assertion did not name the leftover path: $assert_out" ;;
esac
RUMAQ_TMP_ALLOW_LEFTOVERS=1 rumaq_tmp_assert_clean "$assert_root" >/dev/null 2>&1 ||
  fail "RUMAQ_TMP_ALLOW_LEFTOVERS=1 did not downgrade the assertion to a warning"
rm -rf "$assert_root/rumaq-pipeline-leaked"
pass "a non-empty run TMPDIR fails the run and names the paths; the debugging opt-out warns instead"

# --- 3. the run scope ------------------------------------------------------
scope_root="$WORK/scope"
mkdir -p "$scope_root"
(
  RUMAQ_TMP_SWEEP_ROOT="$scope_root" rumaq_tmp_enter_scope
  case "$TMPDIR" in
    "$scope_root"/rumaq-run-*) ;;
    *) fail "the run scope did not point TMPDIR at a run dir under the base: $TMPDIR" ;;
  esac
  mkdir -p "$TMPDIR/would-be-leak"
  scope_dir="$TMPDIR"
  rumaq_tmp_leave_scope
  [ ! -e "$scope_dir" ] || fail "leaving the run scope left its directory behind: $scope_dir"
)
[ -z "$(ls -A "$scope_root")" ] || fail "the run scope left entries under its base: $(ls -A "$scope_root")"
pass "the run scope creates one TMPDIR under the base and removes it with everything inside"

# `leave_scope` is the only recursive delete on a caller-supplied path; the run
# name is the safety rail, so a path the scope did not name must be left alone.
# The nested case is the one a whole-path glob gets wrong: anything below a
# `rumaq-run-*` ancestor still contains the name, yet is not this run's scope.
guard_root="$WORK/guard"
mkdir -p "$guard_root/not-a-run" "$guard_root/rumaq-run-decoy/nested"
printf 'keep\n' >"$guard_root/not-a-run/state.json"
printf 'keep\n' >"$guard_root/rumaq-run-decoy/nested/state.json"
for candidate in "$guard_root/not-a-run" "$guard_root/rumaq-run-decoy/nested"; do
  if ! (RUMAQ_TMP_RUN_DIR="$candidate" rumaq_tmp_leave_scope) 2>/dev/null; then
    fail "leaving a path that is not a run TMPDIR exited non-zero: $candidate"
  fi
  [ -f "$candidate/state.json" ] ||
    fail "leave_scope removed a directory that is not a run TMPDIR: $candidate"
done
pass "leave_scope refuses to remove a path that is not a run TMPDIR (including a nested one)"

# RUMAQ_KEEP_TMPDIR=1 is documented as the inspect-after-a-run escape hatch; it
# must survive the EXIT trap that would otherwise remove the scope.
keep_root="$WORK/keep"
mkdir -p "$keep_root"
if ! kept="$(
  export RUMAQ_KEEP_TMPDIR=1 RUMAQ_TMP_SWEEP_ROOT="$keep_root"
  rumaq_tmp_enter_scope
  d="$TMPDIR"
  rumaq_tmp_leave_scope
  printf '%s\n' "$d"
)" 2>/dev/null; then
  fail "the RUMAQ_KEEP_TMPDIR=1 flow exited non-zero"
fi
[ -d "$kept" ] || fail "RUMAQ_KEEP_TMPDIR=1 did not keep the run TMPDIR: $kept"
rm -rf "$kept"
pass "RUMAQ_KEEP_TMPDIR=1 keeps the run TMPDIR for inspection"

# --- 4. a SIGKILLed run leaves one directory, and the next run reclaims it --
kill_root="$WORK/killed"
mkdir -p "$kill_root"
RUMAQ_TMP_SWEEP_ROOT="$kill_root" bash -c '
  . "$1/scripts/lib/tmp.sh"
  rumaq_tmp_enter_scope
  mkdir -p "$TMPDIR/probe"
  printf "%s\n" "$TMPDIR" >"$2"
  exec sleep 30
' _ "$ROOT_DIR" "$kill_root/run-dir" &
kill_pid=$!
for _ in $(seq 1 200); do
  [ -s "$kill_root/run-dir" ] && break
  sleep 0.05
done
kill -9 "$kill_pid" 2>/dev/null || true
wait "$kill_pid" 2>/dev/null || true
[ -s "$kill_root/run-dir" ] || fail "the SIGKILL fixture never created its run scope"
killed_dir="$(cat "$kill_root/run-dir")"
[ -d "$killed_dir" ] || fail "a SIGKILLed run removed its own TMPDIR — the fixture is wrong"
[ "$(find "$kill_root" -mindepth 1 -maxdepth 1 -type d -name 'rumaq-run-*' | wc -l | tr -d ' ')" -eq 1 ] ||
  fail "a SIGKILLed run did not leave exactly one directory behind: $(find "$kill_root" -mindepth 1 -maxdepth 1)" 
rumaq_tmp_sweep 60 "$kill_root" >/dev/null 2>&1 || fail "the sweep exited non-zero"
[ -d "$killed_dir" ] || fail "the sweep removed a fresh killed-run directory (it could belong to a live run)"
touch -d '4 hours ago' "$killed_dir"
rumaq_tmp_sweep 60 "$kill_root" >/dev/null 2>&1 || fail "the sweep exited non-zero"
[ ! -e "$killed_dir" ] || fail "the sweep did not reclaim an aged killed-run directory: $killed_dir"
pass "a SIGKILLed run leaves exactly one directory, which a later run sweeps once it is a few hours old"

# --- 5. end to end: the entrypoints --------------------------------------
# `test/support/temp-dir.test.ts` is the cheapest real suite that both creates
# state dirs through the helper and exercises the exit handler, so a green run
# of it proves the three layers fit together.
e2e_root="$WORK/e2e-test-sh"
mkdir -p "$e2e_root/rumaq-leaked-probe/history"
printf 'state\n' >"$e2e_root/rumaq-leaked-probe/history/run.json"
touch -d '5 hours ago' "$e2e_root/rumaq-leaked-probe"
if ! e2e_out="$(cd "$ROOT_DIR" && env TMPDIR="$e2e_root" ./scripts/test.sh unit groceries-scraper \
  test/support/temp-dir.test.ts 2>&1)"; then
  printf '%s\n' "$e2e_out" >&2
  fail "scripts/test.sh failed on a green suite"
fi
case "$e2e_out" in
  *"swept 1 leaked rumaq-* temp dir"*) ;;
  *)
    printf '%s\n' "$e2e_out" >&2
    fail "scripts/test.sh did not sweep the aged leak in its TMPDIR at startup"
    ;;
esac
[ ! -e "$e2e_root/rumaq-leaked-probe" ] || fail "scripts/test.sh left the aged leak in place"
[ -z "$(ls -A "$e2e_root")" ] ||
  fail "scripts/test.sh left entries in the caller's TMPDIR after a green run: $(ls -A "$e2e_root")"
pass "scripts/test.sh sweeps an aged leak at startup and leaves the caller's TMPDIR empty after a green run"

# Same proof for the other entrypoint. `status` is offline and writes nothing
# into TMPDIR by design — the assertion inside bench.sh is what enforces it.
bench_root="$WORK/e2e-bench-sh"
mkdir -p "$bench_root/rumaq-leaked-probe"
printf 'state\n' >"$bench_root/rumaq-leaked-probe/run.json"
touch -d '5 hours ago' "$bench_root/rumaq-leaked-probe"
if ! bench_out="$(cd "$ROOT_DIR" && env TMPDIR="$bench_root" ./scripts/bench.sh status 2>&1)"; then
  printf '%s\n' "$bench_out" >&2
  fail "scripts/bench.sh status failed"
fi
case "$bench_out" in
  *"swept 1 leaked rumaq-* temp dir"*) ;;
  *)
    printf '%s\n' "$bench_out" >&2
    fail "scripts/bench.sh did not sweep the aged leak in its TMPDIR at startup"
    ;;
esac
[ ! -e "$bench_root/rumaq-leaked-probe" ] || fail "scripts/bench.sh left the aged leak in place"
[ -z "$(ls -A "$bench_root")" ] ||
  fail "scripts/bench.sh left entries in the caller's TMPDIR after a green run: $(ls -A "$bench_root")"
pass "scripts/bench.sh sweeps an aged leak at startup and leaves the caller's TMPDIR empty after a green run"

printf 'tmp-dirs: all checks passed\n'
