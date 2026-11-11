#!/usr/bin/env bash
# scripts/repair-catalog.sh — the guarded 1 kg Fitmee catalog-anchor repair
# (issue #116, DESIGN-116-SIZED-KEY.md §5.1/§6.3).
#
# Fitmee Beras Porang sells as a 280 g pack (62,700) and a 1 kg pack (206,100).
# After the sizeless-key bug the local catalog's 1 kg entry kept the 280 g
# price, so the 1 kg item's own anchor says 62,700. The anchor is gate 5's
# price-ratio plausibility input: a 3.29x gap between the item and its own
# anchor flags a *correct* match on the first post-guard run. This script
# repairs exactly that anchor and nothing else.
#
# The guard (all four must hold, or nothing is written and the exit is
# non-zero — the script never guesses):
#
#   1. the entry is in the Fitmee Beras Porang family (by key or by name);
#   2. the entry's key spells its unit segment "1kg" — the entry's own
#      spelling is printed, and any other 1 kg spelling (`1-kg`, `1000gram`,
#      …) is reported, not rewritten: the publication uses the entry's own
#      key, so accepting that spelling (or a re-key) is an owner decision;
#   3. entry.unit === "1kg";
#   4. entry.lastPrice === 62700 and lastEffectiveUnitPrice is 62700 or null.
#
# It sets lastPrice and lastEffectiveUnitPrice to 206100. Values already at
# 206100/206100 are a no-op (exit 0). Every other value (and a key/unit that
# does not confirm the anchor) is reported with exit 5 and no write.
#
# Never touched: lastSeenAt, appearanceCount, firstSeenAt, storesFound, any
# other entry (the sizeless `----` entry included), and the canonical index —
# it is printed read-only for the Branch A/B evidence and never written.
#
# Write discipline (--apply): `flock -n` on <state-dir>/run.lock (refuse when a
# nightly/on-demand run holds it), a `catalog.json.bak-<UTC>` backup, a temp
# file in the same directory plus rename, owner/mode preserved, then a reload
# that must show the same entry set with exactly the two fields changed.
# Before/after sha256 are printed.
#
# Usage:
#   ./scripts/repair-catalog.sh --remote rumaq-vps             # dry run (default)
#   ./scripts/repair-catalog.sh --remote rumaq-vps --apply     # repair
#   ./scripts/repair-catalog.sh --state-dir <dir> [--apply]    # tests / a local copy
#
# `--remote` ships THIS file over ssh and runs it as the scraper user
# (`sudo -u rumaq-scraper`) against /var/lib/rumaq-scraper, so the bytes that
# run are the bytes under test: nothing is installed on the box and nothing is
# left behind. The sudo password prompt is the usual one over the TTY.
#
# The JSON is read and edited with the repo's runtime (bun, or node) — never
# jq, which the box does not have. The editor is embedded below and written to
# a temp file at startup; it is one file on purpose, so remote mode has exactly
# one thing to ship.
#
# Exit codes: 0 repaired / already repaired / dry run that would repair (no
#             writes); 1 write or verification failure (the catalog is left, or
#             restored, unchanged); 2 usage; 3 run.lock is held; 4 state error
#             (missing state dir or catalog, corrupt JSON, no JS runtime);
#             5 guard refusal (nothing written).
set -euo pipefail

# The box's state dir (ahaqqu/vps `dir|/var/lib/rumaq-scraper`), the user that
# owns it, and the one anchor this script knows how to repair. The product is
# deliberately one family: this is an anchor repair, not a catalog editor.
DEFAULT_STATE_DIR=/var/lib/rumaq-scraper
SERVICE_USER=rumaq-scraper
DAMAGED_PRICE=62700
ANCHOR_PRICE=206100

MODE=dry-run
MODE_SET=false
STATE_DIR=
HOST=
WORK_DIR=
PROG_FILE=
RESULT_FILE=
TMP_FILE=

