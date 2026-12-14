// Pure helpers for immediate Bot sidebar live working state and Bot-created workflow attribution (#3981).

import { isActivelyRunning, type SessionSummary } from '@shared/agent-host'
import { botChats, type BotChat, type BotRequest, type BotStatus, type BotView } from '@shared/bots'
import type { TaskSummary } from '@shared/workflow'

export interface BotLiveSidebarInput {
  bot: BotView
  openChats: readonly BotChat[]
  chatSummaries: Readonly<Record<string, SessionSummary | undefined>>
  workSummaries: readonly SessionSummary[]
  workflowTasks?: readonly TaskSummary[]
  /** True while the user's first message in the main or an open Bot chat is optimistically in flight. */
  hasPendingSend: boolean
  away: boolean
}

export interface BotLiveSidebarState {
  /** Whether any client-side chat, work session, workflow, or optimistic send is currently active. */
  isLiveWorking: boolean
  /** Number of live running open chats, work sessions, workflows, or optimistic in-flight sends. */
  liveWorkingCount: number
  /** Single active running workflow title when work is driven by a single workflow task. */
  singleWorkflowTitle: string | null
  /** Count of live waiting open chats (awaiting_permission) and Bot-owned waiting workflows. */
  liveWaitingCount: number
  /** Single waiting workflow title when a Bot-owned workflow needs the user. */
  waitingWorkflowTitle: string | null
  /** Effective BotStatus reflecting optimistic and live session states without waiting for bots.changed. */
  effectiveStatus: BotStatus
}

function isLiveChatRunning(summary: SessionSummary | undefined): boolean {
  if (!summary || summary.archivedAt !== null) return false
  if (summary.status === 'awaiting_permission' || summary.permissionCount > 0) return false
  return isActivelyRunning(summary) || summary.status === 'starting'
}

function isLiveWorkRunning(summary: SessionSummary): boolean {
  if (summary.archivedAt !== null) return false
  if ((summary.directPermissionCount ?? 0) > 0) return false
  // bot_work sessions in awaiting_permission without direct user permission are being auto-reviewed by the Bot.
  if (summary.status === 'awaiting_permission') return true
  return isActivelyRunning(summary) || summary.status === 'starting'
}

/**
 * Computes immediate client-side live running and waiting signals for a Bot sidebar row by combining:
 * - optimistic in-flight sends (`pendingMain` / `pendingChat`)
 * - live `useSessionsStore` status of open Bot chats (`bot_main`)
 * - live `useSessionsStore` status of active `bot_work` sessions
 * - Bot-owned running / needs-you Workflow tasks (`useTasksStore`)
 */
export function resolveBotLiveSidebarState(input: BotLiveSidebarInput): BotLiveSidebarState {
  const {
    bot,
    openChats,
    chatSummaries,
    workSummaries,
    workflowTasks = [],
    hasPendingSend,
    away,
  } = input

  if (away) {
    return {
      isLiveWorking: false,
      liveWorkingCount: 0,
      singleWorkflowTitle: null,
      liveWaitingCount: 0,
      waitingWorkflowTitle: null,
      effectiveStatus: bot.paused ? 'paused' : 'idle',
    }
  }

  let runningChats = 0
  let waitingChats = 0
  for (const chat of openChats) {
    if (chat.archived || !chat.sessionId) continue
    const summary = chatSummaries[chat.sessionId]
    if (!summary || summary.archivedAt !== null) continue
    if (summary.status === 'awaiting_permission' || summary.permissionCount > 0) {
      waitingChats++
    } else if (isLiveChatRunning(summary)) {
      runningChats++
    }
  }

  let runningWork = 0
  for (const summary of workSummaries) {
    if (isLiveWorkRunning(summary)) runningWork++
  }

  const runningWorkflows: TaskSummary[] = []
  const waitingWorkflows: TaskSummary[] = []
  for (const task of workflowTasks) {
    if (task.archivedAt || task.status !== 'running') continue
    if (task.needsYou) waitingWorkflows.push(task)
    else runningWorkflows.push(task)
  }

  const pendingSlot = hasPendingSend && runningChats === 0 ? 1 : 0
  const liveWorkingCount = runningChats + runningWork + runningWorkflows.length + pendingSlot
  const isLiveWorking = !bot.paused && (liveWorkingCount > 0 || bot.status === 'running')
  const liveWaitingCount = waitingChats + waitingWorkflows.length
  const totalNeeds = Math.max(bot.needsYouCount, liveWaitingCount)

  let effectiveStatus: BotStatus
  if (bot.paused) effectiveStatus = 'paused'
  else if (totalNeeds > 0) effectiveStatus = 'needs_you'
  else if (isLiveWorking) effectiveStatus = 'running'
  else effectiveStatus = 'idle'

  return {
    isLiveWorking,
    liveWorkingCount,
    singleWorkflowTitle:
      runningWorkflows.length === 1 && runningChats === 0 && runningWork === 0
        ? runningWorkflows[0]!.title
        : null,
    liveWaitingCount,
    waitingWorkflowTitle: waitingWorkflows[0]?.title ?? null,
    effectiveStatus,
  }
}

