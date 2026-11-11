#!/usr/bin/env bash
# scripts/test/repair-catalog.sh — offline tests for scripts/repair-catalog.sh.
#
# Fixture-driven, no network, no box: every case builds a catalog.json in a temp
# state dir and drives the real script. Coverage:
#
#   dry run     exit 0; nothing is created (the catalog is the only file); the
#               entry key, its current values, the planned repair, the index
#               rows and the sha256 are printed;
#   --apply     exactly the two anchor fields change (proved by an independent
#               JSON diff, not by the script's own verification), the entry
#               count and every unrelated field/entry stay identical, a random
#               `mktemp` temp file is used and renamed, the backup is the
#               pre-apply bytes with a UTC name, owner/mode survive, the reload
#               verification passes, run.lock is created, before/after sha256
#               are printed;
#   no-op       206100/206100 exits 0 with no backup and no write;
#   family      the full family predicate (fitmee + beras + porang across
#               key/name/brand/nameVariants): `fitmee-saus----1kg` is refused
#               and named as a same-brand near miss, `beras-porang--fitmee--1kg`
#               (brand-field spelling) and `fitmee-beras-porang----1kg`
#               (name-field spelling) are repaired, and a catalog holding both
#               the family entry and a same-brand product repairs only the
#               family entry;
#   refusals    wrong price, wrong effective, an absent effective, wrong unit,
#               another 1 kg key spelling, two 1 kg family entries, no 1 kg
#               entry, corrupt JSON, a non-catalog, a missing catalog, a held
#               run.lock: all non-zero with the catalog byte-identical and no
#               backup;
#   usage       no target, both targets, a flag without its value, an unknown
#               flag, both modes, and an invalid --remote host (`-V`,
#               `-oProxyCommand=…`, a shell metacharacter) — which must never
#               reach ssh;
#   root        a local run as root is refused before it touches the state
#               dir (exercised through an unprivileged user namespace where the
#               kernel allows one; skipped, never faked, where it does not);
#   index       the Fitmee rows are printed read-only, a same-brand product is
#               not listed, and canonical-index.test is never written;
#   faults      an injected failure of the reload verification restores the
#               backup (exit 1, bytes restored, backup named); an injected
#               write failure leaves the catalog untouched with no temp file;
#               a backup failure (read-only state dir) writes nothing;
#   --remote    a stubbed ssh proves the shipped bytes are this file, the run
#               is `sudo -u rumaq-scraper` against /var/lib/rumaq-scraper with
#               `--` before the destination, --apply is forwarded only when
#               asked, the exit code is relayed, and the shipped body decodes
#               and runs.
#
# Run: ./scripts/test.sh repair-catalog (CI runs it from scripts/github/ci.sh).
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SCRIPT="$ROOT_DIR/scripts/repair-catalog.sh"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/rumaq-repair-catalog-test-XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

fail() {
  printf 'FAIL: %s\n' "$*" >&2
  exit 1
}
pass() {
  printf 'ok   %s\n' "$*"
}

# The script refuses a local root run (it would own the state dir afterwards),
# so this suite is a non-root suite like the rest of the repo's.
[ "$(id -u)" -ne 0 ] || fail "this suite must run as a non-root user (repair-catalog refuses root)"

sha_of() { # <file>
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum -- "$1" | cut -d' ' -f1
  else
    shasum -a 256 -- "$1" | cut -d' ' -f1
  fi
}

# --- fixtures ---------------------------------------------------------------
#
# A single catalog entry as compact JSON (used where only the guard matters).
# entry_json <key> <name> <brand-json> <unit-json> <lastPrice> <lastEffectiveUnitPrice|omit> [<nameVariants-json>]
entry_json() {
  local key=$1 name=$2 brand=$3 unit=$4 price=$5 effective=$6 variants=${7:-[]}
  local effective_field=", \"lastEffectiveUnitPrice\": $effective"
  if [ "$effective" = omit ]; then
    effective_field=""
  fi
  printf '"%s": {"productKey": "%s", "name": "%s", "brand": %s, "unit": %s, "firstSeenAt": "2026-10-01T04:00:00.000Z", "lastSeenAt": "2026-11-09T04:00:00.000Z", "appearanceCount": 3, "storesFound": ["astro"], "nameVariants": %s, "lastStoreSlug": "astro", "lastPrice": %s%s}' \
    "$key" "$key" "$name" "$brand" "$unit" "$variants" "$price" "$effective_field"
}

# catalog_with <file> <entry-json> [<entry-json>...]
catalog_with() {
  local file=$1 first=$2
  shift 2
  {
    printf '{"entries": {%s' "$first"
    local entry
    for entry in "$@"; do
      printf ', %s' "$entry"
    done
    printf '}}\n'
  } >"$file"
}

