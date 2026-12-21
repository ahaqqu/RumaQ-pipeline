#!/usr/bin/env bash
# scripts/v2-extract-vps.sh — Phase 5 Superindo v2 extraction/reprocess/enrich-images wrapper on the VPS
# (ahaqqu/RumaQ-pipeline#250, #254; parent ahaqqu/RumaQ#766).
#
# Runs /srv/rumaq-scraper/dist/index.js `extract`, `reprocess`, or `enrich-images` inside a
# hardened systemd-run transient unit on the VPS for explicit or auto-discovered
# pending campaign revisions, enforces cumulative USD budget across multiple
# revisions via read-only PostgreSQL queries on app.cost_ledger, and prints a
# read-only PG17 receipt covering revisions, runs, extractions, tiles, items,
# review tasks, category suggestions, image candidates, and cost ledger.
#
# Defaults to --dry-run ($0 AI spend) unless --confirm-paid is explicitly passed.
# Never publishes, never runs locally against production secrets, and never
# reads, prints, or exposes /etc/rumaq/scraper.env or any secret env vars.
#
# Usage:
#   ./scripts/v2-extract-vps.sh [options]
#
# Options:
#   --store=<slug>                           Store source slug (default: superindo-jabodetabek-palembang)
#   --revision-id=<uuid>                     Target campaign revision UUID (repeatable; auto-discovers if omitted)
#   --run-id=<uuid>                          Resume/backfill an existing run UUID (only with a single explicit --revision-id; required for enrich-images)
#   --mode=extract|reprocess|enrich-images   Orchestrator command mode (default: extract)
#   --freeze-dir=<slug>                      Optional frozen bundle slug under /var/lib/rumaq-scraper/v2-discovery/<slug> (reprocess only)
#   --dry-run                                Preview without paid AI calls ($0 spend; DEFAULT)
#   --confirm-paid                           Execute paid Gemini extraction/categorization/grounding calls
#   --max-calls=<n>                          Max total AI calls per revision (positive int, default: 500)
#   --max-spend-usd=<n>                      Max cumulative USD budget across run (positive number, default: 5.00)
#   --max-image-grounding-calls=<n>          Max Gemini image grounding calls (non-negative int, default: 50)
#   --skip-image-enrichment                  Skip D2 product image enrichment (forbidden with enrich-images)
#   --no-auto-publish                        Skip automatic end-of-extract auto-publish trigger (forbidden with enrich-images)
#   --plan-only                              Validate flags and print local + SSH + systemd-run plan without connecting
#   --receipt-only                           Connect, skip Step 1/2 extraction, print only Step 3 read-only PG17 receipt
#   -h, --help                               Show this help text and exit
#
# Env:
#   RUMAQ_VPS_HOST                    SSH destination (host or user@host, default: rumaq-vps)
set -euo pipefail

