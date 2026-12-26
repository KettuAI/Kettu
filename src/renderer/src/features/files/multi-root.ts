// Pure helpers for multi-root Files tree, cross-folder file filtering and content search,
// and multi-folder `@` file mentions. Single-folder projects resolve to a single root and keep
// zero behavioral or visual changes.

import type { Project, SessionSummary } from '@shared/agent-host'
import {
  mergeRootFileSearchResults,
  type FileSearch,
  type MergedRootFileSearch,
  type RootFileSearchMatch,
} from '@shared/files'
import { hostPath } from '@renderer/lib/host-paths'
import { findProjectForPath, isFolderMissing, projectFolders } from '@renderer/stores/projects'
import { repoPathBasename, sameRepoPath } from '@renderer/stores/project-repos'
import { rankPaths, type PathMatch } from './paths'

export interface WorkspaceRoot {
  /** Absolute (or host-qualified) path of the root folder. */
  path: string
  /** Display folder name (basename). */
  name: string
  /** Disambiguating parent segment when two roots share the same basename; null otherwise. */
  hint: string | null
  /** Short label combining `hint` and `name` when disambiguation is needed (e.g. `alpha/api`). */
  label: string
  /** True for the project's primary root folder. */
  isPrimary: boolean
}

function parentSegment(folderPath: string): string | null {
  const raw = hostPath(folderPath).replace(/[\\/]+$/, '')
  const slash = Math.max(raw.lastIndexOf('/'), raw.lastIndexOf('\\'))
  if (slash <= 0) return null
  const parent = raw.slice(0, slash)
  const parentSlash = Math.max(parent.lastIndexOf('/'), parent.lastIndexOf('\\'))
  const segment = parentSlash >= 0 ? parent.slice(parentSlash + 1) : parent
  return segment || null
}

/**
 * Resolves the active workspace roots for a Files panel or `@` mention list.
 * - Single-folder projects, unknown paths, or linked worktree sessions (whose `projectPath` is not
 *   one of the project's registered `folders`) return a single root `[projectPath]`.
 * - Multi-folder projects return the primary root plus every non-missing added folder, with
 *   disambiguating parent hints when two folders share the same basename.
 * `projectOwner` is the project the session was started from, when others may have the folder too.
 */
export function resolveWorkspaceRoots(
  projectPath: string,
  projects: readonly Project[],
  projectOwner?: string,
): WorkspaceRoot[] {
  const owner = findProjectForPath(projects, projectPath, projectOwner)
  const fallbackName = repoPathBasename(projectPath)
  const single: WorkspaceRoot[] = [
    { path: projectPath, name: fallbackName, hint: null, label: fallbackName, isPrimary: true },
  ]
  if (!owner) return single
  const available = projectFolders(owner).filter((folder) => !isFolderMissing(owner, folder))
  if (available.length <= 1) return single

  const counts = new Map<string, number>()
  for (const folder of available) {
    const key = repoPathBasename(folder).toLowerCase()
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }

  return available.map((folder) => {
    const name = repoPathBasename(folder)
    const duplicate = (counts.get(name.toLowerCase()) ?? 0) > 1
    const hint = duplicate ? parentSegment(folder) : null
    return {
      path: folder,
      name,
      hint,
      label: hint ? `${hint}/${name}` : name,
      isPrimary: sameRepoPath(folder, owner.path),
    }
  })
}

/**
 * Resolves all active workspace root paths for a session (primary working folder first), combining
 * registered project folders with the session's own directory/worktree snapshot so remote and
 * multi-repo worktree sessions resolve file links even before `projects.list` hydrates.
 */
export function sessionWorkspaceRoots(
  primary: string,
  summary: Pick<SessionSummary, 'folders' | 'worktree' | 'projectOwner'>,
  projects: readonly Project[],
): string[] {
  const roots: string[] = primary ? [primary] : []
  const seen = new Set(roots)
  const add = (candidate: string | null | undefined): void => {
    if (!candidate || seen.has(candidate)) return
    seen.add(candidate)
    roots.push(candidate)
  }
  if (primary) {
    for (const root of resolveWorkspaceRoots(primary, projects, summary.projectOwner)) {
      add(root.path)
    }
  }
  if (summary.worktree) {
    add(summary.worktree.path)
    for (const repo of summary.worktree.repositories ?? []) add(repo.path)
  } else {
    for (const folder of summary.folders ?? []) add(folder)
  }
  return roots
}

/** Encodes a file tab id for a file living under a secondary workspace root. */
export function rootFileTabId(projectPath: string, rootPath: string, relativePath: string): string {
  return sameRepoPath(projectPath, rootPath) ? relativePath : `${rootPath}\0${relativePath}`
}

