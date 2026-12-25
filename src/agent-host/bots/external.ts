// The Bots whose assistant is an account of the user's at another service. A chat of such a Bot is
// one of the account's conversations; which one is kept on the chat, and nowhere else.

import type { AgentId } from '@shared/agents'
import type { FromSession } from '@shared/thread'
import {
  botChats,
  isBotDefaultCandidate,
  isBotDefaultChat,
  slugifyBotHandle,
  DEFAULT_BOT_LIMITS,
  BOT_CHAT_TITLE_CHARS,
  BOT_NAME_CHARS,
  type Bot,
  type BotChanges,
  type BotChat,
  type BotView,
} from '@shared/bots'
import {
  conversationOfChat,
  EXTERNAL_ABILITIES,
  EXTERNAL_MAIN,
  externalAvatar,
  externalBotName,
  isExternalAgent,
  type ExternalBotChanges,
  type ExternalBotState,
  type ExternalChatJob,
  type ExternalChatRef,
  type ExternalConnectRequest,
  type ExternalConversation,
  type ExternalConversationList,
} from '@shared/external-bots'
import { cutText } from '@shared/whole-text'
import { HostError, invalidParams, notFound } from '../errors'
import type { ExternalAccount, ExternalAccounts, ExternalAccountsBots } from '../external/accounts'
import type { ExternalConnectingBots } from '../external/connecting'
import type { HeardSince } from '../external/connection'
import { externalErrorKind } from '../external/types'
import { t } from '../i18n'
import type { BotManagerDeps } from './manager-deps'
import { makeId } from './chat-text'
import { ExternalJobs, withoutAllowed, type ExternalJobsHost } from './external-jobs'

export interface ExternalBotsHost extends ExternalJobsHost {
  deps: Pick<BotManagerDeps, 'sessions' | 'log' | 'external'>
  load(): Promise<void>
  handleTaken(handle: string): boolean
  /** The sessions of the Bot's chats some client shows now. */
  shownSessions(botId: string): string[]
  add(bot: Bot): Promise<BotView>
  /** Changes a Bot, saves it and tells the clients. */
  change(botId: string, change: (bot: Bot) => Bot): Promise<BotView>
  emit(bot: Bot): Promise<BotView>
  withChat(bot: Bot, chat: BotChat): Bot
  openMain(botId: string): Promise<string>
  openChat(botId: string, chatId: string): Promise<string>
  restoreChat(botId: string, chatId: string): Promise<BotView>
}

/** Refuses to run work on an external account, which only answers as its own Bot. */
export function assertRunsWork(bot: Bot, agentId: AgentId | undefined): void {
  if (!bot.external && !(agentId && isExternalAgent(agentId))) return
  throw new HostError('conflict', t('bot.external.noWork', { name: bot.name }))
}

/** An external Bot stays its account's, on this computer, where the sign-in is. */
export function assertKeepsAccount(
  bot: Bot,
  changes: Pick<BotChanges, 'agentId' | 'syncMode'>,
): void {
  const moves = changes.agentId !== undefined && changes.agentId !== bot.agentId
  if (moves || changes.syncMode === 'replica') assertMayLeave(bot)
}

export function assertMayLeave(bot: Bot): void {
  if (!bot.external) return
  throw new HostError('conflict', t('bot.external.staysHere', { name: bot.name }))
}

export class ExternalBots implements ExternalAccountsBots, ExternalConnectingBots {
  /** The conversations as the service last named them, by Bot. */
  private readonly listed = new Map<string, ExternalConversation[]>()
  readonly jobs: ExternalJobs

  constructor(private readonly host: ExternalBotsHost) {
    this.jobs = new ExternalJobs(host, {
      state: (bot) => this.accounts.state(bot.agentId).state,
      openFor: (bot, title) => this.openFor(bot, title),
      setJob: (botId, chatId, job) => this.keep(botId, chatId, (known) => ({ ...known, job })),
      change: (botId, change) => host.change(botId, change),
      attach: (sessionId) => this.attach(sessionId),
    })
  }

  // What the accounts ask.

  conversationOf(agentId: AgentId, sessionId: string): string | null | undefined {
    const bot = this.find(agentId)
    const chat = bot && botChats(bot).find((one) => one.sessionId === sessionId)
    if (!chat) return undefined
    const conversation = conversationOfChat(bot, chat)
    if (!chat.external) this.name(bot.id, chat.id, conversation)
    return conversation
  }

