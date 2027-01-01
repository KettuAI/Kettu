import { memo, useLayoutEffect, useMemo, useState, type ReactNode } from 'react'
import { ArrowTurnBackwardIcon, CheckmarkCircle02Icon } from '@hugeicons/core-free-icons'
import { AnimatePresence } from 'motion/react'
import { useTranslation } from 'react-i18next'
import type { SessionSummary } from '@shared/agent-host'
import { supportsSettle } from '@shared/session-organization'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuTrigger,
} from '@renderer/components/ui/context-menu'
import { Glyph } from '@renderer/features/shell/glyph'
import { ProjectMark } from '@renderer/features/shell/project-icon'
import { useHostSupportsSessionOrganization } from '@renderer/stores/hosts'
import { isProjectRepository } from '@renderer/stores/project-repos'
import { useHostLabel } from '../host-label'
import { FilterChip, ProjectsHeadingTools } from '../projects-heading'
import { GroupRenameHints } from '../rename-hints'
import { RenameScope } from '../rename-scope'
import { RowToolTooltip } from '../row-tool-tooltip'
import { SessionRow } from '../session-row'
import { setSidebarTabStopKey } from '../tab-stop-store'
import { TaskRow } from '../task-row'
import { organizeSessions } from './organization-actions'
import { quietStatusPreview, StatusPreviewScope, statusPreviewGate } from './preview-intent'
import { statusMenu, useStatusListedCount, useStatusOpenHosts } from './status-heading'
import {
  itemHolds,
  limitStatusItems,
  STATUS_ROWS_SHOWN,
  type StatusItem,
  type StatusSection,
} from './status-model'
import { useStatusDropZone } from './status-drag-drop'
import { showFewerStatusRows, showMoreStatusRows, useStatusRowLimit } from './status-rows'
import { useShownId, useStatusScope, useStatusSections } from './use-status-model'

const SECTION_LABELS = {
  needs: 'status.needsYou',
  running: 'status.running',
  active: 'status.active',
  settled: 'status.settled',
} as const satisfies Record<StatusSection, string>

/**
 * The sidebar's sessions by status, across the projects: Needs you, Running and Active. Settled
 * ones wait in the shelf at the sidebar's foot.
 */
export const StatusSessions = memo(function StatusSessions() {
  const { t } = useTranslation('sidebar')
  const listed = useStatusListedCount()
  const [menuOpen, setMenuOpen] = useState(false)
  const [labelMenuOpen, setLabelMenuOpen] = useState(false)
  const [labelMenuMounted, setLabelMenuMounted] = useState(false)

  const headerBar = (
    <div
      data-kettu-slot="sidebar-group"
      className="ui-as-side__label kettu-projects-label"
      data-menu={menuOpen || labelMenuOpen || undefined}
    >
      <span className="inline-flex min-w-0 items-baseline">
        <span>{t('status.label')}</span>
        {listed > 0 && <span className="kettu-projects-label__count">{listed}</span>}
      </span>
      <FilterChip />
      <span className="kettu-projects-tools">
        <StatusHeadingTools onOpenChange={setMenuOpen} />
      </span>
    </div>
  )

  return (
    <div className="ui-as-side__group" role="group" aria-label={t('status.label')}>
      <ContextMenu
        onOpenChange={(open) => {
          setLabelMenuOpen(open)
          if (open) setLabelMenuMounted(true)
        }}
        onOpenChangeComplete={(open) => {
          if (!open) setLabelMenuMounted(false)
        }}
      >
        <ContextMenuTrigger render={headerBar} />
        {labelMenuMounted && <ContextMenuContent>{statusMenu()}</ContextMenuContent>}
      </ContextMenu>
      <StatusSessionsBody />
    </div>
  )
})

/** The More and Open project... tools of the status list's heading, the classic or the view's. */
export function StatusHeadingTools({
  onOpenChange,
  toolClassName,
}: {
  onOpenChange: (open: boolean) => void
  toolClassName?: string
}) {
  const openHosts = useStatusOpenHosts()
  return (
    <ProjectsHeadingTools
      hosts={openHosts}
      menu={statusMenu}
      onOpenChange={onOpenChange}
      toolClassName={toolClassName}
    />
  )
}

/** The Activity bar's Sessions view count by status, mounted only while it lists by status. */
export function StatusViewCount() {
  const listed = useStatusListedCount()
  return listed > 0 ? <span className="kettu-ab-view__count">{listed}</span> : null
}

/** The status list's sections under its heading, which the Activity bar's view header names. */
export const StatusSessionsBody = memo(function StatusSessionsBody() {
  const { t } = useTranslation('sidebar')
  const sections = useStatusSections()
  const { showHost } = useStatusScope()
  const shownId = useShownId()
  const listed = sections.needs.length + sections.running.length + sections.active.length
  // Active alone would repeat the heading's count right under it, so it goes unnamed.
  const activeAlone = sections.needs.length === 0 && sections.running.length === 0

  const stopKey = useMemo(() => {
    const all = [...sections.needs, ...sections.running, ...sections.active]
    const shown = shownId ? all.find((item) => itemHolds(item, shownId)) : undefined
    const first = shown ?? all[0]
    return first ? `session:${first.id}` : ''
  }, [sections, shownId])
  useLayoutEffect(() => {
    if (stopKey) setSidebarTabStopKey(stopKey)
  }, [stopKey])

  return (
    <div className="kettu-status-list" data-sidebar-status-list="">
      {listed === 0 ? (
        <StatusEmpty settled={sections.settled.length} />
      ) : (
        (['needs', 'running', 'active'] as const).map((section) =>
          sections[section].length > 0 ? (
            <StatusSectionList
              key={section}
              section={section}
              label={t(SECTION_LABELS[section])}
              items={sections[section]}
              showHost={showHost}
              hideLabel={section === 'active' && activeAlone}
            />
          ) : null,
        )
      )}
      <ActiveDropSlot />
    </div>
  )
})

