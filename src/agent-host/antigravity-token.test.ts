// Unit tests for Antigravity token decoding, env sanitization, version gating, folder probing,
// read-only log/keychain identity, and safe file-backed import/logout.

import { mkdir, readFile, stat, utimes, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  AGY_FILE_TOKEN_ENV,
  AGY_ISOLATION_MIN_VERSION,
  antigravityTokenFile,
  decodeAgyStoredToken,
  importAgyTokenText,
  isAgyExplicitAuthRejection,
  isAgyTokenRefreshFailure,
  isAgyTransientNetworkError,
  parseAgyLogIdentity,
  probeAntigravityFolder,
  probeSystemKeychainAgyAccount,
  readAgyLogIdentity,
  readDefaultAgyObservedIdentity,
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

  it('imports Antigravity Tools single and selected multi-account exports and rejects ambiguous arrays', async () => {
    const dir = await tempFolder('kettu-agy-tools-import-')

    const singleArray = JSON.stringify([
      { email: 'solo@example.com', refresh_token: '1//solo-refresh' },
    ])
    const importedSingle = await importAgyTokenText(dir, singleArray)
    expect(importedSingle.email).toBe('solo@example.com')
    const savedSingle = JSON.parse(await readFile(antigravityTokenFile(dir), 'utf8'))
    expect(savedSingle).toEqual({
      token: {
        access_token: '',
        token_type: 'Bearer',
        refresh_token: '1//solo-refresh',
        expiry: '1970-01-01T00:00:00.000Z',
      },
      auth_method: 'consumer',
      id_token_email: 'solo@example.com',
    })

    const multiArray = JSON.stringify([
      { email: 'first@example.com', refresh_token: '1//first-refresh' },
      { email: 'second@example.com', refresh_token: '1//second-refresh' },
    ])
    await expect(importAgyTokenText(dir, multiArray)).rejects.toThrow(
      /Multiple Antigravity accounts found \(2 \(first@example\.com, second@example\.com\)\)/,
    )

    const importedPicked = await importAgyTokenText(dir, multiArray, { accountIndex: 1 })
    expect(importedPicked.email).toBe('second@example.com')
    expect(
      decodeAgyStoredToken(await readFile(antigravityTokenFile(dir), 'utf8'))?.refreshToken,
    ).toBe('1//second-refresh')

    expect(isAgyTokenRefreshFailure('oauth2: "unauthorized_client" Unauthorized')).toBe(true)
    expect(
      isAgyTokenRefreshFailure('Error: oauth2: "invalid_grant" Token has been expired or revoked'),
    ).toBe(true)
    expect(isAgyTokenRefreshFailure('oauth2: cannot fetch token: 401 Unauthorized')).toBe(true)
    expect(isAgyExplicitAuthRejection('HTTP 403 Forbidden')).toBe(true)

    // 瞬态网络故障（超时、TLS/socket 重置、EOF、DNS、代理瞬断与 5xx）绝不能被归为凭据失效。
    const transientSamples = [
      'network timeout',
      'Post "https://oauth2.googleapis.com/token": net/http: TLS handshake timeout',
      'oauth2: cannot fetch token: 503 Service Unavailable',
      'oauth2: cannot fetch token: Post "https://oauth2.googleapis.com/token": EOF',
      'oauth2: failed to refresh token: read tcp 10.0.0.1:1234->142.250.0.1:443: connection reset by peer',
      'token refresh failed due to network error: dial tcp: lookup oauth2.googleapis.com: no such host',
      'keyringAuth: timed out after 10s, skipping keyring auth',
      'proxyconnect tcp: dial tcp 127.0.0.1:7890: connect: connection refused',
      'getaddrinfo ENOTFOUND oauth2.googleapis.com',
      'read error: ECONNRESET',
    ]
    for (const sample of transientSamples) {
      expect(isAgyTokenRefreshFailure(sample), sample).toBe(false)
      expect(isAgyExplicitAuthRejection(sample), sample).toBe(false)
    }
    for (const sample of transientSamples.slice(1)) {
      expect(isAgyTransientNetworkError(sample), sample).toBe(true)
    }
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

  it('picks the newest auth identity across acp and cli logs, including large logs and storage-only tails', async () => {
    const dir = await tempFolder('kettu-agy-log-order-')
    const logDir = path.join(dir, '.gemini', 'antigravity-cli', 'log')
    await mkdir(logDir, { recursive: true })

    // Six older cli logs must not crowd out a newer acp-server log due to lexical `cli-` > `acp-`.
    for (let i = 1; i <= 6; i++) {
      await writeFile(
        path.join(logDir, `cli-20261130_10000${i}.log`),
        `I1130 10:00:0${i}.000000 1 server_oauth.go:221] applyAuthResult: email=old-a@example.com, authMethod=consumer\n`,
      )
    }
    await writeFile(
      path.join(logDir, 'acp-server-20261201_090000-42.log'),
      'I1201 09:00:00.100000 1 server_oauth.go:221] applyAuthResult: email=new-b@example.com, authMethod=consumer\n',
    )
    // A newer log containing only a storage line without applyAuthResult must not mask the email.
    await writeFile(
      path.join(logDir, 'cli-20261201_090500.log'),
      'I1201 09:05:00.000000 1 composite_token_storage.go:42] Using file-based token storage\n',
    )
    expect(await readAgyLogIdentity(dir)).toEqual({
      email: 'new-b@example.com',
      usesFileStorage: true,
    })

    // A long-lived >64 KB acp-server log whose startup auth was yesterday must yield to a newer
    // cli log, while a re-auth appended to its tail wins over the older cli log.
    const largeDir = await tempFolder('kettu-agy-log-large-')
    const largeLogDir = path.join(largeDir, '.gemini', 'antigravity-cli', 'log')
    await mkdir(largeLogDir, { recursive: true })
    const bigAcp = path.join(largeLogDir, 'acp-server-20261130_173623-99.log')
    const padding = 'I1201 05:00:00.000000 1 runner.go:10] chatter line padding\n'.repeat(1500)
    await writeFile(
      bigAcp,
      `I1130 17:36:23.200000 1 server_oauth.go:221] applyAuthResult: email=account-a@example.com\n${padding}`,
    )
    // Even without any cli log, startup auth at the head of a >64 KB acp log is still readable.
    expect(await readAgyLogIdentity(largeDir)).toEqual({
      email: 'account-a@example.com',
      usesFileStorage: null,
    })

    await writeFile(
      path.join(largeLogDir, 'cli-20261201_045510.log'),
      [
        'I1201 04:55:10.400000 1 auth.go:157] ChainedAuth: authenticated via keyring (effective: keyring)',
        'I1201 04:55:10.500000 1 server_oauth.go:221] applyAuthResult: email=account-b@example.com',
      ].join('\n'),
    )
    expect(await readAgyLogIdentity(largeDir)).toEqual({
      email: 'account-b@example.com',
      usesFileStorage: false,
    })

    // Re-authenticating inside the running acp-server appends a newer applyAuthResult at the tail.
    await writeFile(
      bigAcp,
      `I1130 17:36:23.200000 1 server_oauth.go:221] applyAuthResult: email=account-a@example.com\n${padding}I1201 05:20:00.000000 1 server_oauth.go:221] applyAuthResult: email=account-c@example.com\n`,
    )
    expect(await readAgyLogIdentity(largeDir)).toEqual({
      email: 'account-c@example.com',
      usesFileStorage: false,
    })
  })

  it('prefers newer local token file on file-backed setups while honoring keyring logs on darwin', async () => {
    const dir = await tempFolder('kettu-agy-default-observed-')
    const logDir = path.join(dir, '.gemini', 'antigravity-cli', 'log')
    const tokenPath = antigravityTokenFile(dir)
    await mkdir(logDir, { recursive: true })

    // Old token file left behind on macOS while newer log explicitly reports keyring auth.
    await writeFile(tokenPath, makeStoredTokenJson({ id_token_email: 'stale-file@example.com' }))
    const oldTime = new Date('2026-11-30T10:00:00Z')
    await utimes(tokenPath, oldTime, oldTime)
    await writeFile(
      path.join(logDir, 'cli-20261201_045510.log'),
      [
        'I1201 04:55:10.400000 1 auth.go:157] ChainedAuth: authenticated via keyring (effective: keyring)',
        'I1201 04:55:10.500000 1 server_oauth.go:221] applyAuthResult: email=keyring-user@example.com',
      ].join('\n'),
    )
    const darwinObs = await readDefaultAgyObservedIdentity(dir, 'darwin')
    expect(darwinObs.email).toBe('keyring-user@example.com')
    expect(darwinObs.usesFileStorage).toBe(false)
    expect(darwinObs.sourceKey).toMatch(/^log:/)

    // Headless Linux file storage: updating the local token file updates observed identity immediately.
    const linuxDir = await tempFolder('kettu-agy-linux-observed-')
    const linuxLogDir = path.join(linuxDir, '.gemini', 'antigravity-cli', 'log')
    const linuxToken = antigravityTokenFile(linuxDir)
    await mkdir(linuxLogDir, { recursive: true })
    await writeFile(
      path.join(linuxLogDir, 'cli-20261130_120000.log'),
      [
        'I1130 12:00:00.100000 1 composite_token_storage.go:42] Using file-based token storage',
        'I1130 12:00:00.200000 1 server_oauth.go:221] applyAuthResult: email=account-a@example.com',
      ].join('\n'),
    )
    await writeFile(linuxToken, makeStoredTokenJson({ id_token_email: 'account-b@example.com' }))

    const linuxObs = await readDefaultAgyObservedIdentity(linuxDir, 'linux')
    expect(linuxObs.email).toBe('account-b@example.com')
    expect(linuxObs.usesFileStorage).toBe(true)
    expect(linuxObs.sourceKey).toMatch(/^token:/)
  })
})