/** Collects all non-archived running Workflow tasks initiated from any chat or work session of `bot`. */
export function collectBotWorkflowTasks(
  bot: BotView,
  requests: readonly BotRequest[],
  summaries: Readonly<Record<string, TaskSummary>>,
): TaskSummary[] {
  const sessionIds = new Set<string>()
  if (bot.mainSessionId) sessionIds.add(bot.mainSessionId)
  for (const chat of botChats(bot)) {
    if (chat.sessionId) sessionIds.add(chat.sessionId)
  }
  for (const req of requests) {
    if (req.botId === bot.id && req.sessionId) sessionIds.add(req.sessionId)
  }
  if (sessionIds.size === 0) return []
  const out: TaskSummary[] = []
  for (const task of Object.values(summaries)) {
    if (task.archivedAt || task.status !== 'running') continue
    if (task.from && sessionIds.has(task.from.sessionId)) out.push(task)
  }
  return out
}

export interface TaskBotOwner {
  botId: string
  botName: string | null
}

/**
 * Resolves the Bot that created a Workflow task (if any) from its originating session,
 * checking live session metadata, Bot chat lists, and Bot work requests.
 */
export function resolveTaskBotOwner(
  task: Pick<TaskSummary, 'from'>,
  sessionsById: Readonly<Record<string, SessionSummary | undefined>>,
  botsById: Readonly<Record<string, BotView | undefined>>,
  requestsById: Readonly<Record<string, BotRequest | undefined>>,
): TaskBotOwner | null {
  const fromSessionId = task.from?.sessionId
  if (!fromSessionId) return null

  const summary = sessionsById[fromSessionId]
  if (summary?.bot?.botId) {
    const bot = botsById[summary.bot.botId]
    return {
      botId: summary.bot.botId,
      botName: bot?.name?.trim() || summary.bot.botName?.trim() || null,
    }
  }

  for (const bot of Object.values(botsById)) {
    if (!bot) continue
    if (bot.mainSessionId === fromSessionId) {
      return { botId: bot.id, botName: bot.name.trim() || null }
    }
    if (botChats(bot).some((chat) => chat.sessionId === fromSessionId)) {
      return { botId: bot.id, botName: bot.name.trim() || null }
    }
  }

  for (const req of Object.values(requestsById)) {
    if (!req || req.sessionId !== fromSessionId) continue
    const bot = botsById[req.botId]
    return { botId: req.botId, botName: bot?.name?.trim() || null }
  }

  return null
}

/**
 * Determines whether a sidebar Bots section header should display its running-count badge.
 * Hidden while expanded so individual Bot rows show live status without duplicating the count;
 * shown only when the section is collapsed and at least one Bot session is actively running.
 */
export function shouldShowBotsSectionRunningBadge(params: {
  open: boolean
  runningCount: number
}): boolean {
  return !params.open && Number.isFinite(params.runningCount) && params.runningCount > 0
}

export interface VisibleRunningBotChatsInput {
  openChats: readonly BotChat[]
  visibleChats: readonly BotChat[]
  chatSummaries: Readonly<Record<string, SessionSummary | undefined>>
  defaultChatId: string | null
  pendingMain: boolean
  pendingChatIds?: Readonly<Record<string, boolean | undefined>>
  away: boolean
}

/**
 * Counts how many active running chat entries are already visually represented by the expanded
 * sub-chat rows (`visibleChats`), matching `resolveBotLiveSidebarState`'s running-chat and
 * optimistic pending-send accounting so background `bot_work`, folded chats beyond the expand cap,
 * and Bot-owned workflows are never subtracted from the parent row's fallback summary.
 */
