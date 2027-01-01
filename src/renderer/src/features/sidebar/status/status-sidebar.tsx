import { memo, type ReactNode } from 'react'
import type { Project } from '@shared/agent-host'
import { GlobalBotsGroup } from '../bot-group'
import { HostHover } from '../host-hover'
import { PinnedSection } from '../pinned-section'
import { StatusSessions } from './status-sessions'
import { NO_FOLDERS } from './use-status-model'

/** The Classic sidebar's list by status: Pinned, the Bots, then the sessions by what they need. */
export const StatusSidebar = memo(function StatusSidebar({
  hosts,
  away,
  projects,
  allProjects,
  renderProject,
}: {
  hosts: readonly (string | null)[]
  away: readonly string[]
  projects: readonly Project[]
  allProjects: readonly Project[]
  renderProject: (
    project: Project | null,
    hostId: string | null,
    away: boolean,
    handleRef?: (element: Element | null) => void,
  ) => ReactNode
}) {
  return (
    <HostHover flat hosts={hosts}>
      <PinnedSection
        hosts={hosts}
        away={away}
        projects={projects}
        allProjects={allProjects}
        statusMatches={NO_FOLDERS}
        hasHostLayer={false}
        renderProject={renderProject}
      />
      <GlobalBotsGroup hosts={hosts} away={away} />
      <StatusSessions />
    </HostHover>
  )
})
