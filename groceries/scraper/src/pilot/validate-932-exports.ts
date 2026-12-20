import * as v from 'valibot'

import { BUCKETS } from '../categorize/taxonomy.js'
import { benchmarkCorpusSchema } from './canonicalizer-benchmark.js'
import { exportedProductsFileSchema } from './recanonicalize-products.js'
import { readAndValidateJson } from './shared.js'

export interface Validate932ExportsOptions {
  corpusPath?: string
  productsPath?: string
}

export interface Validate932ExportsResult {
  corpusItems: number
  lowConf: number
  multiSize: number
  products: number
}

export function validate932ExportsUsageText(): string {
  return [
    'Usage: bun groceries/scraper/src/pilot/validate-932-exports.ts [options]',
    '',
    'Validates exported RumaQ#932 JSON inputs against canonicalizer-benchmark and recanonicalize-products schemas.',
    '',
    'Options:',
    '  --corpus=<path>     Path to canonicalizer-benchmark-corpus.json',
    '  --products=<path>   Path to recanonicalize-products-input.json',
    '  -h, --help          Show this help text and exit',
  ].join('\n')
}

/**
 * Validates exported Campaign A benchmark corpus (`OD4=A`) and/or product
 * re-canonicalization (`OD1=A`) JSON files against the single-source Valibot
 * schemas and sealed taxonomy buckets.
 */
export function validate932Exports(options: Validate932ExportsOptions): Validate932ExportsResult {
  if (!options.corpusPath && !options.productsPath) {
    throw new Error('At least one of --corpus=<path> or --products=<path> is required')
  }

  let corpusItems = 0
  let lowConf = 0
  let multiSize = 0
  let products = 0

  if (options.corpusPath) {
    const { parsed: corpus } = readAndValidateJson(
      options.corpusPath,
      benchmarkCorpusSchema,
      'benchmark corpus JSON'
    )
    if (corpus.items.length === 0) {
      throw new Error('Benchmark corpus JSON must contain at least one item')
    }
    const bucketSet = new Set<string>(BUCKETS)
    for (const item of corpus.items) {
      if (item.expectedCategorySlug && !bucketSet.has(item.expectedCategorySlug)) {
        throw new Error(
          `Benchmark item "${item.id}" references unknown taxonomy slug "${item.expectedCategorySlug}"`
        )
      }
      if (item.subset === 'low_confidence') {
        lowConf += 1
      } else {
        multiSize += 1
      }
    }
    corpusItems = corpus.items.length
  }

  if (options.productsPath) {
    const { parsed: exportedProducts } = readAndValidateJson(
      options.productsPath,
      exportedProductsFileSchema,
      'exported products JSON'
    )
    if (exportedProducts.products.length === 0) {
      throw new Error('Exported products JSON must contain at least one product')
    }
    products = exportedProducts.products.length
  }

  return {
    corpusItems,
    lowConf,
    multiSize,
    products,
  }
}

export function formatValidationSummary(result: Validate932ExportsResult): string {
  return `corpusItems=${result.corpusItems} lowConf=${result.lowConf} multiSize=${result.multiSize} products=${result.products}`
}

export function runValidate932ExportsCli(
  argv: readonly string[],
  io: {
    stdout?: (msg: string) => void
    stderr?: (msg: string) => void
  } = {}
): number {
  const stdout = io.stdout ?? ((msg: string) => process.stdout.write(msg))
  const stderr = io.stderr ?? ((msg: string) => process.stderr.write(msg))

  let corpusPath: string | undefined
  let productsPath: string | undefined

  for (const arg of argv) {
    if (arg === '-h' || arg === '--help') {
      stdout(`${validate932ExportsUsageText()}\n`)
      return 0
    }
    if (arg.startsWith('--corpus=')) {
      const value = arg.slice('--corpus='.length).trim()
      if (!value) {
        stderr('[validate-932-exports] --corpus requires a non-empty value\n')
        return 2
      }
      corpusPath = value
      continue
    }
    if (arg.startsWith('--products=')) {
      const value = arg.slice('--products='.length).trim()
      if (!value) {
        stderr('[validate-932-exports] --products requires a non-empty value\n')
        return 2
      }
      productsPath = value
      continue
    }
    stderr(`[validate-932-exports] unknown flag or argument: ${arg}\n`)
    return 2
  }

  if (!corpusPath && !productsPath) {
    stderr(
      '[validate-932-exports] at least one of --corpus=<path> or --products=<path> is required\n'
    )
    return 2
  }

  try {
    const result = validate932Exports({ corpusPath, productsPath })
    stdout(`${formatValidationSummary(result)}\n`)
    return 0
  } catch (error) {
    const message =
      error instanceof v.ValiError
        ? error.message
        : error instanceof Error
          ? error.message
          : String(error)
    stderr(`[validate-932-exports] validation failed: ${message}\n`)
    return 1
  }
}

if (import.meta.main) {
  const code = runValidate932ExportsCli(process.argv.slice(2))
  process.exit(code)
}
