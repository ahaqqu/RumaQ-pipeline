#!/usr/bin/env bash
# scripts/test/v2-discover-vps.sh — offline fixture tests for scripts/v2-discover-vps.sh.
#
# Zero network, zero VPS access, zero secrets. Coverage:
#   - -h / --help exits 0 and documents options + Phase 4 invariants
#   - --publish / --publish=true / unknown flags refused with exit 2
#   - invalid --store / --campaign slugs (../foo, "super indo", a;id, empty) refused with exit 2
#   - invalid RUMAQ_VPS_HOST (-V, -oProxyCommand=..., rumaq-vps;id) refused with exit 2
#   - D4 public-repo hygiene guard refuses --local-dir inside a git worktree:
#       * existing directory inside a temp git repo
#       * non-existent subdirectory inside a temp git repo
#       * symlink whose target resolves inside a temp git repo
#       * existing non-directory file at --local-dir
#   - --local-dir non-empty safety guard refuses a non-empty dir without bundle.json + SHA256SUMS
#   - --dry-run validates cleanly, runs zero ssh/rsync, prints the SSH + local plan,
#     and prints zero secrets even when secret-like env vars are set
#   - stubbed ssh + rsync end-to-end test: verifies ssh -t -- <host>, single-quoted
#     remote script decoding, systemd-run hardening flags, env -u OPEN_ROUTER_KEY replay,
#     read-only psql query & exact schema table/column names, --skip-capture mode,
#     rsync pull, local sha256sum -c SHA256SUMS, and manifest/pages output.
#
# Run: ./scripts/test.sh v2-discover-vps (CI runs it from scripts/github/ci.sh).
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SCRIPT="$ROOT_DIR/scripts/v2-discover-vps.sh"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/rumaq-v2-discover-vps-test-XXXXXX")"
trap 'rm -rf -- "$WORK"' EXIT

fail() {
  printf 'FAIL: %s\n' "$*" >&2
  exit 1
}

pass() {
  printf 'ok   %s\n' "$*"
}

expect_exit() { # <name> <expected-exit> <expected-fragment> <args...>
  local name=$1 expected_code=$2 fragment=$3
  shift 3
  local status=0 out
  out="$("$SCRIPT" "$@" 2>&1)" || status=$?
  [ "$status" -eq "$expected_code" ] ||
    fail "$name: expected exit $expected_code, got $status: $out"
  if [ -n "$fragment" ]; then
    grep -qF -- "$fragment" <<<"$out" ||
      fail "$name: output did not contain '$fragment': $out"
  fi
  pass "$name"
}

OFF_GIT_BASE="$WORK/off-git"
mkdir -p "$OFF_GIT_BASE"
FAKE_HOME="$WORK/fake-home"
mkdir -p "$FAKE_HOME"

# --- 1. --help / -h -----------------------------------------------------------
for flag in -h --help; do
  help_out="$(HOME="$FAKE_HOME" "$SCRIPT" "$flag" 2>&1)" ||
    fail "$flag exited non-zero: $help_out"
  for expected in \
    "--store=<slug>" \
    "--campaign=<slug>" \
    "--local-dir=<dir>" \
    "--skip-capture" \
    "--dry-run" \
    "--publish"; do
    grep -qF -- "$expected" <<<"$help_out" ||
      fail "$flag output missing '$expected': $help_out"
  done
done
pass "-h and --help exit 0 and print usage"

# --- 2. --publish and unknown flags refused (exit 2) --------------------------
expect_exit "--publish is refused" 2 "never publishes" --publish
expect_exit "--publish=true is refused" 2 "never publishes" --publish=true
expect_exit "--publish=false is refused" 2 "never publishes" --publish=false
expect_exit "unknown flag --bogus is refused" 2 "unknown flag" --bogus
expect_exit "positional arg is refused" 2 "unknown flag" superindo

# --- 3. invalid --store / --campaign slugs & invalid host refused (exit 2) ----
for bad_slug in "../foo" "super indo" "a;id" "" "UPPER" "a/b" "a_b"; do
  HOME="$FAKE_HOME" expect_exit "invalid --store='$bad_slug'" 2 "invalid --store slug" \
    --store="$bad_slug" --local-dir="$OFF_GIT_BASE/out"
  HOME="$FAKE_HOME" expect_exit "invalid --campaign='$bad_slug'" 2 "invalid --campaign slug" \
    --campaign="$bad_slug" --local-dir="$OFF_GIT_BASE/out"
