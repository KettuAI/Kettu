// Pure sidebar collapsed-project surfacing, row partitioning, and visible-order helpers.

import { isActivelyRunning, isWaitingBackground, type SessionSummary } from './agent-host'
import {
  defaultHostOfPath,
  hostGroupKey,
  noProjectGroupKey,
  projectsSubgroupKey,
  SIDEBAR_PINNED_GROUP,
} from './sidebar-reveal'
import type { TaskSummary } from './workflow'
import { allTaskStepSessionIds, buildWorkflowStepRows } from './workflow-step-rows'

/** Minimal session summary fields needed to decide whether a session surfaces while collapsed. */
export type CollapsedSessionSummary = Pick<
  SessionSummary,
  | 'id'
  | 'archivedAt'
  | 'origin'
  | 'status'
  | 'phase'
  | 'attention'
  | 'permissionCount'
  | 'directPermissionCount'
  | 'stillRunning'
  | 'workPending'
>

/** Structural session tree node shape compatible with `SessionNode` in the renderer store. */
export interface CollapsedSessionNode<
  TSummary extends CollapsedSessionSummary = CollapsedSessionSummary,
> {
  summary: TSummary
  children: readonly CollapsedSessionNode<TSummary>[]
  subagents: readonly CollapsedSessionSummary[]
  permissionCount: number
  running: boolean
}

/** Structural sidebar row shape compatible with `SidebarRow` in the renderer store. */
export type CollapsedSidebarRow<TNode extends CollapsedSessionNode = CollapsedSessionNode> =
  | { kind: 'session'; id: string; node: TNode }
  | { kind: 'task'; id: string; task: TaskSummary; origin?: TNode }

/** Currently open session or task identifier(s): none, a single primary ID, or a set with splits. */
export type OpenSidebarIds = string | ReadonlySet<string> | null

/** Result of splitting a project's sidebar rows into collapsed-surfaced and still-hidden sets. */
export interface CollapsedRowPartition<
  TNode extends CollapsedSessionNode,
  TRow extends CollapsedSidebarRow<TNode>,
> {
  /** Rows rendered directly under a collapsed online project folder. */
  surfaced: readonly TRow[]
  /** Rows kept hidden inside the collapsed folder. */
  hidden: readonly TRow[]
  /** Hidden session trees (including origins adopted by hidden workflow tasks). */
  hiddenNodes: readonly TNode[]
  /** Hidden workflow tasks. */
  hiddenTasks: readonly TaskSummary[]
}

const EMPTY_PARTITION: CollapsedRowPartition<CollapsedSessionNode, CollapsedSidebarRow> = {
  surfaced: [],
  hidden: [],
  hiddenNodes: [],
  hiddenTasks: [],
}

/** Extracts the active primary session or task ID from a main view descriptor. */
export function primarySidebarId(main: {
  kind: string
  sessionId?: string
  taskId?: string
}): string | null {
  if (main.kind === 'session' && main.sessionId) return main.sessionId
  if (main.kind === 'task' && main.taskId) return main.taskId
  return null
}

/** Whether `id` matches the active primary view or any visible split pane. */
export function hasOpenSidebarId(shown: OpenSidebarIds | undefined, id: string): boolean {
  if (typeof shown === 'string') return shown === id
  return shown instanceof Set && shown.has(id)
}

/** Combines the primary open session/task ID with any additional visible split-pane session IDs. */
export function resolveOpenSidebarIds(
  primary: string | null,
  extras?: readonly string[],
): OpenSidebarIds {
  if (!extras || extras.length === 0) return primary
  const set = new Set<string>(extras)
  if (primary !== null) set.add(primary)
  return set.size === 0 ? null : set
}

/** Whether a session summary is actively running, starting, or awaiting approval/input. */
export function isRunningSessionSummary(
  summary: Pick<
    SessionSummary,
    'status' | 'phase' | 'attention' | 'permissionCount' | 'directPermissionCount' | 'archivedAt'
  >,
): boolean {
  if (summary.archivedAt != null) return false
  return (
    isActivelyRunning(summary) ||
    summary.status === 'starting' ||
    summary.permissionCount > 0 ||
    (summary.directPermissionCount ?? 0) > 0 ||
    summary.attention === 'permission'
  )
}

