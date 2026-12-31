import type { StepState, TaskSummary } from '@shared/workflow'
import { StepRing, type RingStep } from '@renderer/components/ui/ring'

/** A segment's look: a step's state, or `off` for a step an ended task never reached. */
type Segment = StepState | 'off'

const STROKE: Record<Segment, string> = {
  done: 'stroke-(--thread-done)',
  running: 'stroke-(--thread-fox)',
  needs_you: 'stroke-warning',
  error: 'stroke-danger',
  waiting: 'stroke-(--shell-line-strong)',
  not_reached: 'stroke-(--shell-line-strong)',
  off: 'stroke-(--shell-faint)',
}

/** The segments of a task's ring, one per step in order; gray for one the user left out. */
function taskSegments(task: Pick<TaskSummary, 'steps' | 'status'>): Segment[] {
  const ended = task.status === 'dropped' || task.status === 'cancelled'
  return task.steps.map((step) => {
    if (step.skipped) return 'not_reached'
    return ended && step.state !== 'done' && step.state !== 'error' ? 'off' : step.state
  })
}

/**
 * A task's progress as the plan chip's ring draws a plan: a piece per step, green done, fox orange
 * running, amber waiting for you, red stuck, gray not reached.
 */
export function TaskRing({
  task,
  size = 14,
  gap,
  className,
}: {
  task: Pick<TaskSummary, 'steps' | 'status'>
  size?: number
  gap?: number
  className?: string
}) {
  const steps = taskSegments(task).map((segment): RingStep => ({
    state: segment === 'not_reached' ? 'waiting' : segment,
    look: STROKE[segment],
  }))
  return <StepRing steps={steps} size={size} gap={gap} className={className} />
}
