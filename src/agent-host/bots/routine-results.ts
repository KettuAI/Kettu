// Sends what a Bot's Routine found to the chat its owner picked, and only there. The chat is
// looked up again among the Bot's paired and joined ones at each send, so one that is no longer
// allowed gets nothing, and nothing goes anywhere else instead. What was sent joins that chat's
// session, so an answer there goes on from it; the answer itself is an ordinary message of the
// chat, with the rights its sender has there.

import { BOT_OWNER_ROLE } from '@shared/bot-channel-roles'
import { botChannelChat, botChats, type Bot, type BotChat } from '@shared/bots'
import {
  sameRoutineChat,
  type RoutineChat,
  type RoutineChats,
  type RoutineDelivery,
  type RunDelivery,
} from '@shared/routine-delivery'
import type { Routine, RoutineRun } from '@shared/routines'
import type { ChannelRoutineResult } from '@shared/from-channel'
import type { ThreadEntry } from '@shared/thread'
import { HostError } from '../errors'
import { t } from '../i18n'
import type { LogFn } from '../storage'
import type { ChannelInbound, ChannelInboundHost } from './channel-inbound'
import { BOT_CHANNEL_SEND_MAX_BODY_CHARS, type BotChannelManager } from './channels/manager'
import type { ChannelPairedTarget } from './channels/types'
import { makeId } from './chat-text'
import type { BotSessionBridge } from './manager-deps'

/** The most messages one result takes: as many as a chat may be sent within a minute. */
export const RESULT_MESSAGES = 5
/** How often a message waits for the chat's rate limit before the result counts as failed. */
const RATE_WAITS = 3

/** What it needs of the Bot manager. */
export interface RoutineResultsHost {
  readonly bots: Map<string, Bot>
  readonly channels: Pick<BotChannelManager, 'listPairedTargets' | 'sendProactive'>
  readonly sessions: BotSessionBridge
  readonly inbound: Pick<ChannelInbound, 'chatFor'>
  openChat: ChannelInboundHost['openChat']
  load(): Promise<void>
  now(): number
  changed(botId: string): Promise<void>
  wait(ms: number): Promise<void>
  log: LogFn
}

/** The result in messages a channel takes, split between lines, with `more` last when some is left out. */
export function resultMessages(text: string, more: string): string[] {
  const size = BOT_CHANNEL_SEND_MAX_BODY_CHARS
  const truncatedSize = size - more.length - 2
  const messages: string[] = []
  let rest = text.trim()
  while (rest !== '') {
    const last = messages.length === RESULT_MESSAGES - 1
    if (rest.length <= size) {
      messages.push(rest)
      break
    }
    const room = last ? truncatedSize : size
    const line = rest.lastIndexOf('\n', room)
    let end = line > room / 2 ? line : room
    // Never between the two halves of one character, such as an emoji.
    const code = rest.charCodeAt(end - 1)
    if (code >= 0xd800 && code <= 0xdbff) end--
    const part = rest.slice(0, end).trimEnd()
    if (last) {
      messages.push(`${part}\n\n${more}`)
      break
    }
    messages.push(part)
    // Skip blank lines, but keep indentation after the last line break.
    const tail = rest.slice(end)
    const content = tail.trimStart()
    const whitespace = tail.slice(0, tail.length - content.length)
    const start = whitespace.lastIndexOf('\n') + 1
    // The indentation and at least one whole character must fit together.
    const firstWidth = content.codePointAt(0)! > 0xffff ? 2 : 1
    const nextLimit =
      messages.length === RESULT_MESSAGES - 1 && tail.length - start > size ? truncatedSize : size
    rest =
      start > 0 && whitespace.length - start + firstWidth <= nextLimit ? tail.slice(start) : content
  }
  return messages
}

/** The results sent to a chat since the last message that came from it, oldest first. */
export function resultsSinceMessage(entries: readonly ThreadEntry[]): ChannelRoutineResult[] {
  const results: ChannelRoutineResult[] = []
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!
    if (entry.kind === 'user' && entry.channel) break
    if (entry.kind === 'bot_channel_reply' && entry.routine && entry.state === 'sent') {
      results.unshift({ routine: entry.routine, text: entry.body })
    }
  }
  return results
}

export class RoutineResults {
  constructor(private readonly host: RoutineResultsHost) {}

  /** The chats the owner may pick for a Routine of the Bot, and those that take no result. */
  async choices(botId: string): Promise<Required<RoutineChats>> {
    await this.host.load()
    const bot = this.host.bots.get(botId)
    const chats: Required<RoutineChats> = { targets: [], blocked: [] }
    for (const target of bot ? this.targetsOf(bot) : []) {
      const { cannotSend: why, updatePluginId } = target
      const to = deliveryTo(target)
      if (why) chats.blocked.push({ ...to, why, ...(updatePluginId ? { updatePluginId } : {}) })
      else chats.targets.push(to)
    }
    return chats
  }

