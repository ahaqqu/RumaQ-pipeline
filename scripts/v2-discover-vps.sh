#!/usr/bin/env bash
# scripts/v2-discover-vps.sh — Phase 4 Superindo v2 discovery wrapper on the VPS
# (ahaqqu/RumaQ-pipeline#235, parent ahaqqu/RumaQ#765).
#
# Runs a single free Superindo v2 discovery pass on the VPS (zero OCR/LLM, zero
# v1 publish), proves deterministic zero-network offline replay on the frozen
# bundle, prints a read-only PostgreSQL + R2 pin receipt, pulls the frozen
# archive to an off-git local directory, and verifies SHA256SUMS locally.
#
# Never reads, prints, or exposes /etc/rumaq/scraper.env, /etc/rumaq-app/web-api.env,
# or any secret env vars.
#
# Usage:
#   ./scripts/v2-discover-vps.sh [options]
#
# Options:
#   --store=<slug>      Store source slug (default: superindo-jabodetabek-palembang)
#   --campaign=<slug>   Campaign freeze dir slug (default: campaign-a)
#   --local-dir=<dir>   Local off-git destination (default: ${RUMAQ_GOLD_LOCAL_DIR:-$HOME/.local/share/rumaq-gold/superindo-<campaign>})
#   --skip-capture      Skip live capture; only run replay proof, PG receipt, and local pull + verify
#   --dry-run           Validate flags & D4 hygiene and print the SSH + local plan without connecting
#   -h, --help          Show this help text and exit
#
# Env:
#   RUMAQ_VPS_HOST         SSH destination (host or user@host, default: rumaq-vps)
#   RUMAQ_GOLD_LOCAL_DIR   Default off-git local directory override
set -euo pipefail

usage() {
  cat <<'USAGE'
Usage: scripts/v2-discover-vps.sh [options]

Phase 4 Superindo v2 discovery wrapper on the VPS (zero OCR/LLM, zero publish).

Options:
  --store=<slug>      Store slug matching ^[a-z0-9-]+$ (default: superindo-jabodetabek-palembang)
  --campaign=<slug>   Campaign slug matching ^[a-z0-9-]+$ (default: campaign-a)
  --local-dir=<dir>   Off-git local archive dir (default: ${RUMAQ_GOLD_LOCAL_DIR:-$HOME/.local/share/rumaq-gold/superindo-<campaign>})
  --skip-capture      Skip Step 1 live capture; run replay proof, PG receipt, and local pull + verify
  --dry-run           Validate flags and D4 off-git guard; print the SSH + local plan without connecting
  -h, --help          Print this help and exit

Refused:
  --publish / --publish=* and unknown flags are refused (exit 2): Phase 4 discover
  never publishes or runs OCR/LLM.
  Any --local-dir inside a git working tree (existing or non-existent subdir) is
  refused (exit 2) by the D4 public-repo hygiene guard.
USAGE
}

die() {
  local code=$1
  shift
  printf '[v2-discover-vps] %s\n' "$*" >&2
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

STORE="superindo-jabodetabek-palembang"
CAMPAIGN="campaign-a"
LOCAL_DIR=""
LOCAL_DIR_SET=false
SKIP_CAPTURE=0
DRY_RUN=0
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
    --campaign=*)
      CAMPAIGN="${1#--campaign=}"
      ;;
    --local-dir=*)
      LOCAL_DIR="${1#--local-dir=}"
      LOCAL_DIR_SET=true
      ;;
    --skip-capture)
      SKIP_CAPTURE=1
      ;;
    --dry-run)
      DRY_RUN=1
      ;;
    --publish | --publish=*)
      die 2 "refused: Phase 4 discover never publishes or runs OCR/LLM (--publish is forbidden)"
      ;;
    *)
      die 2 "unknown flag or argument '$1' (Phase 4 discover never publishes or runs OCR/LLM; see --help)"
      ;;
  esac
  shift
done

if [ "$LOCAL_DIR_SET" = false ]; then
  LOCAL_DIR="${RUMAQ_GOLD_LOCAL_DIR:-$HOME/.local/share/rumaq-gold/superindo-$CAMPAIGN}"
fi

if [[ ! "$STORE" =~ ^[a-z0-9-]+$ ]]; then
  die 2 "invalid --store slug '$STORE' (expected ^[a-z0-9-]+$)"
fi

