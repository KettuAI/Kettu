// Shared historical source resolution and work-record search matching for Bot requests.

import type { SessionSummary } from './agent-host'
import {
  botChatOfSession,
  botRequestSourceChat,
  type BotChat,
  type BotRequest,
  type BotView,
} from './bots'

export type BotRequestSourceMessageKey =
  | 'chats.main'
  | 'chats.untitled'
  | 'tasks.from.handoff'
  | 'tasks.from.handoffAny'
  | 'tasks.from.handoffSession'
  | 'tasks.from.routine'
  | 'tasks.from.routineNamed'
  | 'tasks.from.mention'
  | 'record.sources.channel'
  | 'record.sources.routine'
  | 'record.sources.webhook'
  | 'sourceShort.channel'
  | 'sourceShort.webhook'

export type BotRequestSourceTranslator = (
  key: BotRequestSourceMessageKey,
  params?: Record<string, string>,
) => string

export interface BotRequestSourceLookup {
  bot?: Pick<BotView, 'chats' | 'mainSessionId' | 'defaultChatId' | 'createdAt'>
  botsById?: Readonly<Record<string, BotView | undefined>>
  sessionsById?: Readonly<Record<string, Pick<SessionSummary, 'id' | 'title' | 'bot'> | undefined>>
  routinesById?: Readonly<Record<string, { name?: string | null } | undefined>>
  requestsById?: Readonly<Record<string, Pick<BotRequest, 'botId' | 'sessionId'> | undefined>>
}

export interface ResolvedBotRequestSource {
  kind: 'channel' | 'routine' | 'webhook' | 'handoff' | 'mention' | 'chat'
  /** Originating Bot chat for chat-dispatched requests (archived chats included). */
  chat: BotChat | null
  /** Handing-off Bot when `kind === 'handoff'` and the caller belongs to a known Bot. */
  fromBot: BotView | null
  /** Resolved source display name (chat title, Bot name, session title, channel/routine/webhook name). */
  name: string | null
  /** Localized display label shared by work record rows, task details, and search. */
  label: string
  /** Unique non-empty source terms matched by work record search. */
  searchTerms: string[]
}

function uniqueTerms(values: ReadonlyArray<string | null | undefined>): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of values) {
    const trimmed = raw?.trim()
    if (!trimmed) continue
    const key = trimmed.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(trimmed)
  }
  return out
}

function resolveHandoffBot(
  sessionId: string | undefined,
  lookup: BotRequestSourceLookup | undefined,
): BotView | null {
  if (!sessionId || !lookup?.botsById) return null
  const fromSessionBotId = lookup.sessionsById?.[sessionId]?.bot?.botId
  if (fromSessionBotId && lookup.botsById[fromSessionBotId]) {
    return lookup.botsById[fromSessionBotId] ?? null
  }
  for (const candidate of Object.values(lookup.botsById)) {
    if (candidate && botChatOfSession(candidate, sessionId) !== null) {
      return candidate
    }
  }
  if (lookup.requestsById) {
    for (const req of Object.values(lookup.requestsById)) {
      if (req?.sessionId === sessionId && lookup.botsById[req.botId]) {
        return lookup.botsById[req.botId] ?? null
      }
    }
  }
  return null
}

/**
 * Resolves a request's historical origin name, display label, and searchable terms in one place so
 * the work record list, task detail "From" row, and work record search stay strictly consistent.
 */
