#!/usr/bin/env bash
# scripts/lib/tmp.sh — run-scoped TMPDIR, the startup sweep, and the
# empty-TMPDIR assertion shared by the test/bench entrypoints.
#
# Sourced by scripts/test.sh, scripts/bench.sh and scripts/test/tmp-dirs.sh
# (which unit-tests the pieces below). Source-only: never executed, and it sets
# no shell options, so sourcing it leaves the caller's `set -euo pipefail`
# behaviour alone. `rumaq_tmp_enter_scope` does install the EXIT/INT/TERM traps:
# use it only in an entrypoint that owns process teardown.
#
# The incident (RumaQ-pipeline issue #70): every suite leaked a state dir when a
# run was killed, timed out, or threw in `beforeAll` before its cleanup existed.
# ~14.8k `/tmp/rumaq-*` dirs / ~2.3 GB had accumulated by 2026-11-09, and the
# `/tmp` tmpfs user quota (EDQUOT) stopped the laptop writing files and spawning
# processes. The layers here are what make that survivable:
#
#   rumaq_tmp_enter_scope  one run-scoped TMPDIR per run, removed on
#                          EXIT/INT/TERM: a killed green-or-red run leaves at
#                          most ONE directory behind instead of hundreds;
#   rumaq_tmp_assert_clean refuse to report a green run while that directory
#                          still holds anything: a leak is a red build now, not
#                          a quota death in three months;
#   rumaq_tmp_sweep        reclaim `rumaq-*` entries older than a few hours
#                          from the temp root, which is what retires the
#                          directories an earlier KILLed run left behind.
#
# The sweep is safe next to another suite sharing the temp root: it only looks
# at direct children of that root, only at directories, only older than the age
# floor, and never at this run's own TMPDIR. The window is also the bound: a
# scope untouched for the whole window (a hung suite, a long idle) is
# indistinguishable from an abandoned one and may be swept. See docs/TESTING.md.
#
# Documented in docs/TESTING.md.

# The age floor, in minutes. Nothing younger than this is ever swept — not even
# with an explicit override, because a shorter window could delete a live
# suite's run directory.
RUMAQ_TMP_SWEEP_MIN_AGE_MINUTES=60

# `find -mmin` window used when RUMAQ_TMP_SWEEP_MAX_AGE_MINUTES is unset.
RUMAQ_TMP_SWEEP_DEFAULT_AGE_MINUTES=180

# How many swept paths to print before collapsing the list into a count.
RUMAQ_TMP_SWEEP_PRINT_LIMIT=30

# The run TMPDIR entries the runner owns, not the tests: a bounded byte-compile
# cache (one per run, removed with the scope either way). Everything else in the
# scope is test state and must be gone before the run may report green.
RUMAQ_TMP_ASSERT_IGNORE='node-compile-cache'

# rumaq_tmp_base — the temp root this process sweeps and creates its run scope
# in. `TMPDIR` is the platform answer; RUMAQ_TMP_SWEEP_ROOT pins it (the tests
# use that to sweep a throwaway root instead of /tmp). A trailing slash is
# dropped so path comparisons and `mktemp` templates stay unambiguous.
rumaq_tmp_base() {
  local base="${RUMAQ_TMP_SWEEP_ROOT:-${TMPDIR:-/tmp}}"
  [ -n "$base" ] || base=/tmp
  printf '%s\n' "${base%/}"
}

# rumaq_tmp_enter_scope — create this run's TMPDIR, export it, and register the
# removal traps. Every child process (the test runner, the tests, their
# subprocesses) then writes inside one directory this script owns.
rumaq_tmp_enter_scope() {
  local base run
  base="$(rumaq_tmp_base)"
  if ! run="$(mktemp -d "$base/rumaq-run-XXXXXX")"; then
    printf 'scripts/lib/tmp.sh: cannot create a run TMPDIR under %s\n' "$base" >&2
    return 1
  fi
  RUMAQ_TMP_PREV_DIR="${TMPDIR-}"
  RUMAQ_TMP_PREV_DIR_SET="${TMPDIR+set}"
  RUMAQ_TMP_RUN_DIR="$run"
  export RUMAQ_TMP_RUN_DIR
  export TMPDIR="$run"
  # Keep the runner's byte-compile cache inside the scope, under the name it
  # would use anyway, so it is never mistaken for a leaked state dir and never
  # outlives the run. It cannot be reused across runs either way — TMPDIR is
  # fresh per run — so this only keeps the cache within one run's workers.
  export NODE_COMPILE_CACHE="$run/node-compile-cache"
  trap 'rumaq_tmp_leave_scope' EXIT
  trap 'rumaq_tmp_leave_scope; exit 130' INT
  trap 'rumaq_tmp_leave_scope; exit 143' TERM
}

# rumaq_tmp_leave_scope — remove this run's TMPDIR and restore the caller's
# TMPDIR. Idempotent: the INT/TERM traps exit through the EXIT trap.
rumaq_tmp_leave_scope() {
  local dir="${RUMAQ_TMP_RUN_DIR:-}"
  RUMAQ_TMP_RUN_DIR=""
  if [ "${RUMAQ_TMP_PREV_DIR_SET:-}" = "set" ]; then
    export TMPDIR="${RUMAQ_TMP_PREV_DIR-}"
  else
    unset TMPDIR
  fi
  unset RUMAQ_TMP_PREV_DIR RUMAQ_TMP_PREV_DIR_SET
  [ -n "$dir" ] && [ -d "$dir" ] || return 0
  if [ "${RUMAQ_KEEP_TMPDIR:-}" = "1" ]; then
    printf 'keeping the run TMPDIR for inspection: %s\n' "$dir" >&2
    return 0
  fi
  # A safety rail, not a formality: this is the only `rm -rf` in the repo that
  # would take a caller-supplied path, so refuse anything the scope itself did
  # not name. Only the final path component is checked: a glob over the whole
  # path would also match a directory nested under a `rumaq-run-*` ancestor
  # (i.e. anything inside the run scope, which is exactly where a stale or
  # nested value can point).
  case "${dir##*/}" in
    rumaq-run-*) ;;
    *)
      printf 'scripts/lib/tmp.sh: refusing to remove %s (not a run TMPDIR)\n' "$dir" >&2
      return 0
      ;;
  esac
  rm -rf -- "$dir"
}

