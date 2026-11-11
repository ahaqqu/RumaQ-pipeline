#!/usr/bin/env bash
# scripts/test/repair-catalog.sh — offline tests for scripts/repair-catalog.sh.
#
# Fixture-driven, no network, no box: every case builds a catalog.json in a temp
# state dir and drives the real script. Coverage:
#
#   dry run     exit 0; catalog bytes, backups and temps unchanged; the entry
#               key, its current values, the planned repair, the index rows and
#               the sha256 are printed;
#   --apply     exactly the two anchor fields change (proved by an independent
#               JSON diff, not by the script's own verification), the entry
#               count and every unrelated field/entry stay identical, the
#               backup is the pre-apply bytes, owner/mode survive, the inode
#               changes (temp file + rename, never an in-place write), the
#               reload verification passes, before/after sha256 are printed;
#   no-op       206100/206100 exits 0 with no backup and no write;
#   refusals    wrong price, wrong effective, wrong unit, a 1 kg spelling other
#               than "1kg", two 1 kg family entries, no 1 kg entry, corrupt
#               JSON, a non-catalog, a missing catalog, a held run.lock: all
#               non-zero with the catalog byte-identical and no backup;
#   usage       no target, both targets, a flag without its value, an unknown
#               flag, both modes: exit 2;
#   index       the Fitmee rows are printed read-only and canonical-index.json
#               is never written;
#   --remote    a stubbed ssh proves the shipped bytes are this file, the run
#               is `sudo -u rumaq-scraper` against /var/lib/rumaq-scraper,
#               --apply is forwarded only when asked, and the remote exit code
#               is relayed.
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

sha_of() { # <file>
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum -- "$1" | cut -d' ' -f1
  else
    shasum -a 256 -- "$1" | cut -d' ' -f1
  fi
}

# --- fixtures ---------------------------------------------------------------
#
# The box-shaped catalog: the target, the 280 g entry, the sizeless `----`
# entry, another product's 1 kg entry (a repair must never touch it) and an
# entry whose name needs JSON escapes (a re-serialize must preserve them).
#
# catalog_fixture <file> <lastPrice> <lastEffectiveUnitPrice> <unit-json> <key> [<extra-entry-json>]
catalog_fixture() {
  local file=$1 price=$2 effective=$3 unit=$4 key=$5 extra=${6:-}
  local extra_line=
  if [ -n "$extra" ]; then
    extra_line=",$extra"
  fi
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
    }$extra_line
  }
}
EOF
}

# A canonical-index cache file shaped like the box's: metadata next to the
# snapshot it describes (`{fetchedAt, generatedAt, indexVersion, index}`).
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

# --- 1. dry run on a damaged catalog ----------------------------------------
dryState="$WORK/dry"
mkdir -p "$dryState"
catalog_fixture "$dryState/catalog.json" 62700 62700 '"1kg"' "fitmee-beras-porang----1kg"
before_copy="$WORK/dry-before.json"
cp -p "$dryState/catalog.json" "$before_copy"

dry_out="$("$SCRIPT" --state-dir "$dryState" 2>&1)" || fail "the dry run exited non-zero: $dry_out"
cmp -s "$dryState/catalog.json" "$before_copy" || fail "the dry run changed catalog.json"
[ -z "$(find "$dryState" -maxdepth 1 -name 'catalog.json.bak-*' -print -quit)" ] ||
  fail "the dry run wrote a backup"
[ -z "$(find "$dryState" -maxdepth 1 -name 'catalog.json.tmp-*' -print -quit)" ] ||
  fail "the dry run left a temp file"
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
pass "dry run prints the target key, current values and planned repair; writes nothing"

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
actual_diff="$(bun "$WORK/diff.mjs" "$apply_before" "$applyState/catalog.json")" ||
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
pass "--apply changes only the two anchor fields, backs up, preserves owner/mode and verifies the reload"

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

# --- 4. guard refusals: non-zero, nothing written ------------------------------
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

