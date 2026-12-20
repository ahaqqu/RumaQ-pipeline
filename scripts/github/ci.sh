#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/../.." && pwd)"

echo "=== CI: style check ==="
bash "$ROOT_DIR/scripts/style.sh" --check

echo "=== CI: groceries-scraper tests ==="
"$ROOT_DIR/scripts/test.sh" unit groceries-scraper

echo "=== CI: bench tests ==="
# Offline: append-only store guards, CLI parsing, vision request shape/parser
# reuse, embedding batching/top-1 math, decision payload/gold/report maths and
# report math. Fake clients only.
"$ROOT_DIR/scripts/test.sh" bench

echo "=== CI: bench sample integrity ==="
# Zero network, no key: proves the committed samples match version.json and the
# run store is readable. `run` itself stays a deliberate owner action.
"$ROOT_DIR/scripts/bench.sh" status

echo "=== CI: bench fresh-clone proof (empty TMPDIR, no key) ==="
# The vision pages are committed, so a clean checkout can verify and plan a run
# with no lab fetch. TMPDIR is an empty throwaway dir and the key is unset:
# a reintroduced fetch or key probe fails here. The directory must stay empty —
# which is now also the proof that bench.sh removed its run-scoped TMPDIR: the
# "the dry run wrote nothing" half moved inside bench.sh, whose empty-TMPDIR
# assertion fails the run (naming the path) before the scope is removed.
BENCH_FRESH_TMP="$(mktemp -d)"
trap 'rm -rf "$BENCH_FRESH_TMP"' EXIT
env -u OPEN_ROUTER_KEY TMPDIR="$BENCH_FRESH_TMP" bash "$ROOT_DIR/scripts/bench.sh" status
env -u OPEN_ROUTER_KEY TMPDIR="$BENCH_FRESH_TMP" \
  bash "$ROOT_DIR/scripts/bench.sh" run --task vision --model google/gemini-3.8-flash --dry-run
env -u OPEN_ROUTER_KEY TMPDIR="$BENCH_FRESH_TMP" \
  bash "$ROOT_DIR/scripts/bench.sh" run --task decision --model perplexity/pplx-decider-v1.2 --dry-run
env -u OPEN_ROUTER_KEY TMPDIR="$BENCH_FRESH_TMP" \
  bash "$ROOT_DIR/scripts/bench.sh" run --task verifier --arm production-gemini \
  --model google/gemini-3.8-flash --dry-run
if [ -n "$(ls -A "$BENCH_FRESH_TMP")" ]; then
  echo "bench fresh-clone proof: the dry run wrote into TMPDIR ($BENCH_FRESH_TMP)" >&2
  exit 1
fi

echo "=== CI: verifier report freshness ==="
# report.md is DERIVED from the frozen sample + committed run files: a fresh
# offline render must reproduce the committed bytes. This turns "generated,
# never hand-edited" into a check, and it also catches a renderer edit that was
# not followed by a regeneration.
BENCH_REPORT_TMP="$(mktemp -d)"
trap 'rm -rf "$BENCH_FRESH_TMP" "$BENCH_REPORT_TMP"' EXIT
env -u OPEN_ROUTER_KEY bash "$ROOT_DIR/scripts/bench.sh" report --task verifier --out - \
  > "$BENCH_REPORT_TMP/report.md"
diff -q "$BENCH_REPORT_TMP/report.md" "$ROOT_DIR/benchmarks/verifier/report.md"

echo "=== CI: VPS deploy artifact ==="
# Builds the exact archive deploy/groceries-vps.sh uploads and drives its
# verifier with handcrafted bad tars (symlinks, browsers/, missing bundles,
# oversized, ..): these failures would otherwise surface on the box after
# the upload.
bash "$ROOT_DIR/scripts/test/vps-deploy.sh"

echo "=== CI: temp-dir guard tests ==="
# Issue #70: the sweep's age filter (aged rumaq-* goes, fresh stays, the current
# run's scope is never touched), the empty-TMPDIR assertion, the run scope, what
# a SIGKILLed run leaves behind, and both entrypoints end to end.
bash "$ROOT_DIR/scripts/test/tmp-dirs.sh"

echo "=== CI: ci-scope classifier tests ==="
# Issue #143: the policy that sizes the gate itself is CI-tested — docs-only
# and full verdicts, the fail-safe zero base, and the error contract (a
# crashing ci-scope.sh exits non-zero with no verdict, which the workflow
# turns red instead of reading as a skip).
bash "$ROOT_DIR/scripts/test/ci-scope.sh"

echo "=== CI: needs-deploy gate tests ==="
# Issue #171: the gate that decides the VPS deploy is CI-tested — every
# deploy path flips the verdict true, renames out of/into/within the deploy
# paths cannot silence a needed deploy, docs-only and empty diffs stay false,
# the fail-safe zero base and the error contract hold, and the diff carries
# --no-renames (observed through a git argv shim — dropping the flag fails
# the suite).
bash "$ROOT_DIR/scripts/test/needs-deploy.sh"

echo "=== CI: repair-catalog script tests ==="
# Offline fixtures for the guarded 1 kg catalog-anchor repair (#116): the dry
# run, the two-field apply with backup/temp+rename/reload verification, the
# no-op, every guard refusal, and the --remote assembly against a stubbed ssh.
# No network, no box.
bash "$ROOT_DIR/scripts/test/repair-catalog.sh"

echo "=== CI: v2-discover-vps script tests ==="
# Offline fixtures for the Phase 4 Superindo v2 discovery VPS wrapper (#235):
# flag validation, --publish refusal, D4 off-git guard, --dry-run plan + zero
# secrets, and stubbed ssh/rsync end-to-end verification. No network, no box.
bash "$ROOT_DIR/scripts/test/v2-discover-vps.sh"

echo "=== CI: v2-extract-vps script tests ==="
# Offline fixtures for the Phase 5 Superindo v2 extract/reprocess VPS wrapper (#250):
# flag/UUID/slug/mode/freeze-dir/numeric/host validation, --publish refusal,
# --plan-only zero secrets, and stubbed ssh/sudo E2E tests. No network, no box.
bash "$ROOT_DIR/scripts/test/v2-extract-vps.sh"

echo "=== CI: v2-export-932-inputs script tests ==="
# Offline fixtures for the RumaQ#932 read-only VPS export wrapper:
# flag/slug/UUID/limit/host validation, D4 off-git guards, --plan-only zero secrets,
# and stubbed ssh/sudo/psql/rsync E2E tests. No network, no box.
bash "$ROOT_DIR/scripts/test/v2-export-932-inputs.sh"

echo "=== CI: v2-gemini-pilot script tests ==="
# Offline fixtures for the Phase 4 Gate C2 Gemini micro-pilot wrapper (#240):
# --help, --publish refusal, D4 off-git --out-dir guard, default --dry-run
# against 6 synthetic JPEGs + 60 decision gold items, and zero secret leaks.
bash "$ROOT_DIR/scripts/test/v2-gemini-pilot.sh"

echo "=== CI: audit ==="
bun audit --audit-level=critical

echo "=== CI: contract sync script tests ==="
# Offline: proves the sync/gate scripts catch changed, removed and extra
# fixtures before the real pinned gate downloads anything.
bash "$ROOT_DIR/scripts/test/contract-sync.sh"

echo "=== CI: contract sync check ==="
bash "$ROOT_DIR/scripts/github/check-contract-sync.sh"

echo "=== CI: passed ==="
