import { withArtifactTypes } from './artifact-types-asked'
import type {
  HostEvent,
  HostMethod,
  HostParams,
  HostResult,
  SessionSummary,
} from '@shared/agent-host'
import { filterValidAgentStatuses } from '@shared/agents'
import { artifactRef } from '@shared/artifacts'
import {
  resolveRemoteDispatchTargetHostId,
  type ExecuteCrossHostDelegationInput,
} from '@shared/cross-host-delegation'
import type { Platform } from '@shared/platform'
import { isBotRoutineTitle } from '@shared/prompt-headers'
import { formatPortErrorMessage, portErrorCode, toPortRequestError } from '@shared/port-rpc'
import { hostOfSessionKey, rawSessionId, sessionKey } from '@shared/session-keys'
import type {
  TerminalEvent,
  TerminalMethod,
  TerminalParams,
  TerminalResult,
} from '@shared/terminal-host'
import { hostDownReason, qualifyFolderAnswer, qualifyFolderChange } from './host-folder-change'
import { hostOfPath, hostPath, onHost } from './host-paths'
import {
  qualifyRemoteArchivedStats,
  qualifyRemoteArtifactsList,
  qualifyRemoteBotChats,
  qualifyRemoteBotProposals,
  qualifyRemoteBotRequestSessionRefs,
  qualifyRemoteEventSessionIds,
  qualifyRemoteRpcSessionIds,
  qualifyRemoteSessionOrder,
  qualifyRemoteSessionSummaryIds,
  qualifyRemoteSessionViewExtras,
  qualifyRemoteTerminalSessionIds,
  scopeRemoteSessionId,
} from './host-session-qualify'
import {
  dispatchShowOnHosts,
  followPairedRemoteHosts,
  forgetAllHostSessions,
  forgetSessionHost,
  hintRemoteSessionHosts,
  learnLocalResultSessions,
  learnLocalSessions,
  learnRemoteSessionHosts as learnSessionHosts,
  lookupSessionHost as sessionHost,
  markSessionLocal,
  normalizeOpenSessionId,
  probeLocalSessionWith,
  resolveRecordTargetHost,
  resolveSessionHost,
  resolveStrictMethodRoute,
  sessionBotHomeHosts,
  sessionHostUnknownError,
  sessionIdForStrictMethod,
  sessionKeyForHost,
  setKnownRemoteHostCheck,
  stripRemoteSessionParam,
  type ShowOnHostsDeps,
} from './host-session-routing'
import { i18n } from './i18n'
import { keepArtifactHosts, keptArtifactHosts } from './kept-artifact-hosts'
import { noteHostRequest } from './own-answers'

export {
  dispatchShowOnHosts,
  followPairedRemoteHosts,
  forgetSessionHost,
  hostOfSessionKey,
  learnLocalSessions,
  learnSessionHosts,
  markSessionLocal,
  normalizeOpenSessionId,
  rawSessionId,
  resolveRecordTargetHost,
  resolveSessionHost,
  sessionHost,
  sessionHostUnknownError,
  sessionKey,
  sessionKeyForHost,
  type ShowOnHostsDeps,
}

/** Read-only probe asking this computer whether it owns an unknown bare session ID. */
export function probeLocalSessionSummary(sessionId: string): Promise<SessionSummary | null> {
  return probeLocalSessionWith(sessionId, (id) =>
    hostAt(null, 'sessions.summary', { sessionId: id }),
  )
}

/** Read-only boolean check asking this computer whether it owns an unknown bare session ID. */
export async function probeLocalSession(sessionId: string): Promise<boolean> {
  return (await probeLocalSessionSummary(sessionId)) !== null
}

/**
 * The paired host behind the device ID that work sent to this computer keeps as `bot.homeHostId`.
 * The record itself stays a device ID, since the session's host authorizes delivery calls by it.
 */
const deviceHomeHosts = new Map<string, string>()

/** The other host an attachment was added on, for the requests that name it by id. */
const attachmentHosts = new Map<string, string>()

/** The other host a terminal runs on, learned from what that host says of it. */
const terminalHosts = new Map<string, string>()

/**
 * The other host an artifact is kept on, learned from that host's lists, events and sessions, and
 * kept in this computer's storage, so an artifact the window shows again after a restart is asked
 * of its own host before that host's lists are read.
 */
