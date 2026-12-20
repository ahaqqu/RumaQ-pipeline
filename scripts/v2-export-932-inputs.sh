#!/usr/bin/env bash
# scripts/v2-export-932-inputs.sh — 1-command read-only VPS export wrapper for
# RumaQ#932 Action AF1 (OD4=A Campaign A benchmark corpus) & Action AF2 (OD1=A
# product re-canonicalization input).
#
# Runs read-only PostgreSQL queries (`BEGIN READ ONLY; ... COMMIT;`) via
# `sudo -u postgres psql -d rumaq -XAtq` on the VPS, writes JSON + SHA256SUMS
# inside an ephemeral 0700 directory `/tmp/rumaq-932-export-<hex>`, pulls
# via rsync to a local staging dir, verifies SHA256SUMS and Valibot schemas
# locally via `validate-932-exports.ts`, atomically moves validated files to
# off-git destination paths, and cleans up both local and remote temp dirs.
#
# Never reads .env files or secrets, never mutates PostgreSQL, never calls LLMs
# (paid_spend_usd=0), and never publishes.
#
# Usage:
#   ./scripts/v2-export-932-inputs.sh [options]
#
# Options:
#   --store=<slug>           Store source slug (default: superindo-jabodetabek-palembang)
#   --revision-id=<uuid>     Target campaign revision UUID (repeatable; exports all revisions for --store if omitted)
#   --multi-size-limit=<n>   Max multi_size corpus items, integer 1..100 (default: 15)
#   --corpus-out=<path>      Off-git destination for canonicalizer-benchmark-corpus.json
#                            (default: ${RUMAQ_GOLD_FREEZE_DIR:-$HOME/.local/share/rumaq-gold/superindo-campaign-a}/canonicalizer-benchmark-corpus.json)
#   --products-out=<path>    Off-git destination for recanonicalize-products-input.json
#                            (default: ${RUMAQ_GOLD_FREEZE_DIR:-$HOME/.local/share/rumaq-gold/superindo-campaign-a}/recanonicalize-products-input.json)
#   --corpus-only            Export only canonicalizer-benchmark-corpus.json
#   --products-only          Export only recanonicalize-products-input.json
#   --plan-only              Validate flags and D4 off-git guards; print local + SSH plan without connecting
#   -h, --help               Show this help text and exit
#
# Env:
#   RUMAQ_VPS_HOST           SSH destination (host or user@host, default: rumaq-vps)
#   RUMAQ_GOLD_FREEZE_DIR    Default off-git base dir for corpus/products outputs
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

usage() {
  cat <<'USAGE'
Usage: scripts/v2-export-932-inputs.sh [options]

Read-only VPS export wrapper for RumaQ#932 Action AF1 (OD4=A benchmark corpus)
and Action AF2 (OD1=A product re-canonicalization input).

Options:
  --store=<slug>           Store slug matching ^[a-z0-9-]+$ (default: superindo-jabodetabek-palembang)
  --revision-id=<uuid>     Campaign revision UUID (repeatable; exports all revisions for --store if omitted)
  --multi-size-limit=<n>   Max multi_size corpus items 1..100 (default: 15)
  --corpus-out=<path>      Off-git output path for canonicalizer-benchmark-corpus.json
                           (default: ${RUMAQ_GOLD_FREEZE_DIR:-$HOME/.local/share/rumaq-gold/superindo-campaign-a}/canonicalizer-benchmark-corpus.json)
  --products-out=<path>    Off-git output path for recanonicalize-products-input.json
                           (default: ${RUMAQ_GOLD_FREEZE_DIR:-$HOME/.local/share/rumaq-gold/superindo-campaign-a}/recanonicalize-products-input.json)
  --corpus-only            Export only canonicalizer-benchmark-corpus.json
  --products-only          Export only recanonicalize-products-input.json
  --plan-only              Validate flags + D4 off-git guards and print local + SSH plan without connecting
  -h, --help               Print this help text and exit

Refused (exit 2):
  --publish / --publish=* and unknown flags are refused: export is read-only and never publishes.
  --corpus-only + --products-only, invalid store/UUID/limit/host, and any output path
  inside a git working tree or .git directory (D4 hygiene guard) are refused.
USAGE
}

