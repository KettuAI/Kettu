import type {
  HostEvent,
  HostMethod,
  HostParams,
  HostResult,
  SessionSummary,
} from '@shared/agent-host'
import { filterValidAgentStatuses } from '@shared/agents'
import { ARTIFACT_ID, artifactRef } from '@shared/artifacts'
import {
  resolveRemoteDispatchTargetHostId,
  type ExecuteCrossHostDelegationInput,
} from '@shared/cross-host-delegation'
import type { Platform } from '@shared/platform'
import { isBotRoutineTitle } from '@shared/prompt-headers'
import { portErrorCode } from '@shared/port-rpc'
import { DEVICE_ID } from '@shared/remote/device'
import type {
  TerminalEvent,
  TerminalMethod,
  TerminalParams,
  TerminalResult,
} from '@shared/terminal-host'
import { hostOfPath, hostPath, onHost } from './host-paths'
import { i18n } from './i18n'
import { readJson, writeJson } from './storage'

// A request goes to the host its session or project is on: this computer's agent host, or another
// host's through main. What another host answers names its folders as the window does, so the
// stores never tell one host's sessions from another's but by their project's path.

/** The other host a session is on, learned from each summary that host sends. */
const sessionHosts = new Map<string, string>()

/**
 * Raw `bot.homeHostId` recorded on each `bot_work` session (in the session host's own
 * perspective: null for a same-host Bot, or a paired host ID for a cross-host Bot), used when
 * qualifying `entry.from.bot.id` on paged history, patches, or historical entries without
 * `from.hostId`.
 */
const sessionBotHomeHosts = new Map<string, string | null>()

/**
 * The paired host behind the device ID that work sent to this computer keeps as `bot.homeHostId`.
 * The record itself stays a device ID, since the session's host authorizes delivery calls by it.
 */
const deviceHomeHosts = new Map<string, string>()

/** The other host an attachment was added on, for the requests that name it by id. */
const attachmentHosts = new Map<string, string>()

/** The other host a terminal runs on, learned from what that host says of it. */
const terminalHosts = new Map<string, string>()

const ARTIFACT_HOSTS_KEY = 'hosts.artifacts'

/** As many artifacts of other hosts as a window is likely to show again after a restart. */
const MAX_KEPT_ARTIFACTS = 2_000

/**
 * The other host an artifact is kept on, learned from that host's lists, events and sessions, and
 * kept in this computer's storage, so an artifact the window shows again after a restart is asked
 * of its own host before that host's lists are read.
 */
const artifactHosts = new Map<string, string>(keptArtifactHosts())

function keptArtifactHosts(): [string, string][] {
  const kept = readJson<unknown>(ARTIFACT_HOSTS_KEY, null)
  if (typeof kept !== 'object' || kept === null) return []
  return Object.entries(kept).filter(
    (entry): entry is [string, string] =>
      ARTIFACT_ID.test(entry[0]) && typeof entry[1] === 'string' && DEVICE_ID.test(entry[1]),
  )
}

let artifactHostsSave: ReturnType<typeof setTimeout> | null = null

function saveArtifactHosts(): void {
  artifactHostsSave ??= setTimeout(() => {
    artifactHostsSave = null
    writeJson(ARTIFACT_HOSTS_KEY, Object.fromEntries([...artifactHosts].slice(-MAX_KEPT_ARTIFACTS)))
  }, 2000)
}

/** The artifacts this computer keeps, which no other host may claim. */
const ownArtifacts = new Set<string>()

/** The other host a task runs on, learned from that host's lists and events. */
const taskHosts = new Map<string, string>()

/** The other host a non-blocking Agent inbox item lives on, learned from its lists and events. */
const agentInboxHosts = new Map<string, string>()

/**
 * Remote hosts that own a given raw Bot ID (`rawBotId -> Set<hostId>`), learned from remote hosts'
 * lists, events and `bot_main` sessions. Scoped by `(hostId, rawBotId)` so synced Bots sharing the
 * same raw `botId` across computers never overwrite or reject each other.
 */
const remoteBotHosts = new Map<string, Set<string>>()

/** Raw Bot IDs this computer keeps (`hostId === null`), which no other host may hijack. */
const ownBots = new Set<string>()

/** The other host a Bot's work request is kept on: its Bot's. */
const botRequestHosts = new Map<string, string>()

/**
 * Remote hosts whose Bot owns a normalized raw workspace path (`normalizedPath -> Set<hostId>`).
 * Local Bot workspaces stay in `ownBotWorkspaces` and never route away.
 */
const botWorkspaces = new Map<string, Set<string>>()

/** Normalized workspace paths owned by local Bots, which no other host may claim. */
const ownBotWorkspaces = new Set<string>()

/** Whether this window connects to a remote host; wired to the hosts store on bootstrap. */
let knownRemoteHost: (hostId: string) => boolean = () => true

/** Tells host qualification which remote host IDs this computer connects to. */
export function followRemoteHosts(test: (hostId: string) => boolean): void {
  knownRemoteHost = test
}

const BOT_HOST_PREFIX = 'kettu-host:'

/** Strips any `kettu-host:<hostId>:` prefix from a Bot ID, returning its host-native raw ID. */
export function rawBotId(botId: string): string {
  let cur = botId
  while (cur.startsWith(BOT_HOST_PREFIX)) {
    const sep = cur.indexOf(':', BOT_HOST_PREFIX.length)
    if (sep <= BOT_HOST_PREFIX.length || sep + 1 >= cur.length) break
    cur = cur.slice(sep + 1)
  }
  return cur
}

/** Extracts the remote host from a host-scoped Bot key, or null for a bare/local Bot ID. */
export function hostOfBotKey(botId: string): string | null {
  if (!botId.startsWith(BOT_HOST_PREFIX)) return null
  const sep = botId.indexOf(':', BOT_HOST_PREFIX.length)
  if (sep <= BOT_HOST_PREFIX.length || sep + 1 >= botId.length) return null
  return botId.slice(BOT_HOST_PREFIX.length, sep)
}

/**
 * The renderer's host-scoped key for `botId` on `hostId`: local Bots keep their bare raw ID, while
 * remote Bots are prefixed with `kettu-host:<hostId>:` so synced Bots with duplicate IDs stay
 * distinct across stores, UI state, and RPC routing.
 */
export function botKey(hostId: string | null, botId: string): string {
  const raw = rawBotId(botId)
  return hostId === null ? raw : `${BOT_HOST_PREFIX}${hostId}:${raw}`
}

/**
 * Resolves the renderer-perspective home host of a `BotSessionRef` arriving from `sessionHostId`
 * (null for this computer): absent/null `botHomeHostId` means the session's own host, while a
 * remote session referencing a host not in this computer's paired remote hosts resolves to null
 * (this computer). Work sent to this computer names its sender by device ID, which resolves to the
 * sender's host ID once learned.
 */
export function resolveBotHomeHost(
  sessionHostId: string | null,
  botHomeHostId: string | null | undefined,
): string | null {
  if (botHomeHostId === undefined || botHomeHostId === null) return sessionHostId
  if (sessionHostId === null) {
    const linked = deviceHomeHosts.get(botHomeHostId)
    return linked !== undefined && knownRemoteHost(linked) ? linked : botHomeHostId
  }
  return knownRemoteHost(botHomeHostId) ? botHomeHostId : null
}

const WINDOWS_DRIVE_PATH = /^[a-z]:\//i
const WINDOWS_UNC_PATH = /^\/\/[^/]/

function normalizeWorkspacePath(rawPath: string): string {
  const unwrapped = hostPath(rawPath)
  const slashed = unwrapped.replace(/\\/g, '/').replace(/\/+$/, '')
  if (WINDOWS_DRIVE_PATH.test(slashed) || WINDOWS_UNC_PATH.test(slashed)) {
    return slashed.toLowerCase()
  }
  return slashed
}

/**
 * Learns which paired host the device that sent a local Bot work session is, from that host's own
 * record of the Bot and the request. A name or a Bot ID alone, which synced hosts share, is not
 * enough.
 */
function learnDeviceHomeHost(deviceId: string, botId: string, requestId: unknown): void {
  if (typeof requestId !== 'string') return
  const hostId = botRequestHosts.get(requestId)
  if (hostId === undefined || hostId === deviceId || !knownRemoteHost(hostId)) return
  if (remoteBotHosts.get(rawBotId(botId))?.has(hostId)) deviceHomeHosts.set(deviceId, hostId)
}

/** The other hosts that last heard which of their sessions the window shows. */
const showing = new Set<string>()

/** Deeper than any request, result or event nests. */
const MAX_DEPTH = 64

/** The other host the session is on, or null for this computer's and the unknown. */
export function sessionHost(sessionId: string): string | null {
  return sessionHosts.get(sessionId) ?? null
}

/** The other host an attachment was added on, or null for this computer's and the unknown. */
export function attachmentHost(id: string): string | null {
  return attachmentHosts.get(id) ?? null
}

/** Remembers the other host of an attachment a draft kept from an earlier run. */
export function learnAttachmentHost(id: string, hostId: string): void {
  attachmentHosts.set(id, hostId)
}

/** Remembers the other host of sessions the window kept from an earlier run. */
export function learnSessionHosts(hostId: string, sessionIds: readonly string[]): void {
  for (const sessionId of sessionIds) sessionHosts.set(sessionId, hostId)
}

/** Forgets a session the host removed. */
export function forgetSessionHost(sessionId: string): void {
  sessionHosts.delete(sessionId)
  sessionBotHomeHosts.delete(sessionId)
}