function StatusEmpty({ settled }: { settled: number }) {
  const { t } = useTranslation('sidebar')
  return (
    <div className="kettu-status-empty" data-status-empty="">
      {settled > 0 ? (
        <p className="kettu-status-empty__body">{t('status.allSettled')}</p>
      ) : (
        <>
          <p className="kettu-status-empty__title">{t('status.emptyTitle')}</p>
          <p className="kettu-status-empty__body">{t('status.emptyBody')}</p>
        </>
      )}
    </div>
  )
}

/** While a settled row is dragged, the place in the list that makes it active again. */
function ActiveDropSlot() {
  const { t } = useTranslation('sidebar')
  const { shown, hot } = useStatusDropZone('active')
  if (!shown) return null
  return (
    <div data-status-drop="active" data-hot={hot || undefined} className="kettu-status-drop">
      <Glyph icon={ArrowTurnBackwardIcon} size={14} />
      <span>{t('status.dropToActive')}</span>
    </div>
  )
}

export const StatusSectionList = memo(function StatusSectionList({
  section,
  label,
  items,
  showHost,
  hideLabel = false,
}: {
  section: StatusSection
  label: string
  items: readonly StatusItem[]
  showHost: boolean
  hideLabel?: boolean
}) {
  const { t } = useTranslation('sidebar')
  const scope = `status:${section}`
  const shownId = useShownId()
  const limit = useStatusRowLimit(section)
  const limited = useMemo(
    () => limitStatusItems(section, items, limit, shownId),
    [section, items, limit, shownId],
  )
  const more = limited.hidden > 0
  const collapsible = more || (limit > STATUS_ROWS_SHOWN && items.length > STATUS_ROWS_SHOWN)
  return (
    <div
      role="group"
      aria-label={label}
      data-status-section={section}
      className="kettu-status-section"
    >
      {!hideLabel && (
        <div className="kettu-status-section__label">
          <span>{label}</span>
          <span className="tabular-nums">{items.length}</span>
        </div>
      )}
      <ul className="flex flex-col">
        <RenameScope value={scope}>
          <StatusPreviewScope value={statusPreviewGate}>
            <AnimatePresence initial={false}>
              {limited.items.map((item) => (
                <StatusRow key={item.id} item={item} showHost={showHost} />
              ))}
            </AnimatePresence>
          </StatusPreviewScope>
        </RenameScope>
        {collapsible && (
          <li className="flex">
            <button
              type="button"
              data-kettu-slot="sidebar-item"
              data-sidebar-row=""
              tabIndex={-1}
              onClick={() => {
                quietStatusPreview()
                if (more) showMoreStatusRows(section)
                else showFewerStatusRows(section)
              }}
              className="ui-as-side__item kettu-side-more"
            >
              <span className="ui-as-side__text">
                {more
                  ? t('rowMenu.showMore', { count: Math.min(limited.hidden, STATUS_ROWS_SHOWN) })
                  : t('rowMenu.showLess')}
              </span>
            </button>
          </li>
        )}
        <GroupRenameHints scope={scope} />
      </ul>
    </div>
  )
})

/** One row of the status list: its project, and its computer across computers, under the title. */
const StatusRow = memo(function StatusRow({
  item,
  showHost,
}: {
  item: StatusItem
  showHost: boolean
}) {
  const { t } = useTranslation('sidebar')
  const hostName = useHostLabel(item.hostId)
  const context = [item.projectLabel ?? t('project.noProject'), showHost ? hostName : null]
    .filter(Boolean)
    .join(t('activity.separator'))
  const project = item.project
  const contextIcon = useMemo(
    () =>
      project ? (
        <ProjectMark icon={project.icon} repo={isProjectRepository(project)} size={12} />
      ) : undefined,
    [project],
  )
  const canOrganize = useHostSupportsSessionOrganization(item.hostId)
  if (item.row.kind === 'task') {
    return <TaskRow task={item.row.task} origin={item.row.origin} context={context} />
  }
  const summary = item.row.node.summary
  const organizeTool =
    canOrganize &&
    supportsSettle(summary) &&
    (item.section === 'active' || item.section === 'settled') ? (
      <OrganizeTool summary={summary} settled={item.section === 'settled'} />
    ) : undefined
  return (
    <SessionRow
      node={item.row.node}
      stoppedTasks={item.row.stoppedTasks}
      context={context}
      contextIcon={contextIcon}
      organizeTool={organizeTool}
    />
  )
})

/** The row's Settle tool, or Move to active in the shelf. */
function OrganizeTool({
  summary,
  settled,
}: {
  summary: SessionSummary
  settled: boolean
}): ReactNode {
  const { t } = useTranslation('sidebar')
  const label = t(settled ? 'status.moveToActive' : 'status.settle')
  return (
    <RowToolTooltip label={label}>
      <button
        type="button"
        // One stop per row for the keyboard: the More menu has it too.
        tabIndex={-1}
        aria-label={label}
        data-status-organize={settled ? 'active' : 'settle'}
        onClick={() => void organizeSessions([summary.id], !settled)}
        className="ui-as-chat-row__tool ui-as-chat-row__archive"
      >
        <Glyph icon={settled ? ArrowTurnBackwardIcon : CheckmarkCircle02Icon} size={14} />
      </button>
    </RowToolTooltip>
  )
}
