// Shared per-project remembered commit action state and commit/amend message loaders.
// Subscribed to by the turn changes card, branch popover, Git pane commit box, and future surfaces.

import { create } from 'zustand'
import type { PartialFileCommit } from '@shared/diff-change'
import { isCommitAction, type CommitAction } from '@shared/git-commit'
import { errorCode, errorMessage, host } from '@renderer/lib/host'
import { readJson, writeJson } from '@renderer/lib/storage'
import { EMPTY_BOX, refreshGitProject, useGitStore, type CommitBox } from './git'
import { collectPartialFileCommits, reconcilePartialSelections } from './git-partial-selection'
import { normalizeRepoPathKey } from './project-repos'

const COMMIT_ACTION_STORAGE_KEY = 'git:commit-action:v1'
const MAX_SAVED_COMMIT_ACTIONS = 200

const commitBoxMessageSeq = new Map<string, number>()

function nextCommitBoxMessageSeq(projectPath: string): number {
  const next = (commitBoxMessageSeq.get(projectPath) ?? 0) + 1
  commitBoxMessageSeq.set(projectPath, next)
  return next
}

export function updateCommitBox(projectPath: string, change: Partial<CommitBox>): void {
  if ('message' in change) nextCommitBoxMessageSeq(projectPath)
  useGitStore.setState((s) => ({
    box: { ...s.box, [projectPath]: { ...(s.box[projectPath] ?? EMPTY_BOX), ...change } },
  }))
}

/** Clears stale draft or commit errors on a repository's commit box while keeping typed text. */
export function clearCommitBoxProblem(projectPath: string): void {
  useGitStore.setState((s) => {
    const current = s.box[projectPath]
    if (!current || current.problem === null) return s
    return { box: { ...s.box, [projectPath]: { ...current, problem: null } } }
  })
}

/** Records a manual commit message edit and clears any stale draft or commit error. */
export function editCommitBoxMessage(projectPath: string, message: string): void {
  // Typing with another action makes the text a new commit's own.
  const own = getCommitAction(projectPath) === 'amend' ? {} : { amendHead: null, aside: null }
  updateCommitBox(projectPath, { message, edited: message.trim() !== '', problem: null, ...own })
}

/** Takes Amend's unedited message out of the box and puts back what it was loaded over. */
export function leaveAmend(projectPath: string, change: Partial<CommitBox> = {}): void {
  const box = useGitStore.getState().box[projectPath]
  if (!box || box.amendHead === null) return
  const message = box.aside ?? ''
  const edited = message.trim() !== ''
  updateCommitBox(projectPath, { message, edited, amendHead: null, aside: null, ...change })
}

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
  const startMessageSeq = commitBoxMessageSeq.get(projectPath) ?? 0
  const startMessage = asked.message
  const startEdited = asked.edited
  const hasExplicitPartial = options?.partialFiles !== undefined
  updateCommitBox(projectPath, { drafted: true, writing: true, problem: null })
  try {
    const changes = await host('git.changes', { projectPath })
    const here = new Set(changes.map((file) => file.path))
    let paths = tickedPaths.filter((path) => here.has(path))
    if (paths.length === 0) {
      updateCommitBox(projectPath, { drafted: false, writing: false })
      return false
    }

    let partialFiles: PartialFileCommit[]
    if (hasExplicitPartial) {
      const keptSet = new Set(paths)
      partialFiles = options.partialFiles!.filter((entry) => keptSet.has(entry.path))
    } else {
      const reconciled = await reconcilePartialSelections(projectPath, changes, paths)
      if (reconciled.movedToLeftOut.length > 0) {
        const moved = new Set(reconciled.movedToLeftOut)
        paths = paths.filter((path) => !moved.has(path))
      }
      if (paths.length === 0) {
        updateCommitBox(projectPath, { drafted: false, writing: false })
        return false
      }
      partialFiles = collectPartialFileCommits(projectPath, paths)
    }

    let written: string
    try {
      written = await host('git.commitMessage', {
        projectPath,
        paths,
        ...(partialFiles.length > 0 ? { partialFiles } : {}),
      })
    } catch (failure) {
      if (errorCode(failure) !== 'conflict' || hasExplicitPartial || partialFiles.length === 0) {
        throw failure
      }
      const freshChanges = await host('git.changes', { projectPath })
      const freshHere = new Set(freshChanges.map((file) => file.path))
      const reconciled = await reconcilePartialSelections(projectPath, freshChanges, paths)
      const moved = new Set(reconciled.movedToLeftOut)
      const retryPaths = paths.filter((path) => freshHere.has(path) && !moved.has(path))
      if (retryPaths.length === 0) {
        updateCommitBox(projectPath, { drafted: false, writing: false })
        return false
      }
      if (reconciled.reconciledPaths.length === 0) throw failure
      const retryPartialFiles = collectPartialFileCommits(projectPath, retryPaths)
      written = await host('git.commitMessage', {
        projectPath,
        paths: retryPaths,
        ...(retryPartialFiles.length > 0 ? { partialFiles: retryPartialFiles } : {}),
      })
    }

    const latest = useGitStore.getState().box[projectPath] ?? EMPTY_BOX
    const changedDuringRequest =
      (commitBoxMessageSeq.get(projectPath) ?? 0) !== startMessageSeq ||
      latest.message !== startMessage ||
      (!startEdited && latest.edited)
    if (changedDuringRequest) {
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
      await reconcilePartialSelections(projectPath)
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
  const startMessageSeq = commitBoxMessageSeq.get(projectPath) ?? 0
  const startMessage = current.message
  const startEdited = current.edited
  updateCommitBox(projectPath, { writing: true, problem: null })
  try {
    const details = await host('git.commit', { projectPath, oid: headOid })
    const state = useGitStore.getState()
    const latestBox = state.box[projectPath] ?? EMPTY_BOX
    const latestHead = state.status[projectPath]?.head.oid
    const stillAmend = getCommitAction(projectPath) === 'amend'
    const changedDuringRequest =
      (commitBoxMessageSeq.get(projectPath) ?? 0) !== startMessageSeq ||
      latestBox.message !== startMessage ||
      (!startEdited && latestBox.edited)
    if (
      !stillAmend ||
      (latestHead !== undefined && latestHead !== headOid) ||
      (!options?.force && (latestBox.edited || changedDuringRequest))
    ) {
      updateCommitBox(projectPath, { writing: false })
      return false
    }
    const fullMessage = details.body ? `${details.subject}\n\n${details.body}` : details.subject
    updateCommitBox(projectPath, {
      message: fullMessage,
      edited: false,
      amendHead: headOid,
      ...(latestBox.amendHead === null && latestBox.message ? { aside: latestBox.message } : {}),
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
