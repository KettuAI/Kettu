import { useMemo, useState, useSyncExternalStore } from 'react'
import { ONLINE_HOSTS_FILTER } from '@shared/host-workspaces'
import { updateTask } from '@renderer/features/tasks/actions'
import { useBotsStore } from '@renderer/stores/bots'
import {
  isAway,
  otherHosts,
  shownHosts,
  useHostsStore,
  useOtherHosts,
} from '@renderer/stores/hosts'
import { useLaunchLists } from '@renderer/stores/launch-lists'
import { useProjectsStore } from '@renderer/stores/projects'
import {
  activityBucketVersion,
  markSessionsRead,
  useSessionsStore,
} from '@renderer/stores/sessions'
import { useSettingsStore } from '@renderer/stores/settings'
import { isSideNarrow, shownSides, topFloatId, useSidesStore } from '@renderer/stores/sides'
import { useTasksStore } from '@renderer/stores/tasks'
import { shownDoc, shownLayoutSessions, shownPanel, useViewStore } from '@renderer/stores/view'
import {
  activityItems,
  collectAllUnread,
  countActivityItems,
  countActivitySessions,
  keepSameActivityItems,
  sameActivityCounts,
  shownBotChatSessionId,
  type ActivityCounts,
  type ActivityItem,
} from './activity-sessions'
import { showsHostAcrossHosts } from './host-pill-model'

/** Active foreground Bot ID (empty string when Settings is open or main view is not a Bot page). */
function activeBotIdKey(state: ReturnType<typeof useViewStore.getState>): string {
  if (state.settings.open) return ''
  return state.main.kind === 'bot' ? state.main.botId : ''
}

/** Stable newline-joined key of session IDs currently visible in front. */
function activeSessionIdsKey(state: ReturnType<typeof useViewStore.getState>): string {
  if (state.settings.open) return ''
  const ids = shownLayoutSessions(state)
  if (state.main.kind === 'session' && !ids.includes(state.main.sessionId)) {
    return ids.length > 0 ? `${ids.join('\n')}\n${state.main.sessionId}` : state.main.sessionId
  }
  return ids.join('\n')
}

/** Active foreground workflow task ID (empty string when Settings is open or main view is not a task). */
function activeTaskIdKey(state: ReturnType<typeof useViewStore.getState>): string {
  if (state.settings.open) return ''
  return state.main.kind === 'task' ? state.main.taskId : ''
}

interface ActivityOptions {
  projects: ReturnType<typeof useProjectsStore.getState>['projects']
  hosts: (string | null)[] | null
  away: string[]
  activeIds: ReadonlySet<string> | undefined
  activeTaskIds: ReadonlySet<string> | undefined
  bots: ReturnType<typeof useBotsStore.getState>['byId']
  requestsById: ReturnType<typeof useBotsStore.getState>['requestsById']
}

type OtherHosts = ReturnType<typeof otherHosts>

const hostsShown = (
  others: OtherHosts,
  hostFilter: ActivityInputs['hostFilter'],
  hostOrder: ActivityInputs['hostOrder'],
  hostWorkspaces: ActivityInputs['hostWorkspaces'],
): (string | null)[] | null =>
  others.length > 0 ? shownHosts(others, hostFilter, hostOrder, hostWorkspaces) : null

const awayHostIds = (others: OtherHosts): string[] =>
  others.filter((host) => isAway(host.connection)).map((host) => host.id)

/** The sessions in front, their side chats in view and the shown Bot chat, as one set. */
function activeIdSet(
  activeKey: string,
  activeSideKey: string,
  activeBotSessionId: string,
): ReadonlySet<string> | undefined {
  const ids = activeKey ? activeKey.split('\n') : []
  if (activeSideKey) {
    for (const sideId of activeSideKey.split('\n')) {
      if (sideId) ids.push(sideId)
    }
  }
  if (activeBotSessionId) ids.push(activeBotSessionId)
  return ids.length > 0 ? new Set(ids) : undefined
}

const taskIdSet = (activeTaskKey: string): ReadonlySet<string> | undefined =>
  activeTaskKey ? new Set([activeTaskKey]) : undefined

function panelSideVisibilityKey(state: ReturnType<typeof useViewStore.getState>): string {
  if (state.settings.open) return ''
  const panel = shownPanel(state)
  if (!panel) return ''
  const pane = state.sidePane[panel] ?? ''
  const doc = pane === 'side' ? (state.sideDoc[panel] ?? '') : ''
  return `${panel}\0${pane}\0${doc}\0${state.sidePaneMaximized ? '1' : '0'}`
}

