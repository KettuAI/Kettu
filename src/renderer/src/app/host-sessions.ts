// The sessions and projects of the other hosts this computer connects to, kept beside this
// computer's in the same stores. They are read whenever a new connection to a host opens, followed
// through its events, and kept in this computer's storage, which lists an offline host's sessions
// also after a restart. A host forgotten here, or one that removed this computer, takes them along.
// Its agents and their cached options are read and followed the same way, but kept in memory only,
// and its terminals' events go to the terminals, which attach again on each new connection.

import type { HostEvent, Project, ProjectGroup, SessionSummary } from '@shared/agent-host'
import type { HostSettingsPart } from '@shared/remote/host-admin'
import type { HostStatus } from '@shared/remote/hosts'
import type { TerminalEvent } from '@shared/terminal-host'
import {
  errorCode,
  forgetHostSessions,
  fromHostEvent,
  fromHostTerminalEvent,
  hostAt,
  learnSessionHosts,
  qualifySessionBot,
  qualifySessionRoutine,
} from '@renderer/lib/host'
import { hostOfPath } from '@renderer/lib/host-paths'
import { readJson, removeKey, writeRaw } from '@renderer/lib/storage'
import { forgetHostAgentOptions, readHostAgentOptions } from '@renderer/stores/agent-options'
import {
  forgetHostAgents,
  readHostAgents,
  setHostAgentOrder,
  useAgentsStore,
} from '@renderer/stores/agents'
import { forgetHostBotPrepared } from '@renderer/features/bots/bot-prepared'
import { receiveBotGroups } from '@renderer/stores/bot-groups'
import { forgetHostBotCommands } from '@renderer/stores/bot-commands'
import { clearHostFileClipboard } from '@renderer/stores/files'
import { forgetHostGit } from '@renderer/stores/git'
import {
  applyHostSessionsSnapshot,
  fetchHostSessions,
  forgetArchivedHost,
} from '@renderer/stores/archived-sessions'
import { useHostsStore } from '@renderer/stores/hosts'
import { useProjectsStore } from '@renderer/stores/projects'
import { clearHostSessionBrowserTabs } from '@renderer/stores/session-browser-tabs'
import { remotePersistedSummaries, sameSummary, useSessionsStore } from '@renderer/stores/sessions'
import { endTerminals, reattachTerminals, takeTerminalEvent } from '@renderer/stores/terminals'

const LEGACY_CACHE_KEY = 'hosts.sessions'
const CACHE_INDEX_KEY = 'hosts.sessions.hosts'
const CACHE_HOST_PREFIX = 'hosts.sessions:'

/** How long changes gather before the kept lists are written again. */
const SAVE_MS = 2000

/** What this computer keeps of one other host's lists. */
export interface HostListEntry {
  sessions: SessionSummary[]
  projects: Project[]
  projectGroups?: ProjectGroup[]
}

/** What this computer keeps of each other host's lists, by its id. */
export type HostLists = Record<string, HostListEntry>

function hostCacheKey(hostId: string): string {
  return `${CACHE_HOST_PREFIX}${hostId}`
}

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
// Open hosts whose latest initial list sync failed before settling.
const failedLists = new Set<string>()
const hostListsListeners = new Set<(hostId: string) => void>()

function notifyHostListsChanged(hostId: string): void {
  for (const listener of [...hostListsListeners]) listener(hostId)
}

// Per-host monotonic connection epoch bumped on every open, closed, and teardown transition so
// stale in-flight reads cannot overwrite newer state or resurrect closed hosts.
const hostEpochs = new Map<string, number>()
const openHosts = new Set<string>()

const DISCONNECT_ERROR_CODES = new Set(['host_restarted', 'host_offline', 'window_revoked'])

function bumpHostEpoch(hostId: string): number {
  const next = (hostEpochs.get(hostId) ?? 0) + 1
  hostEpochs.set(hostId, next)
  return next
}

function isCurrentOpenEpoch(hostId: string, epoch: number): boolean {
  return openHosts.has(hostId) && hostEpochs.get(hostId) === epoch
}

function optionalHostCall<T>(request: Promise<T>): Promise<T | undefined> {
  return request.catch((error: unknown) => {
    const code = errorCode(error)
    if (code !== null && DISCONNECT_ERROR_CODES.has(code)) throw error
    return undefined
  })
}

/** Whether the host's lists were read since launch. */
export function hostListed(hostId: string): boolean {
  return listed.has(hostId)
}

