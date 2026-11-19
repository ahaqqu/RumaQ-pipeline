// Perceptual image hashing for the novelty fallback (OCR QA 2026-11-18,
// finding F8): a store can re-serve the same brochure page re-encoded —
// the bytes (and therefore the MD5 novelty key) change while the picture is
// the same — and the file-hash gate then re-OCR'd it (double vision spend,
// double appearance counts; the JAWA-1 8fc78cfa → d323ac4e case).
//
// The hash is the block mean value hash (blockhash.io, `blockhash-core`) over
// a 16×16 block grid — 256 hash bits, 64 hex chars — computed on a
// box-filter downscale of the decoded image (PHASH_DOWNSCALE_WIDTH). The
// downscale is what makes the hash stable: JPEG re-quantization shifts
// per-pixel values by a few units, and block MEANS over full-resolution
// blocks sit near the median of their band often enough to flip bits (a
// same-image re-encode measured up to 12/256 that way); after averaging to a
// 256-wide image, the measured re-encode population collapses to ≤ 3 while a
// genuinely different page of the same template stays ≥ 8 and a different
// campaign ≥ 76 (leaflet-shaped fixtures, three seeds).
//
// Library choice (owner rule: public trusted libraries, smallest solid
// option): `blockhash-core` is the reference implementation of the algorithm
// and has ZERO dependencies; the pixel decoders are the canonical pure-JS
// pair (`jpeg-js`, `pngjs` — JPEG and PNG are the only formats stores have
// served). `image-hash` was considered and rejected: it wraps the same
// algorithm but ships a WASM decoder for WebP (a bundling hazard for the
// deploy artifact) and a URL-fetch surface the pipeline never uses. The
// downscale itself is a 20-line box filter — deterministic integer
// arithmetic, not image-resampling lore.
//
// Everything here is best-effort: any decode/hash failure returns null and
// the caller falls through to the ordinary file-hash path — a perceptual
// problem must never fail a store.

import { bmvbhash } from 'blockhash-core'
import jpeg from 'jpeg-js'
import { PNG } from 'pngjs'

/**
 * The hash is computed on a box-filter downscale to this width (height keeps
 * the source's aspect ratio). 256 is the measured sweet spot: enough samples
 * for the block means to average the re-encode noise away, coarse enough
 * that a same-template page's differing tiles still move the hash. The
 * downscale also fixes the comparison's cost at ~O(256·h) regardless of how
 * large the source page is.
 */
export const PHASH_DOWNSCALE_WIDTH = 256

/**
 * Block-grid rows (the hash is bits² bits: 16 → 256 hash bits, 64 hex
 * chars). 16 is deliberate: measured on leaflet-shaped fixtures, a same-
 * image re-encode moves ≤ 3 of 256 bits while a genuinely different page of
 * the same template (4+ of 48 tiles changed) moves ≥ 8 and a different
 * campaign ≥ 76.
 */
export const PHASH_BLOCK_BITS = 16

/** Hex length of the hash — pinned so a vocabulary change fails here. */
export const PHASH_HEX_LENGTH = (PHASH_BLOCK_BITS * PHASH_BLOCK_BITS) / 4

/**
 * C1 (thermos review): the decode guard. A full RGBA decode allocates
 * width × height × 4 bytes, so the header probe below runs BEFORE either
 * decoder sees the bytes, and a source whose larger side exceeds this bound
 * yields no hash instead of an allocation the box cannot survive (a
 * lying/corrupt header declaring 60,000 px would otherwise OOM the nightly
 * before the catch could help). 4096 is far above every store page observed
 * (~1,000–2,500 px) and bounds the worst decode at 4096² × 4 ≈ 67 MB; a
 * guarded image simply never participates in the perceptual comparison.
 */
export const PHASH_MAX_SOURCE_DIMENSION = 4096

export interface ImageDimensions {
  width: number
  height: number
}

/** Minimal JPEG (SOF) / PNG (IHDR) dimension probe; null when unparseable. */
export function probeImageDimensions(bytes: Uint8Array): ImageDimensions | null {
  if (bytes.length > 24 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    return { width: view.getUint32(16), height: view.getUint32(20) }
  }
  if (bytes.length > 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    let offset = 2
    while (offset + 9 < view.byteLength) {
      if (view.getUint8(offset) !== 0xff) {
        offset++
        continue
      }
      const marker = view.getUint8(offset + 1)
      // SOF0..SOF15 minus DHT (C4), JPG (C8), DAC (CC) carry dimensions.
      const isStartOfFrame =
        marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
      if (isStartOfFrame) {
        return { height: view.getUint16(offset + 5), width: view.getUint16(offset + 7) }
      }
      if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7)) {
        offset += 2
        continue
      }
      offset += 2 + view.getUint16(offset + 2)
    }
  }
  return null
}

