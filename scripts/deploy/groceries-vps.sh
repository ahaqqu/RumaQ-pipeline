#!/usr/bin/env bash
# ============================================================
# scripts/deploy/groceries-vps.sh — ship the groceries scraper through
# the box's shared deploy contract
# ============================================================
# Invoked by scripts/deploy.sh (`./scripts/deploy.sh groceries vps`) for
# commit-based deploys from CI and manual operator runs. Four stages, first
# failure aborts:
#
#   1. build    self-contained Bun bundles with playwright-core external — it
#               spawns its driver from its own package dir, so the real
#               package ships beside the bundles instead of inside them:
#               dist/index.js (the scraper CLI) and dist/agent.js (the
#               Scrape Now agent), plus node_modules/playwright-core and
#               pdfjs-dist's worker as dist/pdf.worker.min.mjs (pdfjs's Node
#               fake-worker default imports './pdf.worker.mjs' relative to
#               the BUNDLE file, where it does not exist — the #209
#               first-night lotte failure). A smoke bundle of the PDF-text
#               extraction path then runs against a generated PDF with the
#               stage's own worker and the deploy fails when no rows come
#               out: a bundle that builds cleanly is not one that extracts.
#   2. package  tar the stage's CONTENTS at the archive root and verify the
#               archive locally: required entries, regular files/directories
#               only, no browsers/, within the contract's size caps
#   3. ship     upload to /srv/vps-incoming/rumaq.tar.gz as rumaq-deploy, then
#               run `sudo -n /usr/local/sbin/vps-deploy rumaq`. The helper
#               verifies the artifact, swaps the tree, carries browsers/
#               (Chromium revision state) across the swap, restarts the Scrape
#               Now agent and health-checks with rumaq-scraper-selfcheck.service
#   4. doctor   run the shared box sweep (`bash /srv/vps-ops/doctor.sh`) as
#               rumaq-deploy after the swap; a missing or failing sweep fails
#               the deploy, so a green deploy cannot hide a broken nginx config,
#               a failed unit or a filling disk
#
# The host side — units, timer, sudoers grant, deploy contract, root-only env
# files — lives in ahaqqu/vps rumaq/ and is installed by that repo's root
# applier. This script writes no unit, env, timer, nginx or sudoers file, and
# never enables or disables the nightly timer (live production, managed there).
#
# Configuration:
#   RUMAQ_VPS_HOST  required to deploy — the box (or an ~/.ssh/config alias)
#   RUMAQ_VPS_USER  default rumaq-deploy — the only identity granted
#                   `vps-deploy rumaq`
#
# No secret flows through this script: the box's env file is root-only and read
# by systemd, never by the deploy.
# ============================================================

# Sourced by scripts/test/vps-deploy.sh for run_doctor/ship. Sourcing must leave
# the caller's shell options and variables alone: no top-level `set`, no
# top-level assignments (the caps in artifact.sh are the only exception). The
# direct-execution branch at the bottom starts the real run.
usage() {
  # The header is every leading comment line after the shebang; deriving it
  # keeps --help from printing code or cutting the block when lines move.
  awk 'NR == 1 { next } /^#/ { sub(/^# ?/, ""); print; next } { exit }' "$0"
}

log() { printf 'deploy/groceries-vps: %s\n' "$*"; }
die() { printf 'deploy/groceries-vps: %s\n' "$*" >&2; exit 1; }

cleanup() {
  [ -z "${WORKDIR:-}" ] || rm -rf "$WORKDIR"
}

# shellcheck source=scripts/deploy/artifact.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/artifact.sh"

# The deploy identity's only SSH options: never prompt, and accept a first-use
# host key (CI has no known_hosts entry). Both stages use the same options.
ssh_deploy() {
  ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new "$@"
}

# run_doctor — the shared box sweep every deploy ends with (ahaqqu/vps
# ops/doctor.sh). Read-only, unprivileged, and the reason the grant carries
# `nginx -t` / `certbot certificates`. It runs after vps-deploy returns, so it
# checks the post-swap box. A missing or failing sweep fails the deploy: a green
# deploy on a broken box is not a deploy.
run_doctor() {
  local target="$1" status=0
  log "running the shared box sweep: bash /srv/vps-ops/doctor.sh"
  ssh_deploy "$target" 'bash /srv/vps-ops/doctor.sh' || status=$?
  case "$status" in
    0) return 0 ;;
    127)
      die "the shared doctor gate is missing on ${target} (/srv/vps-ops/doctor.sh) — install it with the ahaqqu/vps applier, then redeploy"
      ;;
    *)
      die "the shared doctor gate failed on ${target} (exit ${status}) — fix the box before redeploying; this deploy is not done"
      ;;
  esac
}

