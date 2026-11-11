#!/usr/bin/env bash
# scripts/repair-catalog.sh — the guarded 1 kg Fitmee catalog-anchor repair
# (issue #116, DESIGN-116-SIZED-KEY.md §5.1/§6.3).
#
# Fitmee Beras Porang sells as a 280 g pack (62,700) and a 1 kg pack (206,100).
# After the sizeless-key bug the local catalog's 1 kg entry kept the 280 g
# price, so the 1 kg item's own anchor says 62,700. The anchor is gate 5's
# price-ratio plausibility input and the verifier's price hint: a 3.29x gap
# between the item and its own anchor flags a *correct* match on the first
# post-guard run. This script repairs exactly that anchor and nothing else.
#
# The guard (all four must hold, or nothing is written and the exit is
# non-zero — the script never guesses):
#
#   1. the entry is Fitmee Beras Porang: the full family (fitmee + beras +
#      porang) must appear across the key, name, brand and nameVariants (for
#      an index row: key, canonical name, brand and alias names). A same-brand
#      different product — `fitmee-saus----1kg` — is reported, never repaired;
#   2. the entry's key spells its unit segment exactly "1kg" — the entry's own
#      spelling is printed, and any other 1 kg spelling (`1-kg`, `1000gram`,
#      …) is reported, not rewritten: the publication uses the entry's own
#      key, so accepting that spelling (or a re-key) is an owner decision;
#   3. entry.unit === "1kg";
#   4. entry.lastPrice === 62700 and lastEffectiveUnitPrice is 62700 or null
#      (a missing field is not null and is refused).
#
# It sets lastPrice and lastEffectiveUnitPrice to 206100. Values already at
# 206100/206100 are a no-op (exit 0). Every other value (and a key/unit that
# does not confirm the anchor) is reported with exit 5 and no write. The one
# copy of these constants and the family predicate lives in the editor below;
# the shell reads them from the plan instead of repeating them.
#
# Never touched: lastSeenAt, appearanceCount, firstSeenAt, storesFound, any
# other entry (the sizeless `----` entry included), and the canonical index —
# it is printed read-only for the Branch A/B evidence and never written.
#
# Write discipline (--apply): `flock -n` on <state-dir>/run.lock (refuse when a
# nightly/on-demand run holds it), a `catalog.json.bak-<UTC>` backup, a random
# `mktemp` temp file in the same directory, its mode set on the open
# descriptor, then a rename whose inode is proved to be the file just
# verified, and a reload that must show exactly the two fields changed.
# Before/after sha256 are printed.
#
# Lock behavior: --apply creates <state-dir>/run.lock if it is missing (the
# same file the nightly unit flocks) and neither mode ever removes it. A dry
# run never creates a file: it takes the lock only when run.lock already
# exists, read-only. Either way a held lock is refused, exit 3.
#
# Refuses to run as root locally: the state dir is owned by rumaq-scraper, and
# a root local run would leave a root-owned catalog (breaking the next
# saveCatalog) and turn the state-dir owner into a privilege boundary. Use
# `--remote` (which runs as rumaq-scraper) or run as the state dir's owner.
#
# Usage:
#   ./scripts/repair-catalog.sh --remote rumaq-vps             # dry run (default)
#   ./scripts/repair-catalog.sh --remote rumaq-vps --apply     # repair
#   ./scripts/repair-catalog.sh --state-dir <dir> [--apply]    # tests / a local copy
#
# `--remote` ships THIS file over ssh and runs it as the scraper user
# (`sudo -u rumaq-scraper`) against /var/lib/rumaq-scraper, so the bytes that
# run are the bytes under test: nothing is installed on the box and nothing is
# left behind. The host must be a plain `host` or `user@host` (an ssh alias is
# fine); anything else, including a host that starts with `-`, is a usage
# error, and `ssh` is still called with `--` before the destination so a
# leading-dash value can never become an ssh option. The sudo password prompt
# is the usual one over the TTY.
#
# The JSON is read and edited with the repo's runtime (bun, or node) — never
# jq, which the box does not have. The editor is embedded below and written to
# a temp file at startup; it is one file on purpose, so remote mode has exactly
# one thing to ship.
#
# Exit codes: 0 repaired / already repaired / dry run that would repair (no
#             writes); 1 write or verification failure (the catalog is left, or
#             restored, unchanged); 2 usage (including an invalid --remote host
#             and a local run as root); 3 run.lock is held; 4 state error (a
#             missing state dir or catalog, corrupt JSON, a catalog owned by
#             another user, no JS runtime); 5 guard refusal (nothing written).
#             In `--remote` mode the remote exit code is relayed; 255 means ssh
#             itself failed and is named as such.
set -euo pipefail

