// Shared Overview session scope, recent-session eligibility, and lightweight status filtering.

import { isActivelyRunning, isWaitingBackground, type SessionSummary } from './agent-host'
import { botChatOfSession, isBotWorkProjectVisible, type BotView } from './bots'
import { userWaitingCount } from './session-groups'
import type { TaskSummary } from './workflow'

/** Active Overview row states pinned ahead of recent sessions. */
export const OVERVIEW_ACTIVE_STATES = ['ready', 'you', 'running', 'waiting', 'stopped'] as const
export type OverviewActiveState = (typeof OVERVIEW_ACTIVE_STATES)[number]

/** Every Overview row state in display order, with recent history trailing active work. */
export const OVERVIEW_STATES = [...OVERVIEW_ACTIVE_STATES, 'recent'] as const
export type OverviewState = (typeof OVERVIEW_STATES)[number]

/** Lightweight status filter tabs shared by the Overview Inbox layout. */
export const OVERVIEW_STATUS_FILTERS = ['all', 'pending', 'running', 'recent'] as const
export type OverviewStatusFilter = (typeof OVERVIEW_STATUS_FILTERS)[number]

/** Initial number of recent items rendered in Overview before progressive expansion. */
export const DEFAULT_OVERVIEW_RECENT_LIMIT = 20

export type RecentOverviewCandidate =
  | { kind: 'session'; summary: SessionSummary; updatedAt: number; id: string }
  | { kind: 'task'; task: TaskSummary; updatedAt: number; id: string }

export interface RecentOverviewSelection {
  items: RecentOverviewCandidate[]
  total: number
  hasMore: boolean
}

export interface SelectRecentOverviewOptions {
  /** Session IDs already represented in active Overview rows (or waiting queues). */
  excludeSessionIds?: ReadonlySet<string>
  /** Workflow task IDs already represented in active Overview rows. */
  excludeTaskIds?: ReadonlySet<string>
  /** Known Bots, used to hide archived Bot chats from recent history. */
  bots?: Readonly<Record<string, BotView>>
  /** Returns true when a session belongs to an archived project. */
  isArchivedProject?: (summary: SessionSummary) => boolean
  /** Returns true when a workflow task belongs to an archived project. */
  isArchivedTaskProject?: (projectPath: string) => boolean
  /** Maximum number of recent items to return in `items`. */
  limit?: number
}

export interface OverviewStatusCountInput {
  waitingRequests: number
  ready: number
  running: number
  waitingBackground: number
  stopped: number
  recentTotal: number
}

/** Maps a fine-grained Overview row state to its lightweight status filter bucket. */
export function overviewStatusBucket(state: OverviewState): Exclude<OverviewStatusFilter, 'all'> {
  switch (state) {
    case 'you':
    case 'ready':
    case 'stopped':
      return 'pending'
    case 'running':
    case 'waiting':
      return 'running'
    case 'recent':
      return 'recent'
  }
}

/** Whether an Overview row state matches the selected lightweight status filter. */
export function matchesOverviewStatusFilter(
  state: OverviewState,
  filter: OverviewStatusFilter,
): boolean {
  return filter === 'all' || overviewStatusBucket(state) === filter
}

/** Computes counts for the lightweight Overview status filter tabs (All / Pending / Running / Recent). */
export function countOverviewStatusFilters(
  counts: OverviewStatusCountInput,
): Record<OverviewStatusFilter, number> {
  const pending = counts.waitingRequests + counts.ready + counts.stopped
  const running = counts.running + counts.waitingBackground
  const recent = counts.recentTotal
  return {
    all: pending + running + recent,
    pending,
    running,
    recent,
  }
}

function isSessionCurrentlyActive(summary: SessionSummary): boolean {
  return (
    summary.status === 'running' ||
    summary.status === 'starting' ||
    summary.status === 'awaiting_permission' ||
    summary.status === 'failed' ||
    summary.permissionCount > 0 ||
    (summary.directPermissionCount ?? 0) > 0 ||
    (summary.attention === 'permission' && !summary.folderAsk) ||
    summary.attention === 'error' ||
    summary.attention === 'unread' ||
    summary.stillRunning != null ||
    isActivelyRunning(summary) ||
    isWaitingBackground(summary)
  )
}

function isArchivedWithAncestors(
  byId: Readonly<Record<string, SessionSummary>>,
  summary: SessionSummary,
): boolean {
  const seen = new Set<string>()
  let current: SessionSummary | undefined = summary
  while (current && !seen.has(current.id)) {
    if (current.archivedAt !== null) return true
    seen.add(current.id)
    current = current.parentId ? byId[current.parentId] : undefined
  }
  return false
}