done

for bad_host in "-V" "-oProxyCommand=touch $WORK/pwned" "rumaq-vps;id" "host space"; do
  status=0
  out="$(HOME="$FAKE_HOME" RUMAQ_VPS_HOST="$bad_host" "$SCRIPT" --dry-run --local-dir="$OFF_GIT_BASE/out" 2>&1)" || status=$?
  [ "$status" -eq 2 ] || fail "invalid RUMAQ_VPS_HOST '$bad_host': expected exit 2, got $status: $out"
  grep -qF -- "invalid RUMAQ_VPS_HOST" <<<"$out" ||
    fail "invalid RUMAQ_VPS_HOST '$bad_host' was not named: $out"
done
[ ! -e "$WORK/pwned" ] || fail "invalid RUMAQ_VPS_HOST executed command"
pass "invalid RUMAQ_VPS_HOST values are rejected before ssh"

# --- 4. D4 public-repo hygiene guard (git worktree refusal) -------------------
GIT_REPO="$WORK/temp-repo"
mkdir -p "$GIT_REPO/existing-subdir"
git -C "$GIT_REPO" init -q
git -C "$GIT_REPO" config user.email test@example.com
git -C "$GIT_REPO" config user.name test

expect_exit "D4 refuses repo root" 2 "D4 public-repo hygiene guard" \
  --dry-run --local-dir="$GIT_REPO"
expect_exit "D4 refuses existing subdir inside git repo" 2 "D4 public-repo hygiene guard" \
  --dry-run --local-dir="$GIT_REPO/existing-subdir"
expect_exit "D4 refuses non-existent nested subdir inside git repo" 2 "D4 public-repo hygiene guard" \
  --dry-run --local-dir="$GIT_REPO/does/not/exist/yet/campaign-a"

ln -s "$GIT_REPO/existing-subdir" "$WORK/symlink-into-git"
expect_exit "D4 refuses symlink resolving inside git repo" 2 "D4 public-repo hygiene guard" \
  --dry-run --local-dir="$WORK/symlink-into-git/nested"

printf 'not-a-dir\n' >"$WORK/regular-file"
expect_exit "refuses --local-dir pointing to regular file" 2 "not a directory" \
  --dry-run --local-dir="$WORK/regular-file"

# Also verify real repository path is refused
expect_exit "D4 refuses subdir inside real RumaQ-pipeline repo" 2 "D4 public-repo hygiene guard" \
  --dry-run --local-dir="$ROOT_DIR/tmp-gold-forbidden"

# --- 5. --local-dir non-empty safety guard ------------------------------------
UNRELATED_DIR="$OFF_GIT_BASE/unrelated"
mkdir -p "$UNRELATED_DIR"
printf 'keep me\n' >"$UNRELATED_DIR/notes.txt"
expect_exit "refuses non-empty --local-dir without bundle.json + SHA256SUMS" 2 "without bundle.json and SHA256SUMS" \
  --dry-run --local-dir="$UNRELATED_DIR"

# --- 6. --dry-run works cleanly & prints zero secrets -------------------------
SECRET_SENTINEL_OR="sk-or-test-secret-do-not-print-12345"
SECRET_SENTINEL_V2="v2-ingest-token-do-not-print-67890"
DRY_TARGET="$OFF_GIT_BASE/dry-campaign-a"

# Stub ssh/rsync that fail the test if --dry-run ever invokes them.
FAIL_BIN="$WORK/fail-bin"
mkdir -p "$FAIL_BIN"
for cmd in ssh rsync; do
  cat >"$FAIL_BIN/$cmd" <<'FAIL_STUB'
#!/usr/bin/env bash
echo "ERROR: $0 must not be invoked during --dry-run" >&2
exit 99
FAIL_STUB
  chmod +x "$FAIL_BIN/$cmd"
done

dry_out="$(
  PATH="$FAIL_BIN:$PATH" \
  HOME="$FAKE_HOME" \
  OPEN_ROUTER_KEY="$SECRET_SENTINEL_OR" \
  RUMAQ_V2_INGEST_TOKEN="$SECRET_SENTINEL_V2" \
  "$SCRIPT" --dry-run --local-dir="$DRY_TARGET" 2>&1
)" || fail "--dry-run failed: $dry_out"

