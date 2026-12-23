import { botChatOfSession, type Bot, type BotRequest } from '@shared/bots'
import type { BotManagerDeps } from './manager-deps'
import { receiptJobOf } from './remote-work'

/** What it needs of the Bot manager. */
export interface ChatCardsHost {
  readonly deps: BotManagerDeps
  /** When the Bots were read from disk. */
  loadedAt(): number
  save(): void
}

/**
 * The cards of a Bot's work in its chats. A chat lists the work it handed out itself, and a card
 * stays in the chat it was first put in, so that a new default chat takes over none of them.
 */
export class ChatCards {
  constructor(private readonly host: ChatCardsHost) {}

  /** The chat that holds the request's notice and delivery cards, or would get them. */
  sessionOf(bot: Bot, request: BotRequest): string | null {
    return this.place(bot, request)?.sessionId ?? null
  }

  /** Shows a request in the chat it belongs to: its row or notice, and its delivery. */
  sync(bot: Bot, request: BotRequest): void {
    const { kind } = request.source
    if (kind === 'main') {
      const chat = this.ownChat(bot, request)
      if (chat) this.host.deps.sessions.upsertReceiptJob(chat, bot.id, receiptJobOf(request))
    } else if (kind === 'channel' || kind === 'routine') {
      if (!request.parentRequestId) {
        this.put(bot, request, {
          kind: 'bot_notice',
          botId: bot.id,
          requestId: request.id,
          sourceKind: kind,
          sourceLabel: request.source.channelTitle ?? request.source.senderLabel ?? request.title,
          ...(request.source.channelKey ? { channelKey: request.source.channelKey } : {}),
          senderLabel: request.source.senderLabel ?? null,
          asked: request.source.asked ?? request.title,
          externalUrl: request.source.externalUrl ?? null,
          job: receiptJobOf(request),
        })
      }
    }
    this.syncDelivery(bot, request)
  }

  syncDelivery(bot: Bot, request: BotRequest): void {
    if (!request.delivery) return
    this.put(bot, request, {
      kind: 'bot_delivery',
      botId: bot.id,
      requestId: request.id,
      title: request.title,
      projectName: request.projectName,
      projectPath: request.projectPath,
      targetHostId: request.targetHostId,
      branch: request.branch,
      sessionId: request.sessionId,
      delivery: request.delivery,
    })
  }

  private put(
    bot: Bot,
    request: BotRequest,
    card: Parameters<NonNullable<BotManagerDeps['sessions']['upsertRequestCard']>>[1],
  ): void {
    const place = this.place(bot, request)
    if (!place) return
    if (place.adds && request.cardSessionId !== place.sessionId) {
      request.cardSessionId = place.sessionId
      this.host.save()
    }
    void this.host.deps.sessions.upsertRequestCard?.(place.sessionId, card, place.adds)
  }

  private place(bot: Bot, request: BotRequest): { sessionId: string; adds: boolean } | null {
    const { kind } = request.source
    // Such work answers whoever asked, and is listed in the Bot's Tasks alone.
    if (kind === 'handoff' || kind === 'webhook') return null
    const kept = request.cardSessionId ?? this.ownChat(bot, request)
    if (kept) return this.isOpen(bot, kept) ? { sessionId: kept, adds: true } : null
    if (!bot.mainSessionId) return null
    // Work that ended before cards were noted may have its card in any chat.
    const old = request.endedAt !== null && request.endedAt < this.host.loadedAt()
    return { sessionId: bot.mainSessionId, adds: !old }
  }

  /** The open chat that handed the request out. */
  private ownChat(bot: Bot, request: BotRequest): string | null {
    const from = request.source.kind === 'main' ? request.source.sessionId : undefined
    return from && this.isOpen(bot, from) ? from : null
  }

  private isOpen(bot: Bot, sessionId: string): boolean {
    return botChatOfSession(bot, sessionId)?.archived === false
  }
}