die() {
  local code=$1
  shift
  printf '[v2-export-932-inputs] %s\n' "$*" >&2
  exit "$code"
}

resolve_path() {
  local target=$1
  if command -v realpath >/dev/null 2>&1 && realpath -m -- / >/dev/null 2>&1; then
    realpath -m -- "$target"
  elif command -v python3 >/dev/null 2>&1; then
    python3 -c 'import os, sys; print(os.path.realpath(sys.argv[1]))' "$target"
  else
    die 2 "cannot resolve path '$target': neither realpath -m nor python3 is available"
  fi
}

generate_export_id() {
  if [ -r /dev/urandom ] && command -v od >/dev/null 2>&1; then
    od -An -tx1 -N8 /dev/urandom | tr -d ' \n'
  elif command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 8 | tr -d ' \n'
  else
    die 2 "cannot generate EXPORT_ID: neither /dev/urandom+od nor openssl is available"
  fi
}

check_d4_off_git_file_path() {
  local label=$1 raw_path=$2
  [ -n "$raw_path" ] || die 2 "$label must not be empty"
  case "$raw_path" in
    *$'\n'* | *$'\r'*)
      die 2 "$label must not contain newline characters"
      ;;
  esac

  if [ -e "$raw_path" ] && [ -d "$raw_path" ]; then
    die 2 "$label '$raw_path' exists and is a directory"
  fi

  local resolved
  resolved="$(resolve_path "$raw_path")" ||
    die 2 "failed to resolve $label '$raw_path'"

  [ "$resolved" != "/" ] || die 2 "refusing $label=/ as export destination"

  if [ -e "$resolved" ] && [ -d "$resolved" ]; then
    die 2 "$label '$resolved' exists and is a directory"
  fi

  if [ "$(basename -- "$resolved")" = ".git" ]; then
    die 2 "D4 public-repo hygiene guard: refusing $label '$resolved' (.git target)"
  fi

  local raw_parent
  raw_parent="$(dirname -- "$raw_path")"
  if [ -d "$raw_parent" ]; then
    local raw_wt raw_git_dir
    raw_wt="$(git -C "$raw_parent" rev-parse --is-inside-work-tree 2>/dev/null || true)"
    raw_git_dir="$(git -C "$raw_parent" rev-parse --is-inside-git-dir 2>/dev/null || true)"
    if [ "$raw_wt" = "true" ] || [ "$raw_git_dir" = "true" ]; then
      die 2 "D4 public-repo hygiene guard: refusing $label '$raw_path' (inside git working tree at '$raw_parent')"
    fi
  fi

  local check_dir
  check_dir="$(dirname -- "$resolved")"
  while [ ! -e "$check_dir" ]; do
    local parent_dir
    parent_dir="$(dirname -- "$check_dir")"
    [ "$parent_dir" != "$check_dir" ] || break
    check_dir="$parent_dir"
  done

  [ -d "$check_dir" ] ||
    die 2 "nearest existing ancestor '$check_dir' of $label '$resolved' is not a directory"

  local inside_wt inside_git_dir
  inside_wt="$(git -C "$check_dir" rev-parse --is-inside-work-tree 2>/dev/null || true)"
  inside_git_dir="$(git -C "$check_dir" rev-parse --is-inside-git-dir 2>/dev/null || true)"
  if [ "$inside_wt" = "true" ] || [ "$inside_git_dir" = "true" ]; then
    die 2 "D4 public-repo hygiene guard: refusing $label '$resolved' (inside git working tree at '$check_dir')"
  fi

  printf '%s' "$resolved"
}

UUID_REGEX='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
DEFAULT_BASE_DIR="${RUMAQ_GOLD_FREEZE_DIR:-$HOME/.local/share/rumaq-gold/superindo-campaign-a}"

