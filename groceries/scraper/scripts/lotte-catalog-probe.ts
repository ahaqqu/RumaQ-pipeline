// Issue #204 PROTOTYPE — LOTTE /promosi catalog PDF text-layer probe.
//
// Dev-only diagnostic: extracts positioned text items from one PDF page with
// pdfjs-dist and runs the pure coordinate binder
// (src/util/lotte-catalog.ts) to print the item→price binding table.
//
// This script is deliberately NOT wired into any store plugin, pipeline or
// publish path — it is the evidence generator for the #204 design note. A
// future `lotte-*-promosi` CatalogStorePlugin would reuse the pure binder,
// not this CLI.
//
// Usage (from the repo root):
//   bun groceries/scraper/scripts/lotte-catalog-probe.ts <file.pdf> [page]
//   bun groceries/scraper/scripts/lotte-catalog-probe.ts <file.pdf> all
//
// The PDF is never committed: keep it under groceries/scraper/state/ (git-
// ignored) or anywhere outside the repo. Download budget note: the probe
// itself does NO fetching — point it at an already-downloaded orig.pdf.
import { readFileSync } from 'node:fs'

import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs'
import { parseCatalogPage, type CatalogToken } from '../src/util/lotte-catalog.js'

const [pdfPath, pageArg] = process.argv.slice(2)
if (!pdfPath) {
  console.error('usage: bun groceries/scraper/scripts/lotte-catalog-probe.ts <file.pdf> [page|all]')
  process.exit(2)
}

interface Extracted {
  tokens: CatalogToken[]
  rawCount: number
}

async function extractPage(
  doc: Awaited<ReturnType<typeof pdfjsLib.getDocument>['promise']>,
  pageNo: number
): Promise<Extracted> {
  const page = await doc.getPage(pageNo)
  const tc = await page.getTextContent()
  const tokens: CatalogToken[] = []
  for (const item of tc.items) {
    if (!('str' in item)) continue
    const t = item.transform
    tokens.push({
      str: item.str,
      x: t[4],
      y: t[5],
      width: item.width,
      fontSize: Math.hypot(t[2], t[3]),
    })
  }
  return { tokens, rawCount: tc.items.length }
}

const data = new Uint8Array(readFileSync(pdfPath))
const doc = await pdfjsLib.getDocument({ data }).promise
const pageNos =
  pageArg === 'all' ? Array.from({ length: doc.numPages }, (_, i) => i + 1) : [Number(pageArg || 1)]

console.log(`pdf: ${pdfPath}  pages=${doc.numPages}`)
let totals = { cells: 0, prices: 0, unbound: 0, orphans: 0 }
for (const pageNo of pageNos) {
  const { tokens, rawCount } = await extractPage(doc, pageNo)
  const parsed = parseCatalogPage(tokens)
  const priced = parsed.cells.filter((c) => c.prices.length > 0)
  const priceless = parsed.cells.length - priced.length
  console.log(
    `\n=== page ${pageNo} — raw items ${rawCount}, tokens ${tokens.length}, cards ${priced.length}${priceless ? ` (+${priceless} price-less furniture)` : ''} ===`
  )

  for (const [i, cell] of priced.entries()) {
    const offer = cell.prices.find((p) => p.kind === 'offer') ?? cell.prices[0]
    const base = cell.prices.find((p) => p.kind === 'base')
    const priceStr = offer
      ? `${offer.amount.toLocaleString('id-ID')}${offer.unit ?? '/?'}`
      : '(no price)'
    const baseStr = base ? `${base.amount.toLocaleString('id-ID')}${base.unit ?? ''}` : '—'
    const tierStr =
      cell.prices
        .filter((p) => p.beliQty !== null)
        .map((p) => `BELI ${p.beliQty}=${p.amount.toLocaleString('id-ID')}${p.unit ?? ''}`)
        .join(' | ') || '—'
    const member = cell.prices.find((p) => p.memberBadge)
    const flags = [
      member ? 'MEMBER' : null,
      cell.prices.some((p) => p.hargaMulai) ? 'MULAI' : null,
      cell.prices.some((p) => p.multiBuy) ? 'MULTIBUY' : null,
      cell.packSize ? `pack ${cell.packSize.qty}${cell.packSize.unit}` : null,
      cell.jatuhnya ? `jatuhnya ${cell.jatuhnya.amount}${cell.jatuhnya.unit}` : null,
      ...cell.regionNotes.map((n) => `region: ${n}`),
      cell.sharedNames.length ? `shared: ${cell.sharedNames.join(' | ')}` : null,
    ]
      .filter(Boolean)
      .join('; ')
    console.log(
      `${String(i + 1).padStart(2)}  [${cell.confidence}] y=${cell.nameTopY.toFixed(0).padStart(4)} x=${cell.nameX.toFixed(0).padStart(3)}  ${cell.name}`
    )
    console.log(`      price=${priceStr}  base=${baseStr}  tiers=${tierStr}`)
    console.log(`      ${flags || '(no flags)'}   basis: ${cell.bindingBasis}`)
  }
  if (parsed.unboundPrices.length) {
    console.log(`  UNBOUND prices (${parsed.unboundPrices.length}):`)
    for (const u of parsed.unboundPrices) {
      console.log(`    y=${u.y.toFixed(1)} x=${u.x.toFixed(1)} "${u.text}"`)
    }
  }
  if (parsed.orphanNames.length) {
    console.log(
      `  orphan name blocks (${parsed.orphanNames.length}): ${parsed.orphanNames
        .slice(0, 6)
        .map((n) => `"${n.slice(0, 50)}"`)
        .join(', ')}${parsed.orphanNames.length > 6 ? ' …' : ''}`
    )
  }
  for (const w of parsed.warnings) console.log(`  warn: ${w}`)
  totals.cells += parsed.cells.length
  totals.prices += parsed.cells.reduce((n, c) => n + c.prices.length, 0)
  totals.unbound += parsed.unboundPrices.length
  totals.orphans += parsed.orphanNames.length
}
console.log(
  `\ntotals: cards=${totals.cells} priceLines=${totals.prices} unboundPrices=${totals.unbound} orphanNames=${totals.orphans}`
)