  started(agentId: AgentId, sessionId: string, conversation: string): void {
    const bot = this.find(agentId)
    const chat = bot && botChats(bot).find((one) => one.sessionId === sessionId)
    if (chat) this.name(bot.id, chat.id, conversation)
  }

  wake(agentId: AgentId, id: string): void {
    const sessionId = this.host.deps.sessions.sessionOfAgent?.(agentId, id)
    if (sessionId) this.attach(sessionId)
  }

  receives(agentId: AgentId): boolean {
    const bot = this.find(agentId)
    return bot !== undefined && !bot.paused && !bot.external?.receiveOff
  }

  heard(agentId: AgentId, sessionId: string, since: HeardSince): void {
    if (!this.find(agentId)) return
    this.jobs.heard(sessionId, since).catch((error: unknown) => {
      this.host.deps.log('warn', `What came was not sent on: ${(error as Error).message}`)
    })
  }

  sentFor(sessionId: string, text: string): FromSession | null {
    return this.jobs.sentFor(sessionId, text)
  }

  onceOnly(sessionId: string): boolean {
    return this.jobs.onceOnly(sessionId)
  }

  changed(agentId: AgentId): void {
    const bot = this.find(agentId)
    if (!bot) return
    if (this.accounts.state(agentId).state === 'ready') {
      this.jobs.reachable(bot.id)
      for (const sessionId of this.host.shownSessions(bot.id)) this.attach(sessionId)
    }
    void this.host.emit(bot).catch(() => {})
  }

  // What signing in asks.

  botOf(agentId: AgentId): string | null {
    return this.find(agentId)?.id ?? null
  }

  accountOf(botId: string): AgentId | null {
    const bot = this.host.bots.get(botId)
    return bot?.external ? bot.agentId : null
  }

  async create(account: ExternalAccount, request: ExternalConnectRequest): Promise<string> {
    await this.host.load()
    const { provider, agentId } = account
    const names = [...this.host.bots.values()].map((bot) => bot.name)
    const name = cutText(request.name?.trim() || externalBotName(provider, names), BOT_NAME_CHARS)
    const now = this.host.now()
    const bot: Bot = {
      id: makeId('bot'),
      name,
      handle: this.handleFor(name, provider),
      description: '',
      avatar: externalAvatar(provider, request.color),
      agentId,
      external: { provider, ...(request.color ? { color: request.color } : {}) },
      model: null,
      effort: null,
      grants: [],
      limits: DEFAULT_BOT_LIMITS,
      paused: false,
      mainSessionId: null,
      chats: [
        {
          id: 'main',
          kind: 'main',
          sessionId: null,
          title: '',
          archived: false,
          createdAt: now,
          updatedAt: now,
          external: { id: EXTERNAL_MAIN },
        },
      ],
      createdBy: { kind: 'user', at: now },
      createdAt: now,
      updatedAt: now,
    }
    await this.host.add(bot)
    await this.open(bot.id, EXTERNAL_MAIN)
    this.accounts.receivesChanged(agentId)
    return bot.id
  }

  renewed(botId: string): void {
    const bot = this.host.bots.get(botId)
    if (bot) this.changed(bot.agentId)
  }

  // What the Bot manager asks.

  /** What clients get to know of the account; undefined for any other Bot. */
  view(bot: Bot): ExternalBotState | undefined {
    if (!bot.external) return undefined
    const { external: accounts } = this.host.deps
    if (!accounts) {
      return { state: 'signed_out', detail: null, accountName: null, syncedAt: null }
    }
    const account = accounts.get(bot.agentId)
    return {
      ...accounts.state(bot.agentId),
      accountName: account?.name ?? account?.email ?? null,
      syncedAt: accounts.syncedAt(bot.agentId),
    }
  }

  /** A client turned to the Bot, showing `sessionId`, null for a chat that is not open yet. */
  shown(bot: Bot, sessionId: string | null): void {
    if (sessionId) {
      this.attach(sessionId)
      this.accounts.refresh(bot.agentId)
      return
    }
    const chat = botChats(bot).find((one) => !one.archived)
    if (!chat || conversationOfChat(bot, chat) !== EXTERNAL_MAIN) return
    this.open(bot.id, EXTERNAL_MAIN).catch((error: unknown) => {
      this.host.deps.log('warn', `Could not open ${bot.name}: ${(error as Error).message}`)
    })
  }

