import type { BotView } from './bots'
import { visibleBotsForHost } from './bot-sidebar-dedupe'
import type { SyncedRemoteBotBackup } from './config-sync'
import { SIDEBAR_BOTS_MODES, type SidebarBotsMode } from './settings'
import type { ActivityViewId } from './sidebar-activity-layout'
import { hasMultiHostHeadings } from './sidebar-pins'
import { SIDEBAR_THIS_COMPUTER } from './sidebar-reveal'

/** Persistence key in `collapsedProjects` for the merged cross-host Bots group. */
export const GLOBAL_BOTS_GROUP = 'bots:global'

/** Effective placement of Bots in the sidebar for the currently shown hosts. */
export type SidebarBotsPlacement = 'single' | 'byHost' | 'global'

/** Type guard for persisted `appearance.sidebarBots` values. */
export function isSidebarBotsMode(value: unknown): value is SidebarBotsMode {
  return (SIDEBAR_BOTS_MODES as readonly unknown[]).includes(value)
}

/** Normalizes a persisted `appearance.sidebarBots` value, defaulting invalid entries to `byHost`. */
export function readSidebarBotsMode(value: unknown): SidebarBotsMode {
  return value === 'global' ? 'global' : 'byHost'
}

/**
 * Resolves where Bots render for the currently shown hosts and `appearance.sidebarBots`:
 * - `'single'`: single-host view (`hosts` absent or length <= 1), unchanged regardless of mode.
 * - `'byHost'`: 2+ hosts shown and `sidebarBots !== 'global'` (Bots stay under each computer).
 * - `'global'`: 2+ hosts shown and `sidebarBots === 'global'` (one merged Bots group at the top).
 */
export function resolveSidebarBotsPlacement(params: {
  hosts: readonly (string | null)[] | null | undefined
  sidebarBots: SidebarBotsMode
}): SidebarBotsPlacement {
  if (!hasMultiHostHeadings(params.hosts)) return 'single'
  return params.sidebarBots === 'global' ? 'global' : 'byHost'
}

/**
 * Whether changing `appearance.sidebarBots` should expand the global Bots group so a stale
 * collapsed state from an earlier run never hides Bots the user just moved to the top.
 */
export function shouldAutoExpandGlobalBotsGroup(
  previous: SidebarBotsMode,
  next: SidebarBotsMode,
): boolean {
  return previous !== 'global' && next === 'global'
}

export interface GlobalSidebarBotEntry {
  bot: BotView
  hostId: string | null
  away: boolean
}

export interface CollectGlobalSidebarBotsInput {
  hosts: readonly (string | null)[]
  away: readonly string[]
  byId: Readonly<Record<string, BotView>>
  homes: Readonly<Record<string, string | null>>
  remoteBotBackups?: readonly SyncedRemoteBotBackup[]
  globalOrder?: readonly string[]
  hostBotOrders?: Readonly<Record<string, readonly string[]>>
  thisComputerKey?: string
}

/**
 * Collects deduplicated Bots across all shown hosts for `'global'` mode, ordered by the local
 * cross-host drag order (`globalOrder`) with default fallback placing this computer's Bots first,
 * then other hosts in shown host order (and per-host order / creation time within each host).
 */
