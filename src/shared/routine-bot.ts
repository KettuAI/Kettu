// Pure host-scoped Bot resolution for routines across local and paired remote hosts.
// Keeps local and remote Bots strictly isolated by `(hostId, rawBotId)` and ensures "Removed Bot"
// is only reported after the routine's own host has successfully loaded its full Bot list.

import { hostOfScopedBotId, scopedBotIdForHost } from './bot-sidebar-dedupe'

const BOT_HOST_PREFIX = 'kettu-host:'

export type RoutineBotLookupStatus = 'none' | 'resolved' | 'loading' | 'offline' | 'missing'

export interface RoutineBotResolution<TBot> {
  /**
   * - `'none'`: routine is not bound to a Bot.
   * - `'resolved'`: matching Bot found strictly on the routine's own host.
   * - `'loading'`: routine's host has not completed a full `bots.list` load yet, is currently
   *   reloading it, or its latest load failed — do not report "Removed Bot".
   * - `'offline'`: routine's remote host is currently offline/away and no cached Bot exists for
   *   `(hostId, botId)` — do not report "Removed Bot".
   * - `'missing'`: routine's host is online, has completed loading its Bot list without error,
   *   and the Bot does not exist on that host (or `botId` is scoped to a different host).
   */
  status: RoutineBotLookupStatus
  /** Resolved Bot on the routine's own host, or null when unbound/unresolved. */
  bot: TBot | null
  /** Canonical renderer-scoped Bot ID for `(hostId, botId)` when valid for `hostId`, else null. */
  scopedBotId: string | null
  /** True only when `status === 'missing'` and it is safe to show the "Removed Bot" state. */
  missingBot: boolean
}

export interface ResolveRoutineBotInput<TBot extends { id: string }> {
  /** Host that owns the routine (`null` for this computer, or paired remote host ID). */
  hostId: string | null
  /** Routine's bound `botId` (raw ID or host-qualified `kettu-host:<hostId>:<rawId>`). */
  botId: string | null | undefined
  /** Bots indexed by renderer-scoped key (`useBotsStore.byId`). */
  byId: Readonly<Record<string, TBot>>
  /** Optional home host index (`useBotsStore.homes`) for strict ownership verification. */
  homes?: Readonly<Record<string, string | null>>
  /** Whether the routine's host has completed at least one full `bots.list` load. */
  botsLoaded: boolean
  /** Whether a `bots.list` load for the routine's host is currently in flight. */
  botsLoading?: boolean
  /** Whether the latest `bots.list` load for the routine's host ended in an error. */
  botsError?: boolean
  /** Whether the routine's remote host (`hostId !== null`) is currently offline/away. */
  hostOffline?: boolean
}

export interface RoutineBotHostsToLoadInput {
  /** Narrowed window host (`null` = local, `string` = remote, `undefined` = all hosts). */
  windowHostId: string | null | undefined
  /** Whether the narrowed window host is offline/away. */
  windowHostAway: boolean
  /** Routines currently displayed on the Routines page. */
  routines: readonly { id: string; botId?: string | null }[]
  /** Resolves each routine's owning host (`routineHost(id)`). */
  hostOfRoutine: (routineId: string) => string | null
  /** Hosts that have already completed a full `bots.list` load (`''` for local). */
  loadedHosts?: Readonly<Record<string, true>>
  /** Hosts with a `bots.list` load currently in flight (`''` for local). */
  loadingHosts?: Readonly<Record<string, true>>
  /** Returns true when a remote host (`hostId !== null`) is currently offline/away. */
  isHostOffline?: (hostId: string) => boolean
}

/**
 * Normalizes a routine's `botId` to the canonical renderer-scoped Bot key for `hostId`:
 * - Bare raw IDs scope to `hostId` (`raw` when `hostId === null`, `kettu-host:<hostId>:<raw>` otherwise).
 * - Host-qualified IDs matching `hostId` normalize idempotently to `kettu-host:<hostId>:<raw>`.
 * - Malformed `kettu-host:` strings or IDs qualified for a different host return `null` so a
 *   cross-host Bot reference can never silently match another host's Bot with the same raw ID.
 */
