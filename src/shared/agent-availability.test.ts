import { describe, expect, it } from 'vitest'
import {
  needsAgentSignInPrompt,
  resolveAgentProviderState,
  resolveAgentSourceStatus,
  resolveDefaultAgentSettingState,
  resolveTargetAgentState,
  sortAgentsForSettingsList,
  type AgentOverlayProvider,
  type AgentProviderOverlay,
  type AgentSignInPromptInput,
  type TargetAgentStateInput,
} from './agent-availability'
import type { AgentId, HarnessId } from './thread'

function makeProvider(overrides: Partial<AgentOverlayProvider> = {}): AgentOverlayProvider {
  return {
    id: 'prov-anth',
    endpoints: { anthropic: 'https://relay.example.com/v1' },
    ...overrides,
  }
}

function makeAgent(
  overrides: Partial<AgentSignInPromptInput & TargetAgentStateInput> = {},
): AgentSignInPromptInput & TargetAgentStateInput {
  const id = (overrides.id ?? 'claude-code') as AgentId
  const harnessId = (overrides.harnessId ?? (id.split('~')[0] as HarnessId)) as HarnessId
  return {
    id,
    harnessId,
    registered: true,
    disabled: false,
    state: 'available',
    signIn: 'required',
    task: null,
    ...overrides,
  }
}

