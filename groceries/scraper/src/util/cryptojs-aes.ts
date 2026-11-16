// CryptoJS AES passphrase-mode interop (issue #25, order.lottemart.co.id):
// the ordering site's Next.js server actions exchange payloads encrypted with
// `CryptoJS.AES.encrypt(str, KEY).toString()` — the library's PASSPHRASE mode,
// which is the OpenSSL "Salted__" envelope: `"Salted__" + 8-byte salt +
// AES-256-CBC(ciphertext)`, base64, with the key+IV derived from the
// passphrase+salt by OpenSSL's legacy EVP_BytesToKey (MD5 chaining).
//
// Only that 10-line legacy KDF is hand-rolled; the primitives are node:crypto
// (`createHash('md5')`, `createCipheriv`/`createDecipheriv('aes-256-cbc')`),
// the same trusted primitive library the embedding cache's sha256 digest uses
// (docs/DEPLOY.md). The `crypto-js` package was rejected: it drags a whole
// unmaintained bundle in for exactly the mode we would still be pinning by
// hand. The compatibility proof is the pinned fixture, not the comment —
// test/util/cryptojs-aes.test.ts asserts a blob CAPTURED FROM THE LIVE SERVER
// byte-exactly in BOTH directions (decrypt(blob) === plaintext AND
// encryptWithSalt(key, plaintext, capturedSalt) === blob), so a node bump or
// KDF tweak that silently changes a derived byte fails the unit test instead
// of failing a nightly.

import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'

/** The OpenSSL envelope's magic prefix, ASCII — CryptoJS emits it verbatim. */
const SALT_MAGIC = Buffer.from('Salted__', 'ascii')
/** Salt byte count: the envelope reserves exactly 8 bytes after the magic. */
const SALT_BYTES = 8
/** AES-256 key length in bytes. */
const KEY_BYTES = 32
/** CBC IV length in bytes. */
const IV_BYTES = 16

/**
 * OpenSSL EVP_BytesToKey with MD5 (the legacy KDF CryptoJS passphrase mode
 * uses): D_1 = MD5(password ‖ salt), D_i = MD5(D_{i-1} ‖ password ‖ salt);
 * the derived material is D_1 ‖ … ‖ D_n sliced to keyLen + ivLen — for
 * AES-256-CBC that is 48 bytes from three MD5 blocks (32 key + 16 IV).
 */
function evpBytesToKey(password: Buffer, salt: Uint8Array): Buffer {
  const needed = KEY_BYTES + IV_BYTES
  const blocks: Buffer[] = []
  let prev = Buffer.alloc(0)
  let total = 0
  while (total < needed) {
    prev = createHash('md5').update(prev).update(password).update(salt).digest()
    blocks.push(prev)
    total += prev.length
  }
  return Buffer.concat(blocks).subarray(0, needed)
}

/** The passphrase → (key, iv) split the cipher calls consume. */
function derive(key: string, salt: Uint8Array): { aesKey: Buffer; iv: Buffer } {
  const material = evpBytesToKey(Buffer.from(key, 'utf8'), salt)
  return { aesKey: material.subarray(0, KEY_BYTES), iv: material.subarray(KEY_BYTES) }
}

/** CBC ciphertext is block-aligned — an envelope without one block is junk. */
const MIN_CIPHER_BYTES = 16

/**
 * Decrypt one CryptoJS passphrase-mode blob (base64 OpenSSL envelope) to its
 * UTF-8 plaintext. Throws on any malformation — a non-`Salted__` prefix, a
 * truncated envelope, or a wrong key surfacing as a final-block failure —
 * and the CALLER classifies the throw (the plugin treats both a throw and a
 * non-`Salted__` input as a decrypt failure, a page-level churn anomaly).
 * Line whitespace in the base64 is tolerated: the server's flight chunks may
 * wrap the blob across lines (see the plugin's flight parser).
 */
export function decryptCryptoJsAes(key: string, blobBase64: string): string {
  const blob = Buffer.from(blobBase64, 'base64')
  if (blob.length < SALT_MAGIC.length + SALT_BYTES + MIN_CIPHER_BYTES) {
    throw new Error('AES blob is too short to be an OpenSSL Salted__ envelope')
  }
  if (!blob.subarray(0, SALT_MAGIC.length).equals(SALT_MAGIC)) {
    throw new Error('AES blob does not carry the OpenSSL Salted__ prefix')
  }
  const salt = blob.subarray(SALT_MAGIC.length, SALT_MAGIC.length + SALT_BYTES)
  const { aesKey, iv } = derive(key, salt)
  const decipher = createDecipheriv('aes-256-cbc', aesKey, iv)
  return Buffer.concat([
    decipher.update(blob.subarray(SALT_MAGIC.length + SALT_BYTES)),
    decipher.final(),
  ]).toString('utf8')
}

/**
 * The deterministic encrypt direction (tests + the fixed interop fixture):
 * encrypt with an EXPLICIT salt so the produced envelope is byte-exact and
 * repeatable. CryptoJS salts randomly, which is exactly why the fixture pins
 * the captured salt and asserts the full base64 — a random salt can only ever
 * prove round-trip, never byte-identity with the server's output.
 */
export function encryptCryptoJsAesWithSalt(
  key: string,
  plaintext: string,
  salt: Uint8Array
): string {
  if (salt.length !== SALT_BYTES) {
    throw new Error(`AES envelope salt must be exactly ${SALT_BYTES} bytes`)
  }
  const { aesKey, iv } = derive(key, salt)
  const cipher = createCipheriv('aes-256-cbc', aesKey, iv)
  const ciphertext = Buffer.concat([
    cipher.update(Buffer.from(plaintext, 'utf8')),
    cipher.final(),
  ])
  return Buffer.concat([SALT_MAGIC, salt, ciphertext]).toString('base64')
}

/**
 * The wire direction the plugin calls: a fresh random salt per envelope (what
 * CryptoJS.AES.encrypt does), delegated to the deterministic form. Every
 * encryption is a new salt, so the same page POSTed twice carries different
 * ciphertexts — the server decrypts either; nothing downstream compares
 * envelopes.
 */
export function encryptCryptoJsAes(key: string, plaintext: string): string {
  return encryptCryptoJsAesWithSalt(key, plaintext, randomBytes(SALT_BYTES))
}
