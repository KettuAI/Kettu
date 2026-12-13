import type { HostEvent, HostMethod, HostParams, HostResult } from '@shared/agent-host'
import { ARTIFACT_ID, artifactRef } from '@shared/artifacts'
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

/** The other host a routine is kept on, learned from that host's lists and events. */
const routineHosts = new Map<string, string>()

/** The routines this computer keeps, which no other host may claim. */
const ownRoutines = new Set<string>()

/** The other host a task runs on, learned from that host's lists and events. */
const taskHosts = new Map<string, string>()

/** The other host a non-blocking Agent inbox item lives on, learned from its lists and events. */
const agentInboxHosts = new Map<string, string>()

/** The other host a Bot lives on, learned from that host's lists and events. */
const botHosts = new Map<string, string>()

/** The Bots this computer keeps, which no other host may claim. */
const ownBots = new Set<string>()

/** The other host a Bot's work request is kept on: its Bot's. */
const botRequestHosts = new Map<string, string>()

/**
 * The Bot whose workspace lives at a normalized raw path on a remote host. Lookups resolve through
 * `botHost(botId)` so local Bots and disconnected hosts never route away.
 */
const botWorkspaces = new Map<string, string>()

/** Normalized workspace paths owned by local Bots, which no other host may claim. */
const ownBotWorkspaces = new Set<string>()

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
}

