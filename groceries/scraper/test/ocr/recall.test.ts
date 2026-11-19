// Per-page recall accounting (OCR QA 2026-11-18, findings QA-05 + F6, issue
// #160): the printed-price counter, the shortfall threshold, the ONE
// enumeration second pass's reconciliation, and the reject-class accounting.

import { describe, expect, it } from 'vite-plus/test'

import { REJECT_REASONS, reasonBucket } from '../../src/ocr/parse.js'
import {
  countPrintedPriceValues,
  countValidated,
  needsSecondPass,
  RECALL_SHORTFALL_TRIGGER,
  reconcilePasses,
  recordPageRecall,
  shortfallTiles,
  tileKey,
  type PageRecall,
} from '../../src/ocr/recall.js'

describe('countPrintedPriceValues (QA-05 tilesVisible)', () => {
  it('counts one distinct printed price per tile', () => {
    expect(
      countPrintedPriceValues([
        { name: 'Teh Gelas 350 ml', price: 5000, priceText: 'Rp 5.000' },
        { name: 'Rinso Detergent Powder 700 g', price: 19900, priceText: 'Rp 19.900' },
        { name: 'Mamy Poko Pants S38', price: 56900, priceText: 'Rp 56.900' },
      ])
    ).toBe(3)
  })

  it('collapses the same amount quoted twice (quote + tier chip) to one tile', () => {
    // The Yomart tier chip reprints the tile's own price; the value set is
    // what counts, so the chip adds no phantom tile.
    expect(
      countPrintedPriceValues([
        {
          name: 'Sachet 44.900 promo',
          price: 44900,
          priceText: 'Rp 44.900',
          promo: ['HARGA PROMO 16, 18,19 NOV 44.900'],
        },
      ])
    ).toBe(1)
  })

  it('counts the second printed amount of a dual-price BELI-N tile (F6b)', () => {
    // The Tango block prints the shelf price AND the BELI-2 price; the promo
    // text carries the second amount, and tilesVisible must see both — the
    // shortfall trigger is what buys the page its enumeration pass.
    expect(
      countPrintedPriceValues([
        {
          name: 'Tango 110 g BELI 2',
          price: 23000,
          priceText: 'Rp 23.000',
          promo: ['BELI 2 27.500'],
        },
      ])
    ).toBe(2)
  })

  it('falls back to the price field when the row carries no priceText quote', () => {
    // Rows extracted before the priceText field existed.
    expect(countPrintedPriceValues([{ name: 'Kopi 165 g', price: 12500 }])).toBe(1)
  })

  it('ignores unpriced rows and non-price numbers', () => {
    // A price_missing row (the no-price BELI GRATIS tiles, report F3) prints
    // no Rupiah amount — it must not inflate tilesVisible. Sizes ("350 ml",
    // "700 g") and dates are not dotted amounts.
    expect(
      countPrintedPriceValues([
        { name: 'BELI 2 GRATIS 1', price: null, priceText: null },
        { name: 'Teh Gelas 350 ml', price: null },
        { name: 'Rinso 700/650 g', price: null },
      ])
    ).toBe(0)
  })

  it('is empty for an empty page extraction', () => {
    expect(countPrintedPriceValues([])).toBe(0)
  })
})

describe('shortfall + the second-pass threshold (QA-05)', () => {
  it('the shortfall is visible tiles minus extracted minus rejected', () => {
    expect(shortfallTiles(26, 21, 0)).toBe(5)
    expect(shortfallTiles(26, 23, 3)).toBe(0)
    expect(shortfallTiles(21, 26, 0)).toBe(0)
    expect(shortfallTiles(0, 0, 0)).toBe(0)
  })

  it('extracted-then-rejected tiles never double-report: banner_like owns them', () => {
    // The F6a page BEFORE the classifier fix: 3 tiles extracted then rejected
    // banner_like, the other 23 priced tiles validated. The shortfall is 0 —
    // those tiles already surfaced under their own reason.
    expect(shortfallTiles(26, 23, 3)).toBe(0)
  })

  it(`triggers at ${RECALL_SHORTFALL_TRIGGER} missing tiles, not below`, () => {
    expect(RECALL_SHORTFALL_TRIGGER).toBe(2)
    expect(needsSecondPass(26, 25, 0)).toBe(false)
    expect(needsSecondPass(26, 24, 1)).toBe(false)
    expect(needsSecondPass(26, 24, 0)).toBe(true)
    expect(needsSecondPass(26, 23, 0)).toBe(true)
    expect(needsSecondPass(26, 21, 0)).toBe(true)
    // A tier chip mismatching the shelf quote on a healthy page is 1 tile of
    // noise — no pass.
    expect(needsSecondPass(22, 21, 0)).toBe(false)
  })

  it('rejects nothing and extracts nothing on an empty page', () => {
    expect(countValidated([], 'page.jpg')).toEqual({ extracted: 0, rejected: 0 })
  })

  it('counts validation outcomes without touching counters or logs', () => {
    // The ZINC tile is exactly the F6a shape — post-classifier-fix it
    // validates here, which is why the pure count sees it as extracted.
    const counts = countValidated(
      [
        { name: 'ZINC Shampoo 170ml all variants', price: 17900 },
        { name: 'BELI 2 GRATIS 1', price: null },
        { name: 'Teh Gelas 350 ml', price: 5000 },
      ],
      'page.jpg'
    )
    expect(counts).toEqual({ extracted: 2, rejected: 1 })
  })

  it('the reject class is a known bucket, not an other', () => {
    expect(REJECT_REASONS).toContain('tile_unextracted')
    expect(reasonBucket('tile_unextracted')).toBe('tile_unextracted')
  })
})

