// Port of haqita tests/scrapers/test_state_persistence.py — state
// round-trip, MD5 novelty, dedupe, filenames, size/dimension gates. The
// fs-back functions are Effects — driven through Effect.runPromise.

import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { describe, expect, it } from 'vite-plus/test'
import { Cause, Data, Effect, Exit } from 'effect'

import { tempStateDir } from '../support/temp-dir.js'
import { leafletJpeg } from '../support/phash-images.js'
import { FetchTransport } from '../../src/fetch/errors.js'
import { RUN_FILE_RE } from '../../src/publish/outbox.js'
import type { DownloadedImage } from '../../src/fetch/strategy.js'
import {
  classifyImages,
  filenameFromUrl,
  findPerceptualDuplicate,
  imageMimeType,
  isPaused,
  loadState,
  MAX_PROCESSED_HASHES,
  md5Hash,
  pruneImages,
  probeImageDimensions,
  rememberPerceptual,
  rememberProcessed,
  resetNoveltyState,
  saveState,
  StateIo,
  type ClassifiedImage,
  type ScraperState,
} from '../../src/fetch/state.js'

class Boom extends Data.TaggedError('Boom')<{ message: string }> {}

/** Minimal JPEG with an SOF0 frame carrying the given dimensions. */
function fakeJpeg(width: number, height: number, padding = 0): Uint8Array {
  const bytes = new Uint8Array(64 + padding)
  const view = new DataView(bytes.buffer)
  view.setUint16(0, 0xffd8) // SOI
  view.setUint8(2, 0xff)
  view.setUint8(3, 0xe0) // APP0 marker
  view.setUint16(4, 16) // APP0 segment length → next marker at offset 20
  view.setUint8(20, 0xff)
  view.setUint8(21, 0xc0) // SOF0
  view.setUint16(22, 17) // SOF length
  view.setUint8(24, 8) // precision
  view.setUint16(25, height)
  view.setUint16(27, width)
  bytes.fill(0xee, 29) // entropy-ish tail so the file passes size gates
  return bytes
}

function fakePng(width: number, height: number, padding = 0): Uint8Array {
  const bytes = new Uint8Array(32 + padding)
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const view = new DataView(bytes.buffer)
  view.setUint32(8, 13) // IHDR length
  bytes.set([0x49, 0x48, 0x44, 0x52], 12) // "IHDR"
  view.setUint32(16, width)
  view.setUint32(20, height)
  bytes.fill(0xbb, 24)
  return bytes
}

describe('state persistence', () => {
  it('loads empty state when no file exists', async () => {
    const dir = await tempStateDir('rumaq-scraper')
    const state = await Effect.runPromise(loadState(path.join(dir, 'state.json')))
    expect(state).toEqual({ lastRun: null, processed: [] })
  })

  it('saves and reloads state', async () => {
    const dir = await tempStateDir('rumaq-scraper')
    const stateFile = path.join(dir, 'state.json')
    await Effect.runPromise(
      saveState({ lastRun: '2026-05-14T12:00:00', processed: ['abc123'] }, stateFile)
    )
    const loaded = await Effect.runPromise(loadState(stateFile))
    expect(loaded.lastRun).toBe('2026-05-14T12:00:00')
    expect(loaded.processed).toEqual(['abc123'])
  })

  it('compacts legacy object entries to bare md5 hashes on load', async () => {
    const dir = await tempStateDir('rumaq-scraper')
    const stateFile = path.join(dir, 'state.json')
    await writeFile(
      stateFile,
      JSON.stringify({
        lastRun: '2026-05-14T12:00:00',
        processed: [
          'bare-hash',
          {
            filename: 'img1.jpg',
            md5: 'abc123',
            imageUrl: 'https://example.com/1.jpg',
            brochureUrl: 'https://example.com',
            downloadedAt: '2026-05-14T12:00:00',
          },
          { no_md5_here: true },
        ],
      }),
      'utf8'
    )
    const loaded = await Effect.runPromise(loadState(stateFile))
    expect(loaded.processed).toEqual(['bare-hash', 'abc123'])
  })

  it('bounds processed hashes with FIFO eviction beyond the retention cap', () => {
    const state = { lastRun: null as string | null, processed: [] as string[] }
    for (let i = 0; i < MAX_PROCESSED_HASHES + 10; i++) {
      rememberProcessed(state, `hash-${i}`)
    }
    expect(state.processed).toHaveLength(MAX_PROCESSED_HASHES)
    expect(state.processed[0]).toBe('hash-10') // oldest ten evicted
    expect(state.processed.at(-1)).toBe(`hash-${MAX_PROCESSED_HASHES + 9}`)
  })

  it('treats malformed JSON as a fresh start — never a dead nightly job', async () => {
    const dir = await tempStateDir('rumaq-scraper')
    const stateFile = path.join(dir, 'state.json')
    // E.g. a state.json truncated by a crash before saves became atomic:
    // rejecting here would exit-1 every timer tick until a human repairs
    // the file; a fresh start costs one re-download/OCR pass instead.
    await writeFile(stateFile, 'not valid json', 'utf8')
    await expect(Effect.runPromise(loadState(stateFile))).resolves.toEqual({
      lastRun: null,
      processed: [],
    })
  })
})

describe('md5Hash', () => {
  it('is deterministic and content-sensitive', () => {
    expect(md5Hash(new TextEncoder().encode('hello world'))).toBe(
      md5Hash(new TextEncoder().encode('hello world'))
    )
    expect(md5Hash(new TextEncoder().encode('hello world'))).not.toBe(
      md5Hash(new TextEncoder().encode('different content'))
    )
  })
})

