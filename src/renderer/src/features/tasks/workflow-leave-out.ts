// Leaving a step of a running workflow out, bringing it back, ending the workflow early and
// changing a finished step's outcome: what may be offered, where it leads and the requests.

import { create } from 'zustand'
import { hostIsSince } from '@shared/project-menu'
import {
  canSkipStep,
  isBackArrow,
  wayForward,
  WORKFLOW_FORMAT,
  type StepState,
  type TaskSummary,
  type TaskView,
  type Workflow,
  type WorkflowOutcome,
} from '@shared/workflow'
import { useProjectHostVersion } from '@renderer/features/sidebar/project-menu-model'
import { host, taskHost } from '@renderer/lib/host'
import { taskFrom, useTasksStore } from '@renderer/stores/tasks'
import { useThreadsStore } from '@renderer/stores/threads'

/** The first Kettu whose host takes `tasks.skipStep` and its siblings, and `skip` at a start. */
const WORKFLOW_LEAVE_OUT_SINCE = '0.2.4'

/** Whether the host at `hostId` can leave steps out, end early and change an outcome. */
export function useHostSupportsWorkflowLeaveOut(hostId: string | null): boolean {
  return hostIsSince(useProjectHostVersion(hostId), WORKFLOW_LEAVE_OUT_SINCE)
}

/**
 * Whether a task the conversation started still runs, and its agent can change it: a host that
 * leaves steps out also gives the agent the tool for it. An older one's agent only answers.
 */
export function useStartedTask(
  sessionId: string,
  hostId: string | null,
): 'running' | 'changeable' | null {
  const running = useTasksStore((s) => taskFrom(s.summaries, sessionId)?.status === 'running')
  const changeable = useHostSupportsWorkflowLeaveOut(hostId)
  return running ? (changeable ? 'changeable' : 'running') : null
}

/** The steps the user left out of a task. */
export function skippedStepIds(task: Pick<TaskSummary, 'steps'>): Set<string> {
  return new Set(task.steps.filter((step) => step.skipped).map((step) => step.id))
}

/**
 * The task's workflow: the view's, or while that is still being read one with only the arrows the
 * summary lists, so a menu knows its items when it opens. Null from a host that lists no arrows.
 */
export function workflowOfTask(task: TaskSummary, view: TaskView | undefined): Workflow | null {
  if (view) return view.workflow
  const edges = task.edges
  if (!edges?.length) return null
  return {
    format: WORKFLOW_FORMAT,
    name: task.workflowName,
    description: '',
    when: '',
    sendBackLimit: 0,
    locales: {},
    steps: task.steps.map((step) => ({
      id: step.id,
      name: step.name,
      by: step.mode === 'input' ? 'you' : 'agent',
      prompt: '',
      handIn: 'note',
      youReview: false,
      reviewOf: [],
      outcomes: edges
        .filter((edge) => edge.from === step.id)
        .map(({ outcome, to, end, limit }) => ({
          name: outcome,
          to,
          end: end ?? null,
          limit: limit ?? null,
        })),
      tools: { mcp: [], skills: [] },
      hint: '',
    })),
  }
}

/**
 * A workflow as its flowchart draws it: a step left out keeps its place and only its way forward,
 * and an arrow back is drawn while both of its ends remain, or once the task took it. A step the
 * user reviews says so on its node, not with an arrow to itself.
 */
export function workflowToDraw(
  workflow: Workflow,
  leftOut: ReadonlySet<string>,
  taken: (stepId: string, outcome: string) => boolean = () => false,
): Workflow {
  return {
    ...workflow,
    steps: workflow.steps.map((step) => {
      const forward = leftOut.has(step.id) ? wayForward(workflow, step.id) : null
      const outcomes = step.outcomes.flatMap((outcome) => {
        if (leftOut.size === 0 || taken(step.id, outcome.name)) return [outcome]
        if (leftOut.has(step.id)) return outcome === forward ? [outcome] : []
        if (!isBackArrow(workflow, step.id, outcome)) return [outcome]
        const to = outcome.to.filter((id) => !leftOut.has(id))
        return to.length > 0 ? [{ ...outcome, to }] : []
      })
      return { ...step, youReview: false, outcomes }
    }),
  }
}

/** Whether a running task's step can be left out now: it is not done, and the task can pass it. */
export function canSkipTaskStep(
  task: TaskSummary,
  view: TaskView | undefined,
  stepId: string,
): boolean {
  if (task.status !== 'running') return false
  const step = task.steps.find((s) => s.id === stepId)
  if (!step || step.state === 'done' || step.skipped) return false
  const workflow = workflowOfTask(task, view)
  return workflow !== null && canSkipStep(workflow, stepId, skippedStepIds(task))
}

/** Whether a task can end here as done, which takes a finished step: without one, it is a stop. */
export function canFinishTaskEarly(task: TaskSummary): boolean {
  return task.status === 'running' && task.steps.some((s) => s.state === 'done' && !s.skipped)
}

