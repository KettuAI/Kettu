import { create } from 'zustand'
import type { ProjectWorktreeSettings } from '@shared/git'
import { host } from '@renderer/lib/host'
import { useProjectsStore } from '@renderer/stores/projects'
import {
  clearManualWhereForProject,
  keepTemplate,
  keepWorktreeSettings,
} from '@renderer/stores/worktree-choice'

export interface ShownWorktreeSettings {
  id: number
  path: string
  name: string
}

let nextId = 1

/** The project whose worktree settings are open; a menu opens them and closes before they show. */
export const useWorktreeSettings = create<{ shown: ShownWorktreeSettings | null }>(() => ({
  shown: null,
}))

export function openWorktreeSettings(project: {
  path: string
  name: string
}): ShownWorktreeSettings {
  const shown: ShownWorktreeSettings = { id: nextId++, path: project.path, name: project.name }
  useWorktreeSettings.setState({ shown })
  return shown
}

/**
 * Closes the worktree settings dialog. When `expectedId` is given, only closes if the currently
 * open dialog still has that opening id so a stale async completion cannot close a newer dialog.
 */
export function closeWorktreeSettings(expectedId?: number): boolean {
  const current = useWorktreeSettings.getState().shown
  if (!current) return false
  if (expectedId !== undefined && current.id !== expectedId) return false
  useWorktreeSettings.setState({ shown: null })
  return true
}

/**
 * Persists a project's worktree settings, refreshes client caches for that project, and closes
 * the dialog only when the same opening (`dialogId`) is still active.
 */
export async function saveWorktreeSettings(
  dialogId: number,
  projectPath: string,
  settings: ProjectWorktreeSettings,
): Promise<{ closed: boolean }> {
  await host('projects.setWorktreeSettings', { path: projectPath, settings })
  keepWorktreeSettings(projectPath, settings)
  keepTemplate(projectPath, settings.branchTemplate)
  const projectFolders = useProjectsStore
    .getState()
    .projects.find((item) => item.path === projectPath)?.folders
  for (const folder of projectFolders ?? []) {
    keepTemplate(folder, settings.branchTemplate)
  }
  clearManualWhereForProject(projectPath, projectFolders)
  return { closed: closeWorktreeSettings(dialogId) }
}
