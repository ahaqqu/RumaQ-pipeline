#!/usr/bin/env bash
# scripts/test/v2-extract-vps.sh — offline fixture tests for scripts/v2-extract-vps.sh.
#
# Zero network, zero VPS access, zero live/paid AI calls, zero secrets. Coverage:
#   - -h / --help exits 0 and documents options + Phase 5 invariants
#   - --publish / --publish=* / unknown flags / positional args refused (exit 2)
#   - invalid --store, --mode, --freeze-dir, --revision-id, --run-id, numeric caps,
#     and RUMAQ_VPS_HOST refused (exit 2)
#   - --dry-run + --confirm-paid mutual exclusion refused (exit 2)
#   - --freeze-dir with --mode=extract refused (exit 2)
#   - --run-id without a single explicit --revision-id refused (exit 2)
#   - --plan-only validates cleanly, runs zero ssh, prints plan, leaks zero secrets
#   - stubbed ssh + sudo end-to-end tests executing the real decoded remote script:
#       * default --dry-run with auto-discovery (2 revisions, $0 AI spend)
#       * --confirm-paid multi-revision budget deduction via app.cost_ledger +
#         fail-closed exit 1 when remaining budget <= 0
#       * --mode=reprocess --freeze-dir=<slug> --run-id=<uuid>
#       * --receipt-only skips Step 1 & Step 2 and runs only Step 3 PG17 receipt
#
# Run: ./scripts/test.sh v2-extract-vps (CI runs it from scripts/github/ci.sh).
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SCRIPT="$ROOT_DIR/scripts/v2-extract-vps.sh"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/rumaq-v2-extract-vps-test-XXXXXX")"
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

REV_1="01930000-0000-7000-8000-000000000301"
REV_2="01930000-0000-7000-8000-000000000302"
RUN_1="01930000-0000-7000-8000-000000000901"

# --- 1. -h / --help -----------------------------------------------------------
for flag in -h --help; do
  help_out="$("$SCRIPT" "$flag" 2>&1)" ||
    fail "$flag exited non-zero: $help_out"
  for expected in \
    "--store=<slug>" \
    "--revision-id=<uuid>" \
    "--run-id=<uuid>" \
    "--mode=extract|reprocess|enrich-images" \
    "--freeze-dir=<slug>" \
    "--dry-run" \
    "--confirm-paid" \
    "--max-calls=<n>" \
    "--max-spend-usd=<n>" \
    "--max-image-grounding-calls=<n>" \
    "--skip-image-enrichment" \
    "--no-auto-publish" \
    "--plan-only" \
    "--receipt-only" \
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
expect_exit "bare --revision-id without = is refused" 2 "unknown flag" --revision-id

# --- 3. invalid --store, --mode, --freeze-dir, UUIDs, numbers, host (exit 2) --
for bad_slug in "../foo" "super indo" "a;id" "" "UPPER" "a/b" "a_b"; do
  expect_exit "invalid --store='$bad_slug'" 2 "invalid --store slug" \
    --store="$bad_slug" --plan-only
  expect_exit "invalid --freeze-dir='$bad_slug'" 2 "invalid --freeze-dir slug" \
    --mode=reprocess --freeze-dir="$bad_slug" --plan-only
done

expect_exit "--freeze-dir refused in default extract mode" 2 "only valid with --mode=reprocess" \
  --freeze-dir=campaign-a --plan-only
expect_exit "--freeze-dir refused with explicit --mode=extract" 2 "only valid with --mode=reprocess" \
  --mode=extract --freeze-dir=campaign-a --plan-only
expect_exit "--freeze-dir refused with --mode=enrich-images" 2 "only valid with --mode=reprocess" \
  --mode=enrich-images --revision-id="$REV_1" --run-id="$RUN_1" --freeze-dir=campaign-a --plan-only
expect_exit "--skip-image-enrichment refused with --mode=enrich-images" 2 "--skip-image-enrichment is forbidden" \
  --mode=enrich-images --revision-id="$REV_1" --run-id="$RUN_1" --skip-image-enrichment --plan-only
expect_exit "--no-auto-publish refused with --mode=enrich-images" 2 "--no-auto-publish is forbidden" \
  --mode=enrich-images --revision-id="$REV_1" --run-id="$RUN_1" --no-auto-publish --plan-only
