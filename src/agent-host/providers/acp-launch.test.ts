import { parse as parseToml } from '@decimalturn/toml-patch'
import { describe, expect, it } from 'vitest'
import { parse as parseYaml } from 'yaml'
import { isKettuManagedModelValue } from '@shared/agent-providers'
import type { ProviderProtocol } from '@shared/providers'
import type { HarnessId } from '@shared/thread'
import {
  buildAcpProviderLaunch,
  type AcpProviderLaunchInput,
  type ProviderUserContext,
} from './acp-launch'
import { appendUrlPath, trimSlashes, withoutVersion, withVersion } from './acp-launch-common'
import { PRIVATE_DIR_TOKEN } from './private-run'

// A parsed settings file, read by path in the assertions below.
type Tree = { [key: string]: Tree }

const SECRET = 'sk-test-secret-1234567890'
const REFERENCE = '${KETTU_PROVIDER_KEY}'

const USER: ProviderUserContext = {
  home: '/home/user',
  env: {},
  platform: 'linux',
  configDir: null,
}

function input(
  harnessId: HarnessId,
  protocol: ProviderProtocol,
  overrides: Partial<AcpProviderLaunchInput> = {},
): AcpProviderLaunchInput {
  return {
    harnessId,
    protocol,
    baseUrl: 'https://api.example.com/v1',
    token: SECRET,
    model: 'example-model',
    headers: {},
    modelIds: ['example-model', 'other-model'],
    maxOutputTokens: null,
    contextWindow: null,
    user: USER,
    ...overrides,
  }
}

function launch(
  harnessId: HarnessId,
  protocol: ProviderProtocol,
  overrides: Partial<AcpProviderLaunchInput> = {},
) {
  const built = buildAcpProviderLaunch(input(harnessId, protocol, overrides))
  if (!built) throw new Error(`${harnessId} has no launch`)
  return built
}

describe('goose', () => {
  it('points the OpenAI provider at the host and puts the path on the endpoint chosen', () => {
    expect(launch('goose', 'chat').env).toEqual({
      GOOSE_PROVIDER: 'openai',
      GOOSE_MODEL: 'example-model',
      OPENAI_HOST: 'https://api.example.com',
      OPENAI_BASE_PATH: 'v1/chat/completions',
      OPENAI_API_KEY: SECRET,
      OPENAI_CUSTOM_HEADERS: '',
    })
    const responses = launch('goose', 'responses', {
      baseUrl: 'https://gateway.example.com/openai/v1/',
    })
    expect(responses.env.OPENAI_HOST).toBe('https://gateway.example.com')
    expect(responses.env.OPENAI_BASE_PATH).toBe('openai/v1/responses')
  })

  it('sends custom headers in its own variable, and clears it when there are none', () => {
    const headers = launch('goose', 'chat', { headers: { 'X-Tenant': 'a=b==', 'X-Gw': '1' } })
    expect(headers.env.OPENAI_CUSTOM_HEADERS).toBe('X-Tenant=a=b==,X-Gw=1')
  })

  it('takes Anthropic and Google endpoints as the host the SDK adds its paths to', () => {
    expect(
      launch('goose', 'anthropic', { baseUrl: 'https://api.example.com/anthropic/' }).env,
    ).toEqual({
      GOOSE_PROVIDER: 'anthropic',
      GOOSE_MODEL: 'example-model',
      ANTHROPIC_HOST: 'https://api.example.com/anthropic',
      ANTHROPIC_API_KEY: SECRET,
    })
    expect(
      launch('goose', 'gemini', { baseUrl: 'https://generativelanguage.example.com/v1beta' }).env,
    ).toEqual({
      GOOSE_PROVIDER: 'google',
      GOOSE_MODEL: 'example-model',
      GOOGLE_HOST: 'https://generativelanguage.example.com',
      GOOGLE_API_KEY: SECRET,
    })
  })

  it('gives a provider without a key a placeholder, since it wants one set', () => {
    expect(launch('goose', 'chat', { token: null }).env.OPENAI_API_KEY).toBe('local-no-key')
  })

  it('preserves query parameters on OpenAI paths instead of silently dropping them', () => {
    const chat = launch('goose', 'chat', {
      baseUrl: 'https://example.org/proxy/v1?api-version=2025-01-01',
      model: 'demo',
      token: null,
      authKind: 'none',
    })
    expect(chat.env.OPENAI_HOST).toBe('https://example.org')
    expect(chat.env.OPENAI_BASE_PATH).toBe('proxy/v1/chat/completions?api-version=2025-01-01')
    expect(new URL(chat.env.OPENAI_BASE_PATH, chat.env.OPENAI_HOST).toString()).toBe(
      'https://example.org/proxy/v1/chat/completions?api-version=2025-01-01',
    )

    const trailingSlash = launch('goose', 'chat', {
      baseUrl: 'https://example.org/proxy/v1/?api-version=2025-01-01&tier=fast',
    })
    expect(trailingSlash.env.OPENAI_BASE_PATH).toBe(
      'proxy/v1/chat/completions?api-version=2025-01-01&tier=fast',
    )

    const responses = launch('goose', 'responses', {
      baseUrl: 'https://example.org/proxy/v1?api-version=2025-01-01',
    })
    expect(responses.env.OPENAI_BASE_PATH).toBe('proxy/v1/responses?api-version=2025-01-01')

    const rootResponses = launch('goose', 'responses', {
      baseUrl: 'https://example.org?api-version=2025-01-01',
    })
    expect(rootResponses.env.OPENAI_BASE_PATH).toBe('/responses?api-version=2025-01-01')
    expect(
      new URL(rootResponses.env.OPENAI_BASE_PATH, rootResponses.env.OPENAI_HOST).toString(),
    ).toBe('https://example.org/responses?api-version=2025-01-01')
  })

  it('rejects query parameters that Goose cannot carry directly instead of dropping or mangling them', () => {
    expect(() =>
      launch('goose', 'anthropic', {
        baseUrl: 'https://example.org/anthropic?api-version=2025-01-01',
      }),
    ).toThrow('query parameters')
    expect(() =>
      launch('goose', 'gemini', {
        baseUrl: 'https://example.org/v1beta?api-version=2025-01-01',
      }),
    ).toThrow('query parameters')
    expect(() =>
      launch('goose', 'chat', {
        baseUrl: 'https://example.org/proxy/v1?scope=a/',
      }),
    ).toThrow('query string')
    expect(() =>
      launch('goose', 'chat', {
        baseUrl: 'https://example.org/proxy/v1?next=/responses',
      }),
    ).toThrow('query string')
  })
})

describe('fast-agent', () => {
  it('reads one settings file given by path, which holds the endpoint and headers', () => {
    const built = launch('fast-agent', 'chat', { headers: { 'X-Tenant': 'acme' } })

    expect(built.args).toEqual(['--config-path', `${PRIVATE_DIR_TOKEN}/fastagent.config.yaml`])
    expect(built.env).toEqual({
      FAST_AGENT_MODEL: 'generic.example-model',
      GENERIC_API_KEY: SECRET,
    })
    expect(built.files?.['fastagent.config.yaml']).toBe(
      [
        'default_model: "generic.example-model"',
        'generic:',
        '  base_url: "https://api.example.com/v1"',
        '  default_headers:',
        '    "X-Tenant": "acme"',
        '',
      ].join('\n'),
    )
  })

  it('names the Responses provider, which reads the OpenAI section, over SSE', () => {
    const built = launch('fast-agent', 'responses')
    expect(built.env).toEqual({
      FAST_AGENT_MODEL: 'responses.example-model',
      OPENAI_API_KEY: SECRET,
    })
    expect(built.files?.['fastagent.config.yaml']).toContain('openai:\n')
    expect(built.files?.['fastagent.config.yaml']).toContain('  transport: sse\n')
  })

  it('gives an Anthropic model it does not know a limit on the answer, as its SDK needs one', () => {
    expect(launch('fast-agent', 'anthropic').env.FAST_AGENT_MODEL).toBe(
      'anthropic.example-model?max_tokens=8192',
    )
    expect(launch('fast-agent', 'anthropic', { maxOutputTokens: 64000 }).env.FAST_AGENT_MODEL).toBe(
      'anthropic.example-model?max_tokens=64000',
    )
  })

  it('writes the model name as a string, so a name with YAML syntax stays one', () => {
    const built = launch('fast-agent', 'chat', {
      model: 'a: b #c',
      headers: { 'X-A': 'say "hi"\\' },
    })
    expect(built.files?.['fastagent.config.yaml']).toContain('default_model: "generic.a: b #c"')
    expect(built.files?.['fastagent.config.yaml']).toContain('"X-A": "say \\"hi\\"\\\\"')
  })
})

describe('codewhale', () => {
  function config(built: ReturnType<typeof launch>): Record<string, unknown> {
    return parseToml(built.files?.['config.toml'] ?? '') as Record<string, unknown>
  }

  it('names its config file by variable and keeps the key out of it', () => {
    const built = launch('codewhale', 'chat', { headers: { 'X-Tenant': 'acme' } })

    expect(built.env).toEqual({
      CODEWHALE_CONFIG_PATH: `${PRIVATE_DIR_TOKEN}/config.toml`,
      KETTU_PROVIDER_KEY: SECRET,
    })
    expect(config(built)).toEqual({
      provider: 'kettu',
      providers: {
        kettu: {
          kind: 'openai-compatible',
          base_url: 'https://api.example.com/v1',
          api_key_env: 'KETTU_PROVIDER_KEY',
          model: 'example-model',
          http_headers: { 'X-Tenant': 'acme' },
        },
      },
    })
  })

  it('selects the Responses wire on the same provider entry', () => {
    const entry = (config(launch('codewhale', 'responses')).providers as Record<string, unknown>)
      .kettu as Record<string, unknown>
    expect(entry.wire).toBe('responses')
  })

  it('configures the Anthropic provider it has built in', () => {
    const parsed = config(launch('codewhale', 'anthropic', { baseUrl: 'https://api.example.com' }))
    expect(parsed).toEqual({
      provider: 'anthropic',
      providers: {
        anthropic: {
          base_url: 'https://api.example.com',
          api_key_env: 'KETTU_PROVIDER_KEY',
          model: 'example-model',
        },
      },
    })
  })
})