usage() {
  cat <<'USAGE'
Usage: scripts/v2-extract-vps.sh [options]

Phase 5 Superindo v2 extraction/reprocess/enrich-images wrapper on the VPS (defaults to --dry-run, $0 AI spend).

Options:
  --store=<slug>                           Store slug matching ^[a-z0-9-]+$ (default: superindo-jabodetabek-palembang)
  --revision-id=<uuid>                     Target revision UUID (repeatable; auto-discovers pending revisions if omitted)
  --run-id=<uuid>                          Resume/backfill existing run UUID (valid only with a single explicit --revision-id; required for enrich-images)
  --mode=extract|reprocess|enrich-images   Command mode (default: extract)
  --freeze-dir=<slug>                      Frozen discovery slug ^[a-z0-9-]+$ mapped to /var/lib/rumaq-scraper/v2-discovery/<slug> (reprocess only)
  --dry-run                                Preview without paid AI calls ($0 AI spend; DEFAULT)
  --confirm-paid                           Execute paid AI calls (mutually exclusive with --dry-run)
  --max-calls=<n>                          Positive integer cap on AI calls (default: 500)
  --max-spend-usd=<n>                      Positive USD budget cap across all target revisions (default: 5.00)
  --max-image-grounding-calls=<n>          Non-negative integer cap on image grounding calls (default: 50)
  --skip-image-enrichment                  Skip D2 product image enrichment (forbidden with enrich-images)
  --no-auto-publish                        Skip automatic end-of-extract auto-publish trigger (forbidden with enrich-images)
  --plan-only                              Validate flags and print local + SSH + systemd-run plan without connecting
  --receipt-only                           Connect cleanly, skip extraction, print only Step 3 read-only PG17 receipt
  -h, --help                               Print this help and exit

Refused (exit 2):
  --publish / --publish=* and unknown flags are refused: extract/reprocess/enrich-images never publish.
  --dry-run + --confirm-paid, --freeze-dir unless --mode=reprocess, --skip-image-enrichment with
  --mode=enrich-images, --no-auto-publish with --mode=enrich-images, --mode=enrich-images without --run-id and a single --revision-id,
  --run-id without a single explicit --revision-id, invalid UUIDs/slugs/numbers, and invalid RUMAQ_VPS_HOST are refused.
USAGE
}

die() {
  local code=$1
  shift
  printf '[v2-extract-vps] %s\n' "$*" >&2
  exit "$code"
}

UUID_REGEX='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'

STORE="superindo-jabodetabek-palembang"
MODE="extract"
FREEZE_SLUG=""
FREEZE_DIR_SET=0
RUN_ID=""
RUN_ID_SET=0
REVISION_IDS=()
DRY_RUN_FLAG=0
CONFIRM_PAID_FLAG=0
MAX_CALLS="500"
MAX_SPEND_USD="5.00"
MAX_IMAGE_GROUNDING_CALLS="50"
SKIP_IMAGE_ENRICHMENT=0
NO_AUTO_PUBLISH=0
PLAN_ONLY=0
RECEIPT_ONLY=0
HOST="${RUMAQ_VPS_HOST:-rumaq-vps}"

while [ "$#" -gt 0 ]; do
  case "$1" in
    -h | --help)
      usage
      exit 0
      ;;
    --store=*)
      STORE="${1#--store=}"
      ;;
    --revision-id=*)
      REVISION_IDS+=("${1#--revision-id=}")
      ;;
    --run-id=*)
      RUN_ID="${1#--run-id=}"
      RUN_ID_SET=1
      ;;
    --mode=*)
      MODE="${1#--mode=}"
      ;;
    --freeze-dir=*)
      FREEZE_SLUG="${1#--freeze-dir=}"
      FREEZE_DIR_SET=1
      ;;
    --dry-run)
      DRY_RUN_FLAG=1
      ;;
    --confirm-paid)
      CONFIRM_PAID_FLAG=1
      ;;
    --max-calls=*)
      MAX_CALLS="${1#--max-calls=}"
      ;;
    --max-spend-usd=*)
      MAX_SPEND_USD="${1#--max-spend-usd=}"
      ;;
    --max-image-grounding-calls=*)
      MAX_IMAGE_GROUNDING_CALLS="${1#--max-image-grounding-calls=}"
      ;;
    --skip-image-enrichment)
      SKIP_IMAGE_ENRICHMENT=1
      ;;
    --no-auto-publish)
      NO_AUTO_PUBLISH=1
      ;;
    --plan-only)
      PLAN_ONLY=1
      ;;
    --receipt-only)
      RECEIPT_ONLY=1
      ;;
    --publish | --publish=*)
      die 2 "refused: Phase 5 extract/reprocess never publishes (--publish is forbidden)"
      ;;
    *)
      die 2 "unknown flag or argument '$1' (see --help)"
      ;;
  esac
  shift
done

if [ "$DRY_RUN_FLAG" = "1" ] && [ "$CONFIRM_PAID_FLAG" = "1" ]; then
  die 2 "cannot combine --dry-run and --confirm-paid"
