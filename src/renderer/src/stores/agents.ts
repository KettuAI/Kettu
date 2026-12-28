import { useMemo } from 'react'
import { create, type StoreApi, type UseBoundStore } from 'zustand'
import { useShallow } from 'zustand/react/shallow'
import type {
  AgentDetails,
  AgentInstallMethod,
  AgentStatus,
  AgentTask,
  EnvironmentInfo,
} from '@shared/agent-host'
import { externalProvider, filterValidAgentStatuses, hasValidAgentId } from '@shared/agents'
import { EXTERNAL_NAMES } from '@shared/external-bots'
import {
  awaitsPackage,
  hasProgram,
  isInstalled,
  isRunnableHarness,
} from '@shared/harness-install-state'
import {
  harnessOf,
  isDefaultAgent,
  MULTI_AGENT_HARNESSES,
  sortAgentIds,
  type AgentId,
  type HarnessId,
} from '@shared/thread'
import { errorMessage, host, hostAt, type HostRequest } from '@renderer/lib/host'
import { newestReadings, type PlanReading } from '@renderer/lib/plan-readings'
import {
  useAgentProvidersStore,
  withOfficialDisabledAgents,
  type HostProviderState,
} from '@renderer/stores/agent-providers'
import { useSettingsStore } from '@renderer/stores/settings'

/** One host's agents, in the order the menus list them. */
export interface HostAgents {
  byId: Partial<Record<AgentId, AgentStatus>>
  order: AgentId[]
}

/** Lifecycle of reading a host's full agent list. */
export type AgentsLoadStatus = 'idle' | 'loading' | 'loaded' | 'failed'

export interface AgentsStore extends HostAgents {
  /** The agents of each other host this computer connects to, by its id; the rest is this computer's. */
  hosts: Record<string, HostAgents>
  /** Persisted user-defined agent display order of each connected remote host, by host id. */
  hostsAgentOrder: Record<string, readonly AgentId[]>
  /** Other hosts whose full agent list has been read since connecting. */
  hostsLoaded: Record<string, true>
  /** Request-level task errors on remote hosts when no failed task explains why. */
  hostsTaskErrors: Record<
    string,
    Partial<Record<AgentId, { kind: AgentTask['kind']; message: string }>>
  >
  /** Remote host agents updated in this run, by host id. */
  hostsUpdated: Record<string, Partial<Record<AgentId, true>>>
  environment: EnvironmentInfo | null
  /** Each agent's page in Settings, read when it shows; kept so it does not flash empty. */
  details: Partial<Record<AgentId, AgentDetails>>
  loaded: boolean
  loadStatus: AgentsLoadStatus
  /** Error message from the latest failed `agents.list` call before a list is loaded, else null. */
  loadError: string | null
  /** The update check the user started in Settings › Agents, and its outcome. */
  updateCheck: { running: boolean; finishedAt: number | null; error: string | null }
  /** Agents updated in this run, so their row can say so until the app restarts. */
  updated: Partial<Record<AgentId, true>>
  /**
   * Why an install or update the user asked for did not run, when no failed task says why: a retry
   * that no longer applies, another task running, npm missing.
   */
  taskErrors: Partial<Record<AgentId, { kind: AgentTask['kind']; message: string }>>
  setAll(statuses: AgentStatus[]): void
  setOne(status: AgentStatus): void
  /** Re-sorts the stored agent list using the host's persisted `agentOrder`. */
  setAgentOrder(agentOrder: readonly AgentId[]): void
  /** An added agent the user removed; its sessions stay. */
  remove(agentId: AgentId): void
  refresh(): Promise<void>
  check(agentId?: AgentId): Promise<void>
  reloadEnvironment(): Promise<void>
  /** Detects again and names the harnesses whose user program is found, in the order to add them. */
  detectedPrograms(): Promise<HarnessId[]>
  loadDetails(agentId: AgentId): Promise<void>
  checkUpdates(): Promise<void>
  /** These four never reject: a failure shows as the agent's failed task or in `taskErrors`. */
  update(agentId: AgentId): Promise<void>
  /** Updates the user's own program the way it was installed. */
  updateCli(agentId: AgentId): Promise<void>
  install(agentId: AgentId, method?: AgentInstallMethod['id']): Promise<void>
  /** Stops a running install or update, or dismisses one that failed. */
  cancelTask(agentId: AgentId): Promise<void>
}

