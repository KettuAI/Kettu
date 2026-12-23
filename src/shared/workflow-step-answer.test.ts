import { describe, expect, it } from 'vitest'
import { TASK_NOTE_CHARS, type TaskView, type WorkflowOutcome } from './workflow'
import { sendStepInput } from './workflow-step-answer'

const outcome = (name: string) => ({ name }) as WorkflowOutcome
const step = { outcomes: [outcome('Approve'), outcome('Reject')] }
const base = { taskId: 't', stepId: 'gate', roundId: 'r' }

/** A host from before 0.1.78, which refuses the newer request. */
function olderHost() {
  const answers: unknown[] = []
  const refusal = { code: 'unknown_method', message: 'Unknown method "tasks.triggerInput"' }
  return {
    answers,
    refusal,
    triggerInput: () => Promise.reject(refusal),
    answer: (params: unknown) => {
      answers.push(params)
      return Promise.resolve({ id: 't' } as TaskView)
    },
  }
}

describe('answering a person step on an older host (#9779)', () => {
  it('sends an outcome, a choice and a text the older way', async () => {
    const host = olderHost()
    await sendStepInput(step, { ...base, outcome: 'Reject', text: ' Fix it ' }, host)
    await sendStepInput(step, { ...base, choice: 'Approve' }, host)
    await sendStepInput(
      { outcomes: [outcome('Done')] },
      { ...base, choice: 'Blue', text: 'x' },
      host,
    )
    expect(host.answers).toEqual([
      { taskId: 't', roundId: 'r', outcome: 'Reject', note: 'Fix it' },
      { taskId: 't', roundId: 'r', outcome: 'Approve' },
      { taskId: 't', roundId: 'r', outcome: 'Done', note: 'Blue\n\nx' },
    ])
  })

  it('sends nothing when the older way would lose some of it', async () => {
    const host = olderHost()
    const attachments = [{ kind: 'file' as const, name: 'a.txt', attachmentId: 'a' }]
    for (const input of [
      { ...base, outcome: 'Approve', attachments },
      { ...base, outcome: 'Approve', text: 'x'.repeat(TASK_NOTE_CHARS + 1) },
      { ...base, text: 'no outcome chosen' },
    ]) {
      await expect(sendStepInput(step, input, host)).rejects.toBe(host.refusal)
    }
    expect(host.answers).toEqual([])
  })

  it('does not answer again when a host that knows the request fails', async () => {
    const host = olderHost()
    const failed = { code: 'timeout', message: 'late' }
    host.triggerInput = () => Promise.reject(failed)
    await expect(sendStepInput(step, { ...base, outcome: 'Approve' }, host)).rejects.toBe(failed)
    expect(host.answers).toEqual([])
  })
})