STORE="superindo-jabodetabek-palembang"
REVISION_IDS=()
MULTI_SIZE_LIMIT="15"
CORPUS_OUT="$DEFAULT_BASE_DIR/canonicalizer-benchmark-corpus.json"
PRODUCTS_OUT="$DEFAULT_BASE_DIR/recanonicalize-products-input.json"
CORPUS_ONLY=0
PRODUCTS_ONLY=0
PLAN_ONLY=0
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
    --multi-size-limit=*)
      MULTI_SIZE_LIMIT="${1#--multi-size-limit=}"
      ;;
    --corpus-out=*)
      CORPUS_OUT="${1#--corpus-out=}"
      ;;
    --products-out=*)
      PRODUCTS_OUT="${1#--products-out=}"
      ;;
    --corpus-only)
      CORPUS_ONLY=1
      ;;
    --products-only)
      PRODUCTS_ONLY=1
      ;;
    --plan-only)
      PLAN_ONLY=1
      ;;
    --publish | --publish=*)
      die 2 "refused: v2-export-932-inputs is read-only and never publishes (--publish is forbidden)"
      ;;
    *)
      die 2 "unknown flag or argument '$1' (see --help)"
      ;;
  esac
  shift
done

if [ "$CORPUS_ONLY" = "1" ] && [ "$PRODUCTS_ONLY" = "1" ]; then
  die 2 "cannot combine --corpus-only and --products-only"
fi

EXPORT_CORPUS=1
EXPORT_PRODUCTS=1
if [ "$CORPUS_ONLY" = "1" ]; then
  EXPORT_PRODUCTS=0
elif [ "$PRODUCTS_ONLY" = "1" ]; then
  EXPORT_CORPUS=0
fi

if [[ ! "$STORE" =~ ^[a-z0-9-]+$ ]]; then
  die 2 "invalid --store slug '$STORE' (expected ^[a-z0-9-]+$)"
fi

if [ "${#REVISION_IDS[@]}" -gt 0 ]; then
  for rev_id in "${REVISION_IDS[@]}"; do
    if [[ ! "$rev_id" =~ $UUID_REGEX ]]; then
      die 2 "invalid --revision-id UUID '$rev_id' (expected lowercase UUID)"
    fi
  done
fi

if [[ ! "$MULTI_SIZE_LIMIT" =~ ^[1-9][0-9]*$ ]] || [ "$MULTI_SIZE_LIMIT" -gt 100 ]; then
  die 2 "invalid --multi-size-limit '$MULTI_SIZE_LIMIT' (expected integer 1..100)"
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

command -v git >/dev/null 2>&1 || die 2 "git is required to enforce the D4 off-git guard"

RESOLVED_CORPUS_OUT=""
RESOLVED_PRODUCTS_OUT=""
if [ "$EXPORT_CORPUS" = "1" ]; then
  RESOLVED_CORPUS_OUT="$(check_d4_off_git_file_path "--corpus-out" "$CORPUS_OUT")"
fi
if [ "$EXPORT_PRODUCTS" = "1" ]; then
  RESOLVED_PRODUCTS_OUT="$(check_d4_off_git_file_path "--products-out" "$PRODUCTS_OUT")"
fi

EXPORT_ID="$(generate_export_id)"
if [[ ! "$EXPORT_ID" =~ ^[0-9a-f]{16}$ ]]; then
  die 2 "generated EXPORT_ID '$EXPORT_ID' failed ^[0-9a-f]{16}$ check"
fi
REMOTE_EXPORT_DIR="/tmp/rumaq-932-export-${EXPORT_ID}"

# Single-quoted remote literal: zero shell interpolation of user arguments.
# All validated values arrive strictly as positional parameters ($1..$5 + ${@:6})
# and are re-validated remotely before any sudo / psql command runs.
IFS= read -r -d '' REMOTE_SCRIPT <<'REMOTE' || true
set -euo pipefail

