// The sessions and projects of the other hosts this computer connects to, kept beside this
// computer's in the same stores. They are read whenever a new connection to a host opens, followed
// through its events, and kept in this computer's storage, which lists an offline host's sessions
// also after a restart. A host forgotten here, or one that removed this computer, takes them along.
// Its agents and their cached options are read and followed the same way, but kept in memory only,
// and its terminals' events go to the terminals, which attach again on each new connection.

import type { HostEvent, Project, ProjectGroup, SessionSummary } from '@shared/agent-host'
import type { HostStatus } from '@shared/remote/hosts'
import type { TerminalEvent } from '@shared/terminal-host'
import {
  forgetHostSessions,
  fromHostEvent,
  fromHostTerminalEvent,
  hostAt,
  learnSessionHosts,
  qualifySessionBot,
} from '@renderer/lib/host'
import { hostOfPath } from '@renderer/lib/host-paths'
import { readJson, writeRaw } from '@renderer/lib/storage'
import { forgetHostAgentOptions, readHostAgentOptions } from '@renderer/stores/agent-options'
import { forgetHostAgents, readHostAgents, useAgentsStore } from '@renderer/stores/agents'
import { clearHostFileClipboard } from '@renderer/stores/files'
import { forgetHostGit } from '@renderer/stores/git'
import { forgetArchivedHost, refreshHostSessions } from '@renderer/stores/archived-sessions'
import { useHostsStore } from '@renderer/stores/hosts'
import { useProjectsStore } from '@renderer/stores/projects'
import { clearHostSessionBrowserTabs } from '@renderer/stores/session-browser-tabs'
import { remotePersistedSummaries, sameSummary, useSessionsStore } from '@renderer/stores/sessions'
import { endTerminals, reattachTerminals, takeTerminalEvent } from '@renderer/stores/terminals'

const CACHE_KEY = 'hosts.sessions'

/** How long changes gather before the kept lists are written again. */
const SAVE_MS = 2000

/** What this computer keeps of each other host's lists, by its id. */
export type HostLists = Record<
  string,
  { sessions: SessionSummary[]; projects: Project[]; projectGroups?: ProjectGroup[] }
>

export interface HostSessionHandlers {
  /** One of a host's events, its folders named as the window names them. */
  event(hostId: string, event: HostEvent): void
  /** A new connection to the host opened, after its lists were read again. */
  opened(hostId: string): void
  /** The connection to the host ended, or the host is no longer known here. */
  closed(hostId: string): void
  /** The host dropped patches for this computer: what it shows of the host is read again. */
  resync(hostId: string): void
}

/** Each other host's sessions and projects in the stores, as they are kept. */
export function hostLists(
  byId: Record<string, SessionSummary>,
  projects: readonly Project[],
): HostLists {
  const lists: HostLists = {}
  const of = (hostId: string) => (lists[hostId] ??= { sessions: [], projects: [] })
  for (const summary of remotePersistedSummaries(byId)) {
    const hostId = hostOfPath(summary.projectPath)
    if (hostId !== null) of(hostId).sessions.push(summary)
  }
  for (const project of projects) {
    const hostId = hostOfPath(project.path)
    if (hostId !== null) of(hostId).projects.push(project)
  }
  return lists
}

/** The hosts whose lists go: those no longer known here, and those that removed this computer. */
export function goneHosts(lists: readonly string[], hosts: readonly HostStatus[] | null): string[] {
  if (hosts === null) return []
  const kept = new Set(
    hosts
      .filter((h) => !(h.connection.state === 'stopped' && h.connection.reason === 'removed'))
      .map((h) => h.id),
  )
  return lists.filter((hostId) => !kept.has(hostId))
}

// The hosts whose lists were read since launch; a kept list may lack what a pane shows.
const listed = new Set<string>()

/** Whether the host's lists were read since launch. */
export function hostListed(hostId: string): boolean {
  return listed.has(hostId)
}

