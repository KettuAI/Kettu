import { describe, expect, it } from 'vitest'
import {
  configuredClaudeAccount,
  hasClaudeAuthToken,
  hasClaudeOAuthToken,
  hasCustomClaudeBaseUrl,
  isOAuthTokenAuthStatus,
  mapAccount,
  mapAuthStatus,
  mapContextUsage,
  mergeClaudeSettings,
} from './reports'

const signedIn = {
  loggedIn: true,
  authMethod: 'claude.ai',
  apiProvider: 'firstParty',
  email: 'me@example.com',
  subscriptionType: 'max',
}

const status = (fields: Record<string, unknown>): string => JSON.stringify(fields)

describe('mapAuthStatus', () => {
  it('reads a subscription sign-in and ignores loginExpiresAt', () => {
    const account = mapAuthStatus(
      status({ ...signedIn, loginExpiresAt: '2026-12-02T13:46:01.033Z' }),
    )
    expect(account).toEqual({
      kind: 'account',
      label: 'Claude Max',
      email: 'me@example.com',
    })
  })

  it('maps API key and signed-out statuses without sign-in expiry fields', () => {
    const key = mapAuthStatus(
      status({
        loggedIn: true,
        authMethod: 'api_key',
        apiKeySource: 'ANTHROPIC_API_KEY',
        loginExpiresAt: '2026-12-02T13:46:01.033Z',
      }),
    )
    expect(key?.kind).toBe('api_key')
    expect(key).not.toHaveProperty('signInEnds')
    const out = mapAuthStatus(
      status({ loggedIn: false, authMethod: 'none', loginExpiresAt: '2026-12-02T13:46:01Z' }),
    )
    expect(out?.kind).toBe('none')
    expect(out).not.toHaveProperty('signInEnds')
  })

  it('classifies ANTHROPIC_AUTH_TOKEN oauth_token status as a custom gateway instead of a subscription', () => {
    const raw = status({
      loggedIn: true,
      authMethod: 'oauth_token',
      apiProvider: 'firstParty',
      loginExpiresAt: null,
    })
    expect(mapAuthStatus(raw, { authToken: true })).toEqual({
      kind: 'gateway',
      label: 'Custom model gateway',
      email: null,
    })
    // Without ANTHROPIC_AUTH_TOKEN (e.g. CLAUDE_CODE_OAUTH_TOKEN), oauth_token stays a subscription.
    expect(mapAuthStatus(raw)).toEqual({
      kind: 'account',
      label: 'Claude',
      email: null,
    })
  })

  it('prefers configured ANTHROPIC_AUTH_TOKEN over stale subscription fields in auth status', () => {
    const account = mapAuthStatus(
      status({ ...signedIn, loginExpiresAt: '2026-12-02T13:46:01.033Z' }),
      { authToken: true },
    )
    expect(account).toEqual({
      kind: 'gateway',
      label: 'Custom model gateway',
      email: null,
    })
    expect(account).not.toHaveProperty('signInEnds')
  })

  it('recognizes gateway reported directly via apiProvider or tokenSource', () => {
    expect(
      mapAuthStatus(status({ loggedIn: true, authMethod: 'third_party', apiProvider: 'gateway' })),
    ).toEqual({
      kind: 'gateway',
      label: 'Custom model gateway',
      email: null,
    })
    expect(
      mapAuthStatus(
        status({
          loggedIn: true,
          authMethod: 'oauth_token',
          apiProvider: 'firstParty',
          tokenSource: 'ANTHROPIC_AUTH_TOKEN',
        }),
      ),
    ).toEqual({
      kind: 'gateway',
      label: 'Custom model gateway',
      email: null,
    })
  })

  it('keeps reading a status that is not JSON as unknown', () => {
    expect(mapAuthStatus('Not logged in')).toBeNull()
  })

  it('treats loggedOut status with a custom third-party ANTHROPIC_BASE_URL as a gateway while preserving OAuth proxies', () => {
    // 未登录官方账号但配置了自定义第三方网关地址时，不应误报为未登录。
    expect(
      mapAuthStatus(status({ loggedIn: false, authMethod: 'none', apiProvider: 'firstParty' }), {
        customBaseUrl: true,
      }),
    ).toEqual({
      kind: 'gateway',
      label: 'Custom model gateway',
      email: null,
    })
    // 已登录官方订阅并走反代地址时，继续保留订阅账号身份。
    expect(mapAuthStatus(status(signedIn), { customBaseUrl: true })).toMatchObject({
      kind: 'account',
      label: 'Claude Max',
      email: 'me@example.com',
    })
  })

  it('preserves authoritative email on oauth_token status and rejects signed-out stale fields (#8060)', () => {
    expect(
      mapAuthStatus(
        status({
          loggedIn: true,
          authMethod: 'oauth_token',
          apiProvider: 'firstParty',
          email: ' bob@example.com ',
        }),
      ),
    ).toEqual({
      kind: 'account',
      label: 'Claude',
      email: 'bob@example.com',
    })
    expect(
      mapAuthStatus(
        status({
          loggedIn: false,
          authMethod: 'none',
          subscriptionType: 'max',
          tokenSource: 'CLAUDE_CODE_OAUTH_TOKEN',
        }),
      ),
    ).toEqual({
      kind: 'none',
      label: 'Not signed in',
      email: null,
    })
  })
})

