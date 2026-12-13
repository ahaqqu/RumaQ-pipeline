#!/usr/bin/env bash
# scripts/test/contract-sync.sh — offline tests for the vendored contract gates.
#
# Drives the real sync and check scripts against fake, local upstreams (a git
# repo plus source tarballs) so every assertion is deterministic and needs no
# GitHub access, covering BOTH legacy contract/ and v2 contract-v2/:
#
#   pinned gate: accepts both vendored trees; fails on manually edited,
#                deleted, or extra files/fixtures, hand-edited schemas,
#                vendored or upstream symlinks, stray *.test.ts in contract-v2/,
#                or missing pin files; ignores upstream pin files and
#                bun-managed node_modules; supports distinct pinned SHAs;
#   drift gate:  reports added/removed/changed files in both trees against
#                upstream main while ignoring upstream server/src/contract/*.test.ts;
#                stays quiet when main matches both vendored trees;
#   sync:        vendors contract/ (default) and contract-v2/ (--v2, --all)
#                byte-for-byte, excludes *.test.ts from contract-v2/, removes
#                stale fixtures, preserves node_modules, and leaves the target
#                byte-identical on unreachable SHAs, symlinks, or incomplete trees.
#
# Run: bash scripts/test/contract-sync.sh (CI runs it from scripts/github/ci.sh)
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/rumaq-contract-sync-test-XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }
pass() { printf 'ok   %s\n' "$*"; }

SHA_V1="$(awk '!/^[[:space:]]*(#|$)/ { print; exit }' "$ROOT_DIR/contract/CONTRACT_SOURCE_SHA")"
[[ $SHA_V1 =~ ^[0-9a-f]{40}$ ]] || fail "contract/CONTRACT_SOURCE_SHA does not start with a full SHA"

SHA_V2="$(awk '!/^[[:space:]]*(#|$)/ { print; exit }' "$ROOT_DIR/contract-v2/CONTRACT_SOURCE_SHA")"
[[ $SHA_V2 =~ ^[0-9a-f]{40}$ ]] || fail "contract-v2/CONTRACT_SOURCE_SHA does not start with a full SHA"

ARCHIVES="$WORK/archives"
VENDORED_V1="$WORK/vendored-v1"
VENDORED_V2="$WORK/vendored-v2"
GATE="$WORK/gate"
mkdir -p "$ARCHIVES" "$VENDORED_V1" "$VENDORED_V2"

cp -a "$ROOT_DIR/contract/." "$VENDORED_V1/"
rm -rf "$VENDORED_V1/node_modules"
rm -f "$VENDORED_V1/CONTRACT_SOURCE_SHA"

cp -a "$ROOT_DIR/contract-v2/." "$VENDORED_V2/"
rm -rf "$VENDORED_V2/node_modules"
rm -f "$VENDORED_V2/CONTRACT_SOURCE_SHA"
# Upstream server/src/contract/ carries *.test.ts that must be ignored during
# vendoring/checking. Include one in the fake upstream tree.
printf 'import { describe } from "bun:test"\n' >"$VENDORED_V2/wire.test.ts"

# make_archive <archive-name> <top-level-dir> <v1-dir> <v2-dir>
make_archive() {
  local name="$1" root="$2" src_v1="$3" src_v2="$4" stage
  stage="$(mktemp -d "$WORK/stage.XXXXXX")"
  mkdir -p "$stage/$root/contract" "$stage/$root/server/src/contract"
  cp -a "$src_v1/." "$stage/$root/contract/"
  cp -a "$src_v2/." "$stage/$root/server/src/contract/"
  tar -czf "$ARCHIVES/$name" -C "$stage" "$root"
  rm -rf "$stage"
}

