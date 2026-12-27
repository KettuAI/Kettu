// Moves work from the default branch onto a pushed branch of its own: creates the branch, commits
// what is ticked under Changes and pushes. Tried again, it goes on with the steps that are left.

import {
  defaultBranchPendingWork,
  isSameRepoDefaultBranch,
  type ChangedFile,
  type DefaultBranchPrStep,
  type GitStatus,
} from '@shared/git'
import { errorMessage, host } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import { refreshFiles } from '@renderer/stores/files'
import { refreshGitProject, runGitOperation, setLeftOut, useGitStore } from '@renderer/stores/git'
import {
  clearPartialForFiles,
  collectPartialFileCommits,
  reconcilePartialSelections,
} from '@renderer/stores/git-partial-selection'
import { pushRequest } from '../sync'
import {
  afterCommit,
  checkCommit,
  checkSelection,
  type CommitCheck,
  type CommitSelection,
} from './commit-selection'

/** What the first try took on, which every later one keeps to. */
export interface PrGuideProgress {
  /** Null until a try passed its check of the files; nothing was written before. */
  selection: CommitSelection | null
  done: readonly DefaultBranchPrStep[]
}

export const NO_PROGRESS: PrGuideProgress = { selection: null, done: [] }

const NOTHING_TICKED: CommitSelection = { ticked: [], leftOut: [] }

export type PrGuideResult =
  | { kind: 'done'; status: GitStatus }
  | { kind: 'failed'; step: DefaultBranchPrStep; error: string }
  /** The form was closed meanwhile, so no further step ran. */
  | { kind: 'stopped' }

/** Whether a commit is still to be made: once it is, files changed since stay out of the branch. */
export function guideCommits(status: GitStatus, { selection, done }: PrGuideProgress): boolean {
  return (
    !done.includes('commit') &&
    selection?.ticked.length !== 0 &&
    defaultBranchPendingWork(status).committableCount > 0
  )
}

/** Why the files as they are now cannot be committed as chosen. */
export function refusalOf(check: Exclude<CommitCheck, { kind: 'ok' }>): string {
  return check.kind === 'split'
    ? i18n.t('git:pane.box.splitPath', { path: check.path })
    : i18n.t('git:pane.box.filesChanged')
}

export async function runPrGuide({
  status,
  branch,
  message,
  shown,
  progress,
  onProgress,
  onStep,
  isAlive,
}: {
  status: GitStatus
  /** The branch to create while on the default one. */
  branch: string
  message: string
  /** What the form shows as ticked, which a first try commits. */
  shown: CommitSelection
  progress: PrGuideProgress
  onProgress: (progress: PrGuideProgress) => void
  onStep: (step: DefaultBranchPrStep) => void
  isAlive: () => boolean
}): Promise<PrGuideResult> {
  const { projectPath } = status
  const failed = (step: DefaultBranchPrStep, error?: string): PrGuideResult => ({
    kind: 'failed',
    step,
    error:
      error ??
      (useGitStore.getState().failed[projectPath]?.log ||
        i18n.t(
          `git:dialog.createPr.guide.${
            step === 'createBranch'
              ? 'failedBranch'
              : step === 'commit'
                ? 'failedCommit'
                : 'failedPush'
          }`,
        )),
  })
  const refused = (check: Exclude<CommitCheck, { kind: 'ok' }>): PrGuideResult => {
    refreshGitProject(projectPath)
    return failed('commit', refusalOf(check))
  }

  let current = status
  let now = progress
  const advance = (next: Partial<PrGuideProgress>): void => {
    now = { ...now, ...next }
    onProgress(now)
  }

  const commits = guideCommits(status, progress)
  let selection = progress.selection
  if (selection === null) {
    selection = commits ? shown : NOTHING_TICKED
    if (commits) {
      if (selection.ticked.length === 0) {
        return failed('commit', i18n.t('git:dialog.createPr.guide.nothingTicked'))
      }
      // Checked before the branch is made too, so files that changed since stop it before any step.
      let files: ChangedFile[]
      try {
        files = await host('git.changes', { projectPath })
      } catch (failure) {
        return failed('commit', errorMessage(failure))
      }
      if (!isAlive()) return { kind: 'stopped' }
      const reconciled = await reconcilePartialSelections(
        projectPath,
        files,
        selection.ticked.map((file) => file.path),
      )
      if (!isAlive()) return { kind: 'stopped' }
      const leftOutBeforeBranch =
        reconciled.movedToLeftOut.length > 0
          ? [...new Set([...selection.leftOut, ...reconciled.movedToLeftOut])]
          : selection.leftOut
      const check = checkCommit(selection.ticked, files, leftOutBeforeBranch)
      if (check.kind !== 'ok') return refused(check)
    }
    advance({ selection })
  }

  if (isSameRepoDefaultBranch(status)) {
    onStep('createBranch')
    const switched = await runGitOperation(projectPath, { kind: 'switch', branch, create: true })
    if (!isAlive()) return { kind: 'stopped' }
    if (!switched) return failed('createBranch')
    current = switched.status
    advance({ done: [...now.done, 'createBranch'] })
  }

  if (commits) {
    onStep('commit')
    let files: ChangedFile[]
    try {
      files = await host('git.changes', { projectPath })
    } catch (failure) {
      return isAlive() ? failed('commit', errorMessage(failure)) : { kind: 'stopped' }
    }
    if (!isAlive()) return { kind: 'stopped' }
    const reconciled = await reconcilePartialSelections(
      projectPath,
      files,
      selection.ticked.map((file) => file.path),
    )
    if (!isAlive()) return { kind: 'stopped' }
    const effectiveSelection =
      reconciled.movedToLeftOut.length > 0
        ? {
            ticked: selection.ticked,
            leftOut: [...new Set([...selection.leftOut, ...reconciled.movedToLeftOut])],
          }
        : selection
    // The switch, a hook or an agent may have changed the files again.
    const check = checkSelection(effectiveSelection, files)
    if (check.kind !== 'ok') return refused(check)
    const { paths } = check
    if (paths.length > 0) {
      const partialFiles = collectPartialFileCommits(projectPath, paths)
      const committed = await runGitOperation(projectPath, {
        kind: 'commit',
        message,
        paths,
        ...(partialFiles.length > 0 ? { partialFiles } : {}),
      })
      if (committed) {
        clearPartialForFiles(projectPath, paths)
        const leftOut = useGitStore.getState().leftOut[projectPath] ?? []
        setLeftOut(projectPath, afterCommit(files, leftOut, paths))
        refreshFiles(projectPath)
      } else if (partialFiles.length > 0) {
        refreshFiles(projectPath)
        refreshGitProject(projectPath)
        await reconcilePartialSelections(projectPath, undefined, paths)
      }
      if (!isAlive()) return { kind: 'stopped' }
      if (!committed) return failed('commit')
      current = committed.status
    }
    advance({ done: [...now.done, 'commit'] })
  }

  const push = pushRequest(current)
  if (!push) return failed('push', i18n.t('git:pane.box.cannotPush'))
  onStep('push')
  const pushed = await runGitOperation(projectPath, push)
  if (!isAlive()) return { kind: 'stopped' }
  return pushed ? { kind: 'done', status: pushed.status } : failed('push')
}
