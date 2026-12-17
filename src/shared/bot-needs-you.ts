// Pure unified aggregator for active Bot "Needs you" items requiring user action.

import type { SessionSummary } from '@shared/agent-host'
import { botDeliveryWaits } from '@shared/bot-delivery'
import {
  botChannelConnection,
  botChats,
  type BotChannelGroupView,
  type BotChannelReplyWait,
  type BotChannelView,
  type BotChat,
  type BotGrantAsk,
  type BotRequest,
  type BotView,
} from '@shared/bots'
import type { TaskSummary } from '@shared/workflow'

/** Category of an active item contributing to a Bot's unified "Needs you" list. */
export type BotNeedsYouKind =
  | 'request_waiting_user'
  | 'request_delivery'
  | 'channel_reply'
  | 'channel_group'
  | 'grant_ask'
  | 'chat_waiting'
  | 'workflow_needs_you'

export interface BotNeedsYouRequestWaitingItem {
  key: string
  kind: 'request_waiting_user'
  at: number
  requestId: string
  request: BotRequest
  sessionId: string | null
}

export interface BotNeedsYouRequestDeliveryItem {
  key: string
  kind: 'request_delivery'
  at: number
  requestId: string
  request: BotRequest
  sessionId: string | null
}

export interface BotNeedsYouChannelReplyItem {
  key: string
  kind: 'channel_reply'
  at: number
  reply: BotChannelReplyWait
  channel: BotChannelView | undefined
  chatId: string
  sessionId: string
}

export interface BotNeedsYouChannelGroupItem {
  key: string
  kind: 'channel_group'
  at: number
  channel: BotChannelView
  group: BotChannelGroupView
}

export interface BotNeedsYouGrantAskItem {
  key: string
  kind: 'grant_ask'
  at: number
  ask: BotGrantAsk
  request: BotRequest | undefined
  sessionId: string
}

export interface BotNeedsYouChatWaitingItem {
  key: string
  kind: 'chat_waiting'
  at: number
  chat: BotChat
  sessionId: string
  summary: SessionSummary
  waitingCount: number
}

export interface BotNeedsYouWorkflowItem {
  key: string
  kind: 'workflow_needs_you'
  at: number
  task: TaskSummary
}

export type BotNeedsYouItem =
  | BotNeedsYouRequestWaitingItem
  | BotNeedsYouRequestDeliveryItem
  | BotNeedsYouChannelReplyItem
  | BotNeedsYouChannelGroupItem
  | BotNeedsYouGrantAskItem
  | BotNeedsYouChatWaitingItem
  | BotNeedsYouWorkflowItem

export interface AggregateBotNeedsYouInput {
  bot: BotView
  requests: readonly BotRequest[]
  channels?: readonly BotChannelView[]
  sessionsById?: Readonly<Record<string, SessionSummary | undefined>>
  workflowTasks?: readonly TaskSummary[]
}

export interface BotNeedsYouAggregation {
  /** Active items requiring user input or decision, oldest first. */
  items: BotNeedsYouItem[]
  /** Total unified Needs you item count. */
  total: number
}

/**
 * Aggregates every active source that requires user input or decision for a Bot (matching
 * `BotManager.toView().needsYouCount`, plus Bot-owned workflows waiting for user input).
 *
 * Historical `failed` and `approval_timeout` requests are excluded so they stay in the Not done
 * dock without driving timezone-dependent or stale Needs-you indicators.
 */