/** Stable newline-joined key of side chats visible over `activeKey` sessions (floats or active panel tab). */
function activeSideIdsKey(
  activeKey: string,
  bySession: ReturnType<typeof useSidesStore.getState>['bySession'],
  view: ReturnType<typeof useViewStore.getState>,
): string {
  if (!activeKey) return ''
  const ids = activeKey.split('\n')
  const activePanel = view.settings.open ? null : shownPanel(view)
  const panelOpen = activePanel !== null && view.sidePane[activePanel] !== undefined
  const narrow = isSideNarrow()
  const floatsCovered = panelOpen && (view.sidePaneMaximized || narrow)
  const openSides: string[] = []
  for (const id of ids) {
    if (!floatsCovered) {
      const win = bySession[id]
      if (win) {
        const floatList = narrow
          ? (() => {
              const top = topFloatId(win)
              return top ? [top] : []
            })()
          : win.floats
        for (const sideId of floatList) {
          if (!openSides.includes(sideId)) openSides.push(sideId)
        }
      }
    }
    if (activePanel === id) {
      const doc = shownDoc(view, id)
      if (doc?.kind === 'side' && !openSides.includes(doc.id)) {
        openSides.push(doc.id)
      }
    }
  }
  return openSides.join('\n')
}

/** Collects Activity scope: projects, visible hosts, foreground sessions/Bot chats, and Bot state. */
function useActivityOptions(): ActivityOptions {
  const projects = useProjectsStore((s) => s.projects)
  const bots = useBotsStore((s) => s.byId)
  const requestsById = useBotsStore((s) => s.requestsById)
  const others = useOtherHosts()
  const hostFilter = useViewStore((s) => s.hostFilter)
  const hostOrder = useViewStore((s) => s.hostOrder)
  const hostWorkspaces = useSettingsStore((s) => s.settings.hostWorkspaces)
  const activeKey = useViewStore(activeSessionIdsKey)
  const panelSideKey = useViewStore(panelSideVisibilityKey)
  const activeSideKey = useSidesStore((s) => {
    void panelSideKey
    return activeSideIdsKey(activeKey, s.bySession, useViewStore.getState())
  })
  const activeTaskKey = useViewStore(activeTaskIdKey)
  const activeBotId = useViewStore(activeBotIdKey)
  const activeBotSessionId = useBotsStore((s) =>
    activeBotId ? (shownBotChatSessionId(s.byId[activeBotId], s.chatShown) ?? '') : '',
  )

  const hosts = useMemo(
    () => hostsShown(others, hostFilter, hostOrder, hostWorkspaces),
    [others, hostFilter, hostOrder, hostWorkspaces],
  )
  const away = useMemo(() => awayHostIds(others), [others])
  const activeIds = useMemo(
    () => activeIdSet(activeKey, activeSideKey, activeBotSessionId),
    [activeKey, activeSideKey, activeBotSessionId],
  )
  const activeTaskIds = useMemo(() => taskIdSet(activeTaskKey), [activeTaskKey])
  return useMemo(
    () => ({ projects, hosts, away, activeIds, activeTaskIds, bots, requestsById }),
    [projects, hosts, away, activeIds, activeTaskIds, bots, requestsById],
  )
}

/** Reuses unchanged ActivityItem references across sessions commits so memoized rows skip renders. */
function useKeptActivityItems(next: ActivityItem[]): ActivityItem[] {
  const [kept, setKept] = useState({ from: next, items: next })
  if (kept.from === next) return kept.items
  const items = keepSameActivityItems(kept.items, next)
  setKept({ from: next, items })
  return items
}

/**
 * Active and unarchived completed sessions & workflow tasks scoped to the sidebar's visible
 * hosts (this computer plus connected remote hosts), along with unified bucket counts.
 */
