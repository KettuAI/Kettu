// The requests that archive, restore or delete a session, each saying which agents had nothing
// of it.

import type { SessionChangeOutcome } from '@shared/session-change'
import type { SessionManager } from '../sessions'
import { withMissingUpstream } from '../sessions/missing-upstream'

interface SessionChangesDeps {
  sessions: SessionManager
  /** Runs once a session is deleted, before the request is answered. */
  deleted(sessionId: string): Promise<void>
}

export function sessionChangeRequests({ sessions, deleted }: SessionChangesDeps) {
  return {
    'sessions.archive': ({
      sessionId,
      subSessions,
    }: {
      sessionId: string
      subSessions?: boolean
    }): Promise<SessionChangeOutcome> => {
      sessions.assertUserArchivable(sessionId)
      return withMissingUpstream(() => sessions.archive(sessionId, subSessions ?? true))
    },
    'sessions.unarchive': ({ sessionId }: { sessionId: string }): Promise<SessionChangeOutcome> =>
      withMissingUpstream(() => sessions.unarchive(sessionId)),
    'sessions.delete': async ({
      sessionId,
    }: {
      sessionId: string
    }): Promise<SessionChangeOutcome> => {
      sessions.assertUserDeletable(sessionId)
      const outcome = await withMissingUpstream(() => sessions.delete(sessionId))
      await deleted(sessionId)
      return outcome
    },
  }
}