describe('reconcilePasses (the enumeration second pass)', () => {
  const zinc = { name: 'ZINC Shampoo 170ml all variants', price: 17900 }
  const mamypoko = { name: 'Mamy Poko Pants S38', price: 56900 }

  it('keeps the first pass verbatim and appends only new tiles', () => {
    const second = [zinc, { name: 'So Good Crispy Chicken Nugget 400 g', price: 33950 }]
    const merged = reconcilePasses([zinc, mamypoko], second)
    expect(merged).toHaveLength(3)
    expect(merged[0]).toBe(zinc)
    expect(merged[1]).toBe(mamypoko)
    expect(merged[2]).toEqual(second[1])
  })

  it('never double-counts a tile both passes reported (normalized name+price)', () => {
    const reformatted = { name: 'zinc  shampoo  170ml  all variants', price: 'Rp 17.900' }
    const merged = reconcilePasses(
      [zinc],
      [reformatted, { name: 'Cimory Greek Yogurt 400 g', price: 36900 }]
    )
    expect(merged).toHaveLength(2)
    expect(tileKey(reformatted)).toBe(tileKey(zinc))
  })

  it('collapses duplicates within the second pass itself', () => {
    const merged = reconcilePasses(
      [zinc],
      [mamypoko, { name: 'MAMY POKO PANTS S38', price: 56900 }]
    )
    expect(merged).toHaveLength(2)
  })

  it('keeps two different tiles that print the same price apart', () => {
    const a = { name: 'Teh Gelas 350 ml', price: 5000 }
    const b = { name: 'Sasa Santan 65 ml', price: 5000 }
    expect(reconcilePasses([a], [b])).toHaveLength(2)
  })

  it('a tile rejected in the first pass is not resurrected under a new spelling', () => {
    // The banner tile the first pass emitted and validation rejected: the
    // second pass re-reporting the same tile must not duplicate it (it would
    // re-validate and, post-classifier-fix, publish twice).
    const bannerTile = { name: 'ZINC Shampoo 170ml all variants', price: 17900 }
    const merged = reconcilePasses(
      [bannerTile],
      [{ name: 'ZINC Shampoo 170 ml all variants', price: 17900 }]
    )
    expect(merged).toHaveLength(1)
  })
})

describe('recordPageRecall (the store accumulator)', () => {
  const page = (over: Partial<PageRecall>): PageRecall => ({
    image: 'page-01.jpg',
    tilesVisible: 26,
    tilesExtracted: 26,
    tilesUnextracted: 0,
    secondPass: false,
    ...over,
  })

  it('starts the store block from the first page', () => {
    const acc = recordPageRecall(undefined, page({}))
    expect(acc).toEqual({
      pages: [page({})],
      tilesVisible: 26,
      tilesExtracted: 26,
      tilesUnextracted: 0,
      secondPasses: 0,
    })
  })

  it('accumulates totals and the second-pass count across pages', () => {
    let acc = recordPageRecall(undefined, page({}))
    acc = recordPageRecall(
      acc,
      page({
        image: 'page-02.jpg',
        tilesVisible: 24,
        tilesExtracted: 21,
        tilesUnextracted: 3,
        secondPass: true,
      })
    )
    expect(acc.tilesVisible).toBe(50)
    expect(acc.tilesExtracted).toBe(47)
    expect(acc.tilesUnextracted).toBe(3)
    expect(acc.secondPasses).toBe(1)
    expect(acc.pages).toHaveLength(2)
  })
})
