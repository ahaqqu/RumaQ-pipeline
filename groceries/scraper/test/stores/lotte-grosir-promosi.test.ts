// Lotte Grosir Promosi store tests (issue #204) — hub card enumeration over
// the real /promosi markup (fixture transcribed verbatim from the 2026-11-21
// probe; no live fetch), edition checkpointing, and the cell→CatalogItem row
// mapping for every #204 checklist shape. PDF-backed plugin tests generate a
// minimal PDF in-process (raw PDF 1.4 bytes, Helvetica text ops laid out
// like the InDesign editions: font size in Tf, unit text matrix) — no PDF
// fixture is committed and no network is touched.

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vite-plus/test'
import { Effect, Exit } from 'effect'

import {
  createLotteGrosirPromosiPlugin,
  extractEdisi,
  isAllowedLotteUrl,
  isDetailCatalogUrl,
  LOTTE_REJECT_HARGA_MULAI,
  LOTTE_REJECT_LOW_CONFIDENCE,
  LOTTE_REJECT_MIXED_UNIT_TIER,
  LOTTE_REJECT_MULTI_BUY,
  LOTTE_REJECT_TIER_LADDER,
  mapCatalogCell,
  origPdfMediaId,
  parseLotteCatalogCheckpoint,
  parsePromosiCards,
  HUB_URL,
  type LotteCatalogCheckpoint,
} from '../../src/stores/lotte-grosir-promosi.js'
import type { CatalogCell, PricePoint } from '../../src/util/lotte-catalog.js'
import {
  AntiBotChallenge,
  MaxPagesExceeded,
  type FetchError,
  ScrapeStructureError,
} from '../../src/fetch/errors.js'
import { md5Hash } from '../../src/fetch/state.js'
import { loadConfig, storeBySlug } from '../../src/config.js'
import { challengeHtml, exitError, fullFetchContext } from '../helpers.js'
import { parsePeriod } from '../../src/match/promo.js'
import { parseUnit, computeUnitPrice } from '../../src/units/parse.js'
import { unitTotalOf } from '../../src/publish/unit-total.js'
import { makeCatalogPdf } from '../support/catalog-pdf.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

function loadFixture(name: string): string {
  return readFileSync(path.join(__dirname, '../fixtures/lotte-grosir-promosi', name), 'utf8')
}

const fixtureHub = (): string => loadFixture('promosi.html')

// ---------------------------------------------------------------------------
// Generated PDF pages — the bytes come from test/support/catalog-pdf.ts
// (raw PDF 1.4, one text op per token, font size in Tf; see that module for
// the extraction-shape notes).
// ---------------------------------------------------------------------------

interface PdfToken {
  str: string
  x: number
  /** Baseline, PDF user space (y up from the bottom) — the binder's convention. */
  y: number
  size: number
}

/** One PDF page carrying the ROMA plain-promo card (col 1) and the Saikoro member card (col 2). */
function promoPdfPage(edisi: number): PdfToken[] {
  return [
    { str: 'EDISI', x: 48.9, y: 13.7, size: 10 },
    { str: String(edisi), x: 78.0, y: 13.7, size: 10 },
    // col 1 — ROMA Sari Gandum 240 g: struck base fs10, offer fs18
    { str: 'ROMA Sari Gandum 240 g', x: 39.7, y: 706.9, size: 8 },
    { str: 'Rp', x: 41.1, y: 580.9, size: 4 },
    { str: '/pc', x: 39.9, y: 576.4, size: 4 },
    { str: '12.200', x: 46.7, y: 576.4, size: 10 },
    { str: 'Rp', x: 41.7, y: 563.4, size: 6 },
    { str: '/pc', x: 39.9, y: 556.4, size: 6 },
    { str: '9.900', x: 49.9, y: 556.4, size: 18 },
    // col 2 — Saikoro Meltique 500 g: NON MEMBER badge on the base line,
    // member price emphasized below
    { str: 'Saikoro Meltique 500 g', x: 224.6, y: 706.9, size: 8 },
    { str: 'NON', x: 226.6, y: 616.9, size: 6 },
    { str: 'Rp', x: 242.9, y: 616.9, size: 4 },
    { str: 'MEMBER', x: 222.0, y: 612.8, size: 6 },
    { str: '/pak', x: 242.9, y: 612.8, size: 4 },
    { str: '79.900', x: 252.2, y: 612.8, size: 10 },
    { str: 'Rp', x: 226.4, y: 600.4, size: 6 },
    { str: '/pak', x: 220.0, y: 592.4, size: 6 },
    { str: '74.900', x: 235.1, y: 592.4, size: 18 },
  ]
}

/** A page whose tokens carry NO prices (sentinel test: the text layer broke). */
function pricelessPdfPage(): PdfToken[] {
  return [
    { str: 'PROMO', x: 39.7, y: 706.9, size: 8 },
    { str: 'Header only', x: 80.0, y: 706.9, size: 8 },
    { str: 'EDISI', x: 48.9, y: 13.7, size: 10 },
    { str: '25', x: 78.0, y: 13.7, size: 10 },
  ]
}

// ---------------------------------------------------------------------------
// Hub enumeration
// ---------------------------------------------------------------------------

