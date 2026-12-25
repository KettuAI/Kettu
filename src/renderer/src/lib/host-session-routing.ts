// Host ownership tracking and strict routing resolution for renderer session requests.
// Extracted from `host.ts` so remote session host isolation, local-session ownership tracking,
// and strict no-silent-local-fallback rules stay self-contained and easy to test.

import { PortRequestError } from '@shared/port-rpc'
import { hostOfSessionKey, rawSessionId } from '@shared/session-keys'

/**
 * Remote hosts that own a bare session ID (`bareSessionId -> Set<hostId>`), used for legacy
 * bare-ID routing and ambiguity detection. Scoped `kettu-host:<hostId>:<rawId>` keys always
 * carry their own host directly and never collide here.
 */
const remoteSessionHosts = new Map<string, Set<string>>()

/** Session IDs confirmed to belong to this computer (`hostId === null`). */
const knownLocalSessions = new Set<string>()

/** Whether this computer currently has at least one paired remote host configured. */
let hasPairedRemotes: () => boolean = () => false

/** Tells session routing whether paired remote hosts exist (false = single-host invariance). */
export function followPairedRemoteHosts(test: () => boolean): void {
  hasPairedRemotes = test
}

/** Whether paired remote hosts exist in the current window. */
export function hasPairedRemoteHosts(): boolean {
  return hasPairedRemotes()
}

/** Structured error thrown when a session's owning host cannot be determined. */
export function sessionHostUnknownError(): PortRequestError {
  return new PortRequestError({
    code: 'host_unknown',
    message: 'Could not determine which computer this session belongs to.',
  })
}

/** Records session IDs confirmed to live on this computer (`hostId === null`). */
export function learnLocalSessions(sessionIds: Iterable<string>): void {
  for (const sessionId of sessionIds) {
    if (!sessionId || hostOfSessionKey(sessionId) !== null) continue
    knownLocalSessions.add(sessionId)
  }
}

/** Records sessions learned from `hostId` (scoped keys carry their host; bare keys track remote hosts). */
export function learnRemoteSessionHosts(hostId: string, sessionIds: Iterable<string>): void {
  for (const sessionId of sessionIds) {
    if (!sessionId) continue
    const embedded = hostOfSessionKey(sessionId)
    if (embedded !== null) continue
    let hosts = remoteSessionHosts.get(sessionId)
    if (!hosts) {
      hosts = new Set()
      remoteSessionHosts.set(sessionId, hosts)
    }
    hosts.add(hostId)
  }
}

/** Forgets one session's host ownership entry (local or remote). */
export function forgetOneSessionHost(sessionId: string): void {
  if (!sessionId) return
  const embedded = hostOfSessionKey(sessionId)
  if (embedded !== null) {
    const raw = rawSessionId(sessionId)
    const hosts = remoteSessionHosts.get(raw)
    if (hosts) {
      hosts.delete(embedded)
      if (hosts.size === 0) remoteSessionHosts.delete(raw)
    }
    return
  }
  knownLocalSessions.delete(sessionId)
  remoteSessionHosts.delete(sessionId)
}

/**
 * Raw `bot.homeHostId` recorded on each `bot_work` session (in the session host's own
 * perspective: null for a same-host Bot, or a paired host ID for a cross-host Bot), used when
 * qualifying `entry.from.bot.id` on paged history, patches, or historical entries without
 * `from.hostId`.
 */
export const sessionBotHomeHosts = new Map<string, string | null>()

/** Forgets a session the host removed. */
export function forgetSessionHost(sessionId: string): void {
  forgetOneSessionHost(sessionId)
  sessionBotHomeHosts.delete(sessionId)
}

/** Forgets all bare remote session host entries learned for `hostId` without touching other hosts. */
export function forgetAllHostSessions(hostId: string): void {
  for (const [sessionId, hosts] of remoteSessionHosts) {
    hosts.delete(hostId)
    if (hosts.size === 0) remoteSessionHosts.delete(sessionId)
  }
  for (const sessionId of [...sessionBotHomeHosts.keys()]) {
    if (hostOfSessionKey(sessionId) === hostId || lookupSessionHost(sessionId) === hostId) {
      sessionBotHomeHosts.delete(sessionId)
    }
  }
}

