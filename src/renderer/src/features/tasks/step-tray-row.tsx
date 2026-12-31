import { useEffect, useRef, useState } from 'react'
import { ArrowRightDoubleIcon, PauseCircleIcon, StopCircleIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { SessionView } from '@shared/thread'
import type { TaskSummary, TaskView } from '@shared/workflow'
import { toast } from '@renderer/components/ui/toast'
import { Glyph } from '@renderer/features/shell/glyph'
import { errorMessage, taskHost } from '@renderer/lib/host'
import { sessionArchived, useSessionsStore } from '@renderer/stores/sessions'
import { useTasksStore } from '@renderer/stores/tasks'
import { openTask } from '@renderer/stores/view'
import { openStepSession, stepTitle, taskStepTitle } from './model'
import { useTaskView } from './use-task'
import {
  canSkipTaskStep,
  forgetSkipped,
  noteSkipped,
  skipStep,
  stepsSinceSkip,
  useHostSupportsWorkflowLeaveOut,
  useSkippedJustNow,
  workflowOfTask,
} from './workflow-leave-out'
import {
  cancelWorkflowNow,
  navigateToWorkflowOrigin,
  resolveWorkflowStepTrayMode,
  retryHeldStep,
  stepHeldState,
} from './workflow-stop'

/**
 * Quiet single-row composer tray for a workflow step session:
 * - Held (`stopped`): offers Skip this step where it can be, Keep going and primary Stop workflow
 *   (no extra confirmation).
 * - Held (`talking` or unrecognized): offers Stop workflow and primary Keep going.
 * - Just left out: says where the workflow went on, with Undo and the way there, until the user
 *   sends another message or leaves.
 * - Workflow stopped (`cancelled`): confirms chatting stays available with Back to the conversation
 *   when the workflow started from one.
 */
export function WorkflowStepTrayRow({
  sessionId,
  session,
}: {
  sessionId: string
  session: Pick<SessionView, 'status' | 'waitingBackground' | 'heldOutside'>
}) {
  const { t } = useTranslation('tasks')
  const taskRef = useSessionsStore((s) => s.byId[sessionId]?.task ?? null)
  const archived = useSessionsStore((s) => sessionArchived(s.byId, sessionId))
  const taskId = taskRef && !archived ? taskRef.taskId : ''
  const task = useTasksStore((s) => (taskId ? s.summaries[taskId] : undefined))
  const { view } = useTaskView(taskId, Boolean(taskId && task))
  const inFlightRef = useRef(false)
  const [busy, setBusy] = useState<'skip' | 'retry' | 'cancel' | null>(null)
  const canLeaveOut = useHostSupportsWorkflowLeaveOut(taskHost(taskId))
  const skippedJustNow = useSkippedJustNow(sessionId)
  useEffect(() => () => forgetSkipped(sessionId), [sessionId])

  if (!taskRef || archived || !task) return null

  if (
    skippedJustNow &&
    task.status !== 'cancelled' &&
    task.steps.some((item) => item.id === taskRef.stepId && item.skipped)
  ) {
    return <SkippedRow task={task} view={view} stepId={taskRef.stepId} canUndo={canLeaveOut} />
  }

  const held = stepHeldState(task, view, sessionId, taskRef.stepId)
  const mode = resolveWorkflowStepTrayMode({
    taskStatus: task.status,
    held,
    sessionRun: {
      status: session.status,
      waitingBackground: session.waitingBackground,
      heldOutside: session.heldOutside === true,
    },
  })

  if (!mode) return null

  const stepSummary = task.steps.find((item) => item.id === taskRef.stepId)
  const step = stepTitle(
    view?.workflow,
    taskRef.stepId,
    stepSummary?.displayName ?? stepSummary?.name ?? taskRef.stepName ?? taskRef.stepId,
  )
  const hasOrigin = Boolean(task.from?.sessionId)

  const handleSkip = async () => {
    if (inFlightRef.current) return
    inFlightRef.current = true
    setBusy('skip')
    try {
      await skipStep(task.id, taskRef.stepId, true)
      noteSkipped(sessionId)
    } catch (error) {
      toast(errorMessage(error))
    } finally {
      inFlightRef.current = false
      setBusy(null)
    }
  }

  const handleKeepGoing = async () => {
    if (inFlightRef.current) return
    inFlightRef.current = true
    setBusy('retry')
    try {
      await retryHeldStep(task.id, taskRef.stepId)
    } catch (error) {
      toast(errorMessage(error))
    } finally {
      inFlightRef.current = false
      setBusy(null)
    }
  }

  const handleStopWorkflow = async () => {
    if (inFlightRef.current) return
    inFlightRef.current = true
    setBusy('cancel')
    try {
      await cancelWorkflowNow(task, { returnToOrigin: true })
    } catch (error) {
      toast(errorMessage(error))
    } finally {
      inFlightRef.current = false
      setBusy(null)
    }
  }

  const title =
    mode === 'cancelled'
      ? t('stepTray.workflowStoppedTitle')
      : mode === 'talking'
        ? t('stepTray.talkingTitle', { step })
        : t('stepTray.stoppedTitle', { step })

  const note =
    mode === 'cancelled'
      ? t('stepTray.workflowStoppedNote')
      : mode === 'talking'
        ? t('stepTray.talkingNote')
        : t('stepTray.stoppedNote')

  return (
    <section
      className="ks-tray__section"
      data-section="workflow"
      data-workflow-tray={mode}
      aria-live="polite"
    >
      <div className="ks-row ks-workflow-row" role="status">
        <span className="ks-workflow-row__lead">
          <span className="ks-row__mark" aria-hidden>
            <Glyph icon={mode === 'cancelled' ? StopCircleIcon : PauseCircleIcon} size={16} />
          </span>
          <span className="ks-row__text">
            <b>{title}</b>
            <i aria-hidden>·</i>
            <span className="ks-row__sub">{note}</span>
          </span>
        </span>
        <div className="ks-row__end">
          {mode === 'stopped' && (
            <>
              {canLeaveOut && canSkipTaskStep(task, view, taskRef.stepId) && (
                <button
                  type="button"
                  className="ks-tray-btn ks-tray-btn--quiet"
                  disabled={busy !== null}
                  aria-busy={busy === 'skip' || undefined}
                  onClick={() => void handleSkip()}
                >
                  {t('stepTray.skip')}
                </button>
              )}
              <button
                type="button"
                className="ks-tray-btn ks-tray-btn--quiet"
                disabled={busy !== null}
                aria-busy={busy === 'retry' || undefined}
                onClick={() => void handleKeepGoing()}
              >
                {t('stepTray.keepGoing')}
              </button>
              <button
                type="button"
                className="ks-tray-btn ks-tray-btn--primary"
                disabled={busy !== null}
                aria-busy={busy === 'cancel' || undefined}
                onClick={() => void handleStopWorkflow()}
              >
                {t('stepTray.stopWorkflow')}
              </button>
            </>
          )}
          {mode === 'talking' && (
            <>
              <button
                type="button"
                className="ks-tray-btn ks-tray-btn--quiet"
                disabled={busy !== null}
                aria-busy={busy === 'cancel' || undefined}
                onClick={() => void handleStopWorkflow()}
              >
                {t('stepTray.stopWorkflow')}
              </button>
              <button
                type="button"
                className="ks-tray-btn ks-tray-btn--primary"
                disabled={busy !== null}
                aria-busy={busy === 'retry' || undefined}
                onClick={() => void handleKeepGoing()}
              >
                {t('stepTray.keepGoing')}
              </button>
            </>
          )}
          {mode === 'cancelled' && hasOrigin && (
            <button
              type="button"
              className="ks-tray-btn ks-tray-btn--quiet"
              onClick={() => navigateToWorkflowOrigin(task)}
            >
              {t('stepTray.backToOrigin')}
            </button>
          )}
        </div>
      </div>
    </section>
  )
}

/** The row once the session's step was left out: where the workflow went on, and the way back. */
function SkippedRow({
  task,
  view,
  stepId,
  canUndo,
}: {
  task: TaskSummary
  view: TaskView | undefined
  stepId: string
  canUndo: boolean
}) {
  const { t } = useTranslation('tasks')
  const [undoing, setUndoing] = useState(false)
  const workflow = workflowOfTask(task, view)
  const now = task.status === 'running' && workflow ? stepsSinceSkip(task, workflow, stepId) : []
  const names = now.map((id) => taskStepTitle(task, view, id))
  const [first] = now

  const undo = async () => {
    setUndoing(true)
    try {
      await skipStep(task.id, stepId, false)
    } catch (error) {
      toast(errorMessage(error))
    } finally {
      setUndoing(false)
    }
  }

  const open = () => {
    const step = task.steps.find((item) => item.id === first)
    if (step?.sessionId) {
      openStepSession(step.sessionId, task.projectPath, step.hostId, step.projectPath)
    } else openTask(task.id)
  }

  return (
    <section
      className="ks-tray__section"
      data-section="workflow"
      data-workflow-tray="skipped"
      aria-live="polite"
    >
      <div className="ks-row ks-workflow-row" role="status">
        <span className="ks-workflow-row__lead">
          <span className="ks-row__mark" aria-hidden>
            <Glyph icon={ArrowRightDoubleIcon} size={16} />
          </span>
          <span className="ks-row__text">
            <b>{t('stepTray.skippedTitle', { step: taskStepTitle(task, view, stepId) })}</b>
            <i aria-hidden>·</i>
            <span className="ks-row__sub">
              {names.length > 0
                ? t('stepTray.skippedNote', { next: names.join(t('andQuoted')) })
                : t('stepTray.skippedDoneNote')}
            </span>
          </span>
        </span>
        <div className="ks-row__end">
          {canUndo && task.status === 'running' && (
            <button
              type="button"
              className="ks-tray-btn ks-tray-btn--quiet"
              disabled={undoing}
              aria-busy={undoing || undefined}
              onClick={() => void undo()}
            >
              {t('stepTray.undo')}
            </button>
          )}
          <button type="button" className="ks-tray-btn ks-tray-btn--primary" onClick={open}>
            {names[0] ? t('stepTray.open', { step: names[0] }) : t('stepTray.openWorkflow')}
          </button>
        </div>
      </div>
    </section>
  )
}
