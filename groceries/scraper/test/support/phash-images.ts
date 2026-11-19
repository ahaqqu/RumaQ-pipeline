// Deterministic leaflet-shaped image fixtures for the perceptual-hash tests
// (F8): a store brochure page is a tile grid on a shared template, so the
// fixtures reproduce the two populations the novelty fallback must separate —
// the SAME picture re-encoded (bytes change, picture does not) and a
// genuinely different page of the same template. The tile "photos" are smooth
// low-frequency textures (per-tile color + 2D sine phase), which is what a
// real brochure photo looks like at the 16×16 block scale blockhash reads.
// All encoders are the same pure-JS pair the pipeline decodes with
// (jpeg-js / pngjs), so every fixture is byte-deterministic.

import jpeg from 'jpeg-js'
import { PNG } from 'pngjs'

/** A tiny seeded PRNG (Park–Miller style) — deterministic across platforms. */
function rng(seed: number): () => number {
  let s = seed % 2147483647
  if (s <= 0) s += 2147483646
  return () => {
    s = (s * 16807) % 2147483647
    return (s - 1) / 2147483646
  }
}

export interface LeafletOptions {
  /** Page width in pixels. */
  width?: number
  /** Page height in pixels. */
  height?: number
  /** Template seed: pages of one campaign share it, campaigns differ. */
  seed: number
  /**
   * How many of the grid tiles carry DIFFERENT content than the base page of
   * the same seed — 0 is the base page; a few tiles simulate another page of
   * the same campaign, all of them a different campaign's page.
   */
  tweakTiles?: number
}

const HEADER_PERCENT = 12 // header band height, % of page height
const GRID_COLS = 6
const GRID_ROWS = 8
const TILE_PADDING = 8
const PRICE_BAR_HEIGHT = 14

/**
 * RGBA pixels of a leaflet-like page: a header band, a light background and
 * a 6×8 grid of product tiles (smooth photo-like blocks with a dark price
 * bar beneath), deterministic for (seed, width, height). The first
 * `tweakTiles` tiles are re-photographed from tile-specific seeds, so a
 * tweaked page is a genuinely different page on the SAME template.
 */
export function leafletPixels(options: LeafletOptions): Uint8Array {
  const width = options.width ?? 1080
  const height = options.height ?? 1527
  const tweakTiles = options.tweakTiles ?? 0
  const rand = rng(options.seed)
  const headerH = Math.floor((height * HEADER_PERCENT) / 100)
  const tileW = Math.floor(width / GRID_COLS)
  const tileH = Math.floor((height - headerH) / GRID_ROWS)
  const tileCount = GRID_COLS * GRID_ROWS
  const baseTiles: TileTexture[] = []
  const tweakedTiles: TileTexture[] = []
  for (let t = 0; t < tileCount; t++) {
    baseTiles.push(randomTile(rand))
  }
  for (let t = 0; t < tileCount; t++) {
    tweakedTiles.push(randomTile(rng(options.seed * 7919 + t * 104729)))
  }
  const data = new Uint8Array(width * height * 4)
  const set = (x: number, y: number, r: number, g: number, b: number): void => {
    const i = (y * width + x) * 4
    data[i] = Math.max(0, Math.min(255, Math.round(r)))
    data[i + 1] = Math.max(0, Math.min(255, Math.round(g)))
    data[i + 2] = Math.max(0, Math.min(255, Math.round(b)))
    data[i + 3] = 255
  }
  for (let y = 0; y < headerH; y++) {
    for (let x = 0; x < width; x++) set(x, y, 214, 42, 38) // campaign header band
  }
  for (let y = headerH; y < height; y++) {
    for (let x = 0; x < width; x++) set(x, y, 243, 243, 240) // page background
  }
  for (let row = 0; row < GRID_ROWS; row++) {
    for (let col = 0; col < GRID_COLS; col++) {
      const tile = row * GRID_COLS + col
      const spec = tile < tweakTiles ? tweakedTiles[tile]! : baseTiles[tile]!
      const x0 = col * tileW + TILE_PADDING
      const y0 = headerH + row * tileH + TILE_PADDING
      const pw = tileW - TILE_PADDING * 2
      const photoBottom = y0 + tileH - TILE_PADDING * 2 - PRICE_BAR_HEIGHT
      for (let y = y0; y < y0 + tileH - TILE_PADDING * 2 && y < height; y++) {
        for (let x = x0; x < x0 + pw && x < width; x++) {
          if (y < photoBottom) {
            // Smooth low-frequency photo texture: a per-tile color with a 2D
            // sine phase — realistic at the block scale the hash reads.
            const u = (x - x0) / pw
            const v = (y - y0) / (photoBottom - y0)
            const tex =
              Math.sin(u * spec.fx * Math.PI * 2 + spec.p) *
              Math.cos(v * spec.fy * Math.PI * 2 + spec.p) *
              spec.amplitude
            set(x, y, spec.r + tex, spec.g + tex, spec.b + tex)
          } else {
            set(x, y, 28, 28, 28) // the tile's price bar
          }
        }
      }
    }
  }
  return data
}

interface TileTexture {
  r: number
  g: number
  b: number
  /** Low-frequency texture frequencies (1–5 cycles across the tile). */
  fx: number
  fy: number
  p: number
  amplitude: number
}

function randomTile(rand: () => number): TileTexture {
  return {
    r: 30 + rand() * 180,
    g: 30 + rand() * 180,
    b: 30 + rand() * 180,
    fx: 1 + rand() * 4,
    fy: 1 + rand() * 4,
    p: rand() * Math.PI * 2,
    amplitude: 14,
  }
}

/** Encode leaflet pixels as JPEG at the given quality (jpeg-js, 0–100). */
export function leafletJpeg(
  options: LeafletOptions & { quality: number }
): Uint8Array<ArrayBuffer> {
  const width = options.width ?? 1080
  const height = options.height ?? 1527
  const encoded = jpeg.encode({ data: leafletPixels(options), width, height }, options.quality)
  return new Uint8Array(encoded.data)
}

/** Encode leaflet pixels as PNG (pngjs) — the lossless shape of the page. */
export function leafletPng(options: LeafletOptions): Uint8Array<ArrayBuffer> {
  const width = options.width ?? 1080
  const height = options.height ?? 1527
  const png = new PNG({ width, height })
  png.data = Buffer.from(leafletPixels(options))
  return new Uint8Array(PNG.sync.write(png))
}
