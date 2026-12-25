// Pure target-picker model for New session: No project, pinned & recent project groups (or
// per-host groups with pinned projects first), Bot group (ordered by priority, capped at 5 with
// in-place expansion, offline-host away detection), Open project…, and unified search matching
// across projects and Bots.

import type { Project } from '@shared/agent-host'
import {
  hostOfScopedBotId,
  sortBotsByPriority,
  visibleBotsForHost,
} from '@shared/bot-sidebar-dedupe'
import type { BotView } from '@shared/bots'
import type { SyncedRemoteBotBackup } from '@shared/config-sync'
import type { HostConnection } from '@shared/remote/hosts'
import { filterVisibleBots, type PausedBotVisibilityContext } from '@shared/sidebar-bots'

// Sentinel combobox item values that no project path or Bot ID can take.
export const NO_PROJECT = '\0no-project'
export const OPEN_PROJECT = '\0open-project'
// Open project on <host>..., followed by the host's id.
export const OPEN_ON = '\0open-on:'
// Bot target item, followed by the renderer-scoped Bot id.
export const BOT_ITEM = '\0bot:'
// Expand-in-place row shown after the first BOT_COLLAPSED_LIMIT Bots.
export const MORE_BOTS = '\0more-bots'
// Maximum number of Bots shown before the "More Bots…" expand-in-place row.
export const BOT_COLLAPSED_LIMIT = 5

export interface ProjectMenuHost {
  readonly id: string
  readonly connection: HostConnection
}

export interface ProjectGroup {
  value: 'none' | 'pinned' | 'recent' | 'bots' | 'open' | `host:${string}`
  /** With other hosts added, the host of a group of projects, null being this computer. */
  hostId?: string | null
  items: string[]
}

export interface ProjectGroupsOptions {
  /** Ordered Bots to list in the Bot group; omit or pass empty to hide the Bot group. */
  bots?: readonly Pick<BotView, 'id'>[]
  /** When true (expanded in place or actively searching), lists every Bot without the More row. */
  botsExpanded?: boolean
  /**
   * Custom sidebar pinned project order (`noProjects[''].pinnedProjectOrder`), listing project
   * paths in user-reordered order. Pinned projects not listed here follow by `pinnedAt` ascending.
   */
  pinnedOrder?: readonly string[] | null
}

/** Encodes a Bot ID into its combobox option value. */
export function botItemValue(botId: string): string {
  return `${BOT_ITEM}${botId}`
}

/** Extracts the renderer-scoped Bot ID from a combobox option value, or null if not a Bot item. */
export function parseBotItemValue(value: string): string | null {
  if (!value.startsWith(BOT_ITEM)) return null
  const id = value.slice(BOT_ITEM.length)
  return id.length > 0 ? id : null
}

/** Whether a combobox option value is the in-place "More Bots…" expansion row. */
export function isMoreBotsValue(value: string): boolean {
  return value === MORE_BOTS
}

/** Resolves a Bot's home host ID (`null` for this computer) from its scoped ID or `homes` map. */
export function resolveBotHomeHost(
  botId: string,
  homes: Readonly<Record<string, string | null>> = {},
): string | null {
  return hostOfScopedBotId(botId) ?? (Object.hasOwn(homes, botId) ? (homes[botId] ?? null) : null)
}

/** Matches `stores/hosts.ts`'s `isAway`: neither connected nor actively connecting. */
export function isHostConnectionAway(connection: HostConnection | null | undefined): boolean {
  return (
    connection !== null &&
    connection !== undefined &&
    connection.state !== 'online' &&
    connection.state !== 'connecting'
  )
}

/** Whether a Bot living on `homeHostId` is currently unreachable because its home host is offline. */
export function isBotHostAway(
  homeHostId: string | null,
  hosts: readonly ProjectMenuHost[],
): boolean {
  if (homeHostId === null) return false
  const remote = hosts.find((h) => h.id === homeHostId)
  if (!remote) return true
  return isHostConnectionAway(remote.connection)
}

export interface NewSessionBotTarget {
  bot: BotView
  homeHostId: string | null
  away: boolean
}

export interface CollectNewSessionBotTargetsInput {
  byId: Readonly<Record<string, BotView>>
  homes: Readonly<Record<string, string | null>>
  hosts: readonly ProjectMenuHost[]
  remoteBotBackups?: readonly SyncedRemoteBotBackup[]
}