# rumaq_tmp_assert_clean [dir] — fail (1) when the run TMPDIR still holds
# entries after a green suite, listing them. RUMAQ_TMP_ALLOW_LEFTOVERS=1 turns
# the failure into a warning, for debugging a leak with the directory in place.
rumaq_tmp_assert_clean() {
  local dir="${1:-${RUMAQ_TMP_RUN_DIR:-}}" listing count
  [ -n "$dir" ] && [ -d "$dir" ] || return 0
  listing="$(find "$dir" -mindepth 1 -maxdepth 1 -print 2>/dev/null | sort)" || true
  # Drop the runner-owned cache entries; keep everything else.
  if [ -n "$listing" ]; then
    local entry kept=""
    while IFS= read -r entry; do
      case " $RUMAQ_TMP_ASSERT_IGNORE " in
        *" $(basename "$entry") "*) continue ;;
      esac
      kept="$kept$entry"$'\n'
    done <<< "$listing"
    listing="${kept%$'\n'}"
  fi
  [ -n "$listing" ] || return 0
  count="$(printf '%s\n' "$listing" | wc -l | tr -d ' ')"
  if [ "${RUMAQ_TMP_ALLOW_LEFTOVERS:-}" = "1" ]; then
    printf 'warning: %s still holds %s entr%s after the suite (allowed by RUMAQ_TMP_ALLOW_LEFTOVERS=1):\n' \
      "$dir" "$count" "$([ "$count" = 1 ] && echo y || echo ies)" >&2
    printf '%s\n' "$listing" | sed 's/^/  /' >&2
    return 0
  fi
  {
    printf 'FAIL: the run-scoped TMPDIR is not empty after a green suite (%s):\n' "$dir"
    printf '%s\n' "$listing" | sed 's/^/  /'
    printf '%s\n' \
      "This run leaked $count temp entr$([ "$count" = 1 ] && echo y || echo ies)." \
      'A state dir is created outside tempStateDir() (groceries/scraper/test/support/temp-dir.ts),' \
      'or a cleanup path failed. Nothing leaked past the run itself — the' \
      'directory above is removed with the run scope — but a killed run would' \
      'leave it in place, which is how issue #70 reached 14.8k directories.' \
      'To inspect it, re-run with RUMAQ_TMP_ALLOW_LEFTOVERS=1 RUMAQ_KEEP_TMPDIR=1.'
  } >&2
  return 1
}

# rumaq_tmp_sweep [max_age_minutes] [root] — remove `rumaq-*` directories
# directly under the temp root whose mtime is older than the window, printing
# what it removed. Safe to run concurrently with another suite: see the header.
rumaq_tmp_sweep() {
  local max_age="${1:-${RUMAQ_TMP_SWEEP_MAX_AGE_MINUTES:-$RUMAQ_TMP_SWEEP_DEFAULT_AGE_MINUTES}}"
  local root="${2:-$(rumaq_tmp_base)}"
  local dir current="${RUMAQ_TMP_RUN_DIR:-}" removed=0 shown=0 listing=""

  if ! [[ "$max_age" =~ ^[0-9]+$ ]]; then
    printf 'scripts/lib/tmp.sh: ignoring non-numeric sweep age %s\n' "$max_age" >&2
    return 0
  fi
  if [ "$max_age" -lt "$RUMAQ_TMP_SWEEP_MIN_AGE_MINUTES" ]; then
    printf 'scripts/lib/tmp.sh: raising the sweep age from %s to the %s-minute floor\n' \
      "$max_age" "$RUMAQ_TMP_SWEEP_MIN_AGE_MINUTES" >&2
    max_age="$RUMAQ_TMP_SWEEP_MIN_AGE_MINUTES"
  fi
  [ -d "$root" ] || return 0

  # -maxdepth 1: only entries a run creates directly in the root. -type d: a
  # symlink is neither followed nor removed. -mmin: the age filter, so a suite
  # running against the same root right now is never touched.
  while IFS= read -r dir; do
    [ -n "$dir" ] || continue
    [ "$dir" = "$current" ] && continue
    if rm -rf -- "$dir" 2>/dev/null; then
      removed=$((removed + 1))
      if [ "$shown" -lt "$RUMAQ_TMP_SWEEP_PRINT_LIMIT" ]; then
        listing="$listing  $dir"$'\n'
        shown=$((shown + 1))
      fi
    fi
  done < <(find "$root" -mindepth 1 -maxdepth 1 -type d -name 'rumaq-*' -mmin "+$max_age" 2>/dev/null | sort)

  [ "$removed" -gt 0 ] || return 0
  printf 'swept %s leaked rumaq-* temp dir(s) older than %s minutes under %s:\n' \
    "$removed" "$max_age" "$root" >&2
  printf '%s' "$listing" >&2
  if [ "$removed" -gt "$shown" ]; then
    printf '  … and %s more\n' "$((removed - shown))" >&2
  fi
}
