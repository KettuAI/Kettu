import { useMemo } from 'react'
import { useShallow } from 'zustand/react/shallow'
import type { Project } from '@shared/agent-host'
import { selectProjectRoutines } from '@shared/sidebar-project-routines'
import {
  hasMatchingSidebarRow,
  matchesSidebarStatusFilters,
  type SidebarStatusFilter,
  type SidebarViewRow,
} from '@shared/sidebar-view'
import { routineHost } from '@renderer/lib/host'
import { hostOfPath } from '@renderer/lib/host-paths'
import { ownedProjectFolders } from '@renderer/stores/projects'
import { useRoutinesStore } from '@renderer/stores/routines'
import {
  projectSessionTree,
  sessionTree,
  useSessionsStore,
  type SessionNode,
} from '@renderer/stores/sessions'
import { listedTasks, useTasksStore } from '@renderer/stores/tasks'
import { useViewStore } from '@renderer/stores/view'
import { useShowsHost } from '@renderer/stores/window-host'

const EMPTY_STRING_LIST: readonly string[] = []
const LOCAL_SCRATCH_TOKEN = '__local__'

export interface SidebarStatusMatches {
  /** Project paths that contain at least one row matching the active status filters. */
  projectPaths: ReadonlySet<string>
  /** Host IDs (`null` = this computer) whose No-project group has at least one matching session. */
  scratchHosts: ReadonlySet<string | null>
}

function anyNodeMatches(
  nodes: readonly SessionNode[],
  filters: readonly SidebarStatusFilter[],
): boolean {
  for (const node of nodes) {
    if (matchesSidebarStatusFilters({ kind: 'session', id: node.summary.id, node }, filters)) {
      return true
    }
  }
  return false
}

/**
 * Computes which projects and No-project groups have at least one row matching the active sidebar
 * status filters. Returns `null` when no status filters are active (incurring zero scanning cost),
 * and compares primitive path/host tokens shallowly so streaming ticks on already-matching rows
 * do not trigger container re-renders.
 */
export function useSidebarStatusMatches({
  projects,
  allProjects,
  hosts,
  away,
  shownBotIds,
}: {
  projects: readonly Project[]
  allProjects: readonly Project[]
  hosts: readonly (string | null)[]
  away?: readonly string[]
  shownBotIds: ReadonlySet<string> | undefined
}): SidebarStatusMatches | null {
  const filters = useViewStore((s) => s.sessionStatusFilters)
  const active = filters.length > 0
  const awaySet = useMemo(() => new Set(away ?? EMPTY_STRING_LIST), [away])
  const tasksById = useTasksStore((s) => (active ? s.summaries : null))
  const showsHost = useShowsHost()
  const routineOrder = useRoutinesStore((s) => (active ? s.order : EMPTY_STRING_LIST))
  const routinesById = useRoutinesStore((s) => (active ? s.byId : null))

  const matchedProjectTokens = useSessionsStore(
    useShallow((s): string[] => {
      if (!active) return []
      const out: string[] = []
      for (const project of projects) {
        const hostId = hostOfPath(project.path)
        if (hostId !== null && awaySet.has(hostId)) continue
        const tree = projectSessionTree(s.byId, project, allProjects, shownBotIds)
        if (anyNodeMatches(tree, filters)) {
          out.push(project.path)
          continue
        }
        const projectTasks = tasksById
          ? listedTasks(tasksById, ownedProjectFolders(project, allProjects))
          : []
        if (
          projectTasks.some((task) =>
            matchesSidebarStatusFilters({ kind: 'task', id: task.id, task }, filters),
          )
        ) {
          out.push(project.path)
          continue
        }
        if (routinesById) {
          const routines = selectProjectRoutines(routineOrder, routinesById, project, allProjects, {
            showsHost,
            hostOfRoutine: routineHost,
            hostOfPath,
            hostId,
          })
          const routineRows: SidebarViewRow[] = routines.map((routine) => ({
            kind: 'routine',
            id: routine.id,
            routine,
          }))
          if (hasMatchingSidebarRow(routineRows, filters)) {
            out.push(project.path)
          }
        }
      }
      return out
    }),
  )

  const matchedScratchTokens = useSessionsStore(
    useShallow((s): string[] => {
      if (!active) return []
      const out: string[] = []
      for (const hostId of hosts) {
        if (hostId !== null && awaySet.has(hostId)) continue
        const tree = sessionTree(s.byId, null, hostId)
        if (anyNodeMatches(tree, filters)) {
          out.push(hostId ?? LOCAL_SCRATCH_TOKEN)
        }
      }
      return out
    }),
  )

  return useMemo<SidebarStatusMatches | null>(() => {
    if (!active) return null
    return {
      projectPaths: new Set(matchedProjectTokens),
      scratchHosts: new Set(
        matchedScratchTokens.map((token) => (token === LOCAL_SCRATCH_TOKEN ? null : token)),
      ),
    }
  }, [active, matchedProjectTokens, matchedScratchTokens])
}
