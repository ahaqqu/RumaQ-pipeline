// The samples maintainer path: rebuild the frozen benchmark inputs from a
// fresh read-only catalog snapshot.
//
//   scripts/bench.sh samples --version 2 \
//     --catalog <catalog.json> --canonical <canonical-index.json> \
//     --pages-dir /tmp/ocr-pages
//
// What is frozen and why:
//   - embedding-items: EVERY catalog name variant that differs from its
//     canonical name. The catalog is 2,032 entries and only 82 such variants;
//     the sample is not padded. `hard` marks variants whose alnum-token
//     Jaccard against the canonical name is < 0.7.
//   - embedding-entries: all canonical products (id + canonical name).
//   - vision-pages: the 10-page lab plan with each local image's sha256, byte
//     size and repo-relative committed path. The bytes ARE the sample: they
//     live under benchmarks/samples/vision/ (v1) or a versioned directory for a
//     later samples version, so a fresh clone never depends on a lab fetch.
//
// The generator refuses to regenerate an EXISTING version number: an append-only
// store cannot have v1 mean two different sample sets. Bump --version.

import { existsSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'

import {
  BenchError,
  errorMessage,
  readJson,
  sha256,
  stableJson,
  visionPagePath,
  writeJsonAtomic,
  writeTextAtomic,
} from './store.js'
import { isHardVariant } from './text.js'
import type {
  EmbeddingEntrySample,
  EmbeddingItemSample,
  SamplesCounts,
  SamplesHashes,
  SamplesVersionFile,
  VisionPageSample,
} from './types.js'

/** The benchmark is defined over exactly this many vision pages. */
export const VISION_PAGE_COUNT = 10

interface CatalogFile {
  entries: Record<string, { productKey?: unknown; name?: unknown; nameVariants?: unknown }>
}

interface CanonicalProduct {
  id: string
  productKey: string
  canonicalName: string
}

interface CanonicalFile {
  fetchedAt?: unknown
  indexVersion?: unknown
  index: { products?: unknown }
}

interface LabPlanPage {
  store: string
  period: string
  filename: string
}

function asString(value: unknown, what: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new BenchError(`samples: ${what} must be a non-empty string`)
  }
  return value
}

