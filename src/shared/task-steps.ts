// Counting a task's steps. The steps the user left out are no part of any "step 4 of 5".

import type { TaskStepSummary, TaskSummary } from './workflow'

/** The task's steps without those the user left out. */
export function keptSteps(task: Pick<TaskSummary, 'steps'>): TaskStepSummary[] {
  return task.steps.filter((step) => !step.skipped)
}

/** Which step a task is on, of how many: the furthest along that started; null before any. */
export function taskStepPlace(
  task: Pick<TaskSummary, 'at' | 'steps'>,
): { at: number; total: number } | null {
  if (task.at === null) return null
  const total = keptSteps(task).length
  const at = keptSteps({ steps: task.steps.slice(0, task.at) }).length
  return total === 0 ? null : { at: Math.max(1, at), total }
}
