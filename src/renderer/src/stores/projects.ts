import { create } from 'zustand'
import {
  PINNED_NO_PROJECT_KEY,
  type HostPinScope,
  type NoProject,
  type PinnedProjectSortMode,
  type PinnedSessionSortMode,
  type Project,
  type ProjectAddRepositoryResult,
  type ProjectDeepScanResult,
  type ProjectGroup,
  type ProjectIcon,
  type ProjectScript,
  type SessionSortMode,
  type SessionSummary,
} from '@shared/agent-host'
import { dissolveProjectGroup, normalizeReorderedGroups } from '@shared/project-groups'
import type { ProjectOpenCheck } from '@shared/project-move'
import {
  findProjectForPath as findCanonicalProjectForPath,
  findProjectForSession as findCanonicalProjectForSession,
  ownedProjectFolders,
  projectFoldersList,
  projectHasConfiguredFolder,
  sameProjectPath,
} from '@shared/project-ownership'
import type { ProjectFolderLink } from '@shared/files'
import { reorderPinnedProjectOrder } from '@shared/session-pin'
import { errorCode, errorMessage, host, hostAt } from '@renderer/lib/host'
import { hostOfPath } from '@renderer/lib/host-paths'
import { mergeStructural } from './settings-store'

export interface ProjectUpdatePatch {
  name?: string | null
  folders?: string[]
  icon?: ProjectIcon | null
  ignoreRepositories?: string[]
  scripts?: ProjectScript[]
  groupId?: string | null
  /** The link its one new folder was found through, as `projects.update` checks it. */
  folderLink?: ProjectFolderLink
}

/** All source folders associated with a project, primary folder first. */
export function projectFolders(project: Pick<Project, 'path' | 'folders'>): string[] {
  return projectFoldersList(project)
}

export { ownedProjectFolders }

/** Whether `folderPath` is the project's primary path or one of its additional source folders. */
export function projectOwnsPath(
  project: Pick<Project, 'path' | 'folders'>,
  folderPath: string,
): boolean {
  return projectHasConfiguredFolder(project, folderPath)
}

/** Whether a specific source folder of `project` is currently missing on disk. */
export function isFolderMissing(
  project: Pick<Project, 'path' | 'missing' | 'missingFolders'>,
  folderPath: string,
): boolean {
  if (sameProjectPath(folderPath, project.path)) return project.missing
  return project.missingFolders?.some((missing) => sameProjectPath(missing, folderPath)) ?? false
}

/**
 * Finds the project that directly owns `folderPath` (primary path preferred, then additional).
 * `startedFrom`, the project of the session that works there, is the one while it has the folder.
 */
export function findProjectForPath(
  projects: readonly Project[],
  folderPath: string,
  startedFrom?: string,
): Project | undefined {
  return findCanonicalProjectForPath(projects, folderPath, startedFrom)
}

/** Finds the project a session belongs to, preserving association after secondary folder removal. */
export function findProjectForSession(
  projects: readonly Project[],
  session: Pick<SessionSummary, 'projectPath' | 'projectOwner'> & { scratch?: boolean },
): Project | undefined {
  return findCanonicalProjectForSession(projects, session)
}

/** Whether a project is currently archived (hidden from the sidebar, history kept). */
export function isProjectArchived(project: Pick<Project, 'archivedAt'>): boolean {
  return project.archivedAt != null
}

/** Whether the host that owns this project supports project archiving. */
export function canArchiveProject(project: Pick<Project, 'archivedAt'>): boolean {
  return project.archivedAt !== undefined
}

/** Projects that stay visible in the sidebar and active project pickers. */
export function activeProjects(projects: readonly Project[]): Project[] {
  return projects.filter((project) => !isProjectArchived(project))
}

/** Archived projects, optionally scoped to one host, newest archived first. */
export function archivedProjects(projects: readonly Project[], hostId?: string | null): Project[] {
  return projects
    .filter(
      (project) =>
        isProjectArchived(project) && (hostId === undefined || hostOfPath(project.path) === hostId),
    )
    .sort((a, b) => (b.archivedAt ?? 0) - (a.archivedAt ?? 0) || a.name.localeCompare(b.name))
}

/** Whether a session belongs to an archived project. */
export function isSessionInArchivedProject(
  session: Pick<SessionSummary, 'scratch' | 'projectPath' | 'projectOwner'>,
  projects: readonly Project[],
): boolean {
  if (session.scratch) return false
  const owner = findProjectForSession(projects, session)
  return owner !== undefined && isProjectArchived(owner)
}

