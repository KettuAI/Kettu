// Single canonical session ID resolver for Copy session ID across regular sessions, Bot chats,
// and remote task steps so the copied value always works directly with session tools.

import { rawSessionId } from './session-keys'

/**
 * Target from which a copyable Kettu session ID can be read:
 * - a raw session ID string,
 * - a `SessionSummary`-like object carrying `id` (always preferred over `acpSessionId` because
 *   session tools index directly by Kettu session ID and some tools accept only `session.id`),
 * - or a `BotChat`-like object carrying `sessionId` (returns `null` while empty before the first
 *   message, never falling back to the chat's own `id`).
 */
export type CopyableSessionIdTarget =
  | string
  | {
      readonly id?: string | null
      readonly sessionId?: string | null
      readonly acpSessionId?: string | null
    }
  | null
  | undefined

/**
 * Resolves the canonical raw Kettu session ID to copy for session tools (`get_session`,
 * `read_session_history`, `send_message`, etc.), or `null` when no backing session exists yet.
 */
export function copyableSessionId(target: CopyableSessionIdTarget): string | null {
  if (typeof target === 'string') {
    const trimmed = rawSessionId(target.trim())
    return trimmed.length > 0 ? trimmed : null
  }
  if (!target) return null
  const raw = 'sessionId' in target ? target.sessionId : target.id
  if (typeof raw !== 'string') return null
  const trimmed = rawSessionId(raw.trim())
  return trimmed.length > 0 ? trimmed : null
}

/**
 * Resolves the canonical session ID for `target` and passes it to `write`.
 * Returns `false` without invoking `write` when the target has no backing session yet.
 */
export function copySessionIdWith(
  target: CopyableSessionIdTarget,
  write: (id: string) => void,
): boolean {
  const id = copyableSessionId(target)
  if (!id) return false
  write(id)
  return true
}
