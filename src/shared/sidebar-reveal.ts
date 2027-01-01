// Pure sidebar reveal-path derivation for locating and auto-following active sessions.

import type { NoProject, Project, ProjectGroup, SessionSummary } from './agent-host'
import { botWorkBotId, botWorkGroupKey, botWorkGroups } from './bot-work-groups'
import {
  findProjectForPath as findCanonicalProjectForPath,
  findProjectForSession as findCanonicalProjectForSession,
  pathBelongsToProject,
  sessionBelongsToProject as sessionOwnedByProject,
} from './project-ownership'
import { projectGroupCollapseKey } from './project-groups'
import {
  compareSortableSidebarRows,
  isGloballyPinned,
  isProjectPinned,
  isSidebarPinned,
  latestActivityOf,
  type SortableSidebarRow,
} from './session-pin'
import {
  matchesSidebarStatusFilters,
  shouldBypassSidebarRowLimit,
  type SidebarStatusFilter,
  type SidebarViewSessionNode,
} from './sidebar-view'
import { hasMultiHostHeadings, pinsUnderHostHeadings } from './sidebar-pins'
import type { TaskSummary } from './workflow'
import { allTaskStepSessionIds } from './workflow-step-rows'

/** Number of top-level rows shown per project group before "Show N more". */
export const SIDEBAR_ROWS_SHOWN = 5

/** Minimum hidden rows required to fold a group; hiding 1 row behind a 1-row button saves no space. */
export const SIDEBAR_MIN_HIDDEN_ROWS = 2

export const SIDEBAR_PINNED_GROUP = 'pinned'
export const SIDEBAR_NO_PROJECT_GROUP = 'no-project'
export const SIDEBAR_THIS_COMPUTER = 'this-computer'

const HOST_PATH_PREFIX = 'kettu-host:'
const QUALIFIED_HOST_PATH = /^kettu-host:([0-9a-f]{32}):([\s\S]*)$/

export function defaultHostOfPath(path: string): string | null {
  return path.startsWith(HOST_PATH_PREFIX) ? (QUALIFIED_HOST_PATH.exec(path)?.[1] ?? null) : null
}

export function noProjectGroupKey(hostId: string | null): string {
  return hostId === null ? SIDEBAR_NO_PROJECT_GROUP : `${SIDEBAR_NO_PROJECT_GROUP}:${hostId}`
}

export function hostGroupKey(hostId: string | null): string {
  return `host:${hostId ?? SIDEBAR_THIS_COMPUTER}`
}

export function noProjectStoreKey(hostId: string | null): string {
  return hostId ?? ''
}

export type SidebarRevealUnavailableReason =
  'not-found' | 'archived' | 'archived-project' | 'host-filtered' | 'status-filtered' | 'unlisted'

export type SidebarRevealAvailability = 'ok' | SidebarRevealUnavailableReason

export interface SidebarRevealPlan {
  ok: true
  /** Session ID rendered as `[data-session-id]` in the sidebar (parent row for subagents). */
  targetSessionId: string
  /** True when the requested session is a subagent represented by its nearest parent row. */
  resolvedViaParent: boolean
  /** Host owning the target row (`null` for this computer). */
  hostId: string | null
  /** Keys to remove from `collapsedProjects` so every ancestor section, group, and folder opens. */
  expandCollapsedKeys: string[]
  /** Parent session IDs and/or workflow task IDs to mark `true` in `expandedParents`. */
  expandParentIds: string[]
  /** Group key to mark `true` in `allRowsShown` when the target row falls past `rowsShown`. */
  showAllRowsKey: string | null
}

export interface SidebarRevealUnavailable {
  ok: false
  reason: SidebarRevealUnavailableReason
}

export type SidebarRevealResult = SidebarRevealPlan | SidebarRevealUnavailable

export interface SidebarRevealKeyBuilders {
  pinnedGroup?: string
  noProjectGroup?: (hostId: string | null) => string
  hostGroup?: (hostId: string | null) => string
  noProjectKey?: (hostId: string | null) => string
}

export interface SidebarRevealInput {
  sessionId: string
  sessionsById: Readonly<Record<string, SessionSummary>>
  /**
   * Every direct child of a session, archived or not, in any order. Pass a cached index's lookup
   * to spare status filters a scan of all of `sessionsById`.
   */
  childrenOf?: (parentId: string) => readonly SessionSummary[]
  projects: readonly Project[]
  tasks?: Readonly<Record<string, TaskSummary>>
  noProjects?: Readonly<Record<string, NoProject>>
  projectGroups?: Readonly<Record<string, readonly ProjectGroup[]>>
  /**
   * Hosts currently visible in the sidebar (`null` = this computer), or `null`/`undefined` in
   * single-host mode when no remote hosts exist. Sessions on hosts outside a non-null list are
   * reported as `'host-filtered'` so user-selected host filters are never silently overwritten.
   */
  hosts?: readonly (string | null)[] | null
  /** Flat arrangement: no host headings; every shown host's pins sit together above the projects. */
  flat?: boolean
  /**
   * Session IDs holding unsent composer drafts: drafted rows stay visible past `rowsShown` and
   * sort below project-pinned rows in non-`custom` modes.
   */
  draftedIds?: ReadonlySet<string>
  /** Hosts currently offline (`away`); used when checking live status filter matches. */
  away?: readonly string[]
  /** Active sidebar status filters (multi-select OR); sessions not matching report `'status-filtered'`. */
  sessionStatusFilters?: readonly SidebarStatusFilter[]
  /** Bot IDs whose project work sessions default to visible in the project sidebar (`showWorkInProjects === true`). */
  shownBotIds?: ReadonlySet<string>
  rowsShown?: number
  fallbackTitle?: string
  locale?: string
  hostOfPath?: (path: string) => string | null
  keys?: SidebarRevealKeyBuilders
}