describe('mapAccount, hasClaudeOAuthToken, and isOAuthTokenAuthStatus (#8060)', () => {
  it('maps CLAUDE_CODE_OAUTH_TOKEN account info without losing authoritative email or plan', () => {
    expect(
      mapAccount({ tokenSource: 'CLAUDE_CODE_OAUTH_TOKEN', apiProvider: 'firstParty' }),
    ).toEqual({
      kind: 'account',
      label: 'Claude',
      email: null,
    })
    expect(
      mapAccount({
        tokenSource: 'CLAUDE_CODE_OAUTH_TOKEN',
        apiProvider: 'firstParty',
        email: ' bob@example.com ',
      }),
    ).toEqual({
      kind: 'account',
      label: 'Claude',
      email: 'bob@example.com',
    })
    expect(
      mapAccount({
        tokenSource: 'CLAUDE_CODE_OAUTH_TOKEN',
        subscriptionType: 'pro',
        email: 'bob@example.com',
      }),
    ).toEqual({
      kind: 'account',
      label: 'Claude Pro',
      email: 'bob@example.com',
    })
  })

  it('detects CLAUDE_CODE_OAUTH_TOKEN from process env or settings.json env and honors empty clears', () => {
    expect(hasClaudeOAuthToken({ CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-x' }, {}, 'darwin')).toBe(
      true,
    )
    expect(
      hasClaudeOAuthToken({}, { env: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-x' } }, 'linux'),
    ).toBe(true)
    expect(
      hasClaudeOAuthToken(
        { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-x' },
        { env: { CLAUDE_CODE_OAUTH_TOKEN: '' } },
        'darwin',
      ),
    ).toBe(false)
    expect(
      hasClaudeOAuthToken({}, { env: { claude_code_oauth_token: 'sk-ant-oat01-x' } }, 'win32'),
    ).toBe(true)
    expect(hasClaudeOAuthToken({ CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: '3' }, {}, 'linux')).toBe(
      true,
    )
    expect(hasClaudeOAuthToken({ CLAUDE_CODE_OAUTH_TOKEN: '   ' }, {}, 'darwin')).toBe(false)
  })

  it('identifies direct oauth_token auth status payloads', () => {
    expect(
      isOAuthTokenAuthStatus(
        status({ loggedIn: true, authMethod: 'oauth_token', apiProvider: 'firstParty' }),
      ),
    ).toBe(true)
    expect(
      isOAuthTokenAuthStatus(
        status({
          loggedIn: true,
          tokenSource: 'CLAUDE_CODE_OAUTH_TOKEN',
          apiProvider: 'firstParty',
        }),
      ),
    ).toBe(true)
    expect(isOAuthTokenAuthStatus(status(signedIn))).toBe(false)
    expect(isOAuthTokenAuthStatus(status({ loggedIn: false, authMethod: 'oauth_token' }))).toBe(
      false,
    )
    expect(isOAuthTokenAuthStatus('not-json')).toBe(false)
  })
})

describe('configuredClaudeAccount', () => {
  it('detects a custom model gateway from settings.json env or process env', () => {
    expect(
      configuredClaudeAccount(
        {},
        { env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425', ANTHROPIC_AUTH_TOKEN: 'tok' } },
        'linux',
      ),
    ).toEqual({
      kind: 'gateway',
      label: 'Custom model gateway',
      email: null,
    })
    expect(
      configuredClaudeAccount(
        { ANTHROPIC_BASE_URL: 'https://gateway.example.com', ANTHROPIC_AUTH_TOKEN: 'tok' },
        {},
        'darwin',
      ),
    ).toEqual({
      kind: 'gateway',
      label: 'Custom model gateway',
      email: null,
    })
  })

  it('lets an explicit empty settings.json env entry clear an inherited ANTHROPIC_AUTH_TOKEN', () => {
    expect(
      hasClaudeAuthToken(
        { ANTHROPIC_AUTH_TOKEN: 'tok' },
        { env: { ANTHROPIC_AUTH_TOKEN: '' } },
        'linux',
      ),
    ).toBe(false)
    expect(
      configuredClaudeAccount(
        { ANTHROPIC_AUTH_TOKEN: 'tok' },
        { env: { ANTHROPIC_AUTH_TOKEN: '' } },
        'linux',
      ),
    ).toBeNull()
  })

  it('follows Claude Code precedence across cloud providers, API key / helper, and auth token', () => {
    expect(
      configuredClaudeAccount(
        { ANTHROPIC_AUTH_TOKEN: 'tok', ANTHROPIC_API_KEY: 'sk-ant' },
        { env: { CLAUDE_CODE_USE_BEDROCK: '1' } },
        'linux',
      ),
    ).toEqual({ kind: 'external', label: 'AWS Bedrock', email: null })

    expect(
      configuredClaudeAccount(
        { ANTHROPIC_API_KEY: 'sk-ant' },
        { env: { ANTHROPIC_AUTH_TOKEN: 'tok' } },
        'linux',
      ),
    ).toEqual({ kind: 'api_key', label: 'Anthropic API key', email: null })

    expect(
      configuredClaudeAccount(
        {},
        { apiKeyHelper: '/usr/local/bin/key', env: { ANTHROPIC_AUTH_TOKEN: 'tok' } },
        'linux',
      ),
    ).toEqual({ kind: 'api_key', label: 'Anthropic API key', email: null })
  })

  it('returns null when only CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_BASE_URL without token is set', () => {
    expect(
      configuredClaudeAccount({ CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-x' }, {}, 'linux'),
    ).toBeNull()
    expect(
      configuredClaudeAccount(
        {},
        { env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425' } },
        'linux',
      ),
    ).toBeNull()
  })

  it('matches variable names case-insensitively on Windows', () => {
    expect(
      configuredClaudeAccount(
        { anthropic_auth_token: 'tok' },
        { env: { anthropic_base_url: 'http://127.0.0.1:3425' } },
        'win32',
      ),
    ).toEqual({ kind: 'gateway', label: 'Custom model gateway', email: null })
    expect(
      configuredClaudeAccount(
        { ANTHROPIC_AUTH_TOKEN: 'tok' },
        { env: { anthropic_auth_token: '' } },
        'win32',
      ),
    ).toBeNull()
  })

  it('recognizes custom headers gateways, Foundry keys, and AWS auth helpers', () => {
    expect(
      configuredClaudeAccount(
        {},
        {
          env: {
            ANTHROPIC_BASE_URL: 'https://proxy.example.com',
            ANTHROPIC_CUSTOM_HEADERS: 'X-Api-Key: secret',
          },
        },
        'darwin',
      ),
    ).toEqual({ kind: 'gateway', label: 'Custom model gateway', email: null })

    expect(
      configuredClaudeAccount({ ANTHROPIC_FOUNDRY_API_KEY: 'foundry-key' }, {}, 'linux'),
    ).toEqual({ kind: 'external', label: 'Azure AI Foundry', email: null })

    expect(configuredClaudeAccount({}, { awsAuthRefresh: 'aws sso login' }, 'darwin')).toEqual({
      kind: 'external',
      label: 'AWS Bedrock',
      email: null,
    })

    expect(
      configuredClaudeAccount({}, { awsCredentialExport: '/usr/local/bin/aws-creds' }, 'linux'),
    ).toEqual({ kind: 'external', label: 'AWS Bedrock', email: null })
  })

  it('merges settings.local.json over settings.json and validates custom base URLs', () => {
    const merged = mergeClaudeSettings(
      {
        env: { ANTHROPIC_BASE_URL: 'https://api.anthropic.com', ANTHROPIC_AUTH_TOKEN: 'old' },
        apiKeyHelper: '/bin/old',
      },
      {
        env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425', ANTHROPIC_AUTH_TOKEN: '' },
      },
    )
    expect(merged.env).toEqual({
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425',
      ANTHROPIC_AUTH_TOKEN: '',
    })
    expect(merged.apiKeyHelper).toBe('/bin/old')

    expect(hasCustomClaudeBaseUrl({}, merged, 'darwin')).toBe(true)
    expect(
      hasCustomClaudeBaseUrl(
        {},
        { env: { ANTHROPIC_BASE_URL: 'https://api.anthropic.com' } },
        'darwin',
      ),
    ).toBe(false)
    expect(hasCustomClaudeBaseUrl({}, { env: { ANTHROPIC_BASE_URL: 'not-a-url' } }, 'darwin')).toBe(
      false,
    )
  })
})

describe('mapContextUsage', () => {
  it('measures Free space and category shares against autoCompactWindow while preserving model max size', () => {
    const breakdown = mapContextUsage(
      {
        model: 'group/ds-auto[1m]',
        totalTokens: 25_000,
        maxTokens: 160_000,
        categories: [
          { name: 'System prompt', tokens: 5_000 },
          { name: 'Messages', tokens: 20_000 },
          { name: 'Autocompact buffer', tokens: 33_000 },
          { name: 'Free space', tokens: 102_000 },
        ],
      },
      1_700_000_000_000,
      undefined,
      { size: 1_048_576, autoCompactWindow: 160_000 },
    )

    expect(breakdown.size).toBe(1_048_576)
    expect(breakdown.autoCompactWindow).toBe(160_000)
    expect(breakdown.used).toBe(25_000)
    const free = breakdown.categories.find((c) => c.name === 'Free space')
    expect(free?.tokens).toBe(102_000)
    expect(free?.share).toBeCloseTo(102_000 / 160_000)
    const messages = breakdown.categories.find((c) => c.name === 'Messages')
    expect(messages?.share).toBeCloseTo(20_000 / 160_000)
  })

  it('recomputes Free space when autoCompactWindow differs from answer.maxTokens', () => {
    const breakdown = mapContextUsage(
      {
        model: 'claude-opus-5-6',
        totalTokens: 467_000,
        maxTokens: 1_000_000,
        categories: [
          { name: 'Messages', tokens: 467_000 },
          { name: 'Autocompact buffer', tokens: 33_000 },
          { name: 'Free space', tokens: 500_000 },
        ],
      },
      1_700_000_000_000,
      undefined,
      { size: 1_000_000, autoCompactWindow: 500_000 },
    )

    expect(breakdown.size).toBe(1_000_000)
    expect(breakdown.autoCompactWindow).toBe(500_000)
    const free = breakdown.categories.find((c) => c.name === 'Free space')
    expect(free?.tokens).toBe(0)
    expect(free?.share).toBe(0)
    const messages = breakdown.categories.find((c) => c.name === 'Messages')
    expect(messages?.share).toBeCloseTo(467_000 / 500_000)
  })

  it('omits autoCompactWindow when not strictly smaller than size', () => {
    const breakdown = mapContextUsage(
      {
        model: 'deepseek-chat',
        totalTokens: 10_000,
        maxTokens: 128_000,
        categories: [
          { name: 'Messages', tokens: 10_000 },
          { name: 'Free space', tokens: 118_000 },
        ],
      },
      1_700_000_000_000,
      undefined,
      { size: 128_000, autoCompactWindow: 128_000 },
    )

    expect(breakdown.size).toBe(128_000)
    expect(breakdown.autoCompactWindow).toBeUndefined()
    expect(breakdown.categories.find((c) => c.name === 'Free space')?.tokens).toBe(118_000)
  })
})