/** A reply can land after a newer `environment.changed` event, so the later reading wins. */
function laterEnvironment(current: EnvironmentInfo | null, next: EnvironmentInfo): EnvironmentInfo {
  if (current?.resolvedAt == null) return next
  return next.resolvedAt != null && next.resolvedAt >= current.resolvedAt ? next : current
}

export type AgentsStoreHook = UseBoundStore<StoreApi<AgentsStore>>

/** The agents of the host `request` reaches: this computer's, or another host's for Settings. */
export function createAgentsStore(
  request: HostRequest,
  options?: {
    onStatuses?: (statuses: AgentStatus[]) => void
    getAgentOrder?: () => readonly AgentId[]
  },
): AgentsStoreHook {
  const cancellingTasks = new Map<HarnessId, Promise<void>>()
  let listGeneration = 0
  const preferredOrder = (): readonly AgentId[] | undefined => options?.getAgentOrder?.()
  const store: AgentsStoreHook = create<AgentsStore>()((set, get) => ({
    byId: {},
    order: [],
    hosts: {},
    hostsAgentOrder: {},
    hostsLoaded: {},
    hostsTaskErrors: {},
    hostsUpdated: {},
    environment: null,
    details: {},
    loaded: false,
    loadStatus: 'idle',
    loadError: null,
    updateCheck: { running: false, finishedAt: null, error: null },
    updated: {},
    taskErrors: {},
    setAll(statuses) {
      listGeneration += 1
      const valid = filterValidAgentStatuses<AgentStatus>(statuses)
      set({
        ...listOf(valid, preferredOrder()),
        loaded: true,
        loadStatus: 'loaded',
        loadError: null,
      })
      options?.onStatuses?.(valid)
    },
    remove(agentId) {
      set((state) => ({
        ...withoutAgent(state, agentId),
        details: without(state.details, agentId),
      }))
    },
    setOne(status) {
      if (!hasValidAgentId<AgentStatus>(status)) return
      set((state) => ({
        byId: { ...state.byId, [status.id]: status },
        // A newly discovered agent follows persisted order entries in default catalog order.
        order: state.order.includes(status.id)
          ? state.order
          : sortAgentIds([...state.order, status.id], preferredOrder()),
        // A task the host reports says more than a request's error.
        taskErrors: status.task ? without(state.taskErrors, status.id) : state.taskErrors,
      }))
    },
    setAgentOrder(agentOrder) {
      set((state) => {
        const nextOrder = sortAgentIds(Object.keys(state.byId) as AgentId[], agentOrder)
        return sameAgentOrder(state.order, nextOrder) ? state : { order: nextOrder }
      })
    },
    async refresh() {
      const generation = ++listGeneration
      set((state) => (state.loaded ? state : { loadStatus: 'loading', loadError: null }))
      // Request list and environment in parallel and apply each on resolution so a slower
      // environment read never delays list updates or lets a stale snapshot overwrite newer events.
      const listPromise = (async () => {
        try {
          const statuses = await request('agents.list', undefined)
          if (generation !== listGeneration) return
          get().setAll(statuses)
        } catch (error) {
          if (generation === listGeneration) {
            set((state) =>
              state.loaded ? state : { loadStatus: 'failed', loadError: errorMessage(error) },
            )
          }
          throw error
        }
      })()
      const environmentPromise = (async () => {
        const environment = await request('agents.environment', undefined)
        set((state) => ({ environment: laterEnvironment(state.environment, environment) }))
      })()
      await Promise.all([listPromise, environmentPromise])
    },
    async check(agentId) {
      get().setAll(await request('agents.check', agentId ? { agentId } : {}))
    },
    async reloadEnvironment() {
      get().setAll(await request('agents.reloadEnvironment', undefined))
      const environment = await request('agents.environment', undefined)
      set((state) => ({ environment: laterEnvironment(state.environment, environment) }))
    },
    detectedPrograms: () => request('agents.detectedPrograms', undefined),
    async loadDetails(agentId) {
      const details = await request('agents.details', { agentId })
      set((state) => ({ details: { ...state.details, [agentId]: details } }))
    },
    async checkUpdates() {
      if (get().updateCheck.running) return
      set({ updateCheck: { running: true, finishedAt: null, error: null } })
      try {
        get().setAll(await request('agents.checkUpdates', undefined))
        set({ updateCheck: { running: false, finishedAt: Date.now(), error: null } })
      } catch (e) {
        set({ updateCheck: { running: false, finishedAt: null, error: errorMessage(e) } })
      }
    },
    async update(agentId) {
      const done = await taskRequest(store, agentId, 'update', () =>
        request('agents.update', { agentId }),
      )
      // The request also resolves when cancelled; then the update is still on offer.
      const status = get().byId[agentId]
      if (done && status && !status.task && !status.update) {
        set((state) => ({ updated: { ...state.updated, [agentId]: true } }))
      }
      await get()
        .loadDetails(agentId)
        .catch((e: unknown) => console.warn(`Could not read the agent details: ${errorMessage(e)}`))
    },
    async updateCli(agentId) {
      const done = await taskRequest(store, agentId, 'update', () =>
        request('agents.updateCli', { agentId }),
      )
      // The request also resolves when cancelled; then the CLI update is still on offer.
      const status = get().byId[agentId]
      if (done && status && !status.task && !status.cli?.update) {
        set((state) => ({ updated: { ...state.updated, [agentId]: true } }))
      }
    },
    async install(agentId, method) {
      await taskRequest(store, agentId, 'install', () =>
        request('agents.install', method ? { agentId, method } : { agentId }),
      )
    },
    async cancelTask(agentId) {
      const harness = harnessOf(agentId)
      // The task is the harness's, whichever of its agents asked for it.
      set((state) => ({
        taskErrors: Object.fromEntries(
          Object.entries(state.taskErrors).filter(([id]) => harnessOf(id as AgentId) !== harness),
        ),
      }))
      const existing = cancellingTasks.get(harness)
      if (existing) {
        await existing
        return
      }
      let call: Promise<void>
      try {
        call = request('agents.cancelTask', { agentId })
      } catch (e: unknown) {
        console.warn(`Could not cancel the task: ${errorMessage(e)}`)
        return
      }
      const pending = call
        .catch((e: unknown) => {
          console.warn(`Could not cancel the task: ${errorMessage(e)}`)
        })
        .finally(() => {
          if (cancellingTasks.get(harness) === pending) cancellingTasks.delete(harness)
        })
      cancellingTasks.set(harness, pending)
      await pending
    },
  }))
  return store
}

