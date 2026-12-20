// In-memory per-(origin, certificate SHA-256 fingerprint) TLS exceptions for the built-in browser.
// Never persisted to disk, never global, and invalidated immediately when a server presents a
// different certificate fingerprint or when the user revokes the exception.

import { createHash, X509Certificate } from 'node:crypto'
import type { Certificate, CertificatePrincipal } from 'electron'
import {
  BROWSER_CERT_LIMITS,
  type BrowserCertError,
  type BrowserCertException,
} from '@shared/browser'
import { originOf } from './origins'

/** Maximum simultaneous in-memory certificate exceptions retained in one app run. */
export const MAX_CERT_EXCEPTIONS = 128

const PEM_CERT_RE = /-----BEGIN CERTIFICATE-----([\s\S]+?)-----END CERTIFICATE-----/
const BASE64_BODY_RE = /^[A-Za-z0-9+/]+=*$/
const HEX_64_RE = /^[0-9a-f]{64}$/i
// Strip ASCII control characters from untrusted certificate principal fields.
// eslint-disable-next-line no-control-regex -- intentionally removes control characters from untrusted X.509 fields
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]+/g

function formatDigestHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0').toUpperCase()).join(':')
}

/**
 * Normalizes a SHA-256 certificate fingerprint from either Electron's `sha256/<base64>` form or a
 * 64-character hex string (with optional `sha256:` prefix and colons/spaces) into canonical
 * uppercase colon-separated hex (`AA:BB:...`). Returns `null` when invalid.
 */
export function normalizeSha256Fingerprint(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null

  if (/^sha256\//i.test(trimmed)) {
    const b64 = trimmed.slice(7).trim()
    if (!b64 || !BASE64_BODY_RE.test(b64)) return null
    const decoded = Buffer.from(b64, 'base64')
    if (decoded.length !== 32) return null
    if (decoded.toString('base64').replace(/=+$/, '') !== b64.replace(/=+$/, '')) return null
    return formatDigestHex(decoded)
  }

  const hexBody = trimmed.replace(/^sha-?256:/i, '').replace(/[:\s-]/g, '')
  if (!HEX_64_RE.test(hexBody)) return null
  const upper = hexBody.toUpperCase()
  return upper.match(/.{2}/g)?.join(':') ?? null
}

/**
 * Computes the canonical uppercase colon-separated SHA-256 fingerprint of an Electron `Certificate`.
 * Prefers hashing the PEM certificate payload (`data`), falling back to `certificate.fingerprint`.
 * Returns `null` when no valid 32-byte SHA-256 fingerprint can be derived (fail closed).
 */
export function certFingerprintSha256(
  certificate: Pick<Certificate, 'data' | 'fingerprint'> | null | undefined,
): string | null {
  if (!certificate) return null
  if (typeof certificate.data === 'string' && certificate.data.trim().length > 0) {
    try {
      const x509 = new X509Certificate(certificate.data)
      const normalized = normalizeSha256Fingerprint(x509.fingerprint256)
      if (normalized) return normalized
    } catch {
      const match = PEM_CERT_RE.exec(certificate.data)
      if (match?.[1]) {
        const b64 = match[1].replace(/\s+/g, '')
        if (b64.length > 0 && BASE64_BODY_RE.test(b64)) {
          const der = Buffer.from(b64, 'base64')
          if (der.length > 0) {
            const digest = createHash('sha256').update(der).digest()
            return formatDigestHex(digest)
          }
        }
      }
    }
  }
  return normalizeSha256Fingerprint(certificate.fingerprint)
}

/** Returns canonical `https://...` origin for `value`, or `null` for non-HTTPS/malformed values. */
export function httpsOriginOf(value: string): string | null {
  const origin = originOf(value)
  if (!origin || !origin.startsWith('https://')) return null
  return origin
}

function clampField(value: string, max: number): string {
  const cleaned = value.replace(CONTROL_CHARS_RE, ' ').trim()
  return cleaned.length > max ? cleaned.slice(0, max) : cleaned
}

/** Strips optional Chromium `net::` prefix and bounds untrusted error code text. */
export function normalizeCertErrorCode(error: unknown): string {
  if (typeof error !== 'string') return 'ERR_CERT_INVALID'
  const cleaned = clampField(error.trim().replace(/^net::/i, ''), BROWSER_CERT_LIMITS.error)
  return cleaned || 'ERR_CERT_INVALID'
}