interface ProjectsStore {
  /** This computer's projects, then each other host's, each host's most recently opened first. */
  projects: Project[]
  /**
   * Each host's No project group by `noProjectKey`, once read; a host that cannot pin it has none.
   */
  noProjects: Record<string, NoProject>
  /**
   * Each host's named sidebar project groups by `noProjectKey`, once read; absent on older hosts
   * that do not support project groups.
   */
  projectGroups: Record<string, ProjectGroup[]>
  /** Whether this computer's list came; another host's comes with its connection. */
  loaded: boolean
  /** Why this computer's list could not be read, until a later read succeeds. */
  error: string | null
  /** Replaces the projects of one host, null being this computer, and leaves the others'. */
  setAll(projects: Project[], hostId?: string | null): void
  /** Sets one host's No project group, or forgets it with `undefined`. */
  setNoProject(hostId: string | null, noProject: NoProject | undefined): void
  /** Sets one host's named project groups, or forgets them with `undefined`. */
  setProjectGroups(hostId: string | null, groups: ProjectGroup[] | undefined): void
  refresh(): Promise<void>
  /** The project without its own folder that has this one as an extra folder, to ask about. */
  lostOwner(path: string): Promise<ProjectOpenCheck['lost']>
  /** `asNew` opens an extra folder of a project without its own folder as one of its own. */
  add(path: string, asNew?: boolean): Promise<Project>
  update(path: string, patch: ProjectUpdatePatch): Promise<Project>
  rescan(path: string): Promise<Project>
  deepScan(path: string, scanId?: string): Promise<ProjectDeepScanResult>
  cancelDeepScan(path: string, scanId?: string): Promise<{ cancelled: boolean }>
  addRepository(path: string, repositoryPath: string): Promise<ProjectAddRepositoryResult>
  archive(path: string): Promise<Project>
  unarchive(path: string): Promise<Project>
  remove(path: string): Promise<void>
  /**
   * Puts a project just before another of its host's, or last with null, as its host keeps it.
   * When `groupId` is given, atomically assigns (string) or clears (null) its project group.
   */
  move(path: string, before: string | null, groupId?: string | null): Promise<void>
  /** Creates a new named project group on `hostId`. */
  createGroup(hostId: string | null, name: string): Promise<ProjectGroup>
  /** Renames an existing project group on `hostId`. */
  renameGroup(hostId: string | null, id: string, name: string): Promise<ProjectGroup>
  /** Dissolves a project group on `hostId` without removing or archiving any project inside it. */
  deleteGroup(hostId: string | null, id: string): Promise<void>
  /** Pins or unpins a project group on `hostId` (always in the top Pinned section). */
  pinGroup(
    hostId: string | null,
    id: string,
    pinned: boolean,
    pinnedAt?: number,
  ): Promise<ProjectGroup>
  /** Pins or unpins a project (or No project when `path` is null) on `hostId`. */
  pinProject(
    path: string | null,
    hostId: string | null,
    pinned: boolean,
    scope?: HostPinScope,
  ): Promise<void>
  /** Saves a new display order for `hostId`'s project groups. */
  reorderGroups(hostId: string | null, ids: readonly string[]): Promise<void>
  /** Saves the user's custom order for pinned projects and No project groups on the local host. */
  setPinnedProjectOrder(order: readonly string[]): Promise<void>
  /** Updates how Pinned sorts its pinned projects and groups on the local host. */
  setPinnedProjectSort(sort: PinnedProjectSortMode, order?: readonly string[]): Promise<void>
  /** Saves the user's custom order for pinned Bots and Bot groups on the local host. */
  setPinnedBotOrder(order: readonly string[]): Promise<void>
  /** Updates how a project orders its sessions and tasks, optionally persisting a custom order. */
  setProjectSessionSort(
    path: string,
    sort: SessionSortMode,
    order?: readonly string[],
  ): Promise<void>
  /** Updates how a host's No project group orders its sessions, optionally persisting an order. */
  setNoProjectSessionSort(
    hostId: string | null,
    sort: SessionSortMode,
    order?: readonly string[],
  ): Promise<void>
  /** Updates how the Pinned group orders its pinned sessions and tasks. */
  setPinnedSessionSort(sort: PinnedSessionSortMode, order?: readonly string[]): Promise<void>
}

