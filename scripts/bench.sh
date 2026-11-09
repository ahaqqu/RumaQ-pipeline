#!/usr/bin/env bash
# Model benchmark — the append-only vision + embedding framework.
#
#   ./scripts/bench.sh run    --task vision|embedding|decision --model <id> [--force] [--dry-run]
#   ./scripts/bench.sh report [--task decision] [--baseline <id>[,<id>]] [--out <file|->]
#   ./scripts/bench.sh status
#   ./scripts/bench.sh samples --version <n> --catalog <catalog.json> \
#                              --canonical <canonical-index.json> [--pages-dir <dir>]
#   ./scripts/bench.sh samples --task decision --version <n> [--seed <s>] [--probes <f>] [--force]
#
# Everything lives in groceries/scraper/scripts/bench/ (TypeScript, tested
# offline) and
# benchmarks/ (frozen samples + committed run files). This wrapper only locates
# the repo and hands off to bun so `./scripts/bench.sh ...` works from anywhere.
#
# Temp-dir hygiene (RumaQ-pipeline issue #70, shared with scripts/test.sh): the
# run happens inside ONE run-scoped TMPDIR created here and removed on
# EXIT/INT/TERM, `rumaq-*` directories an earlier killed run left in the temp
# root are swept first, and a green run that still left temp entries fails
# instead of adding to the pile. `--dry-run` in particular must write nothing,
# so the empty-TMPDIR assertion is the proof that it stayed offline. Escape
# hatches while debugging: RUMAQ_TMP_ALLOW_LEFTOVERS=1, RUMAQ_KEEP_TMPDIR=1. See
# docs/TESTING.md and scripts/lib/tmp.sh.
#
# Live runs read OPEN_ROUTER_KEY from the CALLER's environment. --no-env-file is
# deliberate: Bun would otherwise auto-load .env and could turn a dry-run
# inspection into a live call. This script never reads an env file, never
# echoes the key, and spends nothing unless `run` is invoked without --dry-run.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT_DIR"

# shellcheck source=lib/tmp.sh
. "$ROOT_DIR/scripts/lib/tmp.sh"

rumaq_tmp_sweep
rumaq_tmp_enter_scope

bun --no-env-file "$ROOT_DIR/groceries/scraper/scripts/bench/entry.ts" "$@"

# A dry run that touched the temp root, or a render that leaked its work dir,
# is a failure here — one line of output now instead of a quota death later.
rumaq_tmp_assert_clean
