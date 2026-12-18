import { parse as parseToml } from '@decimalturn/toml-patch'
import { describe, expect, it } from 'vitest'
import type { ProviderProtocol } from '@shared/providers'
import type { HarnessId } from '@shared/thread'
import { buildAcpProviderLaunch, type AcpProviderLaunchInput } from './acp-launch'
import { PRIVATE_DIR_TOKEN } from './private-run'

const SECRET = 'sk-test-secret-1234567890'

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
  ]

  it.each(cases.flatMap(([harness, protocols]) => protocols.map((p) => [harness, p] as const)))(
    '%s on %s keeps the key in the environment, out of the arguments and the files',
    (harness, protocol) => {
      const built = launch(harness, protocol)

      expect(Object.values(built.env)).toContain(SECRET)
      expect(JSON.stringify(built.args ?? [])).not.toContain(SECRET)
      expect(JSON.stringify(built.files ?? {})).not.toContain(SECRET)
    },
  )

  it.each(cases.flatMap(([harness, protocols]) => protocols.map((p) => [harness, p] as const)))(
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
        const hasFiles = Object.keys(built.files ?? {}).length > 0
        expect(words.some((word) => word.includes(PRIVATE_DIR_TOKEN))).toBe(hasFiles)
      }
    }
  })
})
