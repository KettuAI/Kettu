// How a Bot answers on its channels: a chat by turn, a shared app's work once it is done. Who asked
// decides whether the answer goes at once, waits for the owner to look it over, or stays in Kettu.

import {
  BOT_CHANNEL_REPLY_CHARS,
  botChats,
  botChatOfSession,
  isBotOutsideChat,
  type Bot,
  type BotChannelReplyWait,
  type BotChat,
  type BotNotify,
  type BotRequest,
  type BotRequestSource,
  type BotView,
} from '@shared/bots'
import type { Platform } from '@shared/platform'
import type { BotChannelReplyLength, BotChannelReplySend } from '@shared/plugin-bot-channels'
import type { BotChannelReplyEntry, StopReason } from '@shared/thread'
import { cutText } from '@shared/whole-text'
import { HostError, notFound } from '../errors'
import { t } from '../i18n'
import type { LogFn } from '../storage'
import {
  channelReplyText,
  replyQuoteId,
  replySendOf,
  type ChatTurnOrigin,
  type ReplyAsker,
} from './channel-chats'
import type { BotChannelManager } from './channels/manager'
import type { FilePlace, LocalFile } from './channels/local-files'
import type { ChannelInboundMessage, ChannelReplyTarget } from './channels/types'
import { formatExternalReply, makeId, wordlessReply } from './chat-text'
import type { BotSessionBridge } from './manager-deps'
import { WatchedMap, WatchedSet } from './manager-state'
import { outsideWorkError } from './outside-reasons'
import type { RequestLedger } from './request-ledger'
import { ReplyFiles, type ReadFiles, type SessionReplyRoute } from './reply-files'
import type { BotRuntimeState, BotStoredChannelReply } from './storage'

type AskedOrigin = Exclude<ChatTurnOrigin, { kind: 'kettu' }>
type ReplyDraft = Omit<BotChannelReplyEntry, 'id' | 'after' | 'kind'>

/** How often the owner hears that messages of one channel go unanswered for the same reason. */
const UNANSWERED_TOLD_MS = 30 * 60_000

/** The message an answer is for, as its reply target names it. */
export type AnsweredMessage = Pick<ChannelReplyTarget, 'messageId' | 'deliveryId'>

function answeredBy(source: BotRequestSource): Required<AnsweredMessage> {
  const messageId = source.messageId ?? null
  return { messageId, deliveryId: source.deliveryId ?? messageId }
}

/** Whether work still answers that message: by now it may have gone on with a later one. */
export function stillAnswers(source: BotRequestSource, to: AnsweredMessage): boolean {
  const now = answeredBy(source)
  return now.messageId === (to.messageId ?? null) && now.deliveryId === (to.deliveryId ?? null)
}

/** Whether a report is of work the owner asked for in Kettu: answered there, whoever is in the chat. */
function isOwnersWork(origin: AskedOrigin): boolean {
  return origin.kind === 'report' && !origin.access && !origin.role
}

/** What it needs of the Bot manager. */
export interface ChannelRepliesHost {
  readonly platform: Platform
  readonly sessions: BotSessionBridge
  readonly channels: BotChannelManager
  readonly bots: Map<string, Bot>
  readonly requests: RequestLedger
  now(): number
  disposed(): boolean
  log: LogFn
  load(): Promise<void>
  save(): void
  chatOf(sessionId: string): { bot: Bot; chat: BotChat } | null
  /** The work whose session this is. */
  workOf(sessionId: string): BotRequest | undefined
  /** Whether the agent gave nothing in the turn that ended the work, no words and no work. */
  workEmpty(request: BotRequest): Promise<boolean>
  /** The session a notice about work goes to: the chat that asked for it, else the main one. */
  noticeSession(bot: Bot, request: BotRequest): Promise<string | null>
  /** Where the files a session sends may come from; null when the session is gone. */
  filePlace(sessionId: string, botId: string): FilePlace | null
  notify(
    bot: Bot,
    kind: keyof BotNotify,
    title: string,
    body: string,
    sessionId?: string | null,
  ): void
  changed(bot: Bot): Promise<BotView>
  /** Saves and shows work whose answer went out. */
  replied(bot: Bot, request: BotRequest, to: AnsweredMessage): Promise<void>
}