/** Forgets every session of a host this computer no longer connects to. */
export function forgetHostSessions(hostId: string): void {
  for (const [sessionId, on] of sessionHosts) {
    if (on === hostId) {
      sessionHosts.delete(sessionId)
      sessionBotHomeHosts.delete(sessionId)
    }
  }
  for (const [id, on] of terminalHosts) if (on === hostId) terminalHosts.delete(id)
  for (const [id, on] of artifactHosts) {
    if (on === hostId && artifactHosts.delete(id)) saveArtifactHosts()
  }
  for (const [id, on] of taskHosts) if (on === hostId) taskHosts.delete(id)
  for (const [id, on] of agentInboxHosts) if (on === hostId) agentInboxHosts.delete(id)
  for (const [workspace, hosts] of botWorkspaces) {
    hosts.delete(hostId)
    if (hosts.size === 0) botWorkspaces.delete(workspace)
  }
  for (const [id, hosts] of remoteBotHosts) {
    hosts.delete(hostId)
    if (hosts.size === 0) remoteBotHosts.delete(id)
  }
  for (const [id, on] of botRequestHosts) if (on === hostId) botRequestHosts.delete(id)
  for (const [id, on] of deviceHomeHosts) if (on === hostId) deviceHomeHosts.delete(id)
  showing.delete(hostId)
}

/** The other host a terminal runs on, or null for this computer's and the unknown. */
export function terminalHost(id: string): string | null {
  return terminalHosts.get(id) ?? null
}

/** The other host an artifact is kept on, or null for this computer's and the unknown. */
export function artifactHost(id: string): string | null {
  return artifactHosts.get(id) ?? null
}

/**
 * Remembers where an artifact is kept: on this computer when `hostId` is null. An id this computer
 * keeps stays its own whatever another host says, so no host draws its requests to itself.
 */
export function learnArtifactHost(id: string, hostId: string | null): void {
  if (hostId === null) {
    ownArtifacts.add(id)
    if (artifactHosts.delete(id)) saveArtifactHosts()
  } else if (!ownArtifacts.has(id) && artifactHosts.get(id) !== hostId) {
    artifactHosts.set(id, hostId)
    saveArtifactHosts()
  }
}

/**
 * Hints which remote host keeps an artifact seen in a session context. A null host (local or not
 * yet synced) never marks the artifact local or clears a known remote owner, and a remote hint
 * never overrides an owner already known for the artifact.
 */
export function hintArtifactHost(id: string, hostId: string | null): void {
  if (hostId === null) return
  if (ownArtifacts.has(id) || artifactHosts.has(id)) return
  artifactHosts.set(id, hostId)
  saveArtifactHosts()
}

/**
 * The window's key for a routine on `hostId`: synced routines keep one id on every computer, so
 * another host's carries its host as a Bot's does, and this computer's stays bare.
 */
export function routineKey(hostId: string | null, id: string): string {
  return botKey(hostId, id)
}

/** The routine's id as its own host writes it. */
export function rawRoutineId(id: string): string {
  return rawBotId(id)
}

/** The other host a routine is kept on, or null for this computer's. */
export function routineHost(id: string): string | null {
  return hostOfBotKey(id)
}

/** The other host a task runs on, or null for this computer's and the unknown. */
export function taskHost(id: string): string | null {
  return taskHosts.get(id) ?? null
}

/** Remembers where a task runs: on this computer when `hostId` is null. */
export function learnTaskHost(id: string, hostId: string | null): void {
  if (hostId === null) taskHosts.delete(id)
  else taskHosts.set(id, hostId)
}

/** The other host an Agent inbox item is kept on, or null for this computer's and the unknown. */
export function agentInboxHost(id: string): string | null {
  return agentInboxHosts.get(id) ?? null
}

/** Remembers where an Agent inbox item is kept: on this computer when `hostId` is null. */
export function learnAgentInboxHost(id: string, hostId: string | null): void {
  if (hostId === null) agentInboxHosts.delete(id)
  else agentInboxHosts.set(id, hostId)
}

/**
 * The other host a Bot lives on, or null for this computer's and the unknown.
 * Host-scoped keys always resolve to their embedded host; bare IDs stay local when owned by this
 * computer and fall back to the remote host only when a single remote host owns that bare ID.
 */
export function botHost(id: string): string | null {
  const embedded = hostOfBotKey(id)
  if (embedded !== null) return embedded
  if (ownBots.has(id)) return null
  const hosts = remoteBotHosts.get(id)
  if (hosts && hosts.size === 1) return hosts.values().next().value ?? null
  return null
}

/** Whether `(hostId, rawBotId(id))` is currently learned as living on `hostId`. */
export function hasBotOnHost(id: string, hostId: string | null): boolean {
  const embedded = hostOfBotKey(id)
  if (embedded !== null && embedded !== hostId) return false
  const raw = rawBotId(id)
  if (!raw) return false
  if (hostId === null) return ownBots.has(raw)
  return remoteBotHosts.get(raw)?.has(hostId) ?? false
}

/**
 * Remembers where a Bot lives, scoped by `(hostId, rawBotId)`: on this computer when `hostId` is
 * null, or on a remote host without displacing this computer's own Bot of the same synced ID.
 * Returns false only when `id` carries an embedded host prefix that disagrees with `hostId`.
 */
export function learnBotHost(id: string, hostId: string | null): boolean {
  const embedded = hostOfBotKey(id)
  if (embedded !== null && embedded !== hostId) return false
  const raw = rawBotId(id)
  if (!raw) return false
  if (hostId === null) {
    ownBots.add(raw)
    return true
  }
  let hosts = remoteBotHosts.get(raw)
  if (!hosts) {
    hosts = new Set()
    remoteBotHosts.set(raw, hosts)
  }
  hosts.add(hostId)
  return true
}

/** Forgets a single `(hostId, rawBotId)` ownership entry when that Bot is deleted or moved away. */
export function forgetBotHost(id: string, hostId: string | null): void {
  const embedded = hostOfBotKey(id)
  if (embedded !== null && embedded !== hostId) return
  const raw = rawBotId(id)
  if (!raw) return
  if (hostId === null) {
    ownBots.delete(raw)
    return
  }
  const hosts = remoteBotHosts.get(raw)
  if (!hosts) return
  hosts.delete(hostId)
  if (hosts.size === 0) remoteBotHosts.delete(raw)
}

/** The other host a Bot's work request is kept on, or null for this computer's and the unknown. */
export function botRequestHost(id: string): string | null {
  return botRequestHosts.get(id) ?? null
}

/** Remembers the host a Bot's work request is kept on: its Bot's. */
export function learnBotRequestHost(id: string, hostId: string | null): void {
  if (hostId === null) botRequestHosts.delete(id)
  else botRequestHosts.set(id, hostId)
}

/**
 * Remembers where a Bot's workspace directory lives: on this computer when `hostId` is null. A
 * workspace owned by a local Bot stays local whatever another host claims.
 */
export function learnBotWorkspaceHost(
  botId: string,
  workspacePath: string,
  hostId: string | null,
): void {
  const normalized = normalizeWorkspacePath(workspacePath)
  if (!normalized) return
  if (!learnBotHost(botId, hostId)) return
  if (hostId === null) {
    ownBotWorkspaces.add(normalized)
    botWorkspaces.delete(normalized)
    return
  }
  if (ownBotWorkspaces.has(normalized)) return
  let hosts = botWorkspaces.get(normalized)
  if (!hosts) {
    hosts = new Set()
    botWorkspaces.set(normalized, hosts)
  }
  hosts.add(hostId)
}

/** The other host whose Bot owns `rawPath` (workspace root or a path inside it), or null. */
export function botWorkspaceHost(rawPath: string): string | null {
  const normalized = normalizeWorkspacePath(rawPath)
  if (!normalized || ownBotWorkspaces.has(normalized)) return null
  const direct = botWorkspaces.get(normalized)
  if (direct !== undefined) {
    return direct.size === 1 ? (direct.values().next().value ?? null) : null
  }
  for (const [root, hosts] of botWorkspaces) {
    if (normalized.startsWith(`${root}/`)) {
      return hosts.size === 1 ? (hosts.values().next().value ?? null) : null
    }
  }
  return null
}

/** The other host `path` belongs to: its explicit host prefix, or a learned remote Bot workspace. */
function pathHost(path: string): string | null {
  return hostOfPath(path) ?? botWorkspaceHost(path)
}

/** How main names the artifact: its id, with its host before it when another host keeps it. */
export function artifactRefOf(id: string): string {
  return artifactRef(artifactHost(id), id)
}

/**
 * The host a request is for: its artifact's, its routine's, its session's, its project's, or this
 * computer.
 */
export function routeOf(method: string, params: unknown): string | null {
  if (typeof params !== 'object' || params === null) return null
  const fields = params as Record<string, unknown>
  if (method.startsWith('artifacts.')) {
    const id = typeof fields.id === 'string' ? fields.id : fields.artifactId
    if (typeof id === 'string') return artifactHost(id)
  }
  if (method.startsWith('routines.') && typeof fields.routineId === 'string') {
    return routineHost(fields.routineId)
  }
  if (method.startsWith('tasks.') && typeof fields.taskId === 'string') {
    return taskHost(fields.taskId)
  }
  if (method.startsWith('agentInbox.') && typeof fields.id === 'string') {
    return agentInboxHost(fields.id)
  }
  // Everything of a Bot is kept on its home host, even a request naming a session elsewhere.
  if (method.startsWith('bots.')) {
    if (typeof fields.botId === 'string') return botHost(fields.botId)
    if (typeof fields.requestId === 'string') return botRequestHost(fields.requestId)
  }
  if (method.startsWith('memory.')) {
    const scope = fields.scope
    if (typeof scope === 'object' && scope !== null) {
      const { layer, botId, project } = scope as {
        layer?: unknown
        botId?: unknown
        project?: unknown
      }
      if (layer === 'bot' && typeof botId === 'string') return botHost(botId)
      if (layer === 'project' && typeof project === 'string') return pathHost(project)
    }
    if (typeof fields.project === 'string') return pathHost(fields.project)
  }
  if (method.startsWith('files.') && typeof fields.projectPath === 'string') {
    return pathHost(fields.projectPath)
  }
  if (typeof fields.sessionId === 'string') return sessionHost(fields.sessionId)
  if (method.startsWith('attachments.') && typeof fields.id === 'string') {
    return attachmentHosts.get(fields.id) ?? null
  }
  if (typeof fields.parentId === 'string' && sessionHost(fields.parentId) !== null) {
    return sessionHost(fields.parentId)
  }
  if (typeof fields.projectPath === 'string') return pathHost(fields.projectPath)
  if (method.startsWith('projects.') && typeof fields.path === 'string') {
    return pathHost(fields.path)
  }
  const source = fields.source as Record<string, unknown> | undefined
  if (typeof source?.projectPath === 'string') return pathHost(source.projectPath)
  if (typeof source?.folderPath === 'string') return pathHost(source.folderPath)
  if (typeof source?.filePath === 'string') return pathHost(source.filePath)
  return null
}

