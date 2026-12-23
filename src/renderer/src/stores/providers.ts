// 本机/远端主机的静态模型服务商库前端状态（仅管理服务商与预设，不含本地网关）。

import { useCallback, useMemo } from 'react'
import { create } from 'zustand'
import type { ProviderImportLink } from '@shared/provider-links'
import {
  applyProviderModelAdd,
  applyProviderPatchOptimistic,
} from '@shared/provider-mutation-queue'
import {
  presetIconSvgDataUrl,
  withProviderModels,
  type ModelProvider,
  type ProviderBalance,
  type ProviderCreateInput,
  type ProviderModel,
  type ProviderPresetsState,
  type ProviderRefreshModelsInput,
  type ProviderRefreshModelsResult,
  type ProviderSyncApplyInput,
  type ProviderSyncModelsResult,
  type ProviderTestInput,
  type ProviderTestResult,
  type ProviderUpdatePatch,
} from '@shared/providers'
import { errorMessage, host, hostAt, isWindowRevokedError } from '@renderer/lib/host'
import {
  attachProvidersStoreBridge,
  providerMutationHostKey,
  providerMutationQueue,
  syncHostModelProviderBalance,
  syncHostModelProviderRemoved,
} from './agent-providers'
import { useHostScope, type HostScope } from './host-scope'

export interface HostProvidersState {
  loaded: boolean
  loading: boolean
  error: string | null
  windowRevoked: boolean
  providers: ModelProvider[]
  presets: ProviderPresetsState | null
}

export const EMPTY_HOST_PROVIDERS: HostProvidersState = {
  loaded: false,
  loading: false,
  error: null,
  windowRevoked: false,
  providers: [],
  presets: null,
}

export interface PendingProviderImport {
  nonce: number
  draft: ProviderImportLink
}

interface ProvidersStore {
  byHost: Record<string, HostProvidersState>
  /** Normalized preset/icon keys mapped to isolated `data:image/svg+xml` URLs from signed manifests. */
  dynamicIcons: Record<string, string>
  /** Pending deep-link import targeting this computer's provider library. */
  pendingImport: PendingProviderImport | null
}

let nextImportNonce = 1

export const useProvidersStore = create<ProvidersStore>()(() => ({
  byHost: {},
  dynamicIcons: {},
  pendingImport: null,
}))

export function queuePendingProviderImport(draft: ProviderImportLink): void {
  const nonce = nextImportNonce++
  useProvidersStore.setState({ pendingImport: { nonce, draft } })
}

export function clearPendingProviderImport(nonce?: number): void {
  useProvidersStore.setState((s) => {
    if (!s.pendingImport) return s
    if (nonce !== undefined && s.pendingImport.nonce !== nonce) return s
    return { pendingImport: null }
  })
}

export function usePendingProviderImport(): PendingProviderImport | null {
  return useProvidersStore((s) => s.pendingImport)
}

function hostKey(hostId: string | null): string {
  return hostId ?? ''
}

function mergeDynamicIcons(
  prev: Record<string, string>,
  presetsState: ProviderPresetsState | null,
): Record<string, string> {
  if (!presetsState) return prev
  let next: Record<string, string> | null = null
  for (const preset of presetsState.presets) {
    if (!preset.iconSvg) continue
    const dataUrl = presetIconSvgDataUrl(preset.iconSvg)
    if (!dataUrl) continue
    for (const rawKey of [preset.icon, preset.id]) {
      const k = rawKey.trim().toLowerCase()
      if (!k || (next ?? prev)[k] === dataUrl) continue
      if (!next) next = { ...prev }
      next[k] = dataUrl
    }
  }
  return next ?? prev
}

