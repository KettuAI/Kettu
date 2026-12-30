// Pure sidebar collapsed-folder status aggregation and visible-order helpers.

import {
  backgroundWorkState,
  hasActiveBackgroundWork,
  isActivelyRunning,
  sessionBackgroundWorkState,
  showsFailure,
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
  'commands' | 'subagents' | 'monitors' | 'workflows' | 'scheduled' | 'nextScheduledAt' | 'unnamed'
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
  | 'folderAsk'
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
  /** Non-archived side chats of this session, aggregated into collapsed folder status. */
  sides?: readonly CollapsedSessionSummary[]
  permissionCount: number
  running: boolean
  own?: {
    permissionCount: number
    running: boolean
  }
}

/** Structural sidebar row shape compatible with `SidebarRow` in the renderer store. */
export type CollapsedSidebarRow<TNode extends CollapsedSessionNode = CollapsedSessionNode> =
  | { kind: 'session'; id: string; node: TNode; stoppedTasks?: readonly TaskSummary[] }
  | { kind: 'task'; id: string; task: TaskSummary; origin?: TNode }
  | { kind: 'bot-work'; id: string; nodes: readonly TNode[] }

export type CollapsedFolderIndicatorKind =
  | 'waiting'
  | 'running'
  | 'starting'
  | 'background'
  | 'failed'
  | 'interrupted'
  | 'unread'
  | 'scheduled'

export interface CollapsedFolderStatusCounts {
  waiting: number
  running: number
  starting: number
  background: number
  failed: number
  interrupted: number
  unread: number
  scheduled: number
}

/**
 * Priority order for collapsed project folder indicators: active running, starting, and background
 * sessions always surface the nine-dot loading indicator ahead of historical failed, interrupted,
 * unread, or waiting-for-time scheduled items; waiting approval sits at the top and renders
 * alongside the nine-dot indicator whenever both are active simultaneously.
 */
export const COLLAPSED_FOLDER_PRIORITY: readonly CollapsedFolderIndicatorKind[] = [
  'waiting',
  'running',
  'starting',
  'background',
  'failed',
  'interrupted',
  'unread',
  'scheduled',
]

function hasTrackedStillRunning(still: CollapsedFolderBackground | null | undefined): boolean {
  return backgroundWorkState(still) !== 'none'
}

function isBackgroundRunningSummary(
  summary: Pick<
    SessionSummary,
    | 'status'
    | 'phase'
    | 'attention'
    | 'manualUnread'
    | 'stillRunning'
    | 'workPending'
    | 'archivedAt'
  >,
): boolean {
  if (summary.archivedAt != null || showsFailure(summary)) return false
  return summary.workPending === true || sessionBackgroundWorkState(summary) === 'running'
}

function isScheduledOnlySummary(
  summary: Pick<
    SessionSummary,
    | 'status'
    | 'phase'
    | 'attention'
    | 'manualUnread'
    | 'stillRunning'
    | 'workPending'
    | 'archivedAt'
  >,
): boolean {
  if (summary.archivedAt != null || showsFailure(summary)) return false
  return summary.workPending !== true && sessionBackgroundWorkState(summary) === 'scheduled'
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
  let workflows = 0
  let scheduled = 0
  let nextScheduledAt: number | undefined
  let unnamed = forceUnnamed
  for (const item of items) {
    commands += item?.commands ?? 0
    subagents += item?.subagents ?? 0
    monitors += item?.monitors ?? 0
    workflows += item?.workflows ?? 0
    scheduled += item?.scheduled ?? 0
    if (typeof item?.nextScheduledAt === 'number' && Number.isFinite(item.nextScheduledAt)) {
      nextScheduledAt =
        nextScheduledAt === undefined
          ? item.nextScheduledAt
          : Math.min(nextScheduledAt, item.nextScheduledAt)
    }
    if (item?.unnamed) unnamed = true
  }
  if (commands + subagents + monitors + workflows + scheduled > 0) {
    return {
      commands,
      subagents,
      ...(monitors > 0 ? { monitors } : {}),
      ...(workflows > 0 ? { workflows } : {}),
      ...(scheduled > 0 ? { scheduled } : {}),
      ...(scheduled > 0 && nextScheduledAt !== undefined ? { nextScheduledAt } : {}),
    }
  }
  return unnamed ? { commands: 0, subagents: 0, unnamed: true } : null
}

