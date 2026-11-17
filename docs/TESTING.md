# Testing — entrypoints and temp-dir hygiene

`scripts/test.sh` is the single entrypoint for every suite; `scripts/bench.sh` is
the entrypoint for the model benchmark. Both own their temporary directories so
a test run cannot leak them into `/tmp`.

```sh
./scripts/test.sh unit groceries-scraper   # the pipeline suite
./scripts/test.sh bench                    # offline benchmark suite
./scripts/test.sh deploy-artifact          # artifact-invariant test
./scripts/test.sh contract-sync            # vendored-contract sync/gate tests
./scripts/test.sh tmp-dirs                 # the temp-dir guard's own tests
./scripts/test.sh repair-catalog           # the guarded catalog-anchor repair's tests
./scripts/test.sh ci-scope                 # the CI gate scope classifier's tests (docs-only vs full)
./scripts/test.sh needs-deploy             # the VPS deploy-decision gate's tests (#171, #173)
./scripts/style.sh --check                 # format + lint + types
bash ./scripts/github/ci.sh                # what CI runs
```

## Why this page exists (issue #70)

Every suite used to create its state directories with a raw
`mkdtemp(path.join(tmpdir(), 'rumaq-…-'))` and remove them in the test's own
`finally`/`afterEach`. That shape leaks whenever the cleanup never runs: a run
killed by a timeout or Ctrl-C, a worker OOM, or a `beforeAll` that throws before
the cleanup is registered. Nothing collected the leftovers.

By 2026-11-09 roughly **14.8k leaked `/tmp/rumaq-*` directories (~2.3 GB)** had
accumulated. They filled the `/tmp` tmpfs user quota, and the resulting `EDQUOT`
stopped the laptop writing files and spawning processes.

## The layers

Each layer alone is insufficient; together a leak is either impossible or loud.

1. **Run-scoped TMPDIR** (`scripts/lib/tmp.sh`, used by both entrypoints). The
   run points `TMPDIR` at one `rumaq-run-XXXXXX` directory under the temp root
   and removes it on `EXIT`/`INT`/`TERM`. Every child — the runner, the tests,
   their subprocesses — writes inside it. A run that is killed leaves **at most
   one** directory, not hundreds.
2. **Fail fast on leftovers.** After a green suite the entrypoint asserts the
   run-scoped `TMPDIR` is empty and fails the run listing the offending paths.
   A leak is a red build now, not a quota death months later. The runner's own
   `node-compile-cache` (a bounded per-run cache the scope removes anyway) is
   the only entry that is ignored.
3. **`tempStateDir()`** (`groceries/scraper/test/support/temp-dir.ts`). The
   suite's only way to make a state directory. It registers removal on the
   test's `afterEach` (directories created inside the test), on `afterAll`
   (file- or `beforeAll`-scoped fixtures shared by several tests) and on
   `process.on('exit')` (anything the hooks never reached). The registry behind
   it is `temp-dir-registry.ts`.
4. **Startup sweep** (`rumaq_tmp_sweep`). Before a run starts, the entrypoint
   removes `rumaq-*` **directories** directly under the temp root whose mtime is
   older than 180 minutes, printing what it removed. That is what retires the
   directories a KILLed run left behind.

The sweep is safe next to another suite using the same temp root: it only looks
at direct children, only at directories (a symlink is never followed), only
older than the age floor (60 minutes, even if a caller asks for less), and never
at this run's own `TMPDIR`. The age window is also the limit of that safety: a
scope that has not been touched for the whole window — a hung suite, or a run
that has idled for hours — looks exactly like an abandoned one, so a second
entrypoint started after that can retire it. For a run expected to idle longer
than the window, raise `RUMAQ_TMP_SWEEP_MAX_AGE_MINUTES` above its expected
duration, or give it a `RUMAQ_TMP_SWEEP_ROOT` of its own.

**What a killed run leaves behind:** one `rumaq-run-*` directory, which the next
run of the same entrypoint sweeps once it is a few hours old.

## Scope notes

Two gaps are deliberate and bounded:

- The sweep matches only the `rumaq-*` prefix from the incident. A state dir
  with another prefix (e.g. `ocr-lab-*`) is still inside the run scope, so it is
  removed with the scope and, on a green run, fails the empty-`TMPDIR`
  assertion — but a killed run's such dir is not swept.
- `scripts/github/check-contract-sync.sh` still creates its work dir with a bare
  `mktemp -d`. `ci.sh` runs it directly rather than through `scripts/test.sh`,
  so a killed invocation can leave one `/tmp/tmp.*` directory that the sweep
  does not match. It is one directory per invocation, not one per test, and its
  normal `EXIT` trap removes it.

## Writing a test that needs a state dir

```ts
import { tempStateDir } from '../support/temp-dir.js'

const stateDir = await tempStateDir('rumaq-pipeline') // rumaq-pipeline-XXXXXX
const syncDir = tempStateDirSync('ocr-lab-cli') // when you cannot await
```

Do not remove the directory yourself — the helper does it, and a second removal
is harmless. Do not call `mkdtemp` directly: the entrypoint's empty-`TMPDIR`
assertion fails the run if a state dir survives it.

A directory created at file scope or in `beforeAll` is treated as shared: it
lives until `afterAll`, so a fixture used by many tests in one file is not
yanked after the first of them.

## Debugging a leak

```sh
./scripts/test.sh unit groceries-scraper --reporter=verbose   # find the file
```

- `RUMAQ_TMP_ALLOW_LEFTOVERS=1` — warn instead of failing when the run-scoped
  `TMPDIR` is not empty (the path is still printed).
- `RUMAQ_KEEP_TMPDIR=1` — keep the run-scoped directory instead of removing it,
  so it can be inspected after the run.
- `RUMAQ_TMP_SWEEP_MAX_AGE_MINUTES=<n>` — widen or narrow the sweep window
  (clamped to the 60-minute floor).
- `RUMAQ_TMP_SWEEP_ROOT=<dir>` — use `<dir>` as the temp root for both the
  sweep and this run's scope; the guard's own tests use it instead of touching
  `/tmp`.
- `scripts/test/tmp-dirs.sh` — the guard's self-test: the age filter, the
  assertion, the run scope, what a SIGKILL leaves, and both entrypoints.

## Where the code lives

| Path                                                  | Role                                               |
| ----------------------------------------------------- | -------------------------------------------------- |
| `scripts/lib/tmp.sh`                                  | run scope, startup sweep, empty-`TMPDIR` assertion |
| `scripts/test.sh`, `scripts/bench.sh`                 | source it; sweep, scope, run, assert               |
| `scripts/test/tmp-dirs.sh`                            | the guard's own tests (run by CI)                  |
| `groceries/scraper/test/support/temp-dir.ts`          | `tempStateDir()` + test hooks                      |
| `groceries/scraper/test/support/temp-dir-registry.ts` | tracking, removal, exit handler                    |
| `groceries/scraper/test/support/temp-dir.test.ts`     | helper + exit-handler tests                        |