# The box's state dir and the user that owns it (ahaqqu/vps
# `dir|/var/lib/rumaq-scraper`). The product identity, the prices and the
# target unit live in the editor below, once.
DEFAULT_STATE_DIR=/var/lib/rumaq-scraper
SERVICE_USER=rumaq-scraper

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
  --remote     ssh to <host> (host or user@host) and run this same script as
               rumaq-scraper against /var/lib/rumaq-scraper

Exactly one of --state-dir / --remote is required. A local run must be the
state dir's owner (not root); --remote runs as rumaq-scraper.

Exit codes: 0 ok / no-op / dry run · 1 write or verification failure · 2 usage
(invalid --remote host, local root) · 3 run.lock held · 4 state error ·
5 guard refusal (nothing written) · 255 ssh failed (--remote)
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

# A `--remote` value becomes an ssh destination, so it may only be a host or
# `user@host`: a leading `-` would be an ssh option (`-V` prints the version
# and exits 0; `-oProxyCommand=…` would run a local command). `--` below is the
# second line of defence.
HOST_PART='[A-Za-z0-9]([A-Za-z0-9._-]*[A-Za-z0-9])?'
if [ -n "$HOST" ] && ! [[ "$HOST" =~ ^($HOST_PART@)?$HOST_PART$ ]]; then
  die 2 "invalid --remote host '$HOST' (expected host or user@host, an ssh alias is fine)"
fi

# --- remote mode: ship this file to the box and run it as the scraper user ---
#
# The remote state dir is owned rumaq-scraper:rumaq-scraper (mode 755), so the
# body runs as that user: `sudo -u`. It is base64 on the ssh command line
# (with a marker the tests can find) because the sudo password prompt needs a
# TTY, and a TTY would corrupt a script streamed on stdin. `env -u TMPDIR`
# keeps a local caller's temp path from leaking into the remote run.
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
  ssh -t -- "$HOST" "$remote" || status=$?
  if [ "$status" -eq 255 ]; then
    printf '[repair] ssh to %s failed (see above)\n' "$HOST" >&2
  fi
  exit "$status"
fi

# --- local mode ------------------------------------------------------------
if [ "$(id -u)" -eq 0 ]; then
  die 2 "refusing to run as root: the state dir is owned by $SERVICE_USER, so a root run would leave a root-owned catalog (and run.lock) behind. Use --remote <host>, or run as the state dir's owner."
fi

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
//
// This file is the ONE definition of the product identity, the prices, the
// target unit and the family predicate: the shell reads them from the plan it
// writes (`REPAIR_*` below) instead of repeating them, and both the catalog
// path and the index report use the same predicate.
import { createHash } from 'node:crypto'
import {
  closeSync,
  fchmodSync,
  fstatSync,
  ftruncateSync,
  openSync,
  readFileSync,
  writeFileSync,
  writeSync,
} from 'node:fs'

// The family is a token set, not a key prefix: Fitmee Beras Porang is sold
// under `fitmee-beras-porang----1kg` (name carries the brand) and, with the
// brand scraped separately, `beras-porang--fitmee--1kg`. All three tokens must
// appear somewhere in key/name/brand/nameVariants (catalog) or
// key/canonicalName/brand/aliases (index) — a same-brand different product
// such as `fitmee-saus----1kg` has only the first token and is refused.
const FAMILY_TOKENS = ['fitmee', 'beras', 'porang']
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

/** Lowercase alphanumeric tokens; `-`, `--`, spaces and punctuation all split. */
function tokensOf(value, tokens = new Set()) {
  if (value === null || value === undefined) return tokens
  for (const token of String(value).toLowerCase().split(/[^a-z0-9]+/)) {
    if (token) tokens.add(token)
  }
  return tokens
}

