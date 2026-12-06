import { useMemo, useState, type ReactNode } from 'react'
import { Activity01Icon } from '@hugeicons/core-free-icons'
import { AnimatePresence } from 'motion/react'
import { useTranslation } from 'react-i18next'
import type { SessionSummary } from '@shared/agent-host'
import type { TaskSummary } from '@shared/workflow'
import { Button } from '@renderer/components/ui/button'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { Glyph } from '@renderer/features/shell/glyph'
import { updateTask } from '@renderer/features/tasks/actions'
import { errorMessage } from '@renderer/lib/host'
import {
  dismissInterruptedSession,
  dismissInterruptedSessions,
  markSessionsRead,
  resumeInterruptedSession,
} from '@renderer/stores/sessions'
import { setSidebarView, useViewStore } from '@renderer/stores/view'
import {
  activityContextText,
  collectInterruptedSessionIds,
  collectUnreadSessionIds,
  collectUnreadTaskIds,
  unreadIdsForOpen,
  type ActivityItem,
  type ActivitySession,
  type ActivityTask,
} from './activity-sessions'
import { useHostLabel } from './host-label'
import { GroupRenameHints } from './rename-hints'
import { RenameScope } from './rename-scope'
import { SessionRow } from './session-row'
import { TaskRow } from './task-row'
import { useActivitySessions } from './use-activity-sessions'

const ACTIVITY_WAITING_GROUP = 'activity:waiting'
const ACTIVITY_INTERRUPTED_GROUP = 'activity:interrupted'
const ACTIVITY_RUNNING_GROUP = 'activity:running'
const ACTIVITY_COMPLETED_GROUP = 'activity:completed'

/**
 * Focused sidebar list showing non-archived sessions that need attention, were interrupted by a
 * restart/update/crash, are actively running, or finished in the background with unread replies.
 */