export interface SidebarRevealViewState {
  collapsedProjects: Readonly<Record<string, true>>
  expandedParents: Readonly<Record<string, boolean>>
  allRowsShown: Readonly<Record<string, true>>
}

export interface SidebarRevealViewPatch {
  changed: boolean
  collapsedProjects?: Record<string, true>
  expandedParents?: Record<string, boolean>
  allRowsShown?: Record<string, true>
}

function isListedOrigin(summary: Pick<SessionSummary, 'origin'>): boolean {
  return (
    summary.origin !== 'routine' &&
    summary.origin !== 'task' &&
    summary.origin !== 'bot_main' &&
    summary.origin !== 'bot_work'
  )
}

function isProjectListedSession(
  summary: Pick<SessionSummary, 'origin' | 'bot'>,
  shownBotIds?: ReadonlySet<string>,
): boolean {
  if (isListedOrigin(summary)) return true
  if (summary.origin !== 'bot_work') return false
  if (summary.bot?.visibility === 'project') return true
  if (summary.bot?.visibility === 'bot_private') return false
  const botId = summary.bot?.botId
  return Boolean(botId && shownBotIds?.has(botId))
}

function isSessionArchived(
  byId: Readonly<Record<string, SessionSummary>>,
  sessionId: string,
): boolean {
  const seen = new Set<string>()
  let current: SessionSummary | undefined = byId[sessionId]
  while (current && !seen.has(current.id)) {
    if (current.archivedAt != null) return true
    seen.add(current.id)
    current = current.parentId ? byId[current.parentId] : undefined
  }
  return false
}

function findProjectForPath(projects: readonly Project[], folderPath: string): Project | undefined {
  return findCanonicalProjectForPath(projects, folderPath)
}

function findProjectForSession(
  projects: readonly Project[],
  session: Pick<SessionSummary, 'projectPath' | 'projectOwner' | 'scratch'>,
): Project | undefined {
  return findCanonicalProjectForSession(projects, session)
}

function isProjectArchived(project: Pick<Project, 'archivedAt'>): boolean {
  return project.archivedAt != null
}

function isSessionInArchivedProject(
  session: Pick<SessionSummary, 'scratch' | 'projectPath' | 'projectOwner'>,
  projects: readonly Project[],
): boolean {
  if (session.scratch) return false
  const owner = findProjectForSession(projects, session)
  return owner !== undefined && isProjectArchived(owner)
}

function isTaskInArchivedProject(task: TaskSummary, projects: readonly Project[]): boolean {
  const owner = findProjectForPath(projects, task.projectPath)
  return owner !== undefined && isProjectArchived(owner)
}

function findTaskForStepSession(
  tasks: Readonly<Record<string, TaskSummary>>,
  sessionId: string,
  hintTaskId?: string,
): TaskSummary | undefined {
  if (hintTaskId && tasks[hintTaskId]) return tasks[hintTaskId]
  for (const task of Object.values(tasks)) {
    if (allTaskStepSessionIds(task).includes(sessionId)) return task
  }
  return undefined
}

function findAdoptingTask(
  tasks: readonly TaskSummary[],
  rootSessionId: string,
): TaskSummary | undefined {
  let latest: TaskSummary | undefined
  for (const task of tasks) {
    if (task.status === 'cancelled') continue
    if (task.from?.sessionId !== rootSessionId) continue
    if (!latest || task.createdAt > latest.createdAt) latest = task
  }
  return latest
}

function listedTasksForProject(
  tasks: Readonly<Record<string, TaskSummary>>,
  project: Project,
  allProjects: readonly Project[],
): TaskSummary[] {
  return Object.values(tasks).filter(
    (task) =>
      task.archivedAt == null &&
      !isGloballyPinned(task) &&
      pathBelongsToProject(task.projectPath, project, allProjects),
  )
}

function visiblePinnedTasks(
  tasks: Readonly<Record<string, TaskSummary>>,
  projects: readonly Project[],
  hosts: readonly (string | null)[] | null | undefined,
  hostOfPath: (path: string) => string | null,
): TaskSummary[] {
  return Object.values(tasks).filter((task) => {
    if (task.archivedAt != null || !isGloballyPinned(task)) return false
    if (hosts != null && !hosts.includes(hostOfPath(task.projectPath))) return false
    return !isTaskInArchivedProject(task, projects)
  })
}

