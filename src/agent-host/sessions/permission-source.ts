// What answers a session's permission requests besides the user, for the interface to explain.

import { isFullAccessMode } from '@shared/agents'
import type { SessionSummary } from '@shared/agent-host'
import type { PermissionScope } from '@shared/routines'
import type { SessionRecord } from '../storage'

export interface PermissionSource {
  record: Pick<
    SessionRecord,
    | 'origin'
    | 'botModeChosen'
    | 'startedBy'
    | 'remoteStartedBy'
    | 'permissionPolicy'
    | 'sessionAlwaysAllow'
  >
  /** The scope Kettu answers in now; for a Bot's chat that is not open, the one it opens with. */
  scope: PermissionScope | null
  /** Whether mode and scope hold only for the turn of a message that may do less than the session. */
  passing?: boolean
  /** The mode in effect, if known. */
  mode: string | undefined
  /** Whether Kettu ranks the harness's modes, so its own mode carries the start policy. */
  ranked: boolean
  /** Whether the user picked a mode that replaced the start policy. */
  policyReplaced: () => boolean
}

/**
 * The summary's `permission`: undefined when neither a scope nor the mode alone tells, as for a
 * workflow's steps, a start policy the mode does not show, and "Always allow in this session".
 */
export function permissionSource(source: PermissionSource): SessionSummary['permission'] {
  const { record, scope } = source
  if (record.origin === 'task' || record.origin === 'subagent') return undefined
  if (isFullAccessMode(source.mode)) return { scope: null }
  // What holds for a single turn is not the session's level: the user's own mode comes back after it.
  if (source.passing) return undefined
  if (scope !== null) {
    // A routine's scope answers only while its run goes on; its page says what that may do.
    return record.origin === 'routine' ? undefined : { scope: { ...scope } }
  }
  if (record.sessionAlwaysAllow) return undefined
  const started = record.startedBy !== undefined || record.remoteStartedBy !== undefined
  if (started && !source.ranked && record.permissionPolicy && !source.policyReplaced()) {
    return undefined
  }
  return { scope: null }
}