export function collectGlobalSidebarBots(
  input: CollectGlobalSidebarBotsInput,
): GlobalSidebarBotEntry[] {
  const {
    hosts,
    away,
    byId,
    homes,
    remoteBotBackups,
    globalOrder = [],
    hostBotOrders,
    thisComputerKey = SIDEBAR_THIS_COMPUTER,
  } = input
  const awaySet = new Set(away)
  const uniqueHosts: (string | null)[] = []
  const hostRank = new Map<string | null, number>()
  let remoteRank = 1

  for (const hostId of hosts) {
    if (hostRank.has(hostId)) continue
    uniqueHosts.push(hostId)
    if (hostId === null) hostRank.set(null, 0)
    else hostRank.set(hostId, remoteRank++)
  }

  const entries: GlobalSidebarBotEntry[] = []
  for (const hostId of uniqueHosts) {
    const hostAway = hostId !== null && awaySet.has(hostId)
    const bots = visibleBotsForHost({
      byId,
      homes,
      hostId,
      remoteBotBackups,
      away: hostAway,
    })
    for (const bot of bots) {
      entries.push({ bot, hostId, away: hostAway })
    }
  }

  const globalIndex = new Map<string, number>()
  for (let i = 0; i < globalOrder.length; i++) {
    const id = globalOrder[i]!
    if (!globalIndex.has(id)) globalIndex.set(id, i)
  }

  const hostPlace = (hostId: string | null, botId: string): number => {
    const list = hostBotOrders?.[hostId ?? thisComputerKey]
    if (!list) return Number.MAX_SAFE_INTEGER
    const at = list.indexOf(botId)
    return at < 0 ? Number.MAX_SAFE_INTEGER : at
  }

  return entries.sort((a, b) => {
    const ga = globalIndex.get(a.bot.id) ?? Number.MAX_SAFE_INTEGER
    const gb = globalIndex.get(b.bot.id) ?? Number.MAX_SAFE_INTEGER
    if (ga !== gb) return ga - gb

    const ha = hostRank.get(a.hostId) ?? Number.MAX_SAFE_INTEGER
    const hb = hostRank.get(b.hostId) ?? Number.MAX_SAFE_INTEGER
    if (ha !== hb) return ha - hb

    const pa = hostPlace(a.hostId, a.bot.id)
    const pb = hostPlace(b.hostId, b.bot.id)
    if (pa !== pb) return pa - pb

    if (a.bot.createdAt !== b.bot.createdAt) return a.bot.createdAt - b.bot.createdAt
    return a.bot.id.localeCompare(b.bot.id)
  })
}

/**
 * Reorders `visibleBotIds` from `from` to `to` while preserving the relative slots of hidden
 * Bots already tracked in `currentOrder` (e.g. while filtered to online computers).
 */
export function reorderGlobalBotOrder(
  currentOrder: readonly string[],
  visibleBotIds: readonly string[],
  from: number,
  to: number,
): string[] {
  if (
    from === to ||
    from < 0 ||
    to < 0 ||
    from >= visibleBotIds.length ||
    to >= visibleBotIds.length
  ) {
    return currentOrder.length > 0 ? [...currentOrder] : [...visibleBotIds]
  }
  const reordered = [...visibleBotIds]
  const [moved] = reordered.splice(from, 1)
  reordered.splice(to, 0, moved!)
  if (currentOrder.length === 0) return reordered
  const visibleSet = new Set(visibleBotIds)
  const nextVisible = reordered.values()
  const merged = [...new Set([...currentOrder, ...visibleBotIds])]
  return merged.map((id) => (visibleSet.has(id) ? (nextVisible.next().value ?? id) : id))
}

export type GlobalNewBotTarget =
  | { kind: 'none' }
  | { kind: 'direct'; hostId: string | null }
  | { kind: 'pick'; hostIds: (string | null)[] }

/**
 * Resolves how "New Bot" acts in the global Bots group: opens a host picker when more than one
 * shown host is online, creates directly on the only online host when one is online, or hides
 * creation when no shown host is online.
 */
export function resolveGlobalNewBotTarget(
  hosts: readonly (string | null)[],
  isOnline: (hostId: string | null) => boolean,
): GlobalNewBotTarget {
  const online: (string | null)[] = []
  for (const hostId of hosts) {
    if (!online.includes(hostId) && isOnline(hostId)) online.push(hostId)
  }
  if (online.length === 0) return { kind: 'none' }
  if (online.length === 1) return { kind: 'direct', hostId: online[0]! }
  return { kind: 'pick', hostIds: online }
}

/** Resolves the ordered list of visible explorer sections in the Activity bar panel. */
export function resolveActivityExplorerViewOrder(params: {
  showNeedsYou: boolean
  showBots: boolean
  showTopPinned: boolean
  botsAboveNeedsYou: boolean
}): ActivityViewId[] {
  const list: ActivityViewId[] = []
  if (params.botsAboveNeedsYou) {
    if (params.showBots) list.push('bots')
    if (params.showNeedsYou) list.push('needsYou')
  } else {
    if (params.showNeedsYou) list.push('needsYou')
    if (params.showBots) list.push('bots')
  }
  if (params.showTopPinned) list.push('pinned')
  list.push('projects')
  return list
}