# The box-shaped, pretty-printed catalog (saveCatalog's own format): the
# target, the 280 g entry, the sizeless `----` entry, another product's 1 kg
# entry (a repair must never touch it) and an entry whose name needs JSON
# escapes. Pretty-printed on purpose: the apply's byte diff must stay minimal.
#
# catalog_fixture <file> <lastPrice> <lastEffectiveUnitPrice> <unit-json> <key>
catalog_fixture() {
  local file=$1 price=$2 effective=$3 unit=$4 key=$5
  cat >"$file" <<EOF
{
  "entries": {
    "$key": {
      "productKey": "$key",
      "name": "Fitmee Beras Porang",
      "brand": null,
      "unit": $unit,
      "firstSeenAt": "2026-10-01T04:00:00.000Z",
      "lastSeenAt": "2026-11-09T04:00:00.000Z",
      "appearanceCount": 3,
      "storesFound": [
        "astro",
        "superindo"
      ],
      "nameVariants": [
        "Fitmee Beras Porang"
      ],
      "lastStoreSlug": "astro",
      "lastPrice": $price,
      "lastEffectiveUnitPrice": $effective
    },
    "fitmee-beras-porang----280gram": {
      "productKey": "fitmee-beras-porang----280gram",
      "name": "Fitmee Beras Porang",
      "brand": null,
      "unit": "280gram",
      "firstSeenAt": "2026-10-05T04:00:00.000Z",
      "lastSeenAt": "2026-11-09T04:00:00.000Z",
      "appearanceCount": 2,
      "storesFound": [
        "astro"
      ],
      "nameVariants": [
        "Fitmee Beras Porang"
      ],
      "lastStoreSlug": "astro",
      "lastPrice": 62700,
      "lastEffectiveUnitPrice": 62700
    },
    "fitmee-beras-porang----": {
      "productKey": "fitmee-beras-porang----",
      "name": "Fitmee Beras Porang",
      "brand": null,
      "unit": null,
      "firstSeenAt": "2026-09-01T04:00:00.000Z",
      "lastSeenAt": "2026-10-20T04:00:00.000Z",
      "appearanceCount": 9,
      "storesFound": [
        "astro",
        "superindo",
        "hypermart"
      ],
      "nameVariants": [
        "Fitmee Beras Porang"
      ],
      "lastStoreSlug": "superindo",
      "lastPrice": 62700,
      "lastEffectiveUnitPrice": 62700
    },
    "beras-pandan-wangi----1kg": {
      "productKey": "beras-pandan-wangi----1kg",
      "name": "Beras Pandan Wangi",
      "brand": null,
      "unit": "1kg",
      "firstSeenAt": "2026-09-02T04:00:00.000Z",
      "lastSeenAt": "2026-11-09T04:00:00.000Z",
      "appearanceCount": 7,
      "storesFound": [
        "hypermart"
      ],
      "nameVariants": [
        "Beras Pandan Wangi"
      ],
      "lastStoreSlug": "hypermart",
      "lastPrice": 99000,
      "lastEffectiveUnitPrice": 99000
    },
    "teh-kotak----": {
      "productKey": "teh-kotak----",
      "name": "Teh Kotak \"Spesial\" Kemasan",
      "brand": "Teh Kotak",
      "unit": null,
      "firstSeenAt": "2026-08-01T04:00:00.000Z",
      "lastSeenAt": "2026-08-02T04:00:00.000Z",
      "appearanceCount": 1,
      "storesFound": [
        "superindo"
      ],
      "nameVariants": [
        "Teh Kotak \"Spesial\" Kemasan"
      ],
      "lastStoreSlug": "superindo",
      "lastPrice": 5500,
      "lastEffectiveUnitPrice": 5500
    }
  }
}
EOF
}

# A canonical-index cache file shaped like the box's: metadata next to the
# snapshot it describes (`{fetchedAt, generatedAt, indexVersion, index}`). The
# `fitmee-saus----1kg` row proves the index report uses the full family
# predicate, not a brand prefix.
index_fixture() { # <file>
  cat >"$1" <<'EOF'
{
  "fetchedAt": "2026-11-09T05:00:00.000Z",
  "generatedAt": "2026-11-09T04:59:00.000Z",
  "indexVersion": 43,
  "index": {
    "schemaVersion": 2,
    "indexVersion": 43,
    "generatedAt": "2026-11-09T04:59:00.000Z",
    "products": [
      {
        "id": "0b6f5c1e-1111-4a2b-8c3d-000000000001",
        "productKey": "fitmee-beras-porang----",
        "canonicalName": "Fitmee Beras Porang",
        "brand": null,
        "productType": null,
        "variant": null,
        "size": null,
        "description": null,
        "category": "beras",
        "categoryVersion": "2026-11",
        "status": "canonical",
        "metadataVersion": 7,
        "firstSeenAt": "2026-09-01T04:00:00.000Z",
        "lastSeenAt": "2026-10-20T04:00:00.000Z",
        "updatedAt": "2026-10-20T04:00:00.000Z",
        "aliases": []
      },
      {
        "id": "0b6f5c1e-1111-4a2b-8c3d-000000000002",
        "productKey": "fitmee-beras-porang----280gram",
        "canonicalName": "Fitmee Beras Porang",
        "brand": null,
        "productType": null,
        "variant": null,
        "size": {
          "quantity": 280,
          "unit": "g",
          "packCount": 1,
          "totalQuantity": 280,
          "packaging": null,
          "quantityMin": null,
          "quantityMax": null
        },
        "description": null,
        "category": "beras",
        "categoryVersion": "2026-11",
        "status": "provisional",
        "metadataVersion": 1,
        "firstSeenAt": "2026-11-08T04:00:00.000Z",
        "lastSeenAt": "2026-11-09T04:00:00.000Z",
        "updatedAt": "2026-11-09T04:00:00.000Z",
        "aliases": []
      },
      {
        "id": "0b6f5c1e-1111-4a2b-8c3d-000000000003",
        "productKey": "fitmee-saus----1kg",
        "canonicalName": "Fitmee Saus",
        "brand": null,
        "productType": null,
        "variant": null,
        "size": {
          "quantity": 1000,
          "unit": "g",
          "packCount": 1,
          "totalQuantity": 1000,
          "packaging": null,
          "quantityMin": null,
          "quantityMax": null
        },
        "description": null,
        "category": "saus",
        "categoryVersion": "2026-11",
        "status": "canonical",
        "metadataVersion": 3,
        "firstSeenAt": "2026-10-01T04:00:00.000Z",
        "lastSeenAt": "2026-11-01T04:00:00.000Z",
        "updatedAt": "2026-11-01T04:00:00.000Z",
        "aliases": []
      }
    ]
  }
}
EOF
}

