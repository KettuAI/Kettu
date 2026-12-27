// Security and protocol boundary tests for Antigravity usage error classification and Google
// account verification link extraction from `agy` output and CLI logs.

import { mkdir, readFile, utimes, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  AGY_FILE_TOKEN_ENV,
  AGY_UNIFIED_SESSION_FILENAME,
  AGY_UNIFIED_TOKEN_FILENAME,
  antigravityTokenFile,
  antigravityUnifiedTokenFile,
  antigravityUsageProbeHome,
  writeAgyTokenFile,
} from './antigravity-token'
import type { ProgramRun } from './adapter-install'
import {
  AntigravityLimitsError,
  antigravityLimitsErrorAction,
  AntigravityRegionError,
  DEFAULT_AGY_USAGE_RETRY_DELAYS_MS,
  GOOGLE_VALIDATION_URL_FALLBACK,
  parseAgyAccountVerification,
  readAntigravityUsage,
  withForcedFileTokenEnv,
} from './antigravity-usage'
import {
  antigravityLimitsExpectMultipleModels,
  antigravityLimitsRead,
  antigravityQuotaGroupKey,
  antigravityQuotaGroupsChanged,
  antigravityQuotaGroupsShrank,
  antigravityQuotaSignature,
  antigravityTierMultiple,
  antigravityTierSignIn,
  classifyAntigravityTier,
  isAntigravityAdminManagedUsage,
  parseAntigravityAcpResetTime,
  parseAntigravityAcpUsage,
  parseAntigravityUsage,
  pruneFabricatedAntigravityLimits,
  type AntigravityTierCategory,
} from './vendor-usage/antigravity'
import { windowParts } from '@shared/plan-limits'
import { AgentRequestError } from './connection'
import { TextRing } from './ring'
import { tempFolder } from './testing/temp'

function makeProgramRun(stdout: string, combinedOutput: string, code: number): ProgramRun {
  const output = new TextRing(16 * 1024)
  output.push(combinedOutput)
  return { code, signal: null, timedOut: false, aborted: false, output, stdout }
}

const VALID_VERIFY_URL =
  'https://accounts.google.com/v3/signin/continue?plt=test-token&continue=https://developers.google.com/gemini-code-assist/auth/auth_success_gemini'
const VALID_LEARN_MORE_URL = 'https://support.google.com/accounts?p=al_alert'

function makeValidationLog(urls: { verifyUrl?: string; learnMoreUrl?: string }): string {
  return JSON.stringify(
    {
      error: {
        code: 403,
        message: 'Verify your account to continue.',
        status: 'PERMISSION_DENIED',
        details: [
          {
            '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
            reason: 'VALIDATION_REQUIRED',
            domain: 'cloudcode-pa.googleapis.com',
            metadata: {
              ...(urls.verifyUrl ? { validation_url: urls.verifyUrl } : {}),
              ...(urls.learnMoreUrl ? { validation_learn_more_url: urls.learnMoreUrl } : {}),
              validation_error_message: 'Verify your account to continue.',
            },
          },
        ],
      },
    },
    null,
    2,
  )
}

function makeStoredToken(): string {
  return JSON.stringify({
    token: {
      access_token: 'ya29.test-access',
      refresh_token: '1//test-refresh',
      expiry: '2099-01-01T00:00:00Z',
    },
    auth_method: 'oauth-personal',
    id_token_email: 'user@example.com',
  })
}

describe('parseAgyAccountVerification', () => {
  it('extracts trusted Google verification and learn-more URLs, including escaped JSON and latest entry', () => {
    const escapedUrl =
      'https://accounts.google.com/v3/signin/continue?plt=newer\\u0026continue=https://developers.google.com/gemini-code-assist/auth/auth_success_gemini'
    const log = [
      makeValidationLog({ verifyUrl: 'https://accounts.google.com/v3/signin/continue?plt=older' }),
      `"reason": "VALIDATION_REQUIRED", "validation_url": "${escapedUrl}", "validation_learn_more_url": "${VALID_LEARN_MORE_URL}"`,
    ].join('\n')

    expect(parseAgyAccountVerification(log)).toEqual({
      kind: 'verify-account',
      url: 'https://accounts.google.com/v3/signin/continue?plt=newer&continue=https://developers.google.com/gemini-code-assist/auth/auth_success_gemini',
      learnMoreUrl: VALID_LEARN_MORE_URL,
    })
  })

  it('rejects non-HTTPS, credentialed, and non-Google URLs from untrusted log text', () => {
    const malicious = [
      makeValidationLog({
        verifyUrl: 'javascript:alert(1)',
        learnMoreUrl: 'http://support.google.com/accounts?p=al_alert',
      }),
      makeValidationLog({
        verifyUrl: 'https://accounts.google.com.evil.example/phish',
        learnMoreUrl: 'https://user:pass@support.google.com/accounts',
      }),
      makeValidationLog({
        verifyUrl: 'https://evil.example/continue',
        learnMoreUrl: 'https://evil.example/help',
      }),
    ]

    for (const sample of malicious) {
      expect(parseAgyAccountVerification(sample)).toEqual({ kind: 'verify-account' })
    }
  })

  it('returns null for unrelated errors', () => {
    expect(
      parseAgyAccountVerification(
        'Eligibility check failed: Antigravity is not available in your region.',
      ),
    ).toBeNull()
    expect(parseAgyAccountVerification('TLS handshake timeout')).toBeNull()
  })
})

