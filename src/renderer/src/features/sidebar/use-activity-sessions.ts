import { useMemo } from 'react'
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
  const items = useMemo(
    () => activitySessions(byId, projects, { hosts, away, activeIds }),
    [byId, projects, hosts, away, activeIds],
  )
  const counts = useMemo(() => countActivitySessions(items), [items])

  return { items, counts, showHost: hosts !== null, activeIds }
}