/** A request to one host's agent host: `host` routes each to its own, `hostAt` names one. */
export type HostRequest = <M extends HostMethod>(
  method: M,
  params: HostParams<M>,
) => Promise<HostResult<M>>

export function host<M extends HostMethod>(
  method: M,
  params: HostParams<M>,
): Promise<HostResult<M>> {
  if (method === 'sessions.show') {
    const { sessionIds, focused, opened } = params as HostParams<'sessions.show'>
    return showOnHosts(sessionIds, focused, opened) as Promise<HostResult<M>>
  }
  return hostAt(routeOf(method, params), method, params)
}

/** A request to the host named, null being this computer. */
export function hostAt<M extends HostMethod>(
  hostId: string | null,
  method: M,
  params: HostParams<M>,
): Promise<HostResult<M>> {
  const contextSessionId =
    typeof params === 'object' &&
    params !== null &&
    typeof (params as { sessionId?: unknown }).sessionId === 'string'
      ? (params as { sessionId: string }).sessionId
      : undefined
  if (hostId === null) {
    return window.kettu.agents.request(method, params).then((result) => {
      fromLocalHost(method, result, contextSessionId)
      return result
    })
  }
  return window.kettu.hosts
    .request(hostId, method, toHost(method, params, 0))
    .then((result) => fromHost(hostId, method, result, contextSessionId) as HostResult<M>)
}