STORE="${1:?store required}"
EXPORT_ID="${2:?export_id required}"
MULTI_SIZE_LIMIT="${3:?multi_size_limit required}"
EXPORT_CORPUS="${4:?export_corpus required}"
EXPORT_PRODUCTS="${5:?export_products required}"
shift 5 || true
EXPLICIT_REVISIONS=("$@")

UUID_REGEX='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'

if [[ ! "$STORE" =~ ^[a-z0-9-]+$ ]]; then
  echo "[remote] invalid store slug: $STORE" >&2
  exit 2
fi
if [[ ! "$EXPORT_ID" =~ ^[0-9a-f]{16}$ ]]; then
  echo "[remote] invalid export_id: $EXPORT_ID" >&2
  exit 2
fi
if [[ ! "$MULTI_SIZE_LIMIT" =~ ^[1-9][0-9]*$ ]] || [ "$MULTI_SIZE_LIMIT" -gt 100 ]; then
  echo "[remote] invalid multi_size_limit: $MULTI_SIZE_LIMIT" >&2
  exit 2
fi
if [[ "$EXPORT_CORPUS" != "0" && "$EXPORT_CORPUS" != "1" ]]; then
  echo "[remote] invalid export_corpus flag: $EXPORT_CORPUS" >&2
  exit 2
fi
if [[ "$EXPORT_PRODUCTS" != "0" && "$EXPORT_PRODUCTS" != "1" ]]; then
  echo "[remote] invalid export_products flag: $EXPORT_PRODUCTS" >&2
  exit 2
fi
if [ "$EXPORT_CORPUS" = "0" ] && [ "$EXPORT_PRODUCTS" = "0" ]; then
  echo "[remote] at least one export target must be enabled" >&2
  exit 2
fi
for rev_id in "${EXPLICIT_REVISIONS[@]}"; do
  if [[ ! "$rev_id" =~ $UUID_REGEX ]]; then
    echo "[remote] invalid revision_id: $rev_id" >&2
    exit 2
  fi
done

REV_CSV=""
if [ "${#EXPLICIT_REVISIONS[@]}" -gt 0 ]; then
  REV_CSV="$(IFS=,; printf '%s' "${EXPLICIT_REVISIONS[*]}")"
fi

sudo -n true 2>/dev/null || {
  echo "--- sudo password required ---"
  sudo -v
}

REMOTE_EXPORT_DIR="/tmp/rumaq-932-export-${EXPORT_ID}"
if [ -e "$REMOTE_EXPORT_DIR" ] || [ -L "$REMOTE_EXPORT_DIR" ]; then
  echo "[remote] export dir already exists or is a symlink: $REMOTE_EXPORT_DIR" >&2
  exit 1
fi
(
  umask 077
  mkdir -m 0700 -- "$REMOTE_EXPORT_DIR"
)

GENERATED_FILES=()

if [ "$EXPORT_CORPUS" = "1" ]; then
  CORPUS_FILE="$REMOTE_EXPORT_DIR/canonicalizer-benchmark-corpus.json"
  sudo -u postgres psql -d rumaq -XAtq -v ON_ERROR_STOP=1 --pset=pager=off \
    --set=store_code="$STORE" \
    --set=rev_ids_csv="$REV_CSV" \
    --set=multi_size_limit="$MULTI_SIZE_LIMIT" <<'SQL' >"$CORPUS_FILE"