describe('parsePromosiCards', () => {
  it('extracts the 7 grosir cards in DOM order with title/periode/lokasi/URLs', () => {
    const { cards, skipped } = parsePromosiCards(fixtureHub())
    expect(skipped).toEqual([])
    expect(cards).toHaveLength(7)
    expect(cards[0]).toEqual({
      title: 'SBS SUPER BRAND SALE',
      periode: '19 November 2026 - 2 Desember 2026',
      lokasi: 'Semua toko',
      detailUrl: 'https://www.lottemart.co.id/detailkatalog/sbs-super-brand-sale',
      pdfUrl: 'https://www.lottemart.co.id/media/2327/31b81265e23fb2a5/orig.pdf',
      mediaId: '2327',
    })
    expect(cards[6]).toMatchObject({
      title: 'Solusi Belanja Lengkap Dan Murah Serang',
      lokasi: 'Kota Serang',
      mediaId: '2306',
    })
    // The biweekly "Solusi Belanja" rotation carries one Periode verbatim.
    expect(cards[1].periode).toBe('17 November 2026 - 30 November 2026')
    expect(cards.map((c) => c.mediaId)).toEqual([
      '2327',
      '2314',
      '2312',
      '2310',
      '2308',
      '2304',
      '2306',
    ])
  })

  it('never leaves the grosir section — mart editions and the shared-card double listing are excluded', () => {
    const { cards } = parsePromosiCards(fixtureHub())
    const titles = cards.map((c) => c.title)
    // The mart section's own editions never leak in.
    expect(titles.some((t) => t.includes('POINT FESTIVAL'))).toBe(false)
    expect(titles.some((t) => t.includes('KCT'))).toBe(false)
    expect(titles.some((t) => t.includes('Tebus Murah'))).toBe(false)
    // The shared SBS card is enumerated ONCE (from the grosir section).
    expect(titles.filter((t) => t === 'SBS SUPER BRAND SALE')).toHaveLength(1)
    // And its PDF is the grosir section's listing, not the mart section's
    // point-festival PDF.
    expect(cards.every((c) => origPdfMediaId(c.pdfUrl) !== '2340')).toBe(true)
  })

  it('drops a card without an orig.pdf anchor and reports it', () => {
    // Transcribed fixture with the download anchor stripped from one card —
    // the site's own template anomaly shape.
    const html = fixtureHub().replace(
      /<a href="https:\/\/www\.lottemart\.co\.id\/media\/2312\/[0-9a-f]+\/orig\.pdf"[^>]*>[^<]*<\/a>/,
      ''
    )
    const { cards, skipped } = parsePromosiCards(html)
    expect(cards.map((c) => c.mediaId)).not.toContain('2312')
    expect(skipped).toEqual(['Solusi Belanja Lengkap Dan Murah KalSul'])
  })

  it('ignores off-host and off-grammar anchors inside a card', () => {
    const html = `<!DOCTYPE html><html><body><div id="promosi-lottegrosir">
      <div class="card">
        <img src="https://www.lottemart.co.id/media/99/aaaa/md.webp" alt="Fake Edition"/>
        <div class="card-body">
          <span>Periode</span><h5>1 November 2026 - 7 November 2026</h5>
          <span>Lokasi</span><p>Semua toko</p>
          <a href="https://evil.com/detailkatalog/fake">ZOOM</a>
          <a href="javascript:void(0);">ZOOM</a>
          <a href="https://evil.com/media/99/aaaa/orig.pdf">download</a>
          <a href="/media/99/aaaa/orig.pdf" download="Fake Edition">download</a>
        </div>
      </div>
    </div></body></html>`
    const { cards, skipped } = parsePromosiCards(html)
    // The root-relative same-host PDF anchor resolved; the evil.com anchors
    // were ignored. With NO on-host viewer anchor the card is half-parsed —
    // it is skipped and reported, never half-published.
    expect(cards).toHaveLength(0)
    expect(skipped).toEqual(['Fake Edition'])
  })
})

describe('URL grammars', () => {
  it('isAllowedLotteUrl accepts only the retailer host', () => {
    expect(isAllowedLotteUrl('https://www.lottemart.co.id/promosi')).toBe(true)
    expect(isAllowedLotteUrl('https://lottemart.co.id/media/1/a/orig.pdf')).toBe(true)
    expect(isAllowedLotteUrl('https://lottemart.co.id.evil.com/x')).toBe(false)
    expect(isAllowedLotteUrl('https://evil.com/?host=lottemart.co.id')).toBe(false)
    expect(isAllowedLotteUrl('not a url')).toBe(false)
  })

  it('isDetailCatalogUrl accepts the viewer grammar only', () => {
    expect(
      isDetailCatalogUrl('https://www.lottemart.co.id/detailkatalog/sbs-super-brand-sale')
    ).toBe(true)
    expect(isDetailCatalogUrl('https://www.lottemart.co.id/promosi')).toBe(false)
    expect(isDetailCatalogUrl('https://evil.com/detailkatalog/x')).toBe(false)
    expect(isDetailCatalogUrl('nonsense')).toBe(false)
  })

  it('origPdfMediaId reads the mediaId segment of the orig.pdf grammar', () => {
    expect(origPdfMediaId('https://www.lottemart.co.id/media/2304/064eabf293c4e0c2/orig.pdf')).toBe(
      '2304'
    )
    expect(origPdfMediaId('https://www.lottemart.co.id/media/2304/064eabf293c4e0c2/lg.webp')).toBe(
      null
    )
    expect(origPdfMediaId('https://www.lottemart.co.id/media/abc/hash/orig.pdf')).toBe(null)
    expect(origPdfMediaId('https://www.lottemart.co.id/media/2304/zzzz/orig.pdf')).toBe(null)
    expect(origPdfMediaId('nonsense')).toBe(null)
  })
})

