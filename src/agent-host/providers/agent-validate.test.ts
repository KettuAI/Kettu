import { describe, expect, it } from 'vitest'
import {
  validateAgentProviderDisconnect,
  validateAgentProviderImport,
  validateAgentProviderSetDefault,
  validateAgentProviderSetOfficialDisabled,
  validateAgentProvidersSetSelected,
  validateAgentProviderUpdateBinding,
  validateOptionalSessionProvider,
  validateProvidersDiscover,
} from './agent-validate'

describe('agent-validate 静态模型服务商 RPC 校验', () => {
  it('校验 sessions.create / prepare 的可选 provider 字段（区分 undefined、null 与对象）', () => {
    expect(validateOptionalSessionProvider(undefined)).toBeUndefined()
    expect(validateOptionalSessionProvider(null)).toBeNull()
    expect(
      validateOptionalSessionProvider({
        providerId: 'deepseek',
        model: 'deepseek-chat',
        protocol: 'anthropic',
      }),
    ).toEqual({
      providerId: 'deepseek',
      model: 'deepseek-chat',
      protocol: 'anthropic',
    })
    expect(
      validateOptionalSessionProvider({
        providerId: 'deepseek',
        model: '前缀 名称/model-name',
        protocol: 'anthropic',
      }),
    ).toEqual({
      providerId: 'deepseek',
      model: '前缀 名称/model-name',
      protocol: 'anthropic',
    })
    expect(() =>
      validateOptionalSessionProvider({ providerId: 'deepseek', model: 'bad\nmodel' }),
    ).toThrow()
    expect(() =>
      validateOptionalSessionProvider({ providerId: 'deepseek', model: 'bad\tmodel' }),
    ).toThrow()
    expect(() =>
      validateOptionalSessionProvider({ providerId: 'deepseek', model: 'bad\0model' }),
    ).toThrow()
    expect(() =>
      validateOptionalSessionProvider({ providerId: 'deepseek', model: '   ' }),
    ).toThrow()
    expect(() =>
      validateOptionalSessionProvider({
        providerId: 'deepseek',
        model: 'deepseek-chat',
        protocol: 'grpc',
      }),
    ).toThrow()
  })

  it('校验 agentProviders.setSelected 去重与合法性', () => {
    expect(
      validateAgentProvidersSetSelected({
        agentId: 'claude-code',
        selections: [
          { providerId: 'deepseek', mainModel: 'deepseek-chat', contextWindow: 128_000 },
        ],
      }),
    ).toEqual({
      agentId: 'claude-code',
      selections: [{ providerId: 'deepseek', mainModel: 'deepseek-chat', contextWindow: 128_000 }],
    })
    expect(
      validateAgentProvidersSetSelected({
        agentId: 'claude-code',
        selections: [
          { providerId: 'deepseek', mainModel: '前缀 名称/sub/model-name', contextWindow: 128_000 },
        ],
      }),
    ).toEqual({
      agentId: 'claude-code',
      selections: [
        { providerId: 'deepseek', mainModel: '前缀 名称/sub/model-name', contextWindow: 128_000 },
      ],
    })
    expect(() =>
      validateAgentProvidersSetSelected({
        agentId: 'claude-code',
        selections: [{ providerId: 'deepseek', mainModel: 'bad\x1fmodel' }],
      }),
    ).toThrow()
    expect(() =>
      validateAgentProvidersSetSelected({
        agentId: 'claude-code',
        selections: [{ providerId: 'deepseek' }, { providerId: 'deepseek' }],
      }),
    ).toThrow(/Duplicate/)
  })

  it('校验 agentProviders.updateBinding 纯静态直写 terminal 开关', () => {
    expect(
      validateAgentProviderUpdateBinding({
        agentId: 'claude-code',
        binding: {
          providerId: 'magpie',
          mainModel: 'claude-sonnet-4-5',
          fastModel: 'claude-haiku-4-5',
          contextWindow: 200_000,
          terminal: { enabled: true },
        },
      }),
    ).toEqual({
      agentId: 'claude-code',
      binding: {
        providerId: 'magpie',
        mainModel: 'claude-sonnet-4-5',
        fastModel: 'claude-haiku-4-5',
        contextWindow: 200_000,
        terminal: { enabled: true },
      },
    })

    expect(() =>
      validateAgentProviderUpdateBinding({
        agentId: 'claude-code',
        binding: {
          providerId: 'magpie',
          mainModel: 'claude-sonnet-4-5',
          terminal: { enabled: 'yes' },
        },
      }),
    ).toThrow()

    // Optional mainModel and boolean convert flag are accepted.
    expect(
      validateAgentProviderUpdateBinding({
        agentId: 'codex',
        binding: {
          providerId: 'deepseek',
          convert: false,
        },
      }),
    ).toEqual({
      agentId: 'codex',
      binding: {
        providerId: 'deepseek',
        convert: false,
      },
    })
    expect(() =>
      validateAgentProviderUpdateBinding({
        agentId: 'codex',
        binding: {
          providerId: 'deepseek',
          convert: 'yes',
        },
      }),
    ).toThrow(/convert must be a boolean/)
  })

  it('校验 disconnect、setDefault、discover 与 import 参数', () => {
    expect(
      validateAgentProviderDisconnect({ agentId: 'codex', providerId: 'openai-proxy' }),
    ).toEqual({ agentId: 'codex', providerId: 'openai-proxy' })

    expect(validateAgentProviderSetDefault({ agentId: 'claude-code', choice: null })).toEqual({
      agentId: 'claude-code',
      choice: null,
    })
    expect(
      validateAgentProviderSetDefault({
        agentId: 'claude-code',
        choice: { kind: 'provider', providerId: 'deepseek', model: 'deepseek-chat' },
      }),
    ).toEqual({
      agentId: 'claude-code',
      choice: { kind: 'provider', providerId: 'deepseek', model: 'deepseek-chat' },
    })

    expect(validateProvidersDiscover(undefined)).toBeUndefined()
    expect(validateProvidersDiscover({ agentId: 'opencode' })).toEqual({ agentId: 'opencode' })

    expect(
      validateAgentProviderImport({
        agentId: 'claude-code',
        discoveredId: 'claude:settings.json',
        name: 'Magpie Local',
        bindAgent: true,
      }),
    ).toEqual({
      agentId: 'claude-code',
      discoveredId: 'claude:settings.json',
      name: 'Magpie Local',
      bindAgent: true,
    })
    expect(() =>
      validateAgentProviderImport({
        agentId: 'claude-code',
        discoveredId: 'claude:settings.json',
        name: '   ',
      }),
    ).toThrow()
  })

  it('validates agentProviders.setOfficialDisabled params', () => {
    expect(
      validateAgentProviderSetOfficialDisabled({ agentId: 'claude-code', disabled: true }),
    ).toEqual({ agentId: 'claude-code', disabled: true })
    expect(validateAgentProviderSetOfficialDisabled({ agentId: 'codex', disabled: false })).toEqual(
      { agentId: 'codex', disabled: false },
    )
    expect(() =>
      validateAgentProviderSetOfficialDisabled({ agentId: 'claude-code', disabled: 'true' }),
    ).toThrow(/disabled must be a boolean/)
    expect(() =>
      validateAgentProviderSetOfficialDisabled({ agentId: 'not an id', disabled: true }),
    ).toThrow(/valid agent id/)
  })
})