/** Codepoint ordering, so the sample order does not depend on the machine locale. */
export function compareCodepoint(left: string, right: string): number {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

interface CanonicalSnapshot {
  products: CanonicalProduct[]
  indexVersion: number | null
  fetchedAt: string | null
}

function loadCanonical(filePath: string): CanonicalSnapshot {
  const parsed = readJson<CanonicalFile>(filePath)
  const rawProducts = parsed.index?.products
  if (!Array.isArray(rawProducts) || rawProducts.length === 0) {
    throw new BenchError(`samples: ${filePath} has no index.products array`)
  }
  const products: CanonicalProduct[] = rawProducts.map((entry, index) => {
    if (typeof entry !== 'object' || entry === null) {
      throw new BenchError(`samples: ${filePath} index.products[${index}] is not an object`)
    }
    const record = entry as Record<string, unknown>
    return {
      id: asString(record.id, `${filePath} index.products[${index}].id`),
      productKey: asString(record.productKey, `${filePath} index.products[${index}].productKey`),
      canonicalName: asString(
        record.canonicalName,
        `${filePath} index.products[${index}].canonicalName`
      ),
    }
  })
  const byKey = new Map<string, CanonicalProduct>()
  const ids = new Set<string>()
  for (const product of products) {
    if (byKey.has(product.productKey)) {
      throw new BenchError(`samples: duplicate canonical productKey "${product.productKey}"`)
    }
    if (ids.has(product.id)) throw new BenchError(`samples: duplicate canonical id "${product.id}"`)
    byKey.set(product.productKey, product)
    ids.add(product.id)
  }
  return {
    products,
    indexVersion: typeof parsed.indexVersion === 'number' ? parsed.indexVersion : null,
    fetchedAt: typeof parsed.fetchedAt === 'string' ? parsed.fetchedAt : null,
  }
}

/** Canonical entries, sorted by name then id for a stable file. */
export function buildEntries(products: readonly CanonicalProduct[]): EmbeddingEntrySample[] {
  return [...products]
    .sort(
      (left, right) =>
        compareCodepoint(left.canonicalName, right.canonicalName) ||
        compareCodepoint(left.id, right.id)
    )
    .map((product) => ({ id: product.id, name: product.canonicalName }))
}

/**
 * Every catalog name variant that differs from its canonical name. A variant is
 * hard when its alnum-token Jaccard against the canonical name is < 0.7. Items
 * are sorted by (entryId, text) and numbered v001… — the text↔entry pairing is
 * the benchmark's label, so an item's id must never be reassigned within a
 * frozen version.
 */
export function buildItems(
  catalog: CatalogFile,
  productsByKey: ReadonlyMap<string, CanonicalProduct>
): EmbeddingItemSample[] {
  const found: { entryId: string; text: string; hard: boolean }[] = []
  const seen = new Set<string>()
  for (const [entryKey, entry] of Object.entries(catalog.entries)) {
    const productKey = entry.productKey
    if (typeof productKey !== 'string') {
      throw new BenchError(`samples: catalog entry "${entryKey}" has no productKey`)
    }
    const product = productsByKey.get(productKey)
    if (!product) {
      throw new BenchError(
        `samples: catalog entry "${entryKey}" (productKey "${productKey}") is not in the ` +
          'canonical index; regenerate both snapshots from the same run.'
      )
    }
    const variants = entry.nameVariants
    if (!Array.isArray(variants) || variants.length === 0) {
      throw new BenchError(`samples: catalog entry "${entryKey}" has no nameVariants`)
    }
    const candidates: string[] = []
    if (typeof entry.name === 'string') candidates.push(entry.name)
    for (const variant of variants) {
      if (typeof variant !== 'string' || variant.trim().length === 0) {
        throw new BenchError(`samples: catalog entry "${entryKey}" has a blank variant`)
      }
      candidates.push(variant)
    }
    for (const text of candidates) {
      const trimmed = text.trim()
      if (trimmed === product.canonicalName) continue
      const key = `${product.id}\u0000${trimmed}`
      if (seen.has(key)) continue
      seen.add(key)
      found.push({
        entryId: product.id,
        text: trimmed,
        hard: isHardVariant(trimmed, product.canonicalName),
      })
    }
  }
  return found
    .sort(
      (left, right) =>
        compareCodepoint(left.entryId, right.entryId) || compareCodepoint(left.text, right.text)
    )
    .map((item, index) => ({
      id: `v${String(index + 1).padStart(3, '0')}`,
      text: item.text,
      entryId: item.entryId,
      hard: item.hard,
    }))
}

function loadLabPlan(pagesDir: string): LabPlanPage[] {
  const planPath = path.join(pagesDir, 'plan.json')
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(planPath, 'utf8'))
  } catch (error) {
    throw new BenchError(
      `samples: cannot read the lab plan ${planPath} (${errorMessage(error)}). Create it with ` +
        `\`./scripts/ocr-lab.sh fetch --dest ${pagesDir} --pages ${VISION_PAGE_COUNT}\`.`
    )
  }
  if (typeof raw !== 'object' || raw === null) {
    throw new BenchError(`samples: ${planPath} must be a JSON object`)
  }
  const pages = (raw as { pages?: unknown }).pages
  if (!Array.isArray(pages)) throw new BenchError(`samples: ${planPath} has no "pages" array`)
  const parsed: LabPlanPage[] = pages.map((entry, index) => {
    if (typeof entry !== 'object' || entry === null) {
      throw new BenchError(`samples: ${planPath} pages[${index}] is not an object`)
    }
    const record = entry as Record<string, unknown>
    return {
      store: asString(record.store, `${planPath} pages[${index}].store`),
      period: asString(record.period, `${planPath} pages[${index}].period`),
      filename: asString(record.filename, `${planPath} pages[${index}].filename`),
    }
  })
  if (parsed.length !== VISION_PAGE_COUNT) {
    throw new BenchError(
      `samples: the benchmark is defined over ${VISION_PAGE_COUNT} vision pages; ` +
        `${planPath} carries ${parsed.length}. Fetch with --pages ${VISION_PAGE_COUNT}.`
    )
  }
  return parsed
}

/**
 * Hash the local images of the lab plan, in sorted page order. `version` picks
 * the committed layout the `path` points at (v1: `vision/…`, v2+:
 * `vision/v<n>/…`); it never changes the bytes being hashed.
 */
export function buildVisionPages(
  pages: readonly LabPlanPage[],
  pagesDir: string,
  version = 1
): VisionPageSample[] {
  const unique = new Map<string, LabPlanPage>()
  for (const page of pages) {
    const key = `${page.store}/${page.period}/${page.filename}`
    // `loadLabPlan` already enforced VISION_PAGE_COUNT, but that count is on the
    // RAW plan: collapsing a duplicate here would silently ship a 9-page sample
    // set under a manifest that still claims 10. A repeated page is a plan bug,
    // not something to dedupe quietly.
    if (unique.has(key)) {
      throw new BenchError(
        `samples: the lab plan lists ${key} twice; the benchmark needs ` +
          `${VISION_PAGE_COUNT} DISTINCT pages. Re-fetch the plan with the lab.`
      )
    }
    unique.set(key, page)
  }
  const sorted = [...unique.values()].sort(
    (left, right) =>
      compareCodepoint(left.store, right.store) ||
      compareCodepoint(left.period, right.period) ||
      compareCodepoint(left.filename, right.filename)
  )
  return sorted.map((page, index) => {
    const filePath = path.join(pagesDir, page.store, 'images', page.period, page.filename)
    if (!existsSync(filePath)) {
      throw new BenchError(
        `samples: missing page image ${filePath}. Fetch the pages with the lab first ` +
          `(\`./scripts/ocr-lab.sh fetch --dest ${pagesDir} --pages ${VISION_PAGE_COUNT}\`).`
      )
    }
    const bytes = statSync(filePath).size
    return {
      id: `p${String(index + 1).padStart(2, '0')}`,
      store: page.store,
      period: page.period,
      filename: page.filename,
      path: visionPagePath(version, page),
      bytes,
      sha256: sha256(readFileSync(filePath)),
    }
  })
}

