import { describe, expect, it } from 'vitest'
import type { AgentAuthMethod } from './agent-host'
import { orderSignInMethods, resolveSignInRecovery } from './sign-in-recovery'

const CODEBUDDY_METHODS: AgentAuthMethod[] = [
  { id: 'iOA', name: 'Login with iOA', type: 'agent' },
  { id: 'external', name: 'Login with Google/Github', type: 'agent' },
  { id: 'internal', name: 'Login with WeChat', type: 'agent' },
  { id: 'selfhosted', name: 'Login with Enterprise Domain', type: 'agent' },
]

describe('resolveSignInRecovery', () => {
  it('detects 401 credential-expired state and enables explicit local cleanup only when expired', () => {
    const expired = resolveSignInRecovery({
      status: { credentialExpired: true, canClearCredentials: true },
      methods: CODEBUDDY_METHODS,
      remote: false,
      canRunTerminal: true,
    })
    expect(expired).toEqual({
      credentialExpired: true,
      canClearCredentials: true,
      postClearAction: { kind: 'choose' },
    })

    // First-time sign-in (non-expired) never exposes local credential deletion.
    const fresh = resolveSignInRecovery({
      status: { credentialExpired: false, canClearCredentials: true },
      methods: CODEBUDDY_METHODS,
      remote: false,
      canRunTerminal: true,
    })
    expect(fresh).toEqual({
      credentialExpired: false,
      canClearCredentials: false,
      postClearAction: { kind: 'choose' },
    })
  })

  it('disables local credential cleanup for key-only added agents and model-provider agents', () => {
    expect(
      resolveSignInRecovery({
        status: { credentialExpired: true, canClearCredentials: true },
        methods: [{ id: 'api-key', name: 'API key', type: 'env' }],
        remote: false,
        canRunTerminal: true,
        keyOnly: true,
      }),
    ).toEqual({
      credentialExpired: true,
      canClearCredentials: false,
      postClearAction: { kind: 'choose' },
    })

    expect(
      resolveSignInRecovery({
        status: { credentialExpired: true, canClearCredentials: true },
        methods: [],
        remote: false,
        canRunTerminal: true,
        modelProviders: true,
      }),
    ).toEqual({
      credentialExpired: false,
      canClearCredentials: false,
      postClearAction: { kind: 'choose' },
    })
  })

  it('selects automatic post-clear action only when a single runnable method exists', () => {
    const singleAgent: AgentAuthMethod = {
      id: 'external',
      name: 'Login with Google/Github',
      type: 'agent',
    }
    expect(
      resolveSignInRecovery({
        status: { credentialExpired: true, canClearCredentials: true },
        methods: [singleAgent],
        remote: false,
        canRunTerminal: false,
      }).postClearAction,
    ).toEqual({ kind: 'authenticate', method: singleAgent })

    // Remote client cannot run a non-delegated browser method directly.
    expect(
      resolveSignInRecovery({
        status: { credentialExpired: true, canClearCredentials: true },
        methods: [singleAgent],
        remote: true,
        canRunTerminal: false,
      }).postClearAction,
    ).toEqual({ kind: 'choose' })

    const delegatedAgent: AgentAuthMethod = { ...singleAgent, delegated: true }
    expect(
      resolveSignInRecovery({
        status: { credentialExpired: true, canClearCredentials: true },
        methods: [delegatedAgent],
        remote: true,
        canRunTerminal: false,
      }).postClearAction,
    ).toEqual({ kind: 'authenticate', method: delegatedAgent })

    const singleTerminal: AgentAuthMethod = {
      id: 'term',
      name: 'Terminal',
      type: 'terminal',
      command: 'codebuddy',
    }
    expect(
      resolveSignInRecovery({
        status: { credentialExpired: true, canClearCredentials: true },
        methods: [singleTerminal],
        remote: false,
        canRunTerminal: true,
      }).postClearAction,
    ).toEqual({ kind: 'terminal', command: 'codebuddy', method: singleTerminal })

    expect(
      resolveSignInRecovery({
        status: { credentialExpired: true, canClearCredentials: true },
        methods: [singleTerminal],
        remote: false,
        canRunTerminal: false,
      }).postClearAction,
    ).toEqual({ kind: 'choose' })
  })
})

describe('orderSignInMethods', () => {
  const CODEX: AgentAuthMethod[] = [
    { id: 'chat-gpt', name: 'ChatGPT', type: 'terminal', command: 'codex login' },
    {
      id: 'chat-gpt-device-code',
      name: 'ChatGPT (device code)',
      type: 'terminal',
      command: 'codex login --device-auth',
    },
    { id: 'api-key', name: 'API key', type: 'terminal', command: 'codex login --with-api-key' },
  ]
  const ids = (methods: readonly AgentAuthMethod[]) => methods.map((method) => method.id)

  it('offers the device code first for an agent on another computer', () => {
    expect(ids(orderSignInMethods(CODEX, { remote: true, wsl: false }))).toEqual([
      'chat-gpt-device-code',
      'chat-gpt',
      'api-key',
    ])
    const grok: AgentAuthMethod[] = [
      { id: 'grok.com', name: 'Grok', type: 'agent' },
      { id: 'grok-device-login', name: 'Device code', type: 'terminal', command: 'grok login' },
    ]
    expect(ids(orderSignInMethods(grok, { remote: true, wsl: false }))).toEqual([
      'grok-device-login',
      'grok.com',
    ])
  })

  it('keeps the order for a local agent, one in local WSL and one with no device code', () => {
    expect(orderSignInMethods(CODEX, { remote: false, wsl: false })).toBe(CODEX)
    expect(orderSignInMethods(CODEX, { remote: true, wsl: true })).toBe(CODEX)
    expect(orderSignInMethods(CODEBUDDY_METHODS, { remote: true, wsl: false })).toBe(
      CODEBUDDY_METHODS,
    )
  })
})
