// PDF → page-image renderer (issue #322, design-arch §1.2). Indomaret ships
// its weekly brochures as static PDFs; the OCR flow consumes page images, so
// a rasterize step bridges the two. The primitive is poppler's `pdftoppm`
// (poppler-utils) as a system binary — battle-tested, zero Bun/native-module
// risk, deterministic for identical input (novelty keys on the rendered
// bytes' MD5, so determinism is load-bearing) — behind an injectable seam:
// tests inject `render` and never need the binary, and one opt-in live test
// runs the real one when present. util/io.ts / util/retry.ts precedent for
// process/IO seams.
//
// Oversize-page re-encode (RumaQ-pipeline issue #1): photo-dense cover pages
// (page-01) render 15–27 MB PNGs at 150 DPI and blow past the backend's
// 10 MB brochure ingest cap (BROCHURE_MAX_BYTES, RumaQ
// backend/src/lib/brochures.ts) — the nightly's PUT 413s and the store goes
// red. The PDF is already on disk in the render's temp dir, so the renderer
// itself re-renders just those pages as JPEG (`pdftoppm -jpeg -jpegopt
// quality=85 -f N -l N`, no new deps) and swaps the bytes in place: the
// threshold is on rendered byte size (deterministic — same input, same
// decision, same MD5), small/text pages stay PNG, and `format` carries the
// truth so the filename/contentType downstream always match the actual
// bytes. The vision model reads JPEG pages well (the DPI constant's
// comment), so the
// OCR flow is unaffected.
//
// A missing binary is a typed red error naming `pdftoppm`, never a silent
// zero (the same philosophy as the zero-cards sentinel): a deploy that
// cannot render must fail its Indomaret cycle loudly until poppler-utils
// lands on the VPS (deferred to the VPS migration, issue #322). The
// subprocess is also budgeted on both axes (C5: no hung daily job — the
// fetch ladder's AbortSignal.timeout doctrine, applied to the child
// process): a pdftoppm that never exits is SIGKILLed at the render timeout,
// and the page bytes read back from disk are capped, so a stuck or
// pathological document settles as a typed error instead of hanging the
// nightly mid-run (where per-store isolation could not even fire).

import { spawn } from 'node:child_process'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { Effect } from 'effect'

// The error rides the FetchError union (defined in fetch/errors.ts, the
// single home of the ladder's typed errors) so a render failure reddens the
// store through the same per-store isolation as every fetch error.
import { PdfRenderError } from '../fetch/errors.js'

export { PdfRenderError }

/**
 * The render subprocess's wall-clock budget, SIGKILL included. Sized on
 * measured evidence, not CI-class hardware (issue #335 probes on the idle
 * 2-vCPU VPS, 2026-11-01): the real 20-page super-hemat brochure renders
 * clean in 134 s at 150 DPI (~6.7 s/page; the rest of the fleet 3–24 s) —
 * the original ~120 s budget SIGKILLed a healthy render. 300 s covers a
 * 40-page brochure at ~7 s/page with load headroom, so only a stuck or
 * pathological process (poppler has a documented history of pathological
 * loops on malformed documents) can hit it. A hang here must never outlive
 * the budget: the Effect settles typed, and the store's per-store isolation
 * takes over.
 */
export const PDF_RENDER_TIMEOUT_MS = 300_000

/**
 * Cumulative cap on the rendered page bytes read back from disk. Sized
 * against the shipped ceiling so it cannot false-positive on a full legal
 * render: maxPages 40 × a 150 DPI legal page (1275×2100 px) whose PNG
 * inflates to at most ~409 MiB even as pure incompressible RGBA —
 * comfortably under the cap — while a crafted huge-page document fails
 * typed instead of exhausting the box's memory. Kept deliberately separate
 * from the fetch ladder's DOCUMENT_MAX_BYTES (fetch/strategy.ts, the
 * download-INPUT cap) — conceptually distinct budgets that happen to share
 * this value; that constant carries the reverse reference.
 */