/** Whether the host's latest open-connection list sync failed. */
export function hostListsFailed(hostId: string): boolean {
  return failedLists.has(hostId)
}

/** Subscribes to per-host list sync state transitions (open, listed, failed, closed, forgotten). */
export function subscribeHostLists(listener: (hostId: string) => void): () => void {
  hostListsListeners.add(listener)
  return () => {
    hostListsListeners.delete(listener)
  }
}

function forget(hostId: string): void {
  bumpHostEpoch(hostId)
  openHosts.delete(hostId)
  listed.delete(hostId)
  failedLists.delete(hostId)
  forgetArchivedHost(hostId)
  useSessionsStore.getState().setAll([], hostId, { clearHydrated: true })
  useProjectsStore.getState().setAll([], hostId)
  useProjectsStore.getState().setNoProject(hostId, undefined)
  useProjectsStore.getState().setProjectGroups(hostId, undefined)
  forgetHostSessions(hostId)
  forgetHostAgents(hostId)
  forgetHostAgentOptions(hostId)
  forgetHostBotCommands(hostId)
  receiveBotGroups(hostId, undefined)
  forgetHostBotPrepared(hostId)
  forgetHostGit(hostId)
  clearHostSessionBrowserTabs(hostId)
  clearHostFileClipboard(hostId)
  markHostsDirty([hostId])
  notifyHostListsChanged(hostId)
}

async function readLists(hostId: string, epoch: number): Promise<boolean> {
  const isCurrent = (): boolean => isCurrentOpenEpoch(hostId, epoch)
  try {
    const [sessions, projects, noProject, projectGroups] = await Promise.all([
      fetchHostSessions(hostId, { shouldContinue: isCurrent }),
      hostAt(hostId, 'projects.list', undefined),
      // A host from before No project pins has no such call, and offers no Pin for it.
      optionalHostCall(hostAt(hostId, 'projects.noProject', undefined)),
      // A host from before project groups has no such call, and hides group management.
      optionalHostCall(hostAt(hostId, 'projects.groups', undefined)),
    ])
    if (!sessions || !isCurrent()) return false
    applyHostSessionsSnapshot(hostId, sessions)
    useProjectsStore.getState().setAll(projects, hostId)
    useProjectsStore.getState().setNoProject(hostId, noProject)
    useProjectsStore.getState().setProjectGroups(hostId, projectGroups)
    // Wait one microtask so `useSessionsStore.setAll`'s queued microtask flush commits `byId`
    // before `hostListed(hostId)` flips to true and notifies list subscribers.
    await Promise.resolve()
    if (!isCurrent()) return false
    listed.add(hostId)
    failedLists.delete(hostId)
    notifyHostListsChanged(hostId)
    return true
  } catch (error) {
    console.warn(`Could not read the sessions of host ${hostId}`, error)
    if (isCurrent()) {
      failedLists.add(hostId)
      notifyHostListsChanged(hostId)
    }
    return false
  }
}

/** The host's agents, cached options, and persisted agent order, for the menus of its projects. */
function readAgents(hostId: string, epoch: number): void {
  const shouldApply = (): boolean => isCurrentOpenEpoch(hostId, epoch)
  readHostAgents(hostId, { shouldApply }).catch((error: unknown) =>
    console.warn(`Could not read the agents of host ${hostId}`, error),
  )
  readHostAgentOptions(hostId, { shouldApply }).catch((error: unknown) =>
    console.warn(`Could not read the agent options of host ${hostId}`, error),
  )
  readHostAgentOrder(hostId, { shouldApply }).catch((error: unknown) =>
    console.warn(`Could not read the settings of host ${hostId}`, error),
  )
}

