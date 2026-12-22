// Small values read from a session's record and context.

import type { Patch, ThreadState } from '@shared/thread'
import type { CommandNeeds } from '../commands/format'
import { guideBlock } from '../guide/guide'
import type { FoundRole } from '../roles/service'
import type { SessionRole } from '../storage'

/**
 * A new origin's request by who asks it, `owner` being '' for main and a device's port for a
 * desktop app's page, since each numbers its own requests.
 */
export function originKey(owner: string, requestId: number): string {
  return `${owner}:${requestId}`
}

/** Whether the patch, applied to `thread`, completes a compaction of the agent's context. */
export function compacted(thread: Pick<ThreadState, 'byId'>, patch: Patch): boolean {
  if (patch.op === 'entry.add') {
    return patch.entry.kind === 'compaction' && patch.entry.status === 'completed'
  }
  return (
    patch.op === 'entry.update' &&
    thread.byId[patch.id]?.kind === 'compaction' &&
    'status' in patch.changes &&
    patch.changes.status === 'completed'
  )
}

/** What a command and a role each added, as one list; null when neither added any. */
export function joinNeeds(a: CommandNeeds | null | undefined, b: CommandNeeds | null | undefined) {
  const skills = [...new Set([...(a?.skills ?? []), ...(b?.skills ?? [])])]
  const mcp = [...new Set([...(a?.mcp ?? []), ...(b?.mcp ?? [])])]
  return skills.length + mcp.length > 0 ? { skills, mcp } : null
}

export function sessionRole(role: FoundRole): SessionRole {
  return { name: role.ref, title: role.title, instructions: role.instructions }
}

/** Kettu's guide, marked as such, then its memory, role, multi-directory workspace, and Bot context blocks; null when none. */
export function kettuAhead(
  guide: string | null,
  memory: string | null,
  role: string | null = null,
  workspace: string | null = null,
  botContext: string | null = null,
): string | null {
  const parts = [guide ? guideBlock(guide) : null, memory, role, workspace, botContext].filter(
    (part): part is string => part !== null,
  )
  return parts.length > 0 ? parts.join('\n\n') : null
}
