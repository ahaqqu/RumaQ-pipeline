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
    ignorePatterns: ['groceries/scraper/test/fixtures/**'],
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
        },
      },
    ],
  },
})