/** Every identifying string of a catalog entry, tokenized once. */
function entryTokens(key, entry) {
  const tokens = tokensOf(key)
  tokensOf(entry?.name, tokens)
  tokensOf(entry?.brand, tokens)
  for (const variant of Array.isArray(entry?.nameVariants) ? entry.nameVariants : []) {
    tokensOf(variant, tokens)
  }
  return tokens
}

/** The same token set for a canonical-index row (key, name, brand, alias names). */
function productTokens(product) {
  const tokens = tokensOf(product?.productKey)
  tokensOf(product?.canonicalName, tokens)
  tokensOf(product?.brand, tokens)
  for (const alias of Array.isArray(product?.aliases) ? product.aliases : []) {
    tokensOf(alias?.name, tokens)
  }
  return tokens
}

const isFamily = (tokens) => FAMILY_TOKENS.every((token) => tokens.has(token))
const sharesBrand = (tokens) => tokens.has(FAMILY_TOKENS[0])

/** A 1 kg unit under any spelling: used to FIND the entry, never to accept one. */
function isKgUnit(unit) {
  if (typeof unit !== 'string') return false
  const code = unit.toLowerCase().replace(/[\s_-]+/g, '')
  return (
    code === '1kg' || code === '1kilo' || code === '1000g' || code === '1000gr' || code === '1000gram'
  )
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
  const rows = Object.entries(catalog.entries)
    .filter(([, entry]) => isObject(entry))
    .map(([key, entry]) => ({ key, entry, tokens: entryTokens(key, entry) }))
  const family = rows.filter((row) => isFamily(row.tokens))
  // Same brand, not this product: reported so a refusal names the near miss
  // instead of looking like a missing entry.
  const related = rows.filter((row) => !isFamily(row.tokens) && sharesBrand(row.tokens))
  const kg = family.filter((row) => isKgUnit(keyUnitSegment(row.key)) || isKgUnit(row.entry.unit))
  const base = { family, related, entryCount: Object.keys(catalog.entries).length }

  const listed = (list) =>
    list.map((row) => `${row.key} (unit ${fmt(row.entry.unit)})`).join(', ')
  const relatedNote = related.length === 0 ? '' : ` — same-brand entries seen (not this anchor): ${listed(related)}`

  if (kg.length === 0) {
    return {
      ...base,
      code: 5,
      message:
        `no 1 kg ${FAMILY_LABEL} entry in the catalog` +
        (family.length === 0 ? ' (no entry has all of the family tokens)' : ` — family entries: ${listed(family)}`) +
        `${relatedNote} — nothing to repair; this script only repairs that anchor`,
    }
  }
  if (kg.length > 1) {
    return {
      ...base,
      code: 5,
      message: `more than one 1 kg ${FAMILY_LABEL} entry — refusing to guess which anchor to repair: ${listed(kg)}`,
    }
  }

  const row = kg[0]
  const { key, entry } = row
  const effective = entry.lastEffectiveUnitPrice
  const facts = { ...base, key, entry, effective, target: row }

  // The key spelling is the publication key: print it, and refuse to accept a
  // spelling the owner has not seen (DESIGN-116 §5.1: never hand-write a key).
  if (keyUnitSegment(key) !== TARGET_UNIT) {
    return {
      ...facts,
      code: 5,
      message:
        `entry "${key}" spells its 1 kg unit segment as "${keyUnitSegment(key)}", not "${TARGET_UNIT}" — ` +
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
  // `null` is the documented damaged state (no effective price recorded); a
  // missing field is not null and is refused like any other value.
  const damaged =
    entry.lastPrice === DAMAGED_PRICE && (effective === DAMAGED_PRICE || effective === null)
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

function printRow(prefix, row) {
  console.log(
    `${prefix}  unit=${fmt(row.entry.unit)}  lastPrice=${fmt(row.entry.lastPrice)}  ` +
      `lastEffectiveUnitPrice=${fmt(row.entry.lastEffectiveUnitPrice)}  ` +
      `appearanceCount=${fmt(row.entry.appearanceCount)}  lastSeenAt=${fmt(row.entry.lastSeenAt)}  ` +
      `lastStoreSlug=${fmt(row.entry.lastStoreSlug)}`
  )
}

function printCatalog(catalogPath, text, catalog, result) {
  const count = Object.keys(catalog.entries).length
  console.log(`catalog: ${catalogPath} (${count} entries, sha256 ${sha256(text)})`)
  console.log(
    `family: ${FAMILY_LABEL} — ${result.family.length} entr${result.family.length === 1 ? 'y' : 'ies'}`
  )
  const width = Math.max(0, ...result.family.map((row) => row.key.length))
  for (const row of result.family) printRow(`  ${row.key.padEnd(width)}`, row)
  if (result.related.length > 0) {
    console.log(`same brand, not this product (${result.related.length}) — never repaired:`)
    for (const row of result.related) printRow(`  ${row.key.padEnd(width)}`, row)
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
  // The same predicate as the catalog path, over the index row's fields.
  const rows = products.filter((product) => isFamily(productTokens(product)))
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
      // The shell prints these; they are defined here and nowhere else.
      REPAIR_TARGET_UNIT: TARGET_UNIT,
      REPAIR_DAMAGED_PRICE: String(DAMAGED_PRICE),
      REPAIR_ANCHOR_PRICE: String(ANCHOR_PRICE),
    })
    return 0
  }

  if (command === 'write') {
    const [catalogPath, tempPath, expectedSha, rawMode] = rest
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
    const mode = Number.parseInt(rawMode, 8) // stat %a prints octal
    if (!Number.isInteger(mode) || Number.isNaN(mode) || mode < 0 || mode > 0o7777) {
      console.error(`[repair] invalid mode '${rawMode}' for the temp file`)
      return 1
    }
    result.entry.lastPrice = ANCHOR_PRICE
    result.entry.lastEffectiveUnitPrice = ANCHOR_PRICE
    const text = Buffer.from(`${JSON.stringify(loaded.catalog, null, 2)}\n`, 'utf8')

    // The temp file is created by the shell with `mktemp` (a random, O_EXCL
    // regular file in the state dir); the mode is applied to the OPEN
    // DESCRIPTOR, so a swapped path can never redirect a chmod/chown. The
    // shell then re-checks owner, group and mode against the catalog's and
    // proves the renamed inode, which also covers a setgid state dir.
    let fd
    try {
      fd = openSync(tempPath, 'r+')
      const opened = fstatSync(fd)
      if (!opened.isFile()) throw new Error(`${tempPath} is not a regular file`)
      ftruncateSync(fd, 0)
      let offset = 0
      while (offset < text.length) {
        offset += writeSync(fd, text, offset, text.length - offset)
      }
      fchmodSync(fd, mode)
      const written = fstatSync(fd)
      if ((written.mode & 0o7777) !== mode) {
        throw new Error(`the temp file's mode is ${(written.mode & 0o7777).toString(8)}, not ${mode.toString(8)}`)
      }
    } catch (cause) {
      console.error(`[repair] cannot write ${tempPath}: ${cause.message}`)
      return 1
    } finally {
      if (fd !== undefined) closeSync(fd)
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
# --apply creates run.lock (the file the nightly unit flocks); a dry run only
# reads, so it takes the lock on an EXISTING run.lock and creates nothing. A
# held lock means a run is in progress either way, and a repair must not race
# it. fd 9 stays open for this process's lifetime: the lock is released on exit.
LOCK_STATE=absent
if [ -e "$LOCK" ]; then
  exec 9<"$LOCK" || die 4 "cannot open $LOCK"
elif [ "$MODE" = apply ]; then
  exec 9>>"$LOCK" || die 4 "cannot create $LOCK"
fi
if [ -e "$LOCK" ]; then
  flock -n 9 || die 3 "$LOCK is held — a nightly or on-demand run is in progress; retry after it ends"
  LOCK_STATE=acquired
fi

MODE_LABEL=$MODE
if [ "$MODE" = dry-run ]; then
  MODE_LABEL="dry-run (no writes)"
fi
printf 'repair-catalog: %s — %s\n' "$MODE_LABEL" "$STATE_DIR"
printf '  running as %s (uid %s, gid %s)\n' "$(id -un 2>/dev/null || id -u)" "$(id -u)" "$(id -g)"
if [ "$LOCK_STATE" = acquired ]; then
  printf '  run.lock: acquired (flock -n, no run in progress)\n'
else
  printf '  run.lock: absent (no run in progress; a dry run never creates it)\n'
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
    "$REPAIR_KEY" "$REPAIR_ANCHOR_PRICE" "$REPAIR_ANCHOR_PRICE"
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
if [ "$uid" != "$(id -u)" ]; then
  die 4 "catalog.json is owned by uid $uid but this run is uid $(id -u) — run as the state dir's owner, or use --remote"
fi

BACKUP="$CATALOG.bak-$(date -u +%Y%m%dT%H%M%SZ)"
if [ -e "$BACKUP" ]; then
  die 1 "backup $BACKUP already exists — refusing to overwrite it"
fi
cp -p -- "$CATALOG" "$BACKUP" || die 1 "cannot write the backup $BACKUP"
printf '[repair] backup: %s (sha256 %s)\n' "$BACKUP" "$REPAIR_BEFORE_SHA"

# A random, exclusively-created regular file in the same directory (same
# filesystem, so the rename is atomic). `mktemp` is O_EXCL and unpredictable;
# the mode is applied on the open descriptor in the editor, never by path.
TMP_FILE=$(mktemp "$CATALOG.tmp-XXXXXX") || die 1 "cannot create a temp file beside $CATALOG"
[ -f "$TMP_FILE" ] && [ ! -L "$TMP_FILE" ] || die 1 "the temp file $TMP_FILE is not a regular file"
"${RUNTIME[@]}" "$PROG_FILE" write "$CATALOG" "$TMP_FILE" "$REPAIR_BEFORE_SHA" "$mode" </dev/null ||
  die 1 "writing the repaired temp file failed — catalog.json is untouched"

[ "$(stat -c %u -- "$TMP_FILE")" = "$uid" ] || die 1 "the temp file's owner is not uid $uid"
[ "$(stat -c %g -- "$TMP_FILE")" = "$gid" ] || die 1 "the temp file's group is not gid $gid"
[ "$(stat -c %a -- "$TMP_FILE")" = "$mode" ] || die 1 "the temp file's mode is not $mode"
printf '[repair] temp: %s (owner %s:%s, mode %s)\n' "$TMP_FILE" "$uid" "$gid" "$mode"

"${RUNTIME[@]}" "$PROG_FILE" verify "$BACKUP" "$TMP_FILE" "$REPAIR_KEY" "$REPAIR_BEFORE_SHA" </dev/null ||
  die 1 "the temp file failed verification — catalog.json is untouched"

# Prove the file being renamed into place is the very inode just written and
# verified: a swapped path shows up as a different inode after the rename.
TMP_INO=$(stat -c %i -- "$TMP_FILE") || die 1 "cannot stat the temp file"
mv -- "$TMP_FILE" "$CATALOG" || die 1 "renaming the temp file over $CATALOG failed"
TMP_FILE=
[ "$(stat -c %i -- "$CATALOG")" = "$TMP_INO" ] ||
  die 1 "catalog.json is not the file that was written — refusing to trust it"
printf '[repair] renamed: %s (owner %s:%s, mode %s preserved)\n' "$CATALOG" "$uid" "$gid" "$mode"

if ! "${RUNTIME[@]}" "$PROG_FILE" verify "$BACKUP" "$CATALOG" "$REPAIR_KEY" "$REPAIR_BEFORE_SHA" </dev/null; then
  if cp -p -- "$BACKUP" "$CATALOG"; then
    die 1 "the reloaded catalog failed verification — the backup $BACKUP was restored"
  fi
  die 1 "the reloaded catalog failed verification and the restore failed — restore $BACKUP by hand"
fi

printf '[repair] ok — %s: lastPrice %s → %s, lastEffectiveUnitPrice %s → %s\n' \
  "$REPAIR_KEY" "$REPAIR_LAST_PRICE" "$REPAIR_ANCHOR_PRICE" "$REPAIR_EFFECTIVE" "$REPAIR_ANCHOR_PRICE"
