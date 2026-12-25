import { describe, expect, it } from 'vitest'
import {
  catalogModels,
  claudeGoesTo,
  codexSignInKey,
  configuredClaudeGateway,
  configuredCodexGateway,
} from './config'

const FILE = '/home/me/.claude/settings.json'
const claude = (settings: Record<string, unknown>, env: Record<string, string> = {}) =>
  configuredClaudeGateway(env, settings, 'linux', FILE)

describe('configuredClaudeGateway', () => {
  it('sends the token to the address beside it, with the headers of the settings', () => {
    expect(
      claude({
        env: {
          ANTHROPIC_BASE_URL: 'http://127.0.0.1:8080/',
          ANTHROPIC_AUTH_TOKEN: 'secret',
          ANTHROPIC_CUSTOM_HEADERS: 'X-Team: a',
          ANTHROPIC_DEFAULT_OPUS_MODEL: 'glm-5.2',
        },
        model: 'opus',
      }),
    ).toEqual({
      baseUrl: 'http://127.0.0.1:8080',
      protocol: 'anthropic',
      authKind: 'bearer',
      key: 'secret',
      headers: { 'X-Team': 'a' },
      file: FILE,
      named: new Set(['glm-5.2', 'opus']),
      menu: [],
    })
  })

  it('takes the models of the menu the settings spell out, in their order', () => {
    const options = [{ model: 'auto/kimi-k3[1m]', label: 'Kimi K3' }, { model: 'glm-5.2' }, {}]
    const gateway = claude({
      env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8080', ANTHROPIC_AUTH_TOKEN: 'secret' },
      modelPicker: { options },
    })
    expect(gateway?.menu).toEqual(['auto/kimi-k3[1m]', 'glm-5.2'])
    expect([...gateway!.named]).toEqual(['auto/kimi-k3[1m]', 'glm-5.2'])
  })

  it('takes an API key, and names no file for an address of the environment', () => {
    const env = { ANTHROPIC_BASE_URL: 'https://gateway.example', ANTHROPIC_API_KEY: 'k' }
    expect(claude({}, env)).toMatchObject({ authKind: 'x-api-key', key: 'k', file: null })
  })

  it('is none for Anthropic, a cloud provider, a relayed subscription or another scheme', () => {
    const of = (env: Record<string, string>) => claude({ env })
    const url = 'https://gateway.example'
    const token = { ANTHROPIC_AUTH_TOKEN: 't' }
    expect(of(token)).toBeNull()
    expect(of({ ...token, ANTHROPIC_BASE_URL: 'https://api.anthropic.com' })).toBeNull()
    expect(of({ ...token, ANTHROPIC_BASE_URL: url, CLAUDE_CODE_USE_BEDROCK: '1' })).toBeNull()
    expect(of({ ANTHROPIC_BASE_URL: url })).toBeNull()
    expect(of({ ...token, ANTHROPIC_BASE_URL: 'file:///etc' })).toBeNull()
  })

  it('tells a session whose folder sends it elsewhere', () => {
    const settings = { env: { ANTHROPIC_BASE_URL: 'https://other.example' } }
    expect(claudeGoesTo('other.example', {}, settings, 'linux')).toBe(true)
    expect(claudeGoesTo('gateway.example', {}, settings, 'linux')).toBe(false)
  })
})

describe('configuredCodexGateway', () => {
  const codex = (
    entry: Record<string, unknown>,
    options: { env?: Record<string, string>; signInKey?: string; id?: string } = {},
  ) => {
    const id = options.id ?? 'gw'
    return configuredCodexGateway(
      { model_provider: id, model: 'kimi-k3', model_providers: { [id]: entry } },
      options.env ?? {},
      'linux',
      '/home/me/.codex/config.toml',
      options.signInKey ?? null,
    )
  }
  const base_url = 'https://gateway.example/v1'

  it('reads the key from the file or the variable it names', () => {
    expect(codex({ base_url, experimental_bearer_token: 'a' })).toMatchObject({
      baseUrl: base_url,
      protocol: 'responses',
      authKind: 'bearer',
      key: 'a',
      named: new Set(['kimi-k3']),
    })
    const entry = { base_url, env_key: 'GW_KEY', env_http_headers: { 'X-Team': 'TEAM' } }
    expect(codex(entry, { env: { GW_KEY: 'b', TEAM: 'core' } })).toMatchObject({
      key: 'b',
      headers: { 'X-Team': 'core' },
    })
  })

  it('sends the key Codex is signed in with only where Codex sends it', () => {
    const signInKey = 'sk-own'
    const signsIn = { base_url, requires_openai_auth: true }
    expect(codex(signsIn, { signInKey })).toMatchObject({ key: signInKey })
    expect(codex({ base_url }, { signInKey })?.key).toBeNull()
    expect(codex(signsIn)).toBeNull()
  })

  it("is none for OpenAI and for a provider of Kettu's", () => {
    const token = { experimental_bearer_token: 'a' }
    expect(codex({ ...token, base_url: 'https://api.openai.com/v1' })).toBeNull()
    expect(codex({ ...token, base_url }, { id: 'kettu_x' })).toBeNull()
    expect(configuredCodexGateway({}, {}, 'linux', '', null)).toBeNull()
  })

  it('takes the models a catalog shows', () => {
    const models = [
      { slug: 'kimi-k3', visibility: 'list' },
      { slug: 'inner', visibility: 'hide' },
    ]
    expect(catalogModels(JSON.stringify({ models }))).toEqual(['kimi-k3'])
    expect(catalogModels('{')).toEqual([])
  })

  it('takes no ChatGPT sign-in for a key', () => {
    expect(codexSignInKey('{"auth_mode":"apikey","OPENAI_API_KEY":"k"}')).toBe('k')
    expect(codexSignInKey('{"OPENAI_API_KEY":"k"}')).toBe('k')
    expect(codexSignInKey('{"auth_mode":"chatgpt","OPENAI_API_KEY":"k"}')).toBeNull()
    expect(codexSignInKey('{"OPENAI_API_KEY":"k","tokens":{"access_token":"t"}}')).toBeNull()
    expect(codexSignInKey('')).toBeNull()
  })
})
