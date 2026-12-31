// Pure helpers for immediate Bot sidebar live working state and Bot-created workflow attribution (#3981).

import {
  hasActiveBackgroundWork,
  isActivelyRunning,
  showsFailure,
  type SessionSummary,
} from '@shared/agent-host'
import { botChats, type BotChat, type BotRequest, type BotStatus, type BotView } from '@shared/bots'
import type { Platform } from '@shared/platform'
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
  /** The part of `liveWorkingCount` whose turn runs now, not only work its last turn left behind. */
  liveForegroundCount: number
  /** Single active running workflow title when work is driven by a single workflow task. */
  singleWorkflowTitle: string | null
  /** Count of live waiting open chats (awaiting_permission) and Bot-owned waiting workflows. */
  liveWaitingCount: number
  /** Single waiting workflow title when a Bot-owned workflow needs the user. */
  waitingWorkflowTitle: string | null
  /** Effective BotStatus reflecting optimistic and live session states without waiting for bots.changed. */
  effectiveStatus: BotStatus
}

/**
 * Whether only work its last turn left behind goes on: sub-agents, commands or reports owed to it.
 * A timer set for later shows on the session's own row but keeps no Bot busy.
 */
export function isPendingInBackground(summary: SessionSummary): boolean {
  if (summary.archivedAt !== null || showsFailure(summary)) return false
  if (isActivelyRunning(summary) || summary.status === 'starting') return false
  if (summary.workPending === true) return true
  const still = summary.stillRunning
  if (still) {
    const { commands, subagents, monitors = 0, workflows = 0 } = still
    return commands + subagents + monitors + workflows > 0 || still.unnamed === true
  }
  return hasActiveBackgroundWork(summary)
}

export function isLiveChatRunning(summary: SessionSummary | undefined): boolean {
  if (!summary || summary.archivedAt !== null) return false
  if (summary.status === 'awaiting_permission' || summary.permissionCount > 0) return false
  return (
    isActivelyRunning(summary) || summary.status === 'starting' || isPendingInBackground(summary)
  )
}

export function isLiveWorkRunning(summary: SessionSummary): boolean {
  if (summary.archivedAt !== null) return false
  if ((summary.directPermissionCount ?? 0) > 0) return false
  // bot_work sessions in awaiting_permission without direct user permission are being auto-reviewed by the Bot.
  if (summary.status === 'awaiting_permission') return true
  return (
    isActivelyRunning(summary) || summary.status === 'starting' || isPendingInBackground(summary)
  )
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
      liveForegroundCount: 0,
      singleWorkflowTitle: null,
      liveWaitingCount: 0,
      waitingWorkflowTitle: null,
      effectiveStatus: bot.paused ? 'paused' : 'idle',
    }
  }

  let runningChats = 0
  let waitingChats = 0
  let pendingCount = 0
  for (const chat of openChats) {
    if (chat.archived || !chat.sessionId) continue
    const summary = chatSummaries[chat.sessionId]
    if (!summary || summary.archivedAt !== null) continue
    if (summary.status === 'awaiting_permission' || summary.permissionCount > 0) {
      waitingChats++
    } else if (isLiveChatRunning(summary)) {
      runningChats++
      if (isPendingInBackground(summary)) pendingCount++
    }
  }

  let runningWork = 0
  for (const summary of workSummaries) {
    if (!isLiveWorkRunning(summary)) continue
    runningWork++
    if (isPendingInBackground(summary)) pendingCount++
  }

  const runningWorkflows: TaskSummary[] = []
  const waitingWorkflows: TaskSummary[] = []
  for (const task of workflowTasks) {
    if (task.archivedAt || task.status !== 'running') continue
    if (task.needsYou) waitingWorkflows.push(task)
    else if (task.running) runningWorkflows.push(task)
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
    liveForegroundCount: liveWorkingCount - pendingCount,
    singleWorkflowTitle:
      runningWorkflows.length === 1 && runningChats === 0 && runningWork === 0
        ? runningWorkflows[0]!.title
        : null,
    liveWaitingCount,
    waitingWorkflowTitle: waitingWorkflows[0]?.title ?? null,
    effectiveStatus,
  }
}

/**
 * Collects all non-archived running Workflow tasks initiated from any chat or work session of
 * `bot`. `botIdOf` names the Bot of a session whose chat or request is not loaded.
 */