/**
 * Whether a session summary has active background work: waiting_background, workPending, or
 * listed/unnamed stillRunning tasks (commands, sub-agents, monitors, scheduled jobs).
 */
export function isBackgroundSessionSummary(
  summary: Pick<SessionSummary, 'status' | 'phase' | 'stillRunning' | 'workPending' | 'archivedAt'>,
): boolean {
  if (summary.archivedAt != null || summary.status === 'failed') return false
  if (isWaitingBackground(summary)) return true
  if (summary.workPending === true) return true
  const still = summary.stillRunning
  if (!still) return false
  return (
    still.commands > 0 ||
    still.subagents > 0 ||
    (still.monitors ?? 0) > 0 ||
    (still.scheduled ?? 0) > 0 ||
    still.unnamed === true
  )
}

/** Whether a non-failed, non-bot-work session has a newly completed unread reply waiting to be read. */
export function isUnreadSessionSummary(
  summary: Pick<SessionSummary, 'origin' | 'status' | 'attention' | 'archivedAt'>,
): boolean {
  return (
    summary.archivedAt == null &&
    summary.origin !== 'bot_work' &&
    summary.attention === 'unread' &&
    summary.status !== 'failed'
  )
}

/** Whether a session summary stays visible while its project folder is collapsed. */
export function isCollapsedVisibleSessionSummary(
  summary: Pick<
    SessionSummary,
    | 'origin'
    | 'status'
    | 'phase'
    | 'attention'
    | 'permissionCount'
    | 'directPermissionCount'
    | 'stillRunning'
    | 'workPending'
    | 'archivedAt'
  >,
): boolean {
  return (
    isRunningSessionSummary(summary) ||
    isBackgroundSessionSummary(summary) ||
    isUnreadSessionSummary(summary)
  )
}

/** Whether a session node has active, background, or unread work itself, in sub-sessions, or in sub-agents. */
export function isCollapsedVisibleSessionNode(node: CollapsedSessionNode): boolean {
  if (node.summary.archivedAt != null) return false
  if (node.running || node.permissionCount > 0) return true
  if (isCollapsedVisibleSessionSummary(node.summary)) return true
  if (
    node.subagents.some(
      (agent) =>
        agent.archivedAt == null &&
        (isRunningSessionSummary(agent) || isBackgroundSessionSummary(agent)),
    )
  ) {
    return true
  }
  return node.children.some(isCollapsedVisibleSessionNode)
}

/** Whether a session node (or any non-archived sub-session / sub-agent inside it) is currently open. */
export function isOpenSessionNode(
  node: CollapsedSessionNode,
  shown: OpenSidebarIds | undefined,
): boolean {
  if (!shown || node.summary.archivedAt != null) return false
  if (hasOpenSidebarId(shown, node.summary.id)) return true
  if (
    node.subagents.some((agent) => agent.archivedAt == null && hasOpenSidebarId(shown, agent.id))
  ) {
    return true
  }
  return node.children.some((child) => isOpenSessionNode(child, shown))
}

/** Whether a sidebar row (session tree or workflow task with steps/origin) is currently open. */
export function isOpenSidebarRow(
  row: CollapsedSidebarRow,
  shown: OpenSidebarIds | undefined,
): boolean {
  if (!shown) return false
  if (row.kind === 'session') return isOpenSessionNode(row.node, shown)
  if (row.task.archivedAt != null) return false
  if (hasOpenSidebarId(shown, row.task.id)) return true
  if (row.origin !== undefined && isOpenSessionNode(row.origin, shown)) return true
  return allTaskStepSessionIds(row.task).some((id) => hasOpenSidebarId(shown, id))
}

/** Whether a sidebar row stays visible directly beneath a collapsed online project folder. */
export function isCollapsedVisibleRow(row: CollapsedSidebarRow, shown?: OpenSidebarIds): boolean {
  if (isOpenSidebarRow(row, shown)) return true
  if (row.kind === 'session') return isCollapsedVisibleSessionNode(row.node)
  if (row.task.archivedAt != null) return false
  if (
    row.task.status === 'running' &&
    (row.task.running || (row.task.needsYou && !row.task.error))
  ) {
    return true
  }
  if (!(row.task.status === 'running' && row.task.error) && row.task.unread) return true
  return row.origin !== undefined && isCollapsedVisibleSessionNode(row.origin)
}

