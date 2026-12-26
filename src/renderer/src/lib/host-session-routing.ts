// Host ownership tracking and strict routing resolution for renderer session requests.
// Extracted from `host.ts` so remote session host isolation, proven vs. hinted ownership,
// read-only local fallback probing, and strict no-silent-local-fallback rules stay self-contained.

import { PortRequestError } from '@shared/port-rpc'
import { hostOfSessionKey, rawSessionId, sessionKey } from '@shared/session-keys'
import { hostOfPath } from './host-paths'

/**
 * Remote hosts that have PROVEN they own a bare session ID (via `sessions.list`, `sessions.summary`,
 * `sessions.open`/`snapshot`, `session.summary`, `session.patches`, or explicit host-scoped hydration).
 * Scoped `kettu-host:<hostId>:<rawId>` keys carry their host directly and never collide here.
 */
const provenRemoteSessionHosts = new Map<string, Set<string>>()

/**
 * Remote hosts that merely MENTIONED a bare session ID (via `agentInbox`, `sessions.search`, or
 * Bot payloads like `botSessionId`/`escalatedSessionId`). Never overrides or creates ambiguity
 * against a proven local or remote owner.
 */
const hintedRemoteSessionHosts = new Map<string, Set<string>>()

/** Session IDs confirmed to belong to this computer (`hostId === null`). */
const knownLocalSessions = new Set<string>()

/** In-flight read-only local `sessions.summary` probes deduplicated by bare session ID. */
const localProbesInFlight = new Map<string, Promise<unknown>>()

/** Whether this computer currently has at least one paired remote host configured. */
let hasPairedRemotes: () => boolean = () => false

/** Whether `hostId` is a paired remote host this window connects to. */
let isKnownRemoteHost: (hostId: string) => boolean = () => true

/** Tells session routing whether paired remote hosts exist (false = single-host invariance). */
export function followPairedRemoteHosts(test: () => boolean): void {
  hasPairedRemotes = test
}

/** Tells record-host resolution which paired remote host IDs this window connects to. */
export function setKnownRemoteHostCheck(test: (hostId: string) => boolean): void {
  isKnownRemoteHost = test
}

/**
 * Translates a target/work host ID recorded on `originHostId` (`null` for this computer) into this
 * window's host perspective (`null` for this computer, or the target paired host ID).
 */
export function resolveRecordTargetHost(
  originHostId: string | null,
  recordedTargetHostId: string | null | undefined,
): string | null {
  if (recordedTargetHostId === null || recordedTargetHostId === undefined) return originHostId
  if (originHostId === null) return recordedTargetHostId
  return isKnownRemoteHost(recordedTargetHostId) ? recordedTargetHostId : null
}

/**
 * Normalizes a session ID carried in a record or UI entry into the renderer's store key (`byId` /
 * `replicas`) for `hostId`: local sessions stay bare; remote sessions use `kettu-host:<hostId>:<rawId>`.
 */
export function sessionKeyForHost(
  sessionId: string | null | undefined,
  hostId: string | null,
): string | null {
  if (!sessionId) return null
  if (hostId === null || hostOfSessionKey(sessionId) !== null) return sessionId
  return sessionKey(hostId, sessionId)
}

/**
 * Normalizes `(sessionId, projectPath)` at session-open boundaries so a bare session ID paired
 * with an explicit remote `projectPath` never opens a mismatched bare pane.
 */
