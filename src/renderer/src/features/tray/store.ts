// The menu bar panel's state, and what it follows: only while the panel shows. Opening subscribes
// to the few things it draws and reads them once; hiding drops every subscription and every read
// still under way, keeping the last content to draw at the next opening.

import { create } from 'zustand'
import type { AgentStatus, HostEvent } from '@shared/agent-host'
import { filterValidAgentStatuses, hasValidAgentId } from '@shared/agents'
import type { IslandState } from '@shared/island'
import type { Locale } from '@shared/locale'
import { formatPortErrorMessage, type PortConnectionState } from '@shared/port-rpc'
import { PlacedEntries, type PlacedEntry } from '@shared/plugin-placed'
import { isPluginSlotKey, type PluginSlotKey } from '@shared/plugin-slot-key'
import type { RemoteStatus } from '@shared/remote/status'
import type { RoutineView } from '@shared/routines'
import type { SettingsFile } from '@shared/settings'
import type { ThemesState } from '@shared/themes'
import {
  cloneTrayWidgets,
  type TrayHostAgents,
  type TrayPanelApi,
  type TraySwitch,
  type TraySwitchAction,
  type TrayWidgetItem,
} from '@shared/tray'
import type { UsageScope, UsageStatus, UsageSummary } from '@shared/usage'
import { dueReads, trayUsageBounds, withRun } from './model'

/** One range's last read, tagged with the source and local day it was requested for. */
export interface TrayUsageSlice {
  /** `${scope}:${todayStart}` the summary, readAt and error belong to. */
  key: string | null
  /** Local day start the summary's bounds were computed from. */
  todayStart: number | null
  summary: UsageSummary | null
  readAt: number | null
  /** Request key currently in flight for this range. */
  loadingKey: string | null
  error: string | null
  errorKey: string | null
}

const EMPTY_SLICE: TrayUsageSlice = {
  key: null,
  todayStart: null,
  summary: null,
  readAt: null,
  loadingKey: null,
  error: null,
  errorKey: null,
}

/** The usage source the current settings ask for. */
export function usageScopeOf(settings: SettingsFile | null): UsageScope {
  return settings?.usage?.fromComputer === false ? 'kettu' : 'computer'
}

/** Request key for one range read: source and the local day the window is anchored on. */
export function trayUsageKey(scope: UsageScope, todayStart: number): string {
  return `${scope}:${todayStart}`
}

export interface TrayUsageDisplay {
  summary: UsageSummary | null
  /** Local day start the displayed summary was read for, or null when none matches. */
  todayStart: number | null
  loading: boolean
  error: string | null
  /** True when an earlier read of the same range and source is kept after a failed refresh. */
  stale: boolean
  readAt: number | null
}

/** Picks what one range shows for the current source and local day. */
export function trayUsageDisplay(
  slice: TrayUsageSlice,
  scope: UsageScope,
  todayStart: number,
): TrayUsageDisplay {
  const key = trayUsageKey(scope, todayStart)
  const matches = slice.key === key && slice.summary !== null
  const error = slice.errorKey === key ? slice.error : null
  const loading =
    slice.loadingKey === key ||
    (slice.key !== key && slice.errorKey !== key && slice.loadingKey === null)
  return {
    summary: matches ? slice.summary : null,
    todayStart: matches ? slice.todayStart : null,
    loading,
    error,
    stale: error !== null && matches,
    readAt: matches ? slice.readAt : null,
  }
}

export interface TrayState {
  /** The panel shows; while it is hidden nothing is followed and nothing is read. */
  shown: boolean
  connection: PortConnectionState | null
  /** The agent host runs without answering. */
  silent: boolean
  settings: SettingsFile | null
  themes: ThemesState | null
  remote: RemoteStatus | null
  island: IslandState | null
  agents: AgentStatus[]
  hostAgents: TrayHostAgents[]
  routines: Record<string, RoutineView>
  usageToday: TrayUsageSlice
  usageWeek: TrayUsageSlice
  usageStatus: UsageStatus | null
  /** The tiles plugins offer, with what those on the panel show. */
  tiles: PlacedEntry[]
  /** Remote access is starting again after a failure, until it next reports. */
  remoteRetrying: boolean
  /** The language the panel shows, once its strings are read. */
  language: Locale | null
}

const INITIAL: TrayState = {
  shown: true,
  connection: null,
  silent: false,
  settings: null,
  themes: null,
  remote: null,
  island: null,
  agents: [],
  hostAgents: [],
  routines: {},
  usageToday: EMPTY_SLICE,
  usageWeek: EMPTY_SLICE,
  usageStatus: null,
  tiles: [],
  remoteRetrying: false,
  language: null,
}