/**
 * Decode and hash the image bytes, or null when the bytes are not a
 * decodable JPEG/PNG (or decoding raised). Pure and deterministic for the
 * same bytes.
 */
export function perceptualHash(bytes: Uint8Array): string | null {
  try {
    const pixels = decodePixels(bytes)
    if (!pixels) return null
    const hash = bmvbhash(downscale(pixels), PHASH_BLOCK_BITS)
    return typeof hash === 'string' && hash.length === PHASH_HEX_LENGTH ? hash : null
  } catch {
    // Undecodable / unsupported / corrupt bytes: no perceptual evidence —
    // the caller processes the image by the file-hash path as before.
    return null
  }
}

/**
 * Probe, GUARD, then decode. The dimension probe runs first (C1): an
 * oversized or lying header means the decoders never run — jpeg-js's own
 * working-set cap (maxMemoryUsageInMB) is the second belt, and pngjs is
 * only reached for headers inside the guard.
 */
function decodePixels(
  bytes: Uint8Array
): { width: number; height: number; data: Uint8Array } | null {
  const dims = probeImageDimensions(bytes)
  if (
    !dims ||
    dims.width > PHASH_MAX_SOURCE_DIMENSION ||
    dims.height > PHASH_MAX_SOURCE_DIMENSION
  ) {
    return null
  }
  if (bytes.length > 2 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    const decoded = jpeg.decode(bytes, { useTArray: true, maxMemoryUsageInMB: 256 })
    if (typeof decoded.width !== 'number' || typeof decoded.height !== 'number') return null
    return { width: decoded.width, height: decoded.height, data: decoded.data }
  }
  if (
    bytes.length > 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    const decoded = PNG.sync.read(Buffer.from(bytes))
    return { width: decoded.width, height: decoded.height, data: new Uint8Array(decoded.data) }
  }
  return null
}

/**
 * Box-filter downscale to PHASH_DOWNSCALE_WIDTH wide (height keeps the
 * aspect, minimum 1). Averages every source pixel exactly once — a plain
 * integer accumulation, no resampling kernels — which is the determinism the
 * hash comparison relies on.
 */
function downscale(src: { width: number; height: number; data: Uint8Array }): {
  width: number
  height: number
  data: Uint8Array
} {
  const width = Math.max(1, Math.min(PHASH_DOWNSCALE_WIDTH, src.width))
  const height = Math.max(1, Math.round((width * src.height) / src.width))
  const data = new Uint8Array(width * height * 4)
  const xRatio = src.width / width
  const yRatio = src.height / height
  for (let ty = 0; ty < height; ty++) {
    for (let tx = 0; tx < width; tx++) {
      let r = 0
      let g = 0
      let b = 0
      let a = 0
      let count = 0
      const x0 = Math.floor(tx * xRatio)
      const x1 = Math.max(x0 + 1, Math.floor((tx + 1) * xRatio))
      const y0 = Math.floor(ty * yRatio)
      const y1 = Math.max(y0 + 1, Math.floor((ty + 1) * yRatio))
      for (let y = y0; y < y1 && y < src.height; y++) {
        for (let x = x0; x < x1 && x < src.width; x++) {
          const i = (y * src.width + x) * 4
          r += src.data[i]!
          g += src.data[i + 1]!
          b += src.data[i + 2]!
          a += src.data[i + 3]!
          count += 1
        }
      }
      const o = (ty * width + tx) * 4
      data[o] = r / count
      data[o + 1] = g / count
      data[o + 2] = b / count
      data[o + 3] = a / count
    }
  }
  return { width, height, data }
}

/**
 * Count differing bits between two equal-length hex hashes, or null when
 * the lengths differ (never comparable — callers must treat that as "no
 * match", not as a crash).
 */
export function hammingDistanceHex(a: string, b: string): number | null {
  if (a.length !== b.length) return null
  let distance = 0
  for (let i = 0; i < a.length; i++) {
    const x = parseInt(a[i]!, 16) ^ parseInt(b[i]!, 16)
    distance += (x & 1) + ((x >> 1) & 1) + ((x >> 2) & 1) + ((x >> 3) & 1)
  }
  return distance
}
