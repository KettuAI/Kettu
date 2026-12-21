// Pure sidebar View panel helpers: active-first session ordering (stable across non-status
// updates), multi-select OR status filtering, active-option detection, and filter bar summary.

import { hasWorkflowSessionWaiting } from './activity-workflow'
import type { SessionSummary } from './agent-host'
import type { ProjectSortMode } from './project-sort'
import type { RoutineView } from './routines'
import { isProjectPinned } from './session-pin'
import type { TaskSummary } from './workflow'

/** Canonical display and persistence order for sidebar status filter chips. */
export const SIDEBAR_STATUS_FILTERS = ['running', 'waiting', 'unread'] as const

/** One status filter chip in the sidebar View panel (`multi-select = OR`). */
export type SidebarStatusFilter = (typeof SIDEBAR_STATUS_FILTERS)[number]

/**
 * Active-first priority tier inside a project or No-project group:
 * - `0`: waiting for user approval
 * - `1`: actively running
 * - `2`: starting up
 * - `3`: inactive (keeps the project's own sort order)
 */
export type ActiveSessionTier = 0 | 1 | 2 | 3

/** Renderer view options controlled by the sidebar View panel. */
export interface SidebarViewOptions {
  projectSort: ProjectSortMode
  activeSessionsFirst: boolean
  sessionStatusFilters: readonly SidebarStatusFilter[]
}

/** Minimal session summary fields read by sidebar active-first ordering and status filtering. */
export type SidebarViewSessionSummary = Pick<
  SessionSummary,
  | 'id'
  | 'archivedAt'
  | 'settledAt'
  | 'origin'
  | 'status'
  | 'phase'
  | 'attention'
  | 'permissionCount'
  | 'directPermissionCount'
  | 'pinnedAt'
  | 'pinScope'
  | 'scratch'
>

/** Structural session tree node shape compatible with `SessionNode` in the renderer store. */
export interface SidebarViewSessionNode<
  TSummary extends SidebarViewSessionSummary = SidebarViewSessionSummary,
> {
  summary: TSummary
  children: readonly SidebarViewSessionNode<TSummary>[]
  subagents: readonly SidebarViewSessionSummary[]
  permissionCount: number
  running: boolean
  own?: {
    permissionCount: number
    running: boolean
  }
}

/** Minimal routine fields read when matching project routine rows against status filters. */
export type SidebarViewRoutineSummary = Pick<RoutineView, 'activeRun' | 'unseen'>

/** Structural sidebar row shape compatible with `SidebarRow` in the renderer store. */
export type SidebarViewRow<TNode extends SidebarViewSessionNode = SidebarViewSessionNode> =
  | { kind: 'session'; id: string; node: TNode }
  | { kind: 'task'; id: string; task: TaskSummary; origin?: TNode }
  | { kind: 'bot-work'; id: string; botId?: string; nodes: readonly TNode[] }
  | { kind: 'routine'; id: string; routine: SidebarViewRoutineSummary }

/** Normalized status flags for a session node or sidebar row. */
export interface SidebarRowStatusFlags {
  waiting: boolean
  running: boolean
  starting: boolean
  unread: boolean
}

/** Per-row snapshot remembered across renders so active rows do not reshuffle on non-status updates. */
export interface ActiveSessionOrderEntry {
  tier: ActiveSessionTier
  index: number
}

export type ActiveSessionOrderSnapshot = ReadonlyMap<string, ActiveSessionOrderEntry>

const EMPTY_FLAGS: SidebarRowStatusFlags = {
  waiting: false,
  running: false,
  starting: false,
  unread: false,
}

const STATUS_FILTER_SET: ReadonlySet<unknown> = new Set(SIDEBAR_STATUS_FILTERS)

/** Validates a persisted `activeSessionsFirst` boolean, defaulting to `false`. */
export function readActiveSessionsFirst(value: unknown): boolean {
  return value === true
}

/** Type guard for valid sidebar status filter IDs. */
export function isSidebarStatusFilter(value: unknown): value is SidebarStatusFilter {
  return STATUS_FILTER_SET.has(value)
}

/**
 * Reads and normalizes persisted status filters into canonical chip order (`running`, `waiting`,
 * `unread`), dropping invalid or duplicate values.
 */