function patchHost(
  hostId: string | null,
  updater: (prev: HostProvidersState) => HostProvidersState,
): void {
  const key = hostKey(hostId)
  useProvidersStore.setState((s) => {
    const prevEntry = s.byHost[key] ?? EMPTY_HOST_PROVIDERS
    const nextEntry = updater(prevEntry)
    const dynamicIcons =
      nextEntry.presets !== prevEntry.presets
        ? mergeDynamicIcons(s.dynamicIcons, nextEntry.presets)
        : s.dynamicIcons
    return {
      byHost: {
        ...s.byHost,
        [key]: nextEntry,
      },
      dynamicIcons,
    }
  })
}

function upsertProvider(list: readonly ModelProvider[], next: ModelProvider): ModelProvider[] {
  const idx = list.findIndex((item) => item.id === next.id)
  if (idx < 0) return [...list, next]
  const copy = [...list]
  copy[idx] = next
  return copy
}

attachProvidersStoreBridge({
  getProvider: (hostId, providerId) =>
    useProvidersStore
      .getState()
      .byHost[hostKey(hostId)]?.providers.find((item) => item.id === providerId),
  onProviderChange: (hostId, provider) => {
    patchHost(hostId, (prev) => ({
      ...prev,
      providers: upsertProvider(prev.providers, provider),
    }))
  },
})

export function providerName(providerId: string, hostId: string | null = null): string | null {
  const entry = useProvidersStore.getState().byHost[hostKey(hostId)]
  return entry?.providers.find((p) => p.id === providerId)?.name ?? null
}

const PRESETS_REFRESH_THROTTLE_MS = 5 * 60_000
const lastRemotePresetRefreshByHost = new Map<string, number>()

function maybeRefreshRemotePresetsInBackground(scope: Pick<HostScope, 'hostId' | 'request'>): void {
  const { hostId, request } = scope
  const key = hostKey(hostId)
  const now = Date.now()
  const last = lastRemotePresetRefreshByHost.get(key) ?? 0
  if (now - last < PRESETS_REFRESH_THROTTLE_MS) return
  lastRemotePresetRefreshByHost.set(key, now)
  void request('providers.presets', { refresh: true })
    .then((presets) => {
      patchHost(hostId, (prev) => {
        if (prev.presets && prev.presets.sequence >= presets.sequence) return prev
        return { ...prev, presets }
      })
    })
    .catch(() => {})
}

/** The newest read of each host's library, so an older one's late reply changes nothing. */
const latestReads = new Map<string, symbol>()

/** 加载指定主机作用域下的模型服务商列表与内置预设清单。 */
export async function loadHostProviders(
  scope: Pick<HostScope, 'hostId' | 'request'>,
): Promise<void> {
  const { hostId, request } = scope
  const mHostKey = providerMutationHostKey(hostId)
  const listToken = providerMutationQueue.beginHostRead(mHostKey, 'providers')
  const read = Symbol()
  latestReads.set(mHostKey, read)
  patchHost(hostId, (prev) => ({ ...prev, loading: true, error: null, windowRevoked: false }))
  const [providersRes, presetsRes] = await Promise.allSettled([
    request('providers.list', undefined),
    request('providers.presets', undefined),
  ])

  if (latestReads.get(mHostKey) !== read) return

  const firstError = [providersRes, presetsRes].find((r) => r.status === 'rejected') ?? null
  const errText =
    firstError && firstError.status === 'rejected' ? errorMessage(firstError.reason) : null
  const windowRevoked =
    firstError && firstError.status === 'rejected' ? isWindowRevokedError(firstError.reason) : false

  patchHost(hostId, (prev) => ({
    ...prev,
    loaded: true,
    loading: false,
    error: errText,
    windowRevoked,
    providers:
      providersRes.status === 'fulfilled'
        ? (providerMutationQueue.mergeHostReadList(
            mHostKey,
            listToken,
            prev.providers,
            providersRes.value,
            (p) => p.id,
          ) ?? prev.providers)
        : prev.providers,
    presets: presetsRes.status === 'fulfilled' ? presetsRes.value : prev.presets,
  }))

  maybeRefreshRemotePresetsInBackground(scope)
}