/** Extracts `{ root, path }` from an encoded or plain file tab id. */
export function parseRootFileTabId(
  projectPath: string,
  tabId: string,
): { root: string; path: string; isExternal: boolean } {
  const sep = tabId.indexOf('\0')
  if (sep <= 0 || sep === tabId.length - 1 || tabId.indexOf('\0', sep + 1) >= 0) {
    return { root: projectPath, path: tabId, isExternal: false }
  }
  const root = tabId.slice(0, sep)
  const path = tabId.slice(sep + 1)
  return { root, path, isExternal: !sameRepoPath(root, projectPath) }
}

/**
 * User-visible path for a workspace file: plain `relativePath` for the primary project root,
 * or `<folderName>/<relativePath>` when the file lives under an attached workspace root.
 * Never leaks internal NUL tab separators.
 */
export function rootFileDisplayPath(
  rootPath: string | undefined,
  relativePath: string,
  projectPath?: string,
): string {
  const sep = relativePath.indexOf('\0')
  if (sep > 0 && sep < relativePath.length - 1 && relativePath.indexOf('\0', sep + 1) < 0) {
    const encodedRoot = relativePath.slice(0, sep)
    const encodedPath = relativePath.slice(sep + 1)
    return rootFileDisplayPath(rootPath ?? encodedRoot, encodedPath, projectPath)
  }
  if (!rootPath || (projectPath && sameRepoPath(rootPath, projectPath))) {
    return relativePath
  }
  const folder = repoPathBasename(rootPath).replace(/[\\/]+$/, '')
  return folder ? `${folder}/${relativePath}` : relativePath
}

export interface ResolvedRootFileRef {
  /** Primary workspace project path owning the panel. */
  projectPath: string
  /** Attached workspace root folder when outside `projectPath`; undefined for primary-root files. */
  root: string | undefined
  /** Path relative to `root ?? projectPath` (never a NUL-encoded tab id when valid). */
  path: string
  /** Internal Files workspace tab id (`path` for primary root, `root\0path` for attached root). */
  tabId: string
  /** User-visible path (`folder/path` for attached root, `path` for primary root). */
  displayPath: string
}

/**
 * Resolves a file reference that may carry an explicit `root` or a NUL-encoded multi-root tab id
 * into its clean attached root, relative path, canonical tab id, and display path.
 */
export function resolveRootFileRef(
  projectPath: string,
  path: string,
  root?: string,
): ResolvedRootFileRef {
  const parsed = parseRootFileTabId(projectPath, path)
  const decoded = parsed.path !== path ? parsed : null
  const candidateRoot = root ?? decoded?.root
  const cleanPath = decoded ? decoded.path : path
  const externalRoot =
    candidateRoot && !sameRepoPath(candidateRoot, projectPath) ? candidateRoot : undefined
  const tabId = externalRoot ? rootFileTabId(projectPath, externalRoot, cleanPath) : cleanPath
  const displayPath = rootFileDisplayPath(externalRoot, cleanPath, projectPath)
  return {
    projectPath,
    root: externalRoot,
    path: cleanPath,
    tabId,
    displayPath,
  }
}

export interface MultiRootPathMatch extends PathMatch {
  root: WorkspaceRoot
}

/**
 * Ranks file paths across multiple workspace roots using the single-root matcher, returning the
 * top `limit` matches globally sorted by score (then root label and path) and the combined total.
 */
export function rankMultiRootPaths(
  query: string,
  sources: readonly { root: WorkspaceRoot; paths: readonly string[] }[],
  limit: number,
): { matches: MultiRootPathMatch[]; total: number } {
  if (limit <= 0) return { matches: [], total: 0 }
  let total = 0
  const merged: MultiRootPathMatch[] = []
  for (const source of sources) {
    if (source.paths.length === 0) continue
    const ranked = rankPaths(query, source.paths, limit)
    total += ranked.total
    for (const match of ranked.matches) {
      merged.push({ ...match, root: source.root })
    }
  }
  merged.sort(
    (a, b) =>
      b.score - a.score ||
      (a.root.isPrimary === b.root.isPrimary ? 0 : a.root.isPrimary ? -1 : 1) ||
      a.path.localeCompare(b.path) ||
      a.root.label.localeCompare(b.root.label),
  )
  return { matches: merged.slice(0, limit), total }
}

export type MultiRootSearchMatch = RootFileSearchMatch<WorkspaceRoot>

export type MergedFileSearch = MergedRootFileSearch<WorkspaceRoot>

/** Merges content search results returned from parallel `files.search` calls across workspace roots. */
export function mergeFileSearchResults(
  results: readonly { root: WorkspaceRoot; result: FileSearch }[],
): MergedFileSearch {
  return mergeRootFileSearchResults(results)
}
