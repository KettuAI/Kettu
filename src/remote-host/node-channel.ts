// Node-native compression and synchronous AES-256-GCM for remote channels. Kept under
// `src/remote-host/` so browser/web bundles never pull in `node:*` modules.

import { createCipheriv, createDecipheriv, createHash, createHmac } from 'node:crypto'
import { deflateRawSync, inflateRawSync } from 'node:zlib'
import { setCompression, type Compression } from '@shared/remote/channel'
import {
  setPrimitives,
  webCryptoPrimitives,
  type AesGcm,
  type Primitives,
} from '@shared/remote/primitives'

const AES_256_KEY_LEN = 32
const AES_GCM_TAG_LEN = 16

function toUint8Array(buf: Buffer): Uint8Array {
  // Detach from Node's shared Buffer pool slabs so callers receive an exact-sized ArrayBuffer.
  return buf.byteOffset === 0 && buf.byteLength === buf.buffer.byteLength
    ? new Uint8Array(buf.buffer)
    : new Uint8Array(buf)
}

/** Raw deflate (RFC 1951) backed by `node:zlib` instead of Web Streams (`Blob` + `Response`). */
export const nodeCompression: Compression = {
  deflate: async (body) => toUint8Array(deflateRawSync(body)),
  inflate: async (body, limit) => {
    if (limit < 0) return null
    try {
      // Node's `maxOutputLength` must be >= 1; for `limit === 0`, cap at 1 byte and check length.
      const inflated = inflateRawSync(body, { maxOutputLength: Math.max(1, limit) })
      if (inflated.length > limit) return null
      return toUint8Array(inflated)
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ERR_BUFFER_TOO_LARGE') return null
      throw error
    }
  },
}

function nodeAesGcm(key: Uint8Array): AesGcm {
  if (key.length !== AES_256_KEY_LEN) {
    throw new RangeError(`AES-256-GCM key must be ${AES_256_KEY_LEN} bytes`)
  }
  const raw = Buffer.from(key)
  return {
    seal: async (nonce, plaintext, ad) => {
      const cipher = createCipheriv('aes-256-gcm', raw, nonce, {
        authTagLength: AES_GCM_TAG_LEN,
      })
      if (ad.length > 0) cipher.setAAD(ad)
      const encrypted = cipher.update(plaintext)
      const final = cipher.final()
      const tag = cipher.getAuthTag()
      const out = new Uint8Array(encrypted.length + final.length + tag.length)
      out.set(encrypted, 0)
      if (final.length > 0) out.set(final, encrypted.length)
      out.set(tag, encrypted.length + final.length)
      return out
    },
    open: async (nonce, ciphertext, ad) => {
      if (ciphertext.length < AES_GCM_TAG_LEN) {
        throw new Error('AES-GCM ciphertext is shorter than the authentication tag')
      }
      const body = ciphertext.subarray(0, ciphertext.length - AES_GCM_TAG_LEN)
      const tag = ciphertext.subarray(ciphertext.length - AES_GCM_TAG_LEN)
      const decipher = createDecipheriv('aes-256-gcm', raw, nonce, {
        authTagLength: AES_GCM_TAG_LEN,
      })
      if (ad.length > 0) decipher.setAAD(ad)
      decipher.setAuthTag(tag)
      const decrypted = decipher.update(body)
      const final = decipher.final()
      if (final.length === 0) return toUint8Array(decrypted)
      const out = new Uint8Array(decrypted.length + final.length)
      out.set(decrypted, 0)
      out.set(final, decrypted.length)
      return out
    },
  }
}

/**
 * Noise channel primitives using synchronous `node:crypto` for hot-path AES-256-GCM and SHA-256
 * while keeping WebCrypto X25519 keys for full compatibility with existing `CryptoKey` callers.
 */
export const nodePrimitives: Primitives = {
  name: 'NodeCrypto',
  sha256: async (data) => toUint8Array(createHash('sha256').update(data).digest()),
  hmacSha256: async (key, data) => toUint8Array(createHmac('sha256', key).update(data).digest()),
  aesGcm: async (key) => nodeAesGcm(key),
  generateKeyPair: webCryptoPrimitives.generateKeyPair,
  importKeyPair: webCryptoPrimitives.importKeyPair,
  isPrivateKey: webCryptoPrimitives.isPrivateKey,
  dh: webCryptoPrimitives.dh,
}

let installed = false

/** Registers Node-native compression and crypto primitives once per remote-host process. */
export function installNodeRemoteRuntime(): void {
  if (installed) return
  installed = true
  setCompression(nodeCompression)
  setPrimitives(nodePrimitives)
}
