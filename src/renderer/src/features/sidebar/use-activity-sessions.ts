import { useMemo, useState, useSyncExternalStore } from 'react'
import { showsFailure } from '@shared/agent-host'
import { ONLINE_HOSTS_FILTER } from '@shared/host-workspaces'
import * as groups from '@shared/session-groups'
import { updateTask } from '@renderer/features/tasks/actions'
import { hostOfPath } from '@renderer/lib/host-paths'
import { useBotsStore } from '@renderer/stores/bots'
import {
  isAway,
  otherHosts,
  shownHosts,
  useHostsStore,
  useOtherHosts,
} from '@renderer/stores/hosts'
import { useProjectsStore } from '@renderer/stores/projects'
import {
  activityBucketVersion,
  hostOfSession,
  markSessionsRead,
  useSessionsStore,
} from '@renderer/stores/sessions'
import { useSettingsStore } from '@renderer/stores/settings'
import { isSideNarrow, shownSides, topFloatId, useSidesStore } from '@renderer/stores/sides'
import { useTasksStore } from '@renderer/stores/tasks'
import { shownDoc, shownLayoutSessions, shownPanel, useViewStore } from '@renderer/stores/view'
import {
  activityItems,
  countActivityItems,
  countActivitySessions,
  isUnreadCompletedTask,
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
    () => (others.length > 0 ? shownHosts(others, hostFilter, hostOrder, hostWorkspaces) : null),
    [others, hostFilter, hostOrder, hostWorkspaces],
  )
  const away = useMemo(
    () => others.filter((host) => isAway(host.connection)).map((host) => host.id),
    [others],
  )
  const activeIds = useMemo(() => {
    const ids = activeKey ? activeKey.split('\n') : []
    if (activeSideKey) {
      for (const sideId of activeSideKey.split('\n')) {
        if (sideId) ids.push(sideId)
      }
    }
    if (activeBotSessionId) ids.push(activeBotSessionId)
    return ids.length > 0 ? new Set(ids) : undefined
  }, [activeKey, activeSideKey, activeBotSessionId])
  const activeTaskIds = useMemo(
    () => (activeTaskKey ? new Set([activeTaskKey]) : undefined),
    [activeTaskKey],
  )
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
export function useActivitySessions(): {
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
    () => activityItems(byId, tasks, options.projects, { ...options, taskHosts }),
    [byId, tasks, taskHosts, options],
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

/** Take a fresh snapshot across online hosts even when Activity is closed or filtered. */
export function markAllRead(): void {
  const view = useViewStore.getState()
  const { byId: bots, chatShown } = useBotsStore.getState()
  const { summaries, hosts: taskHosts } = useTasksStore.getState()
  const activeKey = activeSessionIdsKey(view)
  const sideKey = activeSideIdsKey(activeKey, useSidesStore.getState().bySession, view)
  const botId = activeBotIdKey(view)
  const botChat = botId && shownBotChatSessionId(bots[botId], chatShown)
  const activeIds = new Set([...activeKey.split('\n'), ...sideKey.split('\n')].filter(Boolean))
  if (botChat) activeIds.add(botChat)
  const taskId = activeTaskIdKey(view)
  const activeTaskIds = taskId ? new Set([taskId]) : undefined
  const hosts = shownHosts(otherHosts(useHostsStore.getState()), ONLINE_HOSTS_FILTER)
  // Routine runs and finished children of busy parents have no Completed row.
  const sessions = Object.values(useSessionsStore.getState().byId)
  const counts = groups.runningSubagentCounts(sessions)
  const sessionIds: string[] = []
  for (const s of sessions) {
    if (s.attention !== 'unread' || !groups.listed(s) || s.origin === 'bot_work') continue
    if (!hosts.includes(hostOfSession(s)) || activeIds.has(s.id)) continue
    if (groups.needsYou(s) || showsFailure(s)) continue
    if (s.status === 'starting' || s.status === 'auth_required') continue
    const count = groups.activeSubagentCount(s, counts.get(s.id) ?? 0)
    if (groups.isGroupRunning(s, count) || groups.waitsForBackground(s, count)) continue
    sessionIds.push(s.id)
  }
  const taskIds: string[] = []
  for (const task of Object.values(summaries)) {
    if (task.status === 'running' || !isUnreadCompletedTask(task, activeTaskIds)) continue
    if (hosts.includes(taskHosts[task.id] ?? hostOfPath(task.projectPath))) taskIds.push(task.id)
  }
  markCompletedRead(sessionIds, taskIds)
}

export function markCompletedRead(sessionIds: string[], taskIds: string[]): void {
  void markSessionsRead(sessionIds)
  for (const id of taskIds) {
    void updateTask(id, { unread: false }).catch(() => {})
  }
}

interface SharedCountsCache {
  bucketVersion: number
  tasks: ReturnType<typeof useTasksStore.getState>['summaries']
  taskHosts: ReturnType<typeof useTasksStore.getState>['hosts']
  projects: ReturnType<typeof useProjectsStore.getState>['projects']
  bots: ReturnType<typeof useBotsStore.getState>['byId']
  requestsById: ReturnType<typeof useBotsStore.getState>['requestsById']
  others: ReturnType<typeof otherHosts>
  hostFilter: ReturnType<typeof useViewStore.getState>['hostFilter']
  hostOrder: ReturnType<typeof useViewStore.getState>['hostOrder']
  hostWorkspaces: ReturnType<typeof useSettingsStore.getState>['settings']['hostWorkspaces']
  activeKey: string
  activeSideKey: string
  activeTaskKey: string
  activeBotSessionId: string
  hosts: (string | null)[] | null
  away: string[]
  counts: ActivityCounts
}

let sharedCountsCache: SharedCountsCache | null = null

function getSharedActivityCounts(): ActivityCounts {
  const byId = useSessionsStore.getState().byId
  const bucketVersion = activityBucketVersion(byId)
  const tasksState = useTasksStore.getState()
  const tasks = tasksState.summaries
  const taskHosts = tasksState.hosts
  const projects = useProjectsStore.getState().projects
  const botsState = useBotsStore.getState()
  const bots = botsState.byId
  const requestsById = botsState.requestsById
  const others = otherHosts(useHostsStore.getState())
  const viewState = useViewStore.getState()
  const hostFilter = viewState.hostFilter
  const hostOrder = viewState.hostOrder
  const hostWorkspaces = useSettingsStore.getState().settings.hostWorkspaces
  const activeKey = activeSessionIdsKey(viewState)
  const activeSideKey = activeSideIdsKey(activeKey, useSidesStore.getState().bySession, viewState)
  const activeTaskKey = activeTaskIdKey(viewState)
  const activeBotId = activeBotIdKey(viewState)
  const activeBotSessionId = activeBotId
    ? (shownBotChatSessionId(bots[activeBotId], botsState.chatShown) ?? '')
    : ''

  const prev = sharedCountsCache
  if (
    prev &&
    prev.bucketVersion === bucketVersion &&
    prev.tasks === tasks &&
    prev.taskHosts === taskHosts &&
    prev.projects === projects &&
    prev.bots === bots &&
    prev.requestsById === requestsById &&
    prev.others === others &&
    prev.hostFilter === hostFilter &&
    prev.hostOrder === hostOrder &&
    prev.hostWorkspaces === hostWorkspaces &&
    prev.activeKey === activeKey &&
    prev.activeSideKey === activeSideKey &&
    prev.activeTaskKey === activeTaskKey &&
    prev.activeBotSessionId === activeBotSessionId
  ) {
    return prev.counts
  }

  const hosts =
    prev &&
    prev.others === others &&
    prev.hostFilter === hostFilter &&
    prev.hostOrder === hostOrder &&
    prev.hostWorkspaces === hostWorkspaces
      ? prev.hosts
      : others.length > 0
        ? shownHosts(others, hostFilter, hostOrder, hostWorkspaces)
        : null
  const away =
    prev && prev.others === others
      ? prev.away
      : others.filter((host) => isAway(host.connection)).map((host) => host.id)
  const activeList = activeKey ? activeKey.split('\n') : []
  if (activeList.length > 0) {
    for (const sideId of shownSides(activeList)) activeList.push(sideId)
  }
  if (activeBotSessionId) activeList.push(activeBotSessionId)
  const activeIds = activeList.length > 0 ? new Set(activeList) : undefined
  const activeTaskIds = activeTaskKey ? new Set([activeTaskKey]) : undefined

  const computed = countActivityItems(byId, tasks, projects, {
    hosts,
    away,
    activeIds,
    activeTaskIds,
    taskHosts,
    bots,
    requestsById,
  })
  const counts = prev && sameActivityCounts(prev.counts, computed) ? prev.counts : computed

  sharedCountsCache = {
    bucketVersion,
    tasks,
    taskHosts,
    projects,
    bots,
    requestsById,
    others,
    hostFilter,
    hostOrder,
    hostWorkspaces,
    activeKey,
    activeSideKey,
    activeTaskKey,
    activeBotSessionId,
    hosts,
    away,
    counts,
  }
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
    const unsubs = [
      useSessionsStore.subscribe(notifyActivityCountListeners),
      useSidesStore.subscribe(notifyActivityCountListeners),
      useTasksStore.subscribe(notifyActivityCountListeners),
      useProjectsStore.subscribe(notifyActivityCountListeners),
      useBotsStore.subscribe(notifyActivityCountListeners),
      useHostsStore.subscribe(notifyActivityCountListeners),
      useSettingsStore.subscribe(notifyActivityCountListeners),
      useViewStore.subscribe(notifyActivityCountListeners),
    ]
    unsubActivityCounts = () => {
      for (const unsub of unsubs) unsub()
    }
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

/**
 * The unified activity counts (sessions + workflow tasks) for the sidebar's head,
 * derived once per commit and shared across every mounted caller so toolbar buttons
 * only re-render when a count actually changes.
 */
export function useActivityCounts(): ActivityCounts {
  return useSyncExternalStore(
    subscribeActivityCounts,
    getSharedActivityCounts,
    getSharedActivityCounts,
  )
}
