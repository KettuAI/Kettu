// Loads what a Bot's view leaves out: older chats, requests, webhook calls and groups a page at a
// time as their lists scroll, and a single chat or request when something on screen names it.

import { useCallback, useEffect, useMemo, useState } from 'react'
import type { SessionSummary } from '@shared/agent-host'
import {
  addBotChats,
  botHasMoreChats,
  type BotKeptWork,
  type BotPageCursor,
} from '@shared/bot-paging'
import {
  botChatOfSession,
  type BotChannelGroupView,
  type BotChat,
  type BotRequest,
  type BotView,
  type BotWebhookDelivery,
} from '@shared/bots'
import { findBotWorkRequest } from '@renderer/lib/bot-ui-state'
import { botHost, hostAt } from '@renderer/lib/host'
import { useBotsStore } from './bots'
import { useSessionsStore } from './sessions'

type ChatList = 'open' | 'archived'
type ChatName = { chatId: string } | { sessionId: string }
type RequestName = { requestId: string } | { sessionId: string }

const homeOf = (botId: string): string | null =>
  useBotsStore.getState().homes[botId] ?? botHost(botId)

const hostKeyOf = (botId: string): string => homeOf(botId) ?? ''

const running = new Map<string, Promise<void>>()

/** The Bot a session of this window belongs to. */
export const botIdOfSession = (sessionId: string): string | undefined =>
  useSessionsStore.getState().byId[sessionId]?.bot?.botId

/** Runs `load` unless the same is on its way already. */
function once(key: string, load: () => Promise<void>): Promise<void> {
  const known = running.get(key)
  if (known) return known
  const task = load().finally(() => {
    if (running.get(key) === task) running.delete(key)
  })
  running.set(key, task)
  return task
}

/** What was asked for by name under each host's current list generation; cleared on sync or bot removal. */
const askedByHost = new Map<string, { seq: number; byBot: Map<string, Set<string>> }>()

useBotsStore.subscribe((state, prev) => {
  if (askedByHost.size === 0) return
  if (state.listSeq !== prev.listSeq) {
    for (const [hostKey, entry] of askedByHost) {
      if ((state.listSeq[hostKey] ?? 0) !== entry.seq) askedByHost.delete(hostKey)
    }
  }
  if (state.byId !== prev.byId) {
    for (const [hostKey, entry] of askedByHost) {
      for (const botId of entry.byBot.keys()) {
        if (!(botId in state.byId)) entry.byBot.delete(botId)
      }
      if (entry.byBot.size === 0) askedByHost.delete(hostKey)
    }
  }
})

function onceAList(
  botId: string,
  key: string,
  load: (isCurrent: () => boolean) => Promise<void>,
): Promise<void> {
  const hostKey = hostKeyOf(botId)
  const seq = useBotsStore.getState().listSeq[hostKey] ?? 0
  const isCurrent = (): boolean => {
    const state = useBotsStore.getState()
    return (
      botId in state.byId && hostKeyOf(botId) === hostKey && (state.listSeq[hostKey] ?? 0) === seq
    )
  }
  let hostEntry = askedByHost.get(hostKey)
  if (hostEntry && hostEntry.seq !== seq) {
    askedByHost.delete(hostKey)
    hostEntry = undefined
  }
  if (hostEntry?.byBot.get(botId)?.has(key)) return Promise.resolve()

  return once(`${key}\n${hostKey}\n${seq}`, async () => {
    await load(isCurrent)
    if (!isCurrent()) return
    let bucket = askedByHost.get(hostKey)
    if (!bucket || bucket.seq !== seq) {
      bucket = { seq, byBot: new Map() }
      askedByHost.set(hostKey, bucket)
    }
    let botKeys = bucket.byBot.get(botId)
    if (!botKeys) {
      botKeys = new Set()
      bucket.byBot.set(botId, botKeys)
    }
    botKeys.add(key)
  })
}

function changeBot(botId: string, change: (bot: BotView) => BotView): void {
  useBotsStore.setState((state) => {
    const bot = state.byId[botId]
    return bot ? { byId: { ...state.byId, [botId]: change(bot) } } : state
  })
}

/** Loads the next older page of a Bot's open or archived chats. */
export function loadOlderBotChats(botId: string, list: ChatList): Promise<void> {
  return once(`${list}\n${botId}`, async () => {
    const from = useBotsStore.getState().byId[botId]?.chatPage?.[list].before
    if (!from) return
    const result = await hostAt(homeOf(botId), 'bots.chats', {
      botId,
      archived: list === 'archived',
      before: from,
    })
    changeBot(botId, (bot) => {
      const removed = bot.chatPage?.removed
      if (!removed || removed.length === 0) return addBotChats(bot, result, { list, from })
      const gone = new Set(removed)
      const chats = result.chats.filter((chat) => !gone.has(chat.id))
      return addBotChats(bot, { ...result, chats }, { list, from })
    })
  })
}

/** Loads every chat of a list, for what acts on all of them. */
export async function loadAllBotChats(botId: string, list: ChatList): Promise<void> {
  while (botHasMoreChats(useBotsStore.getState().byId[botId], list)) {
    await loadOlderBotChats(botId, list)
  }
}