export function normalizeOpenSessionId(sessionId: string, projectPath: string): string {
  if (!sessionId || hostOfSessionKey(sessionId) !== null) return sessionId
  const pathHost = hostOfPath(projectPath)
  return pathHost !== null ? sessionKey(pathHost, sessionId) : sessionId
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

/**
 * Raw `bot.homeHostId` recorded on each `bot_work` session (in the session host's own
 * perspective: null for a same-host Bot, or a paired host ID for a cross-host Bot), used when
 * qualifying `entry.from.bot.id` on paged history, patches, or historical entries without
 * `from.hostId`.
 */
export const sessionBotHomeHosts = new Map<string, string | null>()

/** Records session IDs confirmed to live on this computer (`hostId === null`). */
export function learnLocalSessions(sessionIds: Iterable<string>): void {
  for (const sessionId of sessionIds) {
    if (!sessionId || hostOfSessionKey(sessionId) !== null) continue
    knownLocalSessions.add(sessionId)
    hintedRemoteSessionHosts.delete(sessionId)
  }
}

/**
 * Marks a session as owned by this computer and removes stale remote ownership entries
 * (only `oldRemoteHostId` when specified, otherwise all remote entries for that bare ID).
 */
export function markSessionLocal(sessionId: string, oldRemoteHostId?: string | null): void {
  if (!sessionId) return
  const raw = rawSessionId(sessionId)
  if (!raw) return
  if (typeof oldRemoteHostId === 'string') {
    deleteHostFromMap(provenRemoteSessionHosts, raw, oldRemoteHostId)
    deleteHostFromMap(hintedRemoteSessionHosts, raw, oldRemoteHostId)
  } else {
    provenRemoteSessionHosts.delete(raw)
    hintedRemoteSessionHosts.delete(raw)
  }
  knownLocalSessions.add(raw)
}

/**
 * Records proven remote session ownership for `hostId` (from summaries, snapshots, lists,
 * patches, or explicit host-scoped hydration). Clears any prior mere-mention hints.
 */
export function learnRemoteSessionHosts(hostId: string, sessionIds: Iterable<string>): void {
  for (const sessionId of sessionIds) {
    if (!sessionId) continue
    const embedded = hostOfSessionKey(sessionId)
    if (embedded !== null && embedded !== hostId) continue
    const raw = embedded !== null ? rawSessionId(sessionId) : sessionId
    if (!raw) continue
    let hosts = provenRemoteSessionHosts.get(raw)
    if (!hosts) {
      hosts = new Set()
      provenRemoteSessionHosts.set(raw, hosts)
    }
    hosts.add(hostId)
    hintedRemoteSessionHosts.delete(raw)
  }
}

/**
 * Records a non-authoritative mention of `sessionId` arriving from `hostId` (e.g. an Agent Inbox
 * item, search hit, or Bot reference). Ignored whenever a proven local or remote owner is already
 * known so a mention on host A never adds a second owner to a session proven to run on host B.
 */
export function hintRemoteSessionHosts(hostId: string, sessionIds: Iterable<string>): void {
  for (const sessionId of sessionIds) {
    if (!sessionId || hostOfSessionKey(sessionId) !== null) continue
    if (knownLocalSessions.has(sessionId) || provenRemoteSessionHosts.has(sessionId)) continue
    let hosts = hintedRemoteSessionHosts.get(sessionId)
    if (!hosts) {
      hosts = new Set()
      hintedRemoteSessionHosts.set(sessionId, hosts)
    }
    hosts.add(hostId)
  }
}

function deleteHostFromMap(map: Map<string, Set<string>>, key: string, hostId: string): void {
  const hosts = map.get(key)
  if (!hosts) return
  hosts.delete(hostId)
  if (hosts.size === 0) map.delete(key)
}

/**
 * Forgets session ownership. When `hostId` is given (`null` for local, or a remote host ID),
 * removes ONLY that computer's ownership so a session moved between computers is not lost when
 * the previous computer reports removal.
 */
export function forgetSessionHost(sessionId: string, hostId?: string | null): void {
  if (!sessionId) return
  const embedded = hostOfSessionKey(sessionId)
  const raw = embedded !== null ? rawSessionId(sessionId) : sessionId
  const targetHost = hostId !== undefined ? hostId : embedded !== null ? embedded : undefined

  if (targetHost === null) {
    knownLocalSessions.delete(raw)
    if (!provenRemoteSessionHosts.has(raw) && !hintedRemoteSessionHosts.has(raw)) {
      sessionBotHomeHosts.delete(sessionId)
    }
    return
  }
  if (typeof targetHost === 'string') {
    deleteHostFromMap(provenRemoteSessionHosts, raw, targetHost)
    deleteHostFromMap(hintedRemoteSessionHosts, raw, targetHost)
    if (
      !knownLocalSessions.has(raw) &&
      !provenRemoteSessionHosts.has(raw) &&
      !hintedRemoteSessionHosts.has(raw)
    ) {
      sessionBotHomeHosts.delete(sessionId)
    }
    return
  }
  knownLocalSessions.delete(raw)
  provenRemoteSessionHosts.delete(raw)
  hintedRemoteSessionHosts.delete(raw)
  sessionBotHomeHosts.delete(sessionId)
}

/** Forgets all bare remote session host entries learned for `hostId` without touching other hosts. */
export function forgetAllHostSessions(hostId: string): void {
  for (const [sessionId, hosts] of provenRemoteSessionHosts) {
    hosts.delete(hostId)
    if (hosts.size === 0) provenRemoteSessionHosts.delete(sessionId)
  }
  for (const [sessionId, hosts] of hintedRemoteSessionHosts) {
    hosts.delete(hostId)
    if (hosts.size === 0) hintedRemoteSessionHosts.delete(sessionId)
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
 * - Single proven remote owner -> `<hostId>` (ignores any mere mentions on other hosts)
 * - Multiple proven remote owners -> `undefined` (ambiguous)
 * - Single hinted remote owner (no proven owner yet) -> `<hostId>`
 * - Unknown bare ID with paired remote hosts present -> `undefined` (caller must probe local read-only or reject)
 * - Unknown bare ID with NO paired remote hosts (single-host mode) -> `null` (unchanged behavior)
 */
export function resolveSessionHost(sessionId: string): string | null | undefined {
  if (!sessionId) return undefined
  const embedded = hostOfSessionKey(sessionId)
  if (embedded !== null) return embedded
  if (knownLocalSessions.has(sessionId)) return null
  const proven = provenRemoteSessionHosts.get(sessionId)
  if (proven && proven.size === 1) return proven.values().next().value!
  if (proven && proven.size > 1) return undefined
  const hinted = hintedRemoteSessionHosts.get(sessionId)
  if (hinted && hinted.size === 1) return hinted.values().next().value!
  if (hinted && hinted.size > 1) return undefined
  return hasPairedRemotes() ? undefined : null
}

/**
 * Best-effort host lookup returning `string` for a known remote host, else `null`.
 * Routing paths MUST use `resolveSessionHost` instead so unknown hosts never silently fall back to local.
 */
export function lookupSessionHost(sessionId: string): string | null {
  const resolved = resolveSessionHost(sessionId)
  return typeof resolved === 'string' ? resolved : null
}

/**
 * Deduplicated read-only local probe for an unknown bare session ID: calls `readLocalSummary`
 * (at most one request in flight per ID) and records the session as proven local if found.
 * Never caches a negative miss so immediate retries always re-check.
 */
export function probeLocalSessionWith<S extends { id?: unknown }>(
  sessionId: string,
  readLocalSummary: (id: string) => Promise<{ summary?: S | null } | null | undefined>,
): Promise<S | null> {
  if (!sessionId || hostOfSessionKey(sessionId) !== null) return Promise.resolve(null)
  const resolved = resolveSessionHost(sessionId)
  if (typeof resolved === 'string') return Promise.resolve(null)
  // Multiple remote hosts have already proven ownership of this bare ID — treat as ambiguous.
  const proven = provenRemoteSessionHosts.get(sessionId)
  if (proven && proven.size > 1) return Promise.resolve(null)
  const pending = localProbesInFlight.get(sessionId) as Promise<S | null> | undefined
  if (pending) return pending

  const run = new Promise<{ summary?: S | null } | null | undefined>((resolve) => {
    resolve(readLocalSummary(sessionId))
  })
    .then((result): S | null => {
      const summary = result?.summary ?? null
      if (summary) {
        const ids = [sessionId]
        if (typeof summary.id === 'string' && summary.id) ids.push(summary.id)
        learnLocalSessions(ids)
        return summary
      }
      return null
    })
    .finally(() => {
      if (localProbesInFlight.get(sessionId) === run) localProbesInFlight.delete(sessionId)
    })
  localProbesInFlight.set(sessionId, run)
  return run
}

/**
 * Learns confirmed local session IDs from a local agent-host RPC result so strict multi-host
 * routing continues to route those local sessions to this computer without needing a probe.
 */
export function learnLocalResultSessions(method: string, result: unknown): void {
  if (typeof result !== 'object' || result === null) return
  if (method === 'sessions.list' || method === 'tasks.sessions' || method === 'sessions.sides') {
    const { sessions, sides } = result as { sessions?: unknown; sides?: unknown }
    const list = [result, sessions, sides].find((value) => Array.isArray(value))
    if (!list) return
    const ids: string[] = []
    for (const item of list) {
      const id = (item as { id?: unknown } | null)?.id
      if (typeof id === 'string') ids.push(id)
    }
    learnLocalSessions(ids)
    return
  }
  if (
    method === 'sessions.create' ||
    method === 'sessions.prepare' ||
    method === 'sessions.fork' ||
    method === 'sessions.sideOpen' ||
    method === 'sessions.sideApart' ||
    method === 'sessions.import' ||
    method === 'sessions.delegate' ||
    method === 'worktrees.remove'
  ) {
    const id = (result as { id?: unknown }).id
    if (typeof id === 'string') learnLocalSessions([id])
    return
  }
  if (method === 'sessions.copyBotWork') {
    const id = (result as { session?: { id?: unknown } }).session?.id
    if (typeof id === 'string') learnLocalSessions([id])
    return
  }
  if (method === 'sessions.importBatch') {
    const results = (result as { results?: unknown }).results
    if (!Array.isArray(results)) return
    const ids: string[] = []
    for (const item of results) {
      const id = (item as { session?: { id?: unknown } } | null)?.session?.id
      if (typeof id === 'string') ids.push(id)
    }
    learnLocalSessions(ids)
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
  if (method === 'bots.prepareChat') {
    const preparedId = (result as { preparedId?: unknown }).preparedId
    if (typeof preparedId === 'string') learnLocalSessions([preparedId])
    return
  }
  if (method === 'bots.copyAsMySession') {
    const record = result as { hostId?: unknown; session?: { id?: unknown } }
    if (record.hostId === null && typeof record.session?.id === 'string') {
      markSessionLocal(record.session.id)
    }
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

/** Extracts the session ID parameter driving strict session routing, or null if not session-routed. */
export function sessionIdForStrictMethod(method: string, params: unknown): string | null {
  const fields = (params ?? {}) as Record<string, unknown>
  if (
    method.startsWith('artifacts.') ||
    method.startsWith('routines.') ||
    method.startsWith('tasks.') ||
    method.startsWith('agentInbox.') ||
    method.startsWith('bots.') ||
    method.startsWith('memory.') ||
    (method.startsWith('files.') && typeof fields.projectPath === 'string')
  ) {
    return null
  }
  if (typeof fields.sessionId === 'string') return fields.sessionId
  if (typeof fields.parentId === 'string' && typeof fields.projectPath !== 'string') {
    return fields.parentId
  }
  return null
}

/**
 * Resolves strict session routing for `host()`: returns `undefined` when a session-keyed method's
 * owning host cannot be determined (so `host()` runs a read-only local probe or rejects with
 * `host_unknown`), or delegates to `fallbackRoute` for non-session-routed methods.
 */
export function resolveStrictMethodRoute(
  method: string,
  params: unknown,
  fallbackRoute: (method: string, params: unknown) => string | null,
): string | null | undefined {
  const sessionId = sessionIdForStrictMethod(method, params)
  if (sessionId !== null) return resolveSessionHost(sessionId)
  return fallbackRoute(method, params)
}

const SESSION_ID_STRING_KEYS: ReadonlySet<string> = new Set([
  'sessionId',
  'parentId',
  'preparedId',
  'chatSessionId',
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
  if (
    typeof value === 'string' &&
    (SESSION_ID_STRING_KEYS.has(key) || (key === 'scope' && method === 'sessions.checkSend'))
  ) {
    return rawSessionId(value)
  }
  if (
    Array.isArray(value) &&
    (SESSION_ID_ARRAY_KEYS.has(key) ||
      (key === 'order' && method === 'projects.setSessionSort') ||
      (key === 'seen' && method === 'sessions.unreadable'))
  ) {
    return value.map((item) => (typeof item === 'string' ? rawSessionId(item) : item))
  }
  return undefined
}

export interface ShowOnHostsDeps {
  sendLocal(sessionIds: string[]): Promise<unknown>
  sendRemote(hostId: string, sessionIds: string[]): Promise<unknown>
  hostOf?(sessionId: string): string | null | undefined
  probeLocal?(sessionId: string): Promise<boolean>
}

/**
 * Each host hears which of its sessions the window shows, a host that showed some none now.
 * Awaits local and remote deliveries so callers know when a remote host did not acknowledge.
 */
export async function dispatchShowOnHosts(
  sessionIds: string[],
  shownHosts: Set<string>,
  deps: ShowOnHostsDeps,
): Promise<void> {
  const hostOf = deps.hostOf ?? resolveSessionHost
  const byHost = new Map<string | null, string[]>([[null, []]])
  for (const hostId of shownHosts) byHost.set(hostId, [])
  const unknownIds: string[] = []
  for (const sessionId of sessionIds) {
    const hostId = hostOf(sessionId)
    if (hostId === undefined) {
      unknownIds.push(sessionId)
      continue
    }
    byHost.set(hostId, [...(byHost.get(hostId) ?? []), sessionId])
  }
  if (unknownIds.length > 0 && deps.probeLocal) {
    const checked = await Promise.all(
      unknownIds.map((id) =>
        deps.probeLocal!(id)
          .then((ok) => (ok ? id : null))
          .catch(() => null),
      ),
    )
    for (const id of checked) {
      if (id !== null) byHost.get(null)!.push(id)
    }
  }
  shownHosts.clear()
  for (const [id, ids] of byHost) {
    if (id !== null && ids.length > 0) shownHosts.add(id)
  }
  const remoteEntries = [...byHost].filter(([hostId]) => hostId !== null) as [string, string[]][]
  const settled = await Promise.allSettled([
    deps.sendLocal(byHost.get(null)!),
    ...remoteEntries.map(([hostId, ids]) => deps.sendRemote(hostId, ids)),
  ])
  // Keep any remote host whose clear (`[]`) failed so the next sync retries clearing it.
  for (let i = 0; i < remoteEntries.length; i++) {
    const [hostId, ids] = remoteEntries[i]!
    if (ids.length === 0 && settled[i + 1]?.status === 'rejected') {
      shownHosts.add(hostId)
    }
  }
  const firstRejected = settled.find(
    (item): item is PromiseRejectedResult => item.status === 'rejected',
  )
  if (firstRejected) throw firstRejected.reason
}
