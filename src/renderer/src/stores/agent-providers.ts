// 按智能体维度的纯静态模型服务商绑定状态，服务于智能体详情页与会话模型菜单。

import { useEffect } from 'react'
import { create } from 'zustand'
import type { AgentStatus, HostEvent, HostParams, HostResult } from '@shared/agent-host'
import {
  hasUsableBoundProvider,
  moveProviderRefs,
  type ProviderMoved,
  resolveProviderRoute,
  routeUpstreamProtocol,
  supportsModelProviders,
  type AgentDefaultProviderChoice,
  type AgentProviderBinding,
  type AgentProviderBindingUpdateInput,
  type AgentProviderSelectionInput,
  type AgentProvidersConfig,
} from '@shared/agent-providers'
import { harnessOf } from '@shared/agents'
import {
  HostMutationQueue,
  applyAgentOfficialDisabled,
  applyAgentProviderBindingPatch,
  applyAgentProviderToggle,
  mergeAgentProviderSelections,
  planAgentProviderToggleRpc,
} from '@shared/provider-mutation-queue'
import {
  providerModelsCleared,
  type ModelProvider,
  type ProviderBalance,
  type ProviderProtocol,
} from '@shared/providers'
import { SETTINGS_SECTIONS } from '@shared/settings-places'
import type { AgentId, HarnessId } from '@shared/thread'
import { errorCode, errorMessage, hostAt, type HostRequest } from '@renderer/lib/host'
import { openProviderSettings, openSettings } from './view'

export interface HostProviderState {
  providers: ModelProvider[]
  configs: Partial<Record<AgentId, AgentProvidersConfig>>
  /** The host sent both lists. Until then what they lack is unknown, not empty or off. */
  loaded: boolean
  loading: boolean
  /** Why the last read failed. */
  error?: string | null
  /** The host runs a version from before it answered these reads. */
  unsupported?: boolean
}

const EMPTY_CONFIG: AgentProvidersConfig = { bindings: [] }

const EMPTY_HOST_STATE: HostProviderState = {
  providers: [],
  configs: {},
  loaded: false,
  loading: false,
  error: null,
  unsupported: false,
}

const LOCAL_HOST_KEY = '__local__'

export const AGENT_OFFICIAL_ROW_ID = '__official__'

function hostKey(hostId: string | null): string {
  return hostId ?? LOCAL_HOST_KEY
}

function hostIdFromKey(key: string): string | null {
  return key === LOCAL_HOST_KEY ? null : key
}

export function providerMutationHostKey(hostId: string | null): string {
  return hostKey(hostId)
}

/** Reads a host's provider state slice from `useAgentProvidersStore` without allocating. */
export function hostProviderStateOf(
  byHost: Record<string, HostProviderState>,
  hostId: string | null,
): HostProviderState | undefined {
  return byHost[hostKey(hostId)]
}

