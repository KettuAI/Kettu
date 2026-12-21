import { isGloballyPinned, type PinnableSession } from './session-pin'
import { SIDEBAR_PINS_MODES, type SidebarPinsMode } from './settings'

/** Effective placement of pinned projects, No project groups, sessions, and tasks in the sidebar. */
export type SidebarPinsPlacement = 'byHost' | 'top'

/** Type guard for persisted `appearance.sidebarPins` values. */
export function isSidebarPinsMode(value: unknown): value is SidebarPinsMode {
  return (SIDEBAR_PINS_MODES as readonly unknown[]).includes(value)
}

/** Normalizes a persisted `appearance.sidebarPins` value, defaulting invalid entries to `byHost`. */
export function readSidebarPinsMode(value: unknown): SidebarPinsMode {
  return value === 'global' ? 'global' : 'byHost'
}

/** Whether the sidebar currently renders per-computer host headings (2 or more shown hosts). */
export function hasMultiHostHeadings(
  hosts: readonly (string | null)[] | null | undefined,
): boolean {
  return (hosts?.length ?? 0) > 1
}

/**
 * Resolves where pinned items appear for the currently shown hosts and `appearance.sidebarPins`
 * preference:
 * - `'byHost'`: 2+ hosts are shown and `sidebarPins` is `'byHost'` (pins sit under each host).
 * - `'top'`: single-host view (`hosts` absent or length <= 1) or `sidebarPins === 'global'`
 *   (pins collect into one top-level Pinned group above the host sections).
 */
export function resolveSidebarPinsPlacement(params: {
  hosts: readonly (string | null)[] | null | undefined
  sidebarPins: SidebarPinsMode
}): SidebarPinsPlacement {
  return hasMultiHostHeadings(params.hosts) && params.sidebarPins !== 'global' ? 'byHost' : 'top'
}

/**
 * Whether pinned items sit under each host's heading rather than in a top-level Pinned group.
 * Accepts either the raw `SidebarPinsMode` or a boolean `globalPins` flag.
 */
export function pinsUnderHostHeadings(
  hosts: readonly (string | null)[] | null | undefined,
  sidebarPins: SidebarPinsMode | boolean | undefined,
): boolean {
  const globalPins = typeof sidebarPins === 'boolean' ? sidebarPins : sidebarPins === 'global'
  return hasMultiHostHeadings(hosts) && !globalPins
}

/**
 * Whether changing `appearance.sidebarPins` should expand the top-level Pinned group so a stale
 * collapsed state from an earlier run never hides pins the user just moved to the top.
 */
export function shouldAutoExpandPinnedGroup(
  previous: SidebarPinsMode,
  next: SidebarPinsMode,
): boolean {
  return previous !== 'global' && next === 'global'
}

export interface SidebarProjectChipData {
  name: string
  away: boolean
}

/**
 * Resolves the compact project chip rendered before the remote-host pill on rows in Pinned:
 * - Hidden outside Pinned (`showProject === false`)
 * - Hidden for No-project (`scratch === true`) sessions or when no owning project name exists
 * - Returns the trimmed project name and offline (`away`) flag otherwise
 */
export function resolvePinnedProjectChip(params: {
  showProject: boolean
  scratch?: boolean
  projectName: string | null | undefined
  away?: boolean
}): SidebarProjectChipData | null {
  if (!params.showProject || params.scratch) return null
  const name = params.projectName?.trim()
  if (!name) return null
  return {
    name,
    away: Boolean(params.away),
  }
}

export interface SidebarPinProjectItem {
  path: string
  pinnedAt?: number | null
  archivedAt?: number | null
}

export interface SidebarPinSessionItem extends PinnableSession {
  id: string
  archivedAt?: number | null
  projectPath: string
  projectOwner?: string | null
}

export interface SidebarPinTaskItem {
  id: string
  pinnedAt?: number | null
  archivedAt?: number | null
  projectPath: string
}

export interface SidebarHostPinBucket<
  TProject extends SidebarPinProjectItem,
  TSession extends SidebarPinSessionItem,
  TTask extends SidebarPinTaskItem,
