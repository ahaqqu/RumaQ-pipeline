// renderPdfPages tests (issue #322, design-arch §1.2) — the injectable seam
// (injected render, page ordering, budget clamp, zero-page sentinel) plus
// opt-in live tests of the real pdftoppm on the tiny fixture PDF, skipped
// where the binary is absent (CI installs poppler-utils, so the live block
// runs there too). The subprocess budgets (A1: no hung daily job) are
// tested through the spawn seam — a fake child process, never a real
// long-running process.

import { spawnSync, type ChildProcess, type spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it, vi } from 'vite-plus/test'
import { EventEmitter } from 'node:events'
import { Effect } from 'effect'

import { PdfRenderError } from '../../src/fetch/errors.js'
import { md5Hash } from '../../src/fetch/state.js'
import {
  BROCHURE_UPLOAD_MAX_BYTES,
  JPEG_REENCODE_QUALITY,
  PAGE_REENCODE_THRESHOLD_BYTES,
  PDF_DPI,
  PDF_MAX_OUTPUT_BYTES,
  PDF_RENDER_TIMEOUT_MS,
  renderPdfPages,
  renderWithPdftoppm,
} from '../../src/util/pdf.js'
import { exitError } from '../helpers.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

function loadFixturePdf(): Uint8Array {
  return new Uint8Array(readFileSync(path.join(__dirname, '../fixtures/indomaret/sample.pdf')))
}

describe('renderPdfPages — injected seam', () => {
  it('passes the pdf bytes, dpi, and budget to the injected render', async () => {
    const pdf = loadFixturePdf()
    const seen: { byteLength: number; dpi: number; maxPages?: number }[] = []
    const pages = await Effect.runPromise(
      renderPdfPages(pdf, {
        dpi: 100,
        maxPages: 3,
        render: async (bytes, opts) => {
          seen.push({ byteLength: bytes.byteLength, dpi: opts.dpi, maxPages: opts.maxPages })
          return [
            { pageNo: 1, bytes: new Uint8Array([1]), format: 'png' as const },
            { pageNo: 2, bytes: new Uint8Array([2]), format: 'png' as const },
          ]
        },
      })
    )
    expect(seen).toEqual([{ byteLength: pdf.byteLength, dpi: 100, maxPages: 3 }])
    expect(pages.map((page) => page.pageNo)).toEqual([1, 2])
  })

  it('defaults to 150 DPI and slices a renderer that ignores the budget clamp', async () => {
    const pages = await Effect.runPromise(
      renderPdfPages(new Uint8Array(8), {
        maxPages: 2,
        render: async () => [
          { pageNo: 1, bytes: new Uint8Array([1]), format: 'png' as const },
          { pageNo: 2, bytes: new Uint8Array([2]), format: 'png' as const },
          { pageNo: 3, bytes: new Uint8Array([3]), format: 'png' as const },
          { pageNo: 4, bytes: new Uint8Array([4]), format: 'png' as const },
        ],
      })
    )
    expect(pages.map((page) => page.pageNo)).toEqual([1, 2])
    // The shipped DPI is the store-level constant.
    expect(PDF_DPI).toBe(150)
  })

  it('fails a zero-page render as a typed error — never a silent zero', async () => {
    const exit = await Effect.runPromiseExit(
      renderPdfPages(new Uint8Array(8), { render: async () => [] })
    )
    expect(exit._tag).toBe('Failure')
    const error = exitError(exit) as PdfRenderError
    expect(error._tag).toBe('PdfRenderError')
    expect(error.message).toContain('0 pages')
  })

  it('wraps a non-PdfRenderError rejection into the typed error', async () => {
    const exit = await Effect.runPromiseExit(
      renderPdfPages(new Uint8Array(8), {
        render: async () => {
          throw new Error('disk full')
        },
      })
    )
    const error = exitError(exit) as PdfRenderError
    expect(error._tag).toBe('PdfRenderError')
    expect(error.message).toContain('disk full')
  })
})

