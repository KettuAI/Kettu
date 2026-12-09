// Pure unified aggregator for Bot "Needs you" pending items and safe dismissible extraction (#4325).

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

/** Category of an item contributing to a Bot's unified "Needs you" list. */
export type BotNeedsYouKind =
  | 'request_waiting_user'
  | 'request_delivery'
  | 'request_approval_timeout'
  | 'request_failed'
  | 'channel_reply'
  | 'channel_group'
  | 'grant_ask'
  | 'chat_waiting'
  | 'workflow_needs_you'

export interface BotNeedsYouRequestWaitingItem {
  key: string
  kind: 'request_waiting_user'
  at: number
  dismissible: false
  requestId: string
  request: BotRequest
  sessionId: string | null
}

export interface BotNeedsYouRequestDeliveryItem {
  key: string
  kind: 'request_delivery'
  at: number
  dismissible: false
  requestId: string
  request: BotRequest
  sessionId: string | null
}

export interface BotNeedsYouRequestTimeoutItem {
  key: string
  kind: 'request_approval_timeout'
  at: number
  dismissible: true
  requestId: string
  request: BotRequest
  sessionId: string | null
}

export interface BotNeedsYouRequestFailedItem {
  key: string
  kind: 'request_failed'
  at: number
  dismissible: true
  requestId: string
  request: BotRequest
  sessionId: string | null
}

export interface BotNeedsYouChannelReplyItem {
  key: string
  kind: 'channel_reply'
  at: number
  dismissible: false
  reply: BotChannelReplyWait
  channel: BotChannelView | undefined
  chatId: string
  sessionId: string
}

export interface BotNeedsYouChannelGroupItem {
  key: string
  kind: 'channel_group'
  at: number
  dismissible: false
  channel: BotChannelView
  group: BotChannelGroupView
}

export interface BotNeedsYouGrantAskItem {
  key: string
  kind: 'grant_ask'
  at: number
  dismissible: false
  ask: BotGrantAsk
  request: BotRequest | undefined
  sessionId: string
}

export interface BotNeedsYouChatWaitingItem {
  key: string
  kind: 'chat_waiting'
  at: number
  dismissible: false
  chat: BotChat
  sessionId: string
  summary: SessionSummary
  waitingCount: number
}

export interface BotNeedsYouWorkflowItem {
  key: string
  kind: 'workflow_needs_you'
  at: number
  dismissible: false
  task: TaskSummary
}

export type BotNeedsYouItem =
  | BotNeedsYouRequestWaitingItem
  | BotNeedsYouRequestDeliveryItem
  | BotNeedsYouRequestTimeoutItem
  | BotNeedsYouRequestFailedItem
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
  now: number
}

export interface BotNeedsYouAggregation {
  /** All items contributing to Needs you: actionable items first, dismissible reminders after. */
  items: BotNeedsYouItem[]
  /** Strictly the request IDs safe to dismiss in bulk (`failed` & `approval_timeout` only). */
  dismissibleRequestIds: string[]
  /** Active items requiring an explicit user decision (never bulk-dismissed). */
  actionableCount: number
  /** Count of dismissible reminder items (`failed` & `approval_timeout`). */
  dismissibleCount: number
  /** Total unified Needs you item count. */
  total: number
}

function sameLocalDay(a: number, b: number): boolean {
  const da = new Date(a)
  const db = new Date(b)
  return (
    da.getFullYear() === db.getFullYear() &&
    da.getMonth() === db.getMonth() &&
    da.getDate() === db.getDate()
  )
}

/** Whether a BotRequest is an active (unarchived, non-superseded) dismissible Needs-you reminder. */
export function isDismissibleNeedsYouRequest(request: BotRequest, now: number): boolean {
  if (request.archivedAt !== null || request.supersededBy) return false
  if (request.status === 'approval_timeout') return true
  if (request.status === 'failed' && sameLocalDay(request.endedAt ?? request.updatedAt, now)) {
    return true
  }
  return false
}

/**
 * Aggregates every source that contributes to a Bot's `needsYouCount` (plus Bot-owned workflows
 * waiting for user input) into one ordered list with explicit safe-dismissible metadata.
 *
 * Safety invariant: `dismissible` is ONLY true for unarchived, non-superseded `failed` (today)
 * and `approval_timeout` requests. Active approvals, questions, delivery choices, grant asks,
 * channel replies/groups, waiting chats, and waiting workflows are NEVER marked dismissible.
 */
