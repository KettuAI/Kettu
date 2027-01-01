// The host's answers to the calls by which the user changes the course of a running task.

import type { Handlers } from '../rpc'
import type { SessionManager } from '../sessions'
import type { TaskEngine } from '../workflow/engine'

type TaskStepMethod =
  | 'tasks.retriggerStep'
  | 'tasks.skipStep'
  | 'tasks.finishEarly'
  | 'tasks.changeOutcome'
  | 'tasks.retry'
  | 'tasks.reopenRound'

export function taskStepHandlers(
  tasks: TaskEngine,
  sessions: SessionManager,
): Pick<Handlers, TaskStepMethod> {
  return {
    'tasks.retriggerStep': ({ taskId, requestId, ...rest }) => {
      const send = () => tasks.retriggerStep(taskId, rest)
      return sessions.sends.onceFor(taskId, requestId, send, () => tasks.get(taskId))
    },
    'tasks.skipStep': ({ taskId, stepId, skip }) => tasks.skipStep(taskId, stepId, skip),
    'tasks.finishEarly': ({ taskId }) => tasks.finishEarly(taskId),
    'tasks.changeOutcome': ({ taskId, stepId, outcome, note }) =>
      tasks.changeOutcome(taskId, stepId, outcome, note ?? null),
    'tasks.retry': ({ taskId, stepId, note }) => tasks.retry(taskId, stepId, note ?? null),
    'tasks.reopenRound': ({ taskId, roundId, note }) =>
      tasks.reopenRound(taskId, roundId, note ?? null),
  }
}