/**
 * Resolves the owning host of `sessionId`:
 * - Scoped `kettu-host:<hostId>:<rawId>` -> `<hostId>` (always unambiguous)
 * - Known local bare ID -> `null`
 * - Unambiguously learned bare remote ID -> `<hostId>`
 * - Ambiguous bare ID (owned by multiple remote hosts) -> `undefined`
 * - Unknown bare ID with paired remote hosts present -> `undefined` (NEVER silently falls back to local!)
 * - Unknown bare ID with NO paired remote hosts (single-host mode) -> `null` (unchanged behavior)
 */
export function resolveSessionHost(sessionId: string): string | null | undefined {
  if (!sessionId) return undefined
  const embedded = hostOfSessionKey(sessionId)
  if (embedded !== null) return embedded
  if (knownLocalSessions.has(sessionId)) return null
  const hosts = remoteSessionHosts.get(sessionId)
  if (hosts && hosts.size === 1) {
    return hosts.values().next().value!
  }
  if (hosts && hosts.size > 1) return undefined
  return hasPairedRemotes() ? undefined : null
}

/**
 * Best-effort host lookup returning `string` for a known remote host, else `null` (for local or
 * unknown). Routing paths MUST use `resolveSessionHost` instead so unknown hosts never silently
 * fall back to local.
 */
export function lookupSessionHost(sessionId: string): string | null {
  const resolved = resolveSessionHost(sessionId)
  return typeof resolved === 'string' ? resolved : null
}

/**
 * Learns confirmed local session IDs from a local agent-host RPC result so strict multi-host
 * routing continues to route those local sessions to this computer.
 */
export function learnLocalResultSessions(method: string, result: unknown): void {
  if (typeof result !== 'object' || result === null) return
  if (method === 'sessions.list' && Array.isArray(result)) {
    const ids: string[] = []
    for (const item of result) {
      const id = (item as { id?: unknown } | null)?.id
      if (typeof id === 'string') ids.push(id)
    }
    learnLocalSessions(ids)
    return
  }
  if (method === 'sessions.create') {
    const id = (result as { id?: unknown }).id
    if (typeof id === 'string') learnLocalSessions([id])
    return
  }
  if (method === 'sessions.summary') {
    const record = result as { summary?: { id?: unknown }; related?: unknown }
    const ids: string[] = []
    if (typeof record.summary?.id === 'string') ids.push(record.summary.id)
    if (Array.isArray(record.related)) {
      for (const item of record.related) {
        const id = (item as { id?: unknown } | null)?.id
        if (typeof id === 'string') ids.push(id)
      }
    }
    learnLocalSessions(ids)
    return
  }
  if (method === 'sessions.listArchived') {
    const items = (result as { items?: unknown }).items
    if (!Array.isArray(items)) return
    const ids: string[] = []
    for (const item of items) {
      const id = (item as { summary?: { id?: unknown } } | null)?.summary?.id
      if (typeof id === 'string') ids.push(id)
    }
    learnLocalSessions(ids)
    return
  }
  if (method === 'sessions.search') {
    const hits = (result as { hits?: unknown }).hits
    if (!Array.isArray(hits)) return
    const ids: string[] = []
    for (const hit of hits) {
      const id = (hit as { sessionId?: unknown } | null)?.sessionId
      if (typeof id === 'string') ids.push(id)
    }
    learnLocalSessions(ids)
    return
  }
  if (method === 'sessions.open' || method === 'sessions.snapshot') {
    const sid = (result as { session?: { id?: unknown } }).session?.id
    if (typeof sid === 'string') learnLocalSessions([sid])
    return
  }
  if (method === 'sessions.get') {
    const record = result as { id?: unknown; session?: { id?: unknown } }
    const sid = typeof record.session?.id === 'string' ? record.session.id : record.id
    if (typeof sid === 'string') learnLocalSessions([sid])
    return
  }
  if (method.startsWith('bots.')) {
    const ids: string[] = []
    const collectBot = (bot: unknown): void => {
      const item = bot as { mainSessionId?: unknown; chats?: unknown } | null
      if (typeof item?.mainSessionId === 'string') ids.push(item.mainSessionId)
      if (Array.isArray(item?.chats)) {
        for (const chat of item.chats) {
          const sid = (chat as { sessionId?: unknown } | null)?.sessionId
          if (typeof sid === 'string') ids.push(sid)
        }
      }
    }
    const record = result as {
      bot?: unknown
      bots?: unknown
      chats?: unknown
      sessionId?: unknown
      botSessionId?: unknown
      request?: { escalatedSessionId?: unknown }
      requests?: unknown
    }
    if (Array.isArray(record.bots)) for (const bot of record.bots) collectBot(bot)
    else collectBot(record.bot ?? result)
    if (Array.isArray(record.chats)) collectBot({ chats: record.chats })
    if (typeof record.botSessionId === 'string') ids.push(record.botSessionId)
    if (typeof record.sessionId === 'string' && record.bot) ids.push(record.sessionId)
    if (typeof record.request?.escalatedSessionId === 'string') {
      ids.push(record.request.escalatedSessionId)
    }
    if (Array.isArray(record.requests)) {
      for (const req of record.requests) {
        const sid = (req as { escalatedSessionId?: unknown } | null)?.escalatedSessionId
        if (typeof sid === 'string') ids.push(sid)
      }
    }
    learnLocalSessions(ids)
  }
}