export interface ShowOnHostsDeps {
  sendLocal(sessionIds: string[]): Promise<unknown>
  sendRemote(hostId: string, sessionIds: string[]): Promise<unknown>
  hostOf?(sessionId: string): string | null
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
  const hostOf = deps.hostOf ?? sessionHost
  const byHost = new Map<string | null, string[]>([[null, []]])
  for (const hostId of shownHosts) byHost.set(hostId, [])
  for (const sessionId of sessionIds) {
    const hostId = hostOf(sessionId)
    byHost.set(hostId, [...(byHost.get(hostId) ?? []), sessionId])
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

/** Each host hears which of its sessions the window shows, a host that showed some none now. */
async function showOnHosts(
  sessionIds: string[],
  focused?: boolean,
  opened?: string[],
): Promise<void> {
  const payload = (ids: string[]): HostParams<'sessions.show'> => ({
    sessionIds: ids,
    ...(focused !== undefined && ids.length > 0 ? { focused } : {}),
    ...(opened !== undefined && ids.length > 0
      ? { opened: opened.filter((id) => ids.includes(id)) }
      : {}),
  })
  await dispatchShowOnHosts(sessionIds, showing, {
    sendLocal: (ids) => window.kettu.agents.request('sessions.show', payload(ids)),
    sendRemote: (hostId, ids) => hostAt(hostId, 'sessions.show', payload(ids)),
  })
}

/** `params` as the host writes its paths: a copy, with each folder of the window's unqualified. */
export function toHost(method: string, params: unknown, depth: number): unknown {
  if (typeof params !== 'object' || params === null || depth >= MAX_DEPTH) return params
  if (params instanceof ArrayBuffer || ArrayBuffer.isView(params)) return params
  if (Array.isArray(params)) return params.map((item) => toHost(method, item, depth + 1))
  const copy: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(params)) {
    if (
      typeof value === 'string' &&
      (key === 'projectPath' ||
        (key === 'overrideCwd' &&
          (method === 'sessions.import' || method === 'sessions.importBatch')) ||
        (key === 'cwd' && method === 'sessions.previewImportable') ||
        (key === 'project' && method.startsWith('memory.')) ||
        ((key === 'folderPath' || key === 'filePath') && method === 'attachments.add') ||
        ((key === 'path' || key === 'before' || key === 'to') && isProjectCall(method)) ||
        (key === 'repositoryPath' &&
          (method === 'worktrees.addRepository' || method === 'projects.addRepository')))
    ) {
      copy[key] = hostPath(value)
    } else if (
      typeof value === 'string' &&
      ((key === 'botId' &&
        (method.startsWith('bots.') ||
          method.startsWith('memory.') ||
          method.startsWith('routines.'))) ||
        (key === 'createdBotId' && method === 'bots.answerChange') ||
        (key === 'defaultBotId' && method === 'bots.channelConfigure'))
    ) {
      copy[key] = rawBotId(value)
    } else if (typeof value === 'string' && key === 'routineId' && method.startsWith('routines.')) {
      copy[key] = rawRoutineId(value)
    } else if (
      ((key === 'botIds' && method === 'bots.dismissIdle') ||
        (key === 'exceptions' && method === 'bots.update')) &&
      Array.isArray(value)
    ) {
      copy[key] = value.map((item) => (typeof item === 'string' ? rawBotId(item) : item))
    } else if (
      ((key === 'folders' && isProjectCall(method)) ||
        (key === 'repositories' &&
          (method === 'sessions.create' ||
            method === 'tasks.start' ||
            method === 'workflows.answerSuggestion' ||
            method === 'projects.setWorktreeSettings' ||
            method === 'projects.updateWorktreeSettings'))) &&
      Array.isArray(value)
    ) {
      copy[key] = value.map((item) => (typeof item === 'string' ? hostPath(item) : item))
    } else if (
      key === 'worktree' &&
      method === 'sessions.create' &&
      typeof value === 'object' &&
      value !== null &&
      !Array.isArray(value)
    ) {
      const wt = value as Record<string, unknown>
      copy[key] = {
        ...(toHost(method, wt, depth + 1) as Record<string, unknown>),
        ...(typeof wt.path === 'string' ? { path: hostPath(wt.path) } : {}),
      }
    } else {
      copy[key] = toHost(method, value, depth + 1)
    }
  }
  return copy
}

function isProjectCall(method: string): boolean {
  return method.startsWith('projects.')
}

/** A host's result as the window names folders, with the sessions it lists learned. */
export function fromHost(
  hostId: string,
  method: string,
  result: unknown,
  sessionId?: string,
): unknown {
  if (
    method === 'agents.list' ||
    method === 'agents.check' ||
    method === 'agents.checkUpdates' ||
    method === 'agents.reloadEnvironment'
  ) {
    const valid = filterValidAgentStatuses(result)
    qualify(hostId, valid, 0)
    return valid
  }
  // A Bot's folders stay as its home host writes them, since its grants and requests name them
  // with the hosts as that host knows them; the Bots store reads them so.
  if (method.startsWith('bots.')) {
    learnBots(hostId, result)
    return result
  }
  if (method.startsWith('avatarPacks.')) return result
  if (
    method === 'projects.list' ||
    method === 'projects.add' ||
    method === 'projects.update' ||
    method === 'projects.rescan' ||
    method === 'projects.archive' ||
    method === 'projects.unarchive'
  ) {
    qualifyProjects(hostId, result)
  }
  if (method === 'projects.deepScan' && result && typeof result === 'object') {
    const deep = result as { project?: unknown; added?: unknown }
    if (deep.project) qualifyProjects(hostId, deep.project)
    if (Array.isArray(deep.added)) {
      deep.added = deep.added.map((entry) =>
        typeof entry === 'string' && hostOfPath(entry) === null ? onHost(hostId, entry) : entry,
      )
    }
  }
  if (method === 'projects.addRepository' && result && typeof result === 'object') {
    const added = result as { project?: unknown; repositoryPath?: unknown }
    if (added.project) qualifyProjects(hostId, added.project)
    if (typeof added.repositoryPath === 'string' && hostOfPath(added.repositoryPath) === null) {
      added.repositoryPath = onHost(hostId, added.repositoryPath)
    }
  }
  if (method === 'projects.checkFolder' && result && typeof result === 'object') {
    const check = result as { to?: unknown }
    if (typeof check.to === 'string' && hostOfPath(check.to) === null) {
      check.to = onHost(hostId, check.to)
    }
  }
  if (method === 'projects.changeFolder' || method === 'projects.folderChange') {
    qualifyFolderChange(hostId, result)
  }
  if (method === 'git.repositories') qualifyRepositorySummaries(hostId, result)
  if (method === 'sessions.importBatch' && result && typeof result === 'object') {
    const batch = result as { addedProjects?: unknown }
    if (Array.isArray(batch.addedProjects)) {
      batch.addedProjects = batch.addedProjects.map((entry) =>
        typeof entry === 'string' && hostOfPath(entry) === null ? onHost(hostId, entry) : entry,
      )
    }
  }
  if (method === 'sessions.list') {
    qualifySessions(hostId, result)
    return result
  }
  // A remote host's `sessions.dispatchRemote` returns the target host's SessionSummary, which may
  // live on this computer or a third paired host rather than `hostId`. Leave it raw so the caller
  // normalizes all path fields and `sessionHosts` against the true target host.
  if (method === 'sessions.dispatchRemote') {
    return result
  }
  if (method === 'sessions.snapshot' || method === 'sessions.open') {
    qualifySessionSnapshot(hostId, result)
    return result
  }
  if (method === 'sessions.page' || method === 'sessions.pageWindow') {
    qualifyOlderPage(hostId, result, sessionId)
    return result
  }
  if (method === 'sessions.entry') {
    const fallbackHomeHostId =
      sessionId !== undefined ? sessionBotHomeHosts.get(sessionId) : undefined
    qualifyThreadEntry(hostId, result, fallbackHomeHostId)
    return result
  }
  if (method === 'sessions.archivedStats') qualifyArchivedStats(hostId, result)
  if (method === 'sessions.search') learnSearchHits(hostId, result)
  if (method.startsWith('routines.')) qualifyRoutines(hostId, result)
  if (method === 'worktrees.addRepository') qualifyWorktree(hostId, result)
  if (method === 'projects.worktreeSettings' || method === 'projects.updateWorktreeSettings') {
    qualifyWorktreeSettings(hostId, result)
  }
  if (method === 'artifacts.list') qualifyArtifacts(hostId, result)
  if (method === 'artifacts.hidden' && Array.isArray(result)) {
    for (const id of result) {
      if (typeof id === 'string') learnArtifactHost(id, hostId)
    }
  }
  const added = (result as { id?: unknown } | null)?.id
  if (method === 'attachments.add' && typeof added === 'string') attachmentHosts.set(added, hostId)
  if (method === 'artifacts.openOfficeFile' && typeof added === 'string') {
    learnArtifactHost(added, hostId)
  }
  const promoted = (result as { artifactId?: unknown } | null)?.artifactId
  if (method === 'genui.promote' && typeof promoted === 'string') {
    learnArtifactHost(promoted, hostId)
  }
  if (method.startsWith('agentInbox.') && result && typeof result === 'object') {
    const record = result as { items?: unknown; item?: unknown }
    if (Array.isArray(record.items)) {
      for (const item of record.items) qualifyAgentInboxItem(hostId, item)
    }
    if (record.item !== undefined) qualifyAgentInboxItem(hostId, record.item)
    return result
  }
  qualify(hostId, result, 0)
  return result
}

/** A host's event as the window names folders, with the sessions it names learned. */
export function fromHostEvent(hostId: string, event: HostEvent): HostEvent {
  if (event.type === 'session.patches') {
    const sid = event.batch.sessionId
    sessionHosts.set(sid, hostId)
    for (const patch of event.batch.patches) {
      const fallbackHomeHostId = sessionBotHomeHosts.get(sid)
      switch (patch.op) {
        case 'entry.appendText':
        case 'entry.appendOutput':
        case 'thread.reset':
        case 'thread.truncate':
          break
        case 'entry.add':
          qualifyThreadEntry(hostId, patch.entry, fallbackHomeHostId)
          break
        case 'entry.update':
          qualify(hostId, patch.changes, 0, fallbackHomeHostId)
          break
        case 'session.update':
          if (patch.changes && typeof patch.changes === 'object') {
            const changes = patch.changes as { bot?: unknown; title?: unknown }
            dropBotRoutineTitle(changes)
            if (changes.bot) qualifySessionBot(hostId, changes, null, sid)
          }
          qualify(hostId, patch.changes, 0, sessionBotHomeHosts.get(sid))
          break
        default:
          qualify(hostId, patch, 0, fallbackHomeHostId)
          break
      }
    }
    return event
  }
  if (event.type === 'session.summary') {
    qualifySession(hostId, event.summary)
    return event
  }
  if (event.type.startsWith('bot.')) {
    learnBots(hostId, event)
    return event
  }
  if (event.type === 'agentInbox.changed') {
    if (event.item !== undefined) qualifyAgentInboxItem(hostId, event.item)
    if (typeof event.removedId === 'string') agentInboxHosts.delete(event.removedId)
    return event
  }
  if (event.type === 'projects.changed') qualifyProjects(hostId, event.projects)
  if (event.type === 'projects.folderChangeChanged') qualifyFolderChange(hostId, event.change)
  if (event.type === 'routine.changed') qualifyRoutines(hostId, event.routine)
  if (
    event.type === 'projects.deepScanProgress' &&
    typeof event.progress?.path === 'string' &&
    hostOfPath(event.progress.path) === null
  ) {
    event.progress.path = onHost(hostId, event.progress.path)
  }
  if (event.type.startsWith('artifacts.')) {
    const { id, artifactId } = event as { id?: unknown; artifactId?: unknown }
    const named = typeof id === 'string' ? id : artifactId
    if (typeof named === 'string') learnArtifactHost(named, hostId)
  }
  qualify(hostId, event, 0)
  return event
}

/** Qualifies a BotView's ID and same-host Bot references for `hostId` (in place, idempotent). */
export function qualifyBotRecord(hostId: string | null, value: unknown): void {
  const item = value as {
    id?: unknown
    handle?: unknown
    collab?: unknown
    handoffs?: unknown
  } | null
  if (typeof item?.id !== 'string' || typeof item.handle !== 'string') return
  item.id = botKey(hostId, item.id)
  if (typeof item.collab === 'object' && item.collab !== null) {
    const collab = item.collab as { exceptions?: unknown }
    if (Array.isArray(collab.exceptions)) {
      collab.exceptions = collab.exceptions.map((entry) =>
        typeof entry === 'string' ? botKey(hostId, entry) : entry,
      )
    }
  }
  if (Array.isArray(item.handoffs)) {
    for (const handoff of item.handoffs) {
      const h = handoff as { fromBotId?: unknown; toBotId?: unknown } | null
      if (!h) continue
      if (typeof h.fromBotId === 'string') h.fromBotId = botKey(hostId, h.fromBotId)
      if (typeof h.toBotId === 'string') h.toBotId = botKey(hostId, h.toBotId)
    }
  }
}

/** Qualifies a BotRequest's Bot, hand-over chain and source routine for `hostId` (in place). */
export function qualifyBotRequestRecord(hostId: string | null, value: unknown): void {
  const item = value as { botId?: unknown; handoffChain?: unknown; source?: unknown } | null
  if (typeof item?.botId !== 'string') return
  item.botId = botKey(hostId, item.botId)
  qualifyRoutineId(hostId, item.source)
  if (Array.isArray(item.handoffChain)) {
    item.handoffChain = item.handoffChain.map((entry) =>
      typeof entry === 'string' ? botKey(hostId, entry) : entry,
    )
  }
}

/** Qualifies channel `defaultBotId` and per-Bot connection `botId`s for `hostId` (in place). */
export function qualifyBotChannelRecord(hostId: string | null, value: unknown): void {
  const item = value as { channelKey?: unknown; config?: unknown; connections?: unknown } | null
  if (typeof item?.channelKey !== 'string') return
  if (typeof item.config === 'object' && item.config !== null) {
    const config = item.config as { defaultBotId?: unknown }
    if (typeof config.defaultBotId === 'string' && config.defaultBotId.length > 0) {
      config.defaultBotId = botKey(hostId, config.defaultBotId)
    }
  }
  if (Array.isArray(item.connections)) {
    for (const conn of item.connections) {
      const c = conn as { botId?: unknown } | null
      if (typeof c?.botId === 'string' && c.botId.length > 0) {
        c.botId = botKey(hostId, c.botId)
      }
    }
  }
}

/** Qualifies the `routineId` of a run, a run's session reference or a card, in place. */
function qualifyRoutineId(hostId: string | null, value: unknown): void {
  const record = value as { routineId?: unknown } | null | undefined
  if (typeof record?.routineId === 'string' && record.routineId.length > 0) {
    record.routineId = routineKey(hostId, record.routineId)
  }
}

/** Qualifies the routine a session of another host is a run of, in place. */
export function qualifySessionRoutine(hostId: string, value: unknown): void {
  qualifyRoutineId(hostId, (value as { routine?: unknown } | null)?.routine)
}

/** Qualifies the ids and Bots of the routines a result or event holds; runs are left as they are. */
function qualifyRoutines(hostId: string, value: unknown): void {
  if (typeof value !== 'object' || value === null) return
  const record = value as { routines?: unknown; routine?: unknown }
  const items = Array.isArray(value)
    ? value
    : Array.isArray(record.routines)
      ? record.routines
      : [record.routine ?? value]
  for (const item of items) {
    const routine = item as { id?: unknown; routineId?: unknown; botId?: unknown } | null
    if (typeof routine?.id === 'string' && routine.routineId === undefined) {
      routine.id = routineKey(hostId, routine.id)
    }
    if (typeof routine?.botId === 'string' && routine.botId.length > 0) {
      routine.botId = botKey(hostId, routine.botId)
    }
  }
}

/**
 * Qualifies a `SessionSummary`'s `bot` ref (for both live/cached remote sessions and local
 * cross-host `bot_work` sessions) according to `resolveBotHomeHost(sessionHostId, bot.homeHostId)`.
 */
export function qualifySessionBot(
  sessionHostId: string | null,
  value: unknown,
  rawProjectPath: string | null = null,
  sessionIdOverride?: string,
): void {
  const record = value as { id?: unknown; origin?: unknown; bot?: unknown } | null
  const bot = record?.bot as {
    botId?: unknown
    role?: unknown
    requestId?: unknown
    homeHostId?: unknown
  } | null
  if (typeof bot?.botId !== 'string' || !bot.botId) return
  const homeHostId =
    bot.homeHostId === null || typeof bot.homeHostId === 'string' ? bot.homeHostId : undefined
  const sid = typeof record?.id === 'string' && record.id.length > 0 ? record.id : sessionIdOverride
  if (sid && (record?.origin === 'bot_work' || bot.role === 'work')) {
    sessionBotHomeHosts.set(sid, homeHostId ?? null)
  }
  if (sessionHostId === null && typeof homeHostId === 'string') {
    learnDeviceHomeHost(homeHostId, bot.botId, bot.requestId)
  }
  const ownerHost = resolveBotHomeHost(sessionHostId, homeHostId)
  const scopedBotId = botKey(ownerHost, bot.botId)
  bot.botId = scopedBotId
  if (record?.origin === 'bot_main' || bot.role === 'main') {
    if (rawProjectPath) learnBotWorkspaceHost(scopedBotId, rawProjectPath, ownerHost)
    else learnBotHost(scopedBotId, ownerHost)
  }
}

/**
 * The local work sessions whose Bot key changes now that their sender's host is known, re-keyed;
 * a session often arrives before the list of the host that sent it.
 */
export function relinkBotWork(summaries: Iterable<SessionSummary>): SessionSummary[] {
  const sent = [...summaries].filter(
    (summary) =>
      summary.origin === 'bot_work' &&
      typeof summary.bot?.homeHostId === 'string' &&
      sessionHost(summary.id) === null,
  )
  for (const { bot } of sent) learnDeviceHomeHost(bot!.homeHostId!, bot!.botId, bot!.requestId)
  return sent.flatMap((summary) => {
    const bot = summary.bot!
    const botId = botKey(resolveBotHomeHost(null, bot.homeHostId), bot.botId)
    return botId === bot.botId ? [] : [{ ...summary, bot: { ...bot, botId } }]
  })
}

function sessionBotHomeHostOf(value: unknown): string | null | undefined {
  const record = value as { id?: unknown; origin?: unknown; bot?: unknown } | null
  const bot = record?.bot as { role?: unknown; homeHostId?: unknown } | null
  if (bot && (record?.origin === 'bot_work' || bot.role === 'work')) {
    if (typeof bot.homeHostId === 'string' && bot.homeHostId.length > 0) return bot.homeHostId
    return null
  }
  if (typeof record?.id === 'string' && sessionBotHomeHosts.has(record.id)) {
    return sessionBotHomeHosts.get(record.id)
  }
  return undefined
}

/**
 * Normalizes a local host RPC result: learns local Bot workspace paths and qualifies cross-host
 * `session.bot.botId` and `from.bot.id` references (when a remote Bot dispatched a `bot_work`
 * session or sent a message to this computer).
 */
export function fromLocalHost(method: string, result: unknown, sessionId?: string): unknown {
  if (typeof result !== 'object' || result === null) return result
  if (method === 'bots.workspaceList' || method === 'bots.spaceList') {
    const record = result as { botId?: unknown; displayPath?: unknown }
    if (typeof record.botId === 'string' && typeof record.displayPath === 'string') {
      learnBotWorkspaceHost(record.botId, record.displayPath, null)
    }
    return result
  }
  if (method === 'sessions.list') {
    for (const item of Array.isArray(result) ? result : []) qualifySessionBot(null, item)
    return result
  }
  if (method === 'sessions.create') {
    qualifySessionBot(null, result)
    return result
  }
  if (method === 'sessions.summary') {
    const record = result as { summary?: unknown; related?: unknown }
    if (record.summary) qualifySessionBot(null, record.summary)
    if (Array.isArray(record.related)) {
      for (const item of record.related) qualifySessionBot(null, item)
    }
    return result
  }
  if (method === 'sessions.listArchived') {
    const items = (result as { items?: unknown }).items
    if (Array.isArray(items)) {
      for (const item of items) {
        const entry = item as { summary?: unknown } | null
        if (entry?.summary) qualifySessionBot(null, entry.summary)
      }
    }
    return result
  }
  if (method === 'sessions.search') {
    const hits = (result as { hits?: unknown }).hits
    if (Array.isArray(hits)) {
      for (const hit of hits) {
        const entry = hit as { summary?: unknown } | null
        if (entry?.summary) qualifySessionBot(null, entry.summary)
      }
    }
    return result
  }
  if (method === 'sessions.open' || method === 'sessions.snapshot') {
    qualifySessionSnapshot(null, result)
    return result
  }
  if (method === 'sessions.page' || method === 'sessions.pageWindow') {
    qualifyOlderPage(null, result, sessionId)
    return result
  }
  if (method === 'sessions.entry') {
    const fallbackHomeHostId =
      sessionId !== undefined ? sessionBotHomeHosts.get(sessionId) : undefined
    qualifyThreadEntry(null, result, fallbackHomeHostId)
    return result
  }
  if (method === 'sessions.get') {
    if ('session' in result || 'entries' in result) qualifySessionSnapshot(null, result)
    else qualifySessionView(null, result)
    return result
  }
  return result
}

/** Normalizes cross-host `session.bot.botId` and `from.bot.id` references on local host events. */
export function fromLocalHostEvent(event: HostEvent): HostEvent {
  if (event.type === 'session.summary') {
    qualifySessionBot(null, event.summary)
  } else if (event.type === 'session.patches') {
    const sid = event.batch.sessionId
    for (const patch of event.batch.patches) {
      const fallbackHomeHostId = sessionBotHomeHosts.get(sid)
      if (patch.op === 'entry.add') {
        qualifyThreadEntry(null, patch.entry, fallbackHomeHostId)
      } else if (
        patch.op === 'entry.update' &&
        patch.changes &&
        typeof patch.changes === 'object'
      ) {
        const changes = patch.changes as { from?: unknown }
        if (changes.from !== undefined) {
          qualifyFromSession(null, changes.from, fallbackHomeHostId)
        }
      } else if (
        patch.op === 'session.update' &&
        patch.changes &&
        typeof patch.changes === 'object'
      ) {
        const changes = patch.changes as { bot?: unknown; queue?: unknown }
        if (changes.bot) qualifySessionBot(null, changes, null, sid)
        const updatedFallback = sessionBotHomeHosts.get(sid)
        if (Array.isArray(changes.queue)) {
          for (const item of changes.queue) {
            const from = (item as { from?: unknown } | null)?.from
            if (from !== undefined) qualifyFromSession(null, from, updatedFallback)
          }
        }
      }
    }
  }
  return event
}

/** The Bots, requests and Bot sessions a host's result or event names, learned as that host's. */
function learnBots(hostId: string, value: unknown): void {
  if (typeof value !== 'object' || value === null) return
  if (Array.isArray(value)) {
    for (const item of value) qualifyBotChannelRecord(hostId, item)
    return
  }
  const record = value as {
    bot?: unknown
    bots?: unknown
    botId?: unknown
    channels?: unknown
    displayPath?: unknown
    request?: unknown
    requests?: unknown
    sessionId?: unknown
    botSessionId?: unknown
  }
  const bots = Array.isArray(record.bots) ? record.bots : [record.bot ?? value]
  for (const bot of bots) {
    const item = bot as {
      id?: unknown
      handle?: unknown
      mainSessionId?: unknown
      chats?: unknown
      workspacePath?: unknown
    } | null
    if (typeof item?.id !== 'string' || typeof item.handle !== 'string') continue
    qualifyBotRecord(hostId, item)
    const scopedId = item.id as string
    learnBotHost(scopedId, hostId)
    if (typeof item.mainSessionId === 'string') sessionHosts.set(item.mainSessionId, hostId)
    if (Array.isArray(item.chats)) {
      for (const chat of item.chats as { sessionId?: unknown }[]) {
        if (typeof chat?.sessionId === 'string') sessionHosts.set(chat.sessionId, hostId)
      }
    }
    if (typeof item.workspacePath === 'string') {
      learnBotWorkspaceHost(scopedId, item.workspacePath, hostId)
    }
  }
  const channels = Array.isArray(record.channels) ? record.channels : [value]
  for (const channel of channels) qualifyBotChannelRecord(hostId, channel)
  if (typeof record.botId === 'string' && record.botId.length > 0) {
    if (typeof record.displayPath === 'string') {
      learnBotWorkspaceHost(record.botId, record.displayPath, hostId)
    }
    record.botId = botKey(hostId, record.botId)
  }
  const requests = Array.isArray(record.requests) ? record.requests : [record.request ?? value]
  for (const request of requests) {
    const item = request as {
      id?: unknown
      botId?: unknown
      prompt?: unknown
      workspace?: unknown
      targetHostId?: unknown
      projectPath?: unknown
      escalatedSessionId?: unknown
    } | null
    if (typeof item?.id !== 'string' || typeof item.botId !== 'string') continue
    qualifyBotRequestRecord(hostId, item)
    const scopedBotId = item.botId as string
    if (typeof item.prompt === 'string') learnBotRequestHost(item.id, hostId)
    if (typeof item.escalatedSessionId === 'string') {
      sessionHosts.set(item.escalatedSessionId, hostId)
    }
    if (
      item.workspace === true &&
      item.targetHostId === null &&
      typeof item.projectPath === 'string'
    ) {
      learnBotWorkspaceHost(scopedBotId, item.projectPath, hostId)
    }
  }
  if (typeof record.botSessionId === 'string') sessionHosts.set(record.botSessionId, hostId)
  if (typeof record.sessionId === 'string' && record.bot) sessionHosts.set(record.sessionId, hostId)
}

/** A host's artifacts as the window names their projects, each learned as that host's. */
function qualifyArtifacts(hostId: string, value: unknown): void {
  for (const artifact of Array.isArray(value) ? value : []) {
    const record = artifact as { id?: unknown; project?: unknown } | null
    if (typeof record?.id !== 'string') continue
    learnArtifactHost(record.id, hostId)
    if (typeof record.project === 'string' && hostOfPath(record.project) === null) {
      record.project = onHost(hostId, record.project)
    }
  }
}

function qualifyProjects(hostId: string, value: unknown): void {
  const list = Array.isArray(value) ? value : [value]
  for (const project of list) {
    const record = project as {
      path?: unknown
      folders?: unknown
      missingFolders?: unknown
      repositories?: unknown
      worktreeRepositories?: unknown
      suggestedFolders?: unknown
      movedFrom?: unknown
    } | null
    if (typeof record?.path === 'string' && hostOfPath(record.path) === null) {
      record.path = onHost(hostId, record.path)
    }
    if (Array.isArray(record?.movedFrom)) {
      for (const moved of record.movedFrom) {
        const entry = moved as { path?: unknown } | null
        if (typeof entry?.path === 'string' && hostOfPath(entry.path) === null) {
          entry.path = onHost(hostId, entry.path)
        }
      }
    }
    if (Array.isArray(record?.folders)) {
      record.folders = record.folders.map((folder) =>
        typeof folder === 'string' && hostOfPath(folder) === null ? onHost(hostId, folder) : folder,
      )
    }
    if (Array.isArray(record?.missingFolders)) {
      record.missingFolders = record.missingFolders.map((folder) =>
        typeof folder === 'string' && hostOfPath(folder) === null ? onHost(hostId, folder) : folder,
      )
    }
    if (Array.isArray(record?.repositories)) {
      for (const repository of record.repositories) {
        const entry = repository as { path?: unknown } | null
        if (typeof entry?.path === 'string' && hostOfPath(entry.path) === null) {
          entry.path = onHost(hostId, entry.path)
        }
      }
    }
    if (Array.isArray(record?.worktreeRepositories)) {
      record.worktreeRepositories = record.worktreeRepositories.map((item) =>
        typeof item === 'string' && hostOfPath(item) === null ? onHost(hostId, item) : item,
      )
    }
    if (Array.isArray(record?.suggestedFolders)) {
      for (const suggested of record.suggestedFolders) {
        const entry = suggested as { path?: unknown } | null
        if (typeof entry?.path === 'string' && hostOfPath(entry.path) === null) {
          entry.path = onHost(hostId, entry.path)
        }
      }
    }
  }
}

function qualifyFolderChange(hostId: string, value: unknown): void {
  const { current, last } = (value ?? {}) as { current?: unknown; last?: unknown }
  for (const change of [current, last]) {
    const record = change as { path?: unknown; to?: unknown } | null | undefined
    if (!record) continue
    if (typeof record.path === 'string' && hostOfPath(record.path) === null) {
      record.path = onHost(hostId, record.path)
    }
    if (typeof record.to === 'string' && hostOfPath(record.to) === null) {
      record.to = onHost(hostId, record.to)
    }
  }
}

function qualifyRepositorySummaries(hostId: string, value: unknown): void {
  if (!Array.isArray(value)) return
  for (const summary of value) {
    const entry = summary as { root?: unknown } | null
    if (typeof entry?.root === 'string' && hostOfPath(entry.root) === null) {
      entry.root = onHost(hostId, entry.root)
    }
  }
}

/**
 * A host of an earlier version titles a Bot's Routine run with a block meant for the agent. Without
 * a title, the run shows its Routine's name.
 */
function dropBotRoutineTitle(record: { title?: unknown }): void {
  if (typeof record.title === 'string' && isBotRoutineTitle(record.title)) record.title = null
}

function qualifySession(hostId: string, value: unknown): void {
  const record = value as {
    id?: unknown
    agentId?: unknown
    projectPath?: unknown
    projectOwner?: unknown
    folders?: unknown
    title?: unknown
    origin?: unknown
    bot?: unknown
    worktree?: unknown
    agentWorktree?: unknown
  } | null
  if (!record || typeof record.id !== 'string' || typeof record.agentId !== 'string') return
  if (record.origin === 'routine') dropBotRoutineTitle(record)
  const rawProjectPath =
    typeof record.projectPath === 'string' ? hostPath(record.projectPath) : null
  if (typeof record.projectPath === 'string' && hostOfPath(record.projectPath) === null) {
    record.projectPath = onHost(hostId, record.projectPath)
  }
  if (typeof record.projectOwner === 'string' && hostOfPath(record.projectOwner) === null) {
    record.projectOwner = onHost(hostId, record.projectOwner)
  }
  if (Array.isArray(record.folders)) {
    record.folders = record.folders.map((folder) =>
      typeof folder === 'string' && hostOfPath(folder) === null ? onHost(hostId, folder) : folder,
    )
  }
  sessionHosts.set(record.id, hostId)
  qualifySessionBot(hostId, record, rawProjectPath)
  qualifySessionRoutine(hostId, record)
  if (record.worktree !== undefined) qualifyWorktree(hostId, record.worktree)
  if (record.agentWorktree !== undefined) qualifyWorktree(hostId, record.agentWorktree)
}

function qualifySessions(hostId: string, value: unknown): void {
  if (Array.isArray(value)) {
    for (const session of value) qualifySession(hostId, session)
    return
  }
  if (typeof value === 'object' && value !== null) {
    const delta = value as { changed?: unknown }
    if (Array.isArray(delta.changed)) {
      for (const session of delta.changed) qualifySession(hostId, session)
      return
    }
  }
  qualifySession(hostId, value)
}

function qualifyHandoff(hostId: string, value: unknown): void {
  const handoff = value as { botId?: unknown; name?: unknown } | null | undefined
  if (
    typeof handoff?.botId === 'string' &&
    handoff.botId.length > 0 &&
    typeof handoff.name === 'string'
  ) {
    handoff.botId = botKey(hostId, handoff.botId)
  }
}

/**
 * Qualifies `from.handoff.botId` (on remote sessions) and `from.bot.id` (on both local and remote
 * sessions) into renderer-scoped Bot keys according to `resolveBotHomeHost`.
 */
function qualifyFromSession(
  sessionHostId: string | null,
  value: unknown,
  fallbackHomeHostId?: string | null,
): void {
  if (typeof value !== 'object' || value === null) return
  const from = value as { hostId?: unknown; handoff?: unknown; bot?: unknown }
  if (sessionHostId !== null && from.handoff !== undefined) {
    qualifyHandoff(sessionHostId, from.handoff)
  }
  const bot = from.bot as { id?: unknown } | null | undefined
  if (typeof bot?.id === 'string' && bot.id.length > 0) {
    if (hostOfBotKey(bot.id) !== null) return
    const rawHomeHostId =
      from.hostId === null
        ? null
        : typeof from.hostId === 'string' && from.hostId.length > 0
          ? from.hostId
          : fallbackHomeHostId
    const ownerHost = resolveBotHomeHost(sessionHostId, rawHomeHostId)
    bot.id = botKey(ownerHost, bot.id)
  }
}

function qualifyThreadEntry(
  hostId: string | null,
  entry: unknown,
  fallbackHomeHostId?: string | null,
): void {
  if (typeof entry !== 'object' || entry === null) return
  const record = entry as Record<string, unknown>
  switch (record.kind) {
    case 'agent':
    case 'thought':
    case 'plan':
    case 'compaction':
    case 'turn_end':
    case 'subagent':
    case 'session_started':
    case 'session_message':
    case 'remote_delegation':
    case 'notice':
      return
    case 'user': {
      if (record.from !== undefined) qualifyFromSession(hostId, record.from, fallbackHomeHostId)
      return
    }
    case 'tool':
      if (hostId !== null && record.structured !== undefined) qualify(hostId, record.structured, 0)
      return
    case 'artifact':
      if (hostId !== null && typeof record.artifactId === 'string') {
        hintArtifactHost(record.artifactId, hostId)
      }
      return
    default:
      if (hostId !== null) qualify(hostId, entry, 0, fallbackHomeHostId)
  }
}

function qualifySessionView(hostId: string | null, value: unknown): void {
  if (typeof value !== 'object' || value === null) return
  const fallbackHomeHostId = sessionBotHomeHostOf(value)
  if (hostId !== null) qualifySession(hostId, value)
  else qualifySessionBot(null, value)
  const view = value as { queue?: unknown }
  if (Array.isArray(view.queue)) {
    for (const item of view.queue) {
      const from = (item as { from?: unknown } | null)?.from
      if (from !== undefined) qualifyFromSession(hostId, from, fallbackHomeHostId)
    }
  }
}

function qualifySessionSnapshot(hostId: string | null, value: unknown): void {
  if (typeof value !== 'object' || value === null) return
  const snapshot = value as { session?: unknown; entries?: unknown }
  const fallbackHomeHostId = sessionBotHomeHostOf(snapshot.session)
  if (snapshot.session !== undefined) qualifySessionView(hostId, snapshot.session)
  if (Array.isArray(snapshot.entries)) {
    for (const entry of snapshot.entries) qualifyThreadEntry(hostId, entry, fallbackHomeHostId)
  }
}

function qualifyOlderPage(hostId: string | null, value: unknown, sessionId?: string): void {
  if (typeof value !== 'object' || value === null) return
  const page = value as { sessionId?: unknown; entries?: unknown }
  const sid =
    sessionId ??
    (typeof page.sessionId === 'string' && page.sessionId.length > 0 ? page.sessionId : undefined)
  const fallbackHomeHostId = sid !== undefined ? sessionBotHomeHosts.get(sid) : undefined
  if (Array.isArray(page.entries)) {
    for (const entry of page.entries) qualifyThreadEntry(hostId, entry, fallbackHomeHostId)
  }
}

function qualifyPathCountMap(hostId: string, value: unknown): Record<string, number> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const out: Record<string, number> = {}
  for (const [key, count] of Object.entries(value as Record<string, unknown>)) {
    if (typeof count !== 'number') continue
    const qualified = hostOfPath(key) === null ? onHost(hostId, key) : key
    out[qualified] = count
  }
  return out
}

