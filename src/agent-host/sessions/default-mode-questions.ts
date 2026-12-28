// Which sessions Codex may ask structured questions in while in its Default mode.

import type { SessionRecord } from '../storage'

/** Whether a reasoning effort value denotes Codex's long-horizon `persistent` mode. */
export function isPersistentReasoningEffort(value: unknown): boolean {
  return typeof value === 'string' && value.trim().toLowerCase() === 'persistent'
}

/**
 * Whether a session should disable Codex's `features.default_mode_request_user_input` in Default
 * mode. Applies to delegated or automated sessions (started by another session, remote host,
 * plugin, native subagent, or routine) and to sessions running in Codex's `persistent` reasoning
 * effort mode so interactive Default sessions keep structured question cards without triggering
 * Codex's Default-mode question template during long-horizon persistent runs.
 */
export function shouldDisableDefaultModeRequestUserInput(
  record: Pick<SessionRecord, 'origin' | 'startedBy' | 'remoteStartedBy' | 'effort' | 'config'>,
): boolean {
  const effort =
    typeof record.effort === 'string' && record.effort.trim() !== ''
      ? record.effort
      : record.config?.reasoning_effort
  return (
    record.startedBy !== undefined ||
    record.remoteStartedBy !== undefined ||
    record.origin === 'subagent' ||
    record.origin === 'routine' ||
    isPersistentReasoningEffort(effort)
  )
}
