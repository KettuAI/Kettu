import { useMemo } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { visibleBotsForHost } from '@shared/bot-sidebar-dedupe'
import { botChats, type BotView } from '@shared/bots'
import { collectGlobalSidebarBots, type GlobalSidebarBotEntry } from '@shared/sidebar-bots'
import { botsOn, useBotsStore } from '@renderer/stores/bots'
import { useConfigSyncStore } from '@renderer/stores/config-sync'
import { activeBotSessionsByBotId, useSessionsStore } from '@renderer/stores/sessions'
import { THIS_COMPUTER, useViewStore } from '@renderer/stores/view'
import { countHostRunningBots } from './bot-group-model'

/** Returns deduplicated Bots for `hostId` (plus offline synced backups when away), ordered by local drag order. */
export function useHostBots(hostId: string | null, away = false): BotView[] {
  const byId = useBotsStore((s) => s.byId)
  const homes = useBotsStore((s) => s.homes)
  const remoteBotBackups = useConfigSyncStore((s) => s.state?.remoteBotBackups)
  const order = useViewStore((s) => s.botOrder[hostId ?? THIS_COMPUTER])
  return useMemo(() => {
    const bots = visibleBotsForHost({ byId, homes, hostId, remoteBotBackups, away })
    const place = (id: string) => {
      const at = order?.indexOf(id) ?? -1
      return at < 0 ? Number.MAX_SAFE_INTEGER : at
    }
    return [...bots].sort((a, b) => place(a.id) - place(b.id) || a.createdAt - b.createdAt)
  }, [byId, homes, hostId, remoteBotBackups, away, order])
}

/** Returns merged, deduplicated Bots across `hosts` in cross-host global order. */
export function useGlobalBots(
  hosts: readonly (string | null)[],
  away: readonly string[],
): GlobalSidebarBotEntry[] {
  const byId = useBotsStore((s) => s.byId)
  const homes = useBotsStore((s) => s.homes)
  const remoteBotBackups = useConfigSyncStore((s) => s.state?.remoteBotBackups)
  const globalOrder = useViewStore((s) => s.globalBotOrder)
  const hostBotOrders = useViewStore((s) => s.botOrder)
  return useMemo(
    () =>
      collectGlobalSidebarBots({
        hosts,
        away,
        byId,
        homes,
        remoteBotBackups,
        globalOrder,
        hostBotOrders,
        thisComputerKey: THIS_COMPUTER,
      }),
    [hosts, away, byId, homes, remoteBotBackups, globalOrder, hostBotOrders],
  )
}

/** Subscribes to the live running session count across all online shown hosts' Bots. */
export function useGlobalBotsRunningCount(
  hosts: readonly (string | null)[],
  away: readonly string[],
): number {
  const byId = useBotsStore((s) => s.byId)
  const homes = useBotsStore((s) => s.homes)
  const requestsById = useBotsStore((s) => s.requestsById)
  const pendingMain = useBotsStore((s) => s.pendingMain)
  const pendingChat = useBotsStore((s) => s.pendingChat)

  const onlineBots = useMemo(() => {
    const awaySet = new Set(away)
    const bots: BotView[] = []
    for (const hostId of hosts) {
      if (hostId !== null && awaySet.has(hostId)) continue
      bots.push(...visibleBotsForHost({ byId, homes, hostId, away: false }))
    }
    return bots
  }, [hosts, away, byId, homes])

  const pendingCount = useMemo(() => {
    let count = 0
    for (const bot of onlineBots) {
      if (bot.paused) continue
      if (
        Boolean(pendingMain?.[bot.id]) ||
        botChats(bot).some((chat) => !chat.archived && Boolean(pendingChat?.[chat.id]))
      ) {
        count++
      }
    }
    return count
  }, [onlineBots, pendingMain, pendingChat])

  const sessionRunning = useSessionsStore(
    (s) =>
      countHostRunningBots({
        bots: onlineBots,
        sessionsById: s.byId,
        requestsById,
        away: false,
        activeBotSessionsByBot: activeBotSessionsByBotId(s.byId),
      }).runningSessions,
  )
  return Math.max(sessionRunning, pendingCount)
}

/** Subscribes to the live running session count for all Bots on `hostId`. */
export function useHostBotsRunningCount(hostId: string | null, away: boolean): number {
  const bots = useBotsStore(useShallow((s) => botsOn(s.byId, s.homes, hostId)))
  const requestsById = useBotsStore((s) => s.requestsById)
  const pendingCount = useBotsStore((s) => {
    if (away) return 0
    let count = 0
    for (const bot of bots) {
      if (bot.paused) continue
      if (
        Boolean(s.pendingMain?.[bot.id]) ||
        botChats(bot).some((chat) => !chat.archived && Boolean(s.pendingChat?.[chat.id]))
      ) {
        count++
      }
    }
    return count
  })
  const sessionRunning = useSessionsStore(
    (s) =>
      countHostRunningBots({
        bots,
        sessionsById: s.byId,
        requestsById,
        away,
        activeBotSessionsByBot: activeBotSessionsByBotId(s.byId),
      }).runningSessions,
  )
  return Math.max(sessionRunning, pendingCount)
}

/**
 * Aggregates visible Bot count, waiting state, and running state across one or more shown hosts
 * for the Activity bar explorer's collapsible Bot view header.
 */
export function useBotsSectionSummary(
  hosts: readonly (string | null)[],
  away: readonly string[],
): { loaded: boolean; totalCount: number; hasWaiting: boolean; hasRunning: boolean } {
  const loaded = useBotsStore((s) => s.loaded)
  const byId = useBotsStore((s) => s.byId)
  const homes = useBotsStore((s) => s.homes)
  const requestsById = useBotsStore((s) => s.requestsById)
  const pendingMain = useBotsStore((s) => s.pendingMain)
  const pendingChat = useBotsStore((s) => s.pendingChat)
  const remoteBotBackups = useConfigSyncStore((s) => s.state?.remoteBotBackups)

  const botsByHost = useMemo(() => {
    const awaySet = new Set(away)
    return hosts.map((hostId) => {
      const hostAway = hostId !== null && awaySet.has(hostId)
      return {
        hostId,
        away: hostAway,
        bots: visibleBotsForHost({ byId, homes, hostId, remoteBotBackups, away: hostAway }),
      }
    })
  }, [hosts, away, byId, homes, remoteBotBackups])

  const totalCount = botsByHost.reduce((sum, entry) => sum + entry.bots.length, 0)
  const hasWaiting = botsByHost.some(
    (entry) => !entry.away && entry.bots.some((bot) => bot.needsYouCount > 0),
  )
  const hasPendingStart = botsByHost.some(
    (entry) =>
      !entry.away &&
      entry.bots.some(
        (bot) =>
          !bot.paused &&
          (Boolean(pendingMain?.[bot.id]) ||
            botChats(bot).some((chat) => !chat.archived && Boolean(pendingChat?.[chat.id]))),
      ),
  )
  const hasRunningSession = useSessionsStore((s) => {
    const activeByBot = activeBotSessionsByBotId(s.byId)
    for (const entry of botsByHost) {
      if (entry.away || entry.bots.length === 0) continue
      const summary = countHostRunningBots({
        bots: entry.bots,
        sessionsById: s.byId,
        requestsById,
        away: false,
        activeBotSessionsByBot: activeByBot,
      })
      if (summary.runningSessions > 0) return true
    }
    return false
  })

  return {
    loaded,
    totalCount,
    hasWaiting,
    hasRunning: hasPendingStart || hasRunningSession,
  }
}
