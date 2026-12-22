import type { ProjectWorktreeSettings } from '@shared/git'
import { errorCode, host } from '@renderer/lib/host'
import { useProjectsStore } from './projects'
import {
  editTemplate,
  keepTemplate,
  keepWorktreeSettings,
  shownTemplate,
  useWorktreeChoice,
} from './worktree-choice'

// Reads and saves of a project's worktree settings. Saves of one project run one after another,
// so what the host confirmed last is always what it has.

/** Each project's last save still under way; it never rejects. */
const saves = new Map<string, Promise<void>>()
/** How many saves of each project its host confirmed. */
const confirmed = new Map<string, number>()
/** Each project's latest branch template save. */
const templateSaves = new Map<string, number>()

function inTurn<T>(settingsPath: string, run: () => Promise<T>): Promise<T> {
  const result = (saves.get(settingsPath) ?? Promise.resolve()).then(run)
  const forget = () => {
    if (saves.get(settingsPath) === settled) saves.delete(settingsPath)
  }
  const settled: Promise<void> = result.then(forget, forget)
  saves.set(settingsPath, settled)
  return result
}

/** Waits until no save of the project's worktree settings is under way, however they end. */
export async function worktreeSettingsSettled(settingsPath: string): Promise<void> {
  for (let save = saves.get(settingsPath); save; save = saves.get(settingsPath)) await save
}

/** The project's settings on its host, or what a save confirmed while they were read. */
export async function readWorktreeSettings(settingsPath: string): Promise<ProjectWorktreeSettings> {
  const before = confirmed.get(settingsPath)
  const newer = () =>
    confirmed.get(settingsPath) === before
      ? undefined
      : useWorktreeChoice.getState().settings[settingsPath]
  try {
    const settings = await host('projects.worktreeSettings', { path: settingsPath })
    return newer() ?? settings
  } catch (error) {
    const settings = newer()
    if (settings) return settings
    throw error
  }
}

async function sendChanges(
  path: string,
  changes: Partial<ProjectWorktreeSettings>,
): Promise<ProjectWorktreeSettings> {
  try {
    return await host('projects.updateWorktreeSettings', { path, changes })
  } catch (error) {
    if (errorCode(error) !== 'unknown_method') throw error
  }
  // An older host takes only the whole settings, so they are read again right before the save.
  const next = { ...(await host('projects.worktreeSettings', { path })), ...changes }
  const settings = { ...next }
  // Left out, the host keeps its own answer on what Bots may do.
  if (changes.botsOnCurrentBranch === undefined) delete settings.botsOnCurrentBranch
  await host('projects.setWorktreeSettings', { path, settings })
  return next
}

/** Every folder whose template the project's settings hold. */
function templatePaths(settingsPath: string, projectPath: string): string[] {
  const folders = useProjectsStore
    .getState()
    .projects.find((item) => item.path === settingsPath)?.folders
  return [...new Set([settingsPath, projectPath, ...(folders ?? [])])]
}

/** Saves only the settings given and keeps what the host has then. */
export function changeWorktreeSettings(
  settingsPath: string,
  changes: Partial<ProjectWorktreeSettings>,
  projectPath = settingsPath,
): Promise<void> {
  return inTurn(settingsPath, async () => {
    const settings = await sendChanges(settingsPath, changes)
    confirmed.set(settingsPath, (confirmed.get(settingsPath) ?? 0) + 1)
    keepWorktreeSettings(settingsPath, settings)
    for (const path of templatePaths(settingsPath, projectPath)) {
      keepTemplate(path, settings.branchTemplate)
    }
  })
}

export type TemplateSaveResult =
  | { kind: 'saved' }
  | { kind: 'failed'; error: unknown }
  /** It failed, but a newer edit has taken its place. */
  | { kind: 'stale' }

/**
 * Saves a project's branch template, shown as the edit until it settles. `isEditing` tells whether
 * the user has since written something not yet submitted.
 */
export async function saveBranchTemplate(input: {
  settingsPath: string
  projectPath: string
  template: string
  isEditing: () => boolean
}): Promise<TemplateSaveResult> {
  const { settingsPath, projectPath, template, isEditing } = input
  if (shownTemplate(useWorktreeChoice.getState(), projectPath) === template) {
    return { kind: 'saved' }
  }
  const save = (templateSaves.get(settingsPath) ?? 0) + 1
  templateSaves.set(settingsPath, save)
  const isLatest = () => templateSaves.get(settingsPath) === save
  const paths = templatePaths(settingsPath, projectPath)
  editTemplate(paths, template)
  try {
    await changeWorktreeSettings(settingsPath, { branchTemplate: template }, projectPath)
    return { kind: 'saved' }
  } catch (error) {
    return isLatest() && !isEditing() ? { kind: 'failed', error } : { kind: 'stale' }
  } finally {
    if (isLatest()) editTemplate(paths, null)
  }
}
