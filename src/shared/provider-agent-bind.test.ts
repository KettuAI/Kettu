import { describe, expect, it, vi } from 'vitest'
import type { AgentProviderBinding, AgentProvidersConfig } from './agent-providers'
import enSettings from './locales/en/settings.json'
import zhSettings from './locales/zh-CN/settings.json'
import {
  ProviderBindError,
  buildAgentProviderSelections,
  createAndBindAgentProvider,
  isProviderBindError,
  providerBindErrorMessageKey,
  type AgentProviderSelectionInput,
  type CreateAndBindAgentProviderDeps,
} from './provider-agent-bind'
import type { ModelProvider, ProviderCreateInput } from './providers'

function makeProvider(overrides: Partial<ModelProvider> = {}): ModelProvider {
  return {
    id: 'prov_new',
    name: 'My Gateway',
    icon: 'custom',
    kind: 'custom',
    presetId: null,
    followPresetUpdates: false,
    isLocal: false,
    endpoints: { chat: 'https://api.example.com/v1' },
    authKind: 'bearer',
    headers: {},
    key: { set: true, last4: '1234' },
    currency: null,
    balanceSpec: null,
    balance: null,
    budget: null,
    status: { state: 'connected', checkedAt: 1_700_000_000_000, latencyMs: 42, error: null },
    models: [],
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  }
}

function makeCreateInput(): ProviderCreateInput {
  return {
    name: 'My Gateway',
    icon: 'custom',
    endpoints: { chat: 'https://api.example.com/v1' },
    authKind: 'bearer',
    apiKey: 'sk-test-1234',
    models: [],
  }
}

function makeDeps(
  overrides: Partial<CreateAndBindAgentProviderDeps> = {},
): CreateAndBindAgentProviderDeps {
  const provider = makeProvider()
  return {
    createProvider: vi.fn(async () => provider),
    reloadProviders: vi.fn(async () => {}),
    getBindings: vi.fn(() => []),
    setSelected: vi.fn(async (selections: AgentProviderSelectionInput[]) => ({
      bindings: selections.map((s) => ({
        providerId: s.providerId,
        ...(s.mainModel ? { mainModel: s.mainModel } : {}),
        ...(s.fastModel !== undefined ? { fastModel: s.fastModel } : {}),
        ...(s.subagentModel !== undefined ? { subagentModel: s.subagentModel } : {}),
        ...(s.contextWindow !== undefined ? { contextWindow: s.contextWindow } : {}),
        ...(s.convert !== undefined ? { convert: s.convert } : {}),
      })),
    })),
    applyAgentConfig: vi.fn(),
    ensureBridge: vi.fn(),
    disableOfficial: vi.fn(async () => ({
      bindings: [{ providerId: provider.id }],
      officialDisabled: true,
    })),
    reloadAgentConfig: vi.fn(async () => {}),
    ...overrides,
  }
}

describe('buildAgentProviderSelections', () => {
  it('preserves existing binding options and appends the new provider', () => {
    const existing: AgentProviderBinding[] = [
      {
        providerId: 'prov_a',
        mainModel: 'gpt-5',
        fastModel: 'gpt-5-mini',
        subagentModel: null,
        contextWindow: 128_000,
        convert: false,
      },
    ]

    expect(buildAgentProviderSelections(existing, 'prov_new')).toEqual([
      {
        providerId: 'prov_a',
        mainModel: 'gpt-5',
        fastModel: 'gpt-5-mini',
        subagentModel: null,
        contextWindow: 128_000,
        convert: false,
      },
      { providerId: 'prov_new' },
    ])
  })

  it('deduplicates when the target provider is already present in bindings', () => {
    const existing: AgentProviderBinding[] = [
      { providerId: 'prov_a' },
      { providerId: 'prov_new', convert: true },
    ]

    expect(buildAgentProviderSelections(existing, 'prov_new')).toEqual([
      {
        providerId: 'prov_a',
        fastModel: null,
        subagentModel: null,
        contextWindow: null,
      },
      {
        providerId: 'prov_new',
        fastModel: null,
        subagentModel: null,
        contextWindow: null,
        convert: true,
      },
    ])
  })
})