expect_exit "--mode=enrich-images requires --run-id" 2 "--mode=enrich-images requires --run-id" \
  --mode=enrich-images --revision-id="$REV_1" --plan-only
expect_exit "--mode=enrich-images requires --revision-id" 2 "requires exactly one explicit --revision-id" \
  --mode=enrich-images --run-id="$RUN_1" --plan-only
expect_exit "--mode=enrich-images refuses multiple --revision-id flags" 2 "requires exactly one explicit --revision-id" \
  --mode=enrich-images --revision-id="$REV_1" --revision-id="$REV_2" --run-id="$RUN_1" --plan-only

for bad_mode in "" "discover" "publish" "EXTRACT"; do
  expect_exit "invalid --mode='$bad_mode'" 2 "invalid --mode" \
    --mode="$bad_mode" --plan-only
done

for bad_uuid in \
  "" \
  "not-a-uuid" \
  "01930000-0000-7000-8000-00000000030" \
  "01930000-0000-7000-8000-0000000003011" \
  "01930000-0000-7000-8000-00000000030G" \
  "01930000-0000-7000-8000-00000000030A"; do
  expect_exit "invalid --revision-id='$bad_uuid'" 2 "invalid --revision-id UUID" \
    --revision-id="$bad_uuid" --plan-only
  expect_exit "invalid --run-id='$bad_uuid'" 2 "invalid --run-id UUID" \
    --revision-id="$REV_1" --run-id="$bad_uuid" --plan-only
done

for bad_calls in "" "0" "-1" "1.5" "abc" "05"; do
  expect_exit "invalid --max-calls='$bad_calls'" 2 "invalid --max-calls" \
    --max-calls="$bad_calls" --plan-only
done

for bad_ground in "" "-1" "1.5" "abc" "05"; do
  expect_exit "invalid --max-image-grounding-calls='$bad_ground'" 2 "invalid --max-image-grounding-calls" \
    --max-image-grounding-calls="$bad_ground" --plan-only
done

for bad_spend in "" "0" "0.00" "-1" "1.2.3" "abc" ".5"; do
  expect_exit "invalid --max-spend-usd='$bad_spend'" 2 "invalid --max-spend-usd" \
    --max-spend-usd="$bad_spend" --plan-only
done

expect_exit "--dry-run + --confirm-paid conflict refused" 2 "cannot combine --dry-run and --confirm-paid" \
  --dry-run --confirm-paid --plan-only

expect_exit "--run-id without --revision-id refused" 2 "--run-id requires exactly one explicit --revision-id" \
  --run-id="$RUN_1" --plan-only

expect_exit "--run-id with multiple --revision-id flags refused" 2 "--run-id requires exactly one explicit --revision-id" \
  --revision-id="$REV_1" --revision-id="$REV_2" --run-id="$RUN_1" --plan-only

for bad_host in "-V" "-oProxyCommand=touch $WORK/pwned" "rumaq-vps;id" "host space" $'host\nid' "   "; do
  status=0
  out="$(RUMAQ_VPS_HOST="$bad_host" "$SCRIPT" --plan-only 2>&1)" || status=$?
  [ "$status" -eq 2 ] || fail "invalid RUMAQ_VPS_HOST '$bad_host': expected exit 2, got $status: $out"
  grep -qF -- "invalid RUMAQ_VPS_HOST" <<<"$out" ||
    fail "invalid RUMAQ_VPS_HOST '$bad_host' was not named: $out"
done
[ ! -e "$WORK/pwned" ] || fail "invalid RUMAQ_VPS_HOST executed command"
pass "all validation guards and hard refusals exit 2 before ssh"

# --- 4. --plan-only validates cleanly, skips ssh, and leaks zero secrets ------
FAIL_BIN="$WORK/fail-bin"
mkdir -p "$FAIL_BIN"
cat >"$FAIL_BIN/ssh" <<'FAIL_STUB'
#!/usr/bin/env bash
echo "ERROR: ssh must not be invoked during --plan-only" >&2
exit 99
FAIL_STUB
chmod +x "$FAIL_BIN/ssh"

SECRET_GEMINI="gemini-secret-do-not-print-11111"
SECRET_OR="sk-or-secret-do-not-print-22222"
SECRET_INGEST="v2-ingest-secret-do-not-print-33333"

