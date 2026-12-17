// Pure sidebar collapsed-folder status aggregation and visible-order helpers.

import {
  hasActiveBackgroundWork,
  isActivelyRunning,
  type SessionSummary,
  type StillRunning,
} from './agent-host'
import { hasMultiHostHeadings, pinsUnderHostHeadings } from './sidebar-pins'
import { hostGroupKey, noProjectGroupKey, SIDEBAR_PINNED_GROUP } from './sidebar-reveal'
import type { TaskSummary } from './workflow'
import { buildWorkflowStepRows } from './workflow-step-rows'

/** Minimal background activity shape aggregated across sessions inside a folder. */
export type CollapsedFolderBackground = Pick<
  StillRunning,
  'commands' | 'subagents' | 'monitors' | 'scheduled' | 'unnamed'
>

/** Minimal session summary fields needed by collapsed folder status and visible-order helpers. */
export type CollapsedSessionSummary = Pick<
  SessionSummary,
  | 'id'
  | 'archivedAt'
  | 'origin'
  | 'status'
  | 'phase'
  | 'attention'
  | 'permissionCount'
  | 'interrupted'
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
  own?: {
    permissionCount: number
    running: boolean
  }
}

/** Structural sidebar row shape compatible with `SidebarRow` in the renderer store. */
export type CollapsedSidebarRow<TNode extends CollapsedSessionNode = CollapsedSessionNode> =
  | { kind: 'session'; id: string; node: TNode }
  | { kind: 'task'; id: string; task: TaskSummary; origin?: TNode }

export type CollapsedFolderIndicatorKind =
  'waiting' | 'running' | 'starting' | 'background' | 'failed' | 'interrupted' | 'unread'

export interface CollapsedFolderStatusCounts {
  waiting: number
  running: number
  starting: number
  background: number
  failed: number
  interrupted: number
  unread: number
}

/**
 * Priority order for collapsed project folder indicators: active running, starting, and background
 * sessions always surface the nine-dot loading indicator ahead of historical failed, interrupted,
 * or unread items; waiting approval sits at the top and renders alongside the nine-dot indicator
 * whenever both are active simultaneously.
 */
export const COLLAPSED_FOLDER_PRIORITY: readonly CollapsedFolderIndicatorKind[] = [
  'waiting',
  'running',
  'starting',
  'background',
  'failed',
  'interrupted',
  'unread',
]

function hasActiveStillRunning(still: CollapsedFolderBackground | null | undefined): boolean {
  if (!still) return false
  return (
    still.commands > 0 ||
    still.subagents > 0 ||
    (still.monitors ?? 0) > 0 ||
    (still.scheduled ?? 0) > 0 ||
    still.unnamed === true
  )
}

function isFailedSummary(summary: Pick<SessionSummary, 'status' | 'attention'>): boolean {
  return summary.attention === 'error' || summary.status === 'failed'
}

function isBackgroundRunningSummary(
  summary: Pick<
    SessionSummary,
    'status' | 'phase' | 'attention' | 'stillRunning' | 'workPending' | 'archivedAt'
  >,
): boolean {
  if (summary.archivedAt != null || isFailedSummary(summary)) return false
  return summary.workPending === true || hasActiveBackgroundWork(summary)
}

function isRunningSubagentWithoutWait(
  agent: Pick<SessionSummary, 'archivedAt' | 'status' | 'phase' | 'attention' | 'permissionCount'>,
): boolean {
  return (
    agent.archivedAt == null &&
    agent.permissionCount === 0 &&
    agent.attention !== 'permission' &&
    agent.status !== 'awaiting_permission' &&
    isActivelyRunning(agent)
  )
}

