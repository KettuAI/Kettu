import { useMemo, type ReactNode } from 'react'
import { Activity01Icon } from '@hugeicons/core-free-icons'
import { AnimatePresence } from 'motion/react'
import { useTranslation } from 'react-i18next'
import type { SessionSummary } from '@shared/agent-host'
import { Button } from '@renderer/components/ui/button'
import { Glyph } from '@renderer/features/shell/glyph'
import { markSessionsRead } from '@renderer/stores/sessions'
import { setSidebarView, useViewStore } from '@renderer/stores/view'
import {
  activityContextText,
  collectUnreadSessionIds,
  unreadIdsForOpen,
  type ActivitySession,
} from './activity-sessions'
import { useHostLabel } from './host-label'
import { GroupRenameHints } from './rename-hints'
import { RenameScope } from './rename-scope'
import { SessionRow } from './session-row'
import { useActivitySessions } from './use-activity-sessions'

const ACTIVITY_WAITING_GROUP = 'activity:waiting'
const ACTIVITY_RUNNING_GROUP = 'activity:running'
const ACTIVITY_COMPLETED_GROUP = 'activity:completed'

/**
 * Focused sidebar list showing non-archived sessions that need attention, are actively running,
 * or finished in the background with unread replies, ordered with waiting approvals/replies
 * pinned above running sessions and recently completed items below.
 */
export function ActivityView() {
  const { t } = useTranslation('sidebar')
  const { items, showHost, activeIds } = useActivitySessions()
  const shownId = useViewStore((s) =>
    s.main.kind === 'session' && !s.settings.open ? s.main.sessionId : null,
  )

  const waiting = useMemo(() => items.filter((item) => item.bucket === 'waiting'), [items])
  const running = useMemo(
    () => items.filter((item) => item.bucket === 'running' || item.bucket === 'background'),
    [items],
  )
  const completed = useMemo(() => items.filter((item) => item.bucket === 'completed'), [items])

  const tabStopId = useMemo(() => {
    if (items.length === 0) return null
    if (shownId && items.some((item) => item.node.summary.id === shownId)) return shownId
    return items[0]!.node.summary.id
  }, [items, shownId])

  const handleMarkAllRead = () => {
    const ids = collectUnreadSessionIds(completed, activeIds)
    if (ids.length === 0) return
    void markSessionsRead(ids)
  }

  const handleOpenCompleted = (item: ActivitySession, opened: SessionSummary) => {
    const ids = unreadIdsForOpen(item, opened, activeIds)
    if (ids.length === 0) return
    void markSessionsRead(ids)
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
              onOpenItem={handleOpenCompleted}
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
  onOpenItem,
}: {
  section: 'waiting' | 'running' | 'completed'
  scope: string
  label: string
  items: readonly ActivitySession[]
  tabStopId: string | null
  showHost: boolean
  action?: ReactNode
  onOpenItem?: (item: ActivitySession, opened: SessionSummary) => void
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
            {items.map((item) => (
              <ActivitySessionItem
                key={item.node.summary.id}
                item={item}
                tabStopId={tabStopId}
                showHost={showHost}
                onOpen={onOpenItem ? (opened) => onOpenItem(item, opened) : undefined}
              />
            ))}
          </AnimatePresence>
        </RenameScope>
        <GroupRenameHints scope={scope} />
      </ul>
    </div>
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
  return <SessionRow node={item.node} tabStopId={tabStopId} context={context} onOpen={onOpen} />
}
