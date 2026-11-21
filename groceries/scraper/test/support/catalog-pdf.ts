// In-process PDF generator for the PDF-text catalog store tests (issue
// #204): raw PDF 1.4 bytes, one text op per token, font size in Tf and a
// unit text matrix — pdfjs reports each op as its own positioned item with
// fontSize = hypot(transform scale) = the Tf size, matching the extraction
// shape of the real InDesign editions (verified against the #208 probe).
// No PDF fixture is committed and no network is touched: the bytes feed
// extractPdfText directly.

export interface PdfToken {
  str: string
  /** Left edge, PDF user space. */
  x: number
  /** Baseline, PDF user space (y up from the bottom) — the binder's convention. */
  y: number
  size: number
}

function escapePdfText(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)')
}

/** Build a minimal multi-page PDF whose text ops are exactly `pages`. */
export function makeCatalogPdf(pages: PdfToken[][]): Uint8Array {
  const objects: (string | undefined)[] = []
  const pageCount = pages.length
  const fontObjNum = 3 + pageCount * 2
  const kids = pages.map((_, i) => `${3 + i * 2} 0 R`).join(' ')
  objects[1] = '<< /Type /Catalog /Pages 2 0 R >>'
  objects[2] = `<< /Type /Pages /Kids [${kids}] /Count ${pageCount} >>`
  pages.forEach((tokens, i) => {
    const pageObjNum = 3 + i * 2
    const contentObjNum = pageObjNum + 1
    objects[pageObjNum] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] ` +
      `/Resources << /Font << /F1 ${fontObjNum} 0 R >> >> /Contents ${contentObjNum} 0 R >>`
    const ops = tokens.map(
      (t) =>
        `BT\n/F1 ${t.size} Tf\n1 0 0 1 ${t.x.toFixed(2)} ${t.y.toFixed(2)} Tm ` +
        `(${escapePdfText(t.str)}) Tj\nET`
    )
    const content = ops.join('\n')
    objects[contentObjNum] =
      `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`
  })
  objects[fontObjNum] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'

  let out = '%PDF-1.4\n'
  const offsets: number[] = []
  for (let i = 1; i < objects.length; i++) {
    offsets[i] = Buffer.byteLength(out)
    out += `${i} 0 obj\n${objects[i]}\nendobj\n`
  }
  const startxref = Buffer.byteLength(out)
  out += `xref\n0 ${objects.length}\n0000000000 65535 f \n`
  for (let i = 1; i < objects.length; i++) {
    out += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`
  }
  out += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${startxref}\n%%EOF\n`
  return new TextEncoder().encode(out)
}
