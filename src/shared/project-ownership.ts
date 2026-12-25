// Which project a folder and a session belong to: a folder that several projects have is that of
// the project whose own folder it is, and a session stays with the project it was started from.
// Paths are compared per host, normalized for POSIX and Windows.

import type { Project, SessionSummary } from './agent-host'

const HOST_PATH_PREFIX = 'kettu-host:'
const QUALIFIED_HOST_PATH = /^kettu-host:([0-9a-f]{32}):([\s\S]*)$/

/** Minimal project shape needed to resolve folder and session ownership. */
export type ProjectOwnershipCandidate = Pick<Project, 'path' | 'folders'>

/** Minimal session shape needed to resolve owning project membership. */
export type SessionOwnershipCandidate = Pick<SessionSummary, 'projectPath' | 'projectOwner'> & {
  scratch?: boolean
}

const EXTENDED_PREFIX = /^\\\\\?\\(UNC\\)?/i
// A drive path, or a UNC path with either separator. A backslash alone proves nothing: it is a
// legal character in a POSIX name. `//server/share` is only UNC, since resolved POSIX paths never
// start with two slashes.
const WINDOWS_PATH = /^(?:[A-Za-z]:(?:[\\/]|$)|\\\\|\/\/[^\\/]+[\\/]+[^\\/])/

function splitHostQualifiedPath(value: string): { hostId: string; raw: string } {
  if (value.startsWith(HOST_PATH_PREFIX)) {
    const match = QUALIFIED_HOST_PATH.exec(value)
    if (match) return { hostId: match[1]!, raw: match[2]! }
  }
  return { hostId: '', raw: value }
}

/**
 * Host-scoped normalized comparison key for a local or remote-qualified folder path.
 * - Preserves host boundaries (`kettu-host:<32hex>:`) so identical paths on different hosts never collide.
 * - Normalizes Windows separators (`\` -> `/`), strips extended `\\?\` prefixes, trims redundant
 *   trailing separators (preserving `/` and `c:/`), and compares Windows paths case-insensitively.
 * - Preserves case and backslashes in POSIX paths while trimming redundant trailing slashes.
 */