async function readHostAgentOrder(
  hostId: string,
  options?: { shouldApply?: () => boolean },
): Promise<void> {
  if (!window.kettu.hosts?.request) return
  const part = (await window.kettu.hosts.request(hostId, 'settings.get', undefined)) as
    HostSettingsPart | undefined
  if (options?.shouldApply && !options.shouldApply()) return
  if (part && Array.isArray(part.agentOrder)) {
    setHostAgentOrder(hostId, part.agentOrder)
  }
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

function changedRemoteSessionHosts(
  prevById: Record<string, SessionSummary>,
  nextById: Record<string, SessionSummary>,
): Set<string> | null {
  const prevRemote = remotePersistedSummaries(prevById)
  const nextRemote = remotePersistedSummaries(nextById)
  if (prevRemote === nextRemote) return null
  const dirty = new Set<string>()
  const note = (summary: SessionSummary): void => {
    const hostId = hostOfPath(summary.projectPath)
    if (hostId !== null) dirty.add(hostId)
  }
  if (prevRemote.length === nextRemote.length) {
    let aligned = true
    for (let i = 0; i < nextRemote.length; i++) {
      const next = nextRemote[i]!
      const prev = prevRemote[i]!
      if (prev === next) continue
      if (prev.id !== next.id) {
        aligned = false
        break
      }
      if (!sameSummary(persistedSummary(prev), persistedSummary(next))) {
        note(next)
        if (prev.projectPath !== next.projectPath) note(prev)
      }
    }
    if (aligned) return dirty.size > 0 ? dirty : null
  }
  const prevByKey = new Map<string, SessionSummary>()
  for (const item of prevRemote) prevByKey.set(item.id, item)
  const seen = new Set<string>()
  for (const next of nextRemote) {
    seen.add(next.id)
    const prev = prevByKey.get(next.id)
    if (!prev) {
      note(next)
      continue
    }
    if (prev === next) continue
    if (!sameSummary(persistedSummary(prev), persistedSummary(next))) {
      note(next)
      if (prev.projectPath !== next.projectPath) note(prev)
    }
  }
  for (const prev of prevRemote) {
    if (!seen.has(prev.id)) note(prev)
  }
  return dirty.size > 0 ? dirty : null
}

function changedRemoteProjectHosts(
  prevProjects: readonly Project[],
  nextProjects: readonly Project[],
  prevGroups: Readonly<Record<string, ProjectGroup[]>>,
  nextGroups: Readonly<Record<string, ProjectGroup[]>>,
): Set<string> | null {
  const dirty = new Set<string>()
  if (prevProjects !== nextProjects) {
    const groupByHost = (list: readonly Project[]): Map<string, Project[]> => {
      const map = new Map<string, Project[]>()
      for (const project of list) {
        const hostId = hostOfPath(project.path)
        if (hostId === null) continue
        let bucket = map.get(hostId)
        if (!bucket) map.set(hostId, (bucket = []))
        bucket.push(project)
      }
      return map
    }
    const prevByHost = groupByHost(prevProjects)
    const nextByHost = groupByHost(nextProjects)
    const hosts = new Set([...prevByHost.keys(), ...nextByHost.keys()])
    for (const hostId of hosts) {
      const a = prevByHost.get(hostId) ?? []
      const b = nextByHost.get(hostId) ?? []
      if (a.length !== b.length) {
        dirty.add(hostId)
        continue
      }
      for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) {
          dirty.add(hostId)
          break
        }
      }
    }
  }
  if (prevGroups !== nextGroups) {
    const hosts = new Set([...Object.keys(prevGroups), ...Object.keys(nextGroups)])
    for (const hostId of hosts) {
      if (hostId !== '' && prevGroups[hostId] !== nextGroups[hostId]) dirty.add(hostId)
    }
  }
  return dirty.size > 0 ? dirty : null
}

function persistedHostSlices(
  targetHosts: ReadonlySet<string>,
  byId: Record<string, SessionSummary>,
  projects: readonly Project[],
  projectGroups: Readonly<Record<string, ProjectGroup[]>>,
): Map<string, HostListEntry> {
  const slices = new Map<string, HostListEntry>()
  const of = (hostId: string): HostListEntry => {
    let entry = slices.get(hostId)
    if (!entry) slices.set(hostId, (entry = { sessions: [], projects: [] }))
    return entry
  }
  for (const summary of remotePersistedSummaries(byId)) {
    const hostId = hostOfPath(summary.projectPath)
    if (hostId !== null && targetHosts.has(hostId)) {
      of(hostId).sessions.push(persistedSummary(summary))
    }
  }
  for (const project of projects) {
    const hostId = hostOfPath(project.path)
    if (hostId !== null && targetHosts.has(hostId)) {
      of(hostId).projects.push(project)
    }
  }
  for (const hostId of targetHosts) {
    const groups = projectGroups[hostId]
    const entry = slices.get(hostId)
    if (entry && Array.isArray(groups) && groups.length > 0) {
      entry.projectGroups = groups
    }
  }
  return slices
}

