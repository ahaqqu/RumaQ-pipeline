#!/usr/bin/env bash
# scripts/test/v2-export-932-inputs.sh — offline fixture tests for
# scripts/v2-export-932-inputs.sh.
#
# Zero network, zero VPS access, zero live/paid AI calls, zero secrets. Coverage:
#   - -h / --help exits 0 and documents options
#   - --publish, --publish=true, unknown flags, bare flags missing =, positional
#     args, and --corpus-only + --products-only conflict refused (exit 2)
#   - invalid --store, --revision-id, --multi-size-limit, RUMAQ_VPS_HOST refused (exit 2)
#   - D4 off-git guard refuses --corpus-out and --products-out inside a git repo (exit 2)
#   - --plan-only runs zero ssh/rsync, prints plan, leaks zero secrets
#   - stubbed ssh + sudo + psql + rsync E2E test executing the real decoded remote script:
#       * verifies BEGIN READ ONLY in SQL, SHA256SUMS, real validate-932-exports.ts,
#         atomic move to off-git destinations, and remote temp dir cleanup
#       * tests --corpus-only and --products-only with repeatable --revision-id
#       * verifies fail-closed exit when remote returns schema-invalid JSON
#         while leaving existing destination files untouched
#
# Run: ./scripts/test.sh v2-export-932-inputs (CI runs it from scripts/github/ci.sh).
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SCRIPT="$ROOT_DIR/scripts/v2-export-932-inputs.sh"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/rumaq-v2-export-932-test-XXXXXX")"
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

REV_1="01930000-0000-7000-8000-000000000301"
REV_2="01930000-0000-7000-8000-000000000302"
ITEM_1="01930000-0000-7000-8000-000000000401"
ITEM_2="01930000-0000-7000-8000-000000000402"
PROD_1="01930000-0000-7000-8000-000000000501"

# --- 1. -h / --help -----------------------------------------------------------
for flag in -h --help; do
  help_out="$(HOME="$FAKE_HOME" "$SCRIPT" "$flag" 2>&1)" ||
    fail "$flag exited non-zero: $help_out"
  for expected in \
    "--store=<slug>" \
    "--revision-id=<uuid>" \
    "--multi-size-limit=<n>" \
    "--corpus-out=<path>" \
    "--products-out=<path>" \
    "--corpus-only" \
    "--products-only" \
    "--plan-only" \
    "--publish"; do
    grep -qF -- "$expected" <<<"$help_out" ||
      fail "$flag output missing '$expected': $help_out"
  done
done
pass "-h and --help exit 0 and print usage"

# --- 2. Hard refusals (exit 2) ------------------------------------------------
expect_exit "--publish is refused" 2 "never publishes" --publish
expect_exit "--publish=true is refused" 2 "never publishes" --publish=true
expect_exit "--publish=false is refused" 2 "never publishes" --publish=false
expect_exit "unknown flag --bogus is refused" 2 "unknown flag" --bogus
expect_exit "positional arg is refused" 2 "unknown flag" superindo
expect_exit "bare --store without = is refused" 2 "unknown flag" --store
expect_exit "bare --revision-id without = is refused" 2 "unknown flag" --revision-id
expect_exit "bare --multi-size-limit without = is refused" 2 "unknown flag" --multi-size-limit
expect_exit "bare --corpus-out without = is refused" 2 "unknown flag" --corpus-out
expect_exit "bare --products-out without = is refused" 2 "unknown flag" --products-out
expect_exit "--corpus-only + --products-only conflict refused" 2 "cannot combine --corpus-only and --products-only" \
  --corpus-only --products-only --plan-only

for bad_slug in "../foo" "super indo" "a;id" "" "UPPER" "a/b" "a_b"; do
  HOME="$FAKE_HOME" expect_exit "invalid --store='$bad_slug'" 2 "invalid --store slug" \
    --store="$bad_slug" --plan-only
done

