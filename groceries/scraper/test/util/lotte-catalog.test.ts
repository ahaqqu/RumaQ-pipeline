// Issue #204 prototype — unit tests for the pure LOTTE catalog-coordinate
// binder (src/util/lotte-catalog.ts). No PDF is committed or parsed here:
// every fixture is a synthetic coordinate array TRANSCRIBED from the real
// /promosi text layer (media/2304 JABODETABEK grosir edition + media/2327
// SBS mart edition, probed 2026-11-21 — coordinates in page points, y up
// from the bottom). Each test reproduces one observed price shape so the
// binding rules stay pinned to the source layout.

import { describe, expect, it } from 'vite-plus/test'

import { dedupeTokens, parseCatalogPage, type CatalogToken } from '../../src/util/lotte-catalog.js'

/** Token builder: x left edge, y baseline (up from bottom), fontSize, width. */
const t = (str: string, x: number, y: number, fontSize: number, width: number): CatalogToken => ({
  str,
  x,
  y,
  fontSize,
  width,
})

describe('dedupeTokens', () => {
  it('drops the fill+stroke double emission (exact duplicates) and empties', () => {
    const tokens = [
      t('LUWAK', 224.6, 540.9, 8, 30.8),
      t('LUWAK', 224.6, 540.9, 8, 30.8), // stroke twin
      t('LUWAK', 224.6, 540.9, 8, 30.8), // and again
      t(' ', 255.4, 540.9, 8, 0.2), // whitespace
      t('White Koffie', 257.1, 540.9, 8, 47.1),
    ]
    const out = dedupeTokens(tokens)
    expect(out).toHaveLength(2)
    expect(out.map((x) => x.str)).toEqual(['LUWAK', 'White Koffie'])
  })

  it('drops non-finite transforms (rotated footer items arrive with NaN)', () => {
    const out = dedupeTokens([
      t('JABOTABEK ', Number.NaN, Number.NaN, 8, Number.NaN),
      t('17 - 30 November 2026', 48.9, 13.7, 10, 109.9),
    ])
    expect(out).toHaveLength(1)
    expect(out[0].str).toBe('17 - 30 November 2026')
  })
})