type ResolvedRevealContext =
  | SidebarRevealUnavailable
  | {
      ok: true
      kind: 'task-step'
      targetSessionId: string
      resolvedViaParent: boolean
      hostId: string | null
      task: TaskSummary
      project: Project | undefined
      ancestorSessionIds: string[]
    }
  | {
      ok: true
      kind: 'pinned-session'
      targetSessionId: string
      resolvedViaParent: boolean
      hostId: string | null
      rootSession: SessionSummary
      adoptingTask: TaskSummary | undefined
      ancestorSessionIds: string[]
    }
  | {
      ok: true
      kind: 'scratch-session'
      targetSessionId: string
      resolvedViaParent: boolean
      hostId: string | null
      rootSession: SessionSummary
      ancestorSessionIds: string[]
    }
  | {
      ok: true
      kind: 'project-session'
      targetSessionId: string
      resolvedViaParent: boolean
      hostId: string | null
      rootSession: SessionSummary
      project: Project
      adoptingTask: TaskSummary | undefined
      ancestorSessionIds: string[]
    }

function resolveRevealContext(input: SidebarRevealInput): ResolvedRevealContext {
  const { sessionId, sessionsById, projects, hosts } = input
  const tasks = input.tasks ?? {}
  const hostOfPath = input.hostOfPath ?? defaultHostOfPath

  const direct = sessionsById[sessionId]
  if (!direct) {
    const task = findTaskForStepSession(tasks, sessionId)
    if (!task) return { ok: false, reason: 'not-found' }
    if (task.archivedAt != null) return { ok: false, reason: 'archived' }
    const hostId = hostOfPath(task.projectPath)
    if (hosts != null && !hosts.includes(hostId)) return { ok: false, reason: 'host-filtered' }
    const project = findProjectForPath(projects, task.projectPath)
    if (project && isProjectArchived(project)) return { ok: false, reason: 'archived-project' }
    if (!isGloballyPinned(task) && !project) return { ok: false, reason: 'unlisted' }
    return {
      ok: true,
      kind: 'task-step',
      targetSessionId: sessionId,
      resolvedViaParent: false,
      hostId,
      task,
      project,
      ancestorSessionIds: [],
    }
  }

  if (isSessionArchived(sessionsById, sessionId)) {
    return { ok: false, reason: 'archived' }
  }

  let displaySession = direct
  let resolvedViaParent = false
  if (displaySession.origin === 'subagent') {
    const seen = new Set<string>([displaySession.id])
    let cursor: SessionSummary | undefined = displaySession.parentId
      ? sessionsById[displaySession.parentId]
      : undefined
    let parentRow: SessionSummary | undefined
    while (cursor && !seen.has(cursor.id)) {
      if (cursor.archivedAt != null) return { ok: false, reason: 'archived' }
      if (cursor.origin !== 'subagent') {
        parentRow = cursor
        break
      }
      seen.add(cursor.id)
      cursor = cursor.parentId ? sessionsById[cursor.parentId] : undefined
    }
    if (!parentRow) return { ok: false, reason: 'unlisted' }
    displaySession = parentRow
    resolvedViaParent = true
  }

  if (displaySession.origin === 'task') {
    const task = findTaskForStepSession(tasks, displaySession.id, displaySession.task?.taskId)
    if (!task) return { ok: false, reason: 'unlisted' }
    if (task.archivedAt != null) return { ok: false, reason: 'archived' }
    const hostId = hostOfPath(task.projectPath)
    if (hosts != null && !hosts.includes(hostId)) return { ok: false, reason: 'host-filtered' }
    const project = findProjectForPath(projects, task.projectPath)
    if (project && isProjectArchived(project)) return { ok: false, reason: 'archived-project' }
    if (!isGloballyPinned(task) && !project) return { ok: false, reason: 'unlisted' }
    return {
      ok: true,
      kind: 'task-step',
      targetSessionId: displaySession.id,
      resolvedViaParent,
      hostId,
      task,
      project,
      ancestorSessionIds: [],
    }
  }

  // Walk parentId links to collect the full non-subagent ancestor chain and find the tree root.
  const seen = new Set<string>([displaySession.id])
  const bottomUpAncestors: string[] = []
  let rootSession = displaySession
  while (rootSession.parentId && sessionsById[rootSession.parentId]) {
    const parent = sessionsById[rootSession.parentId]!
    if (seen.has(parent.id)) break
    if (parent.archivedAt != null) return { ok: false, reason: 'archived' }
    seen.add(parent.id)
    if (parent.origin !== 'subagent') {
      bottomUpAncestors.push(parent.id)
    }
    rootSession = parent
  }

  if (rootSession.origin === 'subagent') {
    return { ok: false, reason: 'unlisted' }
  }

  const ancestorSessionIds = bottomUpAncestors.reverse()
  const hostId = hostOfPath(rootSession.projectPath)
  if (hosts != null && !hosts.includes(hostId)) {
    return { ok: false, reason: 'host-filtered' }
  }

  if (isGloballyPinned(rootSession)) {
    if (!isListedOrigin(rootSession) || !isListedOrigin(displaySession)) {
      return { ok: false, reason: 'unlisted' }
    }
    if (isSessionInArchivedProject(rootSession, projects)) {
      return { ok: false, reason: 'archived-project' }
    }
    const adoptingTask = findAdoptingTask(
      visiblePinnedTasks(tasks, projects, hosts, hostOfPath),
      rootSession.id,
    )
    return {
      ok: true,
      kind: 'pinned-session',
      targetSessionId: displaySession.id,
      resolvedViaParent,
      hostId,
      rootSession,
      adoptingTask,
      ancestorSessionIds,
    }
  }

  if (rootSession.scratch) {
    if (!isListedOrigin(rootSession) || !isListedOrigin(displaySession)) {
      return { ok: false, reason: 'unlisted' }
    }
    return {
      ok: true,
      kind: 'scratch-session',
      targetSessionId: displaySession.id,
      resolvedViaParent,
      hostId,
      rootSession,
      ancestorSessionIds,
    }
  }

  if (
    !isProjectListedSession(rootSession, input.shownBotIds) ||
    !isProjectListedSession(displaySession, input.shownBotIds)
  ) {
    return { ok: false, reason: 'unlisted' }
  }

  const project = findProjectForSession(projects, rootSession)
  if (!project) return { ok: false, reason: 'unlisted' }
  if (isProjectArchived(project)) return { ok: false, reason: 'archived-project' }

  const adoptingTask = findAdoptingTask(
    listedTasksForProject(tasks, project, projects),
    rootSession.id,
  )
  return {
    ok: true,
    kind: 'project-session',
    targetSessionId: displaySession.id,
    resolvedViaParent,
    hostId,
    rootSession,
    project,
    adoptingTask,
    ancestorSessionIds,
  }
}

