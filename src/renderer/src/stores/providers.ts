import { useCallback, useMemo } from 'react'
import { create } from 'zustand'
import type {
  GatewayKeyCreateInput,
  GatewayKeyCreateResult,
  GatewayKeyInfo,
  GatewayKeyUpdatePatch,
  GatewayRequestRecord,
  GatewayStatus,
} from '@shared/gateway'
import type {
  ModelProvider,
  ProviderBalance,
  ProviderCreateInput,
  ProviderPresetsState,
  ProviderSyncApplyInput,
  ProviderSyncModelsResult,
  ProviderTestInput,
  ProviderTestResult,
  ProviderUpdatePatch,
} from '@shared/providers'
import { errorMessage, host, hostAt } from '@renderer/lib/host'
import { useHostScope, type HostScope } from './host-scope'

export interface HostProvidersState {
  loaded: boolean
  loading: boolean
  error: string | null
  providers: ModelProvider[]
  presets: ProviderPresetsState | null
  gateway: GatewayStatus | null
  keys: GatewayKeyInfo[]
  todayDayKey: string
  todayRequests: number
  todayErrors: number
}

function localDayStart(at = Date.now()): number {
  const d = new Date(at)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
}

function nextLocalDayStart(dayStart: number): number {
  const d = new Date(dayStart)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime()
}