# make_gate_root <dir> — throwaway git checkout carrying check-contract-sync.sh
# and both vendored contract trees.
make_gate_root() {
  local dir="$1"
  mkdir -p "$dir/scripts/github" "$dir/contract" "$dir/contract-v2"
  cp "$ROOT_DIR/scripts/github/check-contract-sync.sh" "$dir/scripts/github/"
  cp "$ROOT_DIR/.gitignore" "$dir/.gitignore"
  cp -a "$ROOT_DIR/contract/." "$dir/contract/"
  cp -a "$ROOT_DIR/contract-v2/." "$dir/contract-v2/"
  git -C "$dir" init -q -b main
  git -C "$dir" -c user.name=test -c user.email=test@example.test add -A
  git -C "$dir" -c user.name=test -c user.email=test@example.test \
    commit -qm "vendored contracts"
}

UPSTREAM_REPO="$WORK/upstream"
mkdir -p "$UPSTREAM_REPO/contract" "$UPSTREAM_REPO/server/src/contract"
cp -a "$VENDORED_V1/." "$UPSTREAM_REPO/contract/"
cp -a "$VENDORED_V2/." "$UPSTREAM_REPO/server/src/contract/"
git -C "$UPSTREAM_REPO" init -q -b main
git -C "$UPSTREAM_REPO" -c user.name=test -c user.email=test@example.test add -A
git -C "$UPSTREAM_REPO" -c user.name=test -c user.email=test@example.test \
  commit -qm "upstream contracts"

run_gate() {
  env -u GH_TOKEN -u GITHUB_REPOSITORY \
    RUMAQ_URL="$UPSTREAM_REPO" RUMAQ_ARCHIVE_BASE="file://$ARCHIVES" \
    bash "$1/scripts/github/check-contract-sync.sh" "$2"
}

expect_gate_pass() {
  local name="$1" root="$2" mode="$3" pattern="$4" out
  if ! out="$(run_gate "$root" "$mode" 2>&1)"; then
    printf '%s\n' "$out" >&2
    fail "$name: gate failed"
  fi
  grep -qF -- "$pattern" <<<"$out" || {
    printf '%s\n' "$out" >&2
    fail "$name: output did not contain '$pattern'"
  }
  pass "$name"
}

expect_gate_fail() {
  local name="$1" root="$2" mode="$3" pattern="$4" out
  if out="$(run_gate "$root" "$mode" 2>&1)"; then
    printf '%s\n' "$out" >&2
    fail "$name: gate passed"
  fi
  grep -qF -- "$pattern" <<<"$out" || {
    printf '%s\n' "$out" >&2
    fail "$name: output did not contain '$pattern'"
  }
  pass "$name"
}

make_gate_root "$GATE"
make_archive "$SHA_V1" "RumaQ-$SHA_V1" "$VENDORED_V1" "$VENDORED_V2"
if [ "$SHA_V2" != "$SHA_V1" ]; then
  make_archive "$SHA_V2" "RumaQ-$SHA_V2" "$VENDORED_V1" "$VENDORED_V2"
fi

# --- 1. pinned mode on both vendored trees -----------------------------------
expect_gate_pass "pinned mode accepts both vendored contracts" \
  "$GATE" pinned "Vendored contract-v2/ matches ahaqqu/RumaQ@$SHA_V2"

if grep -q 'api\.github\.com' "$ROOT_DIR/scripts/github/check-contract-sync.sh"; then
  fail "pinned mode still depends on the unauthenticated REST API"
fi
pass "pinned mode uses source archives, not the REST API"

rm -rf "$GATE/contract/node_modules" "$GATE/contract-v2/node_modules"
mkdir -p "$GATE/contract/node_modules/valibot" "$GATE/contract-v2/node_modules/valibot"
printf 'export {}\n' >"$GATE/contract/node_modules/valibot/index.js"
printf 'export {}\n' >"$GATE/contract-v2/node_modules/valibot/index.js"
expect_gate_pass "pinned mode ignores bun-managed node_modules in both trees" \
  "$GATE" pinned "Vendored contract/ matches ahaqqu/RumaQ@$SHA_V1"