# An independent semantic diff (not the script's own verifier): prints the
# entry counts and then one line per changed JSON path, sorted.
cat >"$WORK/diff.mjs" <<'DIFF'
import { readFileSync } from 'node:fs'

const [beforePath, afterPath] = process.argv.slice(2)
const before = JSON.parse(readFileSync(beforePath, 'utf8'))
const after = JSON.parse(readFileSync(afterPath, 'utf8'))
const changes = []

function walk(path, a, b) {
  const bothObjects =
    typeof a === 'object' && a !== null && typeof b === 'object' && b !== null
  if (bothObjects && !Array.isArray(a) && !Array.isArray(b)) {
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()
    for (const key of keys) walk(`${path}.${key}`, a[key], b[key])
    return
  }
  if (JSON.stringify(a) !== JSON.stringify(b)) changes.push(`${path}: ${JSON.stringify(a)} -> ${JSON.stringify(b)}`)
}

walk('', before, after)
console.log(`entries: ${Object.keys(before.entries).length} -> ${Object.keys(after.entries).length}`)
for (const change of changes) console.log(change)
DIFF

diff_of() { # <before-file> <after-file>
  bun "$WORK/diff.mjs" "$1" "$2"
}

# --- 1. dry run on a damaged catalog ----------------------------------------
dryState="$WORK/dry"
mkdir -p "$dryState"
catalog_fixture "$dryState/catalog.json" 62700 62700 '"1kg"' "fitmee-beras-porang----1kg"
before_copy="$WORK/dry-before.json"
cp -p "$dryState/catalog.json" "$before_copy"

dry_out="$("$SCRIPT" --state-dir "$dryState" 2>&1)" || fail "the dry run exited non-zero: $dry_out"
cmp -s "$dryState/catalog.json" "$before_copy" || fail "the dry run changed catalog.json"
# A dry run creates nothing at all — not even run.lock (only --apply does).
[ "$(ls -A "$dryState")" = "catalog.json" ] ||
  fail "the dry run created files: $(ls -A "$dryState" | tr '\n' ' ')"
for expected in \
  "target: fitmee-beras-porang----1kg" \
  "lastPrice=62700" \
  "lastEffectiveUnitPrice=62700" \
  "plan: repair — fitmee-beras-porang----1kg" \
  "lastPrice: 62700 → 206100" \
  "lastEffectiveUnitPrice: 62700 → 206100" \
  "index (read-only): $dryState/canonical-index.json — missing; skipped" \
  "[repair] dry-run — nothing written" \
  "sha256 $(sha_of "$before_copy")" \
  "run.lock: absent"; do
  grep -qF -- "$expected" <<<"$dry_out" || {
    printf '%s\n' "$dry_out" >&2
    fail "the dry-run report did not contain '$expected'"
  }
done
pass "dry run prints the target key, current values and planned repair; creates nothing"

# --- 2. --apply repairs exactly the two anchor fields ------------------------
applyState="$WORK/apply"
mkdir -p "$applyState"
catalog_fixture "$applyState/catalog.json" 62700 62700 '"1kg"' "fitmee-beras-porang----1kg"
apply_before="$WORK/apply-before.json"
cp -p "$applyState/catalog.json" "$apply_before"
mode_before=$(stat -c %a -- "$applyState/catalog.json")
owner_before=$(stat -c %u:%g -- "$applyState/catalog.json")
ino_before=$(stat -c %i -- "$applyState/catalog.json")

apply_out="$("$SCRIPT" --state-dir "$applyState" --apply 2>&1)" ||
  fail "the apply exited non-zero: $apply_out"

# The independent diff proves the entry count survived and that ONLY the two
# anchor paths changed: every other entry, and lastSeenAt / appearanceCount /
# firstSeenAt / storesFound / nameVariants, is untouched.
expected_diff="entries: 5 -> 5
.entries.fitmee-beras-porang----1kg.lastEffectiveUnitPrice: 62700 -> 206100
.entries.fitmee-beras-porang----1kg.lastPrice: 62700 -> 206100"
actual_diff="$(diff_of "$apply_before" "$applyState/catalog.json")" ||
  fail "the independent JSON diff failed"
[ "$actual_diff" = "$expected_diff" ] || {
  printf 'expected:\n%s\nactual:\n%s\n' "$expected_diff" "$actual_diff" >&2
  fail "the apply changed more than the two anchor fields"
}

backup="$(find "$applyState" -maxdepth 1 -name 'catalog.json.bak-*' -print -quit)"
[ -n "$backup" ] || fail "the apply wrote no backup"
case "$(basename "$backup")" in
  catalog.json.bak-[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]T[0-9][0-9][0-9][0-9][0-9][0-9]Z) ;;
  *) fail "the backup name is not catalog.json.bak-<UTC>: $backup" ;;
esac
cmp -s "$backup" "$apply_before" || fail "the backup is not the pre-apply catalog bytes"
[ "$(stat -c %a -- "$applyState/catalog.json")" = "$mode_before" ] ||
  fail "the apply changed the catalog's mode"
[ "$(stat -c %u:%g -- "$applyState/catalog.json")" = "$owner_before" ] ||
  fail "the apply changed the catalog's owner/group"
[ "$(stat -c %i -- "$applyState/catalog.json")" != "$ino_before" ] ||
  fail "the catalog was written in place, not temp file + rename"
[ -f "$applyState/run.lock" ] || fail "the apply did not create run.lock"
[ -z "$(find "$applyState" -maxdepth 1 -name 'catalog.json.tmp-*' -print -quit)" ] ||
  fail "the apply left its temp file behind"

# The box's writer (saveCatalog) emits JSON.stringify(catalog, null, 2) + "\n",
# so re-serializing after the edit changes exactly the two number lines: the
# repair does not reformat a 400-entry state file. (diff exits 1 on a
# difference, hence the `|| true` under pipefail.)
changed_lines=$(diff --unchanged-line-format= --old-line-format='%L' \
  --new-line-format='%L' "$apply_before" "$applyState/catalog.json" | wc -l) || true