fi
CONFIRM_PAID="$CONFIRM_PAID_FLAG"

if [[ ! "$STORE" =~ ^[a-z0-9-]+$ ]]; then
  die 2 "invalid --store slug '$STORE' (expected ^[a-z0-9-]+$)"
fi

if [[ "$MODE" != "extract" && "$MODE" != "reprocess" && "$MODE" != "enrich-images" ]]; then
  die 2 "invalid --mode '$MODE' (expected extract, reprocess, or enrich-images)"
fi

if [ "$FREEZE_DIR_SET" = "1" ]; then
  if [[ ! "$FREEZE_SLUG" =~ ^[a-z0-9-]+$ ]]; then
    die 2 "invalid --freeze-dir slug '$FREEZE_SLUG' (expected ^[a-z0-9-]+$)"
  fi
  if [ "$MODE" != "reprocess" ]; then
    die 2 "--freeze-dir is only valid with --mode=reprocess"
  fi
fi

if [ "${#REVISION_IDS[@]}" -gt 0 ]; then
  for rev_id in "${REVISION_IDS[@]}"; do
    if [[ ! "$rev_id" =~ $UUID_REGEX ]]; then
      die 2 "invalid --revision-id UUID '$rev_id' (expected lowercase UUID matching uuidSchema)"
    fi
  done
fi

if [ "$RUN_ID_SET" = "1" ]; then
  if [[ ! "$RUN_ID" =~ $UUID_REGEX ]]; then
    die 2 "invalid --run-id UUID '$RUN_ID' (expected lowercase UUID matching uuidSchema)"
  fi
  if [ "${#REVISION_IDS[@]}" -ne 1 ]; then
    die 2 "--run-id requires exactly one explicit --revision-id (cannot combine with auto-discovery or multiple --revision-id flags)"
  fi
fi

if [ "$MODE" = "enrich-images" ]; then
  if [ "$SKIP_IMAGE_ENRICHMENT" = "1" ]; then
    die 2 "--skip-image-enrichment is forbidden with --mode=enrich-images"
  fi
  if [ "$NO_AUTO_PUBLISH" = "1" ]; then
    die 2 "--no-auto-publish is forbidden with --mode=enrich-images"
  fi
  if [ "$RUN_ID_SET" != "1" ]; then
    die 2 "--mode=enrich-images requires --run-id=<uuid>"
  fi
  if [ "${#REVISION_IDS[@]}" -ne 1 ]; then
    die 2 "--mode=enrich-images requires exactly one explicit --revision-id=<uuid>"
  fi
fi

if [[ ! "$MAX_CALLS" =~ ^[1-9][0-9]*$ ]]; then
  die 2 "invalid --max-calls '$MAX_CALLS' (expected a positive integer)"
fi

if [[ ! "$MAX_IMAGE_GROUNDING_CALLS" =~ ^(0|[1-9][0-9]*)$ ]]; then
  die 2 "invalid --max-image-grounding-calls '$MAX_IMAGE_GROUNDING_CALLS' (expected a non-negative integer)"
fi

if [[ ! "$MAX_SPEND_USD" =~ ^[0-9]+([.][0-9]+)?$ ]] ||
  ! LC_ALL=C awk -v v="$MAX_SPEND_USD" 'BEGIN { exit !(v > 0) }'; then
  die 2 "invalid --max-spend-usd '$MAX_SPEND_USD' (expected a positive number > 0)"
fi

case "$HOST" in
  "" | *$'\n'* | *$'\r'* | *[[:space:]]* | -*)
    die 2 "invalid RUMAQ_VPS_HOST '$HOST' (expected host or user@host)"
    ;;
esac
HOST_PART='[A-Za-z0-9]([A-Za-z0-9._-]*[A-Za-z0-9])?'
if [[ ! "$HOST" =~ ^($HOST_PART@)?$HOST_PART$ ]]; then
  die 2 "invalid RUMAQ_VPS_HOST '$HOST' (expected host or user@host)"