if [[ ! "$CAMPAIGN" =~ ^[a-z0-9-]+$ ]]; then
  die 2 "invalid --campaign slug '$CAMPAIGN' (expected ^[a-z0-9-]+$)"
fi

HOST_PART='[A-Za-z0-9]([A-Za-z0-9._-]*[A-Za-z0-9])?'
if [[ ! "$HOST" =~ ^($HOST_PART@)?$HOST_PART$ ]]; then
  die 2 "invalid RUMAQ_VPS_HOST '$HOST' (expected host or user@host)"
fi

[ -n "$LOCAL_DIR" ] || die 2 "--local-dir must not be empty"
case "$LOCAL_DIR" in
  *$'\n'* | *$'\r'*)
    die 2 "--local-dir must not contain newline characters"
    ;;
esac

# --- D4 public-repo hygiene guard (fail closed) -------------------------------
command -v git >/dev/null 2>&1 || die 2 "git is required to enforce the D4 off-git guard"

RESOLVED_LOCAL_DIR="$(resolve_path "$LOCAL_DIR")" ||
  die 2 "failed to resolve --local-dir '$LOCAL_DIR'"

[ "$RESOLVED_LOCAL_DIR" != "/" ] || die 2 "refusing --local-dir=/ as archive destination"

if [ -e "$RESOLVED_LOCAL_DIR" ] && [ ! -d "$RESOLVED_LOCAL_DIR" ]; then
  die 2 "--local-dir '$RESOLVED_LOCAL_DIR' exists and is not a directory"
fi

check_dir="$RESOLVED_LOCAL_DIR"
while [ ! -e "$check_dir" ]; do
  parent_dir="$(dirname -- "$check_dir")"
  [ "$parent_dir" != "$check_dir" ] || break
  check_dir="$parent_dir"
done

[ -d "$check_dir" ] ||
  die 2 "nearest existing ancestor '$check_dir' of '$RESOLVED_LOCAL_DIR' is not a directory"

inside_wt="$(git -C "$check_dir" rev-parse --is-inside-work-tree 2>/dev/null || true)"
inside_git_dir="$(git -C "$check_dir" rev-parse --is-inside-git-dir 2>/dev/null || true)"
if [ "$inside_wt" = "true" ] || [ "$inside_git_dir" = "true" ]; then
  die 2 "D4 public-repo hygiene guard: refusing --local-dir '$RESOLVED_LOCAL_DIR' (inside git working tree at '$check_dir')"
fi

# --- rsync --delete safety guard (fail closed) -------------------------------
if [ -d "$RESOLVED_LOCAL_DIR" ] && [ -n "$(ls -A -- "$RESOLVED_LOCAL_DIR")" ]; then
  if [ ! -f "$RESOLVED_LOCAL_DIR/bundle.json" ] || [ ! -f "$RESOLVED_LOCAL_DIR/SHA256SUMS" ]; then
    die 2 "refusing non-empty --local-dir '$RESOLVED_LOCAL_DIR' without bundle.json and SHA256SUMS (would risk wiping unrelated files)"
  fi
fi

REMOTE_FREEZE_DIR="/var/lib/rumaq-scraper/v2-discovery/$CAMPAIGN"

# Single-quoted remote literal: zero shell interpolation of user arguments.
# User-validated values ($STORE, $CAMPAIGN, $SKIP_CAPTURE) arrive only as
# positional parameters ($1, $2, $3) and are re-validated remotely.
IFS= read -r -d '' REMOTE_SCRIPT <<'REMOTE' || true
set -euo pipefail

STORE="${1:?store required}"
CAMPAIGN="${2:?campaign required}"
SKIP_CAPTURE="${3:?skip_capture required}"

if [[ ! "$STORE" =~ ^[a-z0-9-]+$ ]]; then
  echo "[remote] invalid store slug: $STORE" >&2
  exit 2
fi
if [[ ! "$CAMPAIGN" =~ ^[a-z0-9-]+$ ]]; then
  echo "[remote] invalid campaign slug: $CAMPAIGN" >&2
  exit 2
fi
if [[ "$SKIP_CAPTURE" != "0" && "$SKIP_CAPTURE" != "1" ]]; then
  echo "[remote] invalid skip_capture flag: $SKIP_CAPTURE" >&2
  exit 2
fi