/**
 * Whether an individual session summary is eligible to appear in the Overview "Recent sessions"
 * section (as opposed to active sections, archives, drafts, or internal sub-sessions).
 */
export function isRecentOverviewSessionEligible(
  summary: SessionSummary,
  options?: {
    archivedProject?: boolean
    archivedBotChat?: boolean
    bot?: Pick<BotView, 'showWorkInProjects'> | null
  },
): boolean {
  if (summary.archivedAt !== null) return false
  if (summary.prepared) return false
  if (options?.archivedProject) return false
  if (userWaitingCount(summary) > 0) return false
  if (isSessionCurrentlyActive(summary)) return false

  if (summary.origin === 'user') return true
  if (summary.origin === 'bot_main') {
    return summary.empty !== true && !options?.archivedBotChat
  }
  if (summary.origin === 'bot_work') {
    if (!isBotWorkProjectVisible(summary, options?.bot)) return false
    return summary.status === 'ready' || summary.status === 'closed' || summary.lastTurn != null
  }
  return false
}

function topRootIdOf(
  byId: Readonly<Record<string, SessionSummary>>,
  summary: SessionSummary,
): string {
  const seen = new Set<string>()
  let current = summary
  while (current.parentId && byId[current.parentId] && !seen.has(current.id)) {
    seen.add(current.id)
    current = byId[current.parentId]!
  }
  return current.id
}

function collectActiveRootIds(byId: Readonly<Record<string, SessionSummary>>): Set<string> {
  const activeRoots = new Set<string>()
  for (const summary of Object.values(byId)) {
    if (isArchivedWithAncestors(byId, summary)) continue
    if (userWaitingCount(summary) > 0 || isSessionCurrentlyActive(summary)) {
      activeRoots.add(topRootIdOf(byId, summary))
    }
  }
  return activeRoots
}

/**
 * Selects non-active recent top-level sessions and finished workflow tasks for Overview, ordered
 * newest first, excluding anything already surfaced in the pinned active sections or archived.
 */
export function selectRecentOverviewItems(
  sessionsById: Readonly<Record<string, SessionSummary>>,
  tasks: Readonly<Record<string, TaskSummary>>,
  options?: SelectRecentOverviewOptions,
): RecentOverviewSelection {
  const excludeSessionIds = options?.excludeSessionIds
  const excludeTaskIds = options?.excludeTaskIds
  const bots = options?.bots
  const isArchivedProject = options?.isArchivedProject
  const isArchivedTaskProject = options?.isArchivedTaskProject
  const limit = Math.max(0, options?.limit ?? DEFAULT_OVERVIEW_RECENT_LIMIT)
  const activeRootIds = collectActiveRootIds(sessionsById)

  const candidates: RecentOverviewCandidate[] = []

  for (const summary of Object.values(sessionsById)) {
    if (excludeSessionIds?.has(summary.id) || activeRootIds.has(summary.id)) continue
    // Sub-sessions stay nested under their parent row rather than duplicating as top-level items.
    if (summary.parentId !== null && sessionsById[summary.parentId] !== undefined) continue
    if (isArchivedWithAncestors(sessionsById, summary)) continue

    const bot =
      (summary.origin === 'bot_main' || summary.origin === 'bot_work') && summary.bot?.botId
        ? bots?.[summary.bot.botId]
        : undefined
    const archivedBotChat = Boolean(
      summary.origin === 'bot_main' && bot && botChatOfSession(bot, summary.id)?.archived,
    )
    const archivedProject = Boolean(isArchivedProject?.(summary))

    if (!isRecentOverviewSessionEligible(summary, { archivedProject, archivedBotChat, bot })) {
      continue
    }

    candidates.push({
      kind: 'session',
      summary,
      updatedAt: summary.updatedAt,
      id: `session:${summary.id}`,
    })
  }

  for (const task of Object.values(tasks)) {
    if (excludeTaskIds?.has(task.id)) continue
    if (task.archivedAt !== null) continue
    if (task.status === 'running' || task.unread) continue
    if (isArchivedTaskProject?.(task.projectPath)) continue

    candidates.push({
      kind: 'task',
      task,
      updatedAt: task.updatedAt,
      id: `task:${task.id}`,
    })
  }

  candidates.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))

  return {
    items: candidates.slice(0, limit),
    total: candidates.length,
    hasMore: candidates.length > limit,
  }
}
