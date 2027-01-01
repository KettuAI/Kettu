// The tool by which the agent of the conversation a task started from changes its course, when the
// user says so there: leave a step out, do one again, add a requirement, end it. The user decides,
// so it works only in a turn their own message set off; the engine checks each change as it does
// one made on the task's page.

import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js'
import {
  stepName,
  TASK_NOTE_CHARS,
  type StepState,
  type TaskView,
  type WorkflowStep,
} from '@shared/workflow'
import type { Caller } from '../artifacts/tools'
import { HostError } from '../errors'
import { currentLocale } from '../i18n'
import { formatDeliverableLine } from './completion-report'
import { cutShortState, halfwayLines } from './cut-short'
import type { TaskEngine } from './engine'
import type { ChangeOptions } from './flow-changes'
import { objectOf, result, text, WorkflowToolError } from './tool-input'

export const MANAGE_TASK_TOOL = 'manage_task'

const ACTIONS = [
  'skip_step',
  'restore_step',
  'redo_step',
  'add_requirement',
  'change_outcome',
  'finish_early',
  'stop',
] as const
type Action = (typeof ACTIONS)[number]
type Argument = 'step_id' | 'text' | 'outcome'

/** What an action takes besides the task, and whether it needs it. */
const TAKES: Record<Action, Partial<Record<Argument, 'needed' | 'optional'>>> = {
  skip_step: { step_id: 'needed' },
  restore_step: { step_id: 'needed' },
  redo_step: { step_id: 'needed', text: 'optional' },
  add_requirement: { text: 'needed' },
  change_outcome: { step_id: 'needed', outcome: 'needed', text: 'optional' },
  finish_early: {},
  stop: {},
}

const CHARS: Record<Argument, number> = { step_id: 64, text: TASK_NOTE_CHARS, outcome: 60 }