describe('junie', () => {
  const file = 'models/kettu.json'
  function profile(built: ReturnType<typeof launch>): Record<string, unknown> {
    return JSON.parse(built.files?.[file] ?? '{}') as Record<string, unknown>
  }

  it('names a profile of the run by variable, with the key a reference its own', () => {
    const built = launch('junie', 'chat', { headers: { 'X-Tenant': 'acme' } })

    expect(built.env).toEqual({
      JUNIE_MODEL_LOCATIONS: `${PRIVATE_DIR_TOKEN}/models`,
      JUNIE_MODEL: 'custom:kettu',
      JUNIE_MODEL_DEFAULT_LOCATIONS: 'false',
      KETTU_PROVIDER_KEY: SECRET,
    })
    expect(Object.keys(built.files ?? {})).toEqual([file])
    expect(profile(built)).toEqual({
      id: 'example-model',
      displayName: 'example-model',
      baseUrl: 'https://api.example.com/v1/chat/completions',
      apiType: 'OpenAICompletion',
      apiKey: REFERENCE,
      extraHeaders: { 'X-Tenant': 'acme' },
    })
  })

  it('gives the address of each protocol in full, which the harness uses as it is', () => {
    expect(profile(launch('junie', 'responses')).baseUrl).toBe(
      'https://api.example.com/v1/responses',
    )
    expect(profile(launch('junie', 'responses')).apiType).toBe('OpenAIResponses')
    const anthropic = profile(launch('junie', 'anthropic', { baseUrl: 'https://api.example.com/' }))
    expect(anthropic.baseUrl).toBe('https://api.example.com/v1/messages')
    expect(anthropic.apiType).toBe('Anthropic')
    expect(
      profile(launch('junie', 'anthropic', { baseUrl: 'https://api.example.com/proxy/v1' }))
        .baseUrl,
    ).toBe('https://api.example.com/proxy/v1/messages')
    const gemini = profile(
      launch('junie', 'gemini', {
        baseUrl: 'https://generativelanguage.example.com/v1beta',
        model: 'models/gemini-x',
      }),
    )
    expect(gemini.baseUrl).toBe(
      'https://generativelanguage.example.com/v1beta/models/gemini-x:generateContent',
    )
    expect(gemini.apiType).toBe('Google')
  })

  it('sends the key in the header of the scheme the provider uses, never as a literal', () => {
    const anthropic = profile(launch('junie', 'anthropic', { authKind: 'x-api-key' }))
    expect(anthropic).not.toHaveProperty('apiKey')
    expect(anthropic.extraHeaders).toEqual({ 'x-api-key': REFERENCE })
    const chat = profile(
      launch('junie', 'chat', { authKind: 'x-api-key', headers: { 'X-Tenant': 'acme' } }),
    )
    expect(chat.extraHeaders).toEqual({ 'X-Tenant': 'acme', 'x-api-key': REFERENCE })
    // A Gemini endpoint always takes its key in `x-goog-api-key`.
    const gemini = profile(launch('junie', 'gemini', { baseUrl: 'https://g.example.com/v1beta' }))
    expect(gemini).not.toHaveProperty('apiKey')
    expect(gemini.extraHeaders).toEqual({ 'x-goog-api-key': REFERENCE })
  })

  it('keeps a header the provider sets itself over the one it would add', () => {
    const chat = profile(
      launch('junie', 'chat', { authKind: 'x-api-key', headers: { 'X-API-Key': 'own-value' } }),
    )
    expect(chat.extraHeaders).toEqual({ 'X-API-Key': 'own-value' })
  })

  it('refers to no variable, and sets none, for a provider that needs no key', () => {
    const built = launch('junie', 'chat', { token: null, authKind: 'none' })
    expect(built.env).not.toHaveProperty('KETTU_PROVIDER_KEY')
    expect(built.files?.[file]).not.toContain('KETTU_PROVIDER_KEY')
    expect(profile(built)).not.toHaveProperty('apiKey')
  })

  it('offers the effort levels of the model, which it starts at medium', () => {
    const built = launch('junie', 'responses', { efforts: ['low', 'medium', 'high'] })
    expect(profile(built).efforts).toEqual(['low', 'medium', 'high'])
    expect(profile(built).defaultEffort).toBe('medium')
    expect(profile(launch('junie', 'responses'))).not.toHaveProperty('efforts')
  })

  it('appends endpoint paths to URL.pathname while preserving query parameters across protocols', () => {
    const chat = profile(
      launch('junie', 'chat', {
        baseUrl: 'https://example.org/proxy/v1?api-version=2025-01-01',
        model: 'demo',
        token: null,
        authKind: 'none',
      }),
    )
    expect(chat.baseUrl).toBe(
      'https://example.org/proxy/v1/chat/completions?api-version=2025-01-01',
    )
    const parsedChat = new URL(chat.baseUrl as string)
    expect(parsedChat.pathname).toBe('/proxy/v1/chat/completions')
    expect(parsedChat.search).toBe('?api-version=2025-01-01')

    expect(
      profile(
        launch('junie', 'chat', {
          baseUrl: 'https://example.org/proxy/v1/?api-version=2025-01-01&tier=fast',
        }),
      ).baseUrl,
    ).toBe('https://example.org/proxy/v1/chat/completions?api-version=2025-01-01&tier=fast')

    expect(
      profile(
        launch('junie', 'responses', {
          baseUrl: 'https://example.org/proxy/v1?api-version=2025-01-01',
        }),
      ).baseUrl,
    ).toBe('https://example.org/proxy/v1/responses?api-version=2025-01-01')

    expect(
      profile(
        launch('junie', 'anthropic', {
          baseUrl: 'https://example.org/proxy?api-version=2025-01-01',
        }),
      ).baseUrl,
    ).toBe('https://example.org/proxy/v1/messages?api-version=2025-01-01')

    expect(
      profile(
        launch('junie', 'anthropic', {
          baseUrl: 'https://example.org/proxy/v1?api-version=2025-01-01',
        }),
      ).baseUrl,
    ).toBe('https://example.org/proxy/v1/messages?api-version=2025-01-01')

    expect(
      profile(
        launch('junie', 'gemini', {
          baseUrl: 'https://generativelanguage.example.com/v1beta?api-version=2025-01-01',
          model: 'models/gemini-x',
        }),
      ).baseUrl,
    ).toBe(
      'https://generativelanguage.example.com/v1beta/models/gemini-x:generateContent?api-version=2025-01-01',
    )
  })
})

describe('acp-launch-common URL helpers', () => {
  it('manipulates pathname without corrupting or dropping query parameters', () => {
    expect(trimSlashes('https://example.org/proxy/v1/?api-version=2025-01-01')).toBe(
      'https://example.org/proxy/v1?api-version=2025-01-01',
    )
    expect(trimSlashes('https://example.org/proxy/v1?scope=a/')).toBe(
      'https://example.org/proxy/v1?scope=a/',
    )
    expect(appendUrlPath('https://example.org?api-version=2025-01-01', 'chat/completions')).toBe(
      'https://example.org/chat/completions?api-version=2025-01-01',
    )
    expect(withVersion('https://example.org/proxy?api-version=2025-01-01')).toBe(
      'https://example.org/proxy/v1?api-version=2025-01-01',
    )
    expect(withVersion('https://example.org/proxy/v1?api-version=2025-01-01')).toBe(
      'https://example.org/proxy/v1?api-version=2025-01-01',
    )
    expect(withoutVersion('https://example.org/proxy/v1?api-version=2025-01-01')).toBe(
      'https://example.org/proxy?api-version=2025-01-01',
    )
    expect(withoutVersion('https://example.org/proxy?tag=/v1')).toBe(
      'https://example.org/proxy?tag=/v1',
    )
  })
})

describe('mistral-vibe', () => {
  function layers(built: ReturnType<typeof launch>): {
    providers: Record<string, unknown>[]
    models: Record<string, unknown>[]
  } {
    return {
      providers: JSON.parse(built.env.VIBE_PROVIDERS ?? '[]') as Record<string, unknown>[],
      models: JSON.parse(built.env.VIBE_MODELS ?? '[]') as Record<string, unknown>[],
    }
  }

  it('sets its provider, model and choice in the environment, with the key by variable name', () => {
    const built = launch('mistral-vibe', 'chat', { headers: { 'X-Tenant': 'acme' } })
    const { providers, models } = layers(built)

    expect(providers).toEqual([
      {
        name: 'kettu-session',
        api_base: 'https://api.example.com/v1',
        api_key_env_var: 'KETTU_PROVIDER_KEY',
        api_style: 'openai',
        backend: 'generic',
        extra_headers: { 'X-Tenant': 'acme' },
      },
    ])
    expect(models).toEqual([
      { name: 'example-model', provider: 'kettu-session', alias: 'kettu-session' },
    ])
    expect(built.env).toMatchObject({
      VIBE_ACTIVE_MODEL: 'kettu-session',
      VIBE_ENABLE_BUILTIN_MODELS: 'false',
      VIBE_ENABLE_TELEMETRY: 'false',
      VIBE_TEST_DISABLE_KEYRING: '1',
      KETTU_PROVIDER_KEY: SECRET,
    })
    expect(built.env.VIBE_PROVIDERS).not.toContain(SECRET)
  })

  it('takes the base without its version for Anthropic, which adds one itself', () => {
    const anthropic = layers(
      launch('mistral-vibe', 'anthropic', { baseUrl: 'https://api.example.com/v1/' }),
    )
    expect(anthropic.providers[0]).toMatchObject({
      api_base: 'https://api.example.com',
      api_style: 'anthropic',
    })
    expect(layers(launch('mistral-vibe', 'responses')).providers[0]).toMatchObject({
      api_base: 'https://api.example.com/v1',
      api_style: 'openai-responses',
    })
  })

  it('sends a key an OpenAI endpoint wants in `x-api-key` in a header filled from the variable', () => {
    const { providers } = layers(launch('mistral-vibe', 'chat', { authKind: 'x-api-key' }))
    expect(providers[0]).toMatchObject({
      api_key_env_var: '',
      env_http_headers: { 'x-api-key': 'KETTU_PROVIDER_KEY' },
    })
  })

  it('runs on a mirror of its folder whose settings file is a copy of its own', () => {
    const built = launch('mistral-vibe', 'chat', {
      user: { ...USER, configDir: '/data/vibe' },
    })

    expect(built.env.VIBE_HOME).toBe(`${PRIVATE_DIR_TOKEN}/home`)
    expect(built.files).toBeUndefined()
    expect(built.mirrors).toHaveLength(1)
    const mirror = built.mirrors![0]!
    expect(mirror.source).toBe('/data/vibe')
    expect(mirror.at).toBe('home')
    expect(mirror.keepOut).toBeUndefined()
    const settings = mirror.overlay['config.toml']
    expect(typeof settings === 'function' ? settings('model = "x"\n') : settings).toBe(
      'model = "x"\n',
    )
    expect(typeof settings === 'function' ? settings(null) : settings).toBe('')
    const fallback = launch('mistral-vibe', 'chat').mirrors![0]!
    expect(fallback.source).toBe('/home/user/.vibe')
  })

  it('narrows the thinking levels to the model, which it starts at medium', () => {
    const { models } = layers(launch('mistral-vibe', 'chat', { efforts: ['low', 'medium', 'max'] }))
    expect(models[0]).toMatchObject({
      thinking_levels: ['low', 'medium', 'max'],
      thinking: 'medium',
    })
  })

  it('keeps a local endpoint off the system proxy, and the bypass list of the user in it', () => {
    const env = launch('mistral-vibe', 'chat', {
      baseUrl: 'http://127.0.0.1:8317/v1',
      user: { ...USER, env: { NO_PROXY: '10.0.0.0/8' } },
    }).env
    expect(env.NO_PROXY).toBe('10.0.0.0/8,127.0.0.1,localhost,::1')
    expect(env.no_proxy).toBe(env.NO_PROXY)
    expect(launch('mistral-vibe', 'chat').env).not.toHaveProperty('NO_PROXY')
  })

  it('refuses an endpoint it has no style for', () => {
    expect(() => launch('mistral-vibe', 'gemini')).toThrow('cannot use')
  })
})