refusal_state() { # <name> — a fresh state dir with the standard fixture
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
catalog_fixture "$state/catalog.json" 62700 62700 '"1kg"' "fitmee-beras-porang----1kg" \
  '"fitmee-beras-porang--fitmee--1kg": {"productKey": "fitmee-beras-porang--fitmee--1kg", "name": "Fitmee Beras Porang", "unit": "1kg", "lastPrice": 62700, "lastEffectiveUnitPrice": 62700}'
expect_refusal "two 1 kg family entries are refused instead of guessed" "$state" 5 \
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

# --- 5. usage errors ----------------------------------------------------------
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

# --- 6. the canonical index is printed, never written -------------------------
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
  "sizeless-key products: 1 of 2"; do
  grep -qF -- "$expected" <<<"$index_out" || {
    printf '%s\n' "$index_out" >&2
    fail "the index report did not contain '$expected'"
  }
done
[ "$(sha_of "$indexState/canonical-index.json")" = "$index_sha" ] ||
  fail "the script wrote canonical-index.json"
pass "the Fitmee index rows are printed read-only and the index is never written"

# --- 7. --remote: the shipped bytes, the sudo user, the forwarded mode --------
# ssh is stubbed: it records its argv and decodes the shipped payload from the
# marker, so the assembly is proved without a network or a box.
mkdir -p "$WORK/bin"
cat >"$WORK/bin/ssh" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$@" >"$SSH_ARGV"
if [[ "${3:-}" =~ REPAIR_CATALOG_B64:([A-Za-z0-9+/=]+) ]]; then
  printf '%s' "${BASH_REMATCH[1]}" | base64 -d >"$SSH_PAYLOAD"
fi
exit "${SSH_EXIT:-0}"
STUB
chmod +x "$WORK/bin/ssh"
PATH="$WORK/bin:$PATH"
export PATH SSH_ARGV="$WORK/argv" SSH_PAYLOAD="$WORK/payload"

remote_status=0
remote_out="$("$SCRIPT" --remote rumaq-vps 2>&1)" || remote_status=$?
[ "$remote_status" -eq 0 ] || fail "the remote dry run exited $remote_status: $remote_out"
[ "$(sed -n '1p' "$SSH_ARGV")" = "-t" ] ||
  fail "remote mode did not request a TTY (the sudo password prompt needs it)"
[ "$(sed -n '2p' "$SSH_ARGV")" = "rumaq-vps" ] || fail "remote mode did not use the given host"
remote_cmd="$(sed -n '3p' "$SSH_ARGV")"
[[ "$remote_cmd" == *"sudo -u rumaq-scraper"* ]] ||
  fail "remote mode does not run as rumaq-scraper: $remote_cmd"
[[ "$remote_cmd" == *"--state-dir /var/lib/rumaq-scraper"* ]] ||
  fail "remote mode does not use the box's state dir: $remote_cmd"
[[ "$remote_cmd" != *"--apply"* ]] || fail "a remote dry run forwarded --apply"
cmp -s "$SSH_PAYLOAD" "$SCRIPT" || fail "the shipped bytes are not this script"
grep -qF -- "[repair] remote rumaq-vps — dry-run" <<<"$remote_out" ||
  fail "the remote dry run did not say what it was doing: $remote_out"
pass "--remote ships this script to rumaq-vps and runs it as rumaq-scraper, dry-run by default"

"$SCRIPT" --remote rumaq-vps --apply >/dev/null 2>&1 || fail "the remote apply wrapper failed"
[[ "$(sed -n '3p' "$SSH_ARGV")" == *"--apply"* ]] || fail "remote --apply was not forwarded"
pass "--remote --apply forwards the mode over the same command"

# The shipped body must be runnable shell, not just the right string: decode it
# and run it here with `sudo -u` dropped and the box's state dir pointed at a
# fixture. That exercises the base64 round-trip, the body's quoting and the
# forwarded mode end to end, with no network.
remoteState="$WORK/remote"
mkdir -p "$remoteState"
catalog_fixture "$remoteState/catalog.json" 62700 62700 '"1kg"' "fitmee-beras-porang----1kg"
"$SCRIPT" --remote rumaq-vps --apply >/dev/null 2>&1 || fail "the remote apply wrapper failed"
local_body=$(sed -n '3p' "$SSH_ARGV" |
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
  SSH_EXIT="$code" "$SCRIPT" --remote rumaq-vps >/dev/null 2>&1 || relayed=$?
  [ "$relayed" -eq "$code" ] || fail "the remote exit code $code was relayed as $relayed"
done
pass "--remote relays the remote exit code (1, 3, 4, 5)"

ssh_failed=0
SSH_EXIT=255 "$SCRIPT" --remote rumaq-vps >"$WORK/ssh-failed.out" 2>&1 || ssh_failed=$?
[ "$ssh_failed" -eq 255 ] || fail "an ssh failure was relayed as $ssh_failed"
grep -qF -- "ssh to rumaq-vps failed" "$WORK/ssh-failed.out" ||
  fail "an ssh failure was not named: $(cat "$WORK/ssh-failed.out")"
pass "--remote names an ssh connection failure"

printf '\n✓ repair-catalog guard holds\n'