function sessionBelongsToProject(
  session: SessionSummary,
  project: Project,
  allProjects: readonly Project[],
  shownBotIds?: ReadonlySet<string>,
): boolean {
  if (session.scratch || !isProjectListedSession(session, shownBotIds)) return false
  return sessionOwnedByProject(session, project, allProjects)
}

function collectDraftedRootIds(
  sessionsById: Readonly<Record<string, SessionSummary>>,
  draftedIds: ReadonlySet<string> | undefined,
): Set<string> {
  const roots = new Set<string>()
  if (!draftedIds || draftedIds.size === 0) return roots
  for (const id of draftedIds) {
    const start = sessionsById[id]
    if (!start || start.archivedAt != null || start.origin === 'subagent') continue
    if (isSessionArchived(sessionsById, id)) continue
    const seen = new Set<string>([start.id])
    let root = start
    while (root.parentId && sessionsById[root.parentId]) {
      const parent = sessionsById[root.parentId]!
      if (seen.has(parent.id)) break
      seen.add(parent.id)
      root = parent
    }
    if (root.archivedAt == null && root.origin !== 'subagent') roots.add(root.id)
  }
  return roots
}

function prioritizeDraftSortableRows(
  rows: SortableSidebarRow[],
  draftedRowIds: ReadonlySet<string>,
  sortMode: Project['sessionSort'] | undefined,
): SortableSidebarRow[] {
  if (sortMode === 'custom' || draftedRowIds.size === 0 || rows.length < 2) return rows
  const pinned: SortableSidebarRow[] = []
  const drafted: SortableSidebarRow[] = []
  const rest: SortableSidebarRow[] = []
  for (const row of rows) {
    if (row.projectPinned) pinned.push(row)
    else if (draftedRowIds.has(row.id)) drafted.push(row)
    else rest.push(row)
  }
  return drafted.length === 0 ? rows : [...pinned, ...drafted, ...rest]
}

interface ProjectRevealRows {
  rows: SortableSidebarRow[]
  draftedRowIds: Set<string>
  /** The id of the folded row of a Bot's work that lists a session's row, by the session's id. */
  botWorkRowOf: ReadonlyMap<string, string>
}

/**
 * The rows a project's group lists, unsorted: its top-level sessions, with each Bot's work folded
 * into one row once the project lists two or more of it, and its tasks, which take the rows of the
 * sessions they started from.
 */
