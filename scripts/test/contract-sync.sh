#!/usr/bin/env bash
# scripts/test/contract-sync.sh — offline tests for the vendored contract gates.
#
# A manifest can only prove what the sync recorded; these tests drive the real
# scripts against fake, local upstreams (a git repo plus source tarballs) so
# every assertion is deterministic and needs no GitHub access:
#
#   pinned gate: accepts the vendored tree; fails on a manually edited fixture,
#                a fixture deleted from disk, an unexpected extra fixture, a
#                hand-edited schema file, a vendored symlink and a symlinked
#                upstream file; ignores an upstream pin file;
#   drift gate:  reports added/removed/changed fixtures against upstream main,
#                and stays quiet when main matches the vendored tree;
#   sync:        vendors fixtures byte-for-byte, removes fixtures deleted
#                upstream, and leaves contract/ byte-identical when the SHA is
#                unreachable or the staged extraction is incomplete.
#
# The upstream override env vars (RUMAQ_URL / RUMAQ_ARCHIVE_BASE) are what make
# this offline; production CI leaves them unset and hits the real RumaQ repo.
#
# Run: bash scripts/test/contract-sync.sh (CI runs it from scripts/github/ci.sh)
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/rumaq-contract-sync-test-XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }
pass() { printf 'ok   %s\n' "$*"; }

SHA="$(awk '!/^[[:space:]]*(#|$)/ { print; exit }' "$ROOT_DIR/contract/CONTRACT_SOURCE_SHA")"
[[ $SHA =~ ^[0-9a-f]{40}$ ]] || fail "contract/CONTRACT_SOURCE_SHA does not start with a full SHA"

ARCHIVES="$WORK/archives"
VENDORED="$WORK/vendored"
GATE="$WORK/gate"
mkdir -p "$ARCHIVES" "$VENDORED"
cp -a "$ROOT_DIR/contract/." "$VENDORED/"
# The fake upstream must be the committed contract, not this checkout's install
# state: bun's contract/node_modules would otherwise ride into every archive and
# make the assertions depend on the linker's layout (a symlink today, real files
# under a different bun version).
rm -rf "$VENDORED/node_modules"
rm -f "$VENDORED/CONTRACT_SOURCE_SHA"

# make_archive <archive-name> <top-level-dir> <contract-source-dir>
# The source dir is packed verbatim, so callers pass a tree that is already what
# RumaQ would carry (no CONTRACT_SOURCE_SHA, no install artifacts).
make_archive() {
  local name="$1" root="$2" src="$3" stage
  stage="$(mktemp -d "$WORK/stage.XXXXXX")"
  mkdir -p "$stage/$root/contract"
  cp -a "$src/." "$stage/$root/contract/"
  tar -czf "$ARCHIVES/$name" -C "$stage" "$root"
  rm -rf "$stage"
}

# make_gate_root <dir> — a throwaway git checkout carrying the gate script and
# the real vendored contract, so a test can edit contract/ without touching the
# working tree. The repo .gitignore comes along: bun's contract/node_modules
# artifact must not look like an extra vendored file.
make_gate_root() {
  local dir="$1"
  mkdir -p "$dir/scripts/github" "$dir/contract"
  cp "$ROOT_DIR/scripts/github/check-contract-sync.sh" "$dir/scripts/github/"
  cp "$ROOT_DIR/.gitignore" "$dir/.gitignore"
  cp -a "$ROOT_DIR/contract/." "$dir/contract/"
  git -C "$dir" init -q -b main
  git -C "$dir" -c user.name=test -c user.email=test@example.test add -A
  git -C "$dir" -c user.name=test -c user.email=test@example.test \
    commit -qm "vendored contract"
}

# Upstream git repo for drift's HEAD-SHA lookup (RUMAQ_URL).
UPSTREAM_REPO="$WORK/upstream"
mkdir -p "$UPSTREAM_REPO/contract"
cp -a "$VENDORED/." "$UPSTREAM_REPO/contract/"
git -C "$UPSTREAM_REPO" init -q -b main
git -C "$UPSTREAM_REPO" -c user.name=test -c user.email=test@example.test add -A
git -C "$UPSTREAM_REPO" -c user.name=test -c user.email=test@example.test \
  commit -qm "upstream contract"