function readRaw(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

let saveTimer: ReturnType<typeof setTimeout> | null = null
let idleHandle: number | null = null
const dirtyHosts = new Set<string>()
const savedByHost = new Map<string, string>()
let pendingLegacyCleanup = false
let indexDirty = false

function flushDirtyHosts(): void {
  idleHandle = null
  if (dirtyHosts.size === 0 && !pendingLegacyCleanup && !indexDirty) return
  const targets = new Set(dirtyHosts)
  dirtyHosts.clear()
  const projectsState = useProjectsStore.getState()
  const slices = persistedHostSlices(
    targets,
    useSessionsStore.getState().byId,
    projectsState.projects,
    projectsState.projectGroups,
  )
  let indexChanged = false
  const failedPayloads = new Map<string, string>()
  for (const hostId of targets) {
    const slice = slices.get(hostId)
    if (!slice) {
      removeKey(hostCacheKey(hostId))
      if (savedByHost.delete(hostId)) indexChanged = true
      continue
    }
    const text = JSON.stringify(slice)
    if (text === savedByHost.get(hostId)) continue
    if (writeRaw(hostCacheKey(hostId), text)) {
      if (!savedByHost.has(hostId)) indexChanged = true
      savedByHost.set(hostId, text)
    } else {
      failedPayloads.set(hostId, text)
    }
  }
  if (pendingLegacyCleanup) {
    const rollbackMigration = (rawLegacy: string): void => {
      for (const hostId of savedByHost.keys()) {
        removeKey(hostCacheKey(hostId))
        dirtyHosts.add(hostId)
      }
      savedByHost.clear()
      for (const hostId of failedPayloads.keys()) dirtyHosts.add(hostId)
      writeRaw(LEGACY_CACHE_KEY, rawLegacy)
    }

    if (failedPayloads.size > 0) {
      const rawLegacy = readRaw(LEGACY_CACHE_KEY)
      if (rawLegacy === null) {
        for (const hostId of failedPayloads.keys()) dirtyHosts.add(hostId)
        return
      }
      // Free the legacy blob before retrying per-host writes; restore it if the retry still fails.
      removeKey(LEGACY_CACHE_KEY)
      for (const [hostId, text] of [...failedPayloads]) {
        if (writeRaw(hostCacheKey(hostId), text)) {
          savedByHost.set(hostId, text)
          failedPayloads.delete(hostId)
        }
      }
      if (failedPayloads.size > 0) {
        rollbackMigration(rawLegacy)
        return
      }
      const indexText = JSON.stringify([...savedByHost.keys()])
      if (writeRaw(CACHE_INDEX_KEY, indexText)) {
        indexDirty = false
        pendingLegacyCleanup = false
      } else {
        rollbackMigration(rawLegacy)
      }
      return
    }

    const indexText = JSON.stringify([...savedByHost.keys()])
    if (writeRaw(CACHE_INDEX_KEY, indexText)) {
      indexDirty = false
      removeKey(LEGACY_CACHE_KEY)
      pendingLegacyCleanup = false
      return
    }
    const rawLegacy = readRaw(LEGACY_CACHE_KEY)
    if (rawLegacy === null) {
      indexDirty = true
      return
    }
    removeKey(LEGACY_CACHE_KEY)
    if (writeRaw(CACHE_INDEX_KEY, indexText)) {
      indexDirty = false
      pendingLegacyCleanup = false
    } else {
      rollbackMigration(rawLegacy)
    }
    return
  }

  for (const hostId of failedPayloads.keys()) dirtyHosts.add(hostId)
  if (indexChanged || indexDirty) {
    const indexText = JSON.stringify([...savedByHost.keys()])
    indexDirty = !writeRaw(CACHE_INDEX_KEY, indexText)
  }
}

function scheduleIdleFlush(): void {
  if (idleHandle !== null) return
  if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
    idleHandle = window.requestIdleCallback(flushDirtyHosts, { timeout: SAVE_MS })
  } else {
    idleHandle = setTimeout(flushDirtyHosts, 0) as unknown as number
  }
}

function scheduleSave(): void {
  saveTimer ??= setTimeout(() => {
    saveTimer = null
    scheduleIdleFlush()
  }, SAVE_MS)
}

function markHostsDirty(hosts: Iterable<string>): void {
  let added = false
  for (const hostId of hosts) {
    if (!hostId) continue
    dirtyHosts.add(hostId)
    added = true
  }
  if (added) scheduleSave()
}