describe('filenameFromUrl', () => {
  it('uses the URL basename', () => {
    const name = filenameFromUrl('http://example.com/promo.jpg')
    expect(name.startsWith('promo')).toBe(true)
    expect(name.endsWith('.jpg')).toBe(true)
  })

  it('embeds the md5 prefix', () => {
    const name = filenameFromUrl('http://example.com/promo.jpg', 'abcdef1234')
    expect(name).toContain('abcdef12')
  })

  it('falls back to a timestamped .jpg name', () => {
    expect(filenameFromUrl('http://example.com/promo').endsWith('.jpg')).toBe(true)
  })

  it('strips query params', () => {
    const name = filenameFromUrl('http://example.com/images/2026/05/promo-flyer-001.JPG?w=800')
    expect(name.toLowerCase().startsWith('promo-flyer-001')).toBe(true)
    expect(name.includes('?')).toBe(false)
  })

  // Local mirror of the Worker's FILENAME_PATTERN —
  // backend/src/lib/brochures.ts parseBrochureKey. The filename is a path
  // segment on BOTH the PUT and the public GET route, so the upload only
  // succeeds when the name already fits this charset (issue #17: a literal
  // `%20` rode the PUT's encodeURIComponent as `%2520` → 404).
  const WORKER_FILENAME_PATTERN = /^[A-Za-z0-9._()-]{1,200}$/

  it('decodes percent-escapes into the Worker charset (issue #17)', () => {
    const name = filenameFromUrl(
      'https://image.staticyogya.com/promo/Floor%20Display%2044_c3dd1ee5.jpg',
      '0123456789abcdef'
    )
    expect(name).toBe('Floor_Display_44_c3dd1ee5_01234567.jpg')
    expect(WORKER_FILENAME_PATTERN.test(name)).toBe(true)
  })

  it('keeps a malformed percent-escape instead of throwing', () => {
    const url = 'http://example.com/broken%2Zname.jpg'
    expect(() => filenameFromUrl(url)).not.toThrow()
    // The stray `%` (outside the Worker charset) becomes `_`; the rest rides.
    expect(filenameFromUrl(url)).toBe('broken_2Zname.jpg')
  })

  it('preserves parentheses across decode and sanitize', () => {
    expect(filenameFromUrl('http://example.com/HEMAT_E_20_(1)_DKI.jpg')).toBe(
      'HEMAT_E_20_(1)_DKI.jpg'
    )
    // Encoded ones decode into the preserved set too.
    expect(filenameFromUrl('http://example.com/HEMAT%20E%20%281%29_DKI.jpg')).toBe(
      'HEMAT_E_(1)_DKI.jpg'
    )
  })

  it('embeds the md5 prefix after sanitization', () => {
    const name = filenameFromUrl('http://example.com/Floor%20Display.jpg', 'abcdef1234')
    expect(name).toBe('Floor_Display_abcdef12.jpg')
  })

  it('never returns a dot-only name when no md5 prefix is composed (issue #15 F1)', () => {
    // The guarded decode turns `%2E` / `%2E%2E` into `.` / `..` — inside the
    // charset and containing a dot, so the extensionless fallback missed them.
    // The Worker rejects both names outright, so the scraper must never
    // produce one, prefix or not.
    expect(filenameFromUrl('%2E')).toMatch(/^promo_\d{14}\.jpg$/)
    expect(filenameFromUrl('%2E%2E')).toMatch(/^promo_\d{14}\.jpg$/)
    // With the production anchor the old output was `.._01234567` — a literal
    // `..` prefix that only the anchor's presence kept out of the Worker's
    // explicit rejection. Now every caller gets the fallback shape.
    expect(filenameFromUrl('%2E%2E', '0123456789abcdef')).toMatch(/^promo_\d{14}_01234567\.jpg$/)
  })

  it('caps an over-long stem at the Worker bound, keeping the anchor and the extension (issue #15 F3)', () => {
    // A 313-char basename used to sail through the sanitizer and 404 on the
    // PUT: the Worker's FILENAME_PATTERN bounds length as well as charset.
    const name = filenameFromUrl(
      'http://example.com/' + 'a'.repeat(300) + '.jpg',
      '0123456789abcdef'
    )
    expect(name.length).toBe(200)
    expect(WORKER_FILENAME_PATTERN.test(name)).toBe(true)
    expect(name.startsWith('a'.repeat(180))).toBe(true)
    // The content anchor survives the truncation — novelty safety intact.
    expect(name.endsWith('_01234567.jpg')).toBe(true)
  })

  it('caps a prefix-less stem at the bound too', () => {
    const name = filenameFromUrl('http://example.com/' + 'a'.repeat(300) + '.jpg')
    expect(name.length).toBe(200)
    expect(WORKER_FILENAME_PATTERN.test(name)).toBe(true)
  })

  it('falls back when what follows the last dot cannot be an extension', () => {
    // `promo.` + 300 chars: the "extension" alone is over the bound, so no
    // stem budget exists — the timestamped fallback is the bounded shape.
    const name = filenameFromUrl('http://example.com/promo.' + 'b'.repeat(300), '0123456789abcdef')
    expect(name).toMatch(/^promo_\d{14}_01234567\.jpg$/)
    expect(WORKER_FILENAME_PATTERN.test(name)).toBe(true)
  })

  it('is idempotent — sanitize(sanitize(x)) === sanitize(x)', () => {
    const once = filenameFromUrl('https://cdn.example.com/Floor%20Display%2044.jpg')
    const twice = filenameFromUrl(once)
    expect(twice).toBe(once)
    expect(WORKER_FILENAME_PATTERN.test(once)).toBe(true)
  })
})

describe('probeImageDimensions', () => {
  it('reads JPEG SOF dimensions', () => {
    expect(probeImageDimensions(fakeJpeg(640, 480))).toEqual({ width: 640, height: 480 })
  })

  it('reads PNG IHDR dimensions', () => {
    expect(probeImageDimensions(fakePng(800, 600))).toEqual({ width: 800, height: 600 })
  })

  it('returns null for unknown formats', () => {
    expect(probeImageDimensions(new TextEncoder().encode('not an image'))).toBeNull()
  })
})