export function ActivityView() {
  const { t } = useTranslation('sidebar')
  const { items, showHost, activeIds, activeTaskIds } = useActivitySessions()
  const shownId = useViewStore((s) => {
    if (s.settings.open) return null
    if (s.main.kind === 'session') return s.main.sessionId
    if (s.main.kind === 'task') return s.main.taskId
    return null
  })

  const waiting = useMemo(() => items.filter((item) => item.bucket === 'waiting'), [items])
  const interrupted = useMemo(() => items.filter((item) => item.bucket === 'interrupted'), [items])
  const running = useMemo(
    () => items.filter((item) => item.bucket === 'running' || item.bucket === 'background'),
    [items],
  )
  const completed = useMemo(() => items.filter((item) => item.bucket === 'completed'), [items])

  const tabStopId = useMemo(() => {
    if (items.length === 0) return null
    if (shownId && items.some((item) => item.id === shownId)) return shownId
    return items[0]!.id
  }, [items, shownId])

  const handleMarkAllRead = () => {
    const sessionIds = collectUnreadSessionIds(completed, activeIds)
    if (sessionIds.length > 0) void markSessionsRead(sessionIds)
    const taskIds = collectUnreadTaskIds(completed, activeTaskIds)
    for (const taskId of taskIds) {
      void updateTask(taskId, { unread: false }).catch(() => {})
    }
  }

  const handleDismissAllInterrupted = () => {
    const ids = collectInterruptedSessionIds(interrupted)
    if (ids.length === 0) return
    void dismissInterruptedSessions(ids)
  }

  const handleOpenCompletedSession = (item: ActivitySession, opened: SessionSummary) => {
    const ids = unreadIdsForOpen(item, opened, activeIds)
    if (ids.length === 0) return
    void markSessionsRead(ids)
  }

  const handleOpenCompletedTask = (item: ActivityTask, opened: TaskSummary) => {
    if (opened.unread) {
      void updateTask(opened.id, { unread: false }).catch(() => {})
    }
    const stepSessionIds = collectUnreadSessionIds([item], activeIds)
    if (stepSessionIds.length > 0) void markSessionsRead(stepSessionIds)
  }

  return (
    <section
      aria-label={t('activity.title')}
      data-sidebar-activity-view=""
      className="ui-as-side__group kettu-activity-view"
    >
      <div className="ui-as-side__label kettu-activity-head">
        <span className="kettu-activity-head__title">
          <span>{t('activity.title')}</span>
          {items.length > 0 && <span className="tabular-nums">{items.length}</span>}
        </span>
        <button
          type="button"
          onClick={() => setSidebarView('projects')}
          className="kettu-activity-head__back"
        >
          {t('nav.projects')}
        </button>
      </div>

      {items.length === 0 ? (
        <div className="kettu-activity-empty" data-activity-empty="">
          <span className="kettu-activity-empty__icon" aria-hidden>
            <Glyph icon={Activity01Icon} size={18} />
          </span>
          <p className="kettu-activity-empty__title">{t('activity.emptyTitle')}</p>
          <p className="kettu-activity-empty__body">{t('activity.emptyBody')}</p>
          <Button
            variant="outline"
            size="xs"
            onClick={() => setSidebarView('projects')}
            className="mt-1"
          >
            {t('activity.backToProjects')}
          </Button>
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          {waiting.length > 0 && (
            <ActivitySection
              section="waiting"
              scope={ACTIVITY_WAITING_GROUP}
              label={t('activity.waiting')}
              items={waiting}
              tabStopId={tabStopId}
              showHost={showHost}
            />
          )}
          {interrupted.length > 0 && (
            <ActivitySection
              section="interrupted"
              scope={ACTIVITY_INTERRUPTED_GROUP}
              label={t('activity.interrupted')}
              items={interrupted}
              tabStopId={tabStopId}
              showHost={showHost}
              action={
                <button
                  type="button"
                  data-activity-dismiss-all=""
                  onClick={handleDismissAllInterrupted}
                  className="kettu-activity-section__action"
                >
                  {t('activity.dismissAll')}
                </button>
              }
            />
          )}
          {running.length > 0 && (
            <ActivitySection
              section="running"
              scope={ACTIVITY_RUNNING_GROUP}
              label={t('activity.running')}
              items={running}
              tabStopId={tabStopId}
              showHost={showHost}
            />
          )}
          {completed.length > 0 && (
            <ActivitySection
              section="completed"
              scope={ACTIVITY_COMPLETED_GROUP}
              label={t('activity.completed')}
              items={completed}
              tabStopId={tabStopId}
              showHost={showHost}
              onOpenSession={handleOpenCompletedSession}
              onOpenTask={handleOpenCompletedTask}
              action={
                <button
                  type="button"
                  data-activity-mark-all-read=""
                  onClick={handleMarkAllRead}
                  className="kettu-activity-section__action"
                >
                  {t('activity.markAllRead')}
                </button>
              }
            />
          )}
        </div>
      )}
    </section>
  )
}

function ActivitySection({
  section,
  scope,
  label,
  items,
  tabStopId,
  showHost,
  action,
  onOpenSession,
  onOpenTask,
}: {
  section: 'waiting' | 'interrupted' | 'running' | 'completed'
  scope: string
  label: string
  items: readonly ActivityItem[]
  tabStopId: string | null
  showHost: boolean
  action?: ReactNode
  onOpenSession?: (item: ActivitySession, opened: SessionSummary) => void
  onOpenTask?: (item: ActivityTask, opened: TaskSummary) => void
}) {
  return (
    <div
      role="group"
      aria-label={label}
      data-activity-section={section}
      className="kettu-activity-section"
    >
      <div className="kettu-activity-section__label">
        <span className="kettu-activity-section__heading">
          <span>{label}</span>
          <span className="tabular-nums">{items.length}</span>
        </span>
        {action}
      </div>
      <ul className="flex flex-col">
        <RenameScope value={scope}>
          <AnimatePresence initial={false}>
            {items.map((item) =>
              item.kind === 'task' ? (
                <ActivityTaskItem
                  key={`task:${item.id}`}
                  item={item}
                  tabStopId={tabStopId}
                  showHost={showHost}
                  onOpen={onOpenTask ? (opened) => onOpenTask(item, opened) : undefined}
                />
              ) : (
                <ActivitySessionItem
                  key={item.id}
                  item={item}
                  tabStopId={tabStopId}
                  showHost={showHost}
                  onOpen={onOpenSession ? (opened) => onOpenSession(item, opened) : undefined}
                />
              ),
            )}
          </AnimatePresence>
        </RenameScope>
        <GroupRenameHints scope={scope} />
      </ul>
    </div>
  )
}