function forget(hostId: string): void {
  listed.delete(hostId)
  forgetArchivedHost(hostId)
  useSessionsStore.getState().setAll([], hostId, { clearHydrated: true })
  useProjectsStore.getState().setAll([], hostId)
  useProjectsStore.getState().setNoProject(hostId, undefined)
  useProjectsStore.getState().setProjectGroups(hostId, undefined)
  forgetHostSessions(hostId)
  forgetHostAgents(hostId)
  forgetHostAgentOptions(hostId)
  forgetHostGit(hostId)
  clearHostSessionBrowserTabs(hostId)
  clearHostFileClipboard(hostId)
}

async function readLists(hostId: string): Promise<void> {
  try {
    const [, projects, noProject, projectGroups] = await Promise.all([
      refreshHostSessions(hostId),
      hostAt(hostId, 'projects.list', undefined),
      // A host from before No project pins has no such call, and offers no Pin for it.
      hostAt(hostId, 'projects.noProject', undefined).catch(() => undefined),
      // A host from before project groups has no such call, and hides group management.
      hostAt(hostId, 'projects.groups', undefined).catch(() => undefined),
    ])
    useProjectsStore.getState().setAll(projects, hostId)
    useProjectsStore.getState().setNoProject(hostId, noProject)
    useProjectsStore.getState().setProjectGroups(hostId, projectGroups)
    listed.add(hostId)
  } catch (error) {
    console.warn(`Could not read the sessions of host ${hostId}`, error)
  }
}

/** The host's agents and their options, for the menus of its projects. */
function readAgents(hostId: string): void {
  readHostAgents(hostId).catch((error: unknown) =>
    console.warn(`Could not read the agents of host ${hostId}`, error),
  )
  readHostAgentOptions(hostId).catch((error: unknown) =>
    console.warn(`Could not read the agent options of host ${hostId}`, error),
  )
}

/**
 * Strips live-only turn activity fields before caching a remote session for offline listing so
 * transient tool/phase/plan updates do not churn `localStorage` every 2 s.
 */
export function persistedSummary(summary: SessionSummary): SessionSummary {
  if (
    summary.activity === undefined &&
    summary.phase === undefined &&
    summary.plan === undefined &&
    summary.turnStartedAt === undefined &&
    summary.stillRunning === undefined
  ) {
    return summary
  }
  const rest: SessionSummary = { ...summary }
  delete rest.activity
  delete rest.phase
  delete rest.plan
  delete rest.turnStartedAt
  delete rest.stillRunning
  return rest
}

/** Each other host's sessions and projects in the stores, with live-only fields stripped for storage. */
export function persistedHostLists(
  byId: Record<string, SessionSummary>,
  projects: readonly Project[],
  projectGroups: Readonly<Record<string, ProjectGroup[]>> = {},
): HostLists {
  const lists: HostLists = {}
  const of = (hostId: string) => (lists[hostId] ??= { sessions: [], projects: [] })
  for (const summary of remotePersistedSummaries(byId)) {
    const hostId = hostOfPath(summary.projectPath)
    if (hostId !== null) of(hostId).sessions.push(persistedSummary(summary))
  }
  for (const project of projects) {
    const hostId = hostOfPath(project.path)
    if (hostId !== null) of(hostId).projects.push(project)
  }
  for (const [hostId, groups] of Object.entries(projectGroups)) {
    if (hostId !== '' && Array.isArray(groups) && groups.length > 0 && lists[hostId]) {
      lists[hostId].projectGroups = groups
    }
  }
  return lists
}

function hasRemotePersistedSessionChange(
  prevById: Record<string, SessionSummary>,
  nextById: Record<string, SessionSummary>,
): boolean {
  const prevRemote = remotePersistedSummaries(prevById)
  const nextRemote = remotePersistedSummaries(nextById)
  // 纯本地会话心跳更新时，增量索引保持远端会话数组引用不变，直接 O(1) 跳过。
  if (prevRemote === nextRemote) return false
  if (prevRemote.length !== nextRemote.length) return true
  let prevByKey: Map<string, SessionSummary> | null = null
  for (let i = 0; i < nextRemote.length; i++) {
    const next = nextRemote[i]!
    const prevAtSame = prevRemote[i]
    if (prevAtSame === next) continue
    if (prevAtSame && prevAtSame.id === next.id) {
      if (!sameSummary(persistedSummary(prevAtSame), persistedSummary(next))) return true
      continue
    }
    if (!prevByKey) {
      prevByKey = new Map()
      for (const item of prevRemote) prevByKey.set(item.id, item)
    }
    const prev = prevByKey.get(next.id)
    if (!prev) return true
    if (prev === next) continue
    if (!sameSummary(persistedSummary(prev), persistedSummary(next))) return true
  }
  return false
}