export function useActivitySessions(visitedIds?: ReadonlySet<string>): {
  items: ActivityItem[]
  counts: ActivityCounts
  showHost: boolean
  activeIds: ReadonlySet<string> | undefined
  activeTaskIds: ReadonlySet<string> | undefined
} {
  const byId = useSessionsStore((s) => s.byId)
  const tasks = useTasksStore((s) => s.summaries)
  const taskHosts = useTasksStore((s) => s.hosts)
  const options = useActivityOptions()
  const rawItems = useMemo(
    () => activityItems(byId, tasks, options.projects, { ...options, taskHosts, visitedIds }),
    [byId, tasks, taskHosts, options, visitedIds],
  )
  const items = useKeptActivityItems(rawItems)
  const counts = useMemo(
    () => countActivitySessions(items, options.activeIds, options.activeTaskIds),
    [items, options.activeIds, options.activeTaskIds],
  )

  return {
    items,
    counts,
    showHost: showsHostAcrossHosts(options.hosts),
    activeIds: options.activeIds,
    activeTaskIds: options.activeTaskIds,
  }
}

export function markCompletedRead({ sessionIds, taskIds }: ReturnType<typeof collectAllUnread>) {
  if (sessionIds.length > 0) void markSessionsRead(sessionIds)
  for (const id of taskIds) void updateTask(id, { unread: false }).catch(() => {})
}

export function markAllRead(): void {
  const inputs = activityInputs()
  const { tasks, taskHosts, projects, bots, requestsById, others } = inputs
  const hosts = shownHosts(others, ONLINE_HOSTS_FILTER, inputs.hostOrder, inputs.hostWorkspaces)
  const activeIds = activeIdSet(inputs.activeKey, inputs.activeSideKey, inputs.activeBotSessionId)
  const activeTaskIds = taskIdSet(inputs.activeTaskKey)
  const { byId } = useSessionsStore.getState()
  const scope = { hosts, bots, requestsById, activeIds, activeTaskIds, taskHosts }
  markCompletedRead(collectAllUnread(byId, tasks, projects, scope))
}

/** All that decides what Activity lists, as the stores hold it now. */
export interface ActivityInputs {
  /** Moves with every change of a session that can change its bucket or whether it is listed. */
  bucketVersion: number
  tasks: ReturnType<typeof useTasksStore.getState>['summaries']
  taskHosts: ReturnType<typeof useTasksStore.getState>['hosts']
  projects: ReturnType<typeof useProjectsStore.getState>['projects']
  bots: ReturnType<typeof useBotsStore.getState>['byId']
  requestsById: ReturnType<typeof useBotsStore.getState>['requestsById']
  others: OtherHosts
  hostFilter: ReturnType<typeof useViewStore.getState>['hostFilter']
  hostOrder: ReturnType<typeof useViewStore.getState>['hostOrder']
  hostWorkspaces: ReturnType<typeof useSettingsStore.getState>['settings']['hostWorkspaces']
  activeKey: string
  activeSideKey: string
  activeTaskKey: string
  activeBotSessionId: string
}

let lastInputs: ActivityInputs | null = null

/** Read from the stores outside React; the same object until one of its parts changes. */
export function activityInputs(): ActivityInputs {
  const { summaries: tasks, hosts: taskHosts } = useTasksStore.getState()
  const { byId: bots, requestsById, chatShown } = useBotsStore.getState()
  const view = useViewStore.getState()
  const activeKey = activeSessionIdsKey(view)
  const activeBotId = activeBotIdKey(view)
  const next: ActivityInputs = {
    bucketVersion: activityBucketVersion(useSessionsStore.getState().byId),
    tasks,
    taskHosts,
    projects: useProjectsStore.getState().projects,
    bots,
    requestsById,
    others: otherHosts(useHostsStore.getState()),
    hostFilter: view.hostFilter,
    hostOrder: view.hostOrder,
    hostWorkspaces: useSettingsStore.getState().settings.hostWorkspaces,
    activeKey,
    activeSideKey: activeSideIdsKey(activeKey, useSidesStore.getState().bySession, view),
    activeTaskKey: activeTaskIdKey(view),
    activeBotSessionId: activeBotId
      ? (shownBotChatSessionId(bots[activeBotId], chatShown) ?? '')
      : '',
  }
  const last = lastInputs
  const keys = Object.keys(next) as (keyof ActivityInputs)[]
  if (last && keys.every((key) => last[key] === next[key])) return last
  lastInputs = next
  return next
}

