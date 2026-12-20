#!/usr/bin/env bash
# scripts/test.sh — the single entrypoint for every suite in this repo.
#
#   ./scripts/test.sh unit [groceries-scraper] [args…]
#   ./scripts/test.sh bench [args…]
#   ./scripts/test.sh deploy-artifact [args…]
#   ./scripts/test.sh contract-sync [args…]
#   ./scripts/test.sh tmp-dirs [args…]
#   ./scripts/test.sh repair-catalog [args…]
#   ./scripts/test.sh v2-discover-vps [args…]
#   ./scripts/test.sh v2-extract-vps [args…]
#   ./scripts/test.sh v2-export-932-inputs [args…]
#   ./scripts/test.sh v2-gemini-pilot [args…]
#   ./scripts/test.sh needs-deploy [args…]
#
# Temp-dir hygiene (RumaQ-pipeline issue #70). Every invocation runs inside ONE
# run-scoped TMPDIR, created here and removed on EXIT/INT/TERM, and before the
# suite starts it sweeps the `rumaq-*` directories an earlier killed run left in
# the temp root:
#
#   TMPDIR=$(mktemp -d "${TMPDIR:-/tmp}/rumaq-run-XXXXXX")
#   trap remove EXIT INT TERM
#   sweep rumaq-* older than 3 h  (never today's run; the window is the bound)
#   run the suite
#   assert the run TMPDIR is empty, listing what is left if it is not
#
# Why it is worth the ceremony: the suite used to create ~150 state dirs per
# run and remove them in each test's own cleanup. A killed, timed-out or
# `beforeAll`-failing run skipped that cleanup, and by 2026-11-09 ~14.8k leaked
# `/tmp/rumaq-*` dirs (~2.3 GB) had exhausted the `/tmp` tmpfs user quota —
# EDQUOT broke writes and process spawning on the laptop. Now a killed run
# leaves at most one directory (swept by a later run), and any leak that
# survives a green suite fails the run with the offending paths listed instead
# of growing the pile silently. Escape hatches while debugging:
# RUMAQ_TMP_ALLOW_LEFTOVERS=1 (warn instead of fail) and RUMAQ_KEEP_TMPDIR=1
# (keep the run directory). See docs/TESTING.md and scripts/lib/tmp.sh.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
# shellcheck source=lib/tmp.sh
. "$ROOT_DIR/scripts/lib/tmp.sh"

SUITE="${1:-unit}"
shift || true

case "$SUITE" in
  unit | decision-bench | bench | deploy-artifact | contract-sync | tmp-dirs | repair-catalog | v2-discover-vps | v2-extract-vps | v2-export-932-inputs | v2-gemini-pilot | ci-scope | needs-deploy) ;;
  *)
    echo "Usage: $0 [unit [groceries-scraper]|decision-bench|bench|deploy-artifact|contract-sync|tmp-dirs|repair-catalog|v2-discover-vps|v2-extract-vps|v2-export-932-inputs|v2-gemini-pilot|ci-scope|needs-deploy]"
    exit 1
    ;;
esac

# Reclaim what earlier killed runs left behind, then fence this run off in its
# own TMPDIR so its own leftovers die with it.
rumaq_tmp_sweep
rumaq_tmp_enter_scope