export const PDF_MAX_OUTPUT_BYTES = 512 * 1024 * 1024

/**
 * The backend's brochure ingest cap — the mirror of RumaQ's
 * `BROCHURE_MAX_BYTES` (RumaQ backend/src/lib/brochures.ts; the backend owns
 * the number, this constant pins the renderer's decision to it). Every page
 * this renderer returns is at or under it: PNG pages via the re-encode
 * trigger below, re-encoded pages via the post-swap check in
 * `reencodePageAsJpeg` — a page that leaves this module cannot 413 the
 * brochure PUT on size.
 */
export const BROCHURE_UPLOAD_MAX_BYTES = 10 * 1024 * 1024

/**
 * A rendered page whose PNG bytes exceed this threshold is re-rendered as
 * JPEG (RumaQ-pipeline issue #1): the 2026-11-01 nightly's photo-dense cover
 * pages were 15.4–26.6 MB against the 10 MB cap. Sized 1 MB under
 * BROCHURE_UPLOAD_MAX_BYTES for decision headroom: pages at or under it keep
 * the lossless PNG path (comfortably inside the cap), pages over it
 * re-encode even though some (9–10 MB) would barely fit — the JPEG is always
 * far smaller, so the conservative direction costs one cheap single-page
 * render. Byte-size trigger, never timing: the same document always lands
 * the same formats (novelty keys on the rendered bytes' MD5).
 */
export const PAGE_REENCODE_THRESHOLD_BYTES = BROCHURE_UPLOAD_MAX_BYTES - 1024 * 1024

/** Quality of the JPEG re-render — visually transparent for photo-dense flyer pages. */
export const JPEG_REENCODE_QUALITY = 85

/** One rasterized PDF page, in document order (1-based). */
export interface RenderedPage {
  pageNo: number
  bytes: Uint8Array
  /**
   * The actual image format of `bytes`: 'png' for the default render,
   * 'jpeg' after an oversize re-encode. The stored filename's extension and
   * the upload's contentType MUST follow this field (the indomaret plugin
   * names from it; classifyImages sniffs the same truth from the magic
   * bytes) — a mismatched pair misdeclares the object to the browser and
   * the backend.
   */
  format: 'png' | 'jpeg'
}

export interface RenderPdfOptions {
  /** Raster DPI. 150 keeps small price text sharp for OCR (design-arch §1.2). */
  dpi?: number
  /** Render at most this many pages — the maxPages budget clamp. */
  maxPages?: number
  /**
   * Oversize trigger for the default renderer's JPEG re-encode
   * (RumaQ-pipeline issue #1); defaults to PAGE_REENCODE_THRESHOLD_BYTES.
   */
  reencodeThresholdBytes?: number
  /**
   * The render seam. Defaults to the real `pdftoppm` subprocess; tests
   * inject a fake so the suite never needs the binary.
   */
  render?: (
    pdf: Uint8Array,
    opts: { dpi: number; maxPages?: number; reencodeThresholdBytes?: number }
  ) => Promise<RenderedPage[]>
  /**
   * Binary path for the default renderer. Test seam for the missing-binary
   * case; production uses `pdftoppm` from PATH.
   */
  bin?: string
}

/** The shipped DPI — at or above the effective detail of the JPEG pages the vision model already reads well. */
export const PDF_DPI = 150

/**
 * Render `pdf` to page images. The clamp is enforced twice by design: the
 * default renderer passes `maxPages` to `pdftoppm -l` (pages that would be
 * dropped are never rasterized — CPU saved, design-arch §5) and the result
 * is sliced again here, so a renderer that ignores the budget can never
 * blow past it. An empty result is a typed failure, never a silent zero.
 */