// Live tests: the real binary on the tiny 2-page fixture PDF. Skipped where
// pdftoppm is absent (CI) — the seam tests above carry the behavior.
const hasPdftoppm = spawnSync('pdftoppm', ['-v']).status !== null

describe.skipIf(!hasPdftoppm)('renderPdfPages — live pdftoppm', () => {
  it('renders the 2-page fixture in order at the requested DPI', async () => {
    const pages = await Effect.runPromise(
      renderPdfPages(loadFixturePdf(), { dpi: 72, maxPages: 5 })
    )
    expect(pages.map((page) => page.pageNo)).toEqual([1, 2])
    for (const page of pages) {
      // PNG magic — the bytes are real images, ready for the OCR flow.
      expect([...page.bytes.slice(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47])
      expect(page.format).toBe('png')
    }
  })

  it('re-encodes a forced-oversize page to JPEG that fits the 10MB backend cap', async () => {
    // Threshold 1 forces every page down the re-encode path with the real
    // binary — the under-cap proof the 2026-11-01 evidence rows need: a
    // 150 DPI page that blew the cap as PNG lands far under 10MB as q85 JPEG.
    const pages = await Effect.runPromise(
      renderPdfPages(loadFixturePdf(), { dpi: PDF_DPI, reencodeThresholdBytes: 1 })
    )
    expect(pages.map((page) => page.pageNo)).toEqual([1, 2])
    for (const page of pages) {
      expect(page.format).toBe('jpeg')
      expect([...page.bytes.slice(0, 2)]).toEqual([0xff, 0xd8])
      expect(page.bytes.byteLength).toBeLessThan(10 * 1024 * 1024)
      expect(page.bytes.byteLength).toBeGreaterThan(0)
    }
  })

  it('keeps the JPEG re-render deterministic for identical input (novelty keys on the MD5)', async () => {
    const pdf = loadFixturePdf()
    const first = await Effect.runPromise(
      renderPdfPages(pdf, { dpi: PDF_DPI, reencodeThresholdBytes: 1 })
    )
    const second = await Effect.runPromise(
      renderPdfPages(pdf, { dpi: PDF_DPI, reencodeThresholdBytes: 1 })
    )
    expect(second.map((page) => md5Hash(page.bytes))).toEqual(
      first.map((page) => md5Hash(page.bytes))
    )
    expect(second.map((page) => page.format)).toEqual(first.map((page) => page.format))
  })

  it('is deterministic for identical input — novelty keys on the rendered bytes', async () => {
    const pdf = loadFixturePdf()
    const first = await Effect.runPromise(renderPdfPages(pdf, { dpi: 72 }))
    const second = await Effect.runPromise(renderPdfPages(pdf, { dpi: 72 }))
    expect(first.map((page) => md5Hash(page.bytes))).toEqual(
      second.map((page) => md5Hash(page.bytes))
    )
  })

  it('honors the budget via pdftoppm -l (dropped pages are never rasterized)', async () => {
    const pages = await Effect.runPromise(
      renderPdfPages(loadFixturePdf(), { dpi: 72, maxPages: 1 })
    )
    expect(pages).toHaveLength(1)
    expect(pages[0]!.pageNo).toBe(1)
  })

  it('fails a corrupt document as a typed error', async () => {
    const exit = await Effect.runPromiseExit(
      renderPdfPages(new TextEncoder().encode('this is not a pdf at all'))
    )
    expect(exit._tag).toBe('Failure')
    const error = exitError(exit) as PdfRenderError
    expect(error._tag).toBe('PdfRenderError')
    expect(error.message).toContain('pdftoppm')
  })
})

describe('renderWithPdftoppm — missing binary', () => {
  it('fails with a typed error naming the missing binary (owner directive: never a silent zero)', async () => {
    const exit = await Effect.runPromiseExit(
      Effect.tryPromise({
        try: () =>
          renderWithPdftoppm(loadFixturePdf(), {
            dpi: 150,
            bin: '/nonexistent/pdftoppm-for-tests',
          }),
        catch: (cause) => cause as PdfRenderError,
      })
    )
    expect(exit._tag).toBe('Failure')
    const error = exitError(exit) as PdfRenderError
    expect(error._tag).toBe('PdfRenderError')
    expect(error.message).toContain('/nonexistent/pdftoppm-for-tests')
    expect(error.message).toContain('not found')
  })
})

/** A fake pdftoppm child: stderr pipe + event surface, kill spied. */
function fakeChild() {
  const child = new EventEmitter() as EventEmitter & {
    stderr: EventEmitter | null
    kill: (signal?: string) => boolean
  }
  child.stderr = new EventEmitter()
  const kill = vi.fn(() => true)
  child.kill = kill
  return { child: child as unknown as ChildProcess, kill }
}

// The subprocess budgets (A1: a stuck or pathological PDF must settle the
// Effect typed, never hang the nightly past per-store isolation's reach).
// Both run through the spawn seam — a fake ChildProcess, so no test ever
// waits on a real long-running process.
describe('renderWithPdftoppm — subprocess budgets', () => {
  it('ships budgets sized for the workload: generous timeout, cap above a full legal render', () => {
    // 300 s covers the measured worst case on the 2-vCPU box (a real 20-page
    // brochure rendered clean in 134 s at 150 DPI, ~6.7 s/page — issue #335
    // probes); the byte cap sits above the ~409 MiB worst case (40
    // incompressible RGBA legal pages) so it can only trip on a pathological
    // document.
    expect(PDF_RENDER_TIMEOUT_MS).toBe(300_000)
    expect(PDF_MAX_OUTPUT_BYTES).toBe(512 * 1024 * 1024)
  })

  it('kills a stuck pdftoppm at the timeout and fails typed with the partial stderr', async () => {
    const { child, kill } = fakeChild()
    const spawnFn = vi.fn(() => {
      // Deferred one tick: the implementation attaches its stderr handler
      // right after spawnFn returns.
      setTimeout(() => child.stderr!.emit('data', Buffer.from('Syntax Error: page loop')), 0)
      return child // never emits close — the stuck-process case
    }) as unknown as typeof spawn
    const exit = await Effect.runPromiseExit(
      Effect.tryPromise({
        try: () => renderWithPdftoppm(loadFixturePdf(), { dpi: 72, timeoutMs: 25, spawnFn }),
        catch: (cause) => cause as PdfRenderError,
      })
    )
    expect(exit._tag).toBe('Failure')
    const error = exitError(exit) as PdfRenderError
    expect(error._tag).toBe('PdfRenderError')
    expect(error.message).toContain('timed out after 25ms')
    expect(error.message).toContain('SIGKILL')
    expect(error.message).toContain('page loop')
    expect(kill).toHaveBeenCalledWith('SIGKILL')
  })

  it('fails typed when the cumulative rendered bytes pass the output cap', async () => {
    const { child } = fakeChild()
    const spawnFn = vi.fn((_bin: string, args: string[]) => {
      // The page prefix is the spawn's last argument — write two 700 KiB
      // pages there, then exit 0. The reader must stop at the 1 MiB cap.
      const prefix = args.at(-1)!
      void Promise.all([
        writeFile(`${prefix}-1.png`, Buffer.alloc(700 * 1024, 1)),
        writeFile(`${prefix}-2.png`, Buffer.alloc(700 * 1024, 2)),
      ]).then(() => child.emit('close', 0))
      return child
    }) as unknown as typeof spawn
    const exit = await Effect.runPromiseExit(
      Effect.tryPromise({
        try: () =>
          renderWithPdftoppm(loadFixturePdf(), { dpi: 72, maxOutputBytes: 1024 * 1024, spawnFn }),
        catch: (cause) => cause as PdfRenderError,
      })
    )
    expect(exit._tag).toBe('Failure')
    const error = exitError(exit) as PdfRenderError
    expect(error._tag).toBe('PdfRenderError')
    expect(error.message).toContain('output cap')
    expect(error.message).toContain('1433600') // 2 × 700 KiB actually rendered
  })

  it('renders pages under the cap in order — a full legitimate render never trips it', async () => {
    const { child } = fakeChild()
    const spawnFn = vi.fn((_bin: string, args: string[]) => {
      const prefix = args.at(-1)!
      void Promise.all([
        writeFile(`${prefix}-1.png`, Buffer.alloc(100 * 1024, 1)),
        writeFile(`${prefix}-2.png`, Buffer.alloc(100 * 1024, 2)),
      ]).then(() => child.emit('close', 0))
      return child
    }) as unknown as typeof spawn
    const pages = await Effect.runPromise(
      Effect.tryPromise({
        try: () =>
          renderWithPdftoppm(loadFixturePdf(), { dpi: 72, maxOutputBytes: 1024 * 1024, spawnFn }),
        catch: (cause) => cause as PdfRenderError,
      })
    )
    expect(pages.map((page) => page.pageNo)).toEqual([1, 2])
    expect(pages[0]!.bytes[0]).toBe(1)
    expect(pages[1]!.bytes[0]).toBe(2)
  })
})

// Oversize-page JPEG re-encode (RumaQ-pipeline issue #1): the 2026-11-01
// indomaret nightly PUT 413ed on photo-dense cover pages — 15.4–26.6 MB
// PNGs against the backend's 10 MB BROCHURE_MAX_BYTES. The renderer owns
// the fix (the PDF is already on disk in its temp dir): pages past the
// threshold are re-rendered as JPEG via the spawn seam here; the live block
// below proves the real binary's output.
describe('renderWithPdftoppm — oversize page JPEG re-encode (RumaQ-pipeline #1)', () => {
  /** Fake JPEG re-render output: magic bytes + filler, a believable size. */
  function fakeJpegBytes(size: number): Buffer {
    const buffer = Buffer.alloc(size)
    buffer[0] = 0xff
    buffer[1] = 0xd8
    buffer[size - 1] = 0xd9
    return buffer
  }

  /**
   * A spawnFn serving the two-phase contract: the PNG render writes
   * `sizes[i]`-byte pages, then each `-jpegopt` re-render writes a small
   * JPEG for the requested page. Records every spawn's args.
   */
  function twoPhaseSpawn(options: {
    pngSizes: number[]
    jpegSize?: number
    /** Override for the JPEG output writer (pad the name to test padding). */
    writeJpeg?: (prefix: string, pageNo: number) => Promise<void>
  }) {
    const spawns: string[][] = []
    const { child } = fakeChild()
    const spawnFn = vi.fn((_bin: string, args: string[]) => {
      spawns.push(args)
      const prefix = args.at(-1)!
      if (args.includes('-jpegopt')) {
        const pageNo = Number(args[args.indexOf('-f') + 1])
        void (
          options.writeJpeg
            ? options.writeJpeg(prefix, pageNo)
            : writeFile(`${prefix}-${pageNo}.jpg`, fakeJpegBytes(options.jpegSize ?? 256))
        ).then(() => child.emit('close', 0))
        return child
      }
      void Promise.all(
        options.pngSizes.map((size, i) =>
          writeFile(`${prefix}-${i + 1}.png`, Buffer.alloc(size, i + 1))
        )
      ).then(() => child.emit('close', 0))
      return child
    }) as unknown as typeof spawn
    return { spawnFn, spawns }
  }

  it('ships the ratified budgets: 9MB trigger under the 10MB backend cap, q85', () => {
    // The backend's BROCHURE_MAX_BYTES is 10 * 1024 * 1024 (RumaQ
    // backend/src/lib/brochures.ts) and stays unchanged — the trigger is
    // derived 1MB under it (decision headroom), and every page the renderer
    // returns is checked against the cap (A1: no upload can 413 on size).
    expect(BROCHURE_UPLOAD_MAX_BYTES).toBe(10 * 1024 * 1024)
    expect(PAGE_REENCODE_THRESHOLD_BYTES).toBe(BROCHURE_UPLOAD_MAX_BYTES - 1024 * 1024)
    expect(PAGE_REENCODE_THRESHOLD_BYTES).toBeLessThan(BROCHURE_UPLOAD_MAX_BYTES)
    expect(JPEG_REENCODE_QUALITY).toBe(85)
  })

  it('swaps an oversize page to JPEG and keeps under-threshold pages PNG', async () => {
    const { spawnFn, spawns } = twoPhaseSpawn({ pngSizes: [2048, 512], jpegSize: 256 })
    const pages = await Effect.runPromise(
      Effect.tryPromise({
        try: () =>
          renderWithPdftoppm(loadFixturePdf(), {
            dpi: 72,
            spawnFn,
            reencodeThresholdBytes: 1024,
          }),
        catch: (cause) => cause as PdfRenderError,
      })
    )
    // Page 1 crossed the threshold: re-rendered as JPEG, declared as such.
    expect(pages[0]!.format).toBe('jpeg')
    expect([...pages[0]!.bytes.slice(0, 2)]).toEqual([0xff, 0xd8])
    // Page 2 stayed on the lossless PNG path.
    expect(pages[1]!.format).toBe('png')
    expect(pages[1]!.bytes[0]).toBe(2)
    // The re-render rode the same on-disk PDF, one page only, q85.
    const reRender = spawns.find((args) => args.includes('-jpegopt'))
    expect(reRender).toEqual([
      '-jpeg',
      '-jpegopt',
      'quality=85',
      '-r',
      '72',
      '-f',
      '1',
      '-l',
      '1',
      expect.stringMatching(/brochure\.pdf$/),
      expect.stringMatching(/page-jpeg$/),
    ])
    expect(spawns).toHaveLength(2)
  })

  it('fires on the real 2026-11-01 evidence magnitude with the shipped threshold', async () => {
    // The biggest evidence row (PBI cover page, 26,614,624 bytes PNG) —
    // synthesized, never committed. The shipped 9MB threshold must trip on
    // it without any seam override.
    const evidenceBytes = 26_614_624
    const { spawnFn, spawns } = twoPhaseSpawn({ pngSizes: [evidenceBytes], jpegSize: 1024 })
    const pages = await Effect.runPromise(
      Effect.tryPromise({
        try: () => renderWithPdftoppm(loadFixturePdf(), { dpi: 150, spawnFn }),
        catch: (cause) => cause as PdfRenderError,
      })
    )
    expect(pages[0]!.format).toBe('jpeg')
    expect(spawns).toHaveLength(2)
  }, 30_000)

  it('crosses the threshold for every real-world cover page from the issue', () => {
    // The four rows of the 2026-11-01 VPS evidence table (issue #1): sizes
    // are the stored PNG bytes, names the md5-suffixed stored objects. Each
    // must trip the re-encode; none may sit in a gray zone near the cap.
    const evidence: { name: string; bytes: number }[] = [
      { name: 'PBI-29-OKT-11-NOV-2026-page-01_bc9c87c6.png', bytes: 26_614_624 },
      { name: 'PSPB-29-OKT-11-NOV-2026-page-01_7781ffdb.png', bytes: 22_038_737 },
      { name: 'TEBUS-HEBOH-29-OKT-11-NOV-2026-page-01_8346081b.png', bytes: 20_871_606 },
      { name: 'HKM-29-okt-4-nov-page-01_1f605e5b.png', bytes: 15_433_029 },
    ]
    for (const row of evidence) {
      expect(row.bytes).toBeGreaterThan(PAGE_REENCODE_THRESHOLD_BYTES)
      expect(row.bytes).toBeGreaterThan(10 * 1024 * 1024) // the 413 is real
    }
  })

  it('is deterministic — the same pages re-encode the same way on every run', async () => {
    const run = () => {
      const { spawnFn } = twoPhaseSpawn({ pngSizes: [2048, 512], jpegSize: 256 })
      return Effect.runPromise(
        Effect.tryPromise({
          try: () =>
            renderWithPdftoppm(loadFixturePdf(), {
              dpi: 72,
              spawnFn,
              reencodeThresholdBytes: 1024,
            }),
          catch: (cause) => cause as PdfRenderError,
        })
      )
    }
    const first = await run()
    const second = await run()
    // Formats and bytes key on the input, never timing (novelty rides MD5).
    expect(second.map((page) => page.format)).toEqual(first.map((page) => page.format))
    expect(second.map((page) => md5Hash(page.bytes))).toEqual(
      first.map((page) => md5Hash(page.bytes))
    )
  })

  it('matches pdftoppm zero-padded re-render names (10+ page documents)', async () => {
    // A 10+ page document makes pdftoppm zero-pad the re-render's output
    // name (page-jpeg-01.jpg) — match by number, never the literal string.
    const { spawnFn } = twoPhaseSpawn({
      pngSizes: [2048],
      writeJpeg: (prefix, pageNo) =>
        writeFile(`${prefix}-${String(pageNo).padStart(2, '0')}.jpg`, fakeJpegBytes(256)),
    })
    const pages = await Effect.runPromise(
      Effect.tryPromise({
        try: () =>
          renderWithPdftoppm(loadFixturePdf(), {
            dpi: 72,
            spawnFn,
            reencodeThresholdBytes: 1024,
          }),
        catch: (cause) => cause as PdfRenderError,
      })
    )
    expect(pages[0]!.format).toBe('jpeg')
  })

  it('fails typed when the JPEG re-render exits non-zero — a red store beats a 413', async () => {
    const { child } = fakeChild()
    const spawnFn = vi.fn((_bin: string, args: string[]) => {
      if (args.includes('-jpegopt')) {
        setTimeout(() => child.emit('close', 1), 0)
        return child
      }
      const prefix = args.at(-1)!
      void writeFile(`${prefix}-1.png`, Buffer.alloc(2048, 1)).then(() => child.emit('close', 0))
      return child
    }) as unknown as typeof spawn
    const exit = await Effect.runPromiseExit(
      Effect.tryPromise({
        try: () =>
          renderWithPdftoppm(loadFixturePdf(), {
            dpi: 72,
            spawnFn,
            reencodeThresholdBytes: 1024,
          }),
        catch: (cause) => cause as PdfRenderError,
      })
    )
    expect(exit._tag).toBe('Failure')
    const error = exitError(exit) as PdfRenderError
    expect(error.message).toContain('exited with code 1')
    expect(error.message).toContain('JPEG re-render of page 1')
  })

  it('fails typed when the re-render produces no JPEG — never a silent oversize PNG', async () => {
    const { spawnFn } = twoPhaseSpawn({ pngSizes: [2048], writeJpeg: () => Promise.resolve() })
    const exit = await Effect.runPromiseExit(
      Effect.tryPromise({
        try: () =>
          renderWithPdftoppm(loadFixturePdf(), {
            dpi: 72,
            spawnFn,
            reencodeThresholdBytes: 1024,
          }),
        catch: (cause) => cause as PdfRenderError,
      })
    )
    expect(exit._tag).toBe('Failure')
    const error = exitError(exit) as PdfRenderError
    expect(error.message).toContain('produced no JPEG re-render for page 1')
  })

  it('fails typed when the re-encoded JPEG still exceeds the backend upload cap', async () => {
    // A1 (thermos, PR #2): a crafted noisy page can stay under the 512 MB
    // output cap as PNG while its q85 JPEG passes the 10 MB ingest cap —
    // that page must fail here, typed, at render time (a store red at
    // render time beats a 413 red at upload time), so no page the renderer
    // returns can 413 the brochure PUT on size.
    const { spawnFn, spawns } = twoPhaseSpawn({
      pngSizes: [26_614_624],
      jpegSize: BROCHURE_UPLOAD_MAX_BYTES + 1,
    })
    const exit = await Effect.runPromiseExit(
      Effect.tryPromise({
        try: () => renderWithPdftoppm(loadFixturePdf(), { dpi: 150, spawnFn }),
        catch: (cause) => cause as PdfRenderError,
      })
    )
    expect(exit._tag).toBe('Failure')
    const error = exitError(exit) as PdfRenderError
    expect(error.message).toContain('still past')
    expect(error.message).toContain(`${BROCHURE_UPLOAD_MAX_BYTES}-byte brochure ingest cap`)
    expect(error.message).toContain('JPEG re-render of page 1')
    expect(spawns).toHaveLength(2) // the full render + the one re-render
  }, 30_000)
})
