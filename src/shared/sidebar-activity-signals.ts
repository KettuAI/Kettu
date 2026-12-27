import { showsFailure, type SessionSummary } from './agent-host'
import { botChatOfSession, type BotView } from './bots'
import type { SidebarMarketplaceSignal } from './marketplace-updates'
import { userWaitingCount } from './session-groups'
import type { PluginBadge } from './plugin-slots'
import type { SidebarPage } from './settings'

/**
 * Visual corner badge rendered on an Activity bar icon button.
 * At most one badge is shown per button, chosen by priority: waiting > error > update. Work that is
 * only running shows no badge; the button's tooltip says so.
 */
export type ActivityBarBadge =
  | { kind: 'count'; count: number; label: string; tone?: 'blue' }
  | { kind: 'dot'; tone: 'blue' | 'fox' | 'green' | 'danger' | 'quiet' | 'ring' }

/** Numeric priority rank (higher wins): waiting > error > update > passive. */
const SIGNAL_PRIORITY = {
  waiting: 5,
  error: 4,
  live: 2.5,
  held: 2.2,
  update: 2,
  quiet: 1,
} as const

export interface RankedActivitySignal {
  priority: number
  badge: ActivityBarBadge
  /** Count contributed when aggregating waiting/attention items across hidden pages. */
  waitingCount?: number
}

/** Formats an Activity bar badge pill count: digits 1..9, then `9+` over 9. */
export function formatActivityBadgeCount(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return ''
  return count > 9 ? '9+' : String(Math.floor(count))
}

export interface ActivityPageSignalsInput {
  overviewWaiting: number
  overviewUnread?: number
  routineSignal:
    | { kind: 'waiting'; count: number }
    | { kind: 'failed' }
    | { kind: 'running' }
    | { kind: 'unread' }
    | null
  routineRunningCount: number
  marketplaceSignal: SidebarMarketplaceSignal
  remoteDesktop: {
    liveCount: number
    pausedCount: number
    agentCount: number
  }
  /** The badges plugins set on their pages. */
  plugins?: Readonly<Partial<Record<SidebarPage, PluginBadge | null>>>
}

/** Resolves the strongest single ranked signal for one Activity bar page button. */
export function resolveActivityPageSignal(
  page: SidebarPage,
  input: ActivityPageSignalsInput,
): RankedActivitySignal | null {
  switch (page) {
    case 'overview':
      if (input.overviewWaiting > 0) {
        return {
          priority: SIGNAL_PRIORITY.waiting,
          waitingCount: input.overviewWaiting,
          badge: {
            kind: 'count',
            count: input.overviewWaiting,
            label: formatActivityBadgeCount(input.overviewWaiting),
          },
        }
      }
      if ((input.overviewUnread ?? 0) > 0) {
        return {
          priority: SIGNAL_PRIORITY.update,
          badge: { kind: 'dot', tone: 'blue' },
        }
      }
      return null

    case 'routines': {
      const sig = input.routineSignal
      if (sig?.kind === 'waiting' && sig.count > 0) {
        return {
          priority: SIGNAL_PRIORITY.waiting,
          waitingCount: sig.count,
          badge: {
            kind: 'count',
            count: sig.count,
            label: formatActivityBadgeCount(sig.count),
          },
        }
      }
      if (sig?.kind === 'failed') {
        return {
          priority: SIGNAL_PRIORITY.error,
          badge: { kind: 'dot', tone: 'danger' },
        }
      }
      if (sig?.kind === 'unread') {
        return {
          priority: SIGNAL_PRIORITY.quiet,
          badge: { kind: 'dot', tone: 'quiet' },
        }
      }
      return null
    }

    case 'marketplace': {
      const sig = input.marketplaceSignal
      if (!sig) return null
      if (sig.kind === 'attention' && sig.count > 0) {
        return {
          priority: SIGNAL_PRIORITY.waiting,
          waitingCount: sig.count,
          badge: {
            kind: 'count',
            count: sig.count,
            label: formatActivityBadgeCount(sig.count),
          },
        }
      }
      if (sig.kind === 'updates' && sig.count > 0) {
        return {
          priority: SIGNAL_PRIORITY.update,
          badge: { kind: 'dot', tone: 'blue' },
        }
      }
      return null
    }

    case 'remoteDesktop': {
      const { liveCount, pausedCount } = input.remoteDesktop
      if (liveCount > 0) {
        return {
          priority: SIGNAL_PRIORITY.live,
          badge: { kind: 'dot', tone: 'green' },
        }
      }
      if (pausedCount > 0) {
        return {
          priority: SIGNAL_PRIORITY.held,
          badge: { kind: 'dot', tone: 'ring' },
        }
      }
      return null
    }

    case 'artifacts':
    case 'usage':
      // Usage never renders a corner badge; its figure is shown in the hover tooltip instead.
      return null

    // A plugin's page. Its number is not one of what waits for the user, so it is never counted
    // with those of the hidden pages, and has the colour of news rather than of a call.
    default: {
      const badge = input.plugins?.[page] ?? null
      if (badge === null) return null
      return {
        priority: SIGNAL_PRIORITY.quiet,
        badge:
          badge === true
            ? { kind: 'dot', tone: 'blue' }
            : {
                kind: 'count',
                count: badge,
                label: formatActivityBadgeCount(badge),
                tone: 'blue',
              },
      }
    }
  }
}