function sameAgentOrder(a: readonly AgentId[], b: readonly AgentId[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index])
}

export const useAgentsStore = createAgentsStore(host, {
  getAgentOrder: () => useSettingsStore.getState().settings.agentOrder,
})

useSettingsStore.subscribe((state, previous) => {
  if (sameAgentOrder(state.settings.agentOrder, previous.settings.agentOrder)) return
  useAgentsStore.getState().setAgentOrder(state.settings.agentOrder)
})

function listOf(statuses: AgentStatus[], preferredOrder?: readonly AgentId[]): HostAgents {
  const valid = filterValidAgentStatuses<AgentStatus>(statuses)
  return {
    byId: Object.fromEntries(valid.map((s) => [s.id, s])),
    order: sortAgentIds(
      valid.map((s) => s.id),
      preferredOrder,
    ),
  }
}

/** 远端主机智能体列表尚未就绪或未选中目标主机时复用的稳定空快照，避免触发 React #185。 */
export const NO_AGENTS: HostAgents = { byId: {}, order: [] }

/** The agents of a host's list that menus and pages show: added ones that are not turned off. */
export function listedAgents(agents: HostAgents): AgentStatus[] {
  return agents.order
    .map((id) => agents.byId[id])
    .filter((a): a is AgentStatus => !!a && a.registered !== false && !a.disabled)
}

