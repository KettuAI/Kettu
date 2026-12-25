import { create } from 'zustand'

export type ProjectSettingsPage = 'general' | 'folders' | 'skills' | 'mcp' | 'worktrees'

export interface ShownProjectSettings {
  path: string
  page: ProjectSettingsPage
}

/** The project whose settings are open, and the page of them; a menu opens them and closes first. */
export const useProjectSettings = create<{ shown: ShownProjectSettings | null }>(() => ({
  shown: null,
}))

export function openProjectSettings(
  project: { path: string },
  page: ProjectSettingsPage = 'general',
): void {
  useProjectSettings.setState({ shown: { path: project.path, page } })
}

export function showProjectSettingsPage(page: ProjectSettingsPage): void {
  useProjectSettings.setState((s) => (s.shown ? { shown: { ...s.shown, page } } : s))
}

export function closeProjectSettings(): void {
  useProjectSettings.setState({ shown: null })
}