const artifactHosts = new Map<string, string>(keptArtifactHosts())

const saveArtifactHosts = (): void => keepArtifactHosts(artifactHosts)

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
  setKnownRemoteHostCheck(test)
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

/** The other host an attachment was added on, or null for this computer's and the unknown. */
export function attachmentHost(id: string): string | null {
  return attachmentHosts.get(id) ?? null
}

/** Remembers the other host of an attachment a draft kept from an earlier run. */
export function learnAttachmentHost(id: string, hostId: string): void {
  attachmentHosts.set(id, hostId)
}

/** Forgets every session of a host this computer no longer connects to. */
export function forgetHostSessions(hostId: string): void {
  forgetAllHostSessions(hostId)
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
  const target = resolveStrictMethodRoute(method, params, routeOf)
  if (target !== undefined) return hostAt(target, method, params)
  const sessionId = sessionIdForStrictMethod(method, params)
  if (!sessionId) return Promise.reject(sessionHostUnknownError())
  return probeLocalSession(sessionId).then((isLocal) => {
    if (!isLocal) throw sessionHostUnknownError()
    return hostAt(null, method, params)
  })
}

function rethrowPortError(error: unknown): never {
  throw toPortRequestError(error)
}

/** A request to the host named, null being this computer. */
export function hostAt<M extends HostMethod>(
  hostId: string | null,
  method: M,
  given: HostParams<M>,
): Promise<HostResult<M>> {
  const params = withArtifactTypes(method, given)
  const contextSessionId =
    typeof params === 'object' &&
    params !== null &&
    typeof (params as { sessionId?: unknown }).sessionId === 'string'
      ? (params as { sessionId: string }).sessionId
      : undefined
  if (hostId === null) {
    const request = window.kettu.agents.request(method, params).then((result) => {
      fromLocalHost(method, result, contextSessionId)
      return result
    }, rethrowPortError)
    return noteHostRequest(method, given, request)
  }
  const request = window.kettu.hosts
    .request(hostId, method, toHost(method, params, 0))
    .then(
      (result) => fromHost(hostId, method, result, contextSessionId) as HostResult<M>,
      rethrowPortError,
    )
  return noteHostRequest(method, given, request)
}