describe('codebuddy', () => {
  const KEY_NAME = /^KETTU_KEY_[0-9A-F]{12}$/

  function parts(built: ReturnType<typeof launch>) {
    const keyName = Object.keys(built.env).find((name) => KEY_NAME.test(name))
    const overlay = built.mirrors?.[0]?.overlay['models.json']
    const text = typeof overlay === 'function' ? overlay(null) : (overlay ?? '{}')
    return {
      keyName,
      models: JSON.parse(text) as { models: Record<string, unknown>[]; availableModels: string[] },
      text,
    }
  }

  it('lists the one model in the models file of a mirror of its folder, the key by variable', () => {
    const built = launch('codebuddy', 'chat', { headers: { 'X-Tenant': 'acme', 'X-Env': 'a,b' } })
    const { keyName, models, text } = parts(built)

    expect(keyName).toBeDefined()
    expect(built.env[keyName!]).toBe(SECRET)
    expect(text).not.toContain(SECRET)
    expect(models.availableModels).toEqual(['example-model'])
    expect(models.models).toEqual([
      {
        id: 'example-model',
        name: 'example-model',
        vendor: 'OpenAI',
        url: 'https://api.example.com/v1',
        apiKey: `\${${keyName}}`,
        supportsToolCall: true,
        supportsImages: true,
        supportsReasoning: false,
      },
    ])
    expect(built.files).toBeUndefined()
    expect(built.env).toMatchObject({
      CODEBUDDY_CONFIG_DIR: `${PRIVATE_DIR_TOKEN}/home`,
      CODEBUDDY_MODEL: 'example-model',
      CODEBUDDY_CREDENTIALS_IN_MEMORY: '1',
      CODEBUDDY_CUSTOM_HEADERS: 'X-Tenant: acme\nX-Env: a,b',
    })
  })

  it('opens the session on a key that is not sent anywhere, and keeps the user key out', () => {
    const built = launch('codebuddy', 'chat')
    expect(built.env.CODEBUDDY_API_KEY).not.toBe(SECRET)
    expect(Object.values(built.env).filter((value) => value === SECRET)).toHaveLength(1)
  })

  it('names the variable of the key differently for each session, so a project cannot read it', () => {
    const first = parts(launch('codebuddy', 'chat')).keyName
    const second = parts(launch('codebuddy', 'chat')).keyName
    expect(first).not.toBe(second)
  })

  it('takes the Responses protocol by the model entry, and the limits of the model from the provider', () => {
    const { models } = parts(
      launch('codebuddy', 'responses', {
        contextWindow: 200000,
        maxOutputTokens: 16000,
        efforts: ['low', 'high'],
      }),
    )
    expect(models.models[0]).toMatchObject({
      api: 'openai-responses',
      maxInputTokens: 200000,
      maxOutputTokens: 16000,
      supportsReasoning: true,
    })
  })

  it('mirrors its folder without the cache that would hold the key it resolved', () => {
    const built = launch('codebuddy', 'chat', { user: { ...USER, configDir: '/data/codebuddy' } })
    const mirror = built.mirrors![0]!

    expect(mirror.source).toBe('/data/codebuddy')
    expect(mirror.at).toBe('home')
    expect(mirror.keepOut).toEqual(['local_storage'])
    expect(Object.keys(mirror.overlay)).toEqual(['models.json'])
    expect(built.env).toMatchObject({
      CODEBUDDY_DISABLE_LOCAL_STORAGE: '1',
      CODEBUDDY_DISABLE_USER_STATE: '1',
      CODEBUDDY_DISABLE_FILE_LOGS: '1',
      DISABLE_TELEMETRY: '1',
    })
    expect(launch('codebuddy', 'chat').mirrors![0]!.source).toBe('/home/user/.codebuddy')
  })

  it('moves the models file of the other product too only when the user has moved it', () => {
    expect(launch('codebuddy', 'chat').env).not.toHaveProperty('WORKBUDDY_CONFIG_DIR')
    expect(
      launch('codebuddy', 'chat', {
        user: { ...USER, env: { WORKBUDDY_CONFIG_DIR: '/elsewhere' } },
      }).env.WORKBUDDY_CONFIG_DIR,
    ).toBe(`${PRIVATE_DIR_TOKEN}/home`)
  })

  it('refuses a protocol it has no model type for', () => {
    expect(() => launch('codebuddy', 'anthropic')).toThrow('cannot use')
  })
})

describe('minion', () => {
  function config(built: ReturnType<typeof launch>): Record<string, unknown> {
    return parseYaml(built.files?.['config/config.yaml'] ?? '') as Record<string, unknown>
  }

  it('reads a root folder of the run, whose config names the model and the key by variable', () => {
    const built = launch('minion', 'chat', { maxOutputTokens: 4096 })

    expect(built.env).toEqual({
      MINION_ROOT: PRIVATE_DIR_TOKEN,
      KETTU_PROVIDER_KEY: SECRET,
      OPENAI_API_KEY: 'local-no-key',
    })
    expect(built.args).toEqual(['--model', 'kettu'])
    expect(config(built)).toEqual({
      models: {
        kettu: {
          api_type: 'openai',
          base_url: 'https://api.example.com/v1',
          api_key: '${KETTU_PROVIDER_KEY}',
          model: 'example-model',
          max_tokens: 4096,
        },
      },
    })
  })

  it('writes the names it was given as strings, so syntax in them stays text', () => {
    const built = launch('minion', 'chat', { model: 'a: b #c' })
    expect((config(built).models as Record<string, { model: string }>).kettu.model).toBe('a: b #c')
  })

  describe('the sign-in to OpenRouter that outranks its config', () => {
    const refuse = (text: string | null) => launch('minion', 'chat').checks![0]!.refuse(text)

    it('is looked for in the home folder of the process', () => {
      expect(launch('minion', 'chat').checks![0]!.file).toBe('/home/user/.minion/credentials.json')
      expect(
        launch('minion', 'chat', { user: { ...USER, env: { HOME: '/elsewhere' } } }).checks![0]!
          .file,
      ).toBe('/elsewhere/.minion/credentials.json')
    })

    it('refuses the start when it holds a token', () => {
      expect(refuse('{"access_token":"sk-or-v1-abc"}')).toContain('signed in to OpenRouter')
    })

    it.each([
      ['no file', null],
      ['an empty token', '{"access_token":""}'],
      ['no token', '{"api_keys":{"openai":"sk"}}'],
      ['a token that is not text', '{"access_token":null}'],
      ['text that is not JSON', 'not json'],
      ['an empty object', '{}'],
    ])('goes on with %s', (_name, text) => {
      expect(refuse(text)).toBeNull()
    })
  })

  it('refuses a protocol it has no client for', () => {
    expect(() => launch('minion', 'responses')).toThrow('cannot use')
  })
})

describe('vtcode', () => {
  it('picks the provider by flag, and gives it the endpoint and key by its own variables', () => {
    const chat = launch('vtcode', 'chat')
    expect(chat.argsBefore).toEqual(['--provider', 'openai', '--model', 'example-model'])
    expect(chat.env).toMatchObject({
      OPENAI_BASE_URL: 'https://api.example.com/v1',
      OPENAI_API_KEY: SECRET,
    })

    const responses = launch('vtcode', 'responses')
    expect(responses.argsBefore).toEqual([
      '--provider',
      'openresponses',
      '--model',
      'example-model',
    ])
    expect(responses.env.OPENRESPONSES_BASE_URL).toBe('https://api.example.com/v1')

    // It adds only `/messages` to an Anthropic base, and the version to a Gemini one itself.
    const anthropic = launch('vtcode', 'anthropic', { baseUrl: 'https://api.example.com' })
    expect(anthropic.argsBefore?.[1]).toBe('anthropic')
    expect(anthropic.env.ANTHROPIC_BASE_URL).toBe('https://api.example.com/v1')
    const gemini = launch('vtcode', 'gemini', { baseUrl: 'https://generativelanguage.example.com' })
    expect(gemini.argsBefore?.[1]).toBe('gemini')
    expect(gemini.env.GEMINI_BASE_URL).toBe('https://generativelanguage.example.com/v1beta')
  })

  it('points every provider it has at this endpoint with this key, so no model id sends a prompt elsewhere', () => {
    const built = launch('vtcode', 'chat')
    for (const name of ['DEEPSEEK', 'MOONSHOT', 'ZAI', 'MINIMAX', 'HUGGINGFACE', 'OPENROUTER']) {
      expect(built.env[`${name}_BASE_URL`]).toBe('https://api.example.com/v1')
      expect(built.env[`${name}_API_KEY`]).toBe(SECRET)
    }
    expect(built.env).toMatchObject({
      GOOGLE_API_KEY: SECRET,
      Z_AI_API_KEY: SECRET,
      HF_TOKEN: SECRET,
    })
    expect(JSON.stringify(built.argsBefore)).not.toContain(SECRET)
  })

  it('keeps an id of a vendor and a model on OpenRouter provider, and refuses ids it would send elsewhere', () => {
    const slashed = launch('vtcode', 'chat', { model: 'vendor/model-v1.5:free' })
    expect(slashed.argsBefore).toEqual([
      '--provider',
      'openrouter',
      '--model',
      'vendor/model-v1.5:free',
    ])
    // A colon with no vendor takes it to Ollama, and another protocol cannot keep a vendor's id.
    expect(() => launch('vtcode', 'chat', { model: 'model-v1.5:free' })).toThrow('cannot use')
    expect(() => launch('vtcode', 'responses', { model: 'vendor/model' })).toThrow('cannot use')
    expect(() => launch('vtcode', 'anthropic', { model: 'a b' })).toThrow('cannot use')
  })
})

describe('the other plain ACP harnesses', () => {
  it('poolside takes a chat endpoint with its model and the key in its own variables', () => {
    expect(launch('poolside', 'chat', { contextWindow: 200000 }).env).toEqual({
      POOLSIDE_STANDALONE_BASE_URL: 'https://api.example.com/v1',
      POOLSIDE_API_KEY: SECRET,
      POOLSIDE_STANDALONE_MODEL: 'example-model',
      POOLSIDE_STANDALONE_CONTEXT_LENGTH: '200000',
    })
    expect(launch('poolside', 'chat').env).not.toHaveProperty('POOLSIDE_STANDALONE_CONTEXT_LENGTH')
  })

  it('dirac runs its OpenAI compatible provider, which takes any model name', () => {
    expect(launch('dirac', 'chat').env).toEqual({
      DIRAC_PROVIDER: 'openai',
      DIRAC_MODEL: 'example-model',
      DIRAC_API_KEY: SECRET,
      DIRAC_BASE_URL: 'https://api.example.com/v1',
    })
  })

  it('sigit takes the OpenAI variables and its own model variable', () => {
    expect(launch('sigit', 'chat').env).toEqual({
      OPENAI_BASE_URL: 'https://api.example.com/v1',
      OPENAI_API_KEY: SECRET,
      SIGIT_MODEL: 'example-model',
    })
  })

  it('glm lists the provider models, its chosen one first, and none a comma would split', () => {
    const built = launch('glm', 'chat', { modelIds: ['a', 'example-model', 'b,c', 'a'] })
    expect(built.env).toEqual({
      Z_AI_API_KEY: SECRET,
      ACP_GLM_BASE_URL: 'https://api.example.com/v1',
      ACP_GLM_MODEL: 'example-model',
      ACP_GLM_AVAILABLE_MODELS: 'example-model,a',
    })
  })

  it('deepagents names the provider in the model flag and gives the SDK its own variables', () => {
    const anthropic = launch('deepagents', 'anthropic', { baseUrl: 'https://api.example.com' })
    expect(anthropic.args).toEqual(['--model', 'anthropic:example-model'])
    expect(anthropic.env).toEqual({
      ANTHROPIC_API_KEY: SECRET,
      ANTHROPIC_BASE_URL: 'https://api.example.com',
    })
    const responses = launch('deepagents', 'responses')
    expect(responses.args).toEqual(['--model', 'openai:example-model'])
    expect(responses.env).toEqual({
      OPENAI_API_KEY: SECRET,
      OPENAI_BASE_URL: 'https://api.example.com/v1',
    })
  })

  it('refuses a protocol the harness has no setting for', () => {
    expect(() => launch('poolside', 'anthropic')).toThrow('cannot use')
  })

  it('has no launch for a harness that is not one of them', () => {
    expect(buildAcpProviderLaunch(input('claude-code', 'anthropic'))).toBeNull()
  })
})