export function normalizeProjectPathKey(value: string): string {
  const { hostId, raw } = splitHostQualifiedPath(value)
  if (EXTENDED_PREFIX.test(raw) || WINDOWS_PATH.test(raw)) {
    let slashed = raw
      .replace(EXTENDED_PREFIX, (_prefix, unc?: string) => (unc ? '\\\\' : ''))
      .replace(/\\/g, '/')
    if (slashed.startsWith('//')) {
      const rest = slashed.slice(2).replace(/\/+/g, '/').replace(/\/+$/, '')
      slashed = `//${rest}`
    } else {
      slashed = slashed.replace(/\/+/g, '/')
      if (/^[A-Za-z]:\/*$/.test(slashed)) {
        slashed = `${slashed[0]}:/`
      } else if (slashed.length > 1) {
        slashed = slashed.replace(/\/+$/, '')
      }
    }
    return `${hostId}\0${slashed.toLowerCase()}`
  }

  let posix = raw.replace(/\/+/g, '/')
  if (posix.length > 1) posix = posix.replace(/\/+$/, '')
  return `${hostId}\0${posix}`
}

/** Whether two local or host-qualified project paths refer to the same folder on the same host. */
export function sameProjectPath(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  if (!a || !b) return false
  return normalizeProjectPathKey(a) === normalizeProjectPathKey(b)
}

/**
 * All configured source folders for a project, primary path first and deduplicated by normalized
 * path key (supports both IPC `Project.folders` containing the primary path and raw extra-only lists).
 */
export function projectFoldersList(project: ProjectOwnershipCandidate): string[] {
  const rawFolders = project.folders
  if (!rawFolders || rawFolders.length === 0) return [project.path]
  const primaryKey = normalizeProjectPathKey(project.path)
  let hasPrimary = false
  let hasDup = false
  const seen = new Set<string>()
  for (const folder of rawFolders) {
    const key = normalizeProjectPathKey(folder)
    if (key === primaryKey) hasPrimary = true
    if (seen.has(key)) {
      hasDup = true
      break
    }
    seen.add(key)
  }
  if (hasPrimary && !hasDup && normalizeProjectPathKey(rawFolders[0]!) === primaryKey) {
    return rawFolders as string[]
  }
  const out: string[] = [project.path]
  const dedup = new Set<string>([primaryKey])
  for (const folder of rawFolders) {
    const key = normalizeProjectPathKey(folder)
    if (dedup.has(key)) continue
    dedup.add(key)
    out.push(folder)
  }
  return out
}

/** Whether `folderPath` appears directly in `project`'s primary path or configured extra folders. */
export function projectHasConfiguredFolder(
  project: ProjectOwnershipCandidate,
  folderPath: string,
): boolean {
  const targetKey = normalizeProjectPathKey(folderPath)
  if (normalizeProjectPathKey(project.path) === targetKey) return true
  return project.folders?.some((folder) => normalizeProjectPathKey(folder) === targetKey) ?? false
}

export interface ProjectOwnershipIndex<
  P extends ProjectOwnershipCandidate = ProjectOwnershipCandidate,
> {
  /** Normalized primary path key -> project. */
  readonly byPrimary: ReadonlyMap<string, P>
  /** Normalized extra-folder key -> deterministic first project claiming it (excluding primary owners). */
  readonly byFolder: ReadonlyMap<string, P>
  /** Normalized primary path key -> all normalized folder keys configured on that project. */
  readonly foldersByPrimary: ReadonlyMap<string, ReadonlySet<string>>
  /**
   * Resolves the canonical owning project for `folderPath`.
   * A project whose primary `path` matches `folderPath` strictly wins over any project listing
   * `folderPath` only as an extra folder; otherwise the first project listing it in `folders` wins.
   * `startedFrom`, the project something in the folder was started from, wins while it has the folder.
   */
  ownerForPath(folderPath: string, startedFrom?: string): P | undefined
  /**
   * Resolves the canonical owning project for a non-scratch session:
   * 1. Explicit `session.projectOwner` when that registered project still configures `session.projectPath`:
   *    a session stays with the project it was started from, also in a folder others have.
   * 2. Primary path match on `session.projectPath`.
   * 3. Extra folder match on `session.projectPath` (deterministic first project).
   * 4. Historical `session.projectOwner` fallback when no project currently configures `session.projectPath`.
   */
  ownerForSession(session: SessionOwnershipCandidate): P | undefined
  /**
   * Subset of `project`'s configured folders that are canonically owned by `project` (primary path
   * always included; extra folders claimed by another project's primary path or earlier extra owner
   * are excluded).
   */
  ownedFoldersOf(project: ProjectOwnershipCandidate): string[]
  /** Whether `itemPath` (e.g. workflow task or new-session draft) is owned by `project`. */
  pathBelongsToProject(itemPath: string, project: ProjectOwnershipCandidate): boolean
  /** Whether a non-scratch session is owned by `project`, as `ownerForSession` finds it. */
  sessionBelongsToProject(
    session: SessionOwnershipCandidate,
    project: ProjectOwnershipCandidate,
  ): boolean
}

const ownershipIndexCache = new WeakMap<
  readonly ProjectOwnershipCandidate[],
  ProjectOwnershipIndex<ProjectOwnershipCandidate>
>()

/**
 * Builds (or returns the WeakMap-cached) ownership index for `projects`.
 * Lookup is O(1) per path/session and guarantees every path and session has at most one owner.
 */
export function getProjectOwnershipIndex<P extends ProjectOwnershipCandidate>(
  projects: readonly P[],
): ProjectOwnershipIndex<P> {
  const cached = ownershipIndexCache.get(projects)
  if (cached) return cached as unknown as ProjectOwnershipIndex<P>

  const byPrimary = new Map<string, P>()
  const byFolder = new Map<string, P>()
  const foldersByPrimary = new Map<string, Set<string>>()

  for (const project of projects) {
    const primaryKey = normalizeProjectPathKey(project.path)
    if (!byPrimary.has(primaryKey)) {
      byPrimary.set(primaryKey, project)
      const folderSet = new Set<string>([primaryKey])
      if (project.folders) {
        for (const folder of project.folders) {
          folderSet.add(normalizeProjectPathKey(folder))
        }
      }
      foldersByPrimary.set(primaryKey, folderSet)
    }
  }

  for (const project of projects) {
    if (!project.folders) continue
    for (const folder of project.folders) {
      const folderKey = normalizeProjectPathKey(folder)
      if (!byPrimary.has(folderKey) && !byFolder.has(folderKey)) {
        byFolder.set(folderKey, project)
      }
    }
  }

  const ownerForPath = (folderPath: string, startedFrom?: string): P | undefined => {
    const key = normalizeProjectPathKey(folderPath)
    const starter = startedFrom ? normalizeProjectPathKey(startedFrom) : null
    if (starter !== null && foldersByPrimary.get(starter)?.has(key)) return byPrimary.get(starter)
    return byPrimary.get(key) ?? byFolder.get(key)
  }

  const ownerForSession = (session: SessionOwnershipCandidate): P | undefined => {
    if (session.scratch) return undefined
    const { projectPath, projectOwner } = session
    return (
      ownerForPath(projectPath, projectOwner) ??
      (projectOwner ? byPrimary.get(normalizeProjectPathKey(projectOwner)) : undefined)
    )
  }

  const pathBelongsToProject = (itemPath: string, project: ProjectOwnershipCandidate): boolean => {
    const projectKey = normalizeProjectPathKey(project.path)
    const itemKey = normalizeProjectPathKey(itemPath)
    if (itemKey === projectKey) {
      const primaryOwner = byPrimary.get(itemKey)
      return !primaryOwner || normalizeProjectPathKey(primaryOwner.path) === projectKey
    }
    const owner = ownerForPath(itemPath)
    if (owner) return normalizeProjectPathKey(owner.path) === projectKey
    return !byPrimary.has(projectKey) && projectHasConfiguredFolder(project, itemPath)
  }

  const ownedFoldersOf = (project: ProjectOwnershipCandidate): string[] => {
    const all = projectFoldersList(project)
    if (all.length <= 1) return all
    const projectKey = normalizeProjectPathKey(project.path)
    const owned: string[] = []
    for (const folder of all) {
      const folderKey = normalizeProjectPathKey(folder)
      if (folderKey === projectKey) {
        owned.push(folder)
        continue
      }
      const owner = ownerForPath(folder)
      if (owner) {
        if (normalizeProjectPathKey(owner.path) === projectKey) owned.push(folder)
      } else if (!byPrimary.has(projectKey)) {
        owned.push(folder)
      }
    }
    return owned.length === all.length ? all : owned
  }

  const sessionBelongsToProject = (
    session: SessionOwnershipCandidate,
    project: ProjectOwnershipCandidate,
  ): boolean => {
    if (session.scratch) return false
    const projectKey = normalizeProjectPathKey(project.path)
    const owner = ownerForSession(session)
    if (owner) return normalizeProjectPathKey(owner.path) === projectKey
    if (byPrimary.has(projectKey)) return false
    return (
      projectHasConfiguredFolder(project, session.projectPath) ||
      (session.projectOwner !== undefined &&
        normalizeProjectPathKey(session.projectOwner) === projectKey)
    )
  }

  const index: ProjectOwnershipIndex<P> = {
    byPrimary,
    byFolder,
    foldersByPrimary,
    ownerForPath,
    ownerForSession,
    ownedFoldersOf,
    pathBelongsToProject,
    sessionBelongsToProject,
  }
  ownershipIndexCache.set(
    projects,
    index as unknown as ProjectOwnershipIndex<ProjectOwnershipCandidate>,
  )
  return index
}

/**
 * Finds the canonical owning project for `folderPath`: `startedFrom` while it has the folder, else
 * the one whose primary path it is, else the first with it as an extra folder.
 */
export function findProjectForPath<P extends ProjectOwnershipCandidate>(
  projects: readonly P[],
  folderPath: string,
  startedFrom?: string,
): P | undefined {
  if (projects.length === 0) return undefined
  return getProjectOwnershipIndex(projects).ownerForPath(folderPath, startedFrom)
}

/** Finds the canonical owning project for a non-scratch session. */
export function findProjectForSession<P extends ProjectOwnershipCandidate>(
  projects: readonly P[],
  session: SessionOwnershipCandidate,
): P | undefined {
  if (projects.length === 0 || session.scratch) return undefined
  return getProjectOwnershipIndex(projects).ownerForSession(session)
}

/**
 * Returns the subset of `project`'s folders canonically owned by `project` when `allProjects` is
 * given (excluding extra folders claimed by another project's primary path or earlier owner).
 */
export function ownedProjectFolders(
  project: ProjectOwnershipCandidate,
  allProjects?: readonly ProjectOwnershipCandidate[],
): string[] {
  if (!allProjects || allProjects.length === 0) return projectFoldersList(project)
  return getProjectOwnershipIndex(allProjects).ownedFoldersOf(project)
}

/** Whether a non-scratch session belongs to `project`, as `findProjectForSession` finds it. */
export function sessionBelongsToProject(
  session: SessionOwnershipCandidate,
  project: ProjectOwnershipCandidate,
  allProjects?: readonly ProjectOwnershipCandidate[],
): boolean {
  if (session.scratch) return false
  if (allProjects && allProjects.length > 0) {
    return getProjectOwnershipIndex(allProjects).sessionBelongsToProject(session, project)
  }
  return (
    projectHasConfiguredFolder(project, session.projectPath) ||
    (session.projectOwner !== undefined && sameProjectPath(session.projectOwner, project.path))
  )
}

/** Whether a folder-bound item (such as a workflow task or new-session draft) belongs to `project`. */
export function pathBelongsToProject(
  itemPath: string,
  project: ProjectOwnershipCandidate,
  allProjects?: readonly ProjectOwnershipCandidate[],
): boolean {
  if (allProjects && allProjects.length > 0) {
    return getProjectOwnershipIndex(allProjects).pathBelongsToProject(itemPath, project)
  }
  return projectHasConfiguredFolder(project, itemPath)
}
