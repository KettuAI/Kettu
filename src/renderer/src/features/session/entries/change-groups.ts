// Re-exports the pure grouping and repository-capability helpers from `@shared/turn-change-actions`
// typed to renderer `TurnChange` records.

import {
  buildGitStatusHints,
  evaluateTurnChangeGroupDirtyState as evaluateSharedTurnChangeGroupDirtyState,
  groupTurnChanges as groupSharedTurnChanges,
  matchLiveGitStatus as matchSharedLiveGitStatus,
  resolveFileOpenTarget,
  resolveTurnChangeGroupActions as resolveSharedTurnChangeGroupActions,
  resolveTurnUndoCardState as resolveSharedTurnUndoCardState,
  type GitStatusHint,
  type GroupedTurnChange as SharedGroupedTurnChange,
  type GroupTurnChangesInput as SharedGroupTurnChangesInput,
  type ResolveTurnChangeGroupActionsInput as SharedResolveTurnChangeGroupActionsInput,
  type TurnChangeCommitAction,
  type TurnChangeDiffAction,
  type TurnChangeGroupActions,
  type TurnChangeGroupDirtyState,
  type TurnChangeGroupGitLiveState,
  type TurnChangeGrouping as SharedTurnChangeGrouping,
  type TurnChangeOpenFileAction,
  type TurnChangePrimaryAction,
  type TurnChangeRecordedDiffAction,
  type TurnChangeRepoGroup as SharedTurnChangeRepoGroup,
  type TurnUndoCardState,
  type WorktreeStatusFallback,
} from '@shared/turn-change-actions'
import type { GitStatus } from '@shared/git'
import type { TurnChange } from '../turn-work'

export type {
  GitStatusHint,
  TurnChangeCommitAction,
  TurnChangeDiffAction,
  TurnChangeGroupActions,
  TurnChangeGroupDirtyState,
  TurnChangeGroupGitLiveState,
  TurnChangeOpenFileAction,
  TurnChangePrimaryAction,
  TurnChangeRecordedDiffAction,
  TurnUndoCardState,
  WorktreeStatusFallback,
}

export type GroupTurnChangesInput = SharedGroupTurnChangesInput<TurnChange>
export type GroupedTurnChange = SharedGroupedTurnChange<TurnChange>
export type TurnChangeRepoGroup = SharedTurnChangeRepoGroup<TurnChange>
export type TurnChangeGrouping = SharedTurnChangeGrouping<TurnChange>
export type ResolveTurnChangeGroupActionsInput =
  SharedResolveTurnChangeGroupActionsInput<TurnChange>

export { buildGitStatusHints, resolveFileOpenTarget }

export function groupTurnChanges(input: GroupTurnChangesInput): TurnChangeGrouping {
  return groupSharedTurnChanges(input)
}

export function matchLiveGitStatus(
  group: Pick<TurnChangeRepoGroup, 'git' | 'repoRoot' | 'gitRoot'>,
  liveStatuses: Readonly<Record<string, GitStatus | undefined>> | null | undefined,
  projectPath: string,
): GitStatus | null {
  return matchSharedLiveGitStatus(group, liveStatuses, projectPath)
}

export function evaluateTurnChangeGroupDirtyState(
  group: TurnChangeRepoGroup,
  liveState: TurnChangeGroupGitLiveState | null | undefined,
): TurnChangeGroupDirtyState {
  return evaluateSharedTurnChangeGroupDirtyState(group, liveState)
}

export function resolveTurnUndoCardState(
  groups: readonly TurnChangeRepoGroup[],
  dirtyStatesByGroupKey: Readonly<Record<string, TurnChangeGroupDirtyState | undefined>>,
): TurnUndoCardState {
  return resolveSharedTurnUndoCardState(groups, dirtyStatesByGroupKey)
}

export function resolveTurnChangeGroupActions(
  input: ResolveTurnChangeGroupActionsInput,
): TurnChangeGroupActions {
  return resolveSharedTurnChangeGroupActions(input)
}