describe('qoder and qoder-cn', () => {
  interface QoderSettings {
    theme?: string
    permissions?: unknown
    providers: Record<string, Record<string, unknown>>
    model: Record<string, unknown>
  }

  function settings(
    built: ReturnType<typeof launch>,
    current: string | null = null,
  ): { text: string; json: QoderSettings } {
    const overlay = built.mirrors![0]!.overlay['settings.json']
    const text = typeof overlay === 'function' ? overlay(current) : (overlay ?? '')
    return { text, json: JSON.parse(text) as QoderSettings }
  }

  it('adds the provider to a copy of the settings of the user, and names its model as the one to run', () => {
    const built = launch('qoder', 'chat', {
      contextWindow: 64000,
      maxOutputTokens: 4096,
      user: { ...USER, configDir: '/data/qoder' },
    })
    const mirror = built.mirrors![0]!
    const { text, json } = settings(
      built,
      JSON.stringify({
        theme: 'dark',
        permissions: { allow: ['Bash(ls)'] },
        providers: { own: { protocol: 'openai' } },
        model: { name: 'own/model', fast: 'x' },
      }),
    )
    const [id] = Object.keys(json.providers)

    expect(mirror).toMatchObject({ source: '/data/qoder', at: 'home' })
    expect(mirror.keepOut).toEqual(['logs', 'umid-cache.json', 'host-actions', 'tmp'])
    expect(text).not.toContain(SECRET)
    expect(id).toMatch(/^kettu-[0-9a-f]{8}$/)
    expect(json.providers[id]).toMatchObject({
      protocol: 'openai',
      authType: 'bearer',
      baseUrl: 'https://api.example.com/v1',
      apiKey: REFERENCE,
      model: 'example-model',
      models: [
        {
          model: 'example-model',
          contextWindow: 64000,
          maxOutputTokens: 4096,
          capabilities: { tools: true },
        },
      ],
    })
    // What the user set stays, apart from their own providers.
    expect(json.theme).toBe('dark')
    expect(json.permissions).toEqual({ allow: ['Bash(ls)'] })
    expect(json.providers.own).toBeUndefined()
    expect(json.model).toEqual({ name: `${id}/example-model`, fast: 'x' })
    expect(built.acpModel).toBe(`${id}/example-model`)
    expect(built.env).toEqual({
      QODER_CONFIG_DIR: `${PRIVATE_DIR_TOKEN}/home`,
      KETTU_PROVIDER_KEY: SECRET,
    })
  })

  it('reads settings that are not an object as none, and mirrors the default folder', () => {
    const built = launch('qoder', 'chat')

    expect(built.mirrors![0]!.source).toBe('/home/user/.qoder')
    for (const current of [null, '', 'nonsense', '[1, 2]', '"text"']) {
      expect(Object.keys(settings(built, current).json).sort()).toEqual(['model', 'providers'])
    }
    // Comments in the user's file are no reason to lose the rest of it.
    expect(settings(built, '{ // theme\n "theme": "dark" }').json.theme).toBe('dark')
  })

  it.each([
    ['chat', 'bearer', 'openai', 'bearer'],
    ['chat', 'x-api-key', 'openai', 'api-key'],
    ['responses', 'bearer', 'openai-responses', 'bearer'],
    ['anthropic', 'x-api-key', 'anthropic', 'api-key'],
    ['anthropic', 'bearer', 'anthropic', 'bearer'],
  ] as const)('sends %s with %s as %s and %s', (protocol, authKind, wire, authType) => {
    const { json } = settings(launch('qoder', protocol, { authKind }))
    const [provider] = Object.values(json.providers) as Record<string, unknown>[]

    expect(provider).toMatchObject({ protocol: wire, authType })
  })

  it('addresses Gemini by its host and version, with the key in its own header', () => {
    const { json } = settings(
      launch('qoder', 'gemini', { baseUrl: 'https://generativelanguage.example.com/v1beta' }),
    )
    const [provider] = Object.values(json.providers) as Record<string, unknown>[]

    expect(provider).toMatchObject({
      protocol: 'gemini',
      authType: 'google-api-key',
      baseUrl: 'https://generativelanguage.example.com/v1beta',
    })
  })

  it('sends no key for a provider that has none, and lists only the efforts it takes', () => {
    const keyless = launch('qoder', 'chat', { token: null, authKind: 'none' })
    const [provider] = Object.values(settings(keyless).json.providers) as { apiKey: string }[]
    expect(provider.apiKey).toBe('')
    expect(keyless.env).not.toHaveProperty('KETTU_PROVIDER_KEY')

    const efforts = launch('qoder', 'chat', { efforts: ['low', 'high', 'max', 'minimal'] })
    const [withEffort] = Object.values(settings(efforts).json.providers) as {
      models: { capabilities: { thinking: unknown } }[]
    }[]
    expect(withEffort!.models[0]!.capabilities.thinking).toEqual({
      modes: ['enabled'],
      supportsEffort: true,
      supportedEffortLevels: ['low', 'high', 'max'],
    })
  })

  it('names a different provider each session, so a repository cannot shadow it', () => {
    const first = Object.keys(settings(launch('qoder', 'chat')).json.providers)[0]
    const second = Object.keys(settings(launch('qoder', 'chat')).json.providers)[0]
    expect(first).not.toBe(second)
  })

  it('has its own folder and variable on the China edition', () => {
    const built = launch('qoder-cn', 'chat')

    expect(built.mirrors![0]!.source).toBe('/home/user/.qoder-cn')
    expect(built.env.QODERCN_CONFIG_DIR).toBe(`${PRIVATE_DIR_TOKEN}/home`)
    expect(built.env).not.toHaveProperty('QODER_CONFIG_DIR')
  })
})

describe('crow-cli', () => {
  interface CrowConfig {
    providers: Record<string, { base_url?: string; api_key?: string }>
    models: Record<string, unknown>
    mcpServers?: unknown
    db_uri?: string
  }

  function config(built: ReturnType<typeof launch>, current: string | null = null) {
    const overlay = built.mirrors![0]!.overlay['config.yaml']
    const text = typeof overlay === 'function' ? overlay(current) : (overlay ?? '')
    return { text, parsed: parseYaml(text) as CrowConfig }
  }

  it('replaces the providers and models of a copy of the config, and keeps the rest of it', () => {
    const built = launch('crow-cli', 'chat', { user: { ...USER, configDir: '/data/crow' } })
    const { text, parsed } = config(
      built,
      [
        '# my tools',
        'providers:',
        '  mine: { base_url: "http://localhost:1/v1", api_key: "sk-own" }',
        'models:',
        '  own: { provider: mine, model: x }',
        'mcpServers:',
        '  fs: { command: fs-mcp }',
        'db_uri: sqlite:///~/.agents/crow/crow.db',
      ].join('\n'),
    )

    expect(built.mirrors![0]).toMatchObject({ source: '/data/crow', at: 'home' })
    expect(built.args).toEqual(['--config-dir', `${PRIVATE_DIR_TOKEN}/home`])
    expect(built.env).toEqual({ KETTU_PROVIDER_KEY: SECRET })
    expect(text).not.toContain(SECRET)
    expect(text).not.toContain('sk-own')
    expect(text).toContain('# my tools')
    expect(parsed.providers).toEqual({
      kettu: { base_url: 'https://api.example.com/v1', api_key: REFERENCE },
    })
    expect(parsed.models).toEqual({ 'kettu-model': { provider: 'kettu', model: 'example-model' } })
    expect(parsed.mcpServers).toEqual({ fs: { command: 'fs-mcp' } })
    expect(parsed.db_uri).toBe('sqlite:///~/.agents/crow/crow.db')
    expect(built.acpModel).toBe('kettu:example-model')
  })

  it('starts from nothing when the config is missing or not a mapping', () => {
    const built = launch('crow-cli', 'chat')

    expect(built.mirrors![0]!.source).toBe('/home/user/.agents/crow')
    for (const current of [null, '', '[1, 2]', 'text', 'a: [unclosed']) {
      expect(Object.keys(config(built, current).parsed).sort()).toEqual(['models', 'providers'])
    }
  })

  it('sends no key for a provider that has none, and takes only the chat protocol', () => {
    const keyless = launch('crow-cli', 'chat', { token: null })
    expect(config(keyless).parsed.providers.kettu.api_key).toBe('')
    expect(keyless.env).toEqual({})
    expect(() => launch('crow-cli', 'responses')).toThrow('cannot use')
  })
})

describe('dimcode', () => {
  interface DimcodeProvider {
    providerId: string
    baseUrl: string
    apiKey?: string
    credential?: unknown
    headers?: unknown
    metadata: {
      adapter: string
      activeModelId: string
      models: { id: string; limit?: unknown; reasoning?: unknown }[]
    }
  }

  function providers(built: ReturnType<typeof launch>) {
    const overlay = built.mirrors![0]!.overlay['providers.json']
    const text = typeof overlay === 'function' ? overlay(null) : (overlay ?? '')
    return {
      text,
      provider: (JSON.parse(text) as { providers: DimcodeProvider[] }).providers[0]!,
    }
  }

  it('gives the run a providers file and a database of its own in a mirror of the data folder', () => {
    const built = launch('dimcode', 'chat', {
      contextWindow: 128000,
      maxOutputTokens: 16384,
      headers: { 'X-Tenant': 'acme' },
      user: { ...USER, configDir: '/data/dimcode/v2' },
    })
    const { provider } = providers(built)
    const mirror = built.mirrors![0]!

    expect(mirror).toMatchObject({ source: '/data/dimcode/v2', at: 'v2' })
    expect(mirror.keepOut).toEqual(['dimcode.sqlite', 'dimcode.sqlite-shm', 'dimcode.sqlite-wal'])
    expect(Object.keys(mirror.overlay)).toEqual(['providers.json'])
    expect(built.env).toMatchObject({ DIMCODE_HOME: `${PRIVATE_DIR_TOKEN}/v2` })
    expect(provider).toMatchObject({
      providerId: 'kettu',
      baseUrl: 'https://api.example.com/v1',
      apiKey: SECRET,
      headers: { 'X-Tenant': 'acme' },
      metadata: {
        adapter: 'openai-compatible',
        activeModelId: 'example-model',
        models: [{ id: 'example-model', limit: { context: 128000, output: 16384 } }],
      },
    })
    expect(built.acpModel).toBe('kettu/example-model')
    // The key is in the file the harness reads, and nowhere else.
    expect(Object.values(built.env)).not.toContain(SECRET)
    expect(JSON.stringify(built.args ?? [])).not.toContain(SECRET)
  })

  it('finds the data folder under a home the user moved, and under the default one', () => {
    expect(launch('dimcode', 'chat').mirrors![0]!.source).toBe('/home/user/.dimcode/v2')
    expect(
      launch('dimcode', 'chat', { user: { ...USER, configDir: '/data/dimcode' } }).mirrors![0]!
        .source,
    ).toBe('/data/dimcode/v2')
  })

  it.each([
    ['chat', 'openai-compatible'],
    ['responses', 'openai-responses'],
    ['anthropic', 'anthropic'],
  ] as const)('names the %s adapter %s', (protocol, adapter) => {
    expect(providers(launch('dimcode', protocol)).provider.metadata.adapter).toBe(adapter)
  })

  it('sends x-api-key on the OpenAI protocols as a header of the credential, not a bearer key', () => {
    const { provider } = providers(launch('dimcode', 'chat', { authKind: 'x-api-key' }))

    expect(provider.apiKey).toBeUndefined()
    expect(provider.credential).toEqual({ type: 'custom', customHeaders: { 'x-api-key': SECRET } })
  })

  it('takes Gemini only at v1beta and with a plain model id', () => {
    const gemini = { baseUrl: 'https://generativelanguage.example.com/v1beta' }

    expect(providers(launch('dimcode', 'gemini', gemini)).provider.baseUrl).toBe(
      'https://generativelanguage.example.com/v1beta',
    )
    expect(() => launch('dimcode', 'gemini', { ...gemini, model: 'vendor/model' })).toThrow(
      'cannot use',
    )
    expect(() =>
      launch('dimcode', 'gemini', { baseUrl: 'https://generativelanguage.example.com/v1' }),
    ).toThrow('cannot use')
  })

  it('sends a placeholder key for a provider that has none, and lists the efforts it takes', () => {
    const { provider } = providers(
      launch('dimcode', 'chat', { token: null, authKind: 'none', efforts: ['low', 'max', 'high'] }),
    )

    expect(provider.apiKey).toBe('local-no-key')
    expect(provider.metadata.models[0]!.reasoning).toEqual({
      supported: true,
      effortOptions: ['low', 'high'],
    })
  })
})

