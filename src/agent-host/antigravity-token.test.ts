// Unit tests for Antigravity token decoding, env sanitization, version gating, folder probing,
// read-only log/keychain identity, and safe file-backed import/logout.

import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  AGY_FILE_TOKEN_ENV,
  AGY_ISOLATION_MIN_VERSION,
  antigravityTokenFile,
  decodeAgyStoredToken,
  importAgyTokenText,
  parseAgyLogIdentity,
  probeAntigravityFolder,
  probeSystemKeychainAgyAccount,
  readAgyLogIdentity,
  removeAgyLocalSignIn,
  sanitizeAgyIsolatedEnv,
  snapshotKeychainToFolder,
  stripAgyFileTokenEnv,
  supportsAgyIsolation,
  unwrapKeyringEncoding,
} from './antigravity-token'
import { tempFolder } from './testing/temp'

function fakeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256' })).toString('base64url')
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  return `${header}.${body}.sig`
}

function makeStoredTokenJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    token: {
      access_token: 'ya29.test-access-token',
      token_type: 'Bearer',
      refresh_token: '1//test-refresh-token',
      expiry: '2099-01-01T00:00:00Z',
    },
    auth_method: 'oauth-personal',
    id_token_email: 'alice@example.com',
    ...overrides,
  })
}

describe('antigravity version gate and env isolation', () => {
  it('enforces agy >= 1.5.16 for file token isolation', () => {
    expect(AGY_ISOLATION_MIN_VERSION).toBe('1.5.16')
    expect(supportsAgyIsolation(null)).toBe(false)
    expect(supportsAgyIsolation('1.5.9')).toBe(false)
    expect(supportsAgyIsolation('1.5.15')).toBe(false)
    expect(supportsAgyIsolation('1.5.16')).toBe(true)
    expect(supportsAgyIsolation('1.5.20')).toBe(true)
    expect(supportsAgyIsolation('2.0.0')).toBe(true)
  })

  it('sanitizes conflicting auth and gateway env vars while preserving explicit kept keys', () => {
    const base = {
      PATH: '/usr/bin',
      HOME: '/Users/me',
      GEMINI_API_KEY: 'ambient-key',
      GOOGLE_API_KEY: 'ambient-google',
      AGY_LLM_GATEWAY_URL: 'https://gateway.example',
      GOOGLE_CLOUD_PROJECT: 'proj-1',
      CLOUD_CODE_URL: 'https://custom',
      CUSTOM_OK: '1',
    }
    const clean = sanitizeAgyIsolatedEnv(base, 'darwin')
    expect(clean[AGY_FILE_TOKEN_ENV]).toBe('1')
    expect(clean.HOME).toBe('/Users/me')
    expect(clean.CUSTOM_OK).toBe('1')
    expect(clean.GEMINI_API_KEY).toBeUndefined()
    expect(clean.GOOGLE_API_KEY).toBeUndefined()
    expect(clean.AGY_LLM_GATEWAY_URL).toBeUndefined()
    expect(clean.GOOGLE_CLOUD_PROJECT).toBeUndefined()
    expect(clean.CLOUD_CODE_URL).toBeUndefined()

    const withExplicitKey = sanitizeAgyIsolatedEnv(base, 'darwin', new Set(['GEMINI_API_KEY']))
    expect(withExplicitKey.GEMINI_API_KEY).toBe('ambient-key')
    expect(withExplicitKey.GOOGLE_API_KEY).toBeUndefined()
    expect(withExplicitKey[AGY_FILE_TOKEN_ENV]).toBe('1')
  })

  it('strips AGY_CLI_FORCE_FILE_TOKEN_STORAGE from the default agent environment', () => {
    const clean = stripAgyFileTokenEnv({ PATH: '/usr/bin', [AGY_FILE_TOKEN_ENV]: '1' }, 'darwin')
    expect(clean[AGY_FILE_TOKEN_ENV]).toBeUndefined()
    expect(clean.PATH).toBe('/usr/bin')

    const cleanWin = stripAgyFileTokenEnv(
      { agy_cli_force_file_token_storage: '1', Path: 'C:\\Windows' },
      'win32',
    )
    expect(Object.keys(cleanWin)).toEqual(['Path'])
  })
})