usage() {
  cat <<'USAGE'
Usage: scripts/repair-catalog.sh --remote <host> [--apply]
       scripts/repair-catalog.sh --state-dir <dir> [--apply]

  --dry-run    default: report the guard and the planned repair, write nothing
  --apply      write the two anchor fields behind the guard (lock, backup,
               temp file + rename, reload verification)
  --state-dir  the state directory to read (tests, or a local copy of the box's)
  --remote     ssh to <host> and run this same script as rumaq-scraper against
               /var/lib/rumaq-scraper (read/write the remote state as that user)

Exactly one of --state-dir / --remote is required.

Exit codes: 0 ok / no-op / dry run · 1 write or verification failure · 2 usage ·
            3 run.lock held · 4 state error · 5 guard refusal (nothing written)
USAGE
}

die() { # <exit-code> <message…>
  local code=$1
  shift
  printf '[repair] %s\n' "$*" >&2
  exit "$code"
}

cleanup() {
  if [ -n "$TMP_FILE" ]; then
    rm -f -- "$TMP_FILE"
  fi
  if [ -n "$WORK_DIR" ]; then
    rm -rf -- "$WORK_DIR"
  fi
}

# --- arguments -------------------------------------------------------------
while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run)
      [ "$MODE_SET" = false ] || [ "$MODE" = dry-run ] ||
        die 2 "--dry-run and --apply are mutually exclusive"
      MODE=dry-run
      MODE_SET=true
      ;;
    --apply)
      [ "$MODE_SET" = false ] || [ "$MODE" = apply ] ||
        die 2 "--dry-run and --apply are mutually exclusive"
      MODE=apply
      MODE_SET=true
      ;;
    --state-dir)
      [ "$#" -ge 2 ] || die 2 "--state-dir needs a directory argument"
      STATE_DIR=$2
      shift
      ;;
    --remote)
      [ "$#" -ge 2 ] || die 2 "--remote needs a host argument"
      HOST=$2
      shift
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      die 2 "unknown argument '$1' (see --help)"
      ;;
  esac
  shift
done

if [ -n "$STATE_DIR" ] && [ -n "$HOST" ]; then
  die 2 "--state-dir and --remote are mutually exclusive"
fi
if [ -z "$STATE_DIR" ] && [ -z "$HOST" ]; then
  die 2 "choose a target: --state-dir <dir> (local) or --remote <host> (the box)"
fi

# --- remote mode: ship this file to the box and run it as the scraper user ---
#
# The remote state dir is owned rumaq-scraper:rumaq-scraper (mode 755), so a
# root-owned write would break the next saveCatalog. The body is base64 (with a
# marker the tests can find) because the sudo password prompt needs a TTY, and
# a TTY would corrupt a script streamed on stdin. `env -u TMPDIR` keeps a local
# caller's temp path from leaking into the remote run.
if [ -n "$HOST" ]; then
  command -v ssh >/dev/null 2>&1 || die 4 "ssh is required for --remote"
  command -v base64 >/dev/null 2>&1 || die 4 "base64 is required for --remote"
  self=${BASH_SOURCE[0]}
  [ -r "$self" ] || die 4 "cannot read $self to ship it to $HOST"

  # The body carries no quotes of its own: the base64 alphabet needs none, and
  # the marker lets the tests extract the shipped bytes from a stubbed ssh.
  encoded=$(base64 <"$self" | tr -d '\n')
  remote="sudo -u $SERVICE_USER bash -c 'cd $DEFAULT_STATE_DIR 2>/dev/null; "
  remote+="printf %s REPAIR_CATALOG_B64:$encoded | sed s/^REPAIR_CATALOG_B64:// | base64 -d"
  remote+=" | env -u TMPDIR bash -s -- --state-dir $DEFAULT_STATE_DIR"
  if [ "$MODE" = apply ]; then
    remote+=" --apply"
  fi
  remote+="'"

  printf '[repair] remote %s — %s %s as %s (sudo, one password prompt)\n' \
    "$HOST" "$MODE" "$DEFAULT_STATE_DIR" "$SERVICE_USER"
  status=0
  ssh -t "$HOST" "$remote" || status=$?
  if [ "$status" -eq 255 ]; then
    printf '[repair] ssh to %s failed (see above)\n' "$HOST" >&2
  fi
  exit "$status"
fi