[ ! -e "$DRY_TARGET" ] || fail "--dry-run created --local-dir ($DRY_TARGET)"
for expected in \
  "host:              rumaq-vps" \
  "store:             superindo-jabodetabek-palembang" \
  "campaign:          campaign-a" \
  "skip_capture:      0" \
  "remote_freeze_dir: /var/lib/rumaq-scraper/v2-discovery/campaign-a" \
  "local_dir:         $DRY_TARGET" \
  "ocr_calls_used=0 paid_spend_usd=0" \
  "systemd-run" \
  "User=rumaq-scraper" \
  "UMask=0022" \
  "env -u OPEN_ROUTER_KEY" \
  "--replay=\"\$FREEZE_DIR\"" \
  "sudo -u postgres psql -d rumaq -v ON_ERROR_STOP=1 --pset=pager=off" \
  "app.store_sources" \
  "app.pipeline_runs" \
  "app.campaigns" \
  "app.campaign_revisions" \
  "app.campaign_pages" \
  "app.evidence_assets" \
  "app.evidence_pins" \
  "rsync -az --delete" \
  "sha256sum -c SHA256SUMS"; do
  grep -qF -- "$expected" <<<"$dry_out" ||
    fail "--dry-run output missing '$expected': $dry_out"
done

if grep -qF -- "$SECRET_SENTINEL_OR" <<<"$dry_out" || grep -qF -- "$SECRET_SENTINEL_V2" <<<"$dry_out"; then
  fail "--dry-run leaked a secret env var value"
fi
pass "--dry-run validates, skips ssh/rsync, prints plan, and leaks zero secrets"

# Also check default --local-dir uses --campaign slug when --local-dir is omitted
dry_default_out="$(
  PATH="$FAIL_BIN:$PATH" \
  HOME="$FAKE_HOME" \
  RUMAQ_GOLD_LOCAL_DIR="" \
  "$SCRIPT" --dry-run --campaign=campaign-z 2>&1
)" || fail "--dry-run default local-dir failed: $dry_default_out"
grep -qF -- "local_dir:         $FAKE_HOME/.local/share/rumaq-gold/superindo-campaign-z" <<<"$dry_default_out" ||
  fail "default --local-dir did not use --campaign slug: $dry_default_out"
pass "default --local-dir incorporates --campaign slug"

# --- 7. Stubbed ssh + rsync end-to-end proof ----------------------------------
STUB_BIN="$WORK/stub-bin"
mkdir -p "$STUB_BIN"
SSH_ARGV="$WORK/ssh.argv"
SSH_REMOTE_DECODED="$WORK/ssh.remote.sh"
RSYNC_ARGV="$WORK/rsync.argv"

# Create a valid synthetic freeze bundle for stubbed rsync to deliver.
SYNTH_SRC="$WORK/synth-freeze"
mkdir -p "$SYNTH_SRC/html" "$SYNTH_SRC/pages"
printf '<html>katalog</html>\n' >"$SYNTH_SRC/html/katalog-super-hemat.html"
printf '<html>koran</html>\n' >"$SYNTH_SRC/html/promo-koran.html"
printf 'fake-jpg-bytes\n' >"$SYNTH_SRC/pages/deadbeef.jpg"
printf '{"bundleSchemaVersion":1}\n' >"$SYNTH_SRC/bundle.json"
printf '{"schemaVersion":2}\n' >"$SYNTH_SRC/manifest.json"
(
  cd "$SYNTH_SRC"
  sha256sum \
    bundle.json \
    manifest.json \
    html/katalog-super-hemat.html \
    html/promo-koran.html \
    pages/deadbeef.jpg >SHA256SUMS
)

