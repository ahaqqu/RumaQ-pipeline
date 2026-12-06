// Shared synthetic test helpers for v2 discovery tests (zero copyrighted images).

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import jpeg from 'jpeg-js'
import { PNG } from 'pngjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

export function loadSuperindoHtmlFixture(
  name: 'katalog-super-hemat.html' | 'promo-koran.html'
): string {
  return readFileSync(path.join(__dirname, '../fixtures/superindo', name), 'utf8')
}

/** Generate a tiny (<1 KB) valid JPEG buffer uniquely seeded by index. */
export function makeSyntheticJpeg(seed: number, width = 8, height = 8): Uint8Array {
  const data = Buffer.alloc(width * height * 4)
  for (let i = 0; i < width * height; i++) {
    const o = i * 4
    data[o] = (seed * 37 + i * 13) & 0xff
    data[o + 1] = (seed * 73 + i * 29) & 0xff
    data[o + 2] = (seed * 19 + i * 43) & 0xff
    data[o + 3] = 0xff
  }
  const encoded = jpeg.encode({ data, width, height }, 80)
  return new Uint8Array(encoded.data)
}

/** Generate a tiny (<200 B) valid PNG buffer uniquely seeded by index. */
export function makeSyntheticPng(seed: number, width = 8, height = 8): Uint8Array {
  const png = new PNG({ width, height })
  for (let i = 0; i < width * height; i++) {
    const o = i * 4
    png.data[o] = (seed * 41 + i * 7) & 0xff
    png.data[o + 1] = (seed * 83 + i * 17) & 0xff
    png.data[o + 2] = (seed * 23 + i * 31) & 0xff
    png.data[o + 3] = 0xff
  }
  return new Uint8Array(PNG.sync.write(png))
}

/** Generate a minimal valid VP8L lossless WebP header+payload (30 bytes). */
export function makeSyntheticWebp(width = 16, height = 24): Uint8Array {
  const buf = new Uint8Array(30)
  // RIFF
  buf.set([0x52, 0x49, 0x46, 0x46], 0)
  const view = new DataView(buf.buffer)
  view.setUint32(4, 22, true)
  // WEBP
  buf.set([0x57, 0x45, 0x42, 0x50], 8)
  // VP8L
  buf.set([0x56, 0x50, 0x38, 0x4c], 12)
  view.setUint32(16, 10, true)
  // VP8L signature byte 0x2f
  buf[20] = 0x2f
  const packed = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14)
  view.setUint32(21, packed >>> 0, true)
  return buf
}