BEGIN READ ONLY;
WITH scoped_items AS (
  SELECT
    ei.id,
    ei.tile_no,
    ei.raw_name,
    ei.raw_brand,
    ei.size_raw,
    ei.size_value,
    ei.size_unit,
    ei.pack_label,
    ei.form,
    ei.variant,
    ei.shelf_price_idr,
    ei.member_price_idr,
    ei.identity_disposition,
    CASE
      WHEN jsonb_typeof(ei.payload_json->'promoConditions'->'promoLabels') = 'array'
      THEN ei.payload_json->'promoConditions'->'promoLabels'
      ELSE '[]'::jsonb
    END AS promo_labels,
    ei.payload_json->>'notes' AS notes,
    cs.suggested_slug AS baseline_slug,
    cs.confidence AS baseline_confidence,
    COALESCE(cs.low_confidence, false) AS is_low_confidence,
    COALESCE(
      ap.category_slug,
      mp.category_slug,
      CASE WHEN cs.status = 'accepted' THEN cs.suggested_slug ELSE NULL END
    ) AS expected_category_slug,
    encode(cp.evidence_sha256, 'hex') AS page_sha256_hex,
    CASE
      WHEN ea.mime_type IN ('image/jpeg', 'image/png', 'image/webp') THEN ea.mime_type
      ELSE NULL
    END AS page_mime_type,
    CASE
      WHEN bbox.ymin IS NOT NULL
        AND bbox.ymax IS NOT NULL
        AND bbox.xmin IS NOT NULL
        AND bbox.xmax IS NOT NULL
        AND bbox.ymin < bbox.ymax
        AND bbox.xmin < bbox.xmax
      THEN json_build_array(bbox.ymin, bbox.xmin, bbox.ymax, bbox.xmax)
      ELSE NULL
    END AS box2d,
    cr.created_at AS rev_created_at,
    cp.page_no
  FROM app.extraction_items ei
  JOIN app.campaign_pages cp ON cp.id = ei.campaign_page_id
  JOIN app.campaign_revisions cr ON cr.id = cp.campaign_revision_id
  JOIN app.campaigns c ON c.id = cr.campaign_id
  JOIN app.store_sources ss ON ss.id = c.store_source_id
  LEFT JOIN app.evidence_assets ea ON ea.sha256 = cp.evidence_sha256
  LEFT JOIN LATERAL (
    SELECT cs1.suggested_slug, cs1.confidence, cs1.low_confidence, cs1.status
    FROM app.category_suggestions cs1
    WHERE cs1.extraction_item_id = ei.id
      AND cs1.taxonomy_version = 'v0.4'
    ORDER BY cs1.created_at DESC, cs1.id DESC
    LIMIT 1
  ) cs ON true
  LEFT JOIN app.source_tiles st
    ON st.page_id = ei.campaign_page_id AND st.tile_no = ei.tile_no
  LEFT JOIN app.offers o
    ON o.source_tile_id = st.id AND o.source_line = 1
  LEFT JOIN app.offer_versions ov
    ON ov.offer_id = o.id AND ov.state = 'accepted'
  LEFT JOIN app.products ap
    ON ap.id = ov.product_id
  LEFT JOIN app.products mp
    ON mp.id = ei.matched_product_id
  CROSS JOIN LATERAL (
    SELECT
      CASE
        WHEN ei.evidence_bbox IS NOT NULL AND array_length(ei.evidence_bbox, 1) = 4
        THEN LEAST(1000, GREATEST(0, ROUND(ei.evidence_bbox[2]::numeric * 1000)::int))
        ELSE NULL
      END AS ymin,
      CASE
        WHEN ei.evidence_bbox IS NOT NULL AND array_length(ei.evidence_bbox, 1) = 4
        THEN LEAST(1000, GREATEST(0, ROUND(ei.evidence_bbox[1]::numeric * 1000)::int))
        ELSE NULL
      END AS xmin,
      CASE
        WHEN ei.evidence_bbox IS NOT NULL AND array_length(ei.evidence_bbox, 1) = 4
        THEN LEAST(1000, GREATEST(0, ROUND(ei.evidence_bbox[4]::numeric * 1000)::int))
        ELSE NULL
      END AS ymax,
      CASE
        WHEN ei.evidence_bbox IS NOT NULL AND array_length(ei.evidence_bbox, 1) = 4
        THEN LEAST(1000, GREATEST(0, ROUND(ei.evidence_bbox[3]::numeric * 1000)::int))
        ELSE NULL
      END AS xmax
  ) bbox
  WHERE ss.store_code = :'store_code'
    AND CASE
      WHEN NULLIF(:'rev_ids_csv', '') IS NULL THEN TRUE
      ELSE cr.id = ANY (string_to_array(:'rev_ids_csv', ',')::uuid[])
    END
),
low_conf_items AS (
  SELECT *, 'low_confidence'::text AS subset, 0 AS subset_rank
  FROM scoped_items
  WHERE is_low_confidence
),
multi_size_items AS (
  SELECT *, 'multi_size'::text AS subset, 1 AS subset_rank
  FROM scoped_items
  WHERE NOT is_low_confidence
  ORDER BY
    (identity_disposition = 'multi_variant_quarantine') DESC,
    ((raw_name || ' ' || COALESCE(size_raw, '')) ~* '(semua varian|all var|krp|pch|btl|twr|[0-9]+''?s[,/ ]|xxl|xl[0-9]|l[0-9]{2}|m[0-9]{2}|s[0-9]{2})') DESC,
    rev_created_at ASC,
    page_no ASC,
    tile_no ASC,
    id ASC
  LIMIT :'multi_size_limit'::int
),
selected_items AS (
  SELECT * FROM low_conf_items
  UNION ALL
  SELECT * FROM multi_size_items
)
SELECT json_build_object(
  'schemaVersion', 1,
  'items', COALESCE(
    json_agg(
      json_build_object(
        'id', si.id::text,
        'subset', si.subset,
        'tileNo', si.tile_no,
        'rawName', si.raw_name,
        'rawBrand', si.raw_brand,
        'sizeRaw', si.size_raw,
        'sizeValue', si.size_value::double precision,
        'sizeUnit', si.size_unit,
        'pack', si.pack_label,
        'form', si.form,
        'variant', si.variant,
        'shelfPriceIdr', si.shelf_price_idr,
        'memberPriceIdr', si.member_price_idr,
        'promoLabels', si.promo_labels,
        'notes', si.notes,
        'baselineSlug', si.baseline_slug,
        'baselineConfidence', si.baseline_confidence::double precision,
        'expectedCategorySlug', si.expected_category_slug,
        'expectedIsMultiSizeBundle', NULL::boolean,
        'expectedSplitCount', NULL::int,
        'pageSha256Hex', si.page_sha256_hex,
        'pageMimeType', si.page_mime_type,
        'box2d', si.box2d
      )
      ORDER BY si.subset_rank ASC, si.rev_created_at ASC, si.page_no ASC, si.tile_no ASC, si.id ASC
    ),
    '[]'::json
  )
)::text
FROM selected_items si;
COMMIT;
SQL
  [ -s "$CORPUS_FILE" ] || {
    echo "[remote] corpus export produced empty output" >&2
    exit 1
  }
  GENERATED_FILES+=("canonicalizer-benchmark-corpus.json")