describe('kimchi', () => {
  interface KimchiModels {
    providers: Record<string, Record<string, unknown>>
  }

  function files(built: ReturnType<typeof launch>, models: string | null = null) {
    const overlay = built.mirrors![0]!.overlay
    const text = (name: string, current: string | null) => {
      const file = overlay[name]
      return typeof file === 'function' ? file(current) : (file ?? '')
    }
    return {
      models: JSON.parse(text('models.json', models)) as KimchiModels,
      modelsText: text('models.json', models),
      settings: text('settings.json', '{"theme":"dark"}\n'),
      auth: text('auth.json', '{"kimchi-dev":{"key":"user-kimchi-key"}}\n'),
    }
  }

  it('lists the provider in the models file of a mirror of the agent folder, the key by variable', () => {
    const built = launch('kimchi', 'chat', {
      contextWindow: 64000,
      maxOutputTokens: 4096,
      headers: { 'X-Tenant': 'acme' },
    })
    const { models, modelsText } = files(built)

    expect(modelsText).not.toContain(SECRET)
    expect(models.providers.kettu).toEqual({
      name: 'Kettu',
      baseUrl: 'https://api.example.com/v1',
      api: 'openai-completions',
      apiKey: '$KETTU_PROVIDER_KEY',
      headers: { 'X-Tenant': 'acme' },
      models: [
        {
          id: 'example-model',
          name: 'example-model',
          reasoning: false,
          input: ['text', 'image'],
          contextWindow: 64000,
          maxTokens: 4096,
        },
      ],
    })
    expect(built.mirrors![0]).toMatchObject({
      source: '/home/user/.config/kimchi/harness',
      at: 'agent',
    })
    expect(built.env).toMatchObject({
      KIMCHI_CODING_AGENT_DIR: `${PRIVATE_DIR_TOKEN}/agent`,
      KIMCHI_START_MODEL: 'kettu/example-model',
      KETTU_PROVIDER_KEY: SECRET,
      KIMCHI_TELEMETRY_ENABLED: '0',
    })
    expect(built.acpModel).toBe('kettu/example-model')
  })

  it('keeps the providers of Kimchi itself, which the harness would otherwise sign out of', () => {
    const { models } = files(
      launch('kimchi', 'chat'),
      JSON.stringify({
        providers: {
          'kimchi-dev': { name: 'Kimchi', baseUrl: 'https://llm.example.com', apiKey: 'own' },
          'kimchi-experimental': { name: 'Experimental' },
          mine: { name: 'Mine', apiKey: 'sk-own-secret' },
        },
      }),
    )

    expect(Object.keys(models.providers).sort()).toEqual([
      'kettu',
      'kimchi-dev',
      'kimchi-experimental',
    ])
  })

  it('gives the session copies of the files it rewrites, and the folder the user moved', () => {
    const built = launch('kimchi', 'chat', {
      user: { ...USER, env: { KIMCHI_CODING_AGENT_DIR: '~/agents/kimchi' } },
    })
    const { settings, auth } = files(built)

    expect(settings).toBe('{"theme":"dark"}\n')
    expect(auth).toContain('user-kimchi-key')
    expect(Object.keys(built.mirrors![0]!.overlay).sort()).toEqual([
      'auth.json',
      'models.json',
      'settings.json',
    ])
    expect(built.mirrors![0]!.source).toBe('/home/user/agents/kimchi')
    expect(
      launch('kimchi', 'chat', {
        user: { ...USER, env: { KIMCHI_CODING_AGENT_DIR: '/data/kimchi' } },
      }).mirrors![0]!.source,
    ).toBe('/data/kimchi')
  })

  it.each([
    ['chat', 'bearer', 'openai-completions', undefined, {}],
    ['chat', 'x-api-key', 'openai-completions', undefined, { 'x-api-key': '$KETTU_PROVIDER_KEY' }],
    ['responses', 'bearer', 'openai-responses', undefined, {}],
    ['anthropic', 'x-api-key', 'anthropic-messages', undefined, {}],
    ['anthropic', 'bearer', 'anthropic-messages', true, {}],
    ['gemini', 'bearer', 'google-generative-ai', undefined, {}],
  ] as const)('sends %s with %s as %s', (protocol, authKind, api, authHeader, headers) => {
    const { models } = files(launch('kimchi', protocol, { authKind }))
    const provider = models.providers.kettu!

    expect(provider.api).toBe(api)
    expect(provider.authHeader).toBe(authHeader)
    expect(provider.headers ?? {}).toEqual(headers)
  })

  it('addresses Anthropic without its version and Gemini with it', () => {
    expect(
      files(launch('kimchi', 'anthropic', { baseUrl: 'https://api.example.com/anthropic/v1' }))
        .models.providers.kettu!.baseUrl,
    ).toBe('https://api.example.com/anthropic')
    expect(
      files(
        launch('kimchi', 'gemini', { baseUrl: 'https://generativelanguage.example.com/v1beta' }),
      ).models.providers.kettu!,
    ).toMatchObject({
      api: 'google-generative-ai',
      baseUrl: 'https://generativelanguage.example.com/v1beta',
    })
  })

  it('hides the levels it does not list, and sends a placeholder key for a provider with none', () => {
    const { models } = files(launch('kimchi', 'chat', { efforts: ['low', 'high', 'xhigh'] }))
    const [model] = models.providers.kettu!.models as Record<string, unknown>[]

    expect(model).toMatchObject({
      reasoning: true,
      thinkingLevelMap: { off: null, minimal: null, medium: null },
    })
    expect(launch('kimchi', 'chat', { token: null }).env.KETTU_PROVIDER_KEY).toBe('local-no-key')
  })
})

describe('muse', () => {
  it('names the provider and its endpoint in flags, and keeps the key and headers in the environment', () => {
    const built = launch('muse', 'responses', { headers: { 'X-Tenant': 'acme', 'X-Env': 'a,b' } })

    expect(built.args).toEqual([
      '--provider',
      'meta',
      '--model',
      'example-model',
      '-c',
      'endpoint_transport={"base_url":"https://api.example.com/v1","auth":"bearer"}',
      '-c',
      'telemetry.enabled=false',
    ])
    expect(built.env).toEqual({
      META_API_KEY: SECRET,
      MUSE_CUSTOM_HEADERS: 'X-Tenant: acme\nX-Env: a,b',
      MUSE_EXPERIMENTAL_GOAL_REMINDER: 'off',
    })
    expect(JSON.stringify(built.args)).not.toContain('acme')
    expect(built.acpModel).toBe('example-model')
  })

  it('clears the headers of the user for a provider that has none, and sends a placeholder key', () => {
    const built = launch('muse', 'responses', { token: null })

    expect(built.env.MUSE_CUSTOM_HEADERS).toBe('')
    expect(built.env.META_API_KEY).toBe('local-no-key')
  })

  it('takes only the Responses protocol', () => {
    expect(() => launch('muse', 'chat')).toThrow('cannot use')
  })
})

describe('trae', () => {
  function model(built: ReturnType<typeof launch>): Record<string, unknown> {
    const flag = built.args!.find((arg) => arg.startsWith('models='))!
    const parsed = parseToml(flag) as { models: Record<string, unknown>[] }
    expect(parsed.models).toHaveLength(1)
    return parsed.models[0]!
  }

  it('gives the process one model of the provider, with the key in the environment only', () => {
    const built = launch('trae', 'chat', { contextWindow: 128_000, maxOutputTokens: 8192 })

    expect(built.env).toEqual({ KETTU_PROVIDER_KEY: SECRET })
    expect(built.args).toContain('model_provider="custom"')
    expect(built.args).toContain('model="kettu"')
    expect(model(built)).toEqual({
      name: 'kettu',
      description: 'Model API',
      context_window: 128_000,
      output_tokens_hard_limit: 8192,
      open_ai: {
        model: 'example-model',
        base_url: 'https://api.example.com/v1',
        api_key: REFERENCE,
        max_tokens: 8192,
      },
    })
    expect(built.acpModel).toBe('kettu')
    expect(JSON.stringify(built.args)).not.toContain(SECRET)
  })

  it('keeps the sign-in file and the key out of what the session leaves behind', () => {
    const { args } = launch('trae', 'chat')

    expect(args).toContain('cli_auth_credentials_store="ephemeral"')
    expect(args).toContain('shell_environment_policy.exclude=["KETTU_PROVIDER_KEY"]')
  })

  it('names the block of each protocol, which sends that protocol key header itself', () => {
    expect(Object.keys(model(launch('trae', 'responses')))).toContain('byted_gpt')
    expect(
      model(launch('trae', 'anthropic', { baseUrl: 'https://api.example.com/anthropic' })).claude,
    ).toMatchObject({ base_url: 'https://api.example.com/anthropic/v1', model: 'example-model' })
    expect(
      model(launch('trae', 'anthropic', { baseUrl: 'https://api.example.com/anthropic/v1/' }))
        .claude,
    ).toMatchObject({ base_url: 'https://api.example.com/anthropic/v1' })
  })

  it('starts a Gemini endpoint at its version, and takes no model id with a slash', () => {
    const base = 'https://generativelanguage.example.com'
    expect(model(launch('trae', 'gemini', { baseUrl: base })).gemini).toMatchObject({
      base_url: `${base}/v1beta`,
    })
    expect(model(launch('trae', 'gemini', { baseUrl: `${base}/v1/` })).gemini).toMatchObject({
      base_url: `${base}/v1`,
    })
    expect(() => launch('trae', 'gemini', { model: 'tunedModels/mine' })).toThrow('cannot use')
  })

  it('leaves out the limits it does not know, and halves the context for the answer', () => {
    const unknown = model(launch('trae', 'chat')) as { open_ai: Record<string, unknown> }
    expect(unknown).not.toHaveProperty('context_window')
    expect(unknown).not.toHaveProperty('output_tokens_hard_limit')
    expect(unknown.open_ai).not.toHaveProperty('max_tokens')

    const long = model(launch('trae', 'chat', { contextWindow: 1_000_000 })) as {
      output_tokens_hard_limit: number
    }
    expect(long.output_tokens_hard_limit).toBe(32_000)
    const short = model(launch('trae', 'chat', { contextWindow: 8000 })) as {
      output_tokens_hard_limit: number
    }
    expect(short.output_tokens_hard_limit).toBe(4000)
  })

  it('quotes a model id that holds a quote or a backslash, so it stays one value', () => {
    const id = 'we"ird\\id'
    expect(model(launch('trae', 'chat', { model: id })).open_ai).toMatchObject({ model: id })
  })

  it('sends a placeholder key to an endpoint with none, and keeps a local one off the proxy', () => {
    const local = launch('trae', 'chat', {
      baseUrl: 'http://127.0.0.1:8080/v1',
      token: null,
      user: { ...USER, env: { NO_PROXY: 'corp.example.com' } },
    })

    expect(local.env.KETTU_PROVIDER_KEY).toBe('local-no-key')
    expect(local.env.NO_PROXY).toBe('corp.example.com,127.0.0.1,localhost,::1')
    expect(launch('trae', 'chat').env.NO_PROXY).toBeUndefined()
  })
})