export function renderPdfPages(
  pdf: Uint8Array,
  options: RenderPdfOptions = {}
): Effect.Effect<RenderedPage[], PdfRenderError> {
  const render = options.render ?? renderWithPdftoppm
  const dpi = options.dpi ?? PDF_DPI
  return Effect.tryPromise({
    try: () =>
      render(pdf, {
        dpi,
        maxPages: options.maxPages,
        reencodeThresholdBytes: options.reencodeThresholdBytes,
      }),
    catch: (cause) =>
      cause instanceof PdfRenderError
        ? cause
        : new PdfRenderError({
            message: `PDF render failed: ${String(cause)}`,
            cause,
          }),
  }).pipe(
    Effect.flatMap((pages) => {
      const clamped = options.maxPages !== undefined ? pages.slice(0, options.maxPages) : pages
      if (clamped.length === 0) {
        return Effect.fail(
          new PdfRenderError({
            message: `PDF render produced 0 pages for a ${pdf.byteLength}-byte document`,
          })
        )
      }
      return Effect.succeed(clamped)
    })
  )
}

const PAGE_FILE = /^page-(\d+)\.png$/
/** The JPEG re-render's output files (`-f N -l N` produces exactly one). */
const JPEG_PAGE_FILE = /^page-jpeg-(\d+)\.jpg$/

/**
 * Spawn one pdftoppm invocation and wait for it under the full budget
 * machinery: SIGKILL at `timeoutMs` (C5: no hung daily job), bounded stderr
 * accumulation, ENOENT as the typed missing-binary error, and a non-zero
 * exit (corrupt PDF) carrying poppler's stderr. Shared by the full PNG
 * render and the per-page JPEG re-renders so the budgets have exactly one
 * definition; `context` only appends to the messages (the re-encode's page
 * number), never changes the assertions-tested prefixes.
 */
async function runPdftoppm(
  bin: string,
  args: string[],
  budget: { spawnFn: typeof spawn; timeoutMs: number; context?: string }
): Promise<void> {
  const suffix = budget.context ? ` (${budget.context})` : ''
  await new Promise<void>((resolve, reject) => {
    const child = budget.spawnFn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'] })
    let stderr = ''
    let timedOut = false
    // C5: no hung daily job — nothing else in this module can hang the
    // nightly, so the child must not either. The timer is cleared on
    // every settling path; after the SIGKILL the later `close` event
    // must not overwrite the timeout rejection (the flag guards it).
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
      reject(
        new PdfRenderError({
          message:
            `${bin} timed out after ${budget.timeoutMs}ms and was killed (SIGKILL) — the document ` +
            `is likely pathological (partial stderr: ${stderr.trim().slice(0, 500)})${suffix}`,
          cause: stderr,
        })
      )
    }, budget.timeoutMs)
    child.stderr?.on('data', (chunk: Buffer) => {
      // Bounded accumulation: a pathological document can spew stderr for
      // the whole timeout window — only what a diagnostic message needs.
      if (stderr.length < 8192) stderr += chunk.toString()
    })
    child.on('error', (cause) => {
      clearTimeout(timer)
      const missing = (cause as NodeJS.ErrnoException)?.code === 'ENOENT'
      reject(
        new PdfRenderError({
          message: missing
            ? `${bin} not found — install poppler-utils to render Indomaret's PDF brochures${suffix}`
            : `failed to spawn ${bin}: ${String(cause)}${suffix}`,
          cause,
        })
      )
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (timedOut) return // the timeout rejection already settled the promise
      if (code === 0) {
        resolve()
      } else {
        reject(
          new PdfRenderError({
            message: `${bin} exited with code ${code}: ${stderr.trim().slice(0, 500)}${suffix}`,
            cause: stderr,
          })
        )
      }
    })
  })
}

/**
 * The cumulative output-cap error, shared by the PNG read-back and the
 * post-swap check so the wording has exactly one definition (only the
 * trailing context differs).
 */
