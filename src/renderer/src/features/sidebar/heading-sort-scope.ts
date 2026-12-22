import { useMemo } from 'react'
import { useShallow } from 'zustand/react/shallow'
import type { Project } from '@shared/agent-host'
import { matchesSidebarStatusFilters } from '@shared/sidebar-view'
import { newSessionDraftId, useDraftedSelector } from '@renderer/features/session/composer/drafts'
import { hostOfPath } from '@renderer/lib/host-paths'
import { isAway, useOtherHosts } from '@renderer/stores/hosts'
import {
  findProjectForPath,
  isProjectArchived,
  isSessionInArchivedProject,
} from '@renderer/stores/projects'
import {
  hostGroup,
  hostOfSession,
  hostsWithNoProjectSessions,
  pinnedTree,
  useSessionsStore,
  type SidebarRow,
} from '@renderer/stores/sessions'
import { pinnedTasks, useTasksStore } from '@renderer/stores/tasks'
import { useViewStore } from '@renderer/stores/view'
import type { SortScope } from './sidebar-menu-parts'
import type { SidebarStatusMatches } from './use-sidebar-status-matches'

/**
 * Whether the list shows a pinned session or task of `hosts`: none from an archived project, and
 * none the status filters hide.
 */
export function useHasPinnedRows(
  hosts: readonly (string | null)[],
  allProjects: readonly Project[],
): boolean {
  const filters = useViewStore((s) => s.sessionStatusFilters)
  const others = useOtherHosts()
  const away = useMemo(
    () => new Set(others.filter((host) => isAway(host.connection)).map((host) => host.id)),
    [others],
  )
  const listed = (row: SidebarRow, hostId: string | null) =>
    hosts.includes(hostId) &&
    matchesSidebarStatusFilters(row, filters, { away: hostId !== null && away.has(hostId) })
  const sessions = useSessionsStore((s) =>
    pinnedTree(s.byId).some(
      (node) =>
        listed({ kind: 'session', id: node.summary.id, node }, hostOfSession(node.summary)) &&
        !isSessionInArchivedProject(node.summary, allProjects),
    ),
  )
  const tasks = useTasksStore((s) =>
    pinnedTasks(s.summaries).some((task) => {
      if (!listed({ kind: 'task', id: task.id, task }, hostOfPath(task.projectPath))) return false
      const owner = findProjectForPath(allProjects, task.projectPath)
      return !(owner && isProjectArchived(owner))
    }),
  )
  return sessions || tasks
}

/**
 * What a heading's Sort > reaches: the projects of the online ones of `hosts`, the computers shown
 * under it, and those computers' No project groups while they are listed. Projects the status
 * filters hide are left out.
 */
export function useHeadingSortScope({
  hosts,
  projects,
  statusMatches,
  pinned,
}: {
  hosts: readonly (string | null)[]
  projects: readonly Project[]
  statusMatches: SidebarStatusMatches | null | undefined
  pinned: boolean
}): SortScope {
  const others = useOtherHosts()
  const withSessions = useSessionsStore(
    useShallow((s) => hostsWithNoProjectSessions(s.byId, hosts)),
  )
  const draftedKey = useDraftedSelector(
    (ids) =>
      hosts
        .filter((hostId) => ids.has(newSessionDraftId({ noProject: true, hostId })))
        .map(hostGroup)
        .join('\0'),
    '',
  )
  return useMemo(() => {
    const away = new Set<string | null>(
      others.filter((host) => isAway(host.connection)).map((host) => host.id),
    )
    const online = hosts.filter((hostId) => !away.has(hostId))
    const drafted = new Set(draftedKey.split('\0'))
    return {
      projects: projects.filter(
        (project) =>
          online.includes(hostOfPath(project.path)) &&
          (!statusMatches || statusMatches.projectPaths.has(project.path)),
      ),
      noProjectHosts: online.filter(
        (hostId) =>
          (withSessions.includes(hostId) || drafted.has(hostGroup(hostId))) &&
          (!statusMatches || statusMatches.scratchHosts.has(hostId)),
      ),
      pinned,
    }
  }, [others, hosts, projects, withSessions, draftedKey, statusMatches, pinned])
}