plan_out="$(
  PATH="$FAIL_BIN:$PATH" \
  GEMINI_API_KEY="$SECRET_GEMINI" \
  OPEN_ROUTER_KEY="$SECRET_OR" \
  RUMAQ_V2_INGEST_TOKEN="$SECRET_INGEST" \
  "$SCRIPT" --plan-only --max-image-grounding-calls=0 2>&1
)" || fail "--plan-only failed: $plan_out"

for expected in \
  "host:                      rumaq-vps" \
  "store:                     superindo-jabodetabek-palembang" \
  "mode:                      extract" \
  "paid_mode:                 dry-run" \
  "target_revisions:          auto-discover" \
  "max_calls:                 500" \
  "max_spend_usd:             5.00" \
  "max_image_grounding_calls: 0" \
  "systemd-run" \
  "User=rumaq-scraper" \
  "EnvironmentFile=/etc/rumaq/scraper.env" \
  "UMask=0022" \
  "app.cost_ledger" \
  "app.review_tasks"; do
  grep -qF -- "$expected" <<<"$plan_out" ||
    fail "--plan-only output missing '$expected': $plan_out"
done

if grep -qF -- "$SECRET_GEMINI" <<<"$plan_out" ||
  grep -qF -- "$SECRET_OR" <<<"$plan_out" ||
  grep -qF -- "$SECRET_INGEST" <<<"$plan_out"; then
  fail "--plan-only leaked a secret env var value"
fi
pass "--plan-only skips ssh, prints full plan, and leaks zero secrets"

# --- 5. Stubbed ssh + sudo E2E harness (executes real decoded remote script) ---
STUB_BIN="$WORK/stub-bin"
REMOTE_STUB_BIN="$WORK/remote-stub-bin"
mkdir -p "$STUB_BIN" "$REMOTE_STUB_BIN"

SSH_ARGV="$WORK/ssh.argv"
SSH_REMOTE_DECODED="$WORK/ssh.remote.sh"
SUDO_CALLS_LOG="$WORK/sudo.calls.log"
SYSTEMD_CALLS_LOG="$WORK/systemd.calls.log"
PSQL_SQL_LOG="$WORK/psql.sql.log"
COST_LEDGER_STATE="$WORK/cost_ledger.state"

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
bash -n "$SSH_REMOTE_DECODED"
PATH="$REMOTE_STUB_BIN:$PATH" bash -c "$cmd"
SSH_STUB
chmod +x "$STUB_BIN/ssh"

cat >"$REMOTE_STUB_BIN/sudo" <<'SUDO_STUB'
#!/usr/bin/env bash
set -euo pipefail

if [ "${1:-}" = "-n" ] && [ "${2:-}" = "true" ]; then
  exit 0
fi

if [ "${1:-}" = "-v" ]; then
  echo "sudo -v" >>"$SUDO_CALLS_LOG"
  exit 0
fi

if [ "${1:-}" = "-u" ] && [ "${2:-}" = "postgres" ] && [ "${3:-}" = "psql" ]; then
  sql="$(cat)"
  {
    printf '=== PSQL ARGS: %s ===\n' "$*"
    printf '%s\n' "$sql"
  } >>"$PSQL_SQL_LOG"

  if grep -qF -- "FROM app.cost_ledger" <<<"$sql" && grep -qF -- "recorded_at >=" <<<"$sql"; then
    cat "$COST_LEDGER_STATE"
    exit 0
  fi

  if grep -qF -- "cr.discovered_tiles IS NULL" <<<"$sql"; then
    printf '%s\t%s\t%s\t%s\n' "$MOCK_REV_1" "superindo:jabodetabek-palembang:katalog:2026-w50" "11" "discovered"
    printf '%s\t%s\t%s\t%s\n' "$MOCK_REV_2" "superindo:jabodetabek-palembang:koran:2026-w50" "2" "discovered"
    exit 0
  fi

  echo "MOCK_PSQL_RECEIPT_OK"
  exit 0
fi

if [ "${1:-}" = "systemd-run" ]; then
  printf '%s\n' "$*" >>"$SYSTEMD_CALLS_LOG"
  if [[ "$*" == *"--confirm-paid"* ]] && [ -n "${COST_STEP_AFTER_FIRST:-}" ]; then
    # Advance cumulative ledger cost after the first paid revision runs.
    if [ "$(cat "$COST_LEDGER_STATE")" = "0.000000" ]; then
      printf '%s\n' "$COST_STEP_AFTER_FIRST" >"$COST_LEDGER_STATE"
    fi
  fi
  exit 0
fi