describe('createAndBindAgentProvider', () => {
  it('creates, binds, and optionally disables official provider on the happy path', async () => {
    const created = makeProvider({ id: 'prov_1', name: 'Gateway One' })
    const deps = makeDeps({
      createProvider: vi.fn(async () => created),
      getBindings: vi.fn(() => [{ providerId: 'prov_existing' }]),
    })

    const result = await createAndBindAgentProvider(deps, {
      input: makeCreateInput(),
      disableOfficial: true,
    })

    expect(result).toBe(created)
    expect(deps.createProvider).toHaveBeenCalledTimes(1)
    expect(deps.reloadProviders).toHaveBeenCalledTimes(1)
    expect(deps.setSelected).toHaveBeenCalledWith([
      {
        providerId: 'prov_existing',
        fastModel: null,
        subagentModel: null,
        contextWindow: null,
      },
      { providerId: 'prov_1' },
    ])
    expect(deps.applyAgentConfig).toHaveBeenCalledTimes(1)
    expect(deps.ensureBridge).toHaveBeenCalledWith(
      created,
      expect.objectContaining({ bindings: expect.any(Array) }),
    )
    expect(deps.disableOfficial).toHaveBeenCalledTimes(1)
    expect(deps.reloadAgentConfig).not.toHaveBeenCalled()
  })

  it('rethrows the raw error when global provider creation itself fails', async () => {
    const createErr = new Error('Duplicate name')
    const deps = makeDeps({
      createProvider: vi.fn(async () => {
        throw createErr
      }),
    })

    let caught: unknown
    try {
      await createAndBindAgentProvider(deps, { input: makeCreateInput() })
    } catch (e) {
      caught = e
    }

    expect(caught).toBe(createErr)
    expect(isProviderBindError(caught)).toBe(false)
    expect(deps.reloadProviders).not.toHaveBeenCalled()
    expect(deps.setSelected).not.toHaveBeenCalled()
    expect(deps.reloadAgentConfig).not.toHaveBeenCalled()
  })

  it('throws ProviderBindError with phase=bind and reloads agent config when setSelected fails', async () => {
    const created = makeProvider({ id: 'prov_bind_fail', name: 'Gateway Fail' })
    const rpcErr = new Error('Host disconnected')
    const deps = makeDeps({
      createProvider: vi.fn(async () => created),
      setSelected: vi.fn(async () => {
        throw rpcErr
      }),
    })

    let caught: unknown
    try {
      await createAndBindAgentProvider(deps, {
        input: makeCreateInput(),
        disableOfficial: true,
      })
    } catch (e) {
      caught = e
    }

    expect(caught).toBeInstanceOf(ProviderBindError)
    expect(isProviderBindError(caught)).toBe(true)
    if (isProviderBindError(caught)) {
      expect(caught.phase).toBe('bind')
      expect(caught.bound).toBe(false)
      expect(caught.provider).toBe(created)
      expect(caught.cause).toBe(rpcErr)
    }
    expect(deps.reloadProviders).toHaveBeenCalledTimes(1)
    expect(deps.reloadAgentConfig).toHaveBeenCalledTimes(1)
    expect(deps.applyAgentConfig).not.toHaveBeenCalled()
    expect(deps.disableOfficial).not.toHaveBeenCalled()
  })

  it('retries binding without creating a duplicate global provider', async () => {
    const created = makeProvider({ id: 'prov_retry', name: 'Gateway Retry' })
    const setSelected = vi
      .fn<CreateAndBindAgentProviderDeps['setSelected']>()
      .mockRejectedValueOnce(new Error('Host disconnected'))
      .mockResolvedValueOnce({ bindings: [{ providerId: created.id }] })
    const deps = makeDeps({
      createProvider: vi.fn(async () => created),
      setSelected,
    })

    let firstError: unknown
    try {
      await createAndBindAgentProvider(deps, { input: makeCreateInput(), disableOfficial: true })
    } catch (e) {
      firstError = e
    }
    expect(isProviderBindError(firstError)).toBe(true)
    if (!isProviderBindError(firstError)) return

    const result = await createAndBindAgentProvider(deps, {
      input: makeCreateInput(),
      disableOfficial: true,
      createdProvider: { provider: firstError.provider, bound: firstError.bound },
    })

    expect(result).toBe(created)
    expect(deps.createProvider).toHaveBeenCalledTimes(1)
    expect(deps.reloadProviders).toHaveBeenCalledTimes(1)
    expect(setSelected).toHaveBeenCalledTimes(2)
    expect(deps.applyAgentConfig).toHaveBeenCalledTimes(1)
    expect(deps.disableOfficial).toHaveBeenCalledTimes(1)
  })

  it('throws ProviderBindError with phase=disable_official when disabling official fails and skips re-binding on retry', async () => {
    const created = makeProvider({ id: 'prov_off_fail', name: 'Gateway Off' })
    const boundCfg: AgentProvidersConfig = { bindings: [{ providerId: created.id }] }
    const disableErr = new Error('RPC timeout')
    const disableOfficial = vi
      .fn<CreateAndBindAgentProviderDeps['disableOfficial']>()
      .mockRejectedValueOnce(disableErr)
      .mockResolvedValueOnce({ ...boundCfg, officialDisabled: true })

    const deps = makeDeps({
      createProvider: vi.fn(async () => created),
      setSelected: vi.fn(async () => boundCfg),
      disableOfficial,
    })

    let firstError: unknown
    try {
      await createAndBindAgentProvider(deps, { input: makeCreateInput(), disableOfficial: true })
    } catch (e) {
      firstError = e
    }

    expect(isProviderBindError(firstError)).toBe(true)
    if (!isProviderBindError(firstError)) return
    expect(firstError.phase).toBe('disable_official')
    expect(firstError.bound).toBe(true)
    expect(firstError.provider).toBe(created)
    expect(firstError.cause).toBe(disableErr)
    expect(deps.applyAgentConfig).toHaveBeenCalledWith(boundCfg)
    expect(deps.reloadAgentConfig).toHaveBeenCalledTimes(1)

    const result = await createAndBindAgentProvider(deps, {
      input: makeCreateInput(),
      disableOfficial: true,
      createdProvider: { provider: firstError.provider, bound: firstError.bound },
    })

    expect(result).toBe(created)
    expect(deps.createProvider).toHaveBeenCalledTimes(1)
    expect(deps.setSelected).toHaveBeenCalledTimes(1)
    expect(disableOfficial).toHaveBeenCalledTimes(2)
  })

  it('completes cleanly when retrying after disableOfficial failure with disableOfficial unchecked', async () => {
    const created = makeProvider({ id: 'prov_done' })
    const deps = makeDeps()

    const result = await createAndBindAgentProvider(deps, {
      input: makeCreateInput(),
      disableOfficial: false,
      createdProvider: { provider: created, bound: true },
    })

    expect(result).toBe(created)
    expect(deps.createProvider).not.toHaveBeenCalled()
    expect(deps.setSelected).not.toHaveBeenCalled()
    expect(deps.disableOfficial).not.toHaveBeenCalled()
  })

  it('preserves the original bind error even if reloadAgentConfig also fails while offline', async () => {
    const created = makeProvider({ id: 'prov_offline' })
    const bindErr = new Error('Host offline')
    const deps = makeDeps({
      createProvider: vi.fn(async () => created),
      reloadProviders: vi.fn(async () => {
        throw new Error('Reload providers failed')
      }),
      setSelected: vi.fn(async () => {
        throw bindErr
      }),
      reloadAgentConfig: vi.fn(async () => {
        throw new Error('Reload agent config failed')
      }),
    })

    let caught: unknown
    try {
      await createAndBindAgentProvider(deps, { input: makeCreateInput() })
    } catch (e) {
      caught = e
    }

    expect(isProviderBindError(caught)).toBe(true)
    if (isProviderBindError(caught)) {
      expect(caught.phase).toBe('bind')
      expect(caught.cause).toBe(bindErr)
      expect(caught.provider).toBe(created)
    }
  })
})