[ "$changed_lines" -eq 4 ] ||
  fail "the apply rewrote $changed_lines lines, expected the two anchor value lines"

for expected in \
  "[repair] backup: $applyState/catalog.json.bak-" \
  "[repair] temp: $applyState/catalog.json.tmp-" \
  "[repair] verified $applyState/catalog.json.tmp-" \
  "[repair] renamed: $applyState/catalog.json (owner $owner_before, mode $mode_before preserved)" \
  "[repair] verified $applyState/catalog.json: 5 entries; only fitmee-beras-porang----1kg.lastPrice and fitmee-beras-porang----1kg.lastEffectiveUnitPrice changed (sha256 $(sha_of "$applyState/catalog.json"))" \
  "[repair] ok — fitmee-beras-porang----1kg: lastPrice 62700 → 206100, lastEffectiveUnitPrice 62700 → 206100"; do
  grep -qF -- "$expected" <<<"$apply_out" || {
    printf '%s\n' "$apply_out" >&2
    fail "the apply report did not contain '$expected'"
  }
done
grep -qF -- "sha256 $(sha_of "$apply_before")" <<<"$apply_out" ||
  fail "the apply report did not print the before sha256"
# The temp is a random, exclusive `mktemp` file (not a predictable name).
grep -qE -- "\[repair\] temp: $applyState/catalog\.json\.tmp-[A-Za-z0-9]{6} " <<<"$apply_out" ||
  fail "the temp file is not a random catalog.json.tmp-XXXXXX name: $apply_out"
pass "--apply changes only the two anchor fields, backs up, preserves owner/mode, renames and verifies"

# --- 3. healthy catalog: no-op -------------------------------------------------
noopState="$WORK/noop"
mkdir -p "$noopState"
catalog_fixture "$noopState/catalog.json" 206100 206100 '"1kg"' "fitmee-beras-porang----1kg"
noop_sha=$(sha_of "$noopState/catalog.json")
for mode in "" "--apply"; do
  # shellcheck disable=SC2086 # an empty $mode is the dry-run default
  noop_out="$("$SCRIPT" --state-dir "$noopState" $mode 2>&1)" ||
    fail "the no-op run ($mode) exited non-zero: $noop_out"
  grep -qF -- "[repair] no-op — fitmee-beras-porang----1kg is already 206100/206100" <<<"$noop_out" ||
    fail "the no-op run ($mode) did not report a no-op: $noop_out"
done
[ "$(sha_of "$noopState/catalog.json")" = "$noop_sha" ] || fail "a no-op run wrote the catalog"
[ -z "$(find "$noopState" -maxdepth 1 -name 'catalog.json.bak-*' -print -quit)" ] ||
  fail "a no-op run wrote a backup"
pass "an already-repaired catalog (206100/206100) is a no-op with no backup, in both modes"

# --- 4. the full family predicate ---------------------------------------------
family_case() { # <name>
  local dir="$WORK/family-$1"
  mkdir -p "$dir"
  printf '%s' "$dir"
}

# 280 g entry that both spellings share, so a family fixture looks like the box.
target_280=$(entry_json "fitmee-beras-porang----280gram" "Fitmee Beras Porang" null '"280gram"' 62700 62700)

state=$(family_case name)
catalog_with "$state/catalog.json" \
  "$(entry_json "fitmee-beras-porang----1kg" "Fitmee Beras Porang" null '"1kg"' 62700 62700)" \
  "$target_280"
family_out="$("$SCRIPT" --state-dir "$state" --apply 2>&1)" ||
  fail "the name-field spelling (Fitmee Beras Porang) was not repaired: $family_out"
grep -qF -- "[repair] ok — fitmee-beras-porang----1kg" <<<"$family_out" ||
  fail "the name-field spelling did not report the repair: $family_out"
grep -qF -- '"lastPrice": 206100' "$state/catalog.json" ||
  fail "the name-field spelling did not write the anchor"
pass "the name-field spelling (key starts with the brand) is repaired"

state=$(family_case brand)
catalog_with "$state/catalog.json" \
  "$(entry_json "beras-porang--fitmee--1kg" "Beras Porang" '"Fitmee"' '"1kg"' 62700 62700)" \
  "$target_280"
family_out="$("$SCRIPT" --state-dir "$state" --apply 2>&1)" ||
  fail "the brand-field spelling (brand Fitmee, name Beras Porang) was not repaired: $family_out"
grep -qF -- "[repair] ok — beras-porang--fitmee--1kg" <<<"$family_out" ||
  fail "the brand-field spelling did not report the repair: $family_out"
grep -qF -- '"lastPrice": 206100' "$state/catalog.json" ||
  fail "the brand-field spelling did not write the anchor"
pass "the brand-field spelling (brand Fitmee, name Beras Porang) is repaired"

# Same brand, different product: `fitmee-saus----1kg` at the damaged price must
# never be repaired, and the refusal must name it.
state=$(family_case saus)
catalog_with "$state/catalog.json" \
  "$(entry_json "fitmee-saus----1kg" "Fitmee Saus" null '"1kg"' 62700 62700)" \
  "$target_280"
saus_before=$(sha_of "$state/catalog.json")
saus_status=0
saus_out="$("$SCRIPT" --state-dir "$state" --apply 2>&1)" || saus_status=$?
[ "$saus_status" -eq 5 ] || fail "Fitmee Saus: expected exit 5, got $saus_status: $saus_out"
[ "$(sha_of "$state/catalog.json")" = "$saus_before" ] || fail "Fitmee Saus was written"
grep -qF -- "same brand, not this product (1) — never repaired" <<<"$saus_out" ||
  fail "Fitmee Saus was not reported as a same-brand near miss: $saus_out"
