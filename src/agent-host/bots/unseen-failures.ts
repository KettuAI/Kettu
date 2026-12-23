// Failed work the user has not seen yet. The mark is kept with the work's request, so it outlasts
// the work's worktree and session, and a restart.

import type { Bot, BotRequest } from '@shared/bots'

export interface UnseenFailuresHost {
  bots: ReadonlyMap<string, Bot>
  requests: ReadonlyMap<string, BotRequest>
  loadedAt(): number
  isBotInFront(bot: Bot): boolean
  isSessionInFront(sessionId: string): boolean
  persistRequests(): Promise<void>
  emitRequest(request: BotRequest): void
  emitBotChanged(bot: Bot): Promise<unknown>
}

/** Whether `request` failed, still counts as the result of its task, and was not seen yet. */
export function isUnseenFailure(request: BotRequest): boolean {
  return request.status === 'failed' && request.failureSeen === false && !request.supersededBy
}

export class UnseenFailures {
  constructor(private readonly host: UnseenFailuresHost) {}

  /** Follows a request's status: a failure starts out unseen unless the user is looking at it. */
  sync(request: BotRequest): void {
    if (request.status !== 'failed') {
      delete request.failureSeen
      return
    }
    if (request.failureSeen !== undefined) return
    // Work that failed under an earlier version is no news.
    if ((request.endedAt ?? request.updatedAt) < this.host.loadedAt()) return
    const bot = this.host.bots.get(request.botId)
    if (!bot) return
    request.failureSeen =
      this.host.isBotInFront(bot) ||
      (request.targetHostId === null &&
        request.sessionId !== null &&
        this.host.isSessionInFront(request.sessionId))
  }

  has(botId: string): boolean {
    for (const request of this.host.requests.values()) {
      if (request.botId === botId && isUnseenFailure(request)) return true
    }
    return false
  }

  /** The user opened the Bot's page or one of its chats, where its notices are. */
  botSeen(botId: string): Promise<void> {
    return this.see((request) => request.botId === botId)
  }

  /** The user opened a work session, here or on the computer it runs on. */
  sessionSeen(hostId: string | null, sessionId: string): Promise<void> {
    return this.see((r) => r.targetHostId === hostId && r.sessionId === sessionId)
  }

  /** The user put the work away. */
  dismiss(request: BotRequest): void {
    if (request.failureSeen === false) request.failureSeen = true
  }

  private async see(matches: (request: BotRequest) => boolean): Promise<void> {
    const seen = [...this.host.requests.values()].filter(
      (request) => request.failureSeen === false && matches(request),
    )
    if (seen.length === 0) return
    for (const request of seen) request.failureSeen = true
    await this.host.persistRequests()
    for (const request of seen) this.host.emitRequest(request)
    for (const botId of new Set(seen.map((request) => request.botId))) {
      const bot = this.host.bots.get(botId)
      if (bot) await this.host.emitBotChanged(bot)
    }
  }
}