function readingsOf(
  byId: HostAgents['byId'],
  hosts: AgentsStore['hosts'],
  providersByHost: Record<string, HostProviderState>,
): Map<string, PlanReading> {
  const all = (agents: HostAgents['byId'], hostId: string | null) =>
    withOfficialDisabledAgents(
      Object.values(agents).filter((a): a is AgentStatus => !!a),
      providersByHost,
      hostId,
    )
  return newestReadings([
    { hostId: null, agents: all(byId, null) },
    ...Object.entries(hosts).map(([hostId, agents]) => ({
      hostId,
      agents: all(agents.byId, hostId),
    })),
  ])
}

/** The newest plan limits read of each account on any host this window knows. */
export function planReadingsOf(
  state: Pick<AgentsStore, 'byId' | 'hosts'>,
  providersByHost: Record<string, HostProviderState> = useAgentProvidersStore.getState().byHost,
): Map<string, PlanReading> {
  return readingsOf(state.byId, state.hosts, providersByHost)
}

export function usePlanReadings(): ReadonlyMap<string, PlanReading> {
  const { byId, hosts } = useAgentsStore(useShallow((s) => ({ byId: s.byId, hosts: s.hosts })))
  const providersByHost = useAgentProvidersStore((s) => s.byHost)
  return useMemo(() => readingsOf(byId, hosts, providersByHost), [byId, hosts, providersByHost])
}

/** The agents of the host named, null being this computer; none while another's are unread. */
export function agentsOn(
  state: Pick<AgentsStore, 'byId' | 'order' | 'hosts'>,
  hostId: string | null,
): HostAgents {
  return hostId === null ? state : (state.hosts[hostId] ?? NO_AGENTS)
}

/**
 * Whether `agentId` is no longer registered on `hostId`: a default agent marked
 * `registered: false`, or an added agent absent once that host's agent list has loaded.
 */
export function isAgentRemoved(
  state: Pick<AgentsStore, 'byId' | 'order' | 'hosts' | 'loaded'> & {
    hostsLoaded?: Record<string, true>
  },
  agentId: AgentId,
  hostId: string | null = null,
): boolean {
  const status = agentsOn(state, hostId).byId[agentId]
  if (status) return status.registered === false
  return hostId === null ? state.loaded : state.hostsLoaded?.[hostId] === true
}

function setHost(hostId: string, change: (agents: HostAgents) => HostAgents): void {
  useAgentsStore.setState((state) => ({
    hosts: { ...state.hosts, [hostId]: change(state.hosts[hostId] ?? NO_AGENTS) },
  }))
}

/** Replaces one remote host's full agent list in memory. */
export function setHostAgents(hostId: string, statuses: AgentStatus[]): void {
  useAgentsStore.setState((state) => ({
    hosts: { ...state.hosts, [hostId]: listOf(statuses, state.hostsAgentOrder[hostId]) },
    hostsLoaded: { ...state.hostsLoaded, [hostId]: true },
  }))
}