describe('readAntigravityUsage account verification classification', () => {
  it('attaches Google verification URLs from the isolated probe CLI log on CLI text errors', async () => {
    const home = await tempFolder('kettu-agy-usage-cli-')
    await writeAgyTokenFile(home, makeStoredToken(), 'darwin')
    const probeHome = antigravityUsageProbeHome(home, 'darwin')
    const logDir = path.join(probeHome, '.gemini', 'antigravity-cli', 'log')

    let caught: unknown = null
    try {
      await readAntigravityUsage(
        {
          name: 'agy1',
          program: '/usr/local/bin/agy',
          args: [],
          env: { HOME: home },
          cwd: home,
          platform: 'darwin',
          timeoutMs: 5_000,
          version: '1.5.28',
          isolatedTokenHome: home,
          run: async () => {
            await mkdir(logDir, { recursive: true })
            await writeFile(
              path.join(logDir, 'cli-20261211_014426.log'),
              makeValidationLog({
                verifyUrl: VALID_VERIFY_URL,
                learnMoreUrl: VALID_LEARN_MORE_URL,
              }),
              'utf8',
            )
            const stderr =
              'Error: Eligibility check failed: Your current account is not eligible for Antigravity. Verify your account to continue.\n'
            return makeProgramRun('', stderr, 1)
          },
        },
        Date.now(),
      )
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(AntigravityLimitsError)
    expect(caught).not.toBeInstanceOf(AgentRequestError)
    expect((caught as Error).message).toContain(
      'Eligibility check failed: Your current account is not eligible for Antigravity. Verify your account to continue.',
    )
    expect(antigravityLimitsErrorAction(caught)).toEqual({
      kind: 'verify-account',
      url: VALID_VERIFY_URL,
      learnMoreUrl: VALID_LEARN_MORE_URL,
    })
  })

  it('attaches Google verification URLs on JSON ERROR replies without misclassifying 403 as signed out', async () => {
    const home = await tempFolder('kettu-agy-usage-json-')
    const logDir = path.join(home, '.gemini', 'antigravity-cli', 'log')

    let caught: unknown = null
    try {
      await readAntigravityUsage(
        {
          name: 'Google Antigravity',
          program: '/usr/local/bin/agy',
          args: [],
          env: { HOME: home },
          cwd: home,
          platform: 'darwin',
          timeoutMs: 5_000,
          version: '1.5.28',
          run: async () => {
            await mkdir(logDir, { recursive: true })
            await writeFile(
              path.join(logDir, 'cli-20261211_014500.log'),
              makeValidationLog({
                verifyUrl: VALID_VERIFY_URL,
                learnMoreUrl: VALID_LEARN_MORE_URL,
              }),
              'utf8',
            )
            const stdout = JSON.stringify({
              status: 'ERROR',
              error: 'HTTP 403 PERMISSION_DENIED: Verify your account to continue.',
            })
            return makeProgramRun(stdout, stdout, 0)
          },
        },
        Date.now(),
      )
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(AntigravityLimitsError)
    expect(caught).not.toBeInstanceOf(AgentRequestError)
    expect(antigravityLimitsErrorAction(caught)).toEqual({
      kind: 'verify-account',
      url: VALID_VERIFY_URL,
      learnMoreUrl: VALID_LEARN_MORE_URL,
    })
  })

  it('ignores stale CLI logs and falls back to Google account security and help links when verification is required (#11531)', async () => {
    const home = await tempFolder('kettu-agy-usage-stale-')
    const logDir = path.join(home, '.gemini', 'antigravity-cli', 'log')
    await mkdir(logDir, { recursive: true })
    const staleLog = path.join(logDir, 'cli-20261211_000001.log')
    await writeFile(
      staleLog,
      makeValidationLog({ verifyUrl: 'https://accounts.google.com/v3/signin/continue?plt=stale' }),
      'utf8',
    )
    const oldTime = new Date(Date.now() - 60_000)
    await utimes(staleLog, oldTime, oldTime)

    let caught: unknown = null
    try {
      await readAntigravityUsage(
        {
          name: 'agy1',
          program: '/usr/local/bin/agy',
          args: [],
          env: { HOME: home },
          cwd: home,
          platform: 'darwin',
          timeoutMs: 5_000,
          version: '1.5.28',
          run: async () => {
            const stderr =
              'Error: Eligibility check failed: Your current account is not eligible for Antigravity. Verify your account to continue.\n'
            return makeProgramRun('', stderr, 1)
          },
        },
        Date.now(),
      )
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(AntigravityLimitsError)
    expect(antigravityLimitsErrorAction(caught)).toEqual({
      kind: 'verify-account',
      url: GOOGLE_VALIDATION_URL_FALLBACK,
      learnMoreUrl: VALID_LEARN_MORE_URL,
    })
  })

  it('falls back to Google account security page when fresh CLI validation log omits validation_url (#11531)', async () => {
    const home = await tempFolder('kettu-agy-usage-no-url-')
    const logDir = path.join(home, '.gemini', 'antigravity-cli', 'log')

    let caught: unknown = null
    try {
      await readAntigravityUsage(
        {
          name: 'Google Antigravity',
          program: '/usr/local/bin/agy',
          args: [],
          env: { HOME: home },
          cwd: home,
          platform: 'darwin',
          timeoutMs: 5_000,
          version: '1.6.4',
          run: async () => {
            await mkdir(logDir, { recursive: true })
            await writeFile(
              path.join(logDir, 'cli-20261228_010203.log'),
              makeValidationLog({ learnMoreUrl: VALID_LEARN_MORE_URL }),
              'utf8',
            )
            const stderr =
              'Error: Eligibility check failed: Your current account is not eligible for Antigravity. Verify your account to continue.\n'
            return makeProgramRun('', stderr, 1)
          },
        },
        Date.now(),
      )
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(AntigravityLimitsError)
    expect(antigravityLimitsErrorAction(caught)).toEqual({
      kind: 'verify-account',
      url: GOOGLE_VALIDATION_URL_FALLBACK,
      learnMoreUrl: VALID_LEARN_MORE_URL,
    })
  })

  it('does not attach a verify-account action for non-verification eligibility errors', async () => {
    const home = await tempFolder('kettu-agy-usage-region-')

    let caught: unknown = null
    try {
      await readAntigravityUsage(
        {
          name: 'agy1',
          program: '/usr/local/bin/agy',
          args: [],
          env: { HOME: home },
          cwd: home,
          platform: 'darwin',
          timeoutMs: 5_000,
          version: '1.5.28',
          run: async () => {
            const stderr =
              'Error: Eligibility check failed: Antigravity is not available in your region.\n'
            return makeProgramRun('', stderr, 1)
          },
        },
        Date.now(),
      )
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(Error)
    expect(antigravityLimitsErrorAction(caught)).toBeNull()
  })
})

describe('readAntigravityUsage region refusals (#8021)', () => {
  const WARNING =
    'W1222 10:00:00.000000 1 server_oauth.go:258] Account ineligible: Your current account is not eligible for Antigravity, because it is not currently available in your location.\n'
  const usageJson = (groups: unknown[]) =>
    JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups } } })

  async function read(reply: {
    stdout?: string
    stderr?: string
    log?: string
    priorLog?: string
    code?: number
  }) {
    const home = await tempFolder('kettu-agy-usage-ineligible-')
    const logDir = path.join(home, '.gemini', 'antigravity-cli', 'log')
    if (reply.priorLog) {
      await mkdir(logDir, { recursive: true })
      await writeFile(path.join(logDir, 'cli-20261222_095959.log'), reply.priorLog)
    }
    let calls = 0
    const result = await readAntigravityUsage(
      {
        name: 'agy1',
        program: '/usr/local/bin/agy',
        args: [],
        env: { HOME: home },
        cwd: home,
        platform: 'darwin',
        timeoutMs: 5_000,
        version: '1.6.1',
        run: async () => {
          calls++
          if (reply.log) {
            await mkdir(logDir, { recursive: true })
            await writeFile(path.join(logDir, 'cli-20261222_100000.log'), reply.log)
          }
          const stdout = reply.stdout ?? ''
          return makeProgramRun(stdout, stdout + (reply.stderr ?? ''), reply.code ?? 1)
        },
      },
      Date.now(),
    ).catch((error: unknown) => error)
    return { result, calls }
  }

  it('names the region when agy refuses the account in its output or only in its log', async () => {
    const refusals = [
      { stderr: WARNING },
      { stderr: `${WARNING}HTTP 403 Forbidden\n` },
      {
        log: `${WARNING}I1222 10:00:00.000000 1 manager.go:1270] CLI store manager shutting down\n`,
      },
      { log: WARNING, stderr: 'Error: Please sign in to view account usage.\n' },
      { log: WARNING, stdout: JSON.stringify({ status: 'ERROR', error: 'failed' }) },
      { log: WARNING, stdout: usageJson([]), code: 0 },
      { stdout: JSON.stringify({ status: 'ERROR', error: 'UNSUPPORTED_LOCATION' }) },
    ]
    for (const refusal of refusals) {
      const { result, calls } = await read(refusal)
      expect(result, JSON.stringify(refusal)).toBeInstanceOf(AntigravityRegionError)
      expect(calls).toBe(1)
    }
  })

  it('ignores a region warning another account just logged in the same folder (#9121)', async () => {
    const signIn = await read({
      priorLog: WARNING,
      stderr: 'Error: Please sign in to view account usage.\n',
    })
    expect(signIn.result).toMatchObject({ kind: 'auth_required' })
    const empty = await read({ priorLog: WARNING, stdout: usageJson([]), code: 0 })
    expect(empty.result).not.toBeInstanceOf(AntigravityRegionError)
    const own = await read({ priorLog: 'I1222 10:00:00.000000 1 started\n', log: WARNING })
    expect(own.result).toBeInstanceOf(AntigravityRegionError)
  })

  it('keeps the numbers agy reports despite the warning, and other refusals as they were', async () => {
    const groups = [
      {
        name: 'Gemini Models',
        buckets: [{ id: 'gemini-5h', window: '5h', remaining_fraction: 0.85 }],
      },
    ]
    const { result } = await read({
      stdout: usageJson(groups),
      stderr: WARNING,
      log: WARNING,
      code: 0,
    })
    expect(result).toMatchObject({ limits: [{ usedPercent: 15 }] })

    const verify = await read({
      stderr: 'Error: Account ineligible: Verify your account to continue.\n',
    })
    expect(verify.result).not.toBeInstanceOf(AntigravityRegionError)
    expect(antigravityLimitsErrorAction(verify.result)?.kind).toBe('verify-account')
  })
})

describe('readAntigravityUsage isolated probe home environment and token write-back', () => {
  const VALID_USAGE_JSON = JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              {
                id: 'gemini-5h',
                window: '5h',
                remaining_fraction: 0.75,
                reset_time: '2099-01-01T05:00:00Z',
              },
            ],
          },
        ],
      },
    },
  })

  it('forces AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 in probeEnv, cleans probe token, and writes back refreshed token', async () => {
    const home = await tempFolder('kettu-agy-probe-env-')
    const initialToken = makeStoredToken()
    const refreshedToken = JSON.stringify({
      token: {
        access_token: 'ya29.refreshed-access',
        refresh_token: '1//refreshed-refresh',
        expiry: '2099-06-01T00:00:00Z',
      },
      auth_method: 'oauth-personal',
      id_token_email: 'user@example.com',
    })
    await writeAgyTokenFile(home, initialToken, 'darwin')
    const probeHome = antigravityUsageProbeHome(home, 'darwin')
    const probeTokenPath = antigravityTokenFile(probeHome, 'darwin')
    // Pre-create a stale conversations/ directory inside probeHome to verify it gets cleaned.
    const staleConvDir = path.join(probeHome, '.gemini', 'antigravity-cli', 'conversations')
    await mkdir(staleConvDir, { recursive: true })
    await writeFile(path.join(staleConvDir, 'stale.db'), 'stale', 'utf8')

    let seenEnv: Record<string, string | undefined> | undefined
    const usage = await readAntigravityUsage(
      {
        name: 'Google Antigravity',
        program: '/usr/local/bin/agy',
        args: [],
        // Default account launch env strips AGY_CLI_FORCE_FILE_TOKEN_STORAGE.
        env: { HOME: home },
        cwd: home,
        platform: 'darwin',
        timeoutMs: 5_000,
        version: '1.5.28',
        isolatedTokenHome: home,
        run: async (options) => {
          seenEnv = options.env
          // Confirm probeHome received the copied token and removed stale conversations/.
          expect(await readFile(probeTokenPath, 'utf8')).toBe(initialToken)
          await expect(readFile(path.join(staleConvDir, 'stale.db'), 'utf8')).rejects.toThrow()
          // Simulate `agy` refreshing the OAuth token inside probeHome.
          await writeFile(probeTokenPath, refreshedToken, 'utf8')
          return makeProgramRun(VALID_USAGE_JSON, VALID_USAGE_JSON, 0)
        },
      },
      Date.now(),
    )

    expect(usage.limits).toHaveLength(1)
    expect(seenEnv?.HOME).toBe(probeHome)
    expect(seenEnv?.[AGY_FILE_TOKEN_ENV]).toBe('1')
    // Probe copy is always removed; source token gets the atomic refresh write-back.
    await expect(readFile(probeTokenPath, 'utf8')).rejects.toThrow()
    expect(await readFile(antigravityTokenFile(home, 'darwin'), 'utf8')).toBe(refreshedToken)
  })

  it('deduplicates Windows case-insensitive AGY_CLI_FORCE_FILE_TOKEN_STORAGE in probeEnv', () => {
    const winEnv = withForcedFileTokenEnv(
      {
        USERPROFILE: 'C:\\Users\\demo',
        agy_cli_force_file_token_storage: '0',
        Agy_Cli_Force_File_Token_Storage: 'false',
      },
      'win32',
    )
    expect(winEnv[AGY_FILE_TOKEN_ENV]).toBe('1')
    expect(winEnv.agy_cli_force_file_token_storage).toBeUndefined()
    expect(winEnv.Agy_Cli_Force_File_Token_Storage).toBeUndefined()
    expect(winEnv.USERPROFILE).toBe('C:\\Users\\demo')
  })

  it('skips clobbering externally replaced source tokens during isolated probe write-back', async () => {
    const platform = process.platform === 'win32' ? 'win32' : process.platform
    const home = await tempFolder('kettu-agy-probe-race-')
    const initialToken = makeStoredToken()
    const externalToken = JSON.stringify({
      token: {
        access_token: 'ya29.external-switch',
        refresh_token: '1//external-switch',
        expiry: '2099-07-01T00:00:00Z',
      },
      auth_method: 'oauth-personal',
      id_token_email: 'other@example.com',
    })
    const probeRefreshed = JSON.stringify({
      token: {
        access_token: 'ya29.stale-probe-refresh',
        refresh_token: '1//stale-probe-refresh',
        expiry: '2099-06-01T00:00:00Z',
      },
      auth_method: 'oauth-personal',
      id_token_email: 'user@example.com',
    })
    await writeAgyTokenFile(home, initialToken, platform)
    const probeHome = antigravityUsageProbeHome(home, platform)
    const probeTokenPath = antigravityTokenFile(probeHome, platform)
    const homeEnvKey = platform === 'win32' ? 'USERPROFILE' : 'HOME'

    let seenEnv: Record<string, string | undefined> | undefined
    await readAntigravityUsage(
      {
        name: 'Google Antigravity',
        program: '/usr/local/bin/agy',
        args: [],
        env: { [homeEnvKey]: home },
        cwd: home,
        platform,
        timeoutMs: 5_000,
        version: '1.5.28',
        isolatedTokenHome: home,
        run: async (options) => {
          seenEnv = options.env
          await writeFile(probeTokenPath, probeRefreshed, 'utf8')
          // External sign-in replaces source token while `agy usage --json` is in flight.
          await writeAgyTokenFile(home, externalToken, platform)
          return makeProgramRun(VALID_USAGE_JSON, VALID_USAGE_JSON, 0)
        },
      },
      Date.now(),
    )

    expect(seenEnv?.[homeEnvKey]).toBe(probeHome)
    expect(seenEnv?.[AGY_FILE_TOKEN_ENV]).toBe('1')
    expect(await readFile(antigravityTokenFile(home, platform), 'utf8')).toBe(externalToken)
  })

  it('copies antigravity-oauth-token-unified, settings.json, and cache/onboarding.json into probe home and writes back refreshed unified tokens (#6795)', async () => {
    const platform = process.platform === 'win32' ? 'win32' : process.platform
    const home = await tempFolder('kettu-agy-probe-unified-')
    const initialUnified = JSON.stringify({
      token: {
        access_token: 'ya29.enterprise-initial',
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
    const refreshedUnified = JSON.stringify({
      token: {
        access_token: 'ya29.enterprise-refreshed',
        refresh_token: '1//enterprise-refresh',
        token_type: 'Bearer',
        expiry: '2099-06-01T00:00:00Z',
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
    const cliSettings = JSON.stringify({ gcp: { project: 'my-ge-project', location: 'us' } })
    const geminiSettings = JSON.stringify({ selectedAuthType: 'oauth-business' })
    const onboarding = JSON.stringify({
      consumerOnboardingComplete: false,
      enterpriseOnboardingComplete: true,
      onboardingComplete: true,
    })

    await writeAgyTokenFile(home, initialUnified, platform, AGY_UNIFIED_TOKEN_FILENAME)
    await mkdir(path.join(home, '.gemini', 'antigravity-cli', 'cache'), { recursive: true })
    await writeFile(
      path.join(home, '.gemini', 'antigravity-cli', 'settings.json'),
      cliSettings,
      'utf8',
    )
    await writeFile(path.join(home, '.gemini', 'settings.json'), geminiSettings, 'utf8')
    await writeFile(
      path.join(home, '.gemini', 'antigravity-cli', 'cache', 'onboarding.json'),
      onboarding,
      'utf8',
    )

    const probeHome = antigravityUsageProbeHome(home, platform)
    const probeUnifiedPath = antigravityUnifiedTokenFile(probeHome, platform)
    const probeLegacyPath = antigravityTokenFile(probeHome, platform)
    const probeSessionPath = path.join(
      probeHome,
      '.gemini',
      'antigravity-cli',
      AGY_UNIFIED_SESSION_FILENAME,
    )
    // Pre-create a stale legacy token in probeHome to verify it gets removed when absent in ownHome.
    await mkdir(path.dirname(probeLegacyPath), { recursive: true })
    await writeFile(probeLegacyPath, makeStoredToken(), 'utf8')

    const homeEnvKey = platform === 'win32' ? 'USERPROFILE' : 'HOME'
    const usage = await readAntigravityUsage(
      {
        name: 'Enterprise Antigravity',
        program: '/usr/local/bin/agy',
        args: [],
        env: { [homeEnvKey]: home },
        cwd: home,
        platform,
        timeoutMs: 5_000,
        version: '1.5.32',
        isolatedTokenHome: home,
        run: async () => {
          expect(await readFile(probeUnifiedPath, 'utf8')).toBe(initialUnified)
          await expect(readFile(probeLegacyPath, 'utf8')).rejects.toThrow()
          expect(
            await readFile(
              path.join(probeHome, '.gemini', 'antigravity-cli', 'settings.json'),
              'utf8',
            ),
          ).toBe(cliSettings)
          expect(await readFile(path.join(probeHome, '.gemini', 'settings.json'), 'utf8')).toBe(
            geminiSettings,
          )
          expect(
            await readFile(
              path.join(probeHome, '.gemini', 'antigravity-cli', 'cache', 'onboarding.json'),
              'utf8',
            ),
          ).toBe(onboarding)
          // Simulate agy refreshing the unified token and writing a companion session file.
          await writeFile(probeUnifiedPath, refreshedUnified, 'utf8')
          await writeFile(probeSessionPath, 'probe-session', 'utf8')
          return makeProgramRun(VALID_USAGE_JSON, VALID_USAGE_JSON, 0)
        },
      },
      Date.now(),
    )

    expect(usage.limits).toHaveLength(1)
    // Probe copies of unified token and session file are always removed.
    await expect(readFile(probeUnifiedPath, 'utf8')).rejects.toThrow()
    await expect(readFile(probeSessionPath, 'utf8')).rejects.toThrow()
    // Source unified token receives the atomic refresh write-back; legacy file is not created.
    expect(await readFile(antigravityUnifiedTokenFile(home, platform), 'utf8')).toBe(
      refreshedUnified,
    )
    await expect(readFile(antigravityTokenFile(home, platform), 'utf8')).rejects.toThrow()
  })

  it('copies both unified and legacy tokens when both exist and writes back only the refreshed file (#6795)', async () => {
    const platform = process.platform === 'win32' ? 'win32' : process.platform
    const home = await tempFolder('kettu-agy-probe-both-')
    const initialUnified = JSON.stringify({
      token: {
        access_token: 'ya29.unified-1',
        refresh_token: '1//unified',
        expiry: '2099-01-01T00:00:00Z',
      },
      auth_method: 'gcp',
      unified: true,
      id_token_email: 'user@org.edu',
    })
    const refreshedUnified = JSON.stringify({
      token: {
        access_token: 'ya29.unified-2',
        refresh_token: '1//unified',
        expiry: '2099-07-01T00:00:00Z',
      },
      auth_method: 'gcp',
      unified: true,
      id_token_email: 'user@org.edu',
    })
    const initialLegacy = makeStoredToken()
    await writeAgyTokenFile(home, initialUnified, platform, AGY_UNIFIED_TOKEN_FILENAME)
    await writeAgyTokenFile(home, initialLegacy, platform)

    const probeHome = antigravityUsageProbeHome(home, platform)
    const probeUnifiedPath = antigravityUnifiedTokenFile(probeHome, platform)
    const probeLegacyPath = antigravityTokenFile(probeHome, platform)
    const homeEnvKey = platform === 'win32' ? 'USERPROFILE' : 'HOME'

    await readAntigravityUsage(
      {
        name: 'Enterprise Antigravity',
        program: '/usr/local/bin/agy',
        args: [],
        env: { [homeEnvKey]: home },
        cwd: home,
        platform,
        timeoutMs: 5_000,
        version: '1.5.32',
        isolatedTokenHome: home,
        run: async () => {
          expect(await readFile(probeUnifiedPath, 'utf8')).toBe(initialUnified)
          expect(await readFile(probeLegacyPath, 'utf8')).toBe(initialLegacy)
          await writeFile(probeUnifiedPath, refreshedUnified, 'utf8')
          return makeProgramRun(VALID_USAGE_JSON, VALID_USAGE_JSON, 0)
        },
      },
      Date.now(),
    )

    await expect(readFile(probeUnifiedPath, 'utf8')).rejects.toThrow()
    await expect(readFile(probeLegacyPath, 'utf8')).rejects.toThrow()
    expect(await readFile(antigravityUnifiedTokenFile(home, platform), 'utf8')).toBe(
      refreshedUnified,
    )
    expect(await readFile(antigravityTokenFile(home, platform), 'utf8')).toBe(initialLegacy)
  })
})

describe('parseAntigravityAcpUsage', () => {
  it('parses agy 1.5.31 ACP /usage markdown with session context, tokens, and quota groups', () => {
    const now = Date.UTC(2026, 11, 15, 16, 40, 0)
    const markdown = [
      '### Session',
      '- Context: 9,676 / 1,048,576 tokens (1%)',
      '- Total tokens: 9,676 (input: 9,646, output: 30, incl. 28 thinking)',
      '',
      '### Quota',
      '- **Gemini Models**',
      '  - Weekly Limit Remaining: 99% (resets 2026-12-22 08:22 PST)',
      '  - Five Hour Limit Remaining: 96% (resets 2026-12-15 13:22 PST)',
      '- **Claude and GPT models**',
      '  - Weekly Limit Remaining: 100%',
      '  - Five Hour Limit Remaining: Quota exhausted (resets 2026-12-15 21:00 UTC)',
    ].join('\n')

    const existing = [
      {
        window: 'seven_day_gemini_models',
        label: 'Weekly · Gemini Models',
        usedPercent: 1,
        resetsAt: Date.UTC(2026, 11, 22, 16, 22, 4),
        state: 'ok' as const,
        observedAt: now - 60_000,
        models: ['Gemini 4 Neon', 'Gemini 4 Carbon'],
      },
    ]

    const parsed = parseAntigravityAcpUsage(markdown, now, existing)
    expect(parsed).not.toBeNull()
    expect(parsed?.context).toEqual({ used: 9676, size: 1048576 })
    expect(parsed?.totalTokens).toBe(9676)
    expect(parsed?.usage.limits).toEqual([
      {
        window: 'seven_day_gemini_models',
        label: 'Weekly · Gemini Models',
        usedPercent: 1,
        // Preserves cached second precision when minute matches.
        resetsAt: Date.UTC(2026, 11, 22, 16, 22, 4),
        state: 'ok',
        observedAt: now,
        models: ['Gemini 4 Neon', 'Gemini 4 Carbon'],
      },
      {
        window: 'five_hour_gemini_models',
        label: '5-hour · Gemini Models',
        usedPercent: 4,
        resetsAt: Date.UTC(2026, 11, 15, 21, 22, 0),
        state: 'ok',
        observedAt: now,
      },
      {
        window: 'seven_day_claude_and_gpt_models',
        label: 'Weekly · Claude and GPT models',
        usedPercent: 0,
        resetsAt: null,
        state: 'ok',
        observedAt: now,
      },
      {
        window: 'five_hour_claude_and_gpt_models',
        label: '5-hour · Claude and GPT models',
        usedPercent: 100,
        resetsAt: Date.UTC(2026, 11, 15, 21, 0, 0),
        state: 'reached',
        observedAt: now,
      },
    ])
  })

  it('skips unavailable quota rows and ignores non-usage markdown replies', () => {
    const now = Date.UTC(2026, 11, 15, 16, 40, 0)
    const unavailable = [
      '### Quota',
      '- **Gemini Models**',
      '  - Weekly Limit Remaining: Quota info unavailable',
      '  - Five Hour Limit Remaining: 80% (resets 2026-12-15 22:00 GMT+8)',
    ].join('\n')

    const parsed = parseAntigravityAcpUsage(unavailable, now)
    expect(parsed?.hasQuotaSection).toBe(true)
    expect(parsed?.usage.limits).toHaveLength(1)
    expect(parsed?.usage.limits[0]).toMatchObject({
      window: 'five_hour_gemini_models',
      usedPercent: 20,
      resetsAt: Date.UTC(2026, 11, 15, 14, 0, 0),
    })

    const sessionOnly = [
      '### Session',
      '- Context: 4,096 / 1,048,576 tokens (0%)',
      '- Total tokens: 4,096 (input: 4,000, output: 96)',
    ].join('\n')
    const parsedSessionOnly = parseAntigravityAcpUsage(sessionOnly, now)
    expect(parsedSessionOnly).not.toBeNull()
    expect(parsedSessionOnly?.hasQuotaSection).toBe(false)
    expect(parsedSessionOnly?.usage.limits).toEqual([])
    expect(parsedSessionOnly?.context).toEqual({ used: 4096, size: 1048576 })

    expect(parseAntigravityAcpUsage('Here is a normal answer.', now)).toBeNull()
    expect(parseAntigravityAcpResetTime('2026-12-22T16:22:04Z')).toBe(
      Date.UTC(2026, 11, 22, 16, 22, 4),
    )
  })

  it('disambiguates CST and other ambiguous abbreviations against the host IANA time zone (#6420)', () => {
    // Asia/Shanghai, Asia/Taipei, Asia/Macau, and PRC return ICU en-US short name "GMT+8", yet
    // Go/POSIX `agy` prints "CST" for UTC+8.
    for (const tz of [
      'Asia/Shanghai',
      'Asia/Taipei',
      'Asia/Macau',
      'Asia/Chongqing',
      'Asia/Harbin',
      'PRC',
      'ROC',
    ]) {
      expect(parseAntigravityAcpResetTime('2026-12-16 18:51 CST', { timeZone: tz })).toBe(
        Date.UTC(2026, 11, 16, 10, 51, 0),
      )
    }

    // North American Central Time resolves CST as UTC-6, and EST hosts do not misclaim CST as Cuba.
    expect(
      parseAntigravityAcpResetTime('2026-12-16 18:51 CST', { timeZone: 'America/Chicago' }),
    ).toBe(Date.UTC(2026, 11, 17, 0, 51, 0))
    expect(
      parseAntigravityAcpResetTime('2026-12-16 18:51 CST', { timeZone: 'America/New_York' }),
    ).toBe(Date.UTC(2026, 11, 17, 0, 51, 0))
    expect(parseAntigravityAcpResetTime('2026-12-16 18:51 CST', { timeZone: 'UTC' })).toBe(
      Date.UTC(2026, 11, 17, 0, 51, 0),
    )
    // Cuba uses UTC-5 for CST and UTC-4 for CDT.
    expect(
      parseAntigravityAcpResetTime('2026-12-16 18:51 CST', { timeZone: 'America/Havana' }),
    ).toBe(Date.UTC(2026, 11, 16, 23, 51, 0))
    expect(
      parseAntigravityAcpResetTime('2026-07-16 18:51 CDT', { timeZone: 'America/Havana' }),
    ).toBe(Date.UTC(2026, 6, 16, 22, 51, 0))

    // Other ambiguous abbreviations whose ICU short name is GMT+/-X.
    expect(parseAntigravityAcpResetTime('2026-12-16 18:51 IST', { timeZone: 'Asia/Kolkata' })).toBe(
      Date.UTC(2026, 11, 16, 13, 21, 0),
    )
    expect(
      parseAntigravityAcpResetTime('2026-12-16 18:51 IST', { timeZone: 'Asia/Jerusalem' }),
    ).toBe(Date.UTC(2026, 11, 16, 16, 51, 0))
    expect(
      parseAntigravityAcpResetTime('2026-07-16 18:51 IST', { timeZone: 'Europe/Dublin' }),
    ).toBe(Date.UTC(2026, 6, 16, 17, 51, 0))
    expect(parseAntigravityAcpResetTime('2026-12-16 18:51 BST', { timeZone: 'Asia/Dhaka' })).toBe(
      Date.UTC(2026, 11, 16, 12, 51, 0),
    )
    expect(
      parseAntigravityAcpResetTime('2026-07-16 18:51 BST', { timeZone: 'Europe/London' }),
    ).toBe(Date.UTC(2026, 6, 16, 17, 51, 0))
    expect(parseAntigravityAcpResetTime('2026-12-16 18:51 AST', { timeZone: 'Asia/Riyadh' })).toBe(
      Date.UTC(2026, 11, 16, 15, 51, 0),
    )
    // Manila uses PST for UTC+8, whereas Shanghai must keep North American PST as UTC-8.
    expect(parseAntigravityAcpResetTime('2026-12-16 18:51 PST', { timeZone: 'Asia/Manila' })).toBe(
      Date.UTC(2026, 11, 16, 10, 51, 0),
    )
    expect(
      parseAntigravityAcpResetTime('2026-12-16 08:22 PST', { timeZone: 'Asia/Shanghai' }),
    ).toBe(Date.UTC(2026, 11, 16, 16, 22, 0))
    // Generic UTC+8 zones (e.g. Etc/GMT-8) also match CST's valid offset list.
    expect(parseAntigravityAcpResetTime('2026-12-16 18:51 CST', { timeZone: 'Etc/GMT-8' })).toBe(
      Date.UTC(2026, 11, 16, 10, 51, 0),
    )
  })

  it('preserves accurate agy usage --json reset timestamps against Asia/Shanghai CST and ambiguous ACP /usage parses (#6420)', () => {
    const now = Date.UTC(2026, 11, 16, 7, 49, 0)
    const markdown = [
      '### Quota',
      '- **Gemini Models**',
      '  - Weekly Limit Remaining: 70% (resets 2026-12-20 12:32 CST)',
      '  - Five Hour Limit Remaining: 60% (resets 2026-12-16 18:51 CST)',
    ].join('\n')

    const existing = [
      {
        window: 'seven_day_gemini_models',
        label: 'Weekly · Gemini Models',
        usedPercent: 25,
        resetsAt: Date.UTC(2026, 11, 20, 4, 32, 30), // 2026-12-20 12:32:30 +08:00
        state: 'ok' as const,
        observedAt: now - 30_000,
        models: ['Gemini 4 Neon'],
      },
      {
        window: 'five_hour_gemini_models',
        label: '5-hour · Gemini Models',
        usedPercent: 30,
        resetsAt: Date.UTC(2026, 11, 16, 10, 51, 48), // 2026-12-16 18:51:48 +08:00
        state: 'ok' as const,
        observedAt: now - 30_000,
        models: ['Gemini 4 Neon'],
      },
    ]

    // On Asia/Shanghai, CST resolves directly to UTC+8 and keeps --json second precision.
    const shanghaiParsed = parseAntigravityAcpUsage(markdown, now, existing, {
      timeZone: 'Asia/Shanghai',
    })
    expect(shanghaiParsed?.usage.limits).toEqual([
      expect.objectContaining({
        window: 'seven_day_gemini_models',
        usedPercent: 30,
        resetsAt: Date.UTC(2026, 11, 20, 4, 32, 30),
        models: ['Gemini 4 Neon'],
      }),
      expect.objectContaining({
        window: 'five_hour_gemini_models',
        usedPercent: 40,
        resetsAt: Date.UTC(2026, 11, 16, 10, 51, 48),
        models: ['Gemini 4 Neon'],
      }),
    ])

    // Even when an ambiguous CST fallback cannot be confirmed by the host TZ (e.g. UTC),
    // it must not overwrite an active accurate --json reset timestamp with a +14h error.
    const utcFallbackParsed = parseAntigravityAcpUsage(markdown, now, existing, {
      timeZone: 'UTC',
    })
    expect(utcFallbackParsed?.usage.limits).toEqual([
      expect.objectContaining({
        window: 'seven_day_gemini_models',
        resetsAt: Date.UTC(2026, 11, 20, 4, 32, 30),
      }),
      expect.objectContaining({
        window: 'five_hour_gemini_models',
        resetsAt: Date.UTC(2026, 11, 16, 10, 51, 48),
      }),
    ])

    // Once the previous window has expired, a new reset timestamp does replace it.
    const afterExpiry = Date.UTC(2026, 11, 16, 11, 0, 0)
    const refreshedMarkdown = [
      '### Quota',
      '- **Gemini Models**',
      '  - Five Hour Limit Remaining: 95% (resets 2026-12-16 23:55 CST)',
    ].join('\n')
    const afterExpiryParsed = parseAntigravityAcpUsage(refreshedMarkdown, afterExpiry, existing, {
      timeZone: 'Asia/Shanghai',
    })
    expect(afterExpiryParsed?.usage.limits[0]?.resetsAt).toBe(Date.UTC(2026, 11, 16, 15, 55, 0))
  })
})

describe('Antigravity quota group catalog change detection (#6339)', () => {
  const freeGemini = [
    {
      window: 'five_hour_gemini_models',
      label: '5-hour · Gemini Models',
      usedPercent: 10,
      resetsAt: null,
      state: 'ok' as const,
      observedAt: 1000,
      models: ['Gemini 4 Hydrogen'],
    },
  ]
  const upgradedMultiGroup = [
    {
      window: 'five_hour_gemini_models',
      label: '5-hour · Gemini Models',
      usedPercent: 5,
      resetsAt: null,
      state: 'ok' as const,
      observedAt: 2000,
      models: ['Gemini 4 Neon', 'Gemini 4 Carbon', 'Gemini 4 Hydrogen'],
    },
    {
      window: 'five_hour_claude_and_gpt_models',
      label: '5-hour · Claude and GPT models',
      usedPercent: 0,
      resetsAt: null,
      state: 'ok' as const,
      observedAt: 2000,
      models: ['Claude Opus 5.5', 'Claude Sonnet 5.5'],
    },
  ]
  const acpMultiGroupWithoutModels = [
    {
      window: 'five_hour_gemini_models',
      label: '5-hour · Gemini Models',
      usedPercent: 12,
      resetsAt: null,
      state: 'ok' as const,
      observedAt: 3000,
    },
    {
      window: 'seven_day_claude_and_gpt_models',
      label: 'Weekly · Claude and GPT models',
      usedPercent: 0,
      resetsAt: null,
      state: 'ok' as const,
      observedAt: 3000,
    },
  ]

  it('extracts normalized group keys and detects quota group upgrades, downgrades, and multi-model expectations', () => {
    expect(antigravityQuotaGroupKey('five_hour_gemini_models')).toBe('gemini_models')
    expect(antigravityQuotaGroupKey('seven_day_claude_and_gpt_models')).toBe(
      'claude_and_gpt_models',
    )
    expect(antigravityQuotaGroupKey('gemini_teams_quota_usage')).toBe('gemini_teams_quota')
    expect(antigravityQuotaGroupKey('workspace_ai_credits_usage')).toBe('workspace_ai_credits')

    expect(antigravityQuotaGroupsChanged([], upgradedMultiGroup)).toBe(false)
    expect(antigravityQuotaGroupsChanged(freeGemini, freeGemini)).toBe(false)
    expect(antigravityQuotaGroupsChanged(freeGemini, upgradedMultiGroup)).toBe(true)
    expect(antigravityQuotaGroupsChanged(upgradedMultiGroup, acpMultiGroupWithoutModels)).toBe(
      false,
    )
    expect(
      antigravityQuotaGroupsChanged(freeGemini, [
        { ...freeGemini[0]!, models: ['Gemini 4 Neon', 'Gemini 4 Hydrogen'] },
      ]),
    ).toBe(true)

    expect(antigravityQuotaGroupsShrank(freeGemini, upgradedMultiGroup)).toBe(false)
    expect(antigravityQuotaGroupsShrank(upgradedMultiGroup, freeGemini)).toBe(true)
    expect(antigravityLimitsExpectMultipleModels(freeGemini)).toBe(false)
    expect(antigravityLimitsExpectMultipleModels(upgradedMultiGroup)).toBe(true)
    expect(antigravityLimitsExpectMultipleModels(acpMultiGroupWithoutModels)).toBe(true)
    expect(antigravityQuotaSignature(freeGemini)).not.toBe(
      antigravityQuotaSignature(upgradedMultiGroup),
    )
  })
})

describe('Antigravity tier classification and Workspace Team plan support (#7264)', () => {
  const TIER_CASES: ReadonlyArray<
    readonly [
      id: string,
      category: AntigravityTierCategory | null,
      signIn: 'oauth-personal' | 'oauth-business' | null,
    ]
  > = [
    // Personal Google Accounts
    ['free-tier', 'personal', 'oauth-personal'],
    ['g1-plus-tier', 'personal', 'oauth-personal'],
    ['g1-pro-tier', 'personal', 'oauth-personal'],
    ['g1-ultra-tier', 'personal', 'oauth-personal'],
    ['g1-ultra-lite-tier', 'personal', 'oauth-personal'],
    ['gdp-premium-tier', 'personal', 'oauth-personal'],
    ['standard-tier', 'personal', 'oauth-personal'],
    ['legacy-tier', 'personal', 'oauth-personal'],
    ['g1-future-plan-tier', 'personal', 'oauth-personal'],
    ['gdp-future-tier', 'personal', 'oauth-personal'],

    // Google Workspace (Team Standard/Premium, Ultra for Business, Workspace editions,
    // Gemini Business, PAYG, unlicensed Starter Quota, and tolerant prefix fallbacks)
    ['ws-gemini-teams-standard-tier', 'workspace', 'oauth-personal'],
    ['ws-gemini-teams-premium-tier', 'workspace', 'oauth-personal'],
    ['ws-ai-ultra-business-tier', 'workspace', 'oauth-personal'],
    ['ws-future-team-tier', 'workspace', 'oauth-personal'],
    ['ge-workspace-business-starter-tier', 'workspace', 'oauth-personal'],
    ['ge-workspace-business-standard-tier', 'workspace', 'oauth-personal'],
    ['ge-workspace-business-plus-tier', 'workspace', 'oauth-personal'],
    ['ge-workspace-enterprise-starter-tier', 'workspace', 'oauth-personal'],
    ['ge-workspace-enterprise-standard-tier', 'workspace', 'oauth-personal'],
    ['ge-workspace-enterprise-plus-tier', 'workspace', 'oauth-personal'],
    ['ge-workspace-ai-expanded-access-tier', 'workspace', 'oauth-personal'],
    ['ge-workspace-future-edition-tier', 'workspace', 'oauth-personal'],
    ['ge-business-tier', 'workspace', 'oauth-personal'],
    ['ge-business-premium-tier', 'workspace', 'oauth-personal'],
    ['ge-business-trial-tier', 'workspace', 'oauth-personal'],
    ['ge-business-future-tier', 'workspace', 'oauth-personal'],
    ['agy-business-paygo-tier', 'workspace', 'oauth-personal'],
    ['agy-business-future-tier', 'workspace', 'oauth-personal'],
    ['unlicensed-tier', 'workspace', 'oauth-personal'],

    // Gemini Enterprise & Google Cloud
    ['gcp-enterprise-tier', 'enterprise', 'oauth-business'],
    ['gcp-standard-tier', 'enterprise', 'oauth-business'],
    ['gcp-ge-paygo-tier', 'enterprise', 'oauth-business'],
    ['gcp-ge-plus-tier', 'enterprise', 'oauth-business'],
    ['gcp-ge-standard-tier', 'enterprise', 'oauth-business'],
    ['gcp-ge-standard-emerging-tier', 'enterprise', 'oauth-business'],
    ['gcp-ge-ultra-tier', 'enterprise', 'oauth-business'],
    ['gcp-ge-edu-tier', 'enterprise', 'oauth-business'],
    ['gcp-ge-edu-pro-tier', 'enterprise', 'oauth-business'],
    ['gcp-ge-edu-emerging-tier', 'enterprise', 'oauth-business'],
    ['gcp-ge-edu-pro-emerging-tier', 'enterprise', 'oauth-business'],
    ['gcp-ge-edu-gov-emerging-tier', 'enterprise', 'oauth-business'],
    ['gcp-ge-frontline-worker-tier', 'enterprise', 'oauth-business'],
    ['gcp-ge-frontline-starter-tier', 'enterprise', 'oauth-business'],
    ['gcp-future-enterprise-tier', 'enterprise', 'oauth-business'],
    ['business-enterprise-tier', 'enterprise', 'oauth-business'],
    ['enterprise-agent-tier', 'enterprise', 'oauth-business'],

    // Unknown / missing ids
    ['unknown-tier', null, null],
    ['custom-plan', null, null],
    ['', null, null],
  ]

  it.each(TIER_CASES)(
    'classifies tier %j as %j and resolves sign-in %j',
    (id, expectedCategory, expectedSignIn) => {
      const meta = { antigravity: { tier: { id, name: 'Plan Name' } } }
      expect(classifyAntigravityTier(id)).toBe(expectedCategory)
      expect(classifyAntigravityTier(id.toUpperCase())).toBe(expectedCategory)
      expect(classifyAntigravityTier(meta)).toBe(expectedCategory)
      expect(antigravityTierSignIn(meta)).toBe(expectedSignIn)
      expect(antigravityLimitsRead(antigravityTierSignIn(meta))).toBe(
        expectedSignIn ? 'read' : 'unknown',
      )
    },
  )

  it('never labels Workspace or Team plans with consumer 5x/20x Ultra badges', () => {
    const teamCases = [
      {
        id: 'ws-gemini-teams-standard-tier',
        name: 'Team Standard',
        description: 'Per-seat baseline Gemini quota (~1x Google AI Pro)',
      },
      {
        id: 'ws-gemini-teams-premium-tier',
        name: 'Team Premium',
        description: 'Per-seat baseline Gemini quota (5x Team Standard)',
      },
      {
        id: 'ws-gemini-teams-premium-tier',
        name: 'Team Premium 5x',
        description: '20x higher capacity',
      },
      {
        id: 'ws-ai-ultra-business-tier',
        name: 'Google AI Ultra for Business',
        description: 'Ultra tier for Workspace',
      },
      {
        id: 'ge-workspace-business-standard-tier',
        name: 'Workspace Business Standard',
        description: '5x included quota',
      },
      {
        id: 'agy-business-paygo-tier',
        name: 'Workspace Pay-As-You-Go',
        description: 'Workspace AI Credits',
      },
      {
        id: 'unlicensed-tier',
        name: 'Antigravity Starter Quota',
        description: 'Starter quota',
      },
      // Display-name-only metadata without a tier id must also avoid badging Team plans.
      {
        name: 'Team Premium',
        description: '5x Team Standard',
      },
    ]

    for (const tier of teamCases) {
      expect(antigravityTierMultiple({ antigravity: { tier } })).toBeNull()
    }

    // Consumer Google One Ultra multipliers remain unchanged.
    expect(
      antigravityTierMultiple({
        antigravity: { tier: { id: 'g1-ultra-tier', name: 'Google AI Ultra' } },
      }),
    ).toBe('20x')
    expect(
      antigravityTierMultiple({
        antigravity: { tier: { id: 'g1-ultra-lite-tier', name: 'Google AI Ultra Lite' } },
      }),
    ).toBe('5x')
    expect(
      antigravityTierMultiple({
        antigravity: { tier: { id: 'g1-pro-tier', name: 'Google AI Pro' } },
      }),
    ).toBeNull()
  })

  it('omits fabricated 0% limits for bucketless Workspace Team / PAYG summaries while keeping real numeric buckets and balances', () => {
    const now = Date.UTC(2026, 11, 18, 12, 0, 0)

    const liveTeamReply = {
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Gemini Models',
              description:
                'Your Gemini usage draws from your quota, with optional pay-as-you-go overages managed by your administrator. Contact your administrator for usage details.',
              buckets: [],
            },
            {
              name: 'Third-Party Models',
              description:
                'Not included in base quota. Usage is billed pay-as-you-go. Contact your administrator for access.',
              buckets: [],
            },
          ],
        },
      },
    }
    expect(parseAntigravityUsage(liveTeamReply, now)).toEqual({ limits: [], balances: [] })
    expect(isAntigravityAdminManagedUsage(liveTeamReply)).toBe(true)

    const teamSummaryReply = {
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Gemini Teams Quota',
              description: "Your usage draws from your organization's shared quota pool.",
              buckets: [],
            },
          ],
        },
      },
    }
    expect(parseAntigravityUsage(teamSummaryReply, now)).toEqual({ limits: [], balances: [] })
    expect(isAntigravityAdminManagedUsage(teamSummaryReply)).toBe(true)

    const teamUntimedFraction = parseAntigravityUsage(
      {
        status: 'SUCCESS',
        command: {
          name: 'usage',
          data: {
            groups: [
              {
                name: 'Gemini Teams Quota',
                description: 'Models within this group: Gemini 4 Neon, Gemini 4 Carbon',
                buckets: [{ name: 'Shared Quota', remaining_fraction: 0.75 }],
              },
            ],
          },
        },
      },
      now,
    )
    expect(teamUntimedFraction).toEqual({
      limits: [
        {
          window: 'gemini_teams_quota_usage',
          label: 'Usage · Gemini Teams Quota',
          usedPercent: 25,
          resetsAt: null,
          state: 'ok',
          observedAt: now,
          models: ['Gemini 4 Neon', 'Gemini 4 Carbon'],
        },
      ],
      balances: [],
    })
    expect(windowParts(teamUntimedFraction!.limits[0]!)).toEqual({
      provider: null,
      kind: 'usage',
      count: null,
      scope: 'Gemini Teams Quota',
    })

    const workspaceCreditsInfoReply = {
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Workspace AI Credits',
              description: "Usage is billed through your organization's pay-as-you-go AI credits.",
              buckets: [],
            },
          ],
        },
      },
    }
    expect(parseAntigravityUsage(workspaceCreditsInfoReply, now)).toEqual({
      limits: [],
      balances: [],
    })
    expect(isAntigravityAdminManagedUsage(workspaceCreditsInfoReply)).toBe(true)

    const workspaceCreditsAmountReply = {
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Workspace AI Credits',
              buckets: [{ name: 'Remaining', remaining_amount: 500 }],
            },
          ],
        },
      },
    }
    expect(parseAntigravityUsage(workspaceCreditsAmountReply, now)).toEqual({
      limits: [],
      balances: [{ label: 'Workspace AI Credits', amount: 500, currency: 'credits' }],
    })
    expect(isAntigravityAdminManagedUsage(workspaceCreditsAmountReply)).toBe(false)

    // Top-level administrator-managed description yields no fake 0% limit but flags adminManaged.
    const topDescriptionReply = {
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          description: 'Gemini Teams Quota is managed by your workspace administrator.',
          groups: [],
        },
      },
    }
    expect(parseAntigravityUsage(topDescriptionReply, now)).toEqual({ limits: [], balances: [] })
    expect(isAntigravityAdminManagedUsage(topDescriptionReply)).toBe(true)

    // Bare Third-Party access notice or personal models-only empty group does not match adminManaged.
    const thirdPartyOnlyReply = {
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Third-Party Models',
              description:
                'Not included in base quota. Usage is billed pay-as-you-go. Contact your administrator for access.',
              buckets: [],
            },
          ],
        },
      },
    }
    expect(parseAntigravityUsage(thirdPartyOnlyReply, now)).toEqual({ limits: [], balances: [] })
    expect(isAntigravityAdminManagedUsage(thirdPartyOnlyReply)).toBe(false)

    // Unenabled Third-Party Models with a disabled placeholder bucket is also omitted, while a
    // sibling Gemini group with real timed buckets stays intact (#7411).
    const mixedWithUnenabledThirdParty = {
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Gemini Models',
              description: 'Models within this group: Gemini 4 Neon',
              buckets: [
                {
                  window: '5h',
                  remaining_fraction: 0.9,
                  reset_time: '2026-12-18T16:00:00Z',
                },
              ],
            },
            {
              name: 'Third-Party Models',
              description:
                'Not included in base quota. Usage is billed pay-as-you-go. Contact your administrator for access.',
              buckets: [{ name: 'Access', disabled: true }],
            },
          ],
        },
      },
    }
    expect(parseAntigravityUsage(mixedWithUnenabledThirdParty, now)).toEqual({
      limits: [
        {
          window: 'five_hour_gemini_models',
          label: '5-hour · Gemini Models',
          usedPercent: 10,
          resetsAt: Date.UTC(2026, 11, 18, 16, 0, 0),
          state: 'ok',
          observedAt: now,
          models: ['Gemini 4 Neon'],
        },
      ],
      balances: [],
    })
    expect(isAntigravityAdminManagedUsage(mixedWithUnenabledThirdParty)).toBe(false)

    const emptyPersonalGroupReply = {
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Gemini Models',
              description: 'Models within this group: Gemini 4 Neon',
              buckets: [],
            },
          ],
        },
      },
    }
    expect(parseAntigravityUsage(emptyPersonalGroupReply, now)).toEqual({
      limits: [],
      balances: [],
    })
    expect(isAntigravityAdminManagedUsage(emptyPersonalGroupReply)).toBe(false)

    // Personal and Enterprise timed replies remain unchanged.
    const timed = parseAntigravityUsage(
      {
        status: 'SUCCESS',
        command: {
          name: 'usage',
          data: {
            groups: [
              {
                name: 'Gemini Models',
                description: 'Models within this group: Gemini 4 Neon, Gemini 4 Carbon',
                buckets: [
                  {
                    window: '5h',
                    remaining_fraction: 0.8,
                    reset_time: '2026-12-18T16:00:00Z',
                  },
                  {
                    window: 'weekly',
                    remaining_fraction: 1,
                    reset_time: '1970-01-01T00:00:00Z',
                  },
                ],
              },
            ],
          },
        },
      },
      now,
    )
    expect(timed).toEqual({
      limits: [
        {
          window: 'five_hour_gemini_models',
          label: '5-hour · Gemini Models',
          usedPercent: 20,
          resetsAt: Date.UTC(2026, 11, 18, 16, 0, 0),
          state: 'ok',
          observedAt: now,
          models: ['Gemini 4 Neon', 'Gemini 4 Carbon'],
        },
        {
          window: 'seven_day_gemini_models',
          label: 'Weekly · Gemini Models',
          usedPercent: 0,
          resetsAt: null,
          state: 'ok',
          observedAt: now,
          models: ['Gemini 4 Neon', 'Gemini 4 Carbon'],
        },
      ],
      balances: [],
    })
  })

  it('clamps remaining_fraction slightly above 1 to 100% remaining on both timed and untimed buckets while dropping negative and non-numeric values', () => {
    const now = Date.UTC(2026, 11, 25, 1, 0, 0)
    const parsed = parseAntigravityUsage(
      {
        status: 'SUCCESS',
        command: {
          name: 'usage',
          data: {
            groups: [
              {
                name: 'Gemini Models',
                description: 'Models within this group: Gemini 4 Neon',
                buckets: [
                  {
                    id: 'gemini-weekly',
                    name: 'Weekly Limit Remaining',
                    window: 'weekly',
                    remaining_fraction: 1.0052348375320435,
                    reset_time: '2026-12-28T02:05:54Z',
                  },
                  {
                    id: 'gemini-5h',
                    name: 'Five Hour Limit Remaining',
                    window: '5h',
                    remaining_fraction: 0.98,
                    reset_time: '2026-12-25T04:45:11Z',
                  },
                ],
              },
              {
                name: 'Untimed Pool',
                buckets: [{ name: 'Shared Quota', remaining_fraction: 1.02 }],
              },
              {
                name: 'Invalid Timed',
                buckets: [
                  { window: '5h', remaining_fraction: -0.05 },
                  { window: 'weekly', remaining_fraction: 'not-a-number' },
                ],
              },
              {
                name: 'Invalid Untimed',
                buckets: [
                  { name: 'Negative', remaining_fraction: -1 },
                  { name: 'NaN', remaining_fraction: Number.NaN },
                  { name: 'Inf', remaining_fraction: Number.POSITIVE_INFINITY },
                ],
              },
            ],
          },
        },
      },
      now,
    )

    expect(parsed).toEqual({
      limits: [
        {
          window: 'seven_day_gemini_models',
          label: 'Weekly · Gemini Models',
          usedPercent: 0,
          resetsAt: Date.UTC(2026, 11, 28, 2, 5, 54),
          state: 'ok',
          observedAt: now,
          models: ['Gemini 4 Neon'],
        },
        {
          window: 'five_hour_gemini_models',
          label: '5-hour · Gemini Models',
          usedPercent: expect.closeTo(2, 5),
          resetsAt: Date.UTC(2026, 11, 25, 4, 45, 11),
          state: 'ok',
          observedAt: now,
          models: ['Gemini 4 Neon'],
        },
        {
          window: 'untimed_pool_usage',
          label: 'Usage · Untimed Pool',
          usedPercent: 0,
          resetsAt: null,
          state: 'ok',
          observedAt: now,
        },
      ],
      balances: [],
    })
  })

  it('omits fabricated 0% limits for prose-only Workspace ACP /usage markdown while keeping balances and percentages', () => {
    const now = Date.UTC(2026, 11, 18, 12, 0, 0)

    const teamMarkdown = [
      '### Session',
      '- Context: 1,200 / 1,048,576 tokens (0%)',
      '- Total tokens: 1,200 (input: 1,000, output: 200)',
      '',
      '### Quota',
      "- **Gemini Teams Quota**: Your usage draws from your organization's shared quota pool.",
    ].join('\n')
    const teamParsed = parseAntigravityAcpUsage(teamMarkdown, now)
    expect(teamParsed).toEqual({
      usage: { limits: [], balances: [] },
      context: { used: 1200, size: 1048576 },
      totalTokens: 1200,
      hasQuotaSection: true,
      adminManaged: true,
    })

    const creditsMarkdown = [
      '### Quota',
      "- **Workspace AI Credits**: Usage is billed through your organization's pay-as-you-go AI credits.",
    ].join('\n')
    const creditsParsed = parseAntigravityAcpUsage(creditsMarkdown, now)
    expect(creditsParsed).toEqual({
      usage: { limits: [], balances: [] },
      context: null,
      totalTokens: null,
      hasQuotaSection: true,
      adminManaged: true,
    })

    const creditsAmountMarkdown = [
      '### Quota',
      '- **Workspace AI Credits**',
      '  - Remaining: 500',
    ].join('\n')
    expect(parseAntigravityAcpUsage(creditsAmountMarkdown, now)?.usage).toEqual({
      limits: [],
      balances: [{ label: 'Workspace AI Credits', amount: 500, currency: 'credits' }],
    })

    const untimedPercentMarkdown = [
      '### Quota',
      '- **Gemini Teams Quota**',
      '  - Shared Quota: 80%',
    ].join('\n')
    expect(parseAntigravityAcpUsage(untimedPercentMarkdown, now)?.usage).toEqual({
      limits: [
        {
          window: 'gemini_teams_quota_usage',
          label: 'Usage · Gemini Teams Quota',
          usedPercent: 20,
          resetsAt: null,
          state: 'ok',
          observedAt: now,
        },
      ],
      balances: [],
    })

    // agy ACP error messages under ### Quota remain filtered out so they are not treated as data.
    for (const msg of [
      'Account quota is unavailable.',
      'No account quota summary is available for this account.',
      'Unable to retrieve account quota: permission denied',
    ]) {
      const errParsed = parseAntigravityAcpUsage(
        ['### Session', '- Context: 100 / 1,000 tokens (10%)', '', '### Quota', `- ${msg}`].join(
          '\n',
        ),
        now,
      )
      expect(errParsed?.usage).toEqual({ limits: [], balances: [] })
      expect(errParsed?.adminManaged).toBeUndefined()
    }

    // Live Workspace Team Standard ACP /usage markdown with both Gemini Models (admin-managed) and
    // unenabled Third-Party Models never fabricates 0% or 100% limits (#7411).
    const liveWorkspaceInline = [
      '### Session',
      '- Context: 2,048 / 1,048,576 tokens (0%)',
      '- Total tokens: 2,048',
      '',
      '### Quota',
      '- **Gemini Models**: Your Gemini usage draws from your quota, with optional pay-as-you-go overages managed by your administrator. Contact your administrator for usage details.',
      '- **Third-Party Models**: Not included in base quota. Usage is billed pay-as-you-go. Contact your administrator for access.',
    ].join('\n')
    expect(parseAntigravityAcpUsage(liveWorkspaceInline, now)).toEqual({
      usage: { limits: [], balances: [] },
      context: { used: 2048, size: 1048576 },
      totalTokens: 2048,
      hasQuotaSection: true,
      adminManaged: true,
    })

    // Indented prose bullets and key-value notices under group headings preserve adminManaged and
    // ignore not-included Third-Party Models even if they mention "disabled" or percentages (#7411).
    const liveWorkspaceIndented = [
      '### Quota',
      '- **Gemini Models**',
      '  - Your Gemini usage draws from your quota, with optional pay-as-you-go overages managed by your administrator. Contact your administrator for usage details.',
      '- **Third-Party Models**',
      '  - Access: Not included in base quota. Disabled by administrator. Contact your administrator for access.',
    ].join('\n')
    expect(parseAntigravityAcpUsage(liveWorkspaceIndented, now)).toEqual({
      usage: { limits: [], balances: [] },
      context: null,
      totalTokens: null,
      hasQuotaSection: true,
      adminManaged: true,
    })

    const unenabledThirdPartyOnly = [
      '### Quota',
      '- **Third-Party Models**: Not included in base quota (0% included). Usage is billed pay-as-you-go. Contact your administrator for access.',
    ].join('\n')
    expect(parseAntigravityAcpUsage(unenabledThirdPartyOnly, now)).toBeNull()
  })

  it('prunes legacy persisted fabricated 0% Workspace Team limits while keeping real timed and numeric buckets (#7411)', () => {
    const now = Date.UTC(2026, 11, 18, 12, 0, 0)
    const kept = pruneFabricatedAntigravityLimits([
      {
        window: 'gemini_models_usage',
        label: 'Usage · Gemini Models',
        usedPercent: 0,
        resetsAt: null,
        state: 'ok',
        observedAt: now,
      },
      {
        window: 'third_party_models_usage',
        label: 'Usage · Third-Party Models',
        usedPercent: 0,
        resetsAt: null,
        state: 'ok',
        observedAt: now,
      },
      {
        window: 'gemini_teams_quota_usage',
        label: 'Usage · Gemini Teams Quota',
        usedPercent: 0,
        resetsAt: null,
        state: 'ok',
        observedAt: now,
      },
      {
        window: 'five_hour_gemini_models',
        label: '5-hour · Gemini Models',
        usedPercent: 0,
        resetsAt: null,
        state: 'ok',
        observedAt: now,
      },
      {
        window: 'seven_day_gemini_models',
        label: 'Weekly · Gemini Models',
        usedPercent: 15,
        resetsAt: now + 3 * 24 * 3600_000,
        state: 'ok',
        observedAt: now,
      },
      {
        window: 'gemini_teams_quota_usage',
        label: 'Usage · Gemini Teams Quota',
        usedPercent: 25,
        resetsAt: null,
        state: 'ok',
        observedAt: now,
        models: ['Gemini 4 Neon'],
      },
    ])
    expect(kept.map((limit) => `${limit.window}:${limit.usedPercent}`)).toEqual([
      'five_hour_gemini_models:0',
      'seven_day_gemini_models:15',
      'gemini_teams_quota_usage:25',
    ])
  })
})