  /** The owner's pick with its names; throws when it is not among the Bot's chats now. */
  async pick(chat: RoutineChat): Promise<RoutineDelivery> {
    const { targets, blocked } = await this.choices(chat.botId)
    const found = targets.find((choice) => sameRoutineChat(choice, chat))
    if (found) return found
    const cannot = blocked.some((choice) => sameRoutineChat(choice, chat))
    throw new HostError('invalid_params', t(cannot ? 'routines.chatBlocked' : 'routines.chatGone'))
  }

  /** Sends all of a run's result to the Routine's chat and says what became of it. */
  async send(
    routine: Routine & { deliverTo: RoutineDelivery },
    run: RoutineRun,
    text: string,
  ): Promise<RunDelivery> {
    const { host } = this
    await host.load()
    const to = routine.deliverTo
    const { direct, channelTitle, chatTitle } = to
    const ended = (state: RunDelivery['state'], error?: string): RunDelivery => ({
      direct,
      channelTitle,
      chatTitle,
      state,
      ...(error ? { error } : {}),
      at: host.now(),
    })
    const target = () => {
      const bot = host.bots.get(to.botId)
      if (!bot || routine.botId !== to.botId) return null
      return (
        this.targetsOf(bot).find(
          (each) => each.isDirect === direct && sameRoutineChat(deliveryTo(each), to),
        ) ?? null
      )
    }

    const title =
      run.status === 'succeeded' ? routine.name : t('routines.failed', { name: routine.name })
    const messages = resultMessages(text, t('routines.resultCut'))
    const sent: string[] = []
    let failed: RunDelivery | null = null
    for (let waits = 0; sent.length < messages.length;) {
      const now = target()
      if (!now) {
        failed = ended('gone')
        break
      }
      const body = messages[sent.length]!
      const result = await host.channels.sendProactive({
        botId: to.botId,
        channelKey: to.channelKey,
        chatId: to.chatId,
        payload: { ...(sent.length === 0 ? { title } : {}), body },
        routineContinuation: sent.length > 0,
        callerSessionId: run.sessionId,
        knownChats: botChats(host.bots.get(to.botId)!),
      })
      if (result.ok) {
        sent.push(body)
        continue
      }
      if (result.code === 'rate_limited' && waits++ < RATE_WAITS) {
        await host.wait((result.retryAfterSeconds ?? 60) * 1000)
        continue
      }
      failed = ended('failed', result.error)
      break
    }
    if (sent.length > 0) await this.record(to, routine.name, [title, ...sent].join('\n\n'))
    if (failed && sent.length > 0) return { ...failed, state: 'partial' }
    return failed ?? ended('sent')
  }

  private targetsOf(bot: Bot): ChannelPairedTarget[] {
    return this.host.channels.listPairedTargets(bot.id, botChats(bot))
  }

  /** Puts what was sent into the chat's session, opened when nobody has written there yet. */
  private async record(to: RoutineDelivery, routine: string, body: string): Promise<void> {
    const { host } = this
    try {
      const bot = host.bots.get(to.botId)
      const target =
        bot && this.targetsOf(bot).find((each) => sameRoutineChat(deliveryTo(each), to))
      if (!bot || !target) return
      const chat = await this.chatOf(bot, to, target)
      // A group of an app that Bots share has no chat: each thread there is work of its own.
      if (!chat) return
      const { sessionId, release } = await host.openChat(
        bot.id,
        chat.id,
        chat.title,
        bot.channels?.[to.channelKey]?.start,
      )
      try {
        await host.sessions.addChannelReplyEntry?.(sessionId, {
          botId: bot.id,
          replyId: makeId('reply'),
          channelKey: to.channelKey,
          channelTitle: to.channelTitle,
          chatTitle: to.direct ? null : (target.chatTitle ?? chat.title),
          sendAs: target.sendAs,
          ask: null,
          body,
          state: 'sent',
          by: 'auto',
          routine,
          at: host.now(),
        })
      } finally {
        release()
      }
      await host.changed(bot.id)
    } catch (error) {
      host.log('warn', `Could not put a Routine's result into its chat: ${String(error)}`)
    }
  }

  private async chatOf(
    bot: Bot,
    to: RoutineDelivery,
    target: ChannelPairedTarget,
  ): Promise<BotChat | null> {
    const { channelKey, chatId, direct } = to
    const open = botChannelChat(bot, { channelKey, chatId, direct })
    if (open || (!direct && target.connectionId === null)) return open
    return this.host.inbound.chatFor(bot, {
      channelKey,
      channelTitle: to.channelTitle,
      connectionId: target.connectionId,
      chatId,
      threadId: null,
      chatTitle: direct ? null : target.chatTitle,
      isDirect: direct,
      role: direct ? BOT_OWNER_ROLE : '',
      senderLabel: '',
      text: '',
    })
  }
}

function deliveryTo(target: ChannelPairedTarget): RoutineDelivery {
  return {
    botId: target.botId,
    channelKey: target.channelKey,
    chatId: target.chatId,
    direct: target.isDirect,
    channelTitle: target.channelTitle,
    chatTitle: target.chatTitle,
  }
}
