import { useMemo } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { isAway, shownHosts, useOtherHosts } from '@renderer/stores/hosts'
import { useProjectsStore } from '@renderer/stores/projects'
import { useSessionsStore } from '@renderer/stores/sessions'
import { shownLayoutSessions, useViewStore } from '@renderer/stores/view'
import {
  activitySessions,
  countActivitySessions,
  type ActivityCounts,
  type ActivitySession,
} from './activity-sessions'

/** Stable newline-joined key of session IDs currently visible in front. */
function activeSessionIdsKey(state: ReturnType<typeof useViewStore.getState>): string {
  if (state.settings.open) return ''
  const ids = shownLayoutSessions(state)
  if (state.main.kind === 'session' && !ids.includes(state.main.sessionId)) {
    return ids.length > 0 ? `${ids.join('\n')}\n${state.main.sessionId}` : state.main.sessionId
  }
  return ids.join('\n')
}

interface ActivityOptions {
  projects: ReturnType<typeof useProjectsStore.getState>['projects']
  hosts: (string | null)[] | null
  away: string[]
  activeIds: ReadonlySet<string> | undefined
}

/** What the activity list is scoped to: the projects, the visible hosts and the sessions in front. */
function useActivityOptions(): ActivityOptions {
  const projects = useProjectsStore((s) => s.projects)
  const others = useOtherHosts()
  const hostFilter = useViewStore((s) => s.hostFilter)
  const hostOrder = useViewStore((s) => s.hostOrder)
  const activeKey = useViewStore(activeSessionIdsKey)

  const hosts = useMemo(
    () => (others.length > 0 ? shownHosts(others, hostFilter, hostOrder) : null),
    [others, hostFilter, hostOrder],
  )
  const away = useMemo(
    () => others.filter((host) => isAway(host.connection)).map((host) => host.id),
    [others],
  )
  const activeIds = useMemo(
    () => (activeKey ? new Set(activeKey.split('\n')) : undefined),
    [activeKey],
  )
  return useMemo(() => ({ projects, hosts, away, activeIds }), [projects, hosts, away, activeIds])
}

/**
 * Active and recently completed unread sessions scoped to the sidebar's visible hosts
 * (this computer plus connected remote hosts), along with bucket counts and multi-host visibility.
 */
export function useActivitySessions(): {
  items: ActivitySession[]
  counts: ActivityCounts
  showHost: boolean
  activeIds: ReadonlySet<string> | undefined
} {
  const byId = useSessionsStore((s) => s.byId)
  const options = useActivityOptions()
  const items = useMemo(() => activitySessions(byId, options.projects, options), [byId, options])
  const counts = useMemo(() => countActivitySessions(items), [items])

  return { items, counts, showHost: options.hosts !== null, activeIds: options.activeIds }
}

const counted = new WeakMap<object, { options: ActivityOptions; counts: ActivityCounts }>()

function activityCounts(
  byId: ReturnType<typeof useSessionsStore.getState>['byId'],
  options: ActivityOptions,
): ActivityCounts {
  const kept = counted.get(byId)
  if (kept?.options === options) return kept.counts
  const counts = countActivitySessions(activitySessions(byId, options.projects, options))
  counted.set(byId, { options, counts })
  return counts
}

/**
 * The activity counts alone, for the sidebar's head, which shows them on every view: worked out in
 * the selector, so it renders only when a count changes, not on every update of a session.
 */
export function useActivityCounts(): ActivityCounts {
  const options = useActivityOptions()
  return useSessionsStore(useShallow((s) => activityCounts(s.byId, options)))
}
