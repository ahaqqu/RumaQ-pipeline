import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vite-plus/test'

import { runValidate932ExportsCli } from '../../src/pilot/validate-932-exports.js'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'rumaq-validate-932-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function createStreams() {
  let out = ''
  let err = ''
  return {
    stdout: (chunk: string) => {
      out += chunk
    },
    stderr: (chunk: string) => {
      err += chunk
    },
    getOut: () => out,
    getErr: () => err,
  }
}

const UUID_1 = '01930000-0000-7000-8000-000000000001'
const UUID_2 = '01930000-0000-7000-8000-000000000002'
const UUID_3 = '01930000-0000-7000-8000-000000000003'

const VALID_CORPUS = {
  schemaVersion: 1,
  items: [
    {
      id: UUID_1,
      subset: 'low_confidence',
      tileNo: 1,
      rawName: 'FINNA NASIONAL KRP UDANG 380G',
      rawBrand: 'Finna',
      sizeRaw: '380g',
      sizeValue: 380,
      sizeUnit: 'g',
      pack: 'BAG',
      form: null,
      variant: null,
      shelfPriceIdr: 25900,
      memberPriceIdr: null,
      promoLabels: [],
      notes: null,
      baselineSlug: 'lainnya',
      baselineConfidence: 0.65,
      expectedCategorySlug: 'snack',
      expectedIsMultiSizeBundle: null,
      expectedSplitCount: null,
      pageSha256Hex: 'a'.repeat(64),
      pageMimeType: 'image/jpeg',
      box2d: [100, 150, 450, 600],
    },
    {
      id: UUID_2,
      subset: 'multi_size',
      tileNo: 2,
      rawName: "MAMY POKO PANTS BAG L52'S, XL46'S",
      rawBrand: 'MamyPoko',
      sizeRaw: "L52'S, XL46'S",
      sizeValue: null,
      sizeUnit: null,
      pack: 'BAG',
      form: 'Celana',
      variant: null,
      shelfPriceIdr: 129900,
      memberPriceIdr: null,
      promoLabels: ['Harga Spesial'],
      notes: null,
      baselineSlug: 'popok-perlengkapan-bayi',
      baselineConfidence: 0.92,
      expectedCategorySlug: null,
      expectedIsMultiSizeBundle: null,
      expectedSplitCount: null,
      pageSha256Hex: 'b'.repeat(64),
      pageMimeType: 'image/png',
      box2d: null,
    },
  ],
}

const VALID_PRODUCTS = {
  schemaVersion: 1,
  products: [
    {
      productId: UUID_3,
      version: 2,
      brand: 'Bango',
      name: 'BANGO KECAP MANIS PCH 520ML',
      variant: null,
      sizeValue: 520,
      sizeUnit: 'ml',
      packCount: 1,
      sizeLabel: '520ml',
      packLabel: 'pch',
      form: null,
    },
  ],
}