echo "stub sudo: unexpected args: $*" >&2
exit 92
SUDO_STUB
chmod +x "$REMOTE_STUB_BIN/sudo"

reset_mock_logs() {
  : >"$SSH_ARGV"
  : >"$SSH_REMOTE_DECODED"
  : >"$SUDO_CALLS_LOG"
  : >"$SYSTEMD_CALLS_LOG"
  : >"$PSQL_SQL_LOG"
  printf '0.000000\n' >"$COST_LEDGER_STATE"
}

run_stubbed_ssh() {
  PATH="$STUB_BIN:$PATH" \
  SSH_ARGV="$SSH_ARGV" \
  SSH_REMOTE_DECODED="$SSH_REMOTE_DECODED" \
  REMOTE_STUB_BIN="$REMOTE_STUB_BIN" \
  SUDO_CALLS_LOG="$SUDO_CALLS_LOG" \
  SYSTEMD_CALLS_LOG="$SYSTEMD_CALLS_LOG" \
  PSQL_SQL_LOG="$PSQL_SQL_LOG" \
  COST_LEDGER_STATE="$COST_LEDGER_STATE" \
  MOCK_REV_1="$REV_1" \
  MOCK_REV_2="$REV_2" \
  "$@"
}

# --- 5a. Default (--dry-run) with auto-discovery ------------------------------
reset_mock_logs
e2e_dry_out="$(run_stubbed_ssh "$SCRIPT" 2>&1)" ||
  fail "stubbed default --dry-run failed: $e2e_dry_out"

[ "$(sed -n '1p' "$SSH_ARGV")" = "-t" ] || fail "ssh missing -t"
[ "$(sed -n '2p' "$SSH_ARGV")" = "--" ] || fail "ssh missing --"
[ "$(sed -n '3p' "$SSH_ARGV")" = "rumaq-vps" ] || fail "ssh host mismatch"

[ "$(wc -l <"$SYSTEMD_CALLS_LOG")" -eq 2 ] ||
  fail "expected 2 systemd-run calls for auto-discovered revisions, got: $(cat "$SYSTEMD_CALLS_LOG")"

line1="$(sed -n '1p' "$SYSTEMD_CALLS_LOG")"
line2="$(sed -n '2p' "$SYSTEMD_CALLS_LOG")"
for expected in \
  "--wait --pipe --collect" \
  "--unit=rumaq-v2-extract-1-000000000301-" \
  "User=rumaq-scraper" \
  "EnvironmentFile=/etc/rumaq/scraper.env" \
  "UMask=0022" \
  "/usr/bin/bun /srv/rumaq-scraper/dist/index.js extract" \
  "--revision-id=$REV_1" \
  "--store=superindo-jabodetabek-palembang" \
  "--state-dir=/var/lib/rumaq-scraper" \
  "--max-calls=500" \
  "--max-spend-usd=5.00" \
  "--max-image-grounding-calls=50" \
  "--dry-run"; do
  grep -qF -- "$expected" <<<"$line1" ||
    fail "dry-run systemd-run #1 missing '$expected': $line1"
done
grep -qF -- "--revision-id=$REV_2" <<<"$line2" ||
  fail "dry-run systemd-run #2 missing REV_2: $line2"
grep -qF -- "--unit=rumaq-v2-extract-2-000000000302-" <<<"$line2" ||
  fail "dry-run systemd-run #2 missing distinct unit name: $line2"
unit1="$(grep -oE -- '--unit=[^ ]+' <<<"$line1")"
unit2="$(grep -oE -- '--unit=[^ ]+' <<<"$line2")"
[ "$unit1" != "$unit2" ] || fail "unit names collided across revisions: $unit1 == $unit2"

if grep -qF -- "--confirm-paid" "$SYSTEMD_CALLS_LOG"; then
  fail "default --dry-run passed --confirm-paid to systemd-run"
fi