fi

# Single-quoted remote literal: zero shell interpolation of user arguments.
# All validated values arrive strictly as positional parameters ($1..$11 + ${@:12})
# and are re-validated remotely before any sudo / psql / systemd-run command runs.
IFS= read -r -d '' REMOTE_SCRIPT <<'REMOTE' || true
set -euo pipefail

STORE="${1:?store required}"
MODE="${2:?mode required}"
CONFIRM_PAID="${3:?confirm_paid required}"
MAX_CALLS="${4:?max_calls required}"
MAX_SPEND_USD="${5:?max_spend_usd required}"
MAX_IMAGE_GROUNDING_CALLS="${6:?max_image_grounding_calls required}"
SKIP_IMAGE_ENRICHMENT="${7:?skip_image_enrichment required}"
RECEIPT_ONLY="${8:?receipt_only required}"
FREEZE_SLUG="${9-}"
RUN_ID="${10-}"
NO_AUTO_PUBLISH="${11-0}"
shift 11 || true
EXPLICIT_REVISIONS=("$@")

UUID_REGEX='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'

if [[ ! "$STORE" =~ ^[a-z0-9-]+$ ]]; then
  echo "[remote] invalid store slug: $STORE" >&2
  exit 2
fi
if [[ "$MODE" != "extract" && "$MODE" != "reprocess" && "$MODE" != "enrich-images" ]]; then
  echo "[remote] invalid mode: $MODE" >&2
  exit 2
fi
if [[ "$CONFIRM_PAID" != "0" && "$CONFIRM_PAID" != "1" ]]; then
  echo "[remote] invalid confirm_paid flag: $CONFIRM_PAID" >&2
  exit 2
fi
if [[ "$SKIP_IMAGE_ENRICHMENT" != "0" && "$SKIP_IMAGE_ENRICHMENT" != "1" ]]; then
  echo "[remote] invalid skip_image_enrichment flag: $SKIP_IMAGE_ENRICHMENT" >&2
  exit 2
fi
if [[ "$NO_AUTO_PUBLISH" != "0" && "$NO_AUTO_PUBLISH" != "1" ]]; then
  echo "[remote] invalid no_auto_publish flag: $NO_AUTO_PUBLISH" >&2
  exit 2
fi
if [[ "$RECEIPT_ONLY" != "0" && "$RECEIPT_ONLY" != "1" ]]; then
  echo "[remote] invalid receipt_only flag: $RECEIPT_ONLY" >&2
  exit 2
fi
if [[ ! "$MAX_CALLS" =~ ^[1-9][0-9]*$ ]]; then
  echo "[remote] invalid max_calls: $MAX_CALLS" >&2
  exit 2
fi
if [[ ! "$MAX_IMAGE_GROUNDING_CALLS" =~ ^(0|[1-9][0-9]*)$ ]]; then
  echo "[remote] invalid max_image_grounding_calls: $MAX_IMAGE_GROUNDING_CALLS" >&2
  exit 2
fi
if [[ ! "$MAX_SPEND_USD" =~ ^[0-9]+([.][0-9]+)?$ ]] ||
  ! LC_ALL=C awk -v v="$MAX_SPEND_USD" 'BEGIN { exit !(v > 0) }'; then
  echo "[remote] invalid max_spend_usd: $MAX_SPEND_USD" >&2
  exit 2
fi
if [ -n "$FREEZE_SLUG" ]; then
  if [[ ! "$FREEZE_SLUG" =~ ^[a-z0-9-]+$ ]] || [[ "$MODE" != "reprocess" ]]; then
    echo "[remote] invalid freeze_slug '$FREEZE_SLUG' for mode '$MODE'" >&2
    exit 2
  fi
fi
for rev_id in "${EXPLICIT_REVISIONS[@]}"; do
  if [[ ! "$rev_id" =~ $UUID_REGEX ]]; then
    echo "[remote] invalid revision_id: $rev_id" >&2
    exit 2
  fi