for bad_uuid in \
  "" \
  "not-a-uuid" \
  "01930000-0000-7000-8000-00000000030" \
  "01930000-0000-7000-8000-0000000003011" \
  "01930000-0000-7000-8000-00000000030G" \
  "01930000-0000-7000-8000-00000000030A"; do
  HOME="$FAKE_HOME" expect_exit "invalid --revision-id='$bad_uuid'" 2 "invalid --revision-id UUID" \
    --revision-id="$bad_uuid" --plan-only
done

for bad_limit in "" "0" "101" "abc" "-1" "05" "1.5"; do
  HOME="$FAKE_HOME" expect_exit "invalid --multi-size-limit='$bad_limit'" 2 "invalid --multi-size-limit" \
    --multi-size-limit="$bad_limit" --plan-only
done

for bad_host in "-V" "-oProxyCommand=touch $WORK/pwned" "rumaq-vps;id" "host space" $'host\nid' "   "; do
  status=0
  out="$(HOME="$FAKE_HOME" RUMAQ_VPS_HOST="$bad_host" "$SCRIPT" --plan-only 2>&1)" || status=$?
  [ "$status" -eq 2 ] || fail "invalid RUMAQ_VPS_HOST '$bad_host': expected exit 2, got $status: $out"
  grep -qF -- "invalid RUMAQ_VPS_HOST" <<<"$out" ||
    fail "invalid RUMAQ_VPS_HOST '$bad_host' was not named: $out"
done
[ ! -e "$WORK/pwned" ] || fail "invalid RUMAQ_VPS_HOST executed command"
pass "all flag, slug, UUID, limit, and host guards exit 2"

# --- 3. D4 off-git guard on --corpus-out and --products-out -------------------
GIT_REPO="$WORK/temp-repo"
mkdir -p "$GIT_REPO/existing-subdir"
git -C "$GIT_REPO" init -q
git -C "$GIT_REPO" config user.email test@example.com
git -C "$GIT_REPO" config user.name test
ln -s "$GIT_REPO/existing-subdir" "$WORK/symlink-into-git"
mkdir -p "$OFF_GIT_BASE/existing-dir"

HOME="$FAKE_HOME" expect_exit "D4 refuses --corpus-out inside git repo" 2 "D4 public-repo hygiene guard" \
  --plan-only --corpus-out="$GIT_REPO/corpus.json" --products-out="$OFF_GIT_BASE/products.json"
HOME="$FAKE_HOME" expect_exit "D4 refuses --products-out inside git repo" 2 "D4 public-repo hygiene guard" \
  --plan-only --corpus-out="$OFF_GIT_BASE/corpus.json" --products-out="$GIT_REPO/nested/products.json"
HOME="$FAKE_HOME" expect_exit "D4 refuses --corpus-out inside .git dir" 2 "D4 public-repo hygiene guard" \
  --plan-only --corpus-only --corpus-out="$GIT_REPO/.git/corpus.json"
HOME="$FAKE_HOME" expect_exit "D4 refuses --corpus-out symlink into git repo" 2 "D4 public-repo hygiene guard" \
  --plan-only --corpus-only --corpus-out="$WORK/symlink-into-git/corpus.json"
HOME="$FAKE_HOME" expect_exit "D4 refuses --corpus-out inside real repo" 2 "D4 public-repo hygiene guard" \
  --plan-only --corpus-only --corpus-out="$ROOT_DIR/tmp-corpus.json"
HOME="$FAKE_HOME" expect_exit "D4 refuses existing directory as --corpus-out" 2 "is a directory" \
  --plan-only --corpus-only --corpus-out="$OFF_GIT_BASE/existing-dir"
HOME="$FAKE_HOME" expect_exit "refuses empty --products-out" 2 "must not be empty" \
  --plan-only --products-only --products-out=""

# --- 4. --plan-only runs zero ssh/rsync, prints plan, leaks zero secrets ------
FAIL_BIN="$WORK/fail-bin"
mkdir -p "$FAIL_BIN"
for cmd in ssh rsync; do
  cat >"$FAIL_BIN/$cmd" <<'FAIL_STUB'