export class ChannelReplies {
  readonly files: ReplyFiles
  /** Replies kept for the owner to send, by Bot. */
  private readonly waiting: WatchedMap<string, BotStoredChannelReply[]>
  /** Chat sessions other than the main one whose turn started and has not ended. */
  private readonly armed: WatchedSet<string>
  /** Chat sessions whose channel was told this turn that it waits for the owner. */
  private readonly waitNoticed: WatchedSet<string>
  /**
   * The platform id of the latest message each private chat took, by chat id, so a reply to an
   * older one quotes it. Not kept across restarts: a reply then quotes only a reply.
   */
  private readonly latest = new Map<string, string | null>()
  /** Kept replies being sent now, so a second press does not send one twice. */
  private readonly sending = new Set<string>()
  /** When the owner last heard of messages going unanswered, by channel and reason. */
  private readonly told = new Map<string, number>()

  constructor(private readonly host: ChannelRepliesHost) {
    this.waiting = new WatchedMap(() => host.save())
    this.armed = new WatchedSet(() => host.save())
    this.waitNoticed = new WatchedSet(() => host.save())
    this.files = new ReplyFiles({
      platform: host.platform,
      route: (sessionId) => this.routeOf(sessionId),
      place: (sessionId, botId) => host.filePlace(sessionId, botId),
      takesFiles: (channelKey) => host.channels.takesFiles(channelKey),
    })
  }

  restore(state: BotRuntimeState): void {
    this.clear()
    for (const [botId, replies] of Object.entries(state.channelReplies)) {
      if (this.host.bots.has(botId) && replies.length > 0) this.waiting.set(botId, replies)
    }
    for (const sessionId of state.chatTurnArmed) this.armed.add(sessionId)
    for (const sessionId of state.chatWaitNoticed) this.waitNoticed.add(sessionId)
  }

  snapshot(): Pick<BotRuntimeState, 'channelReplies' | 'chatTurnArmed' | 'chatWaitNoticed'> {
    return {
      channelReplies: Object.fromEntries([...this.waiting].map(([id, items]) => [id, [...items]])),
      chatTurnArmed: [...this.armed],
      chatWaitNoticed: [...this.waitNoticed],
    }
  }

  clear(): void {
    this.waiting.clear()
    this.armed.clear()
    this.waitNoticed.clear()
  }

  removeBot(bot: Bot): void {
    this.waiting.delete(bot.id)
    for (const chat of botChats(bot)) {
      this.latest.delete(chat.id)
      if (chat.sessionId) this.forgetTurn(chat.sessionId)
    }
    if (bot.mainSessionId) this.forgetTurn(bot.mainSessionId)
  }

  waitingCount(botId: string): number {
    return this.waiting.get(botId)?.length ?? 0
  }

  waitingOf(botId: string): BotChannelReplyWait[] {
    return (this.waiting.get(botId) ?? []).map((item) => ({
      id: item.id,
      chatId: item.chatId,
      sessionId: item.sessionId,
      entryId: item.entryId,
      channelKey: item.channelKey,
      chatTitle: item.chatTitle,
      createdAt: item.createdAt,
    }))
  }

  noteLatest(chatId: string, messageId: string | null): void {
    this.latest.set(chatId, messageId)
  }

  /** Whether a session's reply goes back to a channel, so files may be attached to it. */
  answers(sessionId: string): boolean {
    const ref = this.host.sessions.botRefOf?.(sessionId)
    const opening = this.host.sessions.botChatIdOf?.(sessionId)
    const bot = ref && opening ? this.host.bots.get(ref.botId) : undefined
    if (bot) return botChats(bot).find((chat) => chat.id === opening)?.kind === 'channel'
    return this.routeOf(sessionId) !== null
  }

