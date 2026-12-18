// 按智能体维度的纯静态模型服务商绑定状态，服务于智能体详情页与会话模型菜单。

import { useEffect } from 'react'
import { create } from 'zustand'
import type { AgentStatus, HostEvent } from '@shared/agent-host'
import {
  hasUsableBoundProvider,
  resolveProviderRoute,
  routeUpstreamProtocol,
  supportsModelProviders,
  type AgentDefaultProviderChoice,
  type AgentProviderBinding,
  type AgentProvidersConfig,
} from '@shared/agent-providers'
import { harnessOf } from '@shared/agents'
import type { ModelProvider, ProviderProtocol } from '@shared/providers'
import { SETTINGS_SECTIONS } from '@shared/settings-catalog'
import type { AgentId, HarnessId } from '@shared/thread'
import { hostAt } from '@renderer/lib/host'
import { openProviderSettings, openSettings } from './view'

export interface HostProviderState {
  providers: ModelProvider[]
  configs: Partial<Record<AgentId, AgentProvidersConfig>>
  loaded: boolean
  loading: boolean
}

const EMPTY_CONFIG: AgentProvidersConfig = { bindings: [] }

const EMPTY_HOST_STATE: HostProviderState = {
  providers: [],
  configs: {},
  loaded: false,
  loading: false,
}

function hostKey(hostId: string | null): string {
  return hostId ?? '__local__'
}

/** Whether `agent`'s official/native source is disabled via its status or loaded host configs. */
export function isAgentOfficialDisabled(
  byHost: Record<string, HostProviderState>,
  hostId: string | null,
  agent: Pick<AgentStatus, 'id' | 'harnessId' | 'officialDisabled'>,
): boolean {
  if (agent.officialDisabled === true) return true
  return (
    supportsModelProviders(agent.harnessId) &&
    byHost[hostKey(hostId)]?.configs[agent.id]?.officialDisabled === true
  )
}

/**
 * Overlays loaded `officialDisabled` flags onto an agent list for older remote hosts whose
 * `AgentStatus` does not yet carry `officialDisabled` or clear cached official limits.
 */
export function withOfficialDisabledAgents(
  agents: AgentStatus[],
  byHost: Record<string, HostProviderState>,
  hostId: string | null,
): AgentStatus[] {
  const configs = byHost[hostKey(hostId)]?.configs
  if (!configs) return agents
  let changed = false
  for (const agent of agents) {
    if (
      agent.officialDisabled !== true &&
      supportsModelProviders(agent.harnessId) &&
      configs[agent.id]?.officialDisabled === true
    ) {
      changed = true
      break
    }
  }
  if (!changed) return agents
  return agents.map((agent) =>
    agent.officialDisabled !== true &&
    supportsModelProviders(agent.harnessId) &&
    configs[agent.id]?.officialDisabled === true
      ? {
          ...agent,
          officialDisabled: true,
          limits: [],
          limitsError: undefined,
          limitsErrorAction: undefined,
          resets: undefined,
          resetsError: undefined,
          balances: undefined,
        }
      : agent,
  )
}

interface AgentProvidersStore {
  byHost: Record<string, HostProviderState>
  recentByScope: Record<string, string[]>
}

const RECENT_STORAGE_KEY = 'kettu.modelMenuRecent.v1'
const MAX_RECENT_PER_AGENT = 24

function loadRecentMap(): Record<string, string[]> {
  try {
    const raw = localStorage.getItem(RECENT_STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: Record<string, string[]> = {}
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (Array.isArray(v)) {
        out[k] = v.filter((x): x is string => typeof x === 'string').slice(0, MAX_RECENT_PER_AGENT)
      }
    }
    return out
  } catch {
    return {}
  }
}

function saveRecentMap(map: Record<string, string[]>): void {
  try {
    localStorage.setItem(RECENT_STORAGE_KEY, JSON.stringify(map))
  } catch {
    // Ignore storage quota errors.
  }
}

function recentScopeKey(hostId: string | null, agentId: AgentId): string {
  return `${hostKey(hostId)}:${agentId}`
}

export const useAgentProvidersStore = create<AgentProvidersStore>()(() => ({
  byHost: {},
  recentByScope: loadRecentMap(),
}))

const EMPTY_RECENT: readonly string[] = []

/** Records a picked model (official value or encoded provider choice) at the front of recency order. */
export function recordRecentMenuModel(
  hostId: string | null,
  agentId: AgentId,
  modelKey: string,
): void {
  if (!modelKey) return
  const scope = recentScopeKey(hostId, agentId)
  useAgentProvidersStore.setState((state) => {
    const prev = state.recentByScope[scope] ?? []
    const next = [modelKey, ...prev.filter((item) => item !== modelKey)].slice(
      0,
      MAX_RECENT_PER_AGENT,
    )
    const recentByScope = { ...state.recentByScope, [scope]: next }
    saveRecentMap(recentByScope)
    return { recentByScope }
  })
}