describe('imageMimeType', () => {
  it('magic bytes win over a lying header for the sniffable pair', () => {
    expect(
      imageMimeType({
        contentTypeHeader: 'image/webp; charset=binary',
        bytes: fakePng(10, 10),
        url: 'https://example.com/a.jpg',
      })
    ).toBe('image/png')
  })

  it('sniffs PNG magic when the header is generic octet-stream', () => {
    expect(
      imageMimeType({
        contentTypeHeader: 'application/octet-stream',
        bytes: fakePng(10, 10),
      })
    ).toBe('image/png')
  })

  it('sniffs JPEG magic when the header is missing', () => {
    expect(imageMimeType({ contentTypeHeader: null, bytes: fakeJpeg(10, 10) })).toBe('image/jpeg')
  })

  it('trusts a supported header type when the magic bytes say nothing', () => {
    expect(
      imageMimeType({
        contentTypeHeader: 'image/webp; charset=binary',
        bytes: new Uint8Array(8),
      })
    ).toBe('image/webp')
  })

  it('clamps header subtypes Gemini rejects (gif/svg/avif) to the jpeg fallback', () => {
    expect(imageMimeType({ contentTypeHeader: 'image/gif', bytes: new Uint8Array(8) })).toBe(
      'image/jpeg'
    )
    expect(imageMimeType({ contentTypeHeader: 'image/svg+xml', bytes: new Uint8Array(8) })).toBe(
      'image/jpeg'
    )
  })

  it('falls back to the URL extension when header and magic bytes say nothing', () => {
    expect(
      imageMimeType({ bytes: new Uint8Array(8), url: 'https://example.com/pages/001.PNG?w=800' })
    ).toBe('image/png')
    expect(
      imageMimeType({ bytes: new Uint8Array(8), url: 'https://example.com/pages/001.heic' })
    ).toBe('image/heic')
    // gif is not a type Gemini accepts — the extension guess is clamped too
    expect(
      imageMimeType({ bytes: new Uint8Array(8), url: 'https://example.com/pages/001.gif' })
    ).toBe('image/jpeg')
  })

  it('defaults to jpeg when nothing identifies the bytes', () => {
    expect(imageMimeType({ bytes: new Uint8Array(8) })).toBe('image/jpeg')
  })
})