  /** How `asker` is answered on a channel. */
  sendOf(bot: Bot, channelKey: string, asker: ReplyAsker): BotChannelReplySend {
    const { channels } = this.host
    const channel = channels.listChannels().find((item) => item.channelKey === channelKey)
    // Without pairing or roles nothing tells who wrote, so their answers follow the entry.
    const known =
      channel?.capabilities.pairing !== false || channels.rolesOf(channelKey, bot.id).length > 1
    return replySendOf({
      binding: bot.channels?.[channelKey],
      asker: known ? asker : {},
      review: channel?.replyReview !== false,
      // Said by plugins from before roles, whose answers then never leave Kettu.
      declared: channel?.capabilities.replyModes?.[0],
    })
  }

  /** The channel a session answers: a channel chat's, or the shared app's thread its work is for. */
  private routeOf(sessionId: string): SessionReplyRoute | null {
    const found = this.host.chatOf(sessionId)
    if (found) {
      const { bot, chat } = found
      if (chat.kind !== 'channel' || !chat.channel) return null
      const { channelKey } = chat.channel
      const origin = this.host.sessions.chatTurn?.(sessionId)?.origin ?? null
      return { botId: bot.id, channelKey, send: this.chatSend(bot, chat, origin) }
    }
    const request = this.host.workOf(sessionId)
    const bot = request && this.host.bots.get(request.botId)
    if (!bot || request.targetHostId !== null || request.source.kind !== 'channel') return null
    const { channelKey } = request.source
    return channelKey
      ? { botId: bot.id, channelKey, send: this.sendOf(bot, channelKey, request.source) }
      : null
  }

  /** How the turn `origin` started is answered in `chat`. */
  private chatSend(bot: Bot, chat: BotChat, origin: ChatTurnOrigin | null): BotChannelReplySend {
    if (!origin || origin.kind === 'kettu') return 'kettu_only'
    if (!isBotOutsideChat(chat)) return 'auto'
    if (isOwnersWork(origin)) return 'kettu_only'
    return this.sendOf(
      bot,
      chat.channel!.channelKey,
      origin.kind === 'channel' ? origin.channel : origin,
    )
  }

  /**
   * A channel chat's turn moved on. While it waits on the owner the channel is told so once; when
   * it ends, a turn a channel message or a report started is answered there. A turn the owner
   * typed in Kettu stays in Kettu.
   */
  async onChatTurn(
    bot: Bot,
    chat: BotChat,
    update: {
      sessionId: string
      status: string
      permissionCount?: number
      error?: string | null
      lastTurnReason?: StopReason | 'failed' | 'limit' | null
    },
    turnEnded: boolean,
  ): Promise<void> {
    const { sessionId, status } = update
    if (status === 'running' || status === 'starting' || status === 'awaiting_permission') {
      this.armed.add(sessionId)
    }
    if (!turnEnded) {
      const waits = status === 'awaiting_permission' || (update.permissionCount ?? 0) > 0
      if (!waits || !this.armed.has(sessionId) || this.waitNoticed.has(sessionId)) return
      const turn = this.host.sessions.chatTurn?.(sessionId) ?? null
      if (!turn || this.chatSend(bot, chat, turn.origin) === 'kettu_only') return
      this.waitNoticed.add(sessionId)
      const target = this.targetOf(bot, chat, turn.origin)
      const body = t('bot.channel.reply.waitingOwner')
      const sent = await this.host.channels.sendReply(target, { body, status: 'waiting_user' })
      if (!sent) this.logUnsent('waiting-owner notice', target, sessionId)
      return
    }
    if (!this.armed.has(sessionId)) return
    // Read before anything waits: a queued message may start the next turn right after this one.
    const turn = this.host.sessions.chatTurn?.(sessionId) ?? null
    if (update.lastTurnReason === 'cancelled') {
      // An intermediate cancel from a `promptRequired` steer fallback may arrive while the
      // follow-up turn is already running: keep this chat armed and preserve attached files.
      if (this.host.sessions.isSessionRunning(sessionId)) return
      const completedAfterSteer =
        turn !== null &&
        (turn.stopReason === 'end_turn' ||
          (turn.steered === true &&
            turn.repliedAfterSteer !== false &&
            Boolean(turn.reply?.trim())))
      if (!completedAfterSteer) {
        this.forgetTurn(sessionId)
        this.files.take(sessionId)
        return
      }
    }
    this.forgetTurn(sessionId)
    const files = this.files.take(sessionId)
    if (!turn || turn.origin.kind === 'kettu') return
    const text = turn.reply?.trim() ?? ''
    await this.answerTurn(bot, chat, sessionId, turn.origin, {
      failed: status === 'failed' || update.lastTurnReason === 'failed' || Boolean(update.error),
      error: update.error ?? null,
      text: text || (files.length > 0 ? t('bot.channel.reply.done') : ''),
      empty: turn.empty === true,
      files,
    })
  }