/** A connection to the host opened: a library shown before, or that failed to load, is read again. */
export function providersHostOpened(hostId: string): void {
  if (!useProvidersStore.getState().byHost[hostKey(hostId)]) return
  void loadHostProviders({ hostId, request: (method, params) => hostAt(hostId, method, params) })
}

export function receiveProvidersChanged(hostId: string | null): void {
  const current = useProvidersStore.getState().byHost[hostKey(hostId)]
  if (!current?.loaded) return
  const mHostKey = providerMutationHostKey(hostId)
  const listToken = providerMutationQueue.beginHostRead(mHostKey, 'providers')
  const listCall =
    hostId === null
      ? host('providers.list', undefined)
      : hostAt(hostId, 'providers.list', undefined)
  const presetsCall =
    hostId === null
      ? host('providers.presets', undefined)
      : hostAt(hostId, 'providers.presets', undefined)
  void Promise.allSettled([listCall, presetsCall]).then(([listRes, presetsRes]) => {
    patchHost(hostId, (prev) => ({
      ...prev,
      providers:
        listRes.status === 'fulfilled'
          ? (providerMutationQueue.mergeHostReadList(
              mHostKey,
              listToken,
              prev.providers,
              listRes.value,
              (p) => p.id,
            ) ?? prev.providers)
          : prev.providers,
      presets: presetsRes.status === 'fulfilled' ? presetsRes.value : prev.presets,
    }))
  })
}

export function useHostProviders(hostId: string | null): HostProvidersState {
  const key = hostKey(hostId)
  return useProvidersStore((s) => s.byHost[key] ?? EMPTY_HOST_PROVIDERS)
}

export interface ProvidersScopeActions {
  refresh(): Promise<void>
  test(input: ProviderTestInput): Promise<ProviderTestResult>
  createProvider(input: ProviderCreateInput): Promise<ModelProvider>
  updateProvider(providerId: string, patch: ProviderUpdatePatch): Promise<ModelProvider>
  updateProviderModels(
    providerId: string,
    transform: (models: readonly ProviderModel[]) => ProviderModel[],
    fallbackProvider?: ModelProvider,
  ): Promise<ModelProvider>
  /** Adds a model, and fails when the newest list has its id already. */
  addProviderModel(provider: ModelProvider, model: ProviderModel): Promise<ModelProvider>
  setKey(providerId: string, apiKey: string): Promise<ModelProvider>
  /** Uses the saved key with the provider's addresses as this client shows them. */
  confirmKey(provider: ModelProvider): Promise<ModelProvider>
  clearKey(providerId: string): Promise<ModelProvider>
  removeProvider(providerId: string): Promise<void>
  refreshBalance(providerId: string): Promise<ProviderBalance | null>
  syncModels(providerId: string): Promise<ProviderSyncModelsResult>
  applyModelSync(input: ProviderSyncApplyInput): Promise<ModelProvider>
  refreshModels(input?: ProviderRefreshModelsInput): Promise<ProviderRefreshModelsResult>
}