function formatPrincipal(
  principal: Partial<CertificatePrincipal> | null | undefined,
  fallbackName: unknown,
): string {
  const cn = typeof principal?.commonName === 'string' ? principal.commonName.trim() : ''
  const fallback = typeof fallbackName === 'string' ? fallbackName.trim() : ''
  const org = Array.isArray(principal?.organizations)
    ? (
        principal.organizations.find(
          (item) => typeof item === 'string' && item.trim().length > 0,
        ) ?? ''
      ).trim()
    : ''
  const ou = Array.isArray(principal?.organizationUnits)
    ? (
        principal.organizationUnits.find(
          (item) => typeof item === 'string' && item.trim().length > 0,
        ) ?? ''
      ).trim()
    : ''
  const primary = cn || fallback || org || ou
  if (!primary) return ''
  const combined =
    org && org.toLowerCase() !== primary.toLowerCase() ? `${primary} (${org})` : primary
  return clampField(combined, BROWSER_CERT_LIMITS.name)
}

function toEpochMs(seconds: unknown): number | null {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return null
  return Math.round(seconds * 1000)
}

/** Builds a sanitized renderer-facing certificate error payload from an Electron `certificate-error` event. */
export function buildBrowserCertError(input: {
  id: number
  url: string
  origin: string
  error: unknown
  certificate: Partial<Certificate>
  fingerprint: string
}): BrowserCertError {
  return {
    id: input.id,
    url: clampField(input.url, BROWSER_CERT_LIMITS.url),
    origin: input.origin,
    error: normalizeCertErrorCode(input.error),
    subject: formatPrincipal(input.certificate.subject, input.certificate.subjectName),
    issuer: formatPrincipal(input.certificate.issuer, input.certificate.issuerName),
    validStart: toEpochMs(input.certificate.validStart),
    validExpiry: toEpochMs(input.certificate.validExpiry),
    fingerprint: input.fingerprint,
  }
}

export type CertExceptionCheckResult =
  { allowed: true; exception: BrowserCertException } | { allowed: false; invalidated: boolean }

/**
 * In-memory certificate exception store keyed by canonical HTTPS `origin` and pinned to a single
 * exact SHA-256 leaf certificate fingerprint.
 */
export class BrowserCertExceptions {
  private readonly entries = new Map<string, BrowserCertException>()

  get size(): number {
    return this.entries.size
  }

  /**
   * Checks whether `(origin, fingerprint)` matches an active user-granted exception.
   * If `origin` has an exception pinned to a DIFFERENT fingerprint (e.g. server rotated its
   * certificate), the stale exception is immediately invalidated and `{ allowed: false, invalidated: true }`
   * is returned.
   */
  check(origin: string, fingerprint: string): CertExceptionCheckResult {
    const canonicalOrigin = httpsOriginOf(origin)
    const canonicalFingerprint = normalizeSha256Fingerprint(fingerprint)
    if (!canonicalOrigin || !canonicalFingerprint) {
      return { allowed: false, invalidated: false }
    }
    const existing = this.entries.get(canonicalOrigin)
    if (!existing) return { allowed: false, invalidated: false }
    if (existing.fingerprint === canonicalFingerprint) {
      return { allowed: true, exception: existing }
    }
    this.entries.delete(canonicalOrigin)
    return { allowed: false, invalidated: true }
  }

  /** Records an in-memory exception pinned to `(entry.origin, entry.fingerprint)`. */
  grant(entry: BrowserCertException): BrowserCertException | null {
    const canonicalOrigin = httpsOriginOf(entry.origin)
    const canonicalFingerprint = normalizeSha256Fingerprint(entry.fingerprint)
    if (!canonicalOrigin || !canonicalFingerprint) return null
    const stored: BrowserCertException = {
      origin: canonicalOrigin,
      fingerprint: canonicalFingerprint,
      subject: clampField(entry.subject, BROWSER_CERT_LIMITS.name),
      issuer: clampField(entry.issuer, BROWSER_CERT_LIMITS.name),
      validStart: entry.validStart,
      validExpiry: entry.validExpiry,
      error: normalizeCertErrorCode(entry.error),
    }
    // Refresh insertion order and enforce bounded memory.
    this.entries.delete(canonicalOrigin)
    this.entries.set(canonicalOrigin, stored)
    while (this.entries.size > MAX_CERT_EXCEPTIONS) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.entries.delete(oldest)
    }
    return stored
  }

  /** Returns the active exception for `origin`, or `null` when none exists. */
  get(origin: string): BrowserCertException | null {
    const canonicalOrigin = httpsOriginOf(origin)
    if (!canonicalOrigin) return null
    return this.entries.get(canonicalOrigin) ?? null
  }

  /** Removes the exception for `origin`. Returns `true` if one existed and was removed. */
  revoke(origin: string): boolean {
    const canonicalOrigin = httpsOriginOf(origin)
    if (!canonicalOrigin) return false
    return this.entries.delete(canonicalOrigin)
  }

  /** Clears all in-memory exceptions. Returns `true` if any existed. */
  clear(): boolean {
    if (this.entries.size === 0) return false
    this.entries.clear()
    return true
  }
}