function outputCapError(
  bin: string,
  totalBytes: number,
  maxOutputBytes: number,
  context?: string
): PdfRenderError {
  return new PdfRenderError({
    message:
      `${bin} rendered ${totalBytes} bytes of page images — past the ` +
      `${maxOutputBytes}-byte output cap; the document is likely pathological${context ?? ''}`,
  })
}

/**
 * Re-render one oversize page as JPEG q85 from the SAME on-disk PDF
 * (`-f N -l N` single-page render) and swap its bytes/`format` in place
 * (RumaQ-pipeline issue #1). Typed failures, never a silent ride on the
 * oversize PNG: a non-zero re-render exit or timeout (runPdftoppm), a
 * missing/empty output file, and — the upload cap — a JPEG whose bytes still
 * exceed BROCHURE_UPLOAD_MAX_BYTES, which fails here at render time (a store
 * red at render time beats a 413 red at upload time).
 */
async function reencodePageAsJpeg(
  ctx: {
    bin: string
    dir: string
    input: string
    dpi: number
    spawnFn: typeof spawn
    timeoutMs: number
  },
  page: RenderedPage
): Promise<void> {
  const jpegPrefix = path.join(ctx.dir, 'page-jpeg')
  await runPdftoppm(
    ctx.bin,
    [
      '-jpeg',
      '-jpegopt',
      `quality=${JPEG_REENCODE_QUALITY}`,
      '-r',
      String(ctx.dpi),
      '-f',
      String(page.pageNo),
      '-l',
      String(page.pageNo),
      ctx.input,
      jpegPrefix,
    ],
    {
      spawnFn: ctx.spawnFn,
      timeoutMs: ctx.timeoutMs,
      context: `JPEG re-render of page ${page.pageNo}`,
    }
  )
  // pdftoppm zero-pads by the document's page count — match the number,
  // never the literal name (`-f N -l N` produces exactly one file).
  const produced = (await readdir(ctx.dir)).flatMap((name) => {
    const match = JPEG_PAGE_FILE.exec(name)
    return match && Number(match[1]) === page.pageNo ? [name] : []
  })
  if (produced.length === 0) {
    throw new PdfRenderError({
      message: `${ctx.bin} produced no JPEG re-render for page ${page.pageNo}`,
    })
  }
  const jpeg = new Uint8Array(await readFile(path.join(ctx.dir, produced[0]!)))
  if (jpeg.byteLength === 0) {
    throw new PdfRenderError({
      message: `${ctx.bin} produced an empty JPEG re-render for page ${page.pageNo}`,
    })
  }
  if (jpeg.byteLength > BROCHURE_UPLOAD_MAX_BYTES) {
    throw new PdfRenderError({
      message:
        `${ctx.bin}'s JPEG re-render of page ${page.pageNo} is ${jpeg.byteLength} bytes — still past ` +
        `the ${BROCHURE_UPLOAD_MAX_BYTES}-byte brochure ingest cap; the document is likely pathological`,
    })
  }
  page.bytes = jpeg
  page.format = 'jpeg'
}

/**
 * The real renderer: writes the PDF to a temp dir, spawns
 * `pdftoppm -png -r {dpi} [-l maxPages]`, and reads the page files in page
 * order. The temp dir is removed whatever the outcome. Spawn ENOENT — the
 * binary is absent — is a typed error naming the missing binary; a non-zero
 * exit (corrupt PDF) carries poppler's stderr; a subprocess that outlives
 * `timeoutMs` is SIGKILLed and fails typed; page bytes past
 * `maxOutputBytes` cumulative fail typed. Both budgets default to the
 * shipped constants above and are overridable at the seam for tests.
 *
 * After the PNG read-back, every page past `reencodeThresholdBytes`
 * (RumaQ-pipeline issue #1) is re-rendered as JPEG from the SAME on-disk
 * PDF (`-f N -l N` single-page render) and its bytes swapped in place with
 * `format: 'jpeg'` — a page that cannot fit the upload cap as PNG must not
 * 413 the nightly when a q≈85 re-render rides it; the re-render runs under
 * the same budgets and its failure is typed (a store red at render time
 * beats a 413 red at upload time). The swapped JPEG is also checked against
 * `BROCHURE_UPLOAD_MAX_BYTES` (the backend's ingest cap), so no page this
 * function returns can 413 the brochure PUT on size.
 */