describe('parseCatalogPage — binding rule (price → nearest name block above, column match)', () => {
  it('binds the two-price shape (struck base fs10 above, offer fs18 below) with floating Rp fragments', () => {
    // ROMA Sari Gandum 240 g — page 2 col 1, transcribed
    const tokens = [
      t('ROMA', 39.7, 706.9, 8, 25.6),
      t('Sari Gandum 240 g', 66.9, 706.9, 8, 70.2),
      t('Rp', 41.1, 580.9, 4, 5.0), // floats 4.5pt above the base line
      t('/pc', 39.9, 576.4, 4, 6.3),
      t('12.200', 46.7, 576.4, 10, 33.3),
      t('Rp', 41.7, 563.4, 6, 7.6), // floats 7pt above the offer line
      t('/pc', 39.9, 556.4, 6, 9.4),
      t('9.900', 49.9, 556.4, 18, 52.0),
    ]
    const parsed = parseCatalogPage(tokens)
    expect(parsed.unboundPrices).toHaveLength(0)
    expect(parsed.cells).toHaveLength(1)
    const cell = parsed.cells[0]
    expect(cell.name).toBe('ROMA Sari Gandum 240 g')
    expect(cell.confidence).toBe('high')
    expect(cell.prices).toHaveLength(2)
    const [offer, base] = cell.prices
    expect(offer.kind).toBe('offer')
    expect(offer.amount).toBe(9900)
    expect(offer.unit).toBe('/pc')
    expect(base.kind).toBe('base')
    expect(base.amount).toBe(12200)
    expect(base.unit).toBe('/pc')
  })

  it('resolves kinds RELATIVELY per card (SBS prints fs14 vs fs22, grosir fs10 vs fs18)', () => {
    // GOOD DAY Kopi — SBS page 1: reference price prints at fs 14
    const tokens = [
      t('GOOD DAY', 430.9, 869.8, 8, 44.6),
      t('Kopi', 477.2, 868.8, 8, 16.3),
      t('Semua Varian 30x20 g', 430.9, 858.8, 8, 83.4),
      t('Rp', 435.9, 848.8, 5, 6.3),
      t('/pak', 431.3, 843.9, 5, 10.8),
      t('60.500', 442.7, 842.8, 14, 46.6),
      t('Rp', 439.0, 829.3, 8, 10.1),
      t('/pak', 431.7, 820.8, 8, 17.4),
      t('44.900', 449.6, 820.8, 22, 77.7),
    ]
    const parsed = parseCatalogPage(tokens)
    const cell = parsed.cells[0]
    const [offer, base] = cell.prices
    expect(offer.amount).toBe(44900)
    expect(offer.kind).toBe('offer')
    expect(base.amount).toBe(60500)
    expect(base.kind).toBe('base')
    expect(base.unit).toBe('/pak')
  })

  it('resolves base/offer RELATIVELY when both print below any absolute threshold (fs12 offer over fs10 base)', () => {
    // Thermos B1 (#208 review): the committed fixtures all print offers at
    // fs18/fs22 and bases at fs10/fs14, so a broken absolute-threshold rule
    // (e.g. "fontSize >= 16 → offer") would pass 21/22. This card prints BOTH
    // prices below that band — the offer must still win by relative size.
    const tokens = [
      t('BENG BENG', 39.7, 540.9, 8, 40.0),
      t('Wafer Chocolate 25 g', 84.9, 540.9, 8, 80.0),
      t('Rp', 41.1, 430.2, 4, 5.0),
      t('/pc', 40.2, 425.7, 4, 6.3),
      t('2.500', 49.4, 425.7, 10, 27.2), // reference price, fs10
      t('Rp', 41.7, 413.4, 6, 7.6),
      t('/pc', 39.9, 408.9, 6, 9.4),
      t('2.000', 49.9, 408.9, 12, 40.0), // emphasized offer, fs12 — still under 16
    ]
    const parsed = parseCatalogPage(tokens)
    expect(parsed.cells).toHaveLength(1)
    const cell = parsed.cells[0]
    expect(cell.name).toBe('BENG BENG Wafer Chocolate 25 g')
    const [offer, base] = cell.prices
    expect(offer.kind).toBe('offer')
    expect(offer.amount).toBe(2000)
    expect(offer.unit).toBe('/pc')
    expect(base.kind).toBe('base')
    expect(base.amount).toBe(2500)
    expect(base.unit).toBe('/pc')
    expect(parsed.warnings.some((w) => w.includes('same-size prices'))).toBe(false)
  })

  it('pairs staggered BELI chips with their tier price (BELI 1 base, BELI 24 offer)', () => {
    // ULTRA MILK Susu UHT — page 3 col 2, transcribed
    const tokens = [
      t('ULTRA MILK', 184.3, 540.9, 8, 50.7),
      t('Susu UHT Cokelat/', 236.6, 540.9, 8, 70.4),
      t('Stroberi/Moka 250 ml', 184.3, 531.9, 8, 80.7),
      // base line + its BELI 1 chip + floating Rp
      t('Rp', 185.7, 415.7, 4, 5.0),
      t('/pc', 184.5, 411.2, 4, 6.3),
      t('6.800', 191.3, 411.2, 10, 27.2),
      t('BELI', 221.2, 411.2, 6, 11.4),
      t('1', 233.8, 411.2, 6, 3.7),
      // offer line + its BELI 24 chip (chip word staggers 6.7pt above)
      t('Rp', 186.3, 401.2, 6, 7.6),
      t('BELI', 251.1, 397.9, 6, 13.7),
      t('/pc', 184.5, 391.2, 6, 9.4),
      t('6.300', 194.5, 391.2, 18, 52.0),
      t('24', 254.2, 391.2, 6, 7.5),
    ]
    const parsed = parseCatalogPage(tokens)
    expect(parsed.cells).toHaveLength(1)
    const cell = parsed.cells[0]
    expect(cell.name).toBe('ULTRA MILK Susu UHT Cokelat/ / Stroberi/Moka 250 ml')
    const [offer, base] = cell.prices
    expect(offer.amount).toBe(6300)
    expect(offer.beliQty).toBe(24)
    expect(base.amount).toBe(6800)
    expect(base.beliQty).toBe(1)
    expect(cell.prices.every((p) => p.unit === '/pc')).toBe(true)
  })

  it('keeps mixed-unit tiers on their own units (BELI 1 /pc vs BELI 72 /karton)', () => {
    // SUNLIGHT Liquid Lime — page 3 col 2 (tier units differ per tier)
    const tokens = [
      t('SUNLIGHT', 184.3, 211.1, 8, 42.6),
      t('Liquid Lime 90/92 g', 228.5, 211.1, 8, 72.3),
      t('Rp', 186.1, 76.7, 4, 5.0),
      t('/pc', 184.9, 73.4, 4, 6.3),
      t('1.700', 191.7, 73.4, 10, 27.2),
      t('BELI', 221.6, 73.4, 6, 11.4),
      t('1', 234.2, 73.4, 6, 3.7),
      t('Rp', 198.4, 61.2, 6, 7.6),
      t('BELI', 286.3, 61.2, 6, 13.7),
      t('/karton', 184.8, 54.2, 6, 21.2),
      t('115.200', 206.6, 54.2, 18, 75.1),
      t('72', 289.4, 54.2, 6, 7.5),
    ]
    const parsed = parseCatalogPage(tokens)
    const cell = parsed.cells[0]
    const [offer, base] = cell.prices
    expect(offer.amount).toBe(115200)
    expect(offer.unit).toBe('/karton')
    expect(offer.beliQty).toBe(72)
    expect(base.amount).toBe(1700)
    expect(base.unit).toBe('/pc')
    expect(base.beliQty).toBe(1)
  })

  it('captures the pack chip, jatuhnya breakdown and single-tier price (POP MIE)', () => {
    // POP MIE Kuah — page 2 col 1: "24 pcs" chip, single fs18 price, jatuhnya line
    const tokens = [
      t('POP MIE', 39.7, 211.1, 8, 34.2),
      t('Kuah Semua Varian 75 g', 75.5, 211.1, 8, 90.8),
      t('pcs', 63.4, 104.0, 12, 19.8), // chip word sits ABOVE the number
      t('24', 45.0, 98.4, 15, 18.3),
      t('Rp', 53.2, 71.2, 4, 5.0),
      t('/karton', 39.7, 64.2, 4, 21.1),
      t('106.200', 61.3, 64.2, 18, 75.1),
      t('*Jatuhnya :', 39.7, 54.2, 6, 32.4),
      t('Rp4.450', 73.3, 54.2, 6, 24.7),
      t('/pc', 98.0, 54.2, 6, 9.4),
    ]
    const parsed = parseCatalogPage(tokens)
    expect(parsed.cells).toHaveLength(1)
    const cell = parsed.cells[0]
    expect(cell.packSize).toEqual({ qty: 24, unit: 'pcs' })
    expect(cell.jatuhnya).toEqual({ amount: 4450, unit: '/pc' })
    expect(cell.prices).toHaveLength(1)
    expect(cell.prices[0].amount).toBe(106200)
    expect(cell.prices[0].unit).toBe('/karton')
    expect(cell.prices[0].kind).toBe('offer')
  })

  it('parses kerning-split amounts (chip fragments and jatuhnya "Rp1."+"535")', () => {
    // AQUA Air Mineral — page 3 col 1: jatuhnya amount splits into two items
    const tokens = [
      t('AQUA', 112.8, 706.9, 8, 24.4),
      t('Air Mineral 330 ml', 138.9, 706.9, 8, 67.3),
      t('pcs', 136.5, 604.9, 12, 19.8),
      t('24', 118.1, 599.2, 15, 18.3),
      t('Rp', 126.6, 572.7, 4, 5.0),
      t('/karton', 112.9, 565.7, 4, 21.2),
      t('36.800', 134.7, 565.7, 18, 63.5),
      t('*Jatuhnya :', 112.8, 556.4, 6, 32.4),
      t('Rp1.', 146.5, 556.4, 6, 13.5),
      t('535', 160.0, 556.4, 6, 11.2),
      t('/pc', 171.2, 556.4, 6, 9.4),
    ]
    const parsed = parseCatalogPage(tokens)
    const cell = parsed.cells[0]
    expect(cell.jatuhnya).toEqual({ amount: 1535, unit: '/pc' })
    expect(cell.packSize).toEqual({ qty: 24, unit: 'pcs' })
    expect(cell.prices[0].amount).toBe(36800)
  })

  it('merges SBS kerning-split price digits ("2"+"0"+".800" → 20.800)', () => {
    const tokens = [
      t('FIESTA', 547.0, 868.8, 8, 36.5),
      t('Crispy Bubble Nugget', 563.2, 860.1, 8, 88.0),
      t('400 g', 563.2, 851.1, 8, 30.0),
      t('Rp', 578.1, 843.9, 5, 6.3),
      t('/pc', 576.5, 839.0, 5, 7.9),
      t('2', 585.0, 839.0, 10, 8.5),
      t('0', 593.5, 839.0, 10, 8.5),
      t('.800', 602.0, 839.0, 10, 29.5),
    ]
    const parsed = parseCatalogPage(tokens)
    expect(parsed.cells[0].prices[0].amount).toBe(20800)
    expect(parsed.cells[0].prices[0].unit).toBe('/pc')
  })

  it('binds the member shape (NON MEMBER small above, member price big below) and the region note', () => {
    // Saikoro Meltique — page 8 col 1: Point SPECIAL PRICE member card
    const tokens = [
      t('Saikoro Meltique', 35.0, 662.0, 8, 67.3),
      t('500 g', 103.9, 662.0, 8, 20.4),
      t('SPECIAL', 38.3, 598.3, 8, 34.7),
      t('PRICE', 38.3, 589.9, 8, 35.3),
      t('NON', 41.6, 572.3, 6, 9.3),
      t('Rp', 57.9, 572.3, 4, 5.0),
      t('MEMBER', 37.0, 568.2, 6, 18.4),
      t('/pak', 57.9, 568.2, 4, 8.7),
      t('79.900', 67.2, 568.2, 10, 33.3),
      t('Rp', 41.4, 555.8, 6, 8.8),
      t('/pak', 35.0, 547.8, 6, 15.2),
      t('74.900', 50.1, 547.8, 18, 70.2),
      t('*Harga JABOTABEK-Karawang', 35.0, 538.9, 6, 89.4),
      t('Luar JABOTABEK-Karawang :', 35.0, 530.9, 6, 85.0),
      t('Rp77.900', 121.2, 530.9, 6, 28.4),
      t('/pak', 149.6, 530.9, 6, 13.0),
    ]
    const parsed = parseCatalogPage(tokens)
    expect(parsed.cells).toHaveLength(1)
    const cell = parsed.cells[0]
    const [offer, base] = cell.prices
    expect(offer.amount).toBe(74900)
    expect(offer.kind).toBe('offer')
    expect(base.amount).toBe(79900)
    expect(base.memberBadge).toBe(true) // the badge prints on the non-member line
    expect(cell.prices.some((p) => p.memberBadge)).toBe(true)
    expect(cell.regionNotes).toContain('Luar JABOTABEK-Karawang : Rp77.900/pak')
    expect(cell.regionNotes).toContain('*Harga JABOTABEK-Karawang')
    // the region amount must NOT leak into prices
    expect(cell.prices.map((p) => p.amount)).toEqual([74900, 79900])
  })

  it('flags HARGA MULAI offers and folds the second product line below the price as a shared name', () => {
    // ME-O Cat Food — page 8 col 1: mulai badge + name-below-price variant
    const tokens = [
      t('ME-O', 28.3, 364.9, 8, 24.6),
      t('Cat Food 80 g/', 54.6, 364.9, 8, 54.0),
      t('Creamy Treats 4x15 g', 28.3, 355.9, 8, 81.7),
      t('Rp', 30.9, 272.5, 4, 5.0),
      t('/pc', 29.6, 267.5, 4, 6.3),
      t('8.500', 36.5, 267.5, 10, 27.2),
      t('HARGA', 32.2, 255.9, 6, 20.7),
      t('Rp', 59.1, 255.9, 6, 7.6),
      t('MULAI', 33.1, 247.9, 6, 18.8),
      t('/pc', 57.3, 247.9, 6, 9.4),
      t('6.900', 67.3, 247.9, 18, 52.0),
      t('ME-O', 35.8, 237.5, 6, 18.4),
      t('Cat Food 80 g', 55.4, 237.5, 6, 37.9),
    ]
    const parsed = parseCatalogPage(tokens)
    expect(parsed.cells).toHaveLength(1)
    const cell = parsed.cells[0]
    const [offer, base] = cell.prices
    expect(offer.amount).toBe(6900)
    expect(offer.hargaMulai).toBe(true)
    expect(base.amount).toBe(8500)
    expect(cell.sharedNames).toEqual(['ME-O Cat Food 80 g'])
  })

  it('consumes the region label amount line (Luar … : Rp49.900/100 g on its own line) without pricing it', () => {
    // Timun AB Curah — page 5 produce card: exception amount printed one line
    // below the label
    const tokens = [
      t('Timun AB Curah', 38.0, 695.0, 8, 70.0),
      t('Rp', 40.0, 611.0, 4, 5.0),
      t('/100 g', 39.0, 607.0, 4, 24.0),
      t('1.690', 64.0, 607.0, 18, 40.0),
      t('Luar JABOTABEK-Karawang :', 38.0, 584.0, 6, 85.0),
      t('Rp1.590', 40.0, 578.0, 6, 28.4),
      t('/100 g', 69.6, 578.0, 6, 24.0),
    ]
    const parsed = parseCatalogPage(tokens)
    expect(parsed.cells).toHaveLength(1)
    const cell = parsed.cells[0]
    expect(cell.prices.map((p) => p.amount)).toEqual([1690])
    expect(cell.regionNotes).toContain('Luar JABOTABEK-Karawang : Rp1.590 /100 g')
    expect(parsed.unboundPrices).toHaveLength(0)
  })

  it('captures member-city exceptions as notes, not prices (Member Medan : Rp18.800/pc)', () => {
    const tokens = [
      t('SOVIA Minyak Goreng 1 liter', 554.3, 820.0, 8, 90.0),
      t('Rp', 556.0, 790.0, 4, 5.0),
      t('/pc', 555.0, 785.0, 4, 6.3),
      t('17.800', 562.0, 785.0, 18, 60.0),
      t('Harga Pulau Jawa', 547.0, 760.1, 6, 50.3),
      t('Member Medan :', 546.8, 753.1, 6, 47.3),
      t('Rp18.800', 595.4, 753.1, 6, 28.4),
      t('/pc', 623.8, 753.1, 6, 9.4),
      t('Member Makassar :', 546.8, 746.1, 6, 55.4),
      t('Rp18.900', 603.5, 746.1, 6, 28.4),
      t('/pc', 632.0, 746.1, 6, 9.4),
    ]
    const parsed = parseCatalogPage(tokens)
    expect(parsed.cells).toHaveLength(1)
    const cell = parsed.cells[0]
    expect(cell.prices.map((p) => p.amount)).toEqual([17800])
    expect(cell.regionNotes).toContain('Member Medan : Rp18.800/pc')
    expect(cell.regionNotes).toContain('Member Makassar : Rp18.900/pc')
  })

  it('keeps neighbouring columns separate — a price never binds across the column gap', () => {
    // page 2 columns at x≈40 / x≈225: col2's price must bind col2's name
    const tokens = [
      t('GOLDA', 39.7, 540.9, 8, 29.5),
      t('Aren Latte 200 ml', 70.9, 540.9, 8, 65.9),
      t('LUWAK', 224.6, 540.9, 8, 30.8),
      t('White Koffie RTD Original 220 ml', 257.1, 540.9, 8, 140.0),
      t('Rp', 41.1, 430.2, 4, 5.0),
      t('/pak', 40.2, 425.7, 4, 8.7),
      t('42.000', 49.4, 425.7, 10, 33.3),
      t('Rp', 226.6, 430.2, 4, 5.0),
      t('/karton', 224.9, 425.7, 4, 14.1),
      t('97.200', 239.5, 425.7, 10, 33.3),
    ]
    const parsed = parseCatalogPage(tokens)
    expect(parsed.cells).toHaveLength(2)
    const golda = parsed.cells.find((c) => c.name.startsWith('GOLDA'))
    const luwak = parsed.cells.find((c) => c.name.startsWith('LUWAK'))
    expect(golda?.prices.map((p) => p.amount)).toEqual([42000])
    expect(luwak?.prices.map((p) => p.amount)).toEqual([97200])
    expect(parsed.unboundPrices).toHaveLength(0)
  })

  it('splits adjacent sub-cards whose names nearly abut (9.6pt gap: MAX BIO+ / SOS)', () => {
    // page 4: two cards share a visual row with only ~10pt between name texts
    const tokens = [
      t('MAX BIO+', 298.0, 301.5, 8, 41.5),
      t('Dishwash Jeruk Nipis', 341.2, 301.5, 8, 78.4),
      t('4 liter', 298.0, 292.5, 8, 21.1),
      t('SOS', 429.2, 301.5, 8, 16.6),
      t('Pembersih Lantai Sereh', 447.4, 301.5, 8, 88.0),
      t('3.6 liter', 429.2, 292.5, 8, 27.8),
      t('Rp', 307.7, 211.6, 4, 5.0),
      t('/jerigen', 298.0, 207.1, 4, 14.7),
      t('64.200', 313.3, 207.1, 10, 33.3),
      t('Rp', 313.2, 194.1, 6, 7.6),
      t('/jerigen', 298.7, 188.6, 6, 22.1),
      t('57.500', 321.3, 188.6, 18, 63.5),
      t('Rp', 438.8, 211.6, 4, 5.0),
      t('/jerigen', 429.2, 207.1, 4, 14.7),
      t('55.500', 444.4, 207.1, 10, 33.3),
      t('Rp', 444.4, 194.1, 6, 7.6),
      t('/jerigen', 429.9, 188.6, 6, 22.1),
      t('49.900', 452.5, 188.6, 18, 63.5),
    ]
    const parsed = parseCatalogPage(tokens)
    expect(parsed.cells).toHaveLength(2)
    const maxBio = parsed.cells.find((c) => c.name.startsWith('MAX BIO+'))
    const sos = parsed.cells.find((c) => c.name.startsWith('SOS'))
    expect(maxBio?.prices.map((p) => p.amount).sort((a, b) => a - b)).toEqual([57_500, 64_200])
    expect(sos?.prices.map((p) => p.amount).sort((a, b) => a - b)).toEqual([49_900, 55_500])
    expect(maxBio?.confidence).toBe('high')
    expect(sos?.confidence).toBe('high')
  })

  it('prefers the vertically nearest card over left-aligned page furniture (header cannot steal a chip)', () => {
    // page 8: the "HEMAT LEBIH BANYAK!" header sits at the chip's left edge
    // but 110pt above; the real card overlaps in x only 63pt above
    const tokens = [
      t('HEMAT LEBIH BANYAK!', 339.3, 701.6, 8, 196.6),
      t('GERY', 300.2, 662.0, 8, 22.9),
      t('Malkist Chocolate/', 324.8, 662.0, 8, 70.8),
      t('Coconut 10x18 g', 300.2, 653.0, 8, 63.2),
      t('12', 348.8, 589.9, 15, 18.3),
      t('renceng', 348.8, 576.7, 8, 47.0),
    ]
    const parsed = parseCatalogPage(tokens)
    const gery = parsed.cells.find((c) => c.name.startsWith('GERY'))
    expect(gery?.packSize).toEqual({ qty: 12, unit: 'renceng' })
    // the header stays an unbound orphan, not a card that captured the chip
    expect(parsed.orphanNames.some((n) => n.startsWith('HEMAT'))).toBe(true)
  })

  it('treats amounts without unit or currency as stray furniture, not prices', () => {
    // page 8 OVO banner: "KUOTA 1.350" — a bare amount in a marketing block
    const tokens = [
      t('KUOTA', 464.6, 149.8, 8, 17.1),
      t('1.350', 457.9, 138.9, 10, 30.5),
      t('Selama', 465.9, 133.3, 8, 14.7),
    ]
    const parsed = parseCatalogPage(tokens)
    expect(parsed.unboundPrices.some((u) => u.text.includes('1.350'))).toBe(true)
    expect(parsed.cells.every((c) => !c.prices.some((p) => p.amount === 1350))).toBe(true)
  })

  it('joins multi-line name blocks and continues indented feature lists into the card', () => {
    // MIYAKO Stand Fan — page 8 col 4: name + feature bullet list 26pt below
    const tokens = [
      t('MIYAKO', 422.9, 364.9, 8, 34.3),
      t('Stand Fan', 458.9, 364.9, 8, 37.9),
      t('KAS-1606 X 16”', 422.9, 355.9, 8, 61.6),
      t('-Material Besi', 448.9, 329.5, 6, 40.5),
      t('- Switch Rotary', 448.9, 322.5, 6, 44.6),
      t('- 3 Speed', 448.9, 315.5, 6, 27.5),
      t('Rp', 424.7, 260.4, 4, 5.0),
      t('/pc', 423.5, 255.9, 4, 6.3),
      t('349.000', 430.3, 255.9, 10, 39.3),
      t('Rp', 424.9, 242.9, 6, 7.6),
      t('/pc', 423.0, 237.5, 6, 9.4),
      t('279.000', 433.0, 237.5, 18, 75.1),
    ]
    const parsed = parseCatalogPage(tokens)
    expect(parsed.cells).toHaveLength(1)
    const cell = parsed.cells[0]
    expect(cell.name).toContain('MIYAKO Stand Fan')
    expect(cell.name).toContain('-Material Besi')
    expect(cell.name).toContain('- 3 Speed')
    const [offer, base] = cell.prices
    expect(offer.amount).toBe(279000)
    expect(base.amount).toBe(349000)
    expect(cell.confidence).toBe('high')
  })

  it('binds the grosir DAPAT multi-buy shape (unit "/2 produk" flagged multi-buy)', () => {
    // 2TANG Black Tea — page 2 col 1: DAPAT 2 produk qualifier + /2 produk offer
    const tokens = [
      t('2TANG', 39.7, 376.0, 8, 28.7),
      t('Black Tea 25’s', 70.1, 376.0, 8, 53.1),
      t('DAPAT', 45.5, 285.0, 6, 28.9),
      t('2', 54.8, 271.0, 6, 10.3),
      t('produk', 46.7, 263.0, 6, 26.5),
      t('Rp', 44.3, 249.8, 4, 5.0),
      t('/pak', 40.7, 245.3, 4, 8.7),
      t('7.500', 49.9, 245.3, 10, 27.2),
      t('Rp', 40.7, 232.3, 6, 7.6),
      t('/2 produk', 39.7, 225.3, 6, 27.1),
      t('9.900', 67.4, 225.3, 18, 52.0),
    ]
    const parsed = parseCatalogPage(tokens)
    expect(parsed.cells).toHaveLength(1)
    const cell = parsed.cells[0]
    const [offer, base] = cell.prices
    expect(offer.amount).toBe(9900)
    expect(offer.unit).toBe('/2 produk')
    expect(offer.multiBuy).toBe(true)
    expect(base.amount).toBe(7500)
    expect(base.multiBuy).toBe(false)
  })

  it('keeps BELI chips with their own price when a neighbouring card sits 20pt away', () => {
    // page 4 SIIP/MAX BIO+ boundary: the BELI 5 chip is 4.6pt right of SIIP's
    // 392.900 and ~20pt left of MAX BIO+'s 57.500 — it must pair with SIIP
    const tokens = [
      t('SIIP', 167.0, 301.5, 8, 16.0),
      t('Minyak Goreng 18 liter', 184.6, 301.5, 8, 84.5),
      t('MAX BIO+', 298.0, 301.5, 8, 41.5),
      t('Dishwash Jeruk Nipis', 341.2, 301.5, 8, 78.4),
      t('BELI', 224.7, 207.1, 6, 11.4),
      t('1', 237.3, 207.1, 6, 3.7),
      t('/jerigen', 167.4, 207.1, 4, 14.7),
      t('400.900', 182.7, 207.1, 10, 39.3),
      t('BELI', 269.5, 194.1, 6, 13.7),
      t('/jerigen', 167.1, 188.6, 6, 22.1),
      t('392.900', 189.8, 188.6, 18, 75.1),
      t('5', 274.5, 188.6, 6, 3.7),
      t('/jerigen', 298.7, 188.6, 6, 22.1),
      t('57.500', 321.3, 188.6, 18, 63.5),
    ]
    const parsed = parseCatalogPage(tokens)
    const siip = parsed.cells.find((c) => c.name.startsWith('SIIP'))
    const maxBio = parsed.cells.find((c) => c.name.startsWith('MAX BIO+'))
    const siipOffer = siip?.prices.find((p) => p.amount === 392900)
    expect(siipOffer?.beliQty).toBe(5)
    expect(maxBio?.prices.find((p) => p.amount === 57500)?.beliQty).toBeNull()
    expect(siip?.prices.find((p) => p.amount === 400900)?.beliQty).toBe(1)
  })

  it('warns on two same-size prices (SIIP prints both tiers at fs 18)', () => {
    const tokens = [
      t('SIIP', 167.0, 301.5, 8, 16.0),
      t('Minyak Goreng 18 liter', 184.6, 301.5, 8, 84.5),
      t('/jerigen', 167.4, 207.1, 4, 14.7),
      t('400.900', 182.7, 207.1, 18, 39.3),
      t('/jerigen', 167.1, 188.6, 6, 22.1),
      t('392.900', 189.8, 188.6, 18, 75.1),
    ]
    const parsed = parseCatalogPage(tokens)
    const cell = parsed.cells[0]
    expect(cell.prices[0].kind).toBe('offer') // lower line wins the offer slot
    expect(cell.prices[0].amount).toBe(392900)
    expect(cell.prices[1].kind).toBe('base')
    expect(parsed.warnings.some((w) => w.includes('same-size prices'))).toBe(true)
  })

  it('pins LINE_TOL behaviorally: Δy 2.4 joins one visual line, Δy 3.1 splits (issue #204 checklist C4)', () => {
    // LINE_TOL = 2.5 had no committed fixture. Two price lines stacked tighter
    // than any real card (real price lines sit ≥18pt apart) isolate the
    // tolerance: at 2.4pt apart the tokens must land on ONE visual line (one
    // run carrying two amounts — the C3 ambiguity warning), at 3.1pt apart
    // they must be TWO runs (two price points, no ambiguity warning).
    const line = (amount: string, y: number, fontSize: number): CatalogToken[] => [
      t('Rp', 41.1, y + 4.5, 4, 5.0),
      t('/pc', 39.9, y, 4, 6.3),
      t(amount, 46.7, y, fontSize, 33.3),
    ]
    // 2.4pt apart — inside LINE_TOL: one line, two amounts, C3 warn
    const joined = parseCatalogPage([
      t('ROMA', 39.7, 706.9, 8, 25.6),
      t('Sari Gandum 240 g', 66.9, 706.9, 8, 70.2),
      ...line('12.200', 576.4, 10),
      ...line('9.900', 574.0, 10),
    ])
    expect(joined.cells).toHaveLength(1)
    expect(joined.cells[0].prices).toHaveLength(2)
    expect(joined.warnings.some((w) => w.includes('carries 2 amounts'))).toBe(true)
    // 3.1pt apart — outside LINE_TOL: two lines, two clean price points
    const split = parseCatalogPage([
      t('ROMA', 39.7, 706.9, 8, 25.6),
      t('Sari Gandum 240 g', 66.9, 706.9, 8, 70.2),
      ...line('12.200', 576.4, 10),
      ...line('9.900', 573.3, 18),
    ])
    expect(split.cells).toHaveLength(1)
    expect(split.cells[0].prices).toHaveLength(2)
    expect(split.warnings.some((w) => w.includes('carries 2 amounts'))).toBe(false)
    const kinds = split.cells[0].prices.map((p) => p.kind).sort()
    expect(kinds).toEqual(['base', 'offer'])
  })

  it('downgrades confidence to medium for right-aligned tier prices (x-overlap fallback)', () => {
    // INDOMILK cover card: the BELI 12 tier price is right-aligned inside the
    // card, 80pt right of the name block's left edge
    const tokens = [
      t('INDOMILK', 477.0, 510.0, 8, 40.0),
      t('Susu UHT Chocolate/Plain 950 ml', 500.0, 501.0, 8, 63.0),
      t('/pc', 479.0, 461.0, 4, 6.3),
      t('18.500', 486.0, 461.0, 10, 33.3),
      t('BELI', 516.0, 461.0, 6, 11.4),
      t('1', 528.0, 461.0, 6, 3.7),
      t('18.000', 557.0, 441.0, 18, 52.0),
      t('/pc', 609.6, 441.0, 6, 6.3),
      t('BELI', 618.0, 445.0, 6, 13.7),
      t('12', 632.0, 441.0, 6, 7.5),
    ]
    const parsed = parseCatalogPage(tokens)
    const cell = parsed.cells[0]
    expect(cell.prices).toHaveLength(2)
    const offer = cell.prices.find((p) => p.amount === 18000)
    expect(offer?.beliQty).toBe(12)
    expect(cell.confidence).toBe('medium')
    expect(cell.bindingBasis).toContain('overlap')
  })
})