/** `projects` with one host's replaced, this computer's first, reusing unchanged entries. */
export function withHostProjects(
  projects: readonly Project[],
  hostId: string | null,
  replacing: readonly Project[],
): Project[] {
  const prevHostProjects: Project[] = []
  const prevByPath = new Map<string, Project>()
  for (const p of projects) {
    if (hostOfPath(p.path) === hostId) {
      prevHostProjects.push(p)
      prevByPath.set(p.path, p)
    }
  }
  const mergedReplacing = replacing.map((next) => {
    const prev = prevByPath.get(next.path)
    return prev ? mergeStructural(prev, next) : next
  })
  if (
    prevHostProjects.length === mergedReplacing.length &&
    prevHostProjects.every((p, index) => p === mergedReplacing[index]) &&
    (hostId !== null || prevHostProjects.every((p, index) => projects[index] === p))
  ) {
    return projects as Project[]
  }
  const others = projects.filter((p) => hostOfPath(p.path) !== hostId)
  return hostId === null ? [...mergedReplacing, ...others] : [...others, ...mergedReplacing]
}

/**
 * `projects` with `path` put just before `before`, or after its host's last project with null,
 * optionally assigning (`string`) or clearing (`null`) `groupId`.
 */
export function withProjectMoved(
  projects: readonly Project[],
  path: string,
  before: string | null,
  groupId?: string | null,
): Project[] {
  const existing = projects.find((p) => p.path === path)
  if (!existing) return [...projects]
  let project = existing
  if (groupId !== undefined) {
    if (groupId === null) {
      if (existing.groupId !== undefined) {
        const copy = { ...existing }
        delete copy.groupId
        project = copy
      }
    } else if (existing.groupId !== groupId) {
      project = { ...existing, groupId }
    }
  }
  const rest = projects.filter((p) => p !== existing)
  const hostId = hostOfPath(path)
  const at = before
    ? rest.findIndex((p) => p.path === before)
    : rest.findLastIndex((p) => hostOfPath(p.path) === hostId) + 1
  rest.splice(at < 0 ? rest.length : at, 0, project)
  return rest
}

const EMPTY_PROJECT_GROUPS: ProjectGroup[] = []

/** Returns `hostId`'s named project groups in display order, or an empty list if none exist. */
export function hostProjectGroups(
  projectGroups: Readonly<Record<string, ProjectGroup[]>>,
  hostId: string | null,
): ProjectGroup[] {
  return projectGroups[noProjectKey(hostId)] ?? EMPTY_PROJECT_GROUPS
}

/** Whether `hostId` supports named sidebar project groups. */
export function canManageProjectGroups(
  projectGroups: Readonly<Record<string, ProjectGroup[]>>,
  hostId: string | null,
): boolean {
  return projectGroups[noProjectKey(hostId)] !== undefined
}

/** The key of a host's No project group in `noProjects`, '' being this computer's. */
export function noProjectKey(hostId: string | null): string {
  return hostId ?? ''
}

/** A folder Pinned lists: a project, or with a null project a host's No project group. */
export interface PinnedFolder {
  project: Project | null
  hostId: string | null
  pinnedAt: number
  pinScope?: 'sidebar'
}

/** Whether `hostId` supports sidebar-wide pins (`NoProject.sidebarPins: true`). */
export function hostSupportsSidebarPins(
  noProjects: Readonly<Record<string, NoProject>>,
  hostId: string | null,
): boolean {
  return noProjects[noProjectKey(hostId)]?.sidebarPins === true
}

/** Active sort mode for pinned projects in Pinned (defaults to `custom`). */
export function pinnedProjectSort(
  noProjects: Readonly<Record<string, NoProject>>,
): PinnedProjectSortMode {
  return noProjects[noProjectKey(null)]?.pinnedProjectSort ?? 'custom'
}

/** Saved custom order for pinned Bots and Bot groups on the local host, if any. */
export function pinnedBotOrder(
  noProjects: Readonly<Record<string, NoProject>>,
): readonly string[] | undefined {
  const order = noProjects[noProjectKey(null)]?.pinnedBotOrder
  return order && order.length > 0 ? order : undefined
}

/** The stable sidebar key of a pinned folder: its project path, or its host's No project key. */
export function pinnedFolderKey(folder: Pick<PinnedFolder, 'project' | 'hostId'>): string {
  if (folder.project) return folder.project.path
  return folder.hostId === null
    ? PINNED_NO_PROJECT_KEY
    : `${PINNED_NO_PROJECT_KEY}:${folder.hostId}`
}