done
if [ -n "$RUN_ID" ]; then
  if [[ ! "$RUN_ID" =~ $UUID_REGEX ]] || [ "${#EXPLICIT_REVISIONS[@]}" -ne 1 ]; then
    echo "[remote] invalid run_id '$RUN_ID'" >&2
    exit 2
  fi
fi
if [ "$MODE" = "enrich-images" ]; then
  if [ "$SKIP_IMAGE_ENRICHMENT" = "1" ]; then
    echo "[remote] skip_image_enrichment is forbidden with mode=enrich-images" >&2
    exit 2
  fi
  if [ "$NO_AUTO_PUBLISH" = "1" ]; then
    echo "[remote] no_auto_publish is forbidden with mode=enrich-images" >&2
    exit 2
  fi
  if [ -z "$RUN_ID" ] || [ "${#EXPLICIT_REVISIONS[@]}" -ne 1 ]; then
    echo "[remote] mode=enrich-images requires --run-id and exactly one --revision-id" >&2
    exit 2
  fi
fi

STATE_DIR="/var/lib/rumaq-scraper"
V2_DISCOVERY_ROOT="$STATE_DIR/v2-discovery"

# Wait until sudo prompts cleanly on /dev/tty before running Step 1, 2, or 3.
sudo -n true 2>/dev/null || {
  echo "--- sudo password required ---"
  sudo -v
}

TARGET_REVISIONS=()

if [ "$RECEIPT_ONLY" = "0" ]; then
  echo "=== Step 1: target campaign revisions ($STORE) ==="
  if [ "${#EXPLICIT_REVISIONS[@]}" -gt 0 ]; then
    TARGET_REVISIONS=("${EXPLICIT_REVISIONS[@]}")
    REV_CSV="$(IFS=,; printf '%s' "${EXPLICIT_REVISIONS[*]}")"
    sudo -u postgres psql -d rumaq -v ON_ERROR_STOP=1 --pset=pager=off \
      --set=store_code="$STORE" --set=rev_ids_csv="$REV_CSV" <<'SQL'
BEGIN READ ONLY;
SELECT cr.id, c.source_campaign_ref, cr.discovered_pages, cr.coverage_state
FROM app.campaign_revisions cr
JOIN app.campaigns c ON c.id = cr.campaign_id
JOIN app.store_sources ss ON ss.id = c.store_source_id
WHERE ss.store_code = :'store_code'
  AND cr.id = ANY (string_to_array(:'rev_ids_csv', ',')::uuid[])
ORDER BY cr.created_at ASC, cr.id ASC;
COMMIT;
SQL
  else
    raw_revs="$(
      sudo -u postgres psql -d rumaq -AtqF $'\t' -v ON_ERROR_STOP=1 --pset=pager=off \
        --set=store_code="$STORE" <<'SQL'
BEGIN READ ONLY;
SELECT cr.id, c.source_campaign_ref, cr.discovered_pages, cr.coverage_state
FROM app.campaign_revisions cr
JOIN app.campaigns c ON c.id = cr.campaign_id
JOIN app.store_sources ss ON ss.id = c.store_source_id
WHERE ss.store_code = :'store_code'
  AND cr.coverage_state <> 'complete'
  AND cr.coverage_state NOT IN ('coverage_failed', 'review_required')
  AND EXISTS (
    SELECT 1
    FROM app.campaign_pages cp_ready
    WHERE cp_ready.campaign_revision_id = cr.id
  )
  AND (
    cr.discovered_tiles IS NULL
    OR NOT EXISTS (
      SELECT 1
      FROM app.raw_extractions re
      JOIN app.campaign_pages cp ON cp.id = re.campaign_page_id
      WHERE cp.campaign_revision_id = cr.id
    )
  )
