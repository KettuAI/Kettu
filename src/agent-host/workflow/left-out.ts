// The steps the user left out of a task: a task that comes to one passes it, and goes on along its
// one way forward. What starts next, what is refused and what agents are told all look past them.

import { canSkipStep, isBackArrow, wayForward } from '@shared/workflow'
import type { Workflow, WorkflowOutcome } from '@shared/workflow'
import { stepOf } from './graph'
import type { TaskRecord } from './model'

export function isLeftOut(task: Pick<TaskRecord, 'skipped'>, stepId: string): boolean {
  return task.skipped?.includes(stepId) === true
}

/**
 * The steps that start once `ids` are reached: a left out one gives its place to what follows it,
 * unless `stays` says that the task has not passed it. None when the task ends instead.
 */
export function landing(
  workflow: Workflow,
  skipped: readonly string[],
  ids: readonly string[],
  stays: (stepId: string) => boolean = () => false,
): string[] {
  const steps = ids.flatMap((id) => {
    const way = skipped.includes(id) && !stays(id) ? wayForward(workflow, id) : null
    return way ? landing(workflow, skipped, way.to, stays) : [id]
  })
  return [...new Set(steps)]
}

/** Whether an outcome starts parallel branches, itself or past the steps left out after it. */
export function splitsNext(task: TaskRecord, outcome: WorkflowOutcome | undefined): boolean {
  if (!outcome) return false
  if (outcome.to.length > 1) return true
  const [next] = outcome.to
  if (next === undefined || !isLeftOut(task, next)) return false
  return splitsNext(task, wayForward(task.workflow, next) ?? undefined)
}

/**
 * Whether parallel branches may come together at a step, or before it at steps nobody works in:
 * only the next step that does work can merge them, so nothing may split in between.
 */
function bringsTogether(workflow: Workflow, stepId: string, skipped: ReadonlySet<string>): boolean {
  const from = workflow.steps.filter((step) =>
    step.outcomes.some((o) => o.to.includes(stepId) && !isBackArrow(workflow, step.id, o)),
  )
  if (from.length > 1) return true
  return from.some(
    (step) =>
      (skipped.has(step.id) || step.by === 'you') && bringsTogether(workflow, step.id, skipped),
  )
}

/** Whether a step can be left out together with the ones that are already. */
export function canLeaveOut(
  workflow: Workflow,
  stepId: string,
  skipped: readonly string[],
): boolean {
  if (!canSkipStep(workflow, stepId, skipped)) return false
  const out = new Set(skipped).add(stepId)
  return ![...out].some(
    (id) => (wayForward(workflow, id)?.to.length ?? 0) > 1 && bringsTogether(workflow, id, out),
  )
}

/** Forgets that the task passed these steps, since it is before them again. */
export function forgetPassed(task: TaskRecord, stepIds: Iterable<string>): void {
  if (!task.passed) return
  for (const id of stepIds) delete task.passed[id]
  if (Object.keys(task.passed).length === 0) delete task.passed
}

/** Takes a step in again; where the task stands is the caller's to set. */
export function putBack(task: TaskRecord, stepId: string): void {
  forgetPassed(task, [stepId])
  if (task.skipped) task.skipped = task.skipped.filter((id) => id !== stepId)
}

/**
 * Whether the user changed the flow, by leaving steps out or by choosing an outcome anew: it may
 * then come to a step that no agent was asked to pick for.
 */
export function flowChanged(task: TaskRecord): boolean {
  return task.skipped !== undefined || task.rounds.some((round) => round.changed)
}

/** The names of the steps left out, in the workflow's order. */
export function leftOutNames(task: TaskRecord): string[] {
  return (task.skipped ?? [])
    .flatMap((id) => stepOf(task.workflow, id) ?? [])
    .sort((a, b) => task.workflow.steps.indexOf(a) - task.workflow.steps.indexOf(b))
    .map((step) => step.name)
}