STATE_DIR="/var/lib/rumaq-scraper"
V2_DISCOVERY_ROOT="$STATE_DIR/v2-discovery"
FREEZE_DIR="$V2_DISCOVERY_ROOT/$CAMPAIGN"

# Wait until sudo prompts cleanly on /dev/tty before running Step 1 or Step 3.
sudo -n true 2>/dev/null || {
  echo "--- sudo password required ---"
  sudo -v
}

if [ "$SKIP_CAPTURE" = "0" ]; then
  echo "=== Step 1: live v2 discover capture ($STORE -> $FREEZE_DIR) ==="
  sudo -u rumaq-scraper install -d -m 0755 "$V2_DISCOVERY_ROOT"
  # Clean an existing freeze dir first: replay.ts rejects any leftover
  # html/ or pages/ files that are not listed in the new SHA256SUMS.
  if [ -e "$FREEZE_DIR" ] || [ -L "$FREEZE_DIR" ]; then
    echo "[v2-discover-vps] removing prior freeze dir $FREEZE_DIR for clean SHA256SUMS"
    sudo -u rumaq-scraper rm -rf -- "$FREEZE_DIR"
  fi
  sudo systemd-run \
    --wait \
    --pipe \
    --collect \
    --unit="rumaq-v2-discover-${CAMPAIGN}-$$" \
    -p User=rumaq-scraper \
    -p Group=rumaq-scraper \
    -p WorkingDirectory="$STATE_DIR" \
    -p EnvironmentFile=/etc/rumaq/scraper.env \
    -p Environment=PLAYWRIGHT_BROWSERS_PATH=/srv/rumaq-scraper/browsers \
    -p ReadWritePaths="$STATE_DIR" \
    -p NoNewPrivileges=yes \
    -p PrivateTmp=yes \
    -p ProtectSystem=strict \
    -p ProtectHome=yes \
    -p "RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX" \
    -p UMask=0022 \
    /usr/bin/bun /srv/rumaq-scraper/dist/index.js discover \
      --store="$STORE" \
      --state-dir="$STATE_DIR" \
      --freeze-dir="$FREEZE_DIR" \
    </dev/null
else
  echo "=== Step 1: skipped (--skip-capture) ==="
fi

echo "=== Step 2: deterministic zero-network replay proof ($FREEZE_DIR) ==="
REPLAY_TMP="$(mktemp -d "${TMPDIR:-/tmp}/rumaq-v2-replay.XXXXXX")"
trap 'rm -rf -- "$REPLAY_TMP"' EXIT
env -u OPEN_ROUTER_KEY -u RUMAQ_PUBLISH -u RUMAQ_V2_INGEST_TOKEN \
  /usr/bin/bun /srv/rumaq-scraper/dist/index.js discover \
    --replay="$FREEZE_DIR" \
    --offline \
    --state-dir="$REPLAY_TMP" \
  </dev/null

echo "=== Step 3: read-only PostgreSQL + R2 pin receipt ==="
sudo -u postgres psql -d rumaq -v ON_ERROR_STOP=1 --pset=pager=off \
  --set=store_code="$STORE" <<'SQL'
BEGIN READ ONLY;

\echo '--- app.store_sources ---'
SELECT id, store_code, plugin_slug, run_mode, public_visibility, certification_state, version, created_at
FROM app.store_sources
WHERE store_code = :'store_code';

\echo '--- latest 3 app.pipeline_runs ---'
SELECT id, command_kind, status, config->>'storeCode' AS store_code, pipeline_release_ref, next_event_seq, created_at
FROM app.pipeline_runs
WHERE config->>'storeCode' = :'store_code'
ORDER BY created_at DESC
LIMIT 3;

\echo '--- app.campaigns ---'
SELECT c.id, c.store_source_id, c.source_campaign_ref, c.created_at
FROM app.campaigns c
JOIN app.store_sources ss ON ss.id = c.store_source_id
WHERE ss.store_code = :'store_code'
ORDER BY c.created_at DESC
LIMIT 10;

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

\echo '--- app.campaign_pages count ---'
SELECT count(*) AS campaign_pages_count
FROM app.campaign_pages cp
JOIN app.campaign_revisions cr ON cr.id = cp.campaign_revision_id
JOIN app.campaigns c ON c.id = cr.campaign_id
JOIN app.store_sources ss ON ss.id = c.store_source_id
WHERE ss.store_code = :'store_code';

