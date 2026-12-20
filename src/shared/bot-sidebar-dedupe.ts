// Pure cross-host sidebar Bot deduplication and offline synced-backup synthesis.

import { botSyncMode, DEFAULT_BOT_LIMITS, isBlankBotClone, type BotView } from './bots'
import type { SyncedRemoteBotBackup } from './config-sync'

const BOT_HOST_PREFIX = 'kettu-host:'

const BOT_STATUS_PRIORITY = { needs_you: 0, running: 1, idle: 2, paused: 3 } as const

/** Extracts the embedded remote host ID from a renderer-scoped Bot ID, or null for bare local IDs. */
export function hostOfScopedBotId(scopedId: string): string | null {
  if (!scopedId.startsWith(BOT_HOST_PREFIX)) return null
  const sep = scopedId.indexOf(':', BOT_HOST_PREFIX.length)
  if (sep <= BOT_HOST_PREFIX.length || sep + 1 >= scopedId.length) return null
  return scopedId.slice(BOT_HOST_PREFIX.length, sep)
}

function resolveBotHome(
  botId: string,
  homes: Readonly<Record<string, string | null>>,
): string | null {
  return hostOfScopedBotId(botId) ?? (Object.hasOwn(homes, botId) ? (homes[botId] ?? null) : null)
}

/** Strips any `kettu-host:<hostId>:` scope prefix from a Bot key. */
export function rawBotIdFromKey(scopedId: string): string {
  let cur = scopedId
  while (cur.startsWith(BOT_HOST_PREFIX)) {
    const sep = cur.indexOf(':', BOT_HOST_PREFIX.length)
    if (sep <= BOT_HOST_PREFIX.length || sep + 1 >= cur.length) break
    cur = cur.slice(sep + 1)
  }
  return cur
}

/** Formats a renderer-scoped Bot ID for a remote host (or bare ID when `hostId` is null). */
export function scopedBotIdForHost(hostId: string | null, rawId: string): string {
  return hostId === null ? rawId : `${BOT_HOST_PREFIX}${hostId}:${rawId}`
}

/**
 * Builds a minimal read-only `BotView` placeholder for an offline single-host Bot whose Home Host
 * has not yet connected in this session, using the encrypted backup cached by E2EE config sync.
 */
export function synthesizeOfflineBackupBotView(
  backup: SyncedRemoteBotBackup,
  hostId: string,
): BotView {
  return {
    id: scopedBotIdForHost(hostId, backup.id),
    name: backup.name,
    handle: backup.handle,
    description: backup.description,
    avatar: structuredClone(backup.avatar),
    agentId: backup.agentId,
    model: backup.model,
    effort: backup.effort,
    grants: [],
    limits: { ...DEFAULT_BOT_LIMITS },
    paused: false,
    mainSessionId: null,
    chats: [],
    syncMode: backup.syncMode,
    ...(backup.homeClaimedAt !== undefined ? { homeClaimedAt: backup.homeClaimedAt } : {}),
    createdAt: backup.updatedAt,
    updatedAt: backup.updatedAt,
    roleMarkdown: '',
    authorizedHosts: [],
    unassignedTargetPolicy: 'ask',
    targetMode: 'local',
    targets: [],
    scope: { level: 'read', web: false },
    status: 'idle',
    unread: false,
    activeCount: 0,
    needsYouCount: 0,
    pendingHostCount: 0,
    todayCount: 0,
    memoryCount: 0,
    lastActivityAt: backup.updatedAt,
  }
}

export interface VisibleHostBotsInput {
  byId: Readonly<Record<string, BotView>>
  homes: Readonly<Record<string, string | null>>
  hostId: string | null
  remoteBotBackups?: readonly SyncedRemoteBotBackup[]
  /** True when `hostId` is a remote host currently offline/away. */
  away?: boolean
}

