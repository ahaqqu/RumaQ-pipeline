import { lookup as defaultDnsLookup } from 'node:dns/promises'
import { isIP } from 'node:net'

import {
  MAX_PRODUCT_IMAGE_CANDIDATE_BYTES,
  MIN_PRODUCT_IMAGE_CANDIDATE_BYTES,
  type EvidenceMimeType,
} from '@rumaq/contract-v2'
import {
  probeAnyImageDimensions,
  sha256BytesHex,
  sniffMagicMimeType,
} from '../discovery/image-probe.js'
import type { FetchLike } from '../fetch/plain.js'
import {
  DEFAULT_ENRICHMENT_USER_AGENT,
  DEFAULT_IMAGE_DOWNLOAD_TIMEOUT_MS,
  MAX_IMAGE_REDIRECT_HOPS,
  MAX_PRODUCT_IMAGE_ASPECT_RATIO,
  MAX_PRODUCT_IMAGE_DIMENSION,
  MIN_PRODUCT_IMAGE_ASPECT_RATIO,
  MIN_PRODUCT_IMAGE_DIMENSION,
} from './types.js'

export interface DnsAddressRecord {
  address: string
  family: number
}

export type DnsLookupFn = (hostname: string) => Promise<readonly DnsAddressRecord[]>

export type SsrfRejectionReason =
  | 'invalid_url'
  | 'insecure_scheme'
  | 'userinfo_forbidden'
  | 'disallowed_port'
  | 'blocked_ip'
  | 'dns_resolution_failed'
  | 'too_many_redirects'
  | 'missing_redirect_location'
  | 'http_status'
  | 'size_out_of_bounds'
  | 'invalid_magic_bytes'
  | 'invalid_dimensions'
  | 'aspect_ratio_out_of_bounds'

export class SsrfImageError extends Error {
  readonly reason: SsrfRejectionReason
  readonly url: string

  constructor(reason: SsrfRejectionReason, url: string, message: string) {
    super(message)
    this.name = 'SsrfImageError'
    this.reason = reason
    this.url = url
  }
}

export interface SsrfValidatedImage {
  bytes: Uint8Array
  sha256Hex: string
  mimeType: EvidenceMimeType
  sizeBytes: number
  width: number
  height: number
  finalUrl: string
}

export interface SsrfDownloadOptions {
  fetch?: FetchLike
  dnsLookup?: DnsLookupFn
  timeoutMs?: number
  maxRedirects?: number
  signal?: AbortSignal
}

const defaultAllLookup: DnsLookupFn = async (hostname) => {
  const results = await defaultDnsLookup(hostname, { all: true, verbatim: true })
  return results.map((entry) => ({ address: entry.address, family: entry.family }))
}

function parseIpv4ToUint32(ip: string): number | null {
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  let value = 0
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const octet = Number(part)
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) return null
    if (part.length > 1 && part.startsWith('0')) return null
    value = ((value << 8) | octet) >>> 0
  }
  return value
}

export function isBlockedIpv4(ip: string): boolean {
  const n = parseIpv4ToUint32(ip)
  if (n === null) return true

  // 0.0.0.0/8 (unspecified / "this network")
  if (n >>> 24 === 0) return true
  // 10.0.0.0/8 (RFC1918)
  if (n >>> 24 === 10) return true
  // 100.64.0.0/10 (CGNAT)
  if ((n & 0xffc00000) >>> 0 === 0x64400000) return true
  // 127.0.0.0/8 (loopback)
  if (n >>> 24 === 127) return true
  // 169.254.0.0/16 (link-local)
  if (n >>> 16 === 0xa9fe) return true
  // 172.16.0.0/12 (RFC1918)
  if ((n & 0xfff00000) >>> 0 === 0xac100000) return true
  // 192.168.0.0/16 (RFC1918)
  if (n >>> 16 === 0xc0a8) return true
  // 224.0.0.0/4 (multicast) & 240.0.0.0/4 (reserved / broadcast)
  if (n >>> 28 >= 14) return true

  return false
}