> {
  hostId: string | null
  projects: TProject[]
  noProjectPinned: boolean
  sessions: TSession[]
  tasks: TTask[]
}

export interface SidebarPinsLayout<
  TProject extends SidebarPinProjectItem,
  TSession extends SidebarPinSessionItem,
  TTask extends SidebarPinTaskItem,
> {
  placement: SidebarPinsPlacement
  /** Populated when `placement === 'top'`; empty when `placement === 'byHost'`. */
  top: {
    projects: TProject[]
    noProjectHosts: (string | null)[]
    sessions: TSession[]
    tasks: TTask[]
  }
  /** Populated per shown host when `placement === 'byHost'`; empty buckets when `placement === 'top'`. */
  byHost: SidebarHostPinBucket<TProject, TSession, TTask>[]
}

/**
 * Partitions visible pinned projects, No project groups, globally pinned sessions, and pinned tasks
 * into either the top-level Pinned group (`placement === 'top'`) or each host's pinned section
 * (`placement === 'byHost'`), consistently excluding archived projects and sessions/tasks inside
 * archived projects.
 */
export function partitionSidebarPins<
  TProject extends SidebarPinProjectItem,
  TSession extends SidebarPinSessionItem,
  TTask extends SidebarPinTaskItem,
>(params: {
  hosts: readonly (string | null)[] | null | undefined
  sidebarPins: SidebarPinsMode
  projects: readonly TProject[]
  sessions: readonly TSession[]
  tasks?: readonly TTask[]
  pinnedNoProjectHosts?: readonly (string | null)[]
  hostOfPath: (path: string) => string | null
  hostOfSession: (session: TSession) => string | null
  isSessionInArchivedProject: (session: TSession) => boolean
  isPathInArchivedProject: (path: string) => boolean
}): SidebarPinsLayout<TProject, TSession, TTask> {
  const shownHosts = params.hosts && params.hosts.length > 0 ? params.hosts : [null]
  const shownHostSet = new Set<string | null>(shownHosts)
  const placement = resolveSidebarPinsPlacement({
    hosts: params.hosts,
    sidebarPins: params.sidebarPins,
  })

  const visibleProjects = params.projects.filter(
    (project) =>
      project.pinnedAt != null &&
      project.archivedAt == null &&
      shownHostSet.has(params.hostOfPath(project.path)),
  )
  const visibleNoProjectHosts = (params.pinnedNoProjectHosts ?? []).filter((hostId) =>
    shownHostSet.has(hostId),
  )
  const visibleSessions = params.sessions.filter(
    (session) =>
      session.archivedAt == null &&
      isGloballyPinned(session) &&
      shownHostSet.has(params.hostOfSession(session)) &&
      !params.isSessionInArchivedProject(session),
  )
  const visibleTasks = (params.tasks ?? []).filter(
    (task) =>
      task.pinnedAt != null &&
      task.archivedAt == null &&
      shownHostSet.has(params.hostOfPath(task.projectPath)) &&
      !params.isPathInArchivedProject(task.projectPath),
  )

  if (placement === 'top') {
    return {
      placement,
      top: {
        projects: visibleProjects,
        noProjectHosts: visibleNoProjectHosts,
        sessions: visibleSessions,
        tasks: visibleTasks,
      },
      byHost: shownHosts.map((hostId) => ({
        hostId,
        projects: [],
        noProjectPinned: false,
        sessions: [],
        tasks: [],
      })),
    }
  }

  const noProjectSet = new Set<string | null>(visibleNoProjectHosts)
  return {
    placement,
    top: {
      projects: [],
      noProjectHosts: [],
      sessions: [],
      tasks: [],
    },
    byHost: shownHosts.map((hostId) => ({
      hostId,
      projects: visibleProjects.filter((project) => params.hostOfPath(project.path) === hostId),
      noProjectPinned: noProjectSet.has(hostId),
      sessions: visibleSessions.filter((session) => params.hostOfSession(session) === hostId),
      tasks: visibleTasks.filter((task) => params.hostOfPath(task.projectPath) === hostId),
    })),
  }
}
