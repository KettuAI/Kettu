// What clients read of a Bot beyond its view: older chats, requests, webhook calls and groups, a
// page at a time, and where all of its work ran.

import {
  clampBotPageSize,
  type BotChannelGroupsQuery,
  type BotChannelGroupsResult,
  type BotChatsQuery,
  type BotChatsResult,
  type BotKeptWork,
  type BotRequestsQuery,
  type BotRequestsResult,
  type BotWebhookCallsQuery,
  type BotWebhookCallsResult,
} from '@shared/bot-paging'
import type { Bot, BotChat, BotRequest } from '@shared/bots'
import { notFound } from '../errors'
import type { BotRecords } from './bot-records'
import type { BotChannelManager } from './channels/manager'
import type { BotChatViews } from './chat-view'
import { projectRequestForClient } from './client-requests'
import type { BotWorkSession } from './records/calls'
import type { RequestLedger } from './request-ledger'
import type { WebhookCallLog } from './webhook-calls'

/** What it needs of the Bot manager. */
export interface BotPagesHost {
  load(): Promise<void>
  readonly bots: ReadonlyMap<string, Bot>
  readonly requests: RequestLedger
  readonly chatViews: BotChatViews
  readonly webhookCalls: WebhookCallLog
  readonly channels: BotChannelManager
  readonly records: BotRecords
  /** A request with what runs its session now. */
  shown(request: BotRequest): BotRequest
}

export class BotPages {
  constructor(private readonly host: BotPagesHost) {}

  private readonly forClient = (request: BotRequest): BotRequest =>
    projectRequestForClient(this.host.shown(request))

  private async botOf(botId: string): Promise<Bot> {
    await this.host.load()
    const bot = this.host.bots.get(botId)
    if (!bot) throw notFound(`Bot ${botId} not found`)
    return bot
  }

  /** Older chats of a Bot, or one its view left out. */
  async chats({ botId, ...query }: BotChatsQuery): Promise<BotChatsResult> {
    return this.host.chatViews.page(await this.botOf(botId), query)
  }

  /** Older requests of a Bot, the newest first, or the ones of an id or a session. */
  async requests(query: BotRequestsQuery): Promise<BotRequestsResult> {
    const { botId, before, limit, requestId, sessionId } = query
    const { requests } = this.host
    await this.botOf(botId)
    if (requestId !== undefined || sessionId !== undefined) {
      const found =
        requestId !== undefined
          ? await requests.withAttempts(requestId)
          : await requests.ofSession(sessionId!)
      const own = found.filter((request) => request.botId === botId)
      return { requests: own.map(this.forClient), before: null }
    }
    const page = await requests.page(botId, before ?? null, clampBotPageSize(limit))
    return { requests: page.requests.map(this.forClient), before: page.before }
  }

  /** The calls of a webhook, the newest first, with the work they led to. */
  async webhookCalls(query: BotWebhookCallsQuery): Promise<BotWebhookCallsResult> {
    const { botId, webhookId, before, limit } = query
    const bot = await this.botOf(botId)
    if (!bot.webhooks?.some((hook) => hook.id === webhookId)) {
      throw notFound(`Webhook entry ${webhookId} not found`)
    }
    const page = await this.host.webhookCalls.page(
      botId,
      webhookId,
      before ?? null,
      clampBotPageSize(limit),
    )
    const requests = await this.host.requests.read(page.calls.map((call) => call.requestId))
    return { ...page, requests: requests.map(this.forClient) }
  }

  /** The groups of a Bot's own connection to a channel, with the chats they are held in. */
  async channelGroups(query: BotChannelGroupsQuery): Promise<BotChannelGroupsResult> {
    const { botId, channelKey, before, limit } = query
    const bot = await this.botOf(botId)
    const page = this.host.channels.groupsPage(
      botId,
      channelKey,
      before ?? null,
      clampBotPageSize(limit),
    )
    // A group may hold many, one for each topic or issue: the latest is the one its row opens.
    const latest = new Map<string, BotChat>()
    for (const chat of bot.chats ?? []) {
      if (chat.kind !== 'channel' || chat.archived || chat.channel?.channelKey !== channelKey)
        continue
      const other = latest.get(chat.channel.chatId)
      if (!other || chat.updatedAt > other.updatedAt) latest.set(chat.channel.chatId, chat)
    }
    const chats = page.groups.flatMap(({ chatId }) => latest.get(chatId) ?? [])
    return { ...page, chats }
  }

  /** Where every request of a Bot that has a session ran, those out of memory included. */
  async workSessions(botId: string): Promise<BotWorkSession[]> {
    await this.host.load()
    const { records, requests } = this.host
    const out: BotWorkSession[] = []
    for (const { id, sessionId, ...item } of await records.requestSessions(botId)) {
      if (sessionId && requests.isAway(id)) out.push({ ...item, sessionId })
    }
    for (const req of requests.values()) {
      if (req.botId !== botId || !req.sessionId) continue
      out.push({
        hostId: req.targetHostId,
        sessionId: req.sessionId,
        workspace: req.workspace === true,
        projectName: req.projectName,
      })
    }
    return out
  }

  /** The work sessions in projects that stay when a Bot is deleted, and those projects. */
  async keptWork(botId: string): Promise<BotKeptWork> {
    const kept = (await this.workSessions(botId)).filter((item) => !item.workspace)
    return {
      sessions: new Set(kept.map((item) => item.sessionId)).size,
      projects: [...new Set(kept.flatMap((item) => item.projectName || []))],
    }
  }
}