describe('extractEdisi', () => {
  it('reads the printed footer number from merged or split tokens', () => {
    expect(
      extractEdisi([
        { str: 'EDISI', x: 48.9, y: 13.7, width: 30, fontSize: 10 },
        { str: '24', x: 78, y: 13.7, width: 12, fontSize: 10 },
      ])
    ).toBe(24)
    expect(extractEdisi([{ str: 'EDISI 24', x: 48.9, y: 13.7, width: 42, fontSize: 10 }])).toBe(24)
  })

  it('reads the REAL footer shape: EDISI and the number as separate tokens with category text interleaved', () => {
    // jabodetabek p1 transcribed (extractEdisi must not rely on the join
    // order — the category band prints between the two footer tokens).
    expect(
      extractEdisi([
        { str: 'PRODUK SEGAR | PERLENGKAPAN DAPUR', x: 199.6, y: 38.4, width: 200, fontSize: 8 },
        { str: '', x: 176.3, y: 29.4, width: 0, fontSize: 8 },
        { str: 'GARMENT/FASHION | SPORT/OTOMOTIF', x: 176.3, y: 29.4, width: 210, fontSize: 8 },
        { str: '24', x: 31.4, y: 29.8, width: 12, fontSize: 8 },
        { str: 'EDISI', x: 8.4, y: 33.4, width: 20, fontSize: 8 },
      ])
    ).toBe(24)
  })

  it('yields null without a footer number (and never reads a year as the edition)', () => {
    expect(
      extractEdisi([
        { str: 'JABOTABEK 17 - 30 November 2026', x: 0, y: 0, width: 100, fontSize: 10 },
      ])
    ).toBe(null)
    expect(extractEdisi([])).toBe(null)
  })
})

// ---------------------------------------------------------------------------
// Checkpoint blob
// ---------------------------------------------------------------------------

const editionRecord = {
  slug: 'solusi-belanja-lengkap-dan-murah-jabodetabek',
  url: 'https://www.lottemart.co.id/media/2304/064eabf293c4e0c2/orig.pdf',
  md5: 'a'.repeat(32),
  edisi: 24,
  title: 'Solusi Belanja Lengkap Dan Murah JABODETABEK',
  periode: '17 November 2026 - 30 November 2026',
  at: '2026-11-21T00:00:00.000Z',
}

describe('parseLotteCatalogCheckpoint', () => {
  it('round-trips a valid blob', () => {
    const blob: LotteCatalogCheckpoint = { editions: { '2304': editionRecord } }
    expect(parseLotteCatalogCheckpoint(structuredClone(blob))).toEqual(blob)
  })

  it('reads null on junk (first run, corrupt file, wrong shapes)', () => {
    expect(parseLotteCatalogCheckpoint(null)).toBe(null)
    expect(parseLotteCatalogCheckpoint(undefined)).toBe(null)
    expect(parseLotteCatalogCheckpoint('garbage')).toBe(null)
    expect(parseLotteCatalogCheckpoint({})).toBe(null)
    expect(parseLotteCatalogCheckpoint({ editions: 'nope' })).toBe(null)
    expect(
      parseLotteCatalogCheckpoint({ editions: { '2304': { ...editionRecord, md5: 42 } } })
    ).toBe(null)
    expect(
      parseLotteCatalogCheckpoint({ editions: { '2304': { ...editionRecord, edisi: '24' } } })
    ).toBe(null)
    expect(parseLotteCatalogCheckpoint({ editions: { '2304': 'nope' } })).toBe(null)
  })
})

// ---------------------------------------------------------------------------
// Cell → CatalogItem mapping (the #204 checklist shapes)
// ---------------------------------------------------------------------------

const pp = (
  amount: number,
  unit: string | null,
  fontSize: number,
  kind: 'base' | 'offer',
  overrides: Partial<PricePoint> = {}
): PricePoint => ({
  amount,
  unit,
  fontSize,
  y: 100,
  kind,
  beliQty: null,
  memberBadge: false,
  hargaMulai: false,
  multiBuy: false,
  ...overrides,
})

const cell = (
  name: string,
  prices: PricePoint[],
  overrides: Partial<CatalogCell> = {}
): CatalogCell => ({
  name,
  sharedNames: [],
  nameX: 40,
  nameTopY: 700,
  prices,
  jatuhnya: null,
  packSize: null,
  regionNotes: [],
  memberMarker: false,
  confidence: 'high',
  bindingBasis: 'test fixture',
  ...overrides,
})

const MAP_CTX = {
  pageUrl: 'https://www.lottemart.co.id/detailkatalog/solusi-belanja-lengkap-dan-murah-jabodetabek',
  period: '17 November 2026 - 30 November 2026',
}

