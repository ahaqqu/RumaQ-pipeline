// CryptoJS AES passphrase-mode interop tests (issue #25). The FIXED vector
// (`crypto-vector.json`) was captured from the live server
// (order.lottemart.co.id, probe 2026-11-16): the response blob of a
// harga-spesial page-1 server action — plaintext, blob and the envelope's
// salt, all three pinned. Byte-exactness is asserted in BOTH directions:
//   decrypt(key, capturedBlob) === capturedPlaintext
//   encryptWithSalt(key, capturedPlaintext, capturedSalt) === capturedBlob
// The encrypt direction is what makes the fixture FIXED (CryptoJS salts
// randomly): a node bump or KDF tweak that silently changes one derived byte
// fails HERE instead of failing a nightly with undecryptable flights.

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vite-plus/test'

import {
  decryptCryptoJsAes,
  encryptCryptoJsAes,
  encryptCryptoJsAesWithSalt,
} from '../../src/util/cryptojs-aes.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

/** The live-captured (key, salt, plaintext, blob) tuple — see the file header. */
const vector = JSON.parse(
  readFileSync(path.join(__dirname, '../fixtures/lotte-grosir/crypto-vector.json'), 'utf8')
) as { key: string; saltHex: string; blob: string; plaintext: string }

/** The captured envelope's salt, hex → bytes. */
function capturedSalt(): Uint8Array {
  return Uint8Array.from(vector.saltHex.match(/../g)!.map((byte) => parseInt(byte, 16)))
}

describe('decryptCryptoJsAes — the captured interop vector', () => {
  it('decrypts the live-captured blob to its captured plaintext, byte-exact', () => {
    expect(decryptCryptoJsAes(vector.key, vector.blob)).toBe(vector.plaintext)
  })

  it('the captured plaintext is the real page-1 flight JSON (fixture provenance)', () => {
    const parsed = JSON.parse(vector.plaintext) as {
      status?: boolean
      data?: { product?: { totalItems?: number; data?: unknown[] } }
    }
    expect(parsed.status).toBe(true)
    expect(parsed.data?.product?.totalItems).toBe(790)
    expect(parsed.data?.product?.data).toHaveLength(20)
  })

  it('the captured blob is an OpenSSL envelope carrying the pinned salt', () => {
    const blob = Buffer.from(vector.blob, 'base64')
    expect(blob.subarray(0, 8).toString('ascii')).toBe('Salted__')
    expect(blob.subarray(8, 16).toString('hex')).toBe(vector.saltHex)
    expect(vector.saltHex).toMatch(/^[0-9a-f]{16}$/)
  })

  it('tolerates line-wrapped base64 — the flight may wrap the blob', () => {
    const wrapped = vector.blob.replace(/(.{76})/g, '$1\n')
    expect(wrapped).toContain('\n')
    expect(decryptCryptoJsAes(vector.key, wrapped)).toBe(vector.plaintext)
  })
})

describe('encryptCryptoJsAesWithSalt — the byte-exact encrypt direction', () => {
  it('reproduces the live-captured blob byte-exactly from the captured salt', () => {
    // The FIXED-fixture gate: every byte of the OpenSSL envelope (Salted__ +
    // salt + AES-256-CBC ciphertext, base64) must match what the server's
    // CryptoJS produced for the same (key, salt, plaintext).
    expect(encryptCryptoJsAesWithSalt(vector.key, vector.plaintext, capturedSalt())).toBe(
      vector.blob
    )
  })

  it('rejects a salt that is not exactly 8 bytes', () => {
    expect(() => encryptCryptoJsAesWithSalt(vector.key, 'x', new Uint8Array(7))).toThrow(
      /8 bytes/
    )
    expect(() => encryptCryptoJsAesWithSalt(vector.key, 'x', new Uint8Array(9))).toThrow(
      /8 bytes/
    )
  })
})

describe('encryptCryptoJsAes — the wire direction (random salt)', () => {
  it('round-trips its own output', () => {
    const plaintext = '{"str_cd":"06007","slug":"harga-spesial","page":1}'
    const blob = encryptCryptoJsAes(vector.key, plaintext)
    expect(decryptCryptoJsAes(vector.key, blob)).toBe(plaintext)
  })

  it('salts randomly — two envelopes of one plaintext differ, both decrypt', () => {
    const plaintext = '{"probe":true}'
    const first = encryptCryptoJsAes(vector.key, plaintext)
    const second = encryptCryptoJsAes(vector.key, plaintext)
    expect(first).not.toBe(second)
    expect(decryptCryptoJsAes(vector.key, first)).toBe(plaintext)
    expect(decryptCryptoJsAes(vector.key, second)).toBe(plaintext)
  })
})

describe('negative vectors — every failure throws, the caller classifies', () => {
  it('throws when one ciphertext payload byte is flipped (tamper)', () => {
    const blob = Buffer.from(vector.blob, 'base64')
    // Flip the LAST ciphertext byte (a final-block byte — the CBC padding
    // check is what catches it, the OpenSSL "bad decrypt" surface).
    blob[blob.length - 1]! ^= 0x01
    expect(() => decryptCryptoJsAes(vector.key, blob.toString('base64'))).toThrow()
  })

  it('throws on a non-Salted__ base64 body', () => {
    const notEnvelope = Buffer.from('this is not an openssl envelope at all').toString('base64')
    expect(() => decryptCryptoJsAes(vector.key, notEnvelope)).toThrow(/Salted__/)
  })

  it('throws on a truncated envelope (magic + salt, no ciphertext)', () => {
    const blob = Buffer.from(vector.blob, 'base64')
    expect(() => decryptCryptoJsAes(vector.key, blob.subarray(0, 16).toString('base64'))).toThrow(
      /Salted__/
    )
  })

  it('throws on a wrong key (CBC final-block padding failure)', () => {
    // The wrong-key failure mode the plugin relies on: AES-CBC has no auth
    // tag, but the PKCS7 padding check fails on foreign keys — a throw, not
    // silent garbage (garbage UTF-8 that survives would still be caught by
    // the flight-level JSON.parse + shape check, never published).
    expect(() => decryptCryptoJsAes(`${vector.key}x`, vector.blob)).toThrow()
  })
})