# --- local mode ------------------------------------------------------------
STATE_DIR=$(cd -- "$STATE_DIR" 2>/dev/null && pwd) ||
  die 4 "state dir '${STATE_DIR}' does not exist or is not a directory"
CATALOG="$STATE_DIR/catalog.json"
INDEX="$STATE_DIR/canonical-index.json" # read-only: printed, never written
LOCK="$STATE_DIR/run.lock"

[ -f "$CATALOG" ] || die 4 "catalog not found: $CATALOG (is '$STATE_DIR' the scraper's state dir?)"
[ -r "$CATALOG" ] || die 4 "catalog is not readable: $CATALOG"
command -v flock >/dev/null 2>&1 || die 4 "flock is required (the nightly unit locks run.lock with it)"

# The editor runs on the repo's runtime. `--no-env-file` keeps bun from loading
# a .env (env values are operator-owned files, never this script's input).
RUNTIME=()
if command -v bun >/dev/null 2>&1; then
  RUNTIME=(bun --no-env-file)
elif command -v node >/dev/null 2>&1; then
  RUNTIME=(node)
elif [ -x /usr/bin/bun ]; then
  RUNTIME=(/usr/bin/bun --no-env-file)
elif [ -x /usr/bin/node ]; then
  RUNTIME=(/usr/bin/node)
else
  die 4 "no JavaScript runtime found (bun or node) — this script never uses jq"
fi

# The pipeline never sets TMPDIR for its own runs; a caller's scoped TMPDIR may
# not be writable (or may not exist on the box), so fall back to /tmp.
TMP_BASE=${TMPDIR:-/tmp}
if [ ! -d "$TMP_BASE" ] || [ ! -w "$TMP_BASE" ]; then
  TMP_BASE=/tmp
fi
WORK_DIR=$(mktemp -d "$TMP_BASE/rumaq-repair-catalog.XXXXXX") ||
  die 4 "cannot create a temp dir under $TMP_BASE"
PROG_FILE="$WORK_DIR/program.mjs"
RESULT_FILE="$WORK_DIR/plan.env"
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP

cat >"$PROG_FILE" <<'REPAIR_CATALOG_PROGRAM'
// repair-catalog.sh's catalog reader/editor. catalog.json is the pipeline's
// own JSON (saveCatalog writes JSON.stringify(catalog, null, 2) + "\n"), so the
// edit is parse -> guarded mutation -> re-serialize: no regex, no jq. Every
// command prints its own report; the shell owns the write sequence (lock,
// backup, temp file, rename) and the exit codes.
import { createHash } from 'node:crypto'
import { readFileSync, statSync, writeFileSync } from 'node:fs'

// The one product family this script knows: its key prefix and its readable
// label for the report.
const FAMILY_KEY_PREFIX = 'fitmee'
const FAMILY_LABEL = 'Fitmee Beras Porang'
const TARGET_UNIT = '1kg'
const DAMAGED_PRICE = 62700
const ANCHOR_PRICE = 206100

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)

const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex')

/** Human/CLI rendering: null and absent are different, and both are printed. */
function fmt(value) {
  if (value === undefined) return 'absent'
  if (value === null) return 'null'
  if (typeof value === 'string') return JSON.stringify(value)
  return String(value)
}

/** The local matcher's key form: `name--brand--unit`, so the last `--` opens the keyed unit. */
function keyUnitSegment(key) {
  if (typeof key !== 'string') return ''
  const at = key.lastIndexOf('--')
  return at === -1 ? '' : key.slice(at + 2)
}