export type TrayStore = ReturnType<typeof createTrayStore>

export function createTrayStore() {
  return create<TrayState>()(() => INITIAL)
}

export const useTrayStore = createTrayStore()

/** How long a retry of remote access shows as starting when no report follows it. */
const RETRY_SHOWN_MS = 10_000

type Read = 'settings' | 'themes' | 'remote' | 'island' | 'hostAgents'

export interface TrayController {
  open(): void
  close(): void
  toggle(which: TraySwitch, action: TraySwitchAction): void
  saveWidgets(widgets: TrayWidgetItem[]): void
  refreshUsage(): void
  /** Re-reads when the local day rolled over while the panel stayed open. */
  syncClock(at: number): void
}

function hasUsageWidget(settings: SettingsFile | null): boolean {
  const widgets = settings?.appearance?.trayWidgets
  return Array.isArray(widgets) && widgets.some((w) => w.kind === 'usage')
}

/** The plugins' tiles on the panel. */
function pinnedTiles(settings: SettingsFile | null): PluginSlotKey[] {
  const widgets = settings?.appearance?.trayWidgets
  return Array.isArray(widgets) ? widgets.map(({ kind }) => kind).filter(isPluginSlotKey) : []
}

export function trayController(
  api: TrayPanelApi,
  store: TrayStore = useTrayStore,
  now: () => number = Date.now,
): TrayController {
  let stops: (() => void)[] = []
  let opening = 0
  // What changed since this opening began: a read that answers later must not undo it.
  let changed = new Set<Read>()
  // Events that came while the host's lists were being read, applied over them once they arrive.
  let held: HostEvent[] | null = null
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  let todayReadSeq = 0
  let weekReadSeq = 0
  let statusReadSeq = 0
  let requestedKey: string | null = null

  const tiles = new PlacedEntries({
    slot: 'tray.widget',
    request: (method, params) => api.agents.request(method, params),
    changed: (entries) => store.setState({ tiles: entries }),
    warn: (error) => console.warn('The menu bar panel could not read a tile of a plugin', error),
  })
  let followed: string | null = null

  /** Follows the plugins' tiles that are on the panel now; again only once those change. */
  function followTiles(again = false): void {
    const pinned = pinnedTiles(store.getState().settings)
    if (!again && followed === pinned.join()) return
    followed = pinned.join()
    void tiles.follow(pinned)
  }

  const set = (read: Read, patch: Partial<TrayState>): void => {
    changed.add(read)
    store.setState(patch)
    if (read === 'settings' && followed !== null) followTiles()
  }

  function receive(event: HostEvent): void {
    tiles.event(event)
    if (held) held.push(event)
    apply(event)
  }

  function apply(event: HostEvent): void {
    const state = store.getState()
    switch (event.type) {
      case 'agent.status':
        if (!hasValidAgentId(event.status)) return
        store.setState({
          agents: [...state.agents.filter((a) => a.id !== event.status.id), event.status],
        })
        return
      case 'agent.removed':
        store.setState({ agents: state.agents.filter((a) => a.id !== event.agentId) })
        return
      case 'routine.changed':
        store.setState({ routines: { ...state.routines, [event.routine.id]: event.routine } })
        return
      case 'routine.removed': {
        const routines = { ...state.routines }
        delete routines[event.routineId]
        store.setState({ routines })
        return
      }
      case 'routine.run': {
        const routine = state.routines[event.run.routineId]
        if (routine) {
          store.setState({
            routines: { ...state.routines, [routine.id]: withRun(routine, event.run) },
          })
        }
        return
      }
      case 'usage.status': {
        const prevScanning = Boolean(state.usageStatus?.scanning)
        const nextScanning = Boolean(event.status.scanning)
        store.setState({ usageStatus: event.status })
        // Refresh usage figures right after a background log scan finishes.
        if (prevScanning && !nextScanning && hasUsageWidget(store.getState().settings)) {
          const current = opening
          void readUsage(() => current === opening)
        }
      }
    }
  }

  /** Reads the host's agents and routines; false when the host could not answer. */
  async function readHost(live: () => boolean): Promise<boolean> {
    held = []
    try {
      const [agents, list] = await Promise.all([
        api.agents.request('agents.list', undefined),
        api.agents.request('routines.list', undefined),
      ])
      if (!live()) return false
      const events = held
      held = null
      store.setState({
        agents: filterValidAgentStatuses<AgentStatus>(agents),
        routines: Object.fromEntries(list.routines.map((routine) => [routine.id, routine])),
      })
      for (const event of events) apply(event)
      return true
    } catch (error) {
      if (live()) console.warn('The menu bar panel could not read the agent host', error)
      return false
    } finally {
      if (live()) held = null
    }
  }

  /** Reads today's hourly and 7-day usage summaries + scan status when the Usage widget is shown. */
  async function readUsage(live: () => boolean, force = false): Promise<void> {
    const settings = store.getState().settings
    const scope = usageScopeOf(settings)
    const bounds = trayUsageBounds(now())
    const todayStart = bounds.todayStart
    const key = trayUsageKey(scope, todayStart)
    const current = store.getState()
    if (
      !force &&
      requestedKey === key &&
      current.usageToday.loadingKey === key &&
      current.usageWeek.loadingKey === key
    ) {
      return
    }
    requestedKey = key
    const todaySeq = ++todayReadSeq
    const weekSeq = ++weekReadSeq
    const statusSeq = ++statusReadSeq
    store.setState({
      usageToday: { ...current.usageToday, loadingKey: key, error: null, errorKey: null },
      usageWeek: { ...current.usageWeek, loadingKey: key, error: null, errorKey: null },
    })
    void api.agents
      .request('usage.status', undefined)
      .then((status) => {
        if (live() && statusSeq === statusReadSeq) store.setState({ usageStatus: status })
      })
      .catch(() => {})
    const readSlice = (
      which: 'usageToday' | 'usageWeek',
      seq: number,
      params: { dayStarts: number[]; from: number; to: number; scope: UsageScope },
    ): void => {
      void api.agents.request('usage.summary', params).then(
        (summary) => {
          if (!live() || seq !== (which === 'usageToday' ? todayReadSeq : weekReadSeq)) return
          const slice: TrayUsageSlice = {
            key,
            todayStart,
            summary,
            readAt: now(),
            loadingKey: null,
            error: null,
            errorKey: null,
          }
          store.setState(which === 'usageToday' ? { usageToday: slice } : { usageWeek: slice })
        },
        (error: unknown) => {
          if (!live() || seq !== (which === 'usageToday' ? todayReadSeq : weekReadSeq)) return
          const prev = store.getState()[which]
          const message = formatPortErrorMessage(error)
          console.warn(`The menu bar panel could not read usage (${which})`, error)
          store.setState(
            which === 'usageToday'
              ? {
                  usageToday: {
                    ...prev,
                    loadingKey: prev.loadingKey === key ? null : prev.loadingKey,
                    error: message,
                    errorKey: key,
                  },
                }
              : {
                  usageWeek: {
                    ...prev,
                    loadingKey: prev.loadingKey === key ? null : prev.loadingKey,
                    error: message,
                    errorKey: key,
                  },
                },
          )
        },
      )
    }
    readSlice('usageToday', todaySeq, {
      dayStarts: bounds.todayHours,
      from: bounds.todayStart,
      to: bounds.todayEnd,
      scope,
    })
    readSlice('usageWeek', weekSeq, {
      dayStarts: bounds.weekDays,
      from: bounds.weekStart,
      to: bounds.todayEnd,
      scope,
    })
  }

  /** Reads again the accounts whose limits are old, as far as main lets this opening. */
  async function readLimits(live: () => boolean): Promise<void> {
    const { agents, hostAgents } = store.getState()
    const due = dueReads(agents, hostAgents, now())
    if (due.size === 0) return
    const allowed = await api.tray.limitsDue([...due.keys()])
    if (!live()) return
    for (const key of allowed) {
      const agentId = due.get(key)
      if (!agentId) continue
      api.agents
        .request('agents.refreshLimits', { agentId })
        .catch((error: unknown) => console.warn('Could not read the plan limits', error))
    }
  }

  async function readAll(live: () => boolean): Promise<void> {
    const keep =
      <T>(read: Read, patch: (value: T) => Partial<TrayState>) =>
      (value: T) => {
        if (live() && !changed.has(read)) store.setState(patch(value))
      }
    const warn = (what: string) => (error: unknown) => {
      if (live()) console.warn(`The menu bar panel could not read ${what}`, error)
    }
    const settingsRead = api.settings.get().then(
      keep('settings', (settings) => ({ settings })),
      warn('settings'),
    )
    void api.themes.get().then(
      keep('themes', (themes) => ({ themes })),
      warn('the themes'),
    )
    void api.remote.status().then(
      keep('remote', (remote) => ({ remote })),
      warn('remote access'),
    )
    void api.island.status().then(
      keep('island', (island) => ({ island })),
      warn('the island'),
    )
    const others = api.tray.hostAgents().then(
      keep('hostAgents', (hostAgents) => ({ hostAgents })),
      warn('other hosts'),
    )
    const [read] = await Promise.all([readHost(live), others, settingsRead])
    if (!read || !live()) return
    followTiles()
    const followups: Promise<void>[] = [readLimits(live)]
    if (hasUsageWidget(store.getState().settings)) followups.push(readUsage(live))
    await Promise.all(followups)
  }

  function open(): void {
    if (stops.length > 0) return
    const current = ++opening
    const live = () => current === opening
    changed = new Set()
    requestedKey = null
    store.setState({ shown: true })
    stops = [
      api.settings.onChanged((settings) => {
        const hadUsage = hasUsageWidget(store.getState().settings)
        const prevScope = store.getState().settings?.usage?.fromComputer
        set('settings', { settings })
        if (hasUsageWidget(settings) && (!hadUsage || prevScope !== settings.usage?.fromComputer)) {
          void readUsage(live)
        }
      }),
      api.themes.onChanged((themes) => set('themes', { themes })),
      api.remote.onChanged((remote) => {
        if (retryTimer) clearTimeout(retryTimer)
        retryTimer = null
        set('remote', { remote, remoteRetrying: false })
      }),
      api.island.onChanged((island) => set('island', { island })),
      api.tray.onHostAgentsChanged((hostAgents) => set('hostAgents', { hostAgents })),
      api.agents.onEvent(receive),
      api.agents.onSilent((since) => store.setState({ silent: since !== null })),
      api.agents.onConnection((connection) => {
        const before = store.getState().connection
        store.setState({ connection })
        // A host that came back after a restart is read again; the first connection is read below.
        if (connection === 'connected' && before !== null && before !== 'connected') {
          void readHost(live).then((ok) => {
            if (ok && live()) followTiles(true)
            if (ok && live() && hasUsageWidget(store.getState().settings)) void readUsage(live)
          })
        }
      }),
    ]
    void readAll(live)
  }

  function close(): void {
    opening++
    held = null
    for (const stop of stops) stop()
    stops = []
    tiles.stop()
    followed = null
    if (retryTimer) clearTimeout(retryTimer)
    retryTimer = null
    requestedKey = null
    const state = store.getState()
    store.setState({
      shown: false,
      connection: null,
      remoteRetrying: false,
      usageToday: { ...state.usageToday, loadingKey: null },
      usageWeek: { ...state.usageWeek, loadingKey: null },
    })
  }

  function toggle(which: TraySwitch, action: TraySwitchAction): void {
    if (which === 'remote' && action === 'retry') {
      store.setState({ remoteRetrying: true })
      if (retryTimer) clearTimeout(retryTimer)
      retryTimer = setTimeout(() => {
        retryTimer = null
        store.setState({ remoteRetrying: false })
      }, RETRY_SHOWN_MS)
    }
    api.tray
      .toggle(which, action)
      .catch((error: unknown) => console.warn(`Could not switch ${which}`, error))
  }

  function saveWidgets(widgets: TrayWidgetItem[]): void {
    const nextWidgets = cloneTrayWidgets(widgets)
    const current = store.getState().settings
    const hadUsage = hasUsageWidget(current)
    if (current) {
      set('settings', {
        settings: {
          ...current,
          appearance: {
            ...current.appearance,
            trayWidgets: nextWidgets,
          },
        },
      })
    }
    const openId = opening
    if (!hadUsage && nextWidgets.some((w) => w.kind === 'usage')) {
      void readUsage(() => openId === opening)
    }
    api.tray
      .saveWidgets(nextWidgets)
      .catch((error: unknown) => console.warn('Could not save tray widgets', error))
  }

  function refreshUsage(): void {
    const openId = opening
    void readUsage(() => openId === opening, true)
  }

  function syncClock(at: number): void {
    if (stops.length === 0) return
    const state = store.getState()
    if (!state.shown || !hasUsageWidget(state.settings)) return
    const key = trayUsageKey(usageScopeOf(state.settings), trayUsageBounds(at).todayStart)
    if (requestedKey === key) return
    const openId = opening
    void readUsage(() => openId === opening)
  }

  return { open, close, toggle, saveWidgets, refreshUsage, syncClock }
}