describe('classifyImages', () => {
  async function setup() {
    const imagesDir = await tempStateDir('rumaq-scraper')
    const big = fakeJpeg(640, 480, 60 * 1024) // passes size + dimension gates
    const fetcher = {
      fetchBytes: (url: string) => {
        if (url.includes('small-file'))
          return Effect.succeed({ bytes: new Uint8Array(100), contentType: 'image/jpeg' })
        if (url.includes('small-dim'))
          return Effect.succeed({ bytes: fakeJpeg(100, 100, 60 * 1024), contentType: 'image/jpeg' })
        if (url.includes('broken'))
          return Effect.fail(
            new FetchTransport({ url, cause: new Boom({ message: 'boom' }), message: 'boom' })
          )
        return Effect.succeed({ bytes: big, contentType: 'image/jpeg' })
      },
    }
    return { imagesDir, fetcher, big }
  }

  const opts = { minImageSizeKb: 50, minDimensionPx: 300 }

  it('classifies new vs existing by MD5 and skips rejects', async () => {
    const { imagesDir, fetcher, big } = await setup()
    const state = { lastRun: null, processed: [md5Hash(big)] }
    const result = await Effect.runPromise(
      classifyImages(
        [
          { imageUrl: 'https://example.com/new.jpg', brochureUrl: 'https://example.com/katalog' },
          {
            imageUrl: 'https://example.com/same-a.jpg',
            brochureUrl: 'https://example.com/katalog',
          },
          {
            imageUrl: 'https://example.com/same-b.jpg',
            brochureUrl: 'https://example.com/katalog',
          },
          {
            imageUrl: 'https://example.com/small-file.jpg',
            brochureUrl: 'https://example.com/katalog',
          },
          {
            imageUrl: 'https://example.com/small-dim.jpg',
            brochureUrl: 'https://example.com/katalog',
          },
          {
            imageUrl: 'https://example.com/broken.jpg',
            brochureUrl: 'https://example.com/katalog',
          },
        ],
        state,
        { ...opts, imagesDir, fetcher }
      )
    )

    expect(result.existingImages).toHaveLength(1) // MD5 already known
    expect(result.skipped).toEqual([
      { imageUrl: 'https://example.com/same-a.jpg', reason: 'duplicate_content' },
      { imageUrl: 'https://example.com/same-b.jpg', reason: 'duplicate_content' },
      {
        imageUrl: 'https://example.com/small-file.jpg',
        reason: expect.stringContaining('too_small_file'),
      },
      {
        imageUrl: 'https://example.com/small-dim.jpg',
        reason: expect.stringContaining('too_small_image'),
      },
      {
        imageUrl: 'https://example.com/broken.jpg',
        reason: expect.stringContaining('download_failed'),
      },
    ])
    // "new.jpg" fetched the same bytes as the known image → existing, not new.
    expect(result.newImages).toHaveLength(0)
  })

  it('marks unseen content as new and writes files', async () => {
    const { imagesDir } = await setup()
    const alt = fakeJpeg(1024, 768, 70 * 1024)
    const fetcherAlt = {
      fetchBytes: () => Effect.succeed({ bytes: alt, contentType: 'image/jpeg' }),
    }
    const result = await Effect.runPromise(
      classifyImages(
        [{ imageUrl: 'https://example.com/alt.jpg', brochureUrl: 'https://example.com/katalog' }],
        { lastRun: null, processed: [] },
        { ...opts, imagesDir, fetcher: fetcherAlt }
      )
    )
    expect(result.newImages).toHaveLength(1)
    const entry = result.newImages[0]!
    expect(entry.filename).toContain('alt_')
    const written = await readFile(entry.filePath)
    expect(md5Hash(new Uint8Array(written))).toBe(entry.md5)
    expect(entry.brochureUrl).toBe('https://example.com/katalog')
  })

  it('carries the derived content type on new images (PNG must not be declared jpeg)', async () => {
    const imagesDir = await tempStateDir('rumaq-scraper')
    const png = fakePng(800, 600, 60 * 1024)
    const fetcherPng = {
      fetchBytes: () => Effect.succeed({ bytes: png, contentType: 'application/octet-stream' }),
    }
    const result = await Effect.runPromise(
      classifyImages(
        [{ imageUrl: 'https://example.com/page-001.png', brochureUrl: 'https://example.com/k' }],
        { lastRun: null, processed: [] },
        { ...opts, imagesDir, fetcher: fetcherPng }
      )
    )
    expect(result.newImages).toHaveLength(1)
    expect(result.newImages[0]!.contentType).toBe('image/png') // magic-byte sniff
  })

  it('does not re-write already-processed images to disk', async () => {
    const { imagesDir, fetcher, big } = await setup()
    const result = await Effect.runPromise(
      classifyImages(
        [{ imageUrl: 'https://example.com/known.jpg', brochureUrl: 'https://example.com/katalog' }],
        { lastRun: null, processed: [md5Hash(big)] },
        { ...opts, imagesDir, fetcher }
      )
    )
    expect(result.existingImages).toHaveLength(1)
    expect(result.newImages).toHaveLength(0)
    // Classified as existing, but nothing was written — the disk copy from
    // the original run stays the only one.
    expect(await readdir(imagesDir)).toEqual([])
  })

  it('classifies same-URL-different-bytes as NEW — the Hypermart in-place refresh (issue #322)', async () => {
    // Hypermart's weekly koran refreshes JAWA-N.jpg in place under the same
    // URL (last-modified moves, cache-control max-age=604800). Novelty keys
    // on the content MD5 — the URL only names the file — so the same URL
    // with new bytes must classify NEW, and the second sighting of the new
    // bytes must classify existing. URL-keyed dedup would serve the previous
    // week's page for up to 7 days (322-design-arch §3; pinned, not built).
    const imagesDir = await tempStateDir('rumaq-scraper')
    const weekly = fakeJpeg(800, 1000, 60 * 1024)
    const refreshed = fakeJpeg(800, 1000, 61 * 1024)
    let payload = weekly
    const fetcher = {
      fetchBytes: () => Effect.succeed({ bytes: payload, contentType: 'image/jpeg' } as const),
    }
    const state = { lastRun: null as string | null, processed: [] as string[] }
    const page = {
      imageUrl: 'https://www.hypermart.co.id/wp-content/uploads/2026/10/JAWA-1.jpg',
      brochureUrl: 'https://www.hypermart.co.id/promo-koran/',
    }

    // Week 1: unseen bytes → NEW.
    const first = await Effect.runPromise(
      classifyImages([page], state, { ...opts, imagesDir, fetcher })
    )
    expect(first.newImages).toHaveLength(1)
    expect(first.newImages[0]!.md5).toBe(md5Hash(weekly))

    // Week 2: same URL, new bytes → NEW again, under a fresh md5-suffixed
    // filename so last week's disk copy never collides or overwrites.
    state.processed.push(md5Hash(weekly)) // what rememberProcessed would do
    payload = refreshed
    const second = await Effect.runPromise(
      classifyImages([page], state, { ...opts, imagesDir, fetcher })
    )
    expect(second.newImages).toHaveLength(1)
    expect(second.newImages[0]!.md5).toBe(md5Hash(refreshed))
    expect(second.newImages[0]!.filename).not.toBe(first.newImages[0]!.filename)
    expect(second.existingImages).toHaveLength(0)

    // Week 3: same URL, unchanged bytes → existing (no re-OCR, no re-publish).
    state.processed.push(md5Hash(refreshed))
    const third = await Effect.runPromise(
      classifyImages([page], state, { ...opts, imagesDir, fetcher })
    )
    expect(third.existingImages).toHaveLength(1)
    expect(third.newImages).toHaveLength(0)
  })

  it('classifies pre-fetched page bytes without downloading — the Indomaret render path (issue #322)', async () => {
    // Indomaret's plugin yields rendered PNG bytes directly (pdfUrl →
    // fetchDocument → pdftoppm); classifyImages must consume them in place —
    // no fetchBytes (an image-gated download of the PDF URL would fail
    // NonImageContent), novelty keyed on the rendered bytes, filename from
    // page.filename with the md5 prefix, content type sniffed to image/png.
    const imagesDir = await tempStateDir('rumaq-scraper')
    const rendered = fakePng(1240, 1754, 60 * 1024)
    let downloads = 0
    const fetcher = {
      fetchBytes: () => {
        downloads++
        return Effect.succeed({ bytes: new Uint8Array(0), contentType: null } as const)
      },
    }
    const state = { lastRun: null as string | null, processed: [] as string[] }
    const page = {
      imageUrl: 'https://www.indomaret.co.id/wp-content/uploads/PalingMurah-29Okt.pdf',
      brochureUrl: 'https://www.indomaret.co.id/paling-murah/',
      bytes: rendered,
      filename: 'PalingMurah-29Okt-page-01.png',
    }

    const result = await Effect.runPromise(
      classifyImages([page], state, { ...opts, imagesDir, fetcher })
    )
    expect(downloads).toBe(0)
    expect(result.newImages).toHaveLength(1)
    const entry = result.newImages[0]!
    expect(entry.md5).toBe(md5Hash(rendered))
    expect(entry.filename).toBe(
      'PalingMurah-29Okt-page-01_' + md5Hash(rendered).slice(0, 8) + '.png'
    )
    expect(entry.contentType).toBe('image/png')
    expect(entry.brochureUrl).toBe('https://www.indomaret.co.id/paling-murah/')
    // The bytes were written to disk under the rendered filename — the OCR
    // stage re-reads them from there, unchanged.
    const onDisk = new Uint8Array(await readFile(path.join(imagesDir, entry.filename)))
    expect(md5Hash(onDisk)).toBe(md5Hash(rendered))

    // Second sighting of the same rendered bytes (poppler determinism) →
    // existing, still without touching the fetcher.
    state.processed.push(md5Hash(rendered))
    const second = await Effect.runPromise(
      classifyImages([page], state, { ...opts, imagesDir, fetcher })
    )
    expect(second.existingImages).toHaveLength(1)
    expect(second.newImages).toHaveLength(0)
    expect(downloads).toBe(0)
  })

  it('keeps a JPEG re-encoded page consistent: .jpg filename and image/jpeg contentType', async () => {
    // RumaQ-pipeline issue #1: an oversize page re-rendered as JPEG arrives
    // with a .jpg filename (the plugin names from the renderer's declared
    // format) and JPEG magic bytes. The upload target's contentType is
    // sniffed from the bytes, so filename extension and contentType must
    // agree — the stored object is served and re-PUT under one truth.
    const imagesDir = await tempStateDir('rumaq-scraper')
    const renderedJpeg = fakeJpeg(1240, 1754, 60 * 1024)
    const fetcher = {
      fetchBytes: () => Effect.succeed({ bytes: new Uint8Array(0), contentType: null } as const),
    }
    const state = { lastRun: null as string | null, processed: [] as string[] }
    const page = {
      imageUrl: 'https://www.indomaret.co.id/wp-content/uploads/PBI-29-OKT-11-NOV-2026.pdf',
      brochureUrl: 'https://www.indomaret.co.id/pbi-29-okt-11-nov-2026/',
      bytes: renderedJpeg,
      filename: 'PBI-29-OKT-11-NOV-2026-page-01.jpg',
    }

    const result = await Effect.runPromise(
      classifyImages([page], state, { ...opts, imagesDir, fetcher })
    )
    expect(result.newImages).toHaveLength(1)
    const entry = result.newImages[0]!
    // Extension survives the md5 prefix and the contentType follows the
    // magic bytes — exactly the pair the PUT must declare.
    expect(entry.filename).toBe(
      'PBI-29-OKT-11-NOV-2026-page-01_' + md5Hash(renderedJpeg).slice(0, 8) + '.jpg'
    )
    expect(entry.contentType).toBe('image/jpeg')
  })

  it('names an md5-suffixed file from page.filename so same-basename renders never collide', async () => {
    // Week 2 refresh: same PDF URL, re-rendered bytes — the new md5 prefix
    // lands the file under a fresh name, last week's copy intact.
    const imagesDir = await tempStateDir('rumaq-scraper')
    const fetcher = {
      fetchBytes: () => Effect.succeed({ bytes: new Uint8Array(0), contentType: null } as const),
    }
    const state = { lastRun: null as string | null, processed: [] as string[] }
    const page = (bytes: Uint8Array) => ({
      imageUrl: 'https://www.indomaret.co.id/wp-content/uploads/P4H-29Okt.pdf',
      brochureUrl: 'https://www.indomaret.co.id/p4h/',
      bytes,
      filename: 'P4H-29Okt-page-01.png',
    })
    const week1 = fakePng(1240, 1754, 60 * 1024)
    const week2 = fakePng(1240, 1754, 61 * 1024)

    const first = await Effect.runPromise(
      classifyImages([page(week1)], state, { ...opts, imagesDir, fetcher })
    )
    state.processed.push(md5Hash(week1))
    const second = await Effect.runPromise(
      classifyImages([page(week2)], state, { ...opts, imagesDir, fetcher })
    )
    expect(first.newImages[0]!.filename).not.toBe(second.newImages[0]!.filename)
    expect(second.newImages[0]!.md5).toBe(md5Hash(week2))
  })
})

