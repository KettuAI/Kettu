import type { SessionSummary } from './agent-host'
import { botDeliveryWaits } from './bot-delivery'
import { BOT_WORKING_STATUSES, type BotRequest, type BotView } from './bots'
import type { BotLiveSidebarState } from './bot-sidebar-state'
import { visibleBotsForHost } from './bot-sidebar-dedupe'
import type { SyncedRemoteBotBackup } from './config-sync'
import { SIDEBAR_THIS_COMPUTER } from './sidebar-reveal'

/** Persistence key in `collapsedProjects` for the merged cross-host Bots group. */
export const GLOBAL_BOTS_GROUP = 'bots:global'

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
 * Bots already tracked in `currentOrder` or `seedOrder` (e.g. while filtered to online computers
 * or while paused Bots are hidden).
 */
export function reorderGlobalBotOrder(
  currentOrder: readonly string[],
  visibleBotIds: readonly string[],
  from: number,
  to: number,
  seedOrder?: readonly string[],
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
  const base =
    seedOrder && seedOrder.length > 0
      ? [...new Set([...currentOrder, ...seedOrder, ...visibleBotIds])]
      : currentOrder.length > 0
        ? [...new Set([...currentOrder, ...visibleBotIds])]
        : []
  if (base.length === 0) return reordered
  const visibleSet = new Set(visibleBotIds)
  const nextVisible = reordered.values()
  return base.map((id) => (visibleSet.has(id) ? (nextVisible.next().value ?? id) : id))
}

/** Optional live client-side signals complementing `BotView` when deciding paused visibility. */
export interface PausedBotVisibilityContext {
  /** Live waiting/working counts from `resolveBotLiveSidebarState`. */
  live?: Pick<BotLiveSidebarState, 'liveWaitingCount' | 'liveWorkingCount'>
  /** Live Bot requests for this Bot (catches active/waiting state before `bots.changed`). */
  requests?: readonly BotRequest[]
  /** Live work session summaries for this Bot (catches direct user permission/folder waits). */
  workSummaries?: readonly SessionSummary[]
}

/**
 * Whether a paused Bot still waits on the user or finishes ongoing work, and must therefore stay
 * visible even when "Hide paused Bots" is on. Reuses `BotView`'s host-authoritative counts and
 * `resolveBotLiveSidebarState` / `BOT_WORKING_STATUSES` / `botDeliveryWaits` rather than defining
 * a second status model.
 */
export function pausedBotStaysVisible(
  bot: Pick<
    BotView,
    | 'id'
    | 'paused'
    | 'status'
    | 'needsYouCount'
    | 'activeCount'
    | 'pendingHostCount'
    | 'grantAsks'
    | 'channelReplies'
  >,
  ctx: PausedBotVisibilityContext = {},
): boolean {
  if (!bot.paused) return true
  if (
    bot.needsYouCount > 0 ||
    bot.status === 'needs_you' ||
    (bot.grantAsks?.length ?? 0) > 0 ||
    (bot.channelReplies?.length ?? 0) > 0 ||
    (ctx.live?.liveWaitingCount ?? 0) > 0
  ) {
    return true
  }
  if (
    bot.activeCount > 0 ||
    bot.status === 'running' ||
    bot.pendingHostCount > 0 ||
    (ctx.live?.liveWorkingCount ?? 0) > 0
  ) {
    return true
  }
  if (
    ctx.workSummaries?.some(
      (summary) =>
        summary.archivedAt === null &&
        ((summary.directPermissionCount ?? 0) > 0 || summary.folderAsk !== undefined),
    )
  ) {
    return true
  }
  if (
    ctx.requests?.some(
      (req) =>
        req.botId === bot.id &&
        req.archivedAt === null &&
        !req.supersededBy &&
        (BOT_WORKING_STATUSES.has(req.status) ||
          req.status === 'waiting_host' ||
          (req.status === 'delivered' && botDeliveryWaits(req.delivery))),
    )
  ) {
    return true
  }
  return false
}

export interface FilterVisibleBotsResult<T> {
  visible: T[]
  hidden: T[]
  hiddenCount: number
}

/**
 * Partitions ordered Bot entries into visible and hidden paused entries without mutating any
 * ordering array. When `hidePaused` is false, every entry stays visible and `hiddenCount` is 0.
 */
export function filterVisibleBots<T extends { readonly bot: BotView }>(
  entries: readonly T[],
  options: {
    hidePaused: boolean
    contextOf?: (entry: T) => PausedBotVisibilityContext | undefined
  },
): FilterVisibleBotsResult<T> {
  if (!options.hidePaused) {
    return { visible: [...entries], hidden: [], hiddenCount: 0 }
  }
  const visible: T[] = []
  const hidden: T[] = []
  for (const entry of entries) {
    if (pausedBotStaysVisible(entry.bot, options.contextOf?.(entry))) visible.push(entry)
    else hidden.push(entry)
  }
  return { visible, hidden, hiddenCount: hidden.length }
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
