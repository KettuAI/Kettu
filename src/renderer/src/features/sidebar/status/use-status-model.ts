import { useMemo } from 'react'
import type { Project, SessionSummary } from '@shared/agent-host'
import { collectVisibleSidebarOrder } from '@shared/sidebar-collapsed'
import { filterSidebarRowsByStatus, type SidebarStatusFilter } from '@shared/sidebar-view'
import type { TaskSummary } from '@shared/workflow'
import { hostOfPath } from '@renderer/lib/host-paths'
import { parseShownProjectBotIds, shownProjectBotIdsKey, useBotsStore } from '@renderer/stores/bots'
import { awayHosts, isAway, shownHosts, sidebarHosts, useOtherHosts } from '@renderer/stores/hosts'
import {
  findProjectForPath,
  isProjectArchived,
  isSessionInArchivedProject,
  pinnedSessionOrder,
  pinnedSessionSort,
  useProjectsStore,
} from '@renderer/stores/projects'
import {
  hostOfSession,
  pinnedTree,
  sortedSidebarRows,
  useSessionsStore,
  type SessionNode,
  type SidebarRow,
} from '@renderer/stores/sessions'
import { useSettingsStore } from '@renderer/stores/settings'
import { pinnedTasks, taskExpanded, useTasksStore } from '@renderer/stores/tasks'
import { PINNED_GROUP, useViewStore } from '@renderer/stores/view'
import { showsHostAcrossHosts } from '../host-pill-model'
import type { SidebarStatusMatches } from '../use-sidebar-status-matches'
import {
  buildStatusSections,
  EMPTY_STATUS_SECTIONS,
  itemHolds,
  keepSameSections,
  limitStatusItems,
  type StatusItem,
  type StatusSection,
  type StatusSections,
} from './status-model'
import { statusRowLimit } from './status-rows'

/** The computers the status list shows, the ones away among them, and whether rows name theirs. */
export function useStatusScope(): {
  hosts: (string | null)[] | null
  away: string[]
  showHost: boolean
} {
  const others = useOtherHosts()
  const hostFilter = useViewStore((s) => s.hostFilter)
  const hostOrder = useViewStore((s) => s.hostOrder)
  const hostWorkspaces = useSettingsStore((s) => s.settings.hostWorkspaces)
  return useMemo(() => {
    const hosts =
      others.length > 0 ? shownHosts(others, hostFilter, hostOrder, hostWorkspaces) : null
    const away = others.filter((host) => isAway(host.connection)).map((host) => host.id)
    return { hosts, away, showHost: showsHostAcrossHosts(hosts) }
  }, [others, hostFilter, hostOrder, hostWorkspaces])
}

/** The id in front, a session's or a task's. */
export function useShownId(): string | null {
  return useViewStore((s) => {
    if (s.settings.open) return null
    if (s.main.kind === 'session') return s.main.sessionId
    if (s.main.kind === 'task') return s.main.taskId
    return null
  })
}

// By status, Pinned lists only its sessions, tasks and Bots: every project's rows are in the
// sections.
export const NO_FOLDERS: SidebarStatusMatches = { projectPaths: new Set(), scratchHosts: new Set() }

interface StatusInputs {
  byId: Record<string, SessionSummary>
  tasks: Record<string, TaskSummary>
  projects: readonly Project[]
  hosts: readonly (string | null)[] | null
  away: readonly string[]
  bots: string
  filters: readonly SidebarStatusFilter[]
}

type CacheKey = Omit<StatusInputs, 'hosts' | 'away'> & { hosts: string; away: string }

let cache: { key: CacheKey; sections: StatusSections } | null = null

const NO_SESSIONS: Record<string, SessionSummary> = {}
const NO_TASKS: Record<string, TaskSummary> = {}

/**
 * The status sections for these inputs. The list and the Settled shelf ask for the same ones in
 * one commit, so the last answer is kept and items that did not change keep their objects.
 */
function statusSectionsFor(inputs: StatusInputs): StatusSections {
  const { hosts, away } = inputs
  const key: CacheKey = {
    ...inputs,
    hosts: hosts ? hosts.map((h) => h ?? '').join('\n') : '\0',
    away: away.join('\n'),
  }
  const prev = cache
  if (prev && (Object.keys(key) as (keyof CacheKey)[]).every((k) => prev.key[k] === key[k])) {
    return prev.sections
  }
  const next = buildStatusSections({
    byId: key.byId,
    tasks: key.tasks,
    projects: key.projects,
    hosts,
    away,
    shownBotIds: parseShownProjectBotIds(key.bots),
    filters: key.filters,
  })
  const sections = prev ? keepSameSections(prev.sections, next) : next
  cache = { key, sections }
  return sections
}