/**
 * Loads one chat the Bot's view may have left out. One named by its id is asked for even when it
 * is here, and dropped when the Bot has it no more.
 */
export function ensureBotChat(botId: string, name: ChatName): Promise<void> {
  const known = useBotsStore.getState().byId[botId]
  if (!known || !botHasMoreChats(known)) return Promise.resolve()
  if ('sessionId' in name && botChatOfSession(known, name.sessionId)) return Promise.resolve()
  const key =
    'chatId' in name
      ? `chat\n${botId}\nid\n${name.chatId}`
      : `chat\n${botId}\nsession\n${name.sessionId}`
  return onceAList(botId, key, async (isCurrent) => {
    const result = await hostAt(homeOf(botId), 'bots.chats', { botId, ...name })
    if (!isCurrent()) return
    changeBot(botId, (bot) => {
      if (result.chats.length > 0) return addBotChats(bot, result)
      if (!('chatId' in name) || !bot.chats?.some((chat) => chat.id === name.chatId)) return bot
      return { ...bot, chats: bot.chats.filter((chat) => chat.id !== name.chatId) }
    })
  })
}

/** The chat a session is, loaded first when the Bot's view left it out; null until then. */
export function useBotChatOfSession(
  bot: BotView | null | undefined,
  sessionId: string | null | undefined,
): BotChat | null {
  const chat = useMemo(
    () => (bot && sessionId ? botChatOfSession(bot, sessionId) : null),
    [bot, sessionId],
  )
  const missingOf = !chat && bot && botHasMoreChats(bot) ? bot.id : null
  const seq = useBotsStore((s) => (missingOf ? (s.listSeq[s.homes[missingOf] ?? ''] ?? 0) : 0))
  useEffect(() => {
    if (missingOf && sessionId) void ensureBotChat(missingOf, { sessionId }).catch(() => {})
  }, [missingOf, sessionId, seq])
  return chat
}

/** The Bot a session is a chat with, as the session says or else as the chats here do. */
export function useBotOfChatSession(sessionId: string): BotView | undefined {
  const botId = useSessionsStore((s) => {
    const summary = s.byId[sessionId]
    return summary?.origin === 'bot_main' ? summary.bot?.botId : undefined
  })
  return useBotsStore((s) =>
    botId
      ? s.byId[botId]
      : Object.values(s.byId).find((bot) => botChatOfSession(bot, sessionId) !== null),
  )
}

/** Keeps the chat a Bot's page shows as its host has it, however old it is. */
export function useShownBotChatLoaded(botId: string, chatId: string | null): void {
  const seq = useBotsStore((s) => s.listSeq[s.homes[botId] ?? ''] ?? 0)
  const more = useBotsStore((s) => botHasMoreChats(s.byId[botId], 'open'))
  useEffect(() => {
    if (chatId && more) void ensureBotChat(botId, { chatId }).catch(() => {})
  }, [botId, chatId, more, seq])
}

/** Loads the next older page of a Bot's requests. */
export function loadOlderBotRequests(botId: string): Promise<void> {
  return once(`requests\n${botId}`, async () => {
    const from = useBotsStore.getState().olderRequests[botId]
    if (!from) return
    const result = await hostAt(homeOf(botId), 'bots.requests', { botId, before: from })
    useBotsStore
      .getState()
      .receiveOlderRequests(botId, result.requests, { from, before: result.before })
  })
}

/** Loads the requests of an id or a work session, when this window may not have them. */
export function ensureBotRequest(botId: string, name: RequestName): Promise<void> {
  if (!useBotsStore.getState().olderRequests[botId]) return Promise.resolve()
  const key =
    'requestId' in name
      ? `request\n${botId}\nid\n${name.requestId}`
      : `request\n${botId}\nsession\n${name.sessionId}`
  return onceAList(botId, key, async (isCurrent) => {
    const { requests } = await hostAt(homeOf(botId), 'bots.requests', { botId, ...name })
    if (!isCurrent()) return
    if (requests.length > 0) useBotsStore.getState().receiveOlderRequests(botId, requests)
  })
}

/** A request by its id, loaded first when it is an older one; undefined until then. */
export function useBotRequest(
  botId: string | null | undefined,
  requestId: string | null | undefined,
): BotRequest | undefined {
  const request = useBotsStore((s) => (requestId ? s.requestsById[requestId] : undefined))
  const missing = !request && Boolean(requestId)
  const older = useBotsStore((s) => missing && Boolean(botId && s.olderRequests[botId]))
  const seq = useBotsStore((s) => (older && botId ? (s.listSeq[s.homes[botId] ?? ''] ?? 0) : 0))
  useEffect(() => {
    if (older && botId && requestId) void ensureBotRequest(botId, { requestId }).catch(() => {})
  }, [older, botId, requestId, seq])
  return request
}

