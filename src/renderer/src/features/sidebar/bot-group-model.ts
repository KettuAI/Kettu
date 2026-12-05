// Pure display helpers for sidebar persistent Bot rows.

import type { TFunction } from 'i18next'
import {
  botChannelConnection,
  channelModeOf,
  type BotChannelView,
  type BotView,
} from '@shared/bots'
import {
  botChannelGraceKey,
  isBotBoundToChannel,
  type BotChannelGraceMap,
} from '@renderer/stores/bots'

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