describe('pruneImages', () => {
  async function seed(root: string) {
    for (const dir of ['20260101', '20261024', 'not-a-date']) {
      await mkdir(path.join(root, dir), { recursive: true })
      await writeFile(path.join(root, dir, 'img.jpg'), 'x')
    }
    await writeFile(path.join(root, 'loose-file.jpg'), 'x')
  }

  it('removes date dirs older than the retention window and keeps the rest', async () => {
    const root = await tempStateDir('rumaq-scraper')
    await seed(root)
    // 20261024 is exactly 7 days old here — kept (pruned only when older).
    const pruned = await Effect.runPromise(
      pruneImages(root, { now: new Date('2026-10-31T00:00:00Z') })
    )
    expect(pruned).toEqual(['20260101'])
    await expect(stat(path.join(root, '20260101'))).rejects.toThrow()
    // Recent dir, non-date entries, and loose files are untouched.
    expect((await stat(path.join(root, '20261024'))).isDirectory()).toBe(true)
    expect(await readdir(path.join(root, 'not-a-date'))).toEqual(['img.jpg'])
    expect(await readdir(root)).toContain('loose-file.jpg')
  })

  it('honors a custom maxAgeDays', async () => {
    const root = await tempStateDir('rumaq-scraper')
    await seed(root)
    const pruned = await Effect.runPromise(
      pruneImages(root, { now: new Date('2026-11-01T00:00:00Z'), maxAgeDays: 3 })
    )
    expect(pruned).toEqual(['20260101', '20261024'])
    expect(await readdir(root)).toEqual(['loose-file.jpg', 'not-a-date'])
  })

  it('returns [] when the images root does not exist', async () => {
    const pruned = await Effect.runPromise(
      pruneImages(path.join(await tempStateDir('rumaq-scraper'), 'nope', 'images'), {
        now: new Date('2026-11-01T00:00:00Z'),
      })
    )
    expect(pruned).toEqual([])
  })
})

