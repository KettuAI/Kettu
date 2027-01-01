// Pure state resolvers for workflow stop controls and step composer tray visibility.

import {
  normalizeHeldByUser,
  type HeldByUser,
  type TaskStatus,
  type TaskStepSummary,
  type TaskSummary,
  type TaskView,
} from '@shared/workflow'
import {
  composerRunState,
  type ComposerRunInput,
} from '@renderer/features/session/composer/composer-state'

export type WorkflowStepTrayMode = HeldByUser | 'cancelled'

/**
 * Resolves the step currently held, running, awaiting attention, or furthest started, with its
 * place among the steps the user did not leave out.
 */
export function activeWorkflowStep(task: Pick<TaskSummary, 'steps' | 'at'>): {
  step: TaskStepSummary
  index: number
} | null {
  const kept = task.steps.filter((step) => !step.skipped)
  const started = task.steps.slice(0, task.at ?? 0).filter((step) => !step.skipped)
  const step =
    kept.find((s) => normalizeHeldByUser(s.heldByUser) !== null) ??
    kept.find((s) => s.state === 'running') ??
    kept.find((s) => s.state === 'needs_you' || s.state === 'error') ??
    started.at(-1)
  return step ? { step, index: kept.indexOf(step) + 1 } : null
}

/**
 * Whether `sessionId` (working on `stepId`) is currently held by the user while its workflow is
 * still running. Returns null on older hosts that omit `heldByUser`.
 */
export function stepHeldState(
  task: TaskSummary | undefined,
  view: TaskView | undefined,
  sessionId: string,
  stepId: string,
): HeldByUser | null {
  if (!task || task.status !== 'running') return null
  if (view && view.updatedAt >= task.updatedAt) {
    const round = view.rounds.findLast((item) => item.sessionId === sessionId)
    if (round) {
      if (round.state !== 'working' && round.state !== 'picking') return null
      return normalizeHeldByUser(round.heldByUser)
    }
  }
  const step = task.steps.find((item) => item.id === stepId)
  if (!step || step.sessionId !== sessionId) return null
  return normalizeHeldByUser(step.heldByUser)
}

/**
 * Resolves the workflow step composer tray mode, or null when the row should stay hidden:
 * - `cancelled`: always shown once the workflow has stopped, even while a turn is running.
 * - `stopped` / `talking`: hidden while the step session is actively running a turn (using the
 *   same check as the composer stop button), so follow-up replies do not offer a duplicate retry.
 */
export function resolveWorkflowStepTrayMode({
  taskStatus,
  held,
  sessionRun,
}: {
  taskStatus: TaskStatus
  held: HeldByUser | null
  sessionRun: ComposerRunInput
}): WorkflowStepTrayMode | null {
  if (taskStatus === 'cancelled') return 'cancelled'
  if (!held) return null
  if (composerRunState(sessionRun).showStopWhenEmpty) return null
  return held
}

/**
 * Whether the step session's top bar should show the "Stop workflow" chip: shown whenever the
 * workflow is running and the composer tray row is not currently visible (including while a held
 * step is actively running a follow-up turn, so there is never a gap without a stop control).
 */
export function showWorkflowStepHeaderStop({
  taskStatus,
  held,
  sessionRun,
}: {
  taskStatus: TaskStatus
  held: HeldByUser | null
  sessionRun: ComposerRunInput
}): boolean {
  if (taskStatus !== 'running') return false
  return resolveWorkflowStepTrayMode({ taskStatus, held, sessionRun }) === null
}