export function readSidebarStatusFilters(value: unknown): SidebarStatusFilter[] {
  if (!Array.isArray(value) || value.length === 0) return []
  const picked = new Set<SidebarStatusFilter>()
  for (const item of value) {
    if (isSidebarStatusFilter(item)) picked.add(item)
  }
  if (picked.size === 0) return []
  return SIDEBAR_STATUS_FILTERS.filter((filter) => picked.has(filter))
}

/** Toggles `filter` in `current`, keeping canonical order without mutating `current`. */
export function toggleSidebarStatusFilter(
  current: readonly SidebarStatusFilter[],
  filter: SidebarStatusFilter,
): SidebarStatusFilter[] {
  const picked = new Set(current)
  if (picked.has(filter)) picked.delete(filter)
  else picked.add(filter)
  return SIDEBAR_STATUS_FILTERS.filter((item) => picked.has(item))
}

/** Structural equality check for normalized status filter arrays. */
export function sameSidebarStatusFilters(
  a: readonly SidebarStatusFilter[],
  b: readonly SidebarStatusFilter[],
): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

/**
 * Whether any non-default View panel option is currently active:
 * - project sort is `'activity'`
 * - `"Show active sessions first"` is enabled
 * - one or more `"Only show"` status filter chips are selected
 */
export function hasActiveSidebarViewOptions(options: SidebarViewOptions): boolean {
  return (
    options.projectSort !== 'manual' ||
    options.activeSessionsFirst ||
    options.sessionStatusFilters.length > 0
  )
}

/** Formats the active status filter bar label (e.g. "筛选：运行中、未读" / "Filter: Running, Unread"). */
export function formatSidebarFilterBarText(
  filters: readonly SidebarStatusFilter[],
  options: {
    names: Readonly<Record<SidebarStatusFilter, string>>
    separator: string
    format: (joined: string) => string
  },
): string | null {
  const normalized = readSidebarStatusFilters(filters)
  if (normalized.length === 0) return null
  const joined = normalized.map((filter) => options.names[filter]).join(options.separator)
  return options.format(joined)
}

function isRunningTurn(summary: Pick<SidebarViewSessionSummary, 'status' | 'phase'>): boolean {
  return summary.status === 'running' && summary.phase !== 'waiting_background'
}

/**
 * Resolves waiting, running, starting, and unread flags for a session tree node (walking
 * non-archived sub-sessions and sub-agents).
 *
 * - An offline host (`away: true`) suppresses all live/indicator flags so disconnected hosts never
 *   float or match live filters.
 * - `bot_work` sessions follow Kettu's read-only approval rule: only `directPermissionCount > 0`
 *   (or a waiting ordinary child) marks `waiting`; Bot-managed permission waits count as `running`,
 *   and `bot_work` never reports user-facing `unread`.
 * - A session strictly paused in `awaiting_permission` marks `waiting` without spuriously marking
 *   `running` unless a sub-session or sub-agent is actively running in parallel.
 */
export function sessionNodeStatusFlags(
  node: SidebarViewSessionNode,
  options?: { away?: boolean },
): SidebarRowStatusFlags {
  if (options?.away || node.summary.archivedAt != null || node.summary.settledAt != null) {
    return EMPTY_FLAGS
  }

  let waiting = false
  let running = false
  let starting = false
  let unread = false

  const walk = (current: SidebarViewSessionNode) => {
    const { summary } = current
    if (summary.archivedAt != null) return
    const ownPermissionCount = current.own?.permissionCount ?? summary.permissionCount

    if (summary.origin === 'bot_work') {
      if ((summary.directPermissionCount ?? 0) > 0) {
        waiting = true
      } else if (
        ownPermissionCount > 0 ||
        summary.permissionCount > 0 ||
        summary.status === 'awaiting_permission' ||
        summary.attention === 'permission'
      ) {
        running = true
      }
      if (isRunningTurn(summary)) running = true
      if (summary.status === 'starting') starting = true
    } else {
      if (ownPermissionCount > 0 || hasWorkflowSessionWaiting(summary)) {
        waiting = true
      }
      if (isRunningTurn(summary)) running = true
      if (summary.status === 'starting') starting = true
      if (summary.attention === 'unread') unread = true
    }

    for (const agent of current.subagents) {
      if (agent.archivedAt != null) continue
      if (summary.origin !== 'bot_work' && hasWorkflowSessionWaiting(agent)) {
        waiting = true
      }
      if (isRunningTurn(agent)) running = true
      if (agent.status === 'starting') starting = true
    }

    for (const child of current.children) {
      walk(child)
    }
  }

  walk(node)
  return { waiting, running, starting, unread }
}