\echo '--- app.evidence_assets ---'
SELECT DISTINCT encode(ea.sha256, 'hex') AS sha256, ea.mime_type, ea.size_bytes, ea.kind, ea.visibility
FROM app.evidence_assets ea
JOIN app.campaign_pages cp ON cp.evidence_sha256 = ea.sha256
JOIN app.campaign_revisions cr ON cr.id = cp.campaign_revision_id
JOIN app.campaigns c ON c.id = cr.campaign_id
JOIN app.store_sources ss ON ss.id = c.store_source_id
WHERE ss.store_code = :'store_code'
ORDER BY sha256;

\echo '--- app.evidence_pins count ---'
SELECT count(*) AS evidence_pins_count
FROM app.evidence_pins ep
JOIN app.campaign_pages cp ON ep.owner_type = 'campaign_page' AND ep.owner_id = cp.id
JOIN app.campaign_revisions cr ON cr.id = cp.campaign_revision_id
JOIN app.campaigns c ON c.id = cr.campaign_id
JOIN app.store_sources ss ON ss.id = c.store_source_id
WHERE ss.store_code = :'store_code';

COMMIT;
SQL

echo "ocr_calls_used=0 paid_spend_usd=0"
REMOTE

if [ "$DRY_RUN" = "1" ]; then
  cat <<PLAN
[v2-discover-vps] dry-run plan (no SSH connection, zero VPS mutations):
  host:              $HOST
  store:             $STORE
  campaign:          $CAMPAIGN
  skip_capture:      $SKIP_CAPTURE
  remote_freeze_dir: $REMOTE_FREEZE_DIR
  local_dir:         $RESOLVED_LOCAL_DIR
  d4_git_guard:      pass (ancestor '$check_dir' is outside any git working tree)
  cost_invariant:    ocr_calls_used=0 paid_spend_usd=0

SSH execution plan:
  ssh -t -- '$HOST' "printf '%s' '<base64(REMOTE_SCRIPT)>' | base64 -d | bash -s -- '$STORE' '$CAMPAIGN' '$SKIP_CAPTURE'"

Remote script (single-quoted literal, positional args \$1='$STORE' \$2='$CAMPAIGN' \$3='$SKIP_CAPTURE'):
---
${REMOTE_SCRIPT}---

Local Step 4 plan:
  mkdir -p -- '$RESOLVED_LOCAL_DIR' && chmod 0755 -- '$RESOLVED_LOCAL_DIR'
  rsync -az --delete -- '${HOST}:${REMOTE_FREEZE_DIR}/' '${RESOLVED_LOCAL_DIR}/'
  (cd -- '$RESOLVED_LOCAL_DIR' && sha256sum -c SHA256SUMS)
  print: $RESOLVED_LOCAL_DIR/manifest.json and $RESOLVED_LOCAL_DIR/pages/
PLAN
  exit 0
fi

command -v ssh >/dev/null 2>&1 || die 1 "ssh is required"
command -v base64 >/dev/null 2>&1 || die 1 "base64 is required"
command -v rsync >/dev/null 2>&1 || die 1 "rsync is required"

encoded_remote="$(printf '%s' "$REMOTE_SCRIPT" | base64 | tr -d '\n')"
remote_cmd="printf '%s' '${encoded_remote}' | base64 -d | bash -s -- '$STORE' '$CAMPAIGN' '$SKIP_CAPTURE'"

ssh -t -- "$HOST" "$remote_cmd"

echo "=== Step 4: off-git archive pull & local SHA256SUMS proof ==="
mkdir -p -- "$RESOLVED_LOCAL_DIR"
chmod 0755 -- "$RESOLVED_LOCAL_DIR"
rsync -az --delete -- "${HOST}:${REMOTE_FREEZE_DIR}/" "${RESOLVED_LOCAL_DIR}/"

(
  cd -- "$RESOLVED_LOCAL_DIR"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum -c SHA256SUMS
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 -c SHA256SUMS
  else
    echo "[v2-discover-vps] neither sha256sum nor shasum found" >&2
    exit 1
  fi
)

printf 'manifest: %s/manifest.json\n' "$RESOLVED_LOCAL_DIR"
printf 'pages:    %s/pages/\n' "$RESOLVED_LOCAL_DIR"
echo "ocr_calls_used=0 paid_spend_usd=0"