  /** A chat whose first message starts a new conversation. */
  async newChat(bot: Bot): Promise<{ chatId: string; bot: BotView }> {
    const { external } = bot
    if (!external || !EXTERNAL_ABILITIES[external.provider].newConversation) {
      throw new HostError('conflict', t('bot.external.noNewChat', { name: bot.name }))
    }
    const blank = botChats(bot).find(
      (chat) => !chat.archived && !chat.sessionId && conversationOfChat(bot, chat) === null,
    )
    const chat = blank ?? this.newChatFor(null, '')
    const view = await this.host.change(bot.id, (now) => this.host.withChat(now, chat))
    return { chatId: chat.id, bot: view }
  }

  /** Opens a conversation of the account as a chat, bringing back one that was put away. */
  async open(botId: string, conversation: string): Promise<{ chatId: string; bot: BotView }> {
    await this.host.load()
    let bot = this.botWith(botId)
    if (
      conversation !== EXTERNAL_MAIN &&
      !EXTERNAL_ABILITIES[bot.external!.provider].conversations
    ) {
      throw invalidParams(t('bot.external.noNewChat', { name: bot.name }))
    }
    const chats = botChats(bot).filter((one) => one.archived || isBotDefaultCandidate(one))
    const isIt = (one: BotChat): boolean => conversationOfChat(bot, one) === conversation
    let chat = chats.find((one) => !one.archived && isIt(one))
    const away = chat?.sessionId ? undefined : chats.find((one) => one.archived && isIt(one))
    if (away) {
      await this.host.restoreChat(botId, away.id)
      chat = away
    } else if (!chat) {
      const title = this.listed.get(botId)?.find((one) => one.id === conversation)?.title ?? ''
      chat = this.newChatFor(conversation, title)
    }
    const { id } = chat
    await this.host.change(botId, (now) => {
      const known = botChats(now).find((one) => one.id === id) ?? chat
      return known.external && known.sessionId
        ? now
        : this.host.withChat(now, { ...known, external: { ...known.external, id: conversation } })
    })
    bot = this.botWith(botId)
    if (isBotDefaultChat(bot, { id })) await this.host.openMain(botId)
    else await this.host.openChat(botId, id)
    // It names its conversation only now that the chat knows its session.
    this.accounts.refresh(bot.agentId)
    return { chatId: id, bot: await this.host.emit(this.botWith(botId)) }
  }

  async conversations(botId: string): Promise<ExternalConversationList> {
    await this.host.load()
    const { agentId } = this.botWith(botId)
    let found: ExternalConversation[]
    try {
      found = await this.accounts.conversations(agentId)
    } catch (error) {
      if (externalErrorKind(error) === null) throw error
      throw new HostError('unavailable', (error as Error).message)
    }
    this.listed.set(botId, found)
    const bot = this.botWith(botId)
    const open = new Map<string, BotChat>()
    for (const chat of botChats(bot)) {
      const conversation = conversationOfChat(bot, chat)
      if (conversation !== null && !chat.archived) open.set(conversation, chat)
    }
    await this.retitle(botId, found, open)
    return {
      conversations: found.map((one) => ({ ...one, chatId: open.get(one.id)?.id ?? null })),
    }
  }

  async update(changes: ExternalBotChanges): Promise<BotView> {
    await this.host.load()
    const { botId, receive, color, revokeHandoff } = changes
    const { agentId } = this.botWith(botId)
    const view = await this.host.change(botId, (bot) => {
      const external = { ...bot.external! }
      const next: Bot = { ...bot, external, updatedAt: this.host.now() }
      if (revokeHandoff !== undefined) return withoutAllowed(next, revokeHandoff)
      if (receive === false) external.receiveOff = true
      else if (receive) delete external.receiveOff
      if (color !== undefined) {
        if (color === null) delete external.color
        else external.color = color
        next.avatar = externalAvatar(external.provider, color ?? undefined)
      }
      return next
    })
    if (receive !== undefined) this.accounts.receivesChanged(agentId)
    return view
  }

  async retry(botId: string): Promise<void> {
    await this.host.load()
    await this.accounts.retry(this.botWith(botId).agentId)
  }