rm -rf "$GATE/contract/node_modules" "$GATE/contract-v2/node_modules"

# Distinct pinned SHAs for v1 and v2 are resolved independently.
SPLIT_GATE="$WORK/gate-split"
cp -a "$GATE" "$SPLIT_GATE"
ALT_SHA="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
printf '%s\n' "$ALT_SHA" >"$SPLIT_GATE/contract-v2/CONTRACT_SOURCE_SHA"
make_archive "$ALT_SHA" "RumaQ-$ALT_SHA" "$VENDORED_V1" "$VENDORED_V2"
expect_gate_pass "pinned mode resolves distinct v1 and v2 SHAs" \
  "$SPLIT_GATE" pinned "Vendored contract-v2/ matches ahaqqu/RumaQ@$ALT_SHA"

# Legacy contract/ checks
CHANGED_V1="$WORK/gate-changed-v1"
cp -a "$GATE" "$CHANGED_V1"
printf '\n' >>"$CHANGED_V1/contract/fixtures/valid/ingest-v2.json"
expect_gate_fail "pinned mode rejects a manually edited v1 fixture" \
  "$CHANGED_V1" pinned "CHANGED: contract/fixtures/valid/ingest-v2.json"

REMOVED_V1="$WORK/gate-removed-v1"
cp -a "$GATE" "$REMOVED_V1"
rm "$REMOVED_V1/contract/fixtures/valid/ingest-receipt.json"
expect_gate_fail "pinned mode rejects a v1 fixture deleted from disk" \
  "$REMOVED_V1" pinned "MISSING: contract/fixtures/valid/ingest-receipt.json"

EXTRA_V1="$WORK/gate-extra-v1"
cp -a "$GATE" "$EXTRA_V1"
printf '{"schemaVersion":2}\n' >"$EXTRA_V1/contract/fixtures/valid/unexpected.json"
expect_gate_fail "pinned mode rejects an unexpected extra v1 fixture" \
  "$EXTRA_V1" pinned "EXTRA: contract/fixtures/valid/unexpected.json"

SCHEMA_V1="$WORK/gate-schema-v1"
cp -a "$GATE" "$SCHEMA_V1"
printf '\n// hand edit\n' >>"$SCHEMA_V1/contract/src/index.ts"
expect_gate_fail "pinned mode rejects a hand-edited v1 schema file" \
  "$SCHEMA_V1" pinned "CHANGED: contract/src/index.ts"

LINKED_V1="$WORK/gate-vendored-link-v1"
cp -a "$GATE" "$LINKED_V1"
rm "$LINKED_V1/contract/fixtures/valid/ingest-receipt.json"
ln -s ingest-v2.json "$LINKED_V1/contract/fixtures/valid/ingest-receipt.json"
expect_gate_fail "pinned mode rejects a vendored v1 symlink" \
  "$LINKED_V1" pinned "NOT-A-FILE: contract/fixtures/valid/ingest-receipt.json"

# contract-v2/ checks
CHANGED_V2="$WORK/gate-changed-v2"
cp -a "$GATE" "$CHANGED_V2"
printf '\n' >>"$CHANGED_V2/contract-v2/fixtures/internal/source-response.json"
expect_gate_fail "pinned mode rejects a manually edited v2 fixture" \
  "$CHANGED_V2" pinned "CHANGED: contract-v2/fixtures/internal/source-response.json"

REMOVED_V2="$WORK/gate-removed-v2"
cp -a "$GATE" "$REMOVED_V2"
rm "$REMOVED_V2/contract-v2/fixtures/internal/capture-page-headers.json"
expect_gate_fail "pinned mode rejects a v2 fixture deleted from disk" \
  "$REMOVED_V2" pinned "MISSING: contract-v2/fixtures/internal/capture-page-headers.json"