/**
 * Aggregates signals across all hidden pages for the Activity bar's "More" button.
 * Waiting/attention counts sum into one orange pill; otherwise the highest-priority signal wins.
 */
export function resolveHiddenPagesBadge(
  hiddenPages: readonly SidebarPage[],
  input: ActivityPageSignalsInput,
): ActivityBarBadge | null {
  let totalWaiting = 0
  let best: RankedActivitySignal | null = null
  for (const page of hiddenPages) {
    const ranked = resolveActivityPageSignal(page, input)
    if (!ranked) continue
    if (ranked.waitingCount && ranked.waitingCount > 0) {
      totalWaiting += ranked.waitingCount
    }
    if (!best || ranked.priority > best.priority) {
      best = ranked
    }
  }
  if (totalWaiting > 0) {
    return {
      kind: 'count',
      count: totalWaiting,
      label: formatActivityBadgeCount(totalWaiting),
    }
  }
  return best?.badge ?? null
}

/** Resolves the corner badge for the New session Activity bar button (quiet muted dot for drafts). */
export function resolveNewSessionBadge(hasDraft: boolean): ActivityBarBadge | null {
  return hasDraft ? { kind: 'dot', tone: 'quiet' } : null
}

/** Resolves the corner badge for the Settings Activity bar button (blue dot when pending update/attention). */
export function resolveSettingsBadge(hasAttention: boolean): ActivityBarBadge | null {
  return hasAttention ? { kind: 'dot', tone: 'blue' } : null
}

/** Last viewed session or Bot conversation target restored by the Activity bar Sessions button. */
export type LastViewedSessionTarget =
  { kind: 'session'; sessionId: string; projectPath: string } | { kind: 'bot'; botId: string }

/**
 * Whether the main area currently shows a session (including Bot conversations) so the Activity
 * bar Sessions button should light up. Mutually exclusive with New session, Settings, and every
 * sidebar page (including routine-run sessions owned by the Routines page).
 */
export function isActivitySessionsMainView(params: {
  mainKind: string
  botEditHasBotId?: boolean
  settingsOpen: boolean
  isRoutineRunSession?: boolean
}): boolean {
  if (params.settingsOpen) return false
  if (params.mainKind === 'session') return !params.isRoutineRunSession
  if (params.mainKind === 'bot') return true
  if (params.mainKind === 'bot-edit') return params.botEditHasBotId === true
  return false
}

/** Aggregated live attention/activity signals across visible non-archived sessions and Bots. */
export interface ActivitySessionsSignalInput {
  waitingCount: number
  hasError: boolean
  hasUnread: boolean
}