describe('perceptual novelty fallback (F8)', () => {
  // Real decodable pages: the fake JPEGs above only carry SOF headers, so
  // every fixture in this block is a deterministic leaflet-shaped JPEG from
  // the shared generator — the same encoders the pipeline decodes with.
  const page = { seed: 42, quality: 90 as const }
  const opts = { minImageSizeKb: 50, minDimensionPx: 300 }

  function fetcherFor(bytes: Uint8Array): {
    fetchBytes: (url: string) => Effect.Effect<DownloadedImage>
  } {
    return { fetchBytes: () => Effect.succeed({ bytes, contentType: 'image/jpeg' }) }
  }

  /**
   * Simulate a completed run-1 processing: the image was OCR'd and uploaded,
   * so the md5 AND the perceptual hash are remembered (the checkpoint the
   * pipeline performs after a successful OCR — rememberProcessed +
   * rememberPerceptual). The at-least-once ordering matters: a hash recorded
   * BEFORE the OCR outcome would mask a failed image's retry, which is why
   * classifyImages attaches the hash and the pipeline records it.
   */
  function processImage(state: ScraperState, image: ClassifiedImage, at: string): void {
    rememberProcessed(state, image.md5)
    if (image.phash && image.dimensions) {
      rememberPerceptual(state, {
        md5: image.md5,
        phash: image.phash,
        width: image.dimensions.width,
        height: image.dimensions.height,
        at,
      })
    }
  }

  it('skips a re-encoded same-picture download as perceptual_duplication', async () => {
    const imagesDir = await tempStateDir('rumaq-scraper')
    const original = leafletJpeg(page)
    const reencoded = leafletJpeg({ seed: 42, quality: 60 })
    expect(md5Hash(original)).not.toBe(md5Hash(reencoded)) // the F8 premise

    const state: ScraperState = { lastRun: null, processed: [] }
    const first = await Effect.runPromise(
      classifyImages(
        [{ imageUrl: 'https://example.com/JAWA-1.jpg', brochureUrl: 'https://example.com/k' }],
        state,
        {
          ...opts,
          imagesDir,
          fetcher: fetcherFor(original),
        }
      )
    )
    expect(first.newImages).toHaveLength(1)
    // The hash was computed at download/persist time and rides the entry.
    expect(first.newImages[0]!.phash).not.toBeUndefined()
    expect(first.newImages[0]!.dimensions).toEqual({ width: 1080, height: 1527 })
    // Yesterday: the recorded `at` must be inside the window relative to
    // the classify-time clock (classifyImages uses the wall clock, so the
    // fixture dates are relative to real now).
    processImage(
      state,
      first.newImages[0]!,
      new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()
    )

    // Run 2, next day: the store re-served the same picture re-encoded.
    const second = await Effect.runPromise(
      classifyImages(
        [{ imageUrl: 'https://example.com/JAWA-1.jpg', brochureUrl: 'https://example.com/k' }],
        state,
        {
          ...opts,
          imagesDir: await tempStateDir('rumaq-scraper'),
          fetcher: fetcherFor(reencoded),
        }
      )
    )
    expect(second.newImages).toHaveLength(0)
    expect(second.existingImages).toHaveLength(0) // NOT an md5 match
    expect(second.skipped).toHaveLength(1)
    const reason = second.skipped[0]!.reason
    expect(reason).toContain('perceptual_duplication')
    // Both hashes recorded — QA can audit the skip from the reason alone.
    expect(reason).toContain(first.newImages[0]!.phash!)
    expect(reason).toContain(second.skipped[0]!.reason.match(/new phash (\S+)/)?.[1] ?? '')
    expect(reason).toContain(first.newImages[0]!.md5)
  })

  it('processes a genuinely different page — same template, different content', async () => {
    const imagesDir = await tempStateDir('rumaq-scraper')
    const original = leafletJpeg(page)
    const otherPage = leafletJpeg({ seed: 42, quality: 90, tweakTiles: 4 })
    expect(md5Hash(original)).not.toBe(md5Hash(otherPage))

    const state: ScraperState = { lastRun: null, processed: [] }
    const first = await Effect.runPromise(
      classifyImages(
        [{ imageUrl: 'https://example.com/JAWA-1.jpg', brochureUrl: 'https://example.com/k' }],
        state,
        {
          ...opts,
          imagesDir,
          fetcher: fetcherFor(original),
        }
      )
    )
    processImage(state, first.newImages[0]!, '2026-11-12T00:00:00.000Z')

    const second = await Effect.runPromise(
      classifyImages(
        [{ imageUrl: 'https://example.com/JAWA-2.jpg', brochureUrl: 'https://example.com/k' }],
        state,
        {
          ...opts,
          imagesDir,
          fetcher: fetcherFor(otherPage),
        }
      )
    )
    // A different leaflet page is processed, never skipped.
    expect(second.newImages).toHaveLength(1)
    expect(second.skipped).toHaveLength(0)
  })

  it('does not look past the window: a page re-encountered 8 days later is processed', async () => {
    const imagesDir = await tempStateDir('rumaq-scraper')
    const original = leafletJpeg(page)
    const reencoded = leafletJpeg({ seed: 42, quality: 60 })
    const state: ScraperState = { lastRun: null, processed: [] }
    const first = await Effect.runPromise(
      classifyImages(
        [{ imageUrl: 'https://example.com/JAWA-1.jpg', brochureUrl: 'https://example.com/k' }],
        state,
        {
          ...opts,
          imagesDir,
          fetcher: fetcherFor(original),
        }
      )
    )
    // Processed 8 days ago — outside the window relative to the classify
    // clock (which is the wall clock here), so the lookup cannot see it.
    processImage(
      state,
      first.newImages[0]!,
      new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString()
    )

    const second = await Effect.runPromise(
      classifyImages(
        [{ imageUrl: 'https://example.com/JAWA-1.jpg', brochureUrl: 'https://example.com/k' }],
        state,
        {
          ...opts,
          imagesDir,
          fetcher: fetcherFor(reencoded),
          log: () => {},
        }
      )
    )
    expect(second.newImages).toHaveLength(1)
  })

  it('never compares across shapes: a same-hash hash on a different aspect ratio cannot skip', () => {
    const state: ScraperState = {
      lastRun: null,
      processed: [],
      perceptual: [
        {
          md5: 'stored',
          phash: 'a'.repeat(64),
          width: 1080,
          height: 1527,
          at: '2026-11-12T00:00:00.000Z',
        },
      ],
    }
    // Same 64-char hash, but a wide banner shape — the shape bound refuses
    // the comparison even though every bit matches.
    expect(
      findPerceptualDuplicate(
        state,
        'a'.repeat(64),
        { width: 1600, height: 400 },
        '2026-11-13T00:00:00.000Z'
      )
    ).toBeNull()
    // Same shape, distance 0 → the duplicate.
    expect(
      findPerceptualDuplicate(
        state,
        'a'.repeat(64),
        { width: 1080, height: 1527 },
        '2026-11-13T00:00:00.000Z'
      )?.entry.md5
    ).toBe('stored')
  })

  it('refuses distances above the Hamming bound and unequal hash lengths', () => {
    const state: ScraperState = {
      lastRun: null,
      processed: [],
      perceptual: [
        {
          md5: 'stored',
          phash: 'a'.repeat(64),
          width: 1080,
          height: 1527,
          at: '2026-11-12T00:00:00.000Z',
        },
      ],
    }
    const far = state.perceptual![0]!.phash.slice(0, -4) + 'ffff' // 16 bits away
    expect(
      findPerceptualDuplicate(state, far, { width: 1080, height: 1527 }, '2026-11-13T00:00:00.000Z')
    ).toBeNull()
    expect(
      findPerceptualDuplicate(
        state,
        'a'.repeat(16), // wrong vocabulary entirely
        { width: 1080, height: 1527 },
        '2026-11-13T00:00:00.000Z'
      )
    ).toBeNull()
  })

  it('an undecodable image records no hash and is never blocked by one', async () => {
    const imagesDir = await tempStateDir('rumaq-scraper')
    const state: ScraperState = {
      lastRun: null,
      processed: [],
      perceptual: [
        {
          md5: 'stored',
          phash: 'a'.repeat(64),
          width: 1080,
          height: 1527,
          at: '2026-11-12T00:00:00.000Z',
        },
      ],
    }
    // A fake JPEG (SOF header only) decodes for the dimension probe but not
    // for the perceptual hash: no phash on the entry, and processing happens.
    const result = await Effect.runPromise(
      classifyImages(
        [{ imageUrl: 'https://example.com/fake.jpg', brochureUrl: 'https://example.com/k' }],
        state,
        {
          ...opts,
          imagesDir,
          fetcher: fetcherFor(fakeJpeg(640, 480, 60 * 1024)),
        }
      )
    )
    expect(result.newImages).toHaveLength(1)
    expect(result.newImages[0]!.phash).toBeUndefined()
    expect(result.skipped).toHaveLength(0)
  })

  it('a perceptual skip is not remembered — the next run re-judges, never masks', async () => {
    const imagesDir = await tempStateDir('rumaq-scraper')
    const original = leafletJpeg(page)
    const reencoded = leafletJpeg({ seed: 42, quality: 60 })
    const state: ScraperState = { lastRun: null, processed: [] }
    const first = await Effect.runPromise(
      classifyImages(
        [{ imageUrl: 'https://example.com/JAWA-1.jpg', brochureUrl: 'https://example.com/k' }],
        state,
        {
          ...opts,
          imagesDir,
          fetcher: fetcherFor(original),
        }
      )
    )
    processImage(state, first.newImages[0]!, '2026-11-12T00:00:00.000Z')
    const before = state.processed.length

    await Effect.runPromise(
      classifyImages(
        [{ imageUrl: 'https://example.com/JAWA-1.jpg', brochureUrl: 'https://example.com/k' }],
        state,
        {
          ...opts,
          imagesDir: await tempStateDir('rumaq-scraper'),
          fetcher: fetcherFor(reencoded),
        }
      )
    )
    // `processed` grew by exactly the ORIGINAL image's md5 — the skipped
    // duplicate never entered the novelty state, so the skip reason stays
    // visible every run and no unprocessed content is ever masked.
    expect(state.processed).toHaveLength(before)
    expect(state.processed).not.toContain(md5Hash(reencoded))
  })

  it('loads a legacy state without the perceptual field unchanged', async () => {
    const dir = await tempStateDir('rumaq-scraper')
    const stateFile = path.join(dir, 'state.json')
    await writeFile(
      stateFile,
      JSON.stringify({ lastRun: '2026-05-14T12:00:00', processed: ['abc123'] }),
      'utf8'
    )
    const loaded = await Effect.runPromise(loadState(stateFile))
    expect(loaded).toEqual({ lastRun: '2026-05-14T12:00:00', processed: ['abc123'] })
    expect(loaded.perceptual).toBeUndefined()
  })

  it('drops junk perceptual entries on load instead of crashing', async () => {
    const dir = await tempStateDir('rumaq-scraper')
    const stateFile = path.join(dir, 'state.json')
    await writeFile(
      stateFile,
      JSON.stringify({
        lastRun: null,
        processed: ['abc123'],
        perceptual: [
          {
            md5: 'ok1',
            phash: 'a'.repeat(64),
            width: 10,
            height: 20,
            at: '2026-11-01T00:00:00.000Z',
          },
          { md5: 42, phash: 'zzz' },
          null,
          { md5: 'ok2', phash: 'b'.repeat(64), width: 30, height: 40, at: 'not-a-date' },
          {
            md5: 'ok3',
            phash: 'c'.repeat(64),
            width: 30,
            height: 40,
            at: '2026-11-02T00:00:00.000Z',
          },
        ],
      }),
      'utf8'
    )
    const loaded = await Effect.runPromise(loadState(stateFile))
    // 'ok2' carries an unparseable date, so it is junk too.
    expect(loaded.perceptual).toEqual([
      { md5: 'ok1', phash: 'a'.repeat(64), width: 10, height: 20, at: '2026-11-01T00:00:00.000Z' },
      { md5: 'ok3', phash: 'c'.repeat(64), width: 30, height: 40, at: '2026-11-02T00:00:00.000Z' },
    ])
  })

  it('round-trips perceptual entries through saveState', async () => {
    const dir = await tempStateDir('rumaq-scraper')
    const stateFile = path.join(dir, 'state.json')
    const state: ScraperState = { lastRun: null, processed: ['abc123'] }
    rememberPerceptual(state, {
      md5: 'img1',
      phash: 'a'.repeat(64),
      width: 1080,
      height: 1527,
      at: '2026-11-12T00:00:00.000Z',
    })
    await Effect.runPromise(saveState(state, stateFile))
    const loaded = await Effect.runPromise(loadState(stateFile))
    expect(loaded.perceptual).toEqual(state.perceptual)
  })

  it('prunes perceptual entries outside the window on remember', () => {
    const state: ScraperState = { lastRun: null, processed: [] }
    rememberPerceptual(state, {
      md5: 'old',
      phash: 'a'.repeat(64),
      width: 100,
      height: 100,
      at: '2026-11-01T00:00:00.000Z',
    })
    rememberPerceptual(state, {
      md5: 'fresh',
      phash: 'b'.repeat(64),
      width: 100,
      height: 100,
      at: '2026-11-12T00:00:00.000Z',
    })
    // 2026-11-01 is 11 days before the new entry's day — outside the window.
    expect(state.perceptual!.map((entry) => entry.md5)).toEqual(['fresh'])
  })
})

