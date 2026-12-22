import { useMemo } from 'react'
import { useShallow } from 'zustand/react/shallow'
import type { Project } from '@shared/agent-host'
import { projectGroupCollapseKey } from '@shared/project-groups'
import {
  collectSidebarCollapsibleScope,
  hasAnyCollapsedSidebarGroup,
  hasAnyOpenSidebarGroup,
} from '@shared/sidebar-collapsed'
import { hostOfPath } from '@renderer/lib/host-paths'
import { hostProjectGroups, useProjectsStore } from '@renderer/stores/projects'
import {
  hostsWithNoProjectSessions,
  noProjectGroup,
  useSessionsStore,
} from '@renderer/stores/sessions'
import { useViewStore } from '@renderer/stores/view'
import type { SidebarStatusMatches } from './use-sidebar-status-matches'

/**
 * Every collapsible group of the Flat arrangement's project list across the shown hosts: their
 * No project groups, named project groups and projects, pinned ones included.
 */
export function useFlatCollapsibleScope(
  hosts: readonly (string | null)[] | null,
  projects: readonly Project[],
  statusMatches: SidebarStatusMatches | null | undefined,
) {
  const projectGroupsMap = useProjectsStore((s) => s.projectGroups)
  const scratchHosts = useSessionsStore(
    useShallow((s) => (hosts ? hostsWithNoProjectSessions(s.byId, hosts) : [])),
  )
  const scope = useMemo(() => {
    const projectKeys: string[] = []
    const groupKeys: string[] = []
    const nestedProjectKeys = new Set<string>()
    for (const hostId of hosts ?? []) {
      if (!statusMatches || statusMatches.scratchHosts.has(hostId)) {
        if (scratchHosts.includes(hostId)) groupKeys.push(noProjectGroup(hostId))
      }
      const own = projects.filter(
        (project) =>
          hostOfPath(project.path) === hostId &&
          (!statusMatches || statusMatches.projectPaths.has(project.path)),
      )
      const groupIds = new Set<string>()
      for (const group of hostProjectGroups(projectGroupsMap, hostId)) {
        if (statusMatches && !own.some((p) => p.pinnedAt == null && p.groupId === group.id)) {
          continue
        }
        groupIds.add(group.id)
        groupKeys.push(projectGroupCollapseKey(hostId, group.id))
      }
      for (const project of own) {
        projectKeys.push(project.path)
        if (project.pinnedAt == null && project.groupId && groupIds.has(project.groupId)) {
          nestedProjectKeys.add(project.path)
        }
      }
    }
    return collectSidebarCollapsibleScope({
      projectKeys,
      customGroupKeys: groupKeys,
      nestedProjectKeys,
    })
  }, [hosts, projects, projectGroupsMap, scratchHosts, statusMatches])
  const anyOpen = useViewStore((s) => hasAnyOpenSidebarGroup(s.collapsedProjects, scope))
  const anyCollapsed = useViewStore((s) => hasAnyCollapsedSidebarGroup(s.collapsedProjects, scope))
  return { scope, anyOpen, anyCollapsed }
}