cat >"$STUB_BIN/ssh" <<'SSH_STUB'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$@" >"$SSH_ARGV"
cmd="${4:-}"
if [[ "$cmd" =~ printf\ \'%s\'\ \'([A-Za-z0-9+/=]+)\' ]]; then
  printf '%s' "${BASH_REMATCH[1]}" | base64 -d >"$SSH_REMOTE_DECODED"
else
  echo "stub ssh: missing base64 remote payload: $cmd" >&2
  exit 91
fi
exit 0
SSH_STUB
chmod +x "$STUB_BIN/ssh"

cat >"$STUB_BIN/rsync" <<'RSYNC_STUB'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$@" >"$RSYNC_ARGV"
# Last argument is destination dir (with trailing slash)
dest="${!#}"
dest="${dest%/}"
mkdir -p "$dest"
cp -a "$SYNTH_SRC"/. "$dest"/
RSYNC_STUB
chmod +x "$STUB_BIN/rsync"

PULL_TARGET="$OFF_GIT_BASE/pulled-campaign-a"
e2e_out="$(
  PATH="$STUB_BIN:$PATH" \
  HOME="$FAKE_HOME" \
  SSH_ARGV="$SSH_ARGV" \
  SSH_REMOTE_DECODED="$SSH_REMOTE_DECODED" \
  RSYNC_ARGV="$RSYNC_ARGV" \
  SYNTH_SRC="$SYNTH_SRC" \
  "$SCRIPT" --local-dir="$PULL_TARGET" --skip-capture 2>&1
)" || fail "stubbed e2e failed: $e2e_out"

[ "$(sed -n '1p' "$SSH_ARGV")" = "-t" ] || fail "ssh missing -t"
[ "$(sed -n '2p' "$SSH_ARGV")" = "--" ] || fail "ssh missing --"
[ "$(sed -n '3p' "$SSH_ARGV")" = "rumaq-vps" ] || fail "ssh host mismatch"
remote_line="$(sed -n '4p' "$SSH_ARGV")"
[[ "$remote_line" == *"bash -s -- 'superindo-jabodetabek-palembang' 'campaign-a' '1'" ]] ||
  fail "ssh remote args mismatch: $remote_line"

# Decoded remote script must be valid bash syntax.
bash -n "$SSH_REMOTE_DECODED" || fail "decoded remote script failed bash -n"

# Verify exact PostgreSQL table and column names against RumaQ schema.
for sql_ident in \
  "config->>'storeCode'" \
  "command_kind" \
  "status" \
  "next_event_seq" \
  "ea.size_bytes" \
  "ea.kind, ea.visibility" \
  "ep.owner_type = 'campaign_page'" \
  "BEGIN READ ONLY;" \
  "ocr_calls_used=0 paid_spend_usd=0"; do
  grep -qF -- "$sql_ident" "$SSH_REMOTE_DECODED" ||
    fail "decoded remote script missing '$sql_ident'"
done

# Verify forbidden non-existent column names are absent.
for bad_ident in "run_kind" "run_state" "updated_at" "byte_size" "web-api.env" "cat /etc/rumaq"; do
  if grep -qF -- "$bad_ident" "$SSH_REMOTE_DECODED"; then
    fail "decoded remote script contained forbidden/wrong identifier '$bad_ident'"
  fi
done

grep -qF -- "manifest: $PULL_TARGET/manifest.json" <<<"$e2e_out" ||
  fail "e2e output missing manifest path: $e2e_out"
grep -qF -- "pages:    $PULL_TARGET/pages/" <<<"$e2e_out" ||
  fail "e2e output missing pages path: $e2e_out"
grep -qF -- "ocr_calls_used=0 paid_spend_usd=0" <<<"$e2e_out" ||
  fail "e2e output missing zero-cost line: $e2e_out"

# Re-running into an already-populated valid bundle dir (with bundle.json + SHA256SUMS) must succeed!
e2e_rerun="$(
  PATH="$STUB_BIN:$PATH" \
  HOME="$FAKE_HOME" \
  SSH_ARGV="$SSH_ARGV" \
  SSH_REMOTE_DECODED="$SSH_REMOTE_DECODED" \
  RSYNC_ARGV="$RSYNC_ARGV" \
  SYNTH_SRC="$SYNTH_SRC" \
  "$SCRIPT" --local-dir="$PULL_TARGET" 2>&1
)" || fail "stubbed e2e re-run into existing bundle dir failed: $e2e_rerun"
grep -qF -- "manifest: $PULL_TARGET/manifest.json" <<<"$e2e_rerun" ||
  fail "e2e re-run output missing manifest path: $e2e_rerun"
remote_line2="$(sed -n '4p' "$SSH_ARGV")"
[[ "$remote_line2" == *"bash -s -- 'superindo-jabodetabek-palembang' 'campaign-a' '0'" ]] ||
  fail "ssh remote args mismatch on non-skip run: $remote_line2"

pass "stubbed ssh + rsync end-to-end validates remote script, SQL schema, SHA256SUMS, and re-pull"

printf '\n✓ v2-discover-vps offline suite holds\n'