function qualifyArchivedStats(hostId: string, value: unknown): void {
  if (typeof value !== 'object' || value === null) return
  const stats = value as { byProject?: unknown; byProjectTopLevel?: unknown; byBot?: unknown }
  const byProject = qualifyPathCountMap(hostId, stats.byProject)
  if (byProject) stats.byProject = byProject
  const byProjectTopLevel = qualifyPathCountMap(hostId, stats.byProjectTopLevel)
  if (byProjectTopLevel) stats.byProjectTopLevel = byProjectTopLevel
  if (typeof stats.byBot === 'object' && stats.byBot !== null && !Array.isArray(stats.byBot)) {
    const byBot: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(stats.byBot as Record<string, unknown>)) {
      byBot[botKey(hostId, key)] = entry
    }
    stats.byBot = byBot
  }
}

function learnSearchHits(hostId: string, value: unknown): void {
  const hits = (value as { hits?: unknown } | null)?.hits
  if (!Array.isArray(hits)) return
  for (const hit of hits) {
    const id = (hit as { sessionId?: unknown } | null)?.sessionId
    if (typeof id === 'string' && id.length > 0) sessionHosts.set(id, hostId)
  }
}

function qualifyWorktreeSettings(hostId: string, value: unknown): void {
  if (typeof value !== 'object' || value === null) return
  const settings = value as { repositories?: unknown }
  if (Array.isArray(settings.repositories)) {
    settings.repositories = settings.repositories.map((item) =>
      typeof item === 'string' && hostOfPath(item) === null ? onHost(hostId, item) : item,
    )
  }
}