function projectRevealRows(params: {
  project: Project
  allProjects: readonly Project[]
  sessionsById: Readonly<Record<string, SessionSummary>>
  tasks: Readonly<Record<string, TaskSummary>>
  draftedIds?: ReadonlySet<string>
  shownBotIds?: ReadonlySet<string>
  fallbackTitle: string
}): ProjectRevealRows {
  const { project, allProjects, sessionsById, tasks, draftedIds, shownBotIds, fallbackTitle } =
    params
  const roots = new Map<string, SessionSummary>()
  const listed: SessionSummary[] = []
  for (const summary of Object.values(sessionsById)) {
    if (summary.archivedAt != null) continue
    if (!sessionBelongsToProject(summary, project, allProjects, shownBotIds)) continue
    listed.push(summary)
    if (summary.parentId && sessionsById[summary.parentId]) continue
    if (summary.origin === 'subagent' || isGloballyPinned(summary)) continue
    roots.set(summary.id, summary)
  }
  const latestAt = latestActivityOf(indexChildren(listed))

  const groupTasks = listedTasksForProject(tasks, project, allProjects)
  const origins = new Map<string, SessionSummary>()
  const taken = new Set<string>()
  const stoppedByOrigin = new Map<string, TaskSummary[]>()
  const nestedStopped = new Set<string>()
  const orderedTasks = [...groupTasks].sort((a, b) => b.createdAt - a.createdAt)
  for (const task of orderedTasks) {
    if (task.status === 'cancelled') continue
    const originId = task.from?.sessionId
    const origin = originId ? roots.get(originId) : undefined
    if (!origin || taken.has(origin.id)) continue
    origins.set(task.id, origin)
    taken.add(origin.id)
  }
  for (const task of orderedTasks) {
    if (task.status !== 'cancelled') continue
    const originId = task.from?.sessionId
    const origin = originId ? roots.get(originId) : undefined
    if (!origin || taken.has(origin.id)) continue
    let list = stoppedByOrigin.get(origin.id)
    if (!list) stoppedByOrigin.set(origin.id, (list = []))
    list.push(task)
    nestedStopped.add(task.id)
  }

  const draftedRoots = collectDraftedRootIds(sessionsById, draftedIds)
  const draftedRowIds = new Set<string>()
  const sessions = [...roots.values()].filter((summary) => !taken.has(summary.id))
  const groups = botWorkGroups(sessions, botWorkBotId)
  const botWorkRowOf = new Map<string, string>()
  const groupRows = new Map<string, SortableSidebarRow>()

  const rows: SortableSidebarRow[] = []
  for (const summary of sessions) {
    const nested = stoppedByOrigin.get(summary.id)
    const nestedUpdatedAt = nested ? Math.max(...nested.map((t) => t.updatedAt)) : 0
    const nestedDrafted =
      nested !== undefined &&
      draftedIds !== undefined &&
      draftedIds.size > 0 &&
      nested.some((t) => allTaskStepSessionIds(t).some((id) => draftedIds.has(id)))
    if (draftedRoots.has(summary.id) || nestedDrafted) draftedRowIds.add(summary.id)
    const botId = botWorkBotId(summary)
    const group = botId ? groups.get(botId) : undefined
    if (botId && group) {
      const id = botWorkGroupKey(botId, project.path)
      botWorkRowOf.set(summary.id, id)
      if (draftedRoots.has(summary.id) || nestedDrafted) draftedRowIds.add(id)
      const row = groupRows.get(id)
      if (row) {
        row.updatedAt = Math.max(row.updatedAt, latestAt(summary), nestedUpdatedAt)
        row.createdAt = Math.max(row.createdAt, summary.createdAt)
        continue
      }
      const folded: SortableSidebarRow = {
        id,
        projectPinned: false,
        pinnedAt: 0,
        updatedAt: Math.max(latestAt(summary), nestedUpdatedAt),
        createdAt: summary.createdAt,
        title: summary.bot?.botName?.trim() || botId,
      }
      groupRows.set(id, folded)
      rows.push(folded)
      continue
    }
    rows.push({
      id: summary.id,
      projectPinned: isProjectPinned(summary),
      pinnedAt: summary.pinnedAt ?? 0,
      updatedAt: Math.max(latestAt(summary), nestedUpdatedAt),
      createdAt: summary.createdAt,
      title: summary.title?.trim() || fallbackTitle,
    })
  }
  for (const task of groupTasks) {
    if (nestedStopped.has(task.id)) continue
    const origin = origins.get(task.id)
    if (
      (origin !== undefined && draftedRoots.has(origin.id)) ||
      (draftedIds !== undefined &&
        draftedIds.size > 0 &&
        allTaskStepSessionIds(task).some((id) => draftedIds.has(id)))
    ) {
      draftedRowIds.add(task.id)
    }
    rows.push({
      id: task.id,
      projectPinned: isProjectPinned(task),
      pinnedAt: task.pinnedAt ?? 0,
      updatedAt: Math.max(task.updatedAt, origin ? latestAt(origin) : 0),
      createdAt: task.createdAt,
      title: task.title?.trim() || task.id,
    })
  }
  return { rows, draftedRowIds, botWorkRowOf }
}

function isTopRowTruncatedInProject(params: {
  topRowId: string
  project: Project
  revealRows: ProjectRevealRows
  rowsShown: number
  locale?: string
}): boolean {
  const { topRowId, project, revealRows, rowsShown, locale } = params
  const { rows, draftedRowIds } = revealRows

  // Rows holding unsent drafts stay in sight past `rowsShown` via `rowInSight`.
  if (draftedRowIds.has(topRowId) || rows.length < rowsShown + SIDEBAR_MIN_HIDDEN_ROWS) return false
  const sortMode = project.sessionSort ?? 'activity'
  const ordered = prioritizeDraftSortableRows(
    [...rows].sort(compareSortableSidebarRows(sortMode, project.sessionOrder, 'top', locale)),
    draftedRowIds,
    sortMode,
  )
  const index = ordered.findIndex((row) => row.id === topRowId)
  if (index < rowsShown) return false
  let hidden = 0
  for (let i = rowsShown; i < ordered.length; i++) {
    const row = ordered[i]!
    if (!row.projectPinned && !draftedRowIds.has(row.id)) hidden++
  }
  return hidden >= SIDEBAR_MIN_HIDDEN_ROWS
}