export function useRecentMenuModels(
  hostId: string | null,
  agentId: AgentId | null | undefined,
): readonly string[] {
  return useAgentProvidersStore((state) =>
    agentId ? (state.recentByScope[recentScopeKey(hostId, agentId)] ?? EMPTY_RECENT) : EMPTY_RECENT,
  )
}

export { hasUsableBoundProvider }

export interface UsableBoundProvider {
  provider: ModelProvider
  binding: AgentProviderBinding
  protocol: ProviderProtocol
}

/** Lists an agent's bound providers whose resolved route is usable (direct or converted). */
export function usableBoundProvidersFor(
  agent: AgentId | HarnessId,
  config: Pick<AgentProvidersConfig, 'bindings'> | null | undefined,
  providers: readonly ModelProvider[],
): UsableBoundProvider[] {
  const harnessId = harnessOf(agent)
  if (!supportsModelProviders(harnessId) || !config || config.bindings.length === 0) return []
  const byId = new Map(providers.map((provider) => [provider.id, provider]))
  const out: UsableBoundProvider[] = []
  for (const binding of config.bindings) {
    const provider = byId.get(binding.providerId)
    if (!provider) continue
    const protocol = routeUpstreamProtocol(resolveProviderRoute(harnessId, provider, binding))
    if (!protocol) continue
    out.push({ provider, binding, protocol })
  }
  return out
}

/** Toggles whether an agent's official/native source is disabled and updates local store state. */
export async function setAgentOfficialDisabled(
  hostId: string | null,
  agentId: AgentId,
  disabled: boolean,
): Promise<AgentProvidersConfig> {
  const next = await hostAt(hostId, 'agentProviders.setOfficialDisabled', { agentId, disabled })
  setAgentProviderConfig(hostId, agentId, next)
  return next
}

/** Remembers the last picked provider/official model per agent so new sessions reuse it. */
export async function rememberAgentModelSelection(
  hostId: string | null,
  agentId: AgentId,
  choice: AgentDefaultProviderChoice,
): Promise<void> {
  try {
    const next = await hostAt(hostId, 'agentProviders.setDefault', { agentId, choice })
    setAgentProviderConfig(hostId, agentId, next)
  } catch {
    // Ignore transient errors or older hosts.
  }
}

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

/** 加载主机的全部静态模型服务商与各智能体绑定配置。 */
export async function loadHostModelProviders(hostId: string | null): Promise<void> {
  const key = hostKey(hostId)
  if (useAgentProvidersStore.getState().byHost[key]?.loading) return
  updateHostState(hostId, (prev) => ({ ...prev, loading: true }))
  try {
    const [providersRes, configsRes] = await Promise.allSettled([
      hostAt(hostId, 'providers.list', undefined),
      hostAt(hostId, 'agentProviders.listAll', undefined),
    ])
    updateHostState(hostId, (prev) => ({
      providers: providersRes.status === 'fulfilled' ? providersRes.value : prev.providers,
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
    // 兼容旧版未实现模型服务商接口的远端主机。
  }
}

/** Triggers a host-side cooldown-throttled `/v1/models` refresh for bound providers. */
export async function refreshHostProviderModels(
  hostId: string | null,
  providerIds?: readonly string[],
  force = false,
): Promise<void> {
  if (providerIds && providerIds.length === 0) return
  try {
    const res = await hostAt(hostId, 'providers.refreshModels', {
      ...(providerIds ? { providerIds: [...providerIds] } : {}),
      ...(force ? { force: true } : {}),
    })
    if (res.updatedIds.length > 0) {
      await reloadHostProvidersList(hostId)
    }
  } catch {
    // Ignore errors from older remote hosts or transient offline gateways.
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
    // 忽略瞬时异常，下一次完整加载会自动收敛。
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

export function receiveAgentProviderHostEvent(hostId: string | null, event: HostEvent): void {
  switch (event.type) {
    case 'providers.changed':
      if (hostId === null || useAgentProvidersStore.getState().byHost[hostKey(hostId)]?.loaded) {
        void reloadHostProvidersList(hostId)
      }
      break
    case 'agentProviders.changed':
      if (hostId === null || useAgentProvidersStore.getState().byHost[hostKey(hostId)]?.loaded) {
        void reloadAgentProviderConfig(hostId, event.agentId)
      }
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

export function getAgentProviderConfig(
  hostId: string | null,
  agentId: AgentId,
): AgentProvidersConfig {
  return useAgentProvidersStore.getState().byHost[hostKey(hostId)]?.configs[agentId] ?? EMPTY_CONFIG
}

export function useAgentProviderConfig(
  hostId: string | null,
  agentId: AgentId | null,
): HostProviderState & { config: AgentProvidersConfig } {
  const slice = useHostModelProviders(hostId)
  const config = agentId ? (slice.configs[agentId] ?? EMPTY_CONFIG) : EMPTY_CONFIG
  return { ...slice, config }
}

/** 跳转到 设置 › 模型服务商 页面。 */
export function openProvidersSettings(): void {
  if ((SETTINGS_SECTIONS as readonly string[]).includes('providers')) {
    openProviderSettings(null)
  } else {
    openSettings('agents')
  }
}