/** Updates one remote host's persisted agent order and re-sorts its cached agent list. */
export function setHostAgentOrder(hostId: string, agentOrder: readonly AgentId[]): void {
  const copy = [...agentOrder]
  useAgentsStore.setState((state) => {
    const prevOrder = state.hostsAgentOrder[hostId]
    const prevAgents = state.hosts[hostId]
    const orderChanged = !prevOrder || !sameAgentOrder(prevOrder, copy)
    if (!prevAgents) {
      if (!orderChanged) return state
      return { hostsAgentOrder: { ...state.hostsAgentOrder, [hostId]: copy } }
    }
    const nextOrder = sortAgentIds(Object.keys(prevAgents.byId) as AgentId[], copy)
    const listChanged = !sameAgentOrder(prevAgents.order, nextOrder)
    if (!orderChanged && !listChanged) return state
    return {
      ...(orderChanged ? { hostsAgentOrder: { ...state.hostsAgentOrder, [hostId]: copy } } : {}),
      ...(listChanged
        ? { hosts: { ...state.hosts, [hostId]: { ...prevAgents, order: nextOrder } } }
        : {}),
    }
  })
}

/** Reads another host's agents, as when a connection to it opens. */
export async function readHostAgents(
  hostId: string,
  options?: { shouldApply?: () => boolean },
): Promise<void> {
  const statuses = await hostAt(hostId, 'agents.list', undefined)
  if (options?.shouldApply && !options.shouldApply()) return
  setHostAgents(hostId, statuses)
}

/** Whether the host of these statuses does not look for its agents' newer versions by itself. */
export function agentChecksOff(byId: Partial<Record<AgentId, AgentStatus>> | undefined): boolean {
  return Object.values(byId ?? {}).some((status) => status?.updateChecksOff === true)
}

/** Triggers `agents.checkUpdates` on an online remote host and updates its stored agent list. */
export async function checkHostAgentUpdates(hostId: string): Promise<AgentStatus[]> {
  const statuses = await hostAt(hostId, 'agents.checkUpdates', undefined)
  setHostAgents(hostId, statuses)
  return statuses
}

/** Records or clears a request-level task error for an agent on a remote host. */
export function setHostTaskError(
  hostId: string,
  agentId: AgentId,
  error: { kind: AgentTask['kind']; message: string } | null,
): void {
  useAgentsStore.setState((state) => {
    const prev = state.hostsTaskErrors[hostId] ?? {}
    if (error === null) {
      if (!(agentId in prev)) return state
      const nextHost = without(prev, agentId)
      const nextAll = { ...state.hostsTaskErrors }
      if (Object.keys(nextHost).length === 0) delete nextAll[hostId]
      else nextAll[hostId] = nextHost
      return { hostsTaskErrors: nextAll }
    }
    return {
      hostsTaskErrors: {
        ...state.hostsTaskErrors,
        [hostId]: { ...prev, [agentId]: error },
      },
    }
  })
}

/** Marks a remote host agent as updated during this session. */
export function markHostAgentUpdated(hostId: string, agentId: AgentId): void {
  useAgentsStore.setState((state) => ({
    hostsUpdated: {
      ...state.hostsUpdated,
      [hostId]: { ...(state.hostsUpdated[hostId] ?? {}), [agentId]: true },
    },
  }))
}

export function hostAgentChanged(hostId: string, status: AgentStatus): void {
  if (!hasValidAgentId<AgentStatus>(status)) return
  useAgentsStore.setState((state) => {
    const prevAgents = state.hosts[hostId] ?? NO_AGENTS
    const nextAgents: HostAgents = {
      byId: { ...prevAgents.byId, [status.id]: status },
      order: prevAgents.order.includes(status.id)
        ? prevAgents.order
        : sortAgentIds([...prevAgents.order, status.id], state.hostsAgentOrder[hostId]),
    }
    const prevErrors = state.hostsTaskErrors[hostId]
    if (!status.task || !prevErrors || !(status.id in prevErrors)) {
      return { hosts: { ...state.hosts, [hostId]: nextAgents } }
    }
    const nextErrors = without(prevErrors, status.id)
    const nextAllErrors = { ...state.hostsTaskErrors }
    if (Object.keys(nextErrors).length === 0) delete nextAllErrors[hostId]
    else nextAllErrors[hostId] = nextErrors
    return {
      hosts: { ...state.hosts, [hostId]: nextAgents },
      hostsTaskErrors: nextAllErrors,
    }
  })
}

