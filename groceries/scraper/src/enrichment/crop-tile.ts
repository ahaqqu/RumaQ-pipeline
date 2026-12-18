import jpeg from 'jpeg-js'
import { PNG } from 'pngjs'

import type { EvidenceMimeType } from '@rumaq/contract-v2'
import { box2dToEvidenceBbox } from '../ai/extraction-schema.js'
import { probeImageDimensions } from '../fetch/phash.js'

export const CROP_TILE_PADDING_RATIO = 0.12
export const CROP_TILE_MAX_LONGEST_EDGE = 768
export const CROP_TILE_MIN_DIMENSION_PX = 16
export const CROP_TILE_JPEG_QUALITY = 88
export const CROP_TILE_MAX_DECODE_MEMORY_MB = 256
export const CROP_TILE_MAX_SOURCE_DIMENSION = 8192

export interface DecodedRgbaImage {
  width: number
  height: number
  data: Uint8Array
}

export interface CropTileOptions {
  paddingRatio?: number
  maxLongestEdge?: number
  minDimensionPx?: number
  jpegQuality?: number
}

export interface CroppedTileResult {
  bytes: Uint8Array
  mimeType: 'image/jpeg'
  width: number
  height: number
  cropBbox: [number, number, number, number]
}

export interface DecodedPageCache {
  getOrDecode(
    pageKey: string,
    pageBytes: Uint8Array,
    mimeType: EvidenceMimeType
  ): DecodedRgbaImage | null
  cropTile(
    pageKey: string,
    pageBytes: Uint8Array,
    mimeType: EvidenceMimeType,
    box2d: readonly number[] | null | undefined,
    options?: CropTileOptions
  ): CroppedTileResult | null
  clear(): void
}

/**
 * Decodes JPEG or PNG page bytes into a raw RGBA buffer under strict memory/dimension
 * guards (`maxMemoryUsageInMB: 256`). Returns `null` gracefully for `image/webp`
 * or invalid/oversized image payloads.
 */
export function decodePageBytesToRgba(
  pageBytes: Uint8Array,
  mimeType: EvidenceMimeType
): DecodedRgbaImage | null {
  if (mimeType !== 'image/jpeg' && mimeType !== 'image/png') {
    return null
  }
  const dims = probeImageDimensions(pageBytes)
  if (
    !dims ||
    dims.width <= 0 ||
    dims.height <= 0 ||
    dims.width > CROP_TILE_MAX_SOURCE_DIMENSION ||
    dims.height > CROP_TILE_MAX_SOURCE_DIMENSION ||
    dims.width * dims.height * 4 > CROP_TILE_MAX_DECODE_MEMORY_MB * 1024 * 1024
  ) {
    return null
  }

  try {
    if (mimeType === 'image/jpeg') {
      const decoded = jpeg.decode(pageBytes, {
        useTArray: true,
        maxMemoryUsageInMB: CROP_TILE_MAX_DECODE_MEMORY_MB,
      })
      if (
        typeof decoded.width !== 'number' ||
        typeof decoded.height !== 'number' ||
        decoded.width <= 0 ||
        decoded.height <= 0 ||
        decoded.data.byteLength < decoded.width * decoded.height * 4
      ) {
        return null
      }
      return {
        width: decoded.width,
        height: decoded.height,
        data: decoded.data instanceof Uint8Array ? decoded.data : new Uint8Array(decoded.data),
      }
    }

    const decoded = PNG.sync.read(Buffer.from(pageBytes))
    if (
      decoded.width <= 0 ||
      decoded.height <= 0 ||
      decoded.data.byteLength < decoded.width * decoded.height * 4
    ) {
      return null
    }
    return {
      width: decoded.width,
      height: decoded.height,
      data: new Uint8Array(decoded.data),
    }
  } catch {
    return null
  }
}

function sliceRgbaSubImage(
  src: DecodedRgbaImage,
  px1: number,
  py1: number,
  cropWidth: number,
  cropHeight: number
): DecodedRgbaImage {
  const out = new Uint8Array(cropWidth * cropHeight * 4)
  const srcStride = src.width * 4
  const dstStride = cropWidth * 4
  for (let y = 0; y < cropHeight; y++) {
    const srcStart = (py1 + y) * srcStride + px1 * 4
    const dstStart = y * dstStride
    out.set(src.data.subarray(srcStart, srcStart + dstStride), dstStart)
  }
  return { width: cropWidth, height: cropHeight, data: out }
}

function downscaleBilinearRgba(
  src: DecodedRgbaImage,
  targetWidth: number,
  targetHeight: number
): DecodedRgbaImage {
  const out = new Uint8Array(targetWidth * targetHeight * 4)
  const xScale = src.width / targetWidth
  const yScale = src.height / targetHeight

  for (let ty = 0; ty < targetHeight; ty++) {
    const sy = Math.min(src.height - 1, Math.max(0, (ty + 0.5) * yScale - 0.5))
    const y0 = Math.floor(sy)
    const y1 = Math.min(src.height - 1, y0 + 1)
    const wy = sy - y0

    for (let tx = 0; tx < targetWidth; tx++) {
      const sx = Math.min(src.width - 1, Math.max(0, (tx + 0.5) * xScale - 0.5))
      const x0 = Math.floor(sx)
      const x1 = Math.min(src.width - 1, x0 + 1)
      const wx = sx - x0

      const i00 = (y0 * src.width + x0) * 4
      const i10 = (y0 * src.width + x1) * 4
      const i01 = (y1 * src.width + x0) * 4
      const i11 = (y1 * src.width + x1) * 4

      const w00 = (1 - wx) * (1 - wy)
      const w10 = wx * (1 - wy)
      const w01 = (1 - wx) * wy
      const w11 = wx * wy

      const outIdx = (ty * targetWidth + tx) * 4
      for (let c = 0; c < 4; c++) {
        out[outIdx + c] = Math.round(
          src.data[i00 + c]! * w00 +
            src.data[i10 + c]! * w10 +
            src.data[i01 + c]! * w01 +
            src.data[i11 + c]! * w11
        )
      }
    }
  }

  return { width: targetWidth, height: targetHeight, data: out }
}

