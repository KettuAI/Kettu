// Answering a person's step, also on a host from before 0.1.78, which knows only `tasks.answer`.

import type { HostParams } from './agent-host'
import { portErrorCode } from './port-rpc'
import { TASK_NOTE_CHARS, type TaskView, type WorkflowStep } from './workflow'

type StepInput = HostParams<'tasks.triggerInput'>
type StepAnswer = HostParams<'tasks.answer'>

/** The same answer the older way, or null when something in it would be lost. */
export function olderStepAnswer(
  step: Pick<WorkflowStep, 'outcomes'>,
  input: StepInput,
): StepAnswer | null {
  if (!input.roundId || (input.attachments?.length ?? 0) > 0) return null
  const text = input.text?.trim() || null
  const choice = input.choice?.trim() || null
  const outcome =
    input.outcome ??
    (choice && step.outcomes.some((o) => o.name === choice) ? choice : undefined) ??
    (step.outcomes.length === 1 ? step.outcomes[0]!.name : undefined)
  if (outcome === undefined) return null
  // As the newer host words the note, so the next step reads the same.
  const note = [choice !== outcome ? choice : null, text].filter(Boolean).join('\n\n')
  if (note.length > TASK_NOTE_CHARS) return null
  return { taskId: input.taskId, roundId: input.roundId, outcome, ...(note ? { note } : {}) }
}

/**
 * Sends the user's input for a person's step. A host that does not know the request yet gets it the
 * older way; when that does not hold all of it, its refusal is thrown and nothing was sent.
 */
export async function sendStepInput(
  step: Pick<WorkflowStep, 'outcomes'>,
  input: StepInput,
  send: {
    triggerInput(input: StepInput): Promise<TaskView>
    answer(answer: StepAnswer): Promise<TaskView>
  },
): Promise<TaskView> {
  try {
    return await send.triggerInput(input)
  } catch (error) {
    const older = portErrorCode(error) === 'unknown_method' ? olderStepAnswer(step, input) : null
    if (!older) throw error
    return send.answer(older)
  }
}