function readCachedHostLists(): { kept: HostLists; migratedFromLegacy: boolean } {
  savedByHost.clear()
  let indexRaw: string | null
  try {
    indexRaw = localStorage.getItem(CACHE_INDEX_KEY)
  } catch {
    indexRaw = null
  }
  if (indexRaw !== null) {
    const kept: HostLists = {}
    try {
      const hostIds = JSON.parse(indexRaw) as unknown
      if (Array.isArray(hostIds)) {
        for (const hostId of hostIds) {
          if (typeof hostId !== 'string' || !hostId) continue
          const raw = localStorage.getItem(hostCacheKey(hostId))
          if (raw === null) continue
          try {
            const parsed = JSON.parse(raw) as HostListEntry
            if (Array.isArray(parsed?.sessions) && Array.isArray(parsed.projects)) {
              kept[hostId] = parsed
              savedByHost.set(hostId, raw)
            }
          } catch {
            // Skip malformed per-host entry without discarding other hosts.
          }
        }
      }
    } catch {
      return { kept: {}, migratedFromLegacy: false }
    }
    return { kept, migratedFromLegacy: false }
  }
  const legacy = readJson<HostLists>(LEGACY_CACHE_KEY, {})
  return { kept: legacy, migratedFromLegacy: Object.keys(legacy).length > 0 }
}

/** Lists what was kept, follows each host's connection, and keeps the lists as they change. */
export function initHostSessions(handlers: HostSessionHandlers): void {
  const { kept, migratedFromLegacy } = readCachedHostLists()
  const cachedHostIds = new Set<string>()
  const allCachedSessions: SessionSummary[] = []
  const allCachedProjects: Project[] = []
  const cachedGroups: Record<string, ProjectGroup[]> = {}

  for (const [hostId, lists] of Object.entries(kept)) {
    if (!Array.isArray(lists?.sessions) || !Array.isArray(lists.projects)) continue
    cachedHostIds.add(hostId)
    for (const summary of lists.sessions) {
      qualifySessionBot(hostId, summary)
      qualifySessionRoutine(hostId, summary)
    }
    learnSessionHosts(
      hostId,
      lists.sessions.map((summary) => summary.id),
    )
    allCachedSessions.push(...lists.sessions)
    allCachedProjects.push(...lists.projects)
    if (Array.isArray(lists.projectGroups)) {
      cachedGroups[hostId] = lists.projectGroups
    }
  }

  if (allCachedSessions.length > 0) {
    useSessionsStore.getState().upsertMany(allCachedSessions, { hydrated: true })
  }
  if (cachedHostIds.size > 0) {
    useProjectsStore.setState((state) => {
      const others = state.projects.filter((project) => {
        const hostId = hostOfPath(project.path)
        return hostId === null || !cachedHostIds.has(hostId)
      })
      const hasGroups = Object.keys(cachedGroups).length > 0
      return {
        projects: [...others, ...allCachedProjects],
        ...(hasGroups ? { projectGroups: { ...state.projectGroups, ...cachedGroups } } : {}),
      }
    })
  }
  pendingLegacyCleanup = false
  indexDirty = false
  if (migratedFromLegacy) {
    pendingLegacyCleanup = true
    if (cachedHostIds.size > 0) markHostsDirty(cachedHostIds)
    else scheduleSave()
  }

  window.kettu.hosts.onSession((hostId, change) => {
    switch (change.kind) {
      case 'open': {
        const epoch = bumpHostEpoch(hostId)
        openHosts.add(hostId)
        failedLists.delete(hostId)
        notifyHostListsChanged(hostId)
        readAgents(hostId, epoch)
        void readLists(hostId, epoch).then((ok) => {
          if (ok && isCurrentOpenEpoch(hostId, epoch)) handlers.opened(hostId)
        })
        void reattachTerminals(hostId)
        break
      }
      case 'closed':
        bumpHostEpoch(hostId)
        openHosts.delete(hostId)
        failedLists.delete(hostId)
        notifyHostListsChanged(hostId)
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
    const tracked = new Set([
      ...Object.keys(
        hostLists(useSessionsStore.getState().byId, useProjectsStore.getState().projects),
      ),
      ...Object.keys(useAgentsStore.getState().hosts),
      ...listed,
      ...openHosts,
    ])
    for (const hostId of goneHosts([...tracked], hosts)) {
      forget(hostId)
      handlers.closed(hostId)
    }
  })
  useSessionsStore.subscribe((state, previous) => {
    if (state.byId === previous.byId) return
    const changed = changedRemoteSessionHosts(previous.byId, state.byId)
    if (changed) markHostsDirty(changed)
  })
  useProjectsStore.subscribe((state, previous) => {
    if (state.projects === previous.projects && state.projectGroups === previous.projectGroups) {
      return
    }
    const changed = changedRemoteProjectHosts(
      previous.projects,
      state.projects,
      previous.projectGroups,
      state.projectGroups,
    )
    if (changed) markHostsDirty(changed)
  })
}
