import { useMemo } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { hostOfPath } from '@renderer/lib/host-paths'
import {
  findProjectForPath,
  isProjectArchived,
  isSessionInArchivedProject,
  useProjectsStore,
} from '@renderer/stores/projects'
import {
  byActivity,
  hostOfSession,
  needsYouSummaries,
  needsYouTree,
  sidebarRows,
  useSessionsStore,
} from '@renderer/stores/sessions'
import { needingTasks, useTasksStore } from '@renderer/stores/tasks'

/**
 * Live rows waiting for you or failed across the shown online hosts. Shared between Classic's
 * NeedsYouGroup and the Activity bar explorer's collapsible Needs you view.
 */
export function useNeedsYouRows(hosts: readonly (string | null)[], away: readonly string[]) {
  const projects = useProjectsStore((s) => s.projects)
  // The sessions that need you and their parents, so a sub-session's request lists its root.
  const summaries = useSessionsStore(useShallow((s) => needsYouSummaries(s.byId)))
  const shown = (host: string | null) =>
    hosts.includes(host) && !(host !== null && away.includes(host))
  const tasks = useTasksStore(
    useShallow((s) =>
      needingTasks(s.summaries).filter((task) => {
        if (!shown(hostOfPath(task.projectPath))) return false
        const owner = findProjectForPath(projects, task.projectPath)
        return !(owner && isProjectArchived(owner))
      }),
    ),
  )
  return useMemo(
    () =>
      sidebarRows(
        needsYouTree(Object.fromEntries(summaries.map((x) => [x.id, x]))).filter((node) => {
          const host = hostOfSession(node.summary)
          return (
            hosts.includes(host) &&
            !(host !== null && away.includes(host)) &&
            !isSessionInArchivedProject(node.summary, projects)
          )
        }),
        tasks,
        byActivity,
      ),
    [summaries, hosts, away, tasks, projects],
  )
}