export function collectBotWorkflowTasks(
  bot: BotView,
  requests: readonly BotRequest[],
  summaries: Readonly<Record<string, TaskSummary>>,
  botIdOf?: (sessionId: string) => string | undefined,
): TaskSummary[] {
  const sessionIds = new Set<string>()
  if (bot.mainSessionId) sessionIds.add(bot.mainSessionId)
  for (const chat of botChats(bot)) {
    if (chat.sessionId) sessionIds.add(chat.sessionId)
  }
  for (const req of requests) {
    if (req.botId === bot.id && req.sessionId) sessionIds.add(req.sessionId)
  }
  const out: TaskSummary[] = []
  for (const task of Object.values(summaries)) {
    if (task.archivedAt || task.status !== 'running' || !task.from) continue
    const { sessionId } = task.from
    if (sessionIds.has(sessionId) || botIdOf?.(sessionId) === bot.id) out.push(task)
  }
  return out
}

/**
 * Determines whether a sidebar Bots section header should display its running indicator.
 * Hidden while expanded so individual Bot rows show live status without duplicating it;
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
  paused?: boolean
  showSubchats: boolean
  running: boolean
  totalRunningCount: number
  visibleRunningChatCount: number
}

export interface BotRowRunningHeaderState {
  /** Whether active runs remain that are not already shown on visible expanded sub-chat rows. */
  hasUnshownRunning: boolean
  /** Whether to hide the parent row's top-right relative timestamp while actively running. */
  hideTimeText: boolean
  /** Whether the parent row's indicator should suppress running dots because expanded sub-chats show all runs. */
  suppressRunningIndicator: boolean
}

/**
 * Resolves the parent Bot row's top-right running indicator and timestamp visibility:
 * - Collapsed: hides the relative timestamp while actively running so only the nine-dot matrix
 *   (or higher-priority waiting/failed indicator) appears in the top-right slot.
 * - Expanded: subtracts running chats already visible in the sub-chat list, suppressing duplicate
 *   parent running dots when zero hidden runs remain, while preserving the parent nine-dot matrix
 *   for folded chats, background `bot_work`, or Bot workflows.
 */
export function resolveBotRowRunningHeader(
  input: BotRowRunningHeaderInput,
): BotRowRunningHeaderState {
  const {
    away,
    paused = false,
    showSubchats,
    running,
    totalRunningCount,
    visibleRunningChatCount,
  } = input

  if (away || paused) {
    return {
      hasUnshownRunning: false,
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
  const hiddenRunningCount = showSubchats ? Math.max(0, safeTotal - safeVisible) : safeTotal
  const hasAnyRunning = running || safeTotal > 0
  const hasUnshownRunning = showSubchats ? hiddenRunningCount > 0 : hasAnyRunning
  const suppressRunning = showSubchats && !hasUnshownRunning && hasAnyRunning

  return {
    hasUnshownRunning,
    hideTimeText: hasAnyRunning,
    suppressRunningIndicator: suppressRunning,
  }
}

export type BotPanelHeaderStatus =
  'offline' | 'paused' | 'working_on' | 'replying' | 'waiting' | 'scheduled' | 'idle'

/**
 * Resolves the Bot right-panel header status, distinguishing background work sessions
 * (`workingTotal > 0`), active main/side chat replies (`status === 'running'`), user waits,
 * waiting scheduled jobs (`scheduledCount > 0`), and idle.
 */
export function resolveBotPanelStatus(params: {
  offline: boolean
  paused: boolean
  status: BotStatus
  workingTotal: number
  totalWaiting: number
  scheduledCount?: number
}): BotPanelHeaderStatus {
  if (params.offline) return 'offline'
  if (params.paused) return 'paused'
  if (params.workingTotal > 0) return 'working_on'
  if (params.status === 'running') return 'replying'
  if (params.totalWaiting > 0) return 'waiting'
  if ((params.scheduledCount ?? 0) > 0) return 'scheduled'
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

export interface BotSidebarWorkingHost {
  hostId: string | null
  name: string
  platform: Platform
}

/**
 * Returns the shared cross-host target when every active working request runs on the same computer
 * other than the Bot's own `homeHostId`. Renderer-stored requests are already translated into
 * window-relative coordinates (`null` = this computer, `string` = paired remote host), so comparing
 * against `homeHostId` hides redundant self-host chips under a remote host's sidebar section while
 * still surfacing cross-host work delegated to this computer or another paired host.
 */
export function resolveBotWorkingHost(
  working: readonly Pick<BotRequest, 'targetHostId' | 'targetHostName' | 'targetPlatform'>[],
  homeHostId: string | null,
): BotSidebarWorkingHost | null {
  if (working.length === 0) return null
  const first = working[0]!
  if (first.targetHostId === homeHostId) return null
  if (!working.every((request) => request.targetHostId === first.targetHostId)) return null
  return {
    hostId: first.targetHostId,
    name: first.targetHostName,
    platform: first.targetPlatform,
  }
}