function parseIpv6ToHextets(rawIp: string): number[] | null {
  if (rawIp.includes('%')) return null
  let ip = rawIp.toLowerCase()

  // Expand trailing dotted-quad IPv4 form (e.g. ::ffff:127.0.0.1) into two hextets.
  const lastColon = ip.lastIndexOf(':')
  if (lastColon !== -1 && ip.slice(lastColon + 1).includes('.')) {
    const ipv4 = parseIpv4ToUint32(ip.slice(lastColon + 1))
    if (ipv4 === null) return null
    const hi = ((ipv4 >>> 16) & 0xffff).toString(16)
    const lo = (ipv4 & 0xffff).toString(16)
    ip = `${ip.slice(0, lastColon + 1)}${hi}:${lo}`
  }

  const doubleColonParts = ip.split('::')
  if (doubleColonParts.length > 2) return null

  const parseSide = (side: string): number[] | null => {
    if (side === '') return []
    const tokens = side.split(':')
    const out: number[] = []
    for (const token of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(token)) return null
      out.push(Number.parseInt(token, 16))
    }
    return out
  }

  if (doubleColonParts.length === 1) {
    const groups = parseSide(doubleColonParts[0]!)
    return groups && groups.length === 8 ? groups : null
  }

  const left = parseSide(doubleColonParts[0]!)
  const right = parseSide(doubleColonParts[1]!)
  if (!left || !right) return null
  const missing = 8 - (left.length + right.length)
  if (missing < 1) return null
  return [...left, ...new Array<number>(missing).fill(0), ...right]
}

export function isBlockedIpv6(ip: string): boolean {
  const h = parseIpv6ToHextets(ip)
  if (h === null) return true

  // ::/96 covers unspecified (::), loopback (::1), and IPv4-compatible IPv6 addresses.
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
    return true
  }
  // ::ffff:0:0/96 (IPv4-mapped IPv6)
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff) {
    return true
  }
  // fe80::/10 (link-local)
  if ((h[0]! & 0xffc0) === 0xfe80) return true
  // fc00::/7 (ULA)
  if ((h[0]! & 0xfe00) === 0xfc00) return true
  // ff00::/8 (multicast)
  if ((h[0]! & 0xff00) === 0xff00) return true

  return false
}

export function isBlockedIpAddress(ip: string): boolean {
  const trimmed = ip.trim().replace(/^\[/, '').replace(/\]$/, '')
  if (trimmed.includes('%')) return true
  const version = isIP(trimmed)
  if (version === 4) return isBlockedIpv4(trimmed)
  if (version === 6) return isBlockedIpv6(trimmed)
  // Fallback for non-canonical IPv6 with embedded IPv4 or malformed literals.
  if (trimmed.includes(':')) return isBlockedIpv6(trimmed)
  return true
}

/** Validates HTTPS-only, port 443/default-only, no userinfo, and resolves DNS to reject private/special IPs. */
export async function assertSafeRemoteImageUrl(
  rawUrl: string,
  dnsLookup: DnsLookupFn = defaultAllLookup
): Promise<URL> {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new SsrfImageError('invalid_url', rawUrl, `Malformed image URL: ${rawUrl}`)
  }

  if (parsed.protocol !== 'https:') {
    throw new SsrfImageError(
      'insecure_scheme',
      rawUrl,
      `Image URL must use https: scheme, got ${parsed.protocol}`
    )
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new SsrfImageError(
      'userinfo_forbidden',
      rawUrl,
      'Image URL must not contain embedded userinfo credentials'
    )
  }
  if (parsed.port !== '' && parsed.port !== '443') {
    throw new SsrfImageError(
      'disallowed_port',
      rawUrl,
      `Image URL must use default port or 443, got :${parsed.port}`
    )
  }

  const hostname = parsed.hostname.replace(/^\[/, '').replace(/\]$/, '').trim()
  if (!hostname) {
    throw new SsrfImageError('invalid_url', rawUrl, `Image URL missing hostname: ${rawUrl}`)
  }

  if (isIP(hostname) !== 0 || hostname.includes(':')) {
    if (isBlockedIpAddress(hostname)) {
      throw new SsrfImageError(
        'blocked_ip',
        rawUrl,
        `Refusing blocked literal IP address "${hostname}"`
      )
    }
    return parsed
  }

  let resolved: readonly DnsAddressRecord[]
  try {
    resolved = await dnsLookup(hostname)
  } catch (error) {
    throw new SsrfImageError(
      'dns_resolution_failed',
      rawUrl,
      `DNS resolution failed for "${hostname}": ${error instanceof Error ? error.message : String(error)}`
    )
  }

  if (resolved.length === 0) {
    throw new SsrfImageError(
      'dns_resolution_failed',
      rawUrl,
      `DNS resolution returned no addresses for "${hostname}"`
    )
  }

  for (const record of resolved) {
    if (isBlockedIpAddress(record.address)) {
      throw new SsrfImageError(
        'blocked_ip',
        rawUrl,
        `Refusing "${hostname}" resolving to blocked IP address "${record.address}"`
      )
    }
  }

  return parsed
}

