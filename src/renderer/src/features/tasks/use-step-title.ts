// React hook resolving structured immutable prefix + dynamic suffix for workflow step titles.

import { useTranslation } from 'react-i18next'
import type { SessionSummary } from '@shared/agent-host'
import type { RoundView, TaskStepSummary, TaskSummary, TaskView } from '@shared/workflow'
import { useTasksStore } from '@renderer/stores/tasks'
import {
  resolveStepTitleParts,
  type ResolvedStepTitle,
  type StepTitleDensity,
} from '@shared/workflow-step-title'

export function useStepTitleParts({
  density,
  summary,
  step,
  round,
  task,
  view,
  roundNumber,
}: {
  density: StepTitleDensity
  summary?: SessionSummary | null
  step?: TaskStepSummary | null
  round?: RoundView | null
  task?: TaskSummary | null
  view?: TaskView | null
  roundNumber?: number | null
}): ResolvedStepTitle {
  const { t, i18n } = useTranslation('tasks')
  const taskId = task?.id ?? view?.id ?? summary?.task?.taskId ?? null
  const storeTask = useTasksStore((s) => (taskId ? s.summaries[taskId] : undefined))
  const storeView = useTasksStore((s) => (taskId ? s.views[taskId] : undefined))

  const effectiveTask = task ?? storeTask ?? null
  const effectiveView = view ?? storeView ?? null
  const stepId = step?.id ?? round?.stepId ?? summary?.task?.stepId ?? ''
  const fresherStepSource =
    effectiveView && (!effectiveTask || effectiveView.updatedAt >= effectiveTask.updatedAt)
      ? effectiveView
      : effectiveTask
  const effectiveStep =
    step ?? (stepId ? fresherStepSource?.steps.find((s) => s.id === stepId) : undefined) ?? null
  const rawRound =
    round ??
    (summary?.task?.roundId
      ? effectiveView?.rounds.find((r) => r.id === summary.task!.roundId)
      : stepId
        ? effectiveView?.rounds.findLast((r) => r.stepId === stepId)
        : undefined) ??
    null
  const effectiveRound =
    !round &&
    rawRound &&
    effectiveTask &&
    effectiveView &&
    effectiveTask.updatedAt > effectiveView.updatedAt &&
    rawRound.heldByUser !== undefined
      ? { ...rawRound, heldByUser: undefined }
      : rawRound

  return resolveStepTitleParts({
    density,
    locale: i18n.language,
    summary,
    step: effectiveStep,
    round: effectiveRound,
    task: effectiveTask,
    view: effectiveView,
    roundNumber,
    workingLabel: t('stepTitle.working'),
    waitingInputLabel: t('stepTitle.waitingInput'),
  })
}