export function aggregateBotNeedsYou(input: AggregateBotNeedsYouInput): BotNeedsYouAggregation {
  const { bot, requests, channels = [], sessionsById = {}, workflowTasks = [] } = input

  const items: BotNeedsYouItem[] = []

  // Track which chat sessions already have explicit escalated/grant items so we don't duplicate
  // a generic "chat waiting" row when every pending card on that chat is already itemized.
  const itemizedChatWaits = new Map<string, number>()
  const noteChatItem = (sessionId: string | null | undefined) => {
    if (!sessionId) return
    itemizedChatWaits.set(sessionId, (itemizedChatWaits.get(sessionId) ?? 0) + 1)
  }

  const requestBySessionId = new Map<string, BotRequest>()
  for (const req of requests) {
    if (req.botId !== bot.id) continue
    if (req.sessionId && (!requestBySessionId.has(req.sessionId) || req.archivedAt === null)) {
      requestBySessionId.set(req.sessionId, req)
    }
    if (req.archivedAt !== null || req.supersededBy) continue

    if (req.status === 'waiting_user') {
      items.push({
        key: `req:waiting:${req.id}`,
        kind: 'request_waiting_user',
        at: req.waitingUserSince ?? req.askedAt ?? req.createdAt,
        requestId: req.id,
        request: req,
        sessionId: req.sessionId,
      })
      if (req.escalatedSessionId) noteChatItem(req.escalatedSessionId)
      continue
    }

    if (req.status === 'delivered' && botDeliveryWaits(req.delivery)) {
      items.push({
        key: `req:delivery:${req.id}`,
        kind: 'request_delivery',
        at: req.endedAt ?? req.updatedAt,
        requestId: req.id,
        request: req,
        sessionId: req.sessionId,
      })
    }
  }

  // Pending target / SSH access approval cards.
  for (const ask of bot.grantAsks ?? []) {
    items.push({
      key: `grant:${ask.entryId}`,
      kind: 'grant_ask',
      at: ask.expiresAt,
      ask,
      request: requestBySessionId.get(ask.sessionId),
      sessionId: ask.sessionId,
    })
    noteChatItem(ask.sessionId)
  }

  // Pending external channel replies awaiting owner review.
  const channelByKey = new Map(channels.map((ch) => [ch.channelKey, ch]))
  for (const reply of bot.channelReplies ?? []) {
    items.push({
      key: `channel-reply:${reply.id}`,
      kind: 'channel_reply',
      at: reply.createdAt,
      reply,
      channel: channelByKey.get(reply.channelKey),
      chatId: reply.chatId,
      sessionId: reply.sessionId,
    })
  }

  // Pending group admission asks across connected channels.
  for (const channel of channels) {
    const groups = botChannelConnection(channel, bot.id)?.groups ?? []
    for (const group of groups) {
      if (group.state !== 'asking') continue
      items.push({
        key: `channel-group:${channel.channelKey}:${group.chatId}`,
        kind: 'channel_group',
        at: group.ask?.at ?? group.at,
        channel,
        group,
      })
    }
  }

  // Bot-owned running Workflow tasks currently waiting on user input.
  for (const task of workflowTasks) {
    if (task.archivedAt || task.status !== 'running' || !task.needsYou) continue
    items.push({
      key: `workflow:${task.id}`,
      kind: 'workflow_needs_you',
      at: task.updatedAt || task.createdAt,
      task,
    })
  }

  // Open non-archived Bot chats currently waiting on permission/question cards not already itemized.
  const seenChatSessions = new Set<string>()
  for (const chat of botChats(bot)) {
    if (chat.archived || !chat.sessionId || seenChatSessions.has(chat.sessionId)) continue
    seenChatSessions.add(chat.sessionId)
    const summary = sessionsById[chat.sessionId]
    if (!summary || summary.archivedAt !== null) continue
    const permCount = Math.max(0, summary.permissionCount ?? 0)
    const isWaiting = summary.status === 'awaiting_permission' || permCount > 0
    if (!isWaiting) continue

    const alreadyItemized = itemizedChatWaits.get(chat.sessionId) ?? 0
    const effectiveWaitCount = permCount > 0 ? permCount : 1
    if (alreadyItemized >= effectiveWaitCount) continue

    items.push({
      key: `chat:${chat.id}`,
      kind: 'chat_waiting',
      at: summary.updatedAt || chat.updatedAt,
      chat,
      sessionId: chat.sessionId,
      summary,
      waitingCount: effectiveWaitCount - alreadyItemized,
    })
  }

  // Oldest first, matching the Waiting for you queue order.
  items.sort((a, b) => a.at - b.at)

  return {
    items,
    total: items.length,
  }
}