# run_gate <gate-root> <mode> — GH_TOKEN is deliberately stripped: a drift test
# must never create a real issue, and drift's no-token path is the loud failure
# under test.
run_gate() {
  env -u GH_TOKEN -u GITHUB_REPOSITORY \
    RUMAQ_URL="$UPSTREAM_REPO" RUMAQ_ARCHIVE_BASE="file://$ARCHIVES" \
    bash "$1/scripts/github/check-contract-sync.sh" "$2"
}

expect_gate_pass() { # <name> <gate-root> <mode> <expected-output>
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

expect_gate_fail() { # <name> <gate-root> <mode> <expected-output>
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
make_archive "$SHA" "RumaQ-$SHA" "$VENDORED"

# --- 1. pinned mode on the vendored tree -------------------------------------
expect_gate_pass "pinned mode accepts the vendored contract (9 fixtures included)" \
  "$GATE" pinned "matches ahaqqu/RumaQ@$SHA"

# The per-PR gate must stay rate-limit free: no REST API call, only the
# codeload source archive.
if grep -q 'api\.github\.com' "$ROOT_DIR/scripts/github/check-contract-sync.sh"; then
  fail "pinned mode still depends on the unauthenticated REST API"
fi
pass "pinned mode uses source archives, not the REST API"

# CI runs bun install before the gate; bun symlinks valibot into
# contract/node_modules. That ignored install artifact must not read as an
# unexpected vendored file.
rm -rf "$GATE/contract/node_modules"
mkdir -p "$GATE/contract/node_modules/valibot"
printf 'export {}\n' >"$GATE/contract/node_modules/valibot/index.js"
expect_gate_pass "pinned mode ignores the bun-managed contract/node_modules artifact" \
  "$GATE" pinned "matches ahaqqu/RumaQ@$SHA"
rm -rf "$GATE/contract/node_modules"

CHANGED="$WORK/gate-changed"
cp -a "$GATE" "$CHANGED"
printf '\n' >>"$CHANGED/contract/fixtures/valid/ingest-v2.json"
expect_gate_fail "pinned mode rejects a manually edited fixture" \
  "$CHANGED" pinned "CHANGED: contract/fixtures/valid/ingest-v2.json"

REMOVED="$WORK/gate-removed"
cp -a "$GATE" "$REMOVED"
rm "$REMOVED/contract/fixtures/valid/ingest-receipt.json"
expect_gate_fail "pinned mode rejects a fixture deleted from disk" \
  "$REMOVED" pinned "MISSING: contract/fixtures/valid/ingest-receipt.json"

EXTRA="$WORK/gate-extra"
cp -a "$GATE" "$EXTRA"
printf '{"schemaVersion":2}\n' >"$EXTRA/contract/fixtures/valid/unexpected.json"
expect_gate_fail "pinned mode rejects an unexpected extra fixture" \
  "$EXTRA" pinned "EXTRA: contract/fixtures/valid/unexpected.json"

SCHEMA="$WORK/gate-schema"
cp -a "$GATE" "$SCHEMA"
printf '\n// hand edit\n' >>"$SCHEMA/contract/src/index.ts"
expect_gate_fail "pinned mode rejects a hand-edited schema file" \
  "$SCHEMA" pinned "CHANGED: contract/src/index.ts"

# A symlink is not a vendored file: the gate must say so instead of following
# the link, otherwise a hand-made link could hide a changed contract file.
LINKED="$WORK/gate-vendored-link"
cp -a "$GATE" "$LINKED"
rm "$LINKED/contract/fixtures/valid/ingest-receipt.json"
ln -s ingest-v2.json "$LINKED/contract/fixtures/valid/ingest-receipt.json"
expect_gate_fail "pinned mode rejects a vendored symlink" \
  "$LINKED" pinned "NOT-A-FILE: contract/fixtures/valid/ingest-receipt.json"

# An upstream symlink cannot be vendored byte-for-byte (git stores the target
# path as the blob) and both compare loops skip symlinks, so the gate refuses it.
SYMLINK_SRC="$WORK/symlink-upstream"
cp -a "$VENDORED" "$SYMLINK_SRC"
rm "$SYMLINK_SRC/fixtures/valid/ingest-v2.json"
ln -s ingest-receipt.json "$SYMLINK_SRC/fixtures/valid/ingest-v2.json"
make_archive "$SHA" "RumaQ-$SHA" "$SYMLINK_SRC"
expect_gate_fail "pinned mode refuses a symlinked upstream contract file" \
  "$GATE" pinned "contract/ contains a symbolic link"

# The pin file is pipeline metadata: an upstream copy must not read as drift,
# or no sync could ever satisfy the gate (sync writes its own pin).
PIN_SRC="$WORK/pin-upstream"
cp -a "$VENDORED" "$PIN_SRC"
printf 'ffffffffffffffffffffffffffffffffffffffff\n' >"$PIN_SRC/CONTRACT_SOURCE_SHA"
make_archive "$SHA" "RumaQ-$SHA" "$PIN_SRC"
expect_gate_pass "pinned mode ignores an upstream CONTRACT_SOURCE_SHA" \
  "$GATE" pinned "matches ahaqqu/RumaQ@$SHA"

# Leave the pinned archive clean for anything appended below.
make_archive "$SHA" "RumaQ-$SHA" "$VENDORED"

# --- 2. drift mode: clean and drifted upstreams -------------------------------
make_archive "main" "RumaQ-main" "$VENDORED"
expect_gate_pass "drift mode stays quiet when main matches the vendored tree" \
  "$GATE" drift "No contract drift"

DRIFT_SRC="$WORK/drift-upstream"
cp -a "$VENDORED" "$DRIFT_SRC"
printf '\n' >>"$DRIFT_SRC/fixtures/valid/ingest-v2.json"
rm "$DRIFT_SRC/fixtures/valid/ingest-receipt.json"
printf '{"schemaVersion":2}\n' >"$DRIFT_SRC/fixtures/valid/upstream-new.json"
printf '\n// upstream edit\n' >>"$DRIFT_SRC/src/index.ts"
make_archive "main" "RumaQ-main" "$DRIFT_SRC"

if out="$(run_gate "$GATE" drift 2>&1)"; then
  printf '%s\n' "$out" >&2
  fail "drift mode passed a drifted upstream"
fi
for expected in \
  "ADDED: contract/fixtures/valid/upstream-new.json" \
  "REMOVED: contract/fixtures/valid/ingest-receipt.json" \
  "CHANGED: contract/fixtures/valid/ingest-v2.json" \
  "CHANGED: contract/src/index.ts"; do
  grep -qF -- "$expected" <<<"$out" ||
    fail "drift report did not list '$expected': $out"
done
grep -qF -- "::error::Contract drift detected" <<<"$out" ||
  fail "drift mode did not fail loudly without a GH_TOKEN"
pass "drift mode reports added, removed and changed fixtures by name"

# --- 3. sync-contract.sh vendors fixtures and removes stale ones -------------
tree_digest() {
  (cd "$1" && find . -type f -print0 | sort -z | xargs -0 sha256sum | sha256sum | cut -d' ' -f1)
}

UPSTREAM_SYNC="$WORK/sync-upstream"
mkdir -p "$UPSTREAM_SYNC/contract/src" \
  "$UPSTREAM_SYNC/contract/fixtures/valid" \
  "$UPSTREAM_SYNC/contract/fixtures/invalid"
printf '{"name":"@rumaq/contract","version":"9.9.9","private":true}\n' \
  >"$UPSTREAM_SYNC/contract/package.json"
printf '{"compilerOptions":{"strict":true}}\n' >"$UPSTREAM_SYNC/contract/tsconfig.json"
printf 'export const upstreamOnly = true\n' >"$UPSTREAM_SYNC/contract/src/index.ts"
printf '{"fixture":"keep"}\n' >"$UPSTREAM_SYNC/contract/fixtures/valid/keep.json"
printf '{"fixture":"invalid"}\n' >"$UPSTREAM_SYNC/contract/fixtures/invalid/keep.json"
git -C "$UPSTREAM_SYNC" init -q -b main
git -C "$UPSTREAM_SYNC" -c user.name=test -c user.email=test@example.test add -A
git -C "$UPSTREAM_SYNC" -c user.name=test -c user.email=test@example.test \
  commit -qm "upstream contract"
GOOD_SHA="$(git -C "$UPSTREAM_SYNC" rev-parse HEAD)"

SYNC_ROOT="$WORK/sync-root"
mkdir -p "$SYNC_ROOT/scripts"
cp "$ROOT_DIR/scripts/sync-contract.sh" "$SYNC_ROOT/scripts/"
cp -a "$ROOT_DIR/contract" "$SYNC_ROOT/contract"
# Fixtures deleted upstream must not linger after a sync.
mkdir -p "$SYNC_ROOT/contract/fixtures/valid" "$SYNC_ROOT/contract/fixtures/legacy"
printf 'stale\n' >"$SYNC_ROOT/contract/fixtures/valid/removed-upstream.json"
printf 'stale\n' >"$SYNC_ROOT/contract/fixtures/legacy/removed-upstream.json"
# The ignored bun workspace link is not part of the vendored contract and must
# survive the tree swap (a sync should not force a reinstall).
rm -rf "$SYNC_ROOT/contract/node_modules"
mkdir -p "$SYNC_ROOT/contract/node_modules/valibot"
printf 'install artifact\n' >"$SYNC_ROOT/contract/node_modules/valibot/index.js"
git -C "$SYNC_ROOT" init -q -b main
git -C "$SYNC_ROOT" -c user.name=test -c user.email=test@example.test add -A
git -C "$SYNC_ROOT" -c user.name=test -c user.email=test@example.test \
  commit -qm "vendored contract"

if ! out="$(RUMAQ_URL="$UPSTREAM_SYNC" bash "$SYNC_ROOT/scripts/sync-contract.sh" "$GOOD_SHA" 2>&1)"; then
  printf '%s\n' "$out" >&2
  fail "sync-contract.sh failed against a valid upstream"
fi
cmp -s "$UPSTREAM_SYNC/contract/fixtures/valid/keep.json" \
  "$SYNC_ROOT/contract/fixtures/valid/keep.json" ||
  fail "sync did not copy a fixture byte-for-byte"
cmp -s "$UPSTREAM_SYNC/contract/fixtures/invalid/keep.json" \
  "$SYNC_ROOT/contract/fixtures/invalid/keep.json" ||
  fail "sync did not copy a nested fixture byte-for-byte"
cmp -s "$UPSTREAM_SYNC/contract/src/index.ts" "$SYNC_ROOT/contract/src/index.ts" ||
  fail "sync did not replace src/index.ts"
[ ! -e "$SYNC_ROOT/contract/fixtures/valid/removed-upstream.json" ] ||
  fail "sync left a fixture that no longer exists upstream"
[ ! -e "$SYNC_ROOT/contract/fixtures/legacy" ] ||
  fail "sync left a fixture directory that no longer exists upstream"
[ "$(sed -n '1p' "$SYNC_ROOT/contract/CONTRACT_SOURCE_SHA")" = "$GOOD_SHA" ] ||
  fail "sync did not write the pinned SHA"
[ -z "$(find "$SYNC_ROOT" -maxdepth 1 -name '.sync-contract.*' -print -quit)" ] ||
  fail "sync left its staging directory behind"
[ -f "$SYNC_ROOT/contract/node_modules/valibot/index.js" ] ||
  fail "sync dropped the ignored contract/node_modules install artifact"
pass "sync vendors fixtures byte-for-byte and removes stale fixtures"

# A failed sync must leave contract/ exactly as it was — both before the fetch
# resolves and when the upstream tree is incomplete but fetchable.
before="$(tree_digest "$SYNC_ROOT/contract")"

if RUMAQ_URL="$UPSTREAM_SYNC" bash "$SYNC_ROOT/scripts/sync-contract.sh" \
  0000000000000000000000000000000000000000 >"$WORK/sync-bad.out" 2>&1; then
  fail "sync accepted an unreachable SHA"
fi
after="$(tree_digest "$SYNC_ROOT/contract")"
[ "$before" = "$after" ] || fail "a failed fetch changed contract/"
pass "an unreachable SHA leaves contract/ untouched"

git -C "$UPSTREAM_SYNC" checkout -q -b incomplete
rm "$UPSTREAM_SYNC/contract/src/index.ts"
git -C "$UPSTREAM_SYNC" -c user.name=test -c user.email=test@example.test commit -qam "incomplete"
INCOMPLETE_SHA="$(git -C "$UPSTREAM_SYNC" rev-parse HEAD)"
git -C "$UPSTREAM_SYNC" checkout -q main

if RUMAQ_URL="$UPSTREAM_SYNC" bash "$SYNC_ROOT/scripts/sync-contract.sh" \
  "$INCOMPLETE_SHA" >"$WORK/sync-incomplete.out" 2>&1; then
  fail "sync accepted an upstream contract without src/index.ts"
fi
after="$(tree_digest "$SYNC_ROOT/contract")"
[ "$before" = "$after" ] || fail "an incomplete upstream changed contract/"
grep -q 'no non-empty contract/src/index.ts' "$WORK/sync-incomplete.out" ||
  fail "an incomplete upstream did not name the missing file: $(cat "$WORK/sync-incomplete.out")"
pass "an incomplete upstream tree leaves contract/ untouched"

printf '\n✓ contract sync gates hold\n'