/**
 * Splits a project group's sorted rows into surfaced rows (shown beneath the collapsed header when
 * `!open && !away`) and hidden rows (passed to `collapsedFolderStatus` to avoid duplicate counting).
 */
export function partitionCollapsedRows<TNode extends CollapsedSessionNode>(
  rows: readonly CollapsedSidebarRow<TNode>[],
  options: {
    open: boolean
    away?: boolean
    shown?: OpenSidebarIds
  },
): CollapsedRowPartition<TNode, CollapsedSidebarRow<TNode>> {
  if (options.open) {
    return EMPTY_PARTITION as unknown as CollapsedRowPartition<TNode, CollapsedSidebarRow<TNode>>
  }

  const surfaced: CollapsedSidebarRow<TNode>[] = []
  const hidden: CollapsedSidebarRow<TNode>[] = []
  const hiddenNodes: TNode[] = []
  const hiddenTasks: TaskSummary[] = []
  const away = options.away === true

  for (const row of rows) {
    if (!away && isCollapsedVisibleRow(row, options.shown)) {
      surfaced.push(row)
      continue
    }
    hidden.push(row)
    if (row.kind === 'session') {
      hiddenNodes.push(row.node)
    } else {
      hiddenTasks.push(row.task)
      if (row.origin) hiddenNodes.push(row.origin)
    }
  }

  return { surfaced, hidden, hiddenNodes, hiddenTasks }
}

/** Fast-path visibility check for a top-level session under its leaf project or No-project folder. */
export function isCollapsedFolderSessionVisible(params: {
  collapsed: boolean
  away: boolean
  isShown: boolean
  summary: Pick<
    SessionSummary,
    | 'origin'
    | 'status'
    | 'phase'
    | 'attention'
    | 'permissionCount'
    | 'directPermissionCount'
    | 'stillRunning'
    | 'workPending'
    | 'archivedAt'
  >
}): boolean {
  if (!params.collapsed) return true
  if (params.away) return false
  return params.isShown || isCollapsedVisibleSessionSummary(params.summary)
}

/** Flattens session trees into keyboard-navigation ID order honoring `expanded`. */
export function flattenSessionTree(
  nodes: readonly CollapsedSessionNode[],
  expanded: (id: string) => boolean,
): string[] {
  const out: string[] = []
  const walk = (list: readonly CollapsedSessionNode[]) => {
    for (const node of list) {
      out.push(node.summary.id)
      if (node.children.length > 0 && expanded(node.summary.id)) walk(node.children)
    }
  }
  walk(nodes)
  return out
}

/** View state slice consumed by `collectVisibleSidebarOrder`. */
export interface VisibleOrderView {
  main: { kind: string; sessionId?: string; taskId?: string }
  collapsedProjects: Readonly<Record<string, true>>
  expandedParents: Readonly<Record<string, boolean>>
  openSessionIds?: readonly string[]
  hosts?: readonly (string | null)[] | null
  away?: readonly string[]
}

/** Pinned project or No-project folder entry in Pinned order. */
export interface VisibleOrderPinnedFolder<TProject extends { path: string }> {
  project: TProject | null
  hostId: string | null
}

/** Host sidebar entry in manual or activity order. */
export type VisibleOrderHostEntry<TProject extends { path: string }> =
  | { kind: 'no-project'; key: string }
  | { kind: 'project'; key: string; project: TProject }
  | { kind: 'group'; key: string; projects: readonly TProject[] }

/** Key builders matching the sidebar view store keys. */
export interface VisibleOrderKeyBuilders {
  pinnedGroup?: string
  noProjectGroup?: (hostId: string | null) => string
  hostGroup?: (hostId: string | null) => string
  projectsGroup?: (hostId: string | null) => string
}

/** Pre-resolved row and group providers consumed by `collectVisibleSidebarOrder`. */
export interface VisibleOrderSources<
  TProject extends { path: string },
  TNode extends CollapsedSessionNode,
  TRow extends CollapsedSidebarRow<TNode>,
> {
  needsYouRows: () => readonly TRow[]
  pinnedFolders: () => readonly VisibleOrderPinnedFolder<TProject>[]
  pinnedRows: () => readonly TRow[]
  hostEntries: (hostId: string | null) => readonly VisibleOrderHostEntry<TProject>[]
  projectRows: (project: TProject) => readonly TRow[]
  noProjectRows: (hostId: string | null) => readonly TRow[]
  isTaskExpanded: (row: Extract<TRow, { kind: 'task' }>) => boolean
  hostOfPath?: (path: string) => string | null
  keys?: VisibleOrderKeyBuilders
}

