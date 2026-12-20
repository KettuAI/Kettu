// Cryptographic primitives for the web client's browser-local lock screen: PBKDF2-SHA256 key
// derivation and AES-256-GCM authenticated encryption. Uses WebCrypto on https/localhost and
// lazy-loads @noble equivalents on plain http LAN pages where crypto.subtle is absent.

import { decodeRelayBytes, encodeRelayBytes } from '@shared/remote/relay'

export const PBKDF2_ITERATIONS = 210_000
export const SALT_BYTES = 16
export const IV_BYTES = 12
export const KEY_BYTES = 32

/** Sealed IndexedDB payload encrypted with the browser lock's 256-bit data encryption key. */
export interface LockedEnvelope {
  __kettuLocked: 1
  iv: Uint8Array
  ciphertext: Uint8Array
}

export interface LockCryptoBackend {
  name: 'webcrypto' | 'noble'
  deriveKey(password: string, salt: Uint8Array, iterations: number): Promise<Uint8Array>
  encrypt(key: Uint8Array, iv: Uint8Array, plaintext: Uint8Array): Promise<Uint8Array>
  decrypt(key: Uint8Array, iv: Uint8Array, ciphertext: Uint8Array): Promise<Uint8Array>
}

export function isLockedEnvelope(value: unknown): value is LockedEnvelope {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Partial<LockedEnvelope>
  return (
    record.__kettuLocked === 1 &&
    record.iv instanceof Uint8Array &&
    record.iv.length === IV_BYTES &&
    record.ciphertext instanceof Uint8Array &&
    record.ciphertext.length >= 16
  )
}

export function randomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length)
  crypto.getRandomValues(bytes)
  return bytes
}

export function encodeKeyBase64Url(bytes: Uint8Array): string {
  return encodeRelayBytes(bytes)
}

export function decodeKeyBase64Url(encoded: string): Uint8Array | null {
  try {
    const bytes = decodeRelayBytes(encoded)
    return bytes && bytes.length === KEY_BYTES ? bytes : null
  } catch {
    return null
  }
}

function toBufferSource(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return copy.buffer
}

export const webCryptoBackend: LockCryptoBackend = {
  name: 'webcrypto',
  async deriveKey(password, salt, iterations) {
    const raw = new TextEncoder().encode(password)
    const base = await crypto.subtle.importKey('raw', toBufferSource(raw), 'PBKDF2', false, [
      'deriveBits',
    ])
    const bits = await crypto.subtle.deriveBits(
      { name: 'PBKDF2', salt: toBufferSource(salt), iterations, hash: 'SHA-256' },
      base,
      KEY_BYTES * 8,
    )
    return new Uint8Array(bits)
  },
  async encrypt(key, iv, plaintext) {
    const cryptoKey = await crypto.subtle.importKey('raw', toBufferSource(key), 'AES-GCM', false, [
      'encrypt',
    ])
    const out = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: toBufferSource(iv) },
      cryptoKey,
      toBufferSource(plaintext),
    )
    return new Uint8Array(out)
  },
  async decrypt(key, iv, ciphertext) {
    const cryptoKey = await crypto.subtle.importKey('raw', toBufferSource(key), 'AES-GCM', false, [
      'decrypt',
    ])
    const out = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: toBufferSource(iv) },
      cryptoKey,
      toBufferSource(ciphertext),
    )
    return new Uint8Array(out)
  },
}

let cachedNoble: Promise<LockCryptoBackend> | null = null

export function loadNobleBackend(): Promise<LockCryptoBackend> {
  if (!cachedNoble) {
    cachedNoble = Promise.all([
      import('@noble/hashes/pbkdf2.js'),
      import('@noble/hashes/sha2.js'),
      import('@noble/ciphers/aes.js'),
    ]).then(([{ pbkdf2Async }, { sha256 }, { gcm }]) => ({
      name: 'noble' as const,
      async deriveKey(password, salt, iterations) {
        return pbkdf2Async(sha256, new TextEncoder().encode(password), salt, {
          c: iterations,
          dkLen: KEY_BYTES,
        })
      },
      async encrypt(key, iv, plaintext) {
        return gcm(key, iv).encrypt(plaintext)
      },
      async decrypt(key, iv, ciphertext) {
        return gcm(key, iv).decrypt(ciphertext)
      },
    }))
  }
  return cachedNoble
}

export async function defaultCryptoBackend(): Promise<LockCryptoBackend> {
  if (typeof crypto !== 'undefined' && typeof crypto.subtle !== 'undefined') {
    return webCryptoBackend
  }
  return loadNobleBackend()
}

// Structured JSON codec preserving Uint8Array values (such as X25519 hostKey bytes).
const BYTES_TAG = '__kettuBytes'

function serializeValue(value: unknown): Uint8Array {
  const json = JSON.stringify(value, (_key, v: unknown) => {
    if (v instanceof Uint8Array) {
      return { [BYTES_TAG]: encodeRelayBytes(v) }
    }
    return v
  })
  return new TextEncoder().encode(json)
}

function deserializeValue(bytes: Uint8Array): unknown {
  const json = new TextDecoder().decode(bytes)
  return JSON.parse(json, (_key, v: unknown) => {
    if (
      typeof v === 'object' &&
      v !== null &&
      BYTES_TAG in v &&
      Object.keys(v).length === 1 &&
      typeof (v as Record<string, unknown>)[BYTES_TAG] === 'string'
    ) {
      const decoded = decodeRelayBytes((v as Record<string, string>)[BYTES_TAG]!)
      if (!decoded) throw new Error('Invalid encoded byte payload')
      return decoded
    }
    return v
  })
}

export async function sealJsonValue(
  key: Uint8Array,
  value: unknown,
  backend?: LockCryptoBackend,
): Promise<LockedEnvelope> {
  const cryptoBackend = backend ?? (await defaultCryptoBackend())
  const iv = randomBytes(IV_BYTES)
  const plaintext = serializeValue(value)
  const ciphertext = await cryptoBackend.encrypt(key, iv, plaintext)
  return { __kettuLocked: 1, iv, ciphertext }
}

export async function openJsonValue(
  key: Uint8Array,
  envelope: LockedEnvelope,
  backend?: LockCryptoBackend,
): Promise<unknown> {
  const cryptoBackend = backend ?? (await defaultCryptoBackend())
  const plaintext = await cryptoBackend.decrypt(key, envelope.iv, envelope.ciphertext)
  return deserializeValue(plaintext)
}