describe('agent-availability (#6726)', () => {
  describe('resolveAgentProviderState and resolveAgentSourceStatus', () => {
    it('treats an unsigned-in agent with officialDisabled and a usable Model API as ready', () => {
      const status = makeAgent({
        id: 'claude-code',
        signIn: 'required',
        officialDisabled: true,
        hasUsableProvider: true,
      })

      expect(resolveAgentSourceStatus(status)).toBe('ready')
      expect(needsAgentSignInPrompt(status)).toBe(false)
      expect(resolveTargetAgentState(status)).toBe('ready')
    })

    it('reports no_model_source (never needs_sign_in) when official source is off and no usable Model API exists', () => {
      const signedOut = makeAgent({
        id: 'claude-code',
        signIn: 'required',
        officialDisabled: true,
        hasUsableProvider: false,
      })
      expect(resolveAgentSourceStatus(signedOut)).toBe('no_model_source')
      expect(needsAgentSignInPrompt(signedOut)).toBe(false)
      expect(resolveTargetAgentState(signedOut)).toBe('no_model_source')

      // Even if the official account was previously signed in, turning off official with no usable
      // Model API still leaves the agent with no model source.
      const signedIn = makeAgent({
        id: 'codex',
        signIn: 'signed-in',
        officialDisabled: true,
        hasUsableProvider: false,
      })
      expect(resolveAgentSourceStatus(signedIn)).toBe('no_model_source')
      expect(needsAgentSignInPrompt(signedIn)).toBe(false)
      expect(resolveTargetAgentState(signedIn)).toBe('no_model_source')
    })

    it('overlays live host provider configs over stale or legacy AgentStatus for instant toggle propagation', () => {
      const provider = makeProvider()
      // Legacy remote host status lacking officialDisabled and hasUsableProvider flags.
      const legacyStatus = makeAgent({
        id: 'claude-code',
        signIn: 'required',
        officialDisabled: undefined,
        hasUsableProvider: undefined,
      })

      // 1. Official turned off + usable provider bound in overlay -> ready.
      const boundOverlay: AgentProviderOverlay = {
        loaded: true,
        providers: [provider],
        configs: {
          'claude-code': {
            bindings: [{ providerId: provider.id }],
            officialDisabled: true,
          },
        },
      }
      expect(resolveAgentSourceStatus(legacyStatus, boundOverlay)).toBe('ready')
      expect(needsAgentSignInPrompt(legacyStatus, boundOverlay)).toBe(false)
      expect(resolveTargetAgentState(legacyStatus, boundOverlay)).toBe('ready')

      // 2. Provider removed while official stays off -> no_model_source immediately.
      const unboundOverlay: AgentProviderOverlay = {
        loaded: true,
        providers: [],
        configs: {
          'claude-code': {
            bindings: [],
            officialDisabled: true,
          },
        },
      }
      expect(resolveAgentSourceStatus(legacyStatus, unboundOverlay)).toBe('no_model_source')
      expect(needsAgentSignInPrompt(legacyStatus, unboundOverlay)).toBe(false)
      expect(resolveTargetAgentState(legacyStatus, unboundOverlay)).toBe('no_model_source')

      // 3. Official toggled back ON optimistically while AgentStatus still carries stale officialDisabled: true.
      const staleOfficialOffStatus = makeAgent({
        id: 'claude-code',
        signIn: 'required',
        officialDisabled: true,
        hasUsableProvider: false,
      })
      const reenabledOverlay: AgentProviderOverlay = {
        loaded: true,
        providers: [],
        configs: {
          'claude-code': {
            bindings: [],
          },
        },
      }
      expect(resolveAgentProviderState(staleOfficialOffStatus, reenabledOverlay)).toEqual({
        providerCapable: true,
        officialDisabled: false,
        hasUsableProvider: false,
      })
      expect(resolveAgentSourceStatus(staleOfficialOffStatus, reenabledOverlay)).toBe(
        'needs_sign_in',
      )
      expect(needsAgentSignInPrompt(staleOfficialOffStatus, reenabledOverlay)).toBe(true)
      expect(resolveTargetAgentState(staleOfficialOffStatus, reenabledOverlay)).toBe(
        'needs_sign_in',
      )
    })

    it('rejects incompatible bound providers as unusable', () => {
      const chatOnly = makeProvider({
        id: 'prov-chat',
        endpoints: { chat: 'https://chat.example.com/v1' },
      })
      const status = makeAgent({ id: 'claude-code', signIn: 'required' })
      const overlay: AgentProviderOverlay = {
        loaded: true,
        providers: [chatOnly],
        configs: {
          'claude-code': {
            bindings: [{ providerId: chatOnly.id, convert: false }],
            officialDisabled: true,
          },
        },
      }
      expect(resolveAgentSourceStatus(status, overlay)).toBe('no_model_source')
      expect(needsAgentSignInPrompt(status, overlay)).toBe(false)
    })

    it('treats an unsigned-in agent with a usable bound Model API as ready even when official is still on', () => {
      const provider = makeProvider()
      const status = makeAgent({ id: 'claude-code', signIn: 'required' })
      const overlay: AgentProviderOverlay = {
        loaded: true,
        providers: [provider],
        configs: {
          'claude-code': {
            bindings: [{ providerId: provider.id }],
          },
        },
      }
      expect(resolveAgentSourceStatus(status, overlay)).toBe('ready')
      expect(needsAgentSignInPrompt(status, overlay)).toBe(false)
    })

    it('falls back to AgentStatus flags before provider overlay finishes loading', () => {
      const status = makeAgent({
        id: 'claude-code',
        signIn: 'required',
        officialDisabled: true,
        hasUsableProvider: true,
      })
      const unloaded: AgentProviderOverlay = { loaded: false, providers: [], configs: {} }
      expect(resolveAgentSourceStatus(status, unloaded)).toBe('ready')
      expect(needsAgentSignInPrompt(status, unloaded)).toBe(false)
    })

    it('never prompts for disabled or unregistered agents and ignores provider flags on unsupported harnesses', () => {
      expect(needsAgentSignInPrompt(makeAgent({ disabled: true, signIn: 'required' }))).toBe(false)
      expect(needsAgentSignInPrompt(makeAgent({ registered: false, signIn: 'required' }))).toBe(
        false,
      )
      expect(needsAgentSignInPrompt(undefined)).toBe(false)

      const cursor = makeAgent({
        id: 'cursor',
        harnessId: 'cursor',
        signIn: 'required',
        officialDisabled: true,
        hasUsableProvider: true,
      })
      expect(resolveAgentProviderState(cursor)).toEqual({
        providerCapable: false,
        officialDisabled: false,
        hasUsableProvider: false,
      })
      expect(resolveAgentSourceStatus(cursor)).toBe('needs_sign_in')
      expect(needsAgentSignInPrompt(cursor)).toBe(true)
    })

    it('keeps installing and failed states above source readiness in resolveTargetAgentState', () => {
      expect(
        resolveTargetAgentState(
          makeAgent({ state: 'installing', officialDisabled: true, hasUsableProvider: false }),
        ),
      ).toBe('installing')
      expect(
        resolveTargetAgentState(
          makeAgent({
            state: 'available',
            task: {
              kind: 'install',
              state: 'running',
              command: 'npm install -g @anthropic-ai/claude-code',
              method: null,
              error: null,
              progress: [],
            },
            officialDisabled: true,
            hasUsableProvider: false,
          }),
        ),
      ).toBe('installing')
      expect(
        resolveTargetAgentState(
          makeAgent({ state: 'failed', officialDisabled: true, hasUsableProvider: true }),
        ),
      ).toBe('failed')
    })
  })

  describe('sortAgentsForSettingsList', () => {
    it('stably sinks disabled agents to the bottom while preserving relative order in each group', () => {
      const initial = [
        { id: 'claude-code' as AgentId, disabled: true },
        { id: 'codex' as AgentId, disabled: false },
        { id: 'opencode' as AgentId, disabled: true },
        { id: 'pi' as AgentId, disabled: false },
        { id: 'claude-code~work' as AgentId, disabled: false },
      ]

      expect(sortAgentsForSettingsList(initial).map((a) => a.id)).toEqual([
        'codex',
        'pi',
        'claude-code~work',
        'claude-code',
        'opencode',
      ])

      // Re-enabling Claude Code restores it to its original catalog slot ahead of Codex.
      const reenabled = initial.map((a) => (a.id === 'claude-code' ? { ...a, disabled: false } : a))
      expect(sortAgentsForSettingsList(reenabled).map((a) => a.id)).toEqual([
        'claude-code',
        'codex',
        'pi',
        'claude-code~work',
        'opencode',
      ])
    })
  })

  describe('resolveDefaultAgentSettingState', () => {
    const claude = { id: 'claude-code' as AgentId, name: 'Claude Code', disabled: false }
    const codex = { id: 'codex' as AgentId, name: 'Codex', disabled: false }
    const opencode = { id: 'opencode' as AgentId, name: 'OpenCode', disabled: false }
    const fake = { id: 'fake-agent' as AgentId, name: 'Fake agent', disabled: false }

    it('excludes disabled agents and fake-agent from dropdown options', () => {
      const disabledClaude = { ...claude, disabled: true }
      const state = resolveDefaultAgentSettingState({
        defaultAgent: null,
        disabledAgents: ['claude-code'],
        registeredAgents: [disabledClaude, codex, opencode, fake],
        startableAgents: [codex, opencode, fake],
      })
      expect(state.triggerKind).toBe('ask')
      expect(state.options.map((a) => a.id)).toEqual(['codex', 'opencode'])
      expect(state.fallbackAgent).toBeNull()
    })

    it('preserves disabled default agent for trigger labeling and reports the active fallback agent', () => {
      const disabledClaude = { ...claude, disabled: true }
      const state = resolveDefaultAgentSettingState({
        defaultAgent: 'claude-code',
        disabledAgents: ['claude-code'],
        registeredAgents: [disabledClaude, codex, opencode],
        startableAgents: [codex, opencode],
      })
      expect(state.triggerKind).toBe('disabled')
      expect(state.configuredAgent?.id).toBe('claude-code')
      expect(state.options.map((a) => a.id)).toEqual(['codex', 'opencode'])
      expect(state.fallbackAgent?.id).toBe('codex')
    })

    it('reports null fallback when the default agent is disabled and no other agent can start', () => {
      const disabledClaude = { ...claude, disabled: true }
      const state = resolveDefaultAgentSettingState({
        defaultAgent: 'claude-code',
        disabledAgents: ['claude-code'],
        registeredAgents: [disabledClaude],
        startableAgents: [],
      })
      expect(state.triggerKind).toBe('disabled')
      expect(state.configuredAgent?.id).toBe('claude-code')
      expect(state.options).toEqual([])
      expect(state.fallbackAgent).toBeNull()
    })

    it('restores active state automatically once the default agent is re-enabled', () => {
      const state = resolveDefaultAgentSettingState({
        defaultAgent: 'claude-code',
        disabledAgents: [],
        registeredAgents: [claude, codex],
        startableAgents: [claude, codex],
      })
      expect(state.triggerKind).toBe('active')
      expect(state.configuredAgent?.id).toBe('claude-code')
      expect(state.options.map((a) => a.id)).toEqual(['claude-code', 'codex'])
      expect(state.fallbackAgent).toBeNull()
    })

    it('marks an enabled but non-startable default agent as unavailable without dropping it', () => {
      const state = resolveDefaultAgentSettingState({
        defaultAgent: 'claude-code',
        disabledAgents: [],
        registeredAgents: [claude, codex],
        startableAgents: [codex],
      })
      expect(state.triggerKind).toBe('unavailable')
      expect(state.configuredAgent?.id).toBe('claude-code')
      expect(state.options.map((a) => a.id)).toEqual(['codex'])
      expect(state.fallbackAgent).toBeNull()
    })
  })
})