/** The request a work session ran for, loaded first when it is an older one. */
export function useBotWorkRequest(
  summary: Pick<SessionSummary, 'id' | 'bot'> | null | undefined,
): BotRequest | undefined {
  const request = useBotsStore((s) =>
    summary ? findBotWorkRequest(s.requestsById, summary) : undefined,
  )
  const botId = summary?.bot?.botId
  const sessionId = summary?.id
  const older = useBotsStore((s) => !request && Boolean(botId && s.olderRequests[botId]))
  const seq = useBotsStore((s) => (older && botId ? (s.listSeq[s.homes[botId] ?? ''] ?? 0) : 0))
  useEffect(() => {
    if (older && botId && sessionId) void ensureBotRequest(botId, { sessionId }).catch(() => {})
  }, [older, botId, sessionId, seq])
  return request
}

/** The project sessions that stay when a Bot is deleted; null from a host that does not say. */
export async function readBotKeptWork(botId: string): Promise<BotKeptWork | null> {
  if (!useBotsStore.getState().byId[botId]?.chatPage) return null
  return hostAt(homeOf(botId), 'bots.keptWork', { botId })
}

interface OlderItems<T> {
  items: readonly T[]
  /** Loads the next page; null once there is none. */
  load: (() => Promise<void>) | null
  drop: (id: string) => void
}

interface PageState<T> {
  owner: string
  items: readonly T[]
  /** Undefined before the first page. */
  before: BotPageCursor | null | undefined
}

/**
 * A list only its own page reads: `latest` from the view, then the pages behind it. With `grows`,
 * what newer entries push out of the view stays.
 */
function useOlderItems<T>(
  owner: string,
  latest: readonly T[],
  idOf: (item: T) => string,
  read: ((before: BotPageCursor | null) => Promise<PageOf<T>>) | null,
  grows = false,
): OlderItems<T> {
  const [state, setState] = useState<PageState<T>>({ owner, items: [], before: undefined })
  const { items, before } =
    state.owner === owner ? state : { items: [] as readonly T[], before: undefined }
  const [seen, setSeen] = useState({ owner, latest })
  if (seen.owner !== owner || seen.latest !== latest) {
    setSeen({ owner, latest })
    if (grows && seen.owner === owner) {
      const here = new Set([...latest, ...items].map(idOf))
      const pushedOut = seen.latest.filter((item) => !here.has(idOf(item)))
      if (pushedOut.length > 0) setState({ owner, items: [...pushedOut, ...items], before })
    }
  }
  const merged = useMemo(() => {
    const shown = new Set(latest.map(idOf))
    return [...latest, ...items.filter((item) => !shown.has(idOf(item)))]
  }, [latest, items, idOf])
  const load = useCallback(async () => {
    const page = await read?.(before ?? null)
    if (!page) return
    setState((now) => {
      const held = now.owner === owner ? now.items : []
      const known = new Set(held.map(idOf))
      return {
        owner,
        items: [...held, ...page.items.filter((item) => !known.has(idOf(item)))],
        before: page.before,
      }
    })
  }, [owner, before, read, idOf])
  const drop = useCallback(
    (id: string) =>
      setState((now) => ({ ...now, items: now.items.filter((item) => idOf(item) !== id) })),
    [idOf],
  )
  return { items: merged, load: read && before !== null ? load : null, drop }
}

interface PageOf<T> {
  items: readonly T[]
  before: BotPageCursor | null
}

const callId = (call: BotWebhookDelivery): string => call.id
const groupId = (group: BotChannelGroupView): string => group.chatId

/** Every call of a webhook entry, the newest first, older ones loaded as `load` runs. */
export function useBotWebhookCalls(
  bot: BotView,
  webhookId: string,
): OlderItems<BotWebhookDelivery> {
  const latest = useMemo(
    () => (bot.webhookDeliveries ?? []).filter((call) => call.webhookId === webhookId),
    [bot.webhookDeliveries, webhookId],
  )
  const read = useCallback(
    async (before: BotPageCursor | null): Promise<PageOf<BotWebhookDelivery>> => {
      const page = await hostAt(homeOf(bot.id), 'bots.webhookCalls', {
        botId: bot.id,
        webhookId,
        before,
      })
      useBotsStore.getState().receiveOlderRequests(bot.id, page.requests)
      return { items: page.calls, before: page.before }
    },
    [bot.id, webhookId],
  )
  return useOlderItems(`${bot.id}\n${webhookId}`, latest, callId, bot.chatPage ? read : null, true)
}

/** Every group of a Bot's own bot on a channel, older ones and their chats loaded by `load`. */
export function useBotChannelGroups(
  bot: BotView,
  channelKey: string,
  latest: readonly BotChannelGroupView[],
): OlderItems<BotChannelGroupView> {
  const read = useCallback(
    async (before: BotPageCursor | null): Promise<PageOf<BotChannelGroupView>> => {
      const page = await hostAt(homeOf(bot.id), 'bots.channelGroups', {
        botId: bot.id,
        channelKey,
        before,
      })
      changeBot(bot.id, (now) => addBotChats(now, page))
      return { items: page.groups, before: page.before }
    },
    [bot.id, channelKey],
  )
  return useOlderItems(`${bot.id}\n${channelKey}`, latest, groupId, bot.chatPage ? read : null)
}