export const MANAGE_TASK: Tool = {
  name: MANAGE_TASK_TOOL,
  title: 'Change a workflow task',
  description:
    'Changes the course of a Kettu workflow task that started from this conversation, when the ' +
    'user has just asked for it here. Refused in a turn that anyone else set off. Answers with ' +
    'the state the task is in then. Not for background commands.',
  inputSchema: {
    type: 'object',
    properties: {
      task_id: {
        type: 'string',
        minLength: 1,
        maxLength: 64,
        description: 'Task id from list_tasks.',
      },
      action: {
        type: 'string',
        enum: [...ACTIONS],
        description:
          'skip_step: leave a step out. restore_step: take it in again. redo_step: do a step ' +
          'again, with what must change in text. add_requirement: tell the steps at work and the ' +
          'later ones; what a finished step did changes only with redo_step. change_outcome: ' +
          'give a finished step another of its outcomes. finish_early: good as it is, end the ' +
          'task as done. stop: cancel it.',
      },
      step_id: {
        type: 'string',
        maxLength: CHARS.step_id,
        description: 'Step id from get_task, for the actions on a step.',
      },
      text: {
        type: 'string',
        maxLength: CHARS.text,
        description: "The requirement, or why, in the user's words.",
      },
      outcome: {
        type: 'string',
        maxLength: CHARS.outcome,
        description: "One of the step's outcomes from get_task, for change_outcome.",
      },
    },
    required: ['task_id', 'action'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
}

export interface ManageTaskDeps {
  /** Whether the user's own message set off the turn the session runs, with nobody else's in it. */
  startedByUser(sessionId: string): boolean
  engine(): Pick<
    TaskEngine,
    'get' | 'skipStep' | 'retriggerStep' | 'note' | 'changeOutcome' | 'finishEarly' | 'cancel'
  >
}

type Engine = ReturnType<ManageTaskDeps['engine']>

const STATES: Record<StepState, string> = {
  not_reached: 'not started',
  waiting: 'waiting to start',
  running: 'at work',
  needs_you: 'waiting for the user',
  error: 'cannot go on without the user',
  done: 'done',
}

/** Where the task stands, for the agent to tell the user what is so. */
function stateOf(view: TaskView): { text: string; task: Record<string, unknown> } {
  const locale = currentLocale()
  const steps = view.steps.map((step) => {
    const cutShort = cutShortState(step)
    let state = STATES[step.state]
    if (cutShort) state = cutShort
    else if (step.heldByUser) state = 'held until the user lets it go on'
    else if (step.state === 'not_reached' && view.status !== 'running') state = 'not done'
    return {
      id: step.id,
      name: stepName(view.workflow, step.id, locale),
      state,
      ...(step.question ? { asks: step.question } : {}),
      ...(step.did ? { did: step.did } : {}),
    }
  })
  const status =
    view.status === 'done' && view.endedEarly ? 'done, ended early by the user' : view.status
  const lines = steps.map(
    ({ id, name, state, asks, did }) =>
      `- ${name} (${id}): ${state}${asks ? `, asks: ${asks}` : ''}${did ? `. ${did}` : ''}`,
  )
  lines.push(...halfwayLines(view, (step) => stepName(view.workflow, step.id, locale)))
  const deliverables = view.status === 'running' ? [] : (view.deliverables ?? [])
  if (view.result) lines.push(`Result: ${view.result}`)
  if (deliverables.length > 0) {
    lines.push('Deliverables:', ...deliverables.map(formatDeliverableLine))
  }
  return {
    text: `Now the task "${view.title}" is ${status}:\n${lines.join('\n')}`,
    task: {
      id: view.id,
      title: view.title,
      status: view.status,
      ...(view.endedEarly ? { ended_early: true } : {}),
      ...(view.result ? { result: view.result } : {}),
      steps,
      ...(deliverables.length > 0 ? { deliverables } : {}),
    },
  }
}

/** The answer says how the task stands, so an end it brings about is not reported once more. */
const ANSWERED: ChangeOptions = { answered: true }

const NO_REPORT =
  'The task has ended with that. Kettu sends no report of it here, so tell the user now how it ' +
  'ended, as it stands below.'

function refusal(message: string): WorkflowToolError {
  return new WorkflowToolError('not_allowed', message)
}

function actionOf(value: unknown): Action {
  const action = ACTIONS.find((name) => name === value)
  if (!action) {
    throw new WorkflowToolError('invalid', `action must be one of: ${ACTIONS.join(', ')}.`)
  }
  return action
}

/** The arguments of an action; one it does not take is refused rather than dropped unseen. */
function argumentsOf(
  o: Record<string, unknown>,
  action: Action,
): Partial<Record<Argument, string>> {
  const taken: Partial<Record<Argument, string>> = {}
  for (const key of ['step_id', 'text', 'outcome'] as const) {
    const need = TAKES[action][key]
    const value = text(o, key, CHARS[key], need === 'needed')?.trim()
    if (!value) continue
    if (!need) throw new WorkflowToolError('invalid', `${action} takes no ${key}.`)
    taken[key] = value
  }
  return taken
}

/** Makes the change and says what it was; throws when it cannot be made. */
async function change(
  engine: Engine,
  view: TaskView,
  action: Action,
  args: Partial<Record<Argument, string>>,
  step: WorkflowStep | null,
): Promise<{ said: string; view: TaskView }> {
  const { text: words = '', outcome = '' } = args
  const id = step?.id ?? ''
  const name = step ? `"${stepName(view.workflow, id, currentLocale())}"` : ''
  const ended = view.status !== 'running'
  switch (action) {
    case 'skip_step':
      return {
        said: `${name} is left out.`,
        view: await engine.skipStep(view.id, id, true, ANSWERED),
      }
    case 'restore_step':
      return {
        said: `${name} is part of the task again.`,
        view: await engine.skipStep(view.id, id, false),
      }
    case 'redo_step':
      if (!view.rounds.some((round) => round.stepId === id)) {
        const left = view.steps.some((other) => other.id === id && other.skipped)
        throw refusal(
          left
            ? `${name} was left out and never begun; restore_step takes it in again.`
            : `${name} has not begun, so there is nothing to do again. add_requirement reaches it.`,
        )
      }
      if (step?.by === 'you' && words) {
        throw refusal(
          `${name} is the user's own step, which only they answer. Without text it is opened for ` +
            'them again.',
        )
      }
      return {
        said: `${name} is done again${words ? ', with that requirement' : ''}.`,
        view: await engine.retriggerStep(view.id, {
          stepId: id,
          ...(words ? { text: words } : {}),
        }),
      }
    case 'add_requirement':
      if (ended) {
        throw refusal(
          'The task has ended, so no step is left to follow it. redo_step with the requirement ' +
            'does a step again.',
        )
      }
      return {
        said:
          'The requirement is noted, and the steps at work and the later ones are told. Finished ' +
          'steps stay as they are; redo_step with the requirement does one again.',
        view: await engine.note(view.id, words),
      }
    case 'change_outcome': {
      const after = await engine.changeOutcome(view.id, id, outcome, words || null, ANSWERED)
      const goesOn = after.status === 'running' ? ', and the task goes on from there' : ''
      return { said: `${name} now has the outcome "${outcome}"${goesOn}.`, view: after }
    }
    case 'finish_early':
      return {
        said: 'The task is ended as done, as it is.',
        view: await engine.finishEarly(view.id, ANSWERED),
      }
    case 'stop':
      if (ended) throw refusal('The task had ended already.')
      return {
        said: 'The task is stopped. What its steps did so far stays.',
        view: await engine.cancel(view.id),
      }
  }
}

export async function manageTask(
  deps: ManageTaskDeps | undefined,
  caller: Caller,
  input: unknown,
): Promise<CallToolResult> {
  if (!deps || caller.external || caller.subagent) {
    throw refusal('Workflow tasks cannot be changed from here.')
  }
  const o = objectOf(input, ['task_id', 'action', 'step_id', 'text', 'outcome'])
  const taskId = text(o, 'task_id', 64, true)!.trim()
  const action = actionOf(o.action)
  const args = argumentsOf(o, action)
  if (!deps.startedByUser(caller.sessionId)) {
    throw refusal(
      'Nothing was changed: the user must say it themselves, in a message of their own here. ' +
        'Another session, a Bot, a routine or Kettu set off this turn or wrote into it, and none ' +
        'of them decides for the user. Tell the user what was asked for and leave it to them.',
    )
  }
  const engine = deps.engine()
  let view: TaskView
  try {
    view = engine.get(taskId)
  } catch {
    throw new WorkflowToolError('not_found', `Workflow task "${taskId}" was not found.`)
  }
  if (view.from?.sessionId !== caller.sessionId) {
    throw refusal(
      'Nothing was changed: this task did not start from this conversation. The user can change ' +
        "it on the task's page or in the conversation it started from.",
    )
  }
  let step: WorkflowStep | null = null
  if (args.step_id) {
    step = view.workflow.steps.find((s) => s.id === args.step_id) ?? null
    if (!step) {
      const ids = view.workflow.steps.map((s) => s.id).join(', ')
      throw new WorkflowToolError('not_found', `No step "${args.step_id}". Its steps: ${ids}.`)
    }
  }
  try {
    const changed = await change(engine, view, action, args, step)
    const now = stateOf(changed.view)
    const said =
      action !== 'stop' && changed.view.status !== 'running'
        ? `${changed.said} ${NO_REPORT}`
        : changed.said
    return result(`${said}\n${now.text}`, { action, changed: true, task: now.task })
  } catch (error) {
    // The engine and the checks above refuse before they change anything.
    if (!(error instanceof HostError) && !(error instanceof WorkflowToolError)) throw error
    const now = stateOf(engine.get(taskId))
    return result(
      `Nothing was changed. ${error.message}\n${now.text}`,
      { action, changed: false, message: error.message, task: now.task },
      true,
    )
  }
}
