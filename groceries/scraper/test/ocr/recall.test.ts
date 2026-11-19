// Per-page recall accounting (OCR QA 2026-11-18, findings QA-05 + F6, issue
// #160): the printed-price counter, the shortfall threshold, the ONE
// enumeration second pass's reconciliation, and the reject-class accounting.

import { describe, expect, it } from 'vite-plus/test'

import { REJECT_REASONS, reasonBucket, type RawOcrItem } from '../../src/ocr/parse.js'
import {
  countValidated,
  needsSecondPass,
  printedPriceValues,
  RECALL_SHORTFALL_TRIGGER,
  reconcilePasses,
  recordPageRecall,
  shortfallTiles,
  tileKey,
  unclaimedTiles,
  type PageRecall,
} from '../../src/ocr/recall.js'

describe('printedPriceValues (QA-05 tilesVisible)', () => {
  it('counts one distinct printed price per tile', () => {
    expect(
      printedPriceValues([
        { name: 'Teh Gelas 350 ml', price: 5000, priceText: 'Rp 5.000' },
        { name: 'Rinso Detergent Powder 700 g', price: 19900, priceText: 'Rp 19.900' },
        { name: 'Mamy Poko Pants S38', price: 56900, priceText: 'Rp 56.900' },
      ]).size
    ).toBe(3)
  })

  it('collapses the same amount quoted twice (quote + tier chip) to one tile', () => {
    // The Yomart tier chip reprints the tile's own price; the value set is
    // what counts, so the chip adds no phantom tile.
    expect(
      printedPriceValues([
        {
          name: 'Sachet 44.900 promo',
          price: 44900,
          priceText: 'Rp 44.900',
          promo: ['HARGA PROMO 16, 18,19 NOV 44.900'],
        },
      ]).size
    ).toBe(1)
  })

  it('counts the second printed amount of a dual-price BELI-N tile (F6b)', () => {
    // The Tango block prints the shelf price AND the BELI-2 price; the promo
    // text carries the second amount, and tilesVisible must see both — the
    // raw shortfall trigger is what buys the page its enumeration pass.
    expect(
      printedPriceValues([
        {
          name: 'Tango 110 g BELI 2',
          price: 23000,
          priceText: 'Rp 23.000',
          promo: ['BELI 2 27.500'],
        },
      ]).size
    ).toBe(2)
  })

  it('falls back to the price field when the row carries no priceText quote', () => {
    // Rows extracted before the priceText field existed.
    expect(printedPriceValues([{ name: 'Kopi 165 g', price: 12500 }]).size).toBe(1)
  })

  it('ignores unpriced rows and non-price numbers', () => {
    // A price_missing row (the no-price BELI GRATIS tiles, report F3) prints
    // no Rupiah amount — it must not inflate tilesVisible. Sizes ("350 ml",
    // "700 g") and dates are not dotted amounts.
    expect(
      printedPriceValues([
        { name: 'BELI 2 GRATIS 1', price: null, priceText: null },
        { name: 'Teh Gelas 350 ml', price: null },
        { name: 'Rinso 700/650 g', price: null },
      ]).size
    ).toBe(0)
  })

  it('is empty for an empty page extraction', () => {
    expect(printedPriceValues([]).size).toBe(0)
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

// The PUBLISHED residual (thermos A1, PR #188 review): values NO emitted item
// claimed. The visible set counts every printed amount; a tile printing TWO
// amounts (the F6b BELI-N dual-price tile, QA-01's one-day-price chip) yields
// one item — an arithmetic residual would fabricate a phantom tile_unextracted
// into the published itemsRejected. Each emitted item claims what it consumed,
// so the phantom classes count 0 while a real unclaimed gap still fires.
describe('unclaimedTiles (the published tile_unextracted residual, thermos A1)', () => {
  // The F6b Yomart dual-price tile: shelf 23.000 + BELI-2 27.500 on the tile.
  const tango: RawOcrItem = {
    name: 'Tango 110 g BELI 2',
    price: 23000,
    priceText: 'Rp 23.000',
    promo: ['BELI 2 27.500'],
  }
  // QA-01's one-day-price chip: shelf 3.490 + the "HARGA PROMO 13 & 15 NOV
  // 3.990" chip on the same tile.
  const jeruk: RawOcrItem = {
    name: 'Jeruk Shantang',
    price: 3490,
    priceText: 'Rp 3.490',
    promo: ['HARGA PROMO 13 & 15 NOV 3.990'],
  }

  it.each([
    ['the F6b dual-price tile', [tango]],
    ["QA-01's one-day-price chip tile", [jeruk]],
  ])('%s claims both its printed amounts — no phantom reject', (_label, batch) => {
    const visible = printedPriceValues(batch)
    expect(visible.size).toBe(2)
    // The emitted batch carries the item — product or reject, either way it
    // claims the values it consumed. Pinning the CLAIMED rule's coverage: a
    // shelf-only claimed rule would leave the second amount unclaimed here.
    const claimed = printedPriceValues(batch)
    expect(unclaimedTiles(visible, claimed)).toBe(0)
  })

  it('a merged tile claims the sibling prices its promo swallowed', () => {
    // The QA-05 failure shape (the pipeline fixture): one item for three
    // priced tiles — the promo carries the sibling prices. Claimed, so the
    // merged tile's remedy is the raw-triggered second pass, never a phantom
    // reject.
    const merged: RawOcrItem = {
      name: 'Mamy Poko Pants',
      price: 56900,
      priceText: 'Rp 56.900',
      promo: ['M32 46.900', 'XL24 61.900'],
    }
    const gula: RawOcrItem = { name: 'Gula Pasir', price: 17000, priceText: 'Rp 17.000' }
    const visible = printedPriceValues([merged, gula])
    expect(visible.size).toBe(4)
    expect(unclaimedTiles(visible, printedPriceValues([merged, gula]))).toBe(0)
  })

  it('a real 2-of-26 shortfall fires with the exact unclaimed count', () => {
    // 26 priced tiles visible; the emitted batch lost 2 of them between the
    // visible count and the emission — values NO emitted item claimed, the
    // guard's case. The class fires with the right count.
    const page: RawOcrItem[] = Array.from({ length: 26 }, (_, i) => ({
      name: `Tile ${i + 1}`,
      price: 1000 + i * 500,
    }))
    const visible = printedPriceValues(page)
    expect(visible.size).toBe(26)
    const emitted = page.slice(0, 24)
    expect(unclaimedTiles(visible, printedPriceValues(emitted))).toBe(2)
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

  it('collapses a second-pass re-read under a MORE SPECIFIC name at the same price (A2)', () => {
    // The enumerate pass re-reads the same tile ("Mamy Poko Pants" → "Mamy
    // Poko Pants S38", same price): the name+price key misses the rename and
    // both would validate and double-publish. Same shelf price + one
    // normalized name containing the other is the same tile.
    const merged = reconcilePasses(
      [{ name: 'Mamy Poko Pants', price: 56900 }],
      [{ name: 'Mamy Poko Pants S38', price: 56900 }]
    )
    expect(merged).toHaveLength(1)
    expect(merged[0]!.name).toBe('Mamy Poko Pants')
  })

  it('collapses the reverse rename too (the second pass less specific)', () => {
    const merged = reconcilePasses(
      [{ name: 'Mamy Poko Pants S38', price: 56900 }],
      [{ name: 'Mamy Poko Pants', price: 56900 }]
    )
    expect(merged).toHaveLength(1)
    expect(merged[0]!.name).toBe('Mamy Poko Pants S38')
  })

  it('sibling recovery stays intact: a more specific tile at ITS OWN price joins (A2)', () => {
    // The containment rule requires price equality — the QA-05 siblings carry
    // DIFFERENT prices than the tile they were split from.
    const merged = reconcilePasses(
      [{ name: 'Mamy Poko Pants', price: 56900 }],
      [{ name: 'Mamy Poko Pants M32', price: 46900 }]
    )
    expect(merged).toHaveLength(2)
    expect(merged[1]!.name).toBe('Mamy Poko Pants M32')
    expect(merged[1]!.price).toBe(46900)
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
