import { create } from 'zustand'
import type { ProjectWorktreeSettings } from '@shared/git'
import { useProjectsStore } from '@renderer/stores/projects'
import { clearManualWhereForProject } from '@renderer/stores/worktree-choice'
import { changeWorktreeSettings } from '@renderer/stores/worktree-settings'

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
 * Saves the worktree settings the user changed, refreshes client caches for that project, and
 * closes the dialog only when the same opening (`dialogId`) is still active.
 */
export async function saveWorktreeSettings(
  dialogId: number,
  projectPath: string,
  changes: Partial<ProjectWorktreeSettings>,
): Promise<{ closed: boolean }> {
  if (Object.keys(changes).length > 0) await changeWorktreeSettings(projectPath, changes)
  const projectFolders = useProjectsStore
    .getState()
    .projects.find((item) => item.path === projectPath)?.folders
  clearManualWhereForProject(projectPath, projectFolders)
  return { closed: closeWorktreeSettings(dialogId) }
}

/** The settings of the dialog's form that differ from those it was opened with. */
export function changedWorktreeSettings(
  opened: ProjectWorktreeSettings,
  form: Partial<ProjectWorktreeSettings>,
): Partial<ProjectWorktreeSettings> {
  return Object.fromEntries(
    Object.entries(form).filter(
      ([key, value]) =>
        JSON.stringify(value) !== JSON.stringify(opened[key as keyof ProjectWorktreeSettings]),
    ),
  )
}
