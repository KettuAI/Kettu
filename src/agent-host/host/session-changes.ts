// The requests that archive, restore, rename or delete a session, each saying which agents had
// nothing of it or keeping linked Bot chats and requests synchronized.

import type { SessionChangeOutcome } from '@shared/session-change'
import type { BotManager } from '../bots/manager'
import type { SessionManager } from '../sessions'
import { withMissingUpstream } from '../sessions/missing-upstream'

interface SessionChangesDeps {
  sessions: SessionManager
  bots: Pick<BotManager, 'syncChatRenamedFromSession'>
  /** Runs once a session is deleted, before the request is answered. */
  deleted(sessionId: string): Promise<void>
}

/** Renames a session and synchronizes linked Bot chat and Bot request titles. */
export async function renameSessionWithSync(
  sessions: Pick<SessionManager, 'rename'>,
  bots: Pick<BotManager, 'syncChatRenamedFromSession'>,
  sessionId: string,
  title: string | null,
): Promise<void> {
  sessions.rename(sessionId, title)
  await bots.syncChatRenamedFromSession(sessionId, title)
}

/** Renames a session via an agent tool call and synchronizes linked Bot titles when applied. */
export async function renameSessionByAgentWithSync(
  sessions: Pick<SessionManager, 'renameByAgent'>,
  bots: Pick<BotManager, 'syncChatRenamedFromSession'>,
  sessionId: string,
  title: string,
  options?: { ownSession?: boolean },
): Promise<void> {
  if (sessions.renameByAgent(sessionId, title, options)) {
    await bots.syncChatRenamedFromSession(sessionId, title)
  }
}

export function sessionChangeRequests({ sessions, bots, deleted }: SessionChangesDeps) {
  return {
    'sessions.rename': ({
      sessionId,
      title,
    }: {
      sessionId: string
      title: string | null
    }): Promise<void> => {
      sessions.assertUserWritable(sessionId)
      return renameSessionWithSync(sessions, bots, sessionId, title)
    },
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