export function scopedRoutineBotId(
  hostId: string | null,
  botId: string | null | undefined,
): string | null {
  if (!botId) return null
  let cur = botId
  while (cur.startsWith(BOT_HOST_PREFIX)) {
    const embedded = hostOfScopedBotId(cur)
    if (embedded === null || embedded !== hostId) return null
    cur = cur.slice(BOT_HOST_PREFIX.length + embedded.length + 1)
  }
  if (!cur) return null
  return scopedBotIdForHost(hostId, cur)
}

/**
 * Strictly checks whether a routine on `routineHostId` with `routineBotId` belongs to the Bot
 * `(botHostId, botId)`. Accepts raw or host-qualified IDs on either side while preventing any
 * cross-host collision when synced Bots share a raw ID across computers.
 */
export function routineBelongsToBot(
  routineHostId: string | null,
  routineBotId: string | null | undefined,
  botHostId: string | null,
  botId: string | null | undefined,
): boolean {
  if (routineHostId !== botHostId) return false
  const routineKey = scopedRoutineBotId(routineHostId, routineBotId)
  const targetKey = scopedRoutineBotId(botHostId, botId)
  return routineKey !== null && routineKey === targetKey
}

/**
 * Resolves a routine's bound Bot strictly on the routine's own host (`hostId`), distinguishing
 * resolved Bots, in-flight/unloaded hosts, offline remote hosts, and genuinely missing Bots.
 */
export function resolveRoutineBot<TBot extends { id: string }>(
  input: ResolveRoutineBotInput<TBot>,
): RoutineBotResolution<TBot> {
  const {
    hostId,
    botId,
    byId,
    homes,
    botsLoaded,
    botsLoading = false,
    botsError = false,
    hostOffline = false,
  } = input
  if (!botId) {
    return { status: 'none', bot: null, scopedBotId: null, missingBot: false }
  }
  const scopedBotId = scopedRoutineBotId(hostId, botId)
  if (scopedBotId === null) {
    return { status: 'missing', bot: null, scopedBotId: null, missingBot: true }
  }
  const candidate = Object.hasOwn(byId, scopedBotId) ? byId[scopedBotId] : undefined
  if (candidate) {
    const candidateHome =
      homes && Object.hasOwn(homes, scopedBotId)
        ? (homes[scopedBotId] ?? null)
        : hostOfScopedBotId(candidate.id)
    if (candidateHome === hostId) {
      return { status: 'resolved', bot: candidate, scopedBotId, missingBot: false }
    }
  }
  if (hostId !== null && hostOffline) {
    return { status: 'offline', bot: null, scopedBotId, missingBot: false }
  }
  if (!botsLoaded || botsLoading || botsError) {
    return { status: 'loading', bot: null, scopedBotId, missingBot: false }
  }
  return { status: 'missing', bot: null, scopedBotId, missingBot: true }
}

/**
 * Computes the unique, sorted list of online hosts whose full Bot lists the Routines page should
 * ensure are loaded (`null` represents this computer). Skips offline remote hosts, already-loaded
 * hosts, and hosts with a load already in flight.
 */
export function routineBotHostsToLoad(input: RoutineBotHostsToLoadInput): (string | null)[] {
  const {
    windowHostId,
    windowHostAway,
    routines,
    hostOfRoutine,
    loadedHosts,
    loadingHosts,
    isHostOffline,
  } = input
  const keys = new Set<string>()
  const consider = (hostId: string | null) => {
    if (hostId !== null && isHostOffline?.(hostId)) return
    const key = hostId ?? ''
    if (loadedHosts && key in loadedHosts) return
    if (loadingHosts && key in loadingHosts) return
    keys.add(key)
  }
  if (windowHostId !== undefined && !windowHostAway) {
    consider(windowHostId)
  }
  for (const routine of routines) {
    if (!routine.botId) continue
    consider(hostOfRoutine(routine.id))
  }
  return [...keys].sort().map((key) => (key === '' ? null : key))
}