/** Lowercase, non-alphanumerics collapsed to `-` (a slug is the entry key's own alphabet). */
function slugish(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

/** A 1 kg unit under any spelling: used to FIND the entry, never to accept one. */
function isKgUnit(unit) {
  if (typeof unit !== 'string') return false
  const code = unit.toLowerCase().replace(/[\s_-]+/g, '')
  return (
    code === '1kg' || code === '1kilo' || code === '1000g' || code === '1000gr' || code === '1000gram'
  )
}

function inFamily(key, entry) {
  if (typeof key === 'string' && key.toLowerCase().startsWith(FAMILY_KEY_PREFIX)) return true
  return slugish(entry?.name).includes(FAMILY_KEY_PREFIX)
}

function loadCatalog(file) {
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch (cause) {
    return { error: `cannot read ${file}: ${cause.message}` }
  }
  let catalog
  try {
    catalog = JSON.parse(text)
  } catch (cause) {
    return { text, error: `${file} is not valid JSON (${cause.message}) — refusing to touch it` }
  }
  if (!isObject(catalog) || !isObject(catalog.entries)) {
    return { text, error: `${file} has no "entries" object — not a pipeline catalog` }
  }
  return { text, catalog }
}

/**
 * The whole guard, in one place. Returns a decision plus the facts the report
 * needs; `code` 5 means "report and write nothing", 0 means apply or no-op.
 */
function analyze(catalog) {
  const entries = Object.entries(catalog.entries)
  const family = entries.filter(([key, entry]) => isObject(entry) && inFamily(key, entry))
  const kg = family.filter(([key, entry]) => isKgUnit(keyUnitSegment(key)) || isKgUnit(entry.unit))
  const base = { family, entryCount: entries.length }

  if (kg.length === 0) {
    const seen = family.map(([key, entry]) => `${key} (unit ${fmt(entry.unit)})`).join(', ')
    return {
      ...base,
      code: 5,
      message:
        `no 1 kg ${FAMILY_LABEL} entry in the catalog` +
        (family.length === 0 ? ' (no family entry at all)' : ` — family entries: ${seen}`) +
        ' — nothing to repair; this script only repairs that anchor',
    }
  }
  if (kg.length > 1) {
    const seen = kg.map(([key, entry]) => `${key} (unit ${fmt(entry.unit)})`).join(', ')
    return {
      ...base,
      code: 5,
      message: `more than one 1 kg ${FAMILY_LABEL} entry — refusing to guess which anchor to repair: ${seen}`,
    }
  }

  const [key, entry] = kg[0]
  const segment = keyUnitSegment(key)
  const effective = entry.lastEffectiveUnitPrice
  const facts = { ...base, key, entry, effective }

  // The key spelling is the publication key: print it, and refuse to accept a
  // spelling the owner has not seen (DESIGN-116 §5.1: never hand-write a key).
  if (segment !== TARGET_UNIT) {
    return {
      ...facts,
      code: 5,
      message:
        `entry "${key}" spells its 1 kg unit segment as "${segment}", not "${TARGET_UNIT}" — ` +
        'the publication uses the entry\'s own key, so accepting that spelling (or a separate ' +
        're-key edit) is an owner decision; refusing to repair. Current values: ' +
        `lastPrice ${fmt(entry.lastPrice)}, lastEffectiveUnitPrice ${fmt(effective)}`,
    }
  }
  if (entry.unit !== TARGET_UNIT) {
    return {
      ...facts,
      code: 5,
      message:
        `entry "${key}" has unit ${fmt(entry.unit)}, not "${TARGET_UNIT}" — the guard does not ` +
        'confirm the anchor; refusing to repair',
    }
  }

  if (entry.lastPrice === ANCHOR_PRICE && effective === ANCHOR_PRICE) {
    return { ...facts, code: 0, decision: 'noop' }
  }
  const damaged =
    entry.lastPrice === DAMAGED_PRICE &&
    (effective === DAMAGED_PRICE || effective === null || effective === undefined)
  if (!damaged) {
    return {
      ...facts,
      code: 5,
      message:
        `entry "${key}" has lastPrice ${fmt(entry.lastPrice)} and lastEffectiveUnitPrice ` +
        `${fmt(effective)}; the guard expects ${DAMAGED_PRICE} / ${DAMAGED_PRICE}-or-null — ` +
        'never guessing, nothing written',
    }
  }
  return { ...facts, code: 0, decision: 'apply' }
}

function sizeText(size) {
  if (!isObject(size)) return 'null'
  const pack = size.packCount ?? 1
  return `${fmt(size.quantity)} ${size.unit ?? '?'}${pack > 1 ? ` x${pack}` : ''}`
}

function printCatalog(catalogPath, text, catalog, result) {
  const count = Object.keys(catalog.entries).length
  console.log(`catalog: ${catalogPath} (${count} entries, sha256 ${sha256(text)})`)
  console.log(
    `family: ${FAMILY_LABEL} — ${result.family.length} entr${result.family.length === 1 ? 'y' : 'ies'}`
  )
  const width = Math.max(0, ...result.family.map(([key]) => key.length))
  for (const [key, entry] of result.family) {
    console.log(
      `  ${key.padEnd(width)}  unit=${fmt(entry.unit)}  lastPrice=${fmt(entry.lastPrice)}  ` +
        `lastEffectiveUnitPrice=${fmt(entry.lastEffectiveUnitPrice)}  ` +
        `appearanceCount=${fmt(entry.appearanceCount)}  lastSeenAt=${fmt(entry.lastSeenAt)}  ` +
        `lastStoreSlug=${fmt(entry.lastStoreSlug)}`
    )
  }
  if (result.key !== undefined) {
    console.log(`target: ${result.key}`)
    console.log(
      `  unit=${fmt(result.entry.unit)}  lastPrice=${fmt(result.entry.lastPrice)}  ` +
        `lastEffectiveUnitPrice=${fmt(result.effective)}  appearanceCount=${fmt(result.entry.appearanceCount)}`
    )
    console.log(
      `  firstSeenAt=${fmt(result.entry.firstSeenAt)}  lastSeenAt=${fmt(result.entry.lastSeenAt)}  ` +
        `lastStoreSlug=${fmt(result.entry.lastStoreSlug)}  ` +
        `storesFound=${fmt(Array.isArray(result.entry.storesFound) ? result.entry.storesFound.length : result.entry.storesFound)}`
    )
  }
}

/** The index cache is `{fetchedAt, index:{…}}`; a bare snapshot is accepted too. */
function readIndex(indexPath) {
  let text
  try {
    text = readFileSync(indexPath, 'utf8')
  } catch (cause) {
    if (cause.code === 'ENOENT') return { missing: true }
    return { error: cause.message }
  }
  try {
    const parsed = JSON.parse(text)
    const snapshot = isObject(parsed.index) ? parsed.index : parsed
    return {
      fetchedAt: parsed.fetchedAt,
      indexVersion: snapshot?.indexVersion ?? parsed.indexVersion,
      products: Array.isArray(snapshot?.products) ? snapshot.products : [],
    }
  } catch (cause) {
    return { error: `not valid JSON (${cause.message})` }
  }
}

function printIndex(indexPath) {
  const index = readIndex(indexPath)
  if (index.missing) {
    console.log(
      `index (read-only): ${indexPath} — missing; skipped (this script never writes the index)`
    )
    return
  }
  if (index.error) {
    console.log(`index (read-only): ${indexPath} — unreadable (${index.error}); skipped`)
    return
  }
  const products = index.products.filter(isObject)
  const rows = products.filter(
    (product) =>
      String(product.productKey ?? '')
        .toLowerCase()
        .startsWith(FAMILY_KEY_PREFIX) || slugish(product.canonicalName).includes(FAMILY_KEY_PREFIX)
  )
  const sizeless = products.filter((product) => keyUnitSegment(String(product.productKey ?? '')) === '')
  console.log(
    `index (read-only): ${indexPath} — indexVersion ${fmt(index.indexVersion)}, ` +
      `fetchedAt ${fmt(index.fetchedAt)}, ${products.length} products`
  )
  console.log(`  ${FAMILY_LABEL} rows (${rows.length}):`)
  const width = Math.max(0, ...rows.map((product) => String(product.productKey ?? '').length))
  for (const product of rows) {
    console.log(
      `    ${String(product.productKey ?? '').padEnd(width)}  ` +
        `"${String(product.canonicalName ?? '')}"  size=${sizeText(product.size)}  ` +
        `status=${fmt(product.status)}  metadataVersion=${fmt(product.metadataVersion)}`
    )
  }
  console.log(
    `  sizeless-key products: ${sizeless.length} of ${products.length} (an empty keyed unit is ` +
      'never a sized target — contract §6.4)'
  )
}

function shellQuote(value) {
  return `'${String(value).split("'").join("'\\''")}'`
}

/** null and absent are different values and are reported as such. */
const edge = (value) => (value === undefined ? 'absent' : value === null ? 'null' : String(value))

function writeResult(file, fields) {
  const lines = Object.entries(fields).map(([name, value]) => `${name}=${shellQuote(value)}`)
  writeFileSync(file, `${lines.join('\n')}\n`, { encoding: 'utf8', flag: 'wx' })
}

/** Record every JSON path whose value differs, so "exactly two fields" is checkable. */
function collectChanges(path, before, after, out) {
  if (isObject(before) && isObject(after)) {
    const keys = new Set([...Object.keys(before), ...Object.keys(after)])
    for (const key of [...keys].sort()) {
      collectChanges(`${path}.${key}`, before[key], after[key], out)
    }
    return
  }
  if (Array.isArray(before) && Array.isArray(after)) {
    if (JSON.stringify(before) !== JSON.stringify(after)) out.push(path)
    return
  }
  if (before !== after) out.push(path)
}

function main(argv) {
  const [command, ...rest] = argv

  if (command === 'plan') {
    const [catalogPath, indexPath, resultPath] = rest
    const loaded = loadCatalog(catalogPath)
    if (loaded.error) {
      console.error(`[repair] ${loaded.error}`)
      return 4
    }
    const result = analyze(loaded.catalog)
    printCatalog(catalogPath, loaded.text, loaded.catalog, result)
    printIndex(indexPath)
    if (result.code !== 0) {
      console.log(`[repair] refused — ${result.message}`)
      return result.code
    }
    console.log(`plan: ${result.decision === 'noop' ? 'none' : 'repair'} — ${result.key}`)
    if (result.decision === 'apply') {
      console.log(`  lastPrice: ${fmt(result.entry.lastPrice)} → ${ANCHOR_PRICE}`)
      console.log(`  lastEffectiveUnitPrice: ${fmt(result.effective)} → ${ANCHOR_PRICE}`)
    }
    writeResult(resultPath, {
      REPAIR_DECISION: result.decision,
      REPAIR_KEY: result.key,
      REPAIR_BEFORE_SHA: sha256(loaded.text),
      REPAIR_LAST_PRICE: result.entry.lastPrice,
      REPAIR_EFFECTIVE: edge(result.effective),
    })
    return 0
  }

  if (command === 'write') {
    const [catalogPath, tempPath, expectedSha] = rest
    const loaded = loadCatalog(catalogPath)
    if (loaded.error) {
      console.error(`[repair] ${loaded.error}`)
      return 4
    }
    const actual = sha256(loaded.text)
    if (actual !== expectedSha) {
      console.error(
        `[repair] ${catalogPath} changed between the plan and the write ` +
          `(sha256 ${actual}, planned ${expectedSha}) — refusing to write`
      )
      return 1
    }
    const result = analyze(loaded.catalog)
    if (result.code !== 0 || result.decision !== 'apply') {
      console.error(
        `[repair] the guard no longer confirms the anchor (${result.message ?? result.decision}) — refusing to write`
      )
      return 5
    }
    result.entry.lastPrice = ANCHOR_PRICE
    result.entry.lastEffectiveUnitPrice = ANCHOR_PRICE
    let mode = 0o600
    try {
      mode = statSync(catalogPath).mode & 0o7777
    } catch {
      // The shell restores the authoritative mode after this write.
    }
    try {
      writeFileSync(tempPath, `${JSON.stringify(loaded.catalog, null, 2)}\n`, {
        encoding: 'utf8',
        flag: 'wx', // never overwrite (or follow) an existing path
        mode,
      })
    } catch (cause) {
      console.error(`[repair] cannot write ${tempPath}: ${cause.message}`)
      return 1
    }
    return 0
  }

  if (command === 'verify') {
    const [beforePath, afterPath, key, expectedSha] = rest
    const before = loadCatalog(beforePath)
    if (before.error) {
      console.error(`[repair] ${before.error}`)
      return 1
    }
    const beforeSha = sha256(before.text)
    if (beforeSha !== expectedSha) {
      console.error(
        `[repair] the backup is not the pre-apply catalog (sha256 ${beforeSha}, expected ${expectedSha})`
      )
      return 1
    }
    const after = loadCatalog(afterPath)
    if (after.error) {
      console.error(`[repair] ${after.error}`)
      return 1
    }
    const beforeKeys = Object.keys(before.catalog.entries).sort()
    const afterKeys = Object.keys(after.catalog.entries).sort()
    if (
      beforeKeys.length !== afterKeys.length ||
      beforeKeys.some((entryKey, index) => entryKey !== afterKeys[index])
    ) {
      console.error(
        `[repair] the entry set changed: ${beforeKeys.length} → ${afterKeys.length} entries`
      )
      return 1
    }
    const changed = []
    for (const entryKey of beforeKeys) {
      collectChanges(
        `entries.${entryKey}`,
        before.catalog.entries[entryKey],
        after.catalog.entries[entryKey],
        changed
      )
    }
    const expected = [`entries.${key}.lastEffectiveUnitPrice`, `entries.${key}.lastPrice`].sort()
    if (changed.length !== expected.length || changed.some((path, index) => path !== expected[index])) {
      console.error(
        `[repair] expected exactly ${expected.join(' and ')} to change, got ` +
          `${changed.length === 0 ? 'nothing' : changed.join(', ')}`
      )
      return 1
    }
    const entry = after.catalog.entries[key]
    if (
      !isObject(entry) ||
      entry.lastPrice !== ANCHOR_PRICE ||
      entry.lastEffectiveUnitPrice !== ANCHOR_PRICE
    ) {
      console.error(
        `[repair] ${key} does not hold ${ANCHOR_PRICE}/${ANCHOR_PRICE} after the write ` +
          `(lastPrice ${fmt(entry?.lastPrice)}, lastEffectiveUnitPrice ${fmt(entry?.lastEffectiveUnitPrice)})`
      )
      return 1
    }
    console.log(
      `[repair] verified ${afterPath}: ${afterKeys.length} entries; only ` +
        `${key}.lastPrice and ${key}.lastEffectiveUnitPrice changed ` +
        `(sha256 ${sha256(after.text)})`
    )
    return 0
  }

  console.error(`[repair] unknown editor command '${command}'`)
  return 2
}

process.exitCode = main(process.argv.slice(2))
REPAIR_CATALOG_PROGRAM

# --- lock: one repair at a time, and never during a run ---------------------
#
# A dry run only reads, so it opens an existing run.lock read-only (flock works
# on any fd); --apply creates the file the nightly unit flocks. Either way a
# held lock means a run is in progress, and a repair must not race it.
LOCK_STATE=absent
if [ -e "$LOCK" ]; then
  exec 9<"$LOCK" || die 4 "cannot open $LOCK"
elif [ "$MODE" = apply ]; then
  exec 9>>"$LOCK" || die 4 "cannot create $LOCK"
fi
if [ -e "$LOCK" ] || [ "$MODE" = apply ]; then
  flock -n 9 || die 3 "$LOCK is held — a nightly or on-demand run is in progress; retry after it ends"
  LOCK_STATE=acquired
fi
# (fd 9 stays open for this process's lifetime: the lock is released on exit.)

MODE_LABEL=$MODE
if [ "$MODE" = dry-run ]; then
  MODE_LABEL="dry-run (no writes)"
fi
printf 'repair-catalog: %s — %s\n' "$MODE_LABEL" "$STATE_DIR"
printf '  running as %s (uid %s, gid %s)\n' \
  "$(id -un 2>/dev/null || id -u)" "$(id -u)" "$(id -g)"
if [ "$LOCK_STATE" = acquired ]; then
  printf '  run.lock: acquired (flock -n, no run in progress)\n'
else
  printf '  run.lock: absent (no run in progress)\n'
fi

# --- report + guard --------------------------------------------------------
status=0
"${RUNTIME[@]}" "$PROG_FILE" plan "$CATALOG" "$INDEX" "$RESULT_FILE" </dev/null || status=$?
case "$status" in
  0) ;;
  5) exit 5 ;;
  4) exit 4 ;;
  *) die 1 "the catalog reader failed (exit $status)" ;;