ORDER BY cr.created_at ASC, cr.id ASC;
COMMIT;
SQL
    )"
    while IFS=$'\t' read -r rev_id campaign_ref discovered_pages coverage_state; do
      [ -n "${rev_id:-}" ] || continue
      if [[ ! "$rev_id" =~ $UUID_REGEX ]]; then
        echo "[v2-extract-vps] unexpected revision UUID from postgres: $rev_id" >&2
        exit 1
      fi
      printf '  %s  ref=%s  pages=%s  state=%s\n' \
        "$rev_id" "${campaign_ref:-}" "${discovered_pages:-}" "${coverage_state:-}"
      TARGET_REVISIONS+=("$rev_id")
    done <<<"$raw_revs"
  fi

  if [ "${#TARGET_REVISIONS[@]}" -eq 0 ]; then
    echo "[v2-extract-vps] no pending revisions found for store '$STORE'; skipping Step 2"
  else
    echo "=== Step 2: run v2 $MODE (confirm_paid=$CONFIRM_PAID, revisions=${#TARGET_REVISIONS[@]}) ==="
    START_UTC="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    rev_idx=0
    for rev_id in "${TARGET_REVISIONS[@]}"; do
      rev_idx=$((rev_idx + 1))
      if [ "$CONFIRM_PAID" = "1" ]; then
        spent_so_far="$(
          sudo -u postgres psql -d rumaq -Atq -v ON_ERROR_STOP=1 --pset=pager=off \
            --set=start_utc="$START_UTC" <<'SQL'
BEGIN READ ONLY;
SELECT COALESCE(SUM(amount_usd), 0)::numeric(12, 6)
FROM app.cost_ledger
WHERE recorded_at >= :'start_utc'::timestamptz;
COMMIT;
SQL
        )"
        spent_so_far="$(printf '%s' "$spent_so_far" | tr -d '[:space:]')"
        if [[ ! "$spent_so_far" =~ ^[0-9]+([.][0-9]+)?$ ]]; then
          echo "[v2-extract-vps] unexpected app.cost_ledger sum '$spent_so_far'" >&2
          exit 1
        fi
        rem="$(LC_ALL=C awk -v max="$MAX_SPEND_USD" -v spent="$spent_so_far" 'BEGIN {
          rem = max - spent;
          if (rem <= 0) {
            printf "0.000000\n";
            exit 1;
          }
          printf "%.6f\n", rem;
        }')" || {
          echo "[v2-extract-vps] budget exhausted before revision $rev_id: spent=\$$spent_so_far >= max=\$$MAX_SPEND_USD" >&2
          exit 1
        }
      else
        rem="$MAX_SPEND_USD"
      fi

      rev_tail="${rev_id##*-}"
      cli_args=(
        "$MODE"
        "--revision-id=$rev_id"
        "--store=$STORE"
        "--state-dir=$STATE_DIR"
        "--max-calls=$MAX_CALLS"
        "--max-spend-usd=$rem"
        "--max-image-grounding-calls=$MAX_IMAGE_GROUNDING_CALLS"
      )
      if [ "$CONFIRM_PAID" = "1" ]; then
        cli_args+=("--confirm-paid")
      else
        cli_args+=("--dry-run")
      fi
      if [ "$SKIP_IMAGE_ENRICHMENT" = "1" ]; then
        cli_args+=("--skip-image-enrichment")
      fi
      if [ "$NO_AUTO_PUBLISH" = "1" ]; then
        cli_args+=("--no-auto-publish")
      fi
      if [ -n "$RUN_ID" ]; then
        cli_args+=("--run-id=$RUN_ID")
      fi
      if [ -n "$FREEZE_SLUG" ]; then
        cli_args+=("--freeze-dir=$V2_DISCOVERY_ROOT/$FREEZE_SLUG")
      fi

      echo "--- systemd-run: revision=$rev_id mode=$MODE confirm_paid=$CONFIRM_PAID remaining_budget_usd=\$$rem ---"
      sudo systemd-run \
        --wait \
        --pipe \
        --collect \
        --unit="rumaq-v2-${MODE}-${rev_idx}-${rev_tail}-$$" \
        -p User=rumaq-scraper \
        -p Group=rumaq-scraper \
        -p WorkingDirectory=/var/lib/rumaq-scraper \
        -p EnvironmentFile=/etc/rumaq/scraper.env \
        -p ReadWritePaths=/var/lib/rumaq-scraper \
        -p NoNewPrivileges=yes \
        -p PrivateTmp=yes \
        -p ProtectSystem=strict \
        -p ProtectHome=yes \
        -p "RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX" \
        -p UMask=0022 \
        /usr/bin/bun /srv/rumaq-scraper/dist/index.js "${cli_args[@]}" \
        </dev/null
    done
  fi