export function useProvidersActions(): ProvidersScopeActions {
  const { hostId, request } = useHostScope()

  const refresh = useCallback(() => loadHostProviders({ hostId, request }), [hostId, request])

  return useMemo<ProvidersScopeActions>(
    () => ({
      refresh,
      test: (input) => request('providers.test', input),
      createProvider: async (input) => {
        const created = await request('providers.create', input)
        const mHostKey = providerMutationHostKey(hostId)
        providerMutationQueue.recordHostListMutation(mHostKey)
        providerMutationQueue.recordConfirmed(mHostKey, created.id, created)
        return created
      },
      updateProvider: (providerId, patch) => {
        const mHostKey = providerMutationHostKey(hostId)
        const shouldProject =
          patch.models !== undefined ||
          patch.followPresetUpdates !== undefined ||
          patch.name !== undefined ||
          patch.disabled !== undefined ||
          patch.newModels !== undefined ||
          patch.turnedOn !== undefined
        return providerMutationQueue.enqueue(mHostKey, providerId, {
          ...(shouldProject
            ? { applyOptimistic: (base) => applyProviderPatchOptimistic(base, patch) }
            : {}),
          execute: () => request('providers.update', { providerId, patch }),
        })
      },
      updateProviderModels: (providerId, transform, fallbackProvider) => {
        const mHostKey = providerMutationHostKey(hostId)
        return providerMutationQueue.enqueue(mHostKey, providerId, {
          initialBaseline: fallbackProvider,
          applyOptimistic: (base) => withProviderModels(base, transform(base.models)),
          execute: (base) => {
            if (!base) {
              return Promise.reject(new Error(`Provider "${providerId}" was not found.`))
            }
            return request('providers.update', {
              providerId,
              patch: { models: transform(base.models) },
            })
          },
        })
      },
      addProviderModel: (provider, model) =>
        providerMutationQueue.enqueue(providerMutationHostKey(hostId), provider.id, {
          initialBaseline: provider,
          applyOptimistic: (base) =>
            withProviderModels(base, applyProviderModelAdd(base.models, model)),
          execute: (base = provider) => {
            // An older host replaces the model instead of refusing it.
            if (base.models.some((item) => item.id === model.id)) {
              return Promise.reject(new Error(`Model ID "${model.id}" is already in the list.`))
            }
            return request('providers.update', {
              providerId: provider.id,
              patch: {
                models: applyProviderModelAdd(base.models, model),
                addedModelIds: [model.id],
              },
            })
          },
        }),
      setKey: (providerId, apiKey) => {
        const mHostKey = providerMutationHostKey(hostId)
        return providerMutationQueue.enqueue(mHostKey, providerId, {
          execute: () => request('providers.setKey', { providerId, apiKey }),
        })
      },
      confirmKey: ({ id: providerId, endpoints }) => {
        const mHostKey = providerMutationHostKey(hostId)
        return providerMutationQueue.enqueue(mHostKey, providerId, {
          execute: () => request('providers.confirmKey', { providerId, endpoints }),
        })
      },
      clearKey: (providerId) => {
        const mHostKey = providerMutationHostKey(hostId)
        return providerMutationQueue.enqueue(mHostKey, providerId, {
          execute: () => request('providers.clearKey', { providerId }),
        })
      },
      removeProvider: async (providerId) => {
        await request('providers.remove', { providerId })
        const mHostKey = providerMutationHostKey(hostId)
        providerMutationQueue.recordHostItemRemoved(mHostKey, providerId)
        patchHost(hostId, (prev) => ({
          ...prev,
          providers: prev.providers.filter((item) => item.id !== providerId),
        }))
        syncHostModelProviderRemoved(hostId, providerId)
      },
      refreshBalance: async (providerId) => {
        const balance = await request('providers.refreshBalance', { providerId })
        patchHost(hostId, (prev) => ({
          ...prev,
          providers: prev.providers.map((item) =>
            item.id === providerId ? { ...item, balance } : item,
          ),
        }))
        syncHostModelProviderBalance(hostId, providerId, balance)
        return balance
      },
      syncModels: (providerId) => request('providers.syncModels', { providerId }),
      applyModelSync: (input) => {
        const mHostKey = providerMutationHostKey(hostId)
        return providerMutationQueue.enqueue(mHostKey, input.providerId, {
          execute: () => request('providers.applyModelSync', input),
        })
      },
      refreshModels: async (input) => {
        const result = await request('providers.refreshModels', input)
        if (result.updatedIds.length > 0) {
          const mHostKey = providerMutationHostKey(hostId)
          const listToken = providerMutationQueue.beginHostRead(mHostKey, 'providers')
          const providers = await request('providers.list', undefined).catch(() => null)
          if (providers) {
            patchHost(hostId, (prev) => {
              const merged = providerMutationQueue.mergeHostReadList(
                mHostKey,
                listToken,
                prev.providers,
                providers,
                (p) => p.id,
              )
              return merged ? { ...prev, providers: merged, loaded: true } : prev
            })
          }
        }
        return result
      },
    }),
    [hostId, request, refresh],
  )
}
