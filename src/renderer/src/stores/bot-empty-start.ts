// Empty Bot chat start-override cache helpers (agent, model, effort, serviceTier, mode)
// preserved alongside blank chat drafts until the first message sends or the chat closes.

import { botChats, type BotChatStart, type BotView } from '@shared/bots'
import { botHasMoreChats } from '@shared/bot-paging'

/** Manual initial-session overrides for an empty Bot chat before its first message sends. */
export interface BotEmptyComposerStart {
  agentId: BotView['agentId']
  model: string | null
  effort: string | null
  serviceTier: string | null
  mode: string | null
}

/** Cache key for an empty Bot chat's start overrides, matching `BotEmptyComposer`'s `chatKey`. */
export function botEmptyStartKey(botId: string, chatId: string): string {
  return `${botId}:${chatId}`
}

/** Whether `start` matches the Bot's current defaults with no manual override. */
export function isDefaultBotEmptyStart(
  bot: Pick<BotView, 'agentId' | 'model' | 'effort'>,
  start: BotEmptyComposerStart,
): boolean {
  return (
    start.agentId === bot.agentId &&
    start.model === bot.model &&
    start.effort === bot.effort &&
    start.serviceTier === null &&
    start.mode === null
  )
}

/** Resolves effective start overrides for an empty chat, falling back to Bot defaults. */
export function resolveBotEmptyStart(
  bot: Pick<BotView, 'agentId' | 'model' | 'effort'>,
  saved: BotEmptyComposerStart | null | undefined,
): BotEmptyComposerStart {
  return saved
    ? { ...saved, serviceTier: saved.serviceTier ?? null }
    : {
        agentId: bot.agentId,
        model: bot.model,
        effort: bot.effort,
        serviceTier: null,
        mode: null,
      }
}

/** Builds the optional `BotChatStart` override payload when any start setting differs from Bot defaults. */
export function botChatStartOverride(
  bot: Pick<BotView, 'agentId' | 'model' | 'effort'>,
  start: BotEmptyComposerStart,
): BotChatStart | undefined {
  if (isDefaultBotEmptyStart(bot, start)) return undefined
  return {
    agentId: start.agentId,
    model: start.model,
    effort: start.effort,
    ...(start.serviceTier !== null ? { serviceTier: start.serviceTier } : {}),
    ...(start.mode !== null ? { mode: start.mode } : {}),
  }
}

/** Prunes cached start overrides for chats that have started, been archived, or been deleted. */
export function pruneBotEmptyStarts(
  emptyStart: Record<string, BotEmptyComposerStart>,
  bot: BotView,
): { emptyStart: Record<string, BotEmptyComposerStart>; changed: boolean } {
  const prefix = `${bot.id}:`
  const chats = botChats(bot)
  const keepKeys = new Set<string>()
  for (const chat of chats) {
    if (chat.sessionId === null && !chat.archived) keepKeys.add(botEmptyStartKey(bot.id, chat.id))
  }
  if (botHasMoreChats(bot, 'open')) {
    // A chat the view leaves out may still wait for its first message.
    const known = new Set([...chats.map((chat) => chat.id), ...(bot.chatPage?.removed ?? [])])
    for (const key of Object.keys(emptyStart)) {
      if (key.startsWith(prefix) && !known.has(key.slice(prefix.length))) keepKeys.add(key)
    }
  }
  let changed = false
  const next: Record<string, BotEmptyComposerStart> = {}
  for (const [key, value] of Object.entries(emptyStart)) {
    if (key.startsWith(prefix) && !keepKeys.has(key)) {
      changed = true
      continue
    }
    next[key] = value
  }
  return changed ? { emptyStart: next, changed: true } : { emptyStart, changed: false }
}

/** Drops all cached empty-chat start overrides belonging to `botId`. */
export function dropBotEmptyStarts(
  emptyStart: Record<string, BotEmptyComposerStart>,
  botId: string,
): { emptyStart: Record<string, BotEmptyComposerStart>; changed: boolean } {
  const prefix = `${botId}:`
  let changed = false
  const next: Record<string, BotEmptyComposerStart> = {}
  for (const [key, value] of Object.entries(emptyStart)) {
    if (key.startsWith(prefix)) {
      changed = true
      continue
    }
    next[key] = value
  }
  return changed ? { emptyStart: next, changed: true } : { emptyStart, changed: false }
}
