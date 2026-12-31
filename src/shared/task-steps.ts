// Counting a task's steps, and whether it can end early. The steps the user left out are no part of
// any "step 4 of 5", and of a task ended early, as good as it is, only the finished steps are.

import type { TaskStepSummary, TaskSummary } from './workflow'

/** The task's steps without those the user left out, or ended it before. */
export function keptSteps(task: Pick<TaskSummary, 'steps' | 'endedEarly'>): TaskStepSummary[] {
  return task.steps.filter((step) => !step.skipped && (!task.endedEarly || step.state === 'done'))
}

/** Which step a task is on, of how many: the furthest along that started; null before any. */
export function taskStepPlace(
  task: Pick<TaskSummary, 'at' | 'steps' | 'endedEarly'>,
): { at: number; total: number } | null {
  if (task.at === null) return null
  const total = keptSteps(task).length
  const at = keptSteps({ ...task, steps: task.steps.slice(0, task.at) }).length
  return total === 0 ? null : { at: Math.max(1, at), total }
}

/**
 * Whether a task can end here as done: a step is done, or handed in its work and only waits for
 * what comes after. Without one it is a stop.
 */
export function canFinishEarly(task: Pick<TaskSummary, 'status' | 'steps'>): boolean {
  return (
    task.status === 'running' &&
    task.steps.some((step) => !step.skipped && (step.state === 'done' || step.handedIn))
  )
}