case "$SUITE" in
  unit)
    # Optional pipeline selector: `test.sh unit [groceries-scraper] [args...]`.
    if [[ "${1:-}" == "groceries-scraper" ]]; then
      shift
    fi
    cd "$ROOT_DIR" && bunx vp test --project groceries-scraper "$@"
    ;;
  decision-bench)
    # Offline unit tests for scripts/decision-bench/: the payload builder, the
    # report math and the retry/call-cap runner. Fake fetch only — no live
    # calls, no key required.
    cd "$ROOT_DIR" && bunx vp test --project decision-bench "$@"
    ;;
  bench)
    # Offline unit tests for groceries/scraper/scripts/bench/: the append-only store guards, CLI
    # parsing, vision request shape/parser reuse, embedding math and the report
    # math. Fake clients only — no live calls, no key required.
    cd "$ROOT_DIR" && bunx vp test --project bench "$@"
    ;;
  deploy-artifact)
    # Builds the exact archive deploy/groceries-vps.sh uploads and drives its
    # verifier with handcrafted bad tars (symlinks, browsers/, missing
    # bundles, missing pdfjs worker asset, oversized, ..): these failures
    # would otherwise surface on the box after the upload. The real build
    # also runs the bundled PDF-text extraction smoke — a bundle that cannot
    # extract fails the deploy here, not at 06:00 WIB.
    bash "$ROOT_DIR/scripts/test/vps-deploy.sh" "$@"
    ;;
  contract-sync)
    # Offline tests for the vendored-contract sync and CI gate: fixtures are
    # vendored byte-for-byte, deleted fixtures disappear, and both gate modes
    # catch changed/removed/extra fixtures without touching GitHub.
    bash "$ROOT_DIR/scripts/test/contract-sync.sh" "$@"
    ;;
  tmp-dirs)
    # The temp-dir guard's own tests (issue #70): the sweep's age filter, the
    # empty-TMPDIR assertion, the run scope, what a SIGKILLed run leaves behind,
    # and both entrypoints end to end. This suite runs a nested green suite, so
    # it also proves the scope nests.
    bash "$ROOT_DIR/scripts/test/tmp-dirs.sh" "$@"
    ;;
  repair-catalog)
    # Offline fixture tests for the guarded 1 kg catalog-anchor repair (#116):
    # the dry run, the two-field apply with its backup/temp+rename/reload
    # verification, the no-op, every guard refusal, and the --remote assembly
    # against a stubbed ssh. No network, no box.
    bash "$ROOT_DIR/scripts/test/repair-catalog.sh" "$@"
    ;;
  v2-discover-vps)
    # Offline tests for the Phase 4 Superindo v2 discovery VPS wrapper (#235):
    # --help, --publish refusal, slug & host validation, D4 off-git guard,
    # --local-dir non-empty safety, --dry-run plan + zero secrets, and stubbed
    # ssh/rsync end-to-end verification. No network, no box.
    bash "$ROOT_DIR/scripts/test/v2-discover-vps.sh" "$@"
    ;;
  v2-extract-vps)
    # Offline tests for the Phase 5 Superindo v2 extract/reprocess VPS wrapper (#250):
    # --help, --publish refusal, flag/UUID/slug/mode/freeze-dir/numeric/host
    # validation, --dry-run+--confirm-paid conflict, --run-id single-revision
    # guard, --plan-only zero secrets, and stubbed ssh/sudo E2E tests.
    bash "$ROOT_DIR/scripts/test/v2-extract-vps.sh" "$@"
    ;;
  v2-export-932-inputs)
    # Offline tests for the RumaQ#932 read-only VPS export wrapper:
    # --help, --publish refusal, flag/slug/UUID/limit/host validation,
    # D4 off-git guards, --plan-only zero secrets, and stubbed ssh/psql/rsync E2E.
    bash "$ROOT_DIR/scripts/test/v2-export-932-inputs.sh" "$@"
    ;;
  v2-gemini-pilot)
    # Offline tests for the Phase 4 Gate C2 Gemini micro-pilot wrapper (#240):
    # --help, --publish refusal, D4 off-git --out-dir guard, default --dry-run
    # against 6 synthetic JPEGs + 60 decision gold items, and zero secret leaks.
    bash "$ROOT_DIR/scripts/test/v2-gemini-pilot.sh" "$@"
    ;;
  ci-scope)
    # Offline fixture tests for the CI scope classifier (#143): docs-only and
    # full verdicts, the fail-safe zero base, and the error contract — bad
    # usage and a base SHA that is not in history exit non-zero with no
    # verdict on stdout, so a crashing classifier can never read as a skip.
    bash "$ROOT_DIR/scripts/test/ci-scope.sh" "$@"
    ;;
  needs-deploy)
    # Offline tests for the VPS deploy-decision gate (#171): every deploy
    # path flips the verdict true, renames out of/into/within the deploy
    # paths cannot silence a needed deploy, docs-only and empty diffs stay
    # false, the zero-base fail-safe stays true, the error contract (a
    # crashing gate exits non-zero with no verdict) holds, and the diff
    # carries --no-renames — the #171 red-proof observes the gate's actual
    # git invocation through an argv-recording shim.
    bash "$ROOT_DIR/scripts/test/needs-deploy.sh" "$@"
    ;;
esac

# A green suite that still holds temp entries is a leak: fail here, where it is
# one line of output, instead of after a few thousand more runs exhaust the
# user's tmpfs quota. The EXIT trap removes the directory either way.
rumaq_tmp_assert_clean