/** Forgets every session of a host this computer no longer connects to. */
export function forgetHostSessions(hostId: string): void {
  for (const [sessionId, on] of sessionHosts) if (on === hostId) sessionHosts.delete(sessionId)
  for (const [id, on] of terminalHosts) if (on === hostId) terminalHosts.delete(id)
  for (const [id, on] of artifactHosts) {
    if (on === hostId && artifactHosts.delete(id)) saveArtifactHosts()
  }
  for (const [id, on] of routineHosts) if (on === hostId) routineHosts.delete(id)
  for (const [id, on] of taskHosts) if (on === hostId) taskHosts.delete(id)
  for (const [id, on] of agentInboxHosts) if (on === hostId) agentInboxHosts.delete(id)
  for (const [workspace, botId] of botWorkspaces) {
    if (botHosts.get(botId) === hostId) botWorkspaces.delete(workspace)
  }
  for (const [id, on] of botHosts) if (on === hostId) botHosts.delete(id)
  for (const [id, on] of botRequestHosts) if (on === hostId) botRequestHosts.delete(id)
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

/** The other host a routine is kept on, or null for this computer's and the unknown. */
export function routineHost(id: string): string | null {
  return routineHosts.get(id) ?? null
}

/**
 * Remembers where a routine is kept: on this computer when `hostId` is null. False when another
 * host claims one of this computer's, whose claim is ignored so its requests stay here.
 */
export function learnRoutineHost(id: string, hostId: string | null): boolean {
  if (hostId === null) {
    ownRoutines.add(id)
    routineHosts.delete(id)
    return true
  }
  if (ownRoutines.has(id)) return false
  routineHosts.set(id, hostId)
  return true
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

/** The other host a Bot lives on, or null for this computer's and the unknown. */
export function botHost(id: string): string | null {
  return botHosts.get(id) ?? null
}

/**
 * Remembers where a Bot lives: on this computer when `hostId` is null. False when another host
 * claims one of this computer's, whose claim is ignored so its requests stay here.
 */
export function learnBotHost(id: string, hostId: string | null): boolean {
  if (hostId === null) {
    ownBots.add(id)
    botHosts.delete(id)
    return true
  }
  if (ownBots.has(id)) return false
  botHosts.set(id, hostId)
  return true
}

/** Remembers the host a Bot's work request is kept on: its Bot's. */
function learnBotRequestHost(id: string, hostId: string | null): void {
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
  botWorkspaces.set(normalized, botId)
}

/** The other host whose Bot owns `rawPath` (workspace root or a path inside it), or null. */
export function botWorkspaceHost(rawPath: string): string | null {
  const normalized = normalizeWorkspacePath(rawPath)
  if (!normalized || ownBotWorkspaces.has(normalized)) return null
  const direct = botWorkspaces.get(normalized)
  if (direct !== undefined) return botHost(direct)
  for (const [root, botId] of botWorkspaces) {
    if (normalized.startsWith(`${root}/`)) return botHost(botId)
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
    if (typeof fields.requestId === 'string') return botRequestHosts.get(fields.requestId) ?? null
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
    const { sessionIds, focused } = params as HostParams<'sessions.show'>
    return showOnHosts(sessionIds, focused) as Promise<HostResult<M>>
  }
  return hostAt(routeOf(method, params), method, params)
}

/** A request to the host named, null being this computer. */
export function hostAt<M extends HostMethod>(
  hostId: string | null,
  method: M,
  params: HostParams<M>,
): Promise<HostResult<M>> {
  if (hostId === null) {
    return window.kettu.agents.request(method, params).then((result) => {
      if (
        (method === 'bots.workspaceList' || method === 'bots.spaceList') &&
        typeof result === 'object' &&
        result !== null
      ) {
        const record = result as { botId?: unknown; displayPath?: unknown }
        if (typeof record.botId === 'string' && typeof record.displayPath === 'string') {
          learnBotWorkspaceHost(record.botId, record.displayPath, null)
        }
      }
      return result
    })
  }
  return window.kettu.hosts
    .request(hostId, method, toHost(method, params, 0))
    .then((result) => fromHost(hostId, method, result) as HostResult<M>)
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
async function showOnHosts(sessionIds: string[], focused?: boolean): Promise<void> {
  const payload = (ids: string[]): HostParams<'sessions.show'> =>
    focused !== undefined && ids.length > 0 ? { sessionIds: ids, focused } : { sessionIds: ids }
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
        (key === 'project' && method.startsWith('memory.')) ||
        ((key === 'folderPath' || key === 'filePath') && method === 'attachments.add') ||
        ((key === 'path' || key === 'before') && isProjectCall(method)) ||
        (key === 'repositoryPath' &&
          (method === 'worktrees.addRepository' || method === 'projects.addRepository')))
    ) {
      copy[key] = hostPath(value)
    } else if (
      ((key === 'folders' && isProjectCall(method)) ||
        (key === 'repositories' &&
          (method === 'sessions.create' ||
            method === 'tasks.start' ||
            method === 'projects.setWorktreeSettings'))) &&
      Array.isArray(value)
    ) {
      copy[key] = value.map((item) => (typeof item === 'string' ? hostPath(item) : item))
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
export function fromHost(hostId: string, method: string, result: unknown): unknown {
  // A Bot's folders stay as its home host writes them, since its grants and requests name them
  // with the hosts as that host knows them; the Bots store reads them so.
  if (method.startsWith('bots.')) {
    learnBots(hostId, result)
    return result
  }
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
  if (method === 'git.repositories') qualifyRepositorySummaries(hostId, result)
  if (method === 'sessions.list') qualifySessions(hostId, result)
  if (method === 'sessions.archivedStats') qualifyArchivedStats(hostId, result)
  if (method === 'sessions.search') learnSearchHits(hostId, result)
  if (method === 'worktrees.addRepository') qualifyWorktree(hostId, result)
  if (method === 'projects.worktreeSettings') qualifyWorktreeSettings(hostId, result)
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
    sessionHosts.set(event.batch.sessionId, hostId)
    for (const patch of event.batch.patches) {
      switch (patch.op) {
        case 'entry.appendText':
        case 'entry.appendOutput':
        case 'thread.reset':
        case 'thread.truncate':
          break
        case 'entry.add':
          qualify(hostId, patch.entry, 0)
          break
        case 'entry.update':
        case 'session.update':
          qualify(hostId, patch.changes, 0)
          break
        default:
          qualify(hostId, patch, 0)
          break
      }
    }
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

/** The Bots, requests and Bot sessions a host's result or event names, learned as that host's. */
function learnBots(hostId: string, value: unknown): void {
  if (typeof value !== 'object' || value === null) return
  const record = value as {
    bot?: unknown
    bots?: unknown
    botId?: unknown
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
    learnBotHost(item.id, hostId)
    if (typeof item.mainSessionId === 'string') sessionHosts.set(item.mainSessionId, hostId)
    if (Array.isArray(item.chats)) {
      for (const chat of item.chats as { sessionId?: unknown }[]) {
        if (typeof chat?.sessionId === 'string') sessionHosts.set(chat.sessionId, hostId)
      }
    }
    if (typeof item.workspacePath === 'string') {
      learnBotWorkspaceHost(item.id, item.workspacePath, hostId)
    }
  }
  if (typeof record.botId === 'string' && typeof record.displayPath === 'string') {
    learnBotWorkspaceHost(record.botId, record.displayPath, hostId)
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
    if (typeof item.prompt === 'string') learnBotRequestHost(item.id, hostId)
    if (typeof item.escalatedSessionId === 'string') {
      sessionHosts.set(item.escalatedSessionId, hostId)
    }
    if (
      item.workspace === true &&
      item.targetHostId === null &&
      typeof item.projectPath === 'string'
    ) {
      learnBotWorkspaceHost(item.botId, item.projectPath, hostId)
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

function qualifyRepositorySummaries(hostId: string, value: unknown): void {
  if (!Array.isArray(value)) return
  for (const summary of value) {
    const entry = summary as { root?: unknown } | null
    if (typeof entry?.root === 'string' && hostOfPath(entry.root) === null) {
      entry.root = onHost(hostId, entry.root)
    }
  }
}

function qualifySession(hostId: string, value: unknown): void {
  const record = value as {
    id?: unknown
    agentId?: unknown
    projectPath?: unknown
    projectOwner?: unknown
    folders?: unknown
    origin?: unknown
    bot?: unknown
  } | null
  if (!record || typeof record.id !== 'string' || typeof record.agentId !== 'string') return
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
  const bot = record.bot as { botId?: unknown; role?: unknown } | null | undefined
  if (typeof bot?.botId === 'string' && (record.origin === 'bot_main' || bot.role === 'main')) {
    if (rawProjectPath) learnBotWorkspaceHost(bot.botId, rawProjectPath, hostId)
    else learnBotHost(bot.botId, hostId)
  }
}

function qualifySessions(hostId: string, value: unknown): void {
  for (const session of Array.isArray(value) ? value : [value]) {
    qualifySession(hostId, session)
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
  const stats = value as { byProject?: unknown; byProjectTopLevel?: unknown }
  const byProject = qualifyPathCountMap(hostId, stats.byProject)
  if (byProject) stats.byProject = byProject
  const byProjectTopLevel = qualifyPathCountMap(hostId, stats.byProjectTopLevel)
  if (byProjectTopLevel) stats.byProjectTopLevel = byProjectTopLevel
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

function qualifyAgentInboxItem(hostId: string, value: unknown): void {
  if (typeof value !== 'object' || value === null) return
  const record = value as {
    id?: unknown
    sessionId?: unknown
    projectPath?: unknown
    artifacts?: unknown
    done?: { artifacts?: unknown } | null
    options?: unknown
  }
  if (typeof record.id === 'string') agentInboxHosts.set(record.id, hostId)
  if (typeof record.sessionId === 'string') sessionHosts.set(record.sessionId, hostId)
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
function qualify(hostId: string, value: unknown, depth: number): void {
  if (typeof value !== 'object' || value === null || depth >= MAX_DEPTH) return
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return
  if (Array.isArray(value)) {
    for (const item of value) qualify(hostId, item, depth + 1)
    return
  }
  const record = value as Record<string, unknown>
  if (record.kind === 'artifact' && typeof record.artifactId === 'string') {
    hintArtifactHost(record.artifactId, hostId)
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
    if (typeof item === 'object' && item !== null) qualify(hostId, item, depth + 1)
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

/** What to show for a failed request: the host's own words, or the port's in the user's language. */
export function errorMessage(error: unknown): string {
  // The preload cannot translate, so its one error a user meets is worded here.
  if (errorCode(error) === 'window_revoked') return i18n.t('errors.windowRevoked')
  if (errorCode(error) === 'host_restarted') return i18n.t('errors.hostRestarted')
  if (errorCode(error) === 'host_offline') return i18n.t('errors.hostOffline')
  if (errorCode(error) === 'timeout') return i18n.t('errors.hostTimeout')
  if (errorCode(error) === 'terminal_not_allowed') return i18n.t('errors.terminalNotAllowed')
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === 'object' && error !== null && 'message' in error
        ? String((error as { message: unknown }).message)
        : String(error)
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