  /** The Bot was paused or goes on, which also stops or starts what arrives by itself. */
  pausedChanged(bot: Bot): void {
    if (bot.external) this.host.deps.external?.receivesChanged(bot.agentId)
  }

  /** The Bot is gone: its sign-in and the copies of its conversations go too. */
  async removed(bot: Bot): Promise<void> {
    this.listed.delete(bot.id)
    await this.jobs.forget(bot.id)
    if (bot.external) await this.host.deps.external?.remove(bot.agentId)
  }

  /** Titles the service gave since, for chats the user named no other. */
  private async retitle(
    botId: string,
    found: readonly ExternalConversation[],
    open: ReadonlyMap<string, BotChat>,
  ): Promise<void> {
    const titles = new Map<string, string>()
    for (const { id, title } of found) {
      const chat = open.get(id)
      const next = cutText(title.trim(), BOT_CHAT_TITLE_CHARS)
      if (chat && next && !chat.titleManuallySet && chat.title !== next) titles.set(chat.id, next)
    }
    if (titles.size === 0) return
    await this.host.change(botId, (bot) =>
      botChats(bot).reduce((next, chat) => {
        const title = titles.get(chat.id)
        return title ? this.host.withChat(next, { ...chat, title }) : next
      }, bot),
    )
  }

  private newChatFor(conversation: string | null, title: string): BotChat {
    const now = this.host.now()
    return {
      id: makeId('chat'),
      kind: 'user',
      sessionId: null,
      title: cutText(title.trim(), BOT_CHAT_TITLE_CHARS),
      archived: false,
      createdAt: now,
      updatedAt: now,
      external: { id: conversation },
    }
  }

  /** The session a job goes to: the main conversation's, or that of a new one named `title`. */
  private async openFor(bot: Bot, title: string | null): Promise<string> {
    if (title !== null) {
      const chat = this.newChatFor(null, title)
      await this.host.change(bot.id, (now) => this.host.withChat(now, chat))
      return this.host.openChat(bot.id, chat.id)
    }
    const { chatId } = await this.open(bot.id, EXTERNAL_MAIN)
    const chat = botChats(this.botWith(bot.id)).find((one) => one.id === chatId)
    if (!chat?.sessionId) throw new HostError('unavailable', `${bot.name} has no open conversation`)
    return chat.sessionId
  }

  /** Keeps on the chat which conversation it is. */
  private name(botId: string, chatId: string, id: string | null): void {
    this.keep(botId, chatId, (known) => ({ ...known, id })).catch((error: unknown) => {
      this.host.deps.log('warn', `A conversation was not kept: ${(error as Error).message}`)
    })
  }

  private async keep(
    botId: string,
    chatId: string,
    change: (known: ExternalChatRef) => { id: string | null; job?: ExternalChatJob | null },
  ): Promise<void> {
    await this.host.change(botId, (bot) => {
      const chat = botChats(bot).find((one) => one.id === chatId)
      if (!chat) return bot
      const { id, job } = change(chat.external ?? { id: conversationOfChat(bot, chat) })
      return this.host.withChat(bot, { ...chat, external: { id, ...(job ? { job } : {}) } })
    })
  }

  private attach(sessionId: string): void {
    this.host.deps.sessions.attach?.(sessionId).catch((error: unknown) => {
      this.host.deps.log('warn', `Could not open a conversation: ${(error as Error).message}`)
    })
  }

  private get accounts(): ExternalAccounts {
    const { external } = this.host.deps
    if (!external) throw new HostError('unavailable', 'External accounts are not available here')
    return external
  }

  private find(agentId: AgentId): Bot | undefined {
    return [...this.host.bots.values()].find((bot) => bot.external && bot.agentId === agentId)
  }

  private botWith(botId: string): Bot {
    const bot = this.host.bots.get(botId)
    if (!bot?.external) throw notFound(`Bot ${botId} not found`)
    return bot
  }

  private handleFor(name: string, provider: string): string {
    const slug = slugifyBotHandle(name)
    const base = slug === 'bot' ? provider : slug
    for (let n = 1; ; n++) {
      const handle = n === 1 ? base : `${base.slice(0, 28)}-${n}`
      if (!this.host.handleTaken(handle)) return handle
    }
  }
}