  /**
   * Where a channel chat's reply goes: to the platform's chat its message came from and its topic
   * there, quoting that message in a group, and in a private chat only when it is not the latest
   * or was itself a reply.
   */
  private targetOf(
    bot: Bot,
    chat: BotChat,
    origin: ChatTurnOrigin,
    length?: BotChannelReplyLength,
  ): ChannelReplyTarget {
    const channel = chat.channel!
    const from = origin.kind === 'channel' ? origin.channel : null
    // Work is answered where it was asked for, which another of the chats with its key may not be.
    const asked = origin.kind === 'report' ? origin.askedIn : undefined
    const alone = channel.direct === true || channel.person === true
    return {
      botId: bot.id,
      channelKey: channel.channelKey,
      chatId: from?.chatId ?? asked?.chatId ?? channel.chatId,
      threadId: alone ? null : ((from ?? asked ?? channel).topicId ?? null),
      messageId: replyQuoteId(from, {
        direct: alone,
        latestMessageId: this.latest.get(chat.id),
      }),
      deliveryId: from?.deliveryId ?? from?.messageId ?? null,
      ...(length ? { replyMode: length } : {}),
    }
  }

  /** Answers a channel chat's turn: at once, after the owner looked it over, or in Kettu alone. */
  private async answerTurn(
    bot: Bot,
    chat: BotChat,
    sessionId: string,
    origin: AskedOrigin,
    result: {
      failed: boolean
      error: string | null
      text: string
      /** Whether the agent gave nothing, rather than working without a word at the end. */
      empty: boolean
      files: readonly LocalFile[]
    },
  ): Promise<void> {
    const channel = chat.channel!
    const outside = isBotOutsideChat(chat)
    const send = this.chatSend(bot, chat, origin)
    // The thread itself shows a failure, and an answer to the owner's own work was never to leave.
    const stays = send === 'kettu_only'
    if (stays && (result.failed || isOwnersWork(origin))) return
    const length: BotChannelReplyLength = outside
      ? (bot.channels?.[channel.channelKey]?.replyLength ?? 'summary')
      : 'full'
    const target = this.targetOf(bot, chat, origin, length)
    if (result.failed) {
      // There is nothing to look over in a failure, so whoever asked hears of it either way.
      const mine = !outside || this.askedByOwner(origin)
      const text = mine ? 'bot.channel.reply.failed' : 'bot.channel.reply.failedOutside'
      const sent = await this.host.channels.sendReply(target, { body: t(text), status: 'failed' })
      if (!sent) this.logUnsent('turn status notice', target, sessionId)
      if (!mine) {
        const title = t('bot.channel.reply.failedTitle', { chat: chat.title })
        this.host.notify(bot, 'failed', title, cutText(result.error ?? '', 200), sessionId)
      }
      return
    }
    if (!result.text && send === 'auto') {
      const body = wordlessReply(result.empty)
      const sent = await this.host.channels.sendReply(target, { body, status: 'done' })
      if (!sent) this.logUnsent('turn status notice', target, sessionId)
      return
    }
    const now = this.host.now()
    const text = result.text || wordlessReply(result.empty)
    const body = channelReplyText(text, length, t('bot.channel.reply.more'))
    const draft: ReplyDraft = {
      botId: bot.id,
      replyId: makeId('reply'),
      channelKey: channel.channelKey,
      channelTitle:
        origin.kind === 'channel' ? origin.channel.title : this.titleOf(channel.channelKey),
      chatTitle: outside ? (channel.chatTitle ?? chat.title) : null,
      sendAs: this.host.channels.connectionLabel(bot.id, channel.channelKey),
      ask:
        origin.kind === 'channel'
          ? { senderLabel: origin.channel.senderLabel ?? null, text: cutText(origin.text, 2_000) }
          : null,
      body,
      state: 'waiting',
      ...(origin.kind === 'report' ? { report: true as const } : {}),
      ...(origin.at !== null ? { tookMs: Math.max(0, now - origin.at) } : {}),
    }
    if (stays || !result.text) {
      await this.noteStayed(sessionId, draft, !result.text && result.empty)
      return
    }
    const route = { sessionId, botId: bot.id, channelKey: channel.channelKey }
    if (send === 'auto') {
      const files = await this.files.read(route, result.files)
      const sent = await this.host.channels.sendReply(
        target,
        { body, status: 'done' },
        files?.message,
      )
      if (!sent) this.logUnsent('auto-reply', target, sessionId)
      await this.host.sessions.addChannelReplyEntry?.(sessionId, {
        ...draft,
        ...(files ? { files: files.shown } : {}),
        state: sent ? 'sent' : 'failed',
        by: 'auto',
        at: this.host.now(),
        ...(sent ? {} : { error: this.unsentText(channel.channelKey, bot.id) }),
      })
      return
    }
    const kept = await this.files.hold(route, result.files)
    await this.keep(
      bot,
      sessionId,
      { ...draft, ...(kept ? { files: kept.shown } : {}) },
      {
        chatId: chat.id,
        chatTitle: draft.chatTitle ?? chat.title,
        platformChatId: target.chatId,
        topicId: target.threadId ?? null,
        messageId: target.messageId ?? null,
        deliveryId: target.deliveryId ?? null,
        length,
        ...(kept ? { files: kept.held } : {}),
      },
    )
  }

