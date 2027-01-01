// A Routine whose runs go into one of the user's sessions: what its page saves of that.

import type { ComponentProps } from 'react'
import type { SessionSummary } from '@shared/agent-host'
import type { RoutineSendMode } from '@shared/routine-target'
import type { RoutineChanges, RoutineDraft, RoutineView } from '@shared/routines'
import type { TargetSessionField } from './target-session-field'

type TargetProps = Omit<ComponentProps<typeof TargetSessionField>, 'hostId' | 'level'>

/** The target field of a saved Routine, or null where its computer cannot bind one. */
export function savedTarget(
  routine: RoutineView,
  canBind: boolean,
  save: (changes: RoutineChanges) => void,
): TargetProps | null {
  if (!canBind && !routine.targetSessionId) return null
  return {
    value: routine.targetSessionId ?? null,
    ...(routine.target ? { savedTitle: routine.target.title } : {}),
    lost: routine.targetLost ?? null,
    sendMode: routine.sendMode ?? 'queue',
    // A routine runs in a session or works for a Bot, never both.
    onChange: (targetSessionId) =>
      save({ targetSessionId, ...(targetSessionId && routine.botId ? { botId: null } : {}) }),
    onSendMode: (sendMode) => save({ sendMode }),
  }
}

/** A new Routine whose runs go into `session`: its agent and project are the session's. */
export function boundDraft(
  session: SessionSummary,
  sendMode: RoutineSendMode,
  draft: Omit<RoutineDraft, 'agentId' | 'projectPath' | 'options' | 'targetSessionId'>,
): RoutineDraft {
  return {
    ...draft,
    agentId: session.agentId,
    projectPath: session.scratch ? null : session.projectPath,
    options: [],
    targetSessionId: session.id,
    ...(sendMode === 'steer' ? { sendMode } : {}),
  }
}