grep -qF -- "no 1 kg Fitmee Beras Porang entry" <<<"$saus_out" ||
  fail "Fitmee Saus was not refused as a missing family entry: $saus_out"
grep -qF -- "same-brand entries seen (not this anchor): fitmee-saus----1kg" <<<"$saus_out" ||
  fail "the refusal did not name the same-brand product: $saus_out"
pass "a same-brand different product (Fitmee Saus) is refused, named, and never repaired"

# Both in one catalog: only the family entry is repaired.
state=$(family_case mixed)
catalog_with "$state/catalog.json" \
  "$(entry_json "fitmee-beras-porang----1kg" "Fitmee Beras Porang" null '"1kg"' 62700 62700)" \
  "$(entry_json "fitmee-saus----1kg" "Fitmee Saus" null '"1kg"' 62700 62700)" \
  "$target_280"
cp "$state/catalog.json" "$WORK/family-mixed-before.json"
family_out="$("$SCRIPT" --state-dir "$state" --apply 2>&1)" ||
  fail "the mixed catalog was not repaired: $family_out"
mixed_diff="$(diff_of "$WORK/family-mixed-before.json" "$state/catalog.json")" ||
  fail "the independent diff failed for the mixed catalog"
mixed_expected="entries: 3 -> 3
.entries.fitmee-beras-porang----1kg.lastEffectiveUnitPrice: 62700 -> 206100
.entries.fitmee-beras-porang----1kg.lastPrice: 62700 -> 206100"
[ "$mixed_diff" = "$mixed_expected" ] || {
  printf 'expected:\n%s\nactual:\n%s\n' "$mixed_expected" "$mixed_diff" >&2
  fail "the mixed catalog changed something besides the family anchor"
}
pass "with a same-brand product in the same catalog, only the family anchor is repaired"

# The family must be complete: two of the three tokens is not the product.
state=$(family_case partial)
catalog_with "$state/catalog.json" \
  "$(entry_json "fitmee-beras----1kg" "Fitmee Beras" null '"1kg"' 62700 62700)"
partial_status=0
partial_out="$("$SCRIPT" --state-dir "$state" --apply 2>&1)" || partial_status=$?
[ "$partial_status" -eq 5 ] || fail "fitmee-beras (two of three tokens): expected exit 5, got $partial_status"
grep -qF -- "no 1 kg Fitmee Beras Porang entry" <<<"$partial_out" ||
  fail "two of the three family tokens was not refused: $partial_out"
pass "two of the three family tokens is not the product"

# --- 5. guard refusals: non-zero, nothing written ------------------------------
# expect_refusal <name> <state> <exit-code> <output-fragment>
expect_refusal() {
  local name=$1 state=$2 code=$3 fragment=$4 before after status=0 out
  before=$(sha_of "$state/catalog.json")
  out="$("$SCRIPT" --state-dir "$state" --apply 2>&1)" || status=$?
  [ "$status" -eq "$code" ] || fail "$name: expected exit $code, got $status: $out"
  after=$(sha_of "$state/catalog.json")
  [ "$before" = "$after" ] || fail "$name: the refused run changed catalog.json"
  [ -z "$(find "$state" -maxdepth 1 -name 'catalog.json.bak-*' -print -quit)" ] ||
    fail "$name: the refused run wrote a backup"
  grep -qF -- "$fragment" <<<"$out" || fail "$name: output did not say '$fragment': $out"
  pass "$name"
}

refusal_state() { # <name> — a fresh state dir with the box-shaped fixture
  mkdir -p "$WORK/$1"
  printf '%s' "$WORK/$1"
}

state=$(refusal_state price)
catalog_fixture "$state/catalog.json" 150000 150000 '"1kg"' "fitmee-beras-porang----1kg"
expect_refusal "an unexpected lastPrice (150000) is refused" "$state" 5 "has lastPrice 150000"

state=$(refusal_state effective)
catalog_fixture "$state/catalog.json" 62700 206100 '"1kg"' "fitmee-beras-porang----1kg"
expect_refusal "an unexpected lastEffectiveUnitPrice (206100) is refused" "$state" 5 \
  "has lastPrice 62700 and lastEffectiveUnitPrice 206100"

# An absent lastEffectiveUnitPrice is NOT null: the guard refuses it.
state=$(refusal_state absent)
catalog_with "$state/catalog.json" \
  "$(entry_json "fitmee-beras-porang----1kg" "Fitmee Beras Porang" null '"1kg"' 62700 omit)"
expect_refusal "an absent lastEffectiveUnitPrice (not null) is refused" "$state" 5 \
  "lastEffectiveUnitPrice absent"

state=$(refusal_state unit)
catalog_fixture "$state/catalog.json" 62700 62700 '"280gram"' "fitmee-beras-porang----1kg"
expect_refusal "a 1 kg key with unit 280gram is refused" "$state" 5 'has unit "280gram"'

state=$(refusal_state dash)
catalog_fixture "$state/catalog.json" 62700 62700 '"1-kg"' "fitmee-beras-porang----1-kg"
expect_refusal "a 1-kg key spelling is reported, not repaired" "$state" 5 \
  'spells its 1 kg unit segment as "1-kg"'

state=$(refusal_state gram)
catalog_fixture "$state/catalog.json" 62700 62700 '"1000gram"' "fitmee-beras-porang----1000gram"
expect_refusal "a 1000gram key spelling is reported, not repaired" "$state" 5 \
  'spells its 1 kg unit segment as "1000gram"'

state=$(refusal_state two)
catalog_with "$state/catalog.json" \
  "$(entry_json "fitmee-beras-porang----1kg" "Fitmee Beras Porang" null '"1kg"' 62700 62700)" \
  "$(entry_json "beras-porang--fitmee--1kg" "Beras Porang" '"Fitmee"' '"1kg"' 62700 62700)"
