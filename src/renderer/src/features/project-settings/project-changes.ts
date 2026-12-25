// Changes of a project's settings, each applied at once. Those of one project run one after another
// and start from what the project has by then, so none undoes the one before it or what another
// window saved meanwhile.

import type { Project } from '@shared/agent-host'
import type { ProjectWorktreeSettings } from '@shared/git'
import { carryActiveNewSessionDraftToProject } from '@renderer/features/session/new-session/draft-transfer'
import { loadProjectRepositories } from '@renderer/stores/git'
import { needsRepositorySummaries } from '@renderer/stores/project-repos'
import {
  projectFolders,
  useProjectsStore,
  type ProjectUpdatePatch,
} from '@renderer/stores/projects'
import { chooseNewSessionProject, useViewStore } from '@renderer/stores/view'
import { clearManualWhereForProject } from '@renderer/stores/worktree-choice'
import { changeWorktreeSettings } from '@renderer/stores/worktree-settings'

/** Each project's last change still under way; it never rejects. */
const turns = new Map<string, Promise<void>>()

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)

function liveProject(path: string): Project | undefined {
  return useProjectsStore.getState().projects.find((project) => project.path === path)
}

/** Sends what `change` makes of the project once those asked for before it are done. */
function changeProject(
  path: string,
  change: (project: Project) => ProjectUpdatePatch | null,
): Promise<void> {
  const result = (turns.get(path) ?? Promise.resolve()).then(async () => {
    const before = liveProject(path)
    const patch = before && change(before)
    if (!patch) return
    const updated = await useProjectsStore.getState().update(path, patch)
    if (needsRepositorySummaries(updated)) {
      void loadProjectRepositories(updated.path, { force: true }).catch(() => {})
    }
    leaveRemovedFolder(before, updated)
  })
  const settled = result.then(
    () => {},
    () => {},
  )
  turns.set(path, settled)
  void settled.then(() => {
    if (turns.get(path) === settled) turns.delete(path)
  })
  return result
}

/** New session pointed at a folder that was just taken off goes on in the project's own. */
function leaveRemovedFolder(before: Project, updated: Project): void {
  const selected = useViewStore.getState().projectPath
  if (!selected) return
  if (projectFolders(updated).includes(selected)) return
  if (!projectFolders(before).includes(selected)) return
  carryActiveNewSessionDraftToProject(updated.path)
  chooseNewSessionProject(updated.path)
}

/** An empty name gives the project its folder's. */
export function renameProject(path: string, name: string): Promise<void> {
  const next = name.trim()
  return changeProject(path, (project) =>
    next === project.name ? null : { name: next === '' ? null : next },
  )
}

export function changeProjectIcon(path: string, icon: Project['icon'] | null): Promise<void> {
  return changeProject(path, (project) =>
    same(icon ?? null, project.icon ?? null) ? null : { icon: icon ?? null },
  )
}

export function changeProjectFolders(
  path: string,
  edit: (folders: readonly string[]) => string[],
): Promise<void> {
  return changeProject(path, (project) => {
    const before = projectFolders(project)
    const folders = edit(before)
    return same(folders, before) ? null : { folders }
  })
}

export function changeIgnoredRepositories(
  path: string,
  edit: (ignored: readonly string[]) => string[],
): Promise<void> {
  return changeProject(path, (project) => {
    const before = project.ignoreRepositories ?? []
    const ignoreRepositories = edit(before)
    return same(ignoreRepositories, before) ? null : { ignoreRepositories }
  })
}

/** Saves worktree settings; New session takes a new default at once, over an earlier choice. */
export async function changeProjectWorktrees(
  path: string,
  changes: Partial<ProjectWorktreeSettings>,
): Promise<void> {
  await changeWorktreeSettings(path, changes)
  if (changes.defaultWorkspace !== undefined) {
    clearManualWhereForProject(path, liveProject(path)?.folders)
  }
}