function isWaitingSide(side: CollapsedSessionSummary): boolean {
  return (
    side.archivedAt == null &&
    (Boolean(side.folderAsk) ||
      side.permissionCount > 0 ||
      side.attention === 'permission' ||
      side.status === 'awaiting_permission')
  )
}

function isRunningSideWithoutWait(side: CollapsedSessionSummary): boolean {
  return side.archivedAt == null && !isWaitingSide(side) && isActivelyRunning(side)
}

/** Classifies a single non-archived session node into its highest-priority collapsed folder bucket. */
export function classifyCollapsedFolderSession(
  node: CollapsedSessionNode,
): CollapsedFolderIndicatorKind | null {
  const { summary } = node
  if (summary.archivedAt != null) return null
  const ownPermissionCount = node.own?.permissionCount ?? summary.permissionCount
  const ownRunning = node.own?.running ?? isActivelyRunning(summary)
  const sides = node.sides
  // Bot work sessions are read-only for users; their own permission prompts are handled by the Bot
  // and count as running rather than waiting for user approval on the project folder.
  if (
    summary.folderAsk ||
    (summary.origin !== 'bot_work' &&
      (ownPermissionCount > 0 ||
        summary.attention === 'permission' ||
        summary.status === 'awaiting_permission')) ||
    Boolean(sides?.some(isWaitingSide))
  ) {
    return 'waiting'
  }
  if (
    ownRunning ||
    isActivelyRunning(summary) ||
    (summary.origin === 'bot_work' && ownPermissionCount > 0) ||
    node.subagents.some(isRunningSubagentWithoutWait) ||
    Boolean(sides?.some(isRunningSideWithoutWait))
  ) {
    return 'running'
  }
  if (
    summary.status === 'starting' ||
    node.subagents.some((agent) => agent.archivedAt == null && agent.status === 'starting') ||
    Boolean(sides?.some((side) => side.archivedAt == null && side.status === 'starting'))
  ) {
    return 'starting'
  }
  if (
    isBackgroundRunningSummary(summary) ||
    node.subagents.some(isBackgroundRunningSummary) ||
    Boolean(sides?.some(isBackgroundRunningSummary))
  ) {
    return 'background'
  }
  if (showsFailure(summary)) {
    return 'failed'
  }
  if (summary.interrupted) {
    return 'interrupted'
  }
  if (
    summary.attention === 'unread' ||
    Boolean(
      sides?.some(
        (side) => side.archivedAt == null && !showsFailure(side) && side.attention === 'unread',
      ),
    )
  ) {
    return 'unread'
  }
  if (isScheduledOnlySummary(summary) || node.subagents.some(isScheduledOnlySummary)) {
    return 'scheduled'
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
    scheduled: 0,
  }
  const backgroundItems: (CollapsedFolderBackground | null | undefined)[] = []
  let hasUnnamedBackground = false
  let hasConcurrentRunning = false

  const seen = new Set<string>()
  const walk = (list: readonly CollapsedSessionNode[]) => {
    for (const node of list) {
      const { summary } = node
      if (summary.archivedAt != null || seen.has(summary.id)) continue
      seen.add(summary.id)
      const kind = classifyCollapsedFolderSession(node)
      if (kind) counts[kind]++

      if (
        kind === 'waiting' &&
        (node.subagents.some(isRunningSubagentWithoutWait) ||
          node.subagents.some(
            (agent) =>
              agent.archivedAt == null &&
              (agent.status === 'starting' || isBackgroundRunningSummary(agent)),
          ) ||
          Boolean(
            node.sides?.some(
              (side) =>
                isRunningSideWithoutWait(side) ||
                (side.archivedAt == null &&
                  (side.status === 'starting' || isBackgroundRunningSummary(side))),
            ),
          ))
      ) {
        hasConcurrentRunning = true
      }

      if (!showsFailure(summary)) {
        if (hasTrackedStillRunning(summary.stillRunning)) {
          backgroundItems.push(summary.stillRunning)
        } else if (hasActiveBackgroundWork(summary) || summary.workPending === true) {
          hasUnnamedBackground = true
        }
      }
      for (const agent of node.subagents) {
        if (agent.archivedAt != null || showsFailure(agent)) continue
        if (hasTrackedStillRunning(agent.stillRunning)) {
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
  /** Flat arrangement: no host headings; every shown host's pins sit together above the projects. */
  flat?: boolean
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
 * Whether a stopped workflow's steps are expanded in the sidebar. Defaults to collapsed (`false`)
 * whenever `expandedParents[taskId]` has not been explicitly toggled so that workflows stopped
 * from another device stay folded consistently across DOM, keyboard order, and visibility checks.
 */
export function isStoppedWorkflowStepsExpanded(
  expandedParents: Readonly<Record<string, boolean>>,
  taskId: string,
): boolean {
  return expandedParents[taskId] === true
}

/**
 * Computes the deduplicated visible sidebar row ID order across Pinned and each host's
 * No project, named project groups, and projects. With host headings and `flat` off, each
 * host lists its own pins under its heading and there is no top-level Pinned group; with
 * `flat` on there are no host headings and all shown hosts' pins sit above the projects. Any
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
  const hasHostHeadings = hasMultiHostHeadings(view.hosts, view.flat)
  const pinsUnderHost = pinsUnderHostHeadings(view.hosts, view.flat)
  const pinnedGroup = sources.keys?.pinnedGroup ?? SIDEBAR_PINNED_GROUP
  const getNoProjectGroup = sources.keys?.noProjectGroup ?? noProjectGroupKey
  const getHostGroup = sources.keys?.hostGroup ?? hostGroupKey

  // A pinned folder's rows may repeat in the host lists; keyboard navigation visits each once.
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
        if (open && row.stoppedTasks) {
          for (const task of row.stoppedTasks) {
            push(task.id)
            if (isStoppedWorkflowStepsExpanded(view.expandedParents, task.id)) {
              for (const step of buildWorkflowStepRows(task)) push(step.id)
            }
          }
        }
      } else if (row.kind === 'bot-work') {
        // A Bot's folded row is no session of its own: its sessions show once it opens.
        if (open && expanded(row.id)) for (const node of row.nodes) pushTree(node, true)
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

/**
 * Minimal view state slice mutated when folding a single sidebar group or batch-collapsing /
 * expanding visible groups in a scope.
 */
export interface SidebarCollapseState {
  collapsedProjects: Readonly<Record<string, true>>
  allRowsShown: Readonly<Record<string, true>>
}

export interface SidebarCollapsePatch {
  collapsedProjects: Record<string, true>
  allRowsShown?: Record<string, true>
}

/**
 * Toggles a single sidebar group key in `collapsedProjects`. When folding a group, clears
 * `allRowsShown[key]` so reopening the folder returns to the default 5 rows.
 */
export function toggleSidebarGroupCollapse(
  state: SidebarCollapseState,
  key: string,
): SidebarCollapsePatch {
  const collapsedProjects = { ...state.collapsedProjects }
  if (collapsedProjects[key]) {
    delete collapsedProjects[key]
    return { collapsedProjects }
  }
  collapsedProjects[key] = true
  if (!state.allRowsShown[key]) return { collapsedProjects }
  const allRowsShown = { ...state.allRowsShown }
  delete allRowsShown[key]
  return { collapsedProjects, allRowsShown }
}

/** Visible collapsible group keys inside a sidebar scope (single-host or one host section). */
export interface SidebarVisibleGroupsInput {
  /** Collapse keys of projects shown in this scope (already filtered for archived / host / pins). */
  projectKeys: readonly string[]
  /** Collapse keys of custom project groups (`project-group:*`) in this scope. */
  customGroupKeys: readonly string[]
  /** Collapse keys of projects nested inside a custom group or collapsible Pinned header. */
  nestedProjectKeys?: ReadonlySet<string>
  /** Collapse key of the Pinned section when a collapsible Pinned header is visible in this scope. */
  pinnedGroupKey?: string | null
  /** Collapse key of the No project folder when visible in this scope. */
  noProjectGroupKey?: string | null
  /** Whether the visible No project folder sits inside the collapsible Pinned header. */
  noProjectNestedInPinned?: boolean
}

export interface SidebarCollapsibleScope {
  /** Every collapsible group key in this scope (used when collapsing or expanding all). */
  allKeys: string[]
  /**
   * Top-level visible collapsible group keys whose open state determines whether any visible group
   * is currently open (excludes folders hidden inside a collapsed custom group or collapsed Pinned).
   */
  topLevelKeys: string[]
}

/**
 * Collects the collapsible group keys for a sidebar scope: projects, custom groups
 * (`project-group:*`), Pinned (when rendered with its own collapsible header), and No project
 * (when visible). Bots are intentionally excluded because Bots have their own header.
 */
export function collectSidebarCollapsibleScope(
  input: SidebarVisibleGroupsInput,
): SidebarCollapsibleScope {
  const allKeys: string[] = []
  const seenAll = new Set<string>()
  const pushAll = (key: string | null | undefined) => {
    if (!key || seenAll.has(key)) return
    seenAll.add(key)
    allKeys.push(key)
  }

  const topLevelKeys: string[] = []
  const seenTop = new Set<string>()
  const pushTop = (key: string | null | undefined) => {
    if (!key || seenTop.has(key)) return
    seenTop.add(key)
    topLevelKeys.push(key)
  }

  const nested = input.nestedProjectKeys
  if (input.pinnedGroupKey) {
    pushAll(input.pinnedGroupKey)
    pushTop(input.pinnedGroupKey)
  }
  for (const key of input.customGroupKeys) {
    pushAll(key)
    pushTop(key)
  }
  if (input.noProjectGroupKey) {
    pushAll(input.noProjectGroupKey)
    if (!input.noProjectNestedInPinned) pushTop(input.noProjectGroupKey)
  }
  for (const key of input.projectKeys) {
    pushAll(key)
    if (!nested?.has(key)) pushTop(key)
  }

  return { allKeys, topLevelKeys }
}

/**
 * Returns whether at least one visible group in `scope` is currently expanded.
 * Folders nested inside a collapsed custom group or collapsed Pinned header are represented by
 * their parent container key in `topLevelKeys`.
 */
export function hasAnyOpenSidebarGroup(
  collapsedProjects: Readonly<Record<string, true>>,
  scope: Pick<SidebarCollapsibleScope, 'topLevelKeys'>,
): boolean {
  return scope.topLevelKeys.some((key) => !collapsedProjects[key])
}

/** Returns whether at least one group in `scope` is currently collapsed. */
export function hasAnyCollapsedSidebarGroup(
  collapsedProjects: Readonly<Record<string, true>>,
  scope: Pick<SidebarCollapsibleScope, 'allKeys'>,
): boolean {
  return scope.allKeys.some((key) => Boolean(collapsedProjects[key]))
}

/**
 * Shared state updater for collapsing or expanding every visible group in a scope.
 * When collapsing (`collapsed === true`), clears `allRowsShown` for those keys so projects
 * reopen at the default 5 rows. Leaves keys outside `keys` (such as Bots or other hosts) intact.
 */
export function setSidebarGroupsCollapsed(
  state: SidebarCollapseState,
  keys: readonly string[],
  collapsed: boolean,
): SidebarCollapsePatch | null {
  if (keys.length === 0) return null
  let collapsedProjects: Record<string, true> | undefined
  let allRowsShown: Record<string, true> | undefined

  for (const key of keys) {
    if (collapsed) {
      if (!state.collapsedProjects[key]) {
        collapsedProjects ??= { ...state.collapsedProjects }
        collapsedProjects[key] = true
      }
      if (state.allRowsShown[key]) {
        allRowsShown ??= { ...state.allRowsShown }
        delete allRowsShown[key]
      }
    } else if (state.collapsedProjects[key]) {
      collapsedProjects ??= { ...state.collapsedProjects }
      delete collapsedProjects[key]
    }
  }

  if (collapsedProjects === undefined && allRowsShown === undefined) return null
  return {
    collapsedProjects: collapsedProjects ?? { ...state.collapsedProjects },
    ...(allRowsShown !== undefined ? { allRowsShown } : {}),
  }
}