describe('readAntigravityUsage transient network retries (#8381)', () => {
  const VALID_USAGE_JSON = JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              {
                id: 'gemini-5h',
                window: '5h',
                remaining_fraction: 0.85,
                reset_time: '2099-01-01T05:00:00Z',
              },
            ],
          },
        ],
      },
    },
  })

  it('retries transient EOF/timeout errors with bounded backoff and succeeds on retry', async () => {
    const home = await tempFolder('kettu-agy-retry-ok-')
    const delays: number[] = []
    let calls = 0
    const usage = await readAntigravityUsage(
      {
        name: 'agy1',
        program: '/usr/local/bin/agy',
        args: [],
        env: { HOME: home },
        cwd: home,
        platform: 'darwin',
        timeoutMs: 5_000,
        version: '1.6.1',
        random: () => 0.5,
        sleep: async (ms) => {
          delays.push(ms)
        },
        run: async () => {
          calls++
          if (calls === 1) {
            const stderr =
              'Error: Eligibility check failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": EOF\n'
            return makeProgramRun('', stderr, 1)
          }
          if (calls === 2) {
            const stderr =
              'Error: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": net/http: TLS handshake timeout\n'
            return makeProgramRun('', stderr, 1)
          }
          return makeProgramRun(VALID_USAGE_JSON, VALID_USAGE_JSON, 0)
        },
      },
      Date.now(),
    )

    expect(calls).toBe(3)
    expect(delays).toEqual([...DEFAULT_AGY_USAGE_RETRY_DELAYS_MS])
    expect(usage.limits).toHaveLength(1)
    expect(usage.limits[0]?.usedPercent).toBe(15)
  })

  it('retries CLI-log transient timeout behind a sign-in prompt and JSON ERROR transient EOF', async () => {
    const home = await tempFolder('kettu-agy-retry-log-')
    const logDir = path.join(home, '.gemini', 'antigravity-cli', 'log')
    const delays: number[] = []
    let calls = 0

    const usage = await readAntigravityUsage(
      {
        name: 'agy1',
        program: '/usr/local/bin/agy',
        args: [],
        env: { HOME: home },
        cwd: home,
        platform: 'darwin',
        timeoutMs: 5_000,
        version: '1.6.1',
        retryDelaysMs: [100, 300],
        random: () => 0.5,
        sleep: async (ms) => {
          delays.push(ms)
        },
        run: async () => {
          calls++
          if (calls === 1) {
            await mkdir(logDir, { recursive: true })
            await writeFile(
              path.join(logDir, 'cli-20261221_120000.log'),
              'W1221 12:00:00.100 1 auth.go:90] keyringAuth: Post "https://oauth2.googleapis.com/token": TLS handshake timeout\n',
              'utf8',
            )
            return makeProgramRun(
              '',
              'Authentication required. Please sign in to view account usage.\n',
              1,
            )
          }
          if (calls === 2) {
            const errJson = JSON.stringify({
              status: 'ERROR',
              error:
                'Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": connection reset by peer',
            })
            // Simulate stdout-only JSON error without stderr text.
            return makeProgramRun(errJson, '', 0)
          }
          return makeProgramRun(VALID_USAGE_JSON, VALID_USAGE_JSON, 0)
        },
      },
      Date.now(),
    )

    expect(calls).toBe(3)
    expect(delays).toEqual([100, 300])
    expect(usage.limits).toHaveLength(1)
  })

  it('fails cleanly with actionable hostname and cause after bounded retries are exhausted', async () => {
    const home = await tempFolder('kettu-agy-retry-exhausted-')
    const delays: number[] = []
    let calls = 0

    let caught: unknown = null
    try {
      await readAntigravityUsage(
        {
          name: 'agy1',
          program: '/usr/local/bin/agy',
          args: [],
          env: { HOME: home },
          cwd: home,
          platform: 'darwin',
          timeoutMs: 5_000,
          version: '1.6.1',
          random: () => 0.5,
          sleep: async (ms) => {
            delays.push(ms)
          },
          run: async () => {
            calls++
            const stderr =
              'Error: Eligibility check failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": EOF\n'
            return makeProgramRun('', stderr, 1)
          },
        },
        Date.now(),
      )
    } catch (error) {
      caught = error
    }

    expect(calls).toBe(3)
    expect(delays).toEqual([...DEFAULT_AGY_USAGE_RETRY_DELAYS_MS])
    expect(caught).toBeInstanceOf(Error)
    expect(caught).not.toBeInstanceOf(AgentRequestError)
    expect((caught as Error).message).toContain('daily-cloudcode-pa.googleapis.com')
    expect((caught as Error).message).toContain('EOF')
  })

  it('does not retry non-transient auth, verification, region, or spawn errors', async () => {
    const home = await tempFolder('kettu-agy-no-retry-')
    const cases: Array<{ label: string; run: () => Promise<ProgramRun> }> = [
      {
        label: 'invalid_grant token refresh failure',
        run: async () =>
          makeProgramRun(
            '',
            'Error: oauth2: cannot fetch token: 400 Bad Request {"error":"invalid_grant"}\n',
            1,
          ),
      },
      {
        label: 'sign-in required prompt',
        run: async () =>
          makeProgramRun('', 'Authentication required. Please sign in to view account usage.\n', 1),
      },
      {
        label: 'account verification required',
        run: async () =>
          makeProgramRun(
            '',
            'Error: Eligibility check failed: Your current account is not eligible for Antigravity. Verify your account to continue.\n',
            1,
          ),
      },
      {
        label: 'unsupported location',
        run: async () =>
          makeProgramRun(
            '',
            'Error: Eligibility check failed: Antigravity is not available in your region.\n',
            1,
          ),
      },
      {
        label: 'missing binary spawn error',
        run: async () => ({
          code: null,
          signal: null,
          timedOut: false,
          aborted: false,
          error: 'spawn /usr/local/bin/agy ENOENT',
          output: new TextRing(1024),
          stdout: '',
        }),
      },
      {
        label: 'hard subprocess timeout without transient output',
        run: async () => ({
          code: null,
          signal: 'SIGTERM',
          timedOut: true,
          aborted: false,
          output: new TextRing(1024),
          stdout: '',
        }),
      },
    ]

    for (const testCase of cases) {
      let calls = 0
      const delays: number[] = []
      await expect(
        readAntigravityUsage(
          {
            name: 'agy1',
            program: '/usr/local/bin/agy',
            args: [],
            env: { HOME: home },
            cwd: home,
            platform: 'darwin',
            timeoutMs: 5_000,
            version: '1.6.1',
            sleep: async (ms) => {
              delays.push(ms)
            },
            run: async () => {
              calls++
              return testCase.run()
            },
          },
          Date.now(),
        ),
        testCase.label,
      ).rejects.toThrow()
      expect(calls, testCase.label).toBe(1)
      expect(delays, testCase.label).toEqual([])
    }
  })

  it('respects AbortSignal cancellation during backoff without running further retries', async () => {
    const home = await tempFolder('kettu-agy-retry-abort-')
    const controller = new AbortController()
    let calls = 0

    await expect(
      readAntigravityUsage(
        {
          name: 'agy1',
          program: '/usr/local/bin/agy',
          args: [],
          env: { HOME: home },
          cwd: home,
          platform: 'darwin',
          timeoutMs: 5_000,
          version: '1.6.1',
          retryDelaysMs: [5_000, 10_000],
          signal: controller.signal,
          run: async () => {
            calls++
            queueMicrotask(() => controller.abort())
            const stderr =
              'Error: Eligibility check failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": EOF\n'
            return makeProgramRun('', stderr, 1)
          },
        },
        Date.now(),
      ),
    ).rejects.toThrow()

    expect(calls).toBe(1)
  })
})
