import { useMemo } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { visibleBotsForHost } from '@shared/bot-sidebar-dedupe'
import { botChats, type BotRequest, type BotView } from '@shared/bots'
import {
  collectGlobalSidebarBots,
  resolveGlobalNewBotTarget,
  type GlobalSidebarBotEntry,
} from '@shared/sidebar-bots'
import { useBotsStore } from '@renderer/stores/bots'
import { isHostOnline, useOtherHosts } from '@renderer/stores/hosts'
import { useConfigSyncStore } from '@renderer/stores/config-sync'
import { activeBotSessionsByBotId, botWorkTrees, useSessionsStore } from '@renderer/stores/sessions'
import { THIS_COMPUTER, useViewStore } from '@renderer/stores/view'
import { countHostRunningBots } from './bot-group-model'
import { folderStatusCounts } from './folder-status'

function inDragOrder(bots: readonly BotView[], order: readonly string[] | undefined): BotView[] {
  const place = (id: string) => {
    const at = order?.indexOf(id) ?? -1
    return at < 0 ? Number.MAX_SAFE_INTEGER : at
  }
  return [...bots].sort((a, b) => place(a.id) - place(b.id) || a.createdAt - b.createdAt)
}

/** Returns deduplicated Bots for `hostId` (plus offline synced backups when away), ordered by local drag order. */
export function useHostBots(hostId: string | null, away = false): BotView[] {
  const byId = useBotsStore((s) => s.byId)
  const homes = useBotsStore((s) => s.homes)
  const remoteBotBackups = useConfigSyncStore((s) => s.state?.remoteBotBackups)
  const order = useViewStore((s) => s.botOrder[hostId ?? THIS_COMPUTER])
  return useMemo(
    () => inDragOrder(visibleBotsForHost({ byId, homes, hostId, remoteBotBackups, away }), order),
    [byId, homes, hostId, remoteBotBackups, away, order],
  )
}

/**
 * The Bots a Bot section lists, in the order its rows show them: merged across `hosts` in the
 * cross-host order, or host by host in each host's own order.
 */
export function useBotSectionEntries(
  hosts: readonly (string | null)[],
  away: readonly string[],
  merged: boolean,
): GlobalSidebarBotEntry[] {
  const global = useGlobalBots(hosts, away)
  const byId = useBotsStore((s) => s.byId)
  const homes = useBotsStore((s) => s.homes)
  const remoteBotBackups = useConfigSyncStore((s) => s.state?.remoteBotBackups)
  const botOrder = useViewStore((s) => s.botOrder)
  const perHost = useMemo(() => {
    if (merged) return []
    return hosts.flatMap((hostId) => {
      const hostAway = hostId !== null && away.includes(hostId)
      const bots = visibleBotsForHost({ byId, homes, hostId, remoteBotBackups, away: hostAway })
      return inDragOrder(bots, botOrder[hostId ?? THIS_COMPUTER]).map((bot) => ({
        bot,
        hostId,
        away: hostAway,
      }))
    })
  }, [merged, hosts, away, byId, homes, remoteBotBackups, botOrder])
  return merged ? global : perHost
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

/** The one state a folded Bot's avatar carries in its corner, by priority. */
export type BotFoldState = 'waiting' | 'failed' | 'running' | 'unread'

/** The row end's order of states, the strongest first. */
export const BOT_FOLD_ORDER: readonly BotFoldState[] = ['waiting', 'failed', 'running', 'unread']

/** Where a state stands in the row end's order, waiting first; no state comes last. */
export function foldStateRank(state: BotFoldState | null): number {
  return state ? BOT_FOLD_ORDER.indexOf(state) : BOT_FOLD_ORDER.length
}

const EMPTY_REQUESTS: Record<string, BotRequest> = {}

/**
 * Each entry's strongest state for the folded Bot avatars: waiting > failed > running > unread;
 * null when it has none or its computer is offline.
 */
export function useBotFoldStates(
  entries: readonly { bot: BotView; away: boolean }[],
): readonly (BotFoldState | null)[] {
  const requestsById = useBotsStore((s) => s.requestsById)
  const pendingMain = useBotsStore((s) => s.pendingMain)
  const pendingChat = useBotsStore((s) => s.pendingChat)
  const requestsByBot = useMemo(() => {
    const map: Record<string, Record<string, BotRequest>> = {}
    for (const request of Object.values(requestsById)) {
      ;(map[request.botId] ??= {})[request.id] = request
    }
    return map
  }, [requestsById])
  return useSessionsStore(
    useShallow((s) => {
      const trees = botWorkTrees(s.byId)
      const activeByBot = activeBotSessionsByBotId(s.byId)
      return entries.map(({ bot, away }): BotFoldState | null => {
        if (away) return null
        const counts = folderStatusCounts(trees.get(bot.id) ?? [])
        if (bot.needsYouCount > 0 || (counts?.waiting ?? 0) > 0) return 'waiting'
        if ((counts?.failed ?? 0) > 0) return 'failed'
        const pending =
          Boolean(pendingMain?.[bot.id]) ||
          botChats(bot).some((chat) => !chat.archived && Boolean(pendingChat?.[chat.id]))
        const running =
          !bot.paused &&
          (pending ||
            bot.status === 'running' ||
            bot.activeCount > 0 ||
            (counts?.running ?? 0) > 0 ||
            countHostRunningBots({
              bots: [bot],
              sessionsById: s.byId,
              requestsById: requestsByBot[bot.id] ?? EMPTY_REQUESTS,
              activeBotSessionsByBot: activeByBot,
            }).runningBots > 0)
        if (running) return 'running'
        const marked = botChats(bot).some((chat) => {
          const summary = chat.archived || !chat.sessionId ? undefined : s.byId[chat.sessionId]
          return summary?.manualUnread === true && summary.attention === 'unread'
        })
        return bot.unread || marked ? 'unread' : null
      })
    }),
  )
}

/**
 * Where a Bot heading's Import Bot… puts the Bot: the only online computer among `hosts`, or the
 * first online one; undefined when none is online.
 */
export function useBotImportHost(hosts: readonly (string | null)[]): string | null | undefined {
  const others = useOtherHosts()
  return useMemo(() => {
    const byId = new Map(others.map((host) => [host.id, host]))
    const target = resolveGlobalNewBotTarget(hosts, (hostId) =>
      hostId === null ? true : isHostOnline(byId.get(hostId)?.connection ?? { state: 'offline' }),
    )
    if (target.kind === 'none') return undefined
    return target.kind === 'direct' ? target.hostId : (target.hostIds[0] ?? null)
  }, [hosts, others])
}