/** Whether the local host supports reordering pinned projects and No project groups. */
export function canReorderPinnedProjects(noProject: NoProject | undefined): boolean {
  return noProject?.pinnedProjectOrder !== undefined
}

/** Saved custom order for pinned projects and No project groups, if any. */
export function pinnedProjectOrder(
  noProjects: Readonly<Record<string, NoProject>>,
): readonly string[] | undefined {
  const order = noProjects[noProjectKey(null)]?.pinnedProjectOrder
  return order && order.length > 0 ? order : undefined
}

export { reorderPinnedProjectOrder }

/**
 * The pinned projects and No project groups of `hosts` (or of every host when `hosts` is null),
 * optionally narrowed by scope (`'sidebar'` for top Pinned in By computer, `'host'` for per-host
 * pins, or `'all'` when computer pins fold into Pinned).
 */
export function pinnedFolders(
  projects: readonly Project[],
  noProjects: Readonly<Record<string, NoProject>>,
  hosts: readonly (string | null)[] | null = [null],
  scopeFilter: 'all' | 'sidebar' | 'host' = 'all',
): PinnedFolder[] {
  const matchesScope = (pinScope: 'sidebar' | undefined): boolean => {
    if (scopeFilter === 'sidebar') return pinScope === 'sidebar'
    if (scopeFilter === 'host') return pinScope !== 'sidebar'
    return true
  }
  const folders: PinnedFolder[] = []
  for (const project of projects) {
    const hostId = hostOfPath(project.path)
    if (
      project.pinnedAt != null &&
      !isProjectArchived(project) &&
      (hosts === null || hosts.includes(hostId)) &&
      matchesScope(project.pinScope)
    ) {
      folders.push({
        project,
        hostId,
        pinnedAt: project.pinnedAt,
        ...(project.pinScope === 'sidebar' ? { pinScope: 'sidebar' } : {}),
      })
    }
  }
  if (hosts === null) {
    for (const [key, entry] of Object.entries(noProjects)) {
      if (entry.pinnedAt != null && matchesScope(entry.pinScope)) {
        folders.push({
          project: null,
          hostId: key === '' ? null : key,
          pinnedAt: entry.pinnedAt,
          ...(entry.pinScope === 'sidebar' ? { pinScope: 'sidebar' } : {}),
        })
      }
    }
  } else {
    for (const hostId of hosts) {
      const entry = noProjects[noProjectKey(hostId)]
      if (entry?.pinnedAt != null && matchesScope(entry.pinScope)) {
        folders.push({
          project: null,
          hostId,
          pinnedAt: entry.pinnedAt,
          ...(entry.pinScope === 'sidebar' ? { pinScope: 'sidebar' } : {}),
        })
      }
    }
  }
  const order = pinnedProjectOrder(noProjects)
  const compareBase = (a: PinnedFolder, b: PinnedFolder) => {
    const hostOrderA = a.pinScope === 'sidebar' ? 0 : 1
    const hostOrderB = b.pinScope === 'sidebar' ? 0 : 1
    if (scopeFilter === 'all' && hostOrderA !== hostOrderB) return hostOrderA - hostOrderB
    return (
      a.pinnedAt - b.pinnedAt ||
      (a.project?.path ?? '').localeCompare(b.project?.path ?? '') ||
      (a.hostId ?? '').localeCompare(b.hostId ?? '')
    )
  }
  if (!order) {
    return folders.sort(compareBase)
  }
  const rank = new Map<string, number>()
  for (const [index, key] of order.entries()) {
    if (!rank.has(key)) rank.set(key, index)
  }
  return folders.sort((a, b) => {
    const rankA = rank.get(pinnedFolderKey(a)) ?? Number.POSITIVE_INFINITY
    const rankB = rank.get(pinnedFolderKey(b)) ?? Number.POSITIVE_INFINITY
    if (rankA !== rankB) return rankA - rankB
    return compareBase(a, b)
  })
}

/** Whether `hostId`'s No project group is pinned. */
export function noProjectPinned(
  noProjects: Readonly<Record<string, NoProject>>,
  hostId: string | null,
): boolean {
  return noProjects[noProjectKey(hostId)]?.pinnedAt != null
}

