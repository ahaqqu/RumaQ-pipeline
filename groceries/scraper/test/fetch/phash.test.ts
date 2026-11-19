// Perceptual-hash unit tests (F8): the hash is stable across re-encodes of
// the same picture, far apart for genuinely different pictures, and always
// null-safe. The fixtures are the deterministic leaflet-shaped JPEGs/PNGs
// from support/phash-images.ts — the same pure-JS decoders the pipeline
// uses, so every distance below is reproducible byte-for-byte.

import { describe, expect, it } from 'vite-plus/test'

import {
  hammingDistanceHex,
  perceptualHash,
  PHASH_BLOCK_BITS,
  PHASH_HEX_LENGTH,
} from '../../src/fetch/phash.js'
import { leafletJpeg, leafletPng } from '../support/phash-images.js'
import { md5Hash } from '../../src/fetch/state.js'

// The fixture populations measured for the threshold choice (state.ts's
// PHASH_MAX_HAMMING_DISTANCE): re-encodes of the SAME picture land ≤ 3,
// genuinely different pages of the same template ≥ 8. The tests assert the
// population boundaries themselves — a threshold drift or a hash change
// breaks here before it can skip real data.
const PAGE = { seed: 42, quality: 90 as const }

describe('perceptualHash', () => {
  it('hashes a decodable JPEG into 64 hex chars (256 bits)', () => {
    const hash = perceptualHash(leafletJpeg(PAGE))
    expect(hash).not.toBeNull()
    expect(hash).toHaveLength(PHASH_HEX_LENGTH)
    expect(hash).toMatch(/^[0-9a-f]+$/)
    expect(PHASH_HEX_LENGTH).toBe((PHASH_BLOCK_BITS * PHASH_BLOCK_BITS) / 4)
  })

  it('hashes a decodable PNG the same way', () => {
    expect(perceptualHash(leafletPng(PAGE))).toHaveLength(PHASH_HEX_LENGTH)
  })

  it('is deterministic for the same bytes', () => {
    const bytes = leafletJpeg(PAGE)
    expect(perceptualHash(bytes)).toBe(perceptualHash(bytes))
  })

  it('returns null for undecodable or non-image bytes — never throws', () => {
    expect(perceptualHash(new Uint8Array(64).fill(0xee))).toBeNull()
    expect(perceptualHash(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00]))).toBeNull()
    expect(perceptualHash(new Uint8Array())).toBeNull()
  })
})

describe('re-encode vs different-image populations (F8 threshold evidence)', () => {
  const base = leafletJpeg(PAGE)
  const baseHash = perceptualHash(base)!

  it('gives the same picture re-encoded a distance within the skip bound', () => {
    // Bytes differ (a fresh MD5 — the novelty gate's whole blind spot), the
    // picture does not. q60 is a heavy transcode; PNG is a different container.
    const reencoded = leafletJpeg({ seed: 42, quality: 60 })
    expect(md5Hash(base)).not.toBe(md5Hash(reencoded))
    expect(hammingDistanceHex(baseHash, perceptualHash(reencoded)!)).toBeLessThanOrEqual(3)
    expect(
      hammingDistanceHex(baseHash, perceptualHash(leafletJpeg({ seed: 42, quality: 25 }))!)
    ).toBeLessThanOrEqual(3)
    expect(hammingDistanceHex(baseHash, perceptualHash(leafletPng(PAGE))!)).toBeLessThanOrEqual(3)
  })

  it('gives a genuinely different page of the same template a distance above the skip bound', () => {
    // Same store template, header, grid — but 4 of 48 tiles carry different
    // products: a different page that must never be skipped as a duplicate.
    const otherPage = leafletJpeg({ seed: 42, quality: 90, tweakTiles: 4 })
    expect(md5Hash(base)).not.toBe(md5Hash(otherPage))
    expect(hammingDistanceHex(baseHash, perceptualHash(otherPage)!)).toBeGreaterThanOrEqual(8)
  })

  it('gives a different campaign a distance an order of magnitude above the bound', () => {
    const otherCampaign = leafletJpeg({ seed: 999, quality: 90 })
    expect(hammingDistanceHex(baseHash, perceptualHash(otherCampaign)!)).toBeGreaterThanOrEqual(60)
  })

  it('a second page of the same campaign is likewise far apart from the first', () => {
    const pageTwo = perceptualHash(leafletJpeg({ seed: 42, quality: 90, tweakTiles: 4 }))!
    const pageThree = perceptualHash(leafletJpeg({ seed: 42, quality: 90, tweakTiles: 6 }))!
    expect(hammingDistanceHex(pageTwo, pageThree)!).toBeGreaterThanOrEqual(6)
  })
})

describe('hammingDistanceHex', () => {
  it('counts differing bits per nibble', () => {
    expect(hammingDistanceHex('00', '00')).toBe(0)
    expect(hammingDistanceHex('f', 'f')).toBe(0)
    expect(hammingDistanceHex('0', '1')).toBe(1)
    expect(hammingDistanceHex('0', 'f')).toBe(4)
    expect(hammingDistanceHex('ff', '00')).toBe(8)
    expect(hammingDistanceHex('ffff', '0000')).toBe(16)
    // Case-insensitive nibble values (0xA ^ 0x2 = 0x8 — one differing bit).
    expect(hammingDistanceHex('A', '2')).toBe(1)
  })

  it('never compares unequal lengths — null, not a crash', () => {
    expect(hammingDistanceHex('00', '0000')).toBeNull()
    expect(hammingDistanceHex('', 'f')).toBeNull()
  })
})