describe('mapCatalogCell — the #204 shape table', () => {
  it('S1 plain promo: price = the emphasized offer, originalPrice = the struck reference', () => {
    const { item, rejectReason } = mapCatalogCell(
      cell('ROMA Sari Gandum 240 g', [pp(12200, '/pc', 10, 'base'), pp(9900, '/pc', 18, 'offer')]),
      MAP_CTX
    )
    expect(rejectReason).toBe(null)
    expect(item).toMatchObject({
      name: 'ROMA Sari Gandum 240 g',
      price: 9900,
      originalPrice: 12200,
      unit: 'pc',
      memberPrice: null,
      promoLabels: null,
      period: '17 November 2026 - 30 November 2026',
      pageUrl: MAP_CTX.pageUrl,
    })
  })

  it('S2 BELI ladder: price = the BELI-1 base, tiers ride promoLabels (option (a))', () => {
    const { item, rejectReason } = mapCatalogCell(
      cell('INDOMILK Susu UHT Chocolate/Plain 950 ml', [
        pp(18000, '/pc', 18, 'offer', { beliQty: 24 }),
        pp(18500, '/pc', 10, 'base', { beliQty: 1 }),
      ]),
      MAP_CTX
    )
    expect(rejectReason).toBe(null)
    expect(item).toMatchObject({ price: 18500, unit: 'pc', originalPrice: null })
    expect(item!.promoLabels).toEqual(['BELI 24: Rp18.000/pc'])
    expect(item!.memberPrice).toBeNull()
  })

  it('S2 ladder whose base carries no BELI chip still maps the base (SAJIKU shape)', () => {
    const { item, rejectReason } = mapCatalogCell(
      cell('SAJIKU Kuah Rasa Ikan 610 g', [
        pp(24575, '/renceng', 18, 'offer', { beliQty: 12 }),
        pp(26500, '/renceng', 10, 'base'),
      ]),
      MAP_CTX
    )
    expect(rejectReason).toBe(null)
    expect(item!.price).toBe(26500)
    expect(item!.promoLabels).toEqual(['BELI 12: Rp24.575/renceng'])
  })

  it('S2b mixed-unit BELI ladder is a typed reject (lotte_mixed_unit_tier)', () => {
    const { item, rejectReason } = mapCatalogCell(
      cell('SUNLIGHT Liquid Lime 90/92 g', [
        pp(115200, '/karton', 18, 'offer', { beliQty: 72 }),
        pp(1700, '/pc', 10, 'base', { beliQty: 1 }),
      ]),
      MAP_CTX
    )
    expect(rejectReason).toBe(LOTTE_REJECT_MIXED_UNIT_TIER)
    expect(item).toBe(null)
  })

  it('a cell printing only quantity-gated prices has no honest base — typed reject', () => {
    // A lone "BELI 5 = Rp392.900" (no BELI-1 chip, no chip-less reference):
    // the smallest tier is still a quantity-gated price — never a flat price.
    const { item, rejectReason } = mapCatalogCell(
      cell('SIIP Minyak Goreng 18 liter', [pp(392900, '/jerigen', 18, 'offer', { beliQty: 5 })]),
      MAP_CTX
    )
    expect(rejectReason).toBe(LOTTE_REJECT_TIER_LADDER)
    expect(item).toBe(null)
  })

  it('S3 pack chip composes the isi-karton unit (karton-isi handling exists)', () => {
    const { item, rejectReason } = mapCatalogCell(
      cell('POP MIE Kuah Semua Varian 75 g', [pp(106200, '/karton', 18, 'offer')], {
        packSize: { qty: 24, unit: 'pcs' },
        jatuhnya: { amount: 4450, unit: '/pc' },
      }),
      MAP_CTX
    )
    expect(rejectReason).toBe(null)
    expect(item!.price).toBe(106200)
    expect(item!.unit).toBe('karton isi 24 pcs')
    // The jatuhnya breakdown is an annotation, never a promo label.
    expect(item!.promoLabels).toBe(null)
  })

  it('a karton price with NO pack chip gains the bulk-basis guard label', () => {
    const { item } = mapCatalogCell(
      cell('LUWAK White Koffie RTD Original 220 ml', [pp(97200, '/karton', 18, 'offer')]),
      MAP_CTX
    )
    expect(item!.unit).toBe('karton')
    expect(item!.promoLabels).toEqual(['harga per karton'])
  })

  it('a non-pcs chip composes a unit-less isi count (the rule-2 multiply shape)', () => {
    const { item } = mapCatalogCell(
      cell('GERY Malkist Chocolate 10x18 g', [pp(48.0 * 1000, '/karton', 18, 'offer')], {
        packSize: { qty: 12, unit: 'renceng' },
      }),
      MAP_CTX
    )
    expect(item!.unit).toBe('karton isi 12')
  })

  it('S5 member card: price = the badge-carrying (non-member) amount, memberPrice = the lower other', () => {
    const { item, rejectReason } = mapCatalogCell(
      cell('Saikoro Meltique 500 g', [
        pp(74900, '/pak', 18, 'offer'),
        pp(79900, '/pak', 10, 'base', { memberBadge: true }),
      ]),
      MAP_CTX
    )
    expect(rejectReason).toBe(null)
    expect(item).toMatchObject({ price: 79900, memberPrice: 74900, originalPrice: null })
    // The member-ness is expressed by the memberPrice field, never a promo label.
    expect(item!.promoLabels).toBe(null)
  })

  it('S5 DETACHED badge (checklist (b) test): the badge sits on neither amount, the shelf still wins', () => {
    // The binder bound a NON/MEMBER line to this card WITHOUT it touching
    // either price run (decorative art, a missed stitch) → memberMarker.
    // The plain-promo mapping would publish 74.900 (the member price) as the
    // shelf `price` — the exact overstated-discount failure the review
    // flagged. Cell-level inference must keep the higher amount as `price`.
    const { item, rejectReason } = mapCatalogCell(
      cell(
        'Saikoro Meltique 500 g',
        [pp(74900, '/pak', 18, 'offer'), pp(79900, '/pak', 10, 'base')],
        {
          memberMarker: true,
        }
      ),
      MAP_CTX
    )
    expect(rejectReason).toBe(null)
    expect(item).toMatchObject({ price: 79900, memberPrice: 74900 })
  })

  it('S5 badge on the member line: price = the badge-carrying amount, memberPrice stays null, and the drift WARNS (fold B1)', () => {
    const { item, warnings } = mapCatalogCell(
      cell('Saikoro Meltique 500 g', [
        pp(74900, '/pak', 18, 'offer', { memberBadge: true }),
        pp(79900, '/pak', 10, 'base'),
      ]),
      MAP_CTX
    )
    expect(item!.price).toBe(74900)
    expect(item!.memberPrice).toBeNull()
    // The badge rode the MEMBER line — the shelf amount dropped silently.
    // Fail-observant: the warning names the QA-04 rationale break.
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('member badge on the non-maximum amount')
    expect(warnings[0]).toContain('Saikoro Meltique 500 g')
  })

  it('fold B2: a three-price member cell keeps the member price (minimum among the others)', () => {
    // Probe P6/P7 shape: a struck reference prints FIRST beside the
    // member pair — taking the first "other" left memberPrice null and
    // dropped the real member amount. The member price is a discount: the
    // MINIMUM other amount is the member price by the grammar's semantics.
    const { item, rejectReason, warnings } = mapCatalogCell(
      cell('Saikoro Meltique 500 g', [
        pp(89000, '/pak', 10, 'base'),
        pp(79900, '/pak', 10, 'base', { memberBadge: true }),
        pp(74900, '/pak', 18, 'offer'),
      ]),
      MAP_CTX
    )
    expect(rejectReason).toBe(null)
    expect(item).toMatchObject({ price: 79900, memberPrice: 74900 })
    // The badge amount is NOT the cell max (the struck reference is) — the
    // mapping is correct here, but the shape is unobserved, so fold B1's
    // fail-observant warning still fires. Never silent, never fail-closed.
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('member badge on the non-maximum amount')
  })

  it('fold B3: a badge with a LONE price publishes member-only AND warns (never silent)', () => {
    const { item, rejectReason, warnings } = mapCatalogCell(
      cell('Point SPECIAL PRICE member card', [
        pp(74900, '/pak', 18, 'offer', { memberBadge: true }),
      ]),
      MAP_CTX
    )
    expect(rejectReason).toBe(null)
    // The contract's sanctioned member-only representation: the member
    // amount maps into `price`, memberPrice null — flagged, not silent
    // (the OCR path counts the identical shape via memberOnlyFlagged).
    expect(item).toMatchObject({ price: 74900, memberPrice: null })
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('member badge with a lone price')
    expect(warnings[0]).toContain('member-only representation')
  })

  it('fold C1: a member card with a BELI chip rides the ladder branch AND warns (the member amount drops)', () => {
    const { item, rejectReason, warnings } = mapCatalogCell(
      cell('INDOMILK Susu UHT member edition', [
        pp(18000, '/pc', 18, 'offer', { beliQty: 12 }),
        pp(18500, '/pc', 10, 'base', { beliQty: 1, memberBadge: true }),
        pp(17000, '/pc', 10, 'base'),
      ]),
      MAP_CTX
    )
    expect(rejectReason).toBe(null)
    // The ladder mapping publishes the BELI-1 base and the tier label;
    // the member amount (17.000) is not represented.
    expect(item).toMatchObject({ price: 18500 })
    expect(item!.promoLabels).toEqual(['BELI 12: Rp18.000/pc'])
    expect(item!.memberPrice).toBeNull()
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('member prices ride a BELI ladder cell')
    expect(warnings[0]).toContain('no memberPrice is published')
  })

  it('S6 HARGA MULAI is a typed reject (lotte_harga_mulai), never a flat price or promo label', () => {
    const { item, rejectReason } = mapCatalogCell(
      cell('ME-O Cat Food 80 g/ Creamy Treats 4x15 g', [
        pp(6900, '/pc', 18, 'offer', { hargaMulai: true }),
        pp(8500, '/pc', 10, 'base'),
      ]),
      MAP_CTX
    )
    expect(rejectReason).toBe(LOTTE_REJECT_HARGA_MULAI)
    expect(item).toBe(null)
  })

  it('S7 multi-buy (/2 produk) is a typed reject (lotte_multi_buy)', () => {
    const { item, rejectReason } = mapCatalogCell(
      cell('2TANG Black Tea 25’s', [
        pp(9900, '/2 produk', 18, 'offer', { multiBuy: true }),
        pp(7500, '/pak', 10, 'base'),
      ]),
      MAP_CTX
    )
    expect(rejectReason).toBe(LOTTE_REJECT_MULTI_BUY)
    expect(item).toBe(null)
  })

  it('a low-confidence binding is a typed reject — a 200pt-away price is a misbind', () => {
    const { item, rejectReason } = mapCatalogCell(
      cell('GERY Malkist', [pp(9900, '/pc', 18, 'offer')], { confidence: 'low' }),
      MAP_CTX
    )
    expect(rejectReason).toBe(LOTTE_REJECT_LOW_CONFIDENCE)
    expect(item).toBe(null)
  })

  it('S8 per-100 g produce publishes with unit "100 g" (no fractional reject)', () => {
    const { item, rejectReason } = mapCatalogCell(
      cell('Timun AB Curah', [pp(1690, '/100 g', 18, 'offer')]),
      MAP_CTX
    )
    expect(rejectReason).toBe(null)
    expect(item).toMatchObject({ price: 1690, unit: '100 g' })
  })

  it('shared name blocks fold into the item name (multi-product cards)', () => {
    const { item } = mapCatalogCell(
      cell('ME-O Cat Food 80 g/ Creamy Treats 4x15 g', [pp(6900, '/pc', 18, 'offer')], {
        sharedNames: ['ME-O Cat Food 80 g'],
      }),
      MAP_CTX
    )
    expect(item!.name).toBe('ME-O Cat Food 80 g/ Creamy Treats 4x15 g / ME-O Cat Food 80 g')
  })

  it('region/city exception notes never reach the item (warned, never priced)', () => {
    const { item } = mapCatalogCell(
      cell('SOVIA Minyak Goreng 1 liter', [pp(17800, '/pc', 18, 'offer')], {
        regionNotes: ['Member Medan : Rp18.800/pc', 'Member Makassar : Rp18.900/pc'],
      }),
      MAP_CTX
    )
    expect(item).not.toBeNull()
    expect(item!.promoLabels).toBe(null)
    expect(JSON.stringify(item)).not.toContain('Medan')
  })

  it('a price-less cell (annotation-only furniture) maps to nothing, without a reject', () => {
    const { item, rejectReason } = mapCatalogCell(cell('HEMAT LEBIH BANYAK!', []), MAP_CTX)
    expect(item).toBe(null)
    expect(rejectReason).toBe(null)
  })
})

