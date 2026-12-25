// Shared per-project remembered commit action state and commit/amend message loaders.
// Subscribed to by the turn changes card, branch popover, Git pane commit box, and future surfaces.

import { create } from 'zustand'
import type { PartialFileCommit } from '@shared/diff-change'
import { isCommitAction, type CommitAction } from '@shared/git-commit'
import { errorCode, errorMessage, host } from '@renderer/lib/host'
import { readJson, writeJson } from '@renderer/lib/storage'
import { EMPTY_BOX, refreshGitProject, updateCommitBox, useGitStore } from './git'
import { normalizeRepoPathKey } from './project-repos'

const COMMIT_ACTION_STORAGE_KEY = 'git:commit-action:v1'
const MAX_SAVED_COMMIT_ACTIONS = 200

function loadSavedCommitActions(): Record<string, CommitAction> {
  const raw = readJson<Record<string, unknown> | null>(COMMIT_ACTION_STORAGE_KEY, null)
  if (!raw || typeof raw !== 'object') return {}
  const loaded: Record<string, CommitAction> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (isCommitAction(value)) loaded[key] = value
  }
  return loaded
}

function saveCommitActions(actions: Record<string, CommitAction>): void {
  const entries = Object.entries(actions)
  const bounded =
    entries.length > MAX_SAVED_COMMIT_ACTIONS
      ? Object.fromEntries(entries.slice(entries.length - MAX_SAVED_COMMIT_ACTIONS))
      : actions
  writeJson(COMMIT_ACTION_STORAGE_KEY, bounded)
}

interface CommitActionStore {
  byProject: Record<string, CommitAction>
}

export const useCommitActionStore = create<CommitActionStore>()(() => ({
  byProject: loadSavedCommitActions(),
}))

/** Reads the remembered commit action for `projectPath`, defaulting to `'commit'`. */
export function getCommitAction(projectPath: string): CommitAction {
  return useCommitActionStore.getState().byProject[normalizeRepoPathKey(projectPath)] ?? 'commit'
}

/** Subscribes to the remembered commit action for `projectPath`. */
export function useCommitAction(projectPath: string): CommitAction {
  const key = normalizeRepoPathKey(projectPath)
  return useCommitActionStore((s) => s.byProject[key] ?? 'commit')
}

/** Remembers the chosen commit action for `projectPath`, synced across all surfaces and persisted. */
export function setCommitAction(projectPath: string, action: CommitAction): void {
  const key = normalizeRepoPathKey(projectPath)
  useCommitActionStore.setState((s) => {
    if (s.byProject[key] === action) return s
    const next = { ...s.byProject }
    delete next[key]
    next[key] = action
    saveCommitActions(next)
    return { byProject: next }
  })
}

/**
 * Generates a commit message for the selected changed files. When `quiet` is true (auto-drafting
 * after opening from the changes card or branch popover), failures are suppressed silently so an
 * unconfigured lightweight model does not flash an error under the input.
 */
export async function generateCommitMessage(
  projectPath: string,
  tickedPaths: readonly string[],
  options?: {
    isVisible?: () => boolean
    quiet?: boolean
    partialFiles?: readonly PartialFileCommit[]
    onConflict?: () => void
  },
): Promise<boolean> {
  const asked = useGitStore.getState().box[projectPath] ?? EMPTY_BOX
  if (asked.writing || tickedPaths.length === 0) return false
  updateCommitBox(projectPath, { drafted: true, writing: true, problem: null })
  try {
    const here = new Set((await host('git.changes', { projectPath })).map((file) => file.path))
    const paths = tickedPaths.filter((path) => here.has(path))
    if (paths.length === 0) {
      updateCommitBox(projectPath, { drafted: false, writing: false })
      return false
    }
    const keptSet = new Set(paths)
    const partialFiles = options?.partialFiles?.filter((entry) => keptSet.has(entry.path))
    const written = await host('git.commitMessage', {
      projectPath,
      paths,
      ...(partialFiles && partialFiles.length > 0 ? { partialFiles } : {}),
    })
    const latest = useGitStore.getState().box[projectPath] ?? EMPTY_BOX
    if (latest.edited) {
      updateCommitBox(projectPath, { writing: false })
      return false
    }
    updateCommitBox(projectPath, {
      message: written,
      edited: false,
      amendHead: null,
      writing: false,
      problem: null,
    })
    return true
  } catch (failure) {
    if (errorCode(failure) === 'conflict') {
      options?.onConflict?.()
      refreshGitProject(projectPath)
    }
    const visible = options?.isVisible ? options.isVisible() : true
    updateCommitBox(projectPath, {
      writing: false,
      problem: visible && !options?.quiet ? errorMessage(failure) : null,
    })
    return false
  }
}

/**
 * Loads HEAD's commit message into the commit box for amending. Discards late responses if the
 * user edited the box, HEAD moved, or the remembered action switched away from `amend`.
 */
export async function loadAmendMessage(
  projectPath: string,
  headOid: string,
  options?: { force?: boolean; isVisible?: () => boolean; quiet?: boolean },
): Promise<boolean> {
  const current = useGitStore.getState().box[projectPath] ?? EMPTY_BOX
  if (!options?.force) {
    if (current.edited) return false
    if (current.amendHead === headOid && current.message.trim() !== '') return false
  }
  updateCommitBox(projectPath, { writing: true, problem: null })
  try {
    const details = await host('git.commit', { projectPath, oid: headOid })
    const state = useGitStore.getState()
    const latestBox = state.box[projectPath] ?? EMPTY_BOX
    const latestHead = state.status[projectPath]?.head.oid
    const stillAmend = getCommitAction(projectPath) === 'amend'
    if (
      !stillAmend ||
      (latestHead !== undefined && latestHead !== headOid) ||
      (!options?.force && latestBox.edited)
    ) {
      updateCommitBox(projectPath, { writing: false })
      return false
    }
    const fullMessage = details.body ? `${details.subject}\n\n${details.body}` : details.subject
    updateCommitBox(projectPath, {
      message: fullMessage,
      edited: false,
      amendHead: headOid,
      writing: false,
      problem: null,
    })
    return true
  } catch (failure) {
    const visible = options?.isVisible ? options.isVisible() : true
    updateCommitBox(projectPath, {
      writing: false,
      problem: visible && !options?.quiet ? errorMessage(failure) : null,
    })
    return false
  }
}
