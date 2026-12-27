// Pure-JS SSH key parsing helpers loaded lazily so startup never pulls `ssh2` into memory.

import { createHash } from 'node:crypto'
import { utils as sshUtils } from 'ssh2'
import { formatHostKeyFingerprint } from './ssh-secrets'

const MAX_KEY_BYTES = 64 * 1024
const MAX_PUBLIC_KEY_BYTES = 16 * 1024
const SHA256_FINGERPRINT_RE = /^SHA256:([A-Za-z0-9+/]+={0,2})$/i

export interface DerivedKeyInfo {
  algorithm: string
  fingerprint: string
}

/**
 * Validates an OpenSSH/PEM private key (and optional passphrase) using ssh2's pure-JS parser and
 * derives its public key algorithm and SHA-256 fingerprint without writing any temporary file.
 */
export function deriveSshKeyFingerprint(privateKey: string, passphrase?: string): DerivedKeyInfo {
  const trimmed = privateKey.trim()
  if (!trimmed) throw new Error('Private key is empty.')
  if (Buffer.byteLength(trimmed, 'utf8') > MAX_KEY_BYTES) {
    throw new Error('Private key exceeds the 64 KB limit.')
  }
  const parsed = sshUtils.parseKey(trimmed, passphrase || undefined)
  if (parsed instanceof Error) {
    throw new Error(`Invalid private key or passphrase: ${parsed.message}`)
  }
  const first = Array.isArray(parsed) ? parsed[0] : parsed
  if (!first) throw new Error('No key found in private key input.')
  const pubBlob = first.getPublicSSH()
  const digest = createHash('sha256').update(pubBlob).digest('base64').replace(/=+$/, '')
  return {
    algorithm: first.type || 'ssh-key',
    fingerprint: `SHA256:${digest}`,
  }
}

export interface ParsedPublicKeyFilter {
  normalized: string
  algorithm?: string
  fingerprint: string
}

/**
 * Validates an SSH agent public-key filter (OpenSSH public key line or `SHA256:...` fingerprint)
 * and rejects private keys so secret key material never lands in plaintext metadata.
 */
export function parseSshPublicKeyFilter(raw: string): ParsedPublicKeyFilter {
  const trimmed = raw.trim()
  if (!trimmed) {
    throw new Error('Public key filter is empty.')
  }
  if (Buffer.byteLength(trimmed, 'utf8') > MAX_PUBLIC_KEY_BYTES) {
    throw new Error('Public key exceeds the 16 KB limit.')
  }
  if (/PRIVATE KEY/i.test(trimmed)) {
    throw new Error('Paste an OpenSSH public key or SHA256 fingerprint here, not a private key.')
  }

  const fpMatch = SHA256_FINGERPRINT_RE.exec(trimmed)
  if (fpMatch) {
    const rawBase64 = fpMatch[1]!
    const digestBuf = Buffer.from(rawBase64, 'base64')
    const canonical = digestBuf.toString('base64').replace(/=+$/, '')
    if (digestBuf.length !== 32 || canonical !== rawBase64.replace(/=+$/, '')) {
      throw new Error('Invalid SHA256 SSH key fingerprint.')
    }
    const fingerprint = `SHA256:${canonical}`
    return { normalized: fingerprint, fingerprint }
  }

  const parsed = sshUtils.parseKey(trimmed)
  if (parsed instanceof Error) {
    throw new Error(`Invalid SSH public key or SHA256 fingerprint: ${parsed.message}`)
  }
  const first = Array.isArray(parsed) ? parsed[0] : parsed
  if (!first) {
    throw new Error('No public key found in input.')
  }
  if (first.isPrivateKey()) {
    throw new Error('Paste an OpenSSH public key or SHA256 fingerprint here, not a private key.')
  }
  const pubBlob = first.getPublicSSH()
  return {
    normalized: trimmed,
    algorithm: first.type || 'ssh-key',
    fingerprint: formatHostKeyFingerprint(pubBlob),
  }
}