/** The steps an arrow to `to` leads to, past those left out; none when the task ends there. */
export function stepsReached(
  workflow: Workflow,
  to: readonly string[],
  skipped: ReadonlySet<string>,
): string[] {
  const reached: string[] = []
  const seen = new Set<string>()
  const queue = [...to]
  for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
    if (seen.has(id)) continue
    seen.add(id)
    if (skipped.has(id)) queue.push(...(wayForward(workflow, id)?.to ?? []))
    else reached.push(id)
  }
  return reached
}

/** The steps a task goes on to when `stepId` is left out too; none when it ends there. */
export function stepsAfterSkip(task: TaskSummary, workflow: Workflow, stepId: string): string[] {
  return stepsReached(workflow, [stepId], skippedStepIds(task).add(stepId))
}

const AT_WORK = new Set<StepState>(['running', 'needs_you', 'error'])

/**
 * What a running task does since `stepId` was left out: the steps after it that are at work, or
 * whichever are, such as another branch their join waits for, and the steps after it until any is.
 */
export function stepsSinceSkip(task: TaskSummary, workflow: Workflow, stepId: string): string[] {
  const after = stepsAfterSkip(task, workflow, stepId)
  const atWork = task.steps
    .filter((step) => !step.skipped && AT_WORK.has(step.state))
    .map((step) => step.id)
  const next = after.filter((id) => atWork.includes(id))
  return next.length > 0 ? next : atWork.length > 0 ? atWork : after
}

/**
 * The steps at work past `stepId`, which stop when the task goes on from it again: those the
 * arrows in `outcomes` lead to, up to where they come back to it.
 */
function atWorkPast(
  view: TaskView,
  stepId: string,
  outcomes: readonly WorkflowOutcome[],
): string[] {
  const { workflow, steps } = view
  const seen = new Set<string>()
  const queue = outcomes.flatMap((outcome) => outcome.to)
  for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
    if (id === stepId || seen.has(id)) continue
    seen.add(id)
    const from = id
    const step = workflow.steps.find((s) => s.id === from)
    for (const outcome of step?.outcomes ?? []) {
      if (!isBackArrow(workflow, from, outcome)) queue.push(...outcome.to)
    }
  }
  return steps
    .filter((step) => seen.has(step.id) && !step.skipped && AT_WORK.has(step.state))
    .map((step) => step.id)
}

/** The steps that stop when a step left out comes back; none while the task has yet to reach it. */
export function stoppedByBringBack(view: TaskView, stepId: string): string[] {
  const forward = wayForward(view.workflow, stepId)
  return forward ? atWorkPast(view, stepId, [forward]) : []
}

/** The steps that stop when a finished step's outcome changes from `outcome` to another. */
export function stoppedByOutcomeChange(
  view: TaskView,
  stepId: string,
  outcome: string | null,
): string[] {
  const step = view.workflow.steps.find((s) => s.id === stepId)
  return atWorkPast(view, stepId, step?.outcomes.filter((o) => o.name === outcome) ?? [])
}

function requestTask(taskId: string, send: () => Promise<TaskView>): Promise<TaskView> {
  return useTasksStore.getState().request(taskHost(taskId), send)
}

/** Leaves a step out, or brings it back. */
export function skipStep(taskId: string, stepId: string, skip: boolean): Promise<TaskView> {
  return requestTask(taskId, () => host('tasks.skipStep', { taskId, stepId, skip }))
}

/** Ends a task here, as done. */
export function finishEarly(taskId: string): Promise<TaskView> {
  return requestTask(taskId, () => host('tasks.finishEarly', { taskId }))
}

/** Changes the outcome of a step's finished round, from where the task goes on again. */
export function changeOutcome(
  taskId: string,
  stepId: string,
  outcome: string,
  note: string,
): Promise<TaskView> {
  const said = note.trim()
  return requestTask(taskId, () =>
    host('tasks.changeOutcome', { taskId, stepId, outcome, ...(said ? { note: said } : {}) }),
  )
}

/** The user's last message in a session. */
function lastUserEntry(
  replicas: ReturnType<typeof useThreadsStore.getState>['replicas'],
  sessionId: string,
): string | null {
  const thread = replicas[sessionId]?.state
  return thread?.order.findLast((id) => thread.byId[id]?.kind === 'user') ?? null
}

/** By session, the user's last message when they left its step out: what the tray row tells of. */
const useJustSkipped = create<Record<string, { after: string | null }>>()(() => ({}))

/** The step of `sessionId` was just left out: the row above its composer says so. */
export function noteSkipped(sessionId: string): void {
  const after = lastUserEntry(useThreadsStore.getState().replicas, sessionId)
  useJustSkipped.setState({ [sessionId]: { after } })
}

export function forgetSkipped(sessionId: string): void {
  if (!(sessionId in useJustSkipped.getState())) return
  useJustSkipped.setState(
    (state) => Object.fromEntries(Object.entries(state).filter(([id]) => id !== sessionId)),
    true,
  )
}

/** Whether the user left the session's step out and has sent nothing in it since. */
export function useSkippedJustNow(sessionId: string): boolean {
  const note = useJustSkipped((s) => s[sessionId])
  const last = useThreadsStore((s) => (note ? lastUserEntry(s.replicas, sessionId) : null))
  return note !== undefined && note.after === last
}
