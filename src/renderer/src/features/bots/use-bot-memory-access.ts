// React hook and live-snapshot helper resolving a Bot's true owning host and memory access state.

import { useMemo } from 'react'
import {
  resolveBotHomeHostId,
  resolveBotMemoryAccess,
  type BotMemoryAccess,
} from '@shared/bot-memory-access'
import { botHost } from '@renderer/lib/host'
import { useBotsStore } from '@renderer/stores/bots'
import { otherHosts, useHostsStore, useOtherHost } from '@renderer/stores/hosts'

export interface BotMemoryAccessOptions {
  offlineHint?: boolean
}

/**
 * Reads the current live `BotMemoryAccess` snapshot from Zustand stores without subscribing.
 * Used inside async callbacks (`switchBotLayerToBuiltin`, `submit`, `confirmDelete`, `decide`,
 * etc.) for fail-closed checks right before issuing any host RPC.
 */
export function readBotMemoryAccess(
  botId: string,
  options?: BotMemoryAccessOptions,
): BotMemoryAccess {
  const botsState = useBotsStore.getState()
  const learnedHostId = botHost(botId)
  const homeHostId = resolveBotHomeHostId({
    botId,
    homes: botsState.homes,
    learnedHostId,
  })
  const remoteHost =
    homeHostId === null
      ? null
      : (otherHosts(useHostsStore.getState()).find((h) => h.id === homeHostId) ?? null)
  return resolveBotMemoryAccess({
    botId,
    homes: botsState.homes,
    learnedHostId,
    isLiveBot: Boolean(botsState.byId[botId]),
    remoteHostConnection: remoteHost?.connection ?? null,
    offlineHint: options?.offlineHint,
  })
}

/**
 * Reactively resolves a Bot's true owning host and memory read/mutation eligibility, distinguishing
 * local Bots, online remote Bots, offline remote Bots, and offline synced-backup Bot views.
 */
export function useBotMemoryAccess(
  botId: string,
  options?: BotMemoryAccessOptions,
): BotMemoryAccess {
  const isLiveBot = useBotsStore((s) => Boolean(s.byId[botId]))
  const mappedHome = useBotsStore((s) =>
    s.homes && Object.hasOwn(s.homes, botId) ? (s.homes[botId] ?? null) : undefined,
  )
  const learnedHostId = botHost(botId)
  const homeHostId = useMemo(
    () =>
      resolveBotHomeHostId({
        botId,
        homes: mappedHome === undefined ? undefined : { [botId]: mappedHome },
        learnedHostId,
      }),
    [botId, mappedHome, learnedHostId],
  )
  const remoteHost = useOtherHost(homeHostId)
  const remoteHostConnection = remoteHost?.connection ?? null
  const offlineHint = options?.offlineHint ?? false
  return useMemo(
    () =>
      resolveBotMemoryAccess({
        botId,
        homes: mappedHome === undefined ? undefined : { [botId]: mappedHome },
        learnedHostId,
        isLiveBot,
        remoteHostConnection,
        offlineHint,
      }),
    [botId, mappedHome, learnedHostId, isLiveBot, remoteHostConnection, offlineHint],
  )
}