/** Each host hears which of its sessions the window shows, a host that showed some none now. */
async function showOnHosts(
  sessionIds: string[],
  focused?: boolean,
  opened?: string[],
): Promise<void> {
  const payload = (ids: string[]): HostParams<'sessions.show'> => ({
    sessionIds: ids,
    ...(ids.length > 0 ? { reminders: true } : {}),
    ...(focused !== undefined && ids.length > 0 ? { focused } : {}),
    ...(opened !== undefined && ids.length > 0
      ? { opened: opened.filter((id) => ids.includes(id)) }
      : {}),
  })
  await dispatchShowOnHosts(sessionIds, showing, {
    sendLocal: (ids) =>
      window.kettu.agents.request('sessions.show', payload(ids)).catch(rethrowPortError),
    sendRemote: (hostId, ids) => hostAt(hostId, 'sessions.show', payload(ids)),
    probeLocal: probeLocalSession,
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
        key === 'projectOwner' ||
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
    } else if (stripRemoteSessionParam(method, key, value) !== undefined) {
      copy[key] = stripRemoteSessionParam(method, key, value)
    } else if (
      ((key === 'botIds' && (method === 'bots.dismissIdle' || method === 'bots.createGroup')) ||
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
    method === 'projects.refreshMissing' ||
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
  qualifyFolderAnswer(hostId, method, result)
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
    qualifyRemoteRpcSessionIds(hostId, method, result, resolveBotHomeHost)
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
    const scopedSid =
      sessionId !== undefined ? (scopeRemoteSessionId(hostId, sessionId) ?? sessionId) : undefined
    const fallbackHomeHostId =
      scopedSid !== undefined ? sessionBotHomeHosts.get(scopedSid) : undefined
    qualifyThreadEntry(hostId, result, fallbackHomeHostId)
    return result
  }
  if (method === 'sessions.archivedStats') qualifyRemoteArchivedStats(hostId, result, botKey)
  if (method === 'sessions.search') learnSearchHits(hostId, result)
  qualifyRemoteRpcSessionIds(hostId, method, result, resolveBotHomeHost)
  if (method.startsWith('routines.')) qualifyRoutines(hostId, result)
  if (method === 'worktrees.addRepository') qualifyWorktree(hostId, result)
  if (method === 'projects.worktreeSettings' || method === 'projects.updateWorktreeSettings') {
    qualifyWorktreeSettings(hostId, result)
  }
  if (method === 'artifacts.list') qualifyRemoteArtifactsList(hostId, result, learnArtifactHost)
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
    const rawSid = rawSessionId(event.batch.sessionId)
    const sid = scopeRemoteSessionId(hostId, event.batch.sessionId) ?? event.batch.sessionId
    event.batch.sessionId = sid
    learnSessionHosts(hostId, [rawSid])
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
            qualifyRemoteSessionViewExtras(hostId, changes)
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
  if (event.type === 'session.summary' || event.type === 'session.side') {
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
  qualifyRemoteEventSessionIds(
    hostId,
    event as unknown as Record<string, unknown>,
    resolveBotHomeHost,
  )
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
  const reqHost = typeof bot.requestId === 'string' ? botRequestHosts.get(bot.requestId) : undefined
  let ownerHost: string | null
  if (reqHost !== undefined && knownRemoteHost(reqHost)) {
    ownerHost = reqHost
  } else if (
    sessionHostId !== null &&
    typeof homeHostId === 'string' &&
    hostOfBotKey(bot.botId) === homeHostId
  ) {
    // Preserve an already-scoped cached remote Bot key when hosts have not loaded yet on startup.
    ownerHost = homeHostId
  } else {
    ownerHost = resolveBotHomeHost(sessionHostId, homeHostId)
  }
  const scopedBotId = botKey(ownerHost, bot.botId)
  bot.botId = scopedBotId
  if (record?.origin === 'bot_main' || bot.role === 'main') {
    if (rawProjectPath) learnBotWorkspaceHost(scopedBotId, rawProjectPath, ownerHost)
    else learnBotHost(scopedBotId, ownerHost)
  }
}

/**
 * Work sessions whose Bot key changes now that their sender's host is known, re-keyed;
 * a session often arrives before the list of the host that sent it.
 */
export function relinkBotWork(summaries: Iterable<SessionSummary>): SessionSummary[] {
  const sent = [...summaries].filter(
    (summary) => summary.origin === 'bot_work' && typeof summary.bot?.homeHostId === 'string',
  )
  for (const summary of sent) {
    if (sessionHost(summary.id) === null) {
      learnDeviceHomeHost(summary.bot!.homeHostId!, summary.bot!.botId, summary.bot!.requestId)
    }
  }
  return sent.flatMap((summary) => {
    const bot = summary.bot!
    const sHost = sessionHost(summary.id)
    const reqHost =
      typeof bot.requestId === 'string' ? botRequestHosts.get(bot.requestId) : undefined
    const ownerHost =
      reqHost !== undefined && knownRemoteHost(reqHost)
        ? reqHost
        : resolveBotHomeHost(sHost, bot.homeHostId)
    const botId = botKey(ownerHost, bot.botId)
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
  learnLocalResultSessions(method, result)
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
  if (event.type === 'session.summary' || event.type === 'session.side') {
    learnLocalSessions([event.summary.id])
    qualifySessionBot(null, event.summary)
  } else if (event.type === 'session.patches') {
    const sid = event.batch.sessionId
    learnLocalSessions([sid])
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

function learnChatHosts(hostId: string, chats: unknown): void {
  const ids = qualifyRemoteBotChats(hostId, chats)
  if (ids.length > 0) learnSessionHosts(hostId, ids)
}

/** The Bots, requests and Bot sessions a host's result or event names, learned as that host's. */
function learnBots(hostId: string, value: unknown): void {
  if (typeof value !== 'object' || value === null) return
  if (Array.isArray(value)) {
    for (const item of value) qualifyBotChannelRecord(hostId, item)
    qualifyRemoteBotProposals(hostId, value)
    return
  }
  const record = value as {
    bot?: unknown
    bots?: unknown
    botId?: unknown
    channels?: unknown
    chats?: unknown
    displayPath?: unknown
    proposals?: unknown
    preparedId?: unknown
    request?: unknown
    requests?: unknown
    runs?: unknown
    sessionId?: unknown
    botSessionId?: unknown
  }
  learnChatHosts(hostId, record.chats)
  qualifyRemoteBotProposals(hostId, record.proposals)
  if (typeof record.preparedId === 'string' && record.preparedId.length > 0) {
    learnSessionHosts(hostId, [rawSessionId(record.preparedId)])
    record.preparedId = scopeRemoteSessionId(hostId, record.preparedId) ?? record.preparedId
  }
  if (Array.isArray(record.runs)) {
    for (const run of record.runs) {
      const r = run as { routineId?: unknown; session?: unknown } | null
      if (!r) continue
      qualifyRoutineId(hostId, r)
      if (r.session !== undefined) qualifySession(hostId, r.session)
    }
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
    if (typeof item.mainSessionId === 'string' && item.mainSessionId.length > 0) {
      learnSessionHosts(hostId, [rawSessionId(item.mainSessionId)])
      item.mainSessionId = scopeRemoteSessionId(hostId, item.mainSessionId) ?? item.mainSessionId
    }
    learnChatHosts(hostId, item.chats)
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
      source?: { kind?: unknown; sessionId?: unknown } | null
    } | null
    if (typeof item?.id !== 'string' || typeof item.botId !== 'string') continue
    qualifyBotRequestRecord(hostId, item)
    const scopedBotId = item.botId as string
    if (typeof item.prompt === 'string') learnBotRequestHost(item.id, hostId)
    const escalated = qualifyRemoteBotRequestSessionRefs(hostId, item)
    if (escalated) hintRemoteSessionHosts(hostId, [escalated])
    if (
      item.workspace === true &&
      item.targetHostId === null &&
      typeof item.projectPath === 'string'
    ) {
      learnBotWorkspaceHost(scopedBotId, item.projectPath, hostId)
    }
  }
  if (typeof record.botSessionId === 'string' && record.botSessionId.length > 0) {
    hintRemoteSessionHosts(hostId, [rawSessionId(record.botSessionId)])
    record.botSessionId = scopeRemoteSessionId(hostId, record.botSessionId) ?? record.botSessionId
  }
  if (typeof record.sessionId === 'string' && record.sessionId.length > 0 && record.bot) {
    hintRemoteSessionHosts(hostId, [rawSessionId(record.sessionId)])
    record.sessionId = scopeRemoteSessionId(hostId, record.sessionId) ?? record.sessionId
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
    } | null
    if (typeof record?.path === 'string' && hostOfPath(record.path) === null) {
      record.path = onHost(hostId, record.path)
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
    qualifyRemoteSessionOrder(hostId, record)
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
  const rawId = qualifyRemoteSessionSummaryIds(hostId, record)
  if (rawId) learnSessionHosts(hostId, [rawId])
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
  const from = value as {
    sessionId?: unknown
    plugin?: unknown
    hostId?: unknown
    handoff?: unknown
    bot?: unknown
  }
  if (sessionHostId !== null && from.handoff !== undefined) {
    qualifyHandoff(sessionHostId, from.handoff)
  }
  const rawHomeHostId =
    from.hostId === null
      ? null
      : typeof from.hostId === 'string' && from.hostId.length > 0
        ? from.hostId
        : fallbackHomeHostId
  const bot = from.bot as { id?: unknown } | null | undefined
  let resolvedOwner: string | null = sessionHostId
  if (typeof bot?.id === 'string' && bot.id.length > 0) {
    const existingBotHost = hostOfBotKey(bot.id)
    if (existingBotHost !== null) {
      resolvedOwner = existingBotHost
    } else {
      resolvedOwner = resolveBotHomeHost(sessionHostId, rawHomeHostId)
      bot.id = botKey(resolvedOwner, bot.id)
    }
  } else if (typeof from.hostId === 'string' && from.hostId.length > 0) {
    resolvedOwner = resolveBotHomeHost(sessionHostId, from.hostId)
  }
  if (!from.plugin && typeof from.sessionId === 'string' && from.sessionId.length > 0) {
    const scoped = scopeRemoteSessionId(resolvedOwner, from.sessionId)
    if (scoped !== undefined) from.sessionId = scoped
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
    case 'remote_delegation':
    case 'notice':
      return
    case 'subagent':
    case 'session_started': {
      const sid = scopeRemoteSessionId(hostId, record.sessionId)
      if (sid !== undefined) record.sessionId = sid
      return
    }
    case 'session_message': {
      const senderId = scopeRemoteSessionId(hostId, record.senderId)
      if (senderId !== undefined) record.senderId = senderId
      return
    }
    case 'computer_app':
    case 'computer_setup': {
      const workSid = scopeRemoteSessionId(hostId, record.workSessionId)
      if (workSid !== undefined) record.workSessionId = workSid
      return
    }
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
  if (hostId !== null) {
    qualifySession(hostId, value)
    qualifyRemoteSessionViewExtras(hostId, value)
  } else {
    qualifySessionBot(null, value)
  }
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
  const rawSid =
    sessionId ??
    (typeof page.sessionId === 'string' && page.sessionId.length > 0 ? page.sessionId : undefined)
  const sid = rawSid !== undefined ? (scopeRemoteSessionId(hostId, rawSid) ?? rawSid) : undefined
  if (typeof page.sessionId === 'string' && page.sessionId.length > 0) {
    page.sessionId = scopeRemoteSessionId(hostId, page.sessionId) ?? page.sessionId
  }
  const fallbackHomeHostId = sid !== undefined ? sessionBotHomeHosts.get(sid) : undefined
  if (Array.isArray(page.entries)) {
    for (const entry of page.entries) qualifyThreadEntry(hostId, entry, fallbackHomeHostId)
  }
}

function learnSearchHits(hostId: string, value: unknown): void {
  const hits = (value as { hits?: unknown } | null)?.hits
  if (!Array.isArray(hits)) return
  const ids: string[] = []
  for (const hit of hits) {
    const id = (hit as { sessionId?: unknown } | null)?.sessionId
    if (typeof id === 'string' && id.length > 0) ids.push(id)
  }
  if (ids.length > 0) hintRemoteSessionHosts(hostId, ids)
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

import { retargetSessionSummary } from './host-retarget'
export { retargetSessionSummary }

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
    ...(input.requestId ? { requestId: input.requestId } : {}),
  })

  const effectiveTargetHostId = input.targetHostId
  const qualifiedSummary = retargetSessionSummary(effectiveTargetHostId, result.summary)

  if (effectiveTargetHostId !== null) {
    if (input.originHostId !== null && input.originHostId !== effectiveTargetHostId) {
      forgetSessionHost(qualifiedSummary.id, input.originHostId)
    }
    if (deps.learnSessionHost) deps.learnSessionHost(effectiveTargetHostId, qualifiedSummary.id)
    else learnSessionHosts(effectiveTargetHostId, [qualifiedSummary.id])
  } else {
    if (deps.forgetSessionHost) deps.forgetSessionHost(qualifiedSummary.id)
    markSessionLocal(qualifiedSummary.id, input.originHostId)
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
  if (typeof record.sessionId === 'string' && record.sessionId.length > 0) {
    hintRemoteSessionHosts(hostId, [rawSessionId(record.sessionId)])
    const scoped = scopeRemoteSessionId(hostId, record.sessionId)
    if (scoped !== undefined) record.sessionId = scoped
  }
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
  } else {
    // entry.update patches for settled bot_change cards carry `outcome` without repeating `kind`.
    const outcome = record.outcome as { kind?: unknown; botId?: unknown } | null | undefined
    if (outcome?.kind === 'done' && typeof outcome.botId === 'string' && outcome.botId.length > 0) {
      outcome.botId = botKey(hostId, outcome.botId)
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
  if (hostId === null) return window.kettu.terminals.request(method, params).catch(rethrowPortError)
  return window.kettu.hosts.request(hostId, method, toHost(method, params, 0)).then((result) => {
    learnTerminals(hostId, result)
    return result as TerminalResult<M>
  }, rethrowPortError)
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
    qualifyRemoteTerminalSessionIds(hostId, record)
    terminalHosts.set(record.id, hostId)
  }
}

/** The code of a host or port error, if it has one. */
export const errorCode = portErrorCode

const UNTRUSTED_IPC_ERROR = /Rejected "[^"]+" (?:call|message) from untrusted sender/

function rawErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message === '' && portErrorCode(error) === null) return ''
  return formatPortErrorMessage(error)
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
  if (errorCode(error) === 'host_restarted') {
    return hostDownReason(error) ?? i18n.t('errors.hostRestarted')
  }
  if (errorCode(error) === 'host_offline') return i18n.t('errors.hostOffline')
  if (errorCode(error) === 'host_unknown') return i18n.t('errors.hostUnknown')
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
  'host_unknown',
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
