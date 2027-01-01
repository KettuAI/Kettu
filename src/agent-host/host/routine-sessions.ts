// What the routines ask of the sessions, and what they hear of them.

import type { SessionManager } from '../sessions'
import type { RoutineSessions } from '../routines/hooks'
import type { RoutinesManager } from '../routines/manager'
import { routineTargetRefusal } from '../sessions/routine-target'

/** `ready` settles once the environment that a worktree's or a Bot's run needs is read. */
export function routineSessions(
  sessions: SessionManager,
  ready: () => Promise<void>,
  hasOpenDispatches?: (sessionId: string) => boolean,
): RoutineSessions {
  return {
    createRun: async (params) => {
      if (params.worktree || params.bot) await ready()
      return sessions.createRun(params)
    },
    cancel: (sessionId) => sessions.cancel(sessionId),
    delete: (sessionId) => sessions.delete(sessionId),
    has: (sessionId) => sessions.has(sessionId),
    runHold: (sessionId) => sessions.runRetention.hold(sessionId),
    settledRunHold: (sessionId) => sessions.runRetention.settledHold(sessionId),
    isUnreadable: (sessionId) => sessions.isUnreadable(sessionId),
    inFront: (sessionId) => sessions.showing(sessionId).length > 0,
    hasOpenChildSessions: (sessionId) =>
      sessions.hasOpenRoutineChildSessions(sessionId) || (hasOpenDispatches?.(sessionId) ?? false),
    summary: (sessionId) => (sessions.has(sessionId) ? sessions.summary(sessionId) : null),
    sendToTarget: (sessionId, text, from, steer) =>
      sessions.sendFromRoutine(sessionId, text, from, steer),
    target: (sessionId) => {
      if (!sessions.has(sessionId)) return null
      const summary = sessions.summary(sessionId)
      return {
        title: summary.title ?? '',
        agentId: summary.agentId,
        model: summary.model,
        projectPath: summary.projectPath,
        ...(summary.bot ? { botId: summary.bot.botId } : {}),
        // A worktree removed with its branch is refused when a run is sent.
        refusal: routineTargetRefusal(
          { origin: summary.origin, bot: summary.bot },
          sessions.isSessionArchived(sessionId),
        ),
      }
    },
  }
}

/** The user looked at a session: when it is a routine's run that ended, that run alone is seen. */
export async function runViewed(
  routines: Pick<RoutinesManager, 'markSeen'>,
  sessions: Pick<RoutineSessions, 'has' | 'summary'>,
  sessionId: string,
): Promise<void> {
  const routine = sessions.has(sessionId) ? sessions.summary(sessionId)?.routine : null
  // A session outlives its routine for a moment while the routine is deleted.
  if (routine) await routines.markSeen(routine.routineId, sessionId).catch(() => {})
}