export function hostAgentRemoved(hostId: string, agentId: AgentId): void {
  setHost(hostId, (agents) => withoutAgent(agents, agentId))
}

function withoutAgent(agents: HostAgents, agentId: AgentId): HostAgents {
  const status = agents.byId[agentId]
  if (status?.isDefault) {
    return {
      byId: { ...agents.byId, [agentId]: { ...status, registered: false } },
      order: agents.order,
    }
  }
  return {
    byId: without(agents.byId, agentId),
    order: agents.order.filter((id) => id !== agentId),
  }
}

/** Forgets the agents of a host this computer no longer connects to. */
export function forgetHostAgents(hostId: string): void {
  useAgentsStore.setState((state) => {
    if (
      !(hostId in state.hosts) &&
      !(hostId in state.hostsAgentOrder) &&
      !(hostId in state.hostsLoaded) &&
      !(hostId in state.hostsTaskErrors) &&
      !(hostId in state.hostsUpdated)
    ) {
      return state
    }
    const hosts = { ...state.hosts }
    const hostsAgentOrder = { ...state.hostsAgentOrder }
    const hostsLoaded = { ...state.hostsLoaded }
    const hostsTaskErrors = { ...state.hostsTaskErrors }
    const hostsUpdated = { ...state.hostsUpdated }
    delete hosts[hostId]
    delete hostsAgentOrder[hostId]
    delete hostsLoaded[hostId]
    delete hostsTaskErrors[hostId]
    delete hostsUpdated[hostId]
    return { hosts, hostsAgentOrder, hostsLoaded, hostsTaskErrors, hostsUpdated }
  })
}

function without<T>(
  record: Partial<Record<AgentId, T>>,
  agentId: AgentId,
): Partial<Record<AgentId, T>> {
  if (!(agentId in record)) return record
  return Object.fromEntries(Object.entries(record).filter(([id]) => id !== agentId))
}

/** A sign-in this window started: its page once the agent handed one over, else null. */
interface StartedSignIn {
  token: number
  page: string | null
  cancelled: boolean
}

/**
 * The agents' sign-ins this window started, by host and agent. Another host's events reach every
 * window of the app, so only the window that asked opens the page.
 */
const useStartedSignIns = create<{ started: Record<string, StartedSignIn> }>()(() => ({
  started: {},
}))

let signInToken = 0

const signInKey = (hostId: string | null, agentId: AgentId): string => `${hostId ?? ''}\n${agentId}`

function setStarted(
  key: string,
  change: (current: StartedSignIn | undefined) => StartedSignIn | null,
) {
  useStartedSignIns.setState((state) => {
    const next = change(state.started[key])
    const started = { ...state.started }
    if (next) started[key] = next
    else delete started[key]
    return { started }
  })
}

/**
 * Signs an agent in with one of its own methods. A page it hands over opens on this device; false
 * when the sign-in was cancelled here.
 */
export async function signInAgent(
  hostId: string | null,
  agentId: AgentId,
  methodId: string,
): Promise<boolean> {
  const key = signInKey(hostId, agentId)
  const token = ++signInToken
  setStarted(key, () => ({ token, page: null, cancelled: false }))
  try {
    await hostAt(hostId, 'agents.authenticate', { agentId, methodId })
    return true
  } catch (e) {
    if (useStartedSignIns.getState().started[key]?.cancelled) return false
    throw e
  } finally {
    setStarted(key, (current) => (current?.token === token ? null : (current ?? null)))
  }
}

/** Stops the agent's sign-in this window started. */
export async function cancelAgentSignIn(hostId: string | null, agentId: AgentId): Promise<void> {
  const key = signInKey(hostId, agentId)
  setStarted(key, (current) => (current ? { ...current, cancelled: true } : null))
  await hostAt(hostId, 'agents.cancelSignIn', { agentId })
}