# Verify exact PostgreSQL schema table and column names in SQL queries.
for sql_ident in \
  "BEGIN READ ONLY;" \
  "FROM app.campaign_pages cp_ready" \
  "WHERE cp_ready.campaign_revision_id = cr.id" \
  "cr.discovered_tiles IS NULL" \
  "app.raw_extractions re" \
  "JOIN app.campaign_pages cp ON cp.id = re.campaign_page_id" \
  "WHERE cp.campaign_revision_id = cr.id" \
  "ORDER BY cr.created_at ASC, cr.id ASC" \
  "app.campaign_revisions" \
  "app.pipeline_runs" \
  "command_kind IN ('extract', 'reprocess')" \
  "re.parse_status" \
  "app.source_tiles" \
  "st.evidence_bbox IS NOT NULL" \
  "app.extraction_items" \
  "ei.expected_disposition, ei.identity_disposition" \
  "app.review_tasks" \
  "GROUP BY queue, state" \
  "app.category_suggestions" \
  "app.product_image_candidates" \
  "app.cost_ledger"; do
  grep -qF -- "$sql_ident" "$PSQL_SQL_LOG" ||
    fail "psql log missing expected schema identifier '$sql_ident'"
done

# Verify forbidden non-existent column names or secret leaks are absent.
for bad_ident in \
  "review_tasks_status" \
  "queue, status" \
  "cost_ledger WHERE created_at" \
  "run_kind" \
  "run_state" \
  "web-api.env" \
  "cat /etc/rumaq"; do
  if grep -qF -- "$bad_ident" "$SSH_REMOTE_DECODED"; then
    fail "decoded remote script contained forbidden/wrong identifier '$bad_ident'"
  fi
done

grep -qF -- "paid_spend_usd=0" <<<"$e2e_dry_out" ||
  fail "default --dry-run output missing paid_spend_usd=0: $e2e_dry_out"
pass "stubbed default --dry-run auto-discovers revisions, uses systemd-run --dry-run, and verifies SQL schema"

# --- 5b. --confirm-paid multi-revision budget deduction -----------------------
reset_mock_logs
e2e_paid_out="$(
  COST_STEP_AFTER_FIRST="1.750000" \
  run_stubbed_ssh "$SCRIPT" \
    --confirm-paid \
    --revision-id="$REV_1" \
    --revision-id="$REV_2" \
    --max-calls=120 \
    --max-spend-usd=5.00 \
    --max-image-grounding-calls=0 \
    --skip-image-enrichment \
    --no-auto-publish 2>&1
)" || fail "stubbed --confirm-paid multi-revision failed: $e2e_paid_out"

[ "$(wc -l <"$SYSTEMD_CALLS_LOG")" -eq 2 ] ||
  fail "expected 2 systemd-run calls for --confirm-paid, got: $(cat "$SYSTEMD_CALLS_LOG")"

paid_line1="$(sed -n '1p' "$SYSTEMD_CALLS_LOG")"
paid_line2="$(sed -n '2p' "$SYSTEMD_CALLS_LOG")"

for expected in \
  "--revision-id=$REV_1" \
  "--max-calls=120" \
  "--max-spend-usd=5.000000" \
  "--max-image-grounding-calls=0" \
  "--confirm-paid" \
  "--skip-image-enrichment" \
  "--no-auto-publish"; do
  grep -qF -- "$expected" <<<"$paid_line1" ||
    fail "confirm-paid systemd-run #1 missing '$expected': $paid_line1"
done

for expected in \
  "--revision-id=$REV_2" \
  "--max-spend-usd=3.250000" \
  "--confirm-paid"; do
  grep -qF -- "$expected" <<<"$paid_line2" ||
    fail "confirm-paid systemd-run #2 missing '$expected' (expected budget deduction 5.00 - 1.75 = 3.250000): $paid_line2"
done

grep -qF -- "WHERE recorded_at >= :'start_utc'::timestamptz" "$PSQL_SQL_LOG" ||
  fail "confirm-paid budget query missing recorded_at filter"
pass "stubbed --confirm-paid deducts cumulative app.cost_ledger spend across revisions"

# --- 5c. --confirm-paid fails closed when remaining budget <= 0 ---------------
reset_mock_logs
status=0
exhausted_out="$(
  COST_STEP_AFTER_FIRST="5.000000" \
  run_stubbed_ssh "$SCRIPT" \
    --confirm-paid \
    --revision-id="$REV_1" \
    --revision-id="$REV_2" \
    --max-spend-usd=5.00 2>&1
)" || status=$?

[ "$status" -eq 1 ] || fail "budget exhaustion: expected exit 1, got $status: $exhausted_out"
grep -qF -- "budget exhausted before revision $REV_2" <<<"$exhausted_out" ||
  fail "budget exhaustion output missing error message: $exhausted_out"
