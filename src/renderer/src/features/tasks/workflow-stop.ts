// Shared helpers for stopping a running workflow, resolving held-step state, and returning to the
// conversation a workflow started from.

import type { TaskSummary, TaskView } from '@shared/workflow'
import { allTaskStepSessionIds } from '@shared/workflow-step-rows'
import { openSessionHome } from '@renderer/features/bots/open-bot-chat'
import { host, taskHost } from '@renderer/lib/host'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useTasksStore } from '@renderer/stores/tasks'
import { openSession, useViewStore } from '@renderer/stores/view'

export {
  activeWorkflowStep,
  resolveWorkflowStepTrayMode,
  showWorkflowStepHeaderStop,
  stepHeldState,
  type WorkflowStepTrayMode,
} from './workflow-stop-state'

/** Navigates back to the conversation `task` started from, when it has one. */
export function navigateToWorkflowOrigin(task: Pick<TaskSummary, 'from' | 'projectPath'>): boolean {
  const originId = task.from?.sessionId
  if (!originId) return false
  const origin = useSessionsStore.getState().byId[originId]
  if (origin) {
    openSessionHome(origin)
  } else {
    openSession(originId, task.projectPath)
  }
  return true
}

/** Whether the active main view is currently displaying `task` or one of its step sessions. */
function isViewingTaskOrStep(task: TaskSummary): boolean {
  const { main, settings } = useViewStore.getState()
  if (settings.open) return false
  if (main.kind === 'task') return main.taskId === task.id
  if (main.kind !== 'session') return false
  const shownId = main.sessionId
  const session = useSessionsStore.getState().byId[shownId]
  if (session?.task?.taskId === task.id) return true
  return allTaskStepSessionIds(task).includes(shownId)
}

/**
 * Tidies up after a workflow stops: folds the stopped workflow's steps closed under its origin
 * conversation and navigates back to that conversation when stopping from within the workflow.
 */
export function afterWorkflowStopped(
  task: TaskSummary,
  options?: { returnToOrigin?: boolean },
): void {
  if (task.from?.sessionId) {
    useViewStore.setState((s) =>
      s.expandedParents[task.id] === false
        ? s
        : { expandedParents: { ...s.expandedParents, [task.id]: false } },
    )
    if (options?.returnToOrigin || isViewingTaskOrStep(task)) {
      navigateToWorkflowOrigin(task)
    }
  }
}

/** Stops a workflow immediately via `tasks.cancel` without confirmation and tidies up navigation. */
export async function cancelWorkflowNow(
  task: TaskSummary,
  options?: { returnToOrigin?: boolean },
): Promise<TaskView> {
  const updated = await useTasksStore
    .getState()
    .request(taskHost(task.id), () => host('tasks.cancel', { taskId: task.id }))
  afterWorkflowStopped(updated, options)
  return updated
}

/** Resumes a held step in its existing session via `tasks.retry`. */
export async function retryHeldStep(taskId: string, stepId: string): Promise<TaskView> {
  return useTasksStore
    .getState()
    .request(taskHost(taskId), () => host('tasks.retry', { taskId, stepId }))
}
