// Google Antigravity 隔离环境净化、版本门禁、只读本地令牌摘要、目录探测、日志身份识别与错误分类单元测试。

import { chmod, mkdir, rm, stat, utimes, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  AGY_FILE_TOKEN_ENV,
  AGY_ISOLATION_MIN_VERSION,
  AGY_LEGACY_TOKEN_FILENAME,
  AGY_LEGACY_UNIFIED_SESSION_FILENAME,
  AGY_TOKEN_FILENAME,
  AGY_UNIFIED_SESSION_FILENAME,
  AGY_UNIFIED_TOKEN_FILENAME,
  AgyLocalSignInRemovalError,
  antigravityTokenFile,
  antigravityUnifiedTokenFile,
  antigravityUsageProbeHome,
  detectAgyRecentAcpTransientNetworkError,
  isAgyExplicitAuthRejection,
  isAgyTokenRefreshFailure,
  isAgyTransientNetworkError,
  parseAgyLogIdentity,
  probeAntigravityFolder,
  readAgyHomeTokenSummary,
  readAgyLogIdentity,
  readAgyTokenSummary,
  readDefaultAgyObservedIdentity,
  removeAgyLocalSignIn,
  sanitizeAgyIsolatedEnv,
  stripAgyFileTokenEnv,
  supportsAgyIsolation,
  writeAgyTokenFile,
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

describe('antigravity native token summary inspection', () => {
  it('reads non-sensitive metadata from an agy native token file', async () => {
    const dir = await tempFolder('kettu-agy-summary-')
    const tokenPath = await writeAgyTokenFile(dir, makeStoredTokenJson())
    const summary = await readAgyTokenSummary(tokenPath)
    expect(summary).toEqual({
      exists: true,
      usable: true,
      email: 'alice@example.com',
      authMethod: 'oauth-personal',
      expired: false,
    })
  })

  it('extracts email from an embedded id_token JWT when id_token_email is absent', async () => {
    const dir = await tempFolder('kettu-agy-jwt-')
    const tokenPath = await writeAgyTokenFile(
      dir,
      JSON.stringify({
        token: {
          access_token: 'ya29.abc',
          refresh_token: '1//ref',
          id_token: fakeJwt({ email: 'jwt-user@example.com' }),
        },
      }),
    )
    const summary = await readAgyTokenSummary(tokenPath)
    expect(summary.email).toBe('jwt-user@example.com')
    expect(summary.usable).toBe(true)
  })

  it('marks expired access tokens without a refresh token as unusable', async () => {
    const dir = await tempFolder('kettu-agy-expired-')
    const tokenPath = await writeAgyTokenFile(
      dir,
      JSON.stringify({
        token: {
          access_token: 'ya29.expired',
          expiry: '2020-01-01T00:00:00Z',
        },
      }),
    )
    const summary = await readAgyTokenSummary(tokenPath, Date.parse('2026-01-01T00:00:00Z'))
    expect(summary.exists).toBe(true)
    expect(summary.usable).toBe(false)
    expect(summary.expired).toBe(true)
  })

  it('rejects non-native JSON structures and keyring-encoded payloads', async () => {
    const dir = await tempFolder('kettu-agy-invalid-')
    const tokenPath = await writeAgyTokenFile(dir, '{"token":{}}')
    expect(await readAgyTokenSummary(tokenPath)).toEqual({
      exists: true,
      usable: false,
      email: null,
      authMethod: null,
      expired: false,
    })

    const wrapped = `go-keyring-base64:${Buffer.from(makeStoredTokenJson(), 'utf8').toString('base64')}`
    await writeAgyTokenFile(dir, wrapped)
    expect(await readAgyTokenSummary(tokenPath)).toEqual({
      exists: true,
      usable: false,
      email: null,
      authMethod: null,
      expired: false,
    })
  })

  it('parses unified Enterprise OAuth tokens and prioritizes antigravity-oauth-token-unified over legacy tokens (#6795)', async () => {
    const unifiedJson = JSON.stringify({
      token: {
        access_token: 'ya29.enterprise-access',
        refresh_token: '1//enterprise-refresh',
        token_type: 'Bearer',
        expiry: '2099-01-01T00:00:00Z',
      },
      auth_method: 'gcp',
      unified: true,
      id_token_email: 'user@org.edu',
      project_id: 'my-ge-project',
      region: 'us',
      user_tier: 'gcp-ge-standard-tier',
      tier_display_name: 'Gemini Enterprise Standard',
      license_type: 1,
    })

    // 1. Unified token alone is recognized with GCP / Enterprise metadata.
    const unifiedOnlyDir = await tempFolder('kettu-agy-unified-only-')
    const unifiedPath = await writeAgyTokenFile(
      unifiedOnlyDir,
      unifiedJson,
      process.platform as 'darwin' | 'linux' | 'win32',
      AGY_UNIFIED_TOKEN_FILENAME,
    )
    expect(unifiedPath).toBe(antigravityUnifiedTokenFile(unifiedOnlyDir))
    expect(await readAgyHomeTokenSummary(unifiedOnlyDir)).toEqual({
      exists: true,
      usable: true,
      email: 'user@org.edu',
      authMethod: 'gcp',
      expired: false,
      tierDisplayName: 'Gemini Enterprise Standard',
      userTier: 'gcp-ge-standard-tier',
      path: unifiedPath,
      kind: 'unified',
    })

    // 2. When both unified and legacy tokens exist and are usable, unified wins (matching agy priority).
    await writeAgyTokenFile(
      unifiedOnlyDir,
      makeStoredTokenJson({ id_token_email: 'consumer@example.com', auth_method: 'consumer' }),
    )
    const prioritized = await readAgyHomeTokenSummary(unifiedOnlyDir)
    expect(prioritized.kind).toBe('unified')
    expect(prioritized.email).toBe('user@org.edu')
    expect(prioritized.authMethod).toBe('gcp')
    expect(prioritized.tierDisplayName).toBe('Gemini Enterprise Standard')

    // 3. Falls back to legacy token when unified is missing.
    const legacyOnlyDir = await tempFolder('kettu-agy-legacy-fallback-')
    const legacyPath = await writeAgyTokenFile(legacyOnlyDir, makeStoredTokenJson())
    expect(await readAgyHomeTokenSummary(legacyOnlyDir)).toEqual({
      exists: true,
      usable: true,
      email: 'alice@example.com',
      authMethod: 'oauth-personal',
      expired: false,
      path: legacyPath,
      kind: 'legacy',
    })

    // 4. Falls back to legacy token when unified exists but is invalid or expired without refresh token.
    const invalidUnifiedDir = await tempFolder('kettu-agy-invalid-unified-')
    await writeAgyTokenFile(
      invalidUnifiedDir,
      '{"token":{}}',
      process.platform as 'darwin' | 'linux' | 'win32',
      AGY_UNIFIED_TOKEN_FILENAME,
    )
    const validLegacyPath = await writeAgyTokenFile(
      invalidUnifiedDir,
      makeStoredTokenJson({ id_token_email: 'fallback@example.com' }),
    )
    const fallback = await readAgyHomeTokenSummary(invalidUnifiedDir)
    expect(fallback.kind).toBe('legacy')
    expect(fallback.path).toBe(validLegacyPath)
    expect(fallback.usable).toBe(true)
    expect(fallback.email).toBe('fallback@example.com')

    // 5. Invalid unified token with no legacy token reports exists=true, usable=false.
    const brokenUnifiedOnlyDir = await tempFolder('kettu-agy-broken-unified-')
    const brokenUnifiedPath = await writeAgyTokenFile(
      brokenUnifiedOnlyDir,
      JSON.stringify({
        token: { access_token: 'ya29.expired', expiry: '2020-01-01T00:00:00Z' },
        auth_method: 'gcp',
        unified: true,
      }),
      process.platform as 'darwin' | 'linux' | 'win32',
      AGY_UNIFIED_TOKEN_FILENAME,
    )
    const broken = await readAgyHomeTokenSummary(
      brokenUnifiedOnlyDir,
      process.platform as 'darwin' | 'linux' | 'win32',
      Date.parse('2026-01-01T00:00:00Z'),
    )
    expect(broken).toEqual({
      exists: true,
      usable: false,
      email: null,
      authMethod: 'gcp',
      expired: true,
      path: brokenUnifiedPath,
      kind: 'unified',
    })
  })
})

describe('antigravity probe, log parsing, auth error classification and local sign-out', () => {
  it('writes 0600 native token file, probes folder, and removes only local files on logout', async () => {
    const dir = await tempFolder('kettu-agy-probe-')
    const tokenPath = await writeAgyTokenFile(dir, makeStoredTokenJson())
    expect(tokenPath).toBe(antigravityTokenFile(dir))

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

    await removeAgyLocalSignIn(dir)
    const afterLogout = await probeAntigravityFolder(dir)
    expect(afterLogout.hasToken).toBe(false)
    expect(afterLogout.usable).toBe(false)
  })

  it('probes unified-token folders and cleans up unified token and companion session files on local sign-out (#6795)', async () => {
    const dir = await tempFolder('kettu-agy-unified-signout-')
    const platform = process.platform as 'darwin' | 'linux' | 'win32'
    const unifiedPath = await writeAgyTokenFile(
      dir,
      JSON.stringify({
        token: {
          access_token: 'ya29.ent',
          refresh_token: '1//ent',
          expiry: '2099-01-01T00:00:00Z',
        },
        auth_method: 'gcp',
        unified: true,
        id_token_email: 'enterprise@org.edu',
        user_tier: 'gcp-ge-standard-tier',
        tier_display_name: 'Gemini Enterprise Standard',
      }),
      platform,
      AGY_UNIFIED_TOKEN_FILENAME,
    )
    const legacyPath = await writeAgyTokenFile(
      dir,
      makeStoredTokenJson(),
      platform,
      AGY_TOKEN_FILENAME,
    )
    const unifiedSessionPath = path.join(
      dir,
      '.gemini',
      'antigravity-cli',
      AGY_UNIFIED_SESSION_FILENAME,
    )
    const cliLegacySessionPath = path.join(
      dir,
      '.gemini',
      'antigravity-cli',
      AGY_LEGACY_UNIFIED_SESSION_FILENAME,
    )
    const geminiLegacySessionPath = path.join(dir, '.gemini', AGY_LEGACY_UNIFIED_SESSION_FILENAME)
    const standaloneLegacyPath = path.join(dir, '.gemini', AGY_LEGACY_TOKEN_FILENAME)
    const authStatePath = path.join(
      dir,
      '.gemini',
      'antigravity-cli',
      'cache',
      'acp-auth-state.json',
    )
    const settingsPath = path.join(dir, '.gemini', 'antigravity-cli', 'settings.json')
    await mkdir(path.dirname(authStatePath), { recursive: true })
    await writeFile(unifiedSessionPath, 'session-1', 'utf8')
    await writeFile(cliLegacySessionPath, 'session-2', 'utf8')
    await writeFile(geminiLegacySessionPath, 'session-3', 'utf8')
    await writeFile(standaloneLegacyPath, 'legacy', 'utf8')
    await writeFile(authStatePath, '{"methodId":"oauth-business"}', 'utf8')
    await writeFile(settingsPath, '{"gcp":{"project":"my-ge-project"}}', 'utf8')

    expect(await probeAntigravityFolder(dir, platform)).toEqual({
      hasToken: true,
      usable: true,
      email: 'enterprise@org.edu',
      hasConfig: false,
      hasSessions: false,
    })

    // Default observed identity also resolves unified token email and tier display name on file-backed setups.
    const observed = await readDefaultAgyObservedIdentity(dir, 'linux')
    expect(observed.email).toBe('enterprise@org.edu')
    expect(observed.tokenUsable).toBe(true)
    expect(observed.usesFileStorage).toBe(true)
    expect(observed.tierDisplayName).toBe('Gemini Enterprise Standard')
    expect(observed.userTier).toBe('gcp-ge-standard-tier')
    expect(observed.sourceKey).toMatch(/^token:unified:/)

    await removeAgyLocalSignIn(dir, platform)
    for (const removed of [
      unifiedPath,
      legacyPath,
      unifiedSessionPath,
      cliLegacySessionPath,
      geminiLegacySessionPath,
      standaloneLegacyPath,
      authStatePath,
    ]) {
      await expect(stat(removed)).rejects.toThrow()
    }
    // User settings.json must not be deleted on logout.
    expect((await stat(settingsPath)).isFile()).toBe(true)
    expect(await probeAntigravityFolder(dir, platform)).toMatchObject({
      hasToken: false,
      usable: false,
    })
  })

  it('ignores ENOENT but throws AgyLocalSignInRemovalError on non-ENOENT local removal failures (#7319)', async () => {
    const dir = await tempFolder('kettu-agy-remove-errors-')
    const platform = process.platform as 'darwin' | 'linux' | 'win32'
    const unifiedPath = antigravityUnifiedTokenFile(dir, platform)
    const legacyPath = antigravityTokenFile(dir, platform)
    const probeHome = antigravityUsageProbeHome(dir, platform)

    // Missing directory / files must resolve cleanly (ENOENT ignored).
    await expect(removeAgyLocalSignIn(dir, platform)).resolves.toBeUndefined()

    // Explicit ENOENT thrown by rm must also be ignored.
    await expect(
      removeAgyLocalSignIn(dir, platform, {
        rm: async () => {
          throw Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' })
        },
      }),
    ).resolves.toBeUndefined()

    // Non-ENOENT failure (e.g. EBUSY / EACCES / EPERM) must NOT be swallowed, while other
    // targets still settle before throwing.
    await writeAgyTokenFile(dir, makeStoredTokenJson(), platform, AGY_TOKEN_FILENAME)
    await writeAgyTokenFile(dir, makeStoredTokenJson(), platform, AGY_UNIFIED_TOKEN_FILENAME)
    await mkdir(probeHome, { recursive: true })
    await writeFile(path.join(probeHome, 'cached.log'), 'probe', 'utf8')

    let err: unknown
    try {
      await removeAgyLocalSignIn(dir, platform, {
        rm: async (target, opts) => {
          const targetPath = String(target)
          if (targetPath === unifiedPath) {
            throw Object.assign(
              new Error(`EBUSY: resource busy or locked, unlink '${targetPath}'`),
              {
                code: 'EBUSY',
              },
            )
          }
          if (targetPath === probeHome) {
            throw Object.assign(new Error(`EPERM: operation not permitted, rm '${targetPath}'`), {
              code: 'EPERM',
            })
          }
          await rm(target, opts)
        },
      })
    } catch (caught) {
      err = caught
    }

    expect(err).toBeInstanceOf(AgyLocalSignInRemovalError)
    const removalErr = err as AgyLocalSignInRemovalError
    expect(removalErr.failures.map((f) => ({ path: f.path, code: f.code }))).toEqual([
      { path: unifiedPath, code: 'EBUSY' },
      { path: probeHome, code: 'EPERM' },
    ])
    expect(removalErr.message).toContain(unifiedPath)
    expect(removalErr.message).toContain('EBUSY')
    expect(removalErr.message).toContain(probeHome)
    expect(removalErr.message).toContain('EPERM')
    // Sibling removable token file was still deleted during the same settled pass.
    await expect(stat(legacyPath)).rejects.toThrow()
    // Locked token file remains on disk.
    expect((await stat(unifiedPath)).isFile()).toBe(true)

    // Real filesystem failure on every platform (directory at token path -> ERR_FS_EISDIR).
    const eisdirDir = await tempFolder('kettu-agy-remove-eisdir-')
    const dirTokenPath = antigravityTokenFile(eisdirDir, platform)
    await mkdir(dirTokenPath, { recursive: true })
    await expect(removeAgyLocalSignIn(eisdirDir, platform)).rejects.toThrow(
      AgyLocalSignInRemovalError,
    )

    // Real filesystem EACCES on POSIX non-root when parent directory is non-writable (0o500).
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      const roDir = await tempFolder('kettu-agy-remove-eacces-')
      const lockedToken = await writeAgyTokenFile(
        roDir,
        makeStoredTokenJson(),
        platform,
        AGY_TOKEN_FILENAME,
      )
      const cliDir = path.dirname(lockedToken)
      await chmod(cliDir, 0o500)
      try {
        let fsErr: unknown
        try {
          await removeAgyLocalSignIn(roDir, platform)
        } catch (caught) {
          fsErr = caught
        }
        expect(fsErr).toBeInstanceOf(AgyLocalSignInRemovalError)
        expect((fsErr as AgyLocalSignInRemovalError).failures).toEqual(
          expect.arrayContaining([expect.objectContaining({ path: lockedToken, code: 'EACCES' })]),
        )
        expect((await stat(lockedToken)).isFile()).toBe(true)
      } finally {
        await chmod(cliDir, 0o700)
      }
    }
  })

  it('classifies OAuth refresh failures vs transient network errors accurately', () => {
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
    expect(linuxObs.tokenUsable).toBe(true)
    expect(linuxObs.sourceKey).toMatch(/^token:/)
  })

  it('reads newer CLI-log email from probe home for file-backed default accounts without overriding keyring detection', async () => {
    // 1. File-backed default account whose token file lacks id_token_email picks up probe CLI log email.
    const fileDir = await tempFolder('kettu-agy-default-probe-log-')
    const fileLogDir = path.join(fileDir, '.gemini', 'antigravity-cli', 'log')
    const probeLogDir = path.join(
      antigravityUsageProbeHome(fileDir, 'linux'),
      '.gemini',
      'antigravity-cli',
      'log',
    )
    const tokenPath = antigravityTokenFile(fileDir, 'linux')
    await mkdir(fileLogDir, { recursive: true })
    await mkdir(probeLogDir, { recursive: true })
    await writeFile(
      tokenPath,
      JSON.stringify({
        token: {
          access_token: 'ya29.no-email',
          refresh_token: '1//no-email',
          expiry: '2099-01-01T00:00:00Z',
        },
        auth_method: 'oauth-personal',
      }),
    )
    await writeFile(
      path.join(fileLogDir, 'cli-20261201_080000.log'),
      [
        'I1201 08:00:00.100000 1 composite_token_storage.go:42] Using file-based token storage',
        'I1201 08:00:00.200000 1 server_oauth.go:221] applyAuthResult: email=old@example.com',
      ].join('\n'),
    )
    await writeFile(
      path.join(probeLogDir, 'cli-20261201_090000.log'),
      [
        'I1201 09:00:00.100000 1 composite_token_storage.go:42] Using file-based token storage',
        'I1201 09:00:00.200000 1 server_oauth.go:221] applyAuthResult: email=probe-new@example.com',
      ].join('\n'),
    )

    const fileObs = await readDefaultAgyObservedIdentity(fileDir, 'linux')
    expect(fileObs.email).toBe('probe-new@example.com')
    expect(fileObs.usesFileStorage).toBe(true)
    expect(fileObs.tokenUsable).toBe(true)
    expect(fileObs.sourceKey).toMatch(/^probe-log:/)

    // 2. Keyring account with an older probe log still reports usesFileStorage: false.
    const keyringDir = await tempFolder('kettu-agy-keyring-probe-log-')
    const keyringLogDir = path.join(keyringDir, '.gemini', 'antigravity-cli', 'log')
    const keyringProbeLogDir = path.join(
      antigravityUsageProbeHome(keyringDir, 'darwin'),
      '.gemini',
      'antigravity-cli',
      'log',
    )
    await mkdir(keyringLogDir, { recursive: true })
    await mkdir(keyringProbeLogDir, { recursive: true })
    await writeFile(
      antigravityTokenFile(keyringDir, 'darwin'),
      JSON.stringify({
        token: {
          access_token: 'ya29.stale',
          refresh_token: '1//stale',
          expiry: '2099-01-01T00:00:00Z',
        },
        auth_method: 'oauth-personal',
      }),
    )
    await writeFile(
      path.join(keyringLogDir, 'cli-20261201_100000.log'),
      [
        'I1201 10:00:00.100000 1 auth.go:157] ChainedAuth: authenticated via keyring (effective: keyring)',
        'I1201 10:00:00.200000 1 server_oauth.go:221] applyAuthResult: email=keyring@example.com',
      ].join('\n'),
    )
    await writeFile(
      path.join(keyringProbeLogDir, 'cli-20261201_110000.log'),
      [
        'I1201 11:00:00.100000 1 composite_token_storage.go:42] Using file-based token storage',
        'I1201 11:00:00.200000 1 server_oauth.go:221] applyAuthResult: email=probe-stale@example.com',
      ].join('\n'),
    )

    const keyringObs = await readDefaultAgyObservedIdentity(keyringDir, 'darwin')
    expect(keyringObs.email).toBe('keyring@example.com')
    expect(keyringObs.usesFileStorage).toBe(false)
    expect(keyringObs.tokenUsable).toBe(true)
  })

  it('detects recent acp-server OAuth transient network errors scoped to home and window without masking explicit auth rejections (#6327)', async () => {
    const now = Date.now()
    const formatGlogTs = (ms: number, source = 'oauth.go:88'): string => {
      const d = new Date(ms)
      const pad = (n: number, len = 2) => String(n).padStart(len, '0')
      return `W${pad(d.getMonth() + 1)}${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}000 42 ${source}]`
    }

    // 1. Isolated ownHome with usable token and recent OAuth refresh EOF returns transient detail.
    const accountA = await tempFolder('kettu-agy-acp-eof-a-')
    const accountB = await tempFolder('kettu-agy-acp-eof-b-')
    await writeAgyTokenFile(accountA, makeStoredTokenJson())
    await writeAgyTokenFile(accountB, makeStoredTokenJson())
    const logDirA = path.join(accountA, '.gemini', 'antigravity-cli', 'log')
    await mkdir(logDirA, { recursive: true })
    await writeFile(
      path.join(logDirA, 'acp-server-20261215_185340-42.log'),
      `${formatGlogTs(now - 50)} token refresh failed due to network error: Post "https://oauth2.googleapis.com/token": EOF\n`,
    )

    const detected = await detectAgyRecentAcpTransientNetworkError({
      home: accountA,
      sinceMs: now - 500,
      fileTokenRequired: true,
      now,
    })
    expect(detected).toBe(
      'token refresh failed due to network error: Post "https://oauth2.googleapis.com/token": EOF',
    )

    // 2. Account B's isolated home must never observe Account A's log error.
    expect(
      await detectAgyRecentAcpTransientNetworkError({
        home: accountB,
        sinceMs: now - 500,
        fileTokenRequired: true,
        now,
      }),
    ).toBeNull()

    // 3. Stale EOF lines older than the request window are ignored even if the file mtime is fresh.
    const staleDir = await tempFolder('kettu-agy-acp-stale-')
    await writeAgyTokenFile(staleDir, makeStoredTokenJson())
    const staleLogDir = path.join(staleDir, '.gemini', 'antigravity-cli', 'log')
    await mkdir(staleLogDir, { recursive: true })
    await writeFile(
      path.join(staleLogDir, 'acp-server-20261215_180000-42.log'),
      [
        `${formatGlogTs(now - 60_000)} token refresh failed due to network error: Post "https://oauth2.googleapis.com/token": EOF`,
        `${formatGlogTs(now - 10)} normal unrelated activity`,
      ].join('\n'),
    )
    expect(
      await detectAgyRecentAcpTransientNetworkError({
        home: staleDir,
        sinceMs: now - 500,
        fileTokenRequired: true,
        now,
      }),
    ).toBeNull()

    // 4. Explicit invalid_grant or HTTP 401 in the same window always wins over a sibling EOF line.
    const revokedDir = await tempFolder('kettu-agy-acp-revoked-')
    await writeAgyTokenFile(revokedDir, makeStoredTokenJson())
    const revokedLogDir = path.join(revokedDir, '.gemini', 'antigravity-cli', 'log')
    await mkdir(revokedLogDir, { recursive: true })
    await writeFile(
      path.join(revokedLogDir, 'acp-server-20261215_185400-42.log'),
      [
        `${formatGlogTs(now - 80)} token refresh failed due to network error: Post "https://oauth2.googleapis.com/token": EOF`,
        `${formatGlogTs(now - 20)} HTTP 401 Unauthorized: oauth2: "invalid_grant" Token has been expired or revoked`,
      ].join('\n'),
    )
    expect(
      await detectAgyRecentAcpTransientNetworkError({
        home: revokedDir,
        sinceMs: now - 500,
        fileTokenRequired: true,
        now,
      }),
    ).toBeNull()

    // 5. Missing token file on a file-token-required account must never downgrade auth_required.
    const missingTokenDir = await tempFolder('kettu-agy-acp-no-token-')
    const missingTokenLogDir = path.join(missingTokenDir, '.gemini', 'antigravity-cli', 'log')
    await mkdir(missingTokenLogDir, { recursive: true })
    await writeFile(
      path.join(missingTokenLogDir, 'acp-server-20261215_185400-42.log'),
      `${formatGlogTs(now - 20)} token refresh failed due to network error: Post "https://oauth2.googleapis.com/token": EOF\n`,
    )
    expect(
      await detectAgyRecentAcpTransientNetworkError({
        home: missingTokenDir,
        sinceMs: now - 500,
        fileTokenRequired: true,
        now,
      }),
    ).toBeNull()

    // 6. Default keyring account without a file token accepts auth-context EOF, but rejects non-auth EOF noise.
    const keyringNoiseDir = await tempFolder('kettu-agy-acp-keyring-noise-')
    const keyringNoiseLogDir = path.join(keyringNoiseDir, '.gemini', 'antigravity-cli', 'log')
    await mkdir(keyringNoiseLogDir, { recursive: true })
    await writeFile(
      path.join(keyringNoiseLogDir, 'acp-server-20261215_185400-42.log'),
      `${formatGlogTs(now - 20, 'mcp_client.go:88')} mcp tool output: unexpected EOF\n`,
    )
    expect(
      await detectAgyRecentAcpTransientNetworkError({
        home: keyringNoiseDir,
        sinceMs: now - 500,
        fileTokenRequired: false,
        now,
      }),
    ).toBeNull()
    expect(
      await detectAgyRecentAcpTransientNetworkError({
        home: missingTokenDir,
        sinceMs: now - 500,
        fileTokenRequired: false,
        now,
      }),
    ).toContain('token refresh failed due to network error')

    // 7. Isolated ownHome with ONLY antigravity-oauth-token-unified also recognizes transient OAuth EOF (#6795).
    const unifiedAccount = await tempFolder('kettu-agy-acp-unified-eof-')
    await writeAgyTokenFile(
      unifiedAccount,
      JSON.stringify({
        token: {
          access_token: 'ya29.ent',
          refresh_token: '1//ent',
          expiry: '2099-01-01T00:00:00Z',
        },
        auth_method: 'gcp',
        unified: true,
        id_token_email: 'user@org.edu',
      }),
      process.platform as 'darwin' | 'linux' | 'win32',
      AGY_UNIFIED_TOKEN_FILENAME,
    )
    const unifiedLogDir = path.join(unifiedAccount, '.gemini', 'antigravity-cli', 'log')
    await mkdir(unifiedLogDir, { recursive: true })
    await writeFile(
      path.join(unifiedLogDir, 'acp-server-20261215_185400-99.log'),
      `${formatGlogTs(now - 30)} token refresh failed due to network error: Post "https://oauth2.googleapis.com/token": EOF\n`,
    )
    expect(
      await detectAgyRecentAcpTransientNetworkError({
        home: unifiedAccount,
        sinceMs: now - 500,
        fileTokenRequired: true,
        now,
      }),
    ).toContain('token refresh failed due to network error')
  })
})
