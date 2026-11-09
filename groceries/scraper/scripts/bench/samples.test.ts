// Samples generator tests: the frozen files are derived from a catalog
// snapshot, only real differing variants are kept, the hard rule is the
// documented alnum-token Jaccard, and a version cannot be redefined. Fake
// catalog/pages fixtures only — no box access, no network.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { describe, expect, it } from 'vite-plus/test'

import {
  buildItems,
  buildVisionPages,
  generateSamples,
  jsonArrayLines,
  VISION_PAGE_COUNT,
} from './samples.js'
import { readJson, sha256, stableJson, writeJsonAtomic } from './store.js'

const CATALOG = {
  entries: {
    k1: {
      productKey: 'k1',
      name: 'Susu UHT Coklat 1 L',
      nameVariants: ['Susu UHT Coklat 1 L', 'Susu Coklat'],
    },
    k2: {
      productKey: 'k2',
      name: 'Beras Pandan Wangi 5 kg',
      nameVariants: ['Beras Pandan Wangi 5 kg'],
    },
    k3: {
      productKey: 'k3',
      name: 'Sabun Mandi',
      nameVariants: ['Sabun Mandi', 'Sabun Mandi Wangi'],
    },
  },
}

const CANONICAL = {
  fetchedAt: '2026-01-01T00:00:00.000Z',
  indexVersion: 22,
  index: {
    products: [
      { id: 'id-1', productKey: 'k1', canonicalName: 'Susu UHT Coklat 1 L' },
      { id: 'id-2', productKey: 'k2', canonicalName: 'Beras Pandan Wangi 5 kg' },
      { id: 'id-3', productKey: 'k3', canonicalName: 'Sabun Mandi' },
    ],
  },
}

function tempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), `rumaq-${prefix}-`))
}

function writePlan(pagesDir: string): void {
  const pages = Array.from({ length: VISION_PAGE_COUNT }, (_, index) => {
    const filename = `img-${String(index).padStart(2, '0')}.jpg`
    const filePath = path.join(pagesDir, 'store-a', 'images', '20260101', filename)
    mkdirSync(path.dirname(filePath), { recursive: true })
    writeFileSync(filePath, `page-${index}`)
    return { store: 'store-a', period: '20260101', filename }
  })
  writeJsonAtomic(path.join(pagesDir, 'plan.json'), { pages })
}

