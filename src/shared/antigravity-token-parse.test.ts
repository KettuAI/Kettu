// Unit tests for runtime-agnostic Antigravity token file parsing and normalization.

import { describe, expect, it } from 'vitest'
import {
  decodeAgyStoredToken,
  normalizeImportedAgyToken,
  parseImportedAgyTokenFile,
  unwrapKeyringEncoding,
} from './antigravity-token-parse'

describe('antigravity token file parser', () => {
  it('normalizes a 1-element Antigravity Tools array into agy native token format', () => {
    const raw = JSON.stringify([
      {
        email: 'user@example.com',
        refresh_token: '1//tools-refresh-token',
      },
    ])

    const parsed = parseImportedAgyTokenFile(raw)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.format).toBe('tools-array')
    expect(parsed.usableCount).toBe(1)
    expect(parsed.accounts).toHaveLength(1)
    expect(parsed.accounts[0]?.email).toBe('user@example.com')

    const normalized = normalizeImportedAgyToken(raw)
    expect(normalized).not.toBeNull()
    expect(normalized?.email).toBe('user@example.com')
    expect(JSON.parse(normalized!.json)).toEqual({
      token: {
        access_token: '',
        token_type: 'Bearer',
        refresh_token: '1//tools-refresh-token',
        expiry: '1970-01-01T00:00:00.000Z',
      },
      auth_method: 'consumer',
      id_token_email: 'user@example.com',
    })
  })

  it('normalizes a flat single-object export and strips project suffixes', () => {
    const raw = JSON.stringify({
      email: 'flat@example.com',
      refreshToken: '1//flat-refresh|gcp-proj-123',
    })

    const normalized = normalizeImportedAgyToken(raw)
    expect(normalized).not.toBeNull()
    expect(normalized?.email).toBe('flat@example.com')
    const decoded = decodeAgyStoredToken(normalized!.json)
    expect(decoded?.refreshToken).toBe('1//flat-refresh')
    expect(decoded?.usable).toBe(true)
    expect(decoded?.email).toBe('flat@example.com')
  })

  it('parses multi-account Antigravity Tools arrays with mixed usable, unnamed, and invalid entries', () => {
    const raw = JSON.stringify([
      { email: 'first@example.com', refresh_token: '1//first' },
      { email: 'second@example.com', refresh_token: '1//second' },
      { refresh_token: '1//unnamed' },
      { email: 'broken@example.com', refresh_token: '' },
    ])

    const parsed = parseImportedAgyTokenFile(raw)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.format).toBe('tools-array')
    expect(parsed.accounts).toHaveLength(4)
    expect(parsed.usableCount).toBe(3)
    expect(parsed.accounts[2]?.email).toBeNull()
    expect(parsed.accounts[2]?.usable).toBe(true)
    expect(parsed.accounts[3]?.email).toBe('broken@example.com')
    expect(parsed.accounts[3]?.usable).toBe(false)
    expect(parsed.accounts[3]?.normalizedJson).toBeNull()

    // Ambiguous multi-account payload refuses implicit normalization unless accountIndex is chosen.
    expect(normalizeImportedAgyToken(raw)).toBeNull()
    expect(normalizeImportedAgyToken(raw, { accountIndex: 3 })).toBeNull()

    const chosen = normalizeImportedAgyToken(raw, { accountIndex: 1 })
    expect(chosen?.email).toBe('second@example.com')
    expect(decodeAgyStoredToken(chosen!.json)?.refreshToken).toBe('1//second')
  })

  it('parses OpenCode Sync v3 { version, accounts } files with camelCase refreshToken', () => {
    const raw = JSON.stringify({
      version: 3,
      accounts: [
        { email: 'alpha@example.com', refreshToken: '1//alpha|proj-a' },
        { email: 'beta@example.com', refreshToken: '1//beta' },
      ],
    })

    const parsed = parseImportedAgyTokenFile(raw)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.format).toBe('opencode-v3')
    expect(parsed.accounts).toHaveLength(2)
    expect(parsed.usableCount).toBe(2)

    const picked = normalizeImportedAgyToken(raw, { accountIndex: 0 })
    expect(picked?.email).toBe('alpha@example.com')
    expect(decodeAgyStoredToken(picked!.json)?.refreshToken).toBe('1//alpha')
  })

  it('reports precise failure reasons for invalid JSON, empty lists, and missing tokens', () => {
    expect(parseImportedAgyTokenFile('not json')).toEqual({
      ok: false,
      reason: 'invalid-json',
      totalCount: 0,
    })
    expect(parseImportedAgyTokenFile('[]')).toEqual({
      ok: false,
      reason: 'empty-list',
      totalCount: 0,
    })
    expect(parseImportedAgyTokenFile(JSON.stringify({ version: 3, accounts: [] }))).toEqual({
      ok: false,
      reason: 'empty-list',
      totalCount: 0,
    })
    expect(
      parseImportedAgyTokenFile(JSON.stringify([{ email: 'a@x.com' }, { email: 'b@x.com' }])),
    ).toEqual({
      ok: false,
      reason: 'no-usable-token',
      totalCount: 2,
    })
  })

  it('unwraps go-keyring hex and base64 prefixes without Node Buffer', () => {
    const plain = JSON.stringify({
      token: { refresh_token: '1//hex-ref', access_token: 'ya29.hex' },
      id_token_email: 'hex@example.com',
    })
    const hex = Array.from(new TextEncoder().encode(plain))
      .map((byte) => byte.toString(16).padStart(2, '0'))
      .join('')
    expect(unwrapKeyringEncoding(`go-keyring-encoded:${hex}`)).toBe(plain)
    expect(decodeAgyStoredToken(`go-keyring-encoded:${hex}`)?.email).toBe('hex@example.com')
  })
})