/** Joins `stillRunning` summaries across sessions, falling back to `unnamed` when needed. */
export function joinCollapsedBackground(
  items: readonly (CollapsedFolderBackground | null | undefined)[],
  forceUnnamed = false,
): CollapsedFolderBackground | null {
  let commands = 0
  let subagents = 0
  let monitors = 0
  let scheduled = 0
  let unnamed = forceUnnamed
  for (const item of items) {
    commands += item?.commands ?? 0
    subagents += item?.subagents ?? 0
    monitors += item?.monitors ?? 0
    scheduled += item?.scheduled ?? 0
    if (item?.unnamed) unnamed = true
  }
  if (commands + subagents + monitors + scheduled > 0) {
    return {
      commands,
      subagents,
      ...(monitors > 0 ? { monitors } : {}),
      ...(scheduled > 0 ? { scheduled } : {}),
    }
  }
  return unnamed ? { commands: 0, subagents: 0, unnamed: true } : null
}

/** Classifies a single non-archived session node into its highest-priority collapsed folder bucket. */
export function classifyCollapsedFolderSession(
  node: CollapsedSessionNode,
): CollapsedFolderIndicatorKind | null {
  const { summary } = node
  if (summary.archivedAt != null) return null
  const ownPermissionCount = node.own?.permissionCount ?? summary.permissionCount
  const ownRunning = node.own?.running ?? isActivelyRunning(summary)
  // Bot work sessions are read-only for users; their own permission prompts are handled by the Bot
  // and count as running rather than waiting for user approval on the project folder.
  if (
    summary.origin !== 'bot_work' &&
    (ownPermissionCount > 0 ||
      summary.attention === 'permission' ||
      summary.status === 'awaiting_permission')
  ) {
    return 'waiting'
  }
  if (
    ownRunning ||
    isActivelyRunning(summary) ||
    (summary.origin === 'bot_work' && ownPermissionCount > 0) ||
    node.subagents.some(isRunningSubagentWithoutWait)
  ) {
    return 'running'
  }
  if (
    summary.status === 'starting' ||
    node.subagents.some((agent) => agent.archivedAt == null && agent.status === 'starting')
  ) {
    return 'starting'
  }
  if (isBackgroundRunningSummary(summary) || node.subagents.some(isBackgroundRunningSummary)) {
    return 'background'
  }
  if (isFailedSummary(summary)) {
    return 'failed'
  }
  if (summary.interrupted) {
    return 'interrupted'
  }
  if (summary.origin !== 'bot_work' && summary.attention === 'unread') {
    return 'unread'
  }
  return null
}

/** Classifies a single non-archived workflow task into its highest-priority collapsed folder bucket. */
export function classifyCollapsedFolderTask(
  task: TaskSummary,
): CollapsedFolderIndicatorKind | null {
  if (task.archivedAt != null) return null
  const live = task.status === 'running'
  if (live && task.needsYou && !task.error) return 'waiting'
  if (live && task.running) return 'running'
  if (live && task.error) return 'failed'
  if (task.unread) return 'unread'
  return null
}

export interface CollectedCollapsedFolderStatus {
  kind: CollapsedFolderIndicatorKind
  counts: CollapsedFolderStatusCounts
  background: CollapsedFolderBackground | null
  hasWaiting: boolean
  hasRunning: boolean
  /**
   * True when at least one sub-agent is actively running concurrently behind a session whose own
   * bucket is `waiting`, so the running nine-dot indicator is still surfaced alongside waiting.
   */
  hasConcurrentRunning: boolean
}

/**
 * Collects non-archived session, sub-session, sub-agent, and workflow task status counts inside a
 * project folder. Returns null while its host is unreachable or when every item is idle.
 */
