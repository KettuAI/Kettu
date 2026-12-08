// 按智能体维度的纯静态模型服务商绑定状态，服务于智能体详情页与会话模型菜单。

import { useEffect } from 'react'
import { create } from 'zustand'
import type { HostEvent } from '@shared/agent-host'
import type { AgentProvidersConfig } from '@shared/agent-providers'
import type { ModelProvider } from '@shared/providers'
import { SETTINGS_SECTIONS } from '@shared/settings-catalog'
import type { AgentId } from '@shared/thread'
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

interface AgentProvidersStore {
  byHost: Record<string, HostProviderState>
}

export const useAgentProvidersStore = create<AgentProvidersStore>()(() => ({
  byHost: {},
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