/** Resolves status flags for any sidebar row (session, workflow task, folded bot-work, or routine). */
export function sidebarRowStatusFlags(
  row: SidebarViewRow,
  options?: { away?: boolean },
): SidebarRowStatusFlags {
  if (options?.away) return EMPTY_FLAGS

  if (row.kind === 'session') {
    return sessionNodeStatusFlags(row.node)
  }

  if (row.kind === 'bot-work') {
    let waiting = false
    let running = false
    let starting = false
    for (const node of row.nodes) {
      const flags = sessionNodeStatusFlags(node)
      if (flags.waiting) waiting = true
      if (flags.running) running = true
      if (flags.starting) starting = true
    }
    return { waiting, running, starting, unread: false }
  }

  if (row.kind === 'routine') {
    const status = row.routine.activeRun?.status
    return {
      waiting: status === 'waiting',
      running: status === 'running',
      starting: status === 'starting',
      unread: row.routine.unseen.ended > 0,
    }
  }

  const { task, origin } = row
  if (task.archivedAt != null) return EMPTY_FLAGS
  const originFlags = origin ? sessionNodeStatusFlags(origin) : EMPTY_FLAGS
  const live = task.status === 'running'
  const waiting =
    originFlags.waiting ||
    (live && (Boolean(task.needsYou) || task.steps.some((step) => step.state === 'needs_you')))
  const running =
    originFlags.running ||
    (live && (Boolean(task.running) || task.steps.some((step) => step.state === 'running')))
  const starting = originFlags.starting
  const unread = originFlags.unread || Boolean(task.unread)
  return { waiting, running, starting, unread }
}

/**
 * Active-first tier for a sidebar row:
 * `0` (waiting for approval) < `1` (running) < `2` (starting) < `3` (everything else).
 */
export function activeSessionTier(
  row: SidebarViewRow,
  options?: { away?: boolean },
): ActiveSessionTier {
  const flags = sidebarRowStatusFlags(row, options)
  if (flags.waiting) return 0
  if (flags.running) return 1
  if (flags.starting) return 2
  return 3
}

/**
 * Multi-select OR filter check for a sidebar row:
 * - empty `filters`: matches every row
 * - `'waiting'`: waiting for approval (`flags.waiting`)
 * - `'running'`: actively running or starting (`flags.running || flags.starting`)
 * - `'unread'`: unread reply or task (`flags.unread`)
 */
export function matchesSidebarStatusFilters(
  row: SidebarViewRow,
  filters: readonly SidebarStatusFilter[],
  options?: { away?: boolean },
): boolean {
  if (filters.length === 0) return true
  const flags = sidebarRowStatusFlags(row, options)
  for (const filter of filters) {
    if (filter === 'waiting' && flags.waiting) return true
    if (filter === 'running' && (flags.running || flags.starting)) return true
    if (filter === 'unread' && flags.unread) return true
  }
  return false
}

/**
 * Applies `"Show active sessions first"` inside a project or No-project group:
 * - Routine rows always stay first, followed by project-pinned sessions in their existing order.
 * - Remaining active rows float above inactive rows in tier order: waiting -> running -> starting.
 * - Inactive rows keep the exact relative order produced by the project's own sort mode.
 * - When `previous` is provided, rows that remain in the exact same active tier preserve their
 *   previous relative order instead of reshuffling on streaming/progress updates; rows move only
 *   when their status tier changes (newly entering rows sit ahead of existing rows in that tier).
 */