/** Explicitly clears expired local credentials for an agent so the user can sign in cleanly. */
export async function clearAgentCredentials(
  hostId: string | null,
  agentId: AgentId,
): Promise<void> {
  const key = signInKey(hostId, agentId)
  setStarted(key, (current) => (current ? { ...current, cancelled: true } : null))
  await hostAt(hostId, 'agents.clearCredentials', { agentId })
}

/**
 * The account a sign-in the agent shares with its vendor's apps was changed to outside Kettu; null
 * when the user knows it, or has accepted it with `accept`. A host that cannot say, as an older
 * one, never holds a message back.
 */
export async function checkSharedAccount(
  hostId: string | null,
  agentId: AgentId,
  accept?: string,
): Promise<string | null> {
  return hostAt(hostId, 'agents.checkSharedAccount', {
    agentId,
    ...(accept !== undefined ? { accept } : {}),
  }).then(
    ({ account }) => account,
    () => null,
  )
}

/** `agents.signInLink`: opens the page in this device's browser, if this window asked for it. */
export function receiveSignInLink(hostId: string | null, agentId: AgentId, url: string): void {
  const key = signInKey(hostId, agentId)
  const current = useStartedSignIns.getState().started[key]
  const protocol = URL.parse(url)?.protocol
  if (!current || current.cancelled || (protocol !== 'https:' && protocol !== 'http:')) return
  setStarted(key, () => ({ ...current, page: url }))
  openSignInPage(url)
}

/** Opens a sign-in page in a new tab of the browser, the system's on the desktop. */
export function openSignInPage(url: string): void {
  window.open(url, '_blank', 'noreferrer')
}

/** The page the agent's sign-in this window started handed over, while it waits; else null. */
export function useSignInPage(hostId: string | null, agentId: AgentId): string | null {
  return useStartedSignIns((state) => {
    const started = state.started[signInKey(hostId, agentId)]
    return started && !started.cancelled ? started.page : null
  })
}

/** Runs an install or update request; true when it finished, false when it failed. */
async function taskRequest(
  store: AgentsStoreHook,
  agentId: AgentId,
  kind: AgentTask['kind'],
  request: () => Promise<unknown>,
): Promise<boolean> {
  const { setState, getState } = store
  setState((state) => ({ taskErrors: without(state.taskErrors, agentId) }))
  try {
    await request()
    return true
  } catch (e) {
    if (getState().byId[agentId]?.task?.state !== 'failed') {
      const message = errorMessage(e)
      setState((state) => ({ taskErrors: { ...state.taskErrors, [agentId]: { kind, message } } }))
    }
    return false
  }
}

/**
 * Whether the agent can follow a terminal, as its host says. An older host does not say and tells
 * the agent of every run, so it counts as able.
 */
export function followsTerminals(
  state: Pick<AgentsStore, 'byId' | 'order' | 'hosts'>,
  agentId: AgentId | undefined,
  hostId: string | null,
): boolean {
  if (agentId === undefined) return true
  return agentsOn(state, hostId).byId[agentId]?.followsTerminals !== false
}

/** The agent's name on the host named; a removed agent's sessions name its harness. */
export function agentName(agentId: AgentId, hostId: string | null = null): string {
  const byId = agentsOn(useAgentsStore.getState(), hostId).byId
  const listed = Object.hasOwn(byId, agentId) ? byId[agentId]?.name : undefined
  const harness = harnessOf(agentId)
  const known = Object.hasOwn(AGENT_NAMES, harness) ? AGENT_NAMES[harness] : undefined
  const service = externalProvider(agentId)
  if (service) return EXTERNAL_NAMES[service]
  return (
    listed ??
    // 本机智能体的自定义名称保存在 settings 中，状态尚未加载完成前可先行回退。
    (hostId === null ? configuredAgentName(agentId) : undefined) ??
    known ??
    agentId
  )
}

function configuredAgentName(agentId: AgentId): string | undefined {
  const { settings } = useSettingsStore.getState()
  if (isDefaultAgent(agentId)) return settings.agents[agentId]?.name
  return settings.addedAgents.find((agent) => agent.id === agentId)?.name
}