export function countVisibleRunningBotChats(input: VisibleRunningBotChatsInput): number {
  const {
    openChats,
    visibleChats,
    chatSummaries,
    defaultChatId,
    pendingMain,
    pendingChatIds,
    away,
  } = input
  if (away) return 0

  let totalRunningOpenChats = 0
  for (const chat of openChats) {
    if (chat.archived || !chat.sessionId) continue
    if (isLiveChatRunning(chatSummaries[chat.sessionId])) totalRunningOpenChats++
  }

  let visibleRunning = 0
  let hasPendingVisible = false
  for (const chat of visibleChats) {
    if (chat.archived) continue
    const summary = chat.sessionId ? chatSummaries[chat.sessionId] : undefined
    if (isLiveChatRunning(summary)) {
      visibleRunning++
    } else if ((chat.id === defaultChatId && pendingMain) || Boolean(pendingChatIds?.[chat.id])) {
      hasPendingVisible = true
    }
  }

  // Optimistic pending sends only add a synthetic running slot when no open chat is live-running yet.
  if (totalRunningOpenChats === 0 && hasPendingVisible) return 1
  return visibleRunning
}

export interface BotRowRunningHeaderInput {
  away: boolean
  showSubchats: boolean
  waitingCount: number
  failed: boolean
  running: boolean
  totalRunningCount: number
  visibleRunningChatCount: number
}

export interface BotRowRunningHeaderState {
  /** Running count to surface on the parent row (residual hidden runs while expanded). */
  badgeCount: number
  /** Whether to show the top-right running count pill on the parent Bot row. */
  showRunningBadge: boolean
  /** Whether the parent row's time slot should show the "Active" running label. */
  showActiveNow: boolean
  /** Whether to hide the parent row's time/running text because expanded sub-chats show all runs. */
  hideTimeText: boolean
  /** Whether the parent row's fallback indicator should suppress duplicate running dots. */
  suppressRunningIndicator: boolean
}

/**
 * Resolves the parent Bot row's top-right running summary:
 * - Collapsed: preserves the full "Active" label and running-count pill.
 * - Expanded: subtracts running chats already visible in the sub-chat list, hiding duplicate
 *   "Active" / count cues when zero hidden runs remain, while preserving residual counts for
 *   folded chats, background `bot_work`, or Bot workflows and never suppressing waiting/failed states.
 */
export function resolveBotRowRunningHeader(
  input: BotRowRunningHeaderInput,
): BotRowRunningHeaderState {
  const {
    away,
    showSubchats,
    waitingCount,
    failed,
    running,
    totalRunningCount,
    visibleRunningChatCount,
  } = input

  if (away) {
    return {
      badgeCount: 0,
      showRunningBadge: false,
      showActiveNow: false,
      hideTimeText: false,
      suppressRunningIndicator: false,
    }
  }

  const safeTotal = Number.isFinite(totalRunningCount)
    ? Math.max(0, Math.floor(totalRunningCount))
    : 0
  const safeVisible = Number.isFinite(visibleRunningChatCount)
    ? Math.max(0, Math.floor(visibleRunningChatCount))
    : 0
  const badgeCount = showSubchats ? Math.max(0, safeTotal - safeVisible) : safeTotal
  const hasUnshownRunning = showSubchats ? badgeCount > 0 : running || safeTotal > 0
  const suppressRunning = showSubchats && !hasUnshownRunning && (running || safeTotal > 0)

  return {
    badgeCount,
    showRunningBadge: waitingCount === 0 && !failed && badgeCount > 0,
    showActiveNow: running && !suppressRunning,
    hideTimeText: suppressRunning,
    suppressRunningIndicator: suppressRunning,
  }
}

export type BotPanelHeaderStatus =
  'offline' | 'paused' | 'working_on' | 'replying' | 'waiting' | 'idle'

/**
 * Resolves the Bot right-panel header status, distinguishing background work sessions
 * (`workingTotal > 0`) from main/side chat replies (`workingTotal === 0 && status === 'running'`).
 */
export function resolveBotPanelStatus(params: {
  offline: boolean
  paused: boolean
  status: BotStatus
  workingTotal: number
  totalWaiting: number
}): BotPanelHeaderStatus {
  if (params.offline) return 'offline'
  if (params.paused) return 'paused'
  if (params.workingTotal > 0) return 'working_on'
  if (params.status === 'running') return 'replying'
  if (params.totalWaiting > 0) return 'waiting'
  return 'idle'
}

export type BotTasksEmptyState = 'none' | 'replying' | 'idle'

/**
 * Resolves the Tasks-tab empty card state so an active main/side chat reply (`status === 'running'`)
 * never renders the contradictory idle checkmark ("Nothing waiting or running").
 */
export function resolveBotTasksEmptyState(params: {
  isIdle: boolean
  notDoneCount: number
  offline: boolean
  paused: boolean
  status: BotStatus
}): BotTasksEmptyState {
  if (!params.isIdle || params.notDoneCount !== 0) return 'none'
  if (!params.offline && !params.paused && params.status === 'running') return 'replying'
  return 'idle'
}