function setup(): {
  root: string
  pagesDir: string
  catalogPath: string
  canonicalPath: string
  cleanup: () => void
} {
  const root = tempDir('samples')
  const pagesDir = path.join(root, 'pages')
  mkdirSync(pagesDir, { recursive: true })
  writePlan(pagesDir)
  const catalogPath = path.join(root, 'catalog.json')
  const canonicalPath = path.join(root, 'canonical-index.json')
  writeJsonAtomic(catalogPath, CATALOG)
  writeJsonAtomic(canonicalPath, CANONICAL)
  return {
    root,
    pagesDir,
    catalogPath,
    canonicalPath,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

describe('buildItems', () => {
  it('keeps only variants that differ from the canonical name and marks the hard ones', () => {
    const products = new Map(
      CANONICAL.index.products.map((product) => [product.productKey, product])
    )
    const items = buildItems(CATALOG, products)
    expect(items).toEqual([
      {
        id: 'v001',
        text: 'Susu Coklat',
        entryId: 'id-1',
        hard: true,
      },
      {
        id: 'v002',
        text: 'Sabun Mandi Wangi',
        entryId: 'id-3',
        hard: true,
      },
    ])
  })

  it('refuses a catalog entry that is not in the canonical index', () => {
    const products = new Map(
      CANONICAL.index.products.map((product) => [product.productKey, product])
    )
    const catalog = {
      entries: {
        k1: { productKey: 'k1', name: 'x', nameVariants: ['x'] },
        orphan: { productKey: 'orphan', name: 'y', nameVariants: ['y'] },
      },
    }
    expect(() => buildItems(catalog, products)).toThrow(/is not in the canonical index/)
  })
})

describe('buildVisionPages', () => {
  it('sorts the plan and hashes the local images', () => {
    const dir = tempDir('vision-pages')
    try {
      const files = ['b.jpg', 'a.png']
      for (const filename of files) {
        const filePath = path.join(dir, 's', 'images', '20260101', filename)
        mkdirSync(path.dirname(filePath), { recursive: true })
        writeFileSync(filePath, filename)
      }
      const pages = buildVisionPages(
        [
          { store: 's', period: '20260101', filename: 'b.jpg' },
          { store: 's', period: '20260101', filename: 'a.png' },
        ],
        dir
      )
      expect(pages.map((page) => page.filename)).toEqual(['a.png', 'b.jpg'])
      expect(pages.map((page) => page.id)).toEqual(['p01', 'p02'])
      expect(pages[0]!.sha256).toBe(sha256('a.png'))
      // The manifest names the committed bytes, not the lab cache.
      expect(pages[0]!.path).toBe('benchmarks/samples/vision/s/20260101/a.png')
      expect(pages[0]!.bytes).toBe(5)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('keeps a future version’s pages in its own directory so v1 never moves', () => {
    const dir = tempDir('vision-v2-pages')
    try {
      const filePath = path.join(dir, 's', 'images', '20260101', 'a.png')
      mkdirSync(path.dirname(filePath), { recursive: true })
      writeFileSync(filePath, 'a.png')
      const pages = buildVisionPages(
        [{ store: 's', period: '20260101', filename: 'a.png' }],
        dir,
        2
      )
      expect(pages[0]!.path).toBe('benchmarks/samples/vision/v2/s/20260101/a.png')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('refuses a plan that lists the same page twice instead of shrinking the set', () => {
    const dir = tempDir('vision-dupes')
    try {
      const filePath = path.join(dir, 's', 'images', '20260101', 'a.png')
      mkdirSync(path.dirname(filePath), { recursive: true })
      writeFileSync(filePath, 'a.png')
      const page = { store: 's', period: '20260101', filename: 'a.png' }
      // Two entries, one distinct page: a dedupe would ship a 1-page sample set.
      expect(() => buildVisionPages([page, { ...page }], dir)).toThrow(
        /lists s\/20260101\/a.png twice/
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('generateSamples', () => {
  it('writes the three files plus a manifest whose hashes match the bytes', () => {
    const env = setup()
    try {
      const result = generateSamples({
        outDir: path.join(env.root, 'samples'),
        version: 1,
        catalogPath: env.catalogPath,
        canonicalPath: env.canonicalPath,
        pagesDir: env.pagesDir,
        now: () => new Date('2026-01-02T00:00:00.000Z'),
      })
      expect(result.counts).toEqual({
        visionPages: 10,
        embeddingItems: 2,
        embeddingHardItems: 2,
        embeddingEntries: 3,
      })
      expect(result.versionFile.created).toBe('2026-01-02T00:00:00.000Z')

      const outDir = path.join(env.root, 'samples')
      const manifest = readJson<{
        hashes: Record<string, string>
        counts: Record<string, number>
        sources: Record<string, unknown>
      }>(path.join(outDir, 'version.json'))
      const pageManifest = readJson<{ path: string; bytes: number }[]>(
        path.join(outDir, 'vision-pages.json')
      )
      expect(pageManifest[0]!.path).toBe('benchmarks/samples/vision/store-a/20260101/img-00.jpg')
      expect(pageManifest[0]!.bytes).toBe('page-0'.length)
      for (const [key, fileName] of [
        ['visionPages', 'vision-pages.json'],
        ['embeddingItems', 'embedding-items.json'],
        ['embeddingEntries', 'embedding-entries.json'],
      ] as const) {
        const text = readFileSync(path.join(outDir, fileName), 'utf8')
        expect(manifest.hashes[key]).toBe(`sha256:${sha256(text)}`)
      }
      expect(manifest.counts.embeddingEntries).toBe(3)
      expect(manifest.sources).toMatchObject({ canonicalIndexVersion: 22, catalogEntries: 3 })

      // One object per line keeps the 2,032-entry file reviewable in git.
      const entriesText = readFileSync(path.join(outDir, 'embedding-entries.json'), 'utf8')
      expect(entriesText.startsWith('[\n  {')).toBe(true)
      expect(entriesText.trimEnd().endsWith(']')).toBe(true)
      expect(entriesText.trimEnd().split('\n')).toHaveLength(3 + 2)
    } finally {
      env.cleanup()
    }
  })

  it('refuses to redefine an existing version and moves only forward', () => {
    const env = setup()
    try {
      const options = {
        outDir: path.join(env.root, 'samples'),
        catalogPath: env.catalogPath,
        canonicalPath: env.canonicalPath,
        pagesDir: env.pagesDir,
        now: () => new Date('2026-01-02T00:00:00.000Z'),
      }
      generateSamples({ ...options, version: 2 })
      expect(() => generateSamples({ ...options, version: 2 })).toThrow(/v2 already exists/)
      expect(() => generateSamples({ ...options, version: 1 })).toThrow(/only move forward/)
      expect(() => generateSamples({ ...options, version: 3 })).not.toThrow()
    } finally {
      env.cleanup()
    }
  })

  it('refuses a plan that is not the 10-page benchmark sample', () => {
    const env = setup()
    try {
      const planPath = path.join(env.pagesDir, 'plan.json')
      writeJsonAtomic(planPath, { pages: [{ store: 's', period: 'p', filename: 'a.jpg' }] })
      expect(() =>
        generateSamples({
          outDir: path.join(env.root, 'samples'),
          version: 1,
          catalogPath: env.catalogPath,
          canonicalPath: env.canonicalPath,
          pagesDir: env.pagesDir,
        })
      ).toThrow(/defined over 10 vision pages; .* carries 1/)
    } finally {
      env.cleanup()
    }
  })

  it('refuses a missing page image with the lab fetch instruction', () => {
    const env = setup()
    try {
      rmSync(path.join(env.pagesDir, 'store-a', 'images'), { recursive: true, force: true })
      expect(() =>
        generateSamples({
          outDir: path.join(env.root, 'samples'),
          version: 1,
          catalogPath: env.catalogPath,
          canonicalPath: env.canonicalPath,
          pagesDir: env.pagesDir,
        })
      ).toThrow(/ocr-lab\.sh fetch --dest/)
    } finally {
      env.cleanup()
    }
  })
})

describe('jsonArrayLines', () => {
  it('renders one compact object per line with no trailing comma', () => {
    const text = jsonArrayLines([
      { id: 'a', name: 'A' },
      { id: 'b', name: 'B' },
    ])
    expect(text).toBe('[\n  {"id":"a","name":"A"},\n  {"id":"b","name":"B"}\n]\n')
    expect(JSON.parse(text)).toHaveLength(2)
    expect(stableJson([{ b: 1, a: 2 }])).toContain('"a": 2')
  })
})