esac

# shellcheck disable=SC1090 # a generated key=value file, ours and mode 0600
. "$RESULT_FILE"

if [ "$REPAIR_DECISION" = noop ]; then
  printf '[repair] no-op — %s is already %s/%s; nothing to write\n' \
    "$REPAIR_KEY" "$ANCHOR_PRICE" "$ANCHOR_PRICE"
  exit 0
fi

if [ "$MODE" = dry-run ]; then
  printf '[repair] dry-run — nothing written (catalog sha256 %s)\n' "$REPAIR_BEFORE_SHA"
  printf '  --apply would write catalog.json.bak-<UTC> first, then replace the two anchor fields\n'
  exit 0
fi

# --- apply: backup, temp + rename, reload verification ----------------------
uid=$(stat -c %u -- "$CATALOG") || die 1 "cannot stat $CATALOG"
gid=$(stat -c %g -- "$CATALOG") || die 1 "cannot stat $CATALOG"
mode=$(stat -c %a -- "$CATALOG") || die 1 "cannot stat $CATALOG"

BACKUP="$CATALOG.bak-$(date -u +%Y%m%dT%H%M%SZ)"
if [ -e "$BACKUP" ]; then
  die 1 "backup $BACKUP already exists — refusing to overwrite it"
fi
cp -p -- "$CATALOG" "$BACKUP" || die 1 "cannot write the backup $BACKUP"
printf '[repair] backup: %s (sha256 %s)\n' "$BACKUP" "$REPAIR_BEFORE_SHA"

