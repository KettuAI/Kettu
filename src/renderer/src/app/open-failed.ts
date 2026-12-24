import { hostAt, sessionHost } from '@renderer/lib/host'
import { useSessionsStore } from '@renderer/stores/sessions'
import { removeGone } from './actions'
import { saysGone } from './gone-sessions'

/**
 * After a session did not open: takes it off the list when its own host no longer has it. Opening
 * one can also fail with `not_found` for something in it, so the host is asked for the session.
 */
export async function openFailed(sessionId: string, error: unknown): Promise<void> {
  const askedHost = sessionHost(sessionId)
  if (!saysGone(error, useSessionsStore.getState().byId[sessionId], askedHost)) return
  const answer = await hostAt(askedHost, 'sessions.summary', { sessionId }).catch(() => null)
  if (answer?.summary === null) removeGone(sessionId)
}
