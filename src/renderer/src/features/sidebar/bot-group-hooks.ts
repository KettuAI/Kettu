import { useMemo } from 'react'
import { useShallow } from 'zustand/react/shallow'
import {
  botGroupKey,
  botGroupRowIds,
  botGroupRows,
  type BotGroupRow,
  type BotGroupsState,
} from '@shared/bot-groups'
import { visibleBotsForHost } from '@shared/bot-sidebar-dedupe'
import { botChats, type BotRequest, type BotView } from '@shared/bots'
import {
  collectGlobalSidebarBots,
  resolveGlobalNewBotTarget,
  type GlobalNewBotTarget,
  type GlobalSidebarBotEntry,
} from '@shared/sidebar-bots'
import { useFilteredBotEntries } from '@renderer/features/bots/use-paused-bot-filter'
import { rawBotId } from '@renderer/lib/host'
import { useBotGroupsStore } from '@renderer/stores/bot-groups'
import { botSendPending, useBotsStore } from '@renderer/stores/bots'
import { isHostOnline, useOtherHosts } from '@renderer/stores/hosts'
import { useConfigSyncStore } from '@renderer/stores/config-sync'
import { activeBotSessionsByBotId, botWorkTrees, useSessionsStore } from '@renderer/stores/sessions'
import { THIS_COMPUTER, useViewStore } from '@renderer/stores/view'
import { countHostRunningBots } from './bot-group-model'
import { folderStatusCounts } from './folder-status'
import { useOpenWorkMark } from './open-work-mark'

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

/** Whether any of `hidden` Bots is the one currently open in the main pane (or its work session). */
export function useHiddenPausedHoldsCurrent(hidden: readonly { readonly bot: BotView }[]): boolean {
  const hasHidden = hidden.length > 0
  const currentBotId = useViewStore((s) =>
    hasHidden && !s.settings.open && (s.main.kind === 'bot' || s.main.kind === 'bot-edit')
      ? s.main.botId
      : null,
  )
  const viewingWorkBotId = useOpenWorkMark((s) => (hasHidden ? s.botId : null))
  return useMemo(() => {
    if (!hasHidden || (!currentBotId && !viewingWorkBotId)) return false
    return hidden.some(
      ({ bot }) =>
        bot.id === currentBotId || (viewingWorkBotId !== null && bot.id === viewingWorkBotId),
    )
  }, [hasHidden, hidden, currentBotId, viewingWorkBotId])
}

/**
 * The Bots a Bot section lists, in the order its rows show them: merged across `hosts` in the
 * cross-host order, or host by host in each host's own order, respecting "Hide paused Bots".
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
  const botGroupsByHost = useBotGroupsStore((s) => s.byHost)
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
  const unpinned = useMemo(
    () =>
      (merged ? global : perHost).filter(
        (entry) => !isBotInTopPinned(botGroupsByHost, entry.hostId, entry.bot.id, false),
      ),
    [merged, global, perHost, botGroupsByHost],
  )
  const ordered = useInGroupOrder(unpinned, hosts, merged)
  return useFilteredBotEntries(ordered).visible
}

/** The groups the sidebar lists for these computers, one row for each name with `merged`. */
export function useBotGroupRows(hosts: readonly (string | null)[], merged: boolean): BotGroupRow[] {
  const byHost = useBotGroupsStore((s) => s.byHost)
  const order = useViewStore((s) => s.globalBotGroupOrder)
  return useMemo(
    () =>
      botGroupRows(
        hosts.map((hostId) => ({ hostId, state: byHost[hostId ?? ''] })),
        { merge: merged, order },
      ),
    [hosts, byHost, merged, order],
  )
}

/** The row a Bot is listed in, by its id; undefined for one in no group. */
export function useBotGroupRowOf(
  rows: readonly BotGroupRow[],
): (hostId: string | null, botId: string) => string | undefined {
  const byHost = useBotGroupsStore((s) => s.byHost)
  return useMemo(() => {
    const rowIds = botGroupRowIds(rows)
    return (hostId, botId) => {
      const groupId = byHost[hostId ?? '']?.members[rawBotId(botId)]
      return groupId === undefined ? undefined : rowIds.get(botGroupKey({ hostId, groupId }))
    }
  }, [byHost, rows])
}

/** Bots in the order the list shows them: group by group, then the ones in none. */
export function useInGroupOrder<T extends { bot: BotView; hostId: string | null }>(
  entries: T[],
  hosts: readonly (string | null)[],
  merged: boolean,
): T[] {
  const rows = useBotGroupRows(hosts, merged)
  const rowOf = useBotGroupRowOf(rows)
  return useMemo(() => {
    if (rows.length === 0) return entries
    const places = new Map(rows.map((row) => [row.id, row.order]))
    const placeOf = ({ bot, hostId }: T): number =>
      places.get(rowOf(hostId, bot.id) ?? '') ?? rows.length
    return [...entries].sort((a, b) => {
      const host = merged ? 0 : hosts.indexOf(a.hostId) - hosts.indexOf(b.hostId)
      return host || placeOf(a) - placeOf(b)
    })
  }, [entries, hosts, merged, rowOf, rows])
}

/** Where a new Bot can be made among `hosts`: on one computer, or on one to pick. */
export function useNewBotTarget(hosts: readonly (string | null)[]): GlobalNewBotTarget {
  const others = useOtherHosts()
  return useMemo(() => {
    const byId = new Map(others.map((host) => [host.id, host]))
    return resolveGlobalNewBotTarget(hosts, (hostId) =>
      hostId === null ? true : isHostOnline(byId.get(hostId)?.connection ?? { state: 'offline' }),
    )
  }, [hosts, others])
}