export type ActivitySessionSignalSummary = Pick<
  SessionSummary,
  | 'id'
  | 'archivedAt'
  | 'origin'
  | 'status'
  | 'phase'
  | 'attention'
  | 'manualUnread'
  | 'permissionCount'
  | 'directPermissionCount'
  | 'folderAsk'
  | 'stillRunning'
  | 'workPending'
  | 'projectPath'
  | 'bot'
>

export type ActivityBotSignalView = Pick<
  BotView,
  | 'id'
  | 'paused'
  | 'status'
  | 'needsYouCount'
  | 'activeCount'
  | 'unread'
  | 'chats'
  | 'createdAt'
  | 'defaultChatId'
  | 'mainSessionId'
>

/**
 * Aggregates waiting, error, and unread signals across non-archived sessions and Bots
 * visible in the Activity bar explorer panel, excluding routine runs and avoiding double-counting
 * Bot waiting/unread state with `bot_main` or `bot_work` sessions. A Bot's own unread state does not
 * know the user's mark on one of its sessions, so that one counts by itself.
 */
export function aggregateActivitySessionsSignal<
  TSession extends ActivitySessionSignalSummary,
>(params: {
  sessions: Iterable<TSession>
  bots: Iterable<ActivityBotSignalView>
  isSessionExcluded?: (session: TSession) => boolean
}): ActivitySessionsSignalInput {
  let waitingCount = 0
  let hasError = false
  let hasUnread = false
  let folderCards = 0
  let folderBelow = false

  const visibleBotsById = new Map<string, ActivityBotSignalView>()
  for (const bot of params.bots) {
    visibleBotsById.set(bot.id, bot)
    if (bot.needsYouCount > 0) waitingCount += bot.needsYouCount
    if (bot.unread) hasUnread = true
  }

  for (const session of params.sessions) {
    if (session.archivedAt !== null) continue
    if (session.origin === 'routine' || session.origin === 'task') continue
    const marked = session.manualUnread === true && session.attention === 'unread'
    if (session.origin === 'bot_work') {
      if (marked && !params.isSessionExcluded?.(session)) hasUnread = true
      continue
    }
    if (session.origin === 'bot_main') {
      const botId = session.bot?.botId
      const bot = botId ? visibleBotsById.get(botId) : undefined
      if (!bot) continue
      if (botChatOfSession(bot, session.id)?.archived) continue
      if (showsFailure(session)) hasError = true
      if (marked) hasUnread = true
      continue
    }
    if (params.isSessionExcluded?.(session)) continue

    const waiting = userWaitingCount(session)
    if (session.folderAsk === 'here') folderCards += 1
    else if (session.folderAsk === 'below') folderBelow = true
    if (waiting > 0) {
      waitingCount += waiting
    } else if (session.folderAsk) {
      if (session.status === 'awaiting_permission') waitingCount += 1
    } else if (session.attention === 'permission' || session.status === 'awaiting_permission') {
      waitingCount += 1
    }
    if (showsFailure(session)) {
      hasError = true
    }
    if (session.attention === 'unread') {
      hasUnread = true
    }
  }

  // A folder question shows on every session above its card and is still one thing to answer.
  waitingCount += folderCards || (folderBelow ? 1 : 0)
  return { waitingCount, hasError, hasUnread }
}

/**
 * Resolves the corner signal badge for the Activity bar Sessions button.
 * Shown ONLY while the explorer panel is collapsed; strongest priority wins:
 *   1. Needs you -> fox dot
 *   2. Error     -> danger dot
 *   3. Unread    -> blue dot
 * Dots only (no numeric count), matching the 2 px sidebar ring of other bar badges.
 */
export function resolveSessionsButtonBadge(
  input: ActivitySessionsSignalInput,
  options: { collapsed: boolean },
): ActivityBarBadge | null {
  if (!options.collapsed) return null
  if (input.waitingCount > 0) return { kind: 'dot', tone: 'fox' }
  if (input.hasError) return { kind: 'dot', tone: 'danger' }
  if (input.hasUnread) return { kind: 'dot', tone: 'blue' }
  return null
}