export const AGENT_NAMES: Record<HarnessId, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  opencode: 'OpenCode',
  pi: 'Pi',
  auggie: 'Auggie CLI',
  codebuddy: 'Codebuddy Code',
  deepagents: 'DeepAgents',
  dimcode: 'DimCode',
  dirac: 'Dirac',
  glm: 'GLM Agent',
  nova: 'Nova',
  qoder: 'Qoder CLI',
  'qoder-cn': 'Qoder CN',
  sigit: 'siGit Code',
  agoragentic: 'Agoragentic',
  autohand: 'Autohand Code',
  bob: 'Bob',
  minimax: 'MiniMax Code',
  cursor: 'Cursor',
  kimi: 'Kimi Code',
  amp: 'Amp',
  goose: 'goose',
  kilo: 'Kilo Code',
  gemini: 'Gemini CLI',
  copilot: 'GitHub Copilot',
  qwen: 'Qwen Code',
  grok: 'Grok',
  cline: 'Cline',
  droid: 'Factory Droid',
  omp: 'OMP',
  hermes: 'Hermes Agent',
  muse: 'Muse Code',
  codewhale: 'CodeWhale',
  deepseek: 'DeepSeek Harness',
  harn: 'Harn',
  kimchi: 'Kimchi',
  antigravity: 'Google Antigravity',
  devin: 'Devin',
  'cortex-code': 'Cortex Code',
  'corust-agent': 'Corust Agent',
  'crow-cli': 'crow-cli',
  junie: 'Junie',
  'mistral-vibe': 'Mistral Vibe',
  poolside: 'Poolside',
  stakpak: 'Stakpak',
  vtcode: 'VT Code',
  'fast-agent': 'fast-agent',
  minion: 'Minion Code',
  zcode: 'ZCode',
  kiro: 'Kiro CLI',
  trae: 'TRAE CLI',
  deveco: 'DevEco Code',
  doubao: 'Doubao CLI',
  'gitlab-duo': 'GitLab Duo',
  plugin: 'Plugins',
  external: 'External account',
  'fake-agent': 'Fake agent',
}

/** What is kept by agent for a task of its harness, whichever of the harness's agents asked for it. */
export function ofHarness<T>(
  byAgent: Partial<Record<AgentId, T>>,
  harness: HarnessId,
): T | undefined {
  if (byAgent[harness] !== undefined) return byAgent[harness]
  const id = (Object.keys(byAgent) as AgentId[]).find((key) => harnessOf(key) === harness)
  return id && byAgent[id]
}

/** Registered agents, including those from older hosts that do not report registration. */
export function usableAgents(order: AgentId[], byId: AgentsStore['byId']): AgentStatus[] {
  return order.map((id) => byId[id]).filter((s): s is AgentStatus => !!s && s.registered !== false)
}

/** The catalog stays available when its default configuration has no registered agent. */
export function harnessStatuses(order: AgentId[], byId: AgentsStore['byId']): AgentStatus[] {
  return order.map((id) => byId[id]).filter((s): s is AgentStatus => !!s?.isDefault)
}

export function addableHarnesses(order: AgentId[], byId: AgentsStore['byId']): AgentStatus[] {
  return harnessStatuses(order, byId).filter(
    (s) =>
      s.uninstalled !== true &&
      hasProgram(s) &&
      !awaitsPackage(s) &&
      (s.registered === false || MULTI_AGENT_HARNESSES.includes(s.harnessId)),
  )
}

/** The agents the agent menu lists: those on installed harnesses, but no hidden or turned-off agent. */
export function menuAgents(order: AgentId[], byId: AgentsStore['byId']): AgentStatus[] {
  return usableAgents(order, byId).filter((s) => isRunnableHarness(s) && !s.hidden && !s.disabled)
}

export { awaitsPackage, hasProgram, isInstalled, isRunnableHarness }