export async function renderWithPdftoppm(
  pdf: Uint8Array,
  opts: {
    dpi: number
    maxPages?: number
    bin?: string
    timeoutMs?: number
    maxOutputBytes?: number
    /** Oversize trigger; defaults to PAGE_REENCODE_THRESHOLD_BYTES. */
    reencodeThresholdBytes?: number
    /** Test seam: the spawn call itself, so the budgets run without a real child. */
    spawnFn?: typeof spawn
  }
): Promise<RenderedPage[]> {
  const bin = opts.bin ?? 'pdftoppm'
  const spawnFn = opts.spawnFn ?? spawn
  const timeoutMs = opts.timeoutMs ?? PDF_RENDER_TIMEOUT_MS
  const maxOutputBytes = opts.maxOutputBytes ?? PDF_MAX_OUTPUT_BYTES
  const reencodeThreshold = opts.reencodeThresholdBytes ?? PAGE_REENCODE_THRESHOLD_BYTES
  const dir = await mkdtemp(path.join(tmpdir(), 'rumaq-pdf-'))
  try {
    const input = path.join(dir, 'brochure.pdf')
    await writeFile(input, pdf)
    const args = ['-png', '-r', String(opts.dpi)]
    if (opts.maxPages !== undefined) args.push('-l', String(opts.maxPages))
    args.push(input, path.join(dir, 'page'))
    await runPdftoppm(bin, args, { spawnFn, timeoutMs })
    // pdftoppm names pages page-1.png…page-N.png, zero-padding the counter
    // once a document has 10+ pages — sort numerically, never lexically.
    const entries = (await readdir(dir)).flatMap((name) => {
      const match = PAGE_FILE.exec(name)
      return match ? [{ name, pageNo: Number(match[1]) }] : []
    })
    entries.sort((a, b) => a.pageNo - b.pageNo)
    // Read back sequentially (not Promise.all) so the output cap bounds
    // peak memory: the loop stops at the first page that crosses it, and
    // the failure is typed — never a silent truncation.
    const pages: RenderedPage[] = []
    let totalBytes = 0
    for (const entry of entries) {
      const bytes = new Uint8Array(await readFile(path.join(dir, entry.name)))
      totalBytes += bytes.byteLength
      if (totalBytes > maxOutputBytes) {
        throw outputCapError(bin, totalBytes, maxOutputBytes)
      }
      pages.push({ pageNo: entry.pageNo, bytes, format: 'png' })
    }
    // Oversize re-encode (RumaQ-pipeline issue #1): the PDF is still on
    // disk here, so the cleanest JPEG path is a single-page pdftoppm
    // re-render — no image library, no new deps. Sequential by design:
    // oversize pages are the rare cover-page exception, and one extra
    // subprocess per oversized page keeps the budget per spawn.
    for (const page of pages) {
      if (page.bytes.byteLength <= reencodeThreshold) continue
      const pngBytes = page.bytes.byteLength
      await reencodePageAsJpeg({ bin, dir, input, dpi: opts.dpi, spawnFn, timeoutMs }, page)
      // The swap usually shrinks the resident set (the JPEG replaces its
      // PNG), but a pathological page could encode larger — the cumulative
      // output cap stays the honest bound after the swap too (the per-page
      // upload cap is enforced inside reencodePageAsJpeg).
      totalBytes += page.bytes.byteLength - pngBytes
      if (totalBytes > maxOutputBytes) {
        throw outputCapError(
          bin,
          totalBytes,
          maxOutputBytes,
          ` (JPEG re-render of page ${page.pageNo})`
        )
      }
    }
    return pages
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}
