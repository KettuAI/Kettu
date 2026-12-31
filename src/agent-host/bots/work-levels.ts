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
import type { BotHandoffRecord } from './storage'

/** What it needs of the Bot manager. */
export interface WorkLevelsHost {
  readonly deps: BotManagerDeps
  readonly bots: Map<string, Bot>
  readonly requests: Map<string, BotRequest>
  readonly handoffs: ReadonlyMap<string, BotHandoffRecord>
  readonly targets: BotTargets
  readonly channels: BotChannelManager
  outsideChatOf(bot: Bot, sessionId: string | null | undefined): BotChat | null
  isRequestFromOutside(request: BotRequest): boolean
  handoffServing(requestId: string): BotHandoffRecord | undefined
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

/** The most requests one is followed back through to where it came in. */
const MAX_LINE = 100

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

/** Gives work the level of the message that sends it on; in an extra folder it then writes there. */
export function setWorkLevel(request: BotRequest, level: BotGrantLevel): void {
  request.level = level
  request.scope = scopeOfLevel(level === 'full' ? 'commands' : level)
  if (request.extraFolder && level !== 'read') request.inPlace = true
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
   * The session that handed `request` on, before the main chats of the Bots it passed through, and
   * the work that ran in it, if any.
   */
  private handedOnBy(request: BotRequest): { sessionId: string; work: BotRequest | undefined } {
    const { handoffs, requests } = this.host
    const { handoffId, sessionId: asking = '' } = request.source
    let record = (handoffId && handoffs.get(handoffId)) || this.host.handoffServing(request.id)
    const passed = new Set<string>()
    while (record?.parentHandoffId && !passed.has(record.id)) {
      passed.add(record.id)
      record = handoffs.get(record.parentHandoffId)
    }
    const sessionId = record?.sourceSessionId ?? asking
    const named = record?.sourceRequestId ? requests.get(record.sourceRequestId) : undefined
    return { sessionId, work: named ?? this.host.findLatestRequestForSession(null, sessionId) }
  }

  /**
   * What the entries `request` came in through allow now, its own and those of the work it is part
   * of or was handed on from: a webhook's, a channel's or a group chat's. Work from outside whose
   * entry is gone, or cannot be found, only reads. Null when it came in through none.
   */
  private entryCeilingNow(request: BotRequest): BotGrantLevel | null {
    let ceiling: BotGrantLevel | null = null
    // Whether work from outside was passed whose entry has not been found since.
    let sought = false
    const lower = (level: BotGrantLevel) => {
      ceiling = ceiling === null ? level : minGrantLevel(ceiling, level)
    }
    const found = (level: BotGrantLevel) => {
      lower(level)
      sought = false
    }
    const seen = new Set<string>()
    let cur: BotRequest | undefined = request
    while (cur && !seen.has(cur.id) && seen.size < MAX_LINE) {
      seen.add(cur.id)
      const { source }: BotRequest = cur
      const bot = this.host.bots.get(cur.botId)
      const handedOn: boolean = cur.handoffOrigin === 'outside'
      if (source.access || handedOn) sought = true
      if (source.kind === 'webhook') {
        const hook = bot?.webhooks?.find((item) => item.id === source.webhookId)
        found(bot && hook ? botWebhookCeiling(bot, hook) : 'read')
      } else if (source.kind === 'channel') {
        const { channelKey, chatId = '' } = source
        if (bot && channelKey) {
          const asker = this.askerCeiling(bot, source, { channelKey, chatId })
          found(asker ?? botChannelCeiling(bot, channelKey))
        } else {
          // Work of the Bot's own folder names no channel; the work it is part of does.
          sought = true
          if (source.access) lower(levelOfTurnAccess(source.access))
        }
      } else if (source.outside) {
        found(effectiveBotRequestLevel(cur))
      }
      const direct = handedOn && source.kind === 'handoff'
      // Another Bot's chat or work handed it on.
      const chat = this.chatOf(direct ? this.host.bots.values() : bot ? [bot] : [], source)
      if (chat !== null) found(chat)
      let next: BotRequest | undefined = cur.parentRequestId
        ? this.host.requests.get(cur.parentRequestId)
        : undefined
      if (!next && handedOn && chat === null) {
        const { sessionId, work } = this.handedOnBy(cur)
        const from = this.chatOf(this.host.bots.values(), { kind: 'handoff', sessionId })
        if (from !== null) found(from)
        else next = work
      }
      cur = next
    }
    return sought ? 'read' : ceiling
  }

  /** Holds work that runs for people outside to what the owner lets them do now. */
  async lowerRunning(): Promise<void> {
    const { sessions } = this.host.deps
    for (const request of [...this.host.requests.values()]) {
      const { sessionId, status, targetHostId } = request
      if (!sessionId || targetHostId !== null || BOT_TERMINAL_STATUSES.has(status)) continue
      const level = this.ceilingOf(sessionId)
      if (level === null) continue
      try {
        if (grantLevelRank(level) < grantLevelRank(effectiveBotRequestLevel(request))) {
          this.capToEntry(request)
          if (!(await sessions.lowerBotWork?.(sessionId, level))) {
            this.host.deps.log('warn', `Work ${request.id} goes on above its entry until it ends.`)
          }
        }
        await sessions.capBotChat?.(sessionId)
      } catch (error) {
        // One session that cannot change now does not keep the others at their level.
        this.host.deps.log('warn', `Could not lower work ${request.id}: ${String(error)}`)
      }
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