/** The status sections the sidebar shows, followed; while not `enabled`, none, for nothing. */
export function useStatusSections(enabled = true): StatusSections {
  const { hosts, away } = useStatusScope()
  // Off, it follows nothing, so the arrangement by project pays nothing for it.
  const byId = useSessionsStore((s) => (enabled ? s.byId : NO_SESSIONS))
  const tasks = useTasksStore((s) => (enabled ? s.summaries : NO_TASKS))
  const projects = useProjectsStore((s) => s.projects)
  const bots = useBotsStore((s) => (enabled ? shownProjectBotIdsKey(s.byId) : ''))
  const filters = useViewStore((s) => s.sessionStatusFilters)
  return useMemo(
    () =>
      enabled
        ? statusSectionsFor({ byId, tasks, projects, hosts, away, bots, filters })
        : EMPTY_STATUS_SECTIONS,
    [enabled, byId, tasks, projects, hosts, away, bots, filters],
  )
}

/** The status sections now, for a shortcut or Locate. */
export function currentStatusSections(): StatusSections {
  return statusSectionsFor({
    byId: useSessionsStore.getState().byId,
    tasks: useTasksStore.getState().summaries,
    projects: useProjectsStore.getState().projects,
    hosts: sidebarHosts(),
    away: awayHosts(),
    bots: shownProjectBotIdsKey(useBotsStore.getState().byId),
    filters: useViewStore.getState().sessionStatusFilters,
  })
}

const isArchivedProject = (project: Project | undefined): boolean =>
  project !== undefined && isProjectArchived(project)

/**
 * The rows in the order the status list shows them, Pinned first, for the next and previous
 * session shortcuts. Settled counts while its shelf is open, or for the row in front.
 */
export function statusVisibleOrder(currentId: string | null): string[] {
  const view = useViewStore.getState()
  const sections = currentStatusSections()
  const hosts = sidebarHosts() ?? [null]
  const { byId } = useSessionsStore.getState()
  const { projects, noProjects } = useProjectsStore.getState()
  const awaySet = new Set(awayHosts())
  const filters = view.sessionStatusFilters
  const sorted = sortedSidebarRows(
    pinnedTree(byId).filter(
      (node) =>
        hosts.includes(hostOfSession(node.summary)) &&
        !isSessionInArchivedProject(node.summary, projects),
    ),
    pinnedTasks(useTasksStore.getState().summaries).filter(
      (task) =>
        hosts.includes(hostOfPath(task.projectPath)) &&
        !isArchivedProject(findProjectForPath(projects, task.projectPath)),
    ),
    pinnedSessionSort(noProjects),
    pinnedSessionOrder(noProjects),
    'bottom',
  )
  // Pinned keeps to Show only as the list does.
  const pinned =
    filters.length === 0
      ? sorted
      : filterSidebarRowsByStatus(sorted, filters, {
          away: (row) => {
            const hostId =
              row.kind === 'session'
                ? hostOfSession(row.node.summary)
                : row.kind === 'task'
                  ? hostOfPath(row.task.projectPath)
                  : null
            return hostId !== null && awaySet.has(hostId)
          },
        })
  const shown = (section: StatusSection, items: readonly StatusItem[]) =>
    limitStatusItems(section, items, statusRowLimit(section), currentId).items
  const settled = view.settledShelfOpen
    ? shown('settled', sections.settled)
    : sections.settled.filter((item) => currentId !== null && itemHolds(item, currentId))
  // The Activity bar folds its Pinned and Sessions views on their own; the classic list, Pinned.
  const activity = useSettingsStore.getState().settings.appearance.sidebarStyle === 'activity'
  const pinnedFolded = activity
    ? view.activityViewCollapsed.pinned === true
    : view.collapsedProjects[PINNED_GROUP] === true
  const listFolded = activity && view.activityViewCollapsed.projects === true
  const rows: SidebarRow[] = [
    ...(pinnedFolded ? [] : pinned),
    ...[
      ...(listFolded
        ? []
        : [...sections.needs, ...sections.running, ...shown('active', sections.active)]),
      ...settled,
    ].map((item) => item.row),
  ]
  return collectVisibleSidebarOrder<Project, SessionNode, SidebarRow>(
    { main: view.main, collapsedProjects: {}, expandedParents: view.expandedParents, flat: true },
    {
      pinnedFolders: () => [],
      pinnedRows: () => rows,
      hostEntries: () => [],
      projectRows: () => [],
      noProjectRows: () => [],
      isTaskExpanded: (row) =>
        taskExpanded(view, row.id, byId, row.origin?.summary.id, row.task.status),
    },
  )
}
