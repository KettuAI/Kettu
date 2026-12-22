// Workflows an agent's tool call brought into the library, such as those of a plugin it installed
// or one it wrote for the user to keep. Where Kettu's shared gate lets the session approve
// workflows (Full access and Auto), each new version is approved at once and the thread says which
// one; any other session leaves them at the approval gate, or the card, for the user to decide.

import type { ApprovedWorkflowNotice } from '@shared/thread'
import type { AgentId } from '@shared/thread'
import type { WorkflowEntry, WorkflowProblem } from '@shared/workflow'
import { HostError } from '../errors'
import { t } from '../i18n'
import { unusableText, type WorkflowLibrary } from './library'

export interface AgentApprovalDeps {
  library: Pick<WorkflowLibrary, 'list' | 'approve' | 'create'>
  /** Adds the line naming an approved version to the session's thread. */
  record(sessionId: string, approved: ApprovedWorkflowNotice): void
}

/** Who made the tool call, and whether Kettu's gate let it approve workflows when they made it. */
export interface AgentCall {
  sessionId: string
  direct: boolean
}

export interface AgentApproval {
  approved: ApprovedWorkflowNotice[]
  /** Why each workflow left as it was waits for the user, for the agent to read. */
  held: string[]
}

/**
 * Approves the version waiting in each workflow `brought` picks, or the workflow itself when it
 * was never approved, if Kettu's gate let the call approve workflows; otherwise nothing is approved.
 * A workflow that does not read or has problems is left for the user, beside the version approved
 * before when there is one, and so is a version that may replace the user's own edits, or a file
 * that is not what its source wrote; `held` says why. `version` names the version in the thread
 * when the library does not know it, such as a plugin's; `saved` marks one the call saved, which
 * the thread's Undo removes from the library again.
 */
export async function approveForAgent(
  deps: AgentApprovalDeps,
  call: AgentCall,
  brought: (entry: WorkflowEntry) => boolean,
  how: { version?: string | null; saved?: boolean } = {},
): Promise<AgentApproval> {
  const approved: ApprovedWorkflowNotice[] = []
  const held: string[] = []
  if (!call.direct) return { approved, held }
  for (const entry of await deps.library.list()) {
    if (!brought(entry)) continue
    if (!entry.pending) {
      if (entry.approval === 'approved') continue
      if (!entry.workflow || entry.problems.length > 0) {
        held.push(unusableText(entry.name, entry.problems))
        continue
      }
      if (entry.edited !== false) {
        held.push(t('workflow.heldUnapproved', { name: entry.name }))
        continue
      }
    } else if (entry.pending.edited !== false) {
      held.push(
        t(entry.pending.edited ? 'workflow.heldEdited' : 'workflow.heldMayEdited', {
          name: entry.name,
        }),
      )
      continue
    }
    let done: WorkflowEntry
    try {
      done = await deps.library.approve(entry.id, entry.pending?.hash ?? entry.hash)
    } catch (error) {
      // The library refuses a waiting version with problems; the other workflows still go on.
      if (!(error instanceof HostError) || error.code !== 'invalid_params') throw error
      held.push(error.message)
      continue
    }
    const notice: ApprovedWorkflowNotice = {
      id: done.id,
      name: done.name,
      version:
        done.origin?.kind === 'community'
          ? done.origin.version
          : (entry.pending?.version ?? how.version ?? null),
      hash: done.hash,
      ...(how.saved ? { saved: true } : {}),
    }
    deps.record(call.sessionId, notice)
    approved.push(notice)
  }
  return { approved, held }
}

/**
 * Saves a workflow an agent wrote for the user to keep straight into the library, approved, when
 * Kettu's gate let the call approve workflows, where the card asking the user to save it would
 * only confirm what the agent may do anyway. Null otherwise, where the card asks as before;
 * the problems when the workflow does not read, so the agent can fix it.
 */
export async function saveForAgent(
  deps: AgentApprovalDeps,
  call: AgentCall,
  text: string,
  agentId: AgentId,
): Promise<ApprovedWorkflowNotice | { problems: WorkflowProblem[] } | null> {
  if (!call.direct) return null
  const created = await deps.library.create(text, { sessionId: call.sessionId, agentId })
  if (!('id' in created)) return created
  const { approved } = await approveForAgent(deps, call, (entry) => entry.id === created.id, {
    saved: true,
  })
  return approved[0] ?? { problems: created.problems }
}