/** Synchronously reads a host's current provider state slice for non-React store subscribers. */
export function getHostProviderState(hostId: string | null): HostProviderState | undefined {
  return hostProviderStateOf(useAgentProvidersStore.getState().byHost, hostId)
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
 * Whether the agent's official source is off as Settings shows it: by the host's provider
 * settings once they were read, until then by what the agent's own status says.
 */
export function officialSourceOff(
  state: Pick<HostProviderState, 'loaded'> & { config: AgentProvidersConfig },
  agent: Pick<AgentStatus, 'harnessId' | 'officialDisabled'>,
): boolean {
  if (!supportsModelProviders(agent.harnessId)) return false
  return state.loaded ? state.config.officialDisabled === true : agent.officialDisabled === true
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
          limitsAwaitRun: undefined,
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
  pendingByScope: Record<string, Readonly<Record<string, number>>>
}

const EMPTY_PENDING: Readonly<Record<string, number>> = {}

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

/** Keeps the order of recent models when one of the host's providers or its models get other ids. */
function moveRecentModels(hostId: string | null, { fromId, toId, models }: ProviderMoved): void {
  const { recentByScope: before } = useAgentProvidersStore.getState()
  const own = Object.entries(before).filter(([scope]) => scope.startsWith(`${hostKey(hostId)}:`))
  const moved = moveProviderRefs(Object.fromEntries(own), fromId, toId, models)
  const recentByScope = { ...before }
  for (const [scope, recent] of Object.entries(moved)) recentByScope[scope] = [...new Set(recent)]
  useAgentProvidersStore.setState({ recentByScope })
  saveRecentMap(recentByScope)
}

export const useAgentProvidersStore = create<AgentProvidersStore>()(() => ({
  byHost: {},
  recentByScope: loadRecentMap(),
  pendingByScope: {},
}))

interface ProvidersStoreBridge {
  getProvider: (hostId: string | null, providerId: string) => ModelProvider | undefined
  onProviderChange: (hostId: string | null, provider: ModelProvider) => void
}

let providersStoreBridge: ProvidersStoreBridge | null = null

export function attachProvidersStoreBridge(bridge: ProvidersStoreBridge): void {
  providersStoreBridge = bridge
}

function upsertModelProvider(list: readonly ModelProvider[], next: ModelProvider): ModelProvider[] {
  const idx = list.findIndex((item) => item.id === next.id)
  if (idx < 0) return [...list, next]
  const copy = [...list]
  copy[idx] = next
  return copy
}

export function syncHostModelProviderRemoved(hostId: string | null, providerId: string): void {
  const key = hostKey(hostId)
  useAgentProvidersStore.setState((state) => {
    const prev = state.byHost[key]
    if (!prev || !prev.providers.some((item) => item.id === providerId)) return state
    return {
      byHost: {
        ...state.byHost,
        [key]: {
          ...prev,
          providers: prev.providers.filter((item) => item.id !== providerId),
        },
      },
    }
  })
}

export function syncHostModelProviderBalance(
  hostId: string | null,
  providerId: string,
  balance: ProviderBalance | null,
): void {
  const key = hostKey(hostId)
  useAgentProvidersStore.setState((state) => {
    const prev = state.byHost[key]
    if (!prev || !prev.providers.some((item) => item.id === providerId)) return state
    return {
      byHost: {
        ...state.byHost,
        [key]: {
          ...prev,
          providers: prev.providers.map((item) =>
            item.id === providerId ? { ...item, balance } : item,
          ),
        },
      },
    }
  })
}

/** Shared per-(host, provider) mutation queue coordinating `useProvidersStore` and `useAgentProvidersStore`. */
export const providerMutationQueue = new HostMutationQueue<ModelProvider>({
  getBaseline: (hKey, providerId) => {
    const hostId = hostIdFromKey(hKey)
    const fromLibrary = providersStoreBridge?.getProvider(hostId, providerId)
    if (fromLibrary) return fromLibrary
    return useAgentProvidersStore
      .getState()
      .byHost[hKey]?.providers.find((item) => item.id === providerId)
  },
  onStateChange: (hKey, _providerId, next) => {
    const hostId = hostIdFromKey(hKey)
    providersStoreBridge?.onProviderChange(hostId, next)
    useAgentProvidersStore.setState((state) => {
      const prev = state.byHost[hKey]
      if (!prev || (!prev.loaded && !prev.providers.some((item) => item.id === next.id))) {
        return state
      }
      return {
        byHost: {
          ...state.byHost,
          [hKey]: {
            ...prev,
            providers: upsertModelProvider(prev.providers, next),
          },
        },
      }
    })
  },
})

const agentConfigQueue = new HostMutationQueue<AgentProvidersConfig>({
  // An agent missing from a host's answer has no settings; before the answer nothing is known.
  getBaseline: (hKey, agentId) => {
    const state = useAgentProvidersStore.getState().byHost[hKey]
    return state?.configs[agentId as AgentId] ?? (state?.loaded ? EMPTY_CONFIG : undefined)
  },
  onStateChange: (hKey, agentId, next) => {
    useAgentProvidersStore.setState((state) => {
      const prev = state.byHost[hKey] ?? EMPTY_HOST_STATE
      return {
        byHost: {
          ...state.byHost,
          [hKey]: {
            ...prev,
            configs: { ...prev.configs, [agentId as AgentId]: next },
          },
        },
      }
    })
  },
  onPendingChange: (hKey, agentId, pendingCounts) => {
    const scope = `${hKey}:${agentId}`
    useAgentProvidersStore.setState((state) => {
      const nextPending = { ...state.pendingByScope }
      if (Object.keys(pendingCounts).length === 0) {
        if (!(scope in nextPending)) return state
        delete nextPending[scope]
      } else {
        nextPending[scope] = pendingCounts
      }
      return { pendingByScope: nextPending }
    })
  },
})

function hostRequestFor(hostId: string | null, requestFn?: HostRequest): HostRequest {
  if (requestFn) return requestFn
  return (method, params) => hostAt(hostId, method, params)
}

export function useAgentProviderPendingRows(
  hostId: string | null,
  agentId: AgentId | null | undefined,
): Readonly<Record<string, number>> {
  return useAgentProvidersStore((state) =>
    agentId
      ? (state.pendingByScope[recentScopeKey(hostId, agentId)] ?? EMPTY_PENDING)
      : EMPTY_PENDING,
  )
}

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

function routableBoundProviders(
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

/** Lists an agent's bound providers that offer models over a usable route (direct or converted). */
export function usableBoundProvidersFor(
  agent: AgentId | HarnessId,
  config: Pick<AgentProvidersConfig, 'bindings'> | null | undefined,
  providers: readonly ModelProvider[],
): UsableBoundProvider[] {
  return routableBoundProviders(agent, config, providers).filter(
    ({ provider }) => !providerModelsCleared(provider),
  )
}

/** Lists the bound providers whose models the user unticked, which menus link to instead. */
export function clearedBoundProvidersFor(
  agent: AgentId | HarnessId,
  config: Pick<AgentProvidersConfig, 'bindings'> | null | undefined,
  providers: readonly ModelProvider[],
): ModelProvider[] {
  return routableBoundProviders(agent, config, providers)
    .map(({ provider }) => provider)
    .filter((provider) => !provider.disabled && providerModelsCleared(provider))
}

/** Toggles a single provider binding serially against the latest confirmed agent config. */
export function toggleAgentProvider(
  hostId: string | null,
  agentId: AgentId,
  providerId: string,
  enabled: boolean,
  requestFn?: HostRequest,
): Promise<AgentProvidersConfig> {
  const call = hostRequestFor(hostId, requestFn)
  return agentConfigQueue.enqueue(hostKey(hostId), agentId, {
    itemKey: providerId,
    initialBaseline: EMPTY_CONFIG,
    applyOptimistic: (base) => applyAgentProviderToggle(base, providerId, enabled),
    execute: (base) => {
      const plan = planAgentProviderToggleRpc(base ?? EMPTY_CONFIG, providerId, enabled)
      switch (plan.kind) {
        case 'updateBinding':
          return call('agentProviders.updateBinding', { agentId, binding: plan.binding })
        case 'setSelected':
          return call('agentProviders.setSelected', { agentId, selections: plan.selections })
        case 'disconnect':
          return call('agentProviders.disconnect', { agentId, providerId: plan.providerId })
      }
    },
  })
}

/** Updates a single provider binding's fields serially against the latest confirmed agent config. */
export function patchAgentProviderBinding(
  hostId: string | null,
  agentId: AgentId,
  providerId: string,
  patch: Omit<AgentProviderBindingUpdateInput, 'providerId'>,
  requestFn?: HostRequest,
): Promise<AgentProvidersConfig> {
  const call = hostRequestFor(hostId, requestFn)
  return agentConfigQueue.enqueue(hostKey(hostId), agentId, {
    itemKey: providerId,
    initialBaseline: EMPTY_CONFIG,
    applyOptimistic: (base) => applyAgentProviderBindingPatch(base, providerId, patch),
    execute: () =>
      call('agentProviders.updateBinding', {
        agentId,
        binding: {
          providerId,
          ...patch,
        },
      }),
  })
}

/** Merges requested selections onto the latest confirmed bindings and writes them serially. */
export function bindAgentProvidersSelection(
  hostId: string | null,
  agentId: AgentId,
  selections: readonly AgentProviderSelectionInput[],
  requestFn?: HostRequest,
): Promise<AgentProvidersConfig> {
  const call = hostRequestFor(hostId, requestFn)
  return agentConfigQueue.enqueue(hostKey(hostId), agentId, {
    initialBaseline: EMPTY_CONFIG,
    execute: (base) =>
      call('agentProviders.setSelected', {
        agentId,
        selections: mergeAgentProviderSelections((base ?? EMPTY_CONFIG).bindings, selections),
      }),
  })
}

/** Toggles whether an agent's official/native source is disabled and updates local store state. */
export function setAgentOfficialDisabled(
  hostId: string | null,
  agentId: AgentId,
  disabled: boolean,
  requestFn?: HostRequest,
): Promise<AgentProvidersConfig> {
  const call = hostRequestFor(hostId, requestFn)
  return agentConfigQueue.enqueue(hostKey(hostId), agentId, {
    itemKey: AGENT_OFFICIAL_ROW_ID,
    initialBaseline: EMPTY_CONFIG,
    applyOptimistic: (base) => applyAgentOfficialDisabled(base, disabled),
    execute: () => call('agentProviders.setOfficialDisabled', { agentId, disabled }),
  })
}

/** Remembers the last picked provider/official model per agent so new sessions reuse it. */
export async function rememberAgentModelSelection(
  hostId: string | null,
  agentId: AgentId,
  choice: AgentDefaultProviderChoice,
): Promise<void> {
  try {
    await agentConfigQueue.enqueue(hostKey(hostId), agentId, {
      applyOptimistic: (base) => {
        if (
          choice.kind === 'provider' &&
          !base.bindings.some((binding) => binding.providerId === choice.providerId)
        ) {
          return base
        }
        return { ...base, defaultSelection: choice }
      },
      execute: () => hostAt(hostId, 'agentProviders.setDefault', { agentId, choice }),
    })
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

/** Asks the host for one of its lists; an answer of another shape counts as a failed read. */
async function readShaped<M extends 'providers.list' | 'agentProviders.listAll'>(
  hostId: string | null,
  method: M,
  shaped: (answer: unknown) => boolean,
): Promise<HostResult<M>> {
  const answer = await hostAt(hostId, method, undefined as HostParams<M>)
  if (!shaped(answer)) throw new Error(`Unexpected answer to ${method}`)
  return answer
}

const hostReads = new Map<string, Promise<void>>()

/**
 * Reads a host's model providers and each agent's bindings. A read under way is shared; `force`
 * replaces it, as after a reconnect, and its late reply is dropped.
 */
export function loadHostModelProviders(
  hostId: string | null,
  options?: { force?: boolean },
): Promise<void> {
  const key = hostKey(hostId)
  const existing = hostReads.get(key)
  if (existing && !options?.force) return existing
  const providersToken = providerMutationQueue.beginHostRead(key, 'agent-providers')
  const configsToken = agentConfigQueue.beginHostRead(key)
  updateHostState(hostId, (prev) => ({ ...prev, loading: true }))
  const run: Promise<void> = Promise.allSettled([
    readShaped(hostId, 'providers.list', Array.isArray),
    readShaped(
      hostId,
      'agentProviders.listAll',
      (answer) => typeof answer === 'object' && answer !== null,
    ),
  ]).then(([providersRes, configsRes]) => {
    if (hostReads.get(key) !== run) return
    hostReads.delete(key)
    const failures = [providersRes, configsRes].flatMap((res) =>
      res.status === 'rejected' ? [res.reason as unknown] : [],
    )
    updateHostState(hostId, (prev) => ({
      providers:
        providersRes.status === 'fulfilled'
          ? (providerMutationQueue.mergeHostReadList(
              key,
              providersToken,
              prev.providers,
              providersRes.value,
              (p) => p.id,
            ) ?? prev.providers)
          : prev.providers,
      configs:
        configsRes.status === 'fulfilled'
          ? (agentConfigQueue.mergeHostReadMap(key, configsToken, prev.configs, configsRes.value) ??
            prev.configs)
          : prev.configs,
      loaded: prev.loaded || failures.length === 0,
      loading: false,
      error: failures.length > 0 ? errorMessage(failures[0]) : null,
      unsupported: failures.some((failure) => errorCode(failure) === 'unknown_method'),
    }))
  })
  hostReads.set(key, run)
  return run
}

export function ensureHostModelProviders(hostId: string | null): void {
  const current = useAgentProvidersStore.getState().byHost[hostKey(hostId)]
  if (!current || (!current.loaded && !current.loading && !current.unsupported)) {
    void loadHostModelProviders(hostId)
  }
}

/** A connection to the host opened: what was read before it, or failed to be, is read again. */
export async function agentProvidersHostOpened(hostId: string): Promise<void> {
  if (!getHostProviderState(hostId)) return
  await loadHostModelProviders(hostId, { force: true })
}

export async function reloadHostProvidersList(hostId: string | null): Promise<void> {
  const key = hostKey(hostId)
  const token = providerMutationQueue.beginHostRead(key, 'agent-providers')
  try {
    const providers = await hostAt(hostId, 'providers.list', undefined)
    updateHostState(hostId, (prev) => {
      const merged = providerMutationQueue.mergeHostReadList(
        key,
        token,
        prev.providers,
        providers,
        (p) => p.id,
      )
      return merged ? { ...prev, providers: merged } : prev
    })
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

/**
 * Asks the host to read the balances that are due. The host limits how often and tells every client
 * of a change, so nothing waits for this.
 */
export function refreshHostProviderBalances(
  hostId: string | null,
  providerIds?: readonly string[],
): void {
  hostAt(
    hostId,
    'providers.refreshBalances',
    providerIds ? { providerIds: [...providerIds] } : undefined,
  ).catch(() => {
    // An older host does not know the request, and one that is away is asked at the next opening.
  })
}

export async function reloadAgentProviderConfig(
  hostId: string | null,
  agentId: AgentId,
): Promise<void> {
  const key = hostKey(hostId)
  const token = agentConfigQueue.beginRead(key, agentId)
  try {
    const config = await hostAt(hostId, 'agentProviders.get', { agentId })
    agentConfigQueue.applyRead(key, agentId, token, config)
  } catch {
    // 忽略瞬时异常，下一次完整加载会自动收敛。
  }
}

export function setAgentProviderConfig(
  hostId: string | null,
  agentId: AgentId,
  config: AgentProvidersConfig,
): void {
  agentConfigQueue.recordConfirmed(hostKey(hostId), agentId, config)
}

export function receiveAgentProviderHostEvent(hostId: string | null, event: HostEvent): void {
  switch (event.type) {
    case 'providers.changed':
      if (event.moved) moveRecentModels(hostId, event.moved)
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