function qualifyWorktree(hostId: string, value: unknown): void {
  if (typeof value !== 'object' || value === null) return
  const folder = value as {
    path?: unknown
    cwd?: unknown
    repositories?: unknown
    kept?: unknown
  }
  if (typeof folder.path === 'string' && folder.path !== '' && hostOfPath(folder.path) === null) {
    folder.path = onHost(hostId, folder.path)
  }
  if (typeof folder.cwd === 'string' && folder.cwd !== '' && hostOfPath(folder.cwd) === null) {
    folder.cwd = onHost(hostId, folder.cwd)
  }
  if (Array.isArray(folder.repositories)) {
    for (const repo of folder.repositories) {
      const entry = repo as { repo?: unknown; path?: unknown } | null
      if (typeof entry?.repo === 'string' && entry.repo !== '' && hostOfPath(entry.repo) === null) {
        entry.repo = onHost(hostId, entry.repo)
      }
      if (typeof entry?.path === 'string' && entry.path !== '' && hostOfPath(entry.path) === null) {
        entry.path = onHost(hostId, entry.path)
      }
    }
  }
  if (Array.isArray(folder.kept)) {
    for (const item of folder.kept) {
      const entry = item as { repo?: unknown; path?: unknown } | null
      if (typeof entry?.repo === 'string' && entry.repo !== '' && hostOfPath(entry.repo) === null) {
        entry.repo = onHost(hostId, entry.repo)
      }
      if (typeof entry?.path === 'string' && entry.path !== '' && hostOfPath(entry.path) === null) {
        entry.path = onHost(hostId, entry.path)
      }
    }
  }
}