/**
 * Where a heading's new group is made: this computer when it is shown, else the first online one
 * that can group Bots. Undefined when none is online, null when none of those can.
 */
export function useNewBotGroupHost(
  hosts: readonly (string | null)[],
): { hostId: string | null } | null | undefined {
  const target = useNewBotTarget(hosts)
  const byHost = useBotGroupsStore((s) => s.byHost)
  if (target.kind === 'none') return undefined
  const online = target.kind === 'direct' ? [target.hostId] : target.hostIds
  const able = online.filter((hostId) => byHost[hostId ?? ''] !== undefined)
  if (able.length === 0) return null
  return { hostId: able.includes(null) ? null : able[0]! }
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

/** Whether a Bot is currently shown in the top Pinned section (individually or via a pinned group). */
export function isBotInTopPinned(
  byHost: Readonly<Record<string, BotGroupsState>>,
  hostId: string | null,
  botId: string,
  hasHostLayer: boolean,
): boolean {
  const state = byHost[hostId ?? '']
  if (!state) return false
  const rawId = rawBotId(botId)
  const pin = state.pins?.[rawId]
  if (pin) return hasHostLayer ? pin.pinScope === 'sidebar' : true
  const groupId = state.members[rawId]
  if (!groupId) return false
  return state.groups.some((group) => group.id === groupId && group.pinnedAt != null)
}

/** Whether a Bot is individually pinned under its own computer (By computer only). */
export function isBotHostPinned(
  byHost: Readonly<Record<string, BotGroupsState>>,
  hostId: string | null,
  botId: string,
): boolean {
  const pin = byHost[hostId ?? '']?.pins?.[rawBotId(botId)]
  return Boolean(pin && pin.pinScope !== 'sidebar')
}

/**
 * Aggregates visible Bot count (excluding Bots in Pinned, including members of pinned Bot groups),
 * waiting state, and running state across one or more shown hosts for the Activity bar explorer's
 * collapsible Bot view header.
 */
export function useBotsSectionSummary(
  hosts: readonly (string | null)[],
  away: readonly string[],
  hasHostLayer = false,
): {
  loaded: boolean
  totalCount: number
  hasAnyBots: boolean
  hasWaiting: boolean
  hasRunning: boolean
} {
  const loaded = useBotsStore((s) => s.loaded)
  const byId = useBotsStore((s) => s.byId)
  const homes = useBotsStore((s) => s.homes)
  const requestsById = useBotsStore((s) => s.requestsById)
  const pendingMain = useBotsStore((s) => s.pendingMain)
  const pendingChat = useBotsStore((s) => s.pendingChat)
  const remoteBotBackups = useConfigSyncStore((s) => s.state?.remoteBotBackups)
  const botGroupsByHost = useBotGroupsStore((s) => s.byHost)

  const allEntries = useMemo(() => {
    const awaySet = new Set(away)
    return hosts.flatMap((hostId) => {
      const hostAway = hostId !== null && awaySet.has(hostId)
      return visibleBotsForHost({ byId, homes, hostId, remoteBotBackups, away: hostAway }).map(
        (bot) => ({ bot, hostId, away: hostAway }),
      )
    })
  }, [hosts, away, byId, homes, remoteBotBackups])

  const filteredAll = useFilteredBotEntries(allEntries)
  const hiddenIds = useMemo(
    () => new Set(filteredAll.hidden.map((entry) => entry.bot.id)),
    [filteredAll.hidden],
  )
  const hasUnpinnedGroup = useMemo(
    () =>
      hosts.some(
        (hostId) => botGroupsByHost[hostId ?? '']?.groups.some((g) => g.pinnedAt == null) ?? false,
      ),
    [hosts, botGroupsByHost],
  )

  const botsByHost = useMemo(() => {
    const awaySet = new Set(away)
    return hosts.map((hostId) => {
      const hostAway = hostId !== null && awaySet.has(hostId)
      const bots = allEntries
        .filter(
          (entry) =>
            entry.hostId === hostId &&
            !hiddenIds.has(entry.bot.id) &&
            !isBotInTopPinned(botGroupsByHost, hostId, entry.bot.id, hasHostLayer),
        )
        .map((entry) => entry.bot)
      return { hostId, away: hostAway, bots }
    })
  }, [hosts, away, allEntries, hiddenIds, botGroupsByHost, hasHostLayer])

  const totalCount = botsByHost.reduce((sum, entry) => sum + entry.bots.length, 0)
  const hasAnyBots = totalCount > 0 || filteredAll.hiddenCount > 0 || hasUnpinnedGroup
  const hasWaiting = botsByHost.some(
    (entry) => !entry.away && entry.bots.some((bot) => bot.needsYouCount > 0),
  )
  const hasPendingStart = botsByHost.some(
    (entry) =>
      !entry.away &&
      entry.bots.some(
        (bot) => !bot.paused && botSendPending({ pendingMain, pendingChat }, bot, botChats(bot)),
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
    hasAnyBots,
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
        if (bot.workFailed ?? (counts?.failed ?? 0) > 0) return 'failed'
        const pending = botSendPending({ pendingMain, pendingChat }, bot, botChats(bot))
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
  const target = useNewBotTarget(hosts)
  if (target.kind === 'none') return undefined
  return target.kind === 'direct' ? target.hostId : (target.hostIds[0] ?? null)
}
