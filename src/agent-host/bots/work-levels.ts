// How far work may go now, against the level it was started at: by its Bot's grants and by the
// entry it came in through, for work that waited, was cut off or gets another message.

import {
  effectiveBotRequestLevel,
  grantLevelRank,
  minGrantLevel,
  scopeOfLevel,
  type BotGrantTarget,
} from '@shared/bot-grants'
import {
  BOT_TERMINAL_STATUSES,
  botChannelCeiling,
  botChatCeiling,
  botWebhookCeiling,
  levelOfTurnAccess,
  type Bot,
  type BotChat,
  type BotGrantLevel,
  type BotHostTarget,
  type BotRequest,
  type BotRequestSource,
  type BotTemporaryGrant,
} from '@shared/bots'
import { HostError } from '../errors'
import type { TurnSender } from '../sessions/outside-turns'
import type { BotTargets } from './bot-targets'
import type { BotChannelManager } from './channels/manager'
import type { BotManagerDeps } from './manager-deps'

/** What it needs of the Bot manager. */
export interface WorkLevelsHost {
  readonly deps: BotManagerDeps
  readonly bots: Map<string, Bot>
  readonly requests: Map<string, BotRequest>
  readonly targets: BotTargets
  readonly channels: BotChannelManager
  outsideChatOf(bot: Bot, sessionId: string | null | undefined): BotChat | null
  isRequestFromOutside(request: BotRequest): boolean
  assertReadHeld(request: BotRequest): void
  findLatestRequestForSession(hostId: string | null, sessionId: string): BotRequest | undefined
  requestTemporaryGrants(bot: Bot, request: BotRequest): BotTemporaryGrant[]
  setWebhookWorkLevel(request: BotRequest, level: BotGrantLevel): void
  capRequestLevel(
    bot: Bot,
    request: BotRequest,
    target: {
      host: BotHostTarget
      project: { path: string }
      source: BotGrantTarget['source']
      inheritedProjectPath?: string
    },
    temporary: readonly BotTemporaryGrant[],
  ): BotGrantLevel | null
}

/** Opened to ask before each change, so right in the project; work that acts needs its own copy. */
export function lacksOwnCopy(request: BotRequest, level: BotGrantLevel): boolean {
  return (
    level !== 'read' &&
    effectiveBotRequestLevel(request) === 'read' &&
    !request.workspace &&
    !request.extraFolder &&
    !request.worktree &&
    !request.inPlace
  )
}

export class WorkLevels {
  constructor(private readonly host: WorkLevelsHost) {}

  /** How far whoever asked for `source` on a channel may go there now; null when it does not say. */
  private askerCeiling(
    bot: Bot,
    source: BotRequestSource,
    channel: { channelKey: string; chatId: string },
  ): BotGrantLevel | null {
    if (!source.access) return null
    const asked = levelOfTurnAccess(source.access)
    if (!source.role) return asked
    const { channelKey } = channel
    const chatId = source.askedIn?.chatId ?? source.chatId ?? channel.chatId
    const now = this.host.channels.roleLevel(bot, channelKey, chatId, source.role)
    return minGrantLevel(asked, now)
  }

  /** How far the turn `sender` starts in one of the Bot's chats may go now; null for any level. */
  chatCeiling(bot: Bot, chat: BotChat, sender: TurnSender | null): BotGrantLevel | null {
    if (!chat.channel) return null
    const { channelKey, chatId } = chat.channel
    const ceiling = botChatCeiling(bot, chat)
    if (!sender?.role) return ceiling
    const role = this.host.channels.roleLevel(bot, channelKey, sender.chatId ?? chatId, sender.role)
    return minGrantLevel(ceiling, role)
  }

  /** How far the group's chat of one of `bots` that asked for `source` lets it go; null for none. */
  private chatOf(bots: Iterable<Bot>, source: BotRequestSource): BotGrantLevel | null {
    for (const bot of bots) {
      const chat = this.host.outsideChatOf(bot, source.sessionId)
      if (!chat) continue
      const asker = chat.channel && this.askerCeiling(bot, source, chat.channel)
      return minGrantLevel(botChatCeiling(bot, chat), asker ?? null)
    }
    return null
  }