describe('validate-932-exports CLI', () => {
  it('prints help with exit 0 and refuses missing/unknown/empty flags with exit 2', () => {
    const helpIo = createStreams()
    expect(runValidate932ExportsCli(['--help'], helpIo)).toBe(0)
    expect(helpIo.getOut()).toContain('--corpus=<path>')
    expect(helpIo.getOut()).toContain('--products=<path>')

    for (const argv of [
      [],
      ['--bogus'],
      ['--corpus'],
      ['--products'],
      ['--corpus='],
      ['--products='],
      ['positional'],
    ]) {
      const io = createStreams()
      expect(runValidate932ExportsCli(argv, io)).toBe(2)
      expect(io.getErr().length).toBeGreaterThan(0)
    }
  })

  it('validates both corpus and products JSON and prints concise summary', () => {
    const dir = makeTempDir()
    const corpusPath = path.join(dir, 'corpus.json')
    const productsPath = path.join(dir, 'products.json')
    writeFileSync(corpusPath, JSON.stringify(VALID_CORPUS), 'utf8')
    writeFileSync(productsPath, JSON.stringify(VALID_PRODUCTS), 'utf8')

    const io = createStreams()
    const code = runValidate932ExportsCli(
      [`--corpus=${corpusPath}`, `--products=${productsPath}`],
      io
    )
    expect(code).toBe(0)
    expect(io.getErr()).toBe('')
    expect(io.getOut().trim()).toBe('corpusItems=2 lowConf=1 multiSize=1 products=1')
  })

  it('supports validating only --corpus or only --products', () => {
    const dir = makeTempDir()
    const corpusPath = path.join(dir, 'corpus.json')
    const productsPath = path.join(dir, 'products.json')
    writeFileSync(corpusPath, JSON.stringify(VALID_CORPUS), 'utf8')
    writeFileSync(productsPath, JSON.stringify(VALID_PRODUCTS), 'utf8')

    const corpusOnlyIo = createStreams()
    expect(runValidate932ExportsCli([`--corpus=${corpusPath}`], corpusOnlyIo)).toBe(0)
    expect(corpusOnlyIo.getOut().trim()).toBe('corpusItems=2 lowConf=1 multiSize=1 products=0')

    const productsOnlyIo = createStreams()
    expect(runValidate932ExportsCli([`--products=${productsPath}`], productsOnlyIo)).toBe(0)
    expect(productsOnlyIo.getOut().trim()).toBe('corpusItems=0 lowConf=0 multiSize=0 products=1')
  })

  it('fails closed (exit 1) on empty arrays, invalid schema, unknown taxonomy slug, or symlinks', () => {
    const dir = makeTempDir()

    // Empty corpus items
    const emptyCorpusPath = path.join(dir, 'empty-corpus.json')
    writeFileSync(emptyCorpusPath, JSON.stringify({ schemaVersion: 1, items: [] }), 'utf8')
    const emptyCorpusIo = createStreams()
    expect(runValidate932ExportsCli([`--corpus=${emptyCorpusPath}`], emptyCorpusIo)).toBe(1)
    expect(emptyCorpusIo.getErr()).toContain('validation failed')

    // Empty products
    const emptyProductsPath = path.join(dir, 'empty-products.json')
    writeFileSync(emptyProductsPath, JSON.stringify({ schemaVersion: 1, products: [] }), 'utf8')
    const emptyProductsIo = createStreams()
    expect(runValidate932ExportsCli([`--products=${emptyProductsPath}`], emptyProductsIo)).toBe(1)
    expect(emptyProductsIo.getErr()).toContain('validation failed')

    // Unknown taxonomy slug in expectedCategorySlug
    const badTaxoPath = path.join(dir, 'bad-taxo.json')
    const badTaxo = structuredClone(VALID_CORPUS)
    badTaxo.items[0]!.expectedCategorySlug = 'not-a-real-bucket-slug'
    writeFileSync(badTaxoPath, JSON.stringify(badTaxo), 'utf8')
    const badTaxoIo = createStreams()
    expect(runValidate932ExportsCli([`--corpus=${badTaxoPath}`], badTaxoIo)).toBe(1)
    expect(badTaxoIo.getErr()).toContain('unknown taxonomy slug')

    // Invalid sizeUnit in products
    const badProductsPath = path.join(dir, 'bad-products.json')
    const badProducts = structuredClone(VALID_PRODUCTS)
    badProducts.products[0]!.sizeUnit = 'kg'
    writeFileSync(badProductsPath, JSON.stringify(badProducts), 'utf8')
    const badProductsIo = createStreams()
    expect(runValidate932ExportsCli([`--products=${badProductsPath}`], badProductsIo)).toBe(1)
    expect(badProductsIo.getErr()).toContain('validation failed')

    // Symlink target refused by readRegularFileBytes
    const realProductsPath = path.join(dir, 'real-products.json')
    const symlinkProductsPath = path.join(dir, 'link-products.json')
    writeFileSync(realProductsPath, JSON.stringify(VALID_PRODUCTS), 'utf8')
    symlinkSync(realProductsPath, symlinkProductsPath)
    const symlinkIo = createStreams()
    expect(runValidate932ExportsCli([`--products=${symlinkProductsPath}`], symlinkIo)).toBe(1)
    expect(symlinkIo.getErr()).toContain('regular non-symlink file')
  })
})
