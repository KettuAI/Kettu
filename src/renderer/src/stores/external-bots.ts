// What the window asks a host about Bots that stand for an account at another service.

import { useEffect } from 'react'
import { create } from 'zustand'
import type { ExternalBotChanges, ExternalConversationList } from '@shared/external-bots'
import { botHost, hostAt } from '@renderer/lib/host'
import { useBotsStore } from '@renderer/stores/bots'

export type ListedConversation = ExternalConversationList['conversations'][number]

interface ExternalBots {
  /** The conversations of an account as last heard, by Bot. */
  conversations: Record<string, readonly ListedConversation[] | undefined>
}

const useExternalBotsStore = create<ExternalBots>(() => ({ conversations: {} }))

const NONE: readonly ListedConversation[] = []

const homeOf = (botId: string): string | null =>
  useBotsStore.getState().homes[botId] ?? botHost(botId)

export async function loadExternalConversations(botId: string): Promise<void> {
  const { conversations } = await hostAt(homeOf(botId), 'bots.externalConversations', { botId })
  useExternalBotsStore.setState((s) => ({
    conversations: { ...s.conversations, [botId]: conversations },
  }))
}

/** The account's conversations; asked for again whenever `fresh` changes. */
export function useExternalConversations(
  botId: string,
  fresh: unknown,
): readonly ListedConversation[] {
  useEffect(() => {
    // An account that does not answer says so on the Bot's page, and the last list stays.
    void loadExternalConversations(botId).catch(() => undefined)
  }, [botId, fresh])
  return useExternalBotsStore((s) => s.conversations[botId]) ?? NONE
}

export async function openExternalConversation(
  botId: string,
  conversation: string,
): Promise<string> {
  const home = homeOf(botId)
  const { bot, chatId } = await hostAt(home, 'bots.externalOpen', { botId, conversation })
  const bots = useBotsStore.getState()
  bots.receiveBot(bot, home)
  bots.showChat(botId, chatId)
  return chatId
}

export async function updateExternalBot(changes: ExternalBotChanges): Promise<void> {
  const home = homeOf(changes.botId)
  useBotsStore.getState().receiveBot(await hostAt(home, 'bots.externalUpdate', changes), home)
}

export async function retryExternalBot(botId: string): Promise<void> {
  await hostAt(homeOf(botId), 'bots.externalRetry', { botId })
}

/** Asks for the Bot anew: when its account last answered moves on without an event. */
export async function refreshExternalBot(botId: string): Promise<void> {
  const home = homeOf(botId)
  useBotsStore.getState().receiveBot(await hostAt(home, 'bots.get', { botId }), home)
}