/**
 * Crops a 12%-padded `box_2d` region from an already-decoded RGBA page image,
 * rejects degenerate crops (`< 16x16`), caps longest edge at `768px`, and encodes as JPEG.
 */
export function cropTileFromDecodedImage(
  decoded: DecodedRgbaImage,
  box2d: readonly number[] | null | undefined,
  options: CropTileOptions = {}
): CroppedTileResult | null {
  const bbox = box2dToEvidenceBbox(box2d)
  if (!bbox) return null

  const paddingRatio = options.paddingRatio ?? CROP_TILE_PADDING_RATIO
  const maxLongestEdge = options.maxLongestEdge ?? CROP_TILE_MAX_LONGEST_EDGE
  const minDimensionPx = options.minDimensionPx ?? CROP_TILE_MIN_DIMENSION_PX
  const jpegQuality = options.jpegQuality ?? CROP_TILE_JPEG_QUALITY

  const [x1, y1, x2, y2] = bbox
  const bw = x2 - x1
  const bh = y2 - y1
  const padX = bw * paddingRatio
  const padY = bh * paddingRatio

  const cx1 = Math.max(0, x1 - padX)
  const cy1 = Math.max(0, y1 - padY)
  const cx2 = Math.min(1, x2 + padX)
  const cy2 = Math.min(1, y2 + padY)

  const px1 = Math.max(0, Math.floor(cx1 * decoded.width))
  const py1 = Math.max(0, Math.floor(cy1 * decoded.height))
  const px2 = Math.min(decoded.width, Math.ceil(cx2 * decoded.width))
  const py2 = Math.min(decoded.height, Math.ceil(cy2 * decoded.height))

  const cropWidth = px2 - px1
  const cropHeight = py2 - py1
  if (cropWidth < minDimensionPx || cropHeight < minDimensionPx) {
    return null
  }

  let cropped = sliceRgbaSubImage(decoded, px1, py1, cropWidth, cropHeight)
  const longestEdge = Math.max(cropWidth, cropHeight)
  if (longestEdge > maxLongestEdge) {
    const scale = maxLongestEdge / longestEdge
    const targetWidth = Math.max(1, Math.round(cropWidth * scale))
    const targetHeight = Math.max(1, Math.round(cropHeight * scale))
    cropped = downscaleBilinearRgba(cropped, targetWidth, targetHeight)
  }

  const encoded = jpeg.encode(
    {
      data: cropped.data,
      width: cropped.width,
      height: cropped.height,
    },
    jpegQuality
  )

  return {
    bytes: new Uint8Array(encoded.data),
    mimeType: 'image/jpeg',
    width: cropped.width,
    height: cropped.height,
    cropBbox: [cx1, cy1, cx2, cy2],
  }
}

/**
 * Pure-JS cropper from raw frozen page bytes (`image/jpeg` or `image/png`)
 * using 12%-padded `box_2d` coordinates. Returns `null` gracefully for `image/webp`,
 * invalid/degenerate `box_2d`, or `< 16x16` crops.
 */
export function cropTileFromPageBytes(
  pageBytes: Uint8Array,
  mimeType: EvidenceMimeType,
  box2d: readonly number[] | null | undefined,
  options: CropTileOptions = {}
): CroppedTileResult | null {
  const decoded = decodePageBytesToRgba(pageBytes, mimeType)
  if (!decoded) return null
  return cropTileFromDecodedImage(decoded, box2d, options)
}

/**
 * Creates a bounded LRU-1 per-page decode cache so cropping multiple tiles
 * on the same page decodes the JPEG/PNG bytes only once without retaining
 * previous pages in memory.
 */
export function createDecodedPageCache(): DecodedPageCache {
  let cached: {
    pageKey: string
    mimeType: EvidenceMimeType
    image: DecodedRgbaImage | null
  } | null = null

  const getOrDecode = (
    pageKey: string,
    pageBytes: Uint8Array,
    mimeType: EvidenceMimeType
  ): DecodedRgbaImage | null => {
    if (cached && cached.pageKey === pageKey && cached.mimeType === mimeType) {
      return cached.image
    }
    const decoded = decodePageBytesToRgba(pageBytes, mimeType)
    cached = { pageKey, mimeType, image: decoded }
    return decoded
  }

  return {
    getOrDecode,
    cropTile(pageKey, pageBytes, mimeType, box2d, options) {
      const decoded = getOrDecode(pageKey, pageBytes, mimeType)
      if (!decoded) return null
      return cropTileFromDecodedImage(decoded, box2d, options)
    },
    clear() {
      cached = null
    },
  }
}