/**
 * Resolves strict session routing for `host()`: returns `undefined` when a session-keyed method's
 * owning host cannot be determined (so `host()` rejects with `host_unknown` instead of silently
 * falling back to local), or delegates to `fallbackRoute` for non-session-routed methods.
 */
export function resolveStrictMethodRoute(
  method: string,
  params: unknown,
  fallbackRoute: (method: string, params: unknown) => string | null,
): string | null | undefined {
  const fields = (params ?? {}) as Record<string, unknown>
  if (
    !method.startsWith('artifacts.') &&
    !method.startsWith('routines.') &&
    !method.startsWith('tasks.') &&
    !method.startsWith('agentInbox.') &&
    !method.startsWith('bots.') &&
    !method.startsWith('memory.') &&
    !(method.startsWith('files.') && typeof fields.projectPath === 'string')
  ) {
    if (typeof fields.sessionId === 'string') return resolveSessionHost(fields.sessionId)
    if (typeof fields.parentId === 'string' && typeof fields.projectPath !== 'string') {
      return resolveSessionHost(fields.parentId)
    }
  }
  return fallbackRoute(method, params)
}

const SESSION_ID_STRING_KEYS: ReadonlySet<string> = new Set([
  'sessionId',
  'parentId',
  'originSessionId',
  'sourceSessionId',
  'grantSessionId',
  'targetSessionId',
  'workSessionId',
  'botSessionId',
])

const SESSION_ID_ARRAY_KEYS: ReadonlySet<string> = new Set([
  'sessionIds',
  'opened',
  'excludeIds',
  'keep',
])

/**
 * Strips `kettu-host:<hostId>:` prefixes from outbound session-ID parameter fields before sending
 * to a remote host so wire messages always carry raw host-native session IDs.
 * Returns `undefined` when `key` is not a session-ID parameter field.
 */
export function stripRemoteSessionParam(method: string, key: string, value: unknown): unknown {
  if (typeof value === 'string' && SESSION_ID_STRING_KEYS.has(key)) {
    return rawSessionId(value)
  }
  if (
    Array.isArray(value) &&
    (SESSION_ID_ARRAY_KEYS.has(key) || (key === 'order' && method === 'projects.setSessionSort'))
  ) {
    return value.map((item) => (typeof item === 'string' ? rawSessionId(item) : item))
  }
  return undefined
}
