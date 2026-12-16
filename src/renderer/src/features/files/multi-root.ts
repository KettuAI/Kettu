// Pure helpers for multi-root Files tree, cross-folder file filtering and content search,
// and multi-folder `@` file mentions. Single-folder projects resolve to a single root and keep
// zero behavioral or visual changes.

import type { Project, SessionSummary } from '@shared/agent-host'
import type { FileMatch, FileSearch } from '@shared/files'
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
 */
export function resolveWorkspaceRoots(
  projectPath: string,
  projects: readonly Project[],
): WorkspaceRoot[] {
  const owner = findProjectForPath(projects, projectPath)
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
  summary: Pick<SessionSummary, 'folders' | 'worktree'>,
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
    for (const root of resolveWorkspaceRoots(primary, projects)) add(root.path)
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
  if (sep <= 0) return { root: projectPath, path: tabId, isExternal: false }
  const root = tabId.slice(0, sep)
  const path = tabId.slice(sep + 1)
  return { root, path, isExternal: !sameRepoPath(root, projectPath) }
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

export interface MultiRootSearchMatch extends FileMatch {
  root: WorkspaceRoot
}

export interface MergedFileSearch {
  matches: MultiRootSearchMatch[]
  truncated: boolean
}

/** Merges content search results returned from parallel `files.search` calls across workspace roots. */
export function mergeFileSearchResults(
  results: readonly { root: WorkspaceRoot; result: FileSearch }[],
): MergedFileSearch {
  const matches: MultiRootSearchMatch[] = []
  let truncated = false
  for (const entry of results) {
    if (entry.result.truncated) truncated = true
    for (const match of entry.result.matches) {
      matches.push({ ...match, root: entry.root })
    }
  }
  return { matches, truncated }
}