// ---------------------------------------------------------------------------
// S8: the /100 g unit grammar VERIFICATION (checklist item (c)) — the
// publish decision rests on these, not on hope.
// ---------------------------------------------------------------------------

describe('S8 /100 g — the unit grammar normalizes it (publish decision)', () => {
  it('parseUnit reads /100 g as qty 100 g (comparable per-kg unit price, never 10x cheap)', () => {
    expect(parseUnit('100 g', 'Timun AB Curah')).toEqual({ qty: 100, unit: 'g' })
    expect(computeUnitPrice(1690, { qty: 100, unit: 'g' })).toBe(16900)
  })

  it('unitTotalOf passes the /100 g parse through untouched (no seam rule rewrites it)', () => {
    const { parsed, audit } = unitTotalOf('100 g', 'Timun AB Curah', null)
    expect(parsed).toEqual({ qty: 100, unit: 'g' })
    expect(audit).toBe(null)
  })

  it('the counterexample: a bare karton unit on a per-pack name IS corrupt — the guard label nulls unit_qty', () => {
    // Without the guard label: 220 ml parsed on a karton price → a corrupt
    // per-liter figure (the QA-09 INDOMIE corruption).
    expect(parseUnit('karton', 'LUWAK White Koffie RTD Original 220 ml')).toEqual({
      qty: 220,
      unit: 'ml',
    })
    // With the mapping's 'harga per karton' promo label: bulk-basis-null —
    // a missing unit price beats a corrupt one.
    const { parsed, audit } = unitTotalOf('karton', 'LUWAK White Koffie RTD Original 220 ml', [
      'harga per karton',
    ])
    expect(parsed).toBe(null)
    expect(audit?.rule).toBe('bulk-basis-null')
    // With the pack chip the canonical isi shape gives the honest count.
    expect(parseUnit('karton isi 24 pcs', 'POP MIE Kuah Semua Varian 75 g')).toEqual({
      qty: 24,
      unit: 'pcs',
    })
  })
})