function isTopRowTruncatedInNoProject(params: {
  topRowId: string
  hostId: string | null
  sessionsById: Readonly<Record<string, SessionSummary>>
  noProject: NoProject | undefined
  draftedIds?: ReadonlySet<string>
  rowsShown: number
  fallbackTitle: string
  locale?: string
  hostOfPath: (path: string) => string | null
}): boolean {
  const {
    topRowId,
    hostId,
    sessionsById,
    noProject,
    draftedIds,
    rowsShown,
    fallbackTitle,
    locale,
    hostOfPath,
  } = params
  const draftedRoots = collectDraftedRootIds(sessionsById, draftedIds)
  const draftedRowIds = new Set<string>()
  const rows: SortableSidebarRow[] = []
  const listed = Object.values(sessionsById).filter(
    (summary) =>
      summary.archivedAt == null &&
      summary.scratch &&
      isListedOrigin(summary) &&
      hostOfPath(summary.projectPath) === hostId,
  )
  const latestAt = latestActivityOf(indexChildren(listed))
  for (const summary of listed) {
    if (summary.parentId && sessionsById[summary.parentId]) continue
    if (summary.origin === 'subagent' || isGloballyPinned(summary)) continue
    if (draftedRoots.has(summary.id)) draftedRowIds.add(summary.id)
    rows.push({
      id: summary.id,
      projectPinned: isProjectPinned(summary),
      pinnedAt: summary.pinnedAt ?? 0,
      updatedAt: latestAt(summary),
      createdAt: summary.createdAt,
      title: summary.title?.trim() || fallbackTitle,
    })
  }

  if (draftedRowIds.has(topRowId) || rows.length < rowsShown + SIDEBAR_MIN_HIDDEN_ROWS) return false
  const sortMode = noProject?.sessionSort ?? 'activity'
  rows.sort(compareSortableSidebarRows(sortMode, noProject?.sessionOrder, 'top', locale))
  const ordered = prioritizeDraftSortableRows(rows, draftedRowIds, sortMode)
  const index = ordered.findIndex((row) => row.id === topRowId)
  if (index < rowsShown) return false
  let hidden = 0
  for (let i = rowsShown; i < ordered.length; i++) {
    const row = ordered[i]!
    if (!row.projectPinned && !draftedRowIds.has(row.id)) hidden++
  }
  return hidden >= SIDEBAR_MIN_HIDDEN_ROWS
}

function pushUnique(target: string[], key: string): void {
  if (!target.includes(key)) target.push(key)
}

function indexChildren(
  sessions: readonly SessionSummary[],
): (parentId: string) => readonly SessionSummary[] {
  const childrenByParent = new Map<string, SessionSummary[]>()
  for (const summary of sessions) {
    if (!summary.parentId) continue
    let list = childrenByParent.get(summary.parentId)
    if (!list) childrenByParent.set(summary.parentId, (list = []))
    list.push(summary)
  }
  return (parentId) => childrenByParent.get(parentId) ?? []
}

function buildRevealSessionNode(
  sessionsById: Readonly<Record<string, SessionSummary>>,
  rootId: string,
  childrenOf?: (parentId: string) => readonly SessionSummary[],
): SidebarViewSessionNode | null {
  const root = sessionsById[rootId]
  if (!root || root.archivedAt != null) return null
  const allChildrenOf = childrenOf ?? indexChildren(Object.values(sessionsById))
  const liveChildrenOf = (parentId: string) =>
    allChildrenOf(parentId).filter((child) => child.archivedAt == null)
  const seen = new Set<string>()
  const build = (summary: SessionSummary): SidebarViewSessionNode => {
    seen.add(summary.id)
    const direct = liveChildrenOf(summary.id)
    const subagents: SessionSummary[] = []
    const children: SidebarViewSessionNode[] = []
    const walkChildren = (parentId: string) => {
      for (const child of liveChildrenOf(parentId)) {
        if (seen.has(child.id)) continue
        if (child.origin === 'subagent') {
          subagents.push(child)
          seen.add(child.id)
          walkChildren(child.id)
        } else {
          children.push(build(child))
        }
      }
    }
    for (const child of direct) {
      if (seen.has(child.id)) continue
      if (child.origin === 'subagent') {
        subagents.push(child)
        seen.add(child.id)
        walkChildren(child.id)
      } else {
        children.push(build(child))
      }
    }
    const ownPermissionCount =
      summary.permissionCount + subagents.reduce((sum, a) => sum + a.permissionCount, 0)
    const ownRunning =
      summary.status === 'awaiting_permission' ||
      (summary.status === 'running' && summary.phase !== 'waiting_background')
    return {
      summary,
      children,
      subagents,
      permissionCount: ownPermissionCount + children.reduce((sum, c) => sum + c.permissionCount, 0),
      running: ownRunning || children.some((c) => c.running),
      own: { permissionCount: ownPermissionCount, running: ownRunning },
    }
  }
  return build(root)
}

function matchesRevealStatusFilters(
  resolved: Exclude<ResolvedRevealContext, SidebarRevealUnavailable>,
  input: SidebarRevealInput,
): boolean {
  const filters = input.sessionStatusFilters
  if (!filters || filters.length === 0) return true
  const away = resolved.hostId !== null && Boolean(input.away?.includes(resolved.hostId))
  if (resolved.kind === 'task-step') {
    const originId = resolved.task.from?.sessionId
    const origin = originId
      ? (buildRevealSessionNode(input.sessionsById, originId, input.childrenOf) ?? undefined)
      : undefined
    return matchesSidebarStatusFilters(
      { kind: 'task', id: resolved.task.id, task: resolved.task, origin },
      filters,
      { away },
    )
  }
  const rootNode = buildRevealSessionNode(
    input.sessionsById,
    resolved.rootSession.id,
    input.childrenOf,
  )
  if (!rootNode) return false
  if ('adoptingTask' in resolved && resolved.adoptingTask) {
    return matchesSidebarStatusFilters(
      { kind: 'task', id: resolved.adoptingTask.id, task: resolved.adoptingTask, origin: rootNode },
      filters,
      { away },
    )
  }
  return matchesSidebarStatusFilters(
    { kind: 'session', id: rootNode.summary.id, node: rootNode },
    filters,
    { away },
  )
}