/** Whether the project's host supports per-project session sorting. */
export function canSortProjectSessions(project: Pick<Project, 'sessionSort'>): boolean {
  return project.sessionSort !== undefined
}

/** Whether the No project group's host supports session sorting. */
export function canSortNoProjectSessions(noProject: NoProject | undefined): boolean {
  return noProject?.sessionSort !== undefined
}

/** Whether the local host supports Pinned group session sorting. */
export function canSortPinnedSessions(noProject: NoProject | undefined): boolean {
  return noProject?.pinnedSessionSort !== undefined
}

/** Active session sort mode for a project (defaults to `activity`). */
export function projectSessionSort(project: Pick<Project, 'sessionSort'>): SessionSortMode {
  return project.sessionSort ?? 'activity'
}

/** Active session sort mode for a host's No project group (defaults to `activity`). */
export function noProjectSessionSort(
  noProjects: Readonly<Record<string, NoProject>>,
  hostId: string | null,
): SessionSortMode {
  return noProjects[noProjectKey(hostId)]?.sessionSort ?? 'activity'
}

/** Saved custom session order for a host's No project group, if any. */
export function noProjectSessionOrder(
  noProjects: Readonly<Record<string, NoProject>>,
  hostId: string | null,
): readonly string[] | undefined {
  return noProjects[noProjectKey(hostId)]?.sessionOrder
}

/** Active session sort mode for the sidebar's Pinned group (defaults to `pin`). */
export function pinnedSessionSort(
  noProjects: Readonly<Record<string, NoProject>>,
): PinnedSessionSortMode {
  return noProjects[noProjectKey(null)]?.pinnedSessionSort ?? 'pin'
}

/** Saved custom session order for the sidebar's Pinned group, if any. */
export function pinnedSessionOrder(
  noProjects: Readonly<Record<string, NoProject>>,
): readonly string[] | undefined {
  return noProjects[noProjectKey(null)]?.pinnedSessionOrder
}

/** Each host's latest project move by `noProjectKey`; an earlier one's failure leaves it alone. */
const latestMoves = new Map<string, number>()