// ---------------------------------------------------------------------------
// Period windows (the #195 alfamart seam): the card's Periode rides verbatim.
// ---------------------------------------------------------------------------

describe('period windows', () => {
  it('the card Periode parses through the payload seam into validFrom/validUntil', () => {
    const [from, until] = parsePeriod('17 November 2026 - 30 November 2026', {
      observedDate: '2026-11-21',
    })
    expect(from).toBe('2026-11-17')
    expect(until).toBe('2026-11-30')
    // The cross-month grosir window ("19 November - 2 Desember 2026").
    const [from2, until2] = parsePeriod('19 November 2026 - 2 Desember 2026', {
      observedDate: '2026-11-21',
    })
    expect(from2).toBe('2026-11-19')
    expect(until2).toBe('2026-12-02')
  })
})

// ---------------------------------------------------------------------------
// Plugin integration — hub enumeration, checkpointing, sentinels. The PDFs
// are generated in-process; fetchHtml serves the transcribed fixture.
// ---------------------------------------------------------------------------

function lotteConfig(maxPages = 12) {
  return { ...storeBySlug(loadConfig(), 'lotte-grosir-promosi')!, maxPages }
}

function memoryCheckpoint(initial: unknown = null) {
  const state = { value: initial as unknown, commits: [] as unknown[] }
  return {
    state,
    capability: {
      load: () => Effect.succeed(state.value),
      commit: (next: unknown) => {
        state.commits.push(next)
        state.value = next
      },
    },
  }
}

const PDF_URL_JABODETABEK = 'https://www.lottemart.co.id/media/2304/064eabf293c4e0c2/orig.pdf'

function pluginContext(options: {
  hubHtml?: string
  pdfBytesFor?: (url: string) => Uint8Array
  checkpoint?: ReturnType<typeof memoryCheckpoint>
  pdfErrorFor?: (url: string) => FetchError | null
}) {
  const {
    hubHtml = fixtureHub(),
    pdfBytesFor = () => makeCatalogPdf([promoPdfPage(24)]),
    checkpoint = memoryCheckpoint(),
    pdfErrorFor = () => null,
  } = options
  const pdfFetches: string[] = []
  return {
    checkpoint,
    pdfFetches,
    ctx: fullFetchContext({
      runStartedAt: '2026-11-21T00:00:00Z',
      fetchHtml: (url) => {
        expect(url).toBe(HUB_URL)
        return Effect.succeed(hubHtml)
      },
      fetchDocument: (url) => {
        pdfFetches.push(url)
        const error = pdfErrorFor(url)
        if (error !== null) return Effect.fail(error)
        return Effect.succeed({ bytes: pdfBytesFor(url), contentType: 'application/pdf' })
      },
      storeCheckpoint: checkpoint.capability,
    }),
  }
}

/** Run a plugin effect to its exit; typed failures assert via exitError. */
async function runList<E>(effect: Effect.Effect<unknown, E>): Promise<{
  value: unknown
  error: E | null
  exit: Exit.Exit<unknown, E>
}> {
  const exit = await Effect.runPromiseExit(effect)
  return { value: Exit.isSuccess(exit) ? exit.value : null, error: exitError(exit), exit }
}