#!/usr/bin/env bash
echo "ERROR: $0 must not be invoked during --plan-only" >&2
exit 99
FAIL_STUB
  chmod +x "$FAIL_BIN/$cmd"
done

SECRET_GEMINI="gemini-secret-do-not-print-11111"
SECRET_OR="sk-or-secret-do-not-print-22222"
SECRET_INGEST="v2-ingest-secret-do-not-print-33333"

plan_out="$(
  PATH="$FAIL_BIN:$PATH" \
  HOME="$FAKE_HOME" \
  GEMINI_API_KEY="$SECRET_GEMINI" \
  OPEN_ROUTER_KEY="$SECRET_OR" \
  RUMAQ_V2_INGEST_TOKEN="$SECRET_INGEST" \
  "$SCRIPT" --plan-only --revision-id="$REV_1" --multi-size-limit=20 2>&1
)" || fail "--plan-only failed: $plan_out"

for expected in \
  "host:              rumaq-vps" \
  "store:             superindo-jabodetabek-palembang" \
  "revisions:         $REV_1" \
  "multi_size_limit:  20" \
  "export_corpus:     1" \
  "export_products:   1" \
  "d4_git_guard:      pass" \
  "ocr_calls_used=0 paid_spend_usd=0" \
  "BEGIN READ ONLY;" \
  "app.extraction_items" \
  "app.products" \
  "validate-932-exports.ts"; do
  grep -qF -- "$expected" <<<"$plan_out" ||
    fail "--plan-only output missing '$expected': $plan_out"
done

if grep -qF -- "$SECRET_GEMINI" <<<"$plan_out" ||
  grep -qF -- "$SECRET_OR" <<<"$plan_out" ||
  grep -qF -- "$SECRET_INGEST" <<<"$plan_out"; then
  fail "--plan-only leaked a secret env var value"
fi
pass "--plan-only skips ssh/rsync, prints plan, and leaks zero secrets"

# --- 5. Stubbed ssh + sudo + psql + rsync E2E harness -------------------------
STUB_BIN="$WORK/stub-bin"
REMOTE_STUB_BIN="$WORK/remote-stub-bin"
mkdir -p "$STUB_BIN" "$REMOTE_STUB_BIN"

SSH_CALLS_LOG="$WORK/ssh.calls.log"
SSH_REMOTE_DECODED="$WORK/ssh.remote.sh"
PSQL_SQL_LOG="$WORK/psql.sql.log"
RSYNC_CALLS_LOG="$WORK/rsync.calls.log"
CORPUS_JSON_FIXTURE="$WORK/corpus.fixture.json"
PRODUCTS_JSON_FIXTURE="$WORK/products.fixture.json"

cat >"$CORPUS_JSON_FIXTURE" <<EOF
{"schemaVersion":1,"items":[{"id":"$ITEM_1","subset":"low_confidence","tileNo":1,"rawName":"FINNA KRP UDANG 380G","rawBrand":"Finna","sizeRaw":"380g","sizeValue":380,"sizeUnit":"g","pack":"BAG","form":null,"variant":null,"shelfPriceIdr":25900,"memberPriceIdr":null,"promoLabels":[],"notes":null,"baselineSlug":"lainnya","baselineConfidence":0.65,"expectedCategorySlug":"snack","expectedIsMultiSizeBundle":null,"expectedSplitCount":null,"pageSha256Hex":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","pageMimeType":"image/jpeg","box2d":[100,150,450,600]},{"id":"$ITEM_2","subset":"multi_size","tileNo":2,"rawName":"MAMY POKO PANTS BAG L52'S, XL46'S","rawBrand":"MamyPoko","sizeRaw":"L52'S, XL46'S","sizeValue":null,"sizeUnit":null,"pack":"BAG","form":"Celana","variant":null,"shelfPriceIdr":129900,"memberPriceIdr":null,"promoLabels":["Harga Spesial"],"notes":null,"baselineSlug":"popok-perlengkapan-bayi","baselineConfidence":0.92,"expectedCategorySlug":null,"expectedIsMultiSizeBundle":null,"expectedSplitCount":null,"pageSha256Hex":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","pageMimeType":"image/png","box2d":null}]}
EOF

