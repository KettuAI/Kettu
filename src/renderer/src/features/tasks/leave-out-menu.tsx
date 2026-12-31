import { ArrowRightDoubleIcon, Flag02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { SessionSummary } from '@shared/agent-host'
import { rawSessionId } from '@shared/session-keys'
import { canFinishEarly } from '@shared/task-steps'
import type { TaskSummary } from '@shared/workflow'
import {
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from '@renderer/components/ui/dropdown-menu'
import { toast } from '@renderer/components/ui/toast'
import { MenuGlyph } from '@renderer/features/shell/glyph'
import { errorMessage, taskHost } from '@renderer/lib/host'
import { sessionKeyForHost } from '@renderer/lib/host-session-routing'
import { useTasksStore } from '@renderer/stores/tasks'
import { taskStepTitle } from './model'
import { useTaskView } from './use-task'
import {
  canSkipTaskStep,
  finishEarly,
  noteSkipped,
  skipStep,
  stepsAfterSkip,
  useHostSupportsWorkflowLeaveOut,
  workflowOfTask,
} from './workflow-leave-out'
import { activeWorkflowStep } from './workflow-stop-state'

/**
 * "Skip this step" and "Good as it is" in a running task's menu, with the separator above them;
 * nothing while neither applies. `stepId` is the step the menu belongs to, or null for none.
 */
export function LeaveOutMenuItems({
  task,
  stepId,
  disabled = false,
}: {
  task: TaskSummary
  stepId: string | null
  disabled?: boolean
}) {
  const { t } = useTranslation('tasks')
  const supported = useHostSupportsWorkflowLeaveOut(taskHost(task.id))
  const { view } = useTaskView(task.id, supported && !disabled)
  const workflow = workflowOfTask(task, view)
  const skips = supported && stepId !== null && canSkipTaskStep(task, view, stepId)
  const finishes = supported && canFinishEarly(task)
  if (!skips && !finishes) return null

  const next =
    skips && workflow
      ? stepsAfterSkip(task, workflow, stepId)
          .map((id) => taskStepTitle(task, view, id))
          .join(t('andQuoted'))
      : ''
  const skip = async (id: string) => {
    const step = task.steps.find((item) => item.id === id)
    const session = sessionKeyForHost(step?.sessionId, step?.hostId ?? taskHost(task.id))
    try {
      await skipStep(task.id, id, true)
      if (session) noteSkipped(session)
    } catch (error) {
      toast(errorMessage(error))
    }
  }
  return (
    <DropdownMenuGroup>
      <DropdownMenuSeparator />
      {skips && (
        <DropdownMenuItem disabled={disabled} onClick={() => void skip(stepId)}>
          <MenuGlyph icon={ArrowRightDoubleIcon} />
          <Explained
            label={t('menu.skipStep', { step: taskStepTitle(task, view, stepId) })}
            hint={next ? t('menu.skipTo', { next }) : t('menu.skipToEnd')}
          />
        </DropdownMenuItem>
      )}
      {finishes && (
        <DropdownMenuItem
          disabled={disabled}
          onClick={() =>
            void finishEarly(task.id).catch((error: unknown) => toast(errorMessage(error)))
          }
        >
          <MenuGlyph icon={Flag02Icon} />
          <Explained label={t('menu.finishEarly')} hint={t('menu.finishEarlyHint')} />
        </DropdownMenuItem>
      )}
    </DropdownMenuGroup>
  )
}

/** An item's words with what it does in small text at the row's end, which is cut first. */
function Explained({ label, hint }: { label: string; hint: string }) {
  return (
    <span data-explained className="flex min-w-0 flex-1 items-baseline justify-between gap-4.5">
      <span className="max-w-60 truncate">{label}</span>
      <span className="max-w-64 shrink-1000 truncate text-small text-tertiary">{hint}</span>
    </span>
  )
}

/** The same items for a task's own menu, about the step it is on or waits to start. */
export function TaskLeaveOutMenu({ task, disabled }: { task: TaskSummary; disabled?: boolean }) {
  const active = activeWorkflowStep(task)?.step
  const step =
    active && active.state !== 'done'
      ? active
      : task.steps.find((item) => item.state === 'waiting' && !item.skipped)
  return <LeaveOutMenuItems task={task} stepId={step?.id ?? null} disabled={disabled} />
}

/** The same items for a step session's menu; the session of an earlier round skips nothing. */
export function StepLeaveOutMenu({
  summary,
  disabled,
}: {
  summary: Pick<SessionSummary, 'id' | 'task'>
  disabled?: boolean
}) {
  const ref = summary.task
  const task = useTasksStore((s) => (ref ? s.summaries[ref.taskId] : undefined))
  if (!ref || !task) return null
  const sessionId = task.steps.find((step) => step.id === ref.stepId)?.sessionId
  const latest = !sessionId || rawSessionId(sessionId) === rawSessionId(summary.id)
  return <LeaveOutMenuItems task={task} stepId={latest ? ref.stepId : null} disabled={disabled} />
}