/**
 * Lightweight O(depth + projects + tasks) availability check used by UI controls (such as the
 * sidebar "Locate current session" button) so streaming ticks on unrelated sessions never scan
 * sibling rows or cause re-renders. With status filters on, pass `childrenOf` to keep it so.
 */
export function checkSessionRevealAvailability(
  input: SidebarRevealInput,
): SidebarRevealAvailability {
  const resolved = resolveRevealContext(input)
  if (!resolved.ok) return resolved.reason
  if (!matchesRevealStatusFilters(resolved, input)) return 'status-filtered'
  return 'ok'
}

/**
 * Computes the exact sidebar expansion plan required to reveal `sessionId`:
 * - Ancestor container keys to clear from `collapsedProjects` (Pinned, multi-host computer and
 *   Projects headings, named project group, and project/No-project folder)
 * - Ancestor parent session IDs and/or owning workflow task IDs to enable in `expandedParents`
 * - Whether the owning folder's "Show N more" list must be expanded in `allRowsShown`
 */
export function computeSessionRevealPlan(input: SidebarRevealInput): SidebarRevealResult {
  const resolved = resolveRevealContext(input)
  if (!resolved.ok) return resolved
  if (!matchesRevealStatusFilters(resolved, input)) {
    return { ok: false, reason: 'status-filtered' }
  }

  const bypassLimit = shouldBypassSidebarRowLimit(input.sessionStatusFilters ?? [])

  const tasks = input.tasks ?? {}
  const noProjects = input.noProjects ?? {}
  const projectGroups = input.projectGroups ?? {}
  const hostOfPath = input.hostOfPath ?? defaultHostOfPath
  const rowsShown = input.rowsShown ?? SIDEBAR_ROWS_SHOWN
  const fallbackTitle = input.fallbackTitle ?? 'New session'
  const pinnedGroup = input.keys?.pinnedGroup ?? SIDEBAR_PINNED_GROUP
  const getNoProjectGroup = input.keys?.noProjectGroup ?? noProjectGroupKey
  const getHostGroup = input.keys?.hostGroup ?? hostGroupKey
  const getNoProjectKey = input.keys?.noProjectKey ?? noProjectStoreKey
  const hasHostHeadings = hasMultiHostHeadings(input.hosts, input.flat)
  const pinsUnderHost = pinsUnderHostHeadings(input.hosts, input.flat)

  const expandCollapsedKeys: string[] = []
  const expandParentIds: string[] = []
  let showAllRowsKey: string | null = null

  const openHost = (hostId: string | null) => {
    if (hasHostHeadings) pushUnique(expandCollapsedKeys, getHostGroup(hostId))
  }
  // Sidebar-wide pins (and every pin without a computer layer) live under Pinned; on-computer pins
  // in By computer live under their host heading.
  const openPins = (hostId: string | null, sidebarPin: boolean) => {
    pushUnique(
      expandCollapsedKeys,
      sidebarPin || !pinsUnderHost ? pinnedGroup : getHostGroup(hostId),
    )
  }

  const expandProjectFolder = (project: Project, hostId: string | null) => {
    if (project.pinnedAt != null) {
      openPins(hostId, project.pinScope === 'sidebar')
    } else {
      const group = project.groupId
        ? (projectGroups[getNoProjectKey(hostId)] ?? []).find((g) => g.id === project.groupId)
        : undefined
      if (group?.pinnedAt != null) {
        pushUnique(expandCollapsedKeys, pinnedGroup)
        pushUnique(expandCollapsedKeys, projectGroupCollapseKey(hostId, group.id))
      } else {
        openHost(hostId)
        if (group) {
          pushUnique(expandCollapsedKeys, projectGroupCollapseKey(hostId, group.id))
        }
      }
    }
    pushUnique(expandCollapsedKeys, project.path)
  }

  switch (resolved.kind) {
    case 'task-step': {
      pushUnique(expandParentIds, resolved.task.id)
      if (isGloballyPinned(resolved.task)) {
        openPins(resolved.hostId, isSidebarPinned(resolved.task))
      } else if (resolved.project) {
        expandProjectFolder(resolved.project, resolved.hostId)
        if (!bypassLimit) {
          const revealRows = projectRevealRows({
            project: resolved.project,
            allProjects: input.projects,
            sessionsById: input.sessionsById,
            tasks,
            draftedIds: input.draftedIds,
            shownBotIds: input.shownBotIds,
            fallbackTitle,
          })
          const originId =
            resolved.task.status === 'cancelled' ? resolved.task.from?.sessionId : undefined
          const topRowId =
            originId && revealRows.rows.some((row) => row.id === originId)
              ? originId
              : resolved.task.id
          if (
            isTopRowTruncatedInProject({
              topRowId,
              project: resolved.project,
              revealRows,
              rowsShown,
              locale: input.locale,
            })
          ) {
            showAllRowsKey = resolved.project.path
          }
        }
      }
      break
    }
    case 'pinned-session': {
      openPins(resolved.hostId, isSidebarPinned(resolved.rootSession))
      if (resolved.adoptingTask) pushUnique(expandParentIds, resolved.adoptingTask.id)
      for (const parentId of resolved.ancestorSessionIds) pushUnique(expandParentIds, parentId)
      break
    }
    case 'scratch-session': {
      const noProject = noProjects[getNoProjectKey(resolved.hostId)]
      const groupKey = getNoProjectGroup(resolved.hostId)
      if (noProject?.pinnedAt != null) openPins(resolved.hostId, noProject.pinScope === 'sidebar')
      else openHost(resolved.hostId)
      pushUnique(expandCollapsedKeys, groupKey)
      for (const parentId of resolved.ancestorSessionIds) pushUnique(expandParentIds, parentId)
      if (
        !bypassLimit &&
        isTopRowTruncatedInNoProject({
          topRowId: resolved.rootSession.id,
          hostId: resolved.hostId,
          sessionsById: input.sessionsById,
          noProject,
          draftedIds: input.draftedIds,
          rowsShown,
          fallbackTitle,
          locale: input.locale,
          hostOfPath,
        })
      ) {
        showAllRowsKey = groupKey
      }
      break
    }
    case 'project-session': {
      expandProjectFolder(resolved.project, resolved.hostId)
      if (resolved.adoptingTask) pushUnique(expandParentIds, resolved.adoptingTask.id)
      for (const parentId of resolved.ancestorSessionIds) pushUnique(expandParentIds, parentId)
      const revealRows = projectRevealRows({
        project: resolved.project,
        allProjects: input.projects,
        sessionsById: input.sessionsById,
        tasks,
        draftedIds: input.draftedIds,
        shownBotIds: input.shownBotIds,
        fallbackTitle,
      })
      // A Bot's work folded into its row shows once that row opens, and the row stands for it.
      const botWorkRow = revealRows.botWorkRowOf.get(resolved.rootSession.id)
      if (botWorkRow !== undefined) pushUnique(expandParentIds, botWorkRow)
      const topRowId = resolved.adoptingTask?.id ?? botWorkRow ?? resolved.rootSession.id
      if (
        !bypassLimit &&
        isTopRowTruncatedInProject({
          topRowId,
          project: resolved.project,
          revealRows,
          rowsShown,
          locale: input.locale,
        })
      ) {
        showAllRowsKey = resolved.project.path
      }
      break
    }
  }

  return {
    ok: true,
    targetSessionId: resolved.targetSessionId,
    resolvedViaParent: resolved.resolvedViaParent,
    hostId: resolved.hostId,
    expandCollapsedKeys,
    expandParentIds,
    showAllRowsKey,
  }
}