cat >"$PRODUCTS_JSON_FIXTURE" <<EOF
{"schemaVersion":1,"products":[{"productId":"$PROD_1","version":3,"brand":"Bango","name":"BANGO KECAP MANIS PCH 520ML","variant":null,"sizeValue":520,"sizeUnit":"ml","packCount":1,"sizeLabel":"520ml","packLabel":"pch","form":null}]}
EOF

cat >"$STUB_BIN/ssh" <<'SSH_STUB'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >>"$SSH_CALLS_LOG"
if [ "${1:-}" = "-t" ]; then
  cmd="${4:-}"
  if [[ "$cmd" =~ printf\ \'%s\'\ \'([A-Za-z0-9+/=]+)\' ]]; then
    printf '%s' "${BASH_REMATCH[1]}" | base64 -d >"$SSH_REMOTE_DECODED"
  else
    echo "stub ssh: missing base64 remote payload: $cmd" >&2
    exit 91
  fi
  bash -n "$SSH_REMOTE_DECODED"
  PATH="$REMOTE_STUB_BIN:$PATH" bash -c "$cmd"
  exit 0
fi

# Cleanup call from EXIT trap: ssh -o BatchMode=yes -o ConnectTimeout=5 -- <host> "rm -rf -- '/tmp/rumaq-932-export-<hex>'"
last_arg="${!#}"
if [[ "$last_arg" =~ ^rm\ -rf\ --\ \'(/tmp/rumaq-932-export-[0-9a-f]{16})\'$ ]]; then
  rm -rf -- "${BASH_REMATCH[1]}"
  exit 0
fi
echo "stub ssh: unexpected non-TTY invocation: $*" >&2
exit 93
SSH_STUB
chmod +x "$STUB_BIN/ssh"

cat >"$REMOTE_STUB_BIN/sudo" <<'SUDO_STUB'
#!/usr/bin/env bash
set -euo pipefail
if [ "${1:-}" = "-n" ] && [ "${2:-}" = "true" ]; then
  exit 0
fi
if [ "${1:-}" = "-v" ]; then
  exit 0
fi
if [ "${1:-}" = "-u" ] && [ "${2:-}" = "postgres" ] && [ "${3:-}" = "psql" ]; then
  sql="$(cat)"
  {
    printf '=== PSQL ARGS: %s ===\n' "$*"
    printf '%s\n' "$sql"
  } >>"$PSQL_SQL_LOG"
  if grep -qF -- "app.extraction_items" <<<"$sql"; then
    cat "$MOCK_CORPUS_JSON"
    exit 0
  fi
  if grep -qF -- "app.products p" <<<"$sql"; then
    cat "$MOCK_PRODUCTS_JSON"
    exit 0
  fi
  echo "stub psql: unexpected SQL" >&2
  exit 94
fi
echo "stub sudo: unexpected args: $*" >&2
exit 92
SUDO_STUB
chmod +x "$REMOTE_STUB_BIN/sudo"

cat >"$STUB_BIN/rsync" <<'RSYNC_STUB'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >>"$RSYNC_CALLS_LOG"
src="${@: -2:1}"
dst="${!#}"
src_dir="${src#*:}"
src_dir="${src_dir%/}"
dst_dir="${dst%/}"
mkdir -p "$dst_dir"
cp -a "$src_dir"/. "$dst_dir"/
RSYNC_STUB
chmod +x "$STUB_BIN/rsync"

reset_logs() {
  : >"$SSH_CALLS_LOG"
  : >"$SSH_REMOTE_DECODED"
  : >"$PSQL_SQL_LOG"
  : >"$RSYNC_CALLS_LOG"
}

run_stubbed_e2e() {
  local corpus_src="${1:-$CORPUS_JSON_FIXTURE}"
  local products_src="${2:-$PRODUCTS_JSON_FIXTURE}"
  shift 2 || true
  PATH="$STUB_BIN:$PATH" \
  HOME="$FAKE_HOME" \
  SSH_CALLS_LOG="$SSH_CALLS_LOG" \
  SSH_REMOTE_DECODED="$SSH_REMOTE_DECODED" \
  REMOTE_STUB_BIN="$REMOTE_STUB_BIN" \
  PSQL_SQL_LOG="$PSQL_SQL_LOG" \
  RSYNC_CALLS_LOG="$RSYNC_CALLS_LOG" \
  MOCK_CORPUS_JSON="$corpus_src" \
  MOCK_PRODUCTS_JSON="$products_src" \
  "$SCRIPT" "$@"
}

# --- 5a. Full export (both corpus + products) with repeatable --revision-id ---
reset_logs
OUT_BOTH_DIR="$OFF_GIT_BASE/e2e-both"
CORPUS_DST="$OUT_BOTH_DIR/canonicalizer-benchmark-corpus.json"
PRODUCTS_DST="$OUT_BOTH_DIR/recanonicalize-products-input.json"

e2e_both_out="$(
  run_stubbed_e2e "$CORPUS_JSON_FIXTURE" "$PRODUCTS_JSON_FIXTURE" \
    --revision-id="$REV_1" \
    --revision-id="$REV_2" \
    --multi-size-limit=15 \
    --corpus-out="$CORPUS_DST" \
    --products-out="$PRODUCTS_DST" 2>&1
)" || fail "stubbed full export failed: $e2e_both_out"

[ -f "$CORPUS_DST" ] || fail "corpus output was not moved to $CORPUS_DST"
[ -f "$PRODUCTS_DST" ] || fail "products output was not moved to $PRODUCTS_DST"
grep -qF -- "corpusItems=2 lowConf=1 multiSize=1 products=1" <<<"$e2e_both_out" ||
  fail "missing validate-932-exports summary: $e2e_both_out"
grep -qF -- "v2-canonicalizer-benchmark.sh" <<<"$e2e_both_out" ||
  fail "missing AF1 command hint: $e2e_both_out"
grep -qF -- "v2-recanonicalize-products.sh" <<<"$e2e_both_out" ||
  fail "missing AF2 command hint: $e2e_both_out"
grep -qF -- "ocr_calls_used=0 paid_spend_usd=0" <<<"$e2e_both_out" ||
  fail "missing zero-cost marker: $e2e_both_out"

# Verify SQL invariants and schema column names
for expected_sql in \
  "-XAtq -v ON_ERROR_STOP=1 --pset=pager=off" \
  "BEGIN READ ONLY;" \
  "COMMIT;" \
  "--set=rev_ids_csv=$REV_1,$REV_2" \
  "--set=multi_size_limit=15" \
  "app.extraction_items ei" \
  "app.category_suggestions cs1" \
  "taxonomy_version = 'v0.4'" \
  "ei.evidence_bbox[2]" \
  "ei.evidence_bbox[1]" \
  "ei.evidence_bbox[4]" \
  "ei.evidence_bbox[3]" \
  "multi_variant_quarantine" \
  "app.products p"; do
  grep -qF -- "$expected_sql" "$PSQL_SQL_LOG" ||
    fail "psql log missing expected SQL fragment '$expected_sql'"
done

# Verify remote cleanup was invoked via BatchMode ssh trap
grep -qE -- "-o BatchMode=yes -o ConnectTimeout=5 -- rumaq-vps rm -rf -- '/tmp/rumaq-932-export-[0-9a-f]{16}'" "$SSH_CALLS_LOG" ||
  fail "remote temp dir cleanup ssh invocation missing: $(cat "$SSH_CALLS_LOG")"

pass "stubbed full E2E export validates SQL, SHA256SUMS, schema, atomic move, and remote cleanup"

# --- 5b. --corpus-only and --products-only ------------------------------------
reset_logs
CORPUS_ONLY_DST="$OFF_GIT_BASE/e2e-corpus-only/corpus.json"
PRODUCTS_ONLY_SHOULD_NOT_EXIST="$OFF_GIT_BASE/e2e-corpus-only/products.json"
corpus_only_out="$(
  run_stubbed_e2e "$CORPUS_JSON_FIXTURE" "$PRODUCTS_JSON_FIXTURE" \
    --corpus-only \
    --corpus-out="$CORPUS_ONLY_DST" \
    --products-out="$PRODUCTS_ONLY_SHOULD_NOT_EXIST" 2>&1
)" || fail "stubbed --corpus-only failed: $corpus_only_out"
[ -f "$CORPUS_ONLY_DST" ] || fail "--corpus-only did not write $CORPUS_ONLY_DST"
[ ! -e "$PRODUCTS_ONLY_SHOULD_NOT_EXIST" ] || fail "--corpus-only must not write $PRODUCTS_ONLY_SHOULD_NOT_EXIST"
grep -qF -- "corpusItems=2 lowConf=1 multiSize=1 products=0" <<<"$corpus_only_out" ||
  fail "--corpus-only missing expected summary: $corpus_only_out"

reset_logs
PRODUCTS_ONLY_DST="$OFF_GIT_BASE/e2e-products-only/products.json"
CORPUS_ONLY_SHOULD_NOT_EXIST="$OFF_GIT_BASE/e2e-products-only/corpus.json"
products_only_out="$(
  run_stubbed_e2e "$CORPUS_JSON_FIXTURE" "$PRODUCTS_JSON_FIXTURE" \
    --products-only \
    --corpus-out="$CORPUS_ONLY_SHOULD_NOT_EXIST" \
    --products-out="$PRODUCTS_ONLY_DST" 2>&1
)" || fail "stubbed --products-only failed: $products_only_out"
[ -f "$PRODUCTS_ONLY_DST" ] || fail "--products-only did not write $PRODUCTS_ONLY_DST"
[ ! -e "$CORPUS_ONLY_SHOULD_NOT_EXIST" ] || fail "--products-only must not write $CORPUS_ONLY_SHOULD_NOT_EXIST"
grep -qF -- "corpusItems=0 lowConf=0 multiSize=0 products=1" <<<"$products_only_out" ||
  fail "--products-only missing expected summary: $products_only_out"

pass "--corpus-only and --products-only export strictly their selected target"

# --- 5c. Fail-closed on schema-invalid JSON (existing destination untouched) ---
reset_logs
INVALID_CORPUS_JSON="$WORK/invalid-corpus.json"
printf '{"schemaVersion":1,"items":[{"id":"","subset":"low_confidence"}]}\n' >"$INVALID_CORPUS_JSON"

PROTECTED_DST="$OFF_GIT_BASE/protected/corpus.json"
mkdir -p "$(dirname "$PROTECTED_DST")"
printf '{"keep":"original-valid-corpus"}\n' >"$PROTECTED_DST"

status=0
bad_out="$(
  run_stubbed_e2e "$INVALID_CORPUS_JSON" "$PRODUCTS_JSON_FIXTURE" \
    --corpus-only \
    --corpus-out="$PROTECTED_DST" 2>&1
)" || status=$?
[ "$status" -ne 0 ] || fail "expected non-zero exit on schema-invalid remote JSON, got 0"
grep -qF -- "validation failed" <<<"$bad_out" ||
  fail "expected validation error message on invalid remote JSON: $bad_out"
[ "$(cat "$PROTECTED_DST")" = '{"keep":"original-valid-corpus"}' ] ||
  fail "schema-invalid export overwrote existing destination file"
grep -qE -- "-o BatchMode=yes -o ConnectTimeout=5 -- rumaq-vps rm -rf -- '/tmp/rumaq-932-export-[0-9a-f]{16}'" "$SSH_CALLS_LOG" ||
  fail "remote cleanup must still run when validation fails"

pass "fail-closed on schema-invalid remote JSON leaves destination untouched and cleans remote dir"

printf '\n✓ v2-export-932-inputs offline suite holds\n'