function ActivityTaskItem({
  item,
  tabStopId,
  showHost,
  onOpen,
}: {
  item: ActivityTask
  tabStopId: string | null
  showHost: boolean
  onOpen?: (opened: TaskSummary) => void
}) {
  const { t } = useTranslation('sidebar')
  const hostName = useHostLabel(item.hostId)
  const context = activityContextText(item, {
    noProjectLabel: t('project.noProject'),
    hostName,
    showHost,
    separator: t('activity.separator'),
  })
  const interruptedStep =
    item.bucket === 'interrupted'
      ? item.stepSessions.find((session) => session.interrupted != null)
      : undefined
  const footer = interruptedStep ? <InterruptedRowActions summary={interruptedStep} /> : undefined
  return (
    <TaskRow
      task={item.task}
      tabStopId={tabStopId}
      context={context}
      footer={footer}
      onOpen={onOpen}
    />
  )
}

function ActivitySessionItem({
  item,
  tabStopId,
  showHost,
  onOpen,
}: {
  item: ActivitySession
  tabStopId: string | null
  showHost: boolean
  onOpen?: (opened: SessionSummary) => void
}) {
  const { t } = useTranslation('sidebar')
  const hostName = useHostLabel(item.hostId)
  const context = activityContextText(item, {
    noProjectLabel: t('project.noProject'),
    hostName,
    showHost,
    separator: t('activity.separator'),
  })
  const footer =
    item.bucket === 'interrupted' && item.node.summary.interrupted ? (
      <InterruptedRowActions summary={item.node.summary} />
    ) : undefined
  return (
    <SessionRow
      node={item.node}
      tabStopId={tabStopId}
      context={context}
      footer={footer}
      onOpen={onOpen}
    />
  )
}

function InterruptedRowActions({ summary }: { summary: SessionSummary }) {
  const { t } = useTranslation('sidebar')
  const [resuming, setResuming] = useState(false)
  const [dismissing, setDismissing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const busy = resuming || dismissing
  const canResume =
    summary.worktree?.state !== 'gone' &&
    summary.status !== 'failed' &&
    summary.status !== 'auth_required'

  const handleContinue = () => {
    if (busy || !canResume) return
    setResuming(true)
    setError(null)
    void resumeInterruptedSession(summary.id)
      .then((result) => {
        if (!result.resumed) setResuming(false)
      })
      .catch((cause: unknown) => {
        setError(errorMessage(cause))
        setResuming(false)
      })
  }

  const handleDismiss = () => {
    if (busy) return
    setDismissing(true)
    setError(null)
    void dismissInterruptedSession(summary.id).catch((cause: unknown) => {
      setError(errorMessage(cause))
      setDismissing(false)
    })
  }

  return (
    <div
      className="kettu-activity-interrupted-actions"
      data-activity-interrupted-actions={summary.id}
    >
      <div className="flex items-center gap-1.5">
        {canResume && (
          <button
            type="button"
            disabled={busy}
            data-activity-continue={summary.id}
            onClick={handleContinue}
            className="kettu-activity-interrupted-actions__btn kettu-activity-interrupted-actions__btn--primary"
          >
            {resuming && <TurnDots phase="thinking" />}
            <span>{t(resuming ? 'activity.continuing' : 'activity.continue')}</span>
          </button>
        )}
        <button
          type="button"
          disabled={busy}
          data-activity-dismiss={summary.id}
          onClick={handleDismiss}
          className="kettu-activity-interrupted-actions__btn"
        >
          {t('activity.dismiss')}
        </button>
      </div>
      {error && (
        <p role="alert" className="text-[11px] leading-4 text-danger">
          {error}
        </p>
      )}
    </div>
  )
}