EXTRA_V2="$WORK/gate-extra-v2"
cp -a "$GATE" "$EXTRA_V2"
printf '{"unexpected":true}\n' >"$EXTRA_V2/contract-v2/fixtures/internal/unexpected.json"
expect_gate_fail "pinned mode rejects an unexpected extra v2 fixture" \
  "$EXTRA_V2" pinned "EXTRA: contract-v2/fixtures/internal/unexpected.json"

TEST_SNEAK_V2="$WORK/gate-test-sneak-v2"
cp -a "$GATE" "$TEST_SNEAK_V2"
printf '// stray test file\n' >"$TEST_SNEAK_V2/contract-v2/wire.test.ts"
expect_gate_fail "pinned mode rejects a *.test.ts file placed inside contract-v2/" \
  "$TEST_SNEAK_V2" pinned "EXTRA: contract-v2/wire.test.ts"

SCHEMA_V2="$WORK/gate-schema-v2"
cp -a "$GATE" "$SCHEMA_V2"
printf '\n// hand edit\n' >>"$SCHEMA_V2/contract-v2/wire.ts"
expect_gate_fail "pinned mode rejects a hand-edited v2 schema file" \
  "$SCHEMA_V2" pinned "CHANGED: contract-v2/wire.ts"

LINKED_V2="$WORK/gate-vendored-link-v2"
cp -a "$GATE" "$LINKED_V2"
rm "$LINKED_V2/contract-v2/fixtures/internal/source-response.json"
ln -s error-body.json "$LINKED_V2/contract-v2/fixtures/internal/source-response.json"
expect_gate_fail "pinned mode rejects a vendored v2 symlink" \
  "$LINKED_V2" pinned "NOT-A-FILE: contract-v2/fixtures/internal/source-response.json"

MISSING_PIN_V2="$WORK/gate-missing-pin-v2"
cp -a "$GATE" "$MISSING_PIN_V2"
rm "$MISSING_PIN_V2/contract-v2/CONTRACT_SOURCE_SHA"
expect_gate_fail "pinned mode fails closed when contract-v2/CONTRACT_SOURCE_SHA is missing" \
  "$MISSING_PIN_V2" pinned "contract-v2/CONTRACT_SOURCE_SHA is missing"

# Upstream symlink checks
SYMLINK_SRC_V1="$WORK/symlink-upstream-v1"
cp -a "$VENDORED_V1" "$SYMLINK_SRC_V1"
rm "$SYMLINK_SRC_V1/fixtures/valid/ingest-v2.json"
ln -s ingest-receipt.json "$SYMLINK_SRC_V1/fixtures/valid/ingest-v2.json"
make_archive "$SHA_V1" "RumaQ-$SHA_V1" "$SYMLINK_SRC_V1" "$VENDORED_V2"
expect_gate_fail "pinned mode refuses a symlinked upstream v1 file" \
  "$GATE" pinned "contract/ contains a symbolic link"
make_archive "$SHA_V1" "RumaQ-$SHA_V1" "$VENDORED_V1" "$VENDORED_V2"

SYMLINK_SRC_V2="$WORK/symlink-upstream-v2"
cp -a "$VENDORED_V2" "$SYMLINK_SRC_V2"
rm "$SYMLINK_SRC_V2/fixtures/internal/source-response.json"
ln -s error-body.json "$SYMLINK_SRC_V2/fixtures/internal/source-response.json"
make_archive "$SHA_V2" "RumaQ-$SHA_V2" "$VENDORED_V1" "$SYMLINK_SRC_V2"
expect_gate_fail "pinned mode refuses a symlinked upstream v2 file" \
  "$GATE" pinned "server/src/contract/ contains a symbolic link"
make_archive "$SHA_V2" "RumaQ-$SHA_V2" "$VENDORED_V1" "$VENDORED_V2"

