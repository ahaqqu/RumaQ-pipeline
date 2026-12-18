import jpeg from 'jpeg-js'
import { PNG } from 'pngjs'
import { describe, expect, it } from 'vite-plus/test'

import { createDecodedPageCache, cropTileFromPageBytes } from '../../src/enrichment/crop-tile.js'

function makeQuadrantRgba(width: number, height: number): Uint8Array {
  const data = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4
      const right = x >= width / 2
      const bottom = y >= height / 2
      // Top-left: red; Top-right: green; Bottom-left: blue; Bottom-right: yellow
      data[idx] = !right || bottom ? 240 : 10
      data[idx + 1] = right ? 240 : 10
      data[idx + 2] = !right && bottom ? 240 : 10
      data[idx + 3] = 255
    }
  }
  return data
}

function makeTestJpeg(width: number, height: number): Uint8Array {
  const data = makeQuadrantRgba(width, height)
  return new Uint8Array(jpeg.encode({ width, height, data }, 95).data)
}

function makeTestPng(width: number, height: number): Uint8Array {
  const png = new PNG({ width, height })
  png.data = Buffer.from(makeQuadrantRgba(width, height))
  return new Uint8Array(PNG.sync.write(png))
}

describe('pure-JS tile cropper (cropTileFromPageBytes & createDecodedPageCache)', () => {
  it('crops 12%-padded box_2d geometry from JPEG and preserves visual region', () => {
    const pageBytes = makeTestJpeg(1000, 1000)
    // Box in bottom-right quadrant: [500, 500, 750, 750] (250x250 raw -> 12% pad = 30px each side -> 310x310)
    const crop = cropTileFromPageBytes(pageBytes, 'image/jpeg', [500, 500, 750, 750])
    expect(crop).not.toBeNull()
    expect(crop!.mimeType).toBe('image/jpeg')
    expect(crop!.width).toBe(310)
    expect(crop!.height).toBe(310)
    expect(crop!.cropBbox[0]).toBeCloseTo(0.47, 6)
    expect(crop!.cropBbox[1]).toBeCloseTo(0.47, 6)
    expect(crop!.cropBbox[2]).toBeCloseTo(0.78, 6)
    expect(crop!.cropBbox[3]).toBeCloseTo(0.78, 6)

    // Decode cropped JPEG and verify center pixel is yellow (bottom-right quadrant: R~240, G~240, B~10)
    const decoded = jpeg.decode(crop!.bytes, { useTArray: true })
    const midIdx =
      (Math.floor(decoded.height / 2) * decoded.width + Math.floor(decoded.width / 2)) * 4
    expect(decoded.data[midIdx]!).toBeGreaterThan(200)
    expect(decoded.data[midIdx + 1]!).toBeGreaterThan(200)
    expect(decoded.data[midIdx + 2]!).toBeLessThan(60)
  })

  it('crops 12%-padded box_2d geometry from PNG and caps longest edge at 768px', () => {
    const pageBytes = makeTestPng(2000, 1200)
    // Box spanning [0, 0, 800, 800] -> padded [0..0.896, 0..0.896] -> 1792 x 1076 -> downscaled to 768 x 461
    const crop = cropTileFromPageBytes(pageBytes, 'image/png', [0, 0, 800, 800])
    expect(crop).not.toBeNull()
    expect(crop!.mimeType).toBe('image/jpeg')
    expect(Math.max(crop!.width, crop!.height)).toBe(768)
    expect(crop!.width).toBe(768)
    expect(crop!.height).toBe(461)
  })

  it('rejects < 16x16 degenerate crops, invalid box_2d, and gracefully returns null for image/webp', () => {
    const smallJpeg = makeTestJpeg(100, 100)
    // [0, 0, 50, 50] on 100x100 -> 5% + 12%*5% = 5.6px < 16px
    expect(cropTileFromPageBytes(smallJpeg, 'image/jpeg', [0, 0, 50, 50])).toBeNull()
    expect(cropTileFromPageBytes(smallJpeg, 'image/jpeg', [500, 500, 500, 600])).toBeNull()
    expect(cropTileFromPageBytes(smallJpeg, 'image/jpeg', null)).toBeNull()
    expect(cropTileFromPageBytes(smallJpeg, 'image/webp', [100, 100, 800, 800])).toBeNull()
  })

  it('reuses decoded page buffer across tiles on the same page in createDecodedPageCache', () => {
    const cache = createDecodedPageCache()
    const page1 = makeTestJpeg(400, 400)
    const page2 = makeTestPng(400, 400)

    const d1 = cache.getOrDecode('p1', page1, 'image/jpeg')
    const d1Again = cache.getOrDecode('p1', page1, 'image/jpeg')
    expect(d1).not.toBeNull()
    expect(d1Again).toBe(d1)

    const c1 = cache.cropTile('p1', page1, 'image/jpeg', [50, 50, 400, 400])
    const c2 = cache.cropTile('p1', page1, 'image/jpeg', [550, 550, 900, 900])
    expect(c1).not.toBeNull()
    expect(c2).not.toBeNull()

    const d2 = cache.getOrDecode('p2', page2, 'image/png')
    expect(d2).not.toBeNull()
    expect(d2).not.toBe(d1)
    cache.clear()
  })
})