/**
 * Collects deduplicated local and paired-host Bots (including offline single-host backups),
 * ordered identically to `sortedBots` (`needs_you` > `running` > `idle` > `paused`, then recency),
 * with each Bot annotated with its home host and offline/away disabled flag.
 */
export function collectNewSessionBotTargets(
  input: CollectNewSessionBotTargetsInput,
): NewSessionBotTarget[] {
  const { byId, homes, hosts, remoteBotBackups = [] } = input
  const seenHostIds = new Set<string | null>([null])
  const collected: BotView[] = [
    ...visibleBotsForHost({ byId, homes, hostId: null, remoteBotBackups, away: false }),
  ]

  for (const host of hosts) {
    seenHostIds.add(host.id)
    const away = isHostConnectionAway(host.connection)
    collected.push(...visibleBotsForHost({ byId, homes, hostId: host.id, remoteBotBackups, away }))
  }

  // Include any live entry whose remote host has not appeared in `hosts` yet (marked away).
  const seenIds = new Set(collected.map((bot) => bot.id))
  for (const bot of Object.values(byId)) {
    if (seenIds.has(bot.id)) continue
    const home = resolveBotHomeHost(bot.id, homes)
    if (seenHostIds.has(home)) continue
    collected.push(bot)
    seenIds.add(bot.id)
  }

  return sortBotsByPriority(collected).map((bot) => {
    const homeHostId = resolveBotHomeHost(bot.id, homes)
    return {
      bot,
      homeHostId,
      away: isBotHostAway(homeHostId, hosts),
    }
  })
}

/**
 * Applies the sidebar's "Hide paused Bots" choice to New session Bot targets while browsing,
 * keeping paused Bots that are waiting on the user or finishing work and always letting search
 * match every paused Bot.
 */
export function filterNewSessionBotTargets(
  targets: readonly NewSessionBotTarget[],
  options: {
    hidePaused: boolean
    searching: boolean
    contextOf?: (entry: NewSessionBotTarget) => PausedBotVisibilityContext | undefined
  },
): NewSessionBotTarget[] {
  if (!options.hidePaused || options.searching) return [...targets]
  return filterVisibleBots(targets, { hidePaused: true, contextOf: options.contextOf }).visible
}

/**
 * Sorts pinned projects in the sidebar's pinned order:
 * 1. Entries listed in `pinnedOrder` (first occurrence wins) come first in that order.
 * 2. Remaining pinned projects follow by `pinnedAt` ascending (earliest pin first).
 * 3. Deterministic tie-breaker by project path (`localeCompare`), matching `pinnedFolders`.
 */
export function sortPinnedProjects<T extends Pick<Project, 'path' | 'pinnedAt' | 'pinScope'>>(
  projects: readonly T[],
  pinnedOrder?: readonly string[] | null,
): T[] {
  const rank = new Map<string, number>()
  if (pinnedOrder && pinnedOrder.length > 0) {
    for (const [index, key] of pinnedOrder.entries()) {
      if (!rank.has(key)) rank.set(key, index)
    }
  }
  return [...projects].sort((a, b) => {
    if (rank.size > 0) {
      const rankA = rank.get(a.path) ?? Number.POSITIVE_INFINITY
      const rankB = rank.get(b.path) ?? Number.POSITIVE_INFINITY
      if (rankA !== rankB) return rankA - rankB
    }
    const scopeA = a.pinScope === 'sidebar' ? 0 : 1
    const scopeB = b.pinScope === 'sidebar' ? 0 : 1
    if (scopeA !== scopeB) return scopeA - scopeB
    const pinnedA = a.pinnedAt ?? Number.POSITIVE_INFINITY
    const pinnedB = b.pinnedAt ?? Number.POSITIVE_INFINITY
    return pinnedA - pinnedB || a.path.localeCompare(b.path)
  })
}

function partitionProjects(
  projects: readonly Project[],
  pinnedOrder?: readonly string[] | null,
): { pinned: Project[]; recent: Project[] } {
  const pinnedRaw: Project[] = []
  const recent: Project[] = []
  for (const project of projects) {
    if (project.pinnedAt != null) pinnedRaw.push(project)
    else recent.push(project)
  }
  return {
    pinned: pinnedRaw.length > 1 ? sortPinnedProjects(pinnedRaw, pinnedOrder) : pinnedRaw,
    recent,
  }
}