function hasRemoteProjectChange(
  prevProjects: readonly Project[],
  nextProjects: readonly Project[],
): boolean {
  const prevRemote = prevProjects.filter((project) => hostOfPath(project.path) !== null)
  const nextRemote = nextProjects.filter((project) => hostOfPath(project.path) !== null)
  if (prevRemote.length !== nextRemote.length) return true
  for (let i = 0; i < prevRemote.length; i++) {
    if (prevRemote[i] !== nextRemote[i]) return true
  }
  return false
}

let saveTimer: ReturnType<typeof setTimeout> | null = null
let saved = ''

function save(): void {
  saveTimer = null
  const projectsState = useProjectsStore.getState()
  const lists = persistedHostLists(
    useSessionsStore.getState().byId,
    projectsState.projects,
    projectsState.projectGroups,
  )
  const text = JSON.stringify(lists)
  if (text === saved) return
  if (writeRaw(CACHE_KEY, text)) saved = text
}

function scheduleSave(): void {
  saveTimer ??= setTimeout(save, SAVE_MS)
}

/** Lists what was kept, follows each host's connection, and keeps the lists as they change. */
export function initHostSessions(handlers: HostSessionHandlers): void {
  const kept = readJson<HostLists>(CACHE_KEY, {})
  for (const [hostId, lists] of Object.entries(kept)) {
    if (!Array.isArray(lists?.sessions) || !Array.isArray(lists.projects)) continue
    for (const summary of lists.sessions) qualifySessionBot(hostId, summary)
    learnSessionHosts(
      hostId,
      lists.sessions.map((summary) => summary.id),
    )
    useSessionsStore.getState().setAll(lists.sessions, hostId)
    useProjectsStore.getState().setAll(lists.projects, hostId)
    if (Array.isArray(lists.projectGroups)) {
      useProjectsStore.getState().setProjectGroups(hostId, lists.projectGroups)
    }
  }
  const initialProjects = useProjectsStore.getState()
  saved = JSON.stringify(
    persistedHostLists(
      useSessionsStore.getState().byId,
      initialProjects.projects,
      initialProjects.projectGroups,
    ),
  )

  window.kettu.hosts.onSession((hostId, change) => {
    switch (change.kind) {
      case 'open':
        readAgents(hostId)
        void readLists(hostId).then(() => handlers.opened(hostId))
        void reattachTerminals(hostId)
        break
      case 'closed':
        handlers.closed(hostId)
        break
      case 'resync':
        handlers.resync(hostId)
        break
      case 'event':
        if (change.event.type.startsWith('terminal.')) {
          takeTerminalEvent(fromHostTerminalEvent(hostId, change.event as TerminalEvent))
        } else {
          handlers.event(hostId, fromHostEvent(hostId, change.event as HostEvent))
        }
        break
      case 'terminals-restarted':
        endTerminals(change.ids)
        break
    }
  })

  useHostsStore.subscribe((state, previous) => {
    const hosts = state.status?.hosts ?? null
    if (hosts === (previous.status?.hosts ?? null)) return
    const listed = new Set([
      ...Object.keys(
        hostLists(useSessionsStore.getState().byId, useProjectsStore.getState().projects),
      ),
      ...Object.keys(useAgentsStore.getState().hosts),
    ])
    for (const hostId of goneHosts([...listed], hosts)) {
      forget(hostId)
      handlers.closed(hostId)
    }
  })
  useSessionsStore.subscribe((state, previous) => {
    if (
      state.byId !== previous.byId &&
      hasRemotePersistedSessionChange(previous.byId, state.byId)
    ) {
      scheduleSave()
    }
  })
  useProjectsStore.subscribe((state, previous) => {
    if (
      (state.projects !== previous.projects &&
        hasRemoteProjectChange(previous.projects, state.projects)) ||
      state.projectGroups !== previous.projectGroups
    ) {
      scheduleSave()
    }
  })
}