describe('lotte-grosir-promosi plugin — enumeration + checkpoint', () => {
  it('first run: fetches every grosir edition, maps rows, commits the checkpoint', async () => {
    const { ctx, checkpoint, pdfFetches } = pluginContext({})
    const plugin = createLotteGrosirPromosiPlugin(lotteConfig())
    const { value, error } = await runList(plugin.listItems(ctx))
    expect(error).toBe(null)
    const items = value as {
      name: string
      price: number
      pageUrl: string
      period: string | null
      unit: string | null
      memberPrice: number | null
    }[]
    // Both cards of the generated page mapped (the plain promo + the member card).
    expect(items.length).toBeGreaterThanOrEqual(2)
    expect(items.some((i) => i.name === 'ROMA Sari Gandum 240 g' && i.price === 9900)).toBe(true)
    const member = items.find((i) => i.name === 'Saikoro Meltique 500 g')
    expect(member).toMatchObject({ price: 79900, memberPrice: 74900, unit: 'pak' })
    // Every item carries the viewer URL and its card's verbatim Periode
    // (the fixture has two windows: the SBS edition and the biweekly one).
    for (const item of items) {
      expect(item.pageUrl).toMatch(/\/detailkatalog\//)
      expect([
        '19 November 2026 - 2 Desember 2026',
        '17 November 2026 - 30 November 2026',
      ]).toContain(item.period)
    }
    // All 7 editions were downloaded, each exactly once.
    expect(pdfFetches).toHaveLength(7)
    expect(new Set(pdfFetches).size).toBe(7)
    expect(pdfFetches).toContain(PDF_URL_JABODETABEK)
    // The checkpoint carries every edition keyed by mediaId, with the EDISI footer.
    expect(checkpoint.state.commits).toHaveLength(1)
    const committed = checkpoint.state.value as LotteCatalogCheckpoint
    expect(Object.keys(committed.editions).sort()).toEqual(
      ['2327', '2314', '2312', '2310', '2308', '2304', '2306'].sort()
    )
    expect(committed.editions['2304']).toMatchObject({
      slug: 'solusi-belanja-lengkap-dan-murah-jabodetabek',
      edisi: 24,
      periode: '17 November 2026 - 30 November 2026',
      url: PDF_URL_JABODETABEK,
    })
  })

  it('steady state: a nightly with no new editions fetches the hub and zero PDFs', async () => {
    const seeded = memoryCheckpoint({
      editions: Object.fromEntries(
        parsePromosiCards(fixtureHub()).cards.map((card) => [
          card.mediaId,
          {
            slug: card.title,
            url: card.pdfUrl,
            md5: md5Hash(new Uint8Array([1])),
            edisi: 24,
            title: card.title,
            periode: card.periode,
            at: '2026-11-20T00:00:00.000Z',
          },
        ])
      ),
    })
    const { ctx, checkpoint, pdfFetches } = pluginContext({ checkpoint: seeded })
    const plugin = createLotteGrosirPromosiPlugin(lotteConfig())
    const { value, error } = await runList(plugin.listItems(ctx))
    expect(error).toBe(null)
    expect(value).toEqual([])
    expect(pdfFetches).toHaveLength(0)
    // Nothing changed — nothing committed.
    expect(checkpoint.state.commits).toHaveLength(0)
  })

  it('a URL rotation under the same mediaId re-fetches ONLY that edition', async () => {
    const rotatedHub = fixtureHub().replace(
      '/media/2304/064eabf293c4e0c2/orig.pdf',
      '/media/2304/aaaaaaaaaaaa0000/orig.pdf'
    )
    // Checkpoint knows ALL 7 editions under their current URLs.
    const seeded = memoryCheckpoint({
      editions: Object.fromEntries(
        parsePromosiCards(fixtureHub()).cards.map((card) => [
          card.mediaId,
          {
            slug: card.title,
            url: card.pdfUrl,
            md5: md5Hash(new Uint8Array([1])),
            edisi: 24,
            title: card.title,
            periode: card.periode,
            at: '2026-11-20T00:00:00.000Z',
          },
        ])
      ),
    })
    const { ctx, checkpoint, pdfFetches } = pluginContext({
      hubHtml: rotatedHub,
      checkpoint: seeded,
      pdfBytesFor: (url) =>
        url.includes('aaaaaaaaaaaa0000')
          ? makeCatalogPdf([promoPdfPage(25)])
          : makeCatalogPdf([promoPdfPage(24)]),
    })
    const plugin = createLotteGrosirPromosiPlugin(lotteConfig())
    const { error } = await runList(plugin.listItems(ctx))
    expect(error).toBe(null)
    // Only the rotated edition re-downloaded.
    expect(pdfFetches).toHaveLength(1)
    expect(pdfFetches[0]).toContain('aaaaaaaaaaaa0000')
    const committed = checkpoint.state.value as LotteCatalogCheckpoint
    expect(committed.editions['2304'].url).toContain('aaaaaaaaaaaa0000')
    expect(committed.editions['2304'].edisi).toBe(25)
  })

  it('a corrupt checkpoint blob re-derives everything (the checkpoint is never truth)', async () => {
    const { ctx, checkpoint, pdfFetches } = pluginContext({
      checkpoint: memoryCheckpoint({ editions: { bogus: true } }),
    })
    const plugin = createLotteGrosirPromosiPlugin(lotteConfig())
    const { value, error } = await runList(plugin.listItems(ctx))
    expect(error).toBe(null)
    expect((value as unknown[]).length).toBeGreaterThan(0)
    expect(pdfFetches).toHaveLength(7)
    expect(checkpoint.state.commits).toHaveLength(1)
  })

  it('overflow past maxPages fails typed (MaxPagesExceeded), nothing downloads', async () => {
    // 13 distinct editions against a maxPages 12 budget.
    const card = (mediaId: number): string => `
      <div class="col-lg-3 col-md-4 mb-30">
        <div class="card">
          <img src="https://www.lottemart.co.id/media/${mediaId}/aaaa/md.webp" alt="Edition ${mediaId}"/>
          <div class="card-body">
            <span>Periode</span><h5>17 November 2026 - 30 November 2026</h5>
            <span>Lokasi</span><p>Semua toko</p>
            <a data-fancybox data-src="https://www.lottemart.co.id/detailkatalog/edition-${mediaId}">ZOOM</a>
            <a href="https://www.lottemart.co.id/media/${mediaId}/aaaa/orig.pdf" download="Edition ${mediaId}">download</a>
          </div>
        </div>
      </div>`
    const bigHub = `<!DOCTYPE html><html><body><div id="promosi-lottegrosir">${Array.from(
      { length: 13 },
      (_, i) => card(3000 + i)
    ).join('')}</div></body></html>`
    const { ctx, pdfFetches } = pluginContext({ hubHtml: bigHub })
    const plugin = createLotteGrosirPromosiPlugin(lotteConfig(12))
    const { error } = await runList(plugin.listItems(ctx))
    expect(error).toBeInstanceOf(MaxPagesExceeded)
    expect(String(error)).toContain('maxPages 12')
    expect(pdfFetches).toHaveLength(0)
  })

  it('zero cards is a typed structure failure; a challenge hub is typed AntiBotChallenge', async () => {
    const plugin = createLotteGrosirPromosiPlugin(lotteConfig())
    const empty = pluginContext({
      hubHtml: '<html><body><div id="promosi-lottegrosir"></div></body></html>',
    })
    const emptyResult = await runList(plugin.listItems(empty.ctx))
    expect(emptyResult.error).toBeInstanceOf(ScrapeStructureError)
    expect(String(emptyResult.error)).toContain('0 grosir catalog cards')

    const challenged = pluginContext({ hubHtml: challengeHtml() })
    const challengeResult = await runList(plugin.listItems(challenged.ctx))
    expect(challengeResult.error).toBeInstanceOf(AntiBotChallenge)
  })

  it('a failed edition download commits NOTHING (at-least-once: the next run re-fetches)', async () => {
    const { ctx, checkpoint, pdfFetches } = pluginContext({
      pdfErrorFor: (url) =>
        url === PDF_URL_JABODETABEK
          ? new ScrapeStructureError({ url, message: 'transport failure (test)' })
          : null,
    })
    const plugin = createLotteGrosirPromosiPlugin(lotteConfig())
    const { error } = await runList(plugin.listItems(ctx))
    expect(error).toBeInstanceOf(ScrapeStructureError)
    // Some editions may have downloaded before the failure, but the run
    // committed nothing.
    expect(pdfFetches.length).toBeGreaterThan(0)
    expect(checkpoint.state.commits).toHaveLength(0)
  })

  it('a new edition whose text layer binds nothing is a typed sentinel failure', async () => {
    const { ctx } = pluginContext({
      pdfBytesFor: () => makeCatalogPdf([pricelessPdfPage()]),
    })
    const plugin = createLotteGrosirPromosiPlugin(lotteConfig())
    const { error } = await runList(plugin.listItems(ctx))
    expect(error).toBeInstanceOf(ScrapeStructureError)
    expect(String(error)).toContain('bound 0 rows')
  })

  it('typed rejects ride the recordReject channel; every warning stays bounded and single-line', async () => {
    const mulaiPage: PdfToken[] = [
      { str: 'EDISI', x: 48.9, y: 13.7, size: 10 },
      { str: '24', x: 78.0, y: 13.7, size: 10 },
      { str: 'ME-O', x: 39.7, y: 706.9, size: 8 },
      { str: 'Cat Food 80 g', x: 66.9, y: 706.9, size: 8 },
      { str: 'Rp', x: 41.1, y: 580.9, size: 4 },
      { str: '/pc', x: 39.9, y: 576.4, size: 4 },
      { str: '8.500', x: 46.7, y: 576.4, size: 10 },
      { str: 'HARGA', x: 32.2, y: 566.9, size: 6 },
      { str: 'Rp', x: 59.1, y: 566.9, size: 6 },
      { str: 'MULAI', x: 33.1, y: 558.9, size: 6 },
      { str: '/pc', x: 57.3, y: 558.9, size: 6 },
      { str: '6.900', x: 67.3, y: 558.9, size: 18 },
    ]
    const { ctx, pdfFetches } = pluginContext({
      pdfBytesFor: (url) =>
        url === PDF_URL_JABODETABEK
          ? makeCatalogPdf([mulaiPage])
          : makeCatalogPdf([promoPdfPage(24)]),
    })
    const plugin = createLotteGrosirPromosiPlugin(lotteConfig())
    const { error } = await runList(plugin.listItems(ctx))
    expect(error).toBe(null)
    const ctxAny = ctx as unknown as { rejects: Record<string, number>; warnings: string[] }
    expect(ctxAny.rejects[LOTTE_REJECT_HARGA_MULAI]).toBe(1)
    for (const warning of ctxAny.warnings) {
      expect(warning.length).toBeLessThanOrEqual(500)
      expect(warning).not.toMatch(/\r?\n/)
    }
    expect(pdfFetches).toHaveLength(7)
  })
})