export function collectCollapsedFolderStatus(
  nodes: readonly CollapsedSessionNode[],
  options: {
    away?: boolean
    tasks?: readonly TaskSummary[]
  } = {},
): CollectedCollapsedFolderStatus | null {
  if (options.away) return null

  const counts: CollapsedFolderStatusCounts = {
    waiting: 0,
    running: 0,
    starting: 0,
    background: 0,
    failed: 0,
    interrupted: 0,
    unread: 0,
  }
  const backgroundItems: (CollapsedFolderBackground | null | undefined)[] = []
  let hasUnnamedBackground = false
  let hasConcurrentRunning = false

  const walk = (list: readonly CollapsedSessionNode[]) => {
    for (const node of list) {
      const { summary } = node
      if (summary.archivedAt != null) continue
      const kind = classifyCollapsedFolderSession(node)
      if (kind) counts[kind]++

      if (
        kind === 'waiting' &&
        (node.subagents.some(isRunningSubagentWithoutWait) ||
          node.subagents.some(
            (agent) =>
              agent.archivedAt == null &&
              (agent.status === 'starting' || isBackgroundRunningSummary(agent)),
          ))
      ) {
        hasConcurrentRunning = true
      }

      if (!isFailedSummary(summary)) {
        if (hasActiveStillRunning(summary.stillRunning)) {
          backgroundItems.push(summary.stillRunning)
        } else if (hasActiveBackgroundWork(summary) || summary.workPending === true) {
          hasUnnamedBackground = true
        }
      }
      for (const agent of node.subagents) {
        if (agent.archivedAt != null || isFailedSummary(agent)) continue
        if (hasActiveStillRunning(agent.stillRunning)) {
          backgroundItems.push(agent.stillRunning)
        } else if (hasActiveBackgroundWork(agent) || agent.workPending === true) {
          hasUnnamedBackground = true
        }
      }

      if (node.children.length > 0) walk(node.children)
    }
  }
  walk(nodes)

  for (const task of options.tasks ?? []) {
    const kind = classifyCollapsedFolderTask(task)
    if (kind) counts[kind]++
  }

  const kind = COLLAPSED_FOLDER_PRIORITY.find((item) => counts[item] > 0)
  if (!kind) return null

  const background =
    counts.background > 0 || backgroundItems.length > 0 || hasUnnamedBackground
      ? joinCollapsedBackground(backgroundItems, counts.background > 0 || hasUnnamedBackground)
      : null
  const hasWaiting = counts.waiting > 0
  const hasRunning =
    counts.running > 0 || counts.starting > 0 || counts.background > 0 || hasConcurrentRunning

  return {
    kind,
    counts,
    background,
    hasWaiting,
    hasRunning,
    hasConcurrentRunning,
  }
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
  hosts?: readonly (string | null)[] | null
  away?: readonly string[]
  /** Collect pinned items from all shown hosts into one top-level Pinned group. */
  globalPins?: boolean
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
}

/** Pre-resolved row and group providers consumed by `collectVisibleSidebarOrder`. */
export interface VisibleOrderSources<
  TProject extends { path: string },
  TNode extends CollapsedSessionNode,
  TRow extends CollapsedSidebarRow<TNode>,
> {
  needsYouRows: () => readonly TRow[]
  pinnedFolders: () => readonly VisibleOrderPinnedFolder<TProject>[]
  /** The pinned sessions and tasks in Pinned order; with a host, only that host's. */
  pinnedRows: (hostId?: string | null) => readonly TRow[]
  hostEntries: (hostId: string | null) => readonly VisibleOrderHostEntry<TProject>[]
  projectRows: (project: TProject) => readonly TRow[]
  noProjectRows: (hostId: string | null) => readonly TRow[]
  isTaskExpanded: (row: Extract<TRow, { kind: 'task' }>) => boolean
  hostOfPath?: (path: string) => string | null
  keys?: VisibleOrderKeyBuilders
}

/**
 * Computes the deduplicated visible sidebar row ID order across Needs you, Pinned, and each host's
 * No project, named project groups, and projects. With host headings and `globalPins` off, each
 * host lists its own pins under its heading and there is no top-level Pinned group; with
 * `globalPins` on, all shown hosts' pins appear in the top-level Pinned group above the hosts. Any
 * collapsed container (Pinned, host, named project group, project folder, No-project folder,
 * parent session, or workflow task) hides all of its contents.
 */
export function collectVisibleSidebarOrder<
  TProject extends { path: string },
  TNode extends CollapsedSessionNode,
  TRow extends CollapsedSidebarRow<TNode>,