  /** Answers a shared app's thread with how its work ended. */
  async answerWork(bot: Bot, work: BotRequest): Promise<void> {
    // The next message may take the work over before this answer is out.
    const request = { ...work }
    const src = request.source
    if (src.kind !== 'channel' || !src.channelKey || !src.chatId) return
    const { channelKey, chatId } = src
    const failed = request.status === 'failed'
    const attached = request.sessionId ? this.files.take(request.sessionId) : []
    const files = failed ? [] : attached
    const send = this.sendOf(bot, channelKey, src)
    if (send === 'kettu_only' && failed) return
    const length: BotChannelReplyLength = bot.channels?.[channelKey]?.replyLength ?? 'summary'
    const wordless = !failed && !request.summary?.trim()
    const empty = wordless && files.length === 0 && (await this.host.workEmpty(request))
    if (this.host.disposed()) return
    if (send === 'kettu_only' || (send === 'review_first' && wordless && files.length === 0)) {
      const sessionId = await this.host.noticeSession(bot, request)
      if (!sessionId) return
      const text = formatExternalReply(request.summary, length, empty)
      await this.noteStayed(sessionId, this.workDraft(bot, request, channelKey, text), empty)
      return
    }
    if (send === 'review_first' && !failed) {
      await this.holdWork(bot, request, { channelKey, chatId, length, files })
      return
    }
    const body = failed
      ? (outsideWorkError(request) ?? t('bot.channel.reply.failedOutside'))
      : formatExternalReply(request.summary, length, empty)
    const workSessionId = request.sessionId ?? ''
    const read = await this.files.read(
      { sessionId: workSessionId, botId: bot.id, channelKey },
      files,
    )
    const target: ChannelReplyTarget = {
      botId: bot.id,
      channelKey,
      chatId,
      threadId: src.threadId ?? null,
      ...answeredBy(src),
      replyMode: length,
    }
    const sent = await this.host.channels.sendReply(
      target,
      {
        title: request.title,
        body,
        status: failed ? 'failed' : 'done',
      },
      read?.message,
    )
    if (!sent) this.logUnsent(`auto-reply for request ${request.id}`, target, workSessionId)
    if (this.host.disposed()) return
    if (read) {
      // The thread has no chat of its own here, so the work's session keeps what went and what not.
      await this.host.sessions.addChannelReplyEntry?.(workSessionId, {
        ...this.workDraft(bot, request, channelKey, body),
        files: read.shown,
        state: sent ? 'sent' : 'failed',
        by: 'auto',
        at: this.host.now(),
        ...(sent ? {} : { error: this.unsentText(channelKey, bot.id) }),
      })
    }
    if (sent) await this.host.replied(bot, work, target)
  }

