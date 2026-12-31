// Confirmation dialog before stopping a workflow (permanent) or batch-stopping multiple items.

import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@renderer/components/ui/alert-dialog'
import { Button } from '@renderer/components/ui/button'
import { Spinner } from '@renderer/components/ui/spinner'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage, host, taskHost } from '@renderer/lib/host'
import { stepTitle } from '@renderer/features/tasks/model'
import { activeWorkflowStep, afterWorkflowStopped } from '@renderer/features/tasks/workflow-stop'
import { useTasksStore } from '@renderer/stores/tasks'
import type { OverviewWorkItem } from './overview-model'

export function OverviewStopDialog({
  targets,
  open,
  onOpenChange,
  onSettled,
}: {
  targets: readonly OverviewWorkItem[]
  open: boolean
  onOpenChange: (open: boolean) => void
  onSettled?: (succeededKeys: readonly string[]) => void
}) {
  const { t } = useTranslation(['overview', 'common'])
  const [busy, setBusy] = useState(false)

  const single = targets.length === 1 ? targets[0]! : null
  const singleFlowTask = useTasksStore((s) =>
    single?.kind === 'flow' ? s.summaries[single.id] : undefined,
  )
  const singleFlowView = useTasksStore((s) =>
    single?.kind === 'flow' ? s.views[single.id] : undefined,
  )
  const singleFlowStep = singleFlowTask ? activeWorkflowStep(singleFlowTask) : null
  const singleFlowStepLabel = singleFlowStep
    ? stepTitle(
        singleFlowView?.workflow,
        singleFlowStep.step.id,
        singleFlowStep.step.displayName ?? singleFlowStep.step.name,
      )
    : null
  const hasFlows = targets.some((item) => item.kind === 'flow')
  const hasSessions = targets.some((item) => item.kind !== 'flow')

  const title =
    single && single.kind === 'flow'
      ? t('overview.stopDialog.singleFlowTitle', { title: single.title })
      : single
        ? t('overview.stopDialog.singleSessionTitle', { title: single.title })
        : t('overview.stopDialog.manyTitle', { count: targets.length })

  const description =
    single && single.kind === 'flow'
      ? singleFlowStepLabel
        ? t('overview.stopDialog.singleFlowBodyStep', { step: singleFlowStepLabel })
        : t('overview.stopDialog.singleFlowBody')
      : hasFlows && hasSessions
        ? t('overview.stopDialog.mixedBody')
        : hasFlows
          ? t('overview.stopDialog.manyFlowsBody')
          : t('overview.stopDialog.manySessionsBody')

  const handleConfirm = async () => {
    if (busy || targets.length === 0) return
    setBusy(true)
    const succeeded: string[] = []
    const failed: { title: string; reason: string }[] = []

    await Promise.all(
      targets.map(async (item) => {
        try {
          if (item.kind === 'flow') {
            const updated = await useTasksStore
              .getState()
              .request(taskHost(item.id), () => host('tasks.cancel', { taskId: item.id }))
            afterWorkflowStopped(updated)
          } else {
            await host('sessions.cancel', { sessionId: item.id })
          }
          succeeded.push(item.key)
        } catch (caught) {
          failed.push({ title: item.title, reason: errorMessage(caught) })
        }
      }),
    )

    setBusy(false)
    onOpenChange(false)
    onSettled?.(succeeded)

    if (failed.length > 0 && succeeded.length > 0) {
      toast(
        t('overview.toast.partialStopFailed', {
          done: succeeded.length,
          total: targets.length,
          names: failed.map((f) => f.title).join(t('overview.away.sep')),
        }),
        undefined,
        { tone: 'warning' },
      )
    } else if (failed.length > 0) {
      toast(
        t('overview.toast.stopFailed', {
          names: failed.map((f) => f.title).join(t('overview.away.sep')),
          error: failed[0]!.reason,
        }),
        undefined,
        { tone: 'warning' },
      )
    }
  }

  return (
    <AlertDialog
      protected
      surface="confirm"
      open={open}
      onOpenChange={(next) => (next || !busy) && onOpenChange(next)}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>
            {t('overview.stopDialog.keepGoing')}
          </AlertDialogCancel>
          <Button
            size="md"
            variant={hasFlows && !hasSessions ? 'default' : 'destructive'}
            disabled={busy}
            onClick={() => void handleConfirm()}
          >
            {busy && <Spinner data-icon="inline-start" />}
            {single?.kind === 'flow'
              ? t('overview.stopDialog.stopWorkflow')
              : t('overview.actions.stop')}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
