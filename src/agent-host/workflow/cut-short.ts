// A step that was stopped before it was done: how it is recognized, and what the agent tools and
// the completion report say of it, so that nobody takes its work for not done.

import type { TaskStepSummary, TaskView } from '@shared/workflow'
import type { RoundRecord } from './model'

/** Whether anyone worked in a round, or handed something in; one that was only queued has not. */
export function begun(round: Pick<RoundRecord, 'startedAt' | 'outcome'>): boolean {
  return round.startedAt !== null || round.outcome !== null
}

/**
 * Whether the agent that last worked on a step was stopped before it handed anything in, or was to
 * do again what it had.
 */
export function stoppedHalfway(rounds: readonly RoundRecord[]): boolean {
  const last = rounds.findLast(begun)
  if (!last?.by) return false
  return last.notRedone === true || (last.state === 'stopped' && last.outcome === null)
}

/** What became of a step the user left out or that was stopped halfway; null for any other. */
export function cutShortState(step: TaskStepSummary): string | null {
  const words = [
    ...(step.skipped ? ['left out by the user'] : []),
    ...(step.stoppedHalfway ? ['stopped halfway'] : []),
  ]
  return words.length > 0 ? words.join(', ') : null
}

/** A step's state for the tools that list a task; `undefined` is a step the task never came to. */
export function toolStepState(step: TaskStepSummary | undefined): string {
  return step?.stoppedHalfway ? 'stopped_halfway' : (step?.state ?? 'not_reached')
}

function folderOf(view: TaskView, stepId: string): string {
  const round = view.rounds.findLast((r) => r.stepId === stepId && begun(r))
  if (round?.hostId) return `its folder on ${round.hostName ?? round.hostId}`
  if (round?.branch && round.branch !== view.branch) {
    return `its own folder, on the branch ${round.branch}`
  }
  return `the task's folder (${view.worktreePath ?? view.projectPath})`
}

/** Whether a step that a task ended early cut short had handed something in the time before. */
function wasRedone(view: TaskView, step: TaskStepSummary): boolean {
  if (!view.endedEarly || step.skipped) return false
  return view.rounds.some((r) => r.stepId === step.id && r.state === 'done')
}

/** A line for each step that was stopped halfway, with where its changes are. */
export function halfwayLines(view: TaskView, nameOf: (step: TaskStepSummary) => string): string[] {
  return view.steps
    .filter((step) => step.stoppedHalfway)
    .map((step) => {
      const how = wasRedone(view, step)
        ? 'was to be done again and was stopped before it handed anything in anew, so what it ' +
          'had handed in before does not count.'
        : 'was stopped halfway, before it handed anything in.'
      return (
        `"${nameOf(step)}" ${how} What it had changed by then stayed in ` +
        `${folderOf(view, step.id)}, uncommitted.`
      )
    })
}