>(view: VisibleOrderView, sources: VisibleOrderSources<TProject, TNode, TRow>): string[] {
  const expanded = (id: string) => view.expandedParents[id] ?? false
  const hosts = view.hosts ?? [null]
  const hasHostHeadings = hasMultiHostHeadings(view.hosts)
  const pinsUnderHost = pinsUnderHostHeadings(view.hosts, view.globalPins)
  const pinnedGroup = sources.keys?.pinnedGroup ?? SIDEBAR_PINNED_GROUP
  const getNoProjectGroup = sources.keys?.noProjectGroup ?? noProjectGroupKey
  const getHostGroup = sources.keys?.hostGroup ?? hostGroupKey

  // A row Needs you lists is listed in its project as well; keyboard navigation visits it once.
  const out: string[] = []
  const seen = new Set<string>()
  const push = (id: string) => {
    if (seen.has(id)) return
    seen.add(id)
    out.push(id)
  }

  const pushTree = (node: TNode, open: boolean) => {
    push(node.summary.id)
    if (open && node.children.length > 0 && expanded(node.summary.id)) {
      for (const child of node.children) pushTree(child as TNode, true)
    }
  }

  const pushRows = (rows: readonly TRow[], open = true) => {
    for (const row of rows) {
      if (row.kind === 'session') {
        pushTree(row.node, open)
      } else {
        push(row.id)
        if (open && sources.isTaskExpanded(row as Extract<TRow, { kind: 'task' }>)) {
          if (row.origin) push(row.origin.summary.id)
          for (const step of buildWorkflowStepRows(row.task)) push(step.id)
        }
      }
    }
  }

  const pushProjectRows = (project: TProject) => {
    if (!view.collapsedProjects[project.path]) pushRows(sources.projectRows(project))
  }

  const pushNoProjectRows = (hostId: string | null) => {
    if (!view.collapsedProjects[getNoProjectGroup(hostId)]) pushRows(sources.noProjectRows(hostId))
  }

  const pushFolderRows = (folder: VisibleOrderPinnedFolder<TProject>) => {
    if (folder.project) pushProjectRows(folder.project)
    else pushNoProjectRows(folder.hostId)
  }

  if (view.hosts) pushRows(sources.needsYouRows(), false)

  if (!pinsUnderHost && !view.collapsedProjects[pinnedGroup]) {
    for (const folder of sources.pinnedFolders()) pushFolderRows(folder)
    pushRows(sources.pinnedRows())
  }

  const cachedPinnedFolders = pinsUnderHost ? sources.pinnedFolders() : null
  for (const hostId of hosts) {
    if (hasHostHeadings && view.collapsedProjects[getHostGroup(hostId)]) continue
    if (pinsUnderHost && cachedPinnedFolders) {
      for (const folder of cachedPinnedFolders) {
        if (folder.hostId === hostId) pushFolderRows(folder)
      }
      pushRows(sources.pinnedRows(hostId))
    }
    for (const entry of sources.hostEntries(hostId)) {
      if (entry.kind === 'no-project') pushNoProjectRows(hostId)
      else if (entry.kind === 'project') pushProjectRows(entry.project)
      else if (!view.collapsedProjects[entry.key]) {
        for (const project of entry.projects) pushProjectRows(project)
      }
    }
  }

  return out
}

export interface ParentRowExpansionInput {
  hasChildren: boolean
  userExpanded: boolean | undefined
  childActive: boolean
  swarmActive: boolean
}

/**
 * Resolves a parent sidebar row's expanded state and whether auto-expansion should latch into
 * `expandedParents`. Latching on either sub-session or Swarm activity keeps Swarm member lists
 * from flickering open and shut as workers alternate between working and idle, while still
 * honoring explicit user collapse (`userExpanded === false`).
 */
export function resolveParentRowExpansion(input: ParentRowExpansionInput): {
  expanded: boolean
  shouldLatch: boolean
} {
  const autoExpand = input.childActive || input.swarmActive
  const expanded = input.hasChildren && (input.userExpanded ?? autoExpand)
  const shouldLatch = input.hasChildren && autoExpand && input.userExpanded === undefined
  return { expanded, shouldLatch }
}