export function orderSidebarRowsActiveFirst<TRow extends SidebarViewRow>(
  rows: readonly TRow[],
  options?: {
    enabled?: boolean
    away?: boolean
    previous?: ActiveSessionOrderSnapshot | null
  },
): { rows: TRow[]; snapshot: ActiveSessionOrderSnapshot | null } {
  if (!options?.enabled) {
    return { rows: [...rows], snapshot: null }
  }

  const away = options.away ?? false
  const previous = options.previous ?? null
  const routines: TRow[] = []
  const projectPinned: TRow[] = []
  const active: Array<{
    row: TRow
    tier: 0 | 1 | 2
    baseIndex: number
    wasInSameTier: boolean
    prevIndex: number
  }> = []
  const inactive: TRow[] = []

  let baseIndex = 0
  for (const row of rows) {
    if (row.kind === 'routine') {
      routines.push(row)
      continue
    }
    if (row.kind === 'session' && isProjectPinned(row.node.summary)) {
      projectPinned.push(row)
      continue
    }
    const tier = activeSessionTier(row, { away })
    if (tier === 3) {
      inactive.push(row)
    } else {
      const prevEntry = previous?.get(row.id)
      const wasInSameTier = prevEntry !== undefined && prevEntry.tier === tier
      active.push({
        row,
        tier,
        baseIndex,
        wasInSameTier,
        prevIndex: wasInSameTier ? prevEntry.index : -1,
      })
    }
    baseIndex++
  }

  active.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier
    if (a.wasInSameTier !== b.wasInSameTier) return a.wasInSameTier ? 1 : -1
    if (a.wasInSameTier) return a.prevIndex - b.prevIndex
    return a.baseIndex - b.baseIndex
  })

  const snapshot = new Map<string, ActiveSessionOrderEntry>()
  for (let i = 0; i < active.length; i++) {
    const item = active[i]!
    snapshot.set(item.row.id, { tier: item.tier, index: i })
  }

  return {
    rows: [...routines, ...projectPinned, ...active.map((item) => item.row), ...inactive],
    snapshot,
  }
}

/**
 * Filters a group's sidebar rows by active status filters (`multi-select = OR`).
 *
 * For folded `bot-work` rows, retains only matching member sessions (dropping the row if none
 * match, unwrapping to a single `session` row if exactly one matches, or keeping the folded row
 * with only matching members if two or more match). Supports a per-row `away` callback for
 * multi-host sections such as a global top Pinned group.
 */
export function filterSidebarRowsByStatus<
  TNode extends SidebarViewSessionNode,
  TRow extends SidebarViewRow<TNode>,
>(
  rows: readonly TRow[],
  filters: readonly SidebarStatusFilter[],
  options?: { away?: boolean | ((row: TRow) => boolean) },
): TRow[] {
  if (filters.length === 0) return [...rows]
  const resolveAway =
    typeof options?.away === 'function' ? options.away : () => Boolean(options?.away)

  const out: TRow[] = []
  for (const row of rows) {
    const away = resolveAway(row)
    if (row.kind === 'bot-work') {
      const matchedNodes = row.nodes.filter((node) =>
        matchesSidebarStatusFilters({ kind: 'session', id: node.summary.id, node }, filters, {
          away,
        }),
      )
      if (matchedNodes.length === 0) continue
      if (matchedNodes.length === 1) {
        const single = matchedNodes[0]!
        out.push({ kind: 'session', id: single.summary.id, node: single } as unknown as TRow)
      } else {
        out.push({ ...row, nodes: matchedNodes })
      }
      continue
    }
    if (matchesSidebarStatusFilters(row, filters, { away })) {
      out.push(row)
    }
  }
  return out
}

/** Whether at least one row in `rows` matches the active status filters (or no filters are active). */
export function hasMatchingSidebarRow<TRow extends SidebarViewRow>(
  rows: readonly TRow[],
  filters: readonly SidebarStatusFilter[],
  options?: { away?: boolean | ((row: TRow) => boolean) },
): boolean {
  if (filters.length === 0) return rows.length > 0
  const resolveAway =
    typeof options?.away === 'function' ? options.away : () => Boolean(options?.away)
  return rows.some((row) => matchesSidebarStatusFilters(row, filters, { away: resolveAway(row) }))
}

/** Whether the 5-row per-project truncation limit should be bypassed (always bypassed while filtering). */
export function shouldBypassSidebarRowLimit(filters: readonly SidebarStatusFilter[]): boolean {
  return filters.length > 0
}