export interface ValidatedLastViewedSession {
  target: LastViewedSessionTarget
  title: string
}

/**
 * Validates that the last viewed session or Bot still exists and is neither deleted nor archived
 * (and its project is not archived), returning its live target and display title, or null.
 */
export function resolveLastViewedSessionTarget<
  TSession extends Pick<
    SessionSummary,
    'id' | 'archivedAt' | 'origin' | 'projectPath' | 'title' | 'task' | 'bot'
  >,
>(params: {
  target: LastViewedSessionTarget | null
  sessionsById: Readonly<Record<string, TSession>>
  botsById: Readonly<Record<string, Pick<BotView, 'id' | 'name'>>>
  isSessionProjectArchived?: (session: TSession) => boolean
  sessionTitleOf: (session: Pick<SessionSummary, 'title' | 'task'>) => string
}): ValidatedLastViewedSession | null {
  const { target } = params
  if (!target) return null
  if (target.kind === 'bot') {
    const bot = params.botsById[target.botId]
    if (!bot) return null
    return { target, title: bot.name }
  }
  const summary = params.sessionsById[target.sessionId]
  if (!summary || summary.archivedAt !== null || summary.origin === 'routine') return null
  if (summary.origin === 'bot_main') {
    const botId = summary.bot?.botId
    const bot = botId ? params.botsById[botId] : undefined
    if (!bot) return null
    return { target: { kind: 'bot', botId: bot.id }, title: bot.name }
  }
  if (params.isSessionProjectArchived?.(summary)) return null
  return {
    target: { kind: 'session', sessionId: summary.id, projectPath: summary.projectPath },
    title: params.sessionTitleOf(summary),
  }
}

export type SessionsClickAction =
  | { kind: 'open-session'; target: LastViewedSessionTarget; openPanel: boolean }
  | { kind: 'toggle-panel'; openPanel: boolean }
  | { kind: 'open-panel-only' }
  | { kind: 'noop' }

/**
 * Resolves the exact click action for the Activity bar Sessions button across all 4 states plus
 * fallback when no valid last viewed session exists:
 *   1. Main = page/New session, Panel = Open      -> go back to last session; panel stays open
 *   2. Main = page/New session, Panel = Collapsed -> open panel AND go back to last session
 *   3. Main = session,          Panel = Collapsed -> open panel (same as toggleSidebar)
 *   4. Main = session,          Panel = Open      -> collapse panel (same as toggleSidebar)
 *   Fallback (no valid last session)              -> open panel only; main area stays
 */
export function resolveSessionsClickAction(params: {
  mainIsSession: boolean
  panelCollapsed: boolean
  lastSession: LastViewedSessionTarget | null
}): SessionsClickAction {
  if (params.mainIsSession) {
    return { kind: 'toggle-panel', openPanel: params.panelCollapsed }
  }
  if (params.lastSession) {
    return { kind: 'open-session', target: params.lastSession, openPanel: params.panelCollapsed }
  }
  return params.panelCollapsed ? { kind: 'open-panel-only' } : { kind: 'noop' }
}

export type SessionsTooltipState =
  | { kind: 'waiting'; count: number }
  | { kind: 'back-to'; title: string }
  | { kind: 'hide-list' }
  | { kind: 'show-list' }
  | { kind: 'label-only' }

/** Resolves the Activity bar Sessions button tooltip content variant. */
export function resolveSessionsTooltipState(params: {
  isLit: boolean
  panelCollapsed: boolean
  waitingCount: number
  lastSessionTitle: string | null
}): SessionsTooltipState {
  if (params.panelCollapsed && params.waitingCount > 0) {
    return { kind: 'waiting', count: params.waitingCount }
  }
  if (!params.isLit) {
    if (params.lastSessionTitle) {
      return { kind: 'back-to', title: params.lastSessionTitle }
    }
    return params.panelCollapsed ? { kind: 'show-list' } : { kind: 'label-only' }
  }
  return params.panelCollapsed ? { kind: 'show-list' } : { kind: 'hide-list' }
}
