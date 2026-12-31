import { useState } from 'react'
import { ArrowRight01Icon, CheckmarkCircle02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { changedFileCount } from '@shared/git'
import { normalizeHeldByUser, type Workflow, type WorkflowSuggestion } from '@shared/workflow'
import { openGitPane } from '@renderer/features/git/pane/open-pane'
import { Glyph } from '@renderer/features/shell/glyph'
import { openStepSession, stepTitle } from '@renderer/features/tasks/model'
import { CancelTaskDialog } from '@renderer/features/tasks/task-menu'
import { TaskRing } from '@renderer/features/tasks/task-ring'
import { activeWorkflowStep } from '@renderer/features/tasks/workflow-stop'
import { sessionFolder } from '@renderer/lib/session-folder'
import { setGitPaneTab, useGitStore } from '@renderer/stores/git'
import { useHostScope } from '@renderer/stores/host-scope'
import { isProjectRepository, sameRepoPath } from '@renderer/stores/project-repos'
import { findProjectForSession, useProjectsStore } from '@renderer/stores/projects'
import { useSessionsStore } from '@renderer/stores/sessions'
import { openTaskOn } from '@renderer/stores/task-absence'
import { useTasksStore } from '@renderer/stores/tasks'
import { taskPanel, toggleSidePane } from '@renderer/stores/view'
import { listOf } from '../new-session/workflow-picks'

function workflowDisplayName(workflow: Workflow, language: string): string {
  return workflow.locales[language]?.name ?? workflow.name
}

/**
 * The started workflow's one-line status inside the conversation it started from:
 * - Running: step progress with Stop workflow (confirms once) and Open step.
 * - Held by user: held step name with Stop workflow and Open step.
 * - Stopped: completed step names (plus cached uncommitted file count when available) and View changes.
 */
export function StartedWorkflowLine({
  card,
  taskId,
  agent,
}: {
  card: WorkflowSuggestion
  taskId: string
  agent: string
}) {
  const { hostId } = useHostScope()
  const { t, i18n } = useTranslation(['session', 'tasks'])
  const task = useTasksStore((s) => s.summaries[taskId])
  const view = useTasksStore((s) => s.views[taskId])
  const originSummary = useSessionsStore((s) => s.byId[card.sessionId])
  const ownerProject = useProjectsStore((s) =>
    originSummary && !originSummary.scratch
      ? findProjectForSession(s.projects, originSummary)
      : undefined,
  )
  const originFolder = originSummary ? sessionFolder(originSummary) : (task?.projectPath ?? null)
  const changesFolder = task?.worktreePath ?? originFolder
  const gitStatus = useGitStore((s) => (changesFolder ? s.status[changesFolder] : undefined))
  const [stopping, setStopping] = useState(false)

  if (!task || (task.status !== 'running' && task.status !== 'cancelled')) {
    return (
      <div className="flex min-w-0 flex-col gap-1">
        <span className="px-0.5 text-hint text-(--thread-faint)">
          {t('workflow.card.label', { agent })}
        </span>
        <div className="flex min-w-0 items-center gap-2 rounded-xl border border-(--thread-line) px-3 py-2 text-small">
          {task ? (
            <TaskRing task={task} size={15} className="shrink-0" />
          ) : (
            <Glyph icon={CheckmarkCircle02Icon} size={15} className="shrink-0 text-success" />
          )}
          <span className="min-w-0 flex-1 truncate">
            <span className="font-medium text-(--thread-ink)">{t('workflow.card.title')}</span>
            <span className="text-(--thread-muted)">
              {' · '}
              {card.source.kind === 'draft'
                ? t('workflow.card.startedWritten', { agent })
                : t('workflow.card.startedAs', {
                    workflow: workflowDisplayName(card.workflow, i18n.language),
                  })}
            </span>
          </span>
          <button
            type="button"
            onClick={() => openTaskOn(taskId, hostId)}
            className="inline-flex shrink-0 items-center gap-0.5 text-link hover:underline"
          >
            {t('workflow.delivery.openTask')}
            <Glyph icon={ArrowRight01Icon} size={13} />
          </button>
        </div>
      </div>
    )
  }

  const workflow = view?.workflow ?? card.workflow
  const stepNameOf = (step: { id: string; name: string; displayName?: string }) =>
    stepTitle(workflow, step.id, step.displayName ?? step.name)

  if (task.status === 'cancelled') {
    const doneSteps = task.steps.filter((step) => step.state === 'done').map(stepNameOf)
    const changedFiles = gitStatus?.repo ? changedFileCount(gitStatus.changes) : 0
    const canViewChanges =
      gitStatus !== undefined
        ? gitStatus.repo !== null
        : Boolean(task.worktreePath || isProjectRepository(ownerProject))
    const detail =
      doneSteps.length > 0 && changedFiles > 0
        ? t('workflow.origin.stoppedDoneChanges', {
            steps: listOf(doneSteps),
            count: changedFiles,
          })
        : doneSteps.length > 0
          ? t('workflow.origin.stoppedDone', { steps: listOf(doneSteps) })
          : changedFiles > 0
            ? t('workflow.origin.stoppedChanges', { count: changedFiles })
            : null
    const handleViewChanges = () => {
      if (!changesFolder) return
      if (task.worktreePath && (!originFolder || !sameRepoPath(task.worktreePath, originFolder))) {
        openTaskOn(task.id, hostId)
        const panel = taskPanel(task.id)
        setGitPaneTab(panel, 'changes')
        toggleSidePane(panel, 'git', true)
        return
      }
      openGitPane(changesFolder, { tab: 'changes', panel: card.sessionId })
    }
    return (
      <div
        data-workflow-origin-row="cancelled"
        className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1.5 rounded-xl border border-(--thread-line) px-3 py-2 text-small"
      >
        <TaskRing task={task} size={15} className="shrink-0" />
        <span className="min-w-0 flex-1">
          <span className="font-medium text-(--thread-ink)">
            {t('workflow.origin.stoppedTitle')}
          </span>
          {detail && (
            <span className="text-(--thread-muted)">
              {' · '}
              {detail}
            </span>
          )}
        </span>
        {canViewChanges && (
          <button
            type="button"
            onClick={handleViewChanges}
            className="ml-auto inline-flex shrink-0 items-center gap-0.5 text-link hover:underline"
          >
            {t('workflow.origin.viewChanges')}
          </button>
        )}
      </div>
    )
  }

  const heldIndex = task.steps.findIndex((step) => normalizeHeldByUser(step.heldByUser) !== null)
  const heldStep = heldIndex >= 0 ? task.steps[heldIndex]! : null
  const active = heldStep ? { step: heldStep, index: heldIndex + 1 } : activeWorkflowStep(task)
  const activeStepName = active ? stepNameOf(active.step) : null
  const openCurrentStep = () => {
    const step = active?.step
    if (step?.sessionId) {
      openStepSession(step.sessionId, task.projectPath, step.hostId, step.projectPath)
      return
    }
    openTaskOn(taskId, hostId)
  }
  const detail = heldStep
    ? t('workflow.origin.held', { at: heldIndex + 1, step: stepNameOf(heldStep) })
    : active && activeStepName
      ? t('workflow.origin.running', {
          at: active.index,
          total: task.steps.length,
          step: activeStepName,
        })
      : workflowDisplayName(workflow, i18n.language)

  return (
    <>
      <div
        data-workflow-origin-row={heldStep ? 'held' : 'running'}
        className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1.5 rounded-xl border border-(--thread-line) px-3 py-2 text-small"
      >
        <TaskRing task={task} size={15} className="shrink-0" />
        <span className="min-w-0 flex-1">
          <span className="font-medium text-(--thread-ink)">{t('workflow.origin.title')}</span>
          <span className="text-(--thread-muted)">
            {' · '}
            {detail}
          </span>
        </span>
        <span className="ml-auto flex shrink-0 items-center gap-3">
          <button
            type="button"
            onClick={() => setStopping(true)}
            className="inline-flex shrink-0 items-center gap-0.5 text-link hover:underline"
          >
            {t('tasks:stepTray.stopWorkflow')}
          </button>
          <button
            type="button"
            onClick={openCurrentStep}
            className="inline-flex shrink-0 items-center gap-0.5 text-link hover:underline"
          >
            {t('workflow.origin.openStep')}
          </button>
        </span>
      </div>
      <CancelTaskDialog task={task} open={stopping} onOpenChange={setStopping} />
    </>
  )
}
