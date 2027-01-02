import type { GitResumableOperation, GitStatus } from '@shared/git'

/** The operation under way, when it is one that Kettu continues and aborts itself. */
export function resumableKindOf(operation: GitStatus['operation']): GitResumableOperation | null {
  if (operation?.kind === 'cherry-pick' || operation?.kind === 'revert') return operation.kind
  return null
}
