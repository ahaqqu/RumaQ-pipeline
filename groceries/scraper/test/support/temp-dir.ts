// `tempStateDir()` — the scraper suite's only way to create a temp state dir.
//
// Issue #70: the suite used to create ~150 state directories per run with a
// raw `mkdtemp(path.join(tmpdir(), 'rumaq-…-'))` and remove them in the test's
// own `finally`/`afterEach`. That is exactly the shape that leaks: a killed or
// timed-out run, or a `beforeAll` that throws before the cleanup exists, left
// the directory on disk forever — ~14.8k of them / ~2.3 GB had accumulated by
// 2026-11-09, and the `/tmp` tmpfs user quota (EDQUOT) broke writes and process
// spawning on the laptop.
//
// This helper removes the directory on all three ways a test can end:
//
//   - `afterEach` — for a directory created inside the test (the normal case);
//   - `afterAll`  — for a directory created at file or `beforeAll` scope, so a
//     suite-shared fixture is not yanked from under the next test;
//   - process `exit` — for anything the hooks never reached (a thrown
//     `beforeAll`, a module that failed to load a cleanup path).
//
// The entrypoint adds the two outer layers this cannot cover: a run-scoped
// TMPDIR that is removed whole (`scripts/test.sh`, `scripts/bench.sh`) and a
// startup sweep for directories a KILLed run left behind. See docs/TESTING.md.
//
// Usage: `const stateDir = await tempStateDir('rumaq-pipeline')`, or
// `tempStateDirSync('ocr-lab-cli')` where the call site cannot await. There is
// no need to remove the directory yourself; doing so is still harmless.

import { afterAll, afterEach, beforeEach } from 'vite-plus/test'

import {
  releaseAllTempDirs,
  releaseTempDirsSince,
  tempDirMark,
  tempStateDir,
  tempStateDirSync,
  trackTempDir,
} from './temp-dir-registry.js'

// The mark of the test currently running. Directories created after it belong
// to this test; anything older was created at file or `beforeAll` scope and is
// shared by every test in the file, which is why only the newer ones are
// removed per test.
let testMark = tempDirMark()

beforeEach(() => {
  testMark = tempDirMark()
})

afterEach(() => {
  releaseTempDirsSince(testMark)
})

afterAll(() => {
  releaseAllTempDirs()
})

export { tempStateDir, tempStateDirSync, trackTempDir }