# Same directory, same filesystem, and the pipeline's own atomic-temp shape
# (<target>.tmp-<pid>-<ts>) so a crashed repair is reaped by the next save.
TMP_FILE="$CATALOG.tmp-$$-$(date +%s)"
"${RUNTIME[@]}" "$PROG_FILE" write "$CATALOG" "$TMP_FILE" "$REPAIR_BEFORE_SHA" </dev/null ||
  die 1 "writing the repaired temp file failed — catalog.json is untouched"

# Preserve owner/mode: the temp was created by this user, so only the mode can
# differ (a root-run repair still has to restore the scraper's ownership).
chmod -- "$mode" "$TMP_FILE" || die 1 "cannot set mode $mode on the temp file"
if [ "$(id -u)" -eq 0 ]; then
  chown -- "$uid:$gid" "$TMP_FILE" || die 1 "cannot preserve owner $uid:$gid on the temp file"
fi
[ "$(stat -c %u -- "$TMP_FILE")" = "$uid" ] || die 1 "the temp file's owner is not uid $uid"
[ "$(stat -c %g -- "$TMP_FILE")" = "$gid" ] || die 1 "the temp file's group is not gid $gid"
[ "$(stat -c %a -- "$TMP_FILE")" = "$mode" ] || die 1 "the temp file's mode is not $mode"
printf '[repair] temp: %s (owner %s:%s, mode %s)\n' "$TMP_FILE" "$uid" "$gid" "$mode"

