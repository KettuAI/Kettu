import type { DelegateUnavailableReason, SessionSummary } from './agent-host'

export type ChildSessionParentCandidate = Pick<SessionSummary, 'parentId' | 'origin'> & {
  archivedAt?: number | null
}

/**
 * Whether the user can start a manual child session ("New sub-session") from this session.
 * Unified on session tree depth (`parentId === null`) for active top-level user sessions.
 */
export function canCreateChildSession(summary: ChildSessionParentCandidate): boolean {
  return summary.origin === 'user' && summary.parentId === null && summary.archivedAt == null
}

export type DelegateUnavailableMessageKey =
  | 'delegation.unavailable.nestedSession'
  | 'delegation.unavailable.notUserSession'
  | 'delegation.unavailable.archived'
  | 'delegation.unavailable.projectArchived'
  | 'delegation.unavailable.generic'

/** Maps a host `DelegateUnavailableReason` to its composer localization key. */
export function delegateUnavailableMessageKey(
  reason: DelegateUnavailableReason | null | undefined,
): DelegateUnavailableMessageKey {
  switch (reason) {
    case 'nested_session':
      return 'delegation.unavailable.nestedSession'
    case 'not_user_session':
      return 'delegation.unavailable.notUserSession'
    case 'archived':
      return 'delegation.unavailable.archived'
    case 'project_archived':
      return 'delegation.unavailable.projectArchived'
    default:
      return 'delegation.unavailable.generic'
  }
}

export type DelegatePickerEmptyKey =
  DelegateUnavailableMessageKey | 'delegation.noMatch' | 'delegation.empty'

export type DelegatePickerEmptyState =
  { kind: 'error'; message: string } | { kind: 'message'; key: DelegatePickerEmptyKey }

/**
 * Resolves the empty-state message shown by the Delegate to Agent picker.
 * Transport errors take precedence, followed by an explicit `canDelegate: false` refusal reason
 * (never falling back to `delegation.empty` or `delegation.noMatch`), and finally search/empty
 * states when delegation is allowed.
 */
export function resolveDelegatePickerEmptyState(input: {
  loadError: string | null
  canDelegate: boolean
  unavailableReason: DelegateUnavailableReason | null | undefined
  query: string
}): DelegatePickerEmptyState {
  if (input.loadError) return { kind: 'error', message: input.loadError }
  if (!input.canDelegate) {
    return { kind: 'message', key: delegateUnavailableMessageKey(input.unavailableReason) }
  }
  if (input.query.trim()) return { kind: 'message', key: 'delegation.noMatch' }
  return { kind: 'message', key: 'delegation.empty' }
}