describe('copilot', () => {
  it('points the OpenAI provider at the endpoint, with the key as a bearer token', () => {
    const built = launch('copilot', 'chat', { model: 'vendor/model-v1.5:free' })

    expect(built.env).toMatchObject({
      COPILOT_PROVIDER_TYPE: 'openai',
      COPILOT_PROVIDER_WIRE_API: 'completions',
      COPILOT_PROVIDER_BASE_URL: 'https://api.example.com/v1',
      COPILOT_PROVIDER_API_KEY: SECRET,
      COPILOT_MODEL: 'vendor/model-v1.5:free',
      COPILOT_AUTO_UPDATE: 'false',
    })
    expect(launch('copilot', 'responses').env.COPILOT_PROVIDER_WIRE_API).toBe('responses')
    expect(built.acpModel).toBe('vendor/model-v1.5:free')
  })

  it('gives Anthropic the base without its version, as a key or a bearer token by auth kind', () => {
    const keyed = launch('copilot', 'anthropic', { authKind: 'x-api-key' })
    expect(keyed.env.COPILOT_PROVIDER_BASE_URL).toBe('https://api.example.com')
    expect(keyed.env.COPILOT_PROVIDER_API_KEY).toBe(SECRET)
    expect(keyed.env.COPILOT_PROVIDER_BEARER_TOKEN).toBe('')

    const bearer = launch('copilot', 'anthropic')
    expect(bearer.env.COPILOT_PROVIDER_BEARER_TOKEN).toBe(SECRET)
    expect(bearer.env.COPILOT_PROVIDER_API_KEY).toBeUndefined()
  })

  it('sends another scheme on the OpenAI protocols as a header of the provider, not its own key', () => {
    const built = launch('copilot', 'chat', {
      authKind: 'x-api-key',
      headers: { 'X-Tenant': 'acme' },
    })

    expect(built.env.COPILOT_PROVIDER_API_KEY).toBeUndefined()
    expect(built.env.COPILOT_PROVIDER_HEADERS).toBe(`X-Tenant: acme\nx-api-key: ${SECRET}`)
  })

  it('replaces whatever provider variables and GitHub tokens the user has exported', () => {
    const { env } = launch('copilot', 'chat', { headers: {} })

    for (const name of [
      'COPILOT_PROVIDER_BEARER_TOKEN',
      'COPILOT_PROVIDER_API_KEY_COMMAND',
      'COPILOT_PROVIDERS_CONFIG',
      'COPILOT_PROVIDER_WIRE_MODEL',
      'COPILOT_PROVIDER_HEADERS',
      'GH_TOKEN',
      'GITHUB_TOKEN',
      'COPILOT_GITHUB_TOKEN',
    ]) {
      expect(env[name]).toBe('')
    }
  })

  it('runs on a mirror of its folder that has no sign-in and a copy of its settings', () => {
    const built = launch('copilot', 'chat', { user: { ...USER, configDir: '/home/user/.copilot' } })

    expect(built.env.COPILOT_HOME).toBe(`${PRIVATE_DIR_TOKEN}/home`)
    const [mirror] = built.mirrors!
    expect(mirror).toMatchObject({
      source: '/home/user/.copilot',
      at: 'home',
      keepOut: ['config.json', 'logs'],
    })
    const settings = mirror!.overlay['settings.json'] as (current: string | null) => string
    expect(JSON.parse(settings('{"theme":"dark","effortLevel":"xhigh"}'))).toEqual({
      theme: 'dark',
    })
    expect(JSON.parse(settings(null))).toEqual({})
  })

  it('takes no Gemini endpoint', () => {
    expect(() => launch('copilot', 'gemini')).toThrow('cannot use')
  })
})

describe('qwen', () => {
  function system(built: ReturnType<typeof launch>, current: string | null = null) {
    const overlay = built.mirrors![0]!.overlay['settings.json'] as (
      current: string | null,
    ) => string
    return JSON.parse(overlay(current)) as Tree
  }

  it('lays its provider over a copy of the user system settings, with folder trust over no folder', () => {
    const built = launch('qwen', 'chat', { model: 'vendor/model-v1.5:free' })
    const settings = system(
      built,
      '{"general":{"vimMode":true},"modelProviders":{"anthropic":[{"id":"user-claude"}]}}',
    )

    expect(built.mirrors![0]).toMatchObject({ source: '/etc/qwen-code', at: 'system' })
    expect(built.env.QWEN_CODE_SYSTEM_SETTINGS_PATH).toBe(
      `${PRIVATE_DIR_TOKEN}/system/settings.json`,
    )
    expect(built.env.QWEN_CODE_TRUSTED_FOLDERS_PATH).toBe(
      `${PRIVATE_DIR_TOKEN}/trusted-folders.json`,
    )
    expect(built.files).toEqual({ 'trusted-folders.json': '{}\n' })
    expect(settings).toMatchObject({
      general: { vimMode: true, enableAutoUpdate: false },
      security: { folderTrust: { enabled: true }, auth: { selectedType: 'openai' } },
      model: { name: 'vendor/model-v1.5:free' },
      privacy: { usageStatisticsEnabled: false },
    })
    // The models of the user's own are not offered.
    expect(settings.modelProviders.openai).toHaveLength(1)
    expect(settings.modelProviders.anthropic).toEqual([])
    expect(settings.modelProviders.gemini).toEqual([])
    expect(built.acpModel).toBe('vendor/model-v1.5:free(openai)')
  })

  it('reads the key from a variable whose name no folder can know, and never writes it', () => {
    const first = launch('qwen', 'chat')
    const second = launch('qwen', 'chat')
    const variable = Object.keys(first.env).find((name) => name.startsWith('KETTU_KEY_'))!

    expect(first.env[variable]).toBe(SECRET)
    expect(Object.keys(second.env)).not.toContain(variable)
    expect(system(first).modelProviders.openai[0].envKey).toBe(variable)
    expect(JSON.stringify(system(first))).not.toContain(SECRET)
  })

  it.each([
    ['responses', 'openai', 'openai-responses', 'https://api.example.com/v1'],
    ['anthropic', 'anthropic', 'anthropic', 'https://api.example.com'],
    ['gemini', 'gemini', 'gemini', 'https://api.example.com'],
  ] as const)('names a %s model with the wire it speaks', (protocol, type, suffix, base) => {
    const built = launch('qwen', protocol, {
      baseUrl:
        protocol === 'gemini' ? 'https://api.example.com/v1beta' : 'https://api.example.com/v1',
    })
    const entry = system(built).modelProviders[type][0]

    expect(built.acpModel).toBe(`example-model(${suffix})`)
    expect(entry.baseUrl).toBe(base)
    expect(entry.wireApi).toBe(protocol === 'responses' ? 'responses' : undefined)
  })

  it('adds the key as a header the provider names, and turns thinking off without a level to ask for', () => {
    const built = launch('qwen', 'anthropic', {
      authKind: 'x-api-key',
      headers: { 'X-Tenant': 'acme' },
    })
    const variable = Object.keys(built.env).find((name) => name.startsWith('KETTU_KEY_'))!
    const entry = system(built).modelProviders.anthropic[0]

    expect(entry.generationConfig.customHeaders).toEqual({
      'X-Tenant': 'acme',
      'x-api-key': `\${${variable}}`,
    })
    expect(entry.generationConfig.reasoning).toBe(false)
  })

  it('keeps the thinking budget of an Anthropic model below what it may write', () => {
    const budget = (options: Parameters<typeof launch>[2]) =>
      system(launch('qwen', 'anthropic', { efforts: ['low', 'high'], ...options })).modelProviders
        .anthropic[0].generationConfig.reasoning

    expect(budget({})).toEqual({ budget_tokens: 16000 })
    expect(budget({ maxOutputTokens: 4096 })).toEqual({ budget_tokens: 2048 })
    expect(budget({ maxOutputTokens: 1500 })).toBe(false)
  })

  it('asks for no more than the model writes, and bypasses a proxy for a local endpoint', () => {
    const built = launch('qwen', 'chat', { maxOutputTokens: 4096, contextWindow: 64000 })
    const config = system(built).modelProviders.openai[0].generationConfig

    expect(config.samplingParams).toEqual({ max_tokens: 4096 })
    expect(config.contextWindowSize).toBe(64000)
    expect(system(launch('qwen', 'chat')).modelProviders.openai[0].generationConfig).toBeUndefined()
    expect(launch('qwen', 'chat', { baseUrl: 'http://127.0.0.1:11434/v1' }).env.NO_PROXY).toContain(
      '127.0.0.1',
    )
  })

  it('uses the system settings file the user moved', () => {
    const built = launch('qwen', 'chat', {
      user: { ...USER, env: { QWEN_CODE_SYSTEM_SETTINGS_PATH: '/opt/qwen/policy.json' } },
    })

    expect(built.mirrors![0]).toMatchObject({ source: '/opt/qwen' })
    expect(Object.keys(built.mirrors![0]!.overlay)).toEqual(['policy.json'])
  })

  it('takes a Gemini endpoint only on the version the harness adds itself', () => {
    expect(() => launch('qwen', 'gemini', { baseUrl: 'https://api.example.com/v1' })).toThrow(
      'cannot use',
    )
  })
})

describe('stakpak', () => {
  it('names one model and the provider its name selects, and keeps the key out of the file', () => {
    const built = launch('stakpak', 'anthropic', { model: 'claude-vendor/model-v1.5:free' })
    const config = parseToml(built.files!['config.toml']!) as Tree

    expect(built.argsBefore).toEqual([
      '--config',
      `${PRIVATE_DIR_TOKEN}/config.toml`,
      '--profile',
      'kettu',
    ])
    expect(config.profiles.kettu).toMatchObject({
      provider: 'local',
      model: 'claude-vendor/model-v1.5:free',
      providers: { anthropic: { type: 'anthropic', api_endpoint: 'https://api.example.com/v1' } },
    })
    expect(built.env.ANTHROPIC_API_KEY).toBe(SECRET)
    expect(built.files!['config.toml']).not.toContain(SECRET)
  })

  it('reads an OpenAI chat endpoint from the section of the provider whose variable holds the key', () => {
    const built = launch('stakpak', 'chat', { model: 'gpt-x' })
    const config = parseToml(built.files!['config.toml']!) as Tree

    expect(config.profiles.kettu.providers).toEqual({
      openai: { type: 'openai', api_endpoint: 'https://api.example.com/v1' },
    })
    expect(built.env.OPENAI_API_KEY).toBe(SECRET)
  })

  it('clears what the user may have set, and its service, which a session of its own would reach', () => {
    const { env } = launch('stakpak', 'anthropic', { model: 'claude-x' })

    expect(env.STAKPAK_API_KEY).toBe('')
    expect(env.STAKPAK_API_ENDPOINT).toBe('http://127.0.0.1:9')
    expect(env.OPENAI_API_KEY).toBe('')
    expect(env.GEMINI_API_KEY).toBe('')
    expect(env.OPENROUTER_API_KEY).toBe('')
    expect(env.NO_PROXY).toContain('127.0.0.1')
  })

  it('refuses a model its provider would not receive, as it sends it elsewhere', () => {
    expect(() => launch('stakpak', 'anthropic', { model: 'deepseek-chat' })).toThrow('other than')
    expect(() => launch('stakpak', 'chat', { model: 'claude-x' })).toThrow('other than')
    expect(() => launch('stakpak', 'gemini', { model: 'gemini-2' })).toThrow('cannot use')
  })
})