  /**
   * Keeps a shared app thread's reply for the owner in the chat the work's notice is in, with the
   * same card a group's chat waits on; it goes to the thread once they send it.
   */
  private async holdWork(
    bot: Bot,
    request: BotRequest,
    to: {
      channelKey: string
      chatId: string
      length: BotChannelReplyLength
      files: readonly LocalFile[]
    },
  ): Promise<void> {
    const { channelKey, length } = to
    const src = request.source
    const kin = (this.waiting.get(bot.id) ?? []).filter((item) => item.requestId === request.id)
    if (kin.some((item) => stillAnswers(src, item))) return
    const sessionId = await this.host.noticeSession(bot, request)
    if (!sessionId) return
    const latest = this.host.bots.get(bot.id) ?? bot
    const chat = botChatOfSession(latest, sessionId) ?? botChats(latest)[0]
    const text = request.summary?.trim() || t('bot.channel.reply.done')
    const kept = await this.files.hold(
      { sessionId: request.sessionId ?? '', botId: bot.id, channelKey },
      to.files,
    )
    const draft = {
      ...this.workDraft(
        bot,
        request,
        channelKey,
        channelReplyText(text, length, t('bot.channel.reply.more')),
      ),
      ...(kept ? { files: kept.shown } : {}),
    }
    await this.keep(latest, sessionId, draft, {
      chatId: chat?.id ?? '',
      chatTitle: draft.chatTitle,
      platformChatId: to.chatId,
      topicId: src.threadId ?? null,
      ...answeredBy(src),
      length,
      requestId: request.id,
      ...(kept ? { files: kept.held } : {}),
    })
  }

  /** The card or line of a shared app thread's reply, as it stands before anything is sent. */
  private workDraft(
    bot: Bot,
    request: BotRequest,
    channelKey: string,
    body: string,
  ): ReplyDraft & { chatTitle: string } {
    const src = request.source
    return {
      botId: bot.id,
      replyId: makeId('reply'),
      channelKey,
      channelTitle: src.channelTitle ?? channelKey,
      chatTitle: src.senderLabel?.trim() || request.title,
      sendAs: this.host.channels.connectionLabel(bot.id, channelKey),
      ask: src.asked ? { senderLabel: src.senderLabel ?? null, text: src.asked } : null,
      body,
      state: 'waiting',
      tookMs: Math.max(0, this.host.now() - request.createdAt),
    }
  }

  /**
   * Tells the owner, in the thread alone, that a reply did not go to its chat. Nothing of it may
   * reach the channel: the people there are not to learn that a reply was held.
   */
  private async noteStayed(sessionId: string, draft: ReplyDraft, empty: boolean): Promise<void> {
    await this.host.sessions.addChannelReplyEntry?.(sessionId, {
      ...draft,
      ...(empty ? { empty: true as const } : {}),
      state: 'kept',
      by: 'auto',
      at: this.host.now(),
    })
  }

