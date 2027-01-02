import type { ChangedFile, GitStatus, StashEntry } from '@shared/git'
import { resolveStashUntracked } from '@shared/git-counts'
import { openGitDialog, useGitStore } from '@renderer/stores/git'
import { runStep } from '../steps'
import { committable } from './commit-selection'

export interface ChangesActions {
  /** An operation or a conflict is in the way of stashing and discarding. */
  blocked: boolean
  busy: boolean
  canStash: boolean
  stash: () => void
  /** Brings a stash back, and with `stashPop` drops it after. */
  applyOrPop: (entry: StashEntry, kind: 'stashApply' | 'stashPop') => Promise<void>
  dropStash: (entry: StashEntry) => void
  canDiscardAll: boolean
  discardAll: () => void
}

/** What can be done with all that changed: stash it, take a stash back, discard it. */
export function useChangesActions({
  status,
  files,
  changesError,
  onStashDone,
}: {
  status: GitStatus
  files: readonly ChangedFile[] | null
  changesError: string | null
  onStashDone: () => void
}): ChangesActions {
  const { projectPath, changes, head, operation } = status
  const busy = useGitStore((s) => s.running[projectPath] != null)
  const blocked = !!operation || changes.conflicted > 0
  const unborn = head.oid === null
  const trackedCount = changes.staged + changes.unstaged
  const untracked = resolveStashUntracked(changes, files, changesError)
  const hasAnyChanges = trackedCount > 0 || untracked.hasUntracked
  const clean = files ? committable(files) : []
  const canDiscardAll = !blocked && changesError === null && clean.length > 0 && !busy

  const applyOrPop: ChangesActions['applyOrPop'] = async (entry, kind) => {
    if (blocked || busy) return
    await runStep(projectPath, { kind, ref: entry.ref, oid: entry.oid })
    onStashDone()
  }

  const discardAll = (): void => {
    if (!canDiscardAll) return
    const entries = clean.map((file) => ({ path: file.path, status: file.status }))
    const seen = new Set<string>()
    let hasAmbiguous = false
    for (const file of files ?? []) {
      if (seen.has(file.path)) {
        hasAmbiguous = true
        break
      }
      seen.add(file.path)
    }
    openGitDialog(projectPath, {
      kind: 'discard',
      entries,
      ...(hasAmbiguous ? {} : { paths: entries.map((entry) => entry.path) }),
    })
  }

  return {
    blocked,
    busy,
    canStash: !blocked && !unborn && hasAnyChanges && !busy,
    stash: () => openGitDialog(projectPath, { kind: 'saveStash', files, changesError }),
    applyOrPop,
    dropStash: (entry) => openGitDialog(projectPath, { kind: 'dropStash', entry }),
    canDiscardAll,
    discardAll,
  }
}