else
  echo "=== Step 1 & Step 2: skipped (--receipt-only) ==="
fi

echo "=== Step 3: read-only PostgreSQL receipt ==="
sudo -u postgres psql -d rumaq -v ON_ERROR_STOP=1 --pset=pager=off \
  --set=store_code="$STORE" <<'SQL'
BEGIN READ ONLY;

\echo '--- app.campaign_revisions ---'
SELECT cr.id, c.source_campaign_ref, cr.revision_no, cr.coverage_state,
       cr.discovered_pages, cr.discovered_tiles, cr.title, cr.valid_during,
       cr.version, cr.created_at
FROM app.campaign_revisions cr
JOIN app.campaigns c ON c.id = cr.campaign_id
JOIN app.store_sources ss ON ss.id = c.store_source_id
WHERE ss.store_code = :'store_code'
ORDER BY cr.created_at DESC
LIMIT 10;

\echo '--- latest 5 app.pipeline_runs (extract/reprocess) ---'
SELECT id, command_kind, status, config->>'storeCode' AS store_code,
       config->>'revisionId' AS revision_id, pipeline_release_ref,
       next_event_seq, created_at
FROM app.pipeline_runs
WHERE command_kind IN ('extract', 'reprocess')
  AND config->>'storeCode' = :'store_code'
ORDER BY created_at DESC
LIMIT 5;

\echo '--- app.raw_extractions status breakdown ---'
SELECT re.parse_status, count(*) AS count
FROM app.raw_extractions re
JOIN app.campaign_revisions cr ON cr.id = re.revision_id
JOIN app.campaigns c ON c.id = cr.campaign_id
JOIN app.store_sources ss ON ss.id = c.store_source_id
WHERE ss.store_code = :'store_code'
GROUP BY re.parse_status
ORDER BY re.parse_status;

\echo '--- app.source_tiles count ---'
SELECT count(*) AS total_tiles,
       count(*) FILTER (WHERE st.evidence_bbox IS NOT NULL) AS with_evidence_bbox
FROM app.source_tiles st
JOIN app.campaign_revisions cr ON cr.id = st.campaign_revision_id
JOIN app.campaigns c ON c.id = cr.campaign_id
JOIN app.store_sources ss ON ss.id = c.store_source_id
WHERE ss.store_code = :'store_code';

\echo '--- app.extraction_items by disposition ---'
SELECT ei.expected_disposition, ei.identity_disposition, count(*) AS count
FROM app.extraction_items ei
JOIN app.campaign_pages cp ON cp.id = ei.campaign_page_id
JOIN app.campaign_revisions cr ON cr.id = cp.campaign_revision_id
JOIN app.campaigns c ON c.id = cr.campaign_id
JOIN app.store_sources ss ON ss.id = c.store_source_id
WHERE ss.store_code = :'store_code'
GROUP BY ei.expected_disposition, ei.identity_disposition
ORDER BY ei.expected_disposition, ei.identity_disposition;

\echo '--- app.review_tasks grouped by (queue, state) ---'
SELECT queue, state, count(*) AS count
FROM app.review_tasks
GROUP BY queue, state
ORDER BY queue, state;

