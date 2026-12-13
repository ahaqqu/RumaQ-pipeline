// Strict image payload verification for v2 discovery:
// validates size <= MAX_EVIDENCE_PAGE_BYTES (10 MiB), non-empty bytes,
// JPEG/PNG/WebP magic bytes, MIME consistency, image dimensions, and SHA-256.

import { createHash } from 'node:crypto'

import { MAX_EVIDENCE_PAGE_BYTES, type EvidenceMimeType } from '@rumaq/contract-v2'
import { probeImageDimensions } from '../fetch/phash.js'
import { DiscoverySentinelError, type SuperindoHubSlug } from './sentinels.js'

export interface VerifiedImagePayload {
  sha256Hex: string
  sizeBytes: number
  mimeType: EvidenceMimeType
  width: number
  height: number
}

const MIME_TO_EXT: Record<EvidenceMimeType, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
}

export function extensionForMimeType(mimeType: EvidenceMimeType): string {
  return MIME_TO_EXT[mimeType]
}

export function sha256BytesHex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

export function sniffMagicMimeType(bytes: Uint8Array): EvidenceMimeType | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg'
  }
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png'
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp'
  }
  return null
}

function probeWebpDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 30) return null
  const fourcc = String.fromCharCode(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!)
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (fourcc === 'VP8 ') {
    if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return null
    const width = view.getUint16(26, true) & 0x3fff
    const height = view.getUint16(28, true) & 0x3fff
    return width > 0 && height > 0 ? { width, height } : null
  }
  if (fourcc === 'VP8L') {
    if (bytes[20] !== 0x2f) return null
    const bits = view.getUint32(21, true)
    const width = (bits & 0x3fff) + 1
    const height = ((bits >> 14) & 0x3fff) + 1
    return width > 0 && height > 0 ? { width, height } : null
  }
  if (fourcc === 'VP8X') {
    const width = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16))
    const height = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16))
    return width > 0 && height > 0 ? { width, height } : null
  }
  return null
}

function normalizeDeclaredMime(contentType: string | null | undefined): string | null {
  if (!contentType) return null
  const normalized = contentType.split(';')[0]?.trim().toLowerCase() ?? ''
  if (!normalized || normalized === 'application/octet-stream') return null
  return normalized === 'image/jpg' ? 'image/jpeg' : normalized
}

export function probeAnyImageDimensions(
  bytes: Uint8Array,
  mimeType: EvidenceMimeType
): { width: number; height: number } | null {
  return mimeType === 'image/webp' ? probeWebpDimensions(bytes) : probeImageDimensions(bytes)
}

/**
 * Verify raw image bytes and probe dimensions fail-closed.
 * Throws DiscoverySentinelError('invalid_image_payload') on any violation.
 */
export function verifyImagePayload(
  bytes: Uint8Array,
  options: {
    declaredContentType?: string | null
    hubSlug: SuperindoHubSlug
    imageUrl: string
    pageNo?: number
  }
): VerifiedImagePayload {
  const buildError = (reason: string): DiscoverySentinelError =>
    new DiscoverySentinelError({
      code: 'invalid_image_payload',
      hubSlug: options.hubSlug,
      message: `Invalid image payload for ${options.imageUrl}: ${reason}`,
      details: {
        hubSlug: options.hubSlug,
        imageUrl: options.imageUrl,
        ...(options.pageNo !== undefined ? { pageNo: options.pageNo } : {}),
        reason,
      },
    })

  if (bytes.byteLength === 0) {
    throw buildError('empty payload (0 bytes)')
  }
  if (bytes.byteLength > MAX_EVIDENCE_PAGE_BYTES) {
    throw buildError(`size ${bytes.byteLength} exceeds ${MAX_EVIDENCE_PAGE_BYTES} bytes`)
  }

  const sniffedMime = sniffMagicMimeType(bytes)
  if (sniffedMime === null) {
    throw buildError('unrecognized image magic bytes (expected JPEG, PNG, or WebP)')
  }

  const declaredMime = normalizeDeclaredMime(options.declaredContentType)
  if (declaredMime !== null && declaredMime !== sniffedMime) {
    throw buildError(`declared content-type ${declaredMime} mismatches magic bytes ${sniffedMime}`)
  }

  const dims = probeAnyImageDimensions(bytes, sniffedMime)
  if (!dims || dims.width <= 0 || dims.height <= 0) {
    throw buildError(`failed to probe image dimensions for ${sniffedMime}`)
  }

  return {
    sha256Hex: sha256BytesHex(bytes),
    sizeBytes: bytes.byteLength,
    mimeType: sniffedMime,
    width: dims.width,
    height: dims.height,
  }
}