fi

if [ "$EXPORT_PRODUCTS" = "1" ]; then
  PRODUCTS_FILE="$REMOTE_EXPORT_DIR/recanonicalize-products-input.json"
  sudo -u postgres psql -d rumaq -XAtq -v ON_ERROR_STOP=1 --pset=pager=off \
    --set=store_code="$STORE" \
    --set=rev_ids_csv="$REV_CSV" <<'SQL' >"$PRODUCTS_FILE"
BEGIN READ ONLY;
WITH scoped_products AS (
  SELECT DISTINCT
    p.id,
    p.version,
    p.brand,
    p.name,
    p.variant,
    p.size_value,
    p.size_unit,
    p.pack_count,
    p.size_label,
    p.pack_label,
    p.form,
    p.created_at
  FROM app.products p
  JOIN app.offer_versions ov ON ov.product_id = p.id
  JOIN app.campaign_revisions cr ON cr.id = ov.campaign_revision_id
  JOIN app.campaigns c ON c.id = cr.campaign_id
  JOIN app.store_sources ss ON ss.id = c.store_source_id
  WHERE ss.store_code = :'store_code'
    AND CASE
      WHEN NULLIF(:'rev_ids_csv', '') IS NULL THEN TRUE
      ELSE cr.id = ANY (string_to_array(:'rev_ids_csv', ',')::uuid[])
    END
)
SELECT json_build_object(
  'schemaVersion', 1,
  'products', COALESCE(
    json_agg(
      json_build_object(
        'productId', sp.id::text,
        'version', sp.version,
        'brand', sp.brand,
        'name', sp.name,
        'variant', sp.variant,
        'sizeValue', sp.size_value::double precision,
        'sizeUnit', sp.size_unit,
        'packCount', sp.pack_count,
        'sizeLabel', sp.size_label,
        'packLabel', sp.pack_label,
        'form', sp.form
      )
      ORDER BY sp.created_at ASC, sp.id ASC
    ),
    '[]'::json
  )
)::text
FROM scoped_products sp;
COMMIT;
SQL
  [ -s "$PRODUCTS_FILE" ] || {
    echo "[remote] products export produced empty output" >&2
    exit 1
  }
  GENERATED_FILES+=("recanonicalize-products-input.json")