\echo '--- app.category_suggestions count ---'
SELECT count(*) AS total_count,
       count(*) FILTER (WHERE status = 'pending') AS pending_count,
       count(*) FILTER (WHERE low_confidence) AS low_confidence_count
FROM app.category_suggestions;

\echo '--- app.product_image_candidates count ---'
SELECT count(*) AS total_count,
       count(*) FILTER (WHERE status = 'pending') AS pending_count,
       count(*) FILTER (WHERE source = 'open_food_facts') AS open_food_facts_count,
       count(*) FILTER (WHERE source = 'gemini_search_grounding') AS gemini_grounding_count
FROM app.product_image_candidates;

\echo '--- app.cost_ledger total USD ---'
SELECT count(*) AS ledger_entries,
       COALESCE(SUM(amount_usd), 0)::numeric(12, 6) AS total_usd
FROM app.cost_ledger;

COMMIT;
SQL

if [ "$CONFIRM_PAID" = "0" ] || [ "$RECEIPT_ONLY" = "1" ]; then
  echo "paid_spend_usd=0"
fi
REMOTE

remote_args=(
  "$STORE"
  "$MODE"
  "$CONFIRM_PAID"
  "$MAX_CALLS"
  "$MAX_SPEND_USD"
  "$MAX_IMAGE_GROUNDING_CALLS"
  "$SKIP_IMAGE_ENRICHMENT"
  "$RECEIPT_ONLY"
  "$FREEZE_SLUG"
  "$RUN_ID"
  "$NO_AUTO_PUBLISH"
)
if [ "${#REVISION_IDS[@]}" -gt 0 ]; then
  remote_args+=("${REVISION_IDS[@]}")
fi

quoted_remote_args=""
for arg in "${remote_args[@]}"; do
  quoted_remote_args+=" '$arg'"
done

if [ "$PLAN_ONLY" = "1" ]; then
  if [ "${#REVISION_IDS[@]}" -gt 0 ]; then
    revs_display="$(IFS=,; printf '%s' "${REVISION_IDS[*]}")"
  else
    revs_display="auto-discover"
  fi
  if [ -n "$FREEZE_SLUG" ]; then
    freeze_display="/var/lib/rumaq-scraper/v2-discovery/$FREEZE_SLUG"
  else
    freeze_display="(unset)"
  fi
  if [ "$CONFIRM_PAID" = "1" ]; then
    paid_mode="confirm-paid"
  else
    paid_mode="dry-run"
  fi
  cat <<PLAN
[v2-extract-vps] plan-only (no SSH connection, zero VPS mutations):
  host:                      $HOST
  store:                     $STORE
  mode:                      $MODE
  paid_mode:                 $paid_mode
  receipt_only:              $RECEIPT_ONLY
  target_revisions:          $revs_display
  run_id:                    ${RUN_ID:-(unset)}
  freeze_dir:                $freeze_display
  max_calls:                 $MAX_CALLS
  max_spend_usd:             $MAX_SPEND_USD
  max_image_grounding_calls: $MAX_IMAGE_GROUNDING_CALLS
  skip_image_enrichment:     $SKIP_IMAGE_ENRICHMENT
  no_auto_publish:           $NO_AUTO_PUBLISH

SSH execution plan:
  ssh -t -- '$HOST' "printf '%s' '<base64(REMOTE_SCRIPT)>' | base64 -d | bash -s --${quoted_remote_args}"

Remote script (single-quoted literal, positional args \$1..):
---
${REMOTE_SCRIPT}---
PLAN
  exit 0
fi

command -v ssh >/dev/null 2>&1 || die 1 "ssh is required"
command -v base64 >/dev/null 2>&1 || die 1 "base64 is required"

encoded_remote="$(printf '%s' "$REMOTE_SCRIPT" | base64 | tr -d '\n')"
remote_cmd="printf '%s' '${encoded_remote}' | base64 -d | bash -s --${quoted_remote_args}"

ssh -t -- "$HOST" "$remote_cmd"