[ "$(wc -l <"$SYSTEMD_CALLS_LOG")" -eq 1 ] ||
  fail "budget exhaustion must stop before invoking systemd-run on REV_2, got: $(cat "$SYSTEMD_CALLS_LOG")"
pass "stubbed --confirm-paid fails closed (exit 1) when remaining budget <= 0"

# --- 5d. --mode=reprocess --freeze-dir --run-id -------------------------------
reset_mock_logs
e2e_reprocess_out="$(
  run_stubbed_ssh "$SCRIPT" \
    --mode=reprocess \
    --freeze-dir=campaign-a \
    --revision-id="$REV_1" \
    --run-id="$RUN_1" 2>&1
)" || fail "stubbed reprocess failed: $e2e_reprocess_out"

reprocess_line="$(sed -n '1p' "$SYSTEMD_CALLS_LOG")"
for expected in \
  "/srv/rumaq-scraper/dist/index.js reprocess" \
  "--revision-id=$REV_1" \
  "--run-id=$RUN_1" \
  "--freeze-dir=/var/lib/rumaq-scraper/v2-discovery/campaign-a" \
  "--dry-run"; do
  grep -qF -- "$expected" <<<"$reprocess_line" ||
    fail "reprocess systemd-run missing '$expected': $reprocess_line"
done
pass "stubbed --mode=reprocess passes --run-id and mapped --freeze-dir"

# --- 5d2. --mode=enrich-images --revision-id --run-id --confirm-paid ----------
reset_mock_logs
e2e_enrich_out="$(
  run_stubbed_ssh "$SCRIPT" \
    --mode=enrich-images \
    --revision-id="$REV_1" \
    --run-id="$RUN_1" \
    --max-image-grounding-calls=25 \
    --confirm-paid 2>&1
)" || fail "stubbed enrich-images failed: $e2e_enrich_out"

[ "$(wc -l <"$SYSTEMD_CALLS_LOG")" -eq 1 ] ||
  fail "expected 1 systemd-run call for enrich-images, got: $(cat "$SYSTEMD_CALLS_LOG")"
enrich_line="$(sed -n '1p' "$SYSTEMD_CALLS_LOG")"
for expected in \
  "--unit=rumaq-v2-enrich-images-1-000000000301-" \
  "/usr/bin/bun /srv/rumaq-scraper/dist/index.js enrich-images" \
  "--revision-id=$REV_1" \
  "--run-id=$RUN_1" \
  "--max-image-grounding-calls=25" \
  "--confirm-paid"; do
  grep -qF -- "$expected" <<<"$enrich_line" ||
    fail "enrich-images systemd-run missing '$expected': $enrich_line"
done
for forbidden in "--freeze-dir" "--skip-image-enrichment" "--no-auto-publish" "--dry-run"; do
  if grep -qF -- "$forbidden" <<<"$enrich_line"; then
    fail "enrich-images systemd-run must not pass '$forbidden': $enrich_line"
  fi
done
pass "stubbed --mode=enrich-images passes --revision-id, --run-id, and --confirm-paid cleanly"

# --- 5e. --receipt-only skips Step 1 & Step 2 and runs only Step 3 -----------
reset_mock_logs
e2e_receipt_out="$(
  run_stubbed_ssh "$SCRIPT" --receipt-only 2>&1
)" || fail "stubbed --receipt-only failed: $e2e_receipt_out"

[ ! -s "$SYSTEMD_CALLS_LOG" ] ||
  fail "--receipt-only must not invoke systemd-run, got: $(cat "$SYSTEMD_CALLS_LOG")"
if grep -qF -- "cr.discovered_tiles IS NULL" "$PSQL_SQL_LOG"; then
  fail "--receipt-only must skip Step 1 auto-discovery"
fi
grep -qF -- "Step 1 & Step 2: skipped (--receipt-only)" <<<"$e2e_receipt_out" ||
  fail "--receipt-only missing skip banner: $e2e_receipt_out"
grep -qF -- "MOCK_PSQL_RECEIPT_OK" <<<"$e2e_receipt_out" ||
  fail "--receipt-only did not run Step 3 psql receipt: $e2e_receipt_out"
grep -qF -- "paid_spend_usd=0" <<<"$e2e_receipt_out" ||
  fail "--receipt-only missing paid_spend_usd=0: $e2e_receipt_out"
pass "stubbed --receipt-only skips extraction and prints Step 3 PG17 receipt"

printf '\n✓ v2-extract-vps offline suite holds\n'