function retargetPath(targetHostId: string | null, value: string): string {
  const raw = hostPath(value)
  return targetHostId !== null ? onHost(targetHostId, raw) : raw
}

function retargetNonEmptyPath(targetHostId: string | null, value: string): string {
  return value === '' ? '' : retargetPath(targetHostId, value)
}

function retargetWorktree(
  targetHostId: string | null,
  worktree: NonNullable<SessionSummary['worktree']>,
): NonNullable<SessionSummary['worktree']> {
  return {
    ...worktree,
    path: retargetNonEmptyPath(targetHostId, worktree.path),
    ...(typeof worktree.cwd === 'string'
      ? { cwd: retargetNonEmptyPath(targetHostId, worktree.cwd) }
      : {}),
    ...(Array.isArray(worktree.repositories)
      ? {
          repositories: worktree.repositories.map((entry) => ({
            ...entry,
            repo: retargetNonEmptyPath(targetHostId, entry.repo),
            path: retargetNonEmptyPath(targetHostId, entry.path),
          })),
        }
      : {}),
    ...(Array.isArray(worktree.kept)
      ? {
          kept: worktree.kept.map((entry) => ({
            ...entry,
            repo: retargetNonEmptyPath(targetHostId, entry.repo),
            path: retargetNonEmptyPath(targetHostId, entry.path),
          })),
        }
      : {}),
  }
}

/**
 * Re-qualifies every host-scoped path field on a `SessionSummary` (`projectPath`, `projectOwner`,
 * `folders`, `worktree`, `agentWorktree`) to match `targetHostId` (unqualified when null).
 * Strips any prior `kettu-host:<other>:` prefix first so summaries forwarded through a different
 * origin host never keep that host's prefix.
 */
export function retargetSessionSummary(
  targetHostId: string | null,
  summary: SessionSummary,
): SessionSummary {
  return {
    ...summary,
    projectPath: retargetPath(targetHostId, summary.projectPath),
    ...(typeof summary.projectOwner === 'string'
      ? { projectOwner: retargetPath(targetHostId, summary.projectOwner) }
      : {}),
    ...(Array.isArray(summary.folders)
      ? { folders: summary.folders.map((folder) => retargetPath(targetHostId, folder)) }
      : {}),
    ...(summary.worktree ? { worktree: retargetWorktree(targetHostId, summary.worktree) } : {}),
    ...(summary.agentWorktree
      ? {
          agentWorktree: {
            ...summary.agentWorktree,
            path: retargetNonEmptyPath(targetHostId, summary.agentWorktree.path),
          },
        }
      : {}),
  }
}

export interface DispatchManualCrossHostDelegationDeps {
  requestAt?: typeof hostAt
  getSelfHostId?: () => string | null
  upsertSession?: (summary: SessionSummary) => void
  learnSessionHost?: (hostId: string, sessionId: string) => void
  forgetSessionHost?: (sessionId: string) => void
  language?: () => string | undefined
  emptyTaskError?: () => string
  localHostUnavailableError?: () => string
}

/**
 * Core manual cross-host delegation dispatcher: translates `(originHostId, targetHostId)` into the
 * origin host's perspective (resolving this computer's paired `selfHostId` when delegating from a
 * remote session back to this computer), invokes `sessions.dispatchRemote`, and re-normalizes every
 * host-scoped path field and `sessionHosts` entry against the true target host.
 */
export async function dispatchManualCrossHostDelegation(
  input: ExecuteCrossHostDelegationInput,
  deps: DispatchManualCrossHostDelegationDeps = {},
): Promise<{ delegationId: string; summary: SessionSummary }> {
  const promptText = input.promptText.trim()
  if (!promptText) {
    throw new Error(deps.emptyTaskError?.() ?? i18n.t('composer:crossHostDelegation.emptyTask'))
  }
  const requestAt = deps.requestAt ?? hostAt
  const selfHostId = input.selfHostId ?? deps.getSelfHostId?.() ?? null
  const targetHostId = resolveRemoteDispatchTargetHostId({
    originHostId: input.originHostId,
    targetHostId: input.targetHostId,
    selfHostId,
  })
  if (targetHostId === undefined) {
    throw new Error(
      deps.localHostUnavailableError?.() ??
        i18n.t('composer:crossHostDelegation.localHostUnavailable'),
    )
  }
  const rawProjectPath = input.targetProjectPath === null ? null : hostPath(input.targetProjectPath)
  const language = deps.language ? deps.language() : i18n.language || undefined
  const result = await requestAt(input.originHostId, 'sessions.dispatchRemote', {
    originSessionId: input.originSessionId,
    targetHostId,
    targetHostName: input.targetHostName,
    ...(input.targetHostPlatform
      ? { targetHostPlatform: input.targetHostPlatform as Platform }
      : {}),
    targetProjectPath: rawProjectPath,
    targetProjectName: input.targetProjectName,
    targetAgentId: input.targetAgentId,
    targetAgentName: input.targetAgentName,
    taskText: input.taskText,
    promptText,
    ...(input.mode ? { mode: input.mode } : {}),
    ...(input.worktree ? { worktree: true } : {}),
    ...(language ? { language } : {}),
  })

  const effectiveTargetHostId = input.targetHostId
  const qualifiedSummary = retargetSessionSummary(effectiveTargetHostId, result.summary)

  if (effectiveTargetHostId !== null) {
    if (deps.learnSessionHost) deps.learnSessionHost(effectiveTargetHostId, qualifiedSummary.id)
    else learnSessionHosts(effectiveTargetHostId, [qualifiedSummary.id])
  } else {
    if (deps.forgetSessionHost) deps.forgetSessionHost(qualifiedSummary.id)
    else forgetSessionHost(qualifiedSummary.id)
  }
  deps.upsertSession?.(qualifiedSummary)
  return { delegationId: result.delegationId, summary: qualifiedSummary }
}

function qualifyAgentInboxItem(hostId: string, value: unknown): void {
  if (typeof value !== 'object' || value === null) return
  const record = value as {
    id?: unknown
    sessionId?: unknown
    botId?: unknown
    projectPath?: unknown
    artifacts?: unknown
    done?: { artifacts?: unknown } | null
    options?: unknown
  }
  if (typeof record.id === 'string') agentInboxHosts.set(record.id, hostId)
  if (typeof record.sessionId === 'string') sessionHosts.set(record.sessionId, hostId)
  if (typeof record.botId === 'string' && record.botId.length > 0) {
    record.botId = botKey(hostId, record.botId)
  }
  if (typeof record.projectPath === 'string' && hostOfPath(record.projectPath) === null) {
    record.projectPath = onHost(hostId, record.projectPath)
  }
  const hintArtifacts = (list: unknown): void => {
    if (!Array.isArray(list)) return
    for (const art of list) {
      const id = (art as { id?: unknown } | null)?.id
      if (typeof id === 'string') hintArtifactHost(id, hostId)
    }
  }
  hintArtifacts(record.artifacts)
  hintArtifacts(record.done?.artifacts)
  if (Array.isArray(record.options)) {
    for (const opt of record.options) {
      const preview = (opt as { preview?: { kind?: unknown; artifactId?: unknown } } | null)
        ?.preview
      if (preview?.kind === 'artifact' && typeof preview.artifactId === 'string') {
        hintArtifactHost(preview.artifactId, hostId)
      }
    }
  }
}

