// What the card of a started workflow shows of its steps: how each stands, which one the title
// tells of, and which ones a long workflow keeps folded.

import {
  normalizeHeldByUser,
  type TaskStatus,
  type TaskStepSummary,
  type TaskSummary,
} from '@shared/workflow'

/** `cut` is a step that is not done and will not be: left out, or its workflow ended before it. */
export type StepLook = 'done' | 'run' | 'ask' | 'bad' | 'held' | 'wait' | 'cut'

/** Up to this many steps every one has its row. */
const ALL_SHOWN = 6

export const ended = (status: TaskStatus): boolean => status !== 'running'

export function stepLook(step: TaskStepSummary, over: boolean): StepLook {
  if (step.skipped) return 'cut'
  if (step.state === 'done') return 'done'
  if (over) return 'cut'
  if (normalizeHeldByUser(step.heldByUser) !== null) return 'held'
  if (step.state === 'running') return 'run'
  if (step.state === 'needs_you') return 'ask'
  return step.state === 'error' ? 'bad' : 'wait'
}

/** What waits for the user comes before what is only at work. */
const FIRST = ['ask', 'bad', 'held', 'run'] as const

export interface RunFocus {
  look: (typeof FIRST)[number]
  /** The steps that stand so, in order; none between two steps. */
  steps: TaskStepSummary[]
  /** The place of the first of them among the steps that are not left out, from 1. */
  at: number
  total: number
}

/** What a running workflow's title tells of. */
export function runFocus(task: Pick<TaskSummary, 'steps' | 'status'>): RunFocus {
  const counted = task.steps.filter((step) => !step.skipped)
  const looks = counted.map((step) => stepLook(step, ended(task.status)))
  const look = FIRST.find((one) => looks.includes(one)) ?? 'run'
  const steps = counted.filter((_, i) => looks[i] === look)
  const first = steps[0] ? counted.indexOf(steps[0]) : looks.indexOf('wait')
  return { look, steps, at: first < 0 ? counted.length : first + 1, total: counted.length }
}

/**
 * How many rows a long workflow folds at its start and at its end: all but the last of the steps
 * done so far, and all but the next of the ones not begun.
 */
export function foldedEnds(looks: readonly StepLook[]): { before: number; after: number } {
  if (looks.length <= ALL_SHOWN) return { before: 0, after: 0 }
  const begun = looks.findIndex((look) => look !== 'done' && look !== 'cut')
  const head = begun < 0 ? looks.length : begun
  const before = looks.slice(0, head).lastIndexOf('done')
  let tail = looks.length
  while (tail > head && (looks[tail - 1] === 'wait' || looks[tail - 1] === 'cut')) tail--
  const next = looks.indexOf('wait', tail)
  const after = next < 0 ? 0 : looks.length - next - 1
  return { before: before > 1 ? before : 0, after: after > 1 ? after : 0 }
}

/** How long a step's latest round took; null while it has not ended. */
export function stepTook(
  step: Pick<TaskStepSummary, 'startedAt' | 'roundStartedAt' | 'endedAt'>,
): number | null {
  const from = step.roundStartedAt ?? step.startedAt
  return from === null || step.endedAt === null ? null : Math.max(0, step.endedAt - from)
}

/** From the first of these steps' start to the last one's end; null when none of them ran. */
export function stepsTook(steps: readonly TaskStepSummary[]): number | null {
  const from = steps.flatMap((step) => step.startedAt ?? [])
  const to = steps.flatMap((step) => step.endedAt ?? [])
  return from.length === 0 || to.length === 0
    ? null
    : Math.max(0, Math.max(...to) - Math.min(...from))
}