export const useProjectsStore = create<ProjectsStore>()((set) => ({
  projects: [],
  noProjects: {},
  projectGroups: {},
  loaded: false,
  error: null,
  setAll(projects, hostId = null) {
    set((state) => {
      const nextProjects = withHostProjects(state.projects, hostId, projects)
      const localUpdate = hostId === null && (!state.loaded || state.error !== null)
      if (nextProjects === state.projects && !localUpdate) return state
      return {
        projects: nextProjects,
        ...(hostId === null ? { loaded: true, error: null } : {}),
      }
    })
  },
  setNoProject(hostId, noProject) {
    set((state) => {
      const key = noProjectKey(hostId)
      const prev = state.noProjects[key]
      if (!noProject) {
        if (!(key in state.noProjects)) return state
        const noProjects = { ...state.noProjects }
        delete noProjects[key]
        return { noProjects }
      }
      const merged = prev ? mergeStructural(prev, noProject) : noProject
      if (merged === prev) return state
      return { noProjects: { ...state.noProjects, [key]: merged } }
    })
  },
  setProjectGroups(hostId, groups) {
    set((state) => {
      const key = noProjectKey(hostId)
      const prev = state.projectGroups[key]
      if (!groups) {
        if (!(key in state.projectGroups)) return state
        const projectGroups = { ...state.projectGroups }
        delete projectGroups[key]
        return { projectGroups }
      }
      const merged = prev ? mergeStructural(prev, groups) : groups
      if (merged === prev) return state
      return { projectGroups: { ...state.projectGroups, [key]: merged } }
    })
  },
  async refresh() {
    try {
      const [projects, noProject, groups] = await Promise.all([
        host('projects.list', undefined),
        host('projects.noProject', undefined),
        host('projects.groups', undefined).catch(() => undefined),
      ])
      useProjectsStore.getState().setAll(projects)
      useProjectsStore.getState().setNoProject(null, noProject)
      if (groups !== undefined) useProjectsStore.getState().setProjectGroups(null, groups)
    } catch (error) {
      set({ error: errorMessage(error) })
      throw error
    }
  },
  async lostOwner(path) {
    try {
      return (await host('projects.checkOpen', { path })).lost
    } catch (error) {
      // An older host cannot tell, and opens the folder as it always did.
      if (errorCode(error) === 'unknown_method') return null
      throw error
    }
  },
  async add(path, asNew = false) {
    const project = await host('projects.add', { path, ...(asNew ? { asNew } : {}) })
    set((state) => {
      // A host that keeps the user's order puts a new project last; its list follows.
      const listed = state.projects.some((p) => p.path === project.path)
      if (project.order != null && listed) return {}
      const others = state.projects.filter((p) => p.path !== project.path)
      return {
        projects:
          project.order != null
            ? withProjectMoved([...others, project], project.path, null)
            : [project, ...others],
      }
    })
    return project
  },
  async update(path, patch) {
    const updated = await host('projects.update', { path, ...patch })
    set((state) => ({
      projects: state.projects.map((p) => (p.path === updated.path ? updated : p)),
    }))
    return updated
  },
  async rescan(path) {
    const rescanned = await host('projects.rescan', { path })
    set((state) => ({
      projects: state.projects.map((p) => (p.path === rescanned.path ? rescanned : p)),
    }))
    return rescanned
  },
  async deepScan(path, scanId) {
    const result = await host(
      'projects.deepScan',
      scanId !== undefined ? { path, scanId } : { path },
    )
    set((state) => ({
      projects: state.projects.map((p) => (p.path === result.project.path ? result.project : p)),
    }))
    return result
  },
  cancelDeepScan(path, scanId) {
    return host('projects.cancelDeepScan', scanId !== undefined ? { path, scanId } : { path })
  },
  async addRepository(path, repositoryPath) {
    const result = await host('projects.addRepository', { path, repositoryPath })
    set((state) => ({
      projects: state.projects.map((p) => (p.path === result.project.path ? result.project : p)),
    }))
    return result
  },
  async archive(path) {
    const archived = await host('projects.archive', { path })
    set((state) => ({
      projects: state.projects.map((p) => (p.path === archived.path ? archived : p)),
    }))
    pruneRemotePinnedOrder(path)
    return archived
  },
  async unarchive(path) {
    const restored = await host('projects.unarchive', { path })
    set((state) => ({
      projects: state.projects.map((p) => (p.path === restored.path ? restored : p)),
    }))
    return restored
  },
  async remove(path) {
    await host('projects.remove', { path })
    set((state) => ({ projects: state.projects.filter((p) => p.path !== path) }))
    pruneRemotePinnedOrder(path)
  },
  async move(path, before, groupId) {
    const hostId = hostOfPath(path)
    const key = noProjectKey(hostId)
    const request = (latestMoves.get(key) ?? 0) + 1
    latestMoves.set(key, request)
    const moved = withProjectMoved(useProjectsStore.getState().projects, path, before, groupId)
    set({ projects: moved })
    try {
      await host('projects.move', {
        path,
        before,
        ...(groupId !== undefined ? { groupId } : {}),
      })
    } catch (error) {
      // Its host's list comes again unless a later move on the same host replaced this one.
      if (latestMoves.get(key) === request) {
        void hostAt(hostId, 'projects.list', undefined)
          .then((projects) => {
            if (latestMoves.get(key) !== request) return
            useProjectsStore.getState().setAll(projects, hostId)
          })
          .catch(() => {})
      }
      throw error
    }
  },
  async createGroup(hostId, name) {
    const created = await hostAt(hostId, 'projects.createGroup', { name })
    set((state) => {
      const key = noProjectKey(hostId)
      const current = state.projectGroups[key] ?? []
      if (current.some((group) => group.id === created.id)) return {}
      return {
        projectGroups: {
          ...state.projectGroups,
          [key]: [...current, created].sort((a, b) => a.order - b.order),
        },
      }
    })
    return created
  },
  async renameGroup(hostId, id, name) {
    const updated = await hostAt(hostId, 'projects.renameGroup', { id, name })
    set((state) => {
      const key = noProjectKey(hostId)
      const current = state.projectGroups[key]
      if (!current) return {}
      return {
        projectGroups: {
          ...state.projectGroups,
          [key]: current.map((group) => (group.id === updated.id ? updated : group)),
        },
      }
    })
    return updated
  },
  async deleteGroup(hostId, id) {
    const key = noProjectKey(hostId)
    const prevState = useProjectsStore.getState()
    const hostGroups = prevState.projectGroups[key] ?? []
    const hostProjects = prevState.projects.filter((project) => hostOfPath(project.path) === hostId)
    const dissolved = dissolveProjectGroup(hostGroups, hostProjects, id)
    const nextProjects = withHostProjects(prevState.projects, hostId, dissolved.projects)
    const nextGroups = { ...prevState.projectGroups, [key]: dissolved.groups }
    set({ projects: nextProjects, projectGroups: nextGroups })
    try {
      await hostAt(hostId, 'projects.deleteGroup', { id })
    } catch (error) {
      // Only what this request took away comes back; other hosts and newer changes stay.
      if (useProjectsStore.getState().projectGroups[key] === dissolved.groups) {
        const members = new Set(
          hostProjects.filter((project) => project.groupId === id).map((project) => project.path),
        )
        set((state) => ({
          projects: state.projects.map((project) =>
            members.has(project.path) && project.groupId === undefined
              ? { ...project, groupId: id }
              : project,
          ),
        }))
        useProjectsStore.getState().setProjectGroups(hostId, prevState.projectGroups[key])
      }
      throw error
    }
  },
  async pinGroup(hostId, id, pinned, pinnedAt) {
    const updated = await hostAt(hostId, 'projects.pinGroup', {
      id,
      pinned,
      ...(pinned && pinnedAt !== undefined ? { pinnedAt } : {}),
    })
    set((state) => {
      const key = noProjectKey(hostId)
      const current = state.projectGroups[key]
      if (!current) return {}
      return {
        projectGroups: {
          ...state.projectGroups,
          [key]: current.map((group) => (group.id === updated.id ? updated : group)),
        },
      }
    })
    return updated
  },
  async pinProject(path, hostId, pinned, scope) {
    const supportsSidebar = hostSupportsSidebarPins(useProjectsStore.getState().noProjects, hostId)
    await hostAt(
      hostId,
      'projects.pin',
      pinned && scope !== undefined && supportsSidebar ? { path, pinned, scope } : { path, pinned },
    )
  },
  async reorderGroups(hostId, ids) {
    const key = noProjectKey(hostId)
    const prevGroups = useProjectsStore.getState().projectGroups
    const current = prevGroups[key] ?? []
    const reordered = normalizeReorderedGroups(current, ids)
    set({ projectGroups: { ...prevGroups, [key]: reordered } })
    try {
      const saved = await hostAt(hostId, 'projects.reorderGroups', { ids: [...ids] })
      // Groups that changed meanwhile are newer than this reply, and the host sends its own list.
      if (useProjectsStore.getState().projectGroups[key] === reordered) {
        useProjectsStore.getState().setProjectGroups(hostId, saved)
      }
    } catch (error) {
      if (useProjectsStore.getState().projectGroups[key] === reordered) {
        useProjectsStore.getState().setProjectGroups(hostId, prevGroups[key])
      }
      throw error
    }
  },
  async setPinnedProjectOrder(order) {
    const key = noProjectKey(null)
    const prevAll = useProjectsStore.getState().noProjects
    const prevEntry = prevAll[key] ?? { pinnedAt: null }
    const nextOrder = [...order]
    const nextEntry: NoProject = {
      ...prevEntry,
      pinnedProjectOrder: nextOrder.length > 0 ? nextOrder : null,
    }
    const optimistic = { ...prevAll, [key]: nextEntry }
    set({ noProjects: optimistic })
    try {
      await hostAt(null, 'projects.setPinnedOrder', { order: nextOrder })
    } catch (error) {
      if (useProjectsStore.getState().noProjects === optimistic) {
        set({ noProjects: prevAll })
      }
      throw error
    }
  },
  async setPinnedProjectSort(sort, order) {
    const key = noProjectKey(null)
    const prevAll = useProjectsStore.getState().noProjects
    const prevEntry = prevAll[key] ?? { pinnedAt: null }
    const nextOrder = order ? [...order] : undefined
    const resolvedOrder = nextOrder !== undefined ? nextOrder : prevEntry.pinnedProjectOrder
    const nextEntry: NoProject = {
      ...prevEntry,
      pinnedProjectSort: sort,
      ...(resolvedOrder && resolvedOrder.length > 0
        ? { pinnedProjectOrder: resolvedOrder }
        : nextOrder !== undefined
          ? { pinnedProjectOrder: null }
          : {}),
    }
    const optimistic = { ...prevAll, [key]: nextEntry }
    set({ noProjects: optimistic })
    try {
      await hostAt(null, 'projects.setPinnedProjectSort', {
        sort,
        ...(nextOrder !== undefined ? { order: nextOrder } : {}),
      })
    } catch (error) {
      if (useProjectsStore.getState().noProjects === optimistic) {
        set({ noProjects: prevAll })
      }
      throw error
    }
  },
  async setPinnedBotOrder(order) {
    const key = noProjectKey(null)
    const prevAll = useProjectsStore.getState().noProjects
    const prevEntry = prevAll[key] ?? { pinnedAt: null }
    const nextOrder = [...order]
    const nextEntry: NoProject = { ...prevEntry }
    if (nextOrder.length > 0) nextEntry.pinnedBotOrder = nextOrder
    else delete nextEntry.pinnedBotOrder
    const optimistic = { ...prevAll, [key]: nextEntry }
    set({ noProjects: optimistic })
    try {
      await hostAt(null, 'projects.setPinnedBotOrder', { order: nextOrder })
    } catch (error) {
      if (useProjectsStore.getState().noProjects === optimistic) {
        set({ noProjects: prevAll })
      }
      throw error
    }
  },
  async setProjectSessionSort(path, sort, order) {
    const prev = useProjectsStore.getState().projects
    const nextOrder = order ? [...order] : undefined
    const optimistic = prev.map((project) => {
      if (project.path !== path) return project
      const resolvedOrder = nextOrder !== undefined ? nextOrder : project.sessionOrder
      const updated: Project = { ...project, sessionSort: sort }
      if (resolvedOrder && resolvedOrder.length > 0) updated.sessionOrder = resolvedOrder
      else delete updated.sessionOrder
      return updated
    })
    set({ projects: optimistic })
    try {
      await host('projects.setSessionSort', {
        path,
        sort,
        ...(nextOrder !== undefined ? { order: nextOrder } : {}),
      })
    } catch (error) {
      if (useProjectsStore.getState().projects === optimistic) {
        set({ projects: prev })
      }
      throw error
    }
  },
  async setNoProjectSessionSort(hostId, sort, order) {
    const key = noProjectKey(hostId)
    const prevAll = useProjectsStore.getState().noProjects
    const prevEntry = prevAll[key] ?? { pinnedAt: null }
    const nextOrder = order ? [...order] : undefined
    const resolvedOrder = nextOrder !== undefined ? nextOrder : prevEntry.sessionOrder
    const nextEntry: NoProject = { ...prevEntry, sessionSort: sort }
    if (resolvedOrder && resolvedOrder.length > 0) nextEntry.sessionOrder = resolvedOrder
    else delete nextEntry.sessionOrder
    const optimistic = { ...prevAll, [key]: nextEntry }
    set({ noProjects: optimistic })
    try {
      await hostAt(hostId, 'projects.setSessionSort', {
        path: null,
        sort,
        ...(nextOrder !== undefined ? { order: nextOrder } : {}),
      })
    } catch (error) {
      if (useProjectsStore.getState().noProjects === optimistic) {
        set({ noProjects: prevAll })
      }
      throw error
    }
  },
  async setPinnedSessionSort(sort, order) {
    const key = noProjectKey(null)
    const prevAll = useProjectsStore.getState().noProjects
    const prevEntry = prevAll[key] ?? { pinnedAt: null }
    const nextOrder = order ? [...order] : undefined
    const resolvedOrder = nextOrder !== undefined ? nextOrder : prevEntry.pinnedSessionOrder
    const nextEntry: NoProject = { ...prevEntry, pinnedSessionSort: sort }
    if (resolvedOrder && resolvedOrder.length > 0) nextEntry.pinnedSessionOrder = resolvedOrder
    else delete nextEntry.pinnedSessionOrder
    const optimistic = { ...prevAll, [key]: nextEntry }
    set({ noProjects: optimistic })
    try {
      await hostAt(null, 'projects.setSessionSort', {
        pinned: true,
        sort,
        ...(nextOrder !== undefined ? { order: nextOrder } : {}),
      })
    } catch (error) {
      if (useProjectsStore.getState().noProjects === optimistic) {
        set({ noProjects: prevAll })
      }
      throw error
    }
  },
}))

/** Removes a remote project's entry from local `pinnedProjectOrder` when archived or removed. */
function pruneRemotePinnedOrder(path: string): void {
  if (hostOfPath(path) === null) return
  const current = pinnedProjectOrder(useProjectsStore.getState().noProjects)
  if (!current?.includes(path)) return
  void useProjectsStore
    .getState()
    .setPinnedProjectOrder(current.filter((entry) => entry !== path))
    .catch(() => {})
}
