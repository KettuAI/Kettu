import type { Project, ProjectRepository, SuggestedFolder } from '@shared/agent-host'
import { hostOfPath, hostPath, onHost } from '@renderer/lib/host-paths'
import { isPathWithinRepo, sameRepoPath } from '@renderer/stores/project-repos'
import { projectFolders, type ProjectUpdatePatch } from '@renderer/stores/projects'

export type FolderValidationError =
  | { kind: 'empty' }
  | { kind: 'notAbsolute' }
  | { kind: 'duplicate' }
  | { kind: 'otherProject'; name: string }

/** Normalizes trailing separators so `/a/b/` and `/a/b` compare as the same folder. */
export function normalizeFolderInput(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed === '/' || /^[A-Za-z]:[\\/]?$/.test(trimmed)) return trimmed
  return trimmed.replace(/[\\/]+$/, '')
}

/** Whether a path is absolute on POSIX (`/foo`) or Windows (`C:\foo`, `\\host\share`). */
export function isAbsoluteFolderPath(value: string): boolean {
  return value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value) || /^[\\/]{2}[^\\/]/.test(value)
}

function compareKey(value: string): string {
  const normalized = normalizeFolderInput(value)
  // Windows drive/UNC paths compare case-insensitively.
  if (/^[A-Za-z]:[\\/]/.test(normalized) || /^[\\/]{2}/.test(normalized)) {
    return normalized.replace(/\//g, '\\').toLowerCase()
  }
  return normalized
}

/**
 * Normalizes a relative path stored in `ignoreRepositories`: `/` separators, no leading `./`
 * or trailing `/`, and null for empty, absolute, or escaping paths.
 */
export function normalizeRelativeRepoPath(value: string): string | null {
  if (value.includes('\0')) return null
  const slashed = value.replace(/\\/g, '/')
  if (slashed.startsWith('/') || /^[A-Za-z]:/.test(slashed)) return null
  const segments = slashed.split('/').filter((segment) => segment !== '' && segment !== '.')
  if (segments.length === 0 || segments.includes('..')) return null
  return segments.join('/')
}

/** Computes the `/`-separated path of a discovered repository relative to `projectPath`. */
export function relativeRepoPath(projectPath: string, repoPath: string): string | null {
  if (!isPathWithinRepo(repoPath, projectPath) || sameRepoPath(repoPath, projectPath)) return null
  const rawProject = hostPath(projectPath).replace(/\\/g, '/').replace(/\/+$/, '')
  const rawRepo = hostPath(repoPath).replace(/\\/g, '/').replace(/\/+$/, '')
  const relative = rawRepo.slice(rawProject.length).replace(/^\/+/, '')
  return normalizeRelativeRepoPath(relative)
}

function ignoreCompareKey(relativePath: string, projectPath: string): string {
  const rawProject = hostPath(projectPath)
  const windows = rawProject.includes('\\') || /^[A-Za-z]:\//.test(rawProject)
  return windows ? relativePath.toLowerCase() : relativePath
}

/** Adds `relativePath` to `ignored`, normalizing and deduplicating while keeping existing order. */
export function ignoreRepositoryPath(
  ignored: readonly string[],
  relativePath: string,
  projectPath: string,
): string[] {
  const normalized = normalizeRelativeRepoPath(relativePath)
  if (!normalized) return [...ignored]
  const key = ignoreCompareKey(normalized, projectPath)
  if (ignored.some((entry) => ignoreCompareKey(entry, projectPath) === key)) {
    return [...ignored]
  }
  return [...ignored, normalized]
}

/** Removes `relativePath` from `ignored` so the repository is rediscovered on save. */
export function restoreRepositoryPath(
  ignored: readonly string[],
  relativePath: string,
  projectPath: string,
): string[] {
  const normalized = normalizeRelativeRepoPath(relativePath)
  if (!normalized) return [...ignored]
  const key = ignoreCompareKey(normalized, projectPath)
  return ignored.filter((entry) => ignoreCompareKey(entry, projectPath) !== key)
}

export interface DiscoveredRepoItem {
  repo: ProjectRepository
  relativePath: string
}

/**
 * Discovered child repositories that are not currently queued for exclusion in `ignored`.
 * Keeps the dialog responsive immediately when the user clicks Ignore or Restore before saving.
 */
export function visibleDiscoveredRepositories(
  project: Pick<Project, 'path' | 'repositories'>,
  ignored: readonly string[],
): DiscoveredRepoItem[] {
  if (!project.repositories) return []
  const excluded = new Set(ignored.map((entry) => ignoreCompareKey(entry, project.path)))
  const items: DiscoveredRepoItem[] = []
  for (const repo of project.repositories) {
    if (repo.source !== 'discovered') continue
    const rel = relativeRepoPath(project.path, repo.path)
    if (!rel) continue
    if (excluded.has(ignoreCompareKey(rel, project.path))) continue
    items.push({ repo, relativePath: rel })
  }
  return items
}

/**
 * Suggested external folders from `.code-workspace` files that are not yet in `currentFolders`
 * and do not already belong to another registered project.
 */
export function availableSuggestedFolders(
  project: Pick<Project, 'path' | 'suggestedFolders'>,
  currentFolders: readonly string[],
  allProjects: readonly Project[],
): SuggestedFolder[] {
  if (!project.suggestedFolders?.length) return []
  const hostId = hostOfPath(project.path)
  const currentKeys = new Set(currentFolders.map((folder) => compareKey(hostPath(folder))))
  const otherKeys = new Set<string>()
  for (const other of allProjects) {
    if (other.path === project.path || hostOfPath(other.path) !== hostId) continue
    for (const folder of projectFolders(other)) {
      otherKeys.add(compareKey(hostPath(folder)))
    }
  }
  const seen = new Set<string>()
  return project.suggestedFolders.filter((item) => {
    const key = compareKey(hostPath(item.path))
    if (currentKeys.has(key) || otherKeys.has(key) || seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/**
 * Validates a candidate source folder being added to `project` in the Edit project dialog.
 * Returns the window-qualified folder path when valid, or a typed validation error.
 */
export function validateAdditionalFolder(
  rawInput: string,
  project: Pick<Project, 'path'>,
  currentFolders: readonly string[],
  allProjects: readonly Project[],
): { ok: true; path: string } | { ok: false; error: FolderValidationError } {
  const normalized = normalizeFolderInput(rawInput)
  if (!normalized) return { ok: false, error: { kind: 'empty' } }
  const hostId = hostOfPath(project.path)
  const rawHostPath = hostOfPath(normalized) === hostId ? hostPath(normalized) : normalized
  if (!isAbsoluteFolderPath(rawHostPath)) {
    return { ok: false, error: { kind: 'notAbsolute' } }
  }
  const qualified = hostId === null ? rawHostPath : onHost(hostId, rawHostPath)
  const targetKey = compareKey(rawHostPath)
  if (currentFolders.some((existing) => compareKey(hostPath(existing)) === targetKey)) {
    return { ok: false, error: { kind: 'duplicate' } }
  }
  for (const other of allProjects) {
    if (other.path === project.path || hostOfPath(other.path) !== hostId) continue
    if (projectFolders(other).some((folder) => compareKey(hostPath(folder)) === targetKey)) {
      return { ok: false, error: { kind: 'otherProject', name: other.name } }
    }
  }
  return { ok: true, path: qualified }
}

/** Removes a secondary folder from `folders`, refusing to remove the primary folder or last entry. */
export function removeSecondaryFolder(
  folders: readonly string[],
  primaryPath: string,
  target: string,
): string[] {
  if (folders.length <= 1 || target === primaryPath) return [...folders]
  return folders.filter((folder) => folder !== target)
}

/**
 * Builds the `projects.update` patch from the Edit project dialog draft state: only what differs
 * from the project it was opened with, so what another window saved meanwhile stays.
 */
export function buildProjectUpdatePatch(
  opened: Project,
  draft: {
    name: string
    folders: readonly string[]
    icon: Project['icon'] | null
    ignoreRepositories: readonly string[]
  },
): ProjectUpdatePatch {
  const name = draft.name.trim()
  const icon = draft.icon ?? null
  const differs = (now: unknown, before: unknown) => JSON.stringify(now) !== JSON.stringify(before)
  return {
    ...(name !== opened.name ? { name: name === '' ? null : name } : {}),
    ...(differs(draft.folders, projectFolders(opened)) ? { folders: [...draft.folders] } : {}),
    ...(differs(icon, opened.icon ?? null) ? { icon } : {}),
    ...(differs(draft.ignoreRepositories, opened.ignoreRepositories ?? [])
      ? { ignoreRepositories: [...draft.ignoreRepositories] }
      : {}),
  }
}