build_artifact() {
  local root_dir="$1" stage="$2" artifact="$3"
  local scraper_dir="$root_dir/groceries/scraper"
  command -v bun >/dev/null 2>&1 || die "bun is required to build the scraper"
  # Build provenance (RumaQ-pipeline issue #8): bake the source commit into
  # the bundle so every nightly run announces what it is running. A stale or
  # wrong-repo artifact — the 2026-11-03 nightly shipped RumaQ's pre-#2
  # scraper/ because the "fix deploy" was run from the wrong checkout — is
  # then visible in the run's own first log lines ([pipeline] commit …)
  # instead of surfacing as an unexplained 413. Unset (dev/test) reads as
  # 'unknown'; -dirty flags a tree with uncommitted changes. Visibility only:
  # a dirty-tree deploy is never refused here.
  local commit
  commit="$(git -C "$root_dir" rev-parse --short=12 HEAD 2>/dev/null || true)"
  if [ -z "$commit" ]; then
    commit="unknown"
  elif [ -n "$(git -C "$root_dir" status --porcelain 2>/dev/null | head -n 1)" ]; then
    commit="${commit}-dirty"
  fi
  log "building from commit ${commit}"
  local build_args=(--define "process.env.RUMAQ_BUILD_COMMIT=\"${commit}\"")
  bun install --frozen-lockfile --cwd "$root_dir"
  mkdir -p "$stage/dist" "$stage/node_modules"
  bun build "$scraper_dir/src/main.ts" \
    --target=bun \
    --external playwright-core \
    "${build_args[@]}" \
    --outfile "$stage/dist/index.js"
  # The Scrape Now agent ships beside the CLI — same tree, same node_modules;
  # it imports no playwright, nothing to mark external.
  bun build "$scraper_dir/src/agent.ts" \
    --target=bun \
    --outfile "$stage/dist/agent.js"
  # A deploy that ships an empty stage would pass the upload and fail at 06:00
  # WIB (or leave the agent idling on an old bundle).
  if [ ! -s "$stage/dist/index.js" ] || [ ! -s "$stage/dist/agent.js" ]; then
    die "bundle is empty — the build produced nothing"
  fi
  # playwright-core resolves through the workspace to the .bun store (a
  # symlink) — copy the real directory, not the link. The helper refuses any
  # symlink member, so this dereference is load-bearing, not cosmetic.
  # Bun usually materializes the package under the workspace package dir; when
  # it hoists it to the root node_modules instead, the same real dir is used —
  # `cp -L` dereferences either way.
  local playwright_dir=""
  if [ -d "$scraper_dir/node_modules/playwright-core" ]; then
    playwright_dir="$scraper_dir/node_modules/playwright-core"
  elif [ -d "$root_dir/node_modules/playwright-core" ]; then
    playwright_dir="$root_dir/node_modules/playwright-core"
    log "playwright-core is hoisted to the workspace root — copying from there"
  else
    die "groceries/scraper/node_modules/playwright-core is missing — run bun install"
  fi
  cp -L -r "$playwright_dir" "$stage/node_modules/playwright-core"
  # pdfjs-dist stays a devDependency, but its WORKER ships as an asset:
  # pdfjs's Node fake-worker setup imports GlobalWorkerOptions.workerSrc,
  # defaulted to the RELATIVE './pdf.worker.mjs' — inside the single-file
  # bundle that resolves against dist/index.js, where no worker module
  # exists, and every catalog extraction dies (#209's first lotte night).
  # util/pdf-text.ts points the loader at ./pdf.worker.min.mjs beside the
  # bundle when it is there; the artifact verifier refuses an artifact
  # without it. Copied -L like playwright-core: the package lives behind a
  # bun-store symlink, and vps-deploy refuses symlink members.
  local pdfjs_worker=""
  if [ -f "$scraper_dir/node_modules/pdfjs-dist/legacy/build/pdf.worker.min.mjs" ]; then
    pdfjs_worker="$scraper_dir/node_modules/pdfjs-dist/legacy/build/pdf.worker.min.mjs"
  elif [ -f "$root_dir/node_modules/pdfjs-dist/legacy/build/pdf.worker.min.mjs" ]; then
    pdfjs_worker="$root_dir/node_modules/pdfjs-dist/legacy/build/pdf.worker.min.mjs"
    log "pdfjs-dist is hoisted to the workspace root — copying the worker from there"
  else
    die "pdfjs-dist's worker is missing — run bun install"
  fi
  cp -L "$pdfjs_worker" "$stage/dist/pdf.worker.min.mjs"
  if [ -n "$(find "$stage" -type l -print -quit)" ]; then
    die "the build produced a symlink; vps-deploy accepts only regular files and directories"
  fi
  # The artifact smoke (#209 follow-up): run the BUNDLED extraction path
  # against a generated PDF before the artifact is tarred. The smoke entry
  # builds with the CLI bundle's exact flags and runs beside the stage's
  # own worker asset, so it exercises the deployed mechanics — bundled
  # import.meta.url seam + shipped worker — not the source tree. A bundle
  # that extracts nothing fails the deploy here, not at 06:00 WIB.
  bun build "$scraper_dir/scripts/smoke-pdf-extract.ts" \
    --target=bun \
    --external playwright-core \
    --outfile "$WORKDIR/pdf-extract-smoke.js"
  cp "$stage/dist/pdf.worker.min.mjs" "$WORKDIR/pdf.worker.min.mjs"
  log "running the PDF-text artifact smoke against the stage's own worker"
  bun "$WORKDIR/pdf-extract-smoke.js"
  tar -czf "$artifact" -C "$stage" .
  # The helper refuses a group/other-writable upload; a developer umask of 002
  # would otherwise turn the artifact into 0664 and fail after the upload.
  chmod 0644 "$artifact"
  verify_artifact "$artifact"
}