describe('antigravity token decoding and keyring unwrapping', () => {
  it('decodes plain JSON and go-keyring base64/gzip payloads', () => {
    const raw = makeStoredTokenJson()
    const decoded = decodeAgyStoredToken(raw)
    expect(decoded).not.toBeNull()
    expect(decoded?.email).toBe('alice@example.com')
    expect(decoded?.usable).toBe(true)
    expect(decoded?.hasRefreshToken).toBe(true)

    const wrapped = `go-keyring-base64:${Buffer.from(raw, 'utf8').toString('base64')}`
    expect(unwrapKeyringEncoding(wrapped)).toBe(raw)
    expect(decodeAgyStoredToken(wrapped)?.email).toBe('alice@example.com')
  })

  it('extracts email from an embedded id_token JWT when id_token_email is absent', () => {
    const raw = JSON.stringify({
      token: {
        access_token: 'ya29.abc',
        refresh_token: '1//ref',
        id_token: fakeJwt({ email: 'jwt-user@example.com' }),
      },
    })
    const decoded = decodeAgyStoredToken(raw)
    expect(decoded?.email).toBe('jwt-user@example.com')
    expect(decoded?.usable).toBe(true)
  })

  it('rejects expired access tokens without a refresh token', () => {
    const expired = JSON.stringify({
      token: {
        access_token: 'ya29.expired',
        expiry: '2020-01-01T00:00:00Z',
      },
    })
    const decoded = decodeAgyStoredToken(expired, Date.parse('2026-01-01T00:00:00Z'))
    expect(decoded?.usable).toBe(false)
    expect(decoded?.expired).toBe(true)
  })
})

describe('antigravity import, probe, log parsing and local sign-out', () => {
  it('imports a token file with 0600 permissions, probes folder, and removes only local files', async () => {
    const dir = await tempFolder('kettu-agy-import-')
    const imported = await importAgyTokenText(dir, makeStoredTokenJson())
    expect(imported.email).toBe('alice@example.com')

    const tokenPath = antigravityTokenFile(dir)
    const info = await stat(tokenPath)
    if (process.platform !== 'win32') {
      expect(info.mode & 0o777).toBe(0o600)
    }

    const probe = await probeAntigravityFolder(dir)
    expect(probe).toEqual({
      hasToken: true,
      usable: true,
      email: 'alice@example.com',
      hasConfig: false,
      hasSessions: false,
    })

    // Invalid JSON is rejected without clobbering existing token.
    await expect(importAgyTokenText(dir, '{"token":{}}')).rejects.toThrow(/Invalid Antigravity/)

    await removeAgyLocalSignIn(dir)
    const afterLogout = await probeAntigravityFolder(dir)
    expect(afterLogout.hasToken).toBe(false)
    expect(afterLogout.usable).toBe(false)
  })

  it('snapshots a read-only system keyring entry into an isolated folder', async () => {
    const dir = await tempFolder('kettu-agy-keychain-')
    const raw = makeStoredTokenJson({ id_token_email: 'keychain@example.com' })
    const exec = async () => ({ code: 0, stdout: raw })

    const probed = await probeSystemKeychainAgyAccount({ platform: 'darwin', exec })
    expect(probed).toEqual({ available: true, email: 'keychain@example.com' })

    const snap = await snapshotKeychainToFolder(dir, { platform: 'darwin', exec })
    expect(snap).toEqual({ email: 'keychain@example.com' })

    const saved = await readFile(antigravityTokenFile(dir), 'utf8')
    expect(decodeAgyStoredToken(saved)?.email).toBe('keychain@example.com')
  })

  it('parses observed email and file storage mode from agy log files', async () => {
    const parsed = parseAgyLogIdentity(
      [
        'I0101 00:00:01.000 composite_token_storage.go:42 Using file-based token storage at /tmp/x',
        'I0101 00:00:02.000 server_oauth.go:100 applyAuthResult: email=bob@example.com tier=PRO',
      ].join('\n'),
    )
    expect(parsed).toEqual({ email: 'bob@example.com', usesFileStorage: true })

    const dir = await tempFolder('kettu-agy-log-')
    const logDir = path.join(dir, '.gemini', 'antigravity-cli', 'log')
    await mkdir(logDir, { recursive: true })
    await writeFile(
      path.join(logDir, 'acp-20261130-120000.log'),
      'I0101 server_oauth.go:100 applyAuthResult: email=log-user@example.com\n',
    )
    expect(await readAgyLogIdentity(dir)).toEqual({
      email: 'log-user@example.com',
      usesFileStorage: null,
    })
  })
})