# Upstream pin files ignored
PIN_SRC_V1="$WORK/pin-upstream-v1"
PIN_SRC_V2="$WORK/pin-upstream-v2"
cp -a "$VENDORED_V1" "$PIN_SRC_V1"
cp -a "$VENDORED_V2" "$PIN_SRC_V2"
printf 'ffffffffffffffffffffffffffffffffffffffff\n' >"$PIN_SRC_V1/CONTRACT_SOURCE_SHA"
printf 'ffffffffffffffffffffffffffffffffffffffff\n' >"$PIN_SRC_V2/CONTRACT_SOURCE_SHA"
make_archive "$SHA_V1" "RumaQ-$SHA_V1" "$PIN_SRC_V1" "$PIN_SRC_V2"
if [ "$SHA_V2" != "$SHA_V1" ]; then
  make_archive "$SHA_V2" "RumaQ-$SHA_V2" "$PIN_SRC_V1" "$PIN_SRC_V2"
fi
expect_gate_pass "pinned mode ignores upstream CONTRACT_SOURCE_SHA files" \
  "$GATE" pinned "Vendored contract-v2/ matches ahaqqu/RumaQ@$SHA_V2"

make_archive "$SHA_V1" "RumaQ-$SHA_V1" "$VENDORED_V1" "$VENDORED_V2"
if [ "$SHA_V2" != "$SHA_V1" ]; then
  make_archive "$SHA_V2" "RumaQ-$SHA_V2" "$VENDORED_V1" "$VENDORED_V2"
fi

# --- 2. drift mode: clean and drifted upstreams -------------------------------
make_archive "main" "RumaQ-main" "$VENDORED_V1" "$VENDORED_V2"
expect_gate_pass "drift mode stays quiet when main matches both vendored trees" \
  "$GATE" drift "No contract drift"

DRIFT_V1="$WORK/drift-upstream-v1"
DRIFT_V2="$WORK/drift-upstream-v2"
cp -a "$VENDORED_V1" "$DRIFT_V1"
cp -a "$VENDORED_V2" "$DRIFT_V2"
printf '\n' >>"$DRIFT_V1/fixtures/valid/ingest-v2.json"
rm "$DRIFT_V1/fixtures/valid/ingest-receipt.json"
printf '{"schemaVersion":2}\n' >"$DRIFT_V1/fixtures/valid/upstream-new.json"
printf '\n// upstream edit\n' >>"$DRIFT_V1/src/index.ts"

printf '\n' >>"$DRIFT_V2/fixtures/internal/source-response.json"
rm "$DRIFT_V2/fixtures/internal/error-body.json"
printf '{"new":true}\n' >"$DRIFT_V2/fixtures/internal/upstream-new-v2.json"
printf '\n// upstream v2 edit\n' >>"$DRIFT_V2/wire.ts"
printf '\n// test-only edit ignored\n' >>"$DRIFT_V2/wire.test.ts"
make_archive "main" "RumaQ-main" "$DRIFT_V1" "$DRIFT_V2"

if out="$(run_gate "$GATE" drift 2>&1)"; then
  printf '%s\n' "$out" >&2
  fail "drift mode passed a drifted upstream"
fi
for expected in \
  "ADDED: contract/fixtures/valid/upstream-new.json" \
  "REMOVED: contract/fixtures/valid/ingest-receipt.json" \
  "CHANGED: contract/fixtures/valid/ingest-v2.json" \
  "CHANGED: contract/src/index.ts" \
  "ADDED: contract-v2/fixtures/internal/upstream-new-v2.json" \
  "REMOVED: contract-v2/fixtures/internal/error-body.json" \
  "CHANGED: contract-v2/fixtures/internal/source-response.json" \
  "CHANGED: contract-v2/wire.ts"; do
  grep -qF -- "$expected" <<<"$out" ||
    fail "drift report did not list '$expected': $out"
done
if grep -q 'wire\.test\.ts' <<<"$out"; then
  fail "drift mode reported upstream *.test.ts edit as drift: $out"
fi
grep -qF -- "::error::Contract drift detected" <<<"$out" ||
  fail "drift mode did not fail loudly without a GH_TOKEN"
pass "drift mode reports added, removed and changed files across v1 and v2"

