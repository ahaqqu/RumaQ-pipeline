// Artifact smoke for the bundled PDF-text extraction path (issue #209
// follow-up). scripts/deploy/groceries-vps.sh builds this entry with the
// CLI bundle's exact flags (--target=bun, playwright-core external), puts
// the stage's own pdf.worker.min.mjs beside it, and runs it BEFORE the
// artifact is tarred: the deploy fails when no rows come out. The
// 2026-11-22 first lotte night shipped a bundle that built cleanly and
// could not extract a single edition — pdfjs's relative fake-worker import
// only breaks at RUNTIME against the deployed file layout, which no
// bundler check catches ("Cannot find module './pdf.worker.mjs' imported
// from /srv/rumaq-scraper/dist/index.js").
//
// The generated PDF reuses the store suite's in-process generator
// (test/support/catalog-pdf.ts — the same byte shape the ROMA/Saikoro
// fixtures extract), so the smoke needs no committed fixture and no
// network. One page, one plain-promo card: tokens must come out with their
// exact digits and bind to at least one priced row.

import { parseCatalogPage } from '../src/util/lotte-catalog.js'
import { extractPdfText } from '../src/util/pdf-text.js'
import { makeCatalogPdf } from '../test/support/catalog-pdf.js'

// pdfjs's own default would be the broken relative resolution inside a
// bundle; after extractPdfText the value must be this module's shipped
// worker (util/pdf-text.ts shippedPdfWorkerUrl). Printed as evidence.
const { GlobalWorkerOptions } = await import('pdfjs-dist/legacy/build/pdf.mjs')

// The ROMA plain-promo card (col 1) exactly as the store suite generates it.
const page = [
  { str: 'EDISI', x: 48.9, y: 13.7, size: 10 },
  { str: '24', x: 78.0, y: 13.7, size: 10 },
  { str: 'ROMA Sari Gandum 240 g', x: 39.7, y: 706.9, size: 8 },
  { str: 'Rp', x: 41.1, y: 580.9, size: 4 },
  { str: '/pc', x: 39.9, y: 576.4, size: 4 },
  { str: '12.200', x: 46.7, y: 576.4, size: 10 },
  { str: 'Rp', x: 41.7, y: 563.4, size: 6 },
  { str: '/pc', x: 39.9, y: 556.4, size: 6 },
  { str: '9.900', x: 49.9, y: 556.4, size: 18 },
]

try {
  const extracted = await extractPdfText(makeCatalogPdf([page]))
  if (extracted.pageCount !== 1) {
    throw new Error(`expected 1 page, got ${extracted.pageCount}`)
  }
  const tokens = extracted.pages[0]?.tokens ?? []
  // Containment, not per-op identity: pdfjs's space insertion legitimately
  // merges adjacent ops ('EDISI' + '24' → 'EDISI 24' — the exact-digit text
  // layer is what matters).
  const text = tokens.map((t) => t.str).join(' ')
  for (const expected of page.map((t) => t.str)) {
    if (!text.includes(expected)) {
      throw new Error(`token "${expected}" is missing from the extracted page: "${text}"`)
    }
  }
  const bound = parseCatalogPage(tokens)
  const roma = bound.cells.find((cell) => /ROMA/i.test(cell.name))
  if (roma === undefined) {
    throw new Error(
      `no ROMA row bound (${bound.cells.length} cell(s): ${bound.cells.map((c) => c.name).join(', ')})`
    )
  }
  if (!roma.prices.some((p) => p.amount === 9900)) {
    throw new Error(`the ROMA row bound without the Rp9.900 offer: ${JSON.stringify(roma.prices)}`)
  }
  console.log(
    JSON.stringify({
      smoke: 'pdf-extract',
      ok: true,
      pages: extracted.pageCount,
      tokens: tokens.length,
      cells: bound.cells.length,
      workerSrc: GlobalWorkerOptions.workerSrc,
    })
  )
} catch (cause) {
  console.error(
    `pdf-extract smoke FAILED: ${cause instanceof Error ? cause.message : String(cause)}`
  )
  process.exit(1)
}