  /** Shows the owner a reply on a card in `sessionId` and keeps it until they answer. */
  private async keep(
    bot: Bot,
    sessionId: string,
    draft: ReplyDraft,
    to: Omit<
      BotStoredChannelReply,
      'id' | 'sessionId' | 'entryId' | 'channelKey' | 'body' | 'createdAt'
    >,
  ): Promise<void> {
    const entryId = await this.host.sessions.addChannelReplyEntry?.(sessionId, draft)
    if (!entryId) return
    const stored: BotStoredChannelReply = {
      ...to,
      id: draft.replyId,
      sessionId,
      entryId,
      channelKey: draft.channelKey,
      body: draft.body,
      createdAt: this.host.now(),
    }
    this.waiting.set(bot.id, [...(this.waiting.get(bot.id) ?? []), stored])
    const latest = this.host.bots.get(bot.id) ?? bot
    this.host.notify(
      latest,
      'waiting',
      t('bot.channel.reply.waitingTitle', { chat: stored.chatTitle }),
      cutText(stored.body, 200),
      sessionId,
    )
    await this.host.changed(latest)
  }

  /**
   * The owner's answer to a reply kept for them: sent, as written or as they changed it, or kept
   * in Kettu. Changing it changes only what is sent, never the chat.
   */
  async answerKept(
    botId: string,
    replyId: string,
    action: 'send' | 'keep',
    text?: string,
  ): Promise<BotView> {
    await this.host.load()
    const bot = this.host.bots.get(botId)
    if (!bot) throw notFound(`Bot ${botId} not found`)
    const stored = this.waiting.get(botId)?.find((item) => item.id === replyId)
    if (!stored || this.sending.has(replyId)) {
      throw new HostError('conflict', t('bot.channel.reply.answered'))
    }
    if (action === 'keep') {
      this.remove(botId, replyId)
      await this.host.sessions.updateChannelReplyEntry?.(stored.sessionId, stored.entryId, {
        state: 'kept',
        by: 'owner',
        at: this.host.now(),
      })
      return this.host.changed(this.host.bots.get(botId) ?? bot)
    }
    this.sending.add(replyId)
    try {
      return await this.sendKept(bot, stored, text)
    } finally {
      this.sending.delete(replyId)
    }
  }

  /** Sends a reply kept for the owner with its files, as written or as they changed it. */
  private async sendKept(
    bot: Bot,
    stored: BotStoredChannelReply,
    text: string | undefined,
  ): Promise<BotView> {
    const { host } = this
    const now = host.now()
    await host.requests.recall([stored.requestId])
    const files = await this.keptFiles(bot, stored)
    const written = text?.trim().slice(0, BOT_CHANNEL_REPLY_CHARS) ?? ''
    const edited = written !== '' && written !== stored.body
    const body = edited ? written : stored.body
    const target: ChannelReplyTarget = {
      botId: bot.id,
      channelKey: stored.channelKey,
      chatId: stored.platformChatId,
      threadId: stored.topicId,
      messageId: stored.messageId,
      deliveryId: stored.deliveryId,
      replyMode: stored.length,
    }
    const message = { ready: [], unsent: 0, ...files?.message, confirm: true }
    const sent = await host.channels.sendReply(target, { body, status: 'done' }, message)
    if (!sent) {
      this.logUnsent(`owner-approved reply ${stored.id}`, target, stored.sessionId)
      const error = this.unsentText(stored.channelKey, bot.id)
      await host.sessions.updateChannelReplyEntry?.(stored.sessionId, stored.entryId, { error })
      throw new HostError('agent_unavailable', error)
    }
    this.remove(bot.id, stored.id)
    await host.sessions.updateChannelReplyEntry?.(stored.sessionId, stored.entryId, {
      state: 'sent',
      by: 'owner',
      at: now,
      error: undefined,
      ...(files ? { files: files.shown } : {}),
      ...(edited ? { body, edited: true } : {}),
    })
    const request = stored.requestId ? host.requests.get(stored.requestId) : undefined
    if (request?.botId === bot.id) {
      await host.replied(host.bots.get(bot.id) ?? bot, request, target)
    }
    return host.changed(host.bots.get(bot.id) ?? bot)
  }

