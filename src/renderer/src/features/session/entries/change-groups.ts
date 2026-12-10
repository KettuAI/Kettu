// Re-exports the pure grouping and repository-capability helpers from `@shared/turn-change-actions`
// typed to renderer `TurnChange` records.

import {
  buildGitStatusHints,
  groupTurnChanges as groupSharedTurnChanges,
  resolveFileOpenTarget,
  resolveTurnChangeGroupActions as resolveSharedTurnChangeGroupActions,
  type GitStatusHint,
  type GroupedTurnChange as SharedGroupedTurnChange,
  type GroupTurnChangesInput as SharedGroupTurnChangesInput,
  type ResolveTurnChangeGroupActionsInput as SharedResolveTurnChangeGroupActionsInput,
  type TurnChangeCommitAction,
  type TurnChangeDiffAction,
  type TurnChangeGroupActions,
  type TurnChangeGrouping as SharedTurnChangeGrouping,
  type TurnChangeOpenFileAction,
  type TurnChangePrimaryAction,
  type TurnChangeRepoGroup as SharedTurnChangeRepoGroup,
  type WorktreeStatusFallback,
} from '@shared/turn-change-actions'
import type { TurnChange } from '../turn-work'

export type {
  GitStatusHint,
  TurnChangeCommitAction,
  TurnChangeDiffAction,
  TurnChangeGroupActions,
  TurnChangeOpenFileAction,
  TurnChangePrimaryAction,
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

export function resolveTurnChangeGroupActions(
  input: ResolveTurnChangeGroupActionsInput,
): TurnChangeGroupActions {
  return resolveSharedTurnChangeGroupActions(input)
}