describe('providerBindErrorMessageKey and locale copy', () => {
  it('maps bind and disable-official failure phases to the expected translation keys', () => {
    expect(providerBindErrorMessageKey('bind', false)).toBe('providers.add.bindFailed')
    expect(providerBindErrorMessageKey('bind', true)).toBe('providers.add.bindFailed')
    expect(providerBindErrorMessageKey('disable_official', false)).toBe(
      'providers.add.disableOfficialFailed',
    )
    expect(providerBindErrorMessageKey('disable_official', true)).toBe(
      'providers.add.disableNativeFailed',
    )
  })

  it('defines retry and bind-failure copy in both en and zh-CN settings locales', () => {
    for (const locale of [enSettings, zhSettings]) {
      expect(locale.providers.add.retryBind).toBeTruthy()
      expect(locale.providers.add.bindFailed).toContain('{{provider}}')
      expect(locale.providers.add.bindFailed).toContain('{{agent}}')
      expect(locale.providers.add.bindFailed).toContain('{{error}}')
      expect(locale.providers.add.disableOfficialFailed).toContain('{{provider}}')
      expect(locale.providers.add.disableOfficialFailed).toContain('{{agent}}')
      expect(locale.providers.add.disableOfficialFailed).toContain('{{error}}')
      expect(locale.providers.add.disableNativeFailed).toContain('{{provider}}')
      expect(locale.providers.add.disableNativeFailed).toContain('{{agent}}')
      expect(locale.providers.add.disableNativeFailed).toContain('{{error}}')
    }
  })
})