# --- 3. sync-contract.sh (v1, --v2, --all) -----------------------------------
tree_digest() {
  (cd "$1" && find . -type f -print0 | sort -z | xargs -0 sha256sum | sha256sum | cut -d' ' -f1)
}

UPSTREAM_SYNC="$WORK/sync-upstream"
mkdir -p "$UPSTREAM_SYNC/contract/src" \
  "$UPSTREAM_SYNC/contract/fixtures/valid" \
  "$UPSTREAM_SYNC/contract/fixtures/invalid" \
  "$UPSTREAM_SYNC/server/src/contract/fixtures/internal"
printf '{"name":"@rumaq/contract","version":"9.9.9","private":true}\n' \
  >"$UPSTREAM_SYNC/contract/package.json"
printf '{"compilerOptions":{"strict":true}}\n' >"$UPSTREAM_SYNC/contract/tsconfig.json"
printf 'export const upstreamOnly = true\n' >"$UPSTREAM_SYNC/contract/src/index.ts"
printf '{"fixture":"keep"}\n' >"$UPSTREAM_SYNC/contract/fixtures/valid/keep.json"
printf '{"fixture":"invalid"}\n' >"$UPSTREAM_SYNC/contract/fixtures/invalid/keep.json"

printf '{"name":"@rumaq/contract-v2","version":"0.2.0","private":true}\n' \
  >"$UPSTREAM_SYNC/server/src/contract/package.json"
printf '{"compilerOptions":{"strict":true}}\n' >"$UPSTREAM_SYNC/server/src/contract/tsconfig.json"
printf 'export * from "./wire"\n' >"$UPSTREAM_SYNC/server/src/contract/index.ts"
printf 'export const wireVersion = 2\n' >"$UPSTREAM_SYNC/server/src/contract/wire.ts"
printf 'import { test } from "bun:test"\n' >"$UPSTREAM_SYNC/server/src/contract/wire.test.ts"
printf '{"ok":true}\n' >"$UPSTREAM_SYNC/server/src/contract/fixtures/internal/keep.json"

git -C "$UPSTREAM_SYNC" init -q -b main
git -C "$UPSTREAM_SYNC" -c user.name=test -c user.email=test@example.test add -A
git -C "$UPSTREAM_SYNC" -c user.name=test -c user.email=test@example.test \
  commit -qm "upstream contracts"
GOOD_SHA="$(git -C "$UPSTREAM_SYNC" rev-parse HEAD)"

SYNC_ROOT="$WORK/sync-root"
mkdir -p "$SYNC_ROOT/scripts"
cp "$ROOT_DIR/scripts/sync-contract.sh" "$SYNC_ROOT/scripts/"
cp -a "$ROOT_DIR/contract" "$SYNC_ROOT/contract"
cp -a "$ROOT_DIR/contract-v2" "$SYNC_ROOT/contract-v2"

mkdir -p "$SYNC_ROOT/contract/fixtures/valid" "$SYNC_ROOT/contract/fixtures/legacy"
printf 'stale\n' >"$SYNC_ROOT/contract/fixtures/valid/removed-upstream.json"
printf 'stale\n' >"$SYNC_ROOT/contract/fixtures/legacy/removed-upstream.json"
mkdir -p "$SYNC_ROOT/contract-v2/fixtures/internal" "$SYNC_ROOT/contract-v2/fixtures/stale"
printf 'stale\n' >"$SYNC_ROOT/contract-v2/fixtures/internal/removed-upstream.json"
printf 'stale\n' >"$SYNC_ROOT/contract-v2/fixtures/stale/old.json"

rm -rf "$SYNC_ROOT/contract/node_modules" "$SYNC_ROOT/contract-v2/node_modules"
mkdir -p "$SYNC_ROOT/contract/node_modules/valibot" "$SYNC_ROOT/contract-v2/node_modules/valibot"
printf 'install artifact\n' >"$SYNC_ROOT/contract/node_modules/valibot/index.js"
printf 'install artifact\n' >"$SYNC_ROOT/contract-v2/node_modules/valibot/index.js"