/** One JSON object per line: a 2,032-entry file stays reviewable in git. */
export function jsonArrayLines(items: readonly unknown[]): string {
  return `[\n${items.map((item) => `  ${JSON.stringify(item)}`).join(',\n')}\n]\n`
}

export interface GenerateSamplesOptions {
  /** Where the three sample files + version.json are written. */
  outDir: string
  version: number
  catalogPath: string
  canonicalPath: string
  pagesDir: string
  /** Injected clock so tests can pin the manifest's `created`. */
  now?: () => Date
}

export interface GeneratedSamples {
  version: number
  counts: SamplesCounts
  files: { fileName: string; bytes: number; sha256: string }[]
  versionFile: SamplesVersionFile
}

function refuseVersionClash(outDir: string, version: number): void {
  const versionPath = path.join(outDir, 'version.json')
  if (!existsSync(versionPath)) return
  const existing = readJson<{ version?: unknown }>(versionPath)
  if (typeof existing.version !== 'number') {
    throw new BenchError(
      `samples: ${versionPath} exists but has no numeric version; refusing to overwrite`
    )
  }
  if (version === existing.version) {
    throw new BenchError(
      `samples: v${version} already exists (${versionPath}); an append-only store cannot ` +
        'redefine a version. Bump --version and archive the old runs per benchmarks/README.md.'
    )
  }
  if (version < existing.version) {
    throw new BenchError(
      `samples: --version ${version} is older than the existing v${existing.version}; ` +
        'samples versions only move forward.'
    )
  }
}

/**
 * Build and atomically write the frozen samples + manifest. version.json is
 * written LAST, so a crash mid-generation never leaves a manifest pointing at
 * unwritten files. Refuses a same-version regeneration (append-only identity).
 */
export function generateSamples(options: GenerateSamplesOptions): GeneratedSamples {
  if (!Number.isInteger(options.version) || options.version < 1) {
    throw new BenchError(`samples: version must be a positive integer, got ${options.version}`)
  }
  refuseVersionClash(options.outDir, options.version)

  const canonical = loadCanonical(options.canonicalPath)
  const productsByKey = new Map(canonical.products.map((product) => [product.productKey, product]))
  const catalog = readJson<CatalogFile>(options.catalogPath)
  if (typeof catalog.entries !== 'object' || catalog.entries === null) {
    throw new BenchError(`samples: ${options.catalogPath} has no "entries" object`)
  }
  const items = buildItems(catalog, productsByKey)
  const entries = buildEntries(canonical.products)
  const pages = buildVisionPages(loadLabPlan(options.pagesDir), options.pagesDir, options.version)

  if (items.length === 0) {
    throw new BenchError(
      'samples: the catalog carries zero name variants that differ from their canonical name; ' +
        'nothing to score. Refusing to write an empty embedding sample.'
    )
  }

  const files: { fileName: string; text: string }[] = [
    { fileName: 'vision-pages.json', text: stableJson(pages) },
    { fileName: 'embedding-items.json', text: stableJson(items) },
    { fileName: 'embedding-entries.json', text: jsonArrayLines(entries) },
  ]

  const hashes = {} as SamplesHashes
  const fileReports: GeneratedSamples['files'] = []
  const counts: SamplesCounts = {
    visionPages: pages.length,
    embeddingItems: items.length,
    embeddingHardItems: items.filter((item) => item.hard).length,
    embeddingEntries: entries.length,
  }
  const hashKeys: Record<string, keyof SamplesHashes> = {
    'vision-pages.json': 'visionPages',
    'embedding-items.json': 'embeddingItems',
    'embedding-entries.json': 'embeddingEntries',
  }
  for (const file of files) {
    const filePath = path.join(options.outDir, file.fileName)
    writeTextAtomic(filePath, file.text)
    const digest = `sha256:${sha256(file.text)}`
    hashes[hashKeys[file.fileName]!] = digest
    fileReports.push({
      fileName: file.fileName,
      bytes: Buffer.byteLength(file.text),
      sha256: digest,
    })
  }

  const versionFile: SamplesVersionFile = {
    version: options.version,
    tasks: ['vision', 'embedding'],
    hashes,
    counts,
    created: (options.now?.() ?? new Date()).toISOString(),
    sources: {
      ...(canonical.indexVersion === null ? {} : { canonicalIndexVersion: canonical.indexVersion }),
      ...(canonical.fetchedAt === null ? {} : { canonicalIndexFetchedAt: canonical.fetchedAt }),
      catalogEntries: Object.keys(catalog.entries).length,
    },
  }
  writeJsonAtomic(path.join(options.outDir, 'version.json'), versionFile)

  return { version: options.version, counts, files: fileReports, versionFile }
}