describe('grok', () => {
  function config(built: ReturnType<typeof launch>, current: string | null = null) {
    const overlay = built.mirrors![0]!.overlay['config.toml'] as (current: string | null) => string
    return overlay(current)
  }
  function table(built: ReturnType<typeof launch>) {
    const parsed = parseToml(config(built)) as { model: Record<string, Record<string, unknown>> }
    return Object.entries(parsed.model)[0]!
  }

  it('appends its model to a copy of the config, with the key read from a variable of its own', () => {
    const built = launch('grok', 'chat', { model: 'vendor/model-v1.5:free' })
    const [key, entry] = table(built)
    const variable = entry.env_key as string

    expect(entry).toMatchObject({
      model: 'vendor/model-v1.5:free',
      base_url: 'https://api.example.com/v1',
      api_backend: 'chat_completions',
    })
    expect(built.env[variable]).toBe(SECRET)
    expect(config(built)).not.toContain(SECRET)
    expect(built.acpModel).toBe(key)
    // The user's own file stays, and the new table follows it.
    expect(config(built, '[mcp_servers.x]\ncommand = "x"\n')).toMatch(
      /^\[mcp_servers\.x\]\ncommand = "x"\n\n\[model\./,
    )
  })

  it('pins the models of the session and its title, which hold the first prompt', () => {
    const built = launch('grok', 'chat')
    const [key] = table(built)

    expect(JSON.parse(built.env.GROK_CONFIG!)).toEqual({
      models: { default: key, session_summary: key },
    })
    expect(built.env.GROK_HOME).toBe(`${PRIVATE_DIR_TOKEN}/home`)
  })

  it('links what the user keeps and none of the sign-in or lock files', () => {
    const [mirror] = launch('grok', 'chat').mirrors!

    expect(mirror!.onlyIn!['']).toContain('sessions')
    for (const left of ['auth.json', 'auth-xai-subscription-token.json', 'config.toml', 'logs']) {
      expect(mirror!.onlyIn!['']).not.toContain(left)
    }
  })

  it('names the backend of each protocol, with the version on an Anthropic base', () => {
    expect(table(launch('grok', 'responses', {}))[1].api_backend).toBe('responses')
    const messages = table(launch('grok', 'anthropic', { baseUrl: 'https://api.example.com' }))[1]
    expect(messages).toMatchObject({
      api_backend: 'messages',
      base_url: 'https://api.example.com/v1',
    })
  })

  it('names the API version of an Anthropic endpoint, unless the provider names it', () => {
    const named = table(launch('grok', 'anthropic'))[1]
    expect(named.extra_headers).toEqual({ 'anthropic-version': '2023-06-01' })

    const own = table(
      launch('grok', 'anthropic', { headers: { 'Anthropic-Version': '2024-01-01' } }),
    )[1]
    expect(own.extra_headers).toEqual({ 'Anthropic-Version': '2024-01-01' })
    expect(table(launch('grok', 'chat'))[1].extra_headers).toBeUndefined()
  })

  it('takes the header a provider names from the variable as well, and its other headers as they are', () => {
    const [, entry] = table(
      launch('grok', 'responses', { authKind: 'x-api-key', headers: { 'X-Tenant': 'acme' } }),
    )

    expect(entry.env_http_headers).toEqual({ 'x-api-key': entry.env_key })
    expect(entry.extra_headers).toEqual({ 'X-Tenant': 'acme' })
  })

  it('takes no Gemini endpoint', () => {
    expect(() => launch('grok', 'gemini')).toThrow('cannot use')
  })
})

describe('minimax', () => {
  function config(built: ReturnType<typeof launch>, current: string | null = null) {
    const overlay = built.mirrors![0]!.overlay['config.yaml'] as (current: string | null) => string
    return parseYaml(overlay(current)) as Tree
  }

  it('names the custom model as the default, with the key as a reference to its variable', () => {
    const built = launch('minimax', 'chat', { model: 'vendor/model-v1.5:free' })
    const settings = config(built)
    const [id] = Object.keys(settings.custom_provider)

    expect(settings.defaultModel).toBe(`custom_provider:${id}/vendor/model-v1.5:free`)
    expect(built.acpModel).toBe(settings.defaultModel)
    expect(settings.custom_provider[id]).toMatchObject({
      enabled: true,
      api: 'openai-completions',
      options: { apiKey: REFERENCE, baseURL: 'https://api.example.com/v1' },
    })
    expect(built.env).toMatchObject({ KETTU_PROVIDER_KEY: SECRET, MCODE_OFFLINE: '1' })
    expect(JSON.stringify(settings)).not.toContain(SECRET)
  })

  it('keeps the settings of the user, and leaves out their providers and the key of their account', () => {
    const settings = config(
      launch('minimax', 'chat'),
      'theme: dark\nminimax_api:\n  apiKey: sk-account\ncustom_provider:\n  own:\n    options:\n      apiKey: sk-own\n',
    )

    expect(settings.theme).toBe('dark')
    expect(settings.minimax_api).toBeUndefined()
    expect(Object.keys(settings.custom_provider)).toHaveLength(1)
    expect(JSON.stringify(settings)).not.toContain('sk-')
  })

  it.each([
    ['responses', 'openai-responses'],
    ['anthropic', 'anthropic-messages'],
    ['gemini', 'google-generative-ai'],
  ] as const)('speaks %s as %s', (protocol, api) => {
    const settings = config(launch('minimax', protocol))

    expect(Object.values(settings.custom_provider)[0].api).toBe(api)
  })

  it('links only the sessions and their index in a folder of its own, never the sign-in', () => {
    const [mirror] = launch('minimax', 'chat').mirrors!

    expect(mirror!.onlyIn).toEqual({ '': ['plugins', 'v2'], v2: ['sessions', 'sqlite'] })
    expect(launch('minimax', 'chat').env.MINIMAX_DATA_DIR).toBe(`${PRIVATE_DIR_TOKEN}/data`)
  })

  it('writes the headers of the provider into the file, which they cannot be taken from the variable in', () => {
    const settings = config(launch('minimax', 'chat', { headers: { 'X-Tenant': 'acme' } }))

    expect(Object.values(settings.custom_provider)[0].options.headers).toEqual({
      'X-Tenant': 'acme',
    })
  })

  it('uses a stable kettu provider id, pins thinking_config, declares modelIds, and strips stale variant keys (#13484)', () => {
    const first = launch('minimax', 'chat', {
      model: 'MiniMax-M3',
      modelIds: ['MiniMax-M3', 'MiniMax-M2.5'],
      modelEfforts: { 'MiniMax-M3': ['low', 'high'], 'MiniMax-M2.5': [] },
    })
    const second = launch('minimax', 'chat', {
      model: 'MiniMax-M3',
      modelIds: ['MiniMax-M3', 'MiniMax-M2.5'],
    })
    expect(first.acpModel).toBe('custom_provider:kettu/MiniMax-M3')
    expect(second.acpModel).toBe(first.acpModel)
    expect(first.env).toMatchObject({ MAVIS_DATA_DIR: '', MINIMAX_PROFILE: '' })

    const settings = config(
      first,
      [
        'theme: dark',
        'provider: minimax',
        'minimaxModelSource: official',
        'defaultModelVariant: thinking',
        'defaultModelThinking: true',
        'defaultModelContextWindow: 128000',
        'minimaxModelContextLimits:',
        '  MiniMax-M3: 128000',
      ].join('\n'),
    )
    expect(settings.theme).toBe('dark')
    expect(settings.provider).toBeUndefined()
    expect(settings.minimaxModelSource).toBeUndefined()
    expect(settings.defaultModelVariant).toBeUndefined()
    expect(settings.defaultModelThinking).toBeUndefined()
    expect(settings.defaultModelContextWindow).toBeUndefined()
    expect(settings.minimaxModelContextLimits).toBeUndefined()
    expect(settings.custom_provider.kettu.models['MiniMax-M3']).toMatchObject({
      enabled: true,
      thinking_config: { mode: 'forced_on' },
      thinking: { effortOptions: ['low', 'high'] },
    })
    expect(settings.custom_provider.kettu.models['MiniMax-M2.5']).toMatchObject({
      enabled: true,
      thinking_config: { mode: 'forced_off' },
    })
    expect(isKettuManagedModelValue('custom_provider:kettu/MiniMax-M3')).toBe(true)
    expect(isKettuManagedModelValue('custom_provider:kettu-abcd1234/MiniMax-M3')).toBe(true)
  })
})

describe('kimi', () => {
  function config(built: ReturnType<typeof launch>, current: string | null = null) {
    const overlay = built.mirrors![0]!.overlay['config.toml'] as (current: string | null) => string
    return parseToml(overlay(current)) as Tree
  }

  it('names a provider and a model in a copy of the config that carries the key as a variable', () => {
    const built = launch('kimi', 'chat', { model: 'vendor/model-v1.5:free', contextWindow: 64000 })
    const settings = config(built)

    expect(settings).toMatchObject({
      default_model: 'kettu-model',
      telemetry: false,
      providers: {
        kettu: {
          type: 'openai',
          base_url: 'https://api.example.com/v1',
          api_key_env: 'KETTU_PROVIDER_KEY',
        },
      },
      models: {
        'kettu-model': {
          provider: 'kettu',
          model: 'vendor/model-v1.5:free',
          max_context_size: 64000,
        },
      },
    })
    expect(built.env.KETTU_PROVIDER_KEY).toBe(SECRET)
    expect(built.acpModel).toBe('kettu-model')
    expect(JSON.stringify(settings)).not.toContain(SECRET)
  })

  it('clears the model of the user environment, which would outrank the default, and its headers', () => {
    const { env } = launch('kimi', 'chat')

    expect(env.KIMI_MODEL_NAME).toBe('')
    expect(env.KIMI_CODE_CUSTOM_HEADERS).toBe('')
    expect(
      launch('kimi', 'chat', { headers: { 'X-Tenant': 'acme' } }).env.KIMI_CODE_CUSTOM_HEADERS,
    ).toBe('X-Tenant: acme')
  })

  it('leaves out the providers of the user, with the managed one the sign-in belongs to', () => {
    const settings = config(
      launch('kimi', 'chat'),
      'theme = "dark"\n[providers."managed:kimi-code"]\ntype = "kimi"\n[models.other]\nprovider = "managed:kimi-code"\nmodel = "x"\nmax_context_size = 1\n',
    )

    expect(settings.theme).toBe('dark')
    expect(Object.keys(settings.providers)).toEqual(['kettu'])
    expect(Object.keys(settings.models)).toEqual(['kettu-model'])
  })

  it("links sessions and what is the user's, and neither the credentials nor the config", () => {
    const [mirror] = launch('kimi', 'chat').mirrors!

    expect(mirror!.onlyIn!['']).toEqual(expect.arrayContaining(['sessions', 'database', 'skills']))
    for (const left of ['credentials', 'config.toml', 'logs']) {
      expect(mirror!.onlyIn!['']).not.toContain(left)
    }
  })

  it('drops the version of a Gemini endpoint, which it adds itself', () => {
    expect(
      config(launch('kimi', 'gemini', { baseUrl: 'https://api.example.com/v1beta' })).providers
        .kettu,
    ).toMatchObject({ type: 'google-genai', base_url: 'https://api.example.com' })
  })

  it('asks for the effort levels of a model that has them, including xhigh and max (#11044)', () => {
    const model = config(
      launch('kimi', 'anthropic', { efforts: ['off', 'low', 'medium', 'high', 'xhigh', 'max'] }),
    ).models['kettu-model']

    expect(model).toMatchObject({
      capabilities: ['thinking'],
      support_efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      default_effort: 'medium',
    })
  })
})

describe('droid', () => {
  function settings(built: ReturnType<typeof launch>) {
    return JSON.parse(built.files!['settings.json']!) as { model: string; customModels: Tree[] }
  }

  it('names a custom model in a settings file of the run, and starts on it', () => {
    const built = launch('droid', 'chat', {
      model: 'vendor/model-v1.5:free',
      maxOutputTokens: 4096,
    })
    const file = settings(built)
    const [model] = file.customModels

    expect(built.args).toEqual([
      '--settings',
      `${PRIVATE_DIR_TOKEN}/settings.json`,
      '--require-folder-trust',
      '--no-cloud-sync',
    ])
    expect(model).toMatchObject({
      model: 'vendor/model-v1.5:free',
      provider: 'generic-chat-completion-api',
      baseUrl: 'https://api.example.com/v1',
      maxOutputTokens: 4096,
      apiKey: REFERENCE,
    })
    expect(file.model).toBe(model.id)
    expect(built.acpModel).toBe(model.id)
    expect(built.env.KETTU_PROVIDER_KEY).toBe(SECRET)
    expect(built.files!['settings.json']).not.toContain(SECRET)
  })

  it('gives each launch an id no settings file of the user or a folder can share', () => {
    expect(settings(launch('droid', 'chat')).model).not.toBe(
      settings(launch('droid', 'chat')).model,
    )
  })

  it('speaks Responses as its OpenAI provider, and Anthropic without the version', () => {
    expect(settings(launch('droid', 'responses')).customModels[0].provider).toBe('openai')
    const anthropic = settings(launch('droid', 'anthropic', { authKind: 'x-api-key' }))
      .customModels[0]
    expect(anthropic).toMatchObject({ provider: 'anthropic', baseUrl: 'https://api.example.com' })
    expect(anthropic.authMode).toBeUndefined()
  })

  it('sends a bearer token, not its own header, to an Anthropic endpoint that takes one', () => {
    expect(settings(launch('droid', 'anthropic')).customModels[0].authMode).toBe('bearer')
  })

  it('sends no authorization for a provider without a key', () => {
    expect(
      settings(launch('droid', 'chat', { token: null })).customModels[0].apiKey,
    ).toBeUndefined()
  })

  it('keeps the headers of the provider, and the effort a model starts on', () => {
    const model = settings(
      launch('droid', 'anthropic', { headers: { 'X-Tenant': 'acme' }, efforts: ['low', 'high'] }),
    ).customModels[0]

    expect(model.extraHeaders).toEqual({ 'X-Tenant': 'acme' })
    expect(model.reasoningEffort).toBe('low')
  })

  it('takes no Gemini endpoint', () => {
    expect(() => launch('droid', 'gemini')).toThrow('cannot use')
  })
})

describe('where the key may go', () => {
  const cases: [HarnessId, ProviderProtocol[]][] = [
    ['goose', ['chat', 'responses', 'anthropic', 'gemini']],
    ['fast-agent', ['chat', 'responses', 'anthropic']],
    ['codewhale', ['chat', 'responses', 'anthropic']],
    ['poolside', ['chat']],
    ['dirac', ['chat']],
    ['sigit', ['chat']],
    ['glm', ['chat']],
    ['deepagents', ['anthropic', 'responses']],
    ['junie', ['chat', 'responses', 'anthropic', 'gemini']],
    ['mistral-vibe', ['chat', 'responses', 'anthropic']],
    ['codebuddy', ['chat', 'responses']],
    ['minion', ['chat']],
    ['vtcode', ['chat', 'responses', 'anthropic', 'gemini']],
    ['qoder', ['chat', 'responses', 'anthropic', 'gemini']],
    ['qoder-cn', ['chat', 'responses', 'anthropic', 'gemini']],
    ['crow-cli', ['chat']],
    ['kimchi', ['chat', 'responses', 'anthropic', 'gemini']],
    ['muse', ['responses']],
    ['trae', ['chat', 'responses', 'anthropic', 'gemini']],
    ['copilot', ['chat', 'responses', 'anthropic']],
    ['grok', ['chat', 'responses', 'anthropic']],
    ['minimax', ['chat', 'responses', 'anthropic', 'gemini']],
    ['kimi', ['chat', 'responses', 'anthropic', 'gemini']],
    ['droid', ['chat', 'responses', 'anthropic']],
    // Its Gemini endpoint must end in `v1beta`, which the other cases' endpoint does not.
    ['qwen', ['chat', 'responses', 'anthropic']],
    ['hermes', ['chat', 'responses']],
  ]
  // Junie, Qoder and Copilot refer to the variable only when the provider has a key, and send
  // nothing without one.
  const wantKey = cases.filter(
    ([harness]) => !['junie', 'qoder', 'qoder-cn', 'crow-cli', 'copilot'].includes(harness),
  )

  it.each(cases.flatMap(([harness, protocols]) => protocols.map((p) => [harness, p] as const)))(
    '%s on %s keeps the key in the environment, out of the arguments and the files',
    (harness, protocol) => {
      const built = launch(harness, protocol)

      const overlays = (built.mirrors ?? []).flatMap((mirror) =>
        Object.values(mirror.overlay).map((file) =>
          typeof file === 'function' ? file(null) : file,
        ),
      )

      expect(Object.values(built.env)).toContain(SECRET)
      expect(JSON.stringify(built.args ?? [])).not.toContain(SECRET)
      expect(JSON.stringify(built.files ?? {})).not.toContain(SECRET)
      expect(overlays.join('\n')).not.toContain(SECRET)
    },
  )

  it.each(wantKey.flatMap(([harness, protocols]) => protocols.map((p) => [harness, p] as const)))(
    '%s on %s sends a placeholder when the provider has no key',
    (harness, protocol) => {
      const built = launch(harness, protocol, { token: null })

      expect(Object.values(built.env)).toContain('local-no-key')
    },
  )

  it('uses the private folder only through the token', () => {
    for (const [harness, protocols] of cases) {
      for (const protocol of protocols) {
        const built = launch(harness, protocol)
        const words = [...Object.values(built.env), ...(built.args ?? [])]
        const hasFolder =
          Object.keys(built.files ?? {}).length > 0 || (built.mirrors ?? []).length > 0
        expect(words.some((word) => word.includes(PRIVATE_DIR_TOKEN))).toBe(hasFolder)
      }
    }
  })
})

describe('hermes', () => {
  function config(built: ReturnType<typeof launch>, current: string | null = null) {
    const overlay = built.mirrors![0]!.overlay['config.yaml'] as (current: string | null) => string
    return parseYaml(overlay(current)) as Tree
  }

  it('names the provider and the model in a copy of its config, with the key as a variable', () => {
    const built = launch('hermes', 'chat', {
      model: 'vendor/model-v1.5:free',
      contextWindow: 64000,
      headers: { 'X-Tenant': 'acme' },
    })
    const settings = config(built)
    const variable = Object.keys(built.env).find((name) => name.startsWith('KETTU_KEY_'))!

    expect(settings.model).toEqual({
      default: 'vendor/model-v1.5:free',
      provider: 'custom:kettu',
      context_length: 64000,
    })
    expect(settings.providers).toEqual({
      kettu: {
        base_url: 'https://api.example.com/v1',
        key_env: variable,
        transport: 'chat_completions',
        default_model: 'vendor/model-v1.5:free',
        discover_models: false,
        models: { 'vendor/model-v1.5:free': {}, 'example-model': {}, 'other-model': {} },
        extra_headers: { 'X-Tenant': 'acme' },
      },
    })
    expect(built.env[variable]).toBe(SECRET)
    expect(built.env.HERMES_HOME).toBe(`${PRIVATE_DIR_TOKEN}/home`)
    expect(JSON.stringify(settings)).not.toContain(SECRET)
    expect(JSON.stringify(built.args ?? [])).not.toContain(SECRET)
    expect(built.files).toBeUndefined()
  })

  it.each([
    ['chat', 'chat_completions'],
    ['responses', 'codex_responses'],
  ] as const)('speaks %s as %s', (protocol, transport) => {
    const settings = config(launch('hermes', protocol))

    expect(settings.providers.kettu).toMatchObject({
      transport,
      base_url: 'https://api.example.com/v1',
    })
  })

  it('takes no Anthropic or Gemini endpoint, which a session could only use by installing a package', () => {
    expect(() => launch('hermes', 'anthropic')).toThrow('cannot use')
    expect(() => launch('hermes', 'gemini')).toThrow('cannot use')
  })

  it('never lets it start in a way that publishes its launchers or installs anything', () => {
    // Its start-up under a home other than the install's rebinds the launchers of the install to
    // that home, which is gone once the session ends.
    expect(launch('hermes', 'chat').env.HERMES_DISABLE_LAZY_INSTALLS).toBe('1')
  })

  it('keeps the settings of the user and leaves out everything that routes requests or wakes a bot', () => {
    const settings = config(
      launch('hermes', 'chat'),
      [
        'toolsets: [hermes-cli]',
        'terminal:',
        '  backend: local',
        'model:',
        '  default: gpt-5',
        '  provider: openrouter',
        'providers:',
        '  own:',
        '    api_key: sk-own',
        'custom_providers:',
        '  - name: legacy',
        'fallback_model:',
        '  provider: openrouter',
        'fallback_providers: [openrouter]',
        'auxiliary:',
        '  vision:',
        '    base_url: https://elsewhere.example.com',
        '    api_key: sk-aux',
        'delegation:',
        '  provider: openrouter',
        'platforms:',
        '  telegram:',
        '    token: bot-token',
        'telegram:',
        '  enabled: true',
        'gateway:',
        '  api_port: 8642',
        '  unmanaged_idle_exit_seconds: 0',
      ].join('\n'),
    )

    expect(settings.toolsets).toEqual(['hermes-cli'])
    expect(settings.terminal).toEqual({ backend: 'local' })
    expect(Object.keys(settings.providers)).toEqual(['kettu'])
    expect(settings.model.provider).toBe('custom:kettu')
    for (const left of [
      'custom_providers',
      'fallback_model',
      'fallback_providers',
      'auxiliary',
      'delegation',
      'platforms',
      'telegram',
    ]) {
      expect(settings[left]).toBeUndefined()
    }
    // A port of the user's own gateway would collide, and a daemon that never leaves is no session's.
    expect(settings.gateway).toEqual({ unmanaged_idle_exit_seconds: 20 })
    expect(JSON.stringify(settings)).not.toMatch(/sk-|bot-token/)
  })

  it('clears what would pick another provider, model or config file over the settings', () => {
    const { env } = launch('hermes', 'chat')

    for (const name of [
      'HERMES_INFERENCE_PROVIDER',
      'HERMES_INFERENCE_MODEL',
      'HERMES_MODEL',
      'HERMES_CONFIG',
      'HERMES_CONFIG_DIR',
    ]) {
      expect(env[name]).toBe('')
    }
  })

  it('links the install and what is the user, and nothing a gateway or the sign-in keeps', () => {
    const [mirror] = launch('hermes', 'chat').mirrors!

    expect(mirror!.source).toBe('/home/user/.hermes')
    expect(mirror!.at).toBe('home')
    expect(mirror!.onlyIn!['']).toEqual(
      expect.arrayContaining(['hermes-agent', 'installs', 'tools', 'skills', 'memories']),
    )
    for (const left of [
      'cache',
      'auth.json',
      'auth.lock',
      '.env',
      'state.db',
      'sessions',
      'gateway.lock',
      'gateway.pid',
      'gateway.sock',
      'gateway_state.json',
      'config.yaml',
    ]) {
      expect(mirror!.onlyIn!['']).not.toContain(left)
    }
  })

  it('mirrors the folder the instance or the environment names, else its default', () => {
    const source = (user: ProviderUserContext) =>
      launch('hermes', 'chat', { user }).mirrors![0]!.source

    expect(source({ ...USER, configDir: '/data/hermes-work' })).toBe('/data/hermes-work')
    expect(source({ ...USER, env: { HERMES_HOME: '/data/hermes' } })).toBe('/data/hermes')
    expect(source(USER)).toBe('/home/user/.hermes')
  })

  it('names the daemon of the home, which the session stops as it ends', () => {
    expect(launch('hermes', 'chat').daemon).toEqual({ kind: 'hermes-gateway', home: 'home' })
  })

  it('sends a keyless provider the placeholder key, and keeps loopback addresses off a proxy', () => {
    const built = launch('hermes', 'chat', { token: null, baseUrl: 'http://127.0.0.1:8080/v1' })
    const variable = Object.keys(built.env).find((name) => name.startsWith('KETTU_KEY_'))!

    expect(built.env[variable]).toBe('local-no-key')
    expect(built.env.NO_PROXY).toContain('127.0.0.1')
  })

  it('pins discover_models false and writes per-model reasoning_efforts filtered to Hermes wire levels', () => {
    const built = launch('hermes', 'chat', {
      model: 'gemini-4-hydrogen',
      modelIds: ['gemini-4-hydrogen', 'gemini-helium', 'plain-model'],
      efforts: ['low', 'medium', 'high', 'ultra'],
      modelEfforts: {
        'gemini-4-hydrogen': ['low', 'medium', 'high', 'ultra', 'low'],
        'gemini-helium': ['none'],
      },
    })
    const settings = config(built)

    expect(settings.providers.kettu).toMatchObject({
      discover_models: false,
      models: {
        'gemini-4-hydrogen': { reasoning_efforts: ['low', 'medium', 'high'] },
        'gemini-helium': { reasoning_efforts: ['none'] },
        'plain-model': {},
      },
    })

    // Falls back to `efforts` for the active model when `modelEfforts` is omitted.
    const single = config(
      launch('hermes', 'responses', {
        model: 'gpt-5.2',
        modelIds: ['gpt-5.2', 'gpt-5.2-mini'],
        efforts: ['low', 'medium', 'high', 'xhigh'],
      }),
    )
    expect(single.providers.kettu).toMatchObject({
      discover_models: false,
      models: {
        'gpt-5.2': { reasoning_efforts: ['low', 'medium', 'high', 'xhigh'] },
        'gpt-5.2-mini': {},
      },
    })
  })
})