/**
 * Computes the deduplicated visible sidebar row ID order across Needs you, Pinned, and each host's
 * No project, named project groups, and projects. Collapsed online project and No-project folders
 * keep their surfaced rows (running, waiting, background, open, or newly completed unread) in the
 * exact same order they render, while collapsed Pinned, host, Projects, and named project group
 * sections hide their contents.
 */
export function collectVisibleSidebarOrder<
  TProject extends { path: string },
  TNode extends CollapsedSessionNode,
  TRow extends CollapsedSidebarRow<TNode>,
>(view: VisibleOrderView, sources: VisibleOrderSources<TProject, TNode, TRow>): string[] {
  const expanded = (id: string) => view.expandedParents[id] ?? false
  const shownIds = resolveOpenSidebarIds(primarySidebarId(view.main), view.openSessionIds)
  const hosts = view.hosts ?? [null]
  const hasHostHeadings = (view.hosts?.length ?? 0) > 1
  const hostOfPath = sources.hostOfPath ?? defaultHostOfPath
  const pinnedGroup = sources.keys?.pinnedGroup ?? SIDEBAR_PINNED_GROUP
  const getNoProjectGroup = sources.keys?.noProjectGroup ?? noProjectGroupKey
  const getHostGroup = sources.keys?.hostGroup ?? hostGroupKey
  const getProjectsGroup = sources.keys?.projectsGroup ?? projectsSubgroupKey

  const hostAway = (hostId: string | null) =>
    hostId !== null && Boolean(view.away?.includes(hostId))
  const reachable = (path: string) => !hostAway(hostOfPath(path))

  const flatten = (rows: readonly TRow[], open = true): string[] =>
    rows.flatMap((row) =>
      row.kind === 'session'
        ? flattenSessionTree([row.node], open ? expanded : () => false)
        : [
            row.id,
            ...(open && sources.isTaskExpanded(row as Extract<TRow, { kind: 'task' }>)
              ? [
                  ...(row.origin ? [row.origin.summary.id] : []),
                  ...buildWorkflowStepRows(row.task).map((step) => step.id),
                ]
              : []),
          ],
    )

  const projectRows = (project: TProject): string[] => {
    const collapsed = Boolean(view.collapsedProjects[project.path])
    if (collapsed && !reachable(project.path)) return []
    const rows = sources.projectRows(project)
    return flatten(collapsed ? rows.filter((row) => isCollapsedVisibleRow(row, shownIds)) : rows)
  }

  const noProjectRows = (hostId: string | null): string[] => {
    const collapsed = Boolean(view.collapsedProjects[getNoProjectGroup(hostId)])
    if (collapsed && hostAway(hostId)) return []
    const rows = sources.noProjectRows(hostId)
    return flatten(collapsed ? rows.filter((row) => isCollapsedVisibleRow(row, shownIds)) : rows)
  }

  const folderRows = (folder: VisibleOrderPinnedFolder<TProject>): string[] =>
    folder.project ? projectRows(folder.project) : noProjectRows(folder.hostId)

  const order = [
    ...(view.hosts ? flatten(sources.needsYouRows(), false) : []),
    ...(view.collapsedProjects[pinnedGroup]
      ? []
      : [...sources.pinnedFolders().flatMap(folderRows), ...flatten(sources.pinnedRows())]),
    ...hosts.flatMap((hostId) => {
      if (
        hasHostHeadings &&
        (view.collapsedProjects[getHostGroup(hostId)] ||
          view.collapsedProjects[getProjectsGroup(hostId)])
      ) {
        return []
      }
      return sources.hostEntries(hostId).flatMap((entry) => {
        if (entry.kind === 'no-project') return noProjectRows(hostId)
        if (entry.kind === 'project') return projectRows(entry.project)
        return view.collapsedProjects[entry.key] ? [] : entry.projects.flatMap(projectRows)
      })
    }),
  ]

  // A row Needs you lists is listed in its project as well; keyboard navigation visits it once.
  return [...new Set(order)]
}
