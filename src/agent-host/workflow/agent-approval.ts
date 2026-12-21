// Workflows an agent's tool call brought into the library, such as those of a plugin it installed.
// In a Full access session the agent may do anything without asking, so each new version is
// approved at once and the thread says which one; any other session leaves them at the approval
// gate for the user to compare and approve.

import type { ApprovedWorkflowNotice } from '@shared/thread'
import type { WorkflowEntry } from '@shared/workflow'
import type { WorkflowLibrary } from './library'

export interface AgentApprovalDeps {
  library: Pick<WorkflowLibrary, 'list' | 'approve'>
  /** Adds the line naming an approved version to the session's thread. */
  record(sessionId: string, approved: ApprovedWorkflowNotice): void
}

/** Who made the tool call, and whether their session was in Full access when they made it. */
export interface AgentCall {
  sessionId: string
  fullAccess: boolean
}

/**
 * Approves the version waiting in each workflow `brought` picks, or the workflow itself when it
 * was never approved, if the call came from a Full access session; otherwise nothing is approved.
 * A workflow that does not read or has problems is left for the user. `version` names the version
 * in the thread when the library does not know it, such as a plugin's.
 */
export async function approveForAgent(
  deps: AgentApprovalDeps,
  call: AgentCall,
  brought: (entry: WorkflowEntry) => boolean,
  version: string | null = null,
): Promise<ApprovedWorkflowNotice[]> {
  if (!call.fullAccess) return []
  const approved: ApprovedWorkflowNotice[] = []
  for (const entry of await deps.library.list()) {
    if (!brought(entry)) continue
    const hash =
      entry.pending?.hash ??
      (entry.approval !== 'approved' && entry.workflow && entry.problems.length === 0
        ? entry.hash
        : null)
    if (!hash) continue
    const done = await deps.library.approve(entry.id, hash)
    const notice: ApprovedWorkflowNotice = {
      id: done.id,
      name: done.name,
      version:
        done.origin?.kind === 'community'
          ? done.origin.version
          : (entry.pending?.version ?? version),
      hash: done.hash,
    }
    deps.record(call.sessionId, notice)
    approved.push(notice)
  }
  return approved
}
