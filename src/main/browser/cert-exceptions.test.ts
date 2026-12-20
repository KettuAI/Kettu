import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  BrowserCertExceptions,
  MAX_CERT_EXCEPTIONS,
  buildBrowserCertError,
  certFingerprintSha256,
  normalizeCertErrorCode,
  normalizeSha256Fingerprint,
} from './cert-exceptions'

function sha256Pair(seed: string): { hex: string; electron: string } {
  const digest = createHash('sha256').update(seed).digest()
  const hex = Array.from(digest, (b) => b.toString(16).padStart(2, '0').toUpperCase()).join(':')
  const electron = `sha256/${digest.toString('base64')}`
  return { hex, electron }
}

describe('BrowserCertExceptions and fingerprint matching (#3536)', () => {
  const fpA = sha256Pair('cert-a')
  const fpB = sha256Pair('cert-b')

  it('normalizes Electron sha256/<base64> and hex fingerprints into canonical uppercase colon-hex', () => {
    expect(normalizeSha256Fingerprint(fpA.electron)).toBe(fpA.hex)
    expect(normalizeSha256Fingerprint(fpA.hex.toLowerCase())).toBe(fpA.hex)
    expect(normalizeSha256Fingerprint(`sha256:${fpA.hex.replaceAll(':', '')}`)).toBe(fpA.hex)
    expect(certFingerprintSha256({ data: '', fingerprint: fpA.electron })).toBe(fpA.hex)

    // Real X.509 PEM certificate data matches Electron's sha256/<base64> fingerprint identically.
    const testPem = [
      '-----BEGIN CERTIFICATE-----',
      'MIIBYjCCAQigAwIBAgIUIRPVnJpwfqixDOwGgINnvHGPgt8wCgYIKoZIzj0EAwIw',
      'FzEVMBMGA1UEAwwMMTkyLjE2OC4xLjUwMB4XDTI2MTIyMDIwNDMwM1oXDTM2MTIx',
      'NzIwNDMwM1owFzEVMBMGA1UEAwwMMTkyLjE2OC4xLjUwMFkwEwYHKoZIzj0CAQYI',
      'KoZIzj0DAQcDQgAEeJ+sxIAXmgo53eFxvtRgWqLD5HbOBLVtvGewog+bHBiagHpn',
      'rsT5JNHXnCk+Z8V+dmzmFA0hCttoBwvRMDN8YqMyMDAwHQYDVR0OBBYEFDFvRAXx',
      'ObkKGUpMkgU33xtPxGSRMA8GA1UdEwEB/wQFMAMBAf8wCgYIKoZIzj0EAwIDSAAw',
      'RQIhAKq4KDnGTCEvxXOatN2mVUa8EJXCN91peN4yzHyqHaWYAiBuioVZEFGl1fsv',
      '/VgtZaAihYJtbvXVJemMW0fs/yGuqg==',
      '-----END CERTIFICATE-----',
    ].join('\n')
    const expectedPemFp =
      '10:29:D4:80:7C:F4:47:5B:71:01:45:50:65:8F:46:8C:F2:5A:27:A6:17:07:52:A8:FA:AD:FA:AA:89:7C:B3:10'
    const electronPemFp = 'sha256/ECnUgHz0R1txAUVQZY9GjPJaJ6YXB1Ko+q36qol8sxA='
    expect(certFingerprintSha256({ data: testPem, fingerprint: '' })).toBe(expectedPemFp)
    expect(certFingerprintSha256({ data: '', fingerprint: electronPemFp })).toBe(expectedPemFp)
    // PEM `data` takes precedence over mismatched `fingerprint` strings.
    expect(certFingerprintSha256({ data: testPem, fingerprint: fpB.electron })).toBe(expectedPemFp)

    // Invalid / truncated / non-SHA-256 inputs fail closed.
    expect(normalizeSha256Fingerprint('')).toBeNull()
    expect(normalizeSha256Fingerprint('sha256/not-valid-base64!!!')).toBeNull()
    expect(normalizeSha256Fingerprint('sha256/AAAA')).toBeNull()
    expect(normalizeSha256Fingerprint('deadbeef')).toBeNull()
    expect(certFingerprintSha256({ data: 'not a pem', fingerprint: '' })).toBeNull()
  })

  it('requires an exact (origin, sha256) match and rejects different origins or ports', () => {
    const store = new BrowserCertExceptions()
    const granted = store.grant({
      origin: 'https://192.168.1.50:8443',
      fingerprint: fpA.electron,
      subject: '192.168.1.50',
      issuer: 'Internal CA',
      validStart: 1_700_000_000_000,
      validExpiry: 1_800_000_000_000,
      error: 'net::ERR_CERT_AUTHORITY_INVALID',
    })
    expect(granted).not.toBeNull()
    expect(granted?.fingerprint).toBe(fpA.hex)
    expect(granted?.error).toBe('ERR_CERT_AUTHORITY_INVALID')

    // Exact (origin, sha256) matches (including equivalent sha256/<base64> or hex representations).
    expect(store.check('https://192.168.1.50:8443', fpA.hex)).toEqual({
      allowed: true,
      exception: granted,
    })
    expect(store.check('https://192.168.1.50:8443', fpA.electron)).toEqual({
      allowed: true,
      exception: granted,
    })

    // Different port or host does NOT match and does NOT invalidate the original origin.
    expect(store.check('https://192.168.1.50:9443', fpA.hex)).toEqual({
      allowed: false,
      invalidated: false,
    })
    expect(store.check('https://192.168.1.51:8443', fpA.hex)).toEqual({
      allowed: false,
      invalidated: false,
    })
    expect(store.check('https://192.168.1.50', fpA.hex)).toEqual({
      allowed: false,
      invalidated: false,
    })
    expect(store.get('https://192.168.1.50:8443')).toEqual(granted)
  })

  it('rejects a rotated certificate fingerprint and immediately invalidates the stale exception', () => {
    const store = new BrowserCertExceptions()
    store.grant({
      origin: 'https://192.168.1.50:8443',
      fingerprint: fpA.hex,
      subject: '192.168.1.50',
      issuer: 'Self-signed',
      validStart: null,
      validExpiry: null,
      error: 'ERR_CERT_AUTHORITY_INVALID',
    })

    // Server rotates certificate to fpB: rejected AND immediately invalidates fpA.
    expect(store.check('https://192.168.1.50:8443', fpB.hex)).toEqual({
      allowed: false,
      invalidated: true,
    })
    expect(store.get('https://192.168.1.50:8443')).toBeNull()
    // Replaying old fpA is now rejected too until explicitly re-approved.
    expect(store.check('https://192.168.1.50:8443', fpA.hex)).toEqual({
      allowed: false,
      invalidated: false,
    })
  })

  it('revokes immediately and keeps exceptions strictly in-memory with bounded size', () => {
    const store = new BrowserCertExceptions()
    store.grant({
      origin: 'https://10.0.0.10:3000',
      fingerprint: fpA.hex,
      subject: '10.0.0.10',
      issuer: 'Internal CA',
      validStart: null,
      validExpiry: null,
      error: 'ERR_CERT_AUTHORITY_INVALID',
    })
    expect(store.revoke('https://10.0.0.10:3000')).toBe(true)
    expect(store.revoke('https://10.0.0.10:3000')).toBe(false)
    expect(store.check('https://10.0.0.10:3000', fpA.hex)).toEqual({
      allowed: false,
      invalidated: false,
    })

    // Non-HTTPS origins are always refused.
    expect(
      store.grant({
        origin: 'http://192.168.1.1:8080',
        fingerprint: fpA.hex,
        subject: 'x',
        issuer: 'y',
        validStart: null,
        validExpiry: null,
        error: 'ERR_CERT_AUTHORITY_INVALID',
      }),
    ).toBeNull()

    // Fresh store (simulating app restart) starts completely empty.
    const restarted = new BrowserCertExceptions()
    expect(restarted.size).toBe(0)

    // Bounded capacity prevents unbounded memory growth.
    for (let i = 0; i < MAX_CERT_EXCEPTIONS + 10; i++) {
      store.grant({
        origin: `https://10.0.0.1:${10000 + i}`,
        fingerprint: fpA.hex,
        subject: 'host',
        issuer: 'ca',
        validStart: null,
        validExpiry: null,
        error: 'ERR_CERT_AUTHORITY_INVALID',
      })
    }
    expect(store.size).toBe(MAX_CERT_EXCEPTIONS)
    expect(store.clear()).toBe(true)
    expect(store.size).toBe(0)
  })

  it('sanitizes certificate details and strips net:: prefix from error codes', () => {
    expect(normalizeCertErrorCode('net::ERR_CERT_DATE_INVALID')).toBe('ERR_CERT_DATE_INVALID')
    expect(normalizeCertErrorCode('')).toBe('ERR_CERT_INVALID')

    const built = buildBrowserCertError({
      id: 7,
      url: 'https://192.168.1.50:3000/api',
      origin: 'https://192.168.1.50:3000',
      error: 'net::ERR_CERT_AUTHORITY_INVALID',
      fingerprint: fpA.hex,
      certificate: {
        subjectName: '192.168.1.50',
        subject: {
          commonName: '192.168.1.50',
          organizations: ['Acme Corp'],
          organizationUnits: [],
          locality: '',
          state: '',
          country: '',
        },
        issuerName: 'Acme Root CA',
        issuer: {
          commonName: 'Acme Root CA',
          organizations: ['Acme Corp'],
          organizationUnits: [],
          locality: '',
          state: '',
          country: '',
        },
        validStart: 1_700_000_000,
        validExpiry: 1_800_000_000,
      },
    })

    expect(built).toEqual({
      id: 7,
      url: 'https://192.168.1.50:3000/api',
      origin: 'https://192.168.1.50:3000',
      error: 'ERR_CERT_AUTHORITY_INVALID',
      subject: '192.168.1.50 (Acme Corp)',
      issuer: 'Acme Root CA (Acme Corp)',
      validStart: 1_700_000_000_000,
      validExpiry: 1_800_000_000_000,
      fingerprint: fpA.hex,
    })
  })
})
