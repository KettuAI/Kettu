import { useEffect } from 'react'
import { create } from 'zustand'
import type { HostEvent } from '@shared/agent-host'
import type { AgentProvidersConfig, ServedModelRouteNotice } from '@shared/agent-providers'
import type { GatewayStatus } from '@shared/gateway'
import type { ModelProvider } from '@shared/providers'
import { SETTINGS_SECTIONS } from '@shared/settings-catalog'
import type { AgentId } from '@shared/thread'
import { hostAt } from '@renderer/lib/host'
import { openProviderSettings, openSettings } from './view'

export interface HostProviderState {
  providers: ModelProvider[]
  gateway: GatewayStatus | null
  configs: Partial<Record<AgentId, AgentProvidersConfig>>
  loaded: boolean
  loading: boolean
}

const EMPTY_CONFIG: AgentProvidersConfig = { bindings: [] }

const EMPTY_HOST_STATE: HostProviderState = {
  providers: [],
  gateway: null,
  configs: {},
  loaded: false,
  loading: false,
}

function hostKey(hostId: string | null): string {
  return hostId ?? '__local__'
}

interface AgentProvidersStore {
  byHost: Record<string, HostProviderState>
  /** Latest per-session served-model routing change notice until dismissed. */
  routes: Record<string, ServedModelRouteNotice>
}

export const useAgentProvidersStore = create<AgentProvidersStore>()(() => ({
  byHost: {},
  routes: {},
}))

function updateHostState(
  hostId: string | null,
  updater: (prev: HostProviderState) => HostProviderState,
): void {
  const key = hostKey(hostId)
  useAgentProvidersStore.setState((state) => ({
    byHost: {
      ...state.byHost,
      [key]: updater(state.byHost[key] ?? EMPTY_HOST_STATE),
    },
  }))
}

/** Loads providers, gateway status and all per-agent bindings for a host. */
export async function loadHostModelProviders(hostId: string | null): Promise<void> {
  const key = hostKey(hostId)
  if (useAgentProvidersStore.getState().byHost[key]?.loading) return
  updateHostState(hostId, (prev) => ({ ...prev, loading: true }))
  try {
    const [providersRes, gatewayRes, configsRes] = await Promise.allSettled([
      hostAt(hostId, 'providers.list', undefined),
      hostAt(hostId, 'gateway.status', undefined),
      hostAt(hostId, 'agentProviders.listAll', undefined),
    ])
    updateHostState(hostId, (prev) => ({
      providers: providersRes.status === 'fulfilled' ? providersRes.value : prev.providers,
      gateway: gatewayRes.status === 'fulfilled' ? gatewayRes.value : prev.gateway,
      configs: configsRes.status === 'fulfilled' ? configsRes.value : prev.configs,
      loaded: true,
      loading: false,
    }))
  } catch {
    updateHostState(hostId, (prev) => ({ ...prev, loaded: true, loading: false }))
  }
}

export function ensureHostModelProviders(hostId: string | null): void {
  const current = useAgentProvidersStore.getState().byHost[hostKey(hostId)]
  if (!current || (!current.loaded && !current.loading)) {
    void loadHostModelProviders(hostId)
  }
}

export async function reloadHostProvidersList(hostId: string | null): Promise<void> {
  try {
    const providers = await hostAt(hostId, 'providers.list', undefined)
    updateHostState(hostId, (prev) => ({ ...prev, providers, loaded: true }))
  } catch {
    // Older remote hosts may not expose provider APIs.
  }
}

export async function reloadAgentProviderConfig(
  hostId: string | null,
  agentId: AgentId,
): Promise<void> {
  try {
    const config = await hostAt(hostId, 'agentProviders.get', { agentId })
    setAgentProviderConfig(hostId, agentId, config)
  } catch {
    // Ignore transient failures; the next load reconciles.
  }
}

export function setAgentProviderConfig(
  hostId: string | null,
  agentId: AgentId,
  config: AgentProvidersConfig,
): void {
  updateHostState(hostId, (prev) => ({
    ...prev,
    configs: { ...prev.configs, [agentId]: config },
    loaded: true,
  }))
}

export function dismissSessionRouteNotice(sessionId: string): void {
  useAgentProvidersStore.setState((state) => {
    if (!(sessionId in state.routes)) return state
    const next = { ...state.routes }
    delete next[sessionId]
    return { routes: next }
  })
}

export function receiveAgentProviderHostEvent(hostId: string | null, event: HostEvent): void {
  switch (event.type) {
    case 'providers.changed':
      if (hostId === null || useAgentProvidersStore.getState().byHost[hostKey(hostId)]?.loaded) {
        void reloadHostProvidersList(hostId)
      }
      break
    case 'gateway.status':
      updateHostState(hostId, (prev) => ({ ...prev, gateway: event.status }))
      break
    case 'agentProviders.changed':
      if (hostId === null || useAgentProvidersStore.getState().byHost[hostKey(hostId)]?.loaded) {
        void reloadAgentProviderConfig(hostId, event.agentId)
      }
      break
    case 'sessions.providerRoute':
      useAgentProvidersStore.setState((state) => ({
        routes: { ...state.routes, [event.sessionId]: event.route },
      }))
      break
  }
}

export function useHostModelProviders(hostId: string | null): HostProviderState {
  const key = hostKey(hostId)
  const slice = useAgentProvidersStore((s) => s.byHost[key] ?? EMPTY_HOST_STATE)
  useEffect(() => {
    ensureHostModelProviders(hostId)
  }, [hostId])
  return slice
}

export function useAgentProviderConfig(
  hostId: string | null,
  agentId: AgentId | null,
): HostProviderState & { config: AgentProvidersConfig } {
  const slice = useHostModelProviders(hostId)
  const config = agentId ? (slice.configs[agentId] ?? EMPTY_CONFIG) : EMPTY_CONFIG
  return { ...slice, config }
}

export function useSessionRouteNotice(sessionId: string | null): ServedModelRouteNotice | null {
  return useAgentProvidersStore((s) => (sessionId ? (s.routes[sessionId] ?? null) : null))
}

/** Navigates to Settings > Model providers. */
export function openProvidersSettings(): void {
  if ((SETTINGS_SECTIONS as readonly string[]).includes('providers')) {
    openProviderSettings(null)
  } else {
    openSettings('agents')
  }
}
