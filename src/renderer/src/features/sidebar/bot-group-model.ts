// Pure display helpers for sidebar persistent Bot rows.

import type { TFunction } from 'i18next'
import { isActivelyRunning, type SessionSummary } from '@shared/agent-host'
import { shouldShowBotsSectionRunningBadge } from '@shared/bot-sidebar-state'
import {
  botChannelConnection,
  botChatOfSession,
  channelModeOf,
  type BotChannelView,
  type BotRequest,
  type BotView,
} from '@shared/bots'
import {
  botChannelGraceKey,
  isBotBoundToChannel,
  type BotChannelGraceMap,
} from '@renderer/stores/bots'
import { botsGroupKey } from '@renderer/stores/view'

export interface BotSidebarSubtitle {
  text: string
  tone: 'attention' | 'warning' | 'muted'
}

/** Highest-priority trailing status indicator rendered on a persistent sidebar Bot row. */
export type BotSidebarIndicator =
  | { kind: 'needs_you'; count: number }
  | { kind: 'running'; activeCount: number }
  | { kind: 'unread' }
  | { kind: 'pending_host'; count: number }
  | { kind: 'idle' }

/**
 * Computes the trailing sidebar indicator for a Bot row by priority:
 * `needs_you` > `running` / active work > `unread` (hidden while actively viewing the Bot) > `pending_host` > `idle`.
 */
export function botSidebarIndicator(
  bot: Pick<BotView, 'status' | 'needsYouCount' | 'activeCount' | 'pendingHostCount' | 'unread'>,
  options?: { active?: boolean },
): BotSidebarIndicator {
  if (bot.needsYouCount > 0) {
    return { kind: 'needs_you', count: bot.needsYouCount }
  }
  if (bot.status === 'running' || bot.activeCount > 0) {
    return { kind: 'running', activeCount: bot.activeCount }
  }
  if (!options?.active && bot.unread) {
    return { kind: 'unread' }
  }
  if (bot.pendingHostCount > 0) {
    return { kind: 'pending_host', count: bot.pendingHostCount }
  }
  return { kind: 'idle' }
}

/**
 * Returns whether `channel` should still be represented in the sidebar subtitle:
 * live-connected, or enabled and within its transient reconnect grace window.
 */
function isChannelActiveForSidebar(
  bot: BotView,
  channel: BotChannelView,
  channelGrace?: BotChannelGraceMap,
  now?: number,
): boolean {
  // A chat channel connects each Bot's own bot, so its state is the Bot's connection's.
  const own = channelModeOf(channel) === 'connections'
  const conn = own ? botChannelConnection(channel, bot.id) : null
  if (own && !conn) return false
  const state = conn ? conn.state : channel.state
  if (state === 'connected') return true
  const eligible = conn
    ? conn.active
    : channel.config.enabled && channel.missingRequiredSettings.length === 0
  if (!channelGrace || !eligible) return false
  if (state !== 'reconnecting' && state !== 'connecting') return false
  const entry =
    channelGrace[conn ? botChannelGraceKey(channel.channelKey, bot.id) : channel.channelKey]
  if (entry?.status !== 'reconnecting') return false
  return now === undefined ? true : now < entry.graceUntil
}

/**
 * Returns trimmed short labels of connected external channels bound to `bot`.
 * When `channelGrace` is supplied, previously connected channels that are transiently
 * reconnecting remain included until the grace window expires or they enter a terminal state.
 */
export function connectedChannelLabels(
  bot: BotView,
  channels: readonly BotChannelView[],
  channelGrace?: BotChannelGraceMap,
  now?: number,
): string[] {
  return channels
    .filter(
      (ch) => isBotBoundToChannel(bot, ch) && isChannelActiveForSidebar(bot, ch, channelGrace, now),
    )
    .map((ch) => ch.shortLabel.trim())
    .filter(Boolean)
}

/** Builds the concise secondary status line for a persistent sidebar Bot row. */
export function botSidebarSubtitle(
  bot: BotView,
  connectedChannels: string[],
  t: TFunction<'bots'>,
): BotSidebarSubtitle {
  const channelSuffix =
    connectedChannels.length > 0 ? ` · ${connectedChannels.slice(0, 2).join(' / ')}` : ''

  if (bot.paused) {
    return { text: t('status.paused'), tone: 'muted' }
  }
  if (bot.needsYouCount > 0) {
    return {
      text: `${t('sidebar.subNeedsYou', { count: bot.needsYouCount })}${channelSuffix}`,
      tone: 'attention',
    }
  }
  if (bot.pendingHostCount > 0) {
    return {
      text: t('sidebar.pendingHost', { count: bot.pendingHostCount }),
      tone: 'warning',
    }
  }
  if (bot.activeCount > 0) {
    return {
      text: `${t('sidebar.subWorking', { count: bot.activeCount })}${channelSuffix}`,
      tone: 'muted',
    }
  }
  if (bot.status === 'running') {
    return {
      text: `${t('status.running')}${channelSuffix}`,
      tone: 'muted',
    }
  }
  if (connectedChannels.length > 0) {
    return {
      text: `${t('sidebar.subReady')}${channelSuffix}`,
      tone: 'muted',
    }
  }
  const desc = bot.description.trim()
  if (desc) {
    return { text: desc, tone: 'muted' }
  }
  return {
    text: `${t('sidebar.subReady')} · @${bot.handle}`,
    tone: 'muted',
  }
}

export { shouldShowBotsSectionRunningBadge }