git -C "$SYNC_ROOT" init -q -b main
git -C "$SYNC_ROOT" -c user.name=test -c user.email=test@example.test add -A
git -C "$SYNC_ROOT" -c user.name=test -c user.email=test@example.test \
  commit -qm "vendored contracts"

if ! out="$(RUMAQ_URL="$UPSTREAM_SYNC" bash "$SYNC_ROOT/scripts/sync-contract.sh" --all "$GOOD_SHA" 2>&1)"; then
  printf '%s\n' "$out" >&2
  fail "sync-contract.sh --all failed against a valid upstream"
fi
cmp -s "$UPSTREAM_SYNC/contract/fixtures/valid/keep.json" \
  "$SYNC_ROOT/contract/fixtures/valid/keep.json" ||
  fail "sync did not copy v1 fixture byte-for-byte"
cmp -s "$UPSTREAM_SYNC/contract/src/index.ts" "$SYNC_ROOT/contract/src/index.ts" ||
  fail "sync did not replace contract/src/index.ts"
[ ! -e "$SYNC_ROOT/contract/fixtures/valid/removed-upstream.json" ] ||
  fail "sync left a stale v1 fixture"
[ ! -e "$SYNC_ROOT/contract/fixtures/legacy" ] ||
  fail "sync left a stale v1 fixture directory"
[ "$(sed -n '1p' "$SYNC_ROOT/contract/CONTRACT_SOURCE_SHA")" = "$GOOD_SHA" ] ||
  fail "sync did not write v1 pinned SHA"
[ -f "$SYNC_ROOT/contract/node_modules/valibot/index.js" ] ||
  fail "sync dropped contract/node_modules"

cmp -s "$UPSTREAM_SYNC/server/src/contract/fixtures/internal/keep.json" \
  "$SYNC_ROOT/contract-v2/fixtures/internal/keep.json" ||
  fail "sync --v2 did not copy fixture byte-for-byte"
cmp -s "$UPSTREAM_SYNC/server/src/contract/wire.ts" "$SYNC_ROOT/contract-v2/wire.ts" ||
  fail "sync --v2 did not replace wire.ts"
[ ! -e "$SYNC_ROOT/contract-v2/wire.test.ts" ] ||
  fail "sync --v2 failed to exclude *.test.ts"
[ ! -e "$SYNC_ROOT/contract-v2/fixtures/internal/removed-upstream.json" ] ||
  fail "sync --v2 left a stale v2 fixture"
[ ! -e "$SYNC_ROOT/contract-v2/fixtures/stale" ] ||
  fail "sync --v2 left a stale v2 fixture directory"
[ "$(sed -n '1p' "$SYNC_ROOT/contract-v2/CONTRACT_SOURCE_SHA")" = "$GOOD_SHA" ] ||
  fail "sync --v2 did not write v2 pinned SHA"
[ -f "$SYNC_ROOT/contract-v2/node_modules/valibot/index.js" ] ||
  fail "sync --v2 dropped contract-v2/node_modules"
[ -z "$(find "$SYNC_ROOT" -maxdepth 1 -name '.sync-contract.*' -print -quit)" ] ||
  fail "sync left its staging directory behind"
pass "sync --all vendors both contracts, excludes *.test.ts, and removes stale fixtures"

# Fail-closed checks for both v1 and --v2
before_v1="$(tree_digest "$SYNC_ROOT/contract")"
before_v2="$(tree_digest "$SYNC_ROOT/contract-v2")"

if RUMAQ_URL="$UPSTREAM_SYNC" bash "$SYNC_ROOT/scripts/sync-contract.sh" --v2 \
  0000000000000000000000000000000000000000 >"$WORK/sync-bad.out" 2>&1; then
  fail "sync --v2 accepted an unreachable SHA"