function buildBotsGroup(options?: ProjectGroupsOptions): ProjectGroup | null {
  const bots = options?.bots
  if (!bots || bots.length === 0) return null
  const expanded = options.botsExpanded === true || bots.length <= BOT_COLLAPSED_LIMIT
  const visible = expanded ? bots : bots.slice(0, BOT_COLLAPSED_LIMIT)
  const items = visible.map((bot) => botItemValue(bot.id))
  if (!expanded) items.push(MORE_BOTS)
  return { value: 'bots', items }
}

/**
 * Pure group builder for the New session target picker:
 * No project, pinned & recent project groups (or per-host groups with pinned projects first when
 * unscoped across multiple hosts), optional Bot group (capped at 5 with "More Bots…" expand in
 * place), and Open project… last.
 */
export function buildProjectGroups(
  projects: readonly Project[],
  hosts: readonly ProjectMenuHost[],
  hostOfPath: (path: string) => string | null,
  scope?: string | null,
  options?: ProjectGroupsOptions,
): ProjectGroup[] {
  const botsGroup = buildBotsGroup(options)
  const pinnedOrder = options?.pinnedOrder
  if (scope !== undefined) {
    const online = hosts.some((h) => h.id === scope && h.connection.state === 'online')
    const { pinned, recent } = partitionProjects(
      projects.filter((p) => hostOfPath(p.path) === scope),
      pinnedOrder,
    )
    const scoped: ProjectGroup[] = [
      { value: 'none', items: [NO_PROJECT] },
      { value: 'pinned', items: pinned.map((p) => p.path) },
      { value: 'recent', items: recent.map((p) => p.path) },
      ...(botsGroup ? [botsGroup] : []),
      {
        value: 'open',
        items: scope === null ? [OPEN_PROJECT] : online ? [`${OPEN_ON}${scope}`] : [],
      },
    ]
    return scoped.filter((group) => group.items.length > 0)
  }
  if (hosts.length === 0) {
    const { pinned, recent } = partitionProjects(projects, pinnedOrder)
    const singleHost: ProjectGroup[] = [
      { value: 'none', items: [NO_PROJECT] },
      { value: 'pinned', items: pinned.map((p) => p.path) },
      { value: 'recent', items: recent.map((p) => p.path) },
      ...(botsGroup ? [botsGroup] : []),
      { value: 'open', items: [OPEN_PROJECT] },
    ]
    return singleHost.filter((group) => group.items.length > 0)
  }
  const of = (hostId: string | null) => {
    const { pinned, recent } = partitionProjects(
      projects.filter((p) => hostOfPath(p.path) === hostId),
      pinnedOrder,
    )
    return [...pinned, ...recent].map((p) => p.path)
  }
  const byHost: ProjectGroup[] = [
    { value: 'host:', hostId: null, items: of(null) },
    ...hosts.map((h): ProjectGroup => ({ value: `host:${h.id}`, hostId: h.id, items: of(h.id) })),
  ]
  return [
    { value: 'none', items: [NO_PROJECT] },
    ...byHost.filter((group) => group.items.length > 0),
    ...(botsGroup ? [botsGroup] : []),
    {
      value: 'open',
      items: [
        OPEN_PROJECT,
        ...hosts.filter((h) => h.connection.state === 'online').map((h) => `${OPEN_ON}${h.id}`),
      ],
    },
  ]
}

export interface ProjectMenuSearchInput {
  value: string
  query: string
  contains: (text: string, query: string) => boolean
  botById: ReadonlyMap<string, Pick<BotView, 'name' | 'handle'>>
  botHostName?: (botId: string) => string
  projectSearchText: (value: string) => string
}

/**
 * Matches a target picker item against the search query:
 * - Open project… items stay pinned at the bottom.
 * - "More Bots…" is hidden while a search query is active.
 * - Bot rows match Bot name, `@handle`, raw handle, and (in multi-host) home host name.
 * - Project / No project rows delegate to `projectSearchText`.
 */
export function matchesProjectMenuItem(input: ProjectMenuSearchInput): boolean {
  const { value, query, contains, botById, botHostName, projectSearchText } = input
  if (value === OPEN_PROJECT || value.startsWith(OPEN_ON)) return true
  if (value === MORE_BOTS) return query.trim().length === 0
  const botId = parseBotItemValue(value)
  if (botId !== null) {
    const bot = botById.get(botId)
    if (!bot) return false
    const hostText = botHostName ? botHostName(botId) : ''
    return contains(`${bot.name} @${bot.handle} ${bot.handle} ${hostText}`, query)
  }
  return contains(projectSearchText(value), query)
}
