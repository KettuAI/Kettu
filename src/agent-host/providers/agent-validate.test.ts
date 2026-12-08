import { describe, expect, it } from 'vitest'
import {
  validateAgentProviderImport,
  validateAgentProviderSetDefault,
  validateAgentProvidersSetSelected,
  validateAgentProviderUpdateBinding,
  validateOptionalSessionProvider,
  validateProvidersDiscover,
} from './agent-validate'

describe('agent provider RPC validation', () => {
  it('accepts optional agentId in providers.discover and rejects invalid shapes', () => {
    expect(validateProvidersDiscover(undefined)).toBeUndefined()
    expect(validateProvidersDiscover({})).toEqual({})
    expect(validateProvidersDiscover({ agentId: 'claude-code' })).toEqual({
      agentId: 'claude-code',
    })
    expect(() => validateProvidersDiscover({ agentId: '../etc/passwd' })).toThrow()
    expect(() => validateProvidersDiscover('claude-code')).toThrow()
  })

  it('validates providers.import as read-only and rejects blank or invalid fields', () => {
    expect(
      validateAgentProviderImport({
        agentId: 'claude-code',
        discoveredId: 'disc-1',
        name: 'DeepSeek',
        bindAgent: true,
        bindAllMatchedAgents: true,
      }),
    ).toEqual({
      agentId: 'claude-code',
      discoveredId: 'disc-1',
      name: 'DeepSeek',
      bindAgent: true,
      bindAllMatchedAgents: true,
    })
    expect(() =>
      validateAgentProviderImport({
        agentId: 'claude-code',
        discoveredId: 'disc-1',
        name: 'DeepSeek',
        bindAllMatchedAgents: 'all',
      }),
    ).toThrow()
    // Extra legacy fields such as cleanup are stripped so import never triggers file mutation.
    const stripped = validateAgentProviderImport({
      agentId: 'claude-code',
      discoveredId: 'disc-1',
      name: 'DeepSeek',
      cleanup: 'remove',
    })
    expect(stripped).toEqual({
      agentId: 'claude-code',
      discoveredId: 'disc-1',
      name: 'DeepSeek',
    })
    expect('cleanup' in stripped).toBe(false)
    expect(() =>
      validateAgentProviderImport({
        agentId: 'claude-code',
        discoveredId: '',
        name: 'DeepSeek',
      }),
    ).toThrow()
    expect(() =>
      validateAgentProviderImport({
        agentId: 'claude-code',
        discoveredId: 'disc-1',
        name: '   ',
      }),
    ).toThrow()
    expect(() =>
      validateAgentProviderImport({
        agentId: 'claude-code',
        discoveredId: 'disc-1',
        name: 'DeepSeek',
        bindAgent: 'yes',
      }),
    ).toThrow()
  })

  it('rejects duplicate providerIds and whitespace model ids in setSelected', () => {
    expect(() =>
      validateAgentProvidersSetSelected({
        agentId: 'claude-code',
        selections: [{ providerId: 'deepseek' }, { providerId: 'deepseek' }],
      }),
    ).toThrow()
    expect(() =>
      validateAgentProvidersSetSelected({
        agentId: 'claude-code',
        selections: [{ providerId: 'deepseek', mainModel: 'bad model' }],
      }),
    ).toThrow()
  })

  it('validates binding terminal modes and context window bounds', () => {
    expect(
      validateAgentProviderUpdateBinding({
        agentId: 'codex',
        binding: {
          providerId: 'openai-proxy',
          mainModel: 'gpt-5',
          contextWindow: 200_000,
          terminal: { enabled: true, mode: 'gateway' },
        },
      }),
    ).toEqual({
      agentId: 'codex',
      binding: {
        providerId: 'openai-proxy',
        mainModel: 'gpt-5',
        contextWindow: 200_000,
        terminal: { enabled: true, mode: 'gateway' },
      },
    })
    expect(() =>
      validateAgentProviderUpdateBinding({
        agentId: 'codex',
        binding: {
          providerId: 'openai-proxy',
          mainModel: 'gpt-5',
          contextWindow: -1,
        },
      }),
    ).toThrow()
    expect(() =>
      validateAgentProviderUpdateBinding({
        agentId: 'codex',
        binding: {
          providerId: 'openai-proxy',
          mainModel: 'gpt-5',
          terminal: { enabled: true, mode: 'magic' },
        },
      }),
    ).toThrow()
  })

  it('validates session provider choices and default selection', () => {
    expect(validateOptionalSessionProvider(null)).toBeNull()
    expect(
      validateOptionalSessionProvider({
        providerId: 'deepseek',
        model: 'deepseek-reasoner',
        protocol: 'anthropic',
      }),
    ).toEqual({
      providerId: 'deepseek',
      model: 'deepseek-reasoner',
      protocol: 'anthropic',
    })
    expect(() =>
      validateOptionalSessionProvider({
        providerId: 'deepseek',
        model: 'deepseek-reasoner',
        protocol: 'grpc',
      }),
    ).toThrow()
    expect(
      validateAgentProviderSetDefault({
        agentId: 'claude-code',
        choice: { kind: 'provider', providerId: 'deepseek', model: 'deepseek-chat' },
      }),
    ).toEqual({
      agentId: 'claude-code',
      choice: { kind: 'provider', providerId: 'deepseek', model: 'deepseek-chat' },
    })
  })
})
