#!/usr/bin/env bash
# scripts/test/v2-gemini-pilot.sh — offline fixture tests for scripts/v2-gemini-pilot.sh.
#
# Zero network, zero live Gemini calls, zero secrets. Coverage:
#   - -h / --help exits 0 and documents options + Gate C2 invariants
#   - --publish / --publish=* / unknown flags / --dry-run+--execute refused (exit 2)
#   - D4 public-repo hygiene guard refuses --out-dir inside any git worktree
#   - default mode (--dry-run without --execute) validates 6 synthetic frozen JPEGs
#     and 60 decision gold items with unset GEMINI_API_KEY, prints plan, leaks zero secrets
#   - fail-closed when --freeze-dir is missing/corrupt
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SCRIPT="$ROOT_DIR/scripts/v2-gemini-pilot.sh"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/rumaq-v2-gemini-pilot-test-XXXXXX")"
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

# --- 1. -h / --help -----------------------------------------------------------
for flag in -h --help; do
  help_out="$(HOME="$FAKE_HOME" "$SCRIPT" "$flag" 2>&1)" ||
    fail "$flag exited non-zero: $help_out"
  for expected in \
    "--dry-run" \
    "--execute" \
    "--serve-review" \
    "--score-verified" \
    "--freeze-dir=<dir>" \
    "--out-dir=<dir>" \
    "--publish"; do
    grep -qF -- "$expected" <<<"$help_out" ||
      fail "$flag output missing '$expected': $help_out"
  done
done
pass "-h and --help exit 0 and print usage"

# --- 2. --publish, conflicting flags, and unknown flags refused (exit 2) ------
expect_exit "--publish is refused" 2 "never publishes" --publish
expect_exit "--publish=true is refused" 2 "never publishes" --publish=true
expect_exit "--publish=false is refused" 2 "never publishes" --publish=false
expect_exit "--dry-run + --execute refused" 2 "cannot combine mode flags" --dry-run --execute
expect_exit "--serve-review + --execute refused" 2 "cannot combine mode flags" --serve-review --execute
expect_exit "--score-verified + --execute refused" 2 "cannot combine mode flags" --score-verified --execute
expect_exit "--serve-review + --dry-run refused" 2 "cannot combine mode flags" --serve-review --dry-run
expect_exit "--score-verified + --dry-run refused" 2 "cannot combine mode flags" --score-verified --dry-run
expect_exit "--serve-review + --score-verified refused" 2 "cannot combine mode flags" --serve-review --score-verified
expect_exit "unknown flag --bogus refused" 2 "unknown flag" --bogus
expect_exit "positional arg refused" 2 "unknown flag" superindo

# --- 3. D4 public-repo hygiene guard on --out-dir -----------------------------
GIT_REPO="$WORK/temp-repo"
mkdir -p "$GIT_REPO/existing-subdir"
git -C "$GIT_REPO" init -q
git -C "$GIT_REPO" config user.email test@example.com
git -C "$GIT_REPO" config user.name test

expect_exit "D4 refuses repo root" 2 "D4 public-repo hygiene guard" \
  --dry-run --out-dir="$GIT_REPO"
expect_exit "D4 refuses existing subdir inside git repo" 2 "D4 public-repo hygiene guard" \
  --dry-run --out-dir="$GIT_REPO/existing-subdir"
expect_exit "D4 refuses non-existent nested subdir inside git repo" 2 "D4 public-repo hygiene guard" \
  --dry-run --out-dir="$GIT_REPO/does/not/exist/pilot-out"

ln -s "$GIT_REPO/existing-subdir" "$WORK/symlink-into-git"
expect_exit "D4 refuses symlink resolving inside git repo" 2 "D4 public-repo hygiene guard" \
  --dry-run --out-dir="$WORK/symlink-into-git/nested"

printf 'not-a-dir\n' >"$WORK/regular-file"
expect_exit "refuses --out-dir pointing to regular file" 2 "not a directory" \
  --dry-run --out-dir="$WORK/regular-file"

expect_exit "D4 refuses subdir inside real RumaQ-pipeline repo" 2 "D4 public-repo hygiene guard" \
  --dry-run --out-dir="$ROOT_DIR/tmp-pilot-forbidden"

# --- 4. Synthetic 6-page freeze dir + --dry-run (and default without --execute) ---
SYNTH_DIR="$OFF_GIT_BASE/synth"
SYNTH_FREEZE="$SYNTH_DIR/freeze"
SYNTH_OUT="$OFF_GIT_BASE/pilot-out"
mkdir -p "$SYNTH_FREEZE/pages"

bun -e '
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import path from "node:path";

const dir = process.argv[1];
const freezeDir = path.join(dir, "freeze");
const pagesDir = path.join(freezeDir, "pages");
const pageNos = [2, 3, 6, 8, 12, 13];
const katalogPages = [];
const koranPages = [];
const subsetPages = [];

