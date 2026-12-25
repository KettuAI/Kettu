// Pure helpers for resolving available directories when creating a new terminal in a
// multi-folder or multi-repository project. Single-folder projects return an empty list so the
// terminal UI keeps zero visual or behavioral changes.

import type { Project } from '@shared/agent-host'
import type { ProjectRepositorySource } from '@shared/git'
import { hostPath } from '@renderer/lib/host-paths'
import {
  compactDisplayPath,
  findProjectForRepoPath,
  formatRepoLocation,
  isPathWithinRepo,
  normalizeRepoPathKey,
  repoPathBasename,
  sameRepoPath,
} from '@renderer/stores/project-repos'
import { carryActiveNewSessionDraftToProject } from '@renderer/features/session/new-session/draft-transfer'
import { isFolderMissing, projectFolders } from '@renderer/stores/projects'
import { createTerminal } from '@renderer/stores/terminals'
import {
  chooseNewSessionProject,
  newSessionPanel,
  panelSession,
  toggleTerminal,
} from '@renderer/stores/view'

export interface TerminalFolderOption {
  /** Absolute (or host-qualified) path of the target folder. */
  path: string
  /** Display name (folder basename). */
  name: string
  /** Relative subpath inside the project or compact external path; empty for the root itself. */
  hint: string
  source: ProjectRepositorySource
  /** True when this folder matches the current session's `cwd`. */
  isCurrent: boolean
  /** `projectPath` argument for `terminals.create`. */
  targetProjectPath: string
  /** The project it is a folder of. */
  projectOwner: string
  /** Optional relative `folder` argument for `terminals.create` when inside `currentCwd`. */
  relativeFolder?: string
}

function relativeSubpath(root: string, target: string): string | null {
  if (!isPathWithinRepo(target, root) || sameRepoPath(target, root)) return null
  const rawRoot = hostPath(root).replace(/\\/g, '/').replace(/\/+$/, '')
  const rawTarget = hostPath(target).replace(/\\/g, '/').replace(/\/+$/, '')
  const rel = rawTarget.slice(rawRoot.length).replace(/^\/+/, '')
  return rel || null
}

/**
 * Computes the list of folders a user can open a new terminal in for `projectPath`.
 * Returns `[]` for single-folder single-repo projects or linked worktree sessions outside the
 * project's known roots so the terminal UI stays completely unchanged.
 */
export function terminalFolderOptions(
  projectPath: string,
  projects: readonly Project[],
  projectOwner?: string,
): TerminalFolderOption[] {
  const project = findProjectForRepoPath(projects, projectPath, projectOwner)
  if (!project) return []

  // Linked worktree sessions live outside the project's registered folders and discovered repos:
  // keep them strictly single-root so terminals stay inside the worktree.
  const knownRoots = [
    ...projectFolders(project),
    ...(project.repositories?.map((repo) => repo.path) ?? []),
  ]
  if (!knownRoots.some((root) => isPathWithinRepo(projectPath, root))) {
    return []
  }

  const candidates: { path: string; name: string; source: ProjectRepositorySource }[] = []
  const seen = new Set<string>()
  const add = (folderPath: string, name: string, source: ProjectRepositorySource) => {
    const key = normalizeRepoPathKey(folderPath)
    if (seen.has(key)) return
    seen.add(key)
    candidates.push({ path: folderPath, name: name || repoPathBasename(folderPath), source })
  }

  if (!isFolderMissing(project, project.path)) {
    add(project.path, repoPathBasename(project.path), 'root')
  }
  for (const repo of project.repositories ?? []) {
    if (repo.source !== 'discovered' || repo.missing) continue
    add(repo.path, repo.name, 'discovered')
  }
  for (const folder of projectFolders(project)) {
    if (sameRepoPath(folder, project.path) || isFolderMissing(project, folder)) continue
    add(folder, repoPathBasename(folder), 'added')
  }

  if (candidates.length <= 1) return []

  return candidates.map((item) => {
    const isCurrent = sameRepoPath(item.path, projectPath)
    const location = formatRepoLocation(item.path, item.source, project.path)
    const hint = location.kind === 'root' ? compactDisplayPath(item.path) : location.text
    const insideCurrent = !isCurrent ? relativeSubpath(projectPath, item.path) : null
    return {
      path: item.path,
      name: item.name,
      hint,
      source: item.source,
      isCurrent,
      targetProjectPath: insideCurrent ? projectPath : item.path,
      projectOwner: project.path,
      ...(insideCurrent ? { relativeFolder: insideCurrent } : {}),
    }
  })
}

/** Splits options into "In this project" (root + discovered) and "Added folders". */
export function groupTerminalFolders(options: readonly TerminalFolderOption[]): {
  inProject: TerminalFolderOption[]
  added: TerminalFolderOption[]
} {
  return {
    inProject: options.filter((option) => option.source !== 'added'),
    added: options.filter((option) => option.source === 'added'),
  }
}

/** Opens a new terminal in `option`'s directory, keeping it inside the current session's panel. */
export function openTerminalForFolder(
  option: TerminalFolderOption,
  projectPath: string,
  panel: string,
): Promise<unknown> {
  const sessionId = panelSession(panel)
  if (!sessionId && option.targetProjectPath !== projectPath) {
    // New session panels are keyed by the selected source folder; switch target when picking an external folder.
    carryActiveNewSessionDraftToProject(option.targetProjectPath)
    chooseNewSessionProject(option.targetProjectPath, undefined, option.projectOwner)
    const nextPanel = newSessionPanel(option.targetProjectPath)
    toggleTerminal(nextPanel, true)
    return createTerminal(option.targetProjectPath, nextPanel)
  }
  toggleTerminal(panel, true)
  return createTerminal(
    option.targetProjectPath,
    panel,
    undefined,
    option.relativeFolder ? { folder: option.relativeFolder } : undefined,
  )
}