ship() {
  local artifact="$1" app="${2:-rumaq}"
  local user host target remote_artifact
  [ -n "${RUMAQ_VPS_HOST:-}" ] ||
    die "RUMAQ_VPS_HOST is required — the box (or an ssh alias) to deploy to"
  command -v rsync >/dev/null 2>&1 || die "rsync is required to upload the artifact"
  command -v ssh >/dev/null 2>&1 || die "ssh is required to reach the box"
  user="${RUMAQ_VPS_USER:-rumaq-deploy}"
  host="$RUMAQ_VPS_HOST"
  target="${user}@${host}"
  remote_artifact="/srv/vps-incoming/${app}.tar.gz"

  log "uploading $(basename "$artifact") to ${target}:${remote_artifact}"
  rsync -a --partial -e "ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new" \
    "$artifact" "${target}:${remote_artifact}"
  log "deploying $app through vps-deploy (swap, agent restart, self-check health)"
  ssh_deploy "$target" "sudo -n /usr/local/sbin/vps-deploy $app"
  run_doctor "$target"
  log "done. deployed, self-check-verified, doctor-clean."
}

main() {
  set -euo pipefail
  local arg dry_run=0 root_dir stage artifact
  for arg in "$@"; do
    case "$arg" in
      --dry-run) dry_run=1 ;;
      -h | --help)
        usage
        exit 0
        ;;
      *)
        die "unknown argument: $arg (usage: $0 [--dry-run])"
        ;;
    esac
  done

  root_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
  WORKDIR="$(mktemp -d "${TMPDIR:-/tmp}/rumaq-vps-deploy-XXXXXX")"
  trap cleanup EXIT
  stage="$WORKDIR/stage"
  artifact="$WORKDIR/rumaq.tar.gz"
  mkdir -p "$stage"

  build_artifact "$root_dir" "$stage" "$artifact"

  if [ "$dry_run" -eq 1 ]; then
    log "dry run: built $artifact ($(stat -c '%s' "$artifact") bytes, $(tar -tzf "$artifact" | wc -l) entries)"
    log "dry run: would upload to ${RUMAQ_VPS_USER:-rumaq-deploy}@<host>:/srv/vps-incoming/rumaq.tar.gz (RUMAQ_VPS_HOST)"
    log "dry run: would run: ssh <host> 'sudo -n /usr/local/sbin/vps-deploy rumaq'"
    log "dry run: would then run: ssh <host> 'bash /srv/vps-ops/doctor.sh'"
    tar -tzf "$artifact" |
      grep -E '^\./(dist/index\.js|dist/agent\.js|dist/pdf\.worker\.min\.mjs|node_modules/playwright-core/package\.json)$'
    exit 0
  fi

  ship "$artifact"
}

# Sourced by scripts/test/vps-deploy.sh to drive ship/run_doctor with fake
# ssh/rsync shims; executed normally otherwise.
if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  main "$@"
fi
