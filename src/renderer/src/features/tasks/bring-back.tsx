// Bringing a step the user left out back from the task's flowchart. When the task has passed it, the
// steps at work after it stop, which a dialog says first.

import { useCallback, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import type { TaskView } from '@shared/workflow'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@renderer/components/ui/alert-dialog'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage, taskHost } from '@renderer/lib/host'
import { stepTitle } from './model'
import { skipStep, stoppedByBringBack, useHostSupportsWorkflowLeaveOut } from './workflow-leave-out'

function run(taskId: string, stepId: string): void {
  void skipStep(taskId, stepId, false).catch((error: unknown) => toast(errorMessage(error)))
}

/** What brings a step of the task back, and the dialog it may ask with; null when nothing can. */
export function useBringBack(view: TaskView): {
  bringBack: ((stepId: string) => void) | null
  dialog: ReactNode
} {
  const { t } = useTranslation(['tasks', 'common'])
  const supported = useHostSupportsWorkflowLeaveOut(taskHost(view.id))
  // The steps that stop are those at work when it was asked: the dialog closes as they do.
  const [asked, setAsked] = useState<{ stepId: string; stopped: string[] } | null>(null)
  const [open, setOpen] = useState(false)
  const bringBack = useCallback(
    (stepId: string) => {
      const stopped = stoppedByBringBack(view, stepId)
      if (stopped.length === 0) return run(view.id, stepId)
      setAsked({ stepId, stopped })
      setOpen(true)
    },
    [view],
  )
  const step = asked ? stepTitle(view.workflow, asked.stepId) : ''
  return {
    bringBack: supported && view.status === 'running' ? bringBack : null,
    dialog: asked && (
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('leaveOut.bringBackTitle', { step })}</AlertDialogTitle>
            <AlertDialogDescription>
              {[
                t('outcome.stops.back', {
                  count: asked.stopped.length,
                  step: asked.stopped
                    .map((id) => stepTitle(view.workflow, id))
                    .join(t('andQuoted')),
                  target: step,
                }),
                t('leaveOut.kept'),
              ].join(t('sentences'))}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('common:actions.cancel')}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setOpen(false)
                run(view.id, asked.stepId)
              }}
            >
              {t('leaveOut.bringBack')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    ),
  }
}