expect_refusal "two 1 kg family spellings are refused instead of guessed" "$state" 5 \
  "more than one 1 kg Fitmee Beras Porang entry"

state=$(refusal_state none)
catalog_fixture "$state/catalog.json" 62700 62700 '"1kg"' "fitmee-beras-porang----280gram"
expect_refusal "a catalog with no 1 kg entry is refused" "$state" 5 \
  "no 1 kg Fitmee Beras Porang entry"

state=$(refusal_state corrupt)
printf '{"entries": {' >"$state/catalog.json"
expect_refusal "corrupt JSON is refused" "$state" 4 "is not valid JSON"

state=$(refusal_state notcatalog)
printf '{"schema": "something else"}\n' >"$state/catalog.json"
expect_refusal "a file that is not a pipeline catalog is refused" "$state" 4 \
  'has no "entries" object'

# A held run.lock: the holder is a real flock in a child, and the probe waits
# until the kernel says the lock is taken (never a sleep guess).
state=$(refusal_state locked)
catalog_fixture "$state/catalog.json" 62700 62700 '"1kg"' "fitmee-beras-porang----1kg"
flock "$state/run.lock" sleep 30 &
holder=$!
for _ in $(seq 100); do
  flock -n "$state/run.lock" true 2>/dev/null || break
  sleep 0.05
done
expect_refusal "a held run.lock is refused" "$state" 3 "is held"
kill "$holder" 2>/dev/null || true
wait "$holder" 2>/dev/null || true

missing_state="$WORK/missing"
mkdir -p "$missing_state"
missing_status=0
missing_out="$("$SCRIPT" --state-dir "$missing_state" --apply 2>&1)" || missing_status=$?
[ "$missing_status" -eq 4 ] || fail "a missing catalog: expected exit 4, got $missing_status: $missing_out"
grep -qF -- "catalog not found" <<<"$missing_out" || fail "a missing catalog: $missing_out"
pass "a missing catalog.json is a state error (exit 4)"

# --- 6. usage errors ----------------------------------------------------------
# expect_usage <name> <args...>
expect_usage() {
  local name=$1 status=0 out
  shift
  out="$("$SCRIPT" "$@" 2>&1)" || status=$?
  [ "$status" -eq 2 ] || fail "$name: expected exit 2, got $status: $out"
  pass "usage: $name"
}
expect_usage "no target"
expect_usage "both targets" --state-dir "$WORK" --remote rumaq-vps
expect_usage "--state-dir without a value" --state-dir
expect_usage "--remote without a value" --remote
expect_usage "an unknown flag" --bogus
expect_usage "--apply and --dry-run together" --state-dir "$WORK" --apply --dry-run

# A local root run must be refused before it reads anything: as root it would
# own the catalog and run.lock afterwards. `unshare -r` maps this non-root user
# to uid 0, which exercises the real branch; where the kernel forbids
# unprivileged user namespaces the case is skipped rather than faked.
if unshare -r true >/dev/null 2>&1; then
  root_status=0
  root_out=$(unshare -r "$SCRIPT" --state-dir "$WORK/root-local" 2>&1) || root_status=$?
  [ "$root_status" -eq 2 ] || fail "a local root run: expected exit 2, got $root_status: $root_out"
  grep -qF -- "refusing to run as root" <<<"$root_out" ||
    fail "a local root run was not refused: $root_out"
  [ ! -e "$WORK/root-local" ] || fail "the refused root run touched the state dir"
  pass "a local run as root is refused before it touches the state dir"
else
  printf 'ok   a local run as root is refused (skipped: no unprivileged user namespaces)\n'
fi

# --- 7. the canonical index is printed, never written -------------------------
indexState="$WORK/index"
mkdir -p "$indexState"
catalog_fixture "$indexState/catalog.json" 62700 62700 '"1kg"' "fitmee-beras-porang----1kg"
index_fixture "$indexState/canonical-index.json"
index_sha=$(sha_of "$indexState/canonical-index.json")
index_out="$("$SCRIPT" --state-dir "$indexState" --apply 2>&1)" ||
  fail "the indexed apply exited non-zero: $index_out"
for expected in \
  "index (read-only): $indexState/canonical-index.json — indexVersion 43" \
  "Fitmee Beras Porang rows (2)" \
  'size=null  status="canonical"  metadataVersion=7' \
  'fitmee-beras-porang----280gram  "Fitmee Beras Porang"  size=280 g  status="provisional"  metadataVersion=1' \
  "sizeless-key products: 1 of 3"; do
  grep -qF -- "$expected" <<<"$index_out" || {
    printf '%s\n' "$index_out" >&2
    fail "the index report did not contain '$expected'"
  }
done
if grep -qF -- 'fitmee-saus----1kg' <<<"$index_out"; then
  fail "the index report listed a same-brand different product"
fi
[ "$(sha_of "$indexState/canonical-index.json")" = "$index_sha" ] ||
  fail "the script wrote canonical-index.json"
pass "the family index rows are printed read-only (a same-brand product is not) and the index is never written"

# --- 8. fault injection: the restore path and the failure paths ---------------
REAL_BUN=$(command -v bun) || fail "bun is required for the independent diff and the fault shim"
SHIM_DIR="$WORK/shim"
SHIM_COUNT="$WORK/shim.count"
mkdir -p "$SHIM_DIR"
cat >"$SHIM_DIR/bun" <<'SHIM'
#!/usr/bin/env bash
# Fault injection: fail the Nth runtime invocation, pass everything else to the
# real bun. The script resolves `bun` from PATH, so this is the seam — no test
# hook in the shipped script.
count=$(( $(cat "$SHIM_COUNT" 2>/dev/null || printf 0) + 1 ))
printf '%s' "$count" >"$SHIM_COUNT"
if [ "$count" -eq "${SHIM_FAIL_AT:-0}" ]; then
  printf '[shim] injected runtime failure (call %s)\n' "$count" >&2
  exit 1