export interface SidebarRevealRowCandidate {
  /** True when the row sits inside the Pinned rows list (`[data-pinned-rows]`). */
  inPinnedRows: boolean
  /** True when the row sits inside Needs you (`[data-needs-you-group]`). */
  inNeedsYou: boolean
}

/**
 * Picks the canonical sidebar row index to scroll to and pulse when multiple `[data-session-id]`
 * elements exist for the same session (Needs you shortcut, Pinned row, and project duplicate):
 * 1. Prefer the row inside Pinned rows, even if a pinned project folder above it holds a duplicate.
 * 2. Otherwise prefer a row outside Needs you.
 * 3. Fall back to the first matching row.
 */
export function pickPreferredRevealRowIndex(
  candidates: readonly SidebarRevealRowCandidate[],
): number {
  if (candidates.length === 0) return -1
  const pinnedIndex = candidates.findIndex((candidate) => candidate.inPinnedRows)
  if (pinnedIndex >= 0) return pinnedIndex
  const canonicalIndex = candidates.findIndex((candidate) => !candidate.inNeedsYou)
  return canonicalIndex >= 0 ? canonicalIndex : 0
}

/**
 * Computes a minimal view-store patch for applying `plan` without rewriting untouched maps or
 * triggering redundant renders when every required container is already open.
 */
export function applyRevealPlanToViewState(
  state: SidebarRevealViewState,
  plan: SidebarRevealPlan,
): SidebarRevealViewPatch {
  let collapsedProjects: Record<string, true> | undefined
  for (const key of plan.expandCollapsedKeys) {
    if (!state.collapsedProjects[key]) continue
    collapsedProjects ??= { ...state.collapsedProjects }
    delete collapsedProjects[key]
  }

  let expandedParents: Record<string, boolean> | undefined
  for (const parentId of plan.expandParentIds) {
    if (state.expandedParents[parentId] === true) continue
    expandedParents ??= { ...state.expandedParents }
    expandedParents[parentId] = true
  }

  let allRowsShown: Record<string, true> | undefined
  if (plan.showAllRowsKey && !state.allRowsShown[plan.showAllRowsKey]) {
    allRowsShown = { ...state.allRowsShown, [plan.showAllRowsKey]: true }
  }

  const changed =
    collapsedProjects !== undefined || expandedParents !== undefined || allRowsShown !== undefined

  return {
    changed,
    ...(collapsedProjects !== undefined ? { collapsedProjects } : {}),
    ...(expandedParents !== undefined ? { expandedParents } : {}),
    ...(allRowsShown !== undefined ? { allRowsShown } : {}),
  }
}
