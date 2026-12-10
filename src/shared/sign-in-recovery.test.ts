import { describe, expect, it } from 'vitest'
import type { AgentAuthMethod } from './agent-host'
import { resolveSignInRecovery } from './sign-in-recovery'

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