function localDayKey(at = Date.now()): string {
  const d = new Date(at)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

export const EMPTY_HOST_PROVIDERS: HostProvidersState = {
  loaded: false,
  loading: false,
  error: null,
  providers: [],
  presets: null,
  gateway: null,
  keys: [],
  todayDayKey: '',
  todayRequests: 0,
  todayErrors: 0,
}

interface ProvidersStore {
  byHost: Record<string, HostProvidersState>
}

export const useProvidersStore = create<ProvidersStore>()(() => ({
  byHost: {},
}))

function hostKey(hostId: string | null): string {
  return hostId ?? ''
}

function patchHost(
  hostId: string | null,
  updater: (prev: HostProvidersState) => HostProvidersState,
): void {
  const key = hostKey(hostId)
  useProvidersStore.setState((s) => ({
    byHost: {
      ...s.byHost,
      [key]: updater(s.byHost[key] ?? EMPTY_HOST_PROVIDERS),
    },
  }))
}

function upsertProvider(list: readonly ModelProvider[], next: ModelProvider): ModelProvider[] {
  const idx = list.findIndex((item) => item.id === next.id)
  if (idx < 0) return [...list, next]
  const copy = [...list]
  copy[idx] = next
  return copy
}

function upsertKey(list: readonly GatewayKeyInfo[], next: GatewayKeyInfo): GatewayKeyInfo[] {
  const idx = list.findIndex((item) => item.id === next.id)
  if (idx < 0) return [...list, next]
  const copy = [...list]
  copy[idx] = next
  return copy
}

export function providerName(providerId: string, hostId: string | null = null): string | null {
  const entry = useProvidersStore.getState().byHost[hostKey(hostId)]
  return entry?.providers.find((p) => p.id === providerId)?.name ?? null
}

/** Loads providers, presets, gateway status, and gateway keys for a host scope. */
export async function loadHostProviders(
  scope: Pick<HostScope, 'hostId' | 'request'>,
): Promise<void> {
  const { hostId, request } = scope
  patchHost(hostId, (prev) => ({ ...prev, loading: true, error: null }))
  const now = Date.now()
  const todayStart = localDayStart(now)
  const tomorrowStart = nextLocalDayStart(todayStart)
  const todayKey = localDayKey(now)
  const [providersRes, presetsRes, gatewayRes, keysRes, usageRes] = await Promise.allSettled([
    request('providers.list', undefined),
    request('providers.presets', undefined),
    request('gateway.status', undefined),
    request('gateway.listKeys', undefined),
    request('usage.gatewaySummary', {
      dayStarts: [todayStart, tomorrowStart],
      from: todayStart,
      to: tomorrowStart,
    }),
  ])

  const firstError =
    [providersRes, presetsRes, gatewayRes, keysRes].find((r) => r.status === 'rejected') ?? null
  const errText =
    firstError && firstError.status === 'rejected' ? errorMessage(firstError.reason) : null
  const todaySummary = usageRes.status === 'fulfilled' ? usageRes.value : null

  patchHost(hostId, (prev) => ({
    ...prev,
    loaded: true,
    loading: false,
    error: errText,
    providers: providersRes.status === 'fulfilled' ? providersRes.value : prev.providers,
    presets: presetsRes.status === 'fulfilled' ? presetsRes.value : prev.presets,
    gateway: gatewayRes.status === 'fulfilled' ? gatewayRes.value : prev.gateway,
    keys: keysRes.status === 'fulfilled' ? keysRes.value : prev.keys,
    todayDayKey: todaySummary ? todayKey : prev.todayDayKey,
    todayRequests: todaySummary ? todaySummary.totals.requests : prev.todayRequests,
    todayErrors: todaySummary ? todaySummary.totals.errors : prev.todayErrors,
  }))
}

export function receiveGatewayStatus(hostId: string | null, status: GatewayStatus): void {
  patchHost(hostId, (prev) => ({ ...prev, gateway: status }))
}

export function receiveProvidersChanged(hostId: string | null): void {
  const current = useProvidersStore.getState().byHost[hostKey(hostId)]
  if (!current?.loaded) return
  const call =
    hostId === null
      ? host('providers.list', undefined)
      : hostAt(hostId, 'providers.list', undefined)
  void call
    .then((providers) => patchHost(hostId, (prev) => ({ ...prev, providers })))
    .catch(() => {})
}

export function receiveGatewayKeysChanged(hostId: string | null): void {
  const current = useProvidersStore.getState().byHost[hostKey(hostId)]
  if (!current?.loaded) return
  const call =
    hostId === null
      ? host('gateway.listKeys', undefined)
      : hostAt(hostId, 'gateway.listKeys', undefined)
  void call.then((keys) => patchHost(hostId, (prev) => ({ ...prev, keys }))).catch(() => {})
}

export function receiveGatewayRequestEnd(
  hostId: string | null,
  record: GatewayRequestRecord,
): void {
  const today = localDayKey()
  if (localDayKey(record.start) !== today) return
  const failed = record.error_kind !== null || record.status === 0 || record.status >= 400
  patchHost(hostId, (prev) => {
    const sameDay = prev.todayDayKey === today
    return {
      ...prev,
      todayDayKey: today,
      todayRequests: (sameDay ? prev.todayRequests : 0) + 1,
      todayErrors: (sameDay ? prev.todayErrors : 0) + (failed ? 1 : 0),
    }
  })
}

export function useHostProviders(hostId: string | null): HostProvidersState {
  const key = hostKey(hostId)
  return useProvidersStore((s) => s.byHost[key] ?? EMPTY_HOST_PROVIDERS)
}

export interface ProvidersScopeActions {
  refresh(): Promise<void>
  retryGateway(): Promise<GatewayStatus>
  createKey(input: GatewayKeyCreateInput): Promise<GatewayKeyCreateResult>
  updateKey(patch: GatewayKeyUpdatePatch): Promise<GatewayKeyInfo>
  revokeKey(keyId: string): Promise<void>
  test(input: ProviderTestInput): Promise<ProviderTestResult>
  createProvider(input: ProviderCreateInput): Promise<ModelProvider>
  updateProvider(providerId: string, patch: ProviderUpdatePatch): Promise<ModelProvider>
  setKey(providerId: string, apiKey: string): Promise<ModelProvider>
  clearKey(providerId: string): Promise<ModelProvider>
  removeProvider(providerId: string): Promise<void>
  refreshBalance(providerId: string): Promise<ProviderBalance | null>
  syncModels(providerId: string): Promise<ProviderSyncModelsResult>
  applyModelSync(input: ProviderSyncApplyInput): Promise<ModelProvider>
}

export function useProvidersActions(): ProvidersScopeActions {
  const { hostId, request } = useHostScope()

  const refresh = useCallback(() => loadHostProviders({ hostId, request }), [hostId, request])

  return useMemo<ProvidersScopeActions>(
    () => ({
      refresh,
      retryGateway: async () => {
        const status = await request('gateway.retry', undefined)
        patchHost(hostId, (prev) => ({ ...prev, gateway: status }))
        return status
      },
      createKey: async (input) => {
        const result = await request('gateway.createKey', input)
        patchHost(hostId, (prev) => ({ ...prev, keys: upsertKey(prev.keys, result.key) }))
        return result
      },
      updateKey: async (patch) => {
        const updated = await request('gateway.updateKey', patch)
        patchHost(hostId, (prev) => ({ ...prev, keys: upsertKey(prev.keys, updated) }))
        return updated
      },
      revokeKey: async (keyId) => {
        await request('gateway.revokeKey', { keyId })
        patchHost(hostId, (prev) => ({
          ...prev,
          keys: prev.keys.filter((item) => item.id !== keyId),
        }))
      },
      test: (input) => request('providers.test', input),
      createProvider: async (input) => {
        const created = await request('providers.create', input)
        patchHost(hostId, (prev) => ({
          ...prev,
          providers: upsertProvider(prev.providers, created),
        }))
        return created
      },
      updateProvider: async (providerId, patch) => {
        const updated = await request('providers.update', { providerId, patch })
        patchHost(hostId, (prev) => ({
          ...prev,
          providers: upsertProvider(prev.providers, updated),
        }))
        return updated
      },
      setKey: async (providerId, apiKey) => {
        const updated = await request('providers.setKey', { providerId, apiKey })
        patchHost(hostId, (prev) => ({
          ...prev,
          providers: upsertProvider(prev.providers, updated),
        }))
        return updated
      },
      clearKey: async (providerId) => {
        const updated = await request('providers.clearKey', { providerId })
        patchHost(hostId, (prev) => ({
          ...prev,
          providers: upsertProvider(prev.providers, updated),
        }))
        return updated
      },
      removeProvider: async (providerId) => {
        await request('providers.remove', { providerId })
        patchHost(hostId, (prev) => ({
          ...prev,
          providers: prev.providers.filter((item) => item.id !== providerId),
        }))
      },
      refreshBalance: async (providerId) => {
        const balance = await request('providers.refreshBalance', { providerId })
        patchHost(hostId, (prev) => ({
          ...prev,
          providers: prev.providers.map((item) =>
            item.id === providerId ? { ...item, balance } : item,
          ),
        }))
        return balance
      },
      syncModels: (providerId) => request('providers.syncModels', { providerId }),
      applyModelSync: async (input) => {
        const updated = await request('providers.applyModelSync', input)
        patchHost(hostId, (prev) => ({
          ...prev,
          providers: upsertProvider(prev.providers, updated),
        }))
        return updated
      },
    }),
    [hostId, request, refresh],
  )
}
