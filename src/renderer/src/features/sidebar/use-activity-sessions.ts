import { useMemo } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { useBotsStore } from '@renderer/stores/bots'
import { isAway, shownHosts, useOtherHosts } from '@renderer/stores/hosts'
import { useProjectsStore } from '@renderer/stores/projects'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useTasksStore } from '@renderer/stores/tasks'
import { shownLayoutSessions, useViewStore } from '@renderer/stores/view'
import {
  activityItems,
  countActivitySessions,
  shownBotChatSessionId,
  type ActivityCounts,
  type ActivityItem,
} from './activity-sessions'
import { showsHostAcrossHosts } from './host-pill-model'

/** 当前前台主视图打开的 Bot ID（设置弹窗打开或非 Bot 页时返回空串）。 */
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

/** 当前正处于前台展示的 Workflow 任务 ID（设置弹窗打开时视为未在前台）。 */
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

/** 汇总活动列表作用域：项目、可见主机、前台展示会话/Bot 对话，以及 Bot 状态。 */
function useActivityOptions(): ActivityOptions {
  const projects = useProjectsStore((s) => s.projects)
  const bots = useBotsStore((s) => s.byId)
  const requestsById = useBotsStore((s) => s.requestsById)
  const others = useOtherHosts()
  const hostFilter = useViewStore((s) => s.hostFilter)
  const hostOrder = useViewStore((s) => s.hostOrder)
  const activeKey = useViewStore(activeSessionIdsKey)
  const activeTaskKey = useViewStore(activeTaskIdKey)
  const activeBotId = useViewStore(activeBotIdKey)
  const activeBotSessionId = useBotsStore((s) =>
    activeBotId ? (shownBotChatSessionId(s.byId[activeBotId], s.chatShown) ?? '') : '',
  )

  const hosts = useMemo(
    () => (others.length > 0 ? shownHosts(others, hostFilter, hostOrder) : null),
    [others, hostFilter, hostOrder],
  )
  const away = useMemo(
    () => others.filter((host) => isAway(host.connection)).map((host) => host.id),
    [others],
  )
  const activeIds = useMemo(() => {
    const ids = activeKey ? activeKey.split('\n') : []
    if (activeBotSessionId) ids.push(activeBotSessionId)
    return ids.length > 0 ? new Set(ids) : undefined
  }, [activeKey, activeBotSessionId])
  const activeTaskIds = useMemo(
    () => (activeTaskKey ? new Set([activeTaskKey]) : undefined),
    [activeTaskKey],
  )
  return useMemo(
    () => ({ projects, hosts, away, activeIds, activeTaskIds, bots, requestsById }),
    [projects, hosts, away, activeIds, activeTaskIds, bots, requestsById],
  )
}

/**
 * Active and recently completed unread sessions & workflow tasks scoped to the sidebar's visible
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
  const items = useMemo(
    () => activityItems(byId, tasks, options.projects, { ...options, taskHosts }),
    [byId, tasks, taskHosts, options],
  )
  const counts = useMemo(() => countActivitySessions(items), [items])

  return {
    items,
    counts,
    showHost: showsHostAcrossHosts(options.hosts),
    activeIds: options.activeIds,
    activeTaskIds: options.activeTaskIds,
  }
}

interface CachedCounts {
  tasks: object
  taskHosts: object
  options: ActivityOptions
  counts: ActivityCounts
}

const counted = new WeakMap<object, CachedCounts>()

function activityCounts(
  byId: ReturnType<typeof useSessionsStore.getState>['byId'],
  tasks: ReturnType<typeof useTasksStore.getState>['summaries'],
  taskHosts: ReturnType<typeof useTasksStore.getState>['hosts'],
  options: ActivityOptions,
): ActivityCounts {
  const kept = counted.get(byId)
  if (kept && kept.tasks === tasks && kept.taskHosts === taskHosts && kept.options === options) {
    return kept.counts
  }
  const counts = countActivitySessions(
    activityItems(byId, tasks, options.projects, { ...options, taskHosts }),
  )
  counted.set(byId, { tasks, taskHosts, options, counts })
  return counts
}

/**
 * The unified activity counts (sessions + workflow tasks) for the sidebar's head,
 * cached across unchanged inputs so the sidebar header only re-renders when counts change.
 */
export function useActivityCounts(): ActivityCounts {
  const options = useActivityOptions()
  const tasks = useTasksStore((s) => s.summaries)
  const taskHosts = useTasksStore((s) => s.hosts)
  return useSessionsStore(useShallow((s) => activityCounts(s.byId, tasks, taskHosts, options)))
}