/** Display state for a host's nested Bots subsection in the multi-host "All computers" view. */
export interface HostBotsSectionState {
  /** Always visible under an open host so empty remote hosts keep a quiet single-line entry. */
  visible: boolean
  /** Number of Bots living on this host. */
  count: number
  /** Whether this host currently has zero Bots. */
  empty: boolean
  /** Whether the section header can fold/unfold (only when at least one Bot exists). */
  collapsible: boolean
  /** Per-host collapse key stored in `collapsedProjects`. */
  foldKey: string
  /** Whether the subsection is currently expanded. */
  open: boolean
  /** Plain section heading text without parenthesized counts (e.g. `Bot` / `Bots`). */
  title: string
  /** Whether to render the Bot rows below the header. */
  showList: boolean
  /** Whether to show the collapsed running-count summary badge in the section header. */
  showRunningBadge: boolean
}

/**
 * Resolves the display state of a host's nested Bots subsection in multi-host view:
 * renders a compact single-line empty row when `botCount === 0`, or a collapsible heading
 * with a plain count when at least one Bot exists.
 */
export function resolveHostBotsSection(params: {
  hostId: string | null
  botCount: number
  open: boolean
  runningCount?: number
  title: string
}): HostBotsSectionState {
  const count = Math.max(0, params.botCount)
  const empty = count === 0
  const collapsible = !empty
  return {
    visible: true,
    count,
    empty,
    collapsible,
    foldKey: botsGroupKey(params.hostId),
    open: params.open,
    title: params.title,
    showList: collapsible && params.open,
    showRunningBadge:
      collapsible &&
      shouldShowBotsSectionRunningBadge({
        open: params.open,
        runningCount: params.runningCount ?? 0,
      }),
  }
}

/** 单个主机下 Bot 分区的实时运行统计结果。 */
export interface HostBotsRunningSummary {
  /** 当前正在运行中的 Bot 会话/任务总数（按会话 ID 去重，不含排队与等待审批）。 */
  runningSessions: number
  /** 当前至少有一个运行中会话/任务的 Bot 数量。 */
  runningBots: number
}

/** 判断某条会话摘要是否正在主动执行（不含归档与审批等待态）。 */
function isSessionActivelyExecuting(summary: SessionSummary): boolean {
  if (summary.archivedAt !== null) return false
  if (summary.status === 'awaiting_permission') return false
  if (summary.origin === 'bot_work' && (summary.directPermissionCount ?? 0) > 0) return false
  if (summary.origin !== 'bot_work' && summary.permissionCount > 0) return false
  return isActivelyRunning(summary) || summary.status === 'starting'
}

/**
 * 收集单个 Bot 当前真正运行中的去重键集合（覆盖 `bot_work`、未归档开放 `bot_main`、
 * 绑定该 Bot 的运行中 `routine` 会话以及尚未产出会话摘要的 `running`/`received` 请求）。
 */
const EMPTY_BOT_SESSIONS: readonly SessionSummary[] = []

function collectBotRunningKeys(
  bot: BotView,
  sessionsById: Record<string, SessionSummary>,
  requests: readonly BotRequest[],
  botSessions?: readonly SessionSummary[],
): Set<string> {
  const keys = new Set<string>()
  const candidates = botSessions ?? Object.values(sessionsById)
  for (const summary of candidates) {
    if (summary.bot?.botId !== bot.id) continue
    if (!isSessionActivelyExecuting(summary)) continue
    if (summary.origin === 'bot_main') {
      const chat = botChatOfSession(bot, summary.id)
      if (chat?.archived) continue
    } else if (summary.origin !== 'bot_work' && summary.origin !== 'routine') {
      continue
    }
    keys.add(`session:${summary.id}`)
  }

  for (const req of requests) {
    if (req.botId !== bot.id || req.archivedAt !== null || req.supersededBy) continue
    if (req.status !== 'running' && req.status !== 'received') continue
    if (req.sessionId) {
      const summary = sessionsById[req.sessionId]
      // 若实时会话已同步到本地且已退出运行或转为等待审批，以会话权威状态为准，避免残留虚高计数。
      if (summary && !isSessionActivelyExecuting(summary)) continue
      keys.add(`session:${req.sessionId}`)
    } else {
      keys.add(`request:${req.id}`)
    }
  }

  if (keys.size === 0 && !bot.paused && bot.status === 'running') {
    keys.add(`bot:${bot.id}`)
  }
  return keys
}

/** 计算单个 Bot 当前正在运行中的对话与工作会话数量（主机离线时归零）。 */
export function countBotRunningSessions(
  bot: BotView,
  sessionsById: Record<string, SessionSummary>,
  requests: readonly BotRequest[],
  away = false,
): number {
  if (away) return 0
  return collectBotRunningKeys(bot, sessionsById, requests).size
}

/** 汇总某台主机（单机或远端）下全部 Bot 的实时运行会话数与活跃 Bot 数，跨 Bot 按会话 ID 去重。 */
export function countHostRunningBots(params: {
  bots: readonly BotView[]
  sessionsById: Record<string, SessionSummary>
  requestsById: Record<string, BotRequest>
  away?: boolean
  activeBotSessionsByBot?: ReadonlyMap<string, readonly SessionSummary[]>
}): HostBotsRunningSummary {
  if (params.away || params.bots.length === 0) {
    return { runningSessions: 0, runningBots: 0 }
  }
  const allRequests = Object.values(params.requestsById)
  const uniqueKeys = new Set<string>()
  let runningBots = 0
  for (const bot of params.bots) {
    const botSessions = params.activeBotSessionsByBot
      ? (params.activeBotSessionsByBot.get(bot.id) ?? EMPTY_BOT_SESSIONS)
      : undefined
    const keys = collectBotRunningKeys(bot, params.sessionsById, allRequests, botSessions)
    if (keys.size > 0) {
      runningBots++
      for (const key of keys) uniqueKeys.add(key)
    }
  }
  return { runningSessions: uniqueKeys.size, runningBots }
}