export function resolveBotRequestSource(
  request: Pick<BotRequest, 'source'>,
  lookup?: BotRequestSourceLookup,
  options?: { translate?: BotRequestSourceTranslator; variant?: 'record' | 'detail' },
): ResolvedBotRequestSource {
  const translate = options?.translate
  const variant = options?.variant ?? 'record'
  const source = request.source

  if (source.kind === 'channel') {
    const channelTitle = source.channelTitle?.trim() || null
    const senderLabel = source.senderLabel?.trim() || null
    const joined = [channelTitle, senderLabel].filter(Boolean).join(' · ') || null
    const fallback = translate
      ? variant === 'detail'
        ? translate('sourceShort.channel')
        : translate('record.sources.channel')
      : ''
    const label = joined ?? fallback
    return {
      kind: 'channel',
      chat: null,
      fromBot: null,
      name: joined,
      label,
      searchTerms: uniqueTerms([channelTitle, senderLabel, joined, label]),
    }
  }

  if (source.kind === 'handoff') {
    const fromBot = resolveHandoffBot(source.sessionId, lookup)
    const sessionTitle = source.sessionId
      ? lookup?.sessionsById?.[source.sessionId]?.title?.trim() || null
      : null
    const senderLabel = source.senderLabel?.trim() || null
    const senderTitle = senderLabel || (!fromBot ? sessionTitle : null)
    const name = fromBot ? fromBot.name : senderTitle
    const label = fromBot
      ? translate
        ? translate('tasks.from.handoff', { name: fromBot.name })
        : fromBot.name
      : senderTitle
        ? translate
          ? translate('tasks.from.handoffSession', { title: senderTitle })
          : senderTitle
        : translate
          ? translate('tasks.from.handoffAny')
          : ''
    return {
      kind: 'handoff',
      chat: null,
      fromBot,
      name,
      label,
      searchTerms: uniqueTerms([fromBot?.name, senderLabel, senderTitle, label]),
    }
  }

  if (source.kind === 'routine') {
    const liveName = source.routineId
      ? lookup?.routinesById?.[source.routineId]?.name?.trim() || null
      : null
    const senderName = source.senderLabel?.trim() || null
    const name = liveName ?? senderName
    const label = name
      ? translate
        ? translate('tasks.from.routineNamed', { name })
        : name
      : translate
        ? variant === 'detail'
          ? translate('tasks.from.routine')
          : translate('record.sources.routine')
        : ''
    return {
      kind: 'routine',
      chat: null,
      fromBot: null,
      name,
      label,
      searchTerms: uniqueTerms([
        liveName,
        senderName,
        label,
        translate ? translate('record.sources.routine') : null,
      ]),
    }
  }

  if (source.kind === 'webhook') {
    const name = source.senderLabel?.trim() || null
    const shortLabel = translate ? translate('sourceShort.webhook') : 'Webhook'
    const recordLabel = translate ? translate('record.sources.webhook') : 'Webhook'
    const label = name ? `${shortLabel} · ${name}` : variant === 'detail' ? shortLabel : recordLabel
    return {
      kind: 'webhook',
      chat: null,
      fromBot: null,
      name,
      label,
      searchTerms: uniqueTerms([name, label, shortLabel, recordLabel]),
    }
  }

  if (source.kind === 'mention') {
    const sessionTitle = source.sessionId
      ? lookup?.sessionsById?.[source.sessionId]?.title?.trim() || null
      : null
    const senderLabel = source.senderLabel?.trim() || null
    const name = senderLabel || sessionTitle
    const mentionLabel = translate ? translate('tasks.from.mention') : ''
    const label = name ? (mentionLabel ? `${mentionLabel} · ${name}` : name) : mentionLabel
    return {
      kind: 'mention',
      chat: null,
      fromBot: null,
      name,
      label,
      searchTerms: uniqueTerms([senderLabel, sessionTitle, label, mentionLabel]),
    }
  }

  const chat = lookup?.bot ? botRequestSourceChat(lookup.bot, request) : null
  const sessionTitle = source.sessionId
    ? lookup?.sessionsById?.[source.sessionId]?.title?.trim() || null
    : null
  const chatTitle = chat?.title.trim() || null
  const fallbackLabel = chat
    ? chat.kind === 'main'
      ? translate
        ? translate('chats.main')
        : ''
      : translate
        ? translate('chats.untitled')
        : ''
    : sessionTitle || (translate ? translate('chats.main') : '')
  const label = chatTitle ?? fallbackLabel
  const name = chatTitle ?? (fallbackLabel || null)
  return {
    kind: 'chat',
    chat,
    fromBot: null,
    name,
    label,
    searchTerms: uniqueTerms([chatTitle, !chat ? sessionTitle : null, label]),
  }
}

/**
 * Checks whether a Bot work record matches a free-text search query across job title, project
 * name, raw source metadata, and resolved source labels (chat name, handing-off Bot, session).
 */
export function matchesBotWorkRecordQuery(
  request: Pick<BotRequest, 'title' | 'projectName' | 'source'>,
  query: string,
  lookup?: BotRequestSourceLookup,
  options?: { translate?: BotRequestSourceTranslator },
): boolean {
  const words = query.trim().toLowerCase()
  if (!words) return true
  const resolvedSource = resolveBotRequestSource(request, lookup, {
    translate: options?.translate,
    variant: 'record',
  })
  const text = [
    request.title,
    request.projectName,
    request.source.channelTitle,
    request.source.senderLabel,
    ...resolvedSource.searchTerms,
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
  return text.includes(words)
}