/** Calls back on every change of a store that `activityInputs` reads. */
export function subscribeActivityInputs(listener: () => void): () => void {
  const unsubs = [
    useSessionsStore.subscribe(listener),
    useSidesStore.subscribe(listener),
    useTasksStore.subscribe(listener),
    useProjectsStore.subscribe(listener),
    useBotsStore.subscribe(listener),
    useHostsStore.subscribe(listener),
    useSettingsStore.subscribe(listener),
    useViewStore.subscribe(listener),
  ]
  return () => {
    for (const unsub of unsubs) unsub()
  }
}

/** The list `useActivitySessions` gives for these inputs, and the hosts it covers. */
export function activityListOf(inputs: ActivityInputs): {
  items: ActivityItem[]
  hosts: (string | null)[] | null
  away: string[]
} {
  const { tasks, taskHosts, projects, bots, requestsById, others } = inputs
  const hosts = hostsShown(others, inputs.hostFilter, inputs.hostOrder, inputs.hostWorkspaces)
  const away = awayHostIds(others)
  const items = activityItems(useSessionsStore.getState().byId, tasks, projects, {
    hosts,
    away,
    activeIds: activeIdSet(inputs.activeKey, inputs.activeSideKey, inputs.activeBotSessionId),
    activeTaskIds: taskIdSet(inputs.activeTaskKey),
    taskHosts,
    bots,
    requestsById,
  })
  return { items, hosts, away }
}

let sharedCounts: { inputs: ActivityInputs; counts: ActivityCounts } | null = null

function getSharedActivityCounts(): ActivityCounts {
  const inputs = activityInputs()
  const prev = sharedCounts
  if (prev?.inputs === inputs) return prev.counts

  const { tasks, taskHosts, projects, bots, requestsById, others } = inputs
  const activeList = inputs.activeKey ? inputs.activeKey.split('\n') : []
  if (activeList.length > 0) {
    for (const sideId of shownSides(activeList)) activeList.push(sideId)
  }
  if (inputs.activeBotSessionId) activeList.push(inputs.activeBotSessionId)

  const computed = countActivityItems(useSessionsStore.getState().byId, tasks, projects, {
    hosts: hostsShown(others, inputs.hostFilter, inputs.hostOrder, inputs.hostWorkspaces),
    away: awayHostIds(others),
    activeIds: activeList.length > 0 ? new Set(activeList) : undefined,
    activeTaskIds: taskIdSet(inputs.activeTaskKey),
    taskHosts,
    bots,
    requestsById,
  })
  const counts = prev && sameActivityCounts(prev.counts, computed) ? prev.counts : computed
  sharedCounts = { inputs, counts }
  return counts
}

const activityCountListeners = new Set<() => void>()
let unsubActivityCounts: (() => void) | null = null
let lastEmittedActivityCounts: ActivityCounts | null = null

function notifyActivityCountListeners(): void {
  const next = getSharedActivityCounts()
  if (next === lastEmittedActivityCounts) return
  lastEmittedActivityCounts = next
  for (const listener of activityCountListeners) {
    listener()
  }
}

function subscribeActivityCounts(listener: () => void): () => void {
  activityCountListeners.add(listener)
  if (!unsubActivityCounts) {
    lastEmittedActivityCounts = getSharedActivityCounts()
    unsubActivityCounts = subscribeActivityInputs(notifyActivityCountListeners)
  }
  return () => {
    activityCountListeners.delete(listener)
    if (activityCountListeners.size === 0 && unsubActivityCounts) {
      unsubActivityCounts()
      unsubActivityCounts = null
      lastEmittedActivityCounts = null
    }
  }
}

const NOTHING_COUNTED: ActivityCounts = {
  waiting: 0,
  interrupted: 0,
  running: 0,
  background: 0,
  completed: 0,
  unreadCompleted: 0,
  total: 0,
}

/**
 * The unified activity counts (sessions + workflow tasks) for the sidebar's head,
 * derived once per commit and shared across every mounted caller so toolbar buttons
 * only re-render when a count actually changes. None while a launch still reads what they count.
 */
export function useActivityCounts(): ActivityCounts {
  const counts = useSyncExternalStore(
    subscribeActivityCounts,
    getSharedActivityCounts,
    getSharedActivityCounts,
  )
  return useLaunchLists((s) => s.reading) ? NOTHING_COUNTED : counts
}

const unreadCompleted = (): number => getSharedActivityCounts().unreadCompleted

/** The unread ones among the completed alone, for what shows no other count. */
export function useUnreadCompleted(): number {
  return useSyncExternalStore(subscribeActivityCounts, unreadCompleted, unreadCompleted)
}
