import { useRef, useState } from 'react'
import { PauseCircleIcon, StopCircleIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { SessionView } from '@shared/thread'
import { toast } from '@renderer/components/ui/toast'
import { Glyph } from '@renderer/features/shell/glyph'
import { errorMessage } from '@renderer/lib/host'
import { sessionArchived, useSessionsStore } from '@renderer/stores/sessions'
import { useTasksStore } from '@renderer/stores/tasks'
import { stepTitle } from './model'
import { useTaskView } from './use-task'
import {
  cancelWorkflowNow,
  navigateToWorkflowOrigin,
  resolveWorkflowStepTrayMode,
  retryHeldStep,
  stepHeldState,
} from './workflow-stop'

/**
 * Quiet single-row composer tray for a workflow step session:
 * - Held (`stopped`): offers Keep going and primary Stop workflow (no extra confirmation).
 * - Held (`talking` or unrecognized): offers Stop workflow and primary Keep going.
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
  const [busy, setBusy] = useState<'retry' | 'cancel' | null>(null)

  if (!taskRef || archived || !task) return null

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
