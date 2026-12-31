import { describe, expect, it } from 'vitest'
import type { AgentOptions, AgentStatus } from '@shared/agent-host'
import {
  encodeProviderModelChoice,
  hasUsableBoundProvider,
  type AgentProvidersConfig,
} from '@shared/agent-providers'
import { resolveToolAgentStatus } from '@shared/host-dispatch'
import type { ModelProvider } from '@shared/providers'
import type { ConfigOption } from '@shared/thread'
import {
  offered,
  offeredEffortOptionId,
  pickedValues,
  remotePickedValues,
} from '../started-options'
import { mergeProviderToolOptions } from './tool-options'

function makeProvider(overrides: Partial<ModelProvider> = {}): ModelProvider {
  return {
    id: 'prov-minimax',
    name: 'Custom Gateway',
    icon: 'custom',
    kind: 'custom',
    presetId: null,
    followPresetUpdates: false,
    isLocal: false,
    endpoints: { chat: 'https://gateway.example.com/v1' },
    authKind: 'bearer',
    headers: {},
    key: { set: true, last4: '1234' },
    currency: null,
    balanceSpec: null,
    balance: null,
    budget: null,
    models: [
      {
        id: 'MiniMax-M4',
        name: 'MiniMax-M4',
        contextWindow: 200_000,
        price: null,
        enabled: true,
        source: 'custom',
      },
      {
        id: 'Disabled-Model',
        name: 'Disabled-Model',
        contextWindow: 128_000,
        price: null,
        enabled: false,
        source: 'custom',
      },
    ],
    status: { state: 'connected', checkedAt: 1, latencyMs: 12, error: null },
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

function makePiStatus(overrides: Partial<AgentStatus> = {}): AgentStatus {
  return {
    id: 'pi',
    name: 'Pi',
    harnessId: 'pi',
    harnessName: 'Pi',
    isDefault: true,
    registered: true,
    hidden: false,
    disabled: false,
    apiKey: null,
    state: 'available',
    version: '0.85.0',
    package: null,
    signIn: 'required',
    authMethods: [],
    canLogout: false,
    account: null,
    limits: [],
    detail: null,
    installUrl: null,
    progress: [],
    launchCommand: 'pi --mode rpc',
    binaryOverride: null,
    binaryCommand: 'pi',
    update: null,
    updateCheckedAt: null,
    updateSkipped: false,
    task: null,
    installMethods: [],
    cli: null,
    configDir: null,
    kettuServer: { runs: true, active: true },
    capabilities: {
      loadSession: true,
      listSessions: true,
      resumeSession: true,
      closeSession: true,
      deleteSession: true,
      mcpHttp: true,
      reports: false,
      logout: false,
    },
    ...overrides,
  } as AgentStatus
}

describe('resolveToolAgentStatus with custom Model API providers (#6793)', () => {
  it('marks Pi ready when official source is disabled and a usable custom provider is bound', () => {
    const provider = makeProvider()
    const config: AgentProvidersConfig = {
      bindings: [{ providerId: provider.id }],
      officialDisabled: true,
    }
    const usable = hasUsableBoundProvider('pi', config, [provider])
    expect(usable).toBe(true)

    const status = makePiStatus({
      signIn: 'required',
      officialDisabled: true,
      hasUsableProvider: usable,
    })
    expect(resolveToolAgentStatus(status)).toBe('ready')
  })

  it('keeps needs_sign_in when official source is disabled and no usable custom provider exists', () => {
    const geminiOnly = makeProvider({
      id: 'prov-gemini',
      endpoints: { gemini: 'https://gemini.example.com' },
    })
    const incompatibleConfig: AgentProvidersConfig = {
      bindings: [{ providerId: geminiOnly.id }],
      officialDisabled: true,
    }
    expect(hasUsableBoundProvider('pi', incompatibleConfig, [geminiOnly])).toBe(false)

    // No bound provider + official sign-in required -> needs_sign_in.
    expect(
      resolveToolAgentStatus(
        makePiStatus({ signIn: 'required', officialDisabled: true, hasUsableProvider: false }),
      ),
    ).toBe('needs_sign_in')

    // Even if native sign-in was signed-in, disabling official with zero usable providers blocks readiness.
    expect(
      resolveToolAgentStatus(
        makePiStatus({ signIn: 'signed-in', officialDisabled: true, hasUsableProvider: false }),
      ),
    ).toBe('needs_sign_in')

    // Official enabled + signed out + no usable provider -> still needs_sign_in.
    expect(resolveToolAgentStatus(makePiStatus({ signIn: 'required' }))).toBe('needs_sign_in')
  })

  it('marks Pi ready when native sign-in is required but a usable custom provider is bound', () => {
    expect(
      resolveToolAgentStatus(
        makePiStatus({ signIn: 'required', officialDisabled: false, hasUsableProvider: true }),
      ),
    ).toBe('ready')
  })

  it('never marks uninstalled, disabled, hidden, or failed agents ready even with a custom provider', () => {
    expect(
      resolveToolAgentStatus(
        makePiStatus({ state: 'not-installed', officialDisabled: true, hasUsableProvider: true }),
      ),
    ).toBe('not_installed')
    expect(
      resolveToolAgentStatus(
        makePiStatus({ disabled: true, officialDisabled: true, hasUsableProvider: true }),
      ),
    ).toBeNull()
    expect(
      resolveToolAgentStatus(
        makePiStatus({ hidden: true, officialDisabled: true, hasUsableProvider: true }),
      ),
    ).toBeNull()
    expect(
      resolveToolAgentStatus(
        makePiStatus({ state: 'failed', officialDisabled: true, hasUsableProvider: true }),
      ),
    ).toBe('failed')
  })
})

describe('mergeProviderToolOptions (#6793)', () => {
  it('exposes enabled custom provider models and efforts for Pi with officialDisabled and no cached native options', () => {
    const provider = makeProvider()
    const config: AgentProvidersConfig = {
      bindings: [{ providerId: provider.id }],
      officialDisabled: true,
    }

    const merged = mergeProviderToolOptions({
      agentId: 'pi',
      cached: null,
      config,
      providers: [provider],
      officialSignedOut: true,
    })
    expect(merged).not.toBeNull()

    const offer = offered(merged)
    const encoded = encodeProviderModelChoice(provider.id, 'MiniMax-M4')
    expect(offer.models).toEqual([
      {
        id: encoded,
        name: 'Custom Gateway · MiniMax-M4',
        efforts: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
      },
    ])
    expect(offer.efforts).toBeNull()
    expect(offer.serviceTiers).toBeNull()

    // Accepts both the canonical encoded model id and the unambiguous bare model id.
    const byEncoded = pickedValues(
      merged,
      {},
      { model: encoded, effort: 'high' },
      { id: 'pi', name: 'Pi' },
    )
    expect(byEncoded).toEqual({
      values: { model: encoded, thought_level: 'high' },
    })

    const byBare = pickedValues(
      merged,
      {},
      { model: 'MiniMax-M4', effort: 'medium' },
      { id: 'pi', name: 'Pi' },
    )
    expect(byBare).toEqual({
      values: { model: encoded, thought_level: 'medium' },
    })

    const remoteByBare = remotePickedValues(
      {
        id: 'pi',
        name: 'Pi',
        models: offer.models,
        efforts: offer.efforts,
        effortOptionId: 'thought_level',
      },
      { model: 'MiniMax-M4', effort: 'high' },
      'Windows Box',
    )
    expect(remoteByBare).toEqual({
      options: { model: encoded, thought_level: 'high' },
    })
  })

  it('hides cached official models and service tiers when officialDisabled is true', () => {
    const provider = makeProvider({
      id: 'prov-relay',
      name: 'Relay',
      endpoints: { responses: 'https://relay.example.com/v1' },
      models: [
        {
          id: 'MiniMax-M4',
          name: 'MiniMax-M4',
          contextWindow: 200_000,
          reasoning: false,
          price: null,
          enabled: true,
          source: 'custom',
        },
      ],
    })
    const cachedCodex: AgentOptions = {
      agentId: 'codex',
      config: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          value: 'gpt-5',
          choices: [{ value: 'gpt-5', name: 'GPT-5' }],
        },
        {
          id: 'reasoning_effort',
          name: 'Reasoning effort',
          category: 'thought_level',
          type: 'select',
          value: 'high',
          choices: [
            { value: 'low', name: 'Low' },
            { value: 'high', name: 'High' },
          ],
        },
        {
          id: 'service_tier',
          name: 'Service tier',
          category: 'model_config',
          type: 'select',
          value: 'standard',
          choices: [
            { value: 'standard', name: 'Standard' },
            { value: 'fast', name: 'Fast' },
          ],
        },
      ],
      levels: {
        'gpt-5': {
          id: 'reasoning_effort',
          name: 'Reasoning effort',
          category: 'thought_level',
          type: 'select',
          value: 'high',
          choices: [
            { value: 'low', name: 'Low' },
            { value: 'high', name: 'High' },
          ],
        },
      },
      remembered: { model: 'gpt-5', reasoning_effort: 'high' },
      observedAt: 100,
    }

    const merged = mergeProviderToolOptions({
      agentId: 'codex',
      cached: cachedCodex,
      config: { bindings: [{ providerId: provider.id }], officialDisabled: true },
      providers: [provider],
    })
    const offer = offered(merged)
    const encoded = encodeProviderModelChoice(provider.id, 'MiniMax-M4')
    expect(offer.models).toEqual([{ id: encoded, name: 'Relay · MiniMax-M4', efforts: [] }])
    expect(offer.serviceTiers).toBeNull()

    // Non-reasoning custom model rejects explicit effort.
    const invalidEffort = pickedValues(
      merged,
      {},
      { model: encoded, effort: 'high' },
      { id: 'codex', name: 'Codex' },
    )
    expect('error' in invalidEffort).toBe(true)

    // When officialDisabled is true and no provider is bound, zero official models leak.
    const empty = mergeProviderToolOptions({
      agentId: 'codex',
      cached: cachedCodex,
      config: { bindings: [], officialDisabled: true },
      providers: [provider],
    })
    expect(empty).toBeNull()
  })

  it('preserves native mode options (such as OpenCode build/plan) when officialDisabled is true', () => {
    const provider = makeProvider()
    const cachedOpenCode: AgentOptions = {
      agentId: 'opencode',
      config: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          value: 'openai/gpt-5',
          choices: [
            { value: 'openai/gpt-5', name: 'GPT-5' },
            { value: 'kettu_old/stale', name: 'Stale Injected' },
          ],
        },
        {
          id: 'mode',
          name: 'Mode',
          category: 'mode',
          type: 'select',
          value: 'build',
          choices: [
            { value: 'build', name: 'Build' },
            { value: 'plan', name: 'Plan' },
          ],
        },
      ],
      levels: {},
      remembered: { mode: 'plan', model: 'openai/gpt-5' },
      observedAt: 50,
    }

    const merged = mergeProviderToolOptions({
      agentId: 'opencode',
      cached: cachedOpenCode,
      config: { bindings: [{ providerId: provider.id }], officialDisabled: true },
      providers: [provider],
    })
    expect(merged?.config.find((o) => o.category === 'mode')).toEqual(cachedOpenCode.config[1])
    expect(merged?.remembered).toEqual({ mode: 'plan' })
    expect(offered(merged).models?.map((m) => m.id)).toEqual([
      encodeProviderModelChoice(provider.id, 'MiniMax-M4'),
    ])
  })

  it('unions official and custom provider models when official is enabled and signed in, skipping kettu_* duplicates', () => {
    const provider = makeProvider()
    const cachedPi: AgentOptions = {
      agentId: 'pi',
      config: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          value: 'anthropic/claude-sonnet',
          choices: [
            { value: 'anthropic/claude-sonnet', name: 'Claude Sonnet' },
            { value: 'kettu_prov_minimax/MiniMax-M4', name: 'Injected M4' },
          ],
        },
      ],
      levels: {},
      remembered: {},
      observedAt: 50,
    }

    const merged = mergeProviderToolOptions({
      agentId: 'pi',
      cached: cachedPi,
      config: { bindings: [{ providerId: provider.id }], officialDisabled: false },
      providers: [provider],
      officialSignedOut: false,
    })
    expect(offered(merged).models?.map((m) => m.id)).toEqual([
      'anthropic/claude-sonnet',
      encodeProviderModelChoice(provider.id, 'MiniMax-M4'),
    ])
  })

  it('rejects ambiguous bare model ids when two bound providers expose the same model id', () => {
    const provA = makeProvider({ id: 'prov-a', name: 'Gateway A' })
    const provB = makeProvider({ id: 'prov-b', name: 'Gateway B' })
    const merged = mergeProviderToolOptions({
      agentId: 'pi',
      cached: null,
      config: {
        bindings: [{ providerId: provA.id }, { providerId: provB.id }],
        officialDisabled: true,
      },
      providers: [provA, provB],
    })
    const ambiguous = pickedValues(merged, {}, { model: 'MiniMax-M4' }, { id: 'pi', name: 'Pi' })
    expect('error' in ambiguous).toBe(true)
    if ('error' in ambiguous) {
      expect(ambiguous.error).toContain(encodeProviderModelChoice('prov-a', 'MiniMax-M4'))
      expect(ambiguous.error).toContain(encodeProviderModelChoice('prov-b', 'MiniMax-M4'))
    }
  })

  it('filters leaked custom:kettu:* and group: "kettu" entries for Hermes even after unbinding, and exposes provider efforts (#8383)', () => {
    const geminiProvider = makeProvider({
      id: 'gemini',
      name: 'Google Gemini',
      endpoints: { chat: 'https://generativelanguage.googleapis.com/v1beta/openai' },
      models: [
        {
          id: 'gemini-4-hydrogen',
          name: 'Gemini 4 Hydrogen',
          contextWindow: 1_000_000,
          reasoning: true,
          price: null,
          enabled: true,
          source: 'preset',
        },
        {
          id: 'gemini-helium',
          name: 'Gemini Helium',
          contextWindow: 1_000_000,
          reasoning: true,
          reasoningLevels: ['low', 'high'],
          price: null,
          enabled: true,
          source: 'preset',
        },
      ],
    })
    const leakedEffort: ConfigOption = {
      id: 'reasoning_effort',
      name: 'Reasoning effort',
      category: 'thought_level',
      type: 'select',
      value: 'default',
      choices: [
        { value: 'default', name: 'default' },
        { value: 'low', name: 'low' },
        { value: 'high', name: 'high' },
      ],
    }
    const pollutedHermes: AgentOptions = {
      agentId: 'hermes',
      config: [
        {
          id: 'edit_approval_policy',
          name: 'Edits',
          category: 'mode',
          type: 'select',
          value: 'ask',
          choices: [{ value: 'ask', name: 'Ask' }],
        },
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          value: 'custom:kettu:gemini-4-hydrogen',
          choices: [
            { value: 'custom:kettu:gemini-4-hydrogen', name: 'kettu · gemini-4-hydrogen' },
            { value: 'custom:kettu:models/gemma-3', name: 'kettu · models/gemma-3' },
            { value: 'gemini-4-hydrogen', name: 'gemini-4-hydrogen', group: 'kettu' },
          ],
        },
        leakedEffort,
      ],
      levels: {
        'custom:kettu:gemini-4-hydrogen': leakedEffort,
      },
      noLevels: ['custom:kettu:models/gemma-3'],
      remembered: { edit_approval_policy: 'ask', model: 'custom:kettu:gemini-4-hydrogen' },
      observedAt: 100,
    }

    // 1. With Google Gemini bound, leaked custom:kettu:* / group: "kettu" entries are hidden and
    // provider models expose their reasoning_effort levels.
    const bound = mergeProviderToolOptions({
      agentId: 'hermes',
      cached: pollutedHermes,
      config: { bindings: [{ providerId: 'gemini' }], officialDisabled: false },
      providers: [geminiProvider],
    })
    const boundOffer = offered(bound)
    expect(boundOffer.models).toEqual([
      {
        id: encodeProviderModelChoice('gemini', 'gemini-4-hydrogen'),
        name: 'Google Gemini · Gemini 4 Hydrogen',
        efforts: ['default', 'low', 'high'],
      },
      {
        id: encodeProviderModelChoice('gemini', 'gemini-helium'),
        name: 'Google Gemini · Gemini Helium',
        efforts: ['low', 'high'],
      },
    ])

    // Clean cache (no polluted knownLevels) synthesizes Hermes default effort levels for reasoning: true.
    const cleanBound = mergeProviderToolOptions({
      agentId: 'hermes',
      cached: null,
      config: { bindings: [{ providerId: 'gemini' }], officialDisabled: true },
      providers: [geminiProvider],
    })
    expect(offered(cleanBound).models).toEqual([
      {
        id: encodeProviderModelChoice('gemini', 'gemini-4-hydrogen'),
        name: 'Google Gemini · Gemini 4 Hydrogen',
        efforts: ['low', 'medium', 'high'],
      },
      {
        id: encodeProviderModelChoice('gemini', 'gemini-helium'),
        name: 'Google Gemini · Gemini Helium',
        efforts: ['low', 'high'],
      },
    ])

    // 2. After unbinding Google Gemini (bindings: []), zero leaked custom:kettu:* or group: "kettu"
    // models remain exposed.
    const unbound = mergeProviderToolOptions({
      agentId: 'hermes',
      cached: pollutedHermes,
      config: { bindings: [], officialDisabled: false },
      providers: [geminiProvider],
    })
    expect(offered(unbound).models).toBeNull()
    expect(unbound?.config.map((o) => o.id)).toEqual(['edit_approval_policy'])
  })

  it('keeps the levels of a native model that shares its value with a leaked one (#8461)', () => {
    const native = { value: 'gpt-5', name: 'GPT-5', group: 'openai' }
    const effort: ConfigOption = {
      id: 'effort',
      name: 'Effort',
      category: 'thought_level',
      type: 'select',
      value: 'high',
      choices: [{ value: 'high', name: 'High' }],
    }
    const merged = mergeProviderToolOptions({
      agentId: 'hermes',
      cached: {
        agentId: 'hermes',
        config: [
          {
            id: 'model',
            name: 'Model',
            category: 'model',
            type: 'select',
            value: 'gpt-5',
            choices: [native, { value: 'gpt-5', name: 'gpt-5', group: 'kettu' }],
          },
        ],
        levels: { 'gpt-5': effort },
        remembered: {},
        observedAt: 100,
      },
      config: { bindings: [], officialDisabled: false },
      providers: [],
    })
    expect(merged?.config[0]?.choices).toEqual([native])
    expect(merged?.levels).toEqual({ 'gpt-5': effort })
  })

  it('exposes catalog thinking levels and thought_level option id for Antigravity custom provider models without leaking official cache (#8546)', () => {
    const relayProvider = makeProvider({
      id: 'prov-relay',
      name: 'Gemini Relay',
      endpoints: { gemini: 'https://relay.example.com/v1beta' },
      models: [
        {
          id: 'gemini-4-neon',
          name: 'Gemini 4 Neon',
          contextWindow: 1_000_000,
          reasoning: true,
          reasoningLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
          price: null,
          enabled: true,
          source: 'custom',
        },
        {
          id: 'gemini-4-carbon',
          name: 'Gemini 4 Carbon',
          contextWindow: 1_000_000,
          reasoning: true,
          price: null,
          enabled: true,
          source: 'custom',
        },
        {
          id: 'claude-opus-5-5',
          name: 'Claude Opus 5.5',
          contextWindow: 200_000,
          reasoning: true,
          price: null,
          enabled: true,
          source: 'custom',
        },
      ],
    })
    const cachedOfficialAgy: AgentOptions = {
      agentId: 'antigravity',
      config: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          value: 'claude-opus-5-5',
          choices: [{ value: 'claude-opus-5-5', name: 'Claude Opus 5.5' }],
        },
      ],
      levels: {
        'claude-opus-5-5': {
          id: 'thought_level',
          name: 'Thinking Level',
          category: 'thought_level',
          type: 'select',
          value: 'high',
          choices: [
            { value: 'low', name: 'Low' },
            { value: 'medium', name: 'Medium' },
            { value: 'high', name: 'High' },
            { value: 'max', name: 'Max' },
          ],
        },
      },
      remembered: {},
      observedAt: 100,
    }

    const merged = mergeProviderToolOptions({
      agentId: 'antigravity',
      cached: cachedOfficialAgy,
      config: { bindings: [{ providerId: relayProvider.id }], officialDisabled: false },
      providers: [relayProvider],
    })
    const neonEncoded = encodeProviderModelChoice(relayProvider.id, 'gemini-4-neon')
    const carbonEncoded = encodeProviderModelChoice(relayProvider.id, 'gemini-4-carbon')
    const claudeEncoded = encodeProviderModelChoice(relayProvider.id, 'claude-opus-5-5')
    expect(offered(merged).models).toEqual([
      {
        id: 'claude-opus-5-5',
        name: 'Claude Opus 5.5',
        efforts: ['low', 'medium', 'high', 'max'],
      },
      {
        id: neonEncoded,
        name: 'Gemini Relay · Gemini 4 Neon',
        efforts: ['low', 'medium', 'high', 'xhigh'],
      },
      {
        id: carbonEncoded,
        name: 'Gemini Relay · Gemini 4 Carbon',
        efforts: ['low', 'medium', 'high'],
      },
      {
        id: claudeEncoded,
        name: 'Gemini Relay · Claude Opus 5.5',
        efforts: [],
      },
    ])

    // Pure-provider Antigravity (no cached native options) still exposes thought_level option id
    // and resolves effort picks cleanly for both local and remote callers.
    const pureProvider = mergeProviderToolOptions({
      agentId: 'antigravity',
      cached: null,
      config: { bindings: [{ providerId: relayProvider.id }], officialDisabled: true },
      providers: [relayProvider],
      officialSignedOut: true,
    })
    expect(offeredEffortOptionId(pureProvider)).toBe('thought_level')
    expect(
      pickedValues(
        pureProvider,
        {},
        { model: 'gemini-4-neon', effort: 'xhigh' },
        { id: 'antigravity', name: 'Google Antigravity' },
      ),
    ).toEqual({
      values: { model: neonEncoded, thought_level: 'xhigh' },
    })
    expect(
      remotePickedValues(
        {
          id: 'antigravity',
          name: 'Google Antigravity',
          models: offered(pureProvider).models,
          efforts: offered(pureProvider).efforts,
          effortOptionId: offeredEffortOptionId(pureProvider) ?? undefined,
        },
        { model: 'gemini-4-neon', effort: 'xhigh' },
        'Remote Host',
      ),
    ).toEqual({
      options: { model: neonEncoded, thought_level: 'xhigh' },
    })
  })

  it('offers nothing of a provider whose models were all unticked (#6990)', () => {
    const base = makeProvider()
    const unticked = base.models.map((m) => ({ ...m, enabled: false }))
    const cleared = makeProvider({ models: unticked, modelsPicked: true })
    const untouched = makeProvider({ id: 'prov-new', name: 'New', models: unticked })
    const values = (config: AgentProvidersConfig, providers: ModelProvider[]) => {
      const option = mergeProviderToolOptions({
        agentId: 'pi',
        cached: null,
        config,
        providers,
        officialSignedOut: true,
      })?.config.find((o) => o.category === 'model')
      return option && { value: option.value, choices: option.choices?.map((c) => c.value) }
    }
    const binding = { providerId: cleared.id, mainModel: 'MiniMax-M4' }

    expect(values({ bindings: [binding], officialDisabled: true }, [cleared])).toBeUndefined()
    expect(hasUsableBoundProvider('pi', { bindings: [binding] }, [cleared])).toBe(false)

    // A new provider with nothing ticked yet still offers its models, and takes over the default.
    const newChoices = unticked.map((m) => encodeProviderModelChoice('prov-new', m.id))
    expect(
      values(
        {
          bindings: [binding, { providerId: 'prov-new' }],
          defaultSelection: { kind: 'provider', providerId: cleared.id, model: 'MiniMax-M4' },
        },
        [cleared, untouched],
      ),
    ).toEqual({ value: newChoices[0], choices: newChoices })
  })

  it("tells an agent the levels OpenCode listed for a provider's model, with its own models on or off", () => {
    const provider = makeProvider()
    const encoded = encodeProviderModelChoice(provider.id, 'MiniMax-M4')
    const level: ConfigOption = {
      id: 'effort',
      name: 'Effort',
      category: 'thought_level',
      type: 'select',
      value: 'default',
      choices: ['default', 'low', 'high'].map((value) => ({ value, name: value })),
    }
    for (const officialDisabled of [true, false]) {
      const levelsWith = (levels: Record<string, ConfigOption>) =>
        mergeProviderToolOptions({
          agentId: 'opencode',
          cached: { agentId: 'opencode', config: [], levels, remembered: {}, observedAt: 1 },
          config: { bindings: [{ providerId: provider.id }], officialDisabled },
          providers: [provider],
          officialSignedOut: false,
        })?.levels[encoded]?.choices?.map((choice) => choice.value)
      expect(levelsWith({ [encoded]: level })).toEqual(['default', 'low', 'high'])
      expect(levelsWith({})).toBeUndefined()
    }
  })
})