for (const p of pageNos) {
  const hubSlug = p <= 11 ? "katalog-super-hemat" : "promo-koran";
  const hubPageNo = p <= 11 ? p : p - 11;
  const sourceCampaignRef = `superindo:jabodetabek-palembang:${hubSlug}:test`;
  const bytes = Buffer.from(`synthetic-jpg-page-${p}`);
  const hash = createHash("sha256").update(bytes).digest("hex");
  writeFileSync(path.join(pagesDir, `${hash}.jpg`), bytes);
  const mp = {
    pageNo: p,
    hubPageNo,
    sha256Hex: hash,
    sizeBytes: bytes.length,
    mimeType: "image/jpeg",
    width: 800,
    height: 1131,
  };
  if (hubSlug === "katalog-super-hemat") katalogPages.push(mp);
  else koranPages.push(mp);
  subsetPages.push({
    ...mp,
    hubSlug,
    sourceCampaignRef,
    goldFile: `labels/page-${String(p).padStart(2, "0")}.gold.json`,
    sourceUrl: `https://www.superindo.co.id/promosi/${hubSlug}/`,
    imageUrl: `https://www.superindo.co.id/images/${p}.jpg`,
    attribution: "Superindo Indonesia",
    caption: null,
  });
}

const manifest = {
  schemaVersion: 1,
  storeCode: "superindo-jabodetabek-palembang",
  retailerSlug: "superindo",
  regionCode: "jabodetabek-palembang",
  capturedAtUtc: "2026-12-08T11:45:31.303Z",
  capturedDateWib: "2026-12-08",
  totalDiscoveredPages: 13,
  hubs: [
    {
      hubSlug: "katalog-super-hemat",
      sourceCampaignRef: "superindo:jabodetabek-palembang:katalog-super-hemat:test",
      title: "Katalog Super Hemat",
      validity: null,
      pages: katalogPages,
    },
    {
      hubSlug: "promo-koran",
      sourceCampaignRef: "superindo:jabodetabek-palembang:promo-koran:test",
      title: "Promo Koran",
      validity: {
        status: "parsed",
        rawText: "SSRK 7-10 des 1",
        validFrom: "2026-12-07",
        validUntilInclusive: "2026-12-10",
        reason: null,
      },
      pages: koranPages,
    },
  ],
};
const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
writeFileSync(path.join(dir, "manifest.json"), manifestText);
const manifestSha = createHash("sha256").update(manifestText).digest("hex");

const subset = {
  schemaVersion: 1,
  campaignIdRef: "superindo-campaign-a-gold-subset-6",
  storeCode: "superindo-jabodetabek-palembang",
  retailerSlug: "superindo",
  regionCode: "jabodetabek-palembang",
  manifestSha256Hex: manifestSha,
  labelingGuideVersion: "v1.1",
  provenance: "ai_draft_human_verified",
  draftModel: "gemini-4-hydrogen",
  draftThinkingLevel: "high",
  totalPages: 6,
  pages: subsetPages,
};
writeFileSync(path.join(dir, "gold-subset-6.json"), `${JSON.stringify(subset, null, 2)}\n`);
' "$SYNTH_DIR"

# Run WITHOUT --execute and WITHOUT GEMINI_API_KEY -> defaults to --dry-run
dry_out="$(
  env -u GEMINI_API_KEY -u OPEN_ROUTER_KEY \
    HOME="$FAKE_HOME" \
    "$SCRIPT" \
    --freeze-dir="$SYNTH_FREEZE" \
    --out-dir="$SYNTH_OUT" \
    --subset="$SYNTH_DIR/gold-subset-6.json" \
    --manifest="$SYNTH_DIR/manifest.json" 2>&1
)" || fail "default --dry-run failed: $dry_out"

for expected in \
  "dry-run mode" \
  "6 frozen JPEGs verified by SHA-256" \
  "12 calls on model gemini-4-hydrogen" \
  "60 gold items, taxonomy v0.4" \
  "60 calls on model gemini-decision-1" \
  "totalPlannedCalls:       72"; do
  grep -qF -- "$expected" <<<"$dry_out" ||
    fail "dry-run output missing '$expected': $dry_out"
done

# Ensure secrets are never echoed even if present in environment
SECRET_SENTINEL="gemini-secret-sentinel-do-not-leak-999"
dry_secret_out="$(
  HOME="$FAKE_HOME" \
    GEMINI_API_KEY="$SECRET_SENTINEL" \
    "$SCRIPT" --dry-run --arm=decision --out-dir="$SYNTH_OUT" 2>&1
)" || fail "--arm=decision --dry-run failed: $dry_secret_out"

if grep -qF -- "$SECRET_SENTINEL" <<<"$dry_secret_out"; then
  fail "--dry-run leaked GEMINI_API_KEY"
fi
grep -qF -- "60 calls on model gemini-decision-1" <<<"$dry_secret_out" ||
  fail "decision dry-run missing expected call plan: $dry_secret_out"

# Fail closed when --freeze-dir is missing
expect_exit "missing --freeze-dir fails closed in --dry-run" 1 "does not exist" \
  --dry-run --arm=ocr-high --freeze-dir="$OFF_GIT_BASE/does-not-exist" --out-dir="$SYNTH_OUT"

pass "default --dry-run verifies 6 JPEGs & 60 decision items, fails closed on missing freeze-dir, and leaks zero secrets"

printf '\n✓ v2-gemini-pilot offline suite holds\n'