fi
exec "$REAL_BUN" "$@"
SHIM
chmod +x "$SHIM_DIR/bun"

# run_with_shim <fail-at> <script-args...> — sets shim_status and shim_out.
# The apply calls the runtime exactly four times: plan, write, verify(temp),
# verify(reload); failing call 4 exercises the post-rename restore path.
shim_status=0
shim_out=
run_with_shim() {
  local fail_at=$1
  shift
  : >"$SHIM_COUNT"
  shim_status=0
  shim_out=$(PATH="$SHIM_DIR:$PATH" SHIM_FAIL_AT="$fail_at" SHIM_COUNT="$SHIM_COUNT" \
    REAL_BUN="$REAL_BUN" "$SCRIPT" "$@" 2>&1) || shim_status=$?
}

state="$WORK/fault-restore"
mkdir -p "$state"
catalog_fixture "$state/catalog.json" 62700 62700 '"1kg"' "fitmee-beras-porang----1kg"
cp -p "$state/catalog.json" "$WORK/fault-restore-before.json"
run_with_shim 4 --state-dir "$state" --apply
[ "$shim_status" -eq 1 ] || fail "the failed reload: expected exit 1, got $shim_status: $shim_out"
cmp -s "$state/catalog.json" "$WORK/fault-restore-before.json" ||
  fail "the failed reload did not restore the catalog bytes"
grep -qF -- "[repair] backup: $state/catalog.json.bak-" <<<"$shim_out" ||
  fail "the failed reload did not print the backup: $shim_out"
grep -qF -- "the reloaded catalog failed verification — the backup" <<<"$shim_out" ||
  fail "the failed reload did not say it restored the backup: $shim_out"
grep -qF -- "was restored" <<<"$shim_out" || fail "the failed reload did not name the restore: $shim_out"
backup="$(find "$state" -maxdepth 1 -name 'catalog.json.bak-*' -print -quit)"
[ -n "$backup" ] || fail "the failed reload wrote no backup beside the restore"
cmp -s "$backup" "$WORK/fault-restore-before.json" ||
  fail "the backup beside the failed reload is not the pre-apply bytes"
pass "a failed reload verification exits 1, restores the backup and names it"

state="$WORK/fault-write"
mkdir -p "$state"
catalog_fixture "$state/catalog.json" 62700 62700 '"1kg"' "fitmee-beras-porang----1kg"
cp -p "$state/catalog.json" "$WORK/fault-write-before.json"
run_with_shim 2 --state-dir "$state" --apply
[ "$shim_status" -eq 1 ] || fail "the failed write: expected exit 1, got $shim_status: $shim_out"
cmp -s "$state/catalog.json" "$WORK/fault-write-before.json" ||
  fail "the failed write changed the catalog"
grep -qF -- "writing the repaired temp file failed — catalog.json is untouched" <<<"$shim_out" ||
  fail "the failed write did not say the catalog is untouched: $shim_out"
[ -z "$(find "$state" -maxdepth 1 -name 'catalog.json.tmp-*' -print -quit)" ] ||
  fail "the failed write left a temp file behind"
pass "a failed temp write exits 1 with the catalog untouched and no temp file"

# A backup failure: the state dir is read-only, so `cp` of the backup fails
# after the lock (an existing run.lock) and the stat checks succeed.
state="$WORK/fault-backup"
mkdir -p "$state"
catalog_fixture "$state/catalog.json" 62700 62700 '"1kg"' "fitmee-beras-porang----1kg"
: >"$state/run.lock"
cp -p "$state/catalog.json" "$WORK/fault-backup-before.json"
chmod 555 "$state"
backup_status=0
backup_out="$("$SCRIPT" --state-dir "$state" --apply 2>&1)" || backup_status=$?
chmod 755 "$state"
[ "$backup_status" -eq 1 ] || fail "the failed backup: expected exit 1, got $backup_status: $backup_out"
cmp -s "$state/catalog.json" "$WORK/fault-backup-before.json" ||
  fail "the failed backup changed the catalog"
grep -qF -- "cannot write the backup" <<<"$backup_out" ||
  fail "the failed backup did not name the backup: $backup_out"
[ -z "$(find "$state" -maxdepth 1 -name 'catalog.json.tmp-*' -print -quit)" ] ||
  fail "the failed backup left a temp file behind"
pass "a failed backup write exits 1 with the catalog untouched"

# --- 9. --remote: the shipped bytes, the host validation, the exit codes ------
# ssh is stubbed: it records its argv and decodes the shipped payload from the
# marker, so the assembly is proved without a network or a box.
STUB_DIR="$WORK/stub-bin"
mkdir -p "$STUB_DIR"
cat >"$STUB_DIR/ssh" <<'STUB'
#!/usr/bin/env bash
# argv: -t -- <host> <remote command>
printf '%s\n' "$@" >"$SSH_ARGV"
if [[ "${4:-}" =~ REPAIR_CATALOG_B64:([A-Za-z0-9+/=]+) ]]; then
  printf '%s' "${BASH_REMATCH[1]}" | base64 -d >"$SSH_PAYLOAD"
fi
exit "${SSH_EXIT:-0}"
STUB
chmod +x "$STUB_DIR/ssh"
SSH_ARGV="$WORK/argv"
SSH_PAYLOAD="$WORK/payload"
ssh_run() { # <script-args...> — sets remote_status/remote_out
  remote_status=0
  remote_out=$(PATH="$STUB_DIR:$PATH" SSH_ARGV="$SSH_ARGV" SSH_PAYLOAD="$SSH_PAYLOAD" \
    "$SCRIPT" "$@" 2>&1) || remote_status=$?
}