async function readBoundedResponseBytes(
  response: Response,
  url: string,
  maxBytes: number
): Promise<Uint8Array> {
  const contentLengthRaw = response.headers.get('content-length')
  if (contentLengthRaw !== null) {
    const contentLength = Number(contentLengthRaw)
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      throw new SsrfImageError(
        'size_out_of_bounds',
        url,
        `Declared Content-Length ${contentLength} exceeds ${maxBytes} byte limit`
      )
    }
  }

  if (!response.body) {
    const buf = new Uint8Array(await response.arrayBuffer())
    if (buf.byteLength < MIN_PRODUCT_IMAGE_CANDIDATE_BYTES || buf.byteLength > maxBytes) {
      throw new SsrfImageError(
        'size_out_of_bounds',
        url,
        `Image byte size ${buf.byteLength} outside [${MIN_PRODUCT_IMAGE_CANDIDATE_BYTES}, ${maxBytes}]`
      )
    }
    return buf
  }

  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel()
        throw new SsrfImageError(
          'size_out_of_bounds',
          url,
          `Streamed image size exceeded ${maxBytes} byte limit`
        )
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }

  if (total < MIN_PRODUCT_IMAGE_CANDIDATE_BYTES) {
    throw new SsrfImageError(
      'size_out_of_bounds',
      url,
      `Image size ${total} bytes is below minimum ${MIN_PRODUCT_IMAGE_CANDIDATE_BYTES} bytes`
    )
  }

  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return merged
}

/**
 * Validates raw candidate product image bytes using magic-byte sniffing (ignoring Content-Type),
 * byte size bounds (`2 KiB..5 MiB`), dimensions (`200..4096`), and aspect ratio (`0.33..3.0`).
 */