  /**
   * What the entries `request` came in through allow now, its own and those of the work it is part
   * of or was handed on from: a webhook's, a channel's or a group chat's, read once it is gone. Null when it came in
   * through none.
   */
  private entryCeilingNow(request: BotRequest): BotGrantLevel | null {
    let ceiling: BotGrantLevel | null = null
    const lower = (level: BotGrantLevel) => {
      ceiling = ceiling === null ? level : minGrantLevel(ceiling, level)
    }
    const seen = new Set<string>()
    let cur: BotRequest | undefined = request
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id)
      const { source }: BotRequest = cur
      const bot = this.host.bots.get(cur.botId)
      if (source.kind === 'webhook') {
        const hook = bot?.webhooks?.find((item) => item.id === source.webhookId)
        lower(bot && hook ? botWebhookCeiling(bot, hook) : 'read')
      } else if (source.kind === 'channel') {
        const { channelKey, chatId = '' } = source
        const asker = bot && channelKey && this.askerCeiling(bot, source, { channelKey, chatId })
        lower(asker || (bot && channelKey ? botChannelCeiling(bot, channelKey) : 'read'))
      } else if (source.outside) {
        lower(effectiveBotRequestLevel(cur))
      }
      const handedOn: boolean = source.kind === 'handoff' && cur.handoffOrigin === 'outside'
      // Another Bot's chat or work handed it on.
      const chat = this.chatOf(handedOn ? this.host.bots.values() : bot ? [bot] : [], source)
      if (chat !== null) lower(chat)
      let next: BotRequest | undefined = cur.parentRequestId
        ? this.host.requests.get(cur.parentRequestId)
        : undefined
      if (handedOn && chat === null) {
        next = this.host.findLatestRequestForSession(null, source.sessionId ?? '')
        if (!next) lower('read')
      }
      cur = next
    }
    return ceiling
  }

  /** Holds work that runs for people outside to what the owner lets them do now. */
  async lowerRunning(): Promise<void> {
    const { sessions } = this.host.deps
    for (const request of [...this.host.requests.values()]) {
      const { sessionId, status, targetHostId } = request
      if (!sessionId || targetHostId !== null || BOT_TERMINAL_STATUSES.has(status)) continue
      const level = this.ceilingOf(sessionId)
      if (level === null) continue
      if (grantLevelRank(level) < grantLevelRank(effectiveBotRequestLevel(request))) {
        this.capToEntry(request)
        if (!(await sessions.lowerBotWork?.(sessionId, level))) {
          this.host.deps.log('warn', `Work ${request.id} goes on above its entry until it ends.`)
        }
      }
      await sessions.capBotChat?.(sessionId)
    }
  }

  /** Lowers work from outside that is about to start to what its entry allows now. */
  capToEntry(request: BotRequest): void {
    const ceiling = this.entryCeilingNow(request)
    if (ceiling === null) return
    const level = minGrantLevel(effectiveBotRequestLevel(request), ceiling)
    if (request.source.kind === 'webhook') {
      this.host.setWebhookWorkLevel(request, level)
      return
    }
    request.level = level
    request.scope = scopeOfLevel(level === 'full' ? 'commands' : level)
  }

  /**
   * `request` as it would start now, no further than its grant and its entry let it, and whether
   * a grant still covers its place.
   */
  private leveledNow(bot: Bot, request: BotRequest): { now: BotRequest; granted: boolean } {
    // Handed-off work was let go as far as the work it is part of, so it is measured that way too.
    const asked: BotRequest = { ...request }
    delete asked.handedOff
    const now = { ...asked }
    if (request.workspace) {
      this.capToEntry(now)
      return { now, granted: true }
    }
    const host = this.host.targets.remoteTargetsCache.find(
      (item) => item.hostId === now.targetHostId,
    )
    const platform =
      now.targetHostId === null
        ? this.host.deps.platform
        : (host?.platform ?? now.targetPlatform ?? this.host.deps.platform)
    const target = {
      host: { platform } as BotHostTarget,
      project: { path: now.projectPath },
      source: now.extraFolder ? ('extra_folder' as const) : ('project' as const),
    }
    const temporary = this.host.requestTemporaryGrants(bot, now)
    const granted = this.host.capRequestLevel(bot, now, target, temporary)
    if (granted !== null || !now.extraFolder) return { now, granted: granted !== null }
    // A folder inside a project of a granted computer has no grant of its own.
    const inside = { ...asked }
    const inherited = this.host.capRequestLevel(
      bot,
      inside,
      { ...target, inheritedProjectPath: now.projectPath },
      temporary,
    )
    return { now: inside, granted: inherited !== null }
  }

  /** How far local work from outside may go now; null for the user's own work. */
  ceilingOf(sessionId: string): BotGrantLevel | null {
    const request = this.host.findLatestRequestForSession(null, sessionId)
    const bot = request && this.host.bots.get(request.botId)
    if (!request || !bot) return null
    if (!this.host.isRequestFromOutside(request)) return null
    const { now, granted } = this.leveledNow(bot, request)
    return granted ? effectiveBotRequestLevel(now) : 'read'
  }

  /**
   * Lowers work that is about to go on in the session it had to what it may do now. It fails when
   * nothing grants its place any more, or when that session cannot be lowered: run again, the work
   * then opens a new one at its level.
   */
  async capResumed(bot: Bot, request: BotRequest): Promise<void> {
    const current = this.host.bots.get(bot.id) ?? bot
    const { now, granted } = this.leveledNow(current, request)
    if (!granted) {
      const { targets } = await this.host.targets.discoverAllTargetsWithStatus({
        skipWaitingTrigger: true,
      })
      const verdict = await this.host.targets.authorizeTarget(
        current,
        request.targetHostId,
        request.projectPath,
        targets,
        this.host.requestTemporaryGrants(current, request),
      )
      if (!verdict.ok) {
        throw new HostError('forbidden', verdict.reason, { reason: 'grant_gone' })
      }
    }
    const level = effectiveBotRequestLevel(now)
    if (level === 'read' && this.host.isRequestFromOutside(request)) {
      this.host.assertReadHeld(request)
    }
    if (grantLevelRank(level) >= grantLevelRank(effectiveBotRequestLevel(request))) return
    const lowered =
      request.targetHostId === null &&
      request.sessionId !== null &&
      (await this.host.deps.sessions.lowerBotWork?.(request.sessionId, level)) === true
    if (!lowered) {
      throw new HostError(
        'forbidden',
        'This work may not go as far as before, and its session cannot be lowered. Run it again to start it at its new level.',
      )
    }
    request.level = now.level
    request.scope = now.scope
    request.prompt = now.prompt
  }

  /** How far `request` could go now if `source` asked for it at `level`; null without a grant. */
  levelAs(
    bot: Bot,
    request: BotRequest,
    asked: { source: BotRequestSource; level: BotGrantLevel },
  ): BotGrantLevel | null {
    const { now, granted } = this.leveledNow(bot, { ...request, ...asked })
    return granted ? effectiveBotRequestLevel(now) : null
  }
}