# A host is an ssh destination: a leading `-` would be an ssh option. `-V`
# prints the version and exits 0 (a false "dry run"), `-oProxyCommand=…` would
# run a local command, and a shell metacharacter is never a hostname.
for bad_host in "-V" "-oProxyCommand=touch $WORK/pwned" "rumaq-vps;id"; do
  rm -f "$SSH_ARGV"
  bad_status=0
  bad_out="$("$SCRIPT" --remote "$bad_host" 2>&1)" || bad_status=$?
  [ "$bad_status" -eq 2 ] || fail "the host '$bad_host': expected exit 2, got $bad_status: $bad_out"
  grep -qF -- "invalid --remote host" <<<"$bad_out" ||
    fail "the host '$bad_host' was not refused as invalid: $bad_out"
  [ ! -e "$SSH_ARGV" ] || fail "the host '$bad_host' reached ssh"
done
[ ! -e "$WORK/pwned" ] || fail "a --remote value executed a command"
pass "--remote rejects a leading-dash host, an ssh option and a shell metacharacter before ssh"

ssh_run --remote rumaq-vps
[ "$remote_status" -eq 0 ] || fail "the remote dry run exited $remote_status: $remote_out"
[ "$(sed -n '1p' "$SSH_ARGV")" = "-t" ] ||
  fail "remote mode did not request a TTY (the sudo password prompt needs it)"
[ "$(sed -n '2p' "$SSH_ARGV")" = "--" ] ||
  fail "remote mode did not put -- before the destination"
[ "$(sed -n '3p' "$SSH_ARGV")" = "rumaq-vps" ] || fail "remote mode did not use the given host"
remote_cmd="$(sed -n '4p' "$SSH_ARGV")"
[[ "$remote_cmd" == *"sudo -u rumaq-scraper"* ]] ||
  fail "remote mode does not run as rumaq-scraper: $remote_cmd"
[[ "$remote_cmd" == *"--state-dir /var/lib/rumaq-scraper"* ]] ||
  fail "remote mode does not use the box's state dir: $remote_cmd"
[[ "$remote_cmd" != *"--apply"* ]] || fail "a remote dry run forwarded --apply"
cmp -s "$SSH_PAYLOAD" "$SCRIPT" || fail "the shipped bytes are not this script"
grep -qF -- "[repair] remote rumaq-vps — dry-run" <<<"$remote_out" ||
  fail "the remote dry run did not say what it was doing: $remote_out"
pass "--remote ships this script to rumaq-vps and runs it as rumaq-scraper, dry-run by default"

ssh_run --remote ahaqqu@rumaq-vps
[ "$remote_status" -eq 0 ] || fail "a user@host destination was refused: $remote_out"
[ "$(sed -n '3p' "$SSH_ARGV")" = "ahaqqu@rumaq-vps" ] ||
  fail "a user@host destination was not passed through"
pass "--remote accepts user@host"

ssh_run --remote rumaq-vps --apply
[ "$remote_status" -eq 0 ] || fail "the remote apply wrapper failed: $remote_out"
[[ "$(sed -n '4p' "$SSH_ARGV")" == *"--apply"* ]] || fail "remote --apply was not forwarded"
pass "--remote --apply forwards the mode over the same command"

# The shipped body must be runnable shell, not just the right string: decode it
# and run it here with `sudo -u` dropped and the box's state dir pointed at a
# fixture. That exercises the base64 round-trip, the body's quoting and the
# forwarded mode end to end, with no network.
remoteState="$WORK/remote"
mkdir -p "$remoteState"
catalog_fixture "$remoteState/catalog.json" 62700 62700 '"1kg"' "fitmee-beras-porang----1kg"
ssh_run --remote rumaq-vps --apply
[ "$remote_status" -eq 0 ] || fail "the remote apply wrapper failed: $remote_out"
local_body=$(sed -n '4p' "$SSH_ARGV" |
  sed -e 's#sudo -u rumaq-scraper ##' -e "s#/var/lib/rumaq-scraper#$remoteState#g")
body_out=$(bash -c "$local_body" 2>&1) ||
  fail "the shipped remote body is not runnable shell: $body_out"
grep -qF -- "[repair] ok — fitmee-beras-porang----1kg" <<<"$body_out" ||
  fail "the shipped remote body did not repair the fixture: $body_out"
grep -qF -- '"lastPrice": 206100' "$remoteState/catalog.json" ||
  fail "the shipped remote body did not write the anchor"
pass "the shipped remote body decodes and runs (base64 round-trip, quoting, --apply)"

for code in 1 3 4 5; do
  relayed=0
  SSH_EXIT="$code" PATH="$STUB_DIR:$PATH" SSH_ARGV="$SSH_ARGV" SSH_PAYLOAD="$SSH_PAYLOAD" \
    "$SCRIPT" --remote rumaq-vps >/dev/null 2>&1 || relayed=$?
  [ "$relayed" -eq "$code" ] || fail "the remote exit code $code was relayed as $relayed"
done
pass "--remote relays the remote exit code (1, 3, 4, 5)"

ssh_failed=0
SSH_EXIT=255 PATH="$STUB_DIR:$PATH" SSH_ARGV="$SSH_ARGV" SSH_PAYLOAD="$SSH_PAYLOAD" \
  "$SCRIPT" --remote rumaq-vps >"$WORK/ssh-failed.out" 2>&1 || ssh_failed=$?
[ "$ssh_failed" -eq 255 ] || fail "an ssh failure was relayed as $ssh_failed"
grep -qF -- "ssh to rumaq-vps failed" "$WORK/ssh-failed.out" ||
  fail "an ssh failure was not named: $(cat "$WORK/ssh-failed.out")"
pass "--remote names an ssh connection failure"

printf '\n✓ repair-catalog guard holds\n'
