// Which sessions Codex may ask structured questions in while in its Default mode.

import type { SessionRecord } from '../storage'

/**
 * Whether a session should disable Codex's `features.default_mode_request_user_input` in Default
 * mode. Applies only to delegated or automated sessions (started by another session, remote host,
 * plugin, native subagent, or routine) so interactive user sessions (including manually created
 * sub-sessions with `parentId !== null` and no delegation starter) keep structured question cards.
 */
export function shouldDisableDefaultModeRequestUserInput(
  record: Pick<SessionRecord, 'origin' | 'startedBy' | 'remoteStartedBy'>,
): boolean {
  return (
    record.startedBy !== undefined ||
    record.remoteStartedBy !== undefined ||
    record.origin === 'subagent' ||
    record.origin === 'routine'
  )
}