fi

(
  cd -- "$REMOTE_EXPORT_DIR"
  sha256sum "${GENERATED_FILES[@]}" >SHA256SUMS
)

echo "paid_spend_usd=0"
REMOTE

remote_args=(
  "$STORE"
  "$EXPORT_ID"
  "$MULTI_SIZE_LIMIT"
  "$EXPORT_CORPUS"
  "$EXPORT_PRODUCTS"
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
    revs_display="all-revisions"
  fi
  cat <<PLAN
[v2-export-932-inputs] plan-only (no SSH connection, zero VPS mutations, paid_spend_usd=0):
  host:              $HOST
  store:             $STORE
  revisions:         $revs_display
  multi_size_limit:  $MULTI_SIZE_LIMIT
  export_corpus:     $EXPORT_CORPUS
  export_products:   $EXPORT_PRODUCTS
  corpus_out:        ${RESOLVED_CORPUS_OUT:-(skipped)}
  products_out:      ${RESOLVED_PRODUCTS_OUT:-(skipped)}
  remote_export_dir: $REMOTE_EXPORT_DIR
  d4_git_guard:      pass
  cost_invariant:    ocr_calls_used=0 paid_spend_usd=0

SSH execution plan:
  ssh -t -- '$HOST' "printf '%s' '<base64(REMOTE_SCRIPT)>' | base64 -d | bash -s --${quoted_remote_args}"

Remote script (single-quoted literal, positional args \$1..):
---
${REMOTE_SCRIPT}---

Local pull, verify & atomic move plan:
  rsync -az -- '${HOST}:${REMOTE_EXPORT_DIR}/' '<STAGING_DIR>/'
  (cd -- '<STAGING_DIR>' && sha256sum -c SHA256SUMS)
  bun '$ROOT_DIR/groceries/scraper/src/pilot/validate-932-exports.ts' ${RESOLVED_CORPUS_OUT:+--corpus=<STAGING_DIR>/canonicalizer-benchmark-corpus.json} ${RESOLVED_PRODUCTS_OUT:+--products=<STAGING_DIR>/recanonicalize-products-input.json}
  atomic mv -f -> destination path(s)
PLAN
  exit 0
fi

command -v ssh >/dev/null 2>&1 || die 1 "ssh is required"
command -v base64 >/dev/null 2>&1 || die 1 "base64 is required"
command -v rsync >/dev/null 2>&1 || die 1 "rsync is required"
command -v bun >/dev/null 2>&1 || die 1 "bun is required"

STAGING_DIR=""
REMOTE_CLEANUP_ARMED=0
cleanup() {
  if [ -n "${STAGING_DIR:-}" ]; then
    rm -rf -- "$STAGING_DIR"
  fi
  if [ "${REMOTE_CLEANUP_ARMED:-0}" = "1" ] && [[ "${EXPORT_ID:-}" =~ ^[0-9a-f]{16}$ ]]; then
    ssh -o BatchMode=yes -o ConnectTimeout=5 -- "$HOST" "rm -rf -- '/tmp/rumaq-932-export-${EXPORT_ID}'" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

STAGING_DIR="$(mktemp -d "${TMPDIR:-/tmp}/rumaq-932-export-stage-XXXXXX")"

encoded_remote="$(printf '%s' "$REMOTE_SCRIPT" | base64 | tr -d '\n')"
remote_cmd="printf '%s' '${encoded_remote}' | base64 -d | bash -s --${quoted_remote_args}"

REMOTE_CLEANUP_ARMED=1
ssh -t -- "$HOST" "$remote_cmd"

echo "=== Pulling & verifying staged exports ==="
rsync -az -- "${HOST}:${REMOTE_EXPORT_DIR}/" "${STAGING_DIR}/"

(
  cd -- "$STAGING_DIR"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum -c SHA256SUMS
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 -c SHA256SUMS
  else
    echo "[v2-export-932-inputs] neither sha256sum nor shasum found" >&2
    exit 1
  fi
)

validate_args=()
if [ "$EXPORT_CORPUS" = "1" ]; then
  [ -f "$STAGING_DIR/canonicalizer-benchmark-corpus.json" ] && [ ! -L "$STAGING_DIR/canonicalizer-benchmark-corpus.json" ] ||
    die 1 "missing or symlinked staged canonicalizer-benchmark-corpus.json"
  validate_args+=("--corpus=$STAGING_DIR/canonicalizer-benchmark-corpus.json")
fi
if [ "$EXPORT_PRODUCTS" = "1" ]; then
  [ -f "$STAGING_DIR/recanonicalize-products-input.json" ] && [ ! -L "$STAGING_DIR/recanonicalize-products-input.json" ] ||
    die 1 "missing or symlinked staged recanonicalize-products-input.json"
  validate_args+=("--products=$STAGING_DIR/recanonicalize-products-input.json")
fi

bun "$ROOT_DIR/groceries/scraper/src/pilot/validate-932-exports.ts" "${validate_args[@]}"

atomic_install() {
  local src_file=$1 dst_file=$2
  local dst_dir tmp_dst
  dst_dir="$(dirname -- "$dst_file")"
  mkdir -p -- "$dst_dir"
  tmp_dst="$(mktemp "$dst_dir/.tmp.932-export.XXXXXX")"
  if ! cp -- "$src_file" "$tmp_dst"; then
    rm -f -- "$tmp_dst"
    return 1
  fi
  chmod 0644 "$tmp_dst"
  mv -f -- "$tmp_dst" "$dst_file"
}

if [ "$EXPORT_CORPUS" = "1" ]; then
  atomic_install "$STAGING_DIR/canonicalizer-benchmark-corpus.json" "$RESOLVED_CORPUS_OUT"
  printf 'corpus_out:   %s\n' "$RESOLVED_CORPUS_OUT"
fi
if [ "$EXPORT_PRODUCTS" = "1" ]; then
  atomic_install "$STAGING_DIR/recanonicalize-products-input.json" "$RESOLVED_PRODUCTS_OUT"
  printf 'products_out: %s\n' "$RESOLVED_PRODUCTS_OUT"
fi

echo ""
echo "Ready-to-run next commands:"
if [ "$EXPORT_CORPUS" = "1" ]; then
  printf '  AF1 (dry-run): ./scripts/v2-canonicalizer-benchmark.sh --corpus=%q --dry-run\n' "$RESOLVED_CORPUS_OUT"
fi
if [ "$EXPORT_PRODUCTS" = "1" ]; then
  printf '  AF2 (dry-run): ./scripts/v2-recanonicalize-products.sh --plan --input=%q\n' "$RESOLVED_PRODUCTS_OUT"
fi
echo "ocr_calls_used=0 paid_spend_usd=0"
