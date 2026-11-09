import { availableParallelism } from 'node:os'
import { defineConfig } from 'vite-plus'

export default defineConfig({
  staged: {
    '*': 'vp check --fix',
  },
  check: {
    fmt: true,
    lint: true,
  },
  fmt: {
    semi: false,
    singleQuote: true,
    trailingComma: 'es5',
    // Verbatim scraped-site fixtures are test data, not source to format.
    // The benchmark's frozen samples and generated run/report files are data:
    // samples/version.json hashes the sample bytes, so a formatter rewrite
    // would break the store's integrity check by definition.
    ignorePatterns: [
      'groceries/scraper/test/fixtures/**',
      'benchmarks/samples/**',
      'benchmarks/runs/**',
      'benchmarks/report.md',
    ],
    overrides: [
      {
        files: ['**/*.sh'],
        formatter: 'prettier',
      },
    ],
  },
  lint: {
    options: {
      // typeAware + typeCheck make `vp check` the single static-check pass:
      // format + lint + full type-check (tsgolint / TypeScript Go).
      typeAware: true,
      typeCheck: true,
    },
    plugins: ['import'],
    rules: {
      'import/no-default-export': 'error',
      'import/no-anonymous-default-export': 'error',
      // Treat unused identifiers as hard errors so CI blocks them.
      'no-unused-vars': 'error',
    },
    overrides: [
      {
        files: ['**/*.config.{js,ts,mjs,cjs}'],
        rules: {
          'import/no-default-export': 'off',
          'import/no-anonymous-default-export': 'off',
        },
      },
    ],
  },
  test: {
    projects: [
      {
        extends: true,
        test: {
          name: 'groceries-scraper',
          root: 'groceries/scraper',
          environment: 'node',
          include: ['test/**/*.test.ts', 'src/**/*.test.ts'],
          testTimeout: 15000,
          // Vitest's default maxWorkers is availableParallelism() - 1, which
          // collapses to ONE worker on CI's private-repo runners (2 vCPU):
          // the 49 files then run in strict sequence and the suite takes
          // ~36 s. Two workers fill both cores without oversubscribing
          // (measured 32.9 s -> 21.2 s at a 2-CPU limit). This only lifts the
          // degenerate case — every machine with 3+ cores keeps the default —
          // and every file still gets its own isolated worker, so test
          // isolation is unchanged.
          maxWorkers: Math.max(2, availableParallelism() - 1),
        },
      },
      {
        // Offline unit tests for the decision benchmark harness
        // (scripts/decision-bench/): payload builder, report math and the
        // retry/call-cap runner, driven by a fake fetch. No live calls.
        extends: true,
        test: {
          name: 'decision-bench',
          root: '.',
          environment: 'node',
          include: ['scripts/decision-bench/**/*.test.ts'],
          testTimeout: 15000,
          maxWorkers: Math.max(2, availableParallelism() - 1),
        },
      },
      {
        // Offline unit tests for the append-only benchmark framework
        // (groceries/scraper/scripts/bench/): store/version guards, CLI parsing, vision request
        // shape + parser reuse, embedding batching/top-1 math, report math.
        // Fake clients only — no live calls, no key required.
        extends: true,
        test: {
          name: 'bench',
          root: '.',
          environment: 'node',
          include: ['groceries/scraper/scripts/bench/**/*.test.ts'],
          testTimeout: 15000,
          maxWorkers: Math.max(2, availableParallelism() - 1),
        },
      },
    ],
  },
})