/** Qualifies each project path in place, as a result is the host's own copy, and learns sessions. */
function qualify(
  hostId: string,
  value: unknown,
  depth: number,
  fallbackHomeHostId?: string | null,
): void {
  if (typeof value !== 'object' || value === null || depth >= MAX_DEPTH) return
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return
  if (Array.isArray(value)) {
    for (const item of value) qualify(hostId, item, depth + 1, fallbackHomeHostId)
    return
  }
  const record = value as Record<string, unknown>
  qualifyRoutineId(hostId, record)
  if (record.kind === 'artifact' && typeof record.artifactId === 'string') {
    hintArtifactHost(record.artifactId, hostId)
  }
  if (
    typeof record.botId === 'string' &&
    record.botId.length > 0 &&
    (record.role === 'main' || record.role === 'work')
  ) {
    qualifySessionBot(hostId, { bot: record })
  } else if (typeof record.kind === 'string' && record.kind.startsWith('bot_')) {
    if (typeof record.botId === 'string' && record.botId.length > 0) {
      record.botId = botKey(hostId, record.botId)
    }
    if (typeof record.requestId === 'string' && record.requestId.length > 0) {
      learnBotRequestHost(record.requestId, hostId)
    }
    if (record.kind === 'bot_change') {
      const proposer = record.proposer as { botId?: unknown } | null | undefined
      if (typeof proposer?.botId === 'string' && proposer.botId.length > 0) {
        proposer.botId = botKey(hostId, proposer.botId)
      }
      const outcome = record.outcome as { kind?: unknown; botId?: unknown } | null | undefined
      if (
        outcome?.kind === 'done' &&
        typeof outcome.botId === 'string' &&
        outcome.botId.length > 0
      ) {
        outcome.botId = botKey(hostId, outcome.botId)
      }
    }
  }
  if (record.from !== undefined && typeof record.from === 'object' && record.from !== null) {
    qualifyFromSession(hostId, record.from, fallbackHomeHostId)
  }
  const handoff = record.handoff as { botId?: unknown; name?: unknown } | null | undefined
  if (
    typeof handoff?.botId === 'string' &&
    handoff.botId.length > 0 &&
    typeof handoff.name === 'string'
  ) {
    handoff.botId = botKey(hostId, handoff.botId)
  }
  if (
    typeof record.id === 'string' &&
    typeof record.agentId === 'string' &&
    typeof record.sessionId !== 'string'
  ) {
    qualifySession(hostId, record)
  } else {
    if (typeof record.projectPath === 'string' && hostOfPath(record.projectPath) === null) {
      // 跨主机步骤轮次或摘要可能显式指向第三台主机，保留其自身 hostId 而不覆写为父任务主机。
      const targetHost =
        typeof record.hostId === 'string' && record.hostId.length > 0 ? record.hostId : hostId
      record.projectPath = onHost(targetHost, record.projectPath)
    }
    if (typeof record.projectOwner === 'string' && hostOfPath(record.projectOwner) === null) {
      record.projectOwner = onHost(hostId, record.projectOwner)
    }
  }
  if (
    typeof record.importedProjectPath === 'string' &&
    hostOfPath(record.importedProjectPath) === null
  ) {
    record.importedProjectPath = onHost(hostId, record.importedProjectPath)
  }
  // A session's worktrees are folders of its host too, which its panels open.
  if (record.worktree !== undefined) qualifyWorktree(hostId, record.worktree)
  if (record.agentWorktree !== undefined) qualifyWorktree(hostId, record.agentWorktree)
  for (const key in record) {
    if (!Object.hasOwn(record, key)) continue
    const item = record[key]
    if (typeof item === 'object' && item !== null) {
      qualify(hostId, item, depth + 1, fallbackHomeHostId)
    }
  }
}

/** A terminal request to the host its terminal or project is on. */
export function terminals<M extends TerminalMethod>(
  method: M,
  params: TerminalParams<M>,
): Promise<TerminalResult<M>> {
  const { id, projectPath } = (params ?? {}) as { id?: unknown; projectPath?: unknown }
  const hostId =
    typeof id === 'string'
      ? terminalHost(id)
      : typeof projectPath === 'string'
        ? pathHost(projectPath)
        : null
  return terminalsAt(hostId, method, params)
}

/** A terminal request to the host named, null being this computer. */
export function terminalsAt<M extends TerminalMethod>(
  hostId: string | null,
  method: M,
  params: TerminalParams<M>,
): Promise<TerminalResult<M>> {
  if (hostId === null) return window.kettu.terminals.request(method, params)
  return window.kettu.hosts.request(hostId, method, toHost(method, params, 0)).then((result) => {
    learnTerminals(hostId, result)
    return result as TerminalResult<M>
  })
}

/**
 * Fire-and-forget terminal message (input, flow-control acks). Uses the direct one-way port path
 * on this computer to avoid per-keystroke RPC round-trips, falling back to a normal request for
 * remote hosts or clients without `notify`.
 */
export function notifyTerminal<M extends TerminalMethod>(
  method: M,
  params: TerminalParams<M>,
): void {
  const { id, projectPath } = (params ?? {}) as { id?: unknown; projectPath?: unknown }
  const hostId =
    typeof id === 'string'
      ? terminalHost(id)
      : typeof projectPath === 'string'
        ? pathHost(projectPath)
        : null
  if (hostId === null && window.kettu.terminals.notify) {
    window.kettu.terminals.notify(method, params)
    return
  }
  void terminalsAt(hostId, method, params).catch(() => undefined)
}

/** A host's terminal event as the window names folders, with the terminal it names learned. */
export function fromHostTerminalEvent(hostId: string, event: TerminalEvent): TerminalEvent {
  if (event.type === 'terminal.info') learnTerminals(hostId, event.info)
  else terminalHosts.set(event.id, hostId)
  return event
}

/** Qualifies the folders of the terminals a host describes, in place, and learns their host. */
function learnTerminals(hostId: string, value: unknown): void {
  for (const info of Array.isArray(value) ? value : [value]) {
    const record = info as { id?: unknown; projectPath?: unknown } | null
    if (typeof record?.id !== 'string' || typeof record.projectPath !== 'string') continue
    if (hostOfPath(record.projectPath) === null) {
      record.projectPath = onHost(hostId, record.projectPath)
    }
    terminalHosts.set(record.id, hostId)
  }
}

/** The code of a host or port error, if it has one. */
export const errorCode = portErrorCode

const UNTRUSTED_IPC_ERROR = /Rejected "[^"]+" (?:call|message) from untrusted sender/

function rawErrorMessage(error: unknown): string {
  return error instanceof Error
    ? error.message
    : typeof error === 'object' && error !== null && 'message' in error
      ? String((error as { message: unknown }).message)
      : String(error)
}

/** Whether `error` indicates main revoked this window's IPC access until it reloads. */
export function isWindowRevokedError(error: unknown): boolean {
  if (errorCode(error) === 'window_revoked') return true
  return UNTRUSTED_IPC_ERROR.test(rawErrorMessage(error))
}

/**
 * Reloads the current app window via Electron's dedicated recovery IPC on desktop (which hides
 * browser views and bypasses subframe revocation), falling back to `window.location.reload()`.
 */
export function reloadAppWindow(): void {
  if (typeof window === 'undefined') return
  const kettu = window.kettu
  if (kettu?.client !== 'web' && typeof kettu?.app?.reloadWindow === 'function') {
    try {
      kettu.app.reloadWindow()
      return
    } catch {
      // Fall through to a renderer-side reload if the preload bridge is unavailable.
    }
  }
  window.location.reload()
}

/** What to show for a failed request: the host's own words, or the port's in the user's language. */
export function errorMessage(error: unknown): string {
  // The preload cannot translate, so its one error a user meets is worded here.
  if (errorCode(error) === 'window_revoked') return i18n.t('errors.windowRevoked')
  if (errorCode(error) === 'host_restarted') return i18n.t('errors.hostRestarted')
  if (errorCode(error) === 'host_offline') return i18n.t('errors.hostOffline')
  if (errorCode(error) === 'timeout') return i18n.t('errors.hostTimeout')
  if (errorCode(error) === 'terminal_not_allowed') return i18n.t('errors.terminalNotAllowed')
  const raw = rawErrorMessage(error)
  if (UNTRUSTED_IPC_ERROR.test(raw)) return i18n.t('errors.windowRevoked')
  return raw
}

const SAFE_LOG_ERROR_CODE = /^[A-Za-z0-9_.:-]{1,64}$/
const MAX_LOG_ERROR_REASON_CHARS = 200
const TRANSLATED_PORT_ERROR_CODES = new Set([
  'window_revoked',
  'host_restarted',
  'host_offline',
  'timeout',
  'terminal_not_allowed',
])

/**
 * Formats a host, port, or thrown error into a single-line diagnostic summary with a safe error
 * code and concise reason. Never serializes the whole error object, `data`, or request parameters.
 */
export function errorLogSummary(error: unknown): string {
  const rawCode = errorCode(error)?.trim() ?? null
  const code = rawCode !== null && SAFE_LOG_ERROR_CODE.test(rawCode) ? rawCode : null
  const hasDisplayableMessage =
    typeof error === 'string' ||
    (error instanceof Error && typeof error.message === 'string') ||
    (typeof error === 'object' &&
      error !== null &&
      'message' in error &&
      typeof (error as { message: unknown }).message === 'string') ||
    (code !== null && TRANSLATED_PORT_ERROR_CODES.has(code))

  const compact = hasDisplayableMessage ? errorMessage(error).replace(/\s+/g, ' ').trim() : ''
  let reason: string | null = null
  if (compact !== '' && compact !== '[object Object]') {
    const chars = Array.from(compact)
    reason =
      chars.length <= MAX_LOG_ERROR_REASON_CHARS
        ? compact
        : `${chars.slice(0, MAX_LOG_ERROR_REASON_CHARS).join('')}…`
  }

  if (code && reason && reason !== code) return `${code}: ${reason}`
  if (code) return code
  if (reason) return reason
  return 'unknown_error'
}