fi
[ "$before_v2" = "$(tree_digest "$SYNC_ROOT/contract-v2")" ] ||
  fail "a failed --v2 fetch changed contract-v2/"
pass "an unreachable SHA leaves contract-v2/ untouched"

git -C "$UPSTREAM_SYNC" checkout -q -b incomplete-v2
rm "$UPSTREAM_SYNC/server/src/contract/wire.ts"
git -C "$UPSTREAM_SYNC" -c user.name=test -c user.email=test@example.test commit -qam "incomplete v2"
INCOMPLETE_V2_SHA="$(git -C "$UPSTREAM_SYNC" rev-parse HEAD)"
git -C "$UPSTREAM_SYNC" checkout -q main

if RUMAQ_URL="$UPSTREAM_SYNC" bash "$SYNC_ROOT/scripts/sync-contract.sh" --v2 \
  "$INCOMPLETE_V2_SHA" >"$WORK/sync-incomplete-v2.out" 2>&1; then
  fail "sync --v2 accepted an upstream tree without wire.ts"
fi
[ "$before_v2" = "$(tree_digest "$SYNC_ROOT/contract-v2")" ] ||
  fail "an incomplete v2 upstream changed contract-v2/"
grep -q 'no non-empty server/src/contract/wire.ts' "$WORK/sync-incomplete-v2.out" ||
  fail "an incomplete v2 upstream did not name wire.ts: $(cat "$WORK/sync-incomplete-v2.out")"
pass "an incomplete v2 upstream leaves contract-v2/ untouched"

git -C "$UPSTREAM_SYNC" checkout -q -b symlink-v2
ln -s wire.ts "$UPSTREAM_SYNC/server/src/contract/link.ts"
git -C "$UPSTREAM_SYNC" add server/src/contract/link.ts
git -C "$UPSTREAM_SYNC" -c user.name=test -c user.email=test@example.test commit -qm "symlink v2"
SYMLINK_V2_SHA="$(git -C "$UPSTREAM_SYNC" rev-parse HEAD)"
git -C "$UPSTREAM_SYNC" checkout -q main

if RUMAQ_URL="$UPSTREAM_SYNC" bash "$SYNC_ROOT/scripts/sync-contract.sh" --v2 \
  "$SYMLINK_V2_SHA" >"$WORK/sync-symlink-v2.out" 2>&1; then
  fail "sync --v2 accepted an upstream tree containing a symlink"
fi
[ "$before_v2" = "$(tree_digest "$SYNC_ROOT/contract-v2")" ] ||
  fail "a symlinked v2 upstream changed contract-v2/"
grep -q 'contains a symbolic link' "$WORK/sync-symlink-v2.out" ||
  fail "a symlinked v2 upstream did not report the symlink: $(cat "$WORK/sync-symlink-v2.out")"
pass "a symlinked v2 upstream leaves contract-v2/ untouched"

git -C "$UPSTREAM_SYNC" checkout -q -b incomplete-v1
rm "$UPSTREAM_SYNC/contract/src/index.ts"
git -C "$UPSTREAM_SYNC" -c user.name=test -c user.email=test@example.test commit -qam "incomplete v1"
INCOMPLETE_V1_SHA="$(git -C "$UPSTREAM_SYNC" rev-parse HEAD)"
git -C "$UPSTREAM_SYNC" checkout -q main

if RUMAQ_URL="$UPSTREAM_SYNC" bash "$SYNC_ROOT/scripts/sync-contract.sh" \
  "$INCOMPLETE_V1_SHA" >"$WORK/sync-incomplete-v1.out" 2>&1; then
  fail "sync accepted an upstream v1 contract without src/index.ts"
fi
[ "$before_v1" = "$(tree_digest "$SYNC_ROOT/contract")" ] ||
  fail "an incomplete v1 upstream changed contract/"
pass "an incomplete v1 upstream leaves contract/ untouched"

printf '\n✓ contract sync gates hold\n'