export function aggregateBotNeedsYou(input: AggregateBotNeedsYouInput): BotNeedsYouAggregation {
  const { bot, requests, channels = [], sessionsById = {}, workflowTasks = [], now } = input

  const actionable: BotNeedsYouItem[] = []
  const dismissible: BotNeedsYouItem[] = []
  const dismissibleRequestIds: string[] = []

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
      actionable.push({
        key: `req:waiting:${req.id}`,
        kind: 'request_waiting_user',
        at: req.waitingUserSince ?? req.askedAt ?? req.createdAt,
        dismissible: false,
        requestId: req.id,
        request: req,
        sessionId: req.sessionId,
      })
      if (req.escalatedSessionId) noteChatItem(req.escalatedSessionId)
      continue
    }

    if (req.status === 'delivered' && botDeliveryWaits(req.delivery)) {
      actionable.push({
        key: `req:delivery:${req.id}`,
        kind: 'request_delivery',
        at: req.endedAt ?? req.updatedAt,
        dismissible: false,
        requestId: req.id,
        request: req,
        sessionId: req.sessionId,
      })
      continue
    }

    if (req.status === 'approval_timeout') {
      dismissible.push({
        key: `req:timeout:${req.id}`,
        kind: 'request_approval_timeout',
        at: req.releasedAt ?? req.endedAt ?? req.updatedAt,
        dismissible: true,
        requestId: req.id,
        request: req,
        sessionId: req.sessionId,
      })
      dismissibleRequestIds.push(req.id)
      continue
    }

    if (req.status === 'failed' && sameLocalDay(req.endedAt ?? req.updatedAt, now)) {
      dismissible.push({
        key: `req:failed:${req.id}`,
        kind: 'request_failed',
        at: req.endedAt ?? req.updatedAt,
        dismissible: true,
        requestId: req.id,
        request: req,
        sessionId: req.sessionId,
      })
      dismissibleRequestIds.push(req.id)
    }
  }

  // Pending target / SSH access approval cards.
  for (const ask of bot.grantAsks ?? []) {
    actionable.push({
      key: `grant:${ask.entryId}`,
      kind: 'grant_ask',
      at: ask.expiresAt,
      dismissible: false,
      ask,
      request: requestBySessionId.get(ask.sessionId),
      sessionId: ask.sessionId,
    })
    noteChatItem(ask.sessionId)
  }

  // Pending external channel replies awaiting owner review.
  const channelByKey = new Map(channels.map((ch) => [ch.channelKey, ch]))
  for (const reply of bot.channelReplies ?? []) {
    actionable.push({
      key: `channel-reply:${reply.id}`,
      kind: 'channel_reply',
      at: reply.createdAt,
      dismissible: false,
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
      actionable.push({
        key: `channel-group:${channel.channelKey}:${group.chatId}`,
        kind: 'channel_group',
        at: group.ask?.at ?? group.at,
        dismissible: false,
        channel,
        group,
      })
    }
  }

  // Bot-owned running Workflow tasks currently waiting on user input.
  for (const task of workflowTasks) {
    if (task.archivedAt || task.status !== 'running' || !task.needsYou) continue
    actionable.push({
      key: `workflow:${task.id}`,
      kind: 'workflow_needs_you',
      at: task.updatedAt || task.createdAt,
      dismissible: false,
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

    actionable.push({
      key: `chat:${chat.id}`,
      kind: 'chat_waiting',
      at: summary.updatedAt || chat.updatedAt,
      dismissible: false,
      chat,
      sessionId: chat.sessionId,
      summary,
      waitingCount: effectiveWaitCount - alreadyItemized,
    })
  }

  // Actionable items oldest-first (matching existing Waiting for you queue); dismissible items newest-first.
  actionable.sort((a, b) => a.at - b.at)
  dismissible.sort((a, b) => b.at - a.at)

  const items = [...actionable, ...dismissible]
  return {
    items,
    dismissibleRequestIds,
    actionableCount: actionable.length,
    dismissibleCount: dismissible.length,
    total: items.length,
  }
}

/** Extracts ONLY request IDs safe for bulk "Clear dismissible" archiving. */
export function collectDismissibleRequestIds(items: readonly BotNeedsYouItem[]): string[] {
  const ids: string[] = []
  for (const item of items) {
    if (item.dismissible) ids.push(item.requestId)
  }
  return ids
}
