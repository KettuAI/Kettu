import { useMemo } from 'react'
import { useShallow } from 'zustand/react/shallow'
import type { Project } from '@shared/agent-host'
import { newSessionDraftId, useDraftedSelector } from '@renderer/features/session/composer/drafts'
import { hostOfPath } from '@renderer/lib/host-paths'
import { isAway, useOtherHosts } from '@renderer/stores/hosts'
import { hostGroup, hostsWithNoProjectSessions, useSessionsStore } from '@renderer/stores/sessions'
import type { SortScope } from './sidebar-menu-parts'
import type { SidebarStatusMatches } from './use-sidebar-status-matches'

/**
 * What a heading's Sort > reaches: the projects of the online ones of `hosts`, the computers shown
 * under it, and those computers' No project groups while they are listed.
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
      projects: projects.filter((project) => online.includes(hostOfPath(project.path))),
      noProjectHosts: online.filter(
        (hostId) =>
          (withSessions.includes(hostId) || drafted.has(hostGroup(hostId))) &&
          (!statusMatches || statusMatches.scratchHosts.has(hostId)),
      ),
      pinned,
    }
  }, [others, hosts, projects, withSessions, draftedKey, statusMatches, pinned])
}
