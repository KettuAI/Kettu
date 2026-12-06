import { describe, expect, it } from 'vitest'
import {
  configuredClaudeAccount,
  hasClaudeAuthToken,
  hasCustomClaudeBaseUrl,
  mapAuthStatus,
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
  it('reads when a stored subscription sign-in ends', () => {
    const account = mapAuthStatus(
      status({ ...signedIn, loginExpiresAt: '2026-12-02T13:46:01.033Z' }),
    )
    expect(account).toMatchObject({ kind: 'account', email: 'me@example.com' })
    expect(account?.signInEnds).toBe(Date.parse('2026-12-02T13:46:01.033Z'))
  })

  it('gives no end when the field is null, missing or not an instant', () => {
    for (const loginExpiresAt of [
      null,
      undefined,
      '',
      'soon',
      '2026-13-45T00:00:00Z',
      1764683161,
    ]) {
      const account = mapAuthStatus(status({ ...signedIn, loginExpiresAt }))
      expect(account?.kind).toBe('account')
      expect(account).not.toHaveProperty('signInEnds')
    }
  })

  it('gives no end to a sign-in other than a subscription', () => {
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