  /**
   * The files to go with a kept reply. One that is gone or changed since its card was shown stops
   * the first Send, which the card then says; the next one goes without it.
   */
  private async keptFiles(bot: Bot, stored: BotStoredChannelReply): Promise<ReadFiles | null> {
    if (!stored.files) return null
    const from = stored.requestId
      ? (this.host.requests.get(stored.requestId)?.sessionId ?? '')
      : stored.sessionId
    const files = await this.files.release(
      { sessionId: from, botId: bot.id, channelKey: stored.channelKey },
      stored.files,
    )
    if (files.told) return files
    const kept = { ...stored, files: files.held }
    this.waiting.set(
      bot.id,
      (this.waiting.get(bot.id) ?? []).map((item) => (item.id === stored.id ? kept : item)),
    )
    const names = files.shown.flatMap((file) => (file.problem ? [file.name] : []))
    const error = t('bot.channel.reply.filesChanged', { names: names.join(', ') })
    await this.host.sessions.updateChannelReplyEntry?.(stored.sessionId, stored.entryId, {
      files: files.shown,
      error,
    })
    throw new HostError('conflict', error)
  }

  /** Replies an archived or detached chat kept for the owner stay in Kettu. */
  async dropChat(botId: string, sessionId: string): Promise<void> {
    this.forgetTurn(sessionId)
    const waiting = (this.waiting.get(botId) ?? []).filter((item) => item.sessionId === sessionId)
    for (const item of waiting) {
      this.remove(botId, item.id)
      await this.host.sessions.updateChannelReplyEntry?.(sessionId, item.entryId, {
        state: 'kept',
        at: this.host.now(),
      })
    }
  }

  /** Tells the owner that someone's message was not worked on, once in a while for each reason. */
  noteUnanswered(bot: Bot, message: ChannelInboundMessage, reason: string): void {
    const now = this.host.now()
    const key = `${bot.id}\n${message.channelKey}\n${reason}`
    const last = this.told.get(key)
    if (last !== undefined && now - last < UNANSWERED_TOLD_MS) return
    for (const [other, at] of this.told) if (now - at >= UNANSWERED_TOLD_MS) this.told.delete(other)
    this.told.set(key, now)
    const title = t('bot.channel.reply.unansweredTitle', { channel: message.channelTitle })
    this.host.notify(bot, 'failed', title, cutText(reason, 200))
  }

  private askedByOwner(origin: AskedOrigin): boolean {
    return (origin.kind === 'channel' ? origin.channel.role : origin.role) === 'owner'
  }

  private forgetTurn(sessionId: string): void {
    this.armed.delete(sessionId)
    this.waitNoticed.delete(sessionId)
  }

  private remove(botId: string, replyId: string): void {
    const rest = (this.waiting.get(botId) ?? []).filter((item) => item.id !== replyId)
    if (rest.length > 0) this.waiting.set(botId, rest)
    else this.waiting.delete(botId)
  }

  private titleOf(channelKey: string): string {
    const channel = this.host.channels.listChannels().find((item) => item.channelKey === channelKey)
    return channel?.pluginTitle ?? channelKey
  }

  /** Why the last reply on a channel did not go, in the user's words. */
  private unsentText(channelKey: string, botId: string): string {
    const detail = this.host.channels.lastReplyError(channelKey, botId)
    const text = t('bot.channel.reply.notSent')
    return detail ? `${text}: ${detail}` : text
  }

  private logUnsent(what: string, target: ChannelReplyTarget, sessionId: string): void {
    const { botId, channelKey, chatId } = target
    const detail = this.host.channels.lastReplyError(channelKey, botId)
    this.host.log(
      'warn',
      `Failed to deliver ${what} (bot=${botId} session=${sessionId} channel=${channelKey} chat=${chatId})${detail ? `: ${detail}` : ''}`,
    )
  }
}
