// Sessions the list shows and their own host no longer has. Only that host's `not_found` counts:
// one that is offline, late or fails otherwise may still have the session.

import { REMOVED_WHILE_STARTING, type SessionSummary } from '@shared/agent-host'
import { errorCode } from '@renderer/lib/host'
import { hostOfSession } from '@renderer/stores/sessions'

const gone = new Set<string>()

/** Whether the session's own host said it has none, so nothing brings it back or undoes it. */
export const isGoneSession = (sessionId: string): boolean => gone.has(sessionId)

export function noteGoneSession(sessionId: string): void {
  gone.add(sessionId)
}

/** Whether `error` of a request to `askedHost` is the session's own host saying it has none. */
export function saysGone(
  error: unknown,
  summary: SessionSummary | undefined,
  askedHost: string | null,
): boolean {
  if (errorCode(error) !== 'not_found') return false
  // With another reason, something of the session was not found, such as a card.
  const reason = (error as { data?: { reason?: unknown } | null }).data?.reason
  if (reason !== undefined && reason !== REMOVED_WHILE_STARTING) return false
  return summary !== undefined && hostOfSession(summary) === askedHost
}