"${RUNTIME[@]}" "$PROG_FILE" verify "$BACKUP" "$TMP_FILE" "$REPAIR_KEY" "$REPAIR_BEFORE_SHA" </dev/null ||
  die 1 "the temp file failed verification — catalog.json is untouched"

mv -- "$TMP_FILE" "$CATALOG" || die 1 "renaming the temp file over $CATALOG failed"
TMP_FILE=
printf '[repair] renamed: %s (owner %s:%s, mode %s preserved)\n' "$CATALOG" "$uid" "$gid" "$mode"

if ! "${RUNTIME[@]}" "$PROG_FILE" verify "$BACKUP" "$CATALOG" "$REPAIR_KEY" "$REPAIR_BEFORE_SHA" </dev/null; then
  if cp -p -- "$BACKUP" "$CATALOG"; then
    die 1 "the reloaded catalog failed verification — the backup $BACKUP was restored"
  fi
  die 1 "the reloaded catalog failed verification and the restore failed — restore $BACKUP by hand"
fi

printf '[repair] ok — %s: lastPrice %s → %s, lastEffectiveUnitPrice %s → %s\n' \
  "$REPAIR_KEY" "$REPAIR_LAST_PRICE" "$ANCHOR_PRICE" "$REPAIR_EFFECTIVE" "$ANCHOR_PRICE"