// Issue #219 (fill-phase toolkit): the run pause flag and the re-ingest
// novelty reset — the two state-dir seams both run entries consume.

describe('isPaused', () => {
  it('is true when <stateDir>/PAUSED exists (file or directory)', async () => {
    const root = await tempStateDir('rumaq-scraper')
    expect(await Effect.runPromise(isPaused(root))).toBe(false)
    await writeFile(path.join(root, 'PAUSED'), '')
    expect(await Effect.runPromise(isPaused(root))).toBe(true)
    // A stray directory pauses too: misdetecting "running" would scrape a
    // box someone tried to stop (see isPaused's doc).
    await rm(path.join(root, 'PAUSED'))
    await mkdir(path.join(root, 'PAUSED'))
    expect(await Effect.runPromise(isPaused(root))).toBe(true)
  })

  it('reads "not paused" — never fails — on an unreadable state dir', async () => {
    // A regular file in place of the state dir: stat(<file>/PAUSED) is
    // ENOTDIR, and the seam must collapse every IO error into false.
    const root = await tempStateDir('rumaq-scraper')
    const notADir = path.join(root, 'state-file')
    await writeFile(notADir, 'x')
    expect(await Effect.runPromise(isPaused(notADir))).toBe(false)
  })
})

describe('resetNoveltyState (issue #219)', () => {
  /** Two-store fixture: `a/` carries every novelty entry, `b/` a subset. */
  async function seedTwoStores(root: string) {
    for (const slug of ['a', 'b']) {
      await mkdir(path.join(root, slug, 'images', '20261125'), { recursive: true })
      await writeFile(path.join(root, slug, 'state.json'), `{"slug":"${slug}"}\n`)
      await writeFile(path.join(root, slug, 'images', '20261125', 'p.jpg'), 'bytes')
    }
    await writeFile(path.join(root, 'a', 'x-state.json'), '{"watermark":"1"}\n')
    await writeFile(path.join(root, 'a', 'store-state.json'), '{"editions":{}}\n')
    return {
      bState: path.join(root, 'b', 'state.json'),
      bImage: path.join(root, 'b', 'images', '20261125', 'p.jpg'),
    }
  }

  it('purges exactly the named store — the sibling store is byte-identical', async () => {
    const root = await tempStateDir('rumaq-scraper')
    const { bState, bImage } = await seedTwoStores(root)
    const bStateBefore = await readFile(bState, 'utf8')

    const reset = await Effect.runPromise(resetNoveltyState(path.join(root, 'a')))

    expect([...reset.removed].sort()).toEqual([
      'images',
      'state.json',
      'store-state.json',
      'x-state.json',
    ])
    for (const gone of [
      'state.json',
      'x-state.json',
      'store-state.json',
      'images/20261125/p.jpg',
    ]) {
      await expect(stat(path.join(root, 'a', ...gone.split('/')))).rejects.toThrow()
    }
    // The sibling's whole tree survives, bytes untouched.
    expect(await readFile(bState, 'utf8')).toBe(bStateBefore)
    expect(await readFile(bImage, 'utf8')).toBe('bytes')
    expect(await readdir(path.join(root, 'b', 'images'))).toEqual(['20261125'])
  })

  // The purge's central safety property: the store's outbox — run-*.jsonl,
  // paid OCR's at-least-once publish state — and every unrelated sibling file
  // survive the reset untouched. Only the novelty entries go. The filename is
  // composed with the REAL convention (run-<scrapedAt [:.]→->.jsonl) and
  // validated against outbox.ts's RUN_FILE_RE, so this pin tracks the
  // convention through renames instead of re-typing a pattern that can drift.
  it('spares the outbox and unrelated files — only novelty entries go', async () => {
    const root = await tempStateDir('rumaq-scraper')
    const storeDir = path.join(root, 'superindo')
    await mkdir(storeDir, { recursive: true })
    await writeFile(path.join(storeDir, 'state.json'), '{"processed":["seen"]}\n')
    const scrapedAt = '2026-11-25T00:00:00.000Z'
    const outboxName = `run-${scrapedAt.replace(/[:.]/g, '-')}.jsonl`
    expect(RUN_FILE_RE.test(outboxName)).toBe(true)
    const outboxBody = '{"image":"PAID-OCR-1","items":[]}\n'
    await writeFile(path.join(storeDir, outboxName), outboxBody)
    const siblingBody = 'unrelated state, keep me\n'
    await writeFile(path.join(storeDir, 'notes.txt'), siblingBody)

    const reset = await Effect.runPromise(resetNoveltyState(storeDir))

    expect(reset.removed).toEqual(['state.json'])
    await expect(stat(path.join(storeDir, 'state.json'))).rejects.toThrow()
    // The outbox (the whole point) and the sibling survive byte-identical.
    expect(await readFile(path.join(storeDir, outboxName), 'utf8')).toBe(outboxBody)
    expect(await readFile(path.join(storeDir, 'notes.txt'), 'utf8')).toBe(siblingBody)
  })

  it('removes only what is present (partial fixture, fresh store)', async () => {
    const root = await tempStateDir('rumaq-scraper')
    await mkdir(path.join(root, 'partial'))
    await writeFile(path.join(root, 'partial', 'state.json'), '{}\n')
    const reset = await Effect.runPromise(resetNoveltyState(path.join(root, 'partial')))
    expect(reset.removed).toEqual(['state.json'])

    // A store dir that does not exist at all: nothing to purge, not an error.
    const fresh = await Effect.runPromise(resetNoveltyState(path.join(root, 'fresh')))
    expect(fresh.removed).toEqual([])
  })

  it('fails typed when the store path is not a directory', async () => {
    const root = await tempStateDir('rumaq-scraper')
    const notADir = path.join(root, 'occupied')
    await writeFile(notADir, 'x')
    const exit = await Effect.runPromiseExit(resetNoveltyState(notADir))
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) {
      const error = Cause.squash(exit.cause) as InstanceType<typeof StateIo>
      expect(error._tag).toBe('StateIo')
      expect(error.op).toBe('readdir')
    }
  })
})