/**
 * Returns the deduplicated Bots to display under `hostId`:
 * 1. Hides relocated legacy copies (`bot.relocatedTo`) whenever an active instance with the same
 *    raw Bot ID exists on another host.
 * 2. Hides blank single-host clones left over from older persona sync when another host holds the
 *    canonical single-host Bot with the same raw ID.
 * 3. For an offline remote host, synthesizes read-only entries from `remoteBotBackups` for any
 *    single-host Bot owned by that host not yet present in `byId`, so users can view offline
 *    status and explicitly take over locally even after a cold restart.
 */
export function visibleBotsForHost(input: VisibleHostBotsInput): BotView[] {
  const { byId, homes, hostId, remoteBotBackups = [], away = false } = input
  const allBots = Object.values(byId)

  // Group all known Bots by raw ID to detect canonical single-host owners across hosts.
  const peersByRawId = new Map<string, Array<{ bot: BotView; home: string | null }>>()
  for (const bot of allBots) {
    const rawId = rawBotIdFromKey(bot.id)
    const home = resolveBotHome(bot.id, homes)
    const list = peersByRawId.get(rawId)
    if (list) list.push({ bot, home })
    else peersByRawId.set(rawId, [{ bot, home }])
  }

  const hostBots: BotView[] = []
  const seenRawIds = new Set<string>()

  for (const bot of allBots) {
    const home = resolveBotHome(bot.id, homes)
    if (home !== hostId) continue
    const rawId = rawBotIdFromKey(bot.id)
    const peers = peersByRawId.get(rawId) ?? []
    const otherPeers = peers.filter((p) => p.home !== hostId)

    if (otherPeers.length > 0 && botSyncMode(bot) === 'single_host') {
      const hasActiveOther = otherPeers.some(
        (p) => !p.bot.relocatedTo && botSyncMode(p.bot) === 'single_host',
      )
      // Hide a relocated former-host copy once the new Home Host's live instance is visible.
      if (bot.relocatedTo && hasActiveOther) {
        continue
      }
      // Hide a blank legacy clone on this host if another host holds an active canonical copy.
      const hasNonBlankOther = otherPeers.some(
        (p) =>
          !p.bot.relocatedTo &&
          botSyncMode(p.bot) === 'single_host' &&
          !isBlankBotClone(p.bot, p.bot.todayCount > 0 || p.bot.activeCount > 0),
      )
      if (
        !bot.relocatedTo &&
        isBlankBotClone(bot, bot.todayCount > 0 || bot.activeCount > 0) &&
        hasNonBlankOther
      ) {
        continue
      }
    }

    hostBots.push(bot)
    seenRawIds.add(rawId)
  }

  // Synthesize offline single-host backups owned by this offline remote host when not yet loaded.
  if (hostId !== null && away && remoteBotBackups.length > 0) {
    for (const backup of remoteBotBackups) {
      if (backup.syncMode !== 'single_host') continue
      if (backup.homeHostId !== hostId) continue
      if (seenRawIds.has(backup.id)) continue
      // Skip if this computer already hosts an active local instance of this Bot.
      const peers = peersByRawId.get(backup.id) ?? []
      if (peers.some((p) => p.home === null && !p.bot.relocatedTo)) continue
      hostBots.push(synthesizeOfflineBackupBotView(backup, hostId))
      seenRawIds.add(backup.id)
    }
  }

  return hostBots
}

/** Returns Bots sorted by priority (`needs_you` > `running` > `idle` > `paused`), then recency. */
export function sortBotsByPriority(bots: readonly BotView[]): BotView[] {
  return [...bots].sort((a, b) => {
    const r = BOT_STATUS_PRIORITY[a.status] - BOT_STATUS_PRIORITY[b.status]
    if (r !== 0) return r
    return (b.lastActivityAt ?? b.createdAt) - (a.lastActivityAt ?? a.createdAt)
  })
}

/**
 * Returns the deduplicated Bots living on `hostId`, sorted by status priority then recency.
 * Used by host-scoped Settings > Bots and other host-filtered Bot pickers.
 */
export function sortedBotsForHost(input: VisibleHostBotsInput): BotView[] {
  return sortBotsByPriority(visibleBotsForHost(input))
}