export function validateProductImageBytes(
  bytes: Uint8Array,
  url: string
): Omit<SsrfValidatedImage, 'bytes' | 'finalUrl'> {
  if (
    bytes.byteLength < MIN_PRODUCT_IMAGE_CANDIDATE_BYTES ||
    bytes.byteLength > MAX_PRODUCT_IMAGE_CANDIDATE_BYTES
  ) {
    throw new SsrfImageError(
      'size_out_of_bounds',
      url,
      `Image size ${bytes.byteLength} bytes outside [${MIN_PRODUCT_IMAGE_CANDIDATE_BYTES}, ${MAX_PRODUCT_IMAGE_CANDIDATE_BYTES}]`
    )
  }

  const mimeType = sniffMagicMimeType(bytes)
  if (mimeType === null) {
    throw new SsrfImageError(
      'invalid_magic_bytes',
      url,
      'Unrecognized image magic bytes (expected JPEG, PNG, or WebP)'
    )
  }

  const dims = probeAnyImageDimensions(bytes, mimeType)
  if (
    !dims ||
    dims.width < MIN_PRODUCT_IMAGE_DIMENSION ||
    dims.width > MAX_PRODUCT_IMAGE_DIMENSION ||
    dims.height < MIN_PRODUCT_IMAGE_DIMENSION ||
    dims.height > MAX_PRODUCT_IMAGE_DIMENSION
  ) {
    throw new SsrfImageError(
      'invalid_dimensions',
      url,
      `Image dimensions ${dims ? `${dims.width}x${dims.height}` : 'unknown'} outside ${MIN_PRODUCT_IMAGE_DIMENSION}..${MAX_PRODUCT_IMAGE_DIMENSION}`
    )
  }

  const aspect = dims.width / dims.height
  if (aspect < MIN_PRODUCT_IMAGE_ASPECT_RATIO || aspect > MAX_PRODUCT_IMAGE_ASPECT_RATIO) {
    throw new SsrfImageError(
      'aspect_ratio_out_of_bounds',
      url,
      `Image aspect ratio ${aspect.toFixed(3)} outside [${MIN_PRODUCT_IMAGE_ASPECT_RATIO}, ${MAX_PRODUCT_IMAGE_ASPECT_RATIO}]`
    )
  }

  return {
    sha256Hex: sha256BytesHex(bytes),
    mimeType,
    sizeBytes: bytes.byteLength,
    width: dims.width,
    height: dims.height,
  }
}

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308
}

/**
 * Downloads a remote product image safely:
 * - HTTPS only, port 443 only, no userinfo
 * - DNS validation blocking RFC1918, loopback, link-local, CGNAT, ULA, unspecified, IPv4-mapped IPv6
 * - Manual redirect validation up to 3 hops
 * - 10s timeout, 2 KiB .. 5 MiB size bounds, magic bytes, 200..4096 px, aspect 0.33..3.0
 */
export async function downloadAndValidateProductImage(
  rawUrl: string,
  options: SsrfDownloadOptions = {}
): Promise<SsrfValidatedImage> {
  const fetchFn = options.fetch ?? fetch
  const dnsLookup = options.dnsLookup ?? defaultAllLookup
  const timeoutMs = options.timeoutMs ?? DEFAULT_IMAGE_DOWNLOAD_TIMEOUT_MS
  const maxRedirects = options.maxRedirects ?? MAX_IMAGE_REDIRECT_HOPS

  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  const combinedSignal = options.signal
    ? AbortSignal.any([options.signal, timeoutSignal])
    : timeoutSignal

  let currentUrl = rawUrl

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const validatedUrl = await assertSafeRemoteImageUrl(currentUrl, dnsLookup)
    const response = await fetchFn(validatedUrl.toString(), {
      method: 'GET',
      redirect: 'manual',
      headers: {
        Accept: 'image/jpeg, image/png, image/webp;q=0.9',
        'User-Agent': DEFAULT_ENRICHMENT_USER_AGENT,
      },
      signal: combinedSignal,
    })

    if (isRedirectStatus(response.status)) {
      if (hop >= maxRedirects) {
        throw new SsrfImageError(
          'too_many_redirects',
          currentUrl,
          `Image download exceeded maximum ${maxRedirects} redirect hops`
        )
      }
      const location = response.headers.get('location')
      if (!location || !location.trim()) {
        throw new SsrfImageError(
          'missing_redirect_location',
          currentUrl,
          `Redirect HTTP ${response.status} missing Location header`
        )
      }
      currentUrl = new URL(location, validatedUrl).toString()
      continue
    }

    if (!response.ok) {
      throw new SsrfImageError(
        'http_status',
        currentUrl,
        `Image download failed with HTTP ${response.status}`
      )
    }

    const bytes = await readBoundedResponseBytes(
      response,
      currentUrl,
      MAX_PRODUCT_IMAGE_CANDIDATE_BYTES
    )
    const meta = validateProductImageBytes(bytes, currentUrl)
    return {
      bytes,
      ...meta,
      finalUrl: validatedUrl.toString(),
    }
  }

  throw new SsrfImageError(
    'too_many_redirects',
    currentUrl,
    `Image download exceeded maximum ${maxRedirects} redirect hops`
  )
}
