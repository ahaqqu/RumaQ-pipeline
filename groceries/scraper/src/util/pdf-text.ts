// PDF text-layer extraction (issue #204 — the LOTTE /promosi catalog leaf):
// positioned text tokens from a PDF's embedded text layer via pdfjs-dist, the
// input the pure coordinate binder (util/lotte-catalog.ts) consumes.
//
// The store that rides this is TEXT-LAYER-ONLY by design (#204 scoping note):
// the grosir editions are InDesign output with a genuine embedded text layer
// — exact digits, no OCR ambiguity — so this module never rasterizes and
// never touches the OCR brochure pipeline. pdfjs's Node canvas path
// (@napi-rs/canvas, an optionalDependency of pdfjs-dist) is only reachable
// through RENDERING; getTextContent needs no canvas and no DOM shim under
// Bun/Node (the `legacy` build is the runtime-safe entry — the standard
// build warns and misbehaves outside the browser, checklist item (g)). The
// optional canvas require fails SOFTLY at runtime (pdfjs catches it and
// warns) when it is absent, as it is on the VPS deploy artifact, which ships
// the bundled CLI, the shipped pdfjs worker (below) and playwright-core only.
//
// The worker seam (#209 first-night failure, 2026-11-22): under Bun/Node
// pdfjs always parses through its FAKE worker — the worker module runs on
// the main thread, imported lazily with GlobalWorkerOptions.workerSrc,
// which pdfjs itself defaults to the RELATIVE './pdf.worker.mjs'. Inside
// the deploy's single-file bun bundle that default resolves against
// dist/index.js, where no worker module exists, and EVERY extraction died
// with `Setting up fake worker failed: "Cannot find module
// './pdf.worker.mjs' imported from /srv/rumaq-scraper/dist/index.js"`. The
// deploy ships the worker beside the bundles (scripts/deploy/groceries-
// vps.sh copies pdf.worker.min.mjs next to dist/index.js and an artifact
// smoke proves a bundled extraction produces rows); shippedPdfWorkerUrl
// points the loader at it whenever it sits beside this module. bun resolves
// import.meta.url at RUNTIME inside a bundle (probed: a bundle moved from
// its build dir reports the file URL of where it actually runs), so the
// seam needs no build-time path. Straight from node_modules — unit tests,
// source runs — the worker sits beside the REAL pdf.mjs and pdfjs's own
// default still resolves; the seam stays out of the way.
//
// The import is lazy (inside the function) so importing this module — or the
// store plugin above it — never pays the pdfjs load in unit tests that only
// exercise pure token/binder fixtures. pdfjs-dist stays a devDependency —
// checklist item (g) asked for a promotion to dependencies, but this repo's
// deploy ships SELF-CONTAINED Bun bundles (scripts/deploy/groceries-vps.sh:
// `bun build --target=bun` over a full `bun install --frozen-lockfile`, which
// installs devDependencies too), so pdfjs runs on the VPS nightly either way
// and the classifier split is inert. The promotion was tried and reverted
// with evidence: it makes every `bun install` — even a no-op — leave a
// 0-byte `.hm` temp file in TMPDIR (bun 1.4.0 installer artifact), which
// fails scripts/test.sh deploy-artifact's temp-dir hygiene gate (the
// artifact itself is unaffected: the bundle carries pdfjs and never the
// optional @napi-rs/canvas binaries, verified by a real build + the guard
// suite). Revisit the promotion only together with a bun upgrade.

import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import type { CatalogToken } from './lotte-catalog.js'

/** One extracted page's tokens, in pdf.js emit order (dedupe happens in the binder). */
export interface PdfTextPage {
  pageNumber: number
  tokens: CatalogToken[]
}

export interface PdfTextResult {
  pageCount: number
  pages: PdfTextPage[]
}

/** Hard page ceiling for one document parse — a bound, not an expectation. */
export const MAX_PDF_TEXT_PAGES = 64

/** The worker module the deploy ships beside the bundles. */
export const SHIPPED_PDF_WORKER_NAME = 'pdf.worker.min.mjs'

/**
 * The file URL of the pdfjs worker shipped beside this module — the one the
 * deploy copies next to dist/index.js — or null when there is none. Null is
 * the node_modules case (unit tests, source runs): pdfjs's own relative
 * default then still resolves against the real pdf.mjs and must be left
 * alone, so only a PRESENT asset overrides it.
 *
 * `base` is the module file URL the worker is looked up beside; the default
 * is this module's own import.meta.url, which inside the deploy bundle is
 * the deployed bundle's own file URL.
 */
export function shippedPdfWorkerUrl(base: string = import.meta.url): string | null {
  const url = new URL(`./${SHIPPED_PDF_WORKER_NAME}`, base)
  return existsSync(fileURLToPath(url)) ? url.href : null
}

/**
 * Extract positioned text tokens from every page (bounded by maxPages, never
 * above MAX_PDF_TEXT_PAGES) of one PDF document's bytes. Throws nothing at
 * the caller's Effect layer — errors surface as the thrown cause the plugin
 * maps into its typed failure; each pdf.js page read failure aborts the whole
 * document (a partial page list would publish partial editions silently).
 */
export async function extractPdfText(
  data: Uint8Array,
  options: { maxPages?: number } = {}
): Promise<PdfTextResult> {
  // Checklist item (g): the `legacy` build path — the standard build warns
  // and misbehaves under Node/Bun runtimes.
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
  // The worker seam (module header, #209): pdfjs's relative fake-worker
  // default cannot resolve inside the single-file deploy bundle. When the
  // deploy's worker asset sits beside this module, point the fake-worker
  // loader at it BEFORE getDocument — the loader memoizes on first use, so
  // the first extraction decides for the process.
  const shippedWorker = shippedPdfWorkerUrl()
  if (shippedWorker !== null) {
    pdfjs.GlobalWorkerOptions.workerSrc = shippedWorker
  }
  const doc = await pdfjs.getDocument({ data }).promise
  const pageCount = Math.min(doc.numPages, options.maxPages ?? MAX_PDF_TEXT_PAGES)
  const pages: PdfTextPage[] = []
  for (let pageNumber = 1; pageNumber <= pageCount; pageNumber++) {
    const page = await doc.getPage(pageNumber)
    const tc = await page.getTextContent()
    const tokens: CatalogToken[] = []
    for (const item of tc.items) {
      if (!('str' in item)) continue
      const transform = item.transform
      tokens.push({
        str: item.str,
        x: transform[4]!,
        y: transform[5]!,
        width: item.width,
        fontSize: Math.hypot(transform[2]!, transform[3]!),
      })
    }
    pages.push({ pageNumber, tokens })
  }
  return { pageCount: doc.numPages, pages }
}
