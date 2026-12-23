// What an agent hears when the task cannot end yet because its branch does not merge.

import type { RoundRecord, TaskRecord } from './model'

/** Why the end was refused, with the files, the folder and what to do before reporting again. */
export function endMergeRefusal(task: TaskRecord, round: RoundRecord): string {
  const ending = task.ending
  if (!ending) return 'Kettu could not finish merging your branch. Report again.'
  const folder = task.lanes.find((lane) => lane.id === 'main')?.worktree?.path ?? task.projectPath
  const files = ending.conflicts.map((file) => `\`${file}\``).join(', ')
  if (ending.roundId !== round.id) {
    const other = task.rounds.find((r) => r.id === ending.roundId)
    const step = task.workflow.steps.find((s) => s.id === other?.stepId)
    return (
      `The task has not ended: the step "${step?.name ?? ending.lane}" is still resolving a merge ` +
      `in \`${folder}\`. Leave that merge alone, and report again once it is committed.`
    )
  }
  const why = files
    ? `merging your branch into the task's folder \`${folder}\` conflicts in ${files}. ` +
      'Resolve the conflicts in that folder, keeping what both sides meant, and commit the merge there'
    : `merging your branch into the task's folder \`${folder}\` failed: ` +
      `${ending.error ?? 'unknown error'} Fix that in the folder`
  return `The task has not ended and your step is still open: ${why}. Then report again, and Kettu goes on ending the task.`
}
